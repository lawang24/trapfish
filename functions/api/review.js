import { RATING_BANDS } from "../../site/engine/review.js";

const BAND_CASE = RATING_BANDS.map(({ label, min, max }) =>
  `WHEN s.elo BETWEEN ${min} AND ${max} THEN '${label}'`).join(" ");

// Each game contributes one score per move number. Scan undo history once,
// then calculate both the site average and the rating-band averages together.
export const FIELD_QUERY = `
  WITH history AS (
    SELECT id, game_id, kind, ply, ev,
           MIN(CASE WHEN kind = 'undo' THEN ply END) OVER (
             PARTITION BY game_id ORDER BY id DESC
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
           ) AS undone_to
    FROM moves
    WHERE kind IN ('player', 'undo')
  ), latest AS (
    SELECT game_id, ply, ev, undone_to,
           ROW_NUMBER() OVER (
             PARTITION BY game_id, ply / 2 ORDER BY id DESC
           ) AS rank
    FROM history
    WHERE kind = 'player' AND ply BETWEEN 0 AND 2000
  ), starts AS (
    SELECT game_id, elo,
           ROW_NUMBER() OVER (PARTITION BY game_id ORDER BY ts, id) AS rank
    FROM events
    WHERE type = 'start'
  ), retained AS MATERIALIZED (
    SELECT m.ply / 2 + 1 AS move, 1.0 - m.ev AS score,
           CASE ${BAND_CASE} END AS band
    FROM latest m
    LEFT JOIN starts s ON s.game_id = m.game_id AND s.rank = 1
    WHERE m.rank = 1 AND m.ev BETWEEN 0 AND 1
      AND (m.undone_to IS NULL OR m.undone_to > m.ply)
  )
  SELECT 'all' AS band, move, AVG(score) AS score, COUNT(*) AS games
  FROM retained GROUP BY move
  UNION ALL
  SELECT band, move, AVG(score) AS score, COUNT(*) AS games
  FROM retained WHERE band IS NOT NULL GROUP BY band, move
  ORDER BY band, move
`;

const HOUR = 60 * 60 * 1000;
// The previous cache (id 1) only contains site averages. Keep it available
// as a fallback if the first refresh of the new comparison cache fails.
const READ = "SELECT updated_at, moves FROM review_cache WHERE id = 2";
const LEGACY_READ = "SELECT updated_at, moves FROM review_cache WHERE id = 1";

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
      await db.prepare("INSERT OR IGNORE INTO review_cache VALUES (2, 0, '[]')").run();
    }
    // The conditional update is the refresh lock. D1 serializes writes, so only
    // the first expired request evaluates the aggregate and replaces the row.
    await db.prepare(`UPDATE review_cache SET updated_at = ?, moves = (
      SELECT json_group_array(json_object('band', band, 'move', move, 'score', score, 'games', games))
      FROM (${FIELD_QUERY})
    ) WHERE id = 2 AND (updated_at = 0 OR updated_at <= ?)`).bind(now, now - HOUR).run();
    return await db.prepare(READ).first();
  } catch (error) {
    console.error("Site average refresh failed", error);
    if (cached?.updated_at) return cached;
    const legacy = await db.prepare(LEGACY_READ).first();
    if (legacy?.updated_at) return legacy;
    throw error;
  }
}

export function reviewPayload(rows, updatedAt) {
  const moves = [];
  const bands = {};
  for (const { band, move, score, games } of rows) {
    const entry = { move, score, games };
    if (!band || band === "all") moves.push(entry);
    else (bands[band] ??= []).push(entry);
  }
  return { moves, bands, updatedAt };
}

export async function onRequestGet({ env }) {
  const headers = { "Cache-Control": "no-store" };
  try {
    const row = await averages(env.DB);
    return Response.json(reviewPayload(JSON.parse(row.moves), row.updated_at), { headers });
  } catch (error) {
    console.error("Site average unavailable", error);
    return Response.json({ error: "Site average unavailable" }, { status: 503, headers });
  }
}
