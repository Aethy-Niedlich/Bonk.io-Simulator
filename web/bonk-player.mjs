// Draws the live match with bonk.io's *own* renderer (bonk's CanvasHandler from
// alpha2s.js, bundled by engine/browser_boot.js). The server streams geometry
// once (/api/geometry) and compact engine state at 30 Hz (/events); this module
// rebuilds the `{physics, discs, capZones, rc}` step objects bonk's renderer
// expects and calls CanvasHandler.render(prev, cur, t, ...), exactly like the
// real client does between physics ticks.
//
// If anything here fails, the page silently falls back to the hand-drawn
// Canvas2D player (see draw() in index.html), so the demo never goes dark.

const B = window.BONKBROWSER;

const PALETTE = [0x0776fe, 0x2ecc71, 0xe74c3c, 0x9b59b6, 0xf1c40f, 0x1abc9c, 0xe67e22, 0x34495e];

async function waitForLayout(el, w = 640, h = 440) {
  for (let i = 0; i < 240; i++) {
    if (el.offsetWidth >= w && el.offsetHeight >= h) return el.offsetWidth + "x" + el.offsetHeight;
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 16)));
  }
  throw new Error("stage has no layout size");
}

/** Hidden nodes bonk's renderer expects to exist (from the real game shell). */
function ensureDom() {
  const ids = ["xpbar", "xpbarcontainer", "ingamemapcredit", "ingamewinner", "ingamecountdown"];
  for (const id of ids) {
    if (document.getElementById(id)) continue;
    const el = document.createElement("div");
    el.id = id;
    el.style.cssText = "position:absolute;left:-9999px;top:0;width:1px;height:1px;overflow:hidden;pointer-events:none";
    document.body.appendChild(el);
  }
}

/**
 * Build a bonk-shaped step object from the server payloads.
 *
 * Football is a different step shape: FootballCanvasHandler reads
 * `{ppm, ni, discs, ball, scores, fte, ftu, lscr, sts}` and never touches
 * `physics`. Handing it the arcade shape (with a fabricated `physics` object)
 * made it think it was drawing a normal arena and throw.
 */
let geoBall = null;   // ball spawn from /api/geometry, for the seed step

/**
 * The spawn discs from the geometry payload, in step shape.
 *
 * PlayerRenderer.move() and friends dereference `discs[i]` with no null checks,
 * so the seed step cannot use a placeholder array of nulls (the live frames can,
 * because a round resets discs to null for the *other* players only).
 */
function spawnDiscs(geo) {
  const src = geo.spawnDiscs ?? geo.discs ?? [];
  return (geo.players ?? []).map((p, i) => {
    const d = src[i] ?? {};
    return {
      x: d.x ?? p.x ?? 0, y: d.y ?? p.y ?? 0, a: d.a ?? 0, av: d.av ?? 0,
      team: d.team ?? p.team ?? 0, ds: 0, da: 0, vt: 0, lhid: false,
      a1a: 1000, a1: false, a2: false, ni: true, swing: null,
      totalRadius: d.totalRadius ?? geo.discRadius ?? 1,
    };
  });
}
function makeFootballStep(eng) {
  return {
    ppm: eng.ppm ?? 11,
    ni: false,
    discs: eng.discs ?? [],
    // FootballCanvasHandler.render() reads prevStep.ball.x unconditionally, so
    // the pre-first-frame seed step falls back to the spawn from /api/geometry.
    ball: eng.ball ?? geoBall ?? { x: 0, y: 0 },
    scores: eng.scores ?? [0, 0, 0, 0],
    fte: eng.fte ?? -1,
    ftu: eng.ftu ?? -1,
    lscr: eng.lscr ?? -1,
    sts: eng.sts ?? null,
  };
}

function makeStep(geo, bodyPoses, eng) {
  if (geo.football || eng?.football) return makeFootballStep(eng);
  return {
    // bonk reads shapes/fixtures/joints/bro/ss/ppm off state.physics, plus live
    // body poses and effects state.
    physics: {
      shapes: geo.shapes, fixtures: geo.fixtures, joints: geo.joints,
      bro: geo.bro, ss: geo.ss, ppm: geo.ppm,
      bodies: bodyPoses,
    },
    discs: eng.discs ?? [],
    capZones: eng.capZones?.length ? eng.capZones : geo.capZones,
    projectiles: eng.projectiles ?? [],
    discDeaths: eng.discDeaths ?? [],
    // Player.render() reads players[i].team on every death; GameMessages counts
    // entries. Without it the first death threw and the frame was dropped.
    players: eng.players ?? [],
    rc: eng.rc ?? 0,
    fte: -1, ftu: -1, rl: 0, sts: eng.sts ?? null, dontInterpolate: false,
    // `a2` drives the grapple-ready ring; absent it, doGrapple's `!this.isReplay`
    // branch never runs and the ring/rope would be skipped entirely.
    inputs: [],
    shk: { x: 0, y: 0 },
  };
}

/** Bodies from the geometry snapshot, overlaid with the live poses each tick. */
function mergeBodies(geoBodies, liveBodies) {
  if (!liveBodies || !liveBodies.length) return geoBodies;
  return liveBodies.map((b, i) => b ? {
    ...(geoBodies[i] ?? {}),
    p: b.p, a: b.a, fx: b.fx ?? geoBodies[i]?.fx, fz: b.fz ?? geoBodies[i]?.fz,
  } : geoBodies[i] ?? null);
}

async function fetchGeometry() {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch("/api/geometry?t=" + Date.now());
      if (res.ok) return await res.json();
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 250 * (attempt + 1)));
  }
  throw new Error("could not load /api/geometry");
}

export async function startBonkPlayer() {
  if (!B || !B.core) throw new Error("bonk browser bundle missing");

  // CanvasHandler touches a handful of menu DOM nodes while sizing itself.
  ensureDom();

  const host = document.getElementById("bonkbox");
  const canvas2d = document.getElementById("cv");
  await waitForLayout(host);

  let geo = await fetchGeometry();
  geoBall = geo.ball ?? null;

  // `mo` matches the engine's mode ("ar" for our arenas) — bonk's PlayerRenderer
  // switches on it for arrow/orb effects, so it must not be invented here.
  // `mo` picks the mode visuals (rope / arrows / VTOL wings) and `ga` picks the
  // renderer in bonk's own client. Both come from the server now: hard-coding
  // "ar" here meant PlayerRenderer skipped doGrapple/doArrows and never drew the
  // VTOL wings, so every gamemode looked like a plain bonk match.
  let lastMode = geo.mo ?? "ar";
  const gameSettings = { bal: [], tea: !!geo.teamMode, mo: lastMode,
                         ga: geo.football ? "f" : "b", quality: 1 };
  B.setupGame({ width: 730, height: 500, quality: 1 });

  let ch = null;
  let prevStep = null, curStep = null, lastFrameAt = 0, stepIndex = 0;

  function makePlayers() {
    return (geo.players ?? []).map((p, i) => ({
      // Null-tolerant: a slot can be mid-death when the page fetches geometry,
      // and throwing here fails *startup* (the page would report Canvas2D).
      userName: p?.name ?? ("bot " + i),
      guest: false, level: 1, ping: 20, ready: true, tabbed: false,
      team: p?.team ?? (i % 2 ? 3 : 2),
      // team 3 = red side, team 2 = blue side on real maps; FFA uses the palette
      avatar: { bc: PALETTE[i % PALETTE.length], layered: false, layers: [] },
    }));
  }

  function buildHandler() {
    if (ch) {
      try { ch.destroyChildren(); } catch { /* ignore */ }
      host.querySelectorAll("canvas").forEach(c => c.remove());
    }
    // Football needs its own handler: CanvasHandler expects a `physics` blob and
    // throws on a football state ("reading 'bro'").
    ch = geo.football && B.core.FootballCanvasHandler
      ? new B.core.FootballCanvasHandler(host, true)
      : new B.core.CanvasHandler(host, true);
    ch.setPlayerArray(makePlayers());
  }

  buildHandler();

  // One step so bonk builds its round graphics before the first frame. It must
  // carry REAL discs: PlayerRenderer.move() reads prevStep.discs[i].x and
  // currentStep.discs[i].x unconditionally, so a disc-less seed made the first
  // render throw and startBonkPlayer() reject -> index.html fell back to the
  // hand-drawn Canvas2D player on every arena. The spawn state is the honest
  // "step 0" anyway.
  const seedEng = {
    discs: (geo.bodies ?? []).length ? spawnDiscs(geo) : [],
    capZones: geo.capZones, rc: 0,
    ball: geo.ball ?? undefined, scores: geo.scores,
  };
  const seed = makeStep(geo, geo.bodies, seedEng);
  prevStep = curStep = seed;

  // The last step in which every disc was present. bonk's PlayerRenderer.move()
  // dereferences `discs[i]` on both the previous and current step with no null
  // checks, so the round-end payloads (where bonk reports only the winner and
  // then nobody) would throw for a frame or two. Holding the last complete step
  // as `prevStep` keeps the arena drawing through a rollover instead of flashing
  // and re-throwing, and keeps the null guards above as a backstop.
  let lastFullStep = null;
  // Last pose seen per disc slot. The round-end payloads report fewer discs than
  // the arena seats, and bonk's PlayerRenderer dereferences `discs[i]` on both
  // steps with no null checks, so a slot going null must be filled with the last
  // known pose (the dead disc simply keeps its last drawn position for the one
  // frame before bonk's own round-end handling takes over).
  // How many ticks we may hold the previous step. When a round ends bonk reports
  // the *winner only* for ~30 frames (~1 s at 30 Hz) and the server serialises
  // that as `discs: [null, null, null, null]`. Rendering it honestly paints an
  // empty arena — a blank flash between every round — because bonk's own
  // round-end overlay needs a DOM this player does not render.
  const HOLD_MAX_TICKS = 30;
  let holdTicks = 0;
  let holdSpent = false; // true once a hold has run its course; re-armed by a full frame

  /**
   * Decide what to draw for this frame.
   *
   * ONLY the round-over wipe (`every disc null, with no death events`) is
   * replaced by the last complete step. A single disc going null is a *death*,
   * and it must stay null: bonk destroys that disc's graphic and spawns the
   * burst off `discDeaths`, so substituting the last pose kept dead balls on
   * screen and suppressed the particle burst.
   */
  function resolveStep(step, eng) {
    const raw = step?.discs ?? [];
    if (!raw.length) return step;
    const deaths = (eng?.discDeaths ?? []).some(Boolean);
    if (deaths) { holdTicks = 0; return step; }          // show the death, as-is
    if (raw.every(Boolean)) {                            // a complete step: re-arm
      holdTicks = 0; holdSpent = false; return step;
    }
    const anyLive = raw.some(Boolean);
    if (!anyLive) {
      // Nobody reported. Either the round-over wipe or a genuinely empty arena.
      if (lastFullStep && !holdSpent && holdTicks < HOLD_MAX_TICKS) {
        holdTicks++;
        return lastFullStep;
      }
      // Budget spent: show the emptiness for real and stay honest until a full
      // step arrives, otherwise the hold would restart on the very next frame.
      holdTicks = 0; holdSpent = true;
      return step;
    }
    holdTicks = 0;
    return step;
  }

  /**
   * bonk's `render()` guards a disc that is null in the previous step, but
   * `move()` does not: it reads `prevStep.discs[i].x` unconditionally. A disc
   * that was null last tick and is alive now is a RESPAWN, so the frame used to
   * throw and be swallowed by the loop's catch — the arena froze and drew
   * nothing for that frame. Freeze the respawning disc at its current pose
   * instead: no motion to interpolate, and no throw.
   */
  function safePrev(prev, cur) {
    if (!prev) return cur;
    const p = prev.discs ?? [], c = cur.discs ?? [];
    if (!c.length) return prev;
    const needsFix = c.some((d, i) => d && !p[i]);
    if (!needsFix) return prev;
    return { ...cur, discs: c.map((d, i) => p[i] ?? d ?? null) };
  }

  window.__BONK_PUSH = (frame) => {
    if (!frame?.engine) return;
    // The rope/arrow/wing graphics objects are allocated per mode inside
    // PlayerRenderer, so a mode change needs fresh handlers. /events can carry a
    // frame from the new arena before __BONK_RELOAD has finished fetching
    // geometry, so react to the frame itself.
    if (frame.mo && frame.mo !== lastMode) {
      lastMode = frame.mo;
      gameSettings.mo = frame.mo;
      buildHandler();
      if (window.__BONK_RELOAD_HINT) window.__BONK_RELOAD_HINT();
    }
    const bodies = mergeBodies(geo.bodies, frame.engine.bodies);
    const step = resolveStep(makeStep(geo, bodies, frame.engine), frame.engine);
    prevStep = safePrev(curStep, step);
    curStep = step;
    if ((step.discs ?? []).length && step.discs.every(Boolean)) lastFullStep = step;
    lastFrameAt = performance.now();
    stepIndex = frame.tick ?? stepIndex + 1;
    document.getElementById("tickPill").textContent = frame.tick;
    document.getElementById("roundPill").textContent = frame.round;
    if (frame.engine.rc !== undefined && frame.engine.rc > ch.lastRenderRoundCount) {
      // new round: bonk rebuilds its graphics on its own
    }
    syncFooter(frame);
  };

  // Read-only hook for diagnostics/tests: lets a headless browser check that the
  // drawn graphics track the live state without scraping pixels.
  window.__BONK_DEBUG = () => ({
    step: curStep, prev: prevStep, handler: ch,
    discs: (curStep?.discs ?? []).map(d => !!d),
    graphics: (ch?.discGraphics ?? []).map(d => !!d),
    particles: ch?.particleManager?.particles?.length ?? 0,
  });

  window.__BONK_RELOAD = async () => {
    geo = await fetchGeometry();
    geoBall = geo.ball ?? null;
    gameSettings.tea = !!geo.teamMode;
    gameSettings.mo = geo.mo ?? "ar";
    gameSettings.ga = geo.football ? "f" : "b";
    lastMode = gameSettings.mo;
    buildHandler();
    prevStep = curStep = makeStep(geo, geo.bodies, {
      discs: spawnDiscs(geo), capZones: geo.capZones, rc: 0,
      ball: geo.ball ?? undefined, scores: geo.scores,
    });
  };

  // Draw at display rate, interpolating between the two most recent ticks with
  // bonk's own t (the client does the same with its frame timer).
  let frameFails = 0;
  function loop() {
    // Never extrapolate past the newest tick: our packets are already
    // "the input has been applied" states, so t=1 until the next one lands.
    const loopStart = performance.now();
    const t = Math.min(1, Math.max(0, (performance.now() - lastFrameAt) / (1000 / 30)));
    try {
      if (curStep) ch.render(prevStep, curStep, t, gameSettings, [], stepIndex);
      // anime()-driven replay fade-in never runs here; keep the arena visible.
      if (ch.foregroundFader) ch.foregroundFader.visible = false;
      // FootballCanvasHandler draws into a root container it keeps to itself and
      // never assigns `this.stage`; the server-side harness exposes it as
      // `__root`, and the browser bundle exports the same handler, so accept both.
      const stage = ch.stage ?? ch.__root ?? null;
      if (stage) B.getRenderer().render(stage);
      // Post-render hook for the browser test: records what was actually drawn
      // against the step it was drawn from, plus the frame cost.
      if (window.__BONK_SAMPLE) {
        try {
          window.__BONK_SAMPLE({
            discs: (curStep?.discs ?? []).map(Boolean),
            graphics: (ch.discGraphics ?? []).map(Boolean),
            particles: ch.particleManager?.particles?.length ?? 0,
            ms: performance.now() - loopStart,
            at: performance.now(),
          });
        } catch { /* a broken probe must never break the arena */ }
      }
    } catch (e) {
      // A round change can blank a disc for exactly one frame; bonk's own
      // renderer is fine again on the next tick, so don't spam the console —
      // but do keep one stack around, it is the only clue when this happens.
      if (++frameFails <= 3) console.debug("[bonk renderer] frame skipped:", e.message, "\n" + (frameFails === 1 ? e.stack : ""));
    }
    requestAnimationFrame(loop);
  }

  // Measure the renderer before handing the stage over.
  const t0 = performance.now();
  ch.render(prevStep, curStep, 1, gameSettings, [], 0);
  if (ch.foregroundFader) ch.foregroundFader.visible = false;
  B.getRenderer().render(ch.stage ?? ch.__root ?? new B.PIXIref.Container());
  const ms = performance.now() - t0;
  const cv = B.getRenderer().view;
  if (!cv || !cv.width) throw new Error("bonk renderer produced no canvas");

  // Handover: bonk canvas visible, hand-drawn canvas hidden.
  canvas2d.style.display = "none";
  host.classList.add("on");
  document.getElementById("stagebox")?.classList.add("bonk");
  requestAnimationFrame(loop);

  return { ok: true, firstFrameMs: Math.round(ms), canvas: cv.width + "x" + cv.height };
}

function syncFooter(frame) {
  const you = frame.discs?.[0];
  const vig = document.getElementById("vig");
  const mass = document.getElementById("massPill");
  const state = document.getElementById("statePill");
  if (!you) {
    if (vig) vig.style.width = "0%";
    if (state) state.textContent = "eliminated";
    return;
  }
  if (vig) vig.style.width = (you.vigor / 10) + "%";
  if (mass) mass.innerHTML = "mass <b>" + you.mass.toFixed(2) + "×</b>";
  if (state) state.textContent = you.heavy ? "HEAVY" : (Math.abs(you.vy) < 0.6 ? "grounded" : "airborne");
}
