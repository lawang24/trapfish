// Expectimax search against a human opponent model (port of trapfish/search.py).
//
//   our turn    : value = max over our candidate moves
//   their turn  : value = sum over their likely moves of P_human(move) * value
//   leaf        : expected score from Maia's rating-aware value head
//
// All values are expected score for the side to move at the root (win 1, draw 0.5, loss 0).
// The tree grows one ply at a time so each ply is one batched network call.

import { uciOf } from "./position.js";

export const DEFAULTS = {
  oppElo: 1500,
  botElo: null,          // Elo the model assumes for us; null = same as the opponent
  depth: 4,              // plies, starting with our move
  refine: 10,            // root moves re-searched at full width after a narrow pass; 0 = one pass
  narrowOurWidth: 2,
  narrowOppMoves: 3,
  ourWidth: 4,
  oppMass: 0.90,
  oppMaxMoves: 6,
  oppMinProb: 0.02,
  opponent: "human",     // or "worst": classic minimax over all legal replies
};

function terminalScore(pos, rootTurn) {
  const out = pos.outcome();
  if (!out) return null;
  if (out.winner === null) return 0.5;
  return out.winner === rootTurn ? 1 : 0;
}

class Node {
  constructor(pos, ply, ours, terminal) {
    Object.assign(this, { pos, ply, ours, terminal, static: null, children: [], value: null, covered: 0 });
  }
  staticScore() {
    if (this.terminal !== null) return this.terminal;
    return this.ours ? this.static.score : 1 - this.static.score;
  }
}

export class ExpectimaxSearcher {
  constructor(human, config = {}) {
    this.human = human;
    this.cfg = { ...DEFAULTS, ...config };
  }

  elos(ours) {
    const c = this.cfg, bot = c.botElo ?? c.oppElo;
    return ours ? [bot, c.oppElo] : [c.oppElo, bot];
  }

  async evaluate(nodes) {
    for (const ours of [true, false]) {
      const group = nodes.filter(n => n.ours === ours && n.terminal === null && n.static === null);
      if (!group.length) continue;
      const evals = await this.human.evaluate(group.map(n => n.pos), ...this.elos(ours));
      group.forEach((n, i) => { n.static = evals[i]; });
    }
  }

  oppMoves(node, oppMax) {
    const c = this.cfg;
    const chosen = [];
    let mass = 0;
    for (const { move, prob } of node.static.top) {
      if (chosen.length && (mass >= c.oppMass || chosen.length >= oppMax || prob < c.oppMinProb)) break;
      chosen.push({ move, prob });
      mass += prob;
    }
    return chosen;
  }

  /** Two passes at the same depth: a narrow pass over every root move, then a full-width
   * pass over the most promising ones. */
  async search(pos) {
    const c = this.cfg;
    const start = this.human.positionsEvaluated;
    let deep, reports;
    if (c.refine) {
      const narrow = await this.build(pos, { ourWidth: c.narrowOurWidth, oppMax: c.narrowOppMoves });
      const ranked = [...narrow.children].sort((a, b) => b.node.value - a.node.value);
      const keep = ranked.slice(0, c.refine).map(e => e.move);
      deep = await this.build(pos, { rootMoves: keep });
      const kept = new Set(keep);
      reports = [...this.report(deep, true), ...this.report(narrow, false, kept)];
    } else {
      deep = await this.build(pos, {});
      reports = this.report(deep, true);
    }
    return { best: reports[0], moves: reports, root: deep,
             positionsEvaluated: this.human.positionsEvaluated - start };
  }

  async build(pos, { rootMoves = null, ourWidth = null, oppMax = null }) {
    const c = this.cfg;
    ourWidth = ourWidth || c.ourWidth;
    oppMax = oppMax || c.oppMaxMoves;
    const rootTurn = pos.turn;
    const root = new Node(pos, 0, true, terminalScore(pos, rootTurn));
    if (root.terminal !== null) throw new Error("Game is already over");
    await this.evaluate([root]);

    let frontier = [root];
    for (let d = 0; d < c.depth; d++) {
      const next = [];
      for (const node of frontier) {
        if (node.terminal !== null) continue;
        let edges;   // [{move, prob}]
        if (node.ours) {
          const moves = node.ply === 0
            ? (rootMoves ?? node.pos.moves)
            : node.static.top.slice(0, ourWidth).map(e => e.move);
          edges = moves.map(move => ({ move, prob: 1 }));
        } else if (c.opponent === "worst") {
          const p = new Map(node.static.top.map(e => [e.move, e.prob]));
          edges = node.pos.moves.map(move => ({ move, prob: p.get(move) ?? 0 }));
        } else {
          edges = this.oppMoves(node, oppMax);
        }
        const kids = node.pos.children(edges.map(e => e.move));
        edges.forEach((e, i) => {
          const child = new Node(kids[i], node.ply + 1, !node.ours, terminalScore(kids[i], rootTurn));
          node.children.push({ move: e.move, prob: e.prob, node: child });
        });
        if (!node.ours) node.covered = c.opponent === "worst" ? 1 : node.children.reduce((s, e) => s + e.prob, 0);
        for (const e of node.children) next.push(e.node);
      }
      await this.evaluate(next);
      frontier = next;
    }
    this.backup(root);
    return root;
  }

  backup(node) {
    if (node.terminal !== null) return (node.value = node.terminal);
    if (!node.children.length) return (node.value = node.staticScore());
    const vals = node.children.map(e => this.backup(e.node));
    if (node.ours) node.value = Math.max(...vals);
    else if (this.cfg.opponent === "worst") node.value = Math.min(...vals);
    else {
      // Replies we did not search share the position's own static estimate.
      const tail = Math.max(0, 1 - node.covered);
      node.value = node.children.reduce((s, e, i) => s + e.prob * vals[i], 0) + tail * node.staticScore();
    }
    return node.value;
  }

  report(root, full, exclude = null) {
    const out = [];
    for (const e of root.children) {
      if (exclude && exclude.has(e.move)) continue;
      const child = e.node;
      out.push({
        move: e.move,
        uci: uciOf(e.move),
        san: root.pos.san(e.move),
        ev: child.value,
        static: child.staticScore(),
        replies: child.children.map(r => [child.pos.san(r.move), r.prob, r.node.value]),
        covered: child.covered,
        fullWidth: full,
      });
    }
    out.sort((a, b) => b.ev - a.ev);
    return out;
  }
}
