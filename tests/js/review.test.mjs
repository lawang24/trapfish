import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { onRequestGet } from "../../functions/api/review.js";

function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE moves (id INTEGER PRIMARY KEY, game_id TEXT, kind TEXT, ply INTEGER, ev REAL)");
  db.exec("CREATE TABLE events (id INTEGER PRIMARY KEY, ts INTEGER, game_id TEXT, type TEXT, elo INTEGER)");
  const DB = {
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        first: () => statement.get(),
        run: () => statement.run(),
        bind: (...args) => ({ run: () => statement.run(...args) }),
      };
    },
  };
  const review = async () => {
    const response = await onRequestGet({ env: { DB } });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { db, review };
}

test("shared average includes current game and excludes undone moves and missing scores", async t => {
  const { db, review } = setup(t);
  const insert = db.prepare("INSERT INTO moves (game_id, kind, ply, ev) VALUES (?, ?, ?, ?)");
  for (const row of [
    ["current", "player", 2, 0.0],
    ["white", "player", 2, 0.2],
    ["white", "player", 2, 0.4], // duplicate game/ply: latest record wins
    ["black", "player", 3, 0.8], // same player move number, opposite color
    ["black", "bot", 4, 0.0],
    ["undone", "player", 2, 0.0],
    ["undone", "undo", 2, null],
    ["replayed", "player", 2, 0.0],
    ["replayed", "undo", 2, null],
    ["replayed", "player", 2, 0.9],
    ["missing", "player", 2, 0.0],
    ["missing", "undo", 2, null],
    ["missing", "player", 2, null],
    ["white", "player", 4, 0.0],
    ["white", "undo", 4, null],
    ["black", "player", 5, 0.25],
    ["only-null", "player", 0, null],
  ]) insert.run(...row);
  const start = db.prepare("INSERT INTO events (ts, game_id, type, elo) VALUES (?, ?, 'start', ?)");
  for (const [game, elo] of [["current", 600], ["white", 999], ["black", 1000], ["replayed", 1800], ["undone", 1500], ["missing", 1500]]) {
    start.run(1, game, elo);
  }
  // A duplicate start must not count the same game twice or change its band.
  start.run(2, "white", 2600);
  const { moves, bands } = await review();
  assert.equal(moves.length, 2);
  assert.equal(moves[0].move, 2);
  assert.equal(moves[0].games, 4);
  assert.ok(Math.abs(moves[0].score - 0.475) < 1e-10);
  assert.deepEqual(moves[1], { move: 3, score: 0.75, games: 1 });
  assert.deepEqual(bands["600–999"], [{ move: 2, score: 0.8, games: 2 }]);
  assert.equal(bands["1000–1399"][0].games, 1);
  assert.ok(Math.abs(bands["1000–1399"][0].score - 0.2) < 1e-10);
  assert.deepEqual(bands["1000–1399"][1], { move: 3, score: 0.75, games: 1 });
  assert.equal(bands["1800+"][0].games, 1);
  assert.ok(Math.abs(bands["1800+"][0].score - 0.1) < 1e-10);
  assert.equal(bands["1400–1799"], undefined);
});

test("legacy site average remains available when the new cache cannot refresh", async t => {
  const { db, review } = setup(t);
  t.mock.method(console, "error", () => {});
  db.exec(`CREATE TABLE review_cache (id INTEGER PRIMARY KEY, updated_at INTEGER NOT NULL, moves TEXT NOT NULL);
    INSERT INTO review_cache VALUES (1, 100, '[{"move":5,"score":0.4,"games":20}]');
    ALTER TABLE moves RENAME TO offline`);
  assert.deepEqual(await review(), {
    moves: [{ move: 5, score: 0.4, games: 20 }],
    bands: {},
    updatedAt: 100,
  });
  db.exec("ALTER TABLE offline RENAME TO moves");
  assert.ok((await review()).updatedAt > 100);
});

test("concurrent requests share one refresh per hour, even for an empty cache", async t => {
  const { db, review } = setup(t);
  const now = t.mock.method(Date, "now", () => 10_000_000);
  const requestBurst = () => Promise.all(Array.from({ length: 10 }, review));
  const initial = await requestBurst();
  assert.ok(initial.every(r => r.moves.length === 0));
  // Count actual evaluations of the aggregate, including any redundant scans.
  let scans = 0;
  db.function("observe", value => { scans++; return value; });
  db.exec(`DROP TABLE moves;
    CREATE VIEW moves AS SELECT 1 id, 'new' game_id, 'player' kind, 0 ply, observe(0.25) ev`);
  now.mock.mockImplementation(() => 13_599_999);
  assert.deepEqual(await review(), initial[0]);
  assert.equal(scans, 0);
  now.mock.mockImplementation(() => 13_600_000);
  const refreshed = await requestBurst();
  for (const result of refreshed) {
    assert.deepEqual(result.moves, [{ move: 1, games: 1, score: 0.75 }]);
    assert.equal(result.updatedAt, 13_600_000);
  }
  assert.equal(scans, 1);
});

test("failed refresh keeps the previous snapshot and retries on recovery", async t => {
  const { db, review } = setup(t);
  t.mock.method(console, "error", () => {});
  db.exec("INSERT INTO moves VALUES (1, 'game', 'player', 0, 0.25)");
  const snapshot = await review();
  db.exec("ALTER TABLE moves RENAME TO offline; UPDATE review_cache SET updated_at = 1");
  assert.deepEqual(await review(), { ...snapshot, updatedAt: 1 });
  db.exec("ALTER TABLE offline RENAME TO moves");
  assert.ok((await review()).updatedAt > 1);
});

test("unreadable cache returns a controlled error without scanning moves", async t => {
  t.mock.method(console, "error", () => {});
  const DB = { prepare() { throw new Error("Quota exceeded"); } };
  const response = await onRequestGet({ env: { DB } });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
});
