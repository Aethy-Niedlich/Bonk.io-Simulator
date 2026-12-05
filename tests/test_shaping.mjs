// tests/test_shaping.mjs — the gamemode reward shaping, which is what stopped
// every mode training to the same degenerate policy.
//
//   node tests/test_shaping.mjs
//
// History this guards against:
//   * `sp1` scored 100 % eval win by standing still in the middle of the
//     platform and never pressing Z (a 600-tick timeout goes to whoever is
//     closest to centre), so nothing paid for the mechanic.
//   * paying *per tick of arrow draw* made "hold the key forever, never
//     release" the best policy: the bow never fired.
//   * removing the dense draw signal entirely left the policy never learning to
//     press the key (0.8 arrows/episode).
//
// So: real mechanic use must out-earn the degenerate alternatives, and the
// floor-hug (Z held while standing on the platform, anchor 0.4 units away) must
// earn nothing at all.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createEngine } from "../engine/bonk.mjs";
import { BonkVecEnv } from "../engine/env_js.mjs";

const core = await createEngine();

// Grapple anchors are in the body's own frame, so the rope length is the
// distance from the disc to the anchor point on the platform.
const anchorLen = (st, d) => {
  const b = st.physics.bodies[d.swing.b];
  const a = b.a ?? 0, c = Math.cos(a), s = Math.sin(a);
  const [lx, ly] = d.swing.p;
  return Math.hypot(b.p[0] + lx * c - ly * s - d.x, b.p[1] + lx * s + ly * c - d.y);
};

function rollout(mode, players, ticks, actFn, seed = 5) {
  const env = new BonkVecEnv(core, {
    numEnvs: 1, numPlayers: players, learners: 1, mode,
    maxTicks: ticks, frameSkip: 1, seed,
  });
  env.reset();
  let ret = 0, rope = 0, real = 0, travel = 0, arrows = 0, prev = null;
  const seen = new Set();
  for (let t = 0; t < ticks; t++) {
    const out = env.step([[actFn(t, env)]]);
    ret += out.reward[0][0] ?? 0;
    const st = env.envs[0].A.state, d = st.discs?.[0];
    if (!d) { prev = null; seen.clear(); continue; }
    if (d.swing) { rope++; if (anchorLen(st, d) >= 1.0) real++; }
    if (prev) travel += Math.hypot(d.x - prev.x, d.y - prev.y);
    prev = { x: d.x, y: d.y };
    const live = (st.projectiles ?? []).filter(Boolean);
    const keys = new Set(live.map((p, i) => `${i}:${p.t0 ?? 0}:${p.did ?? -1}`));
    for (const k of keys) if (!seen.has(k)) arrows++;
    seen.clear(); for (const k of keys) seen.add(k);
  }
  return { ret, rope, real, travel, arrows };
}

// leaves the platform, then holds Z and swings on the rope
const grappler = (t, env) => {
  const d = env.envs[0].A.state.discs?.[0];
  if (!d) return 0;
  if (d.swing) return Math.floor(t / 25) % 2 ? 8 : 9;
  if (t % 120 < 60) return 1;
  if (t % 120 < 75) return 3;
  return 7;
};

test("grapple: a real swinger out-earns standing still", () => {
  const camper = rollout("sp", 2, 900, () => 0);
  const swing = rollout("sp", 2, 900, grappler);
  assert.equal(camper.real, 0, "a no-op bot must never have a real rope");
  assert.ok(swing.real > 100, `scripted grappler should hold real ropes, got ${swing.real}`);
  assert.ok(swing.ret > camper.ret + 5,
    `swinging (${swing.ret.toFixed(2)}) must clearly out-earn camping (${camper.ret.toFixed(2)})`);
});

test("grapple: holding Z while standing on the platform earns nothing extra", () => {
  const camper = rollout("sp", 2, 900, () => 0);
  const floorHug = rollout("sp", 2, 900, () => 7);
  // Z grapples the platform under your feet: 0.4 units, below the 1.0 threshold
  assert.ok(floorHug.rope > 800, `the floor-hug should still produce swing state, got ${floorHug.rope}`);
  assert.equal(floorHug.real, 0, "a floor-hug is not a grapple");
  assert.ok(Math.abs(floorHug.ret - camper.ret) < 1e-6,
    `floor-hug (${floorHug.ret.toFixed(2)}) must equal camping (${camper.ret.toFixed(2)})`);
});

test("arrows: releasing the bow out-earns holding the key forever", () => {
  const hold = rollout("ard", 4, 900, () => 7, 9);
  const fire = rollout("ard", 4, 900, (t) => (t % 40 < 30 ? 7 : 0), 9);
  assert.equal(hold.arrows, 0, "never releasing means never firing");
  assert.ok(fire.arrows >= 8, `the fire cycle should land real shots, got ${fire.arrows}`);
  assert.ok(fire.ret > hold.ret * 2,
    `firing (${fire.ret.toFixed(2)}) must beat holding (${hold.ret.toFixed(2)}) by 2x`);
  // and the draw term alone must not pay for a full episode of holding
  assert.ok(hold.ret < 5, `holding forever should stay cheap, got ${hold.ret.toFixed(2)}`);
});

after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref());
