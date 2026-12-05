// Render a trained gamemode policy playing, using bonk.io's own renderer.
//
//   node rl/render_mode.mjs <mode> <policy.json> <frames> <outdir> [ticksPerFrame]
//
// e.g. node rl/render_mode.mjs sp runs/sp1_policy.json 120 runs/frames_sp 3
//      node rl/render_mode.mjs v runs/v2_policy.json 90 runs/frames_v2 3 4
//      node rl/render_mode.mjs f runs/f9_policy.json 90 runs/frames_f9 4 6
//
// football renders through FootballCanvasHandler and plays until the clock, so a
// goal appears mid-clip rather than ending it.
//
// The policy is the exported MLP from rl/export_policy.py (plain JSON, so no
// torch here). Slot 0 is driven by the network; the other slots use the same
// in-engine scripted bot the training run used as its opponent.
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bootHeadless, makeHandler, makePlayers } from "../engine/render_bonk.mjs";
import { BonkVecEnv } from "../engine/env_js.mjs";
import { MODES } from "../engine/modes.mjs";

const [mode = "sp", policyPath, framesArg = "120", outDir = "runs/frames_mode", tpfArg = "3",
       playersArg = ""] = process.argv.slice(2);
if (!policyPath) { console.error("usage: render_mode.mjs <mode> <policy.json> <frames> <outdir> [tpf] [players]"); process.exit(1); }

const P = JSON.parse(readFileSync(policyPath, "utf8"));
const frames = Number(framesArg), tpf = Number(tpfArg);
const def = MODES[mode];
const n = Number(playersArg || (mode === "ard" ? 4 : mode === "f" ? 6 : mode === "v" ? 4 : 2));

// The exported JSON holds four layers: two hidden bodies, the 13-way policy
// head, then the 1-unit value head. Walking all four and taking the argmax of
// the last one returns NaN-soup (the value head has one output, so `argmax`
// is -1 and every action collapses to 0) — that bug made a trained policy look
// like it never pressed a key. Actions come from the policy head only.
const policyHead = (o) => {
  let h = o;
  for (let l = 0; l < P.layers.length - 2; l++) {      // hidden layers only
    const { W, b } = P.layers[l];
    h = Array.from({ length: b.length }, (_, i) =>
      Math.max(0, b[i] + W[i].reduce((s, v, j) => s + v * h[j], 0)));
  }
  const { W, b } = P.layers[P.layers.length - 2];       // policy head (n_actions)
  return Array.from({ length: b.length }, (_, i) =>
    b[i] + W[i].reduce((s, v, j) => s + v * h[j], 0));
};
const argmaxAction = (o) => {
  const logits = policyHead(o);
  return logits.indexOf(Math.max(...logits));
};

const boot = await bootHeadless();
const env = new BonkVecEnv(boot.core, {
  numEnvs: 1, numPlayers: n, learners: 1, mode, arena: def.mode ?? undefined,
  maxTicks: 600, frameSkip: 1, seed: 7,
});
env.reset();
const st0 = env.envs[0].state;
const players = makePlayers(n, st0.discs.map(d => d?.team ?? 0));
// Football draws with a different handler (FootballCanvasHandler) and has no
// `physics` blob, so the arcade handler throws `reading 'bro'` on it.
const isFb = mode === "f";
const R = makeHandler(boot, { players, isReplay: true, football: isFb });
mkdirSync(outDir, { recursive: true });

let shots = 0, ropeTicks = 0, prevSwing = false, grapples = 0, seenArrows = new Set();
let goals = 0, fouls = 0, ballTicks = 0;   // football: goals / ball contact ticks
const action = [0];
for (let f = 0; f < frames; f++) {
  for (let k = 0; k < tpf; k++) {
    const o = env.obsFor(0);
    if (o) action[0] = argmaxAction(Array.from(o));
    const out = env.step([action]);
    if (isFb) {
      const sc = env.envs[0].A.football?.state?.scores ?? [];
      if (out.info?.[0]?.footballGoal) goals++;
      const b = env.envs[0].A.football?.state?.ball, me2 = env.envs[0].A.football?.state?.discs?.[0];
      if (b && me2 && Math.hypot(b.x - me2.x, b.y - me2.y) < 2.4) ballTicks++;
      if (out.info?.[0]?.roundOver) fouls++;
    }
    const d = env.envs[0].A.state.discs[0];
    if (d?.swing) { ropeTicks++; if (!prevSwing) grapples++; }
    prevSwing = !!d?.swing;
    // count *new* arrows, not how many are alive at once (arrows are short-lived,
    // so a max-concurrent counter reports one shot for a whole barrage)
    const live = (env.envs[0].A.state.projectiles ?? []).filter(Boolean);
    const keys = new Set(live.map((p, i) => `${i}:${p.t0 ?? 0}:${p.did ?? -1}`));
    for (const k of keys) if (!seenArrows.has(k)) shots++;
    seenArrows = keys;
  }
  const A = env.envs[0].A;
  A.state.rc = 0;                       // one round: keep bonk's graphics built once
  R.draw(A.state, { gameSettings: { bal: [], tea: isFb, mo: def.mo, ga: def.ga ?? "b" }, stepIndex: f });
  writeFileSync(join(outDir, `f${String(f).padStart(3, "0")}.png`), R.toPNG());
}
console.log(`wrote ${frames} frames to ${outDir} (mode=${mode}, players=${n})`);
console.log(`policy behaviour: grapples=${grapples}, ropeTicks=${ropeTicks}, arrows=${shots}`);
if (isFb) console.log(`policy behaviour: goals=${goals}, ballContactTicks=${ballTicks}, roundEnds=${fouls}`);
process.exit(0);
