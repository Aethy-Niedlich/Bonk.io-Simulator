# bonk.io simulation — for reinforcement learning

> Historical numerical results in this README are unverified in the current
> setup audit; they are not new measurements. Reproduce them before relying on them.

A high-fidelity bonk.io environment that runs **bonk.io's own physics engine**
(bonk's shipped `alpha2s.js` on bonk's patched Box2D build) headless, at its real
30 Hz step rate, with an OpenAI-Gym-style API for RL.

![demo](docs/demo.gif)

---

## Read this first: what "1:1" means here

An honest note, because it changes what you can trust:

**Reference build.** The engine calls bonk.io's own compatible client code, so
unit scaling, joint construction and the per-tick step contract target the same
implementation, rather than being re-derived. The owner identifies the reference
as a pre-2026 build corresponding to the live client no later than 2026-10-13;
that provenance and fidelity have not been independently verified in this audit.
Later live-client changes are unverified: the public 2026-era build has
obfuscated physics entry points. Do not assume 1:1 fidelity with today's game.

**What is not.** Bonking in real bonk.io is client-side: the rules live in
`step()`, but the **netcode** (input prediction, server reconciliation, 30 Hz
latency smoothing against other humans) does not. A single-player training env
has no peers to desync from, so that layer is out of scope. Opponents here are
scripted bots, not humans — so *bot skill is a config value*, not a fact about
the internet.

**Provenance.** The constants below were read out of the decrypted client, not
guessed. See [`docs/REFERENCE.md`](docs/REFERENCE.md) for every value and the
line of `step()` it came from. Its cited `engine/dump_step.js` is not tracked;
it must be produced locally from the same compatible client. Constants are
reported for that build and are unverified for later versions.

| Quantity | reference-build value (historical; unverified in this audit) |
|---|---|
| Step rate | 30 Hz, fixed |
| Gravity | `b2World(0, 20)` |
| Player mass | 1.0 kg at r=1 (`density = 1/π`) |
| Heavy (X) | mass up to **4.7×** — `density · (1 + 3.7·vigor/1000)` |
| Move force | `12·r²` (×0.7 while heavy) |
| Jump | `vy -= 10` gated on `|vy| < 4` + ground raycast → **2.5 m apex, 1.0 s airtime** |
| Restitution | disc fixture `.95`, friction `.001337` |
| Ring-out | `y > 500/ppm` or `>850/ppm` from stage centre → death code 4 |
| Stage | 730×500 px at `ppm` px/m (map setting, clamped 5–30) |

Measured gameplay consequences: run speed ≈ **23.8 m/s light vs 3.5 m/s heavy**,
and a heavy ram shoves a victim ~**1/4 as far** as a light ram at top speed.

---

## Quick start

```bash
# 1. build from your locally saved compatible client files
npm install
node scripts/fetch_assets.mjs --from /path/to/client-files
npm run build:web                      # engine/bundle/bonk-browser.js (~3.4 MB)

# 2. prove the engine + renderer are faithful, and that embedding works
npm test                               # smoke, engine, renderer, maps, modes, consumers
# Owner-reported prior suite: 82 leaf checks (72 Node + 10 Python), unverified here;
# the new smoke test is additional.

# 3. play it in a browser (you + bots, 30 Hz live)
node server.mjs                        # -> http://localhost:8080
node server.mjs real                   # start on the extracted real map
#    rebuild the in-browser bonk.io renderer bundle after editing engine/:
npm run build:web

# 4. render frames / a GIF with bonk's own renderer (headless)
node engine/render_frames.mjs real 60 runs/bonk_frames 4
python3 engine/pngs_to_gif.py runs/bonk_frames docs/demo_bonk.gif 15
npm run demo                           # both arenas -> docs/demo_bonk*.gif

# 5. volleyball experiment (shared policy, ball control)
./runs/train_volley.sh && python3 rl/plot.py --tag volley

# 6. train / evaluate
python3 rl/train_ppo.py --envs 32 --rollout 128 --seconds 900 --tag main
python3 rl/evaluate.py --ckpt rl/checkpoints/main.pt --episodes 64
python3 rl/plot.py --tag main
```

Requires Node 20+ and Python 3.10+ (`torch`, `numpy`; `matplotlib` for plots).

### Scope: a simulator, not an RL project

The deliverable is the **environment**. `rl/` holds reference trainers and the
checkpoints quoted below to prove the env is learnable and correctly wired — it is
not the product, and nothing in `engine/` depends on it. Bring your own learner:
`BonkEnv`/`BonkVecEnv` speak plain arrays, and `engine/bridge.mjs` is a
line-delimited JSON server for a process in any language.

What is deliberately **out of scope here**: self-play, opponent leagues, reward
design beyond the defaults, and curriculum. Opponents are scripted bots (plus an
optional frozen policy), so an agent that beats them has not been shown to beat a
human — see `docs/SIMULATOR_QUALITY.md` for why that distinction is kept explicit.

### Client build requirement

The 1:1 engine needs a pre-2026 client. The 2026-era build obfuscates `Physics`;
the harness cannot boot it. Use `--from <dir>` with locally saved
`alpha2s.js` and `Box2DModuleGJMod.js` as shown above. The third-party mirror
may not have a compatible build. Fetch rejects a client without a boot anchor
and leaves existing vendor files unchanged. bonk.io's client is proprietary:
**never commit it**, including raw files or generated wrappers. See
[troubleshooting](docs/EMBEDDING.md#troubleshooting) and the
[client build notes](docs/CLIENT-BUILD.md).

### Using it from your own bot project

The simulator is a Node process (the physics is bonk's own client, not a port),
so a bot embeds it one of three ways — full recipes in
**[docs/EMBEDDING.md](docs/EMBEDDING.md)**:

```js
// Node, same process — after `npm install` in your project with a file: dep
import { createEngine, BonkVecEnv, ACTIONS } from "bonkio-sim";
const core = await createEngine();
const env = new BonkVecEnv(core, { numEnvs: 8, numPlayers: 8, learners: 1, mode: "classic" });
```

```python
# Python — after `pip install -e .` in this repo
import bonkio_sim
env = bonkio_sim.make("f")                 # "classic" | "sp" | "ard" | "ar" | "v" | "f"
obs, info = env.reset()
obs, rew, terminated, truncated, info = env.step(0)   # gymnasium 5-tuple
```

Anything else (Rust, Go, C++, Java) speaks line-delimited JSON to
`engine/bridge.mjs`. `npm run build:lib` produces a single-file bundle in
`engine/package-lib/` if you would rather not link a checkout.

Two things worth reading before you start: **`mode=` selects a gamemode,
`arena=` does not** (passing `arena="f"` silently gives you classic — 76 obs, 7
actions), and the action table is mode-dependent (**7** for `classic`, **13**
otherwise).

---

## The environment

```python
from rl.bonkio_env import BonkEnv, ACTION_NAMES

env = BonkEnv(num_envs=16, num_players=8, learners=1,
              arena=["classic", "island", "pillars", "spinner", "deathbowl"])
obs, _ = env.reset()                 # (16, 53) float32
obs, rew, done, info = env.step([2]*16)

env.snapshot()   # player positions/velocities, heavy state, vigor, mass
env.map()        # arena geometry for custom rendering
```

* **Actions** — `Discrete(7)`: `noop, left, right, jump, jump+left, jump+right,
  heavy(X)`. Extend `ACTIONS` in `engine/env_js.mjs` for more (e.g. separate
  X-hold, down/slam, mode-specific `action2`).
* **Observations** — 53 floats: own `x, y, vx, vy, vigor, heavy, grounded, dead`
  + the 7 nearest opponents as `(Δx, Δy, vx, vy, present, last-contact)` +
  stage-centre offset, an edge-distance proxy, and time remaining. Everything is
  normalised to roughly `[-1, 1]`. Tune in `buildObs()`.
* **Reward** — `+1` per elimination credited via bonk's own contact memory,
  `−1` on death, `+3` for winning the round, tiny per-decision time cost. Optional
  shaping hooks (`approach`, `edge`) are off by default. Configurable through
  `BonkEnv(reward={...})`.
* **Episodes** — a round ends when ≤1 player is alive (or at `max_ticks`).
  `done` is true exactly once per finished episode, and the observation returned
  at that step is already post-reset.
* **Decision rate** — `frame_skip=8` holds each action for 8 physics ticks
  (~4 decisions/sec, roughly human reaction time). `frame_skip=1` gives full
  30 Hz control; `stepFast()` makes long holds cheap.
* **Arenas** — 5 built-in sumo layouts (`classic`, `island`, `pillars`,
  `spinner`, `deathbowl`) plus **`real`**: the genuine bonk.io map
  *"Volleyball"* (mid 137184) reconstructed from a recorded replay, with its real
  geometry, `ppm`, spawn points and captured zones.

  Note: Volleyball is a **team capture map**, not a deathmatch arena — its three
  goal zones (`ty` 3 and 2) score by getting the ball into them, and a completed
  zone eliminates the opposing team. It therefore runs in team mode
  automatically (`needsTeamMode()`), players are placed on the map's own goal
  teams (`teamsFromZones()`), and a round ends when one team is left.

### Throughput

See the [canonical throughput table](docs/SIMULATOR_QUALITY.md#throughput)
for configuration, units and measurement status.

---

## Volleyball: proper volleyball

You were right that volleyball has no dribbling in it. The earlier dribble task
was me bending the sport to fit a map I had mis-measured. Corrected: the court
plays real volleyball — the net divides it, the ball must not touch your own
sand, and a rally ends when it lands.

### What physics actually allows here

My earlier claim that the net makes cross-court play impossible was wrong. The
measurements that settle it:

| question | measurement |
|---|---|
| can a disc get past the net? | no — a disc stops at `x=12.6`, the net is a full-height wall |
| can a disc lift the ball? | **yes** — jumping under a head-high ball launches it to **13–14 m/s**, peak height `y≈24.6` |
| does that clear the net (top `y≈29.5`)? | **yes** — so a volley across the net is real |
| can a floor-level ball be hit? | no — it never leaves the sand, which is *why* the rally rule is "keep it up" |

So the game is exactly volleyball's real shape: you cannot cross to the other
side, you must keep the ball off your own floor, and the only way to move it is
to get under it and volley.

### The job

`--objective volley`: 1v1, one shared policy, scripted opponent that solves the
ball's ballistic landing point and runs under it. A lob serve arcs into the
receiving court (~1.5 s hang time, inside a disc's reach — a flat serve gave 0.9 s
and nothing but luck was learnable). Scoring: landing in the opponent's half pays
`+4`, landing in your own `-4`, plus small shaping for keeping the rally alive and
for hits that send the ball toward their half.

```bash
./runs/train_volley.py                                  # 12 arenas, 1v1, ~11 min CPU
python3 rl/eval_volley.py --ckpt rl/checkpoints/volley3.pt --rallies 200
python3 rl/eval_volley.py --ckpt rl/checkpoints/volley3.pt --rallies 200 --stochastic
```

**Result: 52–58% of points against the scripted bot** (200 rallies each: 52%
greedy, 54% stochastic; 58% over the first 60). Genuinely positive, and modest —
worth stating plainly rather than dressing up. Return rose from 0.9 to ~1.8 per
round; the trained policy learned to hang back near its own baseline and move
under the ball instead of wandering mid-court.

**Why it is not stronger:** the serving side in this map has no way to *strike*
the ball across the net (the net blocks the striker), so points are won and lost
mostly on serve receive. That asymmetry caps how good either side can get, and a
single sparse ±4 per rally is a thin gradient — the ten defects documented in
`runs/VOLLEY.md` were each worth more than any further tuning.

### Training map == simulator map

The bots train on **exactly** the court the simulator serves — same file, same
geometry. Verified by comparing the two load paths: shapes/fixtures are
byte-identical, and `/api/map` differs only by not carrying cap zones.

What differed was the *task*, not the map. Training stripped the cap zones (they
are player-capture traps that ended rounds in ~2 s), while the live sim left them
armed — so the sim could not play volleyball. Now both strip them, and the sim
also uses the same lob serve, the same slot→team assignment (the observation is
team-relative, so getting this wrong makes a trained bot defend the wrong half)
and the same rule that a landing ends the rally.

**The trained bot can play in the live simulator.** `rl/export_policy.py` writes
the network as a plain JSON MLP, and the server loads it:

```bash
POLICY_BOTS=1 node server.mjs                       # start with the trained bot enabled
curl "localhost:8080/api/arena?name=real&bots=1&policy=1"
```

In the browser it is a switch, not a URL: the **trained bot** button at the right
of the footer toggles it on whatever arena is loaded, turns green when the network
is driving a slot, and stays in sync with the server via `GET /api/debug`
(`policyBots`, `policyLoaded`).

Maps are not limited to the six built-in arenas: any live map dump can be
imported (`npm run import:map -- <dump>.json <name>`) and becomes a footer button,
an `/api/arena` target and a rendering target. That path is documented in
[docs/MAPS.md](docs/MAPS.md), and `tests/test_maps.mjs` proves it by importing
*"WeiRd DeAth BalL"* and checking geometry, spawns, the death ball and both win
zones.

Its observation function is a copy of the training one, checked field by field
against `buildObs()` (max |diff| = 0.000000 over all 76 inputs). `runs/volley_sim.gif`
is that bot playing, rendered with bonk's own renderer:

```bash
python3 rl/export_policy.py --ckpt rl/checkpoints/volley3.pt --out runs/volley_policy.json
node engine/render_frames.mjs real 100 runs/bonk_trained 3 runs/volley_policy.json 2
python3 engine/pngs_to_gif.py runs/bonk_trained runs/volley_sim.gif 15
```

**Artifacts:** `rl/checkpoints/volley3.pt`, `runs/volley_sim.gif` (trained bot, sim
renderer), `runs/volley.gif` (one rally, debug sketch),
`runs/learning_curves_volley3.png`, `runs/metrics_volley3.csv`,
`rl/eval_volley.py`, `rl/render_volley.mjs`. The dribble task is still available
(`--objective dribble`, checkpoint `dribble2.pt`) but it is not volleyball.

## Results

PPO baseline (`rl/train_ppo.py`): one learner vs 7 scripted bots, 5 arenas,
`frame_skip=8`, 32 arenas in parallel — 400 updates, **1.64M physics steps**,
5,856 rounds, ~23 min of wall clock on 2 cores.

| | start | final |
|---|---|---|
| Win rate, deterministic, 105 rounds | 0% (3.2 s survival) | **100%** |
| Mean survival per round | 3.2 s | 24.5 s |
| Mean episode return | −0.7 | +7.4 |
| Train win rate (last 50 rounds) | — | 57% |

Chance win rate is 12.5%. What the policy converged to is a recognisably
bonk-ish strategy: **43% jump, 32% jump+left/right, 12% heavy(X)** — stay
airborne (hard to shove off a platform while you have no ground contact), and
commit to heavy only to win the actual exchange. Reproduce with
`python3 rl/evaluate.py --ckpt rl/checkpoints/main.pt --episodes 128`.

During training, per-checkpoint eval win rate is noisy (24 rounds against
stochastic bots each), swinging between 25% and 100% even after convergence —
so read the final 105-round number, not a single midpoint. Curves:
`runs/learning_curves_main.png`; raw rows: `runs/metrics_main.csv`.

This is evidence that the environment is learnable and correctly wired, not a
claim about strong bonk play: the opponents are simple drift-and-shove scripts,
not humans.

## Layout

```
engine/
  bonk.mjs            driver: createState / BonkArena / arena authoring / measured read-outs
  env_js.mjs          vectorised env (M arenas x N slots, bots, rewards, obs, autos)
  bridge.mjs          line-delimited JSON server consumed by Python
  core/               SafeTrig (bonk's rounded trig) + headless loader
  vendor/             (git-ignored) bonk's alpha2s.js + patched Box2D, wrapped as ESM
  maps/volleyball.json  real map geometry + spawns from a recorded bonk replay
  dump_step.js        NOT tracked — reference for REFERENCE.md line citations;
                      produce locally from the same compatible client build
  render_bonk.mjs     headless bonk.io renderer (CanvasHandler on Pixi's Canvas backend)
  render_frames.mjs   renders a bot match to PNG frames
  pngs_to_gif.py      frames -> looping GIF
  dom_shim.mjs        browser surface Pixi/bonk need under Node
  browser_boot.js     browser entry: PIXI facade + bonk core + SafeTrig
  build_browser.mjs   esbuild bundler -> engine/bundle/bonk-browser.js
  bundle/             built browser bundle, NOT tracked; rebuild with npm run build:web
  maps/load.mjs       Node-only map loading (realArena)
server.mjs            30 Hz live player (SSE) with keyboard control
web/index.html        self-contained player shell (no CDN assets)
web/bonk-player.mjs   drives bonk's CanvasHandler from the SSE stream
rl/bonkio_env.py      Python env
rl/train_ppo.py       PPO trainer (writes runs/metrics_<tag>.csv)
rl/evaluate.py        checkpoint evaluation
rl/plot.py            learning-curve plot
tests/test_engine.mjs mechanic-level assertions (17)
tests/test_render.mjs bonk-renderer assertions (3) — separate file, see note there
tests/test_consumers.mjs  an *external* project npm-installs this package (Node)
                          and imports the Python one — the embedding contract
tests/test_python_pkg.py  published per-mode sizes, the 5-tuple, seeding
index.mjs              the surface a bot imports (`bonkio-sim` -> simulate + maps)
pyproject.toml         makes `pip install -e .` give you `import bonkio_sim`
rl/bonkio_sim/         that package: find_root() + the gymnasium 5-tuple wrapper
docs/REFERENCE.md     measured constants, map format, input codec, step contract,
                      and the headless-renderer field guide (10 traps + the render call)
docs/EMBEDDING.md     how another project consumes this: Node, Python, JSON bridge,
                      single-file bundle, and the failure modes for each
```

## Rendering

### The renderer is bonk's own

`engine/render_bonk.mjs` boots **bonk.io's real `CanvasHandler`** (the same class
the live game uses) headlessly on Pixi 5's Canvas backend, and `web/index.html`
loads that same code in the browser. Nothing draws the map by hand any more:
map panels, discs, shadows, skins, particles, the gradient sky and the
round/keyframe interpolation are all bonk's code paths.

```js
const boot = await bootHeadless();                    // Pixi Canvas renderer + DOM shim
const ch   = new boot.core.CanvasHandler(container, true);
ch.setPlayerArray(players);
ch.render(prevStep, currentStep, t, gameSettings, inputs, stepIndex);  // bonk's own call
boot.core.GraphicsHandler.gameRenderer.render(ch.stage);
```

How the pieces fit:

| where | what runs |
|---|---|
| `engine/render_frames.mjs` | bot match → PNG frames (headless) |
| `engine/pngs_to_gif.py` | frames → `docs/demo_bonk.gif` |
| `web/bonk-player.mjs` | live player: SSE frames → `CanvasHandler.render` at display rate |
| `engine/bundle/bonk-browser.js` | the same engine+renderer bundled for the browser |

Keeping it faithful took five things (each is a real failure mode, documented in
[`docs/REFERENCE.md`](docs/REFERENCE.md#running-bonk39s-renderer-headlessly)):

* **Boot order.** bonk grabs `PIXI.autoDetectRenderer()` at module scope, so
  PIXI, `SafeTrig` and the DOM shim must exist *before* the engine module loads.
  PIXI's ESM namespace is frozen, so the renderer is injected through a
  patchable copy of it.
* **`bro` (body render order).** `RoundGraphics` walks `physics.bro`, not
  `physics.bodies`. Authored arenas left it empty, so bonk drew the discs and no
  map at all. `ArenaBuilder.build()` now syncs it.
* **The replay fade-in.** `replayFadeIn()` covers the stage with an anime.js
  tween; anime.js never ticks headlessly, so the fader stays opaque and hides
  the arena forever. It's hidden after each render.
* **`window.devicePixelRatio` / layout.** `CanvasHandler.resizeRenderer()` sizes
  itself from `container.offsetWidth` — a `display:none` host gives a 36×36
  renderer, and a 0×0 one gives `scaleRatio = 0`.
* **`GameResources`.** Skin layers, the arrow sprite and sound names come from
  the game's resource pack; without them Pixi's `SVGResource` throws on `.trim()`.
  Blank SVGs are enough because discs are plain coloured circles here.

The live player sends only ~1.6 KB per tick (disc kinematics, live body poses,
cap zones, projectiles); the map geometry is fetched once per arena from
`/api/geometry` and reused by bonk's renderer until you switch arenas.

### What "1:1" adds on top of the physics

The renderer is bonk's, but the map it draws comes from our state, which has to
match the real client's shape. Two details decide whether a real map looks right
(both cited in [`docs/REFERENCE.md`](docs/REFERENCE.md)):

* **Shape-local transforms.** A shape is placed as
  `rotate(corner, shape.a) + shape.c`, *then* the body transform. Volleyball has
  28 offset shapes and 19 self-rotated ones; ignoring either stacks the map onto
  its body origins.
* **Live body poses.** `step()` exports the real pose of every map body each
  tick, so dynamic/kinematic bodies animate — Volleyball's bouncing `ball`,
  its `indicator` bar and a rotating `blink` platform. Drawing the static
  authoring layout freezes them.

## Live player

`node server.mjs` serves the player at `:8080` and streams frames at bonk's own
30 Hz. The browser boots bonk's `CanvasHandler` and draws every frame locally
from a compact per-tick state packet (~1.6 KB: disc kinematics, live body poses,
cap zones, projectiles), so motion is interpolated at display rate the way the
real client does it. The header pill says which renderer is live:

* **`bonk.io CanvasHandler`** — bonk's renderer (the normal path).
* **`Canvas2D fallback`** — used only if the bundle or a canvas context is
  unavailable; it's the hand-drawn renderer from earlier versions, kept so the
  demo never goes dark.

Slot 0 becomes yours as soon as you press a key (`←→` move, `↑` jump, `X` heavy);
without input it runs as an attract-mode demo against the scripted bots.

### The volleyball court in the live view

The real court is served like a real match: the ball is placed just inside the
well (the walls and net both top out at y≈20.8 m, so anything served higher is
in open sky and leaves the map), re-served deterministic-per-round, and fetched
again if a hard hit launches it out of the court. `BALL` contact is a real
physics body, so discs block and push it.

Team maps also pad spawns **within each side**. The extracted map records one
spawn per side (`x=4.7` and `x=49.2`); padding those across the full width used
to drop a team's second player on top of the net, because the engine spreads
extra spawns across the x-range of the recorded points. `padSpawns(..., mirrorX)`
now folds them back into their own half.

Switching arenas in place (`/api/arena`, footer buttons) rebuilds the live arena
without a reload; `runs/preview_volley.png` and `runs/preview_check.png` show the
two renderers' output.

### Input latency

Slot 0 is a normal player — the bot never drives it once you've touched a key
(release everything and the disc stops dead). What *does* hurt is the path from
keypress to physics, so the player is built to keep it under one tick:

| stage | what happens |
|---|---|
| keydown | `setKey()` updates a 6-bit mask and pushes it immediately (no rAF wait, OS key-repeat ignored) |
| transport | one byte over a WebSocket (`/api/in`); POST `/api/input` is the fallback |
| tick | `simTick()` drains the newest byte *before* stepping, so it lands on the next 30 Hz tick |
| draw | the client interpolates `prev→cur` with `t = min(1, dt/33ms)` — never past the newest state |

Measured on loopback (Chromium key events → server-side "applied in tick"
timestamps): **avg 29 ms, worst 50 ms**, i.e. within one 33 ms tick. The old
path (input held until the next animation frame, then a fresh POST round trip)
measured 70 ms median with 500 ms stalls whenever a request queued behind
another; that is what "clunky" was. The server exposes the live numbers on
`GET /api/debug`.

Arenas switch **without reloading** — the footer buttons call
`GET /api/arena?name=<arena>&bots=<1-7>`, which rebuilds the live arena in
place and the client re-fetches `/api/map` for the new geometry:

| arena | |
|---|---|
| `classic` | island + slopes + floating perch (default) |
| `island` | flat sumo plate, purest geometry |
| `pillars` | split plate with towers, forces edge play |
| `spinner` | rotating kinematic blade |
| `deathbowl` | deadly discs on the plate |
| `real` | the genuine *"Volleyball"* map (mid 137184) |
| `wdb` | the genuine *"WeiRd DeAth BalL"* map (dbid 80622, mode `sp`) — imported from a live dump |
| `gsp` | grapple test arena — single platform, swing with Z (mode `sp`) |
| `gard` | death arrows test arena — enclosed, arrows kill (mode `ard`) |
| `gar` | arrows test arena — open, arrows do not kill (mode `ar`) |
| `gv` | VTOL test arena — open, no platforms, fly with the jets; the outer ring kills (mode `v`) |
| `gf` | football test arena — bonk's own `FootballPhysics`, 3v3, X kicks (mode `f`) |

Every gamemode is trainable end to end:
`python3 -m rl.train_ppo --mode sp|ard|ar|v|f`. The mode registry, the test maps,
the widened action space (13 actions) and the extra observation features are in
[docs/MODES.md](docs/MODES.md); VTOL and football — which need a jet rig and a
whole separate physics implementation — are in
[docs/MODES_VF.md](docs/MODES_VF.md). What the trained policies actually do is in
[docs/TRAINED_BOTS.md](docs/TRAINED_BOTS.md).

How good is it as a *simulator* — what is bonk's own code, what is ours, what is
not modelled, and the traps that make a bot look trained when it is not — is
measured in [docs/SIMULATOR_QUALITY.md](docs/SIMULATOR_QUALITY.md).

![real map through bonk's renderer](docs/demo_bonk.gif)

*Volleyball, drawn by bonk.io's own `CanvasHandler` (headless Pixi → PNG → GIF).
`docs/demo_bonk_classic.gif` is the same pipeline on `classic`; the older
`docs/demo_real.gif` / `docs/demo.gif` are the hand-drawn renderer, kept for
comparison.*

## Extending

* **New arenas** — author in `engine/bonk.mjs` with `ArenaBuilder`
  (`rect`, `disc`, `poly`, `moving`). Shapes are in body-local coordinates;
  `ppm=12` and `y` is down-positive. Real `.leveldata` maps can be decoded by
  bonk's own `Map`/`Map2` classes if you want to import the public map pool.
* **Modes** — `gameSettings.mo` selects bonk's mode: `ar` arrows (default;
  heavy uncapped), `b` blast, `sp` spikes, `v` vtol, `ard`/`bs` variants. In
  `b`/`v`, `action` drains the vigor meter 10/tick and recharges 5/tick; in `ar`
  the same meter drives the arrow throw.
* **Self-play** — run one `BonkEnv` per policy process and swap bot inputs for
  other policies' actions (slots are already generic; only `LEARNERS` is fixed).
* **Other algorithms** — the env is a plain object; there is no framework
  dependency. Use the reward/obs hooks, or bypass `BonkEnv` and talk to
  `engine/bridge.mjs` directly (protocol documented in that file).

## Licence / attribution

bonk.io is © Chaz (chazmcgarvey). This repo contains **no** bonk.io client code.
Three things are deliberately not tracked, because each is derived from that
client, and all three are produced locally instead:

| not in the repo | how you get it |
|---|---|
| `engine/vendor/` (the client, ESM-wrapped) | `node scripts/fetch_assets.mjs --from <dir>` |
| `engine/bundle/bonk-browser.js` | `npm run build:web` |
| `engine/dump_step.js` (the dumped `step()`, cited by `docs/` as `dump_step.js:NNN`) | extracted once by hand with a JS beautifier/deobfuscator on the `step()` from `engine/vendor/raw/alpha2s.js`; no script ships for it, and none of the code needs it — the line refs in `docs/` are pointers for a reader, not inputs |

The physics is used only to run bonk.io's published behaviour for research.
Simulation scaffolding, RL env, trainer, tests and docs are original. The
headless-extraction technique and the `SafeTrig` rounding are derived from the
`Bonkverse/ReplayRenderer` project.
