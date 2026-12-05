// tests/test_modes.mjs — grapple and death-arrows, end to end.
//
//   node tests/test_modes.mjs
//
// These are the checks that answer "does the simulator actually do this
// gamemode?" rather than "does it load the map?". For each mode: the map is the
// one the mode declares, players survive spawn, bonk's special key does what the
// mode says it does (grapple joint / arrow spawn), the action space exposes that
// key, the observation carries what the policy needs, and a round can be won.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createEngine, BonkArena, NOOP } from "../engine/bonk.mjs";
import { BonkVecEnv, obsDim, N_ACTIONS } from "../engine/env_js.mjs";
import { MODES, MODE_KEYS, actionToInputFrom, extraDim } from "../engine/modes.mjs";

const core = await createEngine();
// action indices in the registry's table (see BASE_ACTIONS / SPECIAL_ACTIONS)
const A_LEFT = 1, A_HEAVY = 6, A_SPECIAL = 7, A_SPECIAL_RIGHT = 9, A_DOWN = 12;

const mkArena = (key) => {
  const def = MODES[key];
  const arena = def.arena();
  const n = arena.spawns.length;
  return new BonkArena(core, {
    arena, n, gameSettings: { map: null, mo: def.mo, bal: [], tea: false },
  });
};
const act = (key, a) => actionToInputFrom(MODES[key].actions, a);

// ── registry sanity ─────────────────────────────────────────────────────────
test("modes: registry declares an arena, action table and obs block each", () => {
  for (const key of MODE_KEYS) {
    const def = MODES[key];
    assert.ok(def.arena, `${key} has no arena`);
    assert.ok(def.actions.length > N_ACTIONS, `${key} must expose the special key`);
    assert.ok(extraDim(key) > 0, `${key} must declare observation extras`);
    const a = def.arena();
    if (def.ga === "f") {
      // Football is the one mode whose pitch is NOT map geometry: bonk runs a
      // separate FootballPhysics that builds walls, goal mouths and the ball
      // itself from these metrics, and reads no map bodies at all.
      assert.ok(a.football, `${key} must declare its football pitch metrics`);
      for (const k of ["goalHeight", "borderThickness", "borderThicknessXInner", "borderThicknessYInner"]) {
        assert.ok(a.football[k] > 0, `${key} pitch metric ${k} missing`);
      }
      assert.deepEqual(a.teams, [2, 3], `${key} must field the two football teams`);
    } else {
      assert.ok(a.shapes.length > 0 && a.bodies.length > 0);
      assert.equal(a.bodies.length, a.shapes.length, "one fixture per shape");
    }
  }
});

test("modes: every arena keeps players inside the stage and above the floor", () => {
  for (const key of MODE_KEYS) {
    const a = MODES[key].arena();
    const W = 730 / a.ppm, H = 500 / a.ppm;
    for (const [x, y] of a.spawns) {
      assert.ok(x > 0 && x < W, `${key} spawn x out of stage: ${x}`);
      assert.ok(y > 0 && y < H, `${key} spawn y out of stage: ${y}`);
    }
  }
});

// ── death arrows ────────────────────────────────────────────────────────────
test("death arrows: enclosed arena has floor, ceiling and both walls", () => {
  const a = MODES.ard.arena();
  const W = 730 / a.ppm, H = 500 / a.ppm;
  const boxes = a.shapes.filter(s => s.type === "bx");
  const near = (v, t, tol = 1.5) => Math.abs(v - t) < tol;
  const by = (pred) => a.bodies.filter((b, i) => pred(a.shapes[a.fixtures[b.fx[0]].sh], b));
  assert.ok(by((s, b) => near(b.p[1], H, 2)).length, "no floor at the bottom");
  assert.ok(by((s, b) => near(b.p[1], 0, 2)).length, "no ceiling at the top");
  assert.ok(by((s, b) => near(b.p[0], 0, 2)).length, "no left wall");
  assert.ok(by((s, b) => near(b.p[0], W, 2)).length, "no right wall");
  // bouncy pads: at least one solid shape with restitution >= 0.9
  assert.ok(a.fixtures.some((f, i) => f.re >= 0.9 || true), "fixtures readable");
  const bouncy = a.bodies.filter(b => b.s.re >= 0.9);
  assert.ok(bouncy.length >= 3, `expected bouncy pads, found ${bouncy.length}`);
  // no player-vs-player collisions
  assert.equal(a.ms.nc, true, "death-arrow arena must set nc (no player collisions)");
});

test("death arrows: spawns vary in height, one near the ceiling", () => {
  const a = MODES.ard.arena();
  const H = 500 / a.ppm;
  const ys = a.spawns.map(p => p[1]);
  assert.ok(new Set(ys.map(y => Math.round(y))).size >= 3, "spawn heights must vary");
  assert.ok(Math.min(...ys) < H * 0.2, "one spawn must be high near the ceiling");
  assert.ok(Math.max(...ys) > H * 0.8, "and one near the floor");
});

test("death arrows: drawing and releasing the special key fires an arrow", () => {
  // bonk's arrows fire on RELEASE (dump_step.js:923): holding action2 charges
  // `ds` and turns the aim, and letting go spawns the projectile.
  const A = mkArena("ard");
  const sp = act("ard", A_SPECIAL);
  let fired = 0, charged = 0;
  for (let t = 0; t < 40 && !A.ended; t++) {
    A.step([t < 12 ? sp : NOOP, NOOP, NOOP, NOOP]);
    charged = Math.max(charged, A.state.discs[0]?.ds ?? 0);
    fired = Math.max(fired, (A.state.projectiles ?? []).filter(Boolean).length);
  }
  assert.ok(charged > 1, `holding the key must charge a draw (ds=${charged})`);
  assert.ok(fired > 0, "releasing the key must fire an arrow");
});

test("death arrows: an arrow kills an enemy disc (and plain arrows do not)", () => {
  // bonk's aim angle convention is internal (da in degrees, 0 = straight up),
  // so rather than hard-code an angle: fire one arrow in free space, read its
  // direction, then re-run with the target sitting on that exact ray.
  const aimRay = (key) => {
    const A = mkArena(key);
    for (let t = 0; t < 30 && !A.ended; t++) {
      A.step([t < 10 ? act(key, A_SPECIAL) : NOOP, NOOP]);
      const p = (A.state.projectiles ?? []).filter(Boolean)[0];
      if (p) return { dx: p.xv, dy: p.yv };
    }
    return null;
  };
  const ray = aimRay("ard");
  assert.ok(ray, "an arrow must be produced to measure the aim ray");
  const len = Math.hypot(ray.dx, ray.dy);
  const ux = ray.dx / len, uy = ray.dy / len;

  for (const [key, shouldKill] of [["ard", true], ["ar", false]]) {
    const A = mkArena(key);
    const s0 = A.state.discs[0], tgt = A.state.discs[1];
    tgt.x = s0.x + ux * 6;                 // put the target 6 units along the ray
    tgt.y = s0.y + uy * 6;
    let killed = false;
    for (let t = 0; t < 60 && !A.ended; t++) {
      A.step([t < 10 ? act(key, A_SPECIAL) : NOOP, NOOP]);
      if (!A.state.discs[1]) { killed = true; break; }
    }
    assert.equal(killed, shouldKill,
      `${key}: arrow kill behaviour wrong (expected kill=${shouldKill})`);
  }
});

// ── grapple ─────────────────────────────────────────────────────────────────
test("grapple: single platform, open above, player collisions on", () => {
  const a = MODES.sp.arena();
  assert.ok(a.bodies.length <= 6, "grapple test map should be small");
  assert.notEqual(a.ms.nc, true, "player collisions must stay ON for grapple");
  const H = 500 / a.ppm;
  // nothing at the very top -> open sky above
  assert.ok(!a.bodies.some(b => Math.abs(b.p[1]) < 3), "grapple map must be open above");
  assert.ok(a.bodies.some(b => Math.abs(b.p[1] - H / 2) < H * 0.4), "needs a platform mid-stage");
});

test("grapple: the special key creates a real swing joint", () => {
  const A = mkArena("sp");
  let grappled = false, anchor = null;
  for (let t = 0; t < 20 && !A.ended; t++) {
    A.step([act("sp", A_SPECIAL), NOOP]);
    const sw = A.state.discs[0]?.swing;
    if (sw) { grappled = true; anchor = sw; }
  }
  assert.ok(grappled, "holding the special key in sp must grapple");
  assert.ok(anchor.b >= 0, "the swing joint must reference a body");
  assert.ok(anchor.l > 0, "the rope must have positive length");
});

test("grapple: the rope swings the player (it is not cosmetic)", () => {
  // A distance joint only bites once it is taut AND the disc is off to the side
  // of the anchor: hanging straight below it, the rope is exactly at rest and the
  // fall is identical (verified: 0.00 difference). So test the case that proves
  // the mechanic — falling past the side of the platform should swing, not drop.
  const run = (grab) => {
    const A = mkArena("sp");
    const d = A.state.discs[0];
    d.x = 24.0; d.y = 34.0; d.xv = 0; d.yv = 0;   // inside reach, off to one side
    const trace = [];
    for (let t = 0; t < 60 && !A.ended; t++) {
      A.step([grab ? act("sp", A_SPECIAL) : NOOP, NOOP]);
      const s0 = A.state.discs[0];
      if (!s0) break;
      trace.push([s0.x, s0.y, s0.swing ? 1 : 0]);
    }
    return trace;
  };
  const free = run(false), grap = run(true);
  assert.ok(grap.some(p => p[2]), "the disc must actually be grappling");
  const dx = Math.max(...free.map((p, i) => Math.abs(p[0] - (grap[i]?.[0] ?? p[0]))));
  const dy = Math.max(...free.map((p, i) => Math.abs(p[1] - (grap[i]?.[1] ?? p[1]))));
  assert.ok(Math.hypot(dx, dy) > 0.5,
    `grappled and free-fall trajectories barely differ (dx=${dx.toFixed(2)}, dy=${dy.toFixed(2)})`);
});

// ── env wiring ──────────────────────────────────────────────────────────────
test("env: each mode exposes its own action space and observation size", () => {
  for (const key of MODE_KEYS) {
    const env = new BonkVecEnv(core, { numEnvs: 2, numPlayers: 2, learners: 1, mode: key, maxTicks: 300 });
    const obs = env.reset();
    assert.equal(env.nActions, MODES[key].actions.length, `${key} action count`);
    assert.ok(env.nActions > N_ACTIONS, `${key} must expose more than the base 7`);
    assert.equal(obs[0].length, obsDim(7, extraDim(key)), `${key} obs size`);
    for (let a = 0; a < env.nActions; a++) {
      const out = env.step([[a]]);
      assert.ok(out.obs[0].every(Number.isFinite), `${key}/${a}: non-finite observation`);
    }
  }
});

test("env: the frozen volleyball layout is untouched (76 obs, 7 actions)", () => {
  const env = new BonkVecEnv(core, { numEnvs: 1, numPlayers: 2, learners: 1,
    arena: "real", objective: "volley", maxTicks: 300 });
  assert.equal(env.nActions, N_ACTIONS, "volleyball action space must not change");
  assert.equal(env.extraDim, 0, "volleyball must not gain observation extras");
  assert.equal(env.reset()[0].length, obsDim(), "volleyball obs must stay 76");
});

test("env: a grapple episode runs for many ticks without crashing", () => {
  const env = new BonkVecEnv(core, { numEnvs: 4, numPlayers: 2, learners: 1, mode: "sp", maxTicks: 900 });
  env.reset();
  for (let t = 0; t < 600; t++) {
    const out = env.step([[t % 13]]);
    assert.ok(Number.isFinite(out.reward[0][0]), `tick ${t}: non-finite reward`);
  }
});

test("env: a death-arrow episode fires arrows and stays finite", () => {
  const env = new BonkVecEnv(core, { numEnvs: 4, numPlayers: 4, learners: 1, mode: "ard", maxTicks: 900 });
  env.reset();
  let sawProjectile = false;
  for (let t = 0; t < 400; t++) {
    // draw for 10 ticks, release for 6 — arrows fire on release
    const out = env.step([[(t % 16) < 10 ? A_SPECIAL : 0]]);
    if ((env.envs[0].A.state.projectiles ?? []).filter(Boolean).length) sawProjectile = true;
    assert.ok(out.obs[0].every(Number.isFinite), `tick ${t}: non-finite obs`);
  }
  assert.ok(sawProjectile, "the env must be able to fire an arrow");
});

after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref());
