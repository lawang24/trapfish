// Runs the engine off the page's main thread.
//
// Requests:  { id, type: "state", moves }  |  { id, type: "bot", moves, elo, depth }
// Replies:   { id, data }  |  { id, error }
// Also posts { type: "progress", loaded, total } while downloading, then { type: "ready", threads }.

import * as ort from "../vendor/onnxruntime-web/ort.wasm.min.mjs";
import { HumanModel } from "./human.js";
import { botMove, state } from "./app.js";

const here = p => new URL(p, import.meta.url).href;
const FILES = [
  here("../vendor/onnxruntime-web/ort-wasm-simd-threaded.wasm"),
  // Bump ?v= whenever the model changes: browsers cache /models/ for a week (see _headers).
  // 8-bit copy of Maia-3 (tools/export_onnx.py): a third of the download, ~20% faster.
  here("../models/maia3-5m-int8.onnx?v=0e390fd0"),
];
// Rough sizes so the bar moves before the server's Content-Length is known.
const SIZES = [15_000_000, 6_750_000];

// Threads need a cross-origin isolated page (see coi-sw.js and _headers).
const threads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
ort.env.wasm.numThreads = threads;
ort.env.wasm.wasmPaths = here("../vendor/onnxruntime-web/");

async function download(urls) {
  const loaded = urls.map(() => 0), total = [...SIZES];
  const report = () => postMessage({ type: "progress", loaded: sum(loaded), total: sum(total) });
  return Promise.all(urls.map(async (url, i) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`could not load ${url} (${res.status})`);
    if ((res.headers.get("Content-Type") || "").includes("text/html"))
      throw new Error(`${url} came back as a web page, not the engine file. Reload the page to try again.`);
    total[i] = +res.headers.get("Content-Length") || total[i];
    const reader = res.body.getReader(), parts = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loaded[i] += value.length;
      report();
    }
    const out = new Uint8Array(loaded[i]);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }));
}
const sum = xs => xs.reduce((a, b) => a + b, 0);

const ready = (async () => {
  const [wasm, model] = await download(FILES);
  ort.env.wasm.wasmBinary = wasm;
  const human = await HumanModel.load(ort, model);
  postMessage({ type: "ready", threads });
  return human;
})();
ready.catch(e => postMessage({ type: "failed", error: String(e.message || e) }));

// One search at a time, in arrival order.
let queue = Promise.resolve();

onmessage = ({ data: req }) => {
  if (req.type === "state") {
    try { postMessage({ id: req.id, data: state(req.moves) }); }
    catch (e) { postMessage({ id: req.id, error: e.message }); }
    return;
  }
  queue = queue.then(async () => {
    try {
      const human = await ready;
      postMessage({ id: req.id, data: await botMove(human, req.moves, req.elo, req.depth) });
    } catch (e) {
      postMessage({ id: req.id, error: String(e.message || e) });
    }
  });
};
