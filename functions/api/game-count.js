// Append-only: SQLite assigns consecutive IDs to successful inserts. No
// AUTOINCREMENT or deletes, so retries don't advance the total and MAX is indexed.
const READ = "SELECT COALESCE(MAX(id), 0) AS count FROM played_games";

async function gameCount(db) {
  try {
    return await db.prepare(READ).first();
  } catch (error) {
    if (!error.message.includes("no such table: played_games")) throw error;
  }

  // Install and backfill atomically on first use. Before the Dec 15 change,
  // page loads emitted starts, so only count those early games if they ended.
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS played_games (
      id INTEGER PRIMARY KEY, game_id TEXT NOT NULL UNIQUE
    )`),
    db.prepare(`CREATE TRIGGER IF NOT EXISTS count_game_start AFTER INSERT ON events
      WHEN NEW.type = 'start' AND NEW.game_id IS NOT NULL AND NEW.game_id <> ''
      BEGIN
        INSERT OR IGNORE INTO played_games (game_id) VALUES (NEW.game_id);
      END`),
    db.prepare(`INSERT OR IGNORE INTO played_games (game_id)
      SELECT DISTINCT game_id FROM events
      WHERE game_id IS NOT NULL AND game_id <> ''
        AND (type = 'end' OR (type = 'start' AND ts >= unixepoch('2026-12-15 21:27:47') * 1000))`),
  ]);
  return db.prepare(READ).first();
}

export async function onRequestGet({ env }) {
  try {
    const { count } = await gameCount(env.DB);
    return Response.json({ count }, { headers: { "Cache-Control": "public, max-age=300" } });
  } catch (error) {
    console.error("Game count unavailable", error);
    return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
