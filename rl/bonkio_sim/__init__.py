"""
bonkio_sim — Python entry point for the bonk.io physics simulator.

The physics is bonk.io's own engine, running in Node; this package is a thin,
installable client. It ships no client files: it needs a checkout of the
simulator repository that has been vendored (`npm install && npm run fetch`).

    import bonkio_sim
    env = bonkio_sim.make("classic")            # or make("f"), make("v"), ...
    obs, info = env.reset()
    obs, rew, terminated, truncated, info = env.step([0])

Look for the checkout in this order:
  1. $BONKIO_SIM_ROOT
  2. the repo this file was installed from (editable / in-tree installs)
  3. $BONKIO_SIM_HOME
  4. ./ , ./bonkio-sim , $HOME/bonkio-sim
"""

from __future__ import annotations

import os
from pathlib import Path

__all__ = ["make", "BonkGymEnv", "BonkEnv", "find_root", "ACTION_NAMES", "N_ACTIONS", "MODES"]

from ._root import find_root
from .env import BonkEnv, BonkGymEnv, make, ACTION_NAMES, N_ACTIONS, MODES


