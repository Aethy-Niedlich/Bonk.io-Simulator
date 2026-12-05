// engine/modes.mjs
//
// Per-gamemode registry: which map to play, which action bits the mode needs,
// which extra observations a policy needs to play it, and how a round is won.
//
// Why this exists: bonk.io's physics core already implements every mode
// (grapple joints, arrows, VTOL thrust). What was missing was on *our* side — a
// 7-action space with no special key (grapple/arrows) and an observation that
// never mentioned rotation, swing state or projectiles. This file is the one
// place where a mode declares those needs, so the trainer, the live player and
// the renderer all agree.
//
// The frozen volleyball policy is unaffected: `volley` keeps its own arena path
// (`real`) and its original 7-action space + obs layout.

import { ARENAS, ArenaBuilder, STAGE_W, STAGE_H } from "./bonk.mjs";

const CX = STAGE_W / 2 / 12;   // 30.4167  (stage centre, world units at ppm 12)
const CY = STAGE_H / 2 / 12;   // 20.8333  (y grows downward)

// ── test arenas ─────────────────────────────────────────────────────────────
// Authored arenas (not extracted maps) so they are deterministic and tiny.
// Both are deliberately *unlike* `classic` so a policy cannot coast on muscle
// memory learned elsewhere.

/**
 * Death-arrows test arena, to spec:
 *   fully enclosed (floor + walls + ceiling), large, varying spawn heights
 *   including one high near the ceiling, small bouncy platforms poking out of the
 *   floor, and no player-vs-player collisions (`ms.nc`).
 *
 * The bouncy platforms are kinematic-free static bodies with restitution ~1.0;
 * in bonk a disc with `re: 1` bounces rather than sticks, which is exactly the
 * "small bouncy platforms slightly poking out for bouncing up to platforms"
 * behaviour asked for.
 */
export function deathArrowArena(ppm = 12) {
  const b = new ArenaBuilder("death_arrows_test", ppm);
  const wall = 2;                       // wall thickness (world units)
  const W = 730 / ppm, H = 500 / ppm;   // 60.83 x 41.67

  // Outer shell — floor, ceiling, both walls. Everything else lives inside.
  b.rect(W, wall, CX, H - wall / 2);              // floor  (bottom, y down)
  b.rect(W, wall, CX, wall / 2);                  // ceiling
  b.rect(wall, H, wall / 2, CY);                  // left wall
  b.rect(wall, H, W - wall / 2, CY);              // right wall

  // Small bouncy pads poking out of the floor (rest ~1.0 so a disc bounces).
  const pad = (x, r = 1.1) => b.disc(r, x, H - 1.2 - r * 0.35, {
    color: 0x6fe3a0, body: { re: 1.0, fric: 0.02 },
  });
  pad(12), pad(20), pad(CX), pad(40), pad(48);

  // Platforms at three heights, so "get up there" is a real traversal problem.
  b.rect(10, 1.2, 10.5, 30.0, 0, { color: 0x8899b0 });   // low-left shelf
  b.rect(10, 1.2, 50.3, 30.0, 0, { color: 0x8899b0 });   // low-right shelf
  b.rect(14, 1.2, CX, 22.5, 0, { color: 0x8899b0 });     // mid-centre shelf
  b.rect(8, 1.2, 14.0, 13.0, 0, { color: 0x8899b0 });    // high-left shelf
  b.rect(8, 1.2, 46.8, 13.0, 0, { color: 0x8899b0 });    // high-right shelf

  // One spawn high near the ceiling, two on the floor, one on the mid shelf.
  // Mixed heights are the point: an archer up high has sight lines down, and the
  // floor players have to bounce up to answer.
  const spawns = [
    [CX - 20.0, H - 3.0],     // floor, far left
    [CX + 20.0, H - 3.0],     // floor, far right
    [CX,        2.6 + 1.2],   // high, hugging the ceiling
    [CX,        22.5 - 1.4],  // standing on the mid shelf
  ];
  // No player-vs-player collisions: `nc` is read directly by the engine.
  return b.build({ spawns, ms: { re: false, nc: true, pq: 0, gd: 25, fl: false } });
}

/**
 * Grapple test arena, to spec: a single platform, no ceiling (open above), walls
 * only at the far edges, player collisions on. A classic 1v1 box — the grapple is
 * the only vertical mobility, so the map rewards swinging off the platform's
 * underside and the two side pillars.
 */
export function grappleArena(ppm = 12) {
  const b = new ArenaBuilder("grapple_test", ppm);
  const W = 730 / ppm, H = 500 / ppm;

  // One wide platform, floating: you can swing underneath it as well as stand on
  // it, which is the whole point of a grapple box.
  b.rect(40, 2.0, CX, CY + 6, 0, { color: 0x8fa4c8 });
  // Two tall side pillars to grapple and to swing between.
  b.rect(2.5, 26, 6.0, CY - 4, 0, { color: 0x6f7fa0 });
  b.rect(2.5, 26, W - 6.0, CY - 4, 0, { color: 0x6f7fa0 });
  // A small ledge under the platform — a second anchor point, and a place to
  // recover to after a bad swing.
  b.rect(8, 1.5, CX, CY + 16, 0, { color: 0x8fa4c8 });

  const spawns = [
    [CX - 12.0, CY + 4.6],    // on the platform, left end
    [CX + 12.0, CY + 4.6],    // on the platform, right end
  ];
  // Grapple needs `sp`; player collisions stay ON (no `nc`).
  return b.build({ spawns, ms: { re: false, nc: false, pq: 0, gd: 25, fl: false } });
}

/** An open arrows arena: no ceiling, so arrows can be lofted and discs can be
 *  knocked off the sides. Deliberately different from `classic`: one wide plate
 *  with a gap in the middle and two raised end platforms. */
export function arrowArena(ppm = 12) {
  const b = new ArenaBuilder("arrows_test", ppm);
  b.rect(22, 2.0, CX - 19, CY + 6, 0);          // left plate
  b.rect(22, 2.0, CX + 19, CY + 6, 0);          // right plate
  b.rect(6, 2.0, CX, CY + 9.5, 0);              // low shelf in the gap
  b.rect(10, 1.5, CX - 24, CY - 3, 0.12);       // raised back-left
  b.rect(10, 1.5, CX + 24, CY - 3, -0.12);      // raised back-right
  const spawns = [[CX - 24, CY - 5.5], [CX + 24, CY - 5.5]];
  return b.build({ spawns, ms: { re: false, nc: false, pq: 0, gd: 25, fl: false } });
}

/**
 * VTOL test arena, to spec: open (no ceiling), **no platforms to stand on**,
 * death objects outside the visible arena, spawn in the middle but not dead
 * centre.
 *
 * The mode is flown, not walked: bonk gives every disc two side jets and turns
 * off `fixedRotation` (`data.mo == "v"`), so a clean bowl is enough — there is
 * nothing to land on and nowhere to hide. The death ring sits just outside the
 * camera box; you only touch it if you fly out, which is the losing condition.
 */
export function vtolArena(ppm = 12) {
  const b = new ArenaBuilder("vtol_test", ppm);
  const W = 730 / ppm, H = 500 / ppm;      // 60.83 x 41.67
  // How far outside the camera box the death frame sits. It has to be well
  // clear of the visible area (that is the spec) but not so close that a jet
  // taps it: at 2.5 units, "hold up" reached the ceiling ring in ~35 ticks and
  // the mode was over before it started; at 12 the same input still died in
  // ~47 ticks. 20 units leaves real flyable volume around a 60.8 x 41.7 visible
  // arena (~1.5 s of full thrust) while staying entirely off-camera.
  // The bowl is much taller than it is wide: a VTOL disc that loses thrust
  // accelerates downward, so the *bottom* needs more room than the sides, or
  // every round is decided by the fall rather than by flying.
  //
  // The margins are measured from the *edge of the visible stage* — the bars
  // must sit entirely off-camera (that is the spec), which means their inner
  // faces belong at -marginTop / H + marginBottom, not at 0 and H. Getting this
  // wrong by one half-thickness put the inner face exactly on the camera edge
  // and a disc died the instant it left the frame.
  const marginX = 16, marginTop = 18, marginBottom = 30, thick = 10;
  const barW = W + (marginX + thick) * 2;
  const barH = H + marginTop + marginBottom + thick * 2;

  // Death frame: four thick bars entirely outside the visible arena. `death:
  // true` makes contact fatal (the engine sets diedThisStep on touch).
  b.rect(barW, thick, CX, -(marginTop + thick / 2), 0, { death: true, color: 0xd64545 });
  b.rect(barW, thick, CX, H + marginBottom + thick / 2, 0, { death: true, color: 0xd64545 });
  b.rect(thick, barH, -(marginX + thick / 2), CY, 0, { death: true, color: 0xd64545 });
  b.rect(thick, barH, W + marginX + thick / 2, CY, 0, { death: true, color: 0xd64545 });

  // No platforms at all — nothing to stand on, which is the mode.

  // Spawn mid but off-centre, and *above* the vertical centre: the engine has a
  // hard out-of-bounds rule of its own (`y > 500/ppm` is a death, and discs are
  // clamped to y = H - 0.25 in the meantime), so a VTOL round is decided in the
  // air, not on a floor. Starting level with the centre gives ~19 units of climb
  // and ~17 of fall before the invisible floor ends the round.
  const spawns = [
    [CX - 7.5, CY - 6.0],
    [CX + 7.5, CY - 1.0],
    [CX - 3.0, CY - 9.0],
    [CX + 3.0, CY - 9.0],
  ];
  return b.build({ spawns, ms: { re: false, nc: false, pq: 0, gd: 25, fl: false } });
}

/**
 * Football test arena.
 *
 * Football is not a variation on the normal physics: bonk runs a *separate*
 * implementation (`FootballPhysics`) selected by `gameSettings.ga == "f"`, and
 * that implementation builds its own pitch from `borderThickness` /
 * `borderThicknessXInner` / `borderThicknessYInner` / `goalHeight` — it reads
 * no map geometry at all, only the player list (teams 2 and 3) and the spawn
 * positions, which it computes itself. So the "map" here is metadata plus a
 * spawn pair that mirrors the two halves, and the objective is explicit.
 */
export function footballArena(ppm = 11) {
  const b = new ArenaBuilder("football_test", ppm);
  const W = 730 / ppm, H = 500 / ppm;      // 66.4 x 45.5 at the mode's own ppm
  const spawns = [[W / 2 - 250 / ppm, H / 2], [W / 2 + 250 / ppm, H / 2]];
  return b.build({
    spawns,
    teams: [2, 3],
    ga: "f",                                // selects FootballPhysics
    football: {
      goalHeight: 13, borderThickness: 5,
      borderThicknessXInner: 25, borderThicknessYInner: 70, ppm,
    },
    ms: { re: false, nc: false, pq: 0, gd: 0, fl: false },
  });
}

// ── action space ────────────────────────────────────────────────────────────
// The four movement/heavy bits every mode shares, plus the two extras the modes
// in this file need:
//   action2 = bonk's "special" key — grapple in `sp`, draw-arrow in `ar`/`ard`
//   down    = aim an arrow downward (and crouch-ish in other modes)
//
// `none` is action 0 so a "do nothing" policy still exists. Kept as an explicit
// table rather than a bitmask so the Python side can print meaningful names.
export const BASE_ACTIONS = [
  {}, { left: true }, { right: true }, { up: true },
  { up: true, left: true }, { up: true, right: true }, { action: true },
];
// 7..12: the special key, alone and combined with each movement bit.
export const SPECIAL_ACTIONS = [
  { action2: true },
  { action2: true, left: true },
  { action2: true, right: true },
  { action2: true, up: true },
  { action2: true, down: true },
  { down: true },
];

// ── per-mode definitions ────────────────────────────────────────────────────
export const MODES = {
  // ── grapple ──────────────────────────────────────────────────────────────
  sp: {
    label: "Grapple",
    mo: "sp",
    arena: () => grappleArena(),
    // The special key IS the mode, so the action space must expose it.
    actions: [...BASE_ACTIONS, ...SPECIAL_ACTIONS],
    obsExtras: ["rotation", "swing"],
    playerCollisions: true,
    // A round is won by being the last disc alive (knock them off their grapple).
    win: "last-alive",
  },

  // ── death arrows ─────────────────────────────────────────────────────────
  ard: {
    label: "Death Arrows",
    mo: "ard",
    arena: () => deathArrowArena(),
    actions: [...BASE_ACTIONS, ...SPECIAL_ACTIONS],
    obsExtras: ["rotation", "projectiles", "selfArrows"],
    playerCollisions: false,          // the map's `ms.nc`
    win: "last-alive",
  },

  // ── VTOL ─────────────────────────────────────────────────────────────────
  v: {
    label: "VTOL",
    mo: "v",
    arena: () => vtolArena(),
    // The mode is the *up* key: bonk maps up/left/right onto the two side jets
    // (`data.mo == "v"`), so the four movement bits plus X are the whole control
    // surface. No special key is needed; `actions` stays the base table and the
    // env exposes the same 13 indices so policies stay interchangeable.
    actions: [...BASE_ACTIONS, ...SPECIAL_ACTIONS],
    obsExtras: ["rotation"],
    playerCollisions: true,
    // Die by touching the outer death ring; last disc flying wins.
    win: "last-alive",
  },

  // ── football ─────────────────────────────────────────────────────────────
  f: {
    label: "Football",
    mo: "f",
    ga: "f",                       // selects bonk's separate FootballPhysics
    arena: () => footballArena(),
    // X (`action`) is the kick; everything else is movement. action2 is inert in
    // this mode (FootballPlayer.applyInputs zeroes the force when it is held).
    actions: [...BASE_ACTIONS, ...SPECIAL_ACTIONS],
    obsExtras: ["ball", "goal"],
    playerCollisions: true,
    teams: [2, 3],
    win: "goals",
  },

  // ── plain arrows (same action set; arrows do not kill) ───────────────────
  ar: {
    label: "Arrows",
    mo: "ar",
    arena: () => arrowArena(),
    actions: [...BASE_ACTIONS, ...SPECIAL_ACTIONS],
    obsExtras: ["rotation", "projectiles", "selfArrows"],
    playerCollisions: true,
    win: "last-alive",
  },
};

export const MODE_KEYS = Object.keys(MODES);
export const getMode = (k) => MODES[k] ?? null;

// Every mode in this file shares one action table, so the count is uniform; the
// trainer reads this to size its policy head.
export const MODE_N_ACTIONS = MODES.sp.actions.length;   // 13
export const DEFAULT_ACTIONS = MODES.sp.actions;

export function actionToInputFrom(actions, a) {
  const spec = actions[a] ?? {};
  return {
    left: !!spec.left, right: !!spec.right, up: !!spec.up, down: !!spec.down,
    action: !!spec.action, action2: !!spec.action2, ml: false,
  };
}

// ── extra observation features ──────────────────────────────────────────────
// Kept here (not in env_js.mjs) so each mode documents its own observation
// contract. All values are normalised to ~[-1, 1].
export const EXTRA_FEATURES = {
  rotation: 4,       // self angle, angular velocity, and their sin/cos-free forms
  swing: 4,          // grappling?, anchor offset x/y, rope length
  projectiles: 8,    // nearest enemy arrow: offset x/y, vel x/y, closing, ttl…
  selfArrows: 2,     // my own live arrows: count, nearest age
  // football: where the ball is and where it is going, in my own frame, plus
  // which way my team attacks (so the same policy works on either side).
  ball: 6,           // ball offset x/y, velocity x/y, distance, attack direction
  // football: my distance to the two goal mouths, and the current score line.
  goal: 4,           // dist to my target goal, dist to my own goal, score diff, celebrating
};

export function extraDim(modeKey) {
  const m = MODES[modeKey];
  if (!m) return 0;
  return m.obsExtras.reduce((s, k) => s + (EXTRA_FEATURES[k] ?? 0), 0);
}

/**
 * Compute a mode's extra observation block for disc `i`.
 * `st` is the live bonk state, `me` the disc's state object.
 */
export function extraFeatures(modeKey, { st, me, i, W, H }) {
  const m = MODES[modeKey];
  if (!m || !me) return [];
  const out = [];
  for (const k of m.obsExtras) {
    if (k === "rotation") {
      // VTOL is not in this batch, but rotation still matters: an arrow's aim and
      // a grapple's release angle both follow the disc's angle.
      // wrap to [-pi, pi) first: VTOL turns rotation on (`fixedRotation =
      // false`), so `a` accumulates without bound and an unwrapped value would
      // drift far outside the [-1, 1] the rest of the observation keeps to.
      const aw = ((me.a ?? 0) + Math.PI) % (2 * Math.PI) - Math.PI;
      out.push(aw / Math.PI);                          // -1..1
      out.push(Math.max(-1, Math.min(1, (me.av ?? 0) / 10)));
      out.push(Math.cos(me.a ?? 0));
      out.push(Math.sin(me.a ?? 0));
    } else if (k === "swing") {
      const sw = me.swing;
      out.push(sw ? 1 : 0);
      // anchor point in my own frame, so "where is the rope pulling me" is visible
      if (sw) {
        out.push((sw.p?.[0] ?? 0) / W);
        out.push((sw.p?.[1] ?? 0) / H);
        out.push(Math.min(1, (sw.l ?? 0) / 30));
      } else { out.push(0, 0, 0); }
    } else if (k === "projectiles") {
      // Nearest live arrow fired by *anyone else*, in my frame.
      const list = (st.projectiles ?? []).filter(p => p && p.did !== i);
      let best = null, bd = Infinity;
      for (const p of list) {
        const d = Math.hypot(p.x - me.x, p.y - me.y);
        if (d < bd) { bd = d; best = p; }
      }
      if (best) {
        out.push((best.x - me.x) / W);
        out.push((best.y - me.y) / H);
        out.push((best.xv ?? 0) / 40);
        out.push((best.yv ?? 0) / 40);
        out.push(Math.min(1, bd / W));
        out.push(Math.min(1, (best.fte ?? 0) / 150));   // ticks left to live
        out.push(Math.max(-1, Math.min(1, (best.did === i ? 1 : 0))));
        out.push(1);                                     // present flag
      } else out.push(0, 0, 0, 0, 1, 0, 0, 0);
    } else if (k === "selfArrows") {
      const mine = (st.projectiles ?? []).filter(p => p && p.did === i);
      out.push(Math.min(1, mine.length / 3));
      // is one still being drawn? (that is "action2 held and no arrow yet")
      out.push(0);
    } else if (k === "ball") {
      // Football's ball lives at the top level of the state (`state.ball`), not
      // in `physics.bodies`, because FootballPhysics owns its own world.
      const ball = st.ball ?? null;
      const myTeam = me.team ?? 2;
      // team 2 spawns right and attacks the LEFT line (scores[2] is the left
      // goal in FootballPhysics)
      const attack = myTeam === 2 ? -1 : 1;
      if (ball) {
        out.push((ball.x - me.x) / W);
        out.push((ball.y - me.y) / H);
        out.push(Math.max(-1, Math.min(1, (ball.xv ?? 0) / 20)));
        out.push(Math.max(-1, Math.min(1, (ball.yv ?? 0) / 20)));
        out.push(Math.min(1, Math.hypot(ball.x - me.x, ball.y - me.y) / W));
      } else out.push(0, 0, 0, 0, 1);
      out.push(attack);
    } else if (k === "goal") {
      // Goal mouths sit just inside the inner border, at the vertical centre.
      const ball = st.ball ?? null;
      const p = st.physics ?? {};
      const ppm = p.ppm ?? 11;
      const bt = st.borderThickness ?? 5, btx = st.borderThicknessXInner ?? 25;
      const Wpx = 730;
      const leftGoalX = (bt + btx) / ppm;
      const rightGoalX = (Wpx - bt - btx) / ppm;
      const midY = (st.ball?.y ?? me.y);          // measured, see below
      const myTeam = me.team ?? 2;
      const target = myTeam === 2 ? leftGoalX : rightGoalX;
      const own = myTeam === 2 ? rightGoalX : leftGoalX;
      out.push(ball ? Math.min(1, Math.abs(ball.x - target) / W) : 1);
      out.push(ball ? Math.min(1, Math.abs(ball.x - own) / W) : 1);
      const my = st.scores?.[myTeam] ?? 0;
      const theirs = st.scores?.[myTeam === 2 ? 3 : 2] ?? 0;
      out.push(Math.max(-1, Math.min(1, (my - theirs) / 5)));
      out.push(st.fte >= 0 ? 1 : 0);              // goal celebration in progress
    }
  }
  return out;
}
