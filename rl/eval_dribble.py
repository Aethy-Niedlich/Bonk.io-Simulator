"""Replay a trained checkpoint on the volleyball court and report ball progress.

  python3 rl/eval_dribble.py --ckpt rl/checkpoints/dribble.pt --episodes 12
"""
import argparse, sys
from pathlib import Path
import numpy as np, torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from rl.bonkio_env import BonkEnv
from rl.train_ppo import Policy, N_ACTIONS


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", default="rl/checkpoints/dribble.pt")
    ap.add_argument("--episodes", type=int, default=12)
    ap.add_argument("--envs", type=int, default=6)
    ap.add_argument("--seed", type=int, default=123)
    a = ap.parse_args()

    env = BonkEnv(num_envs=a.envs, num_players=2, learners=1, arena="real",
                  max_ticks=900, frame_skip=2, seed=a.seed, objective="dribble")
    policy = Policy(env.obs_dim, N_ACTIONS)
    blob = torch.load(a.ckpt, map_location="cpu")
    state = blob.get("model", blob) if isinstance(blob, dict) else blob
    policy.load_state_dict(state)
    policy.eval()

    obs, _ = env.reset()
    done_eps = 0
    succ = 0
    best, last = [], []
    ep_best = np.full(a.envs, 1e9)
    steps = 0
    while done_eps < a.episodes:
        with torch.no_grad():
            logits, _ = policy(torch.as_tensor(obs))
        act = logits.argmax(-1).numpy().reshape(a.envs, 1)
        obs, rew, done, info = env.step(act)
        steps += 1
        for e in range(a.envs):
            inf = info[e] if isinstance(info, (list, tuple)) else info
            b = (inf or {}).get("ball") or {}
            if b.get("targetDist") is not None:
                ep_best[e] = min(ep_best[e], b["targetDist"])
            if b.get("scored"):
                succ += 1
            if done[e].any():
                best.append(float(ep_best[e])); ep_best[e] = 1e9
                done_eps += 1
    env.close()
    print(f"greedy policy, {a.episodes} episodes ({steps} decisions):")
    print(f"  successes           {succ}")
    print(f"  mean best targetDist {np.mean(best):.1f} m  (starts ~18-24 m out)")
    print(f"  best episode        {np.min(best):.1f} m")


if __name__ == "__main__":
    main()
