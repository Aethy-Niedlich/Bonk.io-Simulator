// Render the trained dribble policy on the real court to a PNG sequence.
//   node rl/render_dribble.mjs <frames_dir> [frames]
// A tiny hand-written forward pass of the trained MLP keeps this dependency-free
// (the weights are exported by rl/export_policy.py).
import { createEngine, BonkVecEnv } from "../engine/env_js.mjs";
import { createCanvas } from "@napi-rs/canvas";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";

const dir = process.argv[2] ?? "runs/dribble_frames";
const NF = Number(process.argv[3] ?? 90);
const W = readFileSync(process.argv[4] ?? "runs/dribble_policy.json", "utf8");
const P = JSON.parse(W);
mkdirSync(dir, { recursive: true });

const core = await createEngine();
const env = new BonkVecEnv(core, { numEnvs: 1, numPlayers: 2, learners: 1, arena: "real",
  maxTicks: 900, goalsOnly: true, teamMode: true, objective: "dribble", bot: { noise: 0.1 }, seed: 5 });
const act = (o) => {
  let x = o;
  for (let l = 0; l < P.layers.length; l++) {
    const { W: w, b } = P.layers[l];
    const y = new Array(b.length).fill(0);
    for (let i = 0; i < b.length; i++) {
      let s = b[i];
      for (let j = 0; j < x.length; j++) s += x[j] * w[i][j];
      y[i] = s;
    }
    x = l === P.layers.length - 1 ? y : y.map(v => Math.max(0, v));   // tanh below if needed
    if (l < P.layers.length - 1 && P.act === "tanh") x = x.map(v => Math.tanh(v));
  }
  return x.indexOf(Math.max(...x));
};

let obs = env.reset()[0];
const cv = createCanvas(720, 480), ctx = cv.getContext("2d");
for (let f = 0; f < NF; f++) {
  const e0 = env.envs[0];
  const st = e0.A.state, ppm = st.physics.ppm;
  const ball = st.physics.bodies[e0.ballBody];
  // draw
  ctx.fillStyle = "#7fb3d5"; ctx.fillRect(0, 0, 720, 480);
  const S = 720 / (61.2);
  const px = (x) => x * S, py = (y) => (y - 16) * S;
  ctx.fillStyle = "#e8d9a0"; ctx.fillRect(0, py(34.2), 720, 480 - py(34.2));
  ctx.fillStyle = "#f2f2f2"; ctx.fillRect(px(30.35), py(20.8), 3, py(34.2) - py(20.8));   // net
  ctx.beginPath(); ctx.arc(px(ball.p[0]), py(ball.p[1]), 7, 0, 7); ctx.fillStyle = "#fff"; ctx.fill();
  ctx.strokeStyle = "#333"; ctx.stroke();
  for (const d of st.discs) {
    if (!d) continue;
    ctx.beginPath(); ctx.arc(px(d.x), py(d.y), 6, 0, 7);
    ctx.fillStyle = d.team === 3 ? "#e74c3c" : "#2e86de"; ctx.fill();
  }
  const tgt = e0.ballTarget;
  ctx.strokeStyle = "#00d68f"; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(px(tgt[0]), py(tgt[1]), 14, 0, 7); ctx.stroke();
  ctx.fillStyle = "#123"; ctx.font = "14px sans-serif";
  ctx.fillText(`dribble target`, 12, 22);
  writeFileSync(`${dir}/f${String(f).padStart(4, "0")}.png`, cv.toBuffer("image/png"));
  const a = act(obs[0]);
  const out = env.stepWithObs([[a], [0]]);
  obs = out.obs[0];
}
console.log(`wrote ${NF} frames to ${dir}`);
process.exit(0);
