import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { onRequestGet } from "../../functions/api/game-count.js";

test("counts historical games and new starts once, without scanning events again", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE events (game_id TEXT, ts INTEGER, type TEXT)");
  const insert = db.prepare("INSERT INTO events VALUES (?, ?, ?)");
  const now = Date.UTC(2026, 11, 23);
  insert.run("page-load", 0, "start");
  insert.run("early", 0, "start");
  insert.run("early", 1, "end");
  insert.run("finished", now, "start");
  insert.run("finished", now, "end");
  insert.run("abandoned", now, "start");
  insert.run("abandoned", now, "abandon");
  let batches = 0;
  const DB = {
    prepare(sql) { return { sql, first: () => db.prepare(sql).get() }; },
    batch(statements) {
      batches++;
      for (const { sql } of statements) db.exec(sql);
    },
  };
  async function count() {
    const response = await onRequestGet({ env: { DB } });
    assert.equal(response.headers.get("cache-control"), "public, max-age=300");
    return (await response.json()).count;
  }
  assert.equal(await count(), 3);
  for (const id of ["finished", "new", "new", null, ""]) insert.run(id, now, "start");
  insert.run("new", now, "end");
  insert.run("new", now, "abandon");
  assert.equal(await count(), 4);
  insert.run("another", now, "start");
  assert.equal(await count(), 5);
  assert.equal(batches, 1);
});
