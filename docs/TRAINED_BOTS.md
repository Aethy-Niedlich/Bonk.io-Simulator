# Trained bots: what the policies actually do

Every number here comes from a real training run and a real rollout, measured
with `rl/eval_mode.py` (per-tick engine counters) and `rl/render_mode.mjs`
(frames drawn by bonk's own `CanvasHandler`). "Win rate" alone is not evidence:
see *Why win rate lies* below.

## Grapple (`sp`)

| run | return | win (eval) | rope ticks | real ropes | throws | travel/ep |
|-----|--------|-----------|-----------|-----------|--------|-----------|
| `sp1` | 10.8 | 1.00 | 66 % | **0 %** | **0** | 9.8 units |
| `sp2` | 30.2 | 0.92 | 32 % | **31.6 %** | **37 / 3000 ticks** | 479 units |

`sp2` rope length percentiles: p10 1.10, p50 **5.36**, p90 7.02, max **7.37**
units. `sp1` was pinned at exactly 1.00 units, which is the anchor of the
platform under its feet — it was holding Z while standing still, not grappling.

Render: `runs/sp2_grapple.gif` (150 frames), `runs/frames_sp2/`.
A single frame showing the rope: `runs/frames_sp2/f145.png`.

## Death arrows (`ard`)

| run | reward variant | win (eval) | round length | arrows/episode |
|-----|----------------|-----------|--------------|----------------|
| `ard1` | none (combat only) | 0.60 | 56.5 s | **0.4** |
| `ard2` | fire + draw, no charge | 1.00 | 7.3 s | **3.4** |
| `ard3` | charge-on-release, no draw | 0.60 | 33.6 s | 0.8 |
| `ard4` | draw 0.002 + charge-on-release | 0.83 | 14.7 s | 2.2 |

`ard2` is the keeper on the mechanic metric (3.4 arrows/episode, vs 0.4 for the
unshaped run — **8.5×**). Rendered: `runs/ard2_arrows.gif` (300 frames); an
arrow in flight is visible in `runs/frames_ard_final/f110.png` (blue shaft,
bottom centre).

The three variants are a clean lesson in reward design:

- `ard1` — combat only: holds the special key, never releases, 57 s standoffs.
- `ard3` — I removed the per-tick draw bonus and paid only on release: the
  policy never learned to press the key at all (0.8/episode). Dense signal
  first, correct signal second.
- `ard2`/`ard4` — both signals: 3.4 and 2.2/episode.

Stochastic rollouts (`--stochastic`) give 2.9 arrows/episode for both `ard2` and
`ard4`; at argmax the two policies differ more than their sampling behaviour.

`ard1` held the special key essentially all the time and almost never released,
so the bow almost never fired; its rounds were 57-second standoffs.

## VTOL (`v`)

| run | return | win (eval) | **thrust engaged** | in flyable band | kills (rendered) |
|-----|--------|-----------|--------------------|-----------------|------------------|
| `v1` | 4.83 | 1.00 | **0.0 %** | 100 % (incl. off-screen) | — |
| `v2` | 4.92 | 1.00 | **97.7 %** | 100 % | 12 in 4 rounds |

`v1` is the clearest example in this file of a metric lying: 100 % wins with the
jets **never fired**. Two causes, both fixed before `v2`:

1. The shaping's "airborne" test was `y < H - 1.5`, where `H` is the *bottom of
   the stage*, so a disc climbing off the top of the screen scored as airborne.
   It now requires the visible band (0 < y < H, 0 < x < W).
2. The scripted opponents used the grounded combat brain in an arena with no
   floor, so every bot plummeted within ~60 ticks and "winning" meant "falling
   more slowly". VTOL now has `vtolBotAction`, which climbs, dives and hunts.

`v2` result: a real dogfight. Render `runs/v2_vtol.gif` (90 frames); the policy
holds altitude, closes on the nearest rival and swings.

## Football (`f`)

Football needs 3v3 to be winnable at all (a defender's body fills the 13-unit
mouth at 1v1/2v2 — 0 goals in 8 episodes; 3v3 scores 8/8 with scripted play).

Football is also the one mode where the honest result is **"the objective is
wired up, the policy is not yet a scorer"**:

| run | shaping | contact ticks/ep | min dist | goals |
|-----|---------|------------------|----------|-------|
| `f4` | approach 0.06, touch 0.25 | 0 | 2.50 | 0 |
| `f5` | approach 0.06, touch 0.25 | 19 | 1.70 | 0 |
| `f9` | approach 0.30, touch 0.50 | **60** | 1.72 | 0 |
| `f10` | as `f9`, 1600 updates | 18 | 1.70 | 0 |

What changed between `f4` and `f9` is not luck, it is two bugs and then reward
density:

* **Goals were never paid.** The end-of-round branch returned before the goal was
  accounted for, and after moving it, goals landing on the engine-ended tick were
  still swallowed (`+8.03` became `−5.01`). A goal now pays, is recorded in
  `info.footballGoal`/`scores`, and **the match plays on** — a round per goal made
  every episode a deterministic loss at tick ~233, because the scripted attackers
  score before a fresh policy can travel 24 units.
* **The shaping read stale state.** `env.state` is the kickoff snapshot for
  football; the live state is `A.football.state`. Progress never registered.
* **Attribution.** `ballAdvance` paid every learner for any ball movement; the
  learner's team scored while the policy stood still because its scripted
  team-mate did the work. It is now gated on being within 2.4 units of the ball.
* **The spawn corner is a trap.** Holding a diagonal pins the disc at (65.4, 1.0),
  so `f7`/`f8` learned to stand at the wall. A `wallHug` penalty was added.

Env-level check that the objective is reachable: with varied actions the
learner's team scores **1–2 goals per 60 s match** on every seed, and with NOOP it
scores **0**.

**Honest status of `f10`:** reaches the ball (18 contact ticks, min distance 1.7)
but then parks against the end boards next to it instead of working it back out —
the same wall-camping failure the penalty was added to remove, now localised.
A scripted checklist policy scores in the same arena (`tests/test_modes_vf.mjs`
test 10), so this is a policy/exploration problem, not a broken objective. The
next thing to try is a curriculum: start the ball near the learner's own goal
mouth and push it out, instead of kickoff at centre.)

## Why win rate lies

Two independent ways a policy "wins" with the combat reward alone:

1. **Timeouts.** A round that reaches `max_ticks` is won by whoever is closest
   to the stage centre (`engine/env_js.mjs`, the timeout branch). Standing still
   in the middle is optimal. That is `sp1`'s 100 %: 600-tick timeouts with
   `deaths=0` and `alive=2`.
2. **Never using the mechanic.** `eliminate +1` / `win +3` are fully satisfiable
   without touching the mode's special key. Nothing in the reward pointed at the
   rope or the bow.

## The fix: per-mode shaping

`engine/env_js.mjs` now has a `modeScore` block that pays for the mechanic, on
top of the combat terms:

| mode | term | value | paid when |
|------|------|-------|-----------|
| `sp` | `grapple` | 0.01/tick | on a rope whose anchor is **≥ 1.0 units** away |
| `sp` | `grappleThrow` | 0.05 | first tick of a real rope |
| `sp` | `ropeSpeed` | 0.05·min(1, v/0.5) | the rope is actually moving you |
| `sp` | `ropeTravel` | 0.05·min(1, d/0.5) | you moved this tick |
| `ar`/`ard` | `arrowFire` + `arrowCharge` | 0.5 + 1.0·(ds/100) | a new arrow appears; strength = charge at release |
| `ar`/`ard` | `arrowHit` | 1.0 | your arrow killed someone |
| `ar`/`ard` | `arrowRange` | 0.005 | closing distance to the nearest enemy |

The `grappleMin = 1.0` threshold matters: standing on a platform and holding Z
grapples **that platform**, anchor 0.4 units away. A 4000-tick random probe gave
real anchors p10 1.0 / p50 1.46 / p90 2.2 / max 4.3, so 1.0 separates the
floor-hug from a real swing. Rewarding the floor-hug would have re-taught `sp1`.

`tests/test_shaping.mjs` (in `npm test`) now guards all three of these
properties directly, before any training time is spent:

- Paying **per tick of arrow draw** made "hold Z forever, never release" the
  best policy: 8.76 return, zero arrows. Payment must be on *release*.
- A `fire` bonus of 0.05 was too small to matter next to a dense approach term,
  and the trained policy fired 4 arrows in 600 ticks.

## Reproducing

```bash
# train
python3 -m rl.train_ppo --mode sp  --envs 24 --players 2 --updates 500 \
  --rollout 64 --frame-skip 4 --max-ticks 600 --entropy 0.03 --eval-every 25 --tag sp2
python3 -m rl.train_ppo --mode ard --envs 20 --players 4 --updates 400 \
  --rollout 64 --frame-skip 4 --max-ticks 600 --entropy 0.03 --eval-every 25 --tag ard3

# measure the mechanic (not the win rate)
python3 -m rl.eval_mode --ckpt rl/checkpoints/sp2.pt  --episodes 12
python3 -m rl.eval_mode --ckpt rl/checkpoints/ard3.pt --episodes 10

# VTOL / football
python3 -m rl.train_ppo --mode v --envs 16 --players 4 --updates 500 \
  --rollout 64 --frame-skip 4 --max-ticks 600 --entropy 0.03 --eval-every 25 --tag v2
python3 -m rl.train_ppo --mode f --envs 10 --players 6 --updates 1600 \
  --rollout 64 --frame-skip 4 --max-ticks 1800 --entropy 0.02 --eval-every 25 --tag f10
python3 -m rl.eval_mode --ckpt rl/checkpoints/v2.pt --episodes 12   # thrust/airborne/upright
python3 -m rl.eval_mode --ckpt rl/checkpoints/f9.pt --episodes 10   # goals/scores

# look at it
python3 rl/export_policy.py --ckpt rl/checkpoints/sp2.pt --out runs/sp2_policy.json
node rl/render_mode.mjs sp runs/sp2_policy.json 150 runs/frames_sp2 3 2
python3 rl/export_policy.py --ckpt rl/checkpoints/v2.pt --out runs/v2_policy.json
node rl/render_mode.mjs v runs/v2_policy.json 90 runs/frames_v2 3 4
python3 rl/export_policy.py --ckpt rl/checkpoints/f9.pt --out runs/f9_policy.json
node rl/render_mode.mjs f runs/f9_policy.json 90 runs/frames_f9 4 6
```

## Test coverage

`tests/test_shaping.mjs` asserts the three properties that the degenerate runs
violated:

1. a real swinger out-earns standing still (+5 return),
2. holding Z on the platform is worth *exactly* camping (floor-hug earns 0),
3. releasing the bow out-earns holding the key forever by 2×, and holding for a
   whole episode stays under 5 return.

`npm test` is 53 checks (17 engine + 6 render + 13 maps + 3 modes + 3 shaping + 11 VTOL/football).
