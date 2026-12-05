"""Volleyball eval: head-to-head point record of a checkpoint vs the scripted bot.

  python3 rl/eval_volley.py --ckpt rl/checkpoints/volley3.pt --rallies 60
"""
import argparse, sys
from pathlib import Path
import numpy as np, torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from rl.bonkio_env import BonkEnv
from rl.train_ppo import Policy, N_ACTIONS, SHAPING_KEYS


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", default="rl/checkpoints/volley3.pt")
    ap.add_argument("--rallies", type=int, default=60)
    ap.add_argument("--envs", type=int, default=8)
    ap.add_argument("--stochastic", action="store_true", help="sample actions instead of argmax")
    a = ap.parse_args()

    env = BonkEnv(num_envs=a.envs, num_players=2, learners=1, arena="real",
                  max_ticks=600, frame_skip=1, seed=99, objective="volley")
    blob = torch.load(a.ckpt, map_location="cpu")
    policy = Policy(env.obs_dim, N_ACTIONS)
    policy.load_state_dict(blob.get("model", blob))
    policy.eval()
    obs, _ = env.reset()

    won = lost = rallies = 0
    while rallies < a.rallies:
        with torch.no_grad():
            logits, _ = policy(torch.as_tensor(obs))
            act = (torch.distributions.Categorical(logits=logits).sample()
                   if a.stochastic else logits.argmax(-1))
        obs, rew, done, info = env.step(act.numpy().reshape(a.envs, 1))
        for e, inf in enumerate(info):
            b = (inf or {}).get("ball") or {}
            if b.get("landed"):
                my = 1 if env.teams[e][0] == 3 else -1
                if int(b["landedHalf"]) == my:
                    won += 1
                else:
                    lost += 1
                rallies += 1
    env.close()
    print(f"{rallies} rallies vs the scripted bot: won {won}, lost {lost} "
          f"({100.0 * won / max(1, rallies):.0f}% of points)")


if __name__ == "__main__":
    main()
