// The page's two requests, answered in the browser (port of trapfish/web.py's App).

import { Pos, stateOf, uciOf } from "./position.js";
import { ExpectimaxSearcher } from "./search.js";

const r3 = x => Math.round(x * 1000) / 1000;
const MAX_CACHE = 150_000;
// Moves within this much expected score of the best count as equal; one is picked at random
// so Trapfish doesn't play the same game every time. 0.005 = half a percentage point.
const TIE = 0.005;

export function state(moves) {
  return { state: stateOf(Pos.fromUci(moves)) };
}

export async function botMove(human, moves, elo, depth, { varied = true } = {}) {
  const pos = Pos.fromUci(moves);
  if (pos.outcome() !== null) return { state: stateOf(pos) };
  depth = Math.max(2, Math.min(4, depth));
  const t = performance.now();
  const result = await new ExpectimaxSearcher(human, { oppElo: elo, depth, refine: depth >= 3 ? 10 : 0 }).search(pos);
  const seconds = (performance.now() - t) / 1000;
  if (human.cache.size > MAX_CACHE) human.cache.clear();

  // Only fully searched moves count: narrow-pass estimates are rougher.
  const tied = varied ? result.moves.filter(m => m.fullWidth && m.ev >= result.best.ev - TIE) : [result.best];
  const best = tied[Math.floor(Math.random() * tied.length)];
  // Show the move actually played first (the page highlights the top row).
  const ranked = [best, ...result.moves.filter(m => m !== best)];
  // Trapfish's prediction of your reply: the human-move probabilities under its chosen move.
  const chosen = result.root.children.find(e => e.move === best.move).node;
  const predictions = [...chosen.children].sort((a, b) => b.prob - a.prob)
    .map(e => [chosen.pos.san(e.move), r3(e.prob), r3(e.node.value)]);
  const candidates = ranked.slice(0, 6).map(m => ({
    san: m.san, ev: r3(m.ev), static: r3(m.static),
    replies: m.replies.slice(0, 4).map(([s, p, v]) => [s, r3(p), r3(v)]),
  }));

  return {
    move: uciOf(best.move),
    san: best.san,
    // Score the position before tie-breaking among near-equal replies.
    positionEv: r3(result.root.value),
    ev: r3(best.ev),
    candidates,
    predictions,
    seconds: Math.round(seconds * 10) / 10,
    positions: result.positionsEvaluated,
    state: stateOf(pos.child(best.move)),
  };
}
