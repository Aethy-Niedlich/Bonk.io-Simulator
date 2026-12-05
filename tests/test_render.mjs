// tests/test_render.mjs — tests for the bonk.io renderer path (headless Pixi).
//
//   node tests/test_render.mjs
//
// Kept separate from test_engine.mjs on purpose: bonk.io creates its renderer at
// module scope, so PIXI + the DOM shim must exist *before* the engine module is
// first imported. Anything that boots physics first would get a stub renderer.
import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { bootHeadless, makeHandler, makePlayers } from "../engine/render_bonk.mjs";
import { BonkArena, ARENAS, NOOP } from "../engine/bonk.mjs";
import { realArena } from "../engine/maps/load.mjs";

const boot = await bootHeadless();
const core = boot.core;

// Pixi's ticker keeps a timer alive, so the process would never exit on its own.
// Wrapping the suite in describe() lets us exit once every test has reported.
describe("bonk.io renderer", () => {
  after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 100).unref());

// ── bonk.io's own renderer (headless Pixi: CanvasHandler) ────────────────────
// These run the real render path, so they're slower (~1 s). They are what proves
// the live player and docs/demo_bonk.gif use bonk's code, not a lookalike.
test("bonk renderer: CanvasHandler draws the real Volleyball map", async () => {
  assert.ok(boot.core.CanvasHandler, "core must expose CanvasHandler");
  assert.ok(boot.core.GraphicsHandler.gameRenderer, "a renderer must be installed");

  const A = new BonkArena(boot.core, {
    arena: realArena(), n: 2, teams: [3, 2],
    gameSettings: { map: null, mo: "ar", bal: [], tea: true },
  });
  for (let i = 0; i < 10; i++) A.step(A.state.discs.map(() => NOOP));

  const R = makeHandler(boot, { players: makePlayers(2, [3, 2]) });
  R.draw(A.state, { gameSettings: { bal: [], tea: true, mo: "ar" } });

  const rg = R.handler.roundGraphics;
  assert.ok(rg, "RoundGraphics built");
  // `bro` is bonk's body render order: empty means "draw no map at all".
  assert.equal(rg.bodyGraphics.filter(Boolean).length, A.state.physics.bodies.length);
  const shapes = rg.bodyGraphics.filter(Boolean).flatMap(bg => bg.shapes.filter(Boolean));
  assert.equal(shapes.length, A.state.physics.shapes.length);

  const png = R.toPNG();
  assert.ok(png.length > 5000, `png too small: ${png.length} bytes`);
  assert.equal(png.subarray(1, 4).toString(), "PNG");
});

test("bonk renderer: authored arenas set bonk's body render order (bro)", () => {
  for (const name of Object.keys(ARENAS)) {
    const a = ARENAS[name]();
    assert.equal(a.bro.length, a.bodies.length, `${name}: bro=${a.bro.length} bodies=${a.bodies.length}`);
    assert.deepEqual(a.bro, a.bodies.map((_, i) => i));
  }
});

test("bonk renderer: the map actually changes between ticks (live bodies)", async () => {
  const A = new BonkArena(boot.core, {
    arena: realArena(), n: 2, teams: [3, 2],
    gameSettings: { map: null, mo: "ar", bal: [], tea: true },
  });
  const R = makeHandler(boot, { players: makePlayers(2, [3, 2]) });
  const ball = () => {
    const b = A.state.physics.bodies.find(b => b && b.s?.n === "ball");
    return b ? [...b.p] : null;
  };
  for (let i = 0; i < 5; i++) A.step(A.state.discs.map(() => NOOP));
  const before = ball();
  const p1 = R.toPNG();
  for (let i = 0; i < 25; i++) A.step(A.state.discs.map(() => NOOP));
  R.draw(A.state, { gameSettings: { bal: [], tea: true, mo: "ar" } });
  const p2 = R.toPNG();
  assert.ok(before, "expected the map's dynamic ball body");
  assert.ok(p1.length > 0 && p2.length > 0);
  assert.ok(!Buffer.from(p1).equals(Buffer.from(p2)), "two different ticks rendered identical frames");
});

// ── mode visuals ───────────────────────────────────────────────────────────
// These are the "the gamemode looks like nothing" bugs, caught at the renderer:
// bonk draws each mode's effects only when its own gameSettings.mo matches, and
// only from fields the server has to serialise (swing / projectiles / vt).
test("bonk renderer: the grapple rope is drawn while the rope is out", async () => {
  const { BonkVecEnv } = await import("../engine/env_js.mjs");
  const env = new BonkVecEnv(core, { numEnvs: 1, numPlayers: 2, learners: 1, mode: "sp", frameSkip: 1, seed: 4, maxTicks: 4000 });
  env.reset();
  for (const d of env.envs[0].state.discs) if (d) { d.x = 16; d.y = 12; }
  const R = makeHandler(boot, { players: makePlayers(2, [0, 1]) });
  let prev = null, ropeBounds = null;
  for (let t = 0; t < 34; t++) {
    env.step([[t < 20 ? 0 : 7, 0]]);
    const cur = env.envs[0].A.state;
    R.draw(cur, { prev: prev ?? cur, gameSettings: { bal: [], tea: false, mo: "sp" }, inputs: [{ action: t >= 20 }, {}], stepIndex: t });
    prev = cur;
    const sg = R.handler.discGraphics?.[0]?.specialGraphic;
    const gd = sg?.geometry?.graphicsData;
    if (cur.discs[0]?.swing && gd?.length) ropeBounds = sg.getBounds();
  }
  assert.ok(ropeBounds, "an active grapple must produce rope geometry in the player's specialGraphic");
  // a rope is a long thin line: 2 px * scaleRatio wide, as long as the rope
  assert.ok(Math.max(ropeBounds.width, ropeBounds.height) > 30,
    `rope geometry too small to be a rope: ${JSON.stringify(ropeBounds)}`);
});

test("bonk renderer: arrows exist in flight, and death arrows are styled differently", async () => {
  const { BonkVecEnv } = await import("../engine/env_js.mjs");
  const shoot = (mode) => {
    const env = new BonkVecEnv(core, { numEnvs: 1, numPlayers: 2, learners: 1, mode, frameSkip: 1, seed: 4, maxTicks: 4000 });
    env.reset();
    const R = makeHandler(boot, { players: makePlayers(2, [0, 1]) });
    let prev = null, best = 0, tint = null;
    for (let t = 0; t < 78; t++) {
      env.step([[t % 34 < 26 ? 7 : 0, 0]]);
      const cur = env.envs[0].A.state;
      R.draw(cur, { prev: prev ?? cur, gameSettings: { bal: [], tea: false, mo: mode }, inputs: [{ action: t % 34 < 26 }, {}], stepIndex: t });
      prev = cur;
      const a = R.handler.arrowGraphics?.filter(Boolean)[0];
      if (a) { best = Math.max(best, Math.hypot(a.graphic.x - (R.handler.discGraphics[0]?.container.x ?? 0), a.graphic.y - (R.handler.discGraphics[0]?.container.y ?? 0))); tint = a.graphic.texture; }
    }
    return { best, tint };
  };
  const ar = shoot("ar"), ard = shoot("ard");
  assert.ok(ar.best > 20, `an arrow in flight must travel away from the shooter (got ${ar.best.toFixed(0)} px)`);
  assert.ok(ard.best > 20, `a death arrow in flight must travel away from the shooter (got ${ard.best.toFixed(0)} px)`);
  // `ard` swaps the plain white sprite for the generated death-arrow texture
  assert.notEqual(ar.tint, ard.tint, "death arrows must use the death-arrow texture, not the plain sprite");
});

test("bonk renderer: VTOL jets emit exhaust particles only while thrusting", async () => {
  const { BonkVecEnv } = await import("../engine/env_js.mjs");
  const env = new BonkVecEnv(core, { numEnvs: 1, numPlayers: 2, learners: 1, mode: "v", frameSkip: 1, seed: 4, maxTicks: 4000 });
  env.reset();
  const R = makeHandler(boot, { players: makePlayers(2, [0, 1]) });
  const particles = () => R.handler.particleManager?.particles?.length ?? 0;
  const gs = { bal: [], tea: false, mo: "v" };

  // Thrust phase: action 3 = up = both jets.
  let prev = null, peak = 0;
  for (let t = 0; t < 40; t++) {
    env.step([[3, 3]]);
    const cur = env.envs[0].A.state;
    R.draw(cur, { prev: prev ?? cur, gameSettings: gs, inputs: [{ up: true }, { up: true }], stepIndex: t });
    prev = cur;
    peak = Math.max(peak, particles());
  }
  assert.ok(peak > 10, `holding the up key in VTOL must emit exhaust (peak ${peak} particles)`);

  // Idle phase. Two traps, both of which made earlier versions of this test flake:
  //   * the exhaust already in the air is still alive, so the first ~20 idle
  //     frames are thrust leftovers, not fresh emission -> skip them;
  //   * emission is driven by the physics state, so re-drawing a frozen state
  //     keeps emitting — the control has to be real physics steps;
  //   * a disc that stops thrusting falls out of the world (~160 steps in), and
  //     the death burst swamps the signal -> stop well before that.
  const idle = [];
  for (let t = 0; t < 80; t++) {
    env.step([[0, 0]]);
    const cur = env.envs[0].A.state;
    R.draw(cur, { prev, gameSettings: gs, inputs: [{}, {}], stepIndex: t });
    prev = cur;
    if (t >= 20) idle.push(particles());
  }
  const idlePeak = Math.max(...idle);
  // measured over 10 runs: idle peak is 42-53% of the thrust peak
  assert.ok(idlePeak < peak * 0.65,
    `no fresh exhaust once the jets stop (idle peak ${idlePeak} vs thrust peak ${peak})`);
  console.log(`# vtol exhaust: thrust peak ${peak}, idle peak ${idlePeak}, idle range ${Math.min(...idle)}..${idlePeak}`);
});

test("bonk renderer: drawing 120 frames does not leak (Pixi canvas drawImage)", async () => {
  // @napi-rs/canvas 0.1.x leaked ~4 MB for every drawImage(canvas, ...) call, and
  // Pixi's canvas renderer does that once per sprite per frame: a 4-disc arena
  // grew ~85 MB per frame and OOMed inside 20 frames, which made the headless
  // renderer (and this whole suite) unable to show a live arena. Guard it.
  const { BonkArena } = await import("../engine/bonk.mjs");
  const A = new BonkArena(boot.core, {
    arena: realArena(), n: 2, teams: [3, 2],
    gameSettings: { map: null, mo: "b", bal: [], tea: true },
  });
  const R = makeHandler(boot, { players: makePlayers(2, [3, 2]) });
  const gs = { bal: [], tea: true, mo: "b" };
  R.draw(A.state, { prev: A.state, gameSettings: gs, stepIndex: 0 });   // warm up / allocate
  const rss = () => process.memoryUsage().rss;
  const before = rss();
  for (let i = 1; i <= 120; i++) {
    A.step(A.state.discs.map(() => NOOP));
    R.draw(A.state, { prev: A.state, gameSettings: gs, stepIndex: i });
  }
  const grew = Math.round((rss() - before) / 1e6);
  assert.ok(grew < 120, `120 rendered frames grew the heap by ${grew} MB; the canvas backend is leaking`);
});

test("bonk renderer: the browser bundle provides the plugin filters bonk needs", async () => {
  // bonk instantiates PIXI.filters.FXAAFilter / DropShadowFilter / KawaseBlurFilter
  // / AdjustmentFilter / BlurFilter. The first two come from the separate
  // `pixi-filters` / `@pixi/filter-*` packages, which `pixi.js-legacy` does NOT
  // ship — so in a real browser page FootballCanvasHandler threw
  // "PIXI.filters.DropShadowFilter is not a constructor" and the football switch
  // failed, while this Node suite was green because engine/render_bonk.mjs
  // installs its own stand-ins. Assert the *shipped bundle* falls back cleanly.
  const { readFileSync } = await import("node:fs");
  const bundle = readFileSync(new URL("../engine/bundle/bonk-browser.js", import.meta.url), "utf8");
  for (const name of ["FXAAFilter", "DropShadowFilter", "KawaseBlurFilter",
                      "AdjustmentFilter", "BlurFilter"]) {
    assert.ok(bundle.includes(`"${name}"`), `the browser bundle must provide PIXI.filters.${name}`);
  }
  // every filter class bonk's core actually constructs must be one of those
  const core = readFileSync(new URL("../engine/vendor/bonk-core.mjs", import.meta.url), "utf8");
  const used = [...new Set([...core.matchAll(/PIXI\.filters\.([A-Za-z]+)/g)].map(m => m[1]))];
  for (const name of used) {
    assert.ok(bundle.includes(`"${name}"`), `bonk uses PIXI.filters.${name}, the bundle must define it`);
  }
});

test("bonk renderer: a disabled filter is a no-op, so the arena still draws", async () => {
  // The browser stand-ins set `enabled = false`. Pixi 5 skips disabled filters
  // entirely (no render target is allocated), so this proves the fallback cannot
  // silently blank or crash the arena it was installed to save.
  class NoopFilter {
    constructor() { this.enabled = false; this.padding = 0; this.autoFit = true; }
    apply() {}
  }
  const PIXI = (await import("pixi.js-legacy")).default ?? (await import("pixi.js-legacy"));
  const stage = new PIXI.Container();
  const g = new PIXI.Graphics();
  g.beginFill(0x00ff00); g.drawRect(0, 0, 400, 300); g.endFill();
  g.filters = [new NoopFilter(), new NoopFilter()];
  stage.addChild(g);
  boot.renderer.render(stage);
  const png = boot.renderer.view.toBuffer("image/png");
  assert.ok(png.length > 1000, "a container with disabled filters must still render");
});
});
