// engine/bridge.mjs
//
// Line-delimited JSON bridge: Python <-> bonk.io's real physics.
//   node engine/bridge.mjs
// Requests (one JSON object per line on stdin), each with a unique "id".
// Responses are one JSON object per line on stdout with the same "id".
//
//   {id, cmd:"make", cfg:{numEnvs,numPlayers,learners,arena,maxTicks,reward,bot,...}}
//   {id, cmd:"reset"}
//   {id, cmd:"step",   a:[[act,...],...], ff:8}
//   {id, cmd:"snapshot", e:0}
//   {id, cmd:"map", e:0}
//   {id, cmd:"ping"}
//
// Actions are ints in [0,7) (see ACTIONS in env_js.mjs). With ff=1 the env runs
// one physics tick per call (30 Hz); with ff=8 it holds the action for 8 ticks
// (~4 decisions/s), which is what the training loop uses.

import { createEngine, BonkVecEnv, obsDim, N_ACTIONS } from "./env_js.mjs";

const core = await createEngine();
let env = null;

const compact = (f) => Array.from(f);   // Float32Array -> plain array on the wire
const compactObs = (obs) => obs.map(compact);
const write = (o) => process.stdout.write(JSON.stringify(o) + "\n");

function handle(req) {
  switch (req.cmd) {
    case "make": {
      env = new BonkVecEnv(core, req.cfg ?? {});
      // Report the *env's* sizes, not the module defaults: a gamemode (grapple,
      // arrows) widens both the observation and the action space, and the
      // Python side sizes its policy head from these numbers.
      return { ok: true, dim: env.observationSize ?? obsDim(),
               nact: env.nActions ?? N_ACTIONS, mode: env.modeKey ?? null,
               M: env.M, learners: env.learners };
    }
    case "reset": {
      const obs = env.reset();
      return { ok: true, obs: compactObs(obs), dim: obs[0]?.length ?? 0 };
    }
    case "step": {
      const out = req.ff && req.ff > 1 ? env.stepFast(req.a, req.ff) : env.stepWithObs(req.a);
      return {
        ok: true, obs: out.obs.map(compact), reward: out.reward, done: out.done,
        info: out.info.map(i => (i ? {
          tick: i.tick, alive: i.alive, winner: i.winner, roundOver: i.roundOver,
          goals: i.goals?.length ?? 0, conceded: i.conceded?.length ?? 0,
          zones: i.zones ?? [],
          ball: i.ball ?? null,           // {ahead,cross,hitter,landed,landedHalf,...}
          deaths: i.deaths ?? [],
        } : null)),
      };
    }
    case "snapshot": return { ok: true, snap: env.snapshot(req.e ?? 0) };
    case "teams": return { ok: true, teams: env.teams };
    case "map": return { ok: true, map: env.mapSnapshot(req.e ?? 0) };
    case "ping": return { ok: true, ...(env ? { dim: obsDim(), nact: N_ACTIONS } : {}) };
    default: return { ok: false, error: "unknown cmd " + req.cmd };
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let req;
    try { req = JSON.parse(line); } catch (e) { write({ id: null, ok: false, error: "bad json" }); continue; }
    try {
      const res = handle(req);
      write({ id: req.id, ...res });
    } catch (e) {
      write({ id: req.id, ok: false, error: String(e && e.stack || e) });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
write({ id: 0, ok: true, ready: true, dim: obsDim(), nact: N_ACTIONS });
