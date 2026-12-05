# Gamemodes: grapple, death arrows, arrows, VTOL and football

Status: **playable and trainable**. Every mode runs on bonk.io's real physics
core with its own test map, a widened action space and a widened observation.

```bash
node server.mjs                       # footer: grapple / death arrows / arrows / VTOL / football tests
python3 -m rl.train_ppo --mode sp     # grapple
python3 -m rl.train_ppo --mode ard    # death arrows
python3 -m rl.train_ppo --mode ar     # arrows
python3 -m rl.train_ppo --mode v      # VTOL
python3 -m rl.train_ppo --mode f --players 6   # football (needs >= 3v3 to score)
```

## Why there was work to do at all

The engine core already implements every mode. What was missing was on our side:

| layer | before | now |
|---|---|---|
| action space | 7 actions, no special key | 13 actions per mode (`action2` = Z, plus `down`) |
| observation | no rotation, no grapple state, no arrows | +8 (grapple) / +14 (arrows) features |
| map | classic arenas only | per-mode test arenas (`engine/modes.mjs`) |
| bridge/trainer | reported the module's 76/7 defaults | reports the env's real sizes |
| live player | no mode arenas | footer buttons + Z already mapped to `action2` |

The frozen volleyball policy is untouched: `mode` unset keeps 76 observations and
7 actions exactly (asserted by a test).

## Action space (all mode arenas)

```
0 noop   1 left   2 right   3 up   4 up+left   5 up+right   6 heavy(X)
7 special(Z)   8 special+left   9 special+right   10 special+up
11 special+down   12 down
```

The special key's meaning is the mode's:
* **grapple (`sp`)** — hold Z to grapple the nearest body within ~10 units.
* **arrows (`ar`/`ard`)** — hold Z to draw (charge + aim with left/right),
  **release to fire**. Release-to-fire is in bonk's own code
  (`dump_step.js:923`): while Z is held `ds` charges and `da` turns, and letting
  go calls the spawn function.

## Test maps

Both are authored (deterministic, tiny) and deliberately unlike `classic`, so a
policy cannot coast on muscle memory from another map.

### Grapple — `grapple_test`
Single wide platform floating mid-stage, two tall side pillars, one low ledge.
**Open above, no ceiling.** Player collisions **on** (`ms.nc = false`). Spawns on
the platform, 12 units either side of centre. The pillars and the platform's
underside are the swing anchors.

### Death arrows — `death_arrows_test`
Fully enclosed: floor, ceiling and both side walls. Large (the whole stage).
**No player collisions** (`ms.nc = true`). Five small bouncy pads (`re = 1.0`)
poking out of the floor, five static shelves at three heights, and four spawns at
**mixed heights** — two on the floor, one on the mid shelf, one hugging the
ceiling.

### Arrows — `arrows_test`
Open, no ceiling: two wide plates with a gap between them, a low shelf in the
gap, and two raised back corners. Player collisions on.

## Mechanics, verified

| behaviour | result |
|---|---|
| grapple creates a real distance joint | ✅ `swing = {b, p, l}` on the disc |
| grapple reach | ~10 world units around the disc (bonk queries a ±10 AABB) |
| grapple changes the trajectory | ✅ swings when off to the side of the anchor (Δ≈1.5 units) |
| grapple hanging straight below the anchor | no difference — the rope is exactly at rest (correct for a distance joint) |
| holding Z draws an arrow | ✅ `ds` charges |
| releasing Z fires | ✅ projectile spawns with velocity ≈ (25, ~0) |
| `ard` arrow kills | ✅ enemy disc dies on impact |
| `ar` arrow does not kill | ✅ same hit, target survives |
| arrows are drawn by the renderer | ✅ bonk's own `CanvasHandler` draws the projectile |

## Observation block

Appended after the existing 76 features, so the old layout is a prefix.

* `rotation` (4) — angle, angular velocity, cos, sin
* `swing` (4) — grappling?, anchor offset x/y in the disc's frame, rope length
* `projectiles` (8) — nearest *enemy* arrow: offset, velocity, distance, ticks
  left, present flag
* `selfArrows` (2) — how many of my arrows are live

Grapple env: 76 + 8 = **84**. Arrow envs: 76 + 14 = **90**.

## Tests

`tests/test_modes.mjs` (13 tests) covers the map specs, both mechanics, the
kill/no-kill difference between `ard` and `ar`, the env's action/obs sizing, and
that a 600-tick grapple episode and a 400-tick arrow episode stay finite. It also
pins the frozen volleyball layout at 76 obs / 7 actions.

## Known limits of this batch

* **Grapple only anchors to bodies within ~10 units** — this is bonk's rule, not a
  bug, but it means a grapple map needs anchors spread through the space the
  player can reach.
* **Hands-free flying is not modelled** — real `sp` play also lets a player hold
  to swing while airborne indefinitely; that emerges from the joint, not from
  extra code, and needs a longer trained run to judge.
* **VTOL and football** are in `docs/MODES_VF.md` (they are mechanically different
  enough — a jet rig and a whole separate physics implementation — to have their
  own page).
