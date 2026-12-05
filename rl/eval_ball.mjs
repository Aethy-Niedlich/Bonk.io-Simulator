// Scripted-policy evaluation for the volleyball court.
//
//   node rl/eval_ball.mjs [--envs 8] [--ticks 900]
//
// Runs three hand-written learners against the scripted volley bots and reports
// the thing that actually matters — where the ball ends up — so a training run
// can be judged against a floor (stall), a ceiling (chaser) and noise (random).
import { createEngine, BonkVecEnv } from "../engine/env_js.mjs";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const ENVS = arg("envs", 8), TICKS = arg("ticks", 900), NP = arg("players", 2);
const core = await createEngine();

const POLICIES = {
  stall: () => () => 0,
  random: (seed) => (t) => ((t * 2654435761 + seed * 40503) >>> 0) % 7,
  chaser: () => (t, st, me, ball) => {
    if (!me || !ball) return 0;
    const dx = ball.p[0] - me.x, dy = ball.p[1] - me.y;
    const dir = me.team === 3 ? 1 : -1;
    // stand on the far side of the ball so the shove goes forward
    const aim = ball.p[0] - dir * 1.4;
    const ax = aim - me.x;
    if (Math.abs(ax) < 0.5) {
      if (dy < -1.0 && Math.abs(me.yv) < 0.6) return 3;      // jump into it
      if (Math.abs(dx) < 1.6 && me.a1a > 400) return 6;      // heavy shove
      return 0;
    }
    return ax > 0 ? 2 : 1;
  },
};

const results = [];
for (const [name, make] of Object.entries(POLICIES)) {
  const env = new BonkVecEnv(core, {
    numEnvs: ENVS, numPlayers: NP, learners: 1, arena: "real", maxTicks: 600,
    goalsOnly: true, teamMode: true, objective: "ball", bot: { noise: 0.12 },
  });
  env.reset();
  const pol = make(7);
  let adv = 0, n = 0, toThem = 0, toUs = 0, touches = 0, ret = 0, rounds = 0, ballTravel = 0;
  const prevX = {};
  for (let t = 0; t < TICKS; t++) {
    const acts = [];
    for (let e = 0; e < ENVS; e++) {
      const st = env.envs[e].state;
      const ball = st.physics?.bodies?.[env.envs[e].ballBody];
      const me = st.discs[0];
      acts.push([pol(t, st, me, ball)]);
    }
    const out = env.stepWithObs(acts);
    for (let e = 0; e < ENVS; e++) {
      const inf = out.info[e];
      if (!inf?.ball) continue;
      const st = env.envs[e].state;
      const myTeam = st.discs[0]?.team ?? 3;
      const dir = myTeam === 3 ? 1 : -1;
      adv += dir * inf.ball.ahead; n++;
      if (inf.ball.cross !== 0) (Math.sign(inf.ball.cross) === dir ? toThem++ : toUs++);
      if (inf.ball.hitter === 0) touches++;
      const bx = env.envs[e].state.physics.bodies[env.envs[e].ballBody]?.p?.[0];
      if (bx !== undefined && prevX[e] !== undefined) ballTravel += Math.abs(bx - prevX[e]);
      if (bx !== undefined) prevX[e] = bx;
      ret += out.reward[e][0];
      if (inf.roundOver) rounds++;
    }
  }
  results.push({ policy: name, ballAdvantage: +(adv / Math.max(1, n)).toFixed(3),
    crossedToThem: toThem, crossedToUs: toUs, learnerTouches: touches, ballTravel: +ballTravel.toFixed(0),
    returnPerTick: +(ret / (TICKS * ENVS)).toFixed(4), rounds });
  env.close?.();
}

console.log(`volleyball eval — ${ENVS} arenas x ${TICKS} ticks, ${NP} players, learner = slot 0\n`);
console.table(results);
const st = results.find(r => r.policy === "stall");
const ch = results.find(r => r.policy === "chaser");
console.log(`\nchaser advantage - stall advantage = ${(ch.ballAdvantage - st.ballAdvantage).toFixed(3)}`);
console.log(ch.ballAdvantage > st.ballAdvantage + 0.05
  ? "=> playing the ball is measurably better than standing still: the objective is learnable"
  : "=> no signal difference yet: reward or contact model still needs work");
process.exit(0);
