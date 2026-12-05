// tests/test_modes_vf.mjs — VTOL (`v`) and Football (`f`), end to end.
//
//   node tests/test_modes_vf.mjs
//
// These are the checks that answer "does the simulator actually do this
// gamemode?", and they encode every trap found while building the two:
//
//   * Football is NOT a variation on the normal physics. `ga == "f"` makes bonk
//     run a separate `FootballPhysics` with its own Box2D world, its own ball,
//     its own pitch generated from `borderThickness*`, and its own `scores[2..3]`.
//     Its discs have no vigor/heavy/stamina fields, its state has no `physics`
//     blob, and `createNewState` only creates discs for teams 2 and 3.
//   * The LEFT goal line scores for team 2 (`scores[2]++`), so team 2 — which
//     spawns on the right — attacks LEFT. Reading it the other way round teaches
//     a policy to defend its own net.
//   * A goal sets `fte = 90`; the round ends there, and the end-of-round branch
//     has to account for the goal *before* the generic time-out path runs.
//   * VTOL turns rotation on (`fixedRotation = false`), so `a` accumulates and
//     every angle fed to the observation has to be wrapped.
//   * The engine has its own out-of-bounds rule (`y > 500/ppm` is death code 4),
//     independent of map geometry, so a VTOL arena's death ring has to sit
//     entirely outside the visible stage on all four sides.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createEngine, STAGE_W, STAGE_H } from "../engine/bonk.mjs";
import { BonkVecEnv, obsDim } from "../engine/env_js.mjs";
import { MODES, MODE_KEYS, extraDim } from "../engine/modes.mjs";

const core = await createEngine();
const mk = (mode, opts = {}) =>
  new BonkVecEnv(core, {
    numEnvs: 1, numPlayers: opts.players ?? 2, learners: 1, mode,
    frameSkip: 1,
    // `bot` has to be forwarded explicitly or a test can never change the
    // scripted opponent (a `bot: { noise: 1 }` here was silently dropped).
    bot: opts.bot,
    ...opts.extra,
    // AFTER the spread: named options have to win over `extra`. Getting this
    // order wrong silently capped these envs at their default 300 ticks, so a
    // round ended as a time-out and the death/goal being asserted never ran.
    maxTicks: opts.maxTicks ?? 900,
    seed: opts.seed ?? 5,
  });

// ── VTOL ────────────────────────────────────────────────────────────────────
test("vtol: the death frame is entirely outside the visible stage on all sides", () => {
  const a = MODES.v.arena();
  const W = STAGE_W / a.ppm, H = STAGE_H / a.ppm;
  const bars = a.bodies.filter((b, i) => a.fixtures[b.fx[0]].d);
  assert.equal(bars.length, 4, "four death walls");
  for (const b of bars) {
    const sh = a.shapes[a.fixtures[b.fx[0]].sh];
    const x0 = b.p[0] - sh.w / 2, x1 = b.p[0] + sh.w / 2;
    const y0 = b.p[1] - sh.h / 2, y1 = b.p[1] + sh.h / 2;
    const overlapsStage = x1 > 0 && x0 < W && y1 > 0 && y0 < H;
    assert.ok(!overlapsStage,
      `death bar at (${b.p}) spans x[${x0.toFixed(1)},${x1.toFixed(1)}] y[${y0.toFixed(1)},${y1.toFixed(1)}], ` +
      `which overlaps the visible stage 0..${W.toFixed(1)} x 0..${H.toFixed(1)}`);
  }
});

test("vtol: the arena has no platforms to stand on", () => {
  const a = MODES.v.arena();
  const solid = a.bodies.filter((b, i) => !a.fixtures[b.fx[0]].d);
  assert.equal(solid.length, 0, `VTOL must have no landable geometry, found ${solid.length}`);
});

test("vtol: spawns are mid-stage but not dead centre", () => {
  const a = MODES.v.arena();
  const W = STAGE_W / a.ppm, H = STAGE_H / a.ppm;
  for (const [x, y] of a.spawns) {
    assert.ok(x > W * 0.2 && x < W * 0.8, `spawn x ${x.toFixed(1)} not mid-stage`);
    assert.ok(y > 0 && y < H, `spawn y ${y.toFixed(1)} outside the stage`);
  }
  // no spawn sits on the exact centre of the stage
  for (const [x, y] of a.spawns) {
    assert.ok(Math.hypot(x - W / 2, y - H / 2) > 1.0, "a spawn is dead centre");
  }
});

test("vtol: the up key engages the jets and the disc actually flies", () => {
  const env = mk("v", { players: 2 });
  env.reset();
  const y0 = env.envs[0].state.discs[0].y;
  let minY = y0, thrustTicks = 0;
  for (let t = 0; t < 30; t++) {
    env.step([[3]]);                          // up = both jets
    const d = env.envs[0].state.discs?.[0];
    if (!d) break;
    minY = Math.min(minY, d.y);
    if (d.vt) thrustTicks++;
  }
  assert.ok(thrustTicks > 10, `jets should report thrust (vt), got ${thrustTicks} ticks`);
  assert.ok(y0 - minY > 8, `held "up" should climb (start ${y0.toFixed(1)}, best ${minY.toFixed(1)})`);
});

test("vtol: flying into the outer ring kills, and the round resets", () => {
  // Solo: with a scripted opponent in the round, the *bot* can die first (it
  // flies too now), which resets the arena and drops the learner back to spawn
  // before it ever reaches the ring. The claim under test is the ring, so give
  // it a round with nobody else in it.
  // A solo round is over on tick 1 (`last-alive` with one player), so the only
  // way to isolate the learner is to keep a round-mate that does not fly: noise
  // 1 makes the scripted brain pick a uniformly random action every tick.
  const env = mk("v", { players: 2, bot: { noise: 1 } });
  env.reset();
  let ended = null;
  for (let t = 0; t < 200 && !ended; t++) {
    const out = env.step([[3]]);              // climb until the ceiling ring
    if (out.done[0][0]) ended = out;   // done is envs x learners
  }
  assert.ok(ended, "climbing forever must eventually hit the death frame");
  const info = ended.info[0];
  // death code 1 = contact with a `death: true` body (the outer frame)
  assert.deepEqual(info.deaths, [{ i: 0, code: 1 }], `expected a ring death, got ${JSON.stringify(info.deaths)}`);
  assert.notEqual(info.winner, 0, "the player who flew into the ring cannot win");
  assert.equal(info.roundOver, true);
  // and the round really did restart
  assert.ok(env.envs[0].state.discs.filter(Boolean).length === 2, "both discs are back after the reset");
});

test("vtol: the rotation observation stays inside [-1, 1]", () => {
  const env = mk("v", { players: 2, maxTicks: 200 });
  env.reset();
  for (let t = 0; t < 200; t++) {
    const out = env.step([[t % 2 ? 4 : 5]]);   // up+left / up+right: keeps it spinning
    for (const v of out.obs[0]) assert.ok(Number.isFinite(v), "non-finite obs");
    assert.ok(Math.abs(out.obs[0][54]) <= 1.0001, `angle feature out of range: ${out.obs[0][54]}`);
  }
});

// ── football ────────────────────────────────────────────────────────────────
test("football: the mode runs bonk's own FootballPhysics, not the arcade one", () => {
  const env = mk("f", { players: 4 });
  env.reset();
  const e = env.envs[0];
  assert.ok(e.A.football, "no football driver attached");
  assert.equal(e.A.football.kind, "football");
  const st = e.state;
  assert.ok(st.ball, "football state must carry a ball");
  assert.equal(st.ppm, 11, "football runs at its own ppm");
  assert.deepEqual([...st.discs].map(d => d.team), [2, 3, 2, 3], "teams 2 and 3 only");
  // the arcade state would have a `physics` blob; the football state does not
  assert.equal(st.physics, undefined, "football state must not pretend to be arcade physics");
});

test("football: the observation is finite at every action and sized as declared", () => {
  const env = mk("f", { players: 2, maxTicks: 300 });
  const obs = env.reset();
  assert.equal(obs[0].length, obsDim(7, extraDim("f")));
  for (let a = 0; a < env.nActions; a++) {
    const out = env.step([[a]]);
    assert.ok(out.obs[0].every(Number.isFinite), `action ${a} produced a non-finite observation`);
  }
});

test("football: a ball crossing the goal line scores, and play continues", () => {
  const env = mk("f", { players: 2, maxTicks: 400 });
  env.reset();
  // let the kickoff freeze expire, then place the ball just inside the left
  // mouth moving left: FootballPhysics increments scores[2] (team 2's goal).
  for (let k = 0; k < 95; k++) env.step([[0]]);
  const st = env.envs[0].state;
  st.ball.x = 3.4; st.ball.xv = -12; st.ball.yv = 0;
  st.ball.y = (STAGE_H / st.ppm) / 2;         // mid-mouth, clear of the wall

  // A goal does NOT end the episode: football is a timed match and the physics
  // rebuilds the pitch after its `fte` celebration, so the goal is paid and
  // reported while the match plays on. (Ending on the first goal made every 3v3
  // episode a deterministic loss at tick ~233, before a fresh policy could even
  // reach the ball, and killed the learning signal for scoring.)
  let goal = null, t = 0;
  for (; t < 200; t++) {
    const out = env.step([[0]]);
    assert.equal(out.done[0][0], false, `the match must not end on a goal (tick ${t})`);
    if (out.info[0]?.footballGoal) { goal = out.info[0]; break; }
  }
  assert.ok(goal, "a ball driven into the mouth must be recorded as a goal");
  assert.equal(goal.footballGoal, 1, "the learner's team (2) scored");
  assert.equal(goal.winner, 0, "the scorer is credited");
  assert.deepEqual(goal.scores, [0, 0, 1, 0], "scores[2] is the LEFT goal, team 2's");
  // the goal bonus lands on the tick it was scored
  const payoff = env.step([[0]]);
  assert.ok(Number.isFinite(payoff.reward[0][0]), "reward stays finite after a goal");
});

test("football: playing the ball into the net happens in normal play", () => {
  // A hand-written "get behind the ball, push it at the mouth, kick" policy — no
  // solver, just the mode's own verb. This is the check that the objective is
  // reachable at all: the first build failed it because the end-of-round branch
  // returned before the goal was ever recorded.
  //
  // It needs a full 3v3. With fewer discs the defending side simply parks in the
  // 13-unit mouth (a keeper does not have to move), and a lone striker cannot
  // push a ball through a body. Measured: 0 goals in 8 episodes at 1v1 and 2v2,
  // 8 goals in 8 episodes at 3v3 — the permissive case is the small one, and
  // that is a property of football, not of the simulator.
  const play = (env) => {
    const st = env.envs[0].state, me = st.discs[0], ball = st.ball;
    if (!me || !ball) return 0;
    const behind = ball.x + 1.5;                 // team 2 attacks the LEFT line
    const dx = behind - me.x, dy = ball.y - me.y;
    if (Math.hypot(ball.x - me.x, ball.y - me.y) < 1.9) return 6;   // X = kick
    if (Math.abs(dy) > 0.8) return dy > 0 ? 12 : 3;
    return dx > 0 ? 2 : 1;
  };
  let goals = 0;
  for (const seed of [1, 2, 3]) {
    const env = mk("f", { players: 6, maxTicks: 900, seed });
    env.reset();
    for (let t = 0; t < 900; t++) {
      const out = env.step([[play(env)]]);
      if (out.info[0]?.footballGoal > 0) goals++;
    }
  }
  assert.ok(goals >= 2, `pushing and kicking at the net should score, got ${goals} in 3 3v3 episodes`);
});

after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref());

// ── live server ─────────────────────────────────────────────────────────────
test("server: the live serialisers survive a football state (no physics blob)", async () => {
  // The player crashed with "Cannot read properties of undefined (reading 'ppm')"
  // the moment the football test button was pressed, because frame(),
  // enginePayload(), geometryPayload() and mapPayload() all assumed an arcade
  // state. `npm test` could not see it: the server is a separate process. So
  // import it lazily and drive one arena switch for real.
  const { spawn } = await import("node:child_process");
  const http = await import("node:http");
  const srv = spawn("node", ["server.mjs"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: "8099" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const waitUp = async () => {
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch("http://127.0.0.1:8099/api/arena?name=gf");
        if (r.ok) return await r.json();
      } catch { /* not listening yet */ }
      await new Promise(r => setTimeout(r, 100));
    }
    return null;
  };
  try {
    const res = await waitUp();
    assert.ok(res, "the live server should answer /api/arena");
    assert.equal(res.ok, true, `arena switch failed: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.map?.football, true, "football must serve a synthesised pitch map");
    assert.ok((res.map?.shapes ?? []).length >= 4, "the pitch needs its four borders");
    const geo = await (await fetch("http://127.0.0.1:8099/api/geometry")).json();
    assert.equal(geo.football, true, "geometry for football must be flagged");
    assert.ok(geo.players.length > 0, "geometry must describe the players");
    const html = await (await fetch("http://127.0.0.1:8099/")).text();
    assert.ok(html.includes("bGv") && html.includes("bGf"), "both mode buttons are in the page");
    // The browser gates every frame on `frame.engine` and rebuilds its step from
    // it, so a football frame without that envelope is silently dropped and the
    // pitch never appears even though /api/geometry is fine.
    const fr = await new Promise((res, rej) => {
      const req = http.get("http://127.0.0.1:8099/events", (r) => {
        r.setEncoding("utf8");
        let buf = "";
        r.on("data", (c) => {
          buf += c;
          // /events is SSE: the first chunk is the `retry: 1000` preamble and
          // carries no payload, so keep consuming until a `data:` line appears.
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const chunk = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const line = chunk.split("\n").find(l => l.startsWith("data: "));
            if (!line) continue;
            req.destroy();
            res(JSON.parse(line.slice(6)));
            return;
          }
        });
      });
      req.on("error", rej);
      setTimeout(() => { req.destroy(); rej(new Error("no /events frame")); }, 5000);
    });
    assert.ok(fr.engine, "a football /events frame must carry `engine` (the client drops frames without it)");
    assert.equal(fr.engine.football, true, "the engine block must be flagged football");
    assert.ok(fr.engine.ball, "the football engine block must carry the ball");
    assert.ok(fr.engine.discs?.length, "the football engine block must carry the discs");
  } finally {
    srv.kill();
  }
});

// ── the browser path: the payload has to be renderable ──────────────────────
test("server: every arena serves what bonk's renderer needs on its FIRST frame", async () => {
  // The player used to boot with a placeholder step (`discs: [null, ...]`).
  // PlayerRenderer.move() dereferences discs[i].x with no null check, so the
  // very first render threw and index.html silently fell back to the hand-drawn
  // Canvas2D sketch — which looks like "the arena loads but only shows a ball".
  // These are the fields the first render and the mode visuals read.
  const { spawn } = await import("node:child_process");
  const http = await import("node:http");
  const { bootHeadless } = await import("../engine/render_bonk.mjs");
  const srv = spawn("node", ["server.mjs"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: "8098" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const get = async (path) => {
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch("http://127.0.0.1:8098" + path);
        if (r.ok) return await r.json();
      } catch { /* not up yet */ }
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error("server did not answer " + path);
  };
  const firstFrame = () => new Promise((res, rej) => {
    const req = http.get("http://127.0.0.1:8098/events", (r) => {
      r.setEncoding("utf8"); let buf = "";
      r.on("data", (c) => {
        buf += c; let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = chunk.split("\n").find(l => l.startsWith("data: "));
          if (!line) continue;      // skip the `retry: 1000` preamble
          req.destroy(); res(JSON.parse(line.slice(6))); return;
        }
      });
    });
    req.on("error", rej);
    setTimeout(() => { req.destroy(); rej(new Error("no frame")); }, 6000);
  });
  try {
    const B = await bootHeadless();     // also buys the server time to listen
    const up = async () => {
      for (let i = 0; i < 80; i++) {
        try { if ((await fetch("http://127.0.0.1:8098/api/debug")).ok) return; } catch { /* not up */ }
        await new Promise(r => setTimeout(r, 100));
      }
      throw new Error("server never came up on 8098");
    };
    await up();
    // arena -> the mode bonk must be told, per the map's own declaration
    const want = { gsp: "sp", gar: "ar", gard: "ard", gv: "v", gf: "f", real: "b" };
    for (const [arena, mo] of Object.entries(want)) {
      const sw = await fetch(`http://127.0.0.1:8098/api/arena?name=${arena}`);
      assert.ok(sw.ok, `${arena}: arena switch must succeed`);
      const geo = await get("/api/geometry");
      assert.equal(geo.mo, mo, `${arena}: /api/geometry must report mode "${mo}"`);
      // the pre-first-frame seed: real discs, or the render throws
      assert.equal(geo.spawnDiscs?.length, geo.players.length, `${arena}: geometry needs a spawn disc per player`);
      for (const d of geo.spawnDiscs) {
        assert.ok(Number.isFinite(d?.x) && Number.isFinite(d?.y), `${arena}: spawn disc needs a position`);
      }
      if (geo.football) assert.ok(geo.ball && Number.isFinite(geo.ball.x), `${arena}: football needs the ball spawn`);
      const fr = await firstFrame();
      assert.ok(fr.engine, `${arena}: frame must carry engine`);
      assert.equal(fr.mo, mo, `${arena}: frame must carry the mode (the client switches visuals on it)`);
      if (mo === "sp") {
        // The rope is drawn from discs[i].swing; without it a grapple shows nothing.
        const d = fr.engine.discs.find(Boolean);
        assert.ok(d && "swing" in d, `${arena}: discs must carry \`swing\` for the rope`);
      }
      if (mo === "ar" || mo === "ard") {
        assert.ok(Array.isArray(fr.engine.projectiles), `${arena}: frames must carry projectiles for the arrows`);
        // bonk's Arrow.move() reads projectiles[i].x/.y/.a — flat fields. A `p:[x,y]`
        // payload put every arrow at NaN, so it existed in the scene graph but was
        // drawn nowhere (the "arrows still missing" report).
        for (const pr of fr.engine.projectiles.filter(Boolean)) {
          assert.ok(Number.isFinite(pr.x) && Number.isFinite(pr.y),
            `${arena}: projectile needs finite x/y (bonk reads .x/.y, not .p[0])`);
          assert.ok(Number.isFinite(pr.a), `${arena}: projectile needs a finite angle`);
        }
        // and the bots have to actually use the bow, or there is nothing to draw
        const seen = await new Promise((res) => {
          const out = [];
          const req = http.get("http://127.0.0.1:8098/events", (r) => {
            r.setEncoding("utf8"); let buf = "";
            r.on("data", (c) => {
              buf += c; let i;
              while ((i = buf.indexOf("\n\n")) >= 0) {
                const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
                const line = chunk.split("\n").find(l => l.startsWith("data: "));
                if (!line) continue;
                const f = JSON.parse(line.slice(6));
                out.push(...(f.engine?.projectiles ?? []).filter(Boolean));
                if (out.length >= 3) { req.destroy(); res(out); return; }
              }
            });
          });
          req.on("error", () => res(out));
          setTimeout(() => { req.destroy(); res(out); }, 12000);
        });
        assert.ok(seen.length > 0, `${arena}: the scripted bots must draw the bow (action2), or the arena has no projectiles at all`);
      }
      if (mo === "v") {
        const d = fr.engine.discs.find(Boolean);
        assert.ok(d && "vt" in d, `${arena}: discs must carry \`vt\` for the VTOL jets`);
      }
    }
  } finally {
    srv.kill();
  }
});

test("player: dead discs are never resurrected, the round-over wipe is held", async () => {
  // Two behaviours are in tension and both were reported broken:
  //  1. After a round ends bonk reports the winner only -> `discs: [null,...]`
  //     for ~30 frames. Painting that honestly gives a blank arena between
  //     rounds (fixed by holding the last complete step).
  //  2. A single disc going null IS a death. Filling it from the last pose kept
  //     the dead ball on screen forever and suppressed bonk's burst, because
  //     bonk only destroys the graphic + spawns particles when the disc is null
  //     at the same tick `discDeaths[i]` appears.
  //
  // This runs the real resolveStep() lifted out of web/bonk-player.mjs, so a
  // future edit to the page is checked rather than a copy of it.
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../web/bonk-player.mjs", import.meta.url), "utf8");
  const at = src.indexOf("function resolveStep(step, eng) {");
  assert.ok(at > 0, "web/bonk-player.mjs must keep a resolveStep() decision point");
  let depth = 0, end = -1;
  for (let i = src.indexOf("{", at); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) { end = i + 1; break; }
  }
  const fnSrc = src.slice(at, end);
  const cap = Number((src.match(/HOLD_MAX_TICKS = (\d+)/) ?? [])[1]);
  assert.ok(Number.isFinite(cap) && cap > 0 && cap <= 60, `HOLD_MAX_TICKS should be ~1 s, got ${cap}`);

  const make = (lastFullStep) => {
    const st = { holdTicks: 0 };
    // eslint-disable-next-line no-new-func
    const fn = new Function("getLast", "st", `let holdTicks = st.holdTicks;
      const HOLD_MAX_TICKS = ${cap};
      let holdSpent = false;
      const lastFullStep = getLast();
      ${fnSrc}
      return (s, e) => { const r = resolveStep(s, e); st.holdTicks = holdTicks; return r; };`);
    return { call: fn(() => lastFullStep, st), st };
  };

  const live = { discs: [{ x: 1 }, { x: 2 }, { x: 3 }] };
  const { call, st } = make(live);

  // a normal frame passes through untouched
  assert.equal(call({ discs: [{ x: 4 }, { x: 5 }, { x: 6 }] }, {}).discs[0].x, 4);

  // THE BUG: disc 2 dies. It must be passed through null, with no substitution.
  const dying = { discs: [{ x: 1 }, { x: 2 }, null] };
  const got = call(dying, { discDeaths: [[2, 0]] });
  assert.equal(got, dying, "a death frame must be rendered as-is so bonk can destroy the ball");
  assert.equal(got.discs[2], null, "the dead disc must stay null, not be refilled from the last pose");

  // and it must stay dead on the following frames while particles play
  for (let f = 1; f <= 22; f++) {
    const later = { discs: [{ x: 1 }, { x: 2 }, null] };
    assert.equal(call(later, { discDeaths: [[2, f]] }), later, `frame ${f} must still show the death`);
    assert.equal(later.discs[2], null, `frame ${f} resurrected the dead ball`);
  }

  // the round-over wipe (nobody reported, no deaths) is still held
  const wiped = { discs: [null, null, null] };
  assert.deepEqual(call(wiped, {}).discs, live.discs, "the round-over wipe must hold the last step");
  // ...but not forever
  for (let i = 0; i <= cap; i++) call(wiped, {});
  assert.deepEqual(call(wiped, {}).discs, wiped.discs, "the hold must expire so a real wipe clears");
});
