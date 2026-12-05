// Convert a bonk.io map as exported from a live game (the `/api/map`-style dump
// with `physics`, `spawns`, `capZones`, `m`) into the normalised arena file the
// simulator loads from engine/maps/*.json.
//
//   node engine/maps/import_map.mjs <input.json> [outname]
//
// The live dump is NOT the same shape as engine/maps/volleyball.json:
//   live dump                     -> arena file
//   physics.{shapes,fixtures,...} -> physics.{shapes,fixtures,bodies,...}
//   spawns[] (world units, px)    -> discs[] (one per spawn, with team)
//   capZones[] {ty,l,i}           -> capZones[] (progress fields zeroed)
//   m.mo / m.n / m.a              -> meta (mode, title, author)
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const [, , inPath, outName] = process.argv;
if (!inPath) {
  console.error("usage: node engine/maps/import_map.mjs <live-map.json> [out-name]");
  process.exit(1);
}

const raw = JSON.parse(readFileSync(inPath, "utf8"));
const ph = raw.physics;
if (!ph) { console.error("no `physics` block — is this a live map dump?"); process.exit(1); }

// ── units ───────────────────────────────────────────────────────────────────
// This is *verbatim* the live client's map-load transform, taken from
// `Physics.createNewState` in bonk-core.mjs:2681-2745 — the function every real
// bonk.io match goes through, so there is nothing to guess:
//
//   bodies :  p  = (p + [730/2, 500/2]) / ppm          (corner origin)
//             cf = cf / 30                            (a per-*tick* velocity
//                                                      delta, 30 Hz ticks)
//             if the body is static ("s"), cf = 0 and lv = 0
//   shapes :  c, w, h, r  = / ppm                       (no offset)
//             po/ch: v = (/ppm) * s, rotated by `a`, then + c
//   joints :  anchor points = / ppm                     (no offset)
//   spawns :  (x + 730/2) / ppm, (y + 500/2) / ppm
//
// Note the asymmetry: *bodies and spawns* are corner-origin, *shape centres* are
// not. That looks wrong but is exactly what bonk does, and it is consistent with
// its renderer, which draws `world x ppm` onto a 730x500 canvas: a map's shapes
// therefore occupy canvas 0..730 while its bodies sit at canvas = spawn pixels.
// Getting this backwards (importing everything centre-origin, or "fixing" shapes
// by adding the offset) is the classic way to break an imported map.
// A dynamic body whose authored constant force is enormous is a moving platform
// the dump cannot reproduce faithfully: `cf` is added to the body's velocity
// every single 30 Hz tick (dump_step.js:546), so -99999/tick is about -3e6 map
// units/s^2. WeiRd DeAth BalL's `Base` body is exactly that, and left dynamic it
// drops out of the world within 5 ticks — with *no* players on it — taking the
// whole floor with it and killing everyone on spawn. The original map blob it
// was authored from is compressed out of the dump, so the intended motion can't
// be recovered from the export; the body is pinned static instead and the
// deviation is written into the arena file for the record.
const BIG_FORCE = 60;      // |cf| per tick (velocity units) that can only be a bug
const deviations = [];

const ppm = ph.ppm ?? 12;
const CX = 730 / 2, CY = 500 / 2;
const TICK_HZ = 30;
const wbx = (x) => (x + CX) / ppm;      // body / spawn x
const wby = (y) => (y + CY) / ppm;
const scl = (v) => v / ppm;             // shape coords, lengths, joint anchors

function scaleShape(sh) {
  if (!sh) return sh;
  const out = { ...sh };
  if (sh.c) out.c = [scl(sh.c[0]), scl(sh.c[1])];
  if (sh.type === "bx") { out.w = scl(sh.w); out.h = scl(sh.h); }
  if (sh.type === "ci") out.r = scl(sh.r);
  if ((sh.type === "po" || sh.type === "ch") && sh.v) {
    const k = (sh.s ?? 1) / ppm;
    out.v = sh.v.map(v => [v[0] * k, v[1] * k]);
  }
  return out;
}
function scaleBody(b) {
  if (!b) return b;
  const out = { ...b, p: [wbx(b.p[0]), wby(b.p[1])] };
  if (b.lv) out.lv = [scl(b.lv[0]), scl(b.lv[1])];
  if (b.cf) out.cf = { ...b.cf, x: b.cf.x / TICK_HZ, y: b.cf.y / TICK_HZ,
                       ct: (b.cf.ct ?? 0) / TICK_HZ };
  if (b.s?.type === "d" && b.cf && Math.hypot(b.cf.x ?? 0, b.cf.y ?? 0) > BIG_FORCE) {
    out.s = { ...b.s, type: "s" };
    out.cf = { ...(b.cf ?? {}), x: 0, y: 0, ct: 0 };
    out.lv = [0, 0]; out.av = 0;
    deviations.push({
      body: b.s?.n ?? "(unnamed)", index: null,
      from: "dynamic", to: "static", reason: "authored constant force is a saturating ~1e5/tick value",
      cf: [b.cf.x, b.cf.y],
    });
    return out;
  }
  // Static bodies never move, so the client clears their force outright.
  if (b.s?.type === "s") {
    out.cf = { ...(out.cf ?? {}), x: 0, y: 0, ct: 0 };
    out.lv = [0, 0]; out.av = 0;
  }
  return out;
}
// ── joints: taken from the client, not re-derived ───────────────────────────
// Joints were the last hand-transcribed part of this transform, and a
// differential test against the client found four silent errors in it: `pa` is an
// ANGLE (it was being divided by ppm, turning a 90-degree arm into 7.5 degrees),
// `pf`/`sf` are forces (ppm^2) while `pms`/`plen`/`slen` are velocities (ppm), the
// revolute limits are negated and swapped with a derived anchor, and prismatic
// motors are scaled by ppm^3 * 17280 / ppm * 12. Every one of those makes a
// moving platform silently not move.
//
// So instead of transcribing all of it, this asks `Physics.createNewState` — the
// exact function every real bonk.io match goes through — to do it. `engine/`
// already owns that code, so the importer is correct by construction rather than
// by care, and new joint types are picked up for free.
async function clientJoints(editorMap, gameSettings) {
  const { createEngine } = await import("../bonk.mjs");
  const core = await createEngine();
  const probe = {
    physics: JSON.parse(JSON.stringify(editorMap)),
    spawns: [{ x: 0, y: 0, r: false }],
    capZones: [], discs: [], ms: editorMap.ms ?? { gd: 20 }, seed: 1,
  };
  const st = core.Physics.createNewState(
    [{ id: 0, team: 0 }], probe, 1, false, null, gameSettings);
  return st.physics.joints;
}

// Live spawns are in world units and already carry the side (r = red team).
// Sort so the array reads blue-first, mirroring how the engine assigns slots.
const spawns = (raw.spawns ?? []).filter(s => s && !s.ye);   // drop "die here" spawns
const zoneTeams = [...new Set((raw.capZones ?? []).map(z => z.ty).filter(t => t != null))];
const teamOf = (sp, i) => {
  if (zoneTeams.length === 2) return sp.r ? zoneTeams[1] : zoneTeams[0];
  return sp.r ? 1 : 0;
};

const bodies = ph.bodies.map(scaleBody);

// The client must see the map in its own EDITOR units (the dump), not our
// converted world units — handing it converted data applies the transform twice
// (a body at 36.5 came back at 40.15). The one change it does need is the same
// saturating-force pinning the bodies below get, so joint anchors agree.
const rawEditorBodies = ph.bodies.map(b => {
  if (b && b.s?.type === "d" && b.cf && Math.hypot(b.cf.x ?? 0, b.cf.y ?? 0) > BIG_FORCE) {
    return { ...b, s: { ...b.s, type: "s" } };
  }
  return b;
});
const joints = await clientJoints({
  ppm, shapes: ph.shapes, fixtures: ph.fixtures, bodies: rawEditorBodies,
  joints: ph.joints ?? [], bro: ph.bro ?? [], ss: ph.ss ?? [],
}, { mo: raw.m?.mo ?? "b", bal: [], tea: false });

const arena = {
  name: raw.m?.n?.trim() || basename(inPath, ".json"),   // the map's real name
  slug: outName ?? null,                                // <- file name on disk
  author: raw.m?.a ?? "",
  mid: raw.m?.dbid ?? 0,
  mm: raw.m ?? null,                                   // map metadata (mode lives here)
  ms: raw.s ?? {},                                     // game settings: gd (gravity), re, nc…
  capZones: (raw.capZones ?? []).map(z => ({ ...z, p: 0, o: -1, ot: -1, f: -1 })),
  physics: {
    shapes: ph.shapes.map(scaleShape), fixtures: ph.fixtures,
    bodies,
    joints,
    bro: ph.bro ?? [], ss: ph.ss ?? [], ppm,
  },
  discs: spawns.map((sp, i) => ({
    x: wbx(sp.x), y: wby(sp.y), xv: 0, yv: 0, a: 0, av: 0, a1a: 1000,
    team: teamOf(sp, i), a1: false, a2: false, ni: false, name: sp.n ?? "",
  })),
  scores: [0, 0, 0, 0],
  deviations,                       // every deliberate departure from the dump
};

const slug = (outName ?? arena.name).toLowerCase().replace(/[^a-z0-9]+/g, "_");
arena.slug = slug;
const out = join(HERE, `${slug}.json`);
writeFileSync(out, JSON.stringify(arena, null, 1));
console.log(`imported "${arena.name}" (mode ${raw.m?.mo ?? "?"}, dbid ${raw.m?.dbid ?? "?"})`);
if (deviations.length) for (const d of deviations) console.log(`  ! body "${d.body}" pinned static (${d.reason})`);
console.log(`  ${ph.shapes.length} shapes, ${ph.fixtures.length} fixtures, ${ph.bodies.length} bodies, ${arena.discs.length} spawns, ${arena.capZones.length} cap zones`);
console.log(`  -> ${out}`);
