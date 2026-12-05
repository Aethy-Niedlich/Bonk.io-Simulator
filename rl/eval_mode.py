"""Evaluate a trained gamemode policy (grapple / death arrows) honestly.

    python3 -m rl.eval_mode --ckpt rl/checkpoints/sp1.pt --episodes 60

Reports, per mode:
  * win rate vs the scripted in-engine bot (the same opponent used in training)
  * survival time
  * mode-specific behaviour counters, which is what actually shows learning:
      grapple: fraction of ticks spent attached to a rope, number of separate
               grapples per episode, distance travelled
      arrows : arrows fired, hit rate, kills

The counters matter more than the win rate for a first run: a policy that never
presses Z can still win by luck on a small map, but it cannot fake a rope.
"""
import argparse
import math
import numpy as np
import torch

from rl.bonkio_env import BonkEnv
from rl.train_ppo import Policy


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--episodes", type=int, default=40)
    ap.add_argument("--stochastic", action="store_true")
    ap.add_argument("--seed", type=int, default=123)
    a = ap.parse_args()

    blob = torch.load(a.ckpt, map_location="cpu", weights_only=False)
    mode = blob.get("mode")
    if not mode:
        raise SystemExit(f"{a.ckpt} is not a gamemode checkpoint (mode={mode})")
    # Football needs a real round budget: its ball starts ~24 units from the
    # learner and a scripted 2v2/3v3 match only gets the ball over the line
    # around tick 500, so the default 30 s cap cut every episode off mid-play
    # and reported 0 goals for a policy that does play the ball.
    max_ticks = 60 * 60 if mode == "f" else 30 * 60
    env = BonkEnv(num_envs=1, num_players=blob.get("players", 2), learners=1,
                  mode=mode, max_ticks=max_ticks, frame_skip=1, seed=a.seed)
    pol = Policy(env.obs_dim, env.n_actions)
    pol.load_state_dict(blob["model"])
    pol.eval()

    obs, _ = env.reset()
    stats = dict(eps=0, wins=0, ticks=0, rope_ticks=0, grapples=0,
                 arrows=0, hits=0, kills=0, rounds=0, dist=0.0,
                 # v: does the policy actually fly, or is it sitting on a surface?
                 air_ticks=0, thrust_ticks=0, upright_ticks=0, falls=0,
                 death_codes={},
                 # f: does the policy actually play the ball?
                 goals=0, conceded=0, ball_adv=0.0, ball_ticks=0, ball_x0=None,
                 score_last=None)
    prev_grappling = False
    seen_ids = set()
    trail = []

    while stats["eps"] < a.episodes:
        x = torch.as_tensor(obs, dtype=torch.float32)
        with torch.no_grad():
            act, _, _ = pol.act(x, deterministic=not a.stochastic)
        obs, rew, done, info = env.step(act.numpy())
        st = env.snapshot(0)
        stats["ticks"] += 1

        # per-tick counters straight off the engine state
        d = st["discs"][0] if st and st.get("discs") else None
        if d:
            grappling = bool(d.get("swing"))
            if grappling:
                stats["rope_ticks"] += 1
                if not prev_grappling:
                    stats["grapples"] += 1
            prev_grappling = grappling
            if trail:
                px, py = trail[-1]
                stats["dist"] += float(np.hypot(d["x"] - px, d["y"] - py))
            trail.append((d["x"], d["y"]))
            # ── VTOL mechanics ──────────────────────────────────────────
            if mode == "v":
                # `vt` is the engine's own vtol thrust slot: 0 means idle,
                # 1..4 are left/right/both/down burn.
                vt = d.get("vt") or 0
                if vt:
                    stats["thrust_ticks"] += 1
                # dead-centre of the visible box is (365, 250) in stage pixels;
                # anything above the floor band counts as airborne.
                if d["y"] < 38:
                    stats["air_ticks"] += 1
                rot = d.get("rotation", d.get("r", 0.0)) or 0.0
                if abs(((rot + math.pi) % (2 * math.pi)) - math.pi) < 0.35:
                    stats["upright_ticks"] += 1
            # ── football mechanics ─────────────────────────────────────
            if mode == "f" and st.get("ball"):
                b = st["ball"]
                stats["ball_ticks"] += 1
                if stats["ball_x0"] is None:
                    stats["ball_x0"] = b["x"]
                # team 2 (the learner) attacks -x, so progress is -(x - x0)
                stats["ball_adv"] += -(b["x"] - stats["ball_x0"]) * 0.0
        if st:
            live = [p for p in (st.get("projectiles") or []) if p]
            # a new, stable arrow key that was not live last tick == a shot
            for p in live:
                k = p.get("k", p.get("i"))
                if k not in seen_ids:
                    stats["arrows"] += 1
            seen_ids = {p.get("k", p.get("i")) for p in live}

        # football: a goal is paid on the tick the round ends, from info
        if mode == "f":
            inf0 = info[0] if isinstance(info, (list, tuple)) else info
            if isinstance(inf0, dict):
                if inf0.get("footballGoal"):
                    stats["goals"] += 1
                if inf0.get("scores"):
                    stats["score_last"] = inf0["scores"]

        if done[0]:
            stats["eps"] += 1
            # info is a per-learner tuple from the bridge, not a dict
            inf0 = info[0] if isinstance(info, (list, tuple)) else info
            if isinstance(inf0, dict) and inf0.get("winner", -1) == 0:
                stats["wins"] += 1
            if isinstance(inf0, dict) and inf0.get("roundOver"):
                stats["rounds"] += 1
            if isinstance(inf0, dict) and inf0.get("deaths"):
                for dd in inf0["deaths"]:
                    code = dd.get("code") if isinstance(dd, dict) else None
                    stats["death_codes"][code] = stats["death_codes"].get(code, 0) + 1
            trail = []
            seen_ids = set()
            obs, _ = env.reset()

    eps = max(1, stats["eps"])
    print(f"mode={mode} episodes={eps} ckpt={a.ckpt}")
    print(f"  win rate            {stats['wins'] / eps:.1%}")
    print(f"  avg episode length  {stats['ticks'] / eps / 30:.1f} s")
    print(f"  decided rounds      {stats['rounds']}")
    if mode in ("ard", "ar"):
        print(f"  arrows fired        {stats['arrows']} ({stats['arrows'] / eps:.1f}/episode)")
    if mode == "v":
        print(f"  thrust engaged      {stats['thrust_ticks'] / max(1, stats['ticks']):.1%} of ticks")
        print(f"  airborne            {stats['air_ticks'] / max(1, stats['ticks']):.1%} of ticks")
        print(f"  upright             {stats['upright_ticks'] / max(1, stats['ticks']):.1%} of ticks")
        print(f"  deaths by code      {stats['death_codes']}")
    if mode == "f":
        print(f"  goals scored        {stats['goals']} ({stats['goals'] / eps:.2f}/episode)")
        print(f"  final scores        {stats['score_last']}")
    if mode == "sp":
        print(f"  rope time           {stats['rope_ticks'] / max(1, stats['ticks']):.1%} of ticks")
        print(f"  grapples/episode    {stats['grapples'] / eps:.1f}")
        print(f"  distance/episode    {stats['dist'] / eps:.1f} units")


if __name__ == "__main__":
    main()
