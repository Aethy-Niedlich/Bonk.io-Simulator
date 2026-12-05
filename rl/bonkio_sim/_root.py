"""Where is the vendored bonkio-sim checkout?"""

from __future__ import annotations

import os
from pathlib import Path


def find_root(required: bool = True) -> Path | None:
    """Locate a vendored bonkio-sim checkout (the dir holding engine/ + package.json)."""
    cands: list[Path] = []
    if os.environ.get("BONKIO_SIM_ROOT"):
        cands.append(Path(os.environ["BONKIO_SIM_ROOT"]))
    # in-tree: <root>/rl/bonkio_sim/__init__.py
    cands.append(Path(__file__).resolve().parent.parent.parent)
    if os.environ.get("BONKIO_SIM_HOME"):
        cands.append(Path(os.environ["BONKIO_SIM_HOME"]))
    cands += [Path.cwd(), Path.cwd() / "bonkio-sim", Path.home() / "bonkio-sim"]

    tried = []
    for c in cands:
        c = c.resolve()
        tried.append(str(c))
        if (c / "engine" / "bridge.mjs").is_file() and (c / "engine" / "vendor" / "bonk-core.mjs").is_file():
            return c
    if required:
        raise RuntimeError(
            "could not find a vendored bonkio-sim checkout (looked in:\n  "
            + "\n  ".join(dict.fromkeys(tried))
            + "\n). Set BONKIO_SIM_ROOT to the repo root, and run `npm install && npm run fetch` there."
        )
    return None
