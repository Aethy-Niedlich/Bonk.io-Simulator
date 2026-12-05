// engine/bonk.mjs
//
// Clean, RL-friendly driver around bonk.io's REAL physics.
//
//   Physics.step(state, inputs, adminInputs, 30, gameSettings, 1) -> nextState
//
// The Physics class here is bonk.io's own shipped code (unmodified, extracted
// from the live alpha2s.js) running on bonk's own patched Box2D
// (Box2DModuleGJMod.js). Nothing in this file re-implements physics: it only
// builds states in bonk's canonical runtime format and exposes measured
// quantities. See docs/REFERENCE.md for the constants mined from step().
//
// Units
//   world units = "bonk meters"; stage is 730x500 px at ppm px/m
//   time        = fixed 30 steps/sec (stepDuration = 30)
//   y is DOWN-positive (Box2D screen convention): y > 500/ppm is a ring-out

import box2d from "./vendor/box2d.esm.js";
import { loadBonkCore } from "./core/physics-loader.js";

// No node: imports in this file: it is also bundled for the browser (the live
// player imports it directly). The Node-only map loader lives in maps/load.mjs.
const HERE = ".";

export const STAGE_W = 730;   // px
export const STAGE_H = 500;   // px
export const TICK_RATE = 30;
export const STEP_DURATION = 30;

// Physics constants read directly out of step() (see docs/REFERENCE.md).
export const CONST = {
  gravity: 20,                 // b2World(0, 20)
  discDensityBase: 1 / Math.PI,// density before heavy scaling
  heavyMassScale: 3.7,         // density *= 1 + 3.7 * (a1a/1000)
  staminaMax: 1000,            // a1a
  staminaDrain: 10,            // per tick while action held
  staminaRegen: 5,             // per tick while released  -> 100% in 67 ticks
  moveForce: 12,               // applied force = 12 * r^2 (20 on flimsy maps)
  moveForceHeavyMult: 0.7,     // while action held
  jumpVyThreshold: 4,          // must be |vy| < 4 to jump
  jumpVyDelta: 10,             // vy -= 10
  discRadius: 1,               // default (map "player size" scales it)
  discRestitution: 0.95,
  discFriction: 0.001337,
  linearDamping: 0.01,
  angularDamping: 3.4,
};

let _core = null;
export async function createEngine() {
  if (!_core) _core = await loadBonkCore({ box2d, headless: true });
  return _core;
}

// ── input helpers ───────────────────────────────────────────────────────────
// bonk's input object; omitted keys are falsy. Bitmask order used by the wire
// format: left=1 right=2 up=4 down=8 action=16(X) action2=32(Z/slam-ish).
export function input(o = {}) {
  return {
    left: !!o.left, right: !!o.right, up: !!o.up, down: !!o.down,
    action: !!(o.action ?? o.x), action2: !!(o.action2 ?? o.z),
    ml: !!o.ml,
  };
}
export const INPUT_KEYS = ["left", "right", "up", "down", "action", "action2"];
export const NOOP = input({});

// ── arena authoring (bonk canonical runtime map format) ─────────────────────
// shapes : {type:'bx', w,h, c:[x,y], a, sk} | {type:'ci', r, c, sk} | {type:'po', v:[[x,y]..], s, c, a}
// fixture: {sh, fr|null, fp|null, re|null, de|null, f, d, np, ng, ig}
//           d = deadly, np = no-physics (decoration), f = colour (int)
// body   : {p, a, av, lv, cf, fx:[fixtureIdx], s:{type:'s'|'d'|'k', fric, re, de,
//           ld, ad, fr, bu, f_c, f_p, f_1..f_4}}
// Flags f_p / f_1..f_4 = collide with players / ball categories (see step()).

const COL = {
  platform: 0x77c6c1, platformDark: 0x7899068 & 0xffffff,
  wall: 0x6e5f4c, death: 0xff4d4d, accent: 0xffffff, backdrop: 0x2b2b3d,
};

export class ArenaBuilder {
  constructor(name, ppm = 12) {
    this.a = { name, ppm, shapes: [], fixtures: [], bodies: [], joints: [], bro: [], ss: [], capZones: [] };
    // `bro` is the body *render* order bonk's RoundGraphics iterates over; an
    // empty list means "draw nothing". Keep it in step with bodies as they're added.
    this._syncBro = () => { this.a.bro = this.a.bodies.map((_, i) => i); };
  }
  _add(shape, fix, bodyExtra = {}) {
    const si = this.a.shapes.push(shape) - 1;
    const fi = this.a.fixtures.push({
      sh: si, n: "shape", fr: null, fp: null, re: null, de: null,
      f: COL.platform, d: false, np: false, ng: false, ig: false, ...fix,
    }) - 1;
    this.a.bodies.push({
      p: [0, 0], a: 0, av: 0, lv: [0, 0],
      cf: { x: 0, y: 0, w: true, ct: 0 },
      fx: [fi],
      fz: { on: false, x: 0, y: 0, d: true, p: true, a: true, t: 0, cf: 0 },
      s: {
        type: "s", n: shape.type, fric: 0.5, fricp: false, re: -1, de: 0.3,
        ld: 0, ad: 0, fr: false, bu: false, f_c: 1,
        f_p: true, f_1: true, f_2: true, f_3: true, f_4: true, ...bodyExtra,
      },
    });
    return this.a.bodies.length - 1;
  }
  // solid rectangle centred at (x,y); angle in radians (y is down-positive)
  rect(w, h, x = 0, y = 0, angle = 0, opts = {}) {
    const b = this._add({ type: "bx", w, h, c: [0, 0], a: 0, sk: false },
      { f: opts.color ?? COL.platform, d: !!opts.death }, { ...opts.body });
    this.at(b, x, y, angle);
    return b;
  }
  disc(r, x = 0, y = 0, opts = {}) {
    const b = this._add({ type: "ci", r, c: [0, 0], sk: false },
      { f: opts.color ?? COL.platform, d: !!opts.death }, { ...opts.body });
    this.at(b, x, y, opts.angle ?? 0);
    return b;
  }
  // convex polygon, points in world units relative to (x,y)
  poly(pts, x = 0, y = 0, opts = {}) {
    const b = this._add({ type: "po", v: pts.map(p => [p[0], p[1]]), s: 0.2, a: 0, c: [0, 0] },
      { f: opts.color ?? COL.platform, d: !!opts.death }, { ...opts.body });
    this.at(b, x, y, opts.angle ?? 0);
    return b;
  }
  // Move the last-created body (shapes are authored in body-local coords).
  at(bodyIdx, x, y, angle = 0) {
    this.a.bodies[bodyIdx].p = [x, y];
    this.a.bodies[bodyIdx].a = angle;
    return this;
  }
  moving(bodyIdx, { type = "k", lv = [0, 0], av = 0, ld = 0, ad = 0 } = {}) {
    const s = this.a.bodies[bodyIdx].s;
    s.type = type; s.f_p = false; s.f_1 = true;   // kinematic platforms don't shove players
    this.a.bodies[bodyIdx].lv = lv;
    this.a.bodies[bodyIdx].av = av;
    this.a.bodies[bodyIdx].s.ld = ld;
    this.a.bodies[bodyIdx].s.ad = ad;
    return this;
  }
  build(extra = {}) {
    // bonk's renderer walks `bro` (body render order) — bodies that aren't listed
    // there are simulated but never drawn, which looks like an empty arena.
    if (!this.a.bro || this.a.bro.length !== this.a.bodies.length) this._syncBro();
    return { ...this.a, ...extra };
  }
}

// ── arena pool (authored to bonk proportions; ppm 12, stage 60.8 x 41.7 m) ──
// Centre of the stage in world units is (30.42, 20.83); y grows downward.
const CX = STAGE_W / 2 / 12, CY = STAGE_H / 2 / 12;

export const ARENAS = {
  // Wide flat island with a hole in the middle and two side perches.
  classic(ppm = 12) {
    const b = new ArenaBuilder("classic", ppm);
    const floor = b.rect(56, 4, CX, CY + 8);          // main floor
    b.rect(12, 2.5, CX - 22, CY - 2, 0.18);          // left slope
    b.rect(12, 2.5, CX + 22, CY - 2, -0.18);         // right slope
    b.disc(6, CX, CY - 12);                          // floating centre perch
    return b.build();
  },
  // Flat island, no frills: the purest sumo geometry.
  island() {
    const b = new ArenaBuilder("island");
    b.rect(44, 4, CX, CY + 7);
    return b.build();
  },
  // Arena with a central pit: forces edge play.
  pillars() {
    const b = new ArenaBuilder("pillars");
    b.rect(20, 4, CX - 16, CY + 7);
    b.rect(20, 4, CX + 16, CY + 7);
    b.rect(10, 4, CX, CY + 7);
    b.rect(4, 14, CX - 26, CY - 3);
    b.rect(4, 14, CX + 26, CY - 3);
    return b.build();
  },
  // Rotating blade + platform: tests moving-body interaction.
  spinner() {
    const b = new ArenaBuilder("spinner");
    b.rect(46, 4, CX, CY + 8);
    const blade = b.rect(22, 1.6, 0, 0);
    b.at(blade, CX, CY + 2).moving(blade, { type: "k", av: 0.8 });
    return b.build();
  },
  // Deadly discs: hazard handling (diedThisStep from contact).
  deathbowl() {
    const b = new ArenaBuilder("deathbowl");
    b.rect(50, 4, CX, CY + 8);
    b.disc(2.2, CX - 14, CY + 6.2, { death: true, color: COL.death, body: { f_p: true } });
    b.disc(2.2, CX + 14, CY + 6.2, { death: true, color: COL.death, body: { f_p: true } });
    b.disc(3.0, CX, CY + 8, { death: true, color: COL.death, body: { f_p: true } });
    return b.build();
  },
};

// Capture-zone rules, read out of step():
//   capZone.ty == 0 -> goal zone, fills while a *ball/projectile* sits in it
//   capZone.ty == 1 -> king-of-the-hill (fills for whoever is alone / on top)
//   capZone.ty >= 2 -> team zone: only captures while a team is *controlling* it,
//                      and the per-team contact count comes from capEvent
//                      (`capZone.p += teamContacts[team].count` when data.tea).
// When such a zone completes it sets diedThisStep = 3 on every disc whose team
// != capZone.ot — i.e. it kills a whole team. So a map with capturable zones
// MUST run in team mode (`gameSettings.tea = true`) with every team holding a
// matching zone, exactly as the live game does, or the first touch wipes the map.
export function isCapturableZone(z) { return !!z && z.ty !== 0 && z.ty !== 1; }
export function needsTeamMode(arena) { return (arena.capZones ?? []).some(isCapturableZone); }

// The team a zone belongs to IS its `ty` (capType): a goal zone with ty == 2 is
// team 2's goal, and scoring in it kills every disc whose team != 2
// (`if (discs[i].team != capZone.ot) discs[i].diedThisStep = 3`). So players must
// be placed on exactly these team ids when a map has goal zones.
export function teamsFromZones(arena) {
  const teams = new Set();
  for (const z of arena.capZones ?? []) if (isCapturableZone(z)) teams.add(z.ty);
  return [...teams].sort((a, b) => a - b);
}

// The genuine extraction: real "Volleyball" map (mid 137184) pulled from a real
// recorded bonk.io replay. Kept verbatim in canonical runtime format.
export function arenaFromMap(m, name = m?.meta?.name) {
  return {
    name: m.name, ppm: m.physics.ppm, shapes: m.physics.shapes,
    fixtures: m.physics.fixtures, bodies: m.physics.bodies,
    joints: m.physics.joints, bro: m.physics.bro, ss: m.physics.ss ?? [],
    capZones: m.capZones ?? [], ms: m.ms ?? null,
    spawns: (m.discs ?? []).filter(Boolean).map(d => [d.x, d.y]),
    teams: (m.discs ?? []).filter(Boolean).map(d => d.team),
    meta: { author: m.author, mid: m.mid },
  };
}

// ── state construction ──────────────────────────────────────────────────────
// Spawn layout: players are spread over the upper part of the stage, evenly in
// x, y staggered so nobody spawns inside a wall.
export function defaultSpawns(n, ppm = 12, spread = 0.62) {
  const w = STAGE_W / ppm, h = STAGE_H / ppm;
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = n === 1 ? 0.5 : i / (n - 1);
    const x = w * (0.5 + (t - 0.5) * spread);
    const y = h * (0.28 + 0.06 * ((i % 2) ? 1 : 0));
    out.push([x, y]);
  }
  return out;
}

// Extend a short spawn list *within the area already in use*: extra players are
// spread across the x-range of the recorded spawns at their mean height. Padding
// with the generic layout instead would drop players into stands/ceiling on
// real maps, whose playable band is nowhere near the stage default.
// `mirrorX` mirrors the padding back into the *same half* the recorded points
// occupy: on a two-sided map (e.g. a volley court whose two spawns sit at
// x=4.7 and x=49.2) spreading across the full width would drop the second
// player of a team on top of the net.
export function padSpawns(own, n, mirrorX = null) {
  const xs = own.map(p => p[0]);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const meanY = own.reduce((a, p) => a + p[1], 0) / own.length;
  const out = own.slice(0, n);
  const need = n - out.length;
  for (let k = 0; k < need; k++) {
    const t = (k + 1) / (need + 1);
    let x = minX + (maxX - minX) * t;
    if (mirrorX !== null) {
      // fold into whichever side of `mirrorX` this slot's own spawn lives on
      const side = own[out.length % own.length]?.[0] ?? minX;
      if ((side < mirrorX) !== (x < mirrorX)) x = 2 * mirrorX - x;
    }
    out.push([x, meanY]);
  }
  return out;
}

export function createState(arena, opts = {}) {
  const {
    n = 2, teams = null, spawns = null, respawn = false, radius = CONST.discRadius,
    scores = null, gravity = 20,
  } = opts;

  const ppm = arena.ppm ?? 12;
  // Spawn points: explicit > the arena's own (from a real replay) > generated.
  // Real maps only record the spawns that were actually used, so pad with the
  // generated layout when the arena supplies fewer points than players.
  let sp = spawns;
  if (!sp) {
    const own = arena.spawns ?? [];
    if (own.length >= n) sp = own.slice(0, n);
    else if (own.length) {
      // Real two-court maps (a volley court) record one spawn per side; pad
      // within each side instead of smearing players across the centre line.
      const xs = own.map(p => p[0]);
      const spread = Math.max(...xs) - Math.min(...xs);
      const courtW = (arena.width ?? (STAGE_W / ppm));
      const mid = (Math.max(...xs) + Math.min(...xs)) / 2;
      const twoSided = own.length >= 2 && spread > courtW * 0.5;
      sp = padSpawns(own, n, twoSided ? mid : null);
    }
    else sp = defaultSpawns(n, ppm);
  }
  // Team assignment. If the map has capturable team zones, every player must be
  // on a team that owns one — otherwise the first capture kills them on arrival.
  const zoneTeams = teamsFromZones(arena);
  let tIdx = teams;
  if (!tIdx) {
    if (zoneTeams.length) {
      const pool = arena.teams?.length ? arena.teams.filter(t => zoneTeams.includes(t)) : [];
      tIdx = Array.from({ length: n }, (_, i) =>
        pool.length ? pool[i % pool.length] : zoneTeams[i % zoneTeams.length]);
    } else {
      tIdx = Array.from({ length: n }, (_, i) => i);
    }
  }

  const discs = [];
  for (let i = 0; i < n; i++) {
    discs.push({
      x: sp[i][0], y: sp[i][1], xv: 0, yv: 0, a: 0, av: 0,
      a1a: CONST.staminaMax, team: tIdx[i], a1: false, a2: false, ni: false,
      sx: sp[i][0], sy: sp[i][1], sxv: 0, syv: 0,
      ds: 0, da: 355, lhid: -1, lht: 0, vt: 0,
    });
  }

  const state = {
    discs,
    players: Array.from({ length: n }, (_, i) => ({ id: i, team: tIdx[i] })),
    scores: scores ?? new Array(Math.max(n, 4)).fill(0),
    fte: -1, ftu: -1, rc: 0, rl: 0, seed: 1, sts: null, lscr: -1,
    discDeaths: [], projectiles: [],
    capZones: (arena.capZones ?? []).filter(Boolean).map(z => ({ ...z, p: 0, o: -1, ot: -1, f: -1 })),
    mm: arena.meta ?? {},
    physics: {
      shapes: arena.shapes,
      fixtures: arena.fixtures,
      bodies: JSON.parse(JSON.stringify(arena.bodies)),
      joints: JSON.parse(JSON.stringify(arena.joints ?? [])),
      bro: JSON.parse(JSON.stringify(arena.bro ?? [])),
      ppm,
      ss: JSON.parse(JSON.stringify(arena.ss ?? [])),
    },
    // nc = "no collide" (players pass through each other). Real maps often
    // enable it; sumo arenas need it OFF so bodies actually collide.
    ms: { re: !!respawn, nc: false, pq: 0, gd: gravity, fl: false, ...(arena.ms ?? {}) },
  };
  state.ms.re = !!respawn;
  if (radius !== CONST.discRadius) state.bal = null; // radius comes from map "player size"
  return state;
}

// ── the driver ──────────────────────────────────────────────────────────────
export class BonkArena {
  constructor(core, opts = {}) {
    this.core = core;
    this.physics = new core.Physics();
    this.arena = opts.arena ?? ARENAS.classic(opts.ppm);
    this.n = opts.n ?? 2;
    this.opts = opts;
    this.gameSettings = opts.gameSettings ?? { map: null, mo: "ar", bal: [] };
    this.state = null;
    this.tick = 0;
    this.reset(opts.seed ?? 0);
  }
  reset(seed = 0) {
    this.tick = 0;
    this.ended = false;
    this.state = createState(this.arena, {
      n: this.n,
      teams: this.opts.teams,
      spawns: this.opts.spawns,
      respawn: this.opts.respawn ?? false,
      gravity: this.opts.gravity ?? 20,
    });
    this.state.seed = seed;
    this.lastSounds = [];
    this.lastDeaths = [];
    return this.state;
  }
  // inputs: array (indexed by disc id) of input objects or null/undefined
  //
  // Round rollover happens INSIDE step(): once `fte` reaches 0 the engine builds
  // the next round via Physics.createNewState(...), which needs `gameSettings.map`
  // in *editor* format (pixel coordinates, stage-centred) — the runtime format we
  // carry in state.physics is already converted, and passing it back throws.
  // So the round is declared finished the moment `fte` hits 0, and this driver
  // stops feeding the engine until the caller resets. That is the same boundary
  // the game itself uses; the env and server both reset here.
  step(inputs) {
    if (this.ended) return this.state;       // frozen until reset()
    const prev = this.state;
    const next = this.physics.step(prev, inputs, undefined, STEP_DURATION, this.gameSettings, 1);
    if (!next) {                             // engine refused: round over
      this.ended = true;
      this.lastSounds = []; this.lastDeaths = [];
      this.tick++;
      return this.state;
    }
    this.lastSounds = next.sts ?? [];
    this.lastDeaths = next.discDeaths ?? [];
    this.state = next;
    if (next.fte === 0) this.ended = true;   // do not step into the rollover
    this.tick++;
    return this.state;
  }
}

// ── measured read-outs (all derived from the returned state) ────────────────
// Mass is exact: density = (1/pi) * (1 + 3.7*a1a/1000), area = pi*r^2,
// so mass = r^2 * (1 + 3.7*a1a/1000). radius scales with map player size.
// step(): density stays at base unless `action` (X) is held, in which case it is
// base * (1 + 3.7 * a1a/1000). Mass = density * area(pi r^2), and base density is
// 1/pi, so mass = r^2 * (1 + 3.7 * vigor/1000) while heavy, r^2 otherwise.
export function discMass(d, radius = CONST.discRadius) {
  if (!d) return 0;
  const heavy = d.a1 ? 1 + CONST.heavyMassScale * (d.a1a / CONST.staminaMax) : 1;
  return radius * radius * heavy;
}
// A dead disc is dropped from state.discs (unless the map respawns), so absence
// is the authoritative liveness signal; discDeaths carries the death code/where.
export function isAlive(d) { return d != null; }

export function summarize(state, ppm = 12) {
  return state.discs.map((d, i) => d ? {
    id: i, team: d.team,
    x: +d.x.toFixed(3), y: +d.y.toFixed(3),
    vx: +d.xv.toFixed(3), vy: +d.yv.toFixed(3),
    vigor: Math.round(d.a1a), heavy: !!d.a1,
    mass: +discMass(d).toFixed(3),
    alive: isAlive(d),
  } : null);
}
