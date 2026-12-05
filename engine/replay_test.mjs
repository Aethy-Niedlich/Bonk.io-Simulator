// engine/replay_test.mjs
//
// Fidelity check: replay a REAL recorded bonk.io match through the extracted
// engine and confirm it is deterministic.
//
//   node engine/replay_test.mjs
//
// The fixture is a decoded real replay (450 ticks, 5 players, map "Volleyball")
// containing bonk's genuine starting state, game settings and packed inputs.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import box2d from "./vendor/box2d.esm.js";
import { loadBonkCore } from "./core/physics-loader.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "..", "tests", "fixtures", "real_replay.json");

// bonk's Map.halfUnserialize: base64 -> sparse inputs[id][step], bitmask keys
function unpackInputs(b64) {
  const buf = Buffer.from(b64, "base64");
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = 0;
  const inputs = [];
  const n = dv.getUint16(p, false); p += 2;
  for (let i = 0; i < n; i++) {
    const id = dv.getUint16(p, false); p += 2;
    const step = dv.getUint32(p, false); p += 4;
    const b = dv.getUint8(p); p += 1;
    (inputs[id] ??= [])[step] = {
      left: !!(b & 1), right: !!(b & 2), up: !!(b & 4),
      down: !!(b & 8), action: !!(b & 16), action2: !!(b & 32),
    };
  }
  return inputs;
}

const rec = JSON.parse(readFileSync(FIXTURE, "utf8")).decoded;
const steps = unpackInputs(rec.inputs);
const core = await loadBonkCore({ box2d, headless: true });

function run() {
  const physics = new core.Physics();
  physics.constructor.world = null;              // fresh Box2D world
  let state = structuredClone(rec.startingState);
  const cur = [], trail = [];
  for (let s = 0; s < rec.es; s++) {
    for (let id = 0; id < steps.length; id++) {
      const per = steps[id];
      if (!per) continue;
      for (let k = per.length - 1; k >= 0; k--) if (per[k] && k <= s) { cur[id] = per[k]; break; }
    }
    state = physics.step(state, cur.slice(), undefined, 30, rec.gameSettings, 1);
    if (!state) { console.log(`step ${s}: step() returned null`); return null; }
    if (s % 30 === 0) trail.push(state.discs.map(d => d ? `${d.x.toFixed(1)},${d.y.toFixed(1)}` : "-").join(" | "));
    if (state.fte === 0) { console.log(`round ended at step ${s}`); break; }
  }
  return { state, trail };
}

const t0 = performance.now(); const a = run(); const t1 = performance.now();
const b = run(); const t2 = performance.now();

console.log(`\n${rec.es} ticks x ${steps.length} players in ${(t1 - t0).toFixed(1)} ms ` +
            `(${((t1 - t0) / rec.es).toFixed(3)} ms/tick)`);
console.log(`map: ${rec.mn} by ${rec.ma}   deterministic: ${JSON.stringify(a.state.discs) === JSON.stringify(b.state.discs)}`);
console.log("\npositions every 30 ticks (x,y per player):");
for (const t of a.trail) console.log("  " + t);
