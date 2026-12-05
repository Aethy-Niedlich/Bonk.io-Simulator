// scripts/fetch_assets.mjs
//
// bonk.io's client is proprietary and not redistributed with this repo. This
// script pulls the two files the engine needs from a public mirror and rebuilds
// the ESM wrappers, so a fresh checkout becomes runnable in one command:
//
//   node scripts/fetch_assets.mjs                 # download from a public mirror
//   node scripts/fetch_assets.mjs --from ./bonk   # build from your own copies
//
// If a build of alpha2s.js is newer than the one this harness was verified
// against, the factory still works but skips the boot-anchor injection (see the
// note it prints); engine/bonk.mjs then falls back to its vectorised models.
//
// What it does
//   1. downloads  js/alpha2s.js                     (bonk's game code)
//                 js/physics/box2dweb/Box2DModuleGJMod.js  (bonk's patched Box2D)
//   2. rewrites alpha2s.js's requirejs wrapper into an exported factory
//      (same technique as Bonkverse/ReplayRenderer's build-core.mjs)
//   3. wraps Box2DModuleGJMod.js (AMD) into a single ESM default export
//
// Files land in engine/vendor/ and are git-ignored.

import { mkdirSync, writeFileSync, existsSync, readFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR = join(HERE, "..", "engine", "vendor");
const RAW = join(VENDOR, "raw");

// inline marker put on a build that cannot boot (see the guard at the bottom)
const NO_BOOT_MARK = "//:noboot (downloaded client had no readable boot anchor)\n";

const MIRRORS = [
  "https://raw.githubusercontent.com/Muwei-TA/rea-bonk/main/public/js",
  "https://raw.githubusercontent.com/Muwei-TA/rea-bonk/master/public/js",
];

const FILES = [
  ["alpha2s.js", "alpha2s.js"],
  ["physics/box2dweb/Box2DModuleGJMod.js", "Box2DModuleGJMod.js"],
];

async function fetchFirst(urls, label) {
  for (const base of urls) {
    const url = `${base}/${label}`;
    try {
      const res = await fetch(url, { redirect: "follow" });
      if (!res.ok) { console.warn(`  ${res.status} ${url}`); continue; }
      const text = await res.text();
      if (text.length < 1000) { console.warn(`  suspiciously small: ${url}`); continue; }
      console.log(`  fetched ${label} (${(text.length / 1024).toFixed(0)} KB) from ${base}`);
      return text;
    } catch (e) {
      console.warn(`  ${url}: ${e.message}`);
    }
  }
  throw new Error(`could not download ${label}\n  The mirror is third-party and may disappear. ` +
    `If you have bonk.io's client files (alpha2s.js + Box2DModuleGJMod.js), run: ` +
    `npm run fetch -- --from <dir-with-those-files>`);
}

function buildCore(src) {
  // Two client builds are in circulation:
  //   * pre-2026: literal dependency list   requirejs(["a","b"], function(box2d, a, b) {
  //   * 2026+   : decrypted dependency list requirejs([u(1),u(2)], function(x,y,z) {
  // In both cases the parameter list is the real names, in the same order as the
  // dependency array, and the last param is box2d — so we only need the params.
  const headerRe = /requirejs\(\[[^\]]*\],\s*function\(([^)]*)\)\s*\{/;
  if (!headerRe.test(src)) throw new Error("alpha2s.js layout changed (no requirejs header)");
  src = src.replace(headerRe, (_m, params) => {
    const names = params.split(",").map(s => s.trim()).filter(Boolean);
    const ordered = ["box2d", ...names.filter(n => n !== "box2d")];
    const args = ordered.map(n => (n === "box2d" ? "box2d" : `${n} = globalThis.${n}`));
    return `export function createBonkCore(${args.join(", ")}) {`;
  });

  const exportReturn =
    "\n\t// injected: renderer bootstrap finished; skip the menu/lobby boot\n" +
    "\tGraphicsHandler.replayRenderer ??= GraphicsHandler.gameRenderer;\n" +
    "\tgame.soundManager = new SoundHandler;\n" +
    "\tgame.mute = false;\n" +
    "\treturn { Physics, Map, Map2, BonkView, Skin, CanvasHandler,\n" +
    "\t\t// football has its own physics class + renderer (mode \"f\")\n" +
    "\t\tFootballPhysics, FootballCanvasHandler,\n" +
    "\t\tGraphicsHandler, PlayerRenderer, SoundHandler, game };\n\n";

  // The 2026 build hides property names behind an obfuscated rewrite, so these
  // readable anchors only exist in the pre-2026 build. If none is found the
  // factory wrapper is still valid — `return` simply never runs and core.PHYS =
  // null, which engine/bonk.mjs uses to pick its fallback path.
  const anchors = [
    /const f0v49 = new Howl\(/,
    /moment\.updateLocale/,
    /\$\(document\)\.ready\(function\(\)\s*\{\s*\n\s*game\.simpleFPS/,
  ];
  let injected = false;
  for (const a of anchors) {
    if (a.test(src)) { src = src.replace(a, m => exportReturn + m); injected = true; break; }
  }
  if (!injected) {
    console.warn("  note: no readable boot anchor (2026-style build) — factory will not return;");
    console.warn("        the replay-renderer technique needs the pre-2026 client.");
    src = NO_BOOT_MARK + src;
  }

  // ── instrumentation: expose football's root container ────────────────────
  // `FootballCanvasHandler` is a *factory function*, and the PIXI.Container it
  // draws into (`f1263v12`) is a closure local — there is no `this.stage` and no
  // way to reach the scene graph from outside. Anything that wants to present a
  // football frame (engine/render_bonk.mjs, web/bonk-player.mjs) therefore has
  // nothing to hand `renderer.render()`. One added line exposes it; nothing else
  // about bonk's code changes.
  {
    const marker = "function FootballCanvasHandler(";
    const at = src.indexOf(marker);
    if (at < 0) {
      console.warn("  note: FootballCanvasHandler not found — football frames will not render");
    } else if (src.slice(at, at + 4000).includes("this.__root =")) {
      console.log("  __root already exposed");
    } else {
      const rootRe = /const (f[0-9]+v[0-9]+) = new PIXI\.Container;?/;
      const tail = src.slice(at, at + 8000);
      const m = tail.match(rootRe);
      if (!m) throw new Error("alpha2s.js changed: FootballCanvasHandler root container not found");
      src = src.slice(0, at) + tail.replace(rootRe, `$&\n\tthis.__root = ${m[1]};`) + src.slice(at + 8000);
      console.log(`  exposed FootballCanvasHandler.__root (${m[1]})`);
    }
  }

  // silence camera shake + keep audio state (harmless headless, avoids PIXI issues)
  src = src.replace(
    "this.particleManager.render(prevStep, currentStep, t, this.renderer, this.isReplay);\n\t\tif (currentStep.shk",
    "this.particleManager.render(prevStep, currentStep, t, this.renderer, this.isReplay);\n\t\tif (false && currentStep.shk");
  // Howler v2 wants src as an array
  src = src.replaceAll(/src:\s*GameResources\.soundStrings\.([a-zA-Z0-9_]+)/g, "src: [GameResources.soundStrings.$1]");
  src = src.replaceAll(/src:\s*soundURI/g, "src: [soundURI]");
  src = src.replace(/\}\);\s*$/, "}\n");
  return src;
}

function buildBox2d(code) {
  return `// AUTO-GENERATED from raw/Box2DModuleGJMod.js — do not edit.
let __captured = null;
const define = (...a) => { const f = a[a.length - 1]; __captured = typeof f === "function" ? f() : f; };
define.amd = {};
const module = { exports: {} };
const exports = module.exports;
const __win = (typeof globalThis !== "undefined" ? globalThis : {});

(function () {
${code}
}).call(__win);

const __mod = (module.exports && Object.keys(module.exports).length) ? module.exports : null;
const __ns = __captured || __mod || __win.Box2D || __win.box2d;
const box2d = (__ns && __ns.Dynamics) ? __ns : { Dynamics: __ns };
export default box2d;
`;
}

// --from <dir>: build from local copies you already have (e.g. an alpha2s.js
// saved from the browser console). Expects <dir>/alpha2s.js and
// <dir>/Box2DModuleGJMod.js — put the latter either flat or in
// <dir>/physics/box2dweb/.
const fromIdx = process.argv.indexOf("--from");
const FROM = fromIdx >= 0 ? process.argv[fromIdx + 1] : null;

console.log(FROM ? `using local client files from ${FROM}` : "fetching bonk.io client assets into engine/vendor/ …");
mkdirSync(RAW, { recursive: true });

for (const [remote, local] of FILES) {
  const target = join(RAW, local);
  if (existsSync(target)) { console.log(`  ${local} already present`); continue; }
  if (FROM) {
    const cands = [join(FROM, local), join(FROM, "physics", "box2dweb", local), join(FROM, "js", local)];
    const hit = cands.find(c => existsSync(c));
    if (!hit) throw new Error(`--from: could not find ${local} under ${FROM}`);
    copyFileSync(hit, target);
    console.log(`  copied ${hit}`);
    continue;
  }
  const text = await fetchFirst(MIRRORS, remote);
  writeFileSync(target, text);
}

console.log("building ESM wrappers …");
const core = buildCore(readFileSync(join(RAW, "alpha2s.js"), "utf8"));

// A build without the boot anchor compiles but never returns from the factory,
// so it silently disables the whole engine. Refuse to clobber a working copy
// with it: keeping someone's engine beats "upgrading" them into a broken tree.
const CORE = join(VENDOR, "bonk-core.mjs");
const NO_BOOT = "//:noboot";
if (core.includes(NO_BOOT) && existsSync(CORE) && !readFileSync(CORE, "utf8").includes(NO_BOOT)) {
  const backup = CORE + ".bak";
  copyFileSync(CORE, backup);
  writeFileSync(join(VENDOR, "bonk-core.2026.mjs"), core);
  if (!process.argv.includes("--force")) {
    console.log("  the downloaded client is a 2026-style build (no boot anchor) — it cannot");
    console.log(`  boot, so the existing working engine was kept (backed up to ${backup.replace(process.cwd() + "/", "")},`);
    console.log(`  new build written to engine/vendor/bonk-core.2026.mjs). Use --force to overwrite anyway.`);
    process.exit(0);
  }
  console.log("  --force: overwriting the working engine with the 2026 build (it will not boot)");
}
writeFileSync(CORE, core);
const box = buildBox2d(readFileSync(join(RAW, "Box2DModuleGJMod.js"), "utf8"));
writeFileSync(join(VENDOR, "box2d.esm.js"), box);

console.log(`done: engine/vendor/bonk-core.mjs (${(core.length / 1024).toFixed(0)} KB), ` +
            `engine/vendor/box2d.esm.js (${(box.length / 1024).toFixed(0)} KB)`);
console.log("verify with:  node tests/test_engine.mjs");
