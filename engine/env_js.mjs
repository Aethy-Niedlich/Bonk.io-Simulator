// engine/env_js.mjs
//
// Vectorised RL environment on top of bonk.io's real physics.
//
// One process hosts M independent arenas ("envs") and N player slots each.
// Slots are either LEARNER slots (controlled from Python) or SCRIPTED BOT slots
// (driven by the in-engine policy below). Everything that is hot — stepping,
// observation assembly, reward computation, auto-reset — happens here in JS so
// only compact numbers cross the Python boundary.
//
// Action space (per learner slot), Discrete(7):
//   0 noop | 1 left | 2 right | 3 jump(up) | 4 jump+left | 5 jump+right | 6 heavy(X)
// Observations: float32 vector, see obsDim() (47 by default for 7 opponents).
// Time: 30 steps per simulated second (bonk's own stepDuration).

import { realArena, wdbArena } from "./maps/load.mjs";
import { MODES, extraDim, extraFeatures, actionToInputFrom } from "./modes.mjs";
import { createEngine, BonkArena, ARENAS, input, NOOP, discMass, CONST,
         STAGE_W, STAGE_H, needsTeamMode, teamsFromZones } from "./bonk.mjs";

export const ACTIONS = [
  {},
  { left: true },
  { right: true },
  { up: true },
  { up: true, left: true },
  { up: true, right: true },
  { action: true },
];
export const N_ACTIONS = ACTIONS.length;

export function actionToInput(a) { return input(ACTIONS[a] ?? {}); }

// ── per-mode action space ───────────────────────────────────────────────────
// The original 7 actions stay the default (the frozen volleyball policy was
// trained on exactly this table and its JSON MLP has a 7-wide output). Modes
// that need bonk's special key (grapple, arrows) use the registry's 13-action
// table instead; nothing about the old table changes.
export function actionsFor(modeKey) {
  return MODES[modeKey]?.actions ?? ACTIONS;
}
export function nActionsFor(modeKey) {
  return actionsFor(modeKey).length;
}

// ── scripted opponent ───────────────────────────────────────────────────────
// A cheap, readable policy: drift toward the nearest opponent, jump when close
// and grounded, go heavy when a collision is imminent, and steer back toward
// the stage centre when near the edge. `skill` in [0,1] scales reaction noise.
/**
 * A scripted football opponent: get behind the ball relative to your own goal
 * line, push it forward, and kick (X) when in range.
 *
 * Team 2 attacks the LEFT line (FootballPhysics increments scores[2] when the
 * ball passes the left border), team 3 attacks the right.
 */
function footballBotAction(env, i, cfg) {
  const st = env.state;
  const me = st.discs?.[i], ball = st.ball;
  if (!me || !ball) return 0;
  const ppm = st.ppm ?? 11;
  const W = STAGE_W / ppm;
  const attackDir = me.team === 2 ? -1 : 1;       // +1 pushes toward +x
  // Stand-off point: a little behind the ball on the goal side, so pushing works.
  const behind = { x: ball.x - attackDir * 1.6, y: ball.y };
  const dx = behind.x - me.x, dy = behind.y - me.y;
  const toBall = Math.hypot(ball.x - me.x, ball.y - me.y);

  // In range and roughly on the right side: kick.
  if (toBall < 1.8 && Math.sign(ball.x - me.x) === attackDir) return 6;   // action = X
  // Move toward the stand-off point (up/down kept coarse: the pitch is flat).
  const wantX = Math.abs(dx) > 0.4 ? (dx > 0 ? 2 : 1) : 0;
  const wantY = Math.abs(dy) > 1.2 ? (dy > 0 ? 12 : 3) : 0;
  if (wantX && wantY) return wantX === 2 ? (wantY === 3 ? 5 : 2) : (wantY === 3 ? 4 : 1);
  if (wantX) return wantX;
  if (wantY) return wantY;
  return 0;
}

/**
 * A scripted VTOL opponent: stay in the flyable band and hunt the nearest rival.
 *
 * Without this, `botAction` (a *grounded* combat brain) walks off the bottom of
 * an arena that has no floor: every bot plummets within ~60 ticks and a learner
 * that merely falls slower "wins" 100% of rounds. That made a non-flying `v`
 * policy look perfect on win rate while flying nothing but a dive.
 *
 * Jet semantics, measured on the rig (12 ticks of one input, +y is down):
 *   3 up            dy -2.06
 *   4 up+left       dy -0.30, dx -0.67    (lateral hover, still gains height)
 *   5 up+right      dy -0.30, dx +0.67
 *   11/12 down      dy +5.52              (dive)
 * so `4`/`5` are the only sane way to travel horizontally.
 */
function vtolBotAction(env, i, cfg) {
  const st = env.state;
  const me = st.discs?.[i];
  if (!me) return 0;
  const ppm = st.physics?.ppm ?? 12;
  const W = STAGE_W / ppm, H = STAGE_H / ppm;

  if (cfg.noise && ((env.tick * 2654435761 + i * 40503) >>> 0) % 1000 < cfg.noise * 1000) {
    return (env.tick + i) % N_ACTIONS;
  }

  const yv = me.yv ?? 0;
  const ahead = me.y + yv * 8;              // ballistic look-ahead, +y is down
  // Never leave the visible band: the bottom of the bowl is fatal.
  if (ahead > H * 0.62) return 3;           // low or falling: climb
  if (ahead < 1.5) return 12;               // nose against the top: dive back down

  let best = null, bestD = Infinity;
  for (let j = 0; j < st.discs.length; j++) {
    if (j === i || !st.discs[j]) continue;
    const o = st.discs[j];
    const d = Math.hypot(o.x - me.x, o.y - me.y);
    if (d < bestD) { bestD = d; best = o; }
  }
  if (!best) return 0;

  const dx = best.x - me.x, dy = best.y - me.y;
  if (Math.abs(dx) < 1.6 && Math.abs(dy) < 1.6) return 6;   // in range: swing
  // Correct height first (it is the thing that kills you), then close in.
  if (dy > 2 && ahead < best.y - 1) return 12;
  if (dy < -2 && ahead > best.y + 1) return 3;
  return dx > 0 ? 5 : 4;
}

function botAction(env, i, cfg) {
  const st = env.state;
  const me = st.discs[i];
  if (!me) return 0;
  const ppm = st.physics?.ppm ?? st.ppm ?? 12;
  const W = STAGE_W / ppm, H = STAGE_H / ppm;
  const cx = W / 2, cy = H / 2;

  // nearest living opponent
  let best = null, bestD = Infinity;
  for (let j = 0; j < st.discs.length; j++) {
    if (j === i || !st.discs[j]) continue;
    const o = st.discs[j];
    const d = Math.hypot(o.x - me.x, o.y - me.y);
    if (d < bestD) { bestD = d; best = o; }
  }

  // edge danger: push back toward the middle of the stage
  const edgeX = Math.abs(me.x - cx) / (W / 2);
  const nearEdge = edgeX > 0.72;

  const grounded = Math.abs(me.yv) < 0.6;
  const vigor = me.a1a;

  if (cfg.noise && ((env.tick * 2654435761 + i * 40503) >>> 0) % 1000 < cfg.noise * 1000) {
    return (env.tick + i) % N_ACTIONS;
  }
  if (nearEdge && cfg.edgeFear > 0) {
    return me.x < cx ? 2 : 1;                       // run for the centre
  }
  if (!best) return 0;
  const dx = best.x - me.x, dy = best.y - me.y;
  const facing = dx > 0 ? "right" : "left";

  // above them and grounded -> jump; close and vigorous -> slam heavy
  if (Math.abs(dx) < 2.2 && grounded && dy > 0.5 && cfg.aggression > 0.3) {
    return facing === "right" ? 5 : 4;
  }
  if (bestD < 2.6 && vigor > 350 && cfg.aggression > 0.5 && me.y < best.y) {
    return 6;                                        // heavy to win the bonk
  }
  if (Math.abs(dx) < 0.6 && Math.abs(dy) < 1.4) {
    return grounded && cfg.aggression > 0.6 ? 3 : 0;
  }
  return facing === "right" ? 2 : 1;
}

// ── volleyball bot ──────────────────────────────────────────────────────────
// A scripted opponent that actually plays the ball: intercept where the ball is
// going to be, slip to the far side of it so the hit goes toward the opponent's
// half, and jump into it when it is above head height. The combat bot below
// ignores the ball entirely, which made every episode a fight next to a ball
// nobody played.
function volleyBotAction(env, i, cfg) {
  const st = env.state, me = st.discs[i];
  if (!me) return 0;
  const bi = env.ballBody ?? -1;
  const ball = bi >= 0 ? st.physics?.bodies?.[bi] : null;
  if (!ball) return botAction(env, i, cfg);
  const ppm = st.physics?.ppm ?? st.ppm ?? 12, W = STAGE_W / ppm;
  const mid = W / 2;
  if (cfg.noise && ((env.tick * 2654435761 + i * 40503) >>> 0) % 1000 < cfg.noise * 1000) {
    return (env.tick + i) % N_ACTIONS;
  }
  // Solve for when and where the ball hits the sand, then run to that spot and
  // jump under it. Without this the bot chases the ball's current position and
  // is always one second late — the serve falls in ~1 s while a disc needs ~6 s
  // to cross the court.
  const g = 20, floor = env.floorY ?? 34.2;
  const dy = floor - ball.p[1];
  const root = ball.lv[1] * ball.lv[1] + 2 * g * dy;
  const tLand = root > 0 ? (-ball.lv[1] + Math.sqrt(root)) / g : 0;
  const landX = ball.p[0] + ball.lv[0] * tLand;
  const mySide = me.team === 3 ? me.x > mid : me.x < mid;
  const grounded = Math.abs(me.yv) < 0.6;

  // ball coming down on my side: get under it
  if (mySide && landX > mid === (me.team === 3)) {
    const dx = landX - me.x;
    if (Math.abs(dx) > 1.3) return dx > 0 ? 2 : 1;
    if (grounded && tLand < 0.30) return 3;        // jump into it
    return 0;
  }
  // otherwise: position between the ball and my own baseline, and hit it
  // toward the opponent's half when it is within reach
  const standoff = me.team === 3 ? -1.2 : 1.2;
  const wantX = ball.p[0] + standoff;
  const dx2 = wantX - me.x;
  if (Math.abs(dx2) > 0.9) return dx2 > 0 ? 2 : 1;
  if (ball.p[1] < me.y - 0.8 && grounded) return 3;
  if (Math.abs(ball.p[1] - me.y) < 2.2 && Math.abs(ball.p[0] - me.x) < 1.8
      && me.a1a > 400 && (cfg.aggression ?? 0.5) > 0.3) return 6;
  return 0;
}

// ── observation ─────────────────────────────────────────────────────────────
const MAX_OPP = 7;
// 8 self + 6*MAX_OPP opponents + 3 context + ZONE_SLOTS*3 zone state
export const ZONE_SLOTS = 3;
// + BALL_FEATURES for the volleyball ball (see ballFeatures)
export const BALL_FEATURES = 12;
// `extras` is the per-mode block (see engine/modes.mjs). It defaults to 0 so
// every existing caller — and the frozen volleyball policy — keeps the exact
// layout it was trained on.
export function obsDim(k = MAX_OPP, extras = 0) {
  return 8 + k * 6 + 3 + ZONE_SLOTS * 3 + 2 + BALL_FEATURES + extras;
}

// ── volleyball: ball features ───────────────────────────────────────────────
// The ball is a physics body, not a disc, so nothing else in the observation
// described it: the first volleyball run was asked to control an invisible ball.
// Everything here is in the learner's own frame — for team 2 the x axis is
// mirrored, so "toward the opponent's half" is always +x. Without that the same
// observation paid +4 or -4 depending on a team bit the policy could not see.
function ballFeatures(env, i, st, me, W, H) {
  const out = new Array(BALL_FEATURES).fill(0);
  const bi = env.ballBody ?? env.parent?.ballIdx ?? -1;
  const ball = bi >= 0 ? st.physics?.bodies?.[bi] : null;
  if (!ball || !me) return out;
  const dir = me.team === 3 ? 1 : -1;            // team 3 attacks +x, team 2 -x
  const bx = ball.p[0], by = ball.p[1];
  const V = 25, VS = 40;                          // velocity normalisers
  out[0] = dir * (bx - me.x) / W;                 // ball offset, forward = +
  out[1] = (by - me.y) / H;
  out[2] = dir * ball.lv[0] / VS;
  out[3] = ball.lv[1] / VS;
  out[4] = Math.hypot(bx - me.x, by - me.y) / W;  // distance
  out[5] = Math.min(1, Math.hypot(ball.lv[0], ball.lv[1]) / VS);
  // where the ball is along the pitch: +1 deep in their half, -1 deep in ours
  out[6] = dir * (bx - W / 2) / (W / 2);
  out[7] = by / H;
  // closing speed toward the ball (helps the policy learn to time a hit)
  out[8] = dir * (ball.lv[0] - (me.xv ?? 0)) / VS;
  out[9] = (ball.lv[1] - (me.yv ?? 0)) / VS;
  out[10] = ball.a ?? 0;                          // spin
  out[11] = 1;                                    // ball present
  return out;
}

// Cap-zone (volleyball goal) features. A zone is a fixture whose index appears in
// state.capZones; `p` is bonk's own capture progress (0..l) and `ty` the team that
// owns it, so "my progress" / "their progress" is all a policy needs to see.
function zoneFeatures(st, i) {
  const zones = st.capZones ?? [];
  const me = st.discs[i];
  const myTeam = me ? me.team : -1;
  const out = [];
  let mine = 0, theirs = 0;
  const ordered = zones.filter(Boolean).slice(0, ZONE_SLOTS);
  for (const z of ordered) {
    const frac = z.l ? Math.min(1, (z.p ?? 0) / z.l) : 0;
    const isMine = z.ty === myTeam;
    if (isMine) mine = Math.max(mine, frac); else theirs = Math.max(theirs, frac);
    out.push(frac, isMine ? 1 : 0, z.f >= 0 ? 1 : 0);   // progress, ownership, just-scored
  }
  while (out.length < ZONE_SLOTS * 3) out.push(0);
  out.push(mine, theirs);
  return out;
}

function buildObs(env, i) {
  const st = env.state, ppm = st.physics?.ppm ?? st.ppm ?? 12;
  const W = STAGE_W / ppm, H = STAGE_H / ppm;
  const out = new Float32Array(obsDim(MAX_OPP, env.parent?.extraDim ?? 0));
  const me = st.discs[i];
  let p = 0;
  if (!me) { out.fill(0); out[7] = 1; return out; }   // dead: flag in slot 7

  const V = 25;                                       // velocity normaliser
  // Team-relative frame: team 2 sees the pitch mirrored, so +x is always
  // "toward the opponent" and one shared policy has one consistent meaning.
  const dir = me.team === 3 ? 1 : -1;
  out[p++] = dir * me.x / W;
  out[p++] = me.y / H;
  out[p++] = dir * me.xv / V;
  out[p++] = me.yv / V;
  // FootballPhysics discs are a different shape: no vigor, no heavy flag, no
  // `a1` (the kick replaces them). Default them to 0 so the layout is unchanged
  // for every other mode but stays finite here.
  out[p++] = (me.a1a ?? 0) / CONST.staminaMax;         // vigor
  out[p++] = me.a1 ? 1 : 0;                            // heavy
  out[p++] = Math.abs(me.yv) < 0.6 ? 1 : 0;            // ~grounded
  out[p++] = 0;                                        // dead flag

  // nearest MAX_OPP opponents, by distance
  const others = [];
  for (let j = 0; j < st.discs.length; j++) {
    if (j === i || !st.discs[j]) continue;
    const o = st.discs[j];
    others.push([(o.x - me.x) / W, (o.y - me.y) / H, (o.xv ?? 0) / V, (o.yv ?? 0) / V,
      Math.hypot(o.x - me.x, o.y - me.y) / W, j === me.lhid ? 1 : 0, o]);
  }
  others.sort((a, b) => a[4] - b[4]);
  for (let k = 0; k < MAX_OPP; k++) {
    const o = others[k];
    if (o) { out[p++] = o[0]; out[p++] = o[1]; out[p++] = o[2]; out[p++] = o[3]; out[p++] = 1; out[p++] = o[5]; }
    else { out[p++] = 0; out[p++] = 0; out[p++] = 0; out[p++] = 0; out[p++] = 0; out[p++] = 0; }
  }
  out[p++] = dir * (me.x / W - 0.5);                   // signed offset, forward = +
  out[p++] = 1 - Math.min(1, Math.abs(me.x / W - 0.5) * 2); // distance-to-edge proxy
  out[p++] = Math.max(0, 1 - env.tick / env.maxTicks); // time left
  for (const v of zoneFeatures(st, i)) out[p++] = v;   // volleyball goal state
  for (const v of ballFeatures(env, i, st, me, W, H)) out[p++] = v;
  // Mode-specific block (rotation / grapple state / projectiles). Empty for every
  // mode that does not declare it, which is what keeps old layouts byte-identical.
  const extra = env.parent?.modeKey
    ? extraFeatures(env.parent.modeKey, { st, me, i, W, H }) : [];
  for (const v of extra) out[p++] = v;
  return out;
}

// ── env ─────────────────────────────────────────────────────────────────────
// ── volleyball: ball control ────────────────────────────────────────────────
// This map's "ball" is a dynamic body rallying inside the court, with a solid
// net body down the middle (it bounces off it), so the objective we can express
// faithfully is possession: push the ball into the opponent's half and keep it
// out of yours. Rewards used:
//   * point  when the ball crosses the net into their half (edge-triggered)
//   * concede when it crosses into yours
//   * adv    dense term on how far the ball sits up the pitch, sign-flipped per
//            team so both sides of a shared policy see a consistent signal
//   * touch  small shape for being the disc that actually hit the ball
// The dense part is computed once per env per tick (every learner shares the
// same ball), then attributed per player. Attribution matters: with a shared
// 2v2 policy, paying each of the four identical `+adv` cancels out, because both
// teams are pulling the same number in opposite directions.
function ballRewardEnv(env, ns, rw) {
  const bi = env.ballBody ?? env.parent?.ballIdx ?? -1;
  const ball = bi >= 0 ? ns.physics?.bodies?.[bi] : null;
  if (!ball || !rw.ball) return null;
  const ppm = ns.physics.ppm, W = STAGE_W / ppm;
  const mid = W / 2;
  const ahead = (ball.p[0] - mid) / mid;         // +1 in team 3's half, -1 in team 2's
  const prev = env.ballPrev;
  const res = { ahead, x: ball.p[0], y: ball.p[1], cross: 0, dAhead: 0 };

  // ── dribble geometry ──────────────────────────────────────────────────────
  // The net is a full-height wall (floor y≈34.2, net top y≈29.5) that discs
  // cannot jump and the ball cannot be lofted over, so "push the ball into the
  // opponent's half" is physically impossible on this map. What IS playable is
  // moving the ball along the floor inside your own half, so the dribble task
  // asks for exactly that: take the ball to the far end of the court and hold
  // it there.
  const tgt = env.ballTarget ?? [6, 33.5];
  res.targetDist = Math.hypot(ball.p[0] - tgt[0], ball.p[1] - tgt[1]);
  res.dTarget = prev?.targetDist != null ? prev.targetDist - res.targetDist : 0;
  if (prev) {
    res.dAhead = ahead - prev.ahead;
    // A crossing is a point for team 3 going +x, for team 2 going -x.
    if (prev.ahead <= 0 && ahead > 0) res.cross = +1;
    else if (prev.ahead >= 0 && ahead < 0) res.cross = -1;
  }
  // ── volleyball scoring: the ball landing on the sand ─────────────────────
  // This is the sport's real rule and the only one this map can express: the net
  // divides the court, and a ball that touches the floor on your side concedes
  // the point. (The map's own cap zones are unusable — see docs/REFERENCE.md.)
  const floorY = env.floorY ?? 34.2;
  const landed = ball.p[1] >= floorY - 0.45 && Math.abs(ball.lv[1]) < 3.0;
  res.landed = landed && !prev?.landed;
  res.landedHalf = landed ? (ball.p[0] > mid ? +1 : -1) : 0;   // +1 = team 3's court
  res.inAir = !landed;
  res.ballVx = ball.lv[0];
  res.height = (floorY - ball.p[1]) / floorY;                  // 0 on sand, 1 high

  // Who hit it? A disc imparting momentum shows up as a velocity jump on the
  // ball while that disc is adjacent to it.
  const vx = ball.lv[0], vy = ball.lv[1];
  const pv = env.ballVel;
  res.hitter = -1;
  if (pv) {
    const dv = Math.hypot(vx - pv[0], vy - pv[1]);
    res.dv = +dv.toFixed(1);
    if (dv > (rw.hitDv ?? 12)) {
      let best = Infinity, who = -1;
      for (let j = 0; j < ns.discs.length; j++) {
        const d = ns.discs[j];
        if (!d) continue;
        const dist = Math.hypot(d.x - ball.p[0], d.y - ball.p[1]);
        if (dist < best) { best = dist; who = j; }
      }
      if (best < 3.2) res.hitter = who;      // disc radius 1 + ball radius ~2
    }
  }
  env.ballVel = [vx, vy];
  env.ballPrev = { ahead, x: ball.p[0], targetDist: res.targetDist,
                   landed: res.landed || landed, landedHalf: res.landedHalf };
  return res;
}

// Per-learner share of the ball reward, in that learner's own team frame.
// Sign convention: `dir = +1` for team 3, so "good for me" is always dir * value.
function ballControlReward(env, ns, i, rw, info) {
  if (!info) return 0;
  const me = ns.discs[i];
  if (!me) return 0;
  const dir = me.team === 3 ? 1 : -1;
  let r = 0;
  if (rw.volleyPlay) {
    // Volleyball, per learner, in that learner's own direction (+1 = team 3).
    //  * keeping the ball alive on your side is worth a little every tick
    //  * a hit that pops the ball up is worth more (that is a touch)
    //  * the point itself: the ball landing in the OPPONENT's court pays,
    //    landing in your own concedes
    r += rw.rally * (info.inAir ? 1 : 0);
    if (info.hitter === i) {
      r += rw.touch;
      // a hit that actually sends the ball toward their half is the skill we
      // want; without this the +-4 point is a single sparse signal per rally
      if (Math.sign(info.ballVx ?? 0) === dir && Math.abs(info.ballVx ?? 0) > 3) r += rw.goodHit;
    }
    if (info.landed) {
      const good = Math.sign(info.landedHalf) === dir;   // landed in their court
      r += good ? rw.point : rw.concede;
    }
    return r;
  }
  if (rw.dribble) {
    // dribble: pay for closing the ball on the target, for staying close to it,
    // and for actually hitting it; charge for leaving the ball parked.
    r += rw.dribble * info.dTarget;
    const bi = env.ballBody ?? -1;
    const ball = bi >= 0 ? ns.physics?.bodies?.[bi] : null;
    if (ball) {
      const d = Math.hypot(ball.p[0] - me.x, ball.p[1] - me.y);
      r += rw.possess * Math.exp(-d / 3.0);
    }
    r += rw.stall * Math.abs(info.dTarget);
    if (info.hitter === i) r += rw.touch;
    return r;
  }
  // crossing the net: edge-triggered, once per crossing, for the team that gains
  if (info.cross !== 0 && Math.sign(info.cross) === dir) r += rw.point;
  else if (info.cross !== 0) r += rw.concede;
  // dense: ground gained by the ball, in this team's attacking direction
  r += rw.adv * dir * info.dAhead;
  // slow-return shaping: nothing pushed the ball back, so the ball is parked.
  // Without this, standing next to the ball pays exactly as much as playing it
  // (the previous run's counterfactual showed stall ≈ push).
  r += rw.stall * Math.abs(info.dAhead);
  // contact: the disc that actually hit the ball this tick gets credit, which is
  // what makes "go to the ball and hit it" a distinguishable action.
  // NB: bonk stamps `disc.lhid` for disc-vs-disc contacts only — it is never set
  // for a body like the ball — so the hit is detected from the ball's own
  // velocity discontinuity (a hard shove changes it by >18 m/s in one tick).
  if (info.hitter === i) r += rw.touch;
  return r;
}

export class BonkVecEnv {
  constructor(core, cfg = {}) {
    this.core = core;
    this.cfg = cfg;
    this.M = cfg.numEnvs ?? 1;          // parallel arenas
    this.N = cfg.numPlayers ?? 8;       // slots per arena
    this.learners = cfg.learners ?? 1;  // slot ids [0, learners) are learners
    this.maxTicks = cfg.maxTicks ?? 30 * 120;
    this.teamMode = cfg.teamMode ?? null;   // null = infer from the map's zones
    // Volleyball: on a cap-zone map a wipe-out is not the objective — the goal
    // is. `goalsOnly` therefore ends the episode on a completed capture (or the
    // time limit) and treats a team wipe as "round continues".
    this.goalsOnly = cfg.goalsOnly ?? false;
    // Volleyball serve: the map parks its ball in the sky at ~57 m/s, so a fair
    // episode starts it from above the net with no spin. `serve` overrides that;
    // `sway` offsets x per round so the policy can't memorise one trajectory.
    // Served inside the well: the walls and the net both top out at y≈20.8 m,
    // so a ball served higher is in open sky and leaves the map entirely.
    this.serve = cfg.serve ?? [30.4, 24.0];
    this.serveSway = cfg.serveSway ?? 6.0;
    this.serveLobVy = cfg.serveLobVy ?? 5.0;   // upward speed of the serve lob
    // Ball-control reward (see the "volleyball: ball control" block below).
    this.ballIdx = -1;
    this.ballPrev = null;
    // `volley`/`conceded`/`zone` are only used on maps with cap zones (see the
    // goal block in _stepEnv); classic arenas keep the arena defaults below.
    this.reward = { eliminate: 1.0, death: -1.0, win: 3.0, tick: -0.0005,
                    approach: 0.0, edge: 0.0,
                    volley: 5.0, conceded: -5.0, zone: 0.02,
                    // ball control: `point`/`concede` on a net crossing, `adv`
                    // dense ground gained, `stall` charged per tick the ball
                    // made no progress, `touch` for the disc that actually hit it.
                    point: 4.0, concede: -4.0, adv: 1.0, touch: 0.02,
                    stall: -0.05, ball: 1,
                    // dribble task (see ballRewardEnv): progress toward the far
                    // end of the court, possession, and a bonus for arriving
                    dribble: 2.0, possess: 0.01, success: 10.0, holdTicks: 15, targetTol: 5.0,
                    // ── gamemode shaping (see modeReward below) ─────────────
                    // `mode` exists because the combat-only reward made every
                    // mode train to the same degenerate policy: an `sp` run hit
                    // 100 % eval win by standing still in the middle (a 600-tick
                    // timeout is awarded to whoever is nearest centre) and never
                    // pressing Z, and an `ard` run got 85 % win rate while firing
                    // almost no arrows. These terms pay for actually using the
                    // mode's mechanic.
                    mode: 1,
                    // sp: per tick on a rope, plus a bigger hit the first tick a
                    // rope is thrown. `grappleMin` is the anchor distance below
                    // which the rope is not worth rewarding: standing on the
                    // platform and holding Z grapples that platform, and the
                    // anchor sits 0.4 units from the disc (measured: a random
                    // 4000-tick probe gives real anchors p10=1.0, p50=1.46,
                    // p90=2.2, max=4.3, so 1.0 separates the two cleanly).
                    grapple: 0.01, grappleThrow: 0.05, grappleMin: 1.0,
                    // sp: reward for swinging fast and for travelling, which is
                    // what makes the mode fun; a stationary rope-holder gets none.
                    ropeSpeed: 0.05, ropeTravel: 0.05,
                    // ar/ard: a drawn arrow (ds > 0), a fired arrow, and a hit
                    arrowDraw: 0.002, arrowFire: 0.5, arrowCharge: 1.0, arrowHit: 1.0,
                    // ar/ard: shrink the distance to my nearest enemy while I
                    // am actually armed, so "shoot from across the map" is not
                    // the only thing learned.
                    arrowRange: 0.005,
                    // f: dense push toward the goal line, contact with the ball,
                    // and the goal itself (paid once, at the round boundary).
                    ballAdvance: 0.10, ballTouch: 0.5, goalDanger: -0.02,
                    ballApproach: 0.30, wallHug: -0.02,
                    goalFor: 5.0, goalAgainst: -5.0,
                    // v: reward for actually flying — thrust engaged, staying in
                    // the air, and pointing close to upright (the tutorial's
                    // "stay upright"); a disc that falls to the death ring earns
                    // none of it.
                    vtolThrust: 0.01, vtolAirborne: 0.01, vtolUpright: 0.01 };

    // objective presets change the *shape* of the task; anything the caller
    // explicitly sets in cfg.reward still overrides them.
    // ── gamemode ───────────────────────────────────────────────────────────
    // `mode` selects a registry entry (engine/modes.mjs): its map, action table
    // and extra observation block. Leaving it unset keeps the historical
    // behaviour exactly (classic arenas, 7 actions, no extras).
    this.modeKey = cfg.mode && MODES[cfg.mode] ? cfg.mode : null;
    this.modeDef = this.modeKey ? MODES[this.modeKey] : null;
    this.actions = actionsFor(this.modeKey);
    this.nActions = this.actions.length;
    this.extraDim = this.modeKey ? extraDim(this.modeKey) : 0;
    this.observationSize = obsDim(MAX_OPP, this.extraDim);

    this.objective = cfg.objective ?? (cfg.goalsOnly ? "ball" : "combat");
    // ── objective preset ───────────────────────────────────────────────────
    // "ball control" on the court: the ball is the objective, so the combat
    // terms go to zero. The first run kept eliminate +1 / win +3 while asking
    // for ball play, and the policy simply learned to kill everyone and win by
    // wipe-out (survival was pinned at the 20 s cap).
    if (this.objective === "volley") {
      Object.assign(this.reward, { eliminate: 0, win: 0, death: 0, volley: 0, conceded: 0, zone: 0,
                                   approach: 0, edge: 0, adv: 0, dribble: 0, stall: 0,
                                   volleyPlay: 1, rally: 0.02, touch: 0.15, goodHit: 0.6,
                                   point: 4.0, concede: -4.0 });
    }
    if (this.objective === "dribble") {
      Object.assign(this.reward, { eliminate: 0, win: 0, death: 0, volley: 0, conceded: 0, zone: 0,
                                   approach: 0, edge: 0, adv: 0, point: 0, concede: 0 });
    }
    if (this.objective === "ball" || this.objective === "dribble") {
      Object.assign(this.reward, { eliminate: 0, win: 0, death: 0, volley: 0, conceded: 0, zone: 0,
                                   approach: 0, edge: 0 });
    }
    // caller's explicit reward values win over every preset above
    Object.assign(this.reward, cfg.reward ?? {});
    // The court's cap zones are dead as goals (buried below the floor) but very
    // much alive as traps: they are capType==1 player zones, so a disc that
    // drifts near one is captured and the round ends in ~2 s. That is what kept
    // every earlier eval looking identical — the episode never lasted long
    // enough for the ball to matter. Ball objectives play without them.
    this.capZoneDisable = cfg.capZoneDisable ?? (this.objective !== "combat");
    // A ball objective on a court with a net is a two-team game by definition.
    if (this.objective !== "combat" && this.teamMode == null) this.teamMode = true;
    this.bot = { aggression: 0.6, edgeFear: 1, noise: 0.15, ...(cfg.bot ?? {}) };
    this.arenas = [];
    this.envs = [];
    for (let e = 0; e < this.M; e++) this._makeEnv(e);
  }

  _makeEnv(e) {
    const arenaName = Array.isArray(this.cfg.arena) ? this.cfg.arena[e % this.cfg.arena.length]
      : (this.cfg.arena ?? "classic");
    let arena;
    if (this.modeDef) arena = this.modeDef.arena();      // mode's own test map
    else if (arenaName === "real") arena = realArena(this.cfg.realPath);
    else if (arenaName === "wdb") arena = wdbArena();   // imported `sp` map
    else arena = (ARENAS[arenaName] ?? ARENAS.classic)();
    // Capturable-zone maps (real team maps like Volleyball) only behave when run
    // in team mode with each player on a zone-owning team; other arenas are FFA.
    // Team assignment must come from the map's real zones, before we possibly
    // strip them for a ball episode. (Stripping the zones also makes the map
    // look like a free-for-all to needsTeamMode, which would hand out team ids
    // 0/1 and quietly break every team-relative reward and observation.)
    const origArena = arena;
    const zoneTeams = teamsFromZones(origArena);
    const teamMode = this.teamMode ?? needsTeamMode(origArena);
    if (this.capZoneDisable && arena.capZones?.length) {
      // Keep the geometry, drop the trigger: with `capZones: []` bonk never
      // treats those fixtures as capture points, so nobody is captured and
      // rounds last the full episode instead of ending after ~60 ticks.
      arena = { ...arena, capZones: this.cfg.keepCapZones ? arena.capZones : [] };
    }
    let teams = null;
    // Football is a two-team game by definition; FootballPhysics only creates
    // discs for teams 2 and 3 and computes their spawns itself.
    if (arena?.ga === "f" || this.modeDef?.ga === "f") {
      teams = Array.from({ length: this.N }, (_, i) => (i % 2 === 0 ? 2 : 3));
    } else if (this.teamMode === true) {
      const two = zoneTeams.length ? zoneTeams : [3, 2];
      teams = Array.from({ length: this.N }, (_, i) => two[i % two.length]);
    }
    const A = new BonkArena(this.core, {
      arena, n: this.N,
      spawns: this.cfg.spawns?.[e],
      respawn: this.cfg.respawn ?? false,
      gravity: this.cfg.gravity ?? 20,
      gameSettings: {
        map: null,
        mo: this.modeDef ? this.modeDef.mo : (this.cfg.mode ?? "ar"),
        bal: [], tea: teamMode,
      },
      teams,
    });
    this.teamModeResolved = teamMode;
    // ── football ────────────────────────────────────────────────────────
    // `ga == "f"` makes bonk run an entirely different physics implementation
    // (`FootballPhysics`), which owns its own Box2D world, the ball, the goal
    // boxes and `state.scores[2..3]`. Everything downstream (rewards, obs,
    // snapshot) therefore has to read `state.ball` / `state.scores` instead of
    // `physics.bodies`, so this branch swaps the driver rather than a flag.
    if (arena?.ga === "f" || this.modeDef?.ga === "f") {
      A.football = this._makeFootball(A, arena);
      // From here on the *football* state is the state of record: it has its own
      // discs (created by createNewState), its own ball and its own scores.
      A.state = A.football.state;
    }
    this.arenas[e] = arena;
    this.envs[e] = {
      A, state: A.state, tick: 0, maxTicks: this.maxTicks,
      rounds: 0, wins: new Array(this.N).fill(0), seed: e,
      arena,                       // authored map (serve pose lives here)
      ballBody: arena.bodies.findIndex(b => b && b.s?.n === "ball" && b.s?.type === "d"),
      parent: this,                // so helpers can reach the vector-level ballIdx
      ballTarget: null,
    };
  }

  /**
   * Football driver: wraps bonk's `FootballPhysics` behind the same surface
   * `BonkArena` offers (`reset`, `step`, `state`, `ended`), so the rest of the
   * env does not need to know which physics implementation is running.
   *
   * Differences that matter upstream:
   *   * the pitch is generated by FootballWall from `borderThickness*` — the
   *     arena supplies no geometry at all;
   *   * players must be on teams 2 and 3, and `createNewState` computes their
   *     spawns itself (a vertical spread of 80 px per extra player);
   *   * a goal sets `fte = 90` (celebration) and resets the ball to centre;
   *   * resolution is fixed: step(..., 30, ...) with ppm 11.
   */
  _makeFootball(A, arena) {
    const FP = this.core.FootballPhysics;
    if (!FP) throw new Error("core is missing FootballPhysics (re-export it in bonk-core.mjs)");
    const fp = new FP();
    const cfg = arena?.football ?? {};
    const players = Array.from({ length: this.N }, (_, i) => ({ id: i, team: A.state.discs[i].team }));
    const drive = {
      kind: "football",
      fp,
      gameSettings: { ga: "f", mo: "f", map: null },
      ended: false,
      lastSounds: [],
      lastDeaths: [],
      reset(seed = 0) {
        let st = FP.createNewState(players, null, seed);
        // the arena may override the pitch metrics (defaults are bonk's own)
        for (const k of ["goalHeight", "borderThickness", "borderThicknessXInner", "borderThicknessYInner", "ppm"]) {
          if (cfg[k] != null) st[k] = cfg[k];
        }
        // re-run createNewState with the final ppm so spawns land on the pitch
        st = FP.createNewState(players, null, seed);
        for (const k of ["goalHeight", "borderThickness", "borderThicknessXInner", "borderThicknessYInner", "ppm"]) {
          if (cfg[k] != null) st[k] = cfg[k];
        }
        st.ftu = 90;                       // short kickoff freeze for training
        this.state = st;
        this.ended = false;
        this.lastSounds = [];
        return st;
      },
      step(inputs) {
        if (this.ended) return this.state;
        const prev = this.state;
        const next = fp.step(prev, inputs, undefined, 30, this.gameSettings, 1);
        if (!next) { this.ended = true; return this.state; }
        this.lastSounds = next.sts ?? [];
        this.state = next;
        // Keep the arena's own `state` in step with the football state. The env
        // reads `env.state`, but the renderer and the live server read
        // `A.state`; leaving it at the kickoff snapshot meant every rendered
        // football frame showed the opening formation forever.
        A.state = next;
        // `fte >= 0` is the post-goal celebration; the envelope ends the round.
        if (next.fte >= 0) this.ended = true;
        return this.state;
      },
      get tick() { return this.state?.tick ?? 0; },
    };
    drive.reset(0);
    // BonkArena.reset() would rebuild the *arcade* state (createState) and throw
    // the football state away, so the env's reset path has to be redirected at
    // the driver. Without this a goal put the env in a loop: round ended, arcade
    // reset ran, the env kept a stale football state with no ball, and `done`
    // fired on every subsequent tick.
    A.reset = (seed = 0) => {
      const st = drive.reset(seed);
      A.state = st;
      A.ended = false;
      return st;
    };
    A.step = () => drive.state;
    return drive;
  }

  _resetEnv(e) {
    const env = this.envs[e];
    env.rounds++;
    env.ballPrev = null;
    env.ballVel = null;
    env.holdCount = 0;
    env.prevSwing = null;      // mode-shaping state is per round
    env.prevArrows = null;
    env.prevCharge = null;
    env.A.reset((e * 7919 + env.rounds * 104729) >>> 0);
    // Give football its round budget back. `A.reset()` rebuilds the arena from
    // the authored map, and a football arena's `tick`/`deadline` are not the
    // env's: after any round end (including a goal) every later round was over
    // on the first tick it was asked about — measured, a policy that had learned
    // to charge the ball still ended 5 of 6 episodes at 234/210 ticks, because
    // the physics' own tick was still counting from the previous round.
    if (env.A.football) {
      env.A.ended = false;
      env.A.football.ended = false;
      const fs = env.A.football.state ?? {};
      fs.rc = 0;
      env.tick = 0;
      env.state = env.A.state;
    }
    const st = env.A.state;
    env.state = st;

    // ── serve + dribble target ───────────────────────────────────────────────
    // step() rebuilds the world from `arena` every tick, so the ball's pose has
    // to be authored on the map itself. For the dribble task the ball is served
    // high on the learner's own side near the net, and the target is the far
    // back corner of that same half — roughly 18 m of sand to push it across.
    // (Serving it alternately on both sides, as an earlier version did, left the
    // ball sitting on the net at x≈30.4 where nobody could play it.)
    if (env.arena?.bodies && this.serve) {
      const bi = env.ballBody >= 0 ? env.ballBody
        : (env.ballBody = env.arena.bodies.findIndex(b => b && b.s?.n === "ball" && b.s?.type === "d"));
      if (bi >= 0) {
        const ppm = st.physics?.ppm ?? st.ppm ?? 12, W = STAGE_W / ppm;
        const me = st.discs[0];
        const dir = me && me.team === 3 ? 1 : -1;      // +1: this learner attacks +x
        const phase = ((env.rounds * 2654435761) >>> 0) % 1000 / 1000;
        // Dribble drill: the ball starts AT REST ON THE SAND, 3–7 m into the
        // learner's own half, and the target is that half's far corner — about
        // 18 m of pushing. Serving it in the air was a mistake: the fall, the
        // bounce and the ball's own drift across the sand dominated the outcome,
        // so "do nothing" scored about as well as playing (and could land the
        // ball on the target by itself).
        // Volleyball serve: from above one team's back court, arcing toward the
        // other side — the receiving team has to keep it off the sand.
        const serveSide = (env.rounds % 2) ? 1 : -1;
        const startX = W / 2 + serveSide * (0.20 + 0.30 * phase) * (W / 2);
        const floorY = 33.5;
        // Author on the map (source of truth for every later tick) AND on the
        // state we just built by deep-copying it, otherwise the first tick of the
        // round still contains the shipped sky pose.
        for (const bodies of [env.arena.bodies, st.physics?.bodies ?? []]) {
          const b = bodies[bi];
          if (!b) continue;
          if (this.objective === "volley") {
            // A real serve: struck from just behind the net, aimed to come down
            // in the receiving team's court (deep or short, varying by round).
            // Getting this right matters — a serve that lands 25 m from the
            // receiver is unwinnable no matter how good the policy is, and the
            // court is 30 m wide with a 6 s crossing time for a disc.
            // A lob: struck upward as well as across so it hangs for ~1.5 s. A
            // flat serve lands in under a second, which leaves no time to move
            // under it — nothing but luck is learnable from that.
            const serveFromX = W / 2 - serveSide * 2.5;
            const deep = (env.rounds % 3) !== 0;
            const recvDeep = W / 2 - serveSide * (deep ? 0.60 : 0.42) * (W / 2);
            const fallY = this.serve[1];
            const floorTop = 34.2;
            const vy = -(this.serveLobVy ?? 5.0);              // upward (screen coords)
            const tFall = (-vy + Math.sqrt(vy * vy + 2 * 20 * (floorTop - fallY))) / 20;
            const vx = (recvDeep - serveFromX) / tFall;
            b.p = [serveFromX, fallY];
            b.lv = [vx, vy];
          } else {
            b.p = [startX, floorY];
            b.lv = [0, 0];
          }
          b.av = 0;
          b.a = 0;
        }
        this.ballIdx = bi;
        // far back corner of the learner's own half
        env.ballTarget = [dir > 0 ? W - 5 : 5, floorY];
        env.floorY = this.objective === "volley" ? 34.2 : floorY;
        env.servePhase = phase;
      }
    }

    // spawn jitter for generalisation (deterministic per env/round)
    if (this.cfg.spawnJitter) {
      const j = this.cfg.spawnJitter;
      for (let i = 0; i < st.discs.length; i++) {
        const d = st.discs[i];
        if (!d) continue;                       // dead slots are undefined
        const r = _rnd(e * 31 + env.rounds * 17 + i);
        d.x += (r - 0.5) * 2 * j;
        d.sx = d.x;
      }
    }
    env.tick = 0;
    env.prevAlive = st.discs.map(Boolean);
    return env;
  }

  reset() {
    for (let e = 0; e < this.M; e++) {
      this._resetEnv(e);
      this.envs[e].tick = 0;
    }
    return this._obsAll();
  }

  // actions: M x learners ints. Returns {obs, reward, done, info}
  step(actions) {
    const R = [];
    for (let e = 0; e < this.M; e++) R.push(this._stepEnv(e, actions[e]));
    return {
      obs: this._obsAll(),
      reward: R.map(r => r.reward),
      done: R.map(r => r.done),
      info: R.map(r => r.info),
    };
  }

  // Same as step(), but returns observations straight from the step loop. The
  // bridge needs this: `_obsAll()` after the loop would re-read a *reset* env
  // for any arena that ended, i.e. report the new round's first frame.
  // Observation for one slot of one env, using the same buildObs() the learners
  // get — used by tools that drive a trained policy outside training.
  obsFor(i, e = 0) {
    const env = this.envs[e];
    if (!env) return null;
    return Array.from(buildObs(env, i));
  }

  // team ids per arena (slot order), for logging which side won a point
  get teams() {
    return this.envs.map(env => (env.A?.state?.discs ?? []).map(d => (d ? d.team : -1)));
  }

  stepWithObs(actions) {
    const R = [];
    for (let e = 0; e < this.M; e++) R.push(this._stepEnv(e, actions[e], true));
    return {
      obs: R.map(r => r.obs),                 // learners x obsDim flat array
      reward: R.map(r => r.reward),
      done: R.map(r => r.done),
      info: R.map(r => r.info),
    };
  }

  _stepEnv(e, act, wantObs = false) {
    const env = this.envs[e];
    const st = env.state;
    const n = st.discs.length;
    const ins = new Array(n);

    for (let i = 0; i < n; i++) {
      if (!st.discs[i]) { ins[i] = NOOP; continue; }
      // Football's scripted opponents have to chase the *ball*, not the nearest
      // player: `botAction` is a combat brain, so an all-scripted football match
      // never kicked anything (measured: one round in 900 ticks, no goals).
      const scripted = this.modeKey === "f"
        ? footballBotAction(env, i, this.bot)
        : this.modeKey === "v"
        ? vtolBotAction(env, i, this.bot)
        : (this.objective === "volley" || this.objective === "ball")
        ? volleyBotAction(env, i, this.bot) : botAction(env, i, this.bot);
      ins[i] = i < this.learners
        ? (this.modeDef ? actionToInputFrom(this.actions, act?.[i] ?? 0) : actionToInput(act?.[i] ?? 0))
        : (this.modeDef ? actionToInputFrom(this.actions, scripted) : actionToInput(scripted));
    }

    // Football keeps its state inside the driver, not on `A.state`, so read it
    // there: `env.state` is captured at reset and never advances.
    const live = env.A.football ? env.A.football.state : st;
    const before = live.discs.map(d => d ? { x: d.x, y: d.y } : null);
    const ballBefore = live.ball ? { x: live.ball.x, y: live.ball.y } : null;
    const scoreBefore = (live.scores ?? []).slice();
    if (env.A.football) env.A.football.step(ins); else env.A.step(ins);
    env.tick++;
    // Per-tick state of record. Only football needs this (every other mode's
    // state is mutated in place by A.step), and without it the shaping below
    // compared each tick against the *kickoff* snapshot: `moved` stayed 0, the
    // ball looked permanently at rest at x=33.18, and progress never registered.
    if (env.A.football) env.state = env.A.football.state;
    // Football ends a round on a goal by setting `fte >= 0`, which the driver
    // reports as `ended`. That early return used to run BEFORE the goal was
    // accounted for, so every football round ended with `info = null` and was
    // scored as a time-out: goals happened but nothing ever recorded them.
    // ── football: a goal is a delta in `scores`, and it has to be read BEFORE the
    // generic end-of-round returns below. The driver reports `ended`, but so does
    // the engine's own "state came back null" path — and a goal can arrive on
    // exactly that tick (the ball crossing the line as the world is rebuilt), in
    // which case the generic branch swallowed it: measured, `+8.03` fell to
    // `-5.01` and `info` lost `footballGoal`/`scores` entirely.
    let footballGoal = 0;              // +1 my team scored, -1 conceded, 0 none
    let footballGoalScores = null;
    if (env.A.football) {
      const fs = env.A.football.state;
      const sc = fs.scores ?? [];
      const myTeam = fs.discs[0]?.team ?? 2;
      const scored = (sc[myTeam] ?? 0) - (scoreBefore[myTeam] ?? 0);
      const conceded = (sc[myTeam === 2 ? 3 : 2] ?? 0) - (scoreBefore[myTeam === 2 ? 3 : 2] ?? 0);
      footballGoal = scored > 0 ? 1 : (conceded > 0 ? -1 : 0);
      footballGoalScores = sc.slice();
    }
    // A goal is not the end of an episode: football is a timed match, and
    // ending on the first goal (a) is not what the mode is, and (b) measured,
    // made every 3v3 episode a deterministic loss at tick ~233 — the scripted
    // attackers roll the ball into the learner's net before a fresh policy can
    // move 24 units, so no learning signal for scoring ever appeared. The goal
    // is paid, recorded in `info`, and play continues from the physics' own
    // kickoff (it rebuilds the world after the `fte` celebration, keeping
    // `scores`). The match ends on the clock.
    const footballRoundOver = false;
    if (footballGoal !== 0) {
      // pay + record, then fall through to the normal (continuing) step path
      this._lastGoalInfo = { goal: footballGoal, scores: footballGoalScores };
    }
    if (footballRoundOver) {
      const fs = env.A.football.state;
      const reward = new Array(this.learners).fill(0);
      for (let i = 0; i < this.learners; i++) {
        reward[i] = this.reward.tick + (footballGoal > 0 ? this.reward.goalFor : this.reward.goalAgainst);
      }
      const info = {
        tick: env.tick, alive: fs.discs.filter(Boolean).length, winner: footballGoal > 0 ? 0 : 1,
        deaths: [], roundOver: true, footballGoal, scores: footballGoalScores,
        goals: footballGoal > 0 ? [0] : [], conceded: footballGoal < 0 ? [1] : [], zones: [], ball: null,
      };
      env.lastFootballGoal = footballGoal;
      this._resetEnv(e);
      // `obs` must be present: stepWithObs()/stepFast() hand it to the bridge,
      // and an early return without it crashed every goal episode with
      // "TypeError: undefined is not iterable" inside Array.from().
      const obs = wantObs ? this._obsFlat(e) : null;
      return { reward, done: new Array(this.learners).fill(true), info, obs };
    }
    if (env.A.ended) {
      // engine signalled end-of-round (null state): treat as a finished episode
      const reward = new Array(this.learners).fill(this.reward.win * 0 + this.reward.tick);
      env.prevSwing = null; env.prevArrows = null; env.prevCharge = null;  // per round
      const info = { tick: env.tick, alive: 0, winner: -1, deaths: [], roundOver: true };
      this._resetEnv(e);
      const obs = wantObs ? this._obsFlat(e) : null;   // see the football branch above
      return { reward, done: new Array(this.learners).fill(true), info, obs };
    }
    const ns = env.A.football ? env.A.football.state : env.A.state;
    env.state = ns;
    // ── football: goals are scored by the ball crossing a goal line ────────
    // FootballPhysics increments `scores[2]` when the ball passes the LEFT line
    // and `scores[3]` for the RIGHT line, then holds `fte = 90` for the
    // celebration. There are no deaths and no last-man-standing in this mode.
    if (footballGoal) env.lastFootballGoal = footballGoal;
    // FootballPhysics keeps its own world and reports only `ppm`, so the stage
    // scale has to be read from either shape.
    const ppm = ns.physics?.ppm ?? ns.ppm ?? 12;
    const W = STAGE_W / ppm;

    // ── who died this tick ────────────────────────────────────────────────
    // NB: state.discDeaths persists for ~90 ticks after a death (it drives the
    // death animation), so liveness must come from a true alive->dead transition.
    const alive = ns.discs.map(Boolean);
    const prevAlive = env.prevAlive ?? before.map(Boolean);
    const diedNow = new Set();
    for (let i = 0; i < alive.length; i++) if (prevAlive[i] && !alive[i]) diedNow.add(i);
    env.prevAlive = alive;
    // death records (code + position) for the info channel
    const deaths = (env.A.lastDeaths ?? []).filter(d => diedNow.has(d.i) && (d.f ?? 0) <= 1);
    const nAlive = alive.filter(Boolean).length;
    // In team mode a round ends when one TEAM is left standing, not one player.
    const aliveTeams = new Set(ns.discs.map(d => (d ? d.team : null)).filter(t => t !== null));
    const teamMode = env.A.gameSettings?.tea === true;
    const decided = teamMode ? aliveTeams.size <= 1 : nAlive <= 1;
    const rw = this.reward;    // reward config (also used by the goal block below)

    // ── volleyball goals (bonk's own cap zones) ────────────────────────────
    // Zone progress `p` and the completion flag `f` come straight from bonk's
    // step(); they are the map's real objective, so they drive reward AND,
    // with goalsOnly, the episode boundary.
    const zones = (ns.capZones ?? []).filter(Boolean);
    const prevZones = env.prevZones ?? zones.map(z => ({ p: z?.p ?? 0, f: z?.f ?? -1, ty: z?.ty }));
    const goalScored = [], goalConceded = [];
    const zoneScore = new Array(this.learners).fill(0);
    const isVolley = zones.length > 0;
    if (isVolley) {
      for (let i = 0; i < this.learners; i++) {
        const myTeam = ns.discs[i]?.team ?? -2;
        let delta = 0;
        for (let zi = 0; zi < zones.length; zi++) {
          const z = zones[zi], pz = prevZones[zi];
          if (!z || !pz) continue;
          const frac = z.l ? Math.min(1, z.p / z.l) : 0;
          const prevFrac = z.l ? Math.min(1, pz.p / z.l) : 0;
          const theirs = z.ty !== myTeam;              // an opposing goal
          if (z.f >= 0 && !(pz.f >= 0)) {              // bonk sets f when it fills
            if (theirs) { goalScored.push(zi); zoneScore[i] += rw.volley; }
            else { goalConceded.push(zi); zoneScore[i] += rw.conceded; }
          }
          delta += (theirs ? 1 : -1) * (frac - prevFrac);
        }
        zoneScore[i] += rw.zone * delta;
      }
    }
    env.prevZones = zones.map(z => ({ p: z.p, f: z.f, ty: z.ty }));
    const goalHappened = goalScored.length > 0 || goalConceded.length > 0;

    // ball events for this tick (also used by the per-learner rewards below)
    const ballInfo = ballRewardEnv(env, ns, rw);

    // Dead ball: the court has corners (notably the foot of the net) where the
    // ball can wedge with no room for a disc to get behind it. If it has been
    // motionless with nobody near for ~2 s, serve again rather than burn the
    // rest of the episode on a ball that cannot be played.
    if (ballInfo && this.objective !== "combat") {
      const bi2 = env.ballBody ?? -1;
      const bb = bi2 >= 0 ? ns.physics?.bodies?.[bi2] : null;
      if (bb) {
        const speed = Math.hypot(bb.lv[0], bb.lv[1]);
        // Wedged against the net: the ball is ~2 m across and the net is a wall,
        // so once the ball is pressed into its foot no disc can get behind it —
        // the episode becomes unwinnable. Measured in the probe: the disc stops
        // 3 m short of the net, the ball stops 1 m short, and both sit there.
        const W3 = STAGE_W / ns.physics.ppm;
        const atNet = Math.abs(bb.p[0] - W3 / 2) < 2.6 && bb.p[1] > 26;
        const stationary = speed < 0.6;
        env.stuckTicks = stationary ? (env.stuckTicks ?? 0) + 1 : 0;
        const dead = env.stuckTicks > (atNet ? 30 : 90);
        if (dead) {
          const ppm2 = ns.physics.ppm, W2 = STAGE_W / ppm2;
          const me2 = ns.discs[0];
          const d2 = me2 && me2.team === 3 ? 1 : -1;
          const x2 = W2 / 2 + d2 * (0.30 + 0.35 * (((env.rounds * 7919) % 100) / 100)) * (W2 / 2);
          for (const bodies of [env.arena.bodies, ns.physics.bodies]) {
            const b = bodies[bi2];
            if (b) { b.p = [x2, this.serve[1]]; b.lv = [0, 0]; b.av = 0; }
          }
          env.stuckTicks = 0;
          env.ballPrev = null;
          env.ballVel = null;
        }
      }
    }

    // dribble success: ball parked at the far end for `holdTicks` in a row
    let dribbleScored = false;
    if (this.objective === "dribble" && ballInfo) {
      // The ball bounces off the end wall, so "inside 3 m" is a narrow window it
      // can hop in and out of; 5 m for half a second is the stable version.
      env.holdCount = ballInfo.targetDist < (rw.targetTol ?? 5.0) ? (env.holdCount ?? 0) + 1 : 0;
      dribbleScored = env.holdCount >= (rw.holdTicks ?? 15);
    }
    // a football round ends on a goal (or the clock); nobody "dies" in this mode
    const isFootball = !!env.A.football;
    let roundOver = decided || env.tick >= this.maxTicks || env.A.ended === true;
    if (isFootball) roundOver = env.tick >= this.maxTicks;   // a match runs to the clock
    if (this.objective === "dribble") roundOver = dribbleScored || env.tick >= this.maxTicks;
    // volleyball: the rally ends when the ball hits the sand
    if (this.objective === "volley" && ballInfo?.landed) roundOver = true;
    if (this.goalsOnly && isVolley) roundOver = goalHappened || env.tick >= this.maxTicks;

    let winner = -1;
    if (isFootball) {
      // the scorer's team wins; a timeout is a draw (-1) rather than a
      // nearest-to-centre award, which in this mode measures nothing
      if (footballGoal > 0) winner = 0;
      else if (footballGoal < 0) winner = -1;
    }
    else if (decided && nAlive >= 1) winner = alive.findIndex(Boolean);
    else if (nAlive > 1 && roundOver) {
      // timeout: furthest from the stage edge wins
      let bestScore = -Infinity;
      for (let i = 0; i < alive.length; i++) if (alive[i]) {
        const s = -Math.abs(ns.discs[i].x / W - 0.5);
        if (s > bestScore) { bestScore = s; winner = i; }
      }
    }

    // ── gamemode shaping ───────────────────────────────────────────────────
    // Every mode fell into the same trap: the combat reward (eliminate +1,
    // win +3) is fully satisfiable without ever touching the mode's mechanic.
    // `sp` learned to stand in the middle of the platform (a timeout is awarded
    // to whoever is nearest centre) and hold nothing; `ard` learned to creep
    // around with the special key held but never release it, so no arrow ever
    // left the bow. These terms are per-mode and additive on top of combat.
    const modeScore = new Array(this.learners).fill(0);
    if (this.modeKey && rw.mode) {
      for (let i = 0; i < this.learners; i++) {
        const me = ns.discs[i];
        if (!me) continue;
        const pb = before[i];
        const moved = pb ? Math.hypot(me.x - pb.x, me.y - pb.y) : 0;

        if (this.modeKey === "sp") {
          const sw = me.swing;
          if (sw) {
            const prev = env.prevSwing?.[i];
            const real = (sw.l ?? 0) >= (rw.grappleMin ?? 1.0);
            // Throw bonus only on the rising edge of a *real* rope.
            if (real && !prev?.real) modeScore[i] += rw.grappleThrow;
            if (real) {
              modeScore[i] += rw.grapple;
              // A rope that is not moving you is a rope you are not using.
              const speed = sw.l ? Math.hypot(me.x - (pb?.x ?? me.x), me.y - (pb?.y ?? me.y)) : 0;
              modeScore[i] += rw.ropeSpeed * Math.min(1, speed / 0.5);
            }
          }
          modeScore[i] += rw.ropeTravel * Math.min(1, moved / 0.5);
        } else if (this.modeKey === "v") {
          // VTOL is flown: bonk turns on rotation for the disc (`fixedRotation =
          // false`) and gives it two side jets driven by up/left/right. The
          // tutorial's three rules map straight onto reward: engage the jets,
          // stay in the air, stay upright.
          const plain = me.vt === 1 || me.vt === 2 || me.vt === 3 || me.vt === 4;
          if (plain) modeScore[i] += rw.vtolThrust;
          // Airborne and *staying* in the visible band. The old test was
          // `y < H - 1.5`, and H is the *bottom of the stage*: a disc climbing
          // out the top (y = -30) and a disc sitting on the pit floor both
          // counted as airborne, so the reward said "fine" all the way to a
          // dive. Requiring 0 < y < H also means "off the top of the screen" is
          // no longer free progress.
          const H = STAGE_H / (ns.physics?.ppm ?? 12);
          const W = STAGE_W / (ns.physics?.ppm ?? 12);
          const inBand = me.y > 0.5 && me.y < H - 1.5 && me.x > 0.5 && me.x < W - 0.5;
          if (inBand) modeScore[i] += rw.vtolAirborne;
          // upright: the disc's angle, wrapped so a small angle is close to 0
          const ang = Math.abs(((me.a + Math.PI) % (2 * Math.PI)) - Math.PI);
          modeScore[i] += rw.vtolUpright * Math.max(0, 1 - ang / (Math.PI / 2));
        } else if (this.modeKey === "f") {
          // Push the ball toward the opponent's goal line. Team 2 attacks +x
          // (right), team 3 attacks -x. Both a dense progress term (so there is
          // a gradient from the kickoff) and the goal itself.
          const ball = ns.ball;
          if (ball && ballBefore) {
            const myTeam = me.team ?? 2;
            // Team 2 spawns on the right and *attacks left*: in FootballPhysics
            // the LEFT goal line increments scores[2]. (Reading it the other way
            // round makes the policy defend its own net.)
            const dir = myTeam === 2 ? -1 : 1;
            const p0 = dir * ballBefore.x, p1 = dir * ball.x;
            // Credit only for the ball *you* are playing. FootballPhysics does
            // not expose a last-touch field, so possession is proxied by
            // proximity: a disc within kicking range of where the ball was (or
            // is) gets the progress. Paying everyone unconditionally taught the
            // opposite lesson — the learner's team even scored while it sat
            // still, because the scripted team-mate did the work (+1.0 every
            // tick of any ball movement, for all learners).
            const near = (d, b) => d && b && Math.hypot(d.x - b.x, d.y - b.y) < 2.4;
            const mine = near(me, ballBefore) || near(me, ball);
            if (mine) modeScore[i] += rw.ballAdvance * Math.max(-1, Math.min(1, (p1 - p0) / 0.5));
            // keep the ball off my own line: being near my goal is bad
            const ownLineX = myTeam === 2
              ? (730 - ns.borderThickness - ns.borderThicknessXInner) / (ns.ppm ?? 11)
              : (ns.borderThickness + ns.borderThicknessXInner) / (ns.ppm ?? 11);
            const WD = 730 / (ns.ppm ?? 11);
            modeScore[i] += rw.goalDanger * Math.max(0, 0.25 - Math.abs(ball.x - ownLineX) / WD);
          }
          // kicking the ball at all (the mode's verb) — paid on contact
          if (ball && ballBefore) {
            const moved = Math.hypot(ball.x - ballBefore.x, ball.y - ballBefore.y);
            const near = (d) => d && Math.hypot(d.x - ball.x, d.y - ball.y) < 2.4;
            if (moved > 0.15 && near(me)) modeScore[i] += rw.ballTouch * Math.min(1, moved / 1.0);
          }
          // Approach: a gradient that exists from the kickoff. Without it the
          // only positive signal is a ball contact ~24 units away, so a fresh
          // policy's advantages are pure noise from events it cannot influence
          // (the scripted opponents' goals) and it never learns to move at all —
          // measured: entropy still 2.46 of ln(13) after 400 updates.
          // Wall camping: the spawn corner is a trap — measured, holding "up+right"
          // pins the disc at (65.4, 1.0) and it never moves again, which collected
          // the (zero) approach reward for the rest of the match and sat out every
          // episode at 5.7 units from the ball. A small penalty near the boards
          // gives a gradient back into the pitch.
          const PWM = STAGE_W / (ns.ppm ?? 11), PHM = STAGE_H / (ns.ppm ?? 11);
          const margin = Math.min(me.x, PWM - me.x, me.y, PHM - me.y);
          if (margin < 1.5) modeScore[i] += rw.wallHug * (1.5 - margin);
          const pb = before?.[i];
          if (pb && ballBefore && ball) {
            const d0 = Math.hypot(pb.x - ballBefore.x, pb.y - ballBefore.y);
            const d1 = Math.hypot(me.x - ball.x, me.y - ball.y);
            modeScore[i] += rw.ballApproach * Math.max(-1, Math.min(1, d0 - d1));
          }
          if (footballGoal > 0) modeScore[i] += rw.goalFor;
          if (footballGoal < 0) modeScore[i] += rw.goalAgainst;
        } else if (this.modeKey === "ar" || this.modeKey === "ard") {
          // Arrows are drawn by holding the special key (me.ds charges 0..100)
          // and fire on release; a fired arrow shows up as a new projectile id,
          // and the strength of that shot is the charge at the moment of release.
          if ((me.ds ?? 0) > 0 && rw.arrowDraw) modeScore[i] += rw.arrowDraw;
          const prevCharge = env.prevCharge?.[i] ?? 0;
          const mine = (ns.projectiles ?? []).filter(p => p && p.did === i);
          const prevIds = env.prevArrows?.[i] ?? new Set();
          const ids = new Set(mine.map(p => p.id));
          const released = [...ids].some(id => !prevIds.has(id)) || (prevCharge > 0 && !(me.ds > 0));
          for (const id of ids) if (!prevIds.has(id)) {
            modeScore[i] += rw.arrowFire + rw.arrowCharge * Math.min(1, prevCharge / 100);
          }
          // Hitting someone with an arrow is the point of the mode.
          for (const vi of diedNow) {
            if (vi === i) continue;
            const victim = st.discs[vi];
            if (victim && victim.lhid === i && victim.lht > 0) modeScore[i] += rw.arrowHit;
          }
          env.prevArrows ??= {};
          env.prevArrows[i] = ids;
          env.prevCharge ??= {};
          env.prevCharge[i] = me.ds ?? 0;
          // Close the distance to the nearest enemy (a bow's range is finite).
          let best = null, bd = Infinity;
          for (let j = 0; j < before.length; j++) {
            if (j === i || !before[j] || !ns.discs[j]) continue;
            const d = Math.hypot(before[j].x - before[i].x, before[j].y - before[i].y);
            if (d < bd) { bd = d; best = j; }
          }
          if (best != null && pb && ns.discs[best] !== undefined) {
            const d0 = Math.hypot(before[best].x - pb.x, before[best].y - pb.y);
            const d1 = Math.hypot(ns.discs[best].x - me.x, ns.discs[best].y - me.y);
            modeScore[i] += rw.arrowRange * Math.max(-1, Math.min(1, (d0 - d1) / 0.5));
          }
        }
      }
      env.prevSwing = ns.discs.map(d => (d?.swing ? { l: d.swing.l, real: (d.swing.l ?? 0) >= (rw.grappleMin ?? 1.0) } : null));
    }

    // ── rewards for learner slots ──────────────────────────────────────────
    // (ballInfo was computed above, once per env per tick)
    const reward = new Array(this.learners).fill(0);
    for (let i = 0; i < this.learners; i++) {
      let r = rw.tick;
      if (diedNow.has(i)) r += rw.death;
      // credit: the victim remembers its last contact (lhid, stamped for 120
      // ticks by bonk's own contact listener) — that is the killer.
      for (const vi of diedNow) {
        if (vi === i) continue;
        const victim = st.discs[vi];
        if (victim && victim.lhid === i && victim.lht > 0) r += rw.eliminate;
      }
      // team mode: every surviving member of the winning team gets the win bonus
      const wonRound = roundOver && winner >= 0 &&
        (teamMode ? (ns.discs[winner] && ns.discs[i] && ns.discs[i].team === ns.discs[winner].team) : winner === i);
      if (wonRound) r += rw.win;
      if (rw.approach && before[i] && ns.discs[i]) {
        // push the nearest opponent toward the edge (opt-in shaping)
        let best = null, bd = Infinity;
        for (let j = 0; j < before.length; j++) {
          if (j === i || !before[j] || !ns.discs[j]) continue;
          const d = Math.hypot(before[j].x - before[i].x, before[j].y - before[i].y);
          if (d < bd) { bd = d; best = j; }
        }
        if (best != null) {
          const p0 = Math.abs(before[best].x / W - 0.5), p1 = Math.abs(ns.discs[best].x / W - 0.5);
          r += rw.approach * (p1 - p0);
        }
      }
      if (rw.edge && ns.discs[i]) r += rw.edge * Math.max(0, Math.abs(ns.discs[i].x / W - 0.5) - 0.35);
      r += ballControlReward(env, ns, i, rw, ballInfo);
      r += modeScore[i] ?? 0;
      if (dribbleScored) r += rw.success;
      reward[i] = r;
    }

    if (isVolley) {
      for (let i = 0; i < this.learners; i++) reward[i] += zoneScore[i];
    }

    const info = {
      tick: env.tick, alive: nAlive, winner, deaths: deaths.map(d => ({ i: d.i, code: d.m })),
      roundOver, goals: goalScored, conceded: goalConceded,
      // football: which way the goal went this tick (+1 mine, -1 theirs)
      footballGoal, scores: Array.isArray(ns.scores) ? ns.scores.slice() : null,
      zones: zones.map(z => ({ team: z.ty, p: +(z.p ?? 0), l: z.l })),
      ball: ballInfo ? { ahead: +ballInfo.ahead.toFixed(3), cross: ballInfo.cross,
                         hitter: ballInfo.hitter ?? -1, dv: ballInfo.dv ?? 0,
                         targetDist: +(ballInfo.targetDist ?? 0).toFixed(2),
                         scored: !!dribbleScored,
                         landed: !!ballInfo.landed, landedHalf: ballInfo.landedHalf ?? 0,
                         inAir: !!ballInfo.inAir, height: +(ballInfo.height ?? 0).toFixed(3) } : null,
    };
    if (roundOver) {
      if (winner >= 0) env.wins[winner]++;
      info.wins = env.wins.slice();
    }

    const done = new Array(this.learners).fill(roundOver);
    let obs = null;
    if (wantObs) {
      // pre-reset observation of the deciding tick; zeros are fine on done
      obs = [];
      for (let i = 0; i < this.learners; i++) obs.push(...buildObs(env, i));
    }
    if (roundOver) this._resetEnv(e);
    return { reward, done, info, obs };
  }

  // Flat observation for one env's learners (matches the `obs` shape the normal
  // step path returns when wantObs is set).
  _obsFlat(e) {
    const out = [];
    for (let i = 0; i < this.learners; i++) out.push(...buildObs(this.envs[e], i));
    return out;
  }

  _obsAll() {
    const out = [];
    for (let e = 0; e < this.M; e++) {
      for (let i = 0; i < this.learners; i++) out.push(buildObs(this.envs[e], i));
    }
    return out;
  }

  // Fast-forward: hold `actions` for k physics ticks (bonk is 30 Hz, so k=8 runs
  // ~4 decisions/sec). Observation is built once at the end; rewards accumulate.
  stepFast(actions, k = 8) {
    const M = this.M, L = this.learners;
    const acc = Array.from({ length: M }, () => new Array(L).fill(0));
    let done = new Array(M).fill(false);
    let info = new Array(M).fill(null);
    for (let s = 0; s < k; s++) {
      for (let e = 0; e < M; e++) {
        const out = this._stepEnv(e, actions[e]);
        for (let i = 0; i < L; i++) acc[e][i] += out.reward[i];
        // Sticky: a round can end on ANY tick inside the hold window, and the
        // old `done[e] = out.done[0]` was overwritten by the following ticks,
        // losing every episode end that did not land on the last tick. `info`
        // must also be the one belonging to the tick that actually decided the
        // round — keeping the last one reported the *reset* state instead.
        if (out.done[0]) { done[e] = true; info[e] = out.info; }
        else if (!done[e] && info[e] == null) info[e] = out.info;
      }
    }
    return { obs: this._obsAll(), reward: acc, done: done.map(d => new Array(L).fill(d)), info };
  }

  // Map geometry for the visualiser (shapes/fixtures/bodies, in world units).
  mapSnapshot(e = 0) {
    const st = this.envs[e].state;
    return {
      ppm: st.physics?.ppm ?? st.ppm ?? 12,
      shapes: st.physics?.shapes ?? [], fixtures: st.physics?.fixtures ?? [],
      bodies: this.arenas[e] ? this.arenas[e].bodies : [],
      name: this.arenas[e]?.name,
    };
  }

  // Rich snapshot for rendering / debugging (not used by the training loop).
  snapshot(e = 0) {
    const env = this.envs[e], st = env.state, ppm = st.physics?.ppm ?? st.ppm ?? 12;
    return {
      tick: env.tick, ppm, deadline: env.maxTicks,
      arena: this.arenas[e]?.name,
      discs: st.discs.map((d, i) => d ? {
        i, x: d.x, y: d.y, vx: d.xv, vy: d.yv, a: d.a,
        vigor: d.a1a, heavy: !!d.a1, team: d.team, mass: discMass(d),
        learner: i < this.learners,
        // mode state: needed to *show* that a grapple/arrow policy learned
        swing: d.swing ? { b: d.swing.b, l: d.swing.l, p: d.swing.p } : null,
        aiming: d.ds ? d.ds : 0,          // arrow draw charge (ds) while holding Z
        // VTOL: the jet setting and the body angle. Without these an eval can
        // only see positions, so "is the policy flying or just coasting?" is
        // unanswerable — a win-rate-only metric is exactly the trap that let a
        // non-flying `v` policy look perfect.
        vt: d.vt ?? 0,
        av: d.av ?? 0,
      } : null),
      // live arrows, so an eval can count shots and hits. `k` is a stable
      // identity (slot + birth tick + owner): the array index alone is reused
      // every tick, so "new id appeared" can never detect a shot.
      // football: the ball and the score line (absent in every other mode)
      ball: st.ball ? { x: st.ball.x, y: st.ball.y, xv: st.ball.xv, yv: st.ball.yv } : null,
      scores: st.scores ?? null,
      lscr: st.lscr ?? -1,
      fte: st.fte ?? -1,
      ftu: st.ftu ?? -1,
      projectiles: (st.projectiles ?? []).map((p, i) => p ? {
        i, k: `${i}:${p.t0 ?? 0}:${p.did ?? -1}`,
        x: p.x, y: p.y, xv: p.xv, yv: p.yv, did: p.did, team: p.team, type: p.type,
        t0: p.t0 ?? 0,
      } : null),
      bodies: env.bodiesSnapshot ? null : null,
      sounds: env.A.lastSounds,
      deaths: env.A.lastDeaths,
    };
  }
}

function _rnd(seed) {                      // xorshift32 -> [0,1)
  let x = seed | 0 || 1;
  x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
  return ((x >>> 0) % 100000) / 100000;
}

export { createEngine };
