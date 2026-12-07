# bonk.io — measured constants & formats

The engine uses bonk.io's own client code, so unit scaling, joint construction
and the per-tick step contract target that reference implementation, not a
re-derivation. The owner identifies the reference as a pre-2026 build
corresponding to the live client no later than 2026-10-13; provenance and values
have not been independently verified in this audit. The public 2026-era client
obfuscates physics entry points, so later live-client changes remain unverified.
Do not assume 1:1 fidelity with today's game. Treat constants as historical
claims for the reference build, unverified for later builds.

Line citations below refer to `engine/dump_step.js`, which is not in this
repository and must be produced locally from the same client build. Patched
Box2D is wrapped locally as `engine/vendor/box2d.esm.js`.

## Engine identity

| item | value |
|---|---|
| Step rate | 30 Hz (`stepDuration = 30`, fixed) |
| World | Box2D, `new b2World(new b2Vec2(0, 20))` |
| Stage | 730 × 500 px at `ppm` px/m (ppm from the map, clamped to [5, 30]) |
| Lethal bounds | `y > 500/ppm` **or** distance from stage centre `> 850/ppm` → death code `4` |
| Determinism | all trig goes through `SafeTrig.*`, rounded to 7 decimals — required for replay-stable simulation; `engine/core/safe-trig.js` |

## Player disc

| quantity | value | where |
|---|---|---|
| Radius | `1` m, scaled by map "player size" (`data.bal[i]`) and the `re`/`gd` settings | disc creation block |
| Base density | `1/π` → **mass 1.0 kg** at r=1 | `const f184v31 = 1 / (Math.PI * 1 * 1)` |
| Heavy (X) density | `base * (1 + 3.7 * a1a/1000)` → **up to 4.7× mass** | `f184v43 = 3.7 * (a1a/1e3) * base` |
| Body | `fixedRotation = true`, `linearDamping = .01`, `angularDamping = 3.4`, `bullet = true` | body def |
| Fixture | `friction .001337`, `restitution .95`, `categoryBits 1` | fixture def |

## Movement

| quantity | value | where |
|---|---|---|
| Move force | `12 * r²` per axis, applied as `ApplyForce` (`20 * r²` when map `ms.fl`) | `let f193v9 = 12` |
| While heavy | force **× 0.7** | `f193v8.Multiply(.7)` |
| Direction | up = −y, down = +y, left = −x, right = +x (y is down-positive) | same block |
| Jump gate | `playerInputs.up && |vy| < 4` | `if (playerInputs[index].up && Math.abs(...GetLinearVelocity().y) < 4)` |
| Jump impulse | after a downward `RayCast` confirms ground: `vy -= 10` | `...GetLinearVelocity().y -= 10` |
| Arrow throw (mode `ar`) | projectile spawn `15 + stamina` away, velocity `15 + stamina`; costs stamina | `f194v1 = 15 + a1a` |

## Heavy / stamina model

`a1a` is the "vigor" meter, `0…1000` (starts full).

| mode | behaviour |
|---|---|
| `b`, `v` | holding X: `a1a -= 10`/tick; released: `a1a += 5`/tick → full drain in 100 ticks (3.3 s), full refill in 67 ticks (2.2 s) |
| `ar`, `ard` | `a1a += 8`/tick (always regenerating, hard-capped) → **heavy is free/uncapped** |
| heavy effect | density scales with current `a1a`, so a drained player is much lighter when heavy |

This is why top-level bonk play uses `ar`: heavy is a permanent option and the
skill is in *when* to take the mobility hit (force ×0.7).

## Collisions

| quantity | value | where |
|---|---|---|
| Disc↔disc | Box2D impulse solve; restitution `.95` on the disc fixture | fixture def |
| "no collide" | map setting `ms.nc == true` → disc↔disc contacts `SetEnabled(false)` (players pass through). Real maps often enable it | BeginContact |
| Kill attribution | on any disc↔disc contact both discs get `lhid = <other id>`, `lht = 120` ticks | BeginContact |
| Sound/impact | `normalImpulses[0] * 1.3 > 3.5` → `discDisc` sound (impact magnitude proxy) | PostSolve |
| Deadly fixture | contact with fixture `death == true` → `diedThisStep = 1` | BeginContact |

## Death codes (`discDeaths[i].m`)

| code | meaning |
|---|---|
| 1 | touched a deadly fixture |
| 3 | captured-zone / instant-win elimination |
| 4 | left the stage (ring-out) |
| (respawn) | if map `ms.re`, the disc is teleported back to `sx, sy` with `ni = true` instead of being removed |

A dead disc is **dropped from `state.discs`** (the slot becomes `undefined`), so
`state.discs[i] == null` is the liveness signal. `state.discDeaths` keeps the
record for ~90 ticks for the death animation — do not treat it as "died now".

## Map format (canonical runtime state)

Shapes — authored in body-local coordinates:

```jsonc
{"type":"bx","w":62,"h":8,"c":[0,0],"a":0,"sk":false}       // box
{"type":"ci","r":166.7,"c":[0,0],"sk":false}                // circle
{"type":"po","v":[[0,.83],[.42,0],[0,-.83]],"s":0.2,"a":0,"c":[0,0]} // polygon
```

Fixtures: `{sh, fr, fp, re, de, f, d, np, ng, ig}` — `f` colour, `d` deadly,
`np` no-physics (decoration), `re`/`de`/`fr` override restitution/density/friction.

Bodies: `{p, a, av, lv, cf, fx:[fixtureIdx], fz, s}` where
`s = {type:'s'|'d'|'k', fric, re, de, ld, ad, fr, bu, f_c, f_p, f_1..f_4}`.
Body type `s` = static, `d` = dynamic, `k` = kinematic.
Collision masks: category `2^f_c * 2`; `f_p` = collides with players (mask −1),
`f_1..f_4` = ball categories (−4, −8, −16, −32).

Joints: `{type:"rv", ba, bb, aa, ab, ra}` revolute; also distance joints for
`swing` discs; `d` holds limits/motor params.

## Capture zones (`capZones`)

A map can carry zones that capture over time. Each zone is
`{ty, p, l, i, o, ot, f}`: `ty` = capture type, `p` = progress, `l` = length,
`i` = fixture index, `o` = current owner, `ot` = owner **team**, `f` = completion
countdown. `Map2.readExternal` stores `l` in seconds; `createNewState` multiplies
by 30, so the stored value is **ticks**.

| `ty` | behaviour |
|---|---|
| `0` | goal for balls/projectiles (arrows, projectiles entering it call `teamGoalEvent`) |
| `1` | king-of-the-hill: fills for whoever is alone in it; a disc entering it is `SetEnabled(false)` against the zone |
| `>= 2` | **team zone. `ty` IS the team id.** Fills while that team controls it (`p += teamContacts[team].count` when `tea`), decays otherwise |

When a team zone reaches `p >= l` it counts down `f` and then sets
`diedThisStep = 3` on **every disc whose team != capZone.ot** — it eliminates the
opposing team, which is how a team round ends.

Consequences for a faithful setup (this is what broke the real map at first):

* A map with `ty >= 2` zones must run with `gameSettings.tea = true`.
* Players must be placed on exactly the `ty` values the map uses. Volleyball has
  zones `ty = 3` and `ty = 2`, and the recorded teams were `[3, 2]`. Mapping
  `ty - 1` put everyone on team 2 — one team — which made `step()` declare the
  round over instantly and loop.
* Progress must start at `p = 0`; a stale `p` from a previous round can complete
  a zone on the first contact.
* Standing *in* a zone is harmless (disc contacts only `SetEnabled(false)`;
  scoring comes from physics bodies / team control), so idle players do not score.

## Round rollover (why `fte` matters)

`step()` handles the end of a round itself: once `fte` hits 0 it selects the next
map and calls `Physics.createNewState(players, map, seed, ...)`. That function
expects the **editor** map format — coordinates in pixels with the stage centre as
origin — and converts them itself:

```js
map.physics.bodies[i].p[0] = (p[0] + 365) / ppm;   // centre + px -> metres
map.physics.shapes[i].w   /= ppm;
// reads map.spawns, map.capZones, map.s / map.m
```

Our runtime states (`state.physics`) are already in metres, so feeding them back
as `gameSettings.map` throws (`"undefined" is not valid JSON` / reading
`physics` of null). The drivers therefore treat `fte === 0` as "round finished"
and reset from their own arena definition instead of letting the engine roll over.
`BonkArena.ended` exposes that boundary; `step()` freezes rather than throwing.

## Rendering the map correctly (why real maps looked broken)

Two things a renderer must do or the geometry lands in the wrong place:

**1. Shape-local transform.** `step()` constructs each Box2D shape as:

```js
// bx: corners rotated by the SHAPE angle, then offset by the SHAPE centre
corners = rotate((±w/2, ±h/2), shape.a) + shape.c
// ci: local centre
shape.SetLocalPosition(shape.c)
// po: vertices are already body-local — shape.c and shape.a are IGNORED
```
then the body transform `world = rotate(local, body.a) + body.p` applies to all.
In Volleyball, **28 of 40 shapes have a non-zero `c`** and **19 have a non-zero
`a`**, so a renderer that only honours `body.a` stacks the whole map onto the body
origins. A body's `p` is often parked outside the stage while its shapes' `c`
offsets put the visible panel back inside the court — so never cull by `body.p`;
clip to the stage instead.

**2. Live body poses, not the authoring layout.** Every tick `step()` rebuilds
`newMap.physics.bodies[i]` with the body's real `p`, `a`, `av`, `lv`, so dynamic
(`s.type = "d"`) and kinematic (`"k"`) map bodies animate. Volleyball relies on
this: it has a dynamic **`ball`** (bouncing around the court, spinning), an
**`indicator`** (a bar tracking the ball) and a rotating **`blink`** platform.
Drawing the static round-start bodies freezes all three — the map looks like an
empty room with a net.

The built-in sumo arenas are static, so this only showed up on the real map.

## Running bonk's renderer headlessly

`engine/vendor/bonk-core.mjs` exports bonk's real drawing classes, not just its
physics: `CanvasHandler`, `RoundGraphics`, `BodyGraphics`, `MapRenderer`,
`PlayerRenderer`, `GameMessages`, `Skin`. They work under Node if you give Pixi 5
a Canvas backend (`@napi-rs/canvas`) and a small browser surface — that is what
`engine/render_bonk.mjs` + `engine/dom_shim.mjs` do. Every trap below was hit for
real while wiring it up.

| # | symptom | cause | fix |
|---|---|---|---|
| 1 | `Cannot set property autoDetectRenderer of #<Object> which has only a getter` | PIXI's ESM namespace object is frozen | inject through a plain copy: `globalThis.PIXI = { ...PIXI, autoDetectRenderer: () => renderer }` |
| 2 | `getPageHeight is not a function` | `resizeRenderer()` calls `game.getPageHeight()` | stub `game.getPageHeight/getPageWidth`, `game.customControls.quality` |
| 3 | `HTMLVideoElement is not defined`, `Unrecognized source type` | Pixi's resource plugins probe DOM classes; `CanvasResource.test()` is `source instanceof HTMLCanvasElement` | define the classes on `window`/`globalThis`, and make `HTMLCanvasElement.prototype` the actual prototype of what `createCanvas()` returns |
| 4 | arena invisible, only the gradient sky visible | the *stage* covers itself: `replayFadeIn()` tweens `foregroundFader.alpha` 1→0 with anime.js, which never ticks headlessly | `ch.foregroundFader.visible = false` after each render |
| 5 | discs drawn, map missing | `RoundGraphics.build()` iterates `step.physics.bro` (body **render order**), not `physics.bodies` | populate `bro` (authored arenas now sync it in `ArenaBuilder.build()`) |
| 6 | renderer is 36×36 (`scaleRatio` tiny/NaN) | `resizeRenderer()` reads `domContainer.offsetWidth/Height`; Pixi's default view is 1×1 and `display:none` hosts measure 0 | give the host a real layout size (in the browser: `visibility:hidden`, never `display:none`) |
| 7 | process never exits | Pixi's ticker / `renderer.render` loop keeps a timer | `process.exit(0)` in scripts; suite-level `after()` in tests |
| 8 | `Cannot read properties of undefined (reading 'trim')` in `SVGResource.load` | `GameResources.svgStrings[id]` (skin layers) and `GameResources.bowSVG` (the `ar` arrow) are undefined | provide blank SVGs; sound names come from `GameResources.soundStrings` |
| 9 | `Value is not one of these types: CanvasElement…` from `tintWithMultiply` | a texture was built before Pixi/DOM existed (module load order) | import `render_bonk.mjs` (which boots Pixi) **before** any module that imports the engine; see `tests/test_render.mjs` |
| 10 | two canvases, one blank | bonk creates three renderers at load (`game`, `thumb`, `avatar`) | always draw on `core.GraphicsHandler.gameRenderer`, not the first one you made |

### The render call

```js
ch.render(prevStep, currentStep, t, gameSettings, inputs, stepIndex)
```

* `prevStep` / `currentStep` are step objects: `{physics:{shapes, fixtures,
  bodies, joints, bro, ss, ppm}, discs, capZones, projectiles, discDeaths, rc,
  shk, dontInterpolate}`. `bodies[i] = {p, a, fx, fz}` — `fz.on` drives the
  cap-zone fill. `rc` is the round counter; when it grows, bonk destroys and
  rebuilds all round graphics.
* `t ∈ [0,1]` interpolates position/rotation between the two steps
  (`(1-t)*prev + t*cur`), and angle through `atan2` of interpolated cos/sin.
* `gameSettings` must carry `bal` (per-slot ball sizes — indexed, missing it
  throws), `tea` (team mode) and `mo` (mode string; `ar`/`ard` build the arrow
  sprite and off-screen indicators).
* `PlayerRenderer` reads `playerArray[i]` for name, avatar `bc` colour, `team`
  (teams 2/3 recolour skins) and ping; it needs no real skins — `layers: []`
  draws the flat team-coloured disc bonk uses for guests.

### Fonts and text

Disc name labels are `PIXI.Text`, i.e. real font rasterisation. Under
`@napi-rs/canvas` they render with whatever fonts the container has; the live
browser player uses the user's own fonts, exactly like the game would.

## Why the Volleyball map can never score

The map looks like it should score: three `capZones`, two of them owned by team 2
and one by team 3, `l = 300` capture length. Two independent reasons it cannot:

1. **Geometry.** Zones 0/1 are box shapes on body 5 (`"caps"`) transformed to
   `y ≈ 44.6 m`, and zone 2 is a 833 m long strip rotated onto the x axis at
   `y ≈ 0`. The playable floor is `y ≈ 34.8 m` (top of the `"ground"` box) and
   the court is walled in, so no player and no ball can ever be inside a zone.
2. **Type.** Even if you moved one into the court, `BeginContact` only fires a
   goal for a zone whose `capType != 1` (`dump_step.js:72`):

   ```js
   if (A.type == "phys" && B.type == "phys" && B.capzone && B.capType != 1) {
     teamGoalEvent(B.capType); contact.SetEnabled(false)
   }
   ```

   `capType` is the team id (`capZones[i].ty`), so these zones are
   **capturable player zones** (the `capEvent` branch, `capType == 1`), not
   ball goals. A map that scores with the ball must have authored its goal
   bodies with a different `ty` and put them where the ball can reach.

Consequence for training: treat this map as a *court* with a live ball, not as a
scoreboard. `engine/env_js.mjs` exposes `reward.point/concede/adv` plus `serve`
for ball-control tasks, and the cap-zone code paths stay exercised by
`tests/test_engine.mjs`.

### The ball itself

* Body 4, `s.type = "d"` (dynamic), a 2.08 m circle plus two thin diamonds as
  fixtures — `de 0.075`, `re 0.1`, `ad 0.4` angular damping, **bullet = false**
  (`body.s.bu`).
* Category bits are per model (`f_c 1`), and the restitution is `0.1`, so it
  dead-bounces; the sloped `"bounce"` bodies at the court ends (`re 1.1`) are
  what keep it in play.
* The authored pose is `y ≈ 3.5 m` in the sky with `lv ≈ (2.8, 57.5)` — that is
  a *decoration* trajectory, not a serve. `step()` rebuilds the world from the
  authored map every tick, so to serve you must edit `arena.bodies[i].p/lv`
  (that is what `cfg.serve` does in `BonkVecEnv`).

## Joints: how a map's moving parts are built

Five joint types appear in real maps. `step()` rebuilds them as Box2D joints at
the top of every tick (`dump_step.js:557-700`), which is why a platform can move at
all and why the *imported numbers* have to be in runtime units before the sim runs.

| type | becomes | fields and units after the client's transform |
|---|---|---|
| `lpj` | `b2PrismaticJoint` with a motor ("path" / moving platform) | `pax/pay` **overwritten** with the anchor body's position; `plen` /= ppm, `pms` /= ppm (velocities); `pf` /= ppm^2 (force); `pa` stays **radians** |
| `lsj` | `b2PrismaticJoint`, springy | as above with `sax/say`, `slen`, `sf` |
| `rv` | `b2RevoluteJoint` | `aa` is *world*, `ab` derived relative to `ba`; `d.la`/`d.ua` negated then swapped into order; `d.ms` negated; `ra` = bodyAngleB − bodyAngleA |
| `p` | `b2PrismaticJoint` | `aa` local (rotated by −bodyAngle), `ab` local, `d.ut`/`d.lt` /= ppm, `d.mmf` /= ppm^3 **× 17280**, `d.ms` /= ppm **× 12**, `d.ls` computed |
| `d` | `b2DistanceJoint` | `aa`/`ab` /= ppm, `d.l` scaled, `len` = distance between the two anchors |

Two consequences worth knowing before you author or import a map:

* **A motorised platform must be a dynamic body.** A prismatic motor drives
  dynamic bodies only: the identical platform authored `k` (kinematic) or `s`
  (static) never moves. Measured: dynamic → 6.01 units in 30 ticks, kinematic and
  static → 0.00.
* **Never hand-transcribe this transform.** Every field above that looks like a
  length but is an angle, or looks unitless but is a force, is a silent failure:
  the platform imports, renders, and simply never moves. `engine/maps/import_map.mjs`
  therefore calls `Physics.createNewState` itself (`clientJoints()`), and
  `tests/test_joint_transform.mjs` asserts the result is byte-identical to the
  client for all five types. The function needs a *complete* editor-format map
  (`physics` **and** `spawns`) or it throws — `physics` alone dies on
  `JSON.parse(undefined)`.

## Input encoding (wire format)

Per player, sparse `(step, byte)` pairs, big-endian: `u16 count`, then repeated
`u16 id, u32 step, u8 bits`.

| bit | key |
|---|---|
| 1 | left |
| 2 | right |
| 4 | up (jump) |
| 8 | down |
| 16 | action (X / heavy) |
| 32 | action2 (modal: blast / throw / dash by mode) |

## The step contract

```js
Physics.step(state, playerInputs, playerActions, stepDuration, gameSettings, numPasses)
//  -> nextState   (or null)
```

* `playerInputs` is **sparse by disc index**; `undefined` means "player has no
  input this tick", which is *not* the same as "all keys up" (the movement block
  and the stamina recharge both behave differently). Pass `undefined`, not `{}`.
* `numPasses = 1` for a normal tick.
* `state.fte` is the "round end countdown" sentinel (`-1` = playing).
* `gameSettings = {mo, tea, bal, ...}`; `mo` is the mode (`ar` = arrows,
  `b` = blast, `sp` = spikes, `v` = vtol, `bs`, `ard`, ...).

## Sources

* `js/alpha2s.js` — client code (mirrors: `Muwei-TA/rea-bonk` `public/js/alpha2s.js`)
* `js/physics/box2dweb/Box2DModuleGJMod.js` — bonk's patched Box2D
* `js/SafeTrig.js` — the rounded trig the engine depends on
* `Bonkverse/ReplayRenderer` — headless-harness technique (`build-core.mjs`,
  `wrap-box2d.mjs`, `physics-loader.js`) and a decoded real replay used as the
  ground-truth starting state for `engine/maps/volleyball.json`
* `pixi.js-legacy@5.3.12` (`@pixi/canvas-renderer`, `@pixi/canvas-graphics`) —
  the Canvas backend bonk's own renderer runs on here
* `@napi-rs/canvas` — native canvas/SVG rasteriser used by the headless shim
