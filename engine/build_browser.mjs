// Bundle bonk's engine + renderer for the browser (the live player loads this).
//
//   node engine/build_browser.mjs
//
// Output: engine/bundle/bonk-browser.js (exposes window.BONKBROWSER).
import { build } from "esbuild";

await build({
  entryPoints: ["engine/browser_boot.js"],
  bundle: true,
  format: "iife",
  globalName: "BONKBROWSER",
  outfile: "engine/bundle/bonk-browser.js",
  platform: "browser",
  target: "es2019",
  logLevel: "warning",
  legalComments: "none",
  minify: false,          // keep stack traces readable in devtools
});
console.log("built engine/bundle/bonk-browser.js");
