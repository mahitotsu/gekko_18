// 公開用の一式を build/lambda に作る。画面は、スクリプトと CSS を埋め込んだ 1 つの HTML にする。
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { build } from "esbuild";

process.chdir(new URL("..", import.meta.url).pathname);
const out = "build/lambda";
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const view = await build({ entryPoints: ["src/view.ts"], bundle: true, format: "iife", minify: true, write: false, target: "es2022", logLevel: "warning" });
const js = view.outputFiles[0]!.text.replace(/<\/script/gi, "<\\/script");
const css = await readFile("src/view.css", "utf8");
await writeFile(`${out}/view.html`, `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>gekko_18</title><style>${css}</style></head><body><div id="root">読み込んでいます</div><script>${js}</script></body></html>`);
await build({
  entryPoints: ["src/index.ts"], outfile: `${out}/index.js`, bundle: true, platform: "node", target: "node24", format: "esm", minify: true, logLevel: "warning",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
await writeFile(`${out}/package.json`, JSON.stringify({ type: "module" }));
