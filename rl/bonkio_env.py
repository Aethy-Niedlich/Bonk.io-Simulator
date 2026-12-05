"""
rl/bonkio_env.py — Python client for the bonk.io simulation.

The physics runs in Node (bonk.io's real, unmodified engine). This module spawns
one long-lived `engine/bridge.mjs` process and talks line-delimited JSON to it.

    from rl.bonkio_env import BonkEnv
    env = BonkEnv(num_envs=16, num_players=8, learners=1, arena="classic")
    obs, info = env.reset()
    obs, rew, done, trunc, info = env.step([2])     # one decision (8 physics ticks)
    print(env.snapshot())                           # player positions, heavy state
    env.close()

Design notes
  * Everything hot (stepping, obs building, rewards, auto-reset) is in Node, so
    only flat float arrays + small dicts cross the pipe.
  * `learners` slots are the learner's; every other slot is a scripted bot.
  * One decision holds the action for `frame_skip` physics ticks (default 8 =
    ~4 decisions/second at bonk's 30 Hz), which is how human reaction time maps
    onto the game.
  * Provide your own model by writing Qwen-3 style code against this interface.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any, Sequence

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
BRIDGE = ROOT / "engine" / "bridge.mjs"

#: Discrete action set exposed to the learner (must match engine/env_js.mjs).
ACTION_NAMES = ["noop", "left", "right", "jump", "jump+left", "jump+right", "heavy(X)"]
N_ACTIONS = len(ACTION_NAMES)


class BonkEnv:
    """Vectorised bonk.io environment (M arenas x N player slots)."""

    def __init__(
        self,
        num_envs: int = 1,
        num_players: int = 8,
        learners: int = 1,
        arena: str | Sequence[str] = "classic",
        max_ticks: int = 30 * 120,
        frame_skip: int = 8,
        team_mode: bool = False,
        reward: dict[str, float] | None = None,
        bot: dict[str, float] | None = None,
        gravity: float = 20.0,
        respawn: bool = False,
        seed: int | None = None,
        node: str = "node",
        goals_only: bool = False,
        serve: Sequence[float] | None = None,
        serve_sway: float = 6.0,
        objective: str | None = None,
        mode: str | None = None,
    ) -> None:
        # Volleyball: on maps with cap zones every slot can be a learner, so one
        # shared policy can drive both teams (see train_ppo.py --both-teams).

        self.num_envs = num_envs
        self.num_players = num_players
        self.learners = learners
        self.frame_skip = frame_skip
        self._rng = np.random.default_rng(seed)
        self._next_id = 1
        self._max_ticks = max_ticks

        cfg = {
            "numEnvs": num_envs,
            "numPlayers": num_players,
            "learners": learners,
            "arena": list(arena) if isinstance(arena, (list, tuple)) else arena,
            "maxTicks": max_ticks,
            "teamMode": team_mode,
            "gravity": gravity,
            "respawn": respawn,
            "spawnJitter": 2.0,
            "goalsOnly": goals_only,
            "serveSway": serve_sway,
            **({"objective": objective} if objective else {}),
            **({"mode": mode} if mode else {}),
            # Without this the Python env silently sampled a different arena
            # layout than a Node env built with the same seed.
            **(dict(seed=seed) if seed is not None else {}),
        }
        if serve:
            cfg["serve"] = list(serve)
        if reward:
            cfg["reward"] = reward
        if bot:
            cfg["bot"] = bot

        self._proc = subprocess.Popen(
            [node, str(BRIDGE)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, bufsize=1, cwd=str(ROOT),
        )
        hello = self._readline()
        if not hello.get("ok"):
            raise RuntimeError(f"bridge failed to start: {hello}")
        # The startup hello reports the module defaults; the *env's* real sizes
        # arrive with `make` (a gamemode widens both the observation and the
        # action space). Sizing the policy head from the hello is the bug that
        # made a grapple env report 76 obs / 7 actions and then reshape-fail.
        made = self._call(cmd="make", cfg=cfg)
        if not made.get("ok"):
            raise RuntimeError(f"make failed: {made}")
        self.obs_dim: int = made.get("dim", hello["dim"])
        self.n_actions: int = made.get("nact", hello.get("nact", N_ACTIONS))
        self.mode: str | None = made.get("mode")

    # ── plumbing ───────────────────────────────────────────────────────────
    def _readline(self) -> dict[str, Any]:
        assert self._proc.stdout is not None
        while True:
            line = self._proc.stdout.readline()
            if not line:
                err = self._proc.stderr.read() if self._proc.stderr else ""
                raise RuntimeError(f"bridge exited.\n{err}")
            line = line.strip()
            if line:
                return json.loads(line)

    def _call(self, **req: Any) -> dict[str, Any]:
        req["id"] = self._next_id
        self._next_id += 1
        assert self._proc.stdin is not None
        self._proc.stdin.write(json.dumps(req) + "\n")
        self._proc.stdin.flush()
        while True:
            res = self._readline()
            if res.get("id") == req["id"]:
                if not res.get("ok"):
                    raise RuntimeError(f"bridge error: {res.get('error')}")
                return res

    @staticmethod
    def _arr(obs: list[list[float]]) -> np.ndarray:
        return np.asarray(obs, dtype=np.float32)

    # ── gym-style API ──────────────────────────────────────────────────────
    def reset(self, **_kw) -> tuple[np.ndarray, dict]:
        res = self._call(cmd="reset")
        # rows are (arena, learner) pairs: one row per player that acts.
        return self._arr(res["obs"]).reshape(self.num_envs * self.learners, self.obs_dim), {}

    def step(self, actions: Sequence[int] | np.ndarray):
        acts = np.asarray(actions, dtype=np.int64).reshape(self.num_envs, self.learners)
        res = self._call(cmd="step", a=acts.tolist(), ff=self.frame_skip)
        # res["obs"] is one flat array per arena (arena-major, learner-minor).
        obs = np.asarray(res["obs"], dtype=np.float32).reshape(
            self.num_envs * self.learners, self.obs_dim)
        # reward/done arrive as (num_envs, learners): one row per arena, one
        # column per learner slot in that arena.
        rew = np.asarray(res["reward"], dtype=np.float32).reshape(
            self.num_envs, self.learners if self.learners > 1 else 1)
        if self.learners == 1:
            rew = rew[:, 0]
        done = np.asarray(res["done"], dtype=bool).reshape(
            self.num_envs, self.learners if self.learners > 1 else 1)
        if self.learners == 1:
            done = done[:, 0]
        infos = res["info"]
        # Auto-reset already happened in Node; `done` marks the finished episode
        # and obs is post-reset, so align with the Gymnasium convention.
        return obs, rew, done, [i or {} for i in infos]

    @property
    def teams(self) -> list[list[int]]:
        """Team id per slot per arena (e.g. [[2, 3], ...]) — who is on which side."""
        return self._call(cmd="teams")["teams"]

    def snapshot(self, env: int = 0) -> dict:
        return self._call(cmd="snapshot", e=env)["snap"]

    def map(self, env: int = 0) -> dict:
        return self._call(cmd="map", e=env)["map"]

    def close(self) -> None:
        try:
            if self._proc.stdin:
                self._proc.stdin.close()
            self._proc.terminate()
            self._proc.wait(timeout=5)
        except Exception:
            self._proc.kill()

    def __enter__(self) -> "BonkEnv":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


if __name__ == "__main__":
    env = BonkEnv(num_envs=4, num_players=8, arena=["classic", "island", "pillars", "deathbowl"])
    obs, _ = env.reset()
    print("obs_dim", obs.shape, "actions", ACTION_NAMES)
    total = np.zeros(4)
    for t in range(300):
        a = env._rng.integers(0, N_ACTIONS, size=4)
        obs, rew, done, info = env.step(a)
        total += rew
        if t % 60 == 0:
            snap = env.snapshot(0)
            alive = [d for d in snap["discs"] if d]
            print(f"t={t:4d} alive={len(alive)} reward={rew.ravel()}")
    print("mean return per env:", (total / 300).round(4))
    env.close()
