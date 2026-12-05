// tests/test_bundle.mjs — the SHIPPED browser bundle, as the page runs it.
//
//   node tests/test_bundle.mjs
//
// Why this file exists: two football bugs shipped while the Node suite was green,
// because engine/render_bonk.mjs installs its own PIXI filters and a fuller TWEEN
// stub before bonk-core is imported. The browser has neither, so the page threw
//   PIXI.filters.DropShadowFilter is not a constructor   (goal/countdown graphics)
//   f1263v18.removeAll is not a function                 (countdown tween group)
// and the football switch failed. Anything that only exists in the Node harness
// is invisible to tests that boot through that harness, so this file evaluates
// engine/bundle/bonk-browser.js exactly the way a <script> tag would: no mocks.
import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { installDomShim, decorateCanvas } from "../engine/dom_shim.mjs";
import { createCanvas } from "@napi-rs/canvas";

const HERE = new URL("..", import.meta.url).pathname;

describe("browser bundle", () => {
  after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 100).unref());

  // The bundle declares `var BONKBROWSER` at file scope and uses window/document
  // immediately, so it has to be run as a classic script after the DOM shim.
  const shim = installDomShim({ width: 730, height: 500 });
  const script = readFileSync(HERE + "engine/bundle/bonk-browser.js", "utf8");
  vm.runInThisContext(script + "\n;globalThis.BONKBROWSER = BONKBROWSER;");
  const B = globalThis.BONKBROWSER;
  B.setupGame({ width: 730, height: 500, quality: 1 });

  test("the bundle boots and exposes bonk's renderers", () => {
    assert.ok(B, "the bundle must define window.BONKBROWSER");
    assert.ok(B.core.CanvasHandler, "CanvasHandler");
    assert.ok(B.core.FootballCanvasHandler, "FootballCanvasHandler");
    assert.ok(B.getRenderer()?.view, "a renderer with a canvas view");
  });

  test("every PIXI filter bonk constructs exists (no pixi-filters on the page)", () => {
    const core = readFileSync(HERE + "engine/vendor/bonk-core.mjs", "utf8");
    const used = [...new Set([...core.matchAll(/PIXI\.filters\.([A-Za-z]+)/g)].map(m => m[1]))];
    assert.ok(used.length >= 5, `expected bonk to use several filters, found ${used.length}`);
    for (const name of used) {
      assert.equal(typeof globalThis.PIXI.filters[name], "function",
        `PIXI.filters.${name} must be constructible in the browser bundle`);
    }
  });

  test("TWEEN implements what bonk's countdown calls", () => {
    const g = new globalThis.TWEEN.Group();
    for (const m of ["removeAll", "add", "remove", "update"]) {
      assert.equal(typeof g[m], "function", `TWEEN.Group needs ${m}()`);
    }
    for (const curve of ["Quadratic", "Cubic", "Quartic", "Sinusoidal"]) {
      assert.ok(globalThis.TWEEN.Easing[curve]?.InOut, `TWEEN.Easing.${curve}.InOut`);
    }
  });

  test("FootballCanvasHandler renders a football step (this is what the switch does)", () => {
    const players = [0, 1, 2, 3].map(i => ({
      userName: "bot " + i, guest: false, level: 1, ping: 20, ready: true, tabbed: false,
      team: i < 2 ? 2 : 3, avatar: { bc: 0x0776fe, layered: false, layers: [] },
    }));
    const ch = new B.core.FootballCanvasHandler(shim.container, true);
    ch.setPlayerArray(players);
    // A football step is {ppm, discshape...}: no `physics` blob, and the ball has
    // to exist because render() reads prevStep.ball.x.
    const step = {
      ppm: 11, ni: false, fte: -1, ftu: -1, lscr: -1, sts: null,
      scores: [0, 0, 0, 0], ball: { x: 30, y: 20, a: 0 },
      discs: players.map((p, i) => ({ x: 6 + i * 18, y: 20, a: 0, av: 0, team: p.team, totalRadius: 1, a1a: 1000 })),
    };
    ch.render(step, step, 1, { bal: [], tea: true, mo: "f", ga: "f" }, [], 0);
    if (ch.foregroundFader) ch.foregroundFader.visible = false;
    const stage = ch.stage ?? ch.__root;
    assert.ok(stage, "the football handler must expose a stage to draw");
    B.getRenderer().render(stage);
    const png = B.getRenderer().view.toBuffer("image/png");
    assert.ok(png.length > 1000, "the football frame must be a real image");
  });

  test("CanvasHandler renders an arcade step and draws the mode visuals", () => {
    const arena = B.ARENAS.classic(12);
    const players = [0, 1].map(i => ({
      userName: "bot " + i, guest: false, level: 1, ping: 20, ready: true, tabbed: false,
      team: i ? 3 : 2, avatar: { bc: 0x0776fe, layered: false, layers: [] },
    }));
    const ch = new B.core.CanvasHandler(shim.container, true);
    ch.setPlayerArray(players);
    // an authored arena has no spawn discs; defaultSpawns() makes them
    const discs = B.defaultSpawns(2).map((d, i) => ({ ...d, team: players[i].team, ds: 0, da: 0, vt: 0, a1a: 1000, ni: true, swing: null }));
    const step = {
      physics: { shapes: arena.shapes, fixtures: arena.fixtures, joints: arena.joints, bro: arena.bro, ss: arena.ss, ppm: 12, bodies: arena.bodies },
      discs, players: players.map((p, i) => ({ i, team: p.team })), capZones: arena.capZones ?? [],
      projectiles: [], discDeaths: [], rc: 0, fte: -1, ftu: -1, rl: 0, sts: null,
      dontInterpolate: false, shk: { x: 0, y: 0 },
    };
    ch.render(step, step, 1, { bal: [], tea: true, mo: "ar", ga: "b" }, [], 0);
    if (ch.foregroundFader) ch.foregroundFader.visible = false;
    B.getRenderer().render(ch.stage);
    assert.ok(ch.discGraphics.filter(Boolean).length === discs.length, "every disc must get a renderer");
    assert.ok(ch.arrowGraphics, "the arrow graphic array must exist in ar mode");
  });
});
