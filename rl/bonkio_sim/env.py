"""
bonkio_sim.env — the env classes.

Two levels, same Node bridge underneath:

  BonkEnv      vectorised (M arenas x L learner slots). Native shape:
               reset() -> (obs, {})                  (gymnasium-style)
               step()  -> (obs, rew, done, infos)    <- 4-tuple, NOT gymnasium's 5

  BonkGymEnv   single arena, single learner, gymnasium's 5-tuple:
               reset(seed=None, options=None) -> (obs, info)
               step(action)                   -> (obs, rew, terminated, truncated, info)

`make()` picks one for you; `make(num_envs=16)` gives the vectorised form.
"""

from __future__ import annotations

from typing import Any

import numpy as np

from ._root import find_root

# gymnasium is optional: if it is installed, our env *is* a gymnasium.Env (so
# `gymnasium.utils.env_checker.check_env` and wrappers accept it). If it is not,
# we fall back to a plain object and the Box/Discrete stand-ins below.
try:                                    # pragma: no cover - depends on the install
    import gymnasium as _gym
    _EnvBase = _gym.Env
    _SpaceBox, _SpaceDiscrete = _gym.spaces.Box, _gym.spaces.Discrete
except Exception:
    _gym = None
    _EnvBase = object
    _SpaceBox = _SpaceDiscrete = None

#: The classic action set: index-compatible across every mode (a mode only ever
#: *appends* actions, and classic is the only one with 7). Mirrors engine/env_js.mjs.
ACTION_NAMES = ["noop", "left", "right", "up", "up+left", "up+right", "action"]

#: Every non-classic mode widens the action set to these 13, in this order.
ACTION_NAMES_FULL = ACTION_NAMES + [
    "action2", "action2+left", "action2+right", "action2+up", "action2+down", "down",
]

N_ACTIONS = len(ACTION_NAMES)
N_ACTIONS_FULL = len(ACTION_NAMES_FULL)

#: Gamemodes, with the (observation size, action count) the engine reports for
#: them. Kept here so `bonkio_sim.MODES` is readable without spawning Node; the
#: test `tests/test_python_pkg.py` asserts these against live envs, so they
#: cannot silently drift.
MODES: dict[str, dict[str, int]] = {
    "classic": {"obs": 76, "actions": 7},
    "sp":      {"obs": 84, "actions": 13},
    "ard":     {"obs": 90, "actions": 13},
    "ar":      {"obs": 90, "actions": 13},
    "v":       {"obs": 80, "actions": 13},
    "f":       {"obs": 86, "actions": 13},
}


def _env_class():
    """The repo's low-level client class (rl/bonkio_env.py), imported via its root."""
    import importlib.util
    import sys

    root = find_root()
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    try:
        from rl.bonkio_env import BonkEnv as _Base
    except Exception:  # unusual layouts / a foreign `rl` package shadowing ours
        spec = importlib.util.spec_from_file_location("_bonk_bridge_client", root / "rl" / "bonkio_env.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod.BonkEnv
    return _Base


class BonkEnv:
    """Vectorised bonk.io env: factory for the repo's client (identical API)."""

    def __new__(cls, *a, **kw):
        if cls is BonkEnv:
            return _env_class()(*a, **kw)
        return super().__new__(cls)


class BonkGymEnv(_EnvBase):
    """One arena, one learner, gymnasium's 5-tuple. Everything else forwards to BonkEnv."""

    metadata = {"render_modes": []}

    def __init__(
        self,
        mode: str = "classic",
        arena: str | None = None,
        num_players: int = 2,
        frame_skip: int = 8,
        max_ticks: int = 30 * 120,
        seed: int | None = None,
        reward: dict[str, float] | None = None,
        bot: dict[str, float] | None = None,
        render_mode: str | None = None,   # accepted, ignored: no pixel env in Python
        **kw: Any,
    ):
        if _gym is not None:
            super().__init__()          # gymnasium.Env
            self.render_mode = render_mode
        if mode not in MODES:
            raise ValueError(f"unknown mode {mode!r}; choose from {sorted(MODES)}")
        self.mode = mode
        self.render_mode = render_mode
        self.meta = {
            "mode": mode,
            "actions": ACTION_NAMES,
            "description": "bonk.io physics simulator — one learner vs scripted bots",
        }
        # kept so `reset(seed=...)` can rebuild the Node env: the physics seed is
        # fixed at construction, and gymnasium's checker requires reseeding to
        # actually change the run.
        self._ctor = dict(
            num_envs=1, num_players=num_players, learners=1, mode=mode, arena=arena,
            frame_skip=frame_skip, max_ticks=max_ticks, seed=seed, reward=reward, bot=bot, **kw,
        )
        # `mode=` is what selects a gamemode (map + action table + obs extras).
        # `arena=` only picks a map *inside* the classic mode, so passing a mode
        # name there silently gives you classic — 76 obs, 7 actions, no error.
        self._env = _env_class()(
            num_envs=1,
            num_players=num_players,
            learners=1,
            mode=mode,
            arena=arena,
            frame_skip=frame_skip,
            max_ticks=max_ticks,
            seed=seed,
            reward=reward,
            bot=bot,
            **kw,
        )
        if _gym is not None:
            self.observation_space = _SpaceBox(-np.inf, np.inf, (self._env.obs_dim,), np.float32)
            self.action_space = _SpaceDiscrete(self._env.n_actions)
        else:
            self.observation_space = _Box(self._env.obs_dim)
            self.action_space = _Discrete(self._env.n_actions)
        self.action_names = (
            ACTION_NAMES if self._env.n_actions == N_ACTIONS else ACTION_NAMES_FULL[: self._env.n_actions]
        )

    # ---- gymnasium surface -------------------------------------------------
    def reset(self, *, seed: int | None = None, options: dict | None = None):
        # Keep gymnasium's rng bookkeeping happy (it probes `_np_random`). The
        # *physics* seed is set once at construction via `seed=`; this reseed
        # only affects our own space sampling.
        if _gym is not None:
            super().reset(seed=seed)
            if seed is not None and seed != self._ctor.get("seed"):
                # The physics runs in Node and is seeded once, at construction, so
                # the only honest way to reseed is to rebuild the bridge.
                self._ctor["seed"] = int(seed)
                self._env.close()
                self._env = _env_class()(**self._ctor)
        obs, info = self._env.reset()
        return obs[0].astype(np.float32, copy=False), dict(info or {})

    def step(self, action: int):
        obs, rew, done, infos = self._env.step([int(action)])
        info = dict(infos[0] or {})
        # Node auto-resets the arena, so a finished episode is `terminated`, and
        # the obs you get back is already the reset observation.
        return (
            obs[0].astype(np.float32, copy=False),
            float(rew[0]),
            bool(done[0]),
            False,
            info,
        )

    def render(self):
        raise NotImplementedError(
            "no pixel renderer in the Python env. Use engine/render_frames.mjs (Node) "
            "to write PNG/GIF frames, or env.snapshot() for state."
        )

    def close(self):
        self._env.close()

    # ---- escape hatches (state, not pixels) --------------------------------
    def snapshot(self) -> dict:
        return self._env.snapshot()

    def map(self) -> dict:
        return self._env.map()

    @property
    def obs_dim(self) -> int:
        return self._env.obs_dim

    @property
    def teams(self):
        return self._env.teams

    @property
    def unwrapped(self):
        # gymnasium's checker uses `env.unwrapped._np_random`; returning the
        # internal Node client here would hide the rng bookkeeping, so the
        # wrapped env *is* the unwrapped env, and the raw client is `.native`.
        return self

    @property
    def native(self):
        """The raw bridge client (vectorised, 4-tuple API)."""
        return self._env._env

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


class _Box:
    """Minimal stand-in for gymnasium.spaces.Box (no hard gymnasium dependency)."""

    def __init__(self, n: int, low: float = -np.inf, high: float = np.inf, dtype=np.float32):
        self.shape = (n,)
        self.low = np.full(n, low, dtype=dtype)
        self.high = np.full(n, high, dtype=dtype)
        self.dtype = dtype

    def contains(self, x) -> bool:
        x = np.asarray(x)
        return x.shape == self.shape and bool(np.all(np.isfinite(x)))

    def sample(self, rng: np.random.Generator | None = None):
        return (rng or np.random.default_rng()).uniform(-1, 1, size=self.shape).astype(self.dtype)

    def __repr__(self) -> str:
        return f"Box(shape={self.shape}, dtype={np.dtype(self.dtype).name})"


class _Discrete:
    """Minimal stand-in for gymnasium.spaces.Discrete."""

    def __init__(self, n: int):
        self.n = int(n)
        self.shape = ()

    def contains(self, x) -> bool:
        return isinstance(x, (int, np.integer)) and 0 <= int(x) < self.n

    def sample(self, rng: np.random.Generator | None = None) -> int:
        return int((rng or np.random.default_rng()).integers(self.n))

    def __repr__(self) -> str:
        return f"Discrete({self.n})"


def make(
    mode: str = "classic",
    *,
    num_envs: int = 1,
    learners: int = 1,
    num_players: int = 2,
    arena: str | None = None,
    **kw: Any,
):
    """One call to build an env.

        bonkio_sim.make()                    -> single arena, gymnasium 5-tuple
        bonkio_sim.make(num_envs=16)         -> vectorised BonkEnv (4-tuple)
        bonkio_sim.make("f", max_ticks=900)  -> football
    """
    if num_envs == 1 and learners == 1:
        return BonkGymEnv(mode=mode, num_players=num_players, arena=arena, **kw)
    return BonkEnv(
        num_envs=num_envs,
        num_players=num_players,
        learners=learners,
        arena=arena or mode,
        **kw,
    )
