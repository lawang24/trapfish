// Copy the browser libraries the static site needs from node_modules into site/vendor/.
//   npm install && npm run vendor
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const nm = p => join(root, "node_modules", p);
const out = p => join(root, "site", "vendor", p);
const version = pkg => JSON.parse(readFileSync(nm(`${pkg}/package.json`), "utf8")).version;

function copy(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to);
}

copy(nm("chess.js/dist/esm/chess.js"), out("chess.js/chess.js"));
copy(nm("chess.js/LICENSE"), out("chess.js/LICENSE"));
writeFileSync(out("chess.js/VERSION"), `chess.js ${version("chess.js")} (npm)\n`);

// The wasm-only build, its runtime loader (also the script its threads start from) and the runtime.
copy(nm("onnxruntime-web/dist/ort.wasm.min.mjs"), out("onnxruntime-web/ort.wasm.min.mjs"));
copy(nm("onnxruntime-web/dist/ort-wasm-simd-threaded.mjs"), out("onnxruntime-web/ort-wasm-simd-threaded.mjs"));
copy(nm("onnxruntime-web/dist/ort-wasm-simd-threaded.wasm"), out("onnxruntime-web/ort-wasm-simd-threaded.wasm"));
writeFileSync(out("onnxruntime-web/VERSION"),
  `onnxruntime-web ${version("onnxruntime-web")} (npm), MIT License, Copyright (c) Microsoft Corporation\n`);

// The board UI, shared with the Python server's page.
cpSync(join(root, "trapfish/static/vendor/chessground"), out("chessground"), { recursive: true });

console.log("vendored into site/vendor/");
