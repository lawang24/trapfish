// Cloudflare Pages Function: POST /api/event records one game event in D1.
//
// The page sends one of:
//   { type: "start" | "end" | "abandon", game, visitor?, elo, depth, color, result?, reason?, plies? }  -> events
//   { type: "move" | "undo", game, elo, depth, ply, side?, uci?, san?, fen?, ev?, prob?, ms? } -> moves
// "start" is sent on the player's first move of a game (earlier rows, from Dec 15 2026, were sent on page load).
// "abandon" is sent when a started, unfinished game is left: reason "new game" or "left page".
// A random browser UUID links games across visits. We store country, but no IP or cookies.
//
// Tables (created once with `npx wrangler d1 execute trapfish-events --remote --command "..."`):
//   CREATE TABLE events (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, type TEXT NOT NULL,
//     game_id TEXT, elo INTEGER, depth INTEGER, color TEXT, result TEXT, reason TEXT,
//     plies INTEGER, country TEXT, visitor_id TEXT);
//   CREATE TABLE moves (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, game_id TEXT NOT NULL,
//     kind TEXT NOT NULL, ply INTEGER, uci TEXT, san TEXT, fen TEXT, ev REAL, prob REAL,
//     ms INTEGER, elo INTEGER, depth INTEGER);
//   CREATE INDEX moves_game ON moves (game_id, ply);
//
// moves columns:
//   kind  "player" (your move), "bot" (Trapfish's move) or "undo".
//   ply   Half-moves played before this move (so the move is number ply + 1); for "undo", half-moves left after it.
//   fen   The position before the move.
//   ev    Trapfish's expected score (0..1): for "bot", of the move it chose; for "player", after your move,
//         from the reply search or the final result. Older games may lack scores for unpredicted moves.
//   prob  "player" only: how likely Maia thought you were to play it.
//   ms    "player": how long you took; "bot": how long Trapfish searched.

const int = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);
const num = (v, lo, hi) => (typeof v === "number" && v >= lo && v <= hi ? v : null);
const oneOf = (v, ok) => (ok.includes(v) ? v : null);
const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : null);

export async function onRequestPost({ request, env }) {
  if (+request.headers.get("Content-Length") > 2048) return new Response("too large", { status: 413 });
  let e;
  try { e = await request.json(); } catch { return new Response("bad json", { status: 400 }); }
  const type = oneOf(e.type, ["start", "end", "abandon", "move", "undo"]);
  if (!type) return new Response("bad type", { status: 400 });
  const game = text(e.game, 36), elo = int(e.elo, 0, 4000), depth = int(e.depth, 1, 10);

  if (type === "move" || type === "undo") {
    if (!game) return new Response("no game", { status: 400 });
    const kind = type === "undo" ? "undo" : oneOf(e.side, ["player", "bot"]);
    if (!kind) return new Response("bad side", { status: 400 });
    await env.DB.prepare(
      "INSERT INTO moves (ts, game_id, kind, ply, uci, san, fen, ev, prob, ms, elo, depth) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      Date.now(), game, kind, int(e.ply, 0, 2000), text(e.uci, 5), text(e.san, 10), text(e.fen, 100),
      num(e.ev, 0, 1), num(e.prob, 0, 1), int(e.ms, 0, 86_400_000), elo, depth,
    ).run();
    return new Response(null, { status: 204 });
  }

  const visitor = typeof e.visitor === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(e.visitor)
    ? e.visitor.toLowerCase() : null;
  const insert = () => env.DB.prepare(
    "INSERT INTO events (ts, type, game_id, elo, depth, color, result, reason, plies, country, visitor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(
    Date.now(), type, game, elo, depth,
    oneOf(e.color, ["white", "black"]), oneOf(e.result, ["1-0", "0-1", "1/2-1/2"]),
    text(e.reason, 40), int(e.plies, 0, 2000), request.cf?.country ?? null, visitor,
  ).run();
  try {
    await insert();
  } catch (error) {
    if (!error.message.includes("has no column named visitor_id")) throw error;
    // Upgrade existing databases on first use. Concurrent requests may race to add the column.
    try {
      await env.DB.prepare("ALTER TABLE events ADD COLUMN visitor_id TEXT").run();
    } catch (migrationError) {
      if (!migrationError.message.includes("duplicate column name: visitor_id")) throw migrationError;
    }
    await insert();
  }
  return new Response(null, { status: 204 });
}
