// Checks the in-browser engine (site/engine) against the Python engine's recorded answers.
//   npm test        (regenerate the answers with: .venv/bin/python tools/make_js_reference.py)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web";

import { Pos, uciOf } from "../../site/engine/position.js";
import { HumanModel } from "../../site/engine/human.js";
import { botMove, state } from "../../site/engine/app.js";

const root = new URL("../../", import.meta.url);
const ref = JSON.parse(readFileSync(new URL("tests/js/reference.json", root), "utf8"));
const human = await HumanModel.load(ort, readFileSync(new URL("site/models/maia3-5m.onnx", root)));

const close = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);

test("positions, legal moves and game endings match python-chess", () => {
  for (const [name, moves] of Object.entries(ref.games)) {
    const got = state(moves).state, want = ref.states[name];
    assert.deepEqual([...got.legal].sort(), [...want.legal].sort(), `${name}: legal moves`);
    assert.deepEqual({ ...got, legal: null }, { ...want, legal: null }, name);
  }
});

test("illegal moves are rejected", () => {
  assert.throws(() => state(["e2e5"]), /illegal move e2e5/);
});

test("insufficient material follows python-chess", () => {
  // Pos only comes from move lists, so check the rule on hand-made boards.
  const board = pieces => {
    const p = Object.create(Pos.prototype);
    p.grid = Array.from({ length: 8 }, () => Array(8).fill(null));
    for (const [ch, sq] of pieces) {
      const color = ch === ch.toUpperCase() ? "w" : "b";
      p.grid[8 - +sq[1]]["abcdefgh".indexOf(sq[0])] = { type: ch.toLowerCase(), color, square: sq };
    }
    return p.insufficientMaterial();
  };
  assert.equal(board([["K", "e1"], ["k", "e8"]]), true);
  assert.equal(board([["K", "e1"], ["N", "b1"], ["k", "e8"]]), true);
  assert.equal(board([["K", "e1"], ["N", "b1"], ["N", "g1"], ["k", "e8"]]), false);
  assert.equal(board([["K", "e1"], ["B", "c1"], ["k", "e8"], ["b", "f8"]]), true);   // same-coloured bishops
  assert.equal(board([["K", "e1"], ["B", "c1"], ["k", "e8"], ["b", "c8"]]), false);  // opposite colours
  assert.equal(board([["K", "e1"], ["N", "b1"], ["k", "e8"], ["q", "d8"]]), false);  // the queen can still mate
  assert.equal(board([["K", "e1"], ["P", "a2"], ["k", "e8"]]), false);
});

test("Maia's move probabilities and outcome estimates match torch", async () => {
  for (const [name, want] of Object.entries(ref.evals)) {
    const [got] = await human.evaluate([Pos.fromUci(ref.games[name])], want.self_elo, want.oppo_elo);
    want.wdl.forEach((x, i) => close(got.wdl[i], x, 1e-4, `${name} wdl[${i}]`));
    want.top.forEach(([uci, p], i) => {
      const g = got.top.find(e => uciOf(e.move) === uci);
      assert.ok(g, `${name}: ${uci} missing`);
      close(g.prob, p, 1e-4, `${name} P(${uci}) (rank ${i + 1})`);
    });
  }
});

test("bot moves match the Python engine", async () => {
  for (const { game, elo, depth, result: want } of ref.bots) {
    const got = await botMove(human, ref.games[game], elo, depth, { varied: false });
    const what = `${game} @ ${elo} depth ${depth}`;
    assert.equal(got.move, want.move, `${what}: move`);
    assert.equal(got.positionEv, got.ev, `${what}: unvaried reply matches the position score`);
    close(got.ev, want.ev, 0.002, `${what}: ev`);
    assert.deepEqual(got.candidates.map(c => c.san), want.candidates.map(c => c.san), `${what}: candidates`);
    got.candidates.forEach((c, i) => close(c.ev, want.candidates[i].ev, 0.002, `${what}: ${c.san} ev`));
    assert.deepEqual(got.predictions.map(p => p[0]), want.predictions.map(p => p[0]), `${what}: predictions`);
    const sorted = st => ({ ...st, legal: [...st.legal].sort() });
    assert.deepEqual(sorted(got.state), sorted(want.state), `${what}: state`);
    console.log(`  ${what}: ${got.san} ${got.ev} in ${got.seconds}s (${got.positions} positions)`);
  }
});

test("the 8-bit model the site serves stays close to the full model", async () => {
  // site/models/maia3-5m-int8.onnx comes from tools/export_onnx.py (dynamic int8 weights).
  const int8 = await HumanModel.load(ort, readFileSync(new URL("site/models/maia3-5m-int8.onnx", root)));
  let n = 0, sameTop = 0, sumDiff = 0, maxDiff = 0;
  for (const moves of Object.values(ref.games)) {
    const p0 = Pos.fromUci(moves);
    if (p0.outcome()) continue;
    const positions = [p0, ...p0.children(p0.moves)].filter(p => !p.outcome());
    for (const elo of [800, 1500, 2200]) {
      const full = await human.evaluate(positions, elo, elo), q = await int8.evaluate(positions, elo, elo);
      full.forEach((f, i) => {
        n++;
        if (uciOf(f.top[0].move) === uciOf(q[i].top[0].move)) sameTop++;   // cached moves may be copies
        const d = Math.abs(f.score - q[i].score);
        sumDiff += d; maxDiff = Math.max(maxDiff, d);
      });
    }
  }
  console.log(`  int8 vs full over ${n} positions: same top move ${(100 * sameTop / n).toFixed(1)}%, ` +
              `score diff mean ${(100 * sumDiff / n).toFixed(2)} max ${(100 * maxDiff).toFixed(2)} points`);
  assert.ok(sameTop / n >= 0.95, "top human move should almost always agree");
  assert.ok(sumDiff / n < 0.015, "expected scores should agree within ~1.5 points on average");
  assert.ok(maxDiff < 0.05, "no expected score should be off by 5 points or more");
});
