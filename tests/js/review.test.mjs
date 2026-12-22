import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { onRequestGet } from "../../functions/api/review.js";

test("site average excludes the current game, undone moves, and missing scores", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE moves (id INTEGER PRIMARY KEY, game_id TEXT, kind TEXT, ply INTEGER, ev REAL)");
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
    const env = {
      DB: {
        prepare(sql) {
          return {
            bind(game) {
              return {
                async all() {
                  return { results: db.prepare(sql).all(game) };
                },
              };
            },
          };
        },
      },
    };
    const response = await onRequestGet({ request: new Request("https://example.test/api/review?game=current"), env });
    assert.equal(response.status, 200);
    const { moves } = await response.json();
    assert.equal(moves.length, 2);
    assert.equal(moves[0].move, 2);
    assert.equal(moves[0].games, 3);
    assert.ok(Math.abs(moves[0].score - 0.3) < 1e-10);
    assert.deepEqual(moves[1], { move: 3, score: 0.75, games: 1 });
  } finally {
    db.close();
  }
});
