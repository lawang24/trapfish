// Cloudflare Pages Function: POST /api/event records one anonymous game event in D1.
//
// "start" is sent on the player's first move of a game (earlier rows, from Dec 15 2026, were sent on page load).
// The page sends { type: "start" | "end", game, elo, depth, color, result?, reason?, plies? }.
// Nothing identifying is stored: no IP, no cookies; only the visitor's country from Cloudflare.
// Table (created once in the D1 console):
//   CREATE TABLE events (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, type TEXT NOT NULL,
//     game_id TEXT, elo INTEGER, depth INTEGER, color TEXT, result TEXT, reason TEXT,
//     plies INTEGER, country TEXT);

const int = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);
const oneOf = (v, ok) => (ok.includes(v) ? v : null);
const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : null);

export async function onRequestPost({ request, env }) {
  if (+request.headers.get("Content-Length") > 2048) return new Response("too large", { status: 413 });
  let e;
  try { e = await request.json(); } catch { return new Response("bad json", { status: 400 }); }
  const type = oneOf(e.type, ["start", "end"]);
  if (!type) return new Response("bad type", { status: 400 });

  await env.DB.prepare(
    "INSERT INTO events (ts, type, game_id, elo, depth, color, result, reason, plies, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(
    Date.now(), type, text(e.game, 36), int(e.elo, 0, 4000), int(e.depth, 1, 10),
    oneOf(e.color, ["white", "black"]), oneOf(e.result, ["1-0", "0-1", "1/2-1/2"]),
    text(e.reason, 40), int(e.plies, 0, 2000), request.cf?.country ?? null,
  ).run();
  return new Response(null, { status: 204 });
}
