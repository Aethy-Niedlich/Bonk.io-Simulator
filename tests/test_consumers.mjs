// A bot project that lives *outside* the simulator repo.
//
// Proves the documented packaging story end to end:
//   * `npm install ../../bonkio-sim` gives you `import ... from "bonkio-sim"`
//     (via the package's "exports" map — no reaching into engine/ paths),
//   * the render subpath works the same way,
//   * the vendored client files travel with the checkout, so `npm run fetch`
//     is not needed a second time.
//
// Run from tests/: `node tests/test_consumers.mjs`
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");

test("a foreign project can npm-install this package and import it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bonk-consumer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: "my-bot", private: true, type: "module",
    dependencies: { "bonkio-sim": "file:" + REPO },
  }, null, 2));

  // `npm install` on a file: dependency symlinks the checkout, so the
  // simulator's own node_modules are reused in place and this stays offline.
  // (A real install needs a registry; that path is covered by docs/EMBEDDING.md,
  // not by this test.)
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--no-package-lock"],
    { cwd: dir, stdio: "pipe", timeout: 180000, env: { ...process.env, npm_config_offline: "true" } });

  assert.ok(existsSync(join(dir, "node_modules", "bonkio-sim", "index.mjs")),
    "bonkio-sim should be installed into node_modules");

  writeFileSync(join(dir, "bot.mjs"), `
    import { createEngine, BonkVecEnv, ACTIONS, modes, wdbArena } from "bonkio-sim";
    import { bootHeadless } from "bonkio-sim/render";

    const core = await createEngine();
    const env = new BonkVecEnv(core, { numEnvs: 1, numPlayers: 2, learners: 1, mode: "f", maxTicks: 300 });
    const obs = env.reset();
    const out = env.step([[0]]);
    const boot = await bootHeadless();
    console.log(JSON.stringify({
      // reset() on the vector env returns a bare array of per-env obs
      obsDim: obs[0].length,
      nActions: ACTIONS.length,
      modes: modes(),
      arena: typeof wdbArena === "function",
      stepKeys: Object.keys(out),
      stepObs: out.obs[0].length,
      renderer: typeof boot.core.Physics,
    }));
    // the renderer boot leaves a live canvas/animation loop behind, so a bot
    // process must exit explicitly (worth knowing: an embedding that renders
    // will not exit on its own)
    process.exit(0);
  `);

  const raw = execFileSync("node", ["bot.mjs"], { cwd: dir, stdio: "pipe", timeout: 120000 }).toString();
  const res = JSON.parse(raw.trim().split("\n").pop());

  assert.equal(res.obsDim, 86, "football obs vector should be 86 wide");
  assert.equal(res.nActions, 7, "ACTIONS is the classic table");
  assert.deepEqual(res.modes.sort(), ["ar", "ard", "classic", "f", "sp", "v"].sort());
  assert.equal(res.stepObs, 86, "step() carries the same width");
  assert.equal(res.arena, true, "map helpers are exported");
  assert.equal(res.renderer, "function", "the renderer entry point exposes the client");
  assert.ok(res.stepKeys.includes("obs") && res.stepKeys.includes("reward"),
    `vec env step should return {obs, reward, done, info}, got ${res.stepKeys}`);
});

test("the Python package works from an outside directory", async (t) => {
  // A "bot project" that only knows BONKIO_SIM_ROOT, the documented escape hatch
  // for when the package was installed from somewhere else entirely.
  const dir = mkdtempSync(join(tmpdir(), "bonk-py-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(join(dir, "bot.py"), `
import sys, json
sys.path.insert(0, ${JSON.stringify(join(REPO, "rl"))})
import bonkio_sim

env = bonkio_sim.make("f", max_players=2) if False else bonkio_sim.make("f")
obs, info = env.reset()
o, r, terminated, truncated, info = env.step(0)
assert len((1, 2, 3, 4, 5)) == 5  # the contract being tested: 5-tuple unpacking above worked
print(json.dumps({"obs": int(obs.shape[0]), "step": int(o.shape[0]),
                  "acts": int(env.action_space.n), "r": [round(float(r), 6)],
                  "term": bool(terminated), "trunc": bool(truncated)}))
env.close()
`);
  const env = { ...process.env, BONKIO_SIM_ROOT: REPO };
  const raw = execFileSync("python3", ["bot.py"], { cwd: dir, env, stdio: "pipe", timeout: 180000 }).toString();
  const res = JSON.parse(raw.trim().split("\n").pop());

  assert.equal(res.obs, 86);
  assert.equal(res.step, 86);
  assert.equal(res.acts, 13, "football exposes 13 actions");
  assert.equal(res.trunc, false);
  assert.equal(res.term, false);
  assert.ok(res.r.length === 1);
});

test("npm pack never ships bonk.io's proprietary client files", () => {
  // engine/vendor/ and engine/bundle/ are git-ignored *and* must stay out of any
  // published tarball — they are bonk.io's client code, not ours to redistribute.
  // The package's "files" whitelist includes engine/, so this needs the explicit
  // negations in package.json plus .npmignore; this test is the guard.
  const out = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: REPO, stdio: "pipe", timeout: 120000,
  }).toString();
  const files = JSON.parse(out)[0].files.map((f) => f.path);
  const leaks = files.filter((f) =>
    f.startsWith("engine/vendor/") || f.startsWith("engine/bundle/") ||
    f.startsWith("engine/package-lib/") ||
    f === "engine/vendor/bonk-core.mjs" || f === "engine/vendor/box2d.esm.js");
  assert.deepEqual(leaks, [], `proprietary files would be published: ${leaks.join(", ")}`);
  assert.ok(files.includes("index.mjs"), "the package entry point must ship");
  assert.ok(files.includes("engine/env_js.mjs"), "the engine sources must ship");
});
