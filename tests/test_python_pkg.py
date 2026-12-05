"""The Python entry point must stay honest.

These are the claims docs/EMBEDDING.md §2 makes, checked against a live engine:
the published per-mode sizes, the 5-tuple, and the `mode=` vs `arena=` trap.

    python3 tests/test_python_pkg.py        # part of `npm test`
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "rl"))

import bonkio_sim  # noqa: E402

failures: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    if cond:
        print(f"ok - {name}")
    else:
        failures.append(f"{name}: {detail}")
        print(f"NOT OK - {name} {detail}")


def main() -> int:
    check("find_root locates the checkout", bonkio_sim.find_root() == ROOT,
          f"got {bonkio_sim.find_root()}")

    # ── every documented mode reports the documented shape ──────────────────
    for mode, spec in bonkio_sim.MODES.items():
        env = bonkio_sim.make(mode)
        try:
            obs, _ = env.reset()
            ok_obs = obs.shape == (spec["obs"],)
            ok_act = env.action_space.n == spec["actions"]
            out = env.step(int(env.action_space.sample()))
            ok_5 = len(out) == 5
            check(f"mode {mode!r} -> obs {spec['obs']} / actions {spec['actions']}",
                  ok_obs and ok_act and ok_5,
                  f"obs {obs.shape}, acts {env.action_space.n}, step tuple {len(out)}")
        finally:
            env.close()

    # ── the trap: arena= must NOT be mistaken for mode= ─────────────────────
    env = bonkio_sim.make("classic", arena="f")     # looks like football, is not
    try:
        obs, _ = env.reset()
        check("arena= does not select a gamemode (documented trap)",
              obs.shape == (76,) and env.action_space.n == 7,
              f"obs {obs.shape}, acts {env.action_space.n}")
    finally:
        env.close()

    # ── the vector path: 4-tuple, unchanged ────────────────────────────────
    env = bonkio_sim.make(num_envs=2, num_players=4, mode="classic")
    try:
        obs, _ = env.reset()
        out = env.step([0, 0])
        check("vector env: reset -> (obs, info), step -> 4-tuple",
              obs.shape == (2, 76) and isinstance(out, tuple) and len(out) == 4,
              f"obs {obs.shape}, step tuple {len(out)}")
    finally:
        env.close()

    # ── seeding is actually forwarded to Node (it silently was not) ────────
    import numpy as np

    def run(seed: int):
        e = bonkio_sim.make("classic", seed=seed)
        e.reset()
        rows = [e.step(3)[0].copy() for _ in range(3)]
        e.close()
        return rows

    a, b = run(11), run(11)
    check("same seed on a fresh env reproduces",
          all(np.array_equal(x, y) for x, y in zip(a, b)),
          "episodes from the same ctor seed differed")

    if failures:
        print(f"\n# fail {len(failures)}")
        for f in failures:
            print(" -", f)
        return 1
    print("\n# pass")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
