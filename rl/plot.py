"""
rl/plot.py — turn runs/metrics_*.csv into a learning-curve PNG.

    python3 rl/plot.py --tag main
"""
from __future__ import annotations

import argparse
import csv
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

ROOT = Path(__file__).resolve().parent.parent


def load(tag: str) -> list[dict]:
    p = ROOT / "runs" / f"metrics_{tag}.csv"
    if not p.exists():
        raise SystemExit(f"no metrics at {p}")
    with p.open() as f:
        return list(csv.DictReader(f))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tag", default="main")
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    rows = load(args.tag)
    if not rows:
        raise SystemExit("metrics file is empty")
    upd = [int(r["update"]) for r in rows]
    ev = [(int(r["update"]), float(r["eval_win_rate"])) for r in rows if "eval_win_rate" in r]

    plt.rcParams.update({
        "figure.facecolor": "#14161c", "axes.facecolor": "#161a22",
        "axes.edgecolor": "#2c3140", "text.color": "#e6e9f0",
        "axes.labelcolor": "#c7cedd", "xtick.color": "#8b93a7", "ytick.color": "#8b93a7",
        "grid.color": "#242a36", "font.size": 9,
    })
    fig, ax = plt.subplots(2, 2, figsize=(11, 6.4))
    fig.suptitle(f"bonk.io sim — PPO ({args.tag})", color="#e6e9f0", fontsize=12)

    a = ax[0][0]
    a.plot(upd, [float(r["win_rate_train"]) for r in rows], color="#4dd6c1", lw=1.2, label="train win rate")
    if ev:
        a.plot([u for u, _ in ev], [w for _, w in ev], color="#ffd166", lw=1.6, marker="o", ms=3, label="greedy eval")
    a.set_title("win rate vs chance"); a.set_ylim(0, 1); a.grid(alpha=.5); a.legend(frameon=False, fontsize=8)
    a.set_xlabel("update"); a.set_ylabel("win rate")

    b = ax[0][1]
    b.plot(upd, [float(r["mean_round_return"]) for r in rows], color="#7aa2ff", lw=1.2)
    b.axhline(0, color="#3a4152", lw=1, ls="--")
    b.set_title("mean episode return (rolling)"); b.grid(alpha=.5)
    b.set_xlabel("update"); b.set_ylabel("return")

    c = ax[1][0]
    if ev:
        c.plot([u for u, _ in ev], [float(dict(ev)[u] and 0) for u in dict(ev)], alpha=0)  # keep scale
    c.plot(upd, [float(r["eval_survival_s"]) for r in rows], color="#c58bff", lw=1.4)
    c.set_title("greedy survival time"); c.grid(alpha=.5)
    c.set_xlabel("update"); c.set_ylabel("seconds")

    d = ax[1][1]
    d.plot(upd, [float(r["entropy"]) for r in rows], color="#ffb86b", lw=1.2, label="policy entropy")
    d.plot(upd, [float(r["env_steps_per_s"]) / 1500 for r in rows], color="#8ce99a", lw=1.0,
           label="throughput (k steps/s ÷1.5)")
    d.set_title("entropy & throughput"); d.grid(alpha=.5); d.legend(frameon=False, fontsize=8)
    d.set_xlabel("update")

    fig.tight_layout()
    out = Path(args.out) if args.out else ROOT / "runs" / f"learning_curves_{args.tag}.png"
    fig.savefig(out, dpi=150, facecolor=fig.get_facecolor())
    print("wrote", out)


if __name__ == "__main__":
    main()
