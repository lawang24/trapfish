import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { onRequestPost } from "../../functions/api/event.js";

const html = readFileSync(new URL("../../site/index.html", import.meta.url), "utf8");
const tracking = html.slice(html.indexOf("function visitorId("), html.indexOf("function logMove("));

function play(localStorage, SERVER = false) {
  const events = [];
  runInNewContext(tracking + 'track("start"); track("move"); track("undo"); track("end");', {
    crypto, localStorage, SERVER, game: { id: crypto.randomUUID() }, you: "white",
    navigator: { sendBeacon: (_, body) => events.push(JSON.parse(body)) },
  });
  return events;
}

test("repeat visits share a browser ID only on lifecycle events", () => {
  const data = new Map();
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  assert.deepEqual(play(storage, true), []);
  assert.equal(data.size, 0);
  const [start, move, undo, end] = play(storage);
  assert.ok(start.visitor);
  assert.equal(end.visitor, start.visitor);
  assert.equal(move.visitor, undefined);
  assert.equal(undo.visitor, undefined);
  const [next] = play(storage);
  assert.notEqual(next.game, start.game);
  assert.equal(next.visitor, start.visitor);
  data.clear();
  assert.notEqual(play(storage)[0].visitor, start.visitor);
  const blocked = play({ getItem() { throw new Error("blocked"); } });
  assert.equal(blocked.length, 4);
  assert.equal(blocked[0].visitor, undefined);
});

test("upgrades legacy events and accepts games with missing or invalid visitor IDs", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE events (ts INTEGER, type TEXT, game_id TEXT, elo INTEGER, depth INTEGER,
    color TEXT, result TEXT, reason TEXT, plies INTEGER, country TEXT);
    INSERT INTO events (type) VALUES ('start')`);
  const DB = {
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        run: () => statement.run(),
        bind: (...args) => ({ run: () => statement.run(...args) }),
      };
    },
  };
  const id = crypto.randomUUID();
  for (const visitor of [id, undefined, "invalid"]) {
    const request = new Request("https://example.test/api/event", {
      method: "POST", body: JSON.stringify({ type: "start", game: crypto.randomUUID(), visitor }),
    });
    assert.equal((await onRequestPost({ request, env: { DB } })).status, 204);
  }
  assert.deepEqual(db.prepare("SELECT visitor_id FROM events ORDER BY rowid").all().map(r => r.visitor_id),
    [null, id, null, null]);
});
