// Dump a JSON trace of one arena for offline rendering (docs/demo.gif).
import { writeFileSync } from "node:fs";
import { createEngine, BonkVecEnv } from "./env_js.mjs";
import { realArena } from "./maps/load.mjs";

const [arenaArg = "classic", ticksArg = "420", outArg = "runs/trace.json"] = process.argv.slice(2);
const core = await createEngine();
const env = new BonkVecEnv(core, {
  numEnvs: 1, numPlayers: 5, learners: 0, arena: arenaArg, maxTicks: 100000, spawnJitter: 0,
});
env.reset();
const frames = [];
const snapMap = env.mapSnapshot(0);
for (let t = 0; t < Number(ticksArg); t++) {
  env.step([[0]]);
  const s = env.snapshot(0);
  const liveBodies = env.envs[0].state.physics.bodies.map(b => b ? {
    p: [+b.p[0].toFixed(4), +b.p[1].toFixed(4)], a: +(b.a ?? 0).toFixed(5), fx: b.fx,
  } : null);
  frames.push({
    tick: t, bodies: liveBodies,
    discs: s.discs.map(d => d ? { x: +d.x.toFixed(3), y: +d.y.toFixed(3), a: +d.a.toFixed(3), heavy: d.heavy, vigor: d.vigor, mass: +d.mass.toFixed(2) } : null),
    deaths: (s.deaths ?? []).filter(d => (d.f ?? 0) <= 1).map(d => ({ x: +d.x.toFixed(2), y: +d.y.toFixed(2), m: d.m })),
  });
}
writeFileSync(outArg, JSON.stringify({ arena: snapMap.name, ppm: snapMap.ppm,
  shapes: snapMap.shapes, fixtures: snapMap.fixtures, bodies: snapMap.bodies,
  stage: { w: 730, h: 500 }, frames }));
console.log(`wrote ${outArg}: ${frames.length} frames, arena=${snapMap.name}`);
