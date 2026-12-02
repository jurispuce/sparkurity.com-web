// Builds static/tools/pii-anonymizer/app/index.html: one self-contained file, no external requests.
import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { gzipSync } from "node:zlib";

const res = await build({
  entryPoints: ["src/app.js"], bundle: true, format: "esm", platform: "browser", target: "es2022",
  minify: true, write: false, legalComments: "none", logLevel: "warning",
  external: ["node:*", "module", "fs", "path", "worker_threads", "os", "url"],
});
const js = res.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const gz = (p) => gzipSync(readFileSync(p), { level: 9 }).toString("base64");
const html = readFileSync("src/index.template.html", "utf8")
  .replace("__WASM_ORT__", () => gz("node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm"))
  .replace("__WASM_MUPDF__", () => gz("node_modules/mupdf/dist/mupdf-wasm.wasm"))
  .replace("__APP__", () => js);
const OUT = "../../static/tools/pii-anonymizer/app/index.html";
mkdirSync("../../static/tools/pii-anonymizer/app", { recursive: true });
writeFileSync(OUT, html);
console.log(OUT, (html.length / 1048576).toFixed(1), "MB");
