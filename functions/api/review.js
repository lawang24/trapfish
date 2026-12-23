// The stored EV is from Trapfish's perspective. Return only aggregate player scores,
// giving each game one vote at each player move number (White or Black).
const FIELD_QUERY = `
  WITH latest AS (
    SELECT id, game_id, ply, ev,
           ROW_NUMBER() OVER (
             PARTITION BY game_id, ply / 2 ORDER BY id DESC
           ) AS rank
    FROM moves
    WHERE kind = 'player' AND ply BETWEEN 0 AND 2000
  )
  SELECT ply / 2 + 1 AS move, AVG(1.0 - ev) AS score, COUNT(*) AS games
  FROM latest AS m
  WHERE rank = 1 AND ev BETWEEN 0 AND 1
    AND NOT EXISTS (
      SELECT 1 FROM moves AS u
      WHERE u.game_id = m.game_id AND u.kind = 'undo'
        AND u.id > m.id AND u.ply <= m.ply
    )
  GROUP BY ply / 2
  ORDER BY ply / 2
`;


const HOUR = 60 * 60 * 1000;
const READ = "SELECT updated_at, moves FROM review_cache WHERE id = 1";

async function readCache(db) {
  try {
    return await db.prepare(READ).first();
  } catch (error) {
    if (!error.message.includes("no such table: review_cache")) throw error;
    await db.prepare(`CREATE TABLE IF NOT EXISTS review_cache (
      id INTEGER PRIMARY KEY, updated_at INTEGER NOT NULL, moves TEXT NOT NULL
    )`).run();
    return null;
  }
}

async function averages(db) {
  const cached = await readCache(db);
  const now = Date.now();
  if (cached && cached.updated_at > now - HOUR) return cached;

  try {
    if (!cached) {
      await db.prepare("INSERT OR IGNORE INTO review_cache VALUES (1, 0, '[]')").run();
    }
    // The conditional update is the refresh lock. D1 serializes writes, so only
    // the first expired request evaluates the aggregate and replaces the row.
    await db.prepare(`UPDATE review_cache SET updated_at = ?, moves = (
      SELECT json_group_array(json_object('move', move, 'score', score, 'games', games))
      FROM (${FIELD_QUERY})
    ) WHERE id = 1 AND updated_at <= ?`).bind(now, now - HOUR).run();
    return await db.prepare(READ).first();
  } catch (error) {
    if (!cached?.updated_at) throw error;
    console.error("Site average refresh failed", error);
    return cached;
  }
}

export async function onRequestGet({ env }) {
  const headers = { "Cache-Control": "no-store" };
  try {
    const row = await averages(env.DB);
    return Response.json({ moves: JSON.parse(row.moves), updatedAt: row.updated_at }, { headers });
  } catch (error) {
    console.error("Site average unavailable", error);
    return Response.json({ error: "Site average unavailable" }, { status: 503, headers });
  }
}
