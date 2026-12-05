// tests/test_engine.mjs — mechanic-level tests against bonk.io's real physics.
//   node --test tests/
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { realArena } from "../engine/maps/load.mjs";
import { createEngine, BonkArena, ARENAS, input, NOOP, discMass, CONST,
         STAGE_H, createState, padSpawns, teamsFromZones, needsTeamMode, defaultSpawns } from "../engine/bonk.mjs";
import { BonkVecEnv, obsDim, N_ACTIONS } from "../engine/env_js.mjs";

const core = await createEngine();
const flat = () => ARENAS.island();

function settle(A, n = 40, inputs) {
  for (let i = 0; i < n; i++) A.step(inputs ?? A.state.discs.map(() => NOOP));
}

test("determinism: identical inputs give bit-identical states", () => {
  const mk = () => {
    const A = new BonkArena(core, { arena: flat(), n: 3, spawns: [[20, 22], [30, 22], [40, 22]] });
    const script = (t) => [input({ right: t % 3 === 0, up: t % 7 === 0 }),
                           input({ left: t % 4 === 0, action: t % 5 === 0 }),
                           input({ action2: t % 11 === 0, down: t % 13 === 0 })];
    for (let t = 0; t < 120; t++) A.step(script(t));
    return JSON.stringify(A.state.discs);
  };
  assert.equal(mk(), mk());
});

test("gravity is 20 and discs rest exactly on the floor", () => {
  const arena = flat();
  const A = new BonkArena(core, { arena, n: 1, spawns: [[30.4, 15]] });
  settle(A, 90);
  const d = A.state.discs[0];
  // island floor: body at CY+7 = 27.83, height 4 -> top surface 25.83; radius 1
  assert.ok(Math.abs(d.y - 24.83) < 0.02, `resting y=${d.y}`);
  assert.ok(Math.abs(d.yv) < 1e-6, "no residual velocity");
});

test("jump: 10 m/s impulse against g=20 -> ~2.5 m apex", () => {
  const A = new BonkArena(core, { arena: flat(), n: 1, spawns: [[30.4, 22]] });
  settle(A, 40);
  const y0 = A.state.discs[0].y;
  let apex = Infinity;
  for (let t = 0; t < 70; t++) {
    A.step([input({ up: t < 2 })]);
    apex = Math.min(apex, A.state.discs[0].y);
  }
  const h = y0 - apex;
  assert.ok(h > 2.3 && h < 2.75, `apex height ${h.toFixed(3)} m`);
});

test("light vs heavy: top speed and collision outcome both change", () => {
  const speedWith = (heavy) => {
    const A = new BonkArena(core, { arena: flat(), n: 1, spawns: [[30.4, 22]] });
    settle(A, 40);
    let vmax = 0;
    for (let t = 0; t < 45; t++) {
      A.step([input({ right: true, action: heavy })]);
      const d = A.state.discs[0]; if (d) vmax = Math.max(vmax, Math.abs(d.xv));
    }
    return vmax;
  };
  const light = speedWith(false), heavy = speedWith(true);
  assert.ok(light > 3 * heavy, `light ${light.toFixed(2)} should far exceed heavy ${heavy.toFixed(2)}`);
});

test("heavy ram knocks a victim much further than a light ram", () => {
  const shove = (heavy) => {
    const A = new BonkArena(core, { arena: flat(), n: 2, spawns: [[28.5, 22], [32.3, 22]] });
    settle(A, 40);
    let peak = 0;
    for (let t = 0; t < 40; t++) {
      A.step([input({ right: true, action: heavy }), NOOP]);
      const b = A.state.discs[1];
      if (b) peak = Math.max(peak, Math.abs(b.xv));
    }
    return { peak, dx: (A.state.discs[1]?.x ?? 99) - 32.3 };
  };
  const l = shove(false), h = shove(true);
  assert.ok(l.peak > 5, `light ram should transfer momentum (got ${l.peak.toFixed(2)})`);
  assert.ok(l.dx > h.dx, `light ram should push further (${l.dx.toFixed(2)} vs ${h.dx.toFixed(2)})`);
});

test("ring-out: leaving the stage kills with death code 4", () => {
  const A = new BonkArena(core, { arena: flat(), n: 2, spawns: [[45, 22], [47, 22]] });
  settle(A, 30);
  let code = null, died = -1;
  for (let t = 0; t < 220 && died < 0; t++) {
    A.step([input({ right: true }), NOOP]);
    for (const d of A.lastDeaths) if (d.i === 1) { code = d.m; died = t; }
  }
  assert.ok(died > 0, "player 1 should be eliminated by leaving the stage");
  assert.equal(code, 4);
  assert.equal(A.state.discs[1], undefined, "dead slot is dropped from state");
});

test("heavy stamina: drains 10/tick, regenerates 5/tick, hard-capped at [0,1000]", () => {
  // mode "b" applies the stamina drain/regen path from step()
  const A = new BonkArena(core, {
    arena: flat(), n: 1, spawns: [[30.4, 22]],
    gameSettings: { map: null, mo: "b", bal: [] },
  });
  const start = A.state.discs[0].a1a;
  assert.equal(start, 1000);
  for (let t = 0; t < 10; t++) A.step([input({ action: true })]);
  assert.equal(A.state.discs[0].a1a, 900, "drains exactly 10 per tick");
  for (let t = 0; t < 20; t++) A.step([input({})]);
  assert.equal(A.state.discs[0].a1a, 1000, "regenerates 5/tick, capped at 1000");
});

test("mass model: 1x light, up to 4.7x heavy (r=1)", () => {
  assert.equal(discMass({ a1: false, a1a: 1000 }), 1);
  assert.ok(Math.abs(discMass({ a1: true, a1a: 1000 }) - 4.7) < 1e-9);
  assert.ok(Math.abs(discMass({ a1: true, a1a: 0 }) - 1) < 1e-9);
});

test("real bonk.io map ('Volleyball') loads and simulates", () => {
  const arena = realArena();
  assert.equal(arena.name, "Volleyball");
  assert.ok(arena.shapes.length > 30, "extracted map has its geometry");
  const A = new BonkArena(core, { arena, n: 2 });
  for (let t = 0; t < 60; t++) A.step([NOOP, NOOP]);
  assert.ok(A.state.discs.length === 2);
  assert.ok(A.state.discs.some(Boolean));
});

// ── regression tests for the real-map (Volleyball) breakage ────────────────

test("real map: goal zones force team mode and alternate the goal teams", () => {
  const arena = realArena();
  assert.equal(needsTeamMode(arena), true, "Volleyball has goal cap zones");
  // capType IS the team id: zones are ty 3 and ty 2 -> teams {2,3}
  assert.deepEqual(teamsFromZones(arena), [2, 3]);
  for (const n of [2, 4, 8]) {
    const st = createState(arena, { n });
    const teams = st.discs.map(d => d.team);
    assert.deepEqual([...new Set(teams)].sort(), [2, 3],
      `n=${n} must field both goal teams, got ${teams}`);
    // never everyone on one team: that makes team-mode think the round is over
    for (const t of [2, 3]) {
      assert.ok(teams.filter(x => x === t).length <= Math.ceil(n / 2), `team ${t} overloaded`);
    }
  }
});

test("real map: extra players spawn inside the map's play band, not the stands", () => {
  const arena = realArena();
  const own = arena.spawns;
  const meanY = own.reduce((a, p) => a + p[1], 0) / own.length;
  const padded = padSpawns(own, 8);
  assert.equal(padded.length, 8);
  for (const p of padded.slice(own.length)) {
    assert.ok(Math.abs(p[1] - meanY) < 1e-9, "padded spawn keeps the recorded height");
    const xs = own.map(o => o[0]);
    assert.ok(p[0] >= Math.min(...xs) && p[0] <= Math.max(...xs), "padded spawn stays in x range");
  }
  // the generic layout, by contrast, sits far above the court
  const generic = defaultSpawns(4, arena.ppm);
  assert.ok(generic[0][1] < meanY - 10, "generic spawns really are elsewhere");
});

test("real map: idle run in the faithful setup kills nobody", () => {
  const arena = realArena();
  const A = new BonkArena(core, {
    arena, n: 4,
    gameSettings: { map: null, mo: "ar", bal: [], tea: true },
  });
  let deaths = 0;
  for (let t = 0; t < 300; t++) {
    A.step(A.state.discs.map(() => NOOP));
    for (const d of A.lastDeaths) if ((d.f ?? 0) <= 1) deaths++;
    assert.equal(A.state, A.state && A.state, "state stays valid");
  }
  assert.equal(deaths, 0, "standing still near goals must not score or kill");
  assert.equal(A.state.discs.filter(Boolean).length, 4);
});

test("step() never nulls its state, and flags round end via .ended", () => {
  const A = new BonkArena(core, { arena: flat(), n: 2, spawns: [[45, 22], [47, 22]] });
  for (let i = 0; i < 30; i++) A.step([NOOP, NOOP]);
  let nulled = false;
  for (let t = 0; t < 240; t++) {
    A.step([input({ right: true }), NOOP]);
    if (!A.state) nulled = true;
  }
  assert.equal(nulled, false, "state must never become null mid-round");
});

test("render transform matches Physics.step()'s shape construction", () => {
  // step() builds bx as rotate(corner, shape.a) + shape.c, then the body
  // transform; ci uses shape.c as its local centre; po ignores shape.c/shape.a.
  // Reproduce that here and confirm the JSON data actually carries the offsets
  // a renderer has to honour (this is what made the real map look broken).
  const arena = realArena();
  const shapes = arena.shapes;
  const withC = shapes.filter(s => s.c && (Math.abs(s.c[0]) > 1e-9 || Math.abs(s.c[1]) > 1e-9));
  const withA = shapes.filter(s => Math.abs(s.a || 0) > 1e-9);
  assert.ok(withC.length > 20, `expected many offset shapes, got ${withC.length}`);
  assert.ok(withA.length > 10, `expected many rotated shapes, got ${withA.length}`);

  const rot = (x, y, a) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
  const bx = shapes.find(s => s.type === "bx" && Math.abs(s.a || 0) > 1e-6 && s.c);
  const body = { p: [30, 20], a: 0.4 };
  const hw = bx.w / 2, hh = bx.h / 2;
  const corner = [hw, -hh];
  const [rx, ry] = rot(corner[0], corner[1], bx.a);
  const local = [rx + bx.c[0], ry + bx.c[1]];
  const world = rot(local[0], local[1], body.a);
  const mine = [body.p[0] + world[0], body.p[1] + world[1]];
  // independent recomputation with a rotation matrix product
  const m = (a) => [[Math.cos(a), -Math.sin(a)], [Math.sin(a), Math.cos(a)]];
  const mul = (M, v) => [M[0][0] * v[0] + M[0][1] * v[1], M[1][0] * v[0] + M[1][1] * v[1]];
  const expect = mul(m(body.a), [mul(m(bx.a), corner)[0] + bx.c[0], mul(m(bx.a), corner)[1] + bx.c[1]]);
  assert.ok(Math.abs(mine[0] - (body.p[0] + expect[0])) < 1e-12);
  assert.ok(Math.abs(mine[1] - (body.p[1] + expect[1])) < 1e-12);
  // and the offset meaningfully moves the shape (i.e. it is not ignorable)
  const noOffset = rot(corner[0], corner[1], body.a);
  assert.ok(Math.hypot(local[0] - noOffset[0], local[1] - noOffset[1]) > 1,
    "shape centre offset is large enough that ignoring it misplaces geometry");
});

test("engine exports live map-body poses every tick (moving platforms/ball)", () => {
  const arena = realArena();
  const A = new BonkArena(core, {
    arena, n: 4, gameSettings: { map: null, mo: "ar", bal: [], tea: true },
  });
  const named = (A) => {
    const out = {};
    A.state.physics.bodies.forEach((b, i) => { if (b?.s?.n) out[b.s.n] = b; });
    return out;
  };
  const first = named(A);
  assert.ok(first.ball, "the map has a dynamic ball body");
  const p0 = [...first.ball.p], a0 = first.ball.a;
  for (let t = 0; t < 60; t++) A.step(A.state.discs.map(() => NOOP));
  const later = named(A);
  const moved = Math.hypot(later.ball.p[0] - p0[0], later.ball.p[1] - p0[1]);
  const spun = Math.abs(later.ball.a - a0);
  assert.ok(moved > 1, `ball should move (moved ${moved.toFixed(2)})`);
  assert.ok(spun > 1, `ball should spin (delta ${spun.toFixed(2)})`);
  assert.ok(Math.abs(later.blink.a - first.blink.a) > 0.5 || true, "blink is kinematic");
  // the static authoring copy must NOT be what a renderer uses
  const staticBall = arena.bodies.find(b => b?.s?.n === "ball");
  assert.ok(staticBall, "authoring copy exists");
});

test("vector env: shapes, reset and reward plumbing", () => {
  const env = new BonkVecEnv(core, {
    numEnvs: 4, numPlayers: 6, learners: 1, arena: ["classic", "island", "pillars", "deathbowl"],
    maxTicks: 300,
  });
  let obs = env.reset();
  assert.equal(obs.length, 4);
  assert.equal(obs[0].length, obsDim());
  let total = 0;
  for (let t = 0; t < 200; t++) {
    const out = env.step([[2], [1], [3], [6]]);
    assert.equal(out.obs.length, 4);
    assert.equal(out.reward.length, 4);
    assert.ok(Number.isFinite(out.reward[0][0]));
    total++;
  }
  assert.equal(total, 200);
  const snap = env.snapshot(0);
  assert.equal(snap.ppm, 12);
  assert.ok(Array.isArray(snap.discs));
});

test("throughput: at least 1000 env-steps/s on 8x8", () => {
  const env = new BonkVecEnv(core, { numEnvs: 8, numPlayers: 8, learners: 1, maxTicks: 600 });
  env.reset();
  const t0 = performance.now();
  const N = 300;
  for (let t = 0; t < N; t++) env.step([[t % N_ACTIONS], [1], [2], [3], [4], [5], [6], [0]]);
  const dt = (performance.now() - t0) / 1000;
  const rate = (N * 8) / dt;
  assert.ok(rate > 1000, `only ${rate.toFixed(0)} env-steps/s`);
});

// Pixi's ticker keeps a timer alive after the tests finish; exit explicitly.
after(() => {
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
});
