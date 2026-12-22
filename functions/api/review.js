// The stored EV is from Trapfish's perspective. Return only aggregate player scores,
// giving each other game one vote at each player move number (White or Black).
const FIELD_QUERY = `
  WITH latest AS (
    SELECT id, game_id, ply, ev,
           ROW_NUMBER() OVER (
             PARTITION BY game_id, ply / 2 ORDER BY id DESC
           ) AS rank
    FROM moves
    WHERE kind = 'player' AND game_id <> ? AND ply BETWEEN 0 AND 2000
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

export async function onRequestGet({ request, env }) {
  const game = new URL(request.url).searchParams.get("game");
  if (!game || game.length > 36) return new Response("bad game", { status: 400 });
  const { results } = await env.DB.prepare(FIELD_QUERY).bind(game).all();
  return Response.json({ moves: results }, { headers: { "Cache-Control": "no-store" } });
}
