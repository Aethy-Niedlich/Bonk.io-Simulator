// Render one rally of the trained volleyball policy on the real court.
//   node rl/render_volley.mjs runs/volley_frames 120
import { createEngine, BonkVecEnv } from "../engine/env_js.mjs";
import { createCanvas } from "@napi-rs/canvas";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";

const dir = process.argv[2] ?? "runs/volley_frames";
const NF = Number(process.argv[3] ?? 120);
const P = JSON.parse(readFileSync("runs/volley_policy.json", "utf8"));
mkdirSync(dir, { recursive: true });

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
const fwd = (o) => {
  const logits = policyHead(o);
  return logits.indexOf(Math.max(...logits));
};

const core = await createEngine();
const env = new BonkVecEnv(core, { numEnvs: 1, numPlayers: 2, learners: 1, arena: "real",
  maxTicks: 600, goalsOnly: true, teamMode: true, objective: "volley", bot: { noise: 0 }, seed: 3 });
let obs = env.reset()[0];
const cv = createCanvas(900, 420), ctx = cv.getContext("2d");
const S = 900 / 61.2, px = (x) => x * S, py = (y) => (y - 18) * S;

for (let f = 0; f < NF; f++) {
  const e0 = env.envs[0], st = e0.A.state;
  const ball = st.physics.bodies[e0.ballBody];
  ctx.fillStyle = "#8ec5e8"; ctx.fillRect(0, 0, 900, 420);
  ctx.fillStyle = "#efdcae"; ctx.fillRect(0, py(34.2), 900, 420 - py(34.2));
  ctx.fillStyle = "#f4f4f4"; ctx.fillRect(px(30.35), py(20.8), 3, py(34.2) - py(20.8));
  // court halves tint
  ctx.fillStyle = "rgba(46,134,222,0.06)"; ctx.fillRect(0, py(34.2) - 40, px(30.35), 40);
  ctx.fillStyle = "rgba(231,76,60,0.06)"; ctx.fillRect(px(30.35), py(34.2) - 40, 900 - px(30.35), 40);
  for (const d of st.discs) {
    if (!d) continue;
    ctx.beginPath(); ctx.arc(px(d.x), py(d.y), 7, 0, 7);
    ctx.fillStyle = d.team === 3 ? "#e74c3c" : "#2e86de"; ctx.fill();
    ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.5; ctx.stroke();
  }
  ctx.beginPath(); ctx.arc(px(ball.p[0]), py(ball.p[1]), 9, 0, 7);
  ctx.fillStyle = "#fff"; ctx.fill(); ctx.strokeStyle = "#333"; ctx.lineWidth = 2; ctx.stroke();
  ctx.fillStyle = "#0b2239"; ctx.font = "bold 15px sans-serif";
  ctx.fillText("bonk.io volleyball — learned policy (blue) vs scripted bot (red)", 14, 26);
  writeFileSync(`${dir}/f${String(f).padStart(4, "0")}.png`, cv.toBuffer("image/png"));
  obs = env.stepWithObs([[fwd(obs[0])], [0]]).obs[0];
}
console.log(`wrote ${NF} frames -> ${dir}`);
process.exit(0);
