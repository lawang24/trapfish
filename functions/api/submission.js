// Only opted-in games have a row. Keep the final line so later undos and missing
// move beacons can't change the game the player agreed to share.
const SCHEMA = `CREATE TABLE IF NOT EXISTS channel_submissions (
  game_id TEXT PRIMARY KEY,
  submitted_at INTEGER NOT NULL,
  display_name TEXT NOT NULL,
  moves_uci TEXT NOT NULL
)`;

export async function onRequestPost({ request, env }) {
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) {
    return new Response("Expected JSON", { status: 415 });
  }
  if (+request.headers.get("Content-Length") > 16384) return new Response(null, { status: 413 });
  const data = await request.json().catch(() => null);
  const { game, name, moves, consent } = data ?? {};
  const display = typeof name === "string" ? name.trim() : "";
  if (consent !== true || typeof game !== "string" || !/^[a-f0-9-]{36}$/.test(game) ||
      !display || display.length > 24 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(display) ||
      !Array.isArray(moves) || !moves.length || moves.length > 2000 ||
      !moves.every(m => typeof m === "string" && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(m))) {
    return new Response("Invalid submission", { status: 400 });
  }

  const db = env.DB;
  const finished = await db.prepare(
    "SELECT 1 FROM events WHERE game_id = ? AND type = 'end' AND plies = ? AND result IS NOT NULL LIMIT 1"
  ).bind(game, moves.length).first();
  if (!finished) return new Response("Game not recorded yet", { status: 409 });

  await db.prepare(SCHEMA).run();
  const line = moves.join(" ");
  // Repeating a request after a lost response is safe. Never overwrite a credit.
  await db.prepare(`INSERT INTO channel_submissions (game_id, submitted_at, display_name, moves_uci)
    VALUES (?, ?, ?, ?) ON CONFLICT(game_id) DO NOTHING`).bind(game, Date.now(), display, line).run();
  const saved = await db.prepare(
    "SELECT 1 FROM channel_submissions WHERE game_id = ? AND display_name = ? AND moves_uci = ?"
  ).bind(game, display, line).first();
  return new Response(null, { status: saved ? 204 : 409 });
}
