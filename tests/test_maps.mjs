// tests/test_maps.mjs — the map-import path and a non-volleyball gamemode.
//
//   node tests/test_maps.mjs
//
// These tests exist to prove the simulator is not hard-wired to one court or one
// mode. They import a *live* bonk.io map dump ("WeiRd DeAth BalL", mode `sp`,
// dbid 80622) and assert the things that actually break when a map is imported
// wrongly: the players must survive spawn, the hazards must kill, both win zones
// must fire for the right team, and geometry must land in the same world units
// the engine uses for its own (ppm-12) arenas.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createEngine, BonkArena, NOOP, arenaFromMap, teamsFromZones } from "../engine/bonk.mjs";

const core = await createEngine();
const MODE_SP = { map: null, mo: "sp", bal: [], tea: true }; // `sp` = the mode the map is authored for

const readMap = (f) => JSON.parse(readFileSync(new URL(`../engine/maps/${f}`, import.meta.url), "utf8"));
const wdb = readMap("weird_death_ball.json");

function arena(map, n = 4, gs = MODE_SP) {
  return new BonkArena(core, { arena: arenaFromMap(map, map.name), n, gameSettings: { ...gs } });
}
// The imported ball is body 4 ("DeathBall"); find it by name so it survives edits.
const ballIndex = (A) => A.state.physics.bodies.findIndex(b => b?.s?.n === "DeathBall");

test("imported map: joint transform matches the client, including motor platforms", async (t) => {
  // A path joint (`lpj`) is bonk's "moving / spinning platform": the client
  // rebuilds it as a b2PrismaticJoint with a motor every tick (dump_step.js:562).
  // Getting this transform wrong is silent — the platform simply never moves —
  // so the three scaled quantities are pinned against the client's own formulas
  // from `Physics.createNewState` (bonk-core.mjs:2792-2798):
  //     pax/pay := anchor body position (corner-origin, /ppm)
  //     plen    /= ppm              (velocity)
  //     pms     /= ppm              (velocity)
  //     pf      /= ppm^2            (force)
  //     pa      UNCHANGED           (radians!)
  const { spawnSync } = await import("node:child_process");
  const { readFileSync, writeFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const PPM = 10;
  const dump = {
    m: { n: "path motor probe", a: "test", dbid: 1, mo: "b" },
    s: { gd: 20 },
    physics: {
      ppm: PPM,
      shapes: [
        { type: "bx", w: 80, h: 16, c: [100, 100], a: 0, sk: null },
        { type: "bx", w: 730, h: 20, c: [365, 410], a: 0, sk: null },
      ],
      fixtures: [
        { sh: 0, fr: null, fp: null, re: null, de: null, f: 0, d: false, np: false, ng: false, ig: false },
        { sh: 1, fr: null, fp: null, re: null, de: null, f: 0, d: false, np: false, ng: false, ig: false },
      ],
      // The moving body must be DYNAMIC: a prismatic-joint motor drives dynamic
      // bodies only, so a kinematic or static "platform" never moves (verified:
      // dynamic -> 6.01 units in 30 ticks, kinematic/static -> 0.00).
      bodies: [
        { p: [0, 0], a: 0, av: 0, lv: [0, 0], cf: { x: 0, y: 0, ct: 0 },
          fx: [0], s: { type: "d", n: "arm", fric: 0.5, re: 0, de: 1, ld: 0, ad: 0,
                        fr: false, bu: false, f_c: 0, f_p: true } },
        // a floor, so the probe map is a real map and the disc has somewhere to sit
        { p: [365, 410], a: 0, av: 0, lv: [0, 0], cf: { x: 0, y: 0, ct: 0 },
          fx: [1], s: { type: "s", n: "floor", fric: 0.5, re: 0, de: 1, ld: 0, ad: 0,
                        fr: false, bu: false, f_c: 0, f_p: true } },
      ],
      joints: [{ type: "lpj", d: { cc: false, bf: 400, dl: true }, ba: 0, bb: -1,
                 pax: 0, pay: 0, pa: Math.PI / 2, pf: 900, plen: 60, pms: 120 }],
      bro: [0], ss: [],
    },
    spawns: [{ x: 0, y: 100, r: false }],
    capZones: [],
  };
  const dir = mkdtempSync(join(tmpdir(), "bonk-path-"));
  const inPath = join(dir, "dump.json");
  writeFileSync(inPath, JSON.stringify(dump));
  const r = spawnSync("node", ["engine/maps/import_map.mjs", inPath, "path_probe"], {
    cwd: new URL("..", import.meta.url).pathname, encoding: "utf8",
  });
  assert.equal(r.status, 0, `importer failed: ${r.stderr}`);
  const outPath = new URL("../engine/maps/path_probe.json", import.meta.url);
  // don't leave the probe map lying around as if it were a real arena
  t.after(async () => { try { (await import("node:fs")).unlinkSync(outPath); } catch { /* gone */ } });
  const out = JSON.parse(readFileSync(outPath, "utf8"));
  const j = out.physics.joints[0];
  const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} != ${b}`);
  near(j.pa, Math.PI / 2, "pa must stay in radians");
  near(j.plen, 60 / PPM, "plen is a length (ppm)");
  near(j.pms, 120 / PPM, "pms is a speed (ppm)");
  near(j.pf, 900 / (PPM * PPM), "pf is a force (ppm^2)");
  near(j.d.bf, 400 / (PPM * PPM), "break force is force-scaled (ppm^2)");
  near(j.pax, (0 + 365) / PPM, "pax is the anchor body position");
  // and the motorised platform must ACTUALLY move in the simulator
  const { createEngine, BonkArena } = await import("../engine/bonk.mjs");
  const { arenaFromFile } = await import("../engine/maps/load.mjs");
  const core = await createEngine();
  const A = new BonkArena(core, { arena: arenaFromFile(new URL("../engine/maps/path_probe.json", import.meta.url).pathname, "path motor probe"), n: 1, teams: [0], gameSettings: { map: null, mo: "b", bal: [], tea: false } });
  A.reset();
  const before = { ...A.state.physics.bodies[0].p };
  for (let t = 0; t < 60; t++) A.step([{}]);
  const after = A.state.physics.bodies[0].p;
  assert.ok(Math.hypot(after[0] - before[0], after[1] - before[1]) > 0.2,
    `motorised platform did not move: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
});

test("imported map: transform matches the live client's map loader", () => {
  const ph = wdb.physics;
  const W = 730 / 12, H = 500 / 12;              // stage in world units
  assert.equal(ph.ppm, 12);

  // Imported values must equal the live client's own transform
  // (bonk-core.mjs:2681-2745) applied to the raw dump, for every body/shape.
  // fixture lives in the repo: this test used to read ../../uploads/, a path that
  // only exists on the machine the map was originally exported from, so a fresh
  // clone failed here.
  const raw = JSON.parse(readFileSync(new URL("./fixtures/WDB_live_map.json", import.meta.url), "utf8"));
  assert.equal(ph.bodies.length, raw.physics.bodies.length);
  raw.physics.bodies.forEach((rb, i) => {
    const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `body ${i} ${what}: ${a} != ${b}`);
    near(ph.bodies[i].p[0], (rb.p[0] + 365) / 12, "x");
    near(ph.bodies[i].p[1], (rb.p[1] + 250) / 12, "y");
    // cf is a per-tick velocity delta at 30 Hz -> / 30, and zeroed when static.
    const pinned = wdb.deviations.some(d => d.body === rb.s?.n && d.to === "static");
    const cfy = (rb.s.type === "s" || pinned) ? 0 : rb.cf.y / 30;
    near(ph.bodies[i].cf.y, cfy, "cf.y");
  });
  // Exactly one deviation is allowed, it is declared in the file, and it is the
  // platform body — the dump carries an unusable authored force for it.
  assert.equal(wdb.deviations.length, 1);
  assert.equal(wdb.deviations[0].body, "Base");
  assert.equal(wdb.deviations[0].to, "static");
  assert.equal(ph.bodies[6].s.type, "s", "the platform must be pinned static");
  raw.physics.shapes.forEach((rs, i) => {
    const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `shape ${i} ${what}: ${a} != ${b}`);
    near(ph.shapes[i].c[0], rs.c[0] / 12, "c.x");   // shape centres carry NO offset
    near(ph.shapes[i].c[1], rs.c[1] / 12, "c.y");
    if (rs.type === "bx") { near(ph.shapes[i].w, rs.w / 12, "w"); near(ph.shapes[i].h, rs.h / 12, "h"); }
    if (rs.type === "ci") near(ph.shapes[i].r, rs.r / 12, "r");
  });

  // Players must spawn above the floor, and the floor must sit just above the
  // ring-out plane (y > 500/12 = 41.67) — the real map's "floor over a death
  // strip" layout. A centre-origin import would leave 40 m of empty void here.
  // Shape 16 is the 750x25 floor slab. Shape centres are NOT origin-shifted
  // (only bodies are), so it reads 237.5/12 — the body that carries it is the
  // one that decides where the floor ends up in the world.
  const floorY = ph.shapes[16].c[1];
  assert.ok(Math.abs(floorY - 237.5 / 12) < 1e-9, `floor slab centre: ${floorY}`);
  // The platform body sits mid-stage (its slab fixture is offset far below it,
  // which is what puts the walkable floor ~1 unit above the ring-out plane).
  const base = ph.bodies.find(b => b.s?.n === "Base");
  assert.ok(Math.abs(base.p[1] - 250 / 12) < 1e-9, `platform body: ${base.p[1]}`);
  // Players spawn above the walkable floor surface but below the slab's own
  // (unshifted) centre — the surface is where the body + fixture offset puts it.
  for (const d of wdb.discs) assert.ok(d.y > base.p[1] && d.y < H, `odd spawn height: ${d.y}`);

  // Exact layout facts from the dump.
  assert.deepEqual(wdb.discs.map(d => [+d.x.toFixed(2), +d.y.toFixed(2)]),
    [[4.17, 38.54], [56.67, 38.54], [22.08, 38.54], [38.75, 38.54]]);
  const ball = ph.bodies.find(b => b.s?.n === "DeathBall");
  assert.deepEqual(ball.p.map(v => +v.toFixed(2)), [30.42, 37.08]);
  assert.deepEqual(ball.lv, [0, 0]);              // no initial velocity...
  assert.equal(ball.cf.y, -10 / 30);              // ...but a constant downward pull
  assert.deepEqual(wdb.capZones.map(z => z.ty), [3, 2]);
  assert.deepEqual(wdb.capZones.map(z => z.i), [3, 2]);   // zone lives on shape 3 / 2
  // Bodies are corner-origin, shapes are not; that asymmetry is bonk's own.
  assert.ok(Math.abs(ph.bodies[3].p[0] - (700 + 365) / 12) < 1e-9, "blue win wall");
  assert.ok(Math.abs(ph.shapes[3].c[0] - 0) < 1e-9, "shape 3 stays on the origin");
});

test("imported map: players spawn alive on both sides", () => {
  const A = arena(wdb);
  assert.equal(A.state.discs.length, 4);
  for (let t = 0; t < 90; t++) A.step([NOOP, NOOP, NOOP, NOOP]);
  const alive = A.state.discs.filter(Boolean);
  assert.equal(alive.length, 4, "nobody may die standing still on spawn");
  const teams = alive.map(d => d.team).sort();
  assert.deepEqual(teams, [2, 2, 3, 3], "two players per zone team");
});

test("imported map: spawn teams come from the cap-zone capTypes", () => {
  assert.deepEqual(teamsFromZones(arenaFromMap(wdb, wdb.name)), [2, 3]);
  const teams = arena(wdb).state.discs.map(d => d?.team ?? d.team);
  assert.deepEqual([...new Set(teams)].sort(), [2, 3]);
});

test("imported map: the death ball kills on contact", () => {
  const A = arena(wdb);
  const bi = ballIndex(A);
  assert.ok(bi >= 0, "DeathBall body must exist");
  const b = A.state.physics.bodies[bi];
  A.state.discs[0].x = b.p[0];
  A.state.discs[0].y = b.p[1] - 1.5;
  let died = false;
  for (let t = 0; t < 10 && !died; t++) { A.step([NOOP, NOOP, NOOP, NOOP]); died = !A.state.discs[0]; }
  assert.ok(died, "standing in the death ball must kill the disc");
});

test("imported map: each win zone kills only the opposing team", () => {
  // capType 3 is blue's zone (x = +700 map units) and capType 2 is red's (x = -700).
  const cases = [
    { ty: 3, x: (700 + 365) / 12, losers: 2, survivors: 3 },   // blue win wall
    { ty: 2, x: (-700 + 365) / 12, losers: 3, survivors: 2 },   // red win wall
  ];
  for (const c of cases) {
    const A = arena(wdb);
    const b = A.state.physics.bodies[ballIndex(A)];
    b.p = [c.x, 0]; b.lv = [0, 0]; b.av = 0;    // put the ball inside that zone
    // NB: `state.discs` keeps dead slots as holes, and Array#some/filter skip
    // holes — always count the survivors with filter(Boolean).
    let tick = -1;
    for (let t = 0; t < 60 && tick < 0; t++) {
      A.step([NOOP, NOOP, NOOP, NOOP]);
      if (A.state.discs.filter(Boolean).length < 4) tick = t;
    }
    assert.ok(tick >= 0, `zone ty=${c.ty} never fired`);
    assert.deepEqual(A.state.discDeaths.map(d => d.m), [3, 3], "goal deaths are code 3");
    assert.deepEqual(A.state.discDeaths.map(d => d.i).sort(), c.losers === 2 ? [1, 3] : [0, 2]);
    const survivors = A.state.discs.map(d => d?.team).filter(Boolean);
    assert.deepEqual([...new Set(survivors)], [c.survivors], `ty=${c.ty} must spare team ${c.survivors}`);
  }
});

test("imported map: other modes still work (classic, real volley, deathbowl)", async () => {
  const { realArena } = await import("../engine/maps/load.mjs");
  const { ARENAS } = await import("../engine/bonk.mjs");
  const maps = [
    ["classic", ARENAS.classic(), { map: null, mo: "b", bal: [], tea: false }, 2],
    ["real", realArena(), { map: null, mo: "v", bal: [], tea: true }, 2],
    ["deathbowl", ARENAS.deathbowl(), { map: null, mo: "b", bal: [], tea: false }, 2],
  ];
  for (const [name, ar, gs, n] of maps) {
    const A = new BonkArena(core, { arena: ar, n, gameSettings: gs });
    for (let t = 0; t < 60; t++) A.step(Array.from({ length: n }, () => NOOP));
    assert.equal(A.state.discs.filter(Boolean).length, n, `${name}: players must survive idle stepping`);
  }
});

after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref());
