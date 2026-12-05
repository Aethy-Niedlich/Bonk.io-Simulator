// The importer's joint transform must be *identical* to the client's, for every
// joint type bonk uses. Hand-transcribing it produced four silent errors
// (radians divided by ppm, forces not scaled by ppm^2, revolute limits not
// negated/swapped, prismatic motor units missing ppm^3*17280), each of which
// makes a moving/spinning platform silently never move. The importer now
// delegates to `Physics.createNewState`, and this test pins that it keeps doing
// so by comparing against the client directly for lpj / lsj / rv / p / d.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine } from "../engine/bonk.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";

const core = await createEngine();

const body = (type, p, a = 0) => ({ p, a, av: 0, lv: [0, 0], cf: { x: 0, y: 0, ct: 0 }, fx: [0],
  s: { type, n: "b", fric: 0.5, re: 0, de: 1, ld: 0, ad: 0, fr: false, bu: false, f_c: 0, f_p: true } });
const shape = { type: "bx", w: 80, h: 16, c: [100, 100], a: 0, sk: null };
const fixture = { sh: 0, fr: null, fp: null, re: null, de: null, f: 0, d: false, np: false, ng: false, ig: false };

const cases = {
  lpj: [{ type: "lpj", d: { cc: false, bf: 100, dl: true }, ba: 0, bb: -1, pax: 0, pay: 0, pa: Math.PI / 2, pf: 900, plen: 60, pms: 120 }],
  lsj: [{ type: "lsj", d: { cc: false, bf: 0, dl: true }, ba: 0, bb: -1, sax: 0, say: 0, sf: 800, slen: 40 }],
  rv:  [{ type: "rv", d: { cc: false, bf: 0, la: -0.5, ua: 0.9, ms: 3, mmf: 500 }, ba: 0, bb: 1, aa: [10, 20], ab: [30, 40] }],
  p:   [{ type: "p", d: { cc: false, bf: 0, ut: 50, lt: -50, ms: 5, mmf: 400 }, ba: 0, bb: 1, aa: [10, 20], ab: [30, 40], axa: [1, 0.5] }],
  d:   [{ type: "d", d: { cc: false, bf: 0, dl: true, l: 30 }, ba: 0, bb: 1, aa: [10, 20], ab: [30, 40] }],
};

const ppm = 10;
const editorMap = (joints) => ({
  ppm,
  shapes: [shape], fixtures: [fixture],
  bodies: [body("d", [0, 0]), body("d", [200, 100])],
  joints, bro: [0, 1], ss: [],
});

test("importer joints match the client exactly, for every joint type", () => {
 for (const [kind, joints] of Object.entries(cases)) {
  // ---- client truth ----
  const map = {
    physics: editorMap(joints),
    spawns: [{ x: 0, y: 300, r: false }], capZones: [], discs: [], ms: { gd: 20 }, seed: 1,
  };
  let client = null, cErr = null;
  try {
    const st = core.Physics.createNewState([{ id: 0, team: 0 }], JSON.parse(JSON.stringify(map)), 1, false, null,
      { mo: "b", bal: [], tea: false });
    client = st.physics.joints[0];
  } catch (e) { cErr = String(e); }

  // ---- importer ----
  const dump = { m: { n: `probe ${kind}`, mo: "b" }, s: { gd: 20 }, physics: editorMap(joints),
                 spawns: [{ x: 0, y: 300, r: false }], capZones: [] };
  writeFileSync("/tmp/dj.json", JSON.stringify(dump));
  execFileSync("node", ["engine/maps/import_map.mjs", "/tmp/dj.json", "dj_probe"], { stdio: "pipe" });
  const imported = JSON.parse(readFileSync("engine/maps/dj_probe.json", "utf8")).physics.joints[0];
  unlinkSync("engine/maps/dj_probe.json");

  assert.equal(cErr, null, `${kind}: the client rejected the probe map: ${cErr}`);
  const keys = [...new Set([...Object.keys(client), ...Object.keys(imported)])].filter(k => k !== "type");
  const bad = keys.filter(k => JSON.stringify(client[k]) !== JSON.stringify(imported[k]));
  assert.deepEqual(bad, [], `${kind}: importer disagrees with the client on ` +
    bad.map(k => `${k} (client=${JSON.stringify(client[k])}, imported=${JSON.stringify(imported[k])})`).join(", "));
}
});
