// Human move model: Maia-3 run with onnxruntime (port of trapfish/human.py).
//
// For a position it gives, from the side to move's point of view:
//   top:  legal moves with the probability a human at self_elo plays each, most likely first
//   wdl:  the network's [win, draw, loss] estimate for that matchup
//   score: win + draw / 2

const HISTORY = 8;
const PLANES = 12 * HISTORY;
const CHUNK = 64;          // positions per network call (bounds memory for big batches)

export class HumanModel {
  /** ort: the onnxruntime module (onnxruntime-web, or onnxruntime-node in tests). */
  static async load(ort, modelBytes, options = {}) {
    const session = await ort.InferenceSession.create(modelBytes, {
      executionProviders: ["wasm"], graphOptimizationLevel: "all", ...options,
    });
    return new HumanModel(ort, session);
  }

  constructor(ort, session) {
    this.ort = ort;
    this.session = session;
    this.cache = new Map();
    this.positionsEvaluated = 0;
  }

  tokens(pos, out, offset) {
    // History frames oldest first, padded at the front with the oldest one.
    const frames = [];
    for (let p = pos; p && frames.length < HISTORY; p = p.prev) frames.push(p.frame());
    frames.reverse();
    while (frames.length < HISTORY) frames.unshift(frames[0]);
    for (let f = 0; f < HISTORY; f++) {
      const fr = frames[f];
      for (let sq = 0; sq < 64; sq++) {
        const dst = offset + sq * PLANES + f * 12, src = sq * 12;
        for (let c = 0; c < 12; c++) out[dst + c] = fr[src + c];
      }
    }
  }

  /** Evaluate positions (batched, cached). Elos are for the side to move / the other side. */
  async evaluate(positions, selfElo, oppoElo) {
    const keys = positions.map(p => `${p.histKey(HISTORY)}#${selfElo}#${oppoElo}`);
    const todo = new Map();
    keys.forEach((k, i) => { if (!this.cache.has(k) && !todo.has(k)) todo.set(k, positions[i]); });

    const pending = [...todo.entries()];
    for (let start = 0; start < pending.length; start += CHUNK) {
      const chunk = pending.slice(start, start + CHUNK);
      const n = chunk.length;
      const tokens = new Float32Array(n * 64 * PLANES);
      chunk.forEach(([, pos], i) => this.tokens(pos, tokens, i * 64 * PLANES));
      const T = this.ort.Tensor;
      const out = await this.session.run({
        tokens: new T("float32", tokens, [n, 64, PLANES]),
        self_elo: new T("float32", new Float32Array(n).fill(selfElo), [n]),
        oppo_elo: new T("float32", new Float32Array(n).fill(oppoElo), [n]),
      });
      const logits = out.logits_move.data, wdl = out.wdl.data;
      const V = logits.length / n;
      this.positionsEvaluated += n;
      chunk.forEach(([key, pos], i) => {
        const [loss, draw, win] = [wdl[i * 3], wdl[i * 3 + 1], wdl[i * 3 + 2]];
        this.cache.set(key, makeEval(pos, logits, i * V, [win, draw, loss]));
      });
    }
    return keys.map(k => this.cache.get(k));
  }
}

function makeEval(pos, logits, base, wdl) {
  const moves = pos.moves;
  const ls = moves.map(m => logits[base + pos.vocabIndex(m)]);
  const max = Math.max(...ls);
  const ex = ls.map(l => Math.exp(l - max));
  const sum = ex.reduce((a, b) => a + b, 0);
  const top = moves.map((move, i) => ({ move, prob: ex[i] / sum }));
  top.sort((a, b) => b.prob - a.prob);    // stable, like Python's sorted()
  return { top, wdl, score: wdl[0] + 0.5 * wdl[1] };
}
