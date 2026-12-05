# Maps: importing a real bonk.io map, and what a gamemode actually models

Two different files can live in `engine/maps/`, and it matters which one you have:

| you have | what it is | how it loads |
|---|---|---|
| a **live dump** (`WDB_live_map.json`-style: `{m, s, physics, spawns, capZones}`) | the raw map exactly as the game served it — editor units, raw shape list | needs the importer, below |
| an **arena file** (`volleyball.json`, `weird_death_ball.json`) | already normalised to the engine's runtime world | drop-in: `arenaFromFile()` / any arena name |

So: **not** plain drag-and-drop for a live dump. A dump goes through
`engine/maps/import_map.mjs` once and the *output* is what the engine, the server
and the renderer use.

## Import a dump

```bash
node engine/maps/import_map.mjs /path/to/dump.json weird_death_ball
# or
npm run import:map -- /path/to/dump.json weird_death_ball
```

It prints what it found and, importantly, any **deliberate deviations** it had to
make:

```
imported "WeiRd DeAth BalL" (mode sp, dbid 80622)
  ! body "Base" pinned static (authored constant force is ~1e5 units/s^2)
  21 shapes, 21 fixtures, 9 bodies, 4 spawns, 2 cap zones
  -> engine/maps/weird_death_ball.json
```

The output keeps the map's real name (`"WeiRd DeAth BalL"`), the mode (`mm.mo`),
the game settings (`ms`) and the cap zones, and records deviations in
`deviations[]` so nothing is silently "fixed".

## The transform (this is the whole difficulty)

A dump is authored in **map units**: the 730 x 500 map-editor canvas, centred on
`(0,0)`. The engine's world is map units divided by `ppm`, corner-origin. The
importer applies, byte for byte, the transform the live client itself uses in
`Physics.createNewState` (`engine/vendor/bonk-core.mjs:2681-2745`):

```text
bodies   p  = (p + [730/2, 500/2]) / ppm     <- corner origin
         cf = cf / 30                        <- a per-TICK velocity delta (30 Hz)
         if body is static: cf = 0, lv = 0
shapes   c, w, h, r, v = / ppm               <- NO origin offset
joints   anchor points  = / ppm              <- NO origin offset
spawns   (x + 730/2) / ppm, (y + 500/2) / ppm
```

The asymmetry is real, not a bug: **bodies and spawns are corner-origin, shape
centres are not.** It is consistent with bonk's renderer, which draws
`world x ppm` onto a 730x500 canvas — a map's shapes occupy canvas pixels 0..730
while its bodies sit at canvas = spawn pixels.

Things that break if you get it wrong, in the order they bit us:

1. **No scaling at all** (import verbatim): disc radius is 1 and `ms.gd` (gravity)
   is 25, so players spawn inside the ceiling; ring-out (`y > 500/ppm`,
   `dump_step.js:4454`) kills all of them on tick 0 with death code `m:4`.
2. **Scaling everything, centre-origin**: the map builds, but the stage bounds are
   wrong — the floor ends ~40 m above the kill plane, so a player who slips
   through falls through the bottom of the world instead of dying under the floor.
3. **Scaling shapes but not bodies**, or offsetting shapes: the floor slab and the
   walkable surface separate, and everyone falls through the map on spawn.

`tests/test_maps.mjs` compares every imported body/shape against the raw dump and
against the client's formula, so these three failure modes are pinned.

## Gamemodes: what is modelled, what is metadata

The engine is the real bonk.io physics core, so *geometry, bodies, hazards and win
zones* are exact for any mode — a dump simulates as the map it is. Mode-specific
**player abilities** are a separate matter, and this table is measured, not
assumed (see "How this table was checked" below):

| mode | in the simulator |
|---|---|
| `b`, `bs` (classic) | fully modelled — move, jump, heavy/`a1a`, slamming, punching, hazards, cap zones |
| `sp` (grapple / death-ball) | **fully modelled, grapple included.** Hold the special key (`action2`, action 7-12) and bonk chooses the nearest body within 10 units and builds a `b2DistanceJoint` (`dump_step.js:958`, joint created at :714). Verified: a disc dropped below a platform and holding Z **hangs** (y settles at 31.56) instead of falling to its death. Vigor (`a1a`) is consumed while swinging and a swing breaks under a hard hit or below 500 vigor — all bonk's own rules, because it is bonk's code |
| `v` (VTOL) | modelled — the foot/wing fixtures are added by the engine for `mo: "v"`, and thrust is `(0, -0.8r)` per foot applied through the body's own axis |
| `ar` (arrows) | modelled — hold Z to draw, release to fire (`dump_step.js:923`); arrows do not kill |
| `ard` (death arrows) | same, and arrows kill on impact |
| `f` (football) | **a different physics implementation.** Mode `f` runs `FootballPhysics`, not `Physics.step()`: its own Box2D world, its own generated pitch (map geometry is ignored), fixed ppm 11, teams 2/3 only. The pitch can't be replaced by an imported map |

Also modelled, because they live in `step()` and not in our code: capture zones
(`ty` 0/1/>=2), keyframed map animations, deadly fixtures and ring-out bounds.

### How this table was checked

Not by reading the docs — the previous version of this table said the grapple was
*not* implemented, which was wrong in the opposite direction and would have
discouraged a whole mode. Each row was confirmed by driving the mode's own env and
inspecting the returned state (`disc.swing`, joint creation, trajectory diffs):

```bash
node tests/test_modes.mjs        # every registry mode builds, steps, and exposes its obs
node -e "…"                      # see "Verifying a mode" below
```

### Verifying a mode

The cheapest check that a mode's *mechanic* is really wired (rather than the map
merely loading) is a trajectory diff against the same arena with no input:

```bash
# grapple: with Z held the disc should NOT fall the same way it does idle
```
```js
import { createEngine, BonkArena, NOOP } from "./engine/bonk.mjs";
import { MODES, actionToInputFrom } from "./engine/modes.mjs";
const core = await createEngine();
const A = new BonkArena(core, { arena: MODES.sp.arena(), n: 1, teams: [0],
  gameSettings: { map: null, mo: "sp", bal: [], tea: false } });
A.reset();
A.state.discs[0].y += 6;                       // drop it away from the platform
const hold = actionToInputFrom(MODES.sp.actions, 7);
for (let t = 0; t < 30; t++) A.step([hold]);
console.log(A.state.discs[0].y);               // ~31.5 (hanging) vs death if idle
```

Two traps when writing probes like this, both hit while writing this section:

* the rope only attaches within 10 units of a body, so a disc dropped *far* below
  a platform never grapples and looks like a broken mechanic;
* a near-vertical short rope (length ≪ distance) exerts almost no horizontal force,
  and bonk's swing joint is `frequencyHz 2, dampingRatio 0` (`Physics.swingF/D`),
  so "the disc didn't move sideways" is not evidence either way. Drop it below the
  anchor and check that it hangs.

## Moving and spinning platforms

A platform with "path" motion becomes a joint of type `lpj` (a prismatic joint with
a motor, rebuilt every tick at `dump_step.js:562`); springs are `lsj`. The body must
be **dynamic** — a prismatic motor only drives dynamic bodies, so the same platform
authored as kinematic or static never moves (`0.00` units vs `6.01` in 30 ticks).

Importing these used to be silently wrong, which meant such a platform imported,
looked right, and simply never moved. The transform is now delegated to the
client's own `Physics.createNewState` rather than re-derived, and
`tests/test_joint_transform.mjs` compares the importer's output against the client
for all five joint types (`lpj`, `lsj`, `rv`, `p`, `d`).

## Play / render an imported map

Once imported, register it in `server.mjs`:

```js
export const MAP_ARENAS = { wdb: { label: "WeiRd DeAth BalL", mode: "sp" } };
```

That single line gives you a footer button, `GET /api/arena?name=wdb`, a
`/api/map` geometry payload and an `engine/render_frames.mjs wdb` target.
`MAP_ARENAS` entries are also **hands-off**: unlike the volleyball court (whose
goal zones are traps and get stripped), an imported map keeps its own cap zones,
because on this map the zones *are* the win condition — a `ty:2`/`ty:3` zone fires
when the **ball** (a phys body, not a player) touches it and kills every disc
whose team != `ty`.

```bash
curl "localhost:8080/api/arena?name=wdb&bots=3"
node engine/render_frames.mjs wdb 90 runs/bonk_wdb 3 "" 4
python3 engine/pngs_to_gif.py runs/bonk_wdb runs/wdb_sim.gif 15
```

## Case study: WeiRd DeAth BalL (dbid 80622, by jin0412)

21 shapes / 21 fixtures / 9 bodies / 4 spawns / 2 cap zones, ppm 12, `ms.gd = 25`.

| fact | value |
|---|---|
| stage | 60.83 x 41.67 world units (730 x 500 / 12) |
| spawns | `(4.17, 38.54) (22.08, 38.54) (38.75, 38.54) (56.67, 38.54)` |
| teams | from the zones: `ty:3` (blue, left) and `ty:2` (red, right) |
| win walls | bodies 2/3 — `"red win"` at x=-27.9, `"blue win"` at x=+88.75 (corner origin) |
| win rule | a zone fires when the ball touches it; every disc with `team != ty` dies (`m:3`), verified both ways |
| hazard | `DeathBall` (body 4, r 1.04, `fixtures[4].d = true`) — contact kills |
| death ball motion | no initial velocity, `cf.y = -10/30` per tick — weaker than gravity (20/30), so it settles onto the spawn platform at y ≈ 37.05 and rests there until someone hits it; a punch launches it (verified: 25 u/s and climbing) |
| boundary | walls at +-30.4, ceiling at y ≈ 4.2, floor slab ~1 unit above the kill plane at y = 41.67 |
| deviation | body 6 `Base` is authored dynamic with `cf.y = -99999`/tick (a saturating sentinel value, ≈ -3e6 units/s²), which drops the whole floor out of the world within 5 ticks *with no players on it*. The blob it came from is compressed out of the dump, so the intended motion is unrecoverable; it is pinned static and listed in `deviations[]` |

Rendered clip: `runs/wdb_sim.gif` (90 frames, bonk's own `CanvasHandler`).
Live screenshot: `runs/preview_wdb.png`.
