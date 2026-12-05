"""
rl/evaluate.py — score a checkpoint against the scripted bots.

    python3 rl/evaluate.py --ckpt rl/checkpoints/main.pt --episodes 64

Reports win rate, survival time, elimination rate and which action mix the policy
settles into. Also usable as a template for benchmarking any policy that speaks
the BonkEnv interface (see rl/bonkio_env.py).
"""

from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path

import numpy as np
import torch

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from rl.bonkio_env import BonkEnv, ACTION_NAMES  # noqa: E402
from rl.train_ppo import Policy  # noqa: E402


@torch.no_grad()
def run(policy: Policy, env: BonkEnv, episodes: int, deterministic=True) -> dict:
    obs, _ = env.reset()
    wins, rets, surv = [], [], []
    quit_ = []
    actions = Counter()
    ep_ret = np.zeros(env.num_envs)
    alloc = np.zeros(env.num_envs)
    kills = 0
    for _ in range(int(env._max_ticks / env.frame_skip) * 4):
        a, _, _ = policy.act(torch.as_tensor(obs), deterministic=deterministic)
        for v in a.numpy():
            actions[ACTION_NAMES[int(v)]] += 1
        obs, rew, done, info = env.step(a.numpy())
        ep_ret += rew
        for e, inf in enumerate(info):
            if not inf:
                continue
            alloc[e] += 1 if inf.get("alive", 8) > 1 else 0
            if inf.get("roundOver"):
                wins.append(inf.get("winner") == 0)
                rets.append(float(ep_ret[e]))
                surv.append(alloc[e] * env.frame_skip / 30.0)
                ep_ret[e] = 0.0
                alloc[e] = 0.0
        if len(wins) >= episodes:
            break
    total_act = sum(actions.values()) or 1
    return {
        "episodes": len(wins),
        "win_rate": float(np.mean(wins)) if wins else 0.0,
        "mean_return": float(np.mean(rets)) if rets else 0.0,
        "mean_survival_s": float(np.mean(surv)) if surv else 0.0,
        "action_mix": {k: round(v / total_act, 3) for k, v in actions.most_common()},
        "chance_win_rate": round(1.0 / env.num_players, 3),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", default="rl/checkpoints/main.pt")
    ap.add_argument("--episodes", type=int, default=64)
    ap.add_argument("--envs", type=int, default=16)
    ap.add_argument("--players", type=int, default=8)
    ap.add_argument("--arenas", default="classic,island,pillars,spinner,deathbowl")
    ap.add_argument("--max-ticks", type=int, default=1800)
    ap.add_argument("--stochastic", action="store_true")
    ap.add_argument("--out", default="runs/eval.json")
    args = ap.parse_args()

    ck = torch.load(args.ckpt, map_location="cpu", weights_only=False)
    policy = Policy(ck["obs_dim"], ck["n_actions"])
    policy.load_state_dict(ck["model"])
    policy.eval()

    env = BonkEnv(num_envs=args.envs, num_players=args.players, learners=1,
                  arena=[a.strip() for a in args.arenas.split(",")],
                  max_ticks=args.max_ticks, frame_skip=8)
    res = run(policy, env, args.episodes, deterministic=not args.stochastic)
    env.close()
    Path(args.out).parent.mkdir(exist_ok=True)
    Path(args.out).write_text(json.dumps(res, indent=2))
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
