// Render a match to PNG frames using bonk.io's own renderer (headless Pixi).
// The discs are driven by the scripted bot in env_js.mjs, so frames show real
// fighting rather than four players standing at their spawns.
//
//   node engine/render_frames.mjs <arena> <frames> <outdir> [ticksPerFrame]
//
// <arena> is any ARENAS key (classic, island, pillars, spinner, deathbowl) or
// "real" for the extracted Volleyball map. Writes <outdir>/f000.png … and prints
// the paths; engine/pngs_to_gif.py turns them into a GIF.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bootHeadless, makeHandler, makePlayers } from "./render_bonk.mjs";
import { BonkVecEnv } from "./env_js.mjs";

const [arenaArg = "real", framesArg = "40", outArg = "runs/bonk_frames", tpfArg = "4", policyArg = ""] =
  process.argv.slice(2);

// Optional trained policy (JSON MLP from rl/export_policy.py) drives slot 0, so
// the demo shows the learned bot on this exact court rather than a scripted one.
let POL = null;
if (policyArg) {
  const { readFileSync } = await import("node:fs");
  POL = JSON.parse(readFileSync(policyArg, "utf8"));
}
// The exported JSON holds four layers: two hidden bodies, the 13-way policy
// head, then the 1-unit value head. Walking all four and taking the argmax of
// the last one returns NaN-soup (the value head has one output, so `argmax`
// is -1 and every action collapses to 0) — that bug made a trained policy look
// like it never pressed a key. Actions come from the policy head only.
const policyHead = (o) => {
  let h = o;
  for (let l = 0; l < POL.layers.length - 2; l++) {      // hidden layers only
    const { W, b } = POL.layers[l];
    h = Array.from({ length: b.length }, (_, i) =>
      Math.max(0, b[i] + W[i].reduce((s, v, j) => s + v * h[j], 0)));
  }
  const { W, b } = POL.layers[POL.layers.length - 2];       // policy head (n_actions)
  return Array.from({ length: b.length }, (_, i) =>
    b[i] + W[i].reduce((s, v, j) => s + v * h[j], 0));
};
const polAct = (o) => {
  const logits = policyHead(o);
  return logits.indexOf(Math.max(...logits));
};
const frames = Number(framesArg), ticksPerFrame = Number(tpfArg);

const boot = await bootHeadless();
const n = Number(process.argv[7] ?? 2);   // 2 = a clean 1v1 on the court
const env = new BonkVecEnv(boot.core, {
  numEnvs: 1, numPlayers: n, learners: 0, arena: arenaArg, maxTicks: 1e9, spawnJitter: 0,
});
const tea = env.teamModeResolved;
env.reset();
const st0 = env.envs[0].state;
const players = makePlayers(n, st0.discs.map(d => d.team));
const R = makeHandler(boot, { players, isReplay: true });

const actions = Array.from({ length: n }, () => 0);
mkdirSync(outArg, { recursive: true });
for (let f = 0; f < frames; f++) {
  for (let k = 0; k < ticksPerFrame; k++) {
    if (POL) {
      const o = env.obsFor(0);
      if (o) actions[0] = polAct(o);
    }
    env.step([actions]);
  }
  const A = env.envs[0].A;
  A.state.rc = 0;   // one round: keep bonk's graphics built once
  R.draw(A.state, { gameSettings: { bal: [], tea, mo: "ar" }, stepIndex: f });
  writeFileSync(join(outArg, `f${String(f).padStart(3, "0")}.png`), R.toPNG());
}
console.log(`wrote ${frames} frames to ${outArg} (arena=${arenaArg}, tea=${tea})`);
process.exit(0);
