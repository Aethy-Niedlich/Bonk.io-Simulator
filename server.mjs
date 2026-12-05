// server.mjs — live player for the bonk.io simulation.
//
//   node server.mjs            -> http://localhost:8080
//   node server.mjs classic    -> start on a specific arena
//
// Serves a self-contained canvas client and pushes 30 Hz frames over SSE from
// bonk.io's real physics. Slot 0 is YOU when you press a key; every other slot
// is the scripted bot. Without input it runs as an attract-mode demo.
//
// The arena can be changed at runtime: GET /api/arena?name=<arena>&bots=<n>
// rebuilds the live arena without restarting the process.

import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize, extname } from "node:path";

const ROOT = dirname(fileURLToPath(import.meta.url));
import { realArena, wdbArena } from "./engine/maps/load.mjs";
import { MODES as GAME_MODES } from "./engine/modes.mjs";
import { createEngine, BonkArena, ARENAS, input, NOOP, discMass,
         STAGE_W, STAGE_H, needsTeamMode } from "./engine/bonk.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);

const core = await createEngine();

// ── arena registry ──────────────────────────────────────────────────────────
// Imported maps (engine/maps/*.json) are first-class arenas: anything registered
// here becomes a footer button, an /api/arena target and a /api/map geometry
// payload. See docs/MAPS.md for the import path.
export const MAP_ARENAS = { wdb: { label: "WeiRd DeAth BalL", mode: "sp" } };
// Gamemode test arenas (engine/modes.mjs): each brings its own map, the engine
// mode string (`mo`) and its action set. These are the ones to play to judge
// whether a mode behaves before training anything on it.
export const MODE_ARENAS = {
  gsp: { label: "grapple test", modeKey: "sp" },
  gard: { label: "death arrows test", modeKey: "ard" },
  gar: { label: "arrows test", modeKey: "ar" },
  gv:  { label: "VTOL test", modeKey: "v" },
  gf:  { label: "football test", modeKey: "f" },
};
export const ARENA_NAMES = [...Object.keys(ARENAS), "real",
  ...Object.keys(MAP_ARENAS), ...Object.keys(MODE_ARENAS)];
const DEFAULT_ARENA = process.argv[2] ?? process.env.ARENA ?? "classic";
const DEFAULT_BOTS = Number(process.env.BOTS ?? 3);

// The real "Volleyball" map ships its ball in the sky at 57 m/s as decoration
// (see docs/REFERENCE.md). BonkArena rebuilds the world from `arena.bodies`
// every tick, so the serve has to be authored on the map itself, not on state.
// Served inside the well: the walls and the net both top out at y≈20.8 m, so a
// ball served higher than that is in open sky and can sail off the map.
const COURT_SERVE_Y = 24.0;
function courtServeX(round) {
  const h = ((round * 2654435761) >>> 0) % 1000 / 1000;
  const mid = 30.4, half = 8.0;             // alternate halves a little
  const side = (round % 2) ? 1 : -1;
  return mid + side * (3.0 + 8.0 * h);
}
// The court is played as volleyball (see rl/ → --objective volley): the ball is
// lobbed so it hangs ~1.5 s and comes down inside the receiving team's court,
// which is the serve the trained policy was trained against.
const COURT_W = 61.2, COURT_LANE = 3;
function serveCourtBall(a, round = 1) {
  const bi = ballBodyIndex(a);
  if (bi < 0) return a;
  const b = a.bodies[bi];
  const side = (round % 2) ? 1 : -1;
  const phase = ((round * 2654435761) >>> 0) % 1000 / 1000;
  const fromX = COURT_W / 2 - side * 2.5;
  const recvX = COURT_W / 2 - side * (round % 3 ? 0.60 : 0.42) * (COURT_W / 2);
  const vy = -5.0;                                   // upward, screen coords
  const tFall = (-vy + Math.sqrt(vy * vy + 2 * 20 * (34.2 - COURT_SERVE_Y))) / 20;
  b.p = [fromX, COURT_SERVE_Y];
  b.lv = [(recvX - fromX) / tFall, vy];
  b.av = 0; b.a = 0;
  return a;
}
// Is the ball resting on the sand? (landing = a point in volleyball)
const FLOOR_Y = 34.2;
// `st` is a bonk state (has .physics), not a map — index the bodies directly.
function ballLanded(st) {
  const bodies = st?.physics?.bodies ?? [];
  for (const b of bodies) {
    if (b && b.s && b.s.n === "ball" && b.s.type === "d") {
      return b.p[1] >= FLOOR_Y - 0.45 && Math.abs(b.lv[1]) < 3.0;
    }
  }
  return false;
}
function ballBodyIndex(a) {
  const i = a.bodies.findIndex(b => b && b.s?.n === "ball" && b.s?.type === "d");
  if (i >= 0) return i;
  // Imported maps name their ball themselves ("DeathBall" on WeiRd DeAth BalL).
  return a.bodies.findIndex(b => b && b.s?.type === "d" && b.s?.bu);
}

function buildArena(name, round = 1) {
  // `round` decides which court the serve lands in, so it has to be the live
  // round number: serving every round to the same side meant one team never
  // received a ball at all.
  if (name === "real") return serveCourtBall(realArena(), round);
  if (name === "wdb") return wdbArena();
  if (MODE_ARENAS[name]) return GAME_MODES[MODE_ARENAS[name].modeKey].arena();
  return (ARENAS[name] ?? ARENAS.classic)();
}

// ── live arena (rebuildable at runtime) ─────────────────────────────────────
let arenaName = ARENA_NAMES.includes(DEFAULT_ARENA) ? DEFAULT_ARENA : "classic";
let arena = buildArena(arenaName);
let bots = Math.min(7, Math.max(1, DEFAULT_BOTS));
let N = bots + 1;

let teamMode = needsTeamMode(arena);
let A = new BonkArena(core, { arena, n: N, gameSettings: { map: null, mo: moFor(arenaName), bal: [], tea: teamMode } });
// Human input is a 6-bit mask (left=1 right=2 up=4 down=8 action=16 action2=32).
// The live player pushes it over a one-way input stream (/api/in) so a keypress
// lands on the very next 30 Hz tick instead of waiting for an HTTP round trip.
// Flags raised by HTTP/SSE are sticky (they survive stickier than a socket that
// dies silently); stream bytes are processed in order before each step.
let humanBits = 0;
const HUMAN_KEYS = [[1, "left"], [2, "right"], [4, "up"], [8, "down"], [16, "action"], [32, "action2"]];
const bitsToInput = (b) => {
  const o = {};
  for (const [bit, name] of HUMAN_KEYS) if (b & bit) o[name] = true;
  return o;
};
const human = { left: false, right: false, up: false, down: false, action: false, action2: false };

let humanEverPlayed = false;
let wins = new Array(N).fill(0);
let roundNo = 1;
let tickInRound = 0;
let flash = [];            // transient bonk/death effects
let pendingResetAt = -1;
let lastPoint = null;          // volleyball: who scored the last point

// Imported maps keep their own win zones: on "WeiRd DeAth BalL" the two end
// walls are `ty:2` / `ty:3` goal zones, and a zone only fires when the *ball*
// (a phys body, not a player) touches it — that IS the scoring rule of the map,
// so unlike the volleyball court the zones must stay switched on.
const HANDS_OFF_MODE = name => !!MAP_ARENAS[name] || !!MODE_ARENAS[name];
// The engine mode string for the live arena. Imported/mode arenas know their own.
function moFor(name) {
  if (MODE_ARENAS[name]) return GAME_MODES[MODE_ARENAS[name].modeKey].mo;
  // An imported map knows its own mode (`mm.mo` in the live dump; the volleyball
  // court is classic "b"). This used to hard-code "v", so the court rendered as a
  // VTOL arena — wings on every disc and none of the map's real modes.
  const own = arena?.meta?.mo ?? arena?.mm?.mo;
  return typeof own === "string" && own ? own : "b";
}

function makeArena(name, botsWanted) {
  arena = buildArena(name, roundNo);
  N = bots + 1;
  // Keep the map's real cap zones for team detection, then turn them off: on the
  // volleyball court they are buried below the floor (dead as goals) but very
  // much alive as traps -- a disc drifting near one is captured and the round
  // ends in ~2 s. Training strips them too, so the sim must match.
  const origArena = arena;
  teamMode = needsTeamMode(origArena);
  const zoneTeams = (origArena.capZones ?? []).map(z => z && z.ty).filter(t => t != null);
  if (zoneTeams.length && !HANDS_OFF_MODE(name)) arena = { ...arena, capZones: [] };
  // Slot->team assignment must match engine/env_js.mjs (training) exactly: the
  // observation is team-relative, so swapping which side owns which team id makes
  // the trained policy defend the wrong half. Training: slot i -> two[i % 2]
  // with two = the map's zone-owning teams.
  let teams = null;
  // Football is a two-team game by definition and FootballPhysics only creates
  // discs for teams 2 and 3.
  const isFootball = origArena.ga === "f";
  if (isFootball) teams = Array.from({ length: N }, (_, i) => (i % 2 === 0 ? 2 : 3));
  else if (teamMode) {
    const two = zoneTeams.length ? [...new Set(zoneTeams)] : [3, 2];
    teams = Array.from({ length: N }, (_, i) => two[i % two.length]);
  }
  const A2 = new BonkArena(core, {
    arena, n: N, teams,
    gameSettings: { map: null, mo: moFor(name), bal: [], tea: teamMode },
  });
  if (isFootball) attachFootball(A2, origArena);
  return A2;
}

/**
 * Swap a BonkArena onto bonk's FootballPhysics. The live server drives the arena
 * directly (`A.state`, `A.step`), so the football driver has to present the same
 * surface — exactly like `BonkVecEnv._makeFootball` does for training.
 */
function attachFootball(A2, arena) {
  const FP = core.FootballPhysics;
  const fp = new FP();
  const cfg = arena.football ?? {};
  const players = Array.from({ length: A2.n }, (_, i) => ({ id: i, team: A2.state.discs[i].team }));
  const gs = { ga: "f", mo: "f", map: null };
  const fresh = (seed = 0) => {
    const st = FP.createNewState(players, null, seed);
    for (const k of ["goalHeight", "borderThickness", "borderThicknessXInner", "borderThicknessYInner", "ppm"]) {
      if (cfg[k] != null) st[k] = cfg[k];
    }
    st.ftu = 90;
    return st;
  };
  A2.state = fresh(0);
  A2.kickoff = 0;
  A2.step = function (inputs) {
    const next = fp.step(this.state, inputs, undefined, 30, gs, 1);
    if (!next) return this.state;
    this.state = next;
    this.tick++;
    return next;
  };
  A2.resetFootball = function () { this.state = fresh(0); this.kickoff++; return this.state; };
}

function rebuild(name, botsWanted) {
  if (name && ARENA_NAMES.includes(name) && name !== arenaName) arenaName = name;
  if (Number.isFinite(botsWanted) && botsWanted > 0) bots = Math.min(7, Math.max(1, botsWanted));
  A = makeArena(arenaName);
  wins = new Array(N).fill(0);
  roundNo = 1; tickInRound = 0; pendingResetAt = -1; flash = [];
  // `human` is a const binding — reset it in place so closures keep referring
  // to the same object (reassigning used to throw and abort the switch midway).
  for (const k in human) human[k] = false;
  humanBits = 0; latestInput = -1; humanEverPlayed = false;
  return { arena: arenaName, bots, players: N, policyBots };
}

// ── bot ─────────────────────────────────────────────────────────────────────
// ── trained policy (optional) ───────────────────────────────────────────────
// rl/export_policy.py writes the PPO network as a plain JSON MLP, so the server
// can drive slots with the trained bot without needing torch installed.
//   POLICY=runs/volley_policy.json POLICY_BOTS=1 node server.mjs
function loadPolicy(file) {
  try {
    const p = JSON.parse(readFileSync(file, "utf8"));
    return p.layers ? p : null;
  } catch { return null; }
}
function policyAct(P, obs) {
  let x = obs;
  for (let l = 0; l < P.layers.length; l++) {
    const { W, b } = P.layers[l];
    const y = new Array(b.length);
    for (let i = 0; i < b.length; i++) {
      let s = b[i];
      for (let j = 0; j < x.length; j++) s += x[j] * W[i][j];
      y[i] = s;
    }
    x = l === P.layers.length - 1 ? y : y.map(v => (v > 0 ? v : 0));
  }
  let bi = 0;
  for (let i = 1; i < x.length; i++) if (x[i] > x[bi]) bi = i;
  return bi;
}
const POLICY_FILE = process.env.POLICY ?? "runs/volley_policy.json";
const policy = existsSync(POLICY_FILE) ? loadPolicy(POLICY_FILE) : null;
let policyBots = Number(process.env.POLICY_BOTS ?? 0);   // how many bot slots it drives


const BOT = { aggression: 0.65, edgeFear: 1, noise: 0.12 };
function botAction(st, i, mo) {
  const me = st.discs[i];
  if (!me) return NOOP;
  // Football: chase the ball, push it toward the opponent's line. The generic
  // brain below reads `st.physics` (absent in football) and thinks in terms of
  // grounded bonks; on a flat pitch the ball is the whole game.
  if (st.football || (st.ball && !st.physics)) {
    const b = st.ball;
    if (!b) return NOOP;
    const attack = me.team === 2 ? 1 : -1;                // push the ball this way
    const behind = b.x - attack * 1.5;
    const dx = behind - me.x, dy = b.y - me.y;
    const near = Math.hypot(b.x - me.x, b.y - me.y) < 1.9;
    if (near && Math.sign(b.x - me.x) === attack) return input({ action: true });
    if (Math.abs(dy) > 1.1) return input(dy > 0 ? { down: true } : { up: true });
    if (Math.abs(dx) > 0.4) return input(dx > 0 ? { right: true } : { left: true });
    return NOOP;
  }
  const ppm = st.physics.ppm, W = STAGE_W / ppm, H = STAGE_H / ppm;
  const cx = W / 2;
  let best = null, bd = Infinity;
  for (let j = 0; j < st.discs.length; j++) {
    if (j === i || !st.discs[j]) continue;
    const o = st.discs[j], d = Math.hypot(o.x - me.x, o.y - me.y);
    if (d < bd) { bd = d; best = o; }
  }
  const edge = Math.abs(me.x - cx) / (W / 2);
  const grounded = Math.abs(me.yv) < 0.6;
  // Arrow modes have no bonk: the bow is the whole fight. bonk's mechanic is
  // "hold action2 to draw (only while a1a == 1000), steer the aim with left/right
  // (the disc drifts, exactly like the real client), release to fire", and the
  // shot lands on angle `da`. Both `ds` (charge) and `da` are in the payload, so
  // the bot can aim properly instead of guessing.
  if (mo === "ar" || mo === "ard") {
    if (!best || !grounded) return NOOP;
    const ax = best.x - me.x, ay = best.y - me.y;
    const want = (Math.atan2(ay, ax) * 180 / Math.PI + 360) % 360;
    const have = (((me.da ?? 0) % 360) + 360) % 360;
    const delta = ((want - have + 540) % 360) - 180;    // signed shortest turn
    const turn = Math.abs(delta) > 7 ? (delta > 0 ? { right: true } : { left: true }) : {};
    const ds = me.ds ?? 0;
    if (ds === 0) return input({ ...turn, action2: true });                 // start drawing
    if (ds >= 40 && Math.abs(delta) < 12) return input(turn);               // release = fire
    return input({ ...turn, action2: true });                               // keep drawing
  }
  // Grapple: the generic brain below only ever pressed `action` (heavy), so an
  // `sp` arena never had a rope in it. Hold action2 to latch, release to drop —
  // that is the whole mechanic, and `swing`/`a1a` in the payload say when it is
  // allowed and when it is already out.
  if (mo === "sp") {
    // Hold to latch (the engine grips whatever surface is in reach), keep
    // holding while the rope is out, and let go once the disc is being flung
    // upward — that release is what turns a swing into a throw.
    if (me.swing) return (me.yv ?? 0) < -2 ? input({}) : input({ action2: true });
    if ((me.a1a ?? 0) > 500) return input({ action2: true });
    return NOOP;
  }
  if (edge > 0.74) return input({ [me.x < cx ? "right" : "left"]: true });
  if (!best) return NOOP;
  const dx = best.x - me.x;
  const dir = dx > 0 ? "right" : "left";
  if (Math.abs(dx) < 2.2 && grounded && best.y > me.y + 0.4 && BOT.aggression > 0.3) {
    return input({ up: true, [dir]: true });
  }
  if (bd < 2.6 && me.a1a > 350 && me.y < best.y) return input({ action: true });
  if (Math.abs(dx) < 0.6) return grounded ? input({ up: true }) : NOOP;
  return input({ [dir]: true });
}

// ── low-latency input channel ───────────────────────────────────────────────
// A one-way WebSocket: 1 message = 1 byte (bit0..5 = left/right/up/down/action/
// action2). The tick loop reads `latestInput` before each step, so a keypress
// costs at most one tick (33 ms) plus a local round trip. The same protocol is
// accepted on the HTTP input stream (/api/in) for non-browser clients.
let latestInput = -1;          // -1 = nothing received yet
let latestInputAt = 0;
const applyDelays = [];        // ms from "input arrived" to "applied in a tick"
let inputWs = null;

function setInputBits(b) {
  latestInput = b & 63;
  latestInputAt = performance.now();
  humanEverPlayed = true;
  if (inputWs && inputWs.readyState === 1) {
    try { inputWs.send("ok"); } catch {}
  }
}

function drainInput() {
  if (latestInput < 0) return;
  humanBits = latestInput;
  latestInput = -1;
  applyDelays.push(+(performance.now() - latestInputAt).toFixed(1));
  if (applyDelays.length > 24) applyDelays.shift();
}

function attachInputStream(req, res) {
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "cache-control": "no-store",
  });
  const state = { bytes: Buffer.alloc(0) };
  req.on("data", (chunk) => {
    state.bytes = Buffer.concat([state.bytes, chunk]);
    let last = -1;
    for (let i = 0; i + 1 < state.bytes.length; i++) if (state.bytes[i] === 0x50) last = state.bytes[i + 1];
    state.bytes = state.bytes.subarray(Math.max(0, state.bytes.length - 64));
    if (last >= 0) setInputBits(last);
  });
  const done = () => { try { res.end(); } catch {} };
  req.on("close", done);
  req.on("error", done);
  res.on("error", done);
}

// Observation for slot i. This mirrors buildObs() + ballFeatures() in
// engine/env_js.mjs field for field — the policy can only play on the court if
// these numbers mean exactly what they meant during training.
const SRV_ACTIONS = [{}, { left: true }, { right: true }, { up: true },
                     { up: true, left: true }, { up: true, right: true }, { action: true }];
const OBS_DIM = 76;
function buildObsFor(st, i, tick = tickInRound, maxTicks = 600) {
  const ppm = st.physics?.ppm ?? st.ppm ?? 12, W = STAGE_W / ppm, H = STAGE_H / ppm;
  const out = new Float32Array(OBS_DIM);
  const me = st.discs[i];
  if (!me) { out.fill(0); if (OBS_DIM > 7) out[7] = 1; return out; }
  let p = 0;
  const V = 25, dir = me.team === 3 ? 1 : -1;
  out[p++] = dir * me.x / W; out[p++] = me.y / H;
  out[p++] = dir * me.xv / V; out[p++] = me.yv / V;
  out[p++] = me.a1a / 1000; out[p++] = me.a1 ? 1 : 0;
  out[p++] = Math.abs(me.yv) < 0.6 ? 1 : 0; out[p++] = 0;
  const others = [];
  for (let j = 0; j < st.discs.length; j++) {
    if (j === i || !st.discs[j]) continue;
    const o = st.discs[j];
    others.push([(o.x - me.x) / W, (o.y - me.y) / H, o.xv / V, o.yv / V,
      1, j === me.lhid ? 1 : 0, Math.hypot(o.x - me.x, o.y - me.y) / W]);
  }
  others.sort((a, b) => a[6] - b[6]);
  for (let k = 0; k < 7; k++) {
    const o = others[k];
    if (o) { out[p++] = o[0]; out[p++] = o[1]; out[p++] = o[2]; out[p++] = o[3]; out[p++] = o[4]; out[p++] = o[5]; }
    else p += 6;
  }
  out[p++] = dir * (me.x / W - 0.5);
  out[p++] = 1 - Math.min(1, Math.abs(me.x / W - 0.5) * 2);
  out[p++] = Math.max(0, 1 - tick / Math.max(1, maxTicks));
  for (let z = 0; z < 9; z++) out[p++] = 0;          // zone features (stripped)
  out[p++] = 0; out[p++] = 0;                        // mine / theirs
  // football keeps its ball outside `physics`; normalise both shapes here
  const bi = st.physics?.bodies ? st.physics.bodies.findIndex(b => b && b.s && b.s.n === "ball") : -1;
  const ball = bi >= 0 ? st.physics.bodies[bi]
    : st.ball ? { p: [st.ball.x, st.ball.y], lv: [st.ball.xv ?? 0, st.ball.yv ?? 0] } : null;
  if (ball) {
    const VS = 40;
    out[p++] = dir * (ball.p[0] - me.x) / W;
    out[p++] = (ball.p[1] - me.y) / H;
    out[p++] = dir * ball.lv[0] / VS;
    out[p++] = ball.lv[1] / VS;
    out[p++] = Math.hypot(ball.p[0] - me.x, ball.p[1] - me.y) / W;
    out[p++] = Math.min(1, Math.hypot(ball.lv[0], ball.lv[1]) / VS);
    out[p++] = dir * (ball.p[0] - W / 2) / (W / 2);
    out[p++] = ball.p[1] / H;
    out[p++] = dir * (ball.lv[0] - (me.xv ?? 0)) / VS;
    out[p++] = (ball.lv[1] - (me.yv ?? 0)) / VS;
    out[p++] = ball.a ?? 0;
    out[p++] = 1;
  } else p += 12;
  return out;
}

// ── simulation loop (30 Hz, bonk's own rate) ────────────────────────────────
function simTick() {
  drainInput();
  const st = A.state;
  const n = st.discs.length;
  const ins = new Array(n);
  for (let i = 0; i < n; i++) {
    if (!st.discs[i]) { ins[i] = NOOP; continue; }
    if (i === 0 && humanEverPlayed) ins[i] = input(bitsToInput(humanBits));
    else if (policy && i >= 1 && i < 1 + policyBots) {
      ins[i] = input(SRV_ACTIONS[policyAct(policy, buildObsFor(st, i))] ?? {});
    } else ins[i] = botAction(st, i, moFor(arenaName));
  }
  A.step(ins);
  tickInRound++;

  // effects
  for (const s of A.lastSounds) {
    if (s[0] === "discDisc" && s[1] > 4.5) {
      const d = st.discs[s[2]];
      if (d) flash.push({ t: 0, life: 12, x: d.x, y: d.y, kind: "bonk", mag: Math.min(1, s[1] / 14) });
    }
  }
  for (const d of A.lastDeaths) {
    if ((d.f ?? 0) <= 1) flash.push({ t: 0, life: 26, x: d.x, y: d.y, kind: "death", mag: 1, m: d.m });
  }
  flash = flash.filter(f => ++f.t < f.life);

  // round end: on the volleyball court a point ends when the ball touches the
  // sand — the team whose half it lands in concedes. Elsewhere: last one (or
  // last team) standing.
  const aliveIdx = A.state.discs.map((d, i) => (d ? i : -1)).filter(i => i >= 0);
  const aliveTeams = new Set(aliveIdx.map(i => A.state.discs[i].team));
  let volleyballPoint = false;
  const biNow = arenaName === "real" ? ballBodyIndex(arena) : -1;
  if (arenaName === "real" && biNow >= 0 && ballLanded(A.state) && pendingResetAt < 0) {
    const bb = A.state.physics.bodies[biNow];
    const landedTeam = bb.p[0] > COURT_W / 2 ? 3 : 2;      // whose sand it hit
    const winnerTeam = landedTeam === 3 ? 2 : 3;
    const scorerSlot = A.state.discs.findIndex((d) => d && d.team === winnerTeam);
    if (scorerSlot >= 0) wins[scorerSlot]++;
    lastPoint = { concededBy: landedTeam, scorer: winnerTeam, round: roundNo };
    volleyballPoint = true;
    pendingResetAt = tickInRound + 45;
    flash.push({ t: 0, life: 45, x: STAGE_W / 24, y: STAGE_H / 24,
                 kind: "round", w: -1, team: winnerTeam });
  }
  // Imported maps keep their real win zones, so the zones end the round: the
  // engine kills every disc whose team != the zone's capType (death code 3).
  // If nobody is left but both teams died, nobody scores.
  const zoneGoal = HANDS_OFF_MODE(arenaName) &&
    A.lastDeaths?.some?.(d => d.m === 3) === true;
  const over = volleyballPoint || zoneGoal || (teamMode ? aliveTeams.size <= 1 : aliveIdx.length <= 1);
  if (over || tickInRound > 30 * 150) {
    if (pendingResetAt < 0) {
      pendingResetAt = tickInRound + 45;
      const w = aliveIdx.length ? aliveIdx[0] : -1;
      if (w >= 0) {
        const winTeam = A.state.discs[w].team;
        for (const i of aliveIdx) if (A.state.discs[i].team === winTeam) wins[i]++;
        flash.push({ t: 0, life: 45, x: STAGE_W / 24, y: STAGE_H / 24,
                     kind: "round", w, team: teamMode ? winTeam : -1 });
      } else {
        flash.push({ t: 0, life: 45, x: STAGE_W / 24, y: STAGE_H / 24, kind: "round", w: -1, team: -1 });
      }
    }
  }
  // Keep the ball in play: the sky above the wall tops is open, so a hard hit
  // can launch it off the map. Real matches just fetch a new ball.
  const BALL = arenaName === "real" ? ballBodyIndex(arena) : -1;
  if (BALL >= 0 && A.state?.physics) {
    const bb = A.state.physics.bodies[BALL];
    if (bb && (bb.p[1] < 19 || bb.p[0] < 0 || bb.p[0] > 61.2 || bb.lv?.[1] < -80)) {
      const ab = arena.bodies[BALL];
      ab.p = [courtServeX(roundNo + tickInRound), COURT_SERVE_Y];
      ab.lv = [0, 0]; ab.av = 0;
    }
  }
  if (pendingResetAt > 0 && tickInRound >= pendingResetAt) {
    A = makeArena(arenaName);
    roundNo++; tickInRound = 0; pendingResetAt = -1;
  }
}

// ── frame serialisation ─────────────────────────────────────────────────────
// Football's per-tick payload. The pitch is generated from `borderThickness*`
// inside FootballPhysics, so the walls are described as four rectangles derived
// the same way instead of read out of a physics blob.
function footballFrame(st) {
  const ppm = st.ppm ?? 11;
  const ball = st.ball ? { x: +st.ball.x.toFixed(4), y: +st.ball.y.toFixed(4),
                           xv: +(st.ball.xv ?? 0).toFixed(3), yv: +(st.ball.yv ?? 0).toFixed(3) } : null;
  const discs = st.discs.map(d => d ? {
    i: d.i, x: +d.x.toFixed(4), y: +d.y.toFixed(4), a: +(d.a ?? 0).toFixed(3),
    vx: +(d.xv ?? 0).toFixed(3), vy: +(d.yv ?? 0).toFixed(3), team: d.team,
  } : null);
  return {
    tick: tickInRound, round: roundNo, ppm, arena: arenaName, teamMode: true, football: true,
    mo: "f", ftu: st.ftu ?? -1, fte: st.fte ?? -1, lscr: st.lscr ?? -1,
    stage: { w: STAGE_W, h: STAGE_H },
    bodies: [], ball, scores: Array.isArray(st.scores) ? st.scores.slice() : null,
    discs,
    // FootballCanvasHandler reads exactly {ppm, ni, discs, ball, scores, fte, ftu,
    // lscr, sts} off a step and nothing else. The browser gated every frame on
    // `frame.engine` and rebuilt its step from it, so a bare footballFrame with no
    // engine envelope meant every football tick was silently dropped — the pitch
    // never appeared no matter what /api/geometry returned.
    engine: {
      football: true, ppm, rc: st.rc ?? 0, ftu: st.ftu ?? -1, fte: st.fte ?? -1,
      lscr: st.lscr ?? -1, sts: null, ball, discs,
      players: playerSlots(),
      capZones: [], projectiles: [], discDeaths: [], bodies: [],
    },
  };
}

function frame() {
  const st = A.state;
  // Football states have no `physics` blob at all (FootballPhysics owns its own
  // Box2D world and exposes the pitch as plain numbers), so every read below has
  // to survive its absence: the first version of this crashed the whole player
  // with "Cannot read properties of undefined (reading 'ppm')" the moment the
  // football test button was pressed.
  if (!st.physics) return footballFrame(st);
  const ppm = st.physics.ppm;
  // step() rebuilds map.physics.bodies every tick with live pose/rotation/velocity
  // (dynamic and kinematic bodies move: the ball, the indicator, the blink
  // platform). The static authoring bodies in `arena.bodies` are only the
  // round-start poses, so the renderer must use these.
  const bodies = st.physics.bodies.map((b, i) => b ? {
    i, p: [+b.p[0].toFixed(4), +b.p[1].toFixed(4)],
    a: +(b.a ?? 0).toFixed(5), fx: b.fx, s: b.s?.type ?? "s", n: b.s?.n ?? null,
  } : null);
  return {
    tick: tickInRound, round: roundNo, ppm, arena: arenaName, teamMode, bodies,
    // Which bonk mode this arena runs. bonk's PlayerRenderer only draws the
    // mode's visuals when the *client's* gameSettings.mo matches: `sp` draws the
    // grapple rope, `ar`/`ard` draw arrows (and the bow being drawn), and `v`
    // draws the VTOL wings. The client used to hard-code "ar", so every gamemode
    // rendered as a plain bonk match with no mode graphics at all.
    mo: moFor(arenaName),
    stage: { w: STAGE_W, h: STAGE_H },
    discs: st.discs.map((d, i) => d ? {
      i, x: +d.x.toFixed(4), y: +d.y.toFixed(4), a: +d.a.toFixed(3),
      vx: +d.xv.toFixed(2), vy: +d.yv.toFixed(2),
      heavy: !!d.a1, vigor: Math.round(d.a1a),
      mass: +discMass(d).toFixed(2), team: d.team,
      you: i === 0 && humanEverPlayed,
    } : null),
    wins, human: humanEverPlayed,
    // Compact engine state for in-browser rendering with bonk's CanvasHandler.
    // Rounded (not truncated) so it round-trips at bonk's 7-dp trig precision.
    engine: enginePayload(),
    flash: flash.map(f => ({ ...f, x: +f.x.toFixed(3), y: +f.y.toFixed(3) })),
  };
}
// Static per-round geometry: shapes/fixtures/joints/bodies *at round start*,
// streamed once. Live body poses arrive every tick in frame().bodies.
function geometryPayload() {
  const st = A.state;
  // football has no `physics` blob: reuse the synthesised pitch description
  if (!st.physics) {
    const m = mapPayload();
    return {
      arena: arenaName, label: m.label, teamMode: true, bots, ppm: m.ppm, mo: "f",
      shapes: m.shapes, fixtures: [], joints: [], bro: null, ss: null, bodies: [],
      football: true, goalLines: m.goalLines,
      // FootballCanvasHandler.render() reads `prevStep.ball` unconditionally, so
      // the pre-first-frame seed step needs a ball position. Without it the very
      // first render threw ("Cannot read properties of null (reading 'x')") and
      // index.html fell back to the hand-drawn Canvas2D player.
      ball: st.ball ? { x: st.ball.x, y: st.ball.y } : { x: 0, y: 0 },
      scores: [0, 0, 0, 0],
      capZones: [],
      spawnDiscs: (st.discs ?? []).map(d => d ? {
        x: d.x, y: d.y, a: d.a ?? 0, av: d.av ?? 0, team: d.team,
        totalRadius: d.totalRadius ?? d.radius ?? 1, ds: 0, da: 0, vt: 0,
        a1: false, a1a: 1000, a2: false, lhid: false, ni: true, swing: null,
      } : null),
      discRadius: st.discs?.[0]?.totalRadius ?? 1,
      // Every slot must be a real record. A dead disc between rounds is null in
      // `st.discs`, and emitting `null` here made the page throw inside
      // makePlayers() *during startup* (1 load in ~15), which index.html reports
      // as the Canvas2D fallback — a bonk renderer that never even started.
      players: st.discs.map((d, i) => ({ i, team: d?.team ?? null, name: `bot ${i}` })),
      stage: { w: STAGE_W, h: STAGE_H },
      arenas: ARENA_NAMES,
    };
  }
  return {
    arena: arenaName, label: arena?.name ?? arenaName, teamMode, bots, ppm: st.physics.ppm,
    mo: moFor(arenaName),
    shapes: st.physics.shapes, fixtures: st.physics.fixtures,
    joints: st.physics.joints, bro: st.physics.bro, ss: st.physics.ss,
    bodies: JSON.parse(JSON.stringify(st.physics.bodies)),
    capZones: (st.capZones ?? []).map(z => z ? { ...z, p: 0, o: -1, ot: -1 } : null),
    // The spawn discs, in step shape. The client's first render happens before
    // any /events frame, and bonk's PlayerRenderer dereferences `discs[i]`
    // without null checks, so it needs real positions up front.
    spawnDiscs: (st.discs ?? []).map(d => d ? {
      x: d.x, y: d.y, a: d.a ?? 0, av: d.av ?? 0, team: d.team,
      totalRadius: d.totalRadius ?? d.radius ?? 1, ds: 0, da: 0, vt: 0,
      a1: false, a1a: 1000, a2: false, lhid: false, ni: true, swing: null,
    } : null),
    discRadius: st.discs?.[0]?.totalRadius ?? 1,
    // Same reasoning as the football payload above: never emit a null slot.
    players: st.discs.map((d, i) => ({ i, team: d?.team ?? null, name: `bot ${i}` })),
    stage: { w: STAGE_W, h: STAGE_H },
    arenas: ARENA_NAMES,
  };
}

// ~1.6 KB at 30 Hz: exactly the fields bonk's own renderer reads.
// Player slots in bonk's own shape. Only `team` is read by the renderers, but
// keeping id/name in the same object means the same helper serves both payloads.
function playerSlots() {
  return Array.from({ length: Math.max(N, A.state.discs.length) }, (_, i) => {
    const d = A.state.discs[i];
    return { id: i, i, team: d?.team ?? 0, nam: `bot ${i}` };
  });
}

// How many player slots this arena has. A winning round reports fewer discs than
// the arena seats, so the payload is padded back up to this.
function nDiscs() { return N; }

function enginePayload() {
  const st = A.state;
  const n = (v, d = 3) => Number.isFinite(v) ? +v.toFixed(d) : 0;
  return {
    rc: st.rc ?? 0,
    // `players` is read by Player.render() (players[i].team, on every death) and
    // by GameMessages (it counts entries to decide the round-end copy). It was
    // never serialised, so the first death after a mode switch threw
    // "Cannot read properties of undefined (reading '3')" and the browser frame
    // was dropped.
    players: playerSlots(),
    // `discs` must keep a stable length. When a round is won bonk hands back a
    // 1-entry array (just the winner), and PlayerRenderer.move() dereferences
    // `discs[playerID]` on BOTH steps, so a shrinking payload threw mid-rollover
    // and the frame was dropped. Null-pad to the arena's player count instead;
    // bonk already renders null discs as absent (that is how it shows a dead
    // player between respawns).
    discs: Array.from({ length: Math.max(nDiscs(), st.discs.length) }, (_, i) => st.discs[i]).map(d => d ? {
      x: n(d.x), y: n(d.y), a: n(d.a), av: n(d.av, 2),
      a1a: Math.round(d.a1a), a1: !!d.a1, a2: !!d.a2, ni: !!d.ni,
      team: d.team, ds: d.ds, da: d.da, lhid: d.lhid, vt: d.vt,
      // The grapple rope is drawn by PlayerRenderer.doGrapple() from
      // `discs[i].swing = {b: bodyIndex, p: [x, y], l: length}` — anchor body,
      // grip point in the body's frame, rope length. Without it (it was stripped
      // from the payload) a grappling disc showed no rope at all.
      swing: d.swing ? { b: d.swing.b, p: [d.swing.p[0], d.swing.p[1]], l: d.swing.l } : null,
    } : null),
    // football owns its pitch inside FootballPhysics; there is no `physics` blob
    bodies: (st.physics?.bodies ?? []).map(b => b ? {
      p: [n(b.p[0], 4), n(b.p[1], 4)], a: n(b.a, 5), fx: b.fx, fz: { on: !!b.fz?.on },
    } : null),
    capZones: (st.capZones ?? []).map(z => z ? { i: z.i, p: n(z.p, 3), l: z.l, ty: z.ty } : null),
    // NOTE the field names: bonk's Arrow.move() reads `projectiles[i].x/.y/.a`
    // (flat), and RoundGraphics reads `discDeaths[i].f/.i/.x/.y/.xv/.yv`. Sending
    // `p: [x, y]` here put every arrow at NaN and dropped the death splats.
    projectiles: (st.projectiles ?? []).map(pr => pr ? {
      did: pr.did, team: pr.team,
      x: n(pr.x, 3), y: n(pr.y, 3), a: n(pr.a, 4), sp: n(pr.sp, 2),
    } : null),
    discDeaths: (st.discDeaths ?? []).map(x => x ? {
      i: x.i, f: x.f ?? 0, m: x.m,
      x: n(x.x, 3), y: n(x.y, 3), xv: n(x.xv, 3), yv: n(x.yv, 3),
    } : null),
  };
}

function mapPayload() {
  const st = A.state;
  // Football: the pitch is generated by FootballPhysics and its walls live in a
  // private Box2D world, so describe the four borders from the same numbers the
  // physics uses (borderThickness* / ppm). Without this the client got no map at
  // all and the arena switch failed.
  if (!st.physics) {
    const ppm = st.ppm ?? 11, W = STAGE_W / ppm, H = STAGE_H / ppm;
    const bt = (st.borderThickness ?? 0) / ppm, btiX = (st.borderThicknessXInner ?? 0) / ppm;
    const btiY = (st.borderThicknessYInner ?? 0) / ppm;
    const gh = (st.goalHeight ?? 0) / ppm;
    const t = Math.max(bt, 0.6);
    const mid = { w: W - 2 * t, h: Math.max(0.4, (H - 2 * t - 2 * gh) / 2) };
    return {
      name: arenaName, teamMode: true, football: true, mo: "f",
      label: arenaName === "real" && arena?.name ? `real “${arena.name}”` : (arena?.name ?? "football"),
      ppm,
      shapes: [
        { type: "bx", w: mid.w, h: mid.h, c: [W / 2, t + mid.h / 2] },              // top border
        { type: "bx", w: mid.w, h: mid.h, c: [W / 2, H - t - mid.h / 2] },          // bottom border
        { type: "bx", w: t, h: H, c: [t / 2, H / 2] },                              // left wall
        { type: "bx", w: t, h: H, c: [W - t / 2, H / 2] },                          // right wall
      ],
      fixtures: [], bodies: [],
      goalLines: { left: btiX + bt, right: W - btiX - bt, mouthHalf: gh },
      spawns: st.discs.filter(Boolean).map(d => [d.x, d.y]),
      stage: { w: STAGE_W, h: STAGE_H },
      arenas: ARENA_NAMES,
      bots,
    };
  }
  return {
    name: arenaName, teamMode, mo: moFor(arenaName),
    label: arenaName === "real" && arena?.name ? `real “${arena.name}”` : (arena?.name ?? arenaName),
    ppm: st.physics.ppm,
    shapes: st.physics.shapes,
    fixtures: st.physics.fixtures,
    bodies: arena.bodies,
    spawns: st.discs.filter(Boolean).map(d => [d.x, d.y]),
    stage: { w: STAGE_W, h: STAGE_H },
    arenas: ARENA_NAMES,
    bots,
  };
}

// ── http ────────────────────────────────────────────────────────────────────
const clients = new Set();
// Re-read on each request: the page is small, and caching it meant edits to
// web/index.html silently did nothing until the server was restarted.
const pageHtml = () => readFileSync(join(HERE, "web", "index.html"), "utf8");
const json = (res, obj, code = 200) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
};

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;

  if (p === "/" || p === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return res.end(pageHtml());
  }
  // switch arena / bot count at runtime (this is what the footer buttons call)
  if (p === "/api/arena") {
    try {
      if (url.searchParams.has("policy")) {
        const v = Number(url.searchParams.get("policy"));
        policyBots = Number.isFinite(v) ? Math.max(0, Math.min(7, v)) : 0;
      }
      const info = rebuild(url.searchParams.get("name"), Number(url.searchParams.get("bots")));
      return json(res, { ok: true, ...info, map: mapPayload() });
    } catch (e) {
      // never let a bad arena request take the whole player down
      console.error("arena switch failed:", e && e.message);
      return json(res, { ok: false, error: String(e && e.message) }, 500);
    }
  }
  if (p === "/api/map") return json(res, mapPayload());

  // Full geometry for the in-browser bonk renderer (sent once per arena). The
  // client rebuilds `{physics, discs, capZones, rc}`-shaped state from this plus
  // the per-tick payload on /events, then draws with bonk.io's own CanvasHandler.
  if (p === "/api/geometry") return json(res, geometryPayload());

  // --- static files: the live player needs the engine modules and the bundled
  // bonk.io renderer (engine/bundle/bonk-browser.js), which are ES modules. ---
  if (p.startsWith("/engine/") || p.startsWith("/tests/") || p.startsWith("/web/")) {
    const file = join(ROOT, normalize(p).replace(/^\/+/, ""));
    if (!file.startsWith(ROOT) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404); return res.end("not found");
    }
    const ext = extname(file);
    const type = ext === ".js" || ext === ".mjs" ? "text/javascript; charset=utf-8"
      : ext === ".json" ? "application/json; charset=utf-8"
      : ext === ".html" ? "text/html; charset=utf-8"
      : ext === ".css" ? "text/css; charset=utf-8"
      : "application/octet-stream";
    res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
    return res.end(readFileSync(file));
  }

  if (p === "/api/input" && req.method === "POST") {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      try {
        const j = JSON.parse(body || "{}");
        let b = 0;
        HUMAN_KEYS.forEach(([bit, name], i) => { if (j[name] || j[["left","right","up","down","action","action2"][i]]) b |= bit; });
        setInputBits(b);
      } catch {}
      res.writeHead(204); res.end();
    });
    return;
  }
  // one-way input stream (fetch(..., {body: <stream>})): floor(1 tick) latency
  if (p === "/api/in") return attachInputStream(req, res);
  if (p === "/api/frame") return json(res, frame());
  if (p === "/api/debug") return json(res, {
    humanBits, latestInput, humanEverPlayed, ws: !!inputWs,
    policyBots, policyLoaded: !!policy,
    ins: bitsToInput(humanBits), teamMode, applyDelays,
    disc0: A.state.discs[0] ? { x: +A.state.discs[0].x.toFixed(2), vx: +A.state.discs[0].xv.toFixed(2), a1: !!A.state.discs[0].a1 } : null,
  });

  if (p === "/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream", "cache-control": "no-cache",
      connection: "keep-alive", "access-control-allow-origin": "*",
    });
    res.write("retry: 1000\n\n");
    clients.add(res);
    res.write(`data: ${JSON.stringify(frame())}\n\n`);
    req.on("close", () => clients.delete(res));
    return;
  }
  if (p === "/api/reset") {
    A.reset(roundNo * 7919); tickInRound = 0; pendingResetAt = -1;
    res.writeHead(204); return res.end();
  }
  res.writeHead(404); res.end("not found");
});

setInterval(() => {
  try { simTick(); } catch (e) { console.error("tick error:", e && e.message); }
  const payload = `data: ${JSON.stringify(frame())}\n\n`;
  for (const c of clients) { try { c.write(payload); } catch { clients.delete(c); } }
}, 1000 / 30);

// WebSocket input channel (upgrade on /api/in). One byte per message, newest wins.
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url, "http://x");
  if (pathname !== "/api/in") { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    inputWs = ws;
    ws.on("message", (msg) => {
      const b = typeof msg === "string" ? msg.charCodeAt(0) : msg[0];
      if (Number.isFinite(b)) setInputBits(b);
    });
    const close = () => { if (inputWs === ws) inputWs = null; };
    ws.on("close", close); ws.on("error", close);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`bonk.io sim player: http://localhost:${PORT}  (arena=${arenaName}, ${N} players)`);
});
