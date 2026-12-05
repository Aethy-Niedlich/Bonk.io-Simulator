// The only test that runs the page in a real browser.
//
// The Node harness cannot catch this class of bug: bonk's `PlayerRenderer.move()`
// reads `prevStep.discs[i].x` with no guard (unlike `render()`), so the frame
// after a respawn throws and web/bonk-player.mjs swallows it — the arena freezes
// and draws nothing for that frame. It also cannot catch the opposite problem,
// where a client-side "hold the last good step" guard keeps a dead ball on
// screen and suppresses bonk's death burst.
//
// So: drive the shipped page in Chromium and assert on what the renderer did.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const PORT = 8097;

// Playwright is not a dependency of this project: it (and its Chromium build) can
// disappear between sessions while node_modules is rebuilt. Resolve it from the
// usual places, including a global install, and SKIP loudly rather than pass.
function loadPlaywright() {
  const { execSync } = require("node:child_process");
  const tries = ["playwright", "/home/user/node_modules/playwright/index.js"];
  try {
    const root = execSync("npm root -g", { encoding: "utf8" }).trim();
    tries.push(`${root}/playwright/index.js`);
  } catch { /* no npm */ }
  for (const p of tries) {
    try { return require(p); } catch { /* keep looking */ }
  }
  return null;
}

const pw = loadPlaywright();
test("browser: deaths never skip a frame and never leave a dead ball behind",
  { skip: pw ? false : "playwright not installed" }, async (t) => {
  const srv = spawn("node", ["server.mjs"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await t.after(() => srv.kill());

  // wait for the server
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/api/debug`)).ok) break; } catch { /* not up */ }
    await new Promise(r => setTimeout(r, 100));
  }

  const browser = await pw.chromium.launch({ args: ["--no-sandbox", "--use-gl=swiftshader"] });
  await t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  // 1) count skipped render frames, 2) sample what was drawn against the state
  await page.addInitScript(() => {
    window.__SKIP = [];
    window.__S = [];
    const ce = console.debug;
    console.debug = (...a) => {
      if (String(a[0]).includes("frame skipped")) window.__SKIP.push(String(a[1] ?? ""));
      return ce.apply(console, a);
    };
    // filled by the page after each render, so a sample can never show a step
    // that has not been drawn yet (which is what a racing timer reports)
    window.__BONK_SAMPLE = (s) => { if (window.__S.length < 6000) window.__S.push(s); };
  });
  await page.goto(`http://127.0.0.1:${PORT}/?arena=classic`, { waitUntil: "load" });
  await page.waitForSelector("#bonkbox canvas", { timeout: 20000 });

  // Collect real rendered frames for ~8 s.
  await page.waitForTimeout(8000);
  const r = await page.evaluate(() => {
    const s = window.__S.slice(20);
    const gaps = s.slice(1).map((x, i) => x.at - s[i].at);
    const sorted = [...gaps].sort((a, b) => a - b);
    const live = s.filter(x => x.discs.some(Boolean));
    return {
      frames: s.length,
      skipped: window.__SKIP.length,
      skippedMsg: window.__SKIP[0] ?? null,
      // every frame: what was drawn must match what the server sent
      mismatches: live.filter(x => x.discs.join() !== x.graphics.slice(0, x.discs.length).join()).length,
      deathsSeen: s.filter(x => x.particles > 0).length,
      maxParticles: Math.max(0, ...s.map(x => x.particles)),
      medianMs: +(sorted[sorted.length >> 1] ?? 0).toFixed(1),
      p99Ms: +(sorted[Math.floor(sorted.length * 0.99)] ?? 0).toFixed(1),
      maxMs: +(sorted[sorted.length - 1] ?? 0).toFixed(1),
      slowFrames: gaps.filter(g => g > 100).length,
      maxDrawMs: +Math.max(0, ...s.map(x => x.ms)).toFixed(1),
    };
  });
  await page.close();
  console.log("browser stats:", JSON.stringify(r));

  assert.equal(errors.length, 0, `page errors: ${errors.join(" | ")}`);
  assert.ok(r.frames > 100, `only ${r.frames} frames rendered — the arena never started`);
  assert.equal(r.skipped, 0, `bonk renderer skipped ${r.skipped} frames: ${r.skippedMsg}`);
  assert.equal(r.mismatches, 0,
    `${r.mismatches}/${r.frames} frames drew a different disc set than the server sent ` +
    `(a dead ball left on screen)`);
  assert.ok(r.deathsSeen > 0, "no death burst was ever rendered — deaths are not animated");
  // The reported freeze: the arena must not hitch on death frames.
  assert.ok(r.maxDrawMs < 100, `a frame took ${r.maxDrawMs} ms to draw`);
});
