import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { onRequestPost } from "../../functions/api/submission.js";

const game = crypto.randomUUID();
const entry = { game, consent: true, name: " KnightOwl ", moves: ["e2e4", "e7e5"] };

function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE events (game_id TEXT, type TEXT, plies INTEGER, result TEXT)");
  const DB = {
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        run: () => statement.run(),
        bind: (...args) => ({
          first: () => statement.get(...args),
          run: () => statement.run(...args),
        }),
      };
    },
  };
  const post = async (changes = {}) => {
    const request = new Request("https://example.test/api/submission", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...entry, ...changes }),
    });
    return (await onRequestPost({ request, env: { DB } })).status;
  };
  return { db, post };
}

test("a submission requires consent, a valid name and a completed game", async t => {
  const { db, post } = setup(t);
  for (const changes of [{ consent: false }, { consent: undefined }, { name: "  " },
    { name: "a".repeat(25) }, { name: "a\nb" }, { game: "" }, { moves: ["bad"] }]) {
    assert.equal(await post(changes), 400);
  }
  db.prepare("INSERT INTO events VALUES (?, 'start', NULL, NULL)").run(game);
  assert.equal(await post(), 409);
  db.prepare("INSERT INTO events VALUES (?, 'end', 3, '1-0')").run(game);
  assert.equal(await post(), 409);
  assert.equal(await post({ game: crypto.randomUUID() }), 409);
});

test("credit belongs to one finished line, with safe retries and no overwrites", async t => {
  const { db, post } = setup(t);
  db.prepare("INSERT INTO events VALUES (?, 'end', 2, '0-1')").run(game);
  assert.equal(await post(), 204);
  assert.equal(await post(), 204);
  assert.equal(await post({ name: "Another name" }), 409);
  assert.equal(await post({ moves: ["d2d4", "d7d5"] }), 409);
  const rows = db.prepare("SELECT * FROM channel_submissions").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].game_id, game);
  assert.equal(rows[0].display_name, "KnightOwl");
  assert.equal(rows[0].moves_uci, "e2e4 e7e5");
});
