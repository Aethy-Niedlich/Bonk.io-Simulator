# Embedding the simulator in a bot project

How to use this simulator from a separate codebase. Three recipes, in the order
most people want them:

| you are writing | use | section |
|---|---|---|
| a bot in **Node/JS** — in the same process | `import ... from "bonkio-sim"` | [1](#1-nodejs-bot-in-process) |
| a bot in **Python** — the usual case | `pip install -e .`, then `import bonkio_sim` | [2](#2-python-bot-the-common-case) |
| a bot in **anything else** (Rust, Go, C++, Java…) | spawn the JSON bridge, one line per message | [3](#3-any-other-language-the-json-bridge) |
| wants a **single build artifact** | `npm run build:lib` → `engine/package-lib/` | [4](#4-a-single-bundle-instead-of-a-checkout) |

Two facts to know before any of it:

**The physics is bonk.io's own client code.** It runs headless in Node — the real
`Physics`/`Map` classes, not a re-implementation. So the simulator *is* a Node
process, no matter what language your bot is written in. That is why the Python
route spawns a child process and the "other languages" route is a pipe.

**The client files are not redistributable.** `engine/vendor/bonk-core.mjs` and
`engine/vendor/box2d.esm.js` are git-ignored and never published. Every consumer
therefore points at a **prepared checkout** — a clone of this repo where

```bash
npm install
npm run fetch          # builds engine/vendor/ from bonk.io's client files
node tests/test_engine.mjs   # ~1 s, prints "# pass 17"
```

has been run once. If `npm run fetch` cannot reach the mirror, see
[troubleshooting](#troubleshooting). The in-repo test suite
(`tests/test_consumers.mjs`) exercises exactly the two paths below, so if it is
green, embedding works.

---

## 1. Node/JS bot (in-process)

The package has an `exports` map, so a bot project never reaches into `engine/`:

```json
// my-bot/package.json
{ "name": "my-bot", "type": "module",
  "dependencies": { "bonkio-sim": "file:../bonkio-sim" } }
```

```bash
cd my-bot && npm install          # symlinks the checkout (or packs it, see §4)
```

```js
// my-bot/bot.mjs
import { createEngine, BonkVecEnv, ACTIONS } from "bonkio-sim";

const core = await createEngine();          // ~1 s, ONCE per process
const env = new BonkVecEnv(core, {
  numEnvs: 8,        // eight arenas in parallel
  numPlayers: 8,
  learners: 1,       // slot 0 is mine; the other seven are scripted bots
  mode: "classic",   // "classic" | "sp" | "ard" | "ar" | "v" | "f"
  frameSkip: 8,      // one decision = 8 physics ticks (~4 decisions/second)
});

let obs = env.reset();                      // obs: Float32Array[] — one row per env
for (let step = 0; step < 1000; step++) {
  const action = ACTIONS.length - 1;        // …your policy goes here
  const { obs, reward, done, info } = env.step(
    Array.from({ length: 8 }, () => action) // one action per arena
  );
  // change the world here: `info` carries tick/alive/winner/goals/deaths
}
```

Things that bite:

* **`createEngine()` is per-process and expensive.** Boot it once and pass `core`
  into every env. Two engines in one process work but double the memory.
* **`env.reset()` returns a bare array of observations** (`obs[0].length === 76`
  for classic), not `{obs}`.
* **`env.step(actions)` takes one action per *arena*** and returns
  `{ obs, reward, done, info }`.
* **The action table is mode-dependent**: 7 actions for `classic`, 13 for every
  other mode (`actionsFor(mode)` / `nActionsFor(mode)`).
* **The renderer keeps the process alive.** If you call `bootHeadless()` from
  `bonkio-sim/render`, the animation loop holds the event loop open — call
  `process.exit(0)` when a script is done, or your "one-shot" bot will hang.

Other exports: `modes()`, `MODES`, `obsDim`, `actionToInput`, and the map helpers
`realArena()`, `wdbArena()`, `arenaFromFile(path)`.

## 2. Python bot (the common case)

```bash
cd bonkio-sim
npm install && npm run fetch      # once
pip install -e .                  # installs the `bonkio_sim` package
```

```python
import bonkio_sim

env = bonkio_sim.make("classic")            # single arena, gymnasium 5-tuple
obs, info = env.reset()                     # obs.shape == (76,)
obs, rew, terminated, truncated, info = env.step(0)
env.close()
```

`make()` also builds the vectorised env used for training:

```python
env = bonkio_sim.make(num_envs=16, num_players=8, learners=1, mode="classic")
obs, info = env.reset()                     # (16, 76)
o, r, d, infos = env.step([0] * 16)         # <- 4-tuple: the raw client, unchanged
```

Pick **one** level and stay there. The 4-tuple (`BonkEnv`) is the original
training API and is what `rl/train_ppo.py` uses; the 5-tuple (`BonkGymEnv`, from
`make()` with one arena) is the gymnasium-compatible wrapper for a bot that plugs
into someone else's training code.

**The knob that matters: `mode=`, not `arena=`.** `mode="f"` gives football
(86 obs, 13 actions). `arena="f"` silently gives you *classic* — 76 obs, 7
actions, no error — because `arena=` only selects a map *inside* a mode. If your
observation width or action count looks wrong, that is almost certainly why.

| `mode` | what it is | obs | actions |
|---|---|---|---|
| `classic` | the 1v1 box | 76 | 7 |
| `sp` | grapple / death-ball | 84 | 13 |
| `ard` | death arrows | 90 | 13 |
| `ar` | arrows | 90 | 13 |
| `v` | VTOL (thrust + rotation) | 80 | 13 |
| `f` | football | 86 | 13 |

`bonkio_sim.MODES` holds these numbers and `tests/test_python_pkg.py` asserts
them against live envs, so they cannot rot silently.

**Gymnasium.** `pip install "bonkio-sim[gymnasium]"` makes `BonkGymEnv` a real
`gymnasium.Env` with real `spaces.Box`/`Discrete`, so wrappers type-check and
`gymnasium.wrappers.*` work. Without gymnasium you get minimal stand-ins with the
same `.shape`/`.n`/`.sample()` surface, and no dependency.

One honest limitation: `gymnasium.utils.env_checker.check_env()` passes every
check **except** step determinism, because `_resetEnv` deliberately varies the
physics seed per round (`e * 7919 + rounds * 104729`). Rebuilding the env from
`reset(seed=...)` gives you a fresh, genuinely different round — not a replay of
the first one. Treat episodes as i.i.d. samples, not as a reproducible script.

**Where the checkout lives.** The package finds it via `BONKIO_SIM_ROOT`, then
the directory it was installed from, then `$BONKIO_SIM_HOME`, then `./`,
`./bonkio-sim`, `~/bonkio-sim`. `bonkio_sim.find_root()` prints the answer; set
`BONKIO_SIM_ROOT` if you installed the wheel from somewhere unrelated.

Also useful: `env.snapshot()` (positions, ball, dead flags — a JSON dict) and
`env.map()` (the arena). There is **no pixel renderer in Python**; for video use
`engine/render_frames.mjs` in Node (see `docs/REFERENCE.md`).

## 3. Any other language (the JSON bridge)

The Python package is a thin client; you can write your own in any language.
`engine/bridge.mjs` speaks **line-delimited JSON over stdin/stdout**, one request
per line, one response per line:

| request | response |
|---|---|
| `{"id":1,"cmd":"ping"}` | `{"id":1,"ok":true}` |
| `{"id":2,"cmd":"make","cfg":{...}}` | `{"id":2,"ok":true,"dim":86,"nact":13,"mode":"f","M":1,"learners":1}` |
| `{"id":3,"cmd":"reset"}` | `{"id":3,"ok":true,"obs":[[…]],"dim":86}` |
| `{"id":4,"cmd":"step","a":[[0]],"ff":8}` | `{"id":4,"ok":true,"obs":[[…]],"reward":[[…]],"done":[[…]],"info":[…]}` |
| `{"id":5,"cmd":"snapshot"}` / `"map"` | heavy state / arena |
| `{"id":6,"cmd":"teams"}` | team ids per player |

```bash
node engine/bridge.mjs          # then pump JSON lines on stdin
```

Before any request, the bridge writes **one unsolicited line**:
`{"id":0,"ok":true,"ready":true,"dim":76,"nact":7}`. Read and discard it (or use
it as the startup handshake) — a client that assumes the first line answers its
first request will be off by one forever. Request ids are echoed back, so you can
also match on them.

`a` is `numEnvs × learners` action indices; `ff` is `frameSkip`. The hello's
`dim`/`nact` are the **module defaults**; the env's real sizes come back from
`make` — **size your policy head from that**, not from a constant (that mistake
made a grapple env report 76/7 and then reshape-fail). `obs` rows are plain
arrays of floats. `rl/bonkio_env.py` is a complete reference client (~200 lines):
port that shape.

## 4. A single bundle instead of a checkout

If you do not want a symlink to a working tree:

* **npm tarball.** `npm pack` in this repo produces `bonkio-sim-1.0.0.tgz`
  (~1.7 MB, 46 files): `index.mjs`, the `engine/*.mjs` sources, maps, `docs/`,
  `scripts/`, and the Python package. The vendored client files are **excluded**
  (`package.json` "files" negations + `.npmignore`) — a tarball that shipped them
  would be redistributing bonk.io's client, which this project does not do.
  `tests/test_consumers.mjs` fails if that ever regresses. The consequence for
  the consumer: run `npm install && npm run fetch` once inside the installed
  package.
* **`npm run build:lib`** writes a tree-shaken ESM bundle + `.d.ts` into
  `engine/package-lib/` for consumers who only need `createEngine` + `BonkVecEnv`.
  Same caveat: the client files stay external.

---

## Troubleshooting

**`npm run fetch` cannot download the client.** The mirror is a third-party
GitHub copy of bonk.io's public JS and may vanish. If you have the files already
(`alpha2s.js` and `Box2DModuleGJMod.js`, e.g. saved from the browser), build from
them:

```bash
npm run fetch -- --from /path/to/dir-with-those-files
```

**`npm run fetch` refuses to overwrite `bonk-core.mjs`.** That is the guard
working: the copy it downloaded had no boot anchor (a 2026-style obfuscated
build), which compiles but never returns from the factory, so the engine would
silently stop working. It kept your working engine, backed it up to
`engine/vendor/bonk-core.mjs.bak` and wrote the unusable download to
`engine/vendor/bonk-core.2026.mjs`. Do not pass `--force` unless you have a
pre-2026 `alpha2s.js`.

**`core is missing FootballPhysics`.** The vendored build predates football.
Either re-fetch from a source that has it, or add `FootballPhysics` and
`FootballCanvasHandler` to the `return {…}` at the end of
`engine/vendor/bonk-core.mjs`.

**`RuntimeError: could not find a vendored bonkio-sim checkout`.** `BONKIO_SIM_ROOT`
does not point at a directory containing `engine/bridge.mjs` **and**
`engine/vendor/bonk-core.mjs`. Run `npm install && npm run fetch` there.

**The Python step returns 4 values, not 5.** You are on `BonkEnv` (the raw client).
Use `bonkio_sim.make()` with one arena, or unpack `(obs, rew, done, infos)`.

**A "one-shot" Node script never exits.** The renderer's animation loop keeps the
event loop alive. `process.exit(0)` at the end.
