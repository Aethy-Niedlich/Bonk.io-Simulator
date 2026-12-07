# Is this a good simulator to train bots on?

The historical results below are unverified in the current setup audit. A
compatible client is needed to reproduce them; see the throughput status below.

## What is genuinely faithful

| layer | who wrote it | evidence |
|---|---|---|
| physics (gravity, impulses, joints, box collisions, momentum) | **bonk.io's own `Physics`**, vendored | `test_engine`: gravity is 20, a 10 m/s jump peaks at ~2.5 m, heavy ramming moves a victim measurably further, mass model 1×–4.7× |
| football physics | **bonk.io's own `FootballPhysics`** (a separate Box2D world, as in the real game) | `test_modes_vf` 7: the mode provably runs `FootballPhysics`, not the arcade one |
| rendering | **bonk.io's own `CanvasHandler` / `FootballCanvasHandler`** | `test_render`; the mode GIFs in `runs/` are drawn by bonk's renderer |
| real maps | imported live maps (`volleyball.json`, `weird_death_ball.json`) with their own cap zones, spawn points and death balls | `test_maps` 1–6 |
| mode mechanics | arrows draw/fire on release, grapples are real distance joints, VTOL flies on the engine's jet impulses | `test_modes` 5–9, `test_modes_vf` 4–5 |

This is not a reimplementation. The physics core is 29 450 lines of bonk's own
code; our layer is ~2 300 lines of arena authoring, observation building, reward
shaping and transport.

**Determinism holds.** Same seed + same action sequence reproduces bit-identical
trajectories (checked over 400 ticks in classic, VTOL, football and death arrows;
`test_engine` 1 asserts the same). That is the property that makes runs
comparable and bugs bisectable, and it is not free — it is why the engine is
driven through a single synchronous tick function.

## Throughput

No throughput measurement is available from the current audit: a compatible
client was not available. The previous rates lacked enough provenance to compare.

| machine | Node | arena | envs | players per arena | frame_skip | physics ticks/s | decisions/s |
|---|---|---|---|---|---|---|---|
| Intel Xeon Processor @ 2.60GHz, 2 available CPUs (audit host) | v22.22.3 | classic (planned) | 8 | 8 | 8 | pending | pending |

Host details checked with `lscpu` and `node --version`; the benchmark below has
not been run with a compatible client. One physics tick is one call to the
classic arena physics step; one decision is one supplied action per environment,
not a policy inference. The old README table used physics steps/s; the old quality
table used env-steps/s, and neither specified frame_skip, so they cannot be
compared. Use this command after preparing a compatible client; record its output
and machine details with the result:

```bash
lscpu | grep -E '^CPU\(s\)|^Model name:'
node --version
node --input-type=module <<'NODE'
import { createEngine } from './engine/bonk.mjs';
import { BonkVecEnv } from './engine/env_js.mjs';
const envs = 8, players = 8, frameSkip = 8, decisions = 300;
const core = await createEngine();
const env = new BonkVecEnv(core, { numEnvs: envs, numPlayers: players, learners: 1, arena: 'classic' });
env.reset();
let ticks = 0;
for (const { A } of env.envs) {
  const step = A.physics.step;
  A.physics.step = function (...args) { ticks++; return step.apply(this, args); };
}
const actions = Array.from({ length: envs }, () => [0]);
for (let i = 0; i < 30; i++) env.stepFast(actions, frameSkip); // warm-up
ticks = 0;
const start = performance.now();
for (let i = 0; i < decisions; i++) env.stepFast(actions, frameSkip);
const seconds = (performance.now() - start) / 1000;
console.log({ envs, players, frameSkip, physicsTicks: ticks,
  physicsTicksPerSecond: ticks / seconds, decisionsPerSecond: decisions * envs / seconds });
process.exit(0);
NODE
```

The tick counter counts actual physics calls; decisions/s counts actions supplied
to all environments. No policy-forward-pass cost is included.

## The two real limits

### 1. The observation is ours, and it decides what the bot can learn

76 base features (self pose/velocity, nearest opponents, stage-relative geometry,
time left) plus per-mode blocks (rotation, grapple, arrows, ball). Two findings
from this project matter more than any benchmark:

* **Anything the mechanics care about must be in the observation.** A VTOL policy
  scored 100 % win rate while pressing a jet on 0 % of ticks until `vt`/`av` were
  added to the snapshot — the reward was there, the *signal to act on* was not.
* **A missing feature is invisible in win rate.** A football policy stalled 24
  units from the ball with 0 contact ticks and looked "fine" (episodes ended
  normally, no crashes). Only a mechanic counter (`eval_mode.py`: contacts,
  distance-to-ball, thrust %, arrows/episode, rope %) exposed it.

Practical consequence: for your own bots, write the mechanic counter **before**
the reward function. This repo now has one per mode, and three shipped "good"
policies turned out to be degenerate without it.

### 2. Opponents are scripted, not human

Bots here are cheap behaviours (`botAction`, `volleyBotAction`,
`footballBotAction`, `vtolBotAction`) with a noise knob — not human-like. A policy
that beats them is not a policy that beats people. Two specific hazards, both
observed:

* **Farming a degenerate bot.** Football's scripted attackers score at tick ~233
  in 3v3; a policy that only defends "wins" nothing but also learns nothing.
* **Winning for the wrong reason.** With no floor in VTOL, the old grounded bot
  brain plummeted, so "win" meant "fall slower". A scripted opponent must be able
  to *use the mode's mechanic*, or the reward is measuring the wrong thing.

If you want transferable bots: self-play (both teams from the same policy) or
human replays (see limits below) are the two upgrades that matter most.

## The renderer: same code as bonk, and the traps that hid

### The Node harness was lying about the browser

`engine/render_bonk.mjs` installs stand-ins for two things the real page did not
have, so a whole class of browser-only failures stayed green in `npm test`:

| the page was missing | what broke | why the tests passed |
|---|---|---|
| `PIXI.filters.DropShadowFilter` (comes from `pixi-filters`, which `pixi.js-legacy` does not ship) | pressing the football button threw *"PIXI.filters.DropShadowFilter is not a constructor"* and the switch failed | the harness pre-registers `FXAAFilter`/`DropShadowFilter` |
| `TWEEN.Group.removeAll` | football's goal-countdown threw *"f1263v18.removeAll is not a function"* once the filter was fixed | the harness ships a fuller TWEEN stub |

`tests/test_bundle.mjs` now loads `engine/bundle/bonk-browser.js` the way a
`<script>` tag does — no mocks — and renders both a football step and an arcade
step through it. Anything that only exists in the harness is now a failing test.

The stand-ins are passthroughs, so on the page the countdown panel has no drop
shadow and the football handlers get no FXAA/blur. Everything structural is still
bonk's own drawing; what is missing is the plugin's shader work.

### The blank arena between rounds

bonk reports the **winner only** for ~30 frames after a round (≈1 s at 30 Hz), and
the server serialises that honestly as `discs: [null, null, null, null]`.
Measured on `classic`: 61 of 423 live frames carried zero visible discs, in runs
of 26–31 frames. bonk's own client covers that window with a DOM round-end
overlay this player does not render, so an honest render is an empty arena — the
"black screen" after a win. The page now holds the last complete step for up to
`HOLD_MAX_TICKS` (30) frames; measured again, 500/500 live frames show discs and
there are zero blank runs. The cap keeps it honest: a genuinely empty arena still
clears after a second.

### One trap in the headless canvas backend

The player (and every still in `docs/`) draws with bonk's own `CanvasHandler` /
`FootballCanvasHandler` — no re-implementation. Two things worth knowing:

* **A headless render is not free of the browser's quirks.** `@napi-rs/canvas`
  0.1.x leaked one Skia surface per `drawImage(canvas, ...)` call, and Pixi's
  canvas renderer does exactly that once per sprite per frame: ~85 MB *per
  frame*, OOM in under 20 frames. That made the Node-side renderer unusable for
  live arenas even though single stills looked fine. Pinned to 1.2.1, and
  `tests/test_render.mjs` now fails if 120 rendered frames grow the heap by more
  than 120 MB.
* **`PIXI.utils` / statics are read-only on the ESM namespace** (`pixi.js-legacy`
  exports a frozen object), so instrumenting the leak meant counting
  `RenderTexture.create` rather than patching `Texture.from`.

Historical renderer throughput figures are unverified in this audit.

## What is not modelled

* **Network/room dynamics** — no latency, packet loss or interp. Physics is a
  fixed 30 Hz synchronous step. Good for RL, not a netcode simulator.
* **Game modes not in the registry**: simple (`s`), volleyball (`vb`) as a
  trainable mode, and map-specific quirks. The engine can *render* all of them;
  only `sp, ard, ar, v, f` are wired into the RL layer.
* **Human input devices** — keyboard only. No gamepad, no mouse-at-mode's
  click-to-aim input curve, which some arrow modes depend on in real play.
* **Skin/host rules** — heavy/light, custom physics (`ms.re`) and per-room
  settings are supported only where a map declares them.

## Before you trust numbers from this repo

The failure pattern repeated four times in this project, so treat it as the house
rule:

> **A win-rate number on its own has lied four times here** — 0 % rope use at 100 %
> win, 0 % thrust at 100 % win, 3.4 arrows/episode vs 0.4 for the "same" win rate,
> and a football policy that never touched the ball. Every claim in
> `TRAINED_BOTS.md` therefore pairs a win rate with a *mechanic* counter.

Two more practical checks when you add a mode or a map:

1. `node tests/test_modes_vf.mjs` style assertions: spawns valid, hazards lethal,
   the mechanic reachable, observations finite at every action.
2. A hand-written checklist policy that plays the mode correctly. If a scripted
   policy cannot score/win using the mode's own verb, the environment is broken,
   not the learner. Football's 3v3 "get goal-side, push, kick" policy scoring 8/8
   is what proved the objective was sound while the RL policy was still failing.

## Where the current bots actually stand

| mode | best run | win (eval) | mechanic |
|---|---|---|---|
| grapple | `sp2` | 0.92 | 31.6 % rope ticks, 37 throws / 3000 ticks |
| death arrows | `ard2` | 1.00 | 3.4 arrows/episode |
| VTOL | `v2` | 1.00 | 97.7 % thrust engaged, 12 kills / 4 rounds |
| football | `f10` | — | plays the ball (18 contact ticks) but camps at the end boards; **not a scorer yet** |

Only the football row is an open problem, and only in the policy, not the
simulator: a scripted checklist scores in the same arena, and with varied actions
the learner's team scores 1–2 goals per match while NOOP scores 0.

## "The dead ball stays on screen and its burst never plays"

Reported twice as one symptom, and it was **the client, not the engine**. The live
stream is right: on the death tick `discs[i]` goes `null` and `discDeaths` starts
reporting `{i, f}` for ~22 frames (`_deathprobe`-style trace: `discs=[D D · D]`,
then `discDeaths=[[2,0]] … [[2,22]]`). bonk's `PlayerRenderer` needs exactly that:
`render()` destroys `discGraphics[i]` when the disc is null *and* spawns `3+rand*3`
tinted particles off `discDeaths` — verified headlessly at 18 particles for one
death, with the player graphic going 2 → 1.

The bug was a guard added to stop a *different* problem: between rounds bonk reports
the winner only, the server serialises `[null, null, null, null]`, and painting that
honestly gives a blank flash after every round. The guard filled **any** null disc
from the last full step, which also filled the one that had just died — the ball
snapped back to its last pose every frame and bonk never saw a null, so it never
destroyed the graphic and never emitted the burst.

The fix keys off *who* is missing, not *that* someone is:

- a `discDeaths` entry → render the step as-is (death is meant to be visible);
- some discs alive, some null → render as-is (those are deaths);
- **every** disc null with no deaths → this is the round-over wipe; hold the last
  complete step, but only for `HOLD_MAX_TICKS` (30 ≈ 1 s) and only once until a
  full step re-arms it (otherwise the hold restarts forever and a genuinely empty
  arena never clears).

## "The arena freezes a little when someone dies"

Partly real, and *not* where it looked. Two independent causes:

1. **A thrown frame, silently swallowed.** `PlayerRenderer.render()` guards a disc
   that is null in `prevStep`, but `move()` does not — it reads
   `prevStep.discs[i].x` unconditionally. The frame after a **respawn** (null →
   alive) therefore threw, and the loop's `catch` dropped the whole frame: no map,
   no players, one frame long. The page now hands the renderer a `prevStep` whose
   missing slots are filled from the current step (a respawning disc has no motion
   to interpolate), so the guard is never needed.
2. **A startup race that produced the Canvas2D fallback.** `/api/geometry` emitted
   `null` entries in `players`/`spawnDiscs` whenever a disc was mid-death, and
   `makePlayers()` dereferenced them — so ~1 load in 15 threw inside
   `startBonkPlayer()` and index.html reported `Canvas2D fallback (bone renderer
   failed)`. The server now always emits real player records and the page is
   null-tolerant. (This is the same failure class as the earlier football one: a
   startup exception looks like "the arena renders wrong", not "the renderer never
   ran".)

The "it only freezes when a ball dies" correlation is survivorship: deaths cluster
right before round rollovers and respawns, which is when both causes fire. Measured
after the fix, in Chromium at 730×500: **p50 16.7 ms, p99 18.8 ms, max draw 8 ms,
0 frames over 100 ms** across 465 frames containing 175 death-particle frames.
Server-side stream is unaffected by deaths (30.2 fps, p99 34 ms, 0 slow frames over
40 s). The headless Node harness *did* show 250–350 ms spikes in the canvas
`drawImage` path, but they never reproduced under instrumentation and do not appear
in the browser, so they are a headless-canvas artifact — do not chase them while
tuning the live page.

Guard rail: `tests/test_browser_death.mjs` is the only test that runs the real page
in a browser. It asserts no skipped frames, that the drawn disc set matches the
server's on every frame (a dead ball would break this), that bursts occur, and that
no frame takes >100 ms. Plus `tests/test_modes_vf.mjs` runs the page's real
`resolveStep()` against a death sequence, a run of 22 post-death frames, and the
bounded round-over hold.
