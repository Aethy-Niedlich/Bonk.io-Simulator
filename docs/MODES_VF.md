# Gamemodes: VTOL (`v`) and football (`f`)

Both are playable in the live server (footer buttons **"VTOL test"** and
**"football test"**), both have their own test arena, and both are trainable:

```bash
node server.mjs                                    # footer buttons
python3 -m rl.train_ppo --mode v --players 4
python3 -m rl.train_ppo --mode f --players 6       # 3v3 — see "scoring" below
node rl/render_mode.mjs v runs/v2_policy.json 90 runs/frames_v2 3 4
node rl/render_mode.mjs f runs/f9_policy.json 90 runs/frames_f9 4 6
```

They are documented separately from `docs/MODES.md` because neither is a
variation on the arcade engine: VTOL flies a jet rig, and football swaps in an
entirely different physics implementation (`FootballPhysics`).

## VTOL

| property | value |
|---|---|
| registry key | `v` (label "VTOL", `mo: "v"`) |
| observation | **80** (76 + 4: rotation block) |
| actions | 13 (shared mode table) |
| spawns | mid-stage, **not** dead centre |
| platforms | **none** — nothing to stand on |
| death frame | four thick bars, entirely **outside** the visible 730×500 stage |
| player collisions | on |

### What "VTOL" means mechanically

`fixedRotation = false` on the disc, two wing fixtures, and the engine presses
them with an impulse of `(0, -0.8·r)` per foot. The action table maps:

| action | input | measured effect over 12 ticks |
|---|---|---|
| 3 | up | dy **−2.06** (climb) |
| 4 | up+left | dy −0.30, dx **−0.67** (lateral hover) |
| 5 | up+right | dy −0.30, dx **+0.67** |
| 11 / 12 | special+down / down | dy **+5.52** (dive) |
| 6 | X | swing |

Plain left/right (1/2) do nothing useful in the air: the jets are the only way
to hold altitude.

### Test map — `vtol_test`

Open space, no platforms, and a death frame whose **inner face** is outside the
camera on all four sides. Getting this wrong is fatal twice over: the engine has
its own out-of-bounds rule (`y > 500/ppm`, death code 4) and the bars kill on
contact (code 1). Margins used: 16 left/right, 18 top, 30 bottom, bar thickness
10 — the bowl is deliberately much deeper than it is tall because a disc that
loses thrust accelerates downward, so otherwise every round is decided by falling
rather than flying.

### Shaping (and the trap it had)

| term | weight | why |
|---|---|---|
| `vtolThrust` | 0.01 | a jet is actually engaged (`vt` ∈ 1..4) |
| `vtolAirborne` | 0.01 | inside the **visible band** (0 < y < H, 0 < x < W) |
| `vtolUpright` | 0.01 | angle close to 0 |

The first version tested `me.y < H - 1.5`, and `H` is the *bottom of the stage*:
a disc climbing out the top of the screen and a disc resting on the pit floor
both counted as airborne. Combined with scripted opponents that used the grounded
combat brain in an arena with no floor, a policy that only fell (slowly) won
**100 %** of rounds with 0 % thrust engaged. Fixed by (a) requiring the in-band
test, and (b) giving VTOL its own scripted brain (`vtolBotAction`) that flies.

### Result

`v2` (`rl/checkpoints/v2.pt`, `runs/v2_policy.json`, GIF `runs/v2_vtol.gif`):

| metric | `v1` (before the bot/shaping fix) | `v2` |
|---|---|---|
| eval win rate | 100 % | 100 % |
| **thrust engaged** | **0.0 %** of ticks | **97.7 %** |
| stays in the flyable band | 100 % (including off-screen) | 100 % |
| kills | — | 12 kills / 4 rounds in the render |

`v1` is kept as the counter-example: win rate alone said "perfect" while the
policy never pressed a jet.

## Football

Football is not the arcade engine with a ball: `ga == "f"` makes bonk run
`FootballPhysics`, a separate Box2D world with its own pitch, ball, goal boxes and
`scores[2..3]`. Its states have no `physics` blob, its discs have no
`vigor`/`heavy`/`stamina`, and only teams 2 and 3 exist.

| property | value |
|---|---|
| registry key | `f` (label "football", `mo: "f"`, `ga: "f"`) |
| observation | **86** (80 + 6: ball block) |
| actions | 13 |
| pitch | `(2.73, 12.29)`–`(63.64, 33.36)`, `ppm = 11` |
| goal mouth | half-height 6.5 about `y = 22.73` |
| scoring | ball crosses the **left** line → `scores[2]`; the learner is team 2, spawns right, **attacks left** |
| kickoff | `ftu = 90` freeze; ball starts at `(33.18, 22.73)` |
| teams | forced to **2v2 / 3v3** by the server (`makeArena`) |

### Scoring is a property of the mode, not a bug

Measured with a hand-written "get goal-side, push, kick" policy:

| players | goals |
|---|---|
| 1v1 | 0 / 8 episodes |
| 2v2 | 0 / 8 |
| **3v3** | **8 / 8** |

At low counts a defender stands in the 13-unit mouth and the ball stalls at
`x ≈ 3.43` (goal line 2.73). 3v3 scores reliably; the pitch was not narrowed.

### A match, not a round

A goal does **not** end the episode. `FootballPhysics` plays an `fte = 90`
celebration, rebuilds the pitch and keeps `scores`; the env pays the goal, records
it in `info`, and the match runs to the clock (`maxTicks`; use 1800 = 60 s).
Ending on the first goal made every 3v3 episode a deterministic loss at tick
~233 — the scripted attackers score before a fresh policy can move 24 units —
so no signal for scoring ever appeared.

### Shaping

| term | weight | attribution |
|---|---|---|
| `ballApproach` | 0.10 | every tick, distance-to-ball reduced |
| `ballTouch` | 0.5 | ball moved > 0.15 while the disc is within 2.4 units |
| `ballAdvance` | 0.08 | ball progress along the attacking axis, **only if the disc is next to the ball** |
| `goalDanger` | −0.02 | ball near my own goal line |
| `wallHug` | −0.05 | inside 1.5 units of any board |
| `goalFor` / `goalAgainst` | +5 / −5 | paid once, on the tick the line is crossed |

Trained result: `f10` (`rl/checkpoints/f10.pt`, `runs/f10_football.gif`) plays the
ball — 18 contact ticks, minimum distance 1.7 units — but then camps against the
end boards next to it instead of working it out. The objective itself is sound:
the scripted checklist policy scores in the same arena (test 10), and with varied
actions the learner's team scores 1–2 goals per match. That remaining gap is
exploration, and `docs/TRAINED_BOTS.md` records it as open.

Two attribution bugs were fixed here and both inverted the lesson:

1. **Global progress.** `ballAdvance` originally paid *every* learner for any
   ball movement. The learner's team even scored a goal while the policy sat
   still, because the scripted team-mate did the work. FootballPhysics exposes no
   last-touch field, so possession is proxied by proximity.
2. **Stale state.** The shaping read `env.state`, which is the *kickoff snapshot*;
   football's live state lives on the driver (`A.football.state`). Progress never
   registered. `env.state` now follows the driver every tick.

## Bugs found while building these two modes

Each of these was a real defect, and each has a regression test:

* **Goals were never recorded.** The `if (env.A.ended)` early return ran before
  goal accounting, so every football round ended with `info = null` and scored as
  a time-out. Then, after moving it, the *generic* engine-ended branch still
  swallowed goals that landed on the same tick — `+8.03` became `−5.01`.
* **Early returns without `obs`.** Both end branches returned no `obs`, so the
  Python bridge crashed with `TypeError: undefined is not iterable` on every goal.
* **The renderer leaked a ball per frame.** `FootballCanvasHandler` declared the
  ball graphics inside `render()` (`let f48;`), so `if (!f48)` always passed: 60
  ticks drew 60 white balls smeared across the pitch. Hoisted into the closure.
* **Football could not render headless at all.** It needs `FXAAFilter` (WebGL
  only), `DropShadowFilter` (a separate package pixi.js-legacy does not ship),
  full `TWEEN.Easing` and a container it never exposes. `bootHeadless` now stubs
  the two filters and a plain-object filter base, and `makeHandler({football})`
  renders the handler's own root.
* **`A.state` never advanced.** The env reads `env.state`; the renderer and the
  live server read `A.state`. Football updated neither, so every rendered frame
  showed the opening formation.
* **`vt`/`av` were missing from the snapshot**, which is why a "flying" policy
  could not be told apart from a diving one during evaluation.
* **The browser dropped every football frame.** `footballFrame()` on the server
  emitted ball/scores/discs but no `engine` envelope, and the client gates on
  `if (!frame?.engine) return;` — so the pitch never appeared, and switching to
  the football arena left the previous arena on screen. The client also always
  built an arcade step (with a fabricated `physics` blob) and always used
  `CanvasHandler`. It now picks `FootballCanvasHandler`, sends `mo/ga = "f"`,
  builds a football-shaped step, and renders the handler's own root container.
  The browser bundle (`engine/bundle/bonk-browser.js`) was also stale — it was
  built before the ball-graphics fix — so `node engine/build_browser.mjs` is now
  part of any change to `bonk-core.mjs`.
* **The live player crashed on the football arena.** `frame()`,
  `enginePayload()`, `geometryPayload()` and `mapPayload()` all read
  `st.physics.ppm`, which a football state does not have — pressing the football
  button returned 500 and then killed the process. Football now has its own frame
  serialiser (ball, scores, discs) and a synthesised pitch map, and the server bot
  got a football brain (chase the ball, push it at the opponent's line).
* **The scripted brain had no VTOL or football behaviour.** `botAction` is a
  grounded combat brain: in VTOL it walked off the bottom of a floorless arena,
  and in football it chased players instead of the ball.

## Tests

`tests/test_modes_vf.mjs` — 12 tests, part of `npm test` (60 checks total):

1. the VTOL death frame is outside the visible stage on all sides
2. the VTOL arena has no platforms
3. VTOL spawns are mid-stage but not centre
4. the up key engages the jets and the disc climbs (and reports `vt`)
5. flying into the ring kills with code 1, and the round resets
6. the rotation observation stays inside [−1, 1] and finite
7. football runs `FootballPhysics`, not the arcade engine
8. the football observation is finite for all 13 actions and sized as declared
9. a ball crossing the line scores, `scores[2]` is the left goal, and play continues
10. playing the ball into the net happens in normal play (3v3, ≥ 2 goals)
11. **the live server** answers `/api/arena?name=gf`, `/api/geometry` and the page
    without crashing on a physics-less state (this is the check that would have
    caught the player dying when the football button was pressed)
12. **every arena serves what bonk's renderer needs on its first frame** — for
    `gsp / gar / gard / gv / gf / real` it checks the mode reported by
    `/api/geometry` and by the `/events` frame, a real spawn disc per player, a
    ball spawn for football, and `swing` / `projectiles` / `vt` in the frame
    (this is the check that would have caught the player falling back to
    Canvas2D on *every* arena).

## Why the player used to fall back to the hand-drawn canvas

The browser boots bonk's handler with a "seed" step before the first `/events`
frame. That seed shipped `discs: [null, null, ...]`, and
`PlayerRenderer.move()` reads `discs[i].x` with no null check, so the first
`render()` threw, `startBonkPlayer()` rejected, and `index.html` quietly fell
back to the Canvas2D sketch (which draws a crude field and, away from classic,
not much else). Football hit a second version of the same bug:
`FootballCanvasHandler.render()` reads `prevStep.ball.x`, and the geometry
payload had no ball.

Fixes: the seed step now carries real spawn discs (`/api/geometry` grows
`spawnDiscs` + `discBall`) and a ball; failures no longer fall back silently —
the page prints the actual error in a red strip and says the fallback is a
fallback.

## Why the gamemodes had no mode visuals

`PlayerRenderer` draws each mode's effects only when its `gameSettings.mo`
matches (`sp` → rope, `ar`/`ard` → arrows, `v` → wings, bow charge rings), and
it draws them from fields the server has to serialise. Three separate causes:

* the web client hard-coded `mo: "ar"` for every arena, so `doGrapple`,
  `doArrows` and the VTOL wing branch never ran;
* `moFor()` guessed `"v"` for the imported `real` map, which declares `b`
  (classic) in its own meta. The mode now comes from the arena/map itself and is
  sent to the client in the frame, the map payload and the geometry;
* `swing` was stripped from the `/events` payload, so even with `mo: "sp"` there
  was no anchor/rope to draw.

`docs/mode_visuals.png` is one still per mechanic, rendered through bonk's own
renderer: rope out (`sp`), arrows in flight (`ar`), a death arrow (`ard` — the
dark outline is the death-arrow texture) and VTOL jets with their exhaust trails
(`v`).

### The payload bugs behind "the visuals are still missing"

Fixing the mode was not enough — bonk's renderer silently no-ops on a field it
cannot read, so every one of these looked like "nothing was implemented":

| symptom | cause |
|---|---|
| arrows existed but were drawn nowhere | bonk's `Arrow.move()` reads `projectiles[i].x/.y/.a`; the payload sent `p:[x,y]` → `NaN` |
| nothing to shoot at in `ar`/`ard` | the scripted bots never pressed `action2`, so the arena never had a projectile (and `botAction` was checking `st.mo`, a field that does not exist — bonk keeps the mode in `gameSettings`) |
| frames dropped on every death | `Player.render()` reads `players[i].team` on each death, `GameMessages` counts `players`; neither serialiser sent `players` |
| frames dropped on every round end | bonk reports only the winner's disc for a few ticks; `PlayerRenderer.move()` dereferences `discs[i]` on both steps, so the payload now null-pads `discs` to the arena's seat count and the client fills any gap with the last known pose |

The bots in `sp`/`ar`/`ard` arenas now use the mode's mechanic (`action2` to
draw the bow, aim with the direction keys, release to fire; hold to latch a
grapple and let go to throw), so those arenas have something to draw at all.

## Two browser-only failures that `npm test` could not see

Both were reported from the page while the whole suite was green, because
`engine/render_bonk.mjs` provides things the page does not:

* **`PIXI.filters.DropShadowFilter is not a constructor`** — that class (and
  `KawaseBlurFilter`, `AdjustmentFilter`) comes from `pixi-filters`, which is not
  vendored and which `pixi.js-legacy` does not ship. `FootballCanvasHandler` uses
  it for its countdown/goal graphics, so *pressing the football button failed*.
  `engine/browser_boot.js` now installs passthrough stand-ins for the five filter
  classes bonk touches, only where the page has none.
* **`f1263v18.removeAll is not a function`** — the page's TWEEN stub only had
  `add`/`remove`/`update`, and football's countdown calls `Group.removeAll()` and
  `TWEEN.Easing.<Curve>.InOut`. The stub is now complete.

`tests/test_bundle.mjs` (part of `npm test`) evaluates the shipped
`engine/bundle/bonk-browser.js` as a plain script and renders a football step and
an arcade step through it with **no mocks**, so a page-only failure is a failing
test from now on.
