"""
rl/train_ppo.py — PPO baseline for the bonk.io simulation (PyTorch, CPU friendly).

    python3 rl/train_ppo.py --seconds 600 --envs 24

Learns one slot against `num_players-1` scripted bots. Metrics stream to
runs/metrics.csv (and runs/summary.json), checkpoints land in rl/checkpoints/.

Why PPO here: the action space is tiny (7 discrete), observations are a compact
vector and the engine gives unlimited data, so PPO is a strong, simple reference
point. Swap in anything else — the env is a plain gym-style object.
"""

from __future__ import annotations

import argparse
import os
import csv
import json
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
from torch.distributions import Categorical

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from rl.bonkio_env import BonkEnv  # noqa: E402  (N_ACTIONS is the legacy 7-action set;
# the policy head is sized from env.n_actions, which a gamemode may widen)

ROOT = Path(__file__).resolve().parent.parent
RUNS = ROOT / "runs"
CKPT = ROOT / "rl" / "checkpoints"


class Policy(nn.Module):
    """MLP policy. `side` adds a symmetric side input.

    In the volleyball task both teams share one policy, and each learner's obs is
    already written from *its own* side (x mirrored for team 2), so the network
    only needs to know which side it is on to interpret "ahead/behind".
    """

    def __init__(self, obs_dim: int, n_actions: int, hidden: int = 128, side: bool = False):
        super().__init__()
        self.side = side
        self.body = nn.Sequential(
            nn.Linear(obs_dim + (1 if side else 0), hidden), nn.Tanh(),
            nn.Linear(hidden, hidden), nn.Tanh(),
        )
        self.pi = nn.Linear(hidden, n_actions)
        self.v = nn.Linear(hidden, 1)
        for m in self.body:
            if isinstance(m, nn.Linear):
                nn.init.orthogonal_(m.weight, np.sqrt(2)); nn.init.zeros_(m.bias)
        nn.init.orthogonal_(self.pi.weight, 0.01); nn.init.zeros_(self.pi.bias)
        nn.init.orthogonal_(self.v.weight, 1.0); nn.init.zeros_(self.v.bias)

    def forward(self, x):
        h = self.body(x)
        return self.pi(h), self.v(h).squeeze(-1)

    @torch.no_grad()
    def act(self, x, deterministic=False):
        logits, v = self.forward(x)
        dist = Categorical(logits=logits)
        a = torch.argmax(logits, -1) if deterministic else dist.sample()
        return a, dist.log_prob(a), v


def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument("--envs", type=int, default=24)
    p.add_argument("--players", type=int, default=8)
    p.add_argument("--frame-skip", type=int, default=8)
    p.add_argument("--max-ticks", type=int, default=30 * 60)
    p.add_argument("--rollout", type=int, default=96, help="decisions per env per update")
    p.add_argument("--updates", type=int, default=10_000)
    p.add_argument("--seconds", type=float, default=600, help="wall-clock budget")
    p.add_argument("--epochs", type=int, default=4)
    p.add_argument("--minibatch", type=int, default=256)
    p.add_argument("--lr", type=float, default=3e-4)
    p.add_argument("--gamma", type=float, default=0.99)
    p.add_argument("--lam", type=float, default=0.95)
    p.add_argument("--clip", type=float, default=0.2)
    p.add_argument("--entropy", type=float, default=0.01)
    p.add_argument("--arenas", type=str, default="classic,island,pillars,spinner,deathbowl")
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--eval-every", type=int, default=10, help="updates between greedy evals")
    p.add_argument("--mode", type=str, default="",
                   help="gamemode from engine/modes.mjs: sp (grapple), ard (death arrows), ar")
    p.add_argument("--tag", type=str, default="ppo")
    # volleyball (cap-zone) knobs; ignored on arenas without goals
    p.add_argument("--goals-only", action="store_true",
                   help="end a volleyball episode only on a goal (not on a wipe-out)")
    p.add_argument("--volley-reward", type=float, default=5.0)
    p.add_argument("--conceded-reward", type=float, default=-5.0)
    p.add_argument("--zone-reward", type=float, default=0.02)
    p.add_argument("--both-teams", action="store_true",
                   help="volleyball: every slot is a learner (shared policy), teams alternate")
    p.add_argument("--point-reward", type=float, default=4.0)
    p.add_argument("--concede-reward", type=float, default=-4.0)
    p.add_argument("--adv-reward", type=float, default=1.0)
    p.add_argument("--dribble-reward", type=float, default=2.0,
                   help="pay per metre the ball gets closer to the dribble target")
    p.add_argument("--rally-reward", type=float, default=0.02,
                   help="paid per tick the ball is in the air (reward for keeping a rally alive)")
    p.add_argument("--possess-reward", type=float, default=0.01,
                   help="pay for the learner staying near the ball")
    p.add_argument("--stall-reward", type=float, default=-0.05,
                   help="charged per tick the ball makes no progress (kills the park-the-ball optimum)")
    p.add_argument("--objective", type=str, default=None,
                   help="'ball' zeroes the combat rewards; default infers from --goals-only")
    return p.parse_args()


SHAPING_KEYS = ("dribble", "possess", "stall", "touch", "adv")


def true_objective_return(env: BonkEnv) -> dict:
    """The task-relevant part of the reward, isolated from the shaping terms.

    The training reward is deliberately shaped (progress toward the target, a
    possession bonus, a stall charge). Those dwarf the +10 success payment, so a
    rising training return says "the shaping is being optimised", not "the task
    is being solved". This switches the dense terms off in-place so a greedy eval
    measures what is left: how often the ball is actually delivered.
    """
    saved = {k: env.reward.get(k, 0.0) for k in SHAPING_KEYS}
    for k in SHAPING_KEYS:
        env.reward[k] = 0.0
    return saved


def restore_objective(env: BonkEnv, saved: dict) -> None:
    for k, v in saved.items():
        env.reward[k] = v


@torch.no_grad()
@torch.no_grad()
def evaluate(policy: Policy, env: BonkEnv, min_rounds: int = 24) -> dict:
    """Greedy evaluation. Runs in the SAME env (arena auto-resets internally), so
    training can continue straight afterwards without rebuilding anything."""
    obs, _ = env.reset()
    wins, rets, surv, goals, conceded = [], [], [], [], []
    ball_succ = 0
    ep_ret = np.zeros(env.num_envs * env.learners)
    alloc = np.zeros(env.num_envs)          # decisions spent alive
    max_steps = int(env._max_ticks / env.frame_skip) + 5
    P = env.num_envs * env.learners
    side = None
    if getattr(policy, "side", False):
        side = torch.zeros(P, 1)
        for e in range(env.num_envs):
            for k in range(env.learners):
                side[e * env.learners + k, 0] = 1.0 if k % 2 == 0 else -1.0
    # measure the task, not the shaping: the dense terms are switched off for the
    # duration of the greedy eval and restored afterwards.
    saved_shaping = true_objective_return(env) if getattr(env, "objective", "") in ("dribble", "ball") else None
    for _ in range(max_steps * 3):
        x = torch.as_tensor(obs)
        if side is not None:
            x = torch.cat([x, side], dim=1)
        a, _, _ = policy.act(x, deterministic=True)
        obs, rew, done, info = env.step(a.numpy())
        ep_ret += np.asarray(rew).reshape(-1)
        for e, inf in enumerate(info):
            if not inf:
                continue
            alloc[e] += 1 if inf.get("alive", 8) > 1 else 0
            if (inf.get("ball") or {}).get("scored"):
                ball_succ += 1
            if inf.get("roundOver"):
                if len(wins) < 2 and os.environ.get("PPO_DEBUG"):
                    print(f"  [eval] roundOver e={e} winner={inf.get('winner')} "
                          f"alive={inf.get('alive')} tick={inf.get('tick')} "
                          f"deaths={len(inf.get('deaths') or [])}", flush=True)
                goals.append(inf.get("goals", 0)); conceded.append(inf.get("conceded", 0))
                wins.append(inf.get("winner") == 0)
                rets.append(float(np.sum(ep_ret[e * env.learners:(e + 1) * env.learners])))
                surv.append(alloc[e] * env.frame_skip / 30.0)
                ep_ret[e * env.learners:(e + 1) * env.learners] = 0.0
                alloc[e] = 0.0
        if len(wins) >= min_rounds:
            break
    if not wins:
        return {"eval_win_rate": 0.0, "eval_return": 0.0, "eval_survival_s": 0.0,
                "eval_goals": 0.0, "eval_conceded": 0.0}
    if saved_shaping is not None:
        restore_objective(env, saved_shaping)
    return {
        "eval_win_rate": float(np.mean(wins)),
        "eval_return": float(np.mean(rets)),
        "eval_survival_s": float(np.mean(surv)),
        "eval_rounds": len(wins),
        "eval_ball_success": float(ball_succ),
        "eval_goals": float(np.mean(goals)) if goals else 0.0,
        "eval_conceded": float(np.mean(conceded)) if conceded else 0.0,
    }


def main() -> None:
    args = parse_args()
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    RUNS.mkdir(exist_ok=True); CKPT.mkdir(parents=True, exist_ok=True)

    arenas = [a.strip() for a in args.arenas.split(",") if a.strip()]
    reward_cfg = {"volley": args.volley_reward, "conceded": args.conceded_reward,
                  "zone": args.zone_reward, "point": args.point_reward,
                  "concede": args.concede_reward, "adv": args.adv_reward,
                  "stall": args.stall_reward, "dribble": args.dribble_reward,
                  "possess": args.possess_reward, "rally": args.rally_reward}
    learners = args.players if args.both_teams else 1
    env = BonkEnv(
        num_envs=args.envs, num_players=args.players, learners=learners,
        arena=arenas, max_ticks=args.max_ticks, frame_skip=args.frame_skip, seed=args.seed,
        reward=reward_cfg, goals_only=args.goals_only,
        objective=args.objective or ("ball" if args.goals_only else "combat"),
        mode=args.mode or None,
    )

    obs_dim = env.obs_dim

    obs, _ = env.reset()
    LR = learners                                   # learners per arena
    R, L = args.envs, args.rollout
    # One network row per (arena, learner): every player of every arena acts
    # independently, sharing the same weights.
    # A gamemode widens both dims (grapple/arrows add actions and observations),
    # so the head is sized from the env's own report.
    n_actions = env.n_actions
    policy = Policy(obs_dim, n_actions, side=args.both_teams)
    opt = torch.optim.Adam(policy.parameters(), lr=args.lr, eps=1e-5)
    obs_t = torch.as_tensor(obs)                    # (envs*learners, obs_dim)
    P = R * LR
    assert obs_t.shape == (P, obs_dim), f"obs shape {tuple(obs_t.shape)} != {(P, obs_dim)}"
    side_t = torch.zeros(R, LR, 1)                  # team-3 slots are "forward"
    for e in range(R):
        for k in range(LR):
            side_t[e, k, 0] = 1.0 if (k % 2 == 0) else -1.0
    # one row per "sample" in the network batch == one row per arena here,
    # because all of an arena's learners share a single obs row.
    # One side bit per sample row: +1 for team 3 slots, -1 for team 2.
    side_flat = side_t.reshape(P, 1)

    metrics_path = RUNS / f"metrics_{args.tag}.csv"
    metrics_path.write_text("")            # header is written from the first row (see below)

    t_start = time.time()
    total_steps = 0
    ep_returns = np.zeros(R * LR); ep_done_count = 0; round_returns = []
    ball_success = 0; ball_dists = []; ball_touches = 0
    volley_won = 0; volley_lost = 0

    def info_team(e):
        """Team of the learner driving arena e (slot 0)."""
        try:
            return env.teams[e][0]
        except Exception:
            return 3
    rounds_train_won = 0; rounds_train = 0; goals_train = 0; conceded_train = 0
    surv_acc = np.zeros(R); surv_n = np.zeros(R)
    last_eval = {}

    print(f"PPO | mode={env.mode or 'classic'} obs_dim={obs_dim} actions={n_actions} envs={R} skip={args.frame_skip} "
          f"budget={args.seconds}s")

    for upd in range(1, args.updates + 1):
        # ── rollout ─────────────────────────────────────────────────────────
        # Every (arena, learner) pair is one training sample: with --both-teams
        # there are 4 per arena, one per player, all driven by the same policy.
        net_dim = obs_dim
        O = torch.zeros(L, P, net_dim); A = torch.zeros(L, P, dtype=torch.long)
        LP = torch.zeros(L, P); V = torch.zeros(L, P); RW = torch.zeros(L, P); DN = torch.zeros(L, P)
        for t in range(L):
            with torch.no_grad():
                net_in = obs_t if not policy.side else torch.cat([obs_t, side_flat], dim=1)
                logits, v = policy(net_in)
                dist = Categorical(logits=logits)
                a = dist.sample(); lp = dist.log_prob(a)
            O[t] = obs_t; A[t] = a; LP[t] = lp; V[t] = v
            obs, rew, done, info = env.step(a.numpy())
            obs_t = torch.as_tensor(obs)
            rw = torch.as_tensor(rew).reshape(P)
            rw = rw if LR > 1 else rw
            RW[t] = rw; DN[t] = torch.as_tensor(done.astype(np.float32)).reshape(P)
            ep_returns += np.asarray(rew).reshape(P) if LR > 1 else np.asarray(rew)
            total_steps += P
            for e, inf in enumerate(info):
                if not inf: continue
                surv_acc[e] += 1 if inf.get("alive", 8) > 1 else 0; surv_n[e] += 1
                if inf.get("roundOver"):
                    rounds_train += 1
                    round_returns.append(float(np.sum(ep_returns[e * LR:(e + 1) * LR])))
                    inf_e = info[e] if isinstance(info, (list, tuple)) else info
                    b = (inf_e or {}).get("ball") if isinstance(inf_e, dict) else None
                    if b:
                        if b.get("scored"):
                            ball_success += 1
                        if b.get("landed"):
                            # volleyball: did the ball land in THEIR half?
                            my = 1 if (info_team(e) == 3) else -1
                            if int(b.get("landedHalf", 0)) == my:
                                volley_won += 1
                            elif b.get("landedHalf"):
                                volley_lost += 1
                        if b.get("hitter", -1) >= 0:
                            ball_touches += 1
                    if inf.get("winner") == 0: rounds_train_won += 1
                    goals_train += inf.get("goals", 0)
                    conceded_train += inf.get("conceded", 0)
                    ep_returns[e * LR:(e + 1) * LR] = 0.0
                    ep_done_count += 1
                    surv_acc[e] = 0; surv_n[e] = 0

        # ── GAE ─────────────────────────────────────────────────────────────
        with torch.no_grad():
            net_in = obs_t if not policy.side else torch.cat([obs_t, side_flat], dim=1)
            _, last_v = policy(net_in)
            last_v = last_v.reshape(P)
        adv = torch.zeros(L, P); lastgaelam = torch.zeros(P)
        for t in reversed(range(L)):
            nextv = last_v if t == L - 1 else V[t + 1]
            nonterm = 1.0 - DN[t]
            delta = RW[t] + args.gamma * nextv * nonterm - V[t]
            lastgaelam = delta + args.gamma * args.lam * nonterm * lastgaelam
            adv[t] = lastgaelam
        ret = adv + V

        b_obs = O.reshape(-1, net_dim); b_act = A.reshape(-1)
        b_side = side_flat.unsqueeze(0).expand(L, P, 1).reshape(-1, 1)
        b_lp = LP.reshape(-1); b_adv = adv.reshape(-1); b_ret = ret.reshape(-1)
        b_adv = (b_adv - b_adv.mean()) / (b_adv.std() + 1e-8)

        # ── PPO update ──────────────────────────────────────────────────────
        pl = vl = ent = torch.tensor(0.0)
        n = b_obs.shape[0]
        for _ in range(args.epochs):
            idx = torch.randperm(n)
            for s in range(0, n, args.minibatch):
                mb = idx[s:s + args.minibatch]
                xs = b_obs[mb]
                if policy.side:
                    # side bit follows the row it belongs to: row i -> side[i % P]
                    xs = torch.cat([xs, b_side[mb]], dim=1)
                logits, v = policy(xs)
                dist = Categorical(logits=logits)
                lp = dist.log_prob(b_act[mb])
                ratio = (lp - b_lp[mb]).exp()
                s1 = ratio * b_adv[mb]
                s2 = torch.clamp(ratio, 1 - args.clip, 1 + args.clip) * b_adv[mb]
                pl = -torch.min(s1, s2).mean()
                vl = 0.5 * (v - b_ret[mb]).pow(2).mean()
                ent = dist.entropy().mean()
                loss = pl + 0.5 * vl - args.entropy * ent
                opt.zero_grad(); loss.backward()
                nn.utils.clip_grad_norm_(policy.parameters(), 0.5)
                opt.step()

        # ── eval + logging ──────────────────────────────────────────────────
        if upd % args.eval_every == 0 or upd == 1:
            last_eval = evaluate(policy, env)
            # evaluate() shares the env (which auto-resets), so just resync
            obs_t = torch.as_tensor(obs)

        wall = time.time() - t_start
        row = {
            "update": upd, "wall_s": round(wall, 1), "steps": total_steps,
            "env_steps_per_s": round(total_steps / max(wall, 1e-6), 0),
            "mean_return": round(float(ep_returns.mean()), 3),
            "mean_round_return": round(float(np.mean(round_returns[-50:])) if round_returns else 0.0, 3),
            "nonepisode_ticks": ep_done_count,
            "alive_frac": round(float(surv_acc.sum() / max(1, surv_n.sum())), 3),
            "win_rate_train": round(rounds_train_won / max(1, rounds_train), 3),
            "rounds_finished": rounds_train,
            "goals": goals_train, "conceded": conceded_train,
            "eval_win_rate": round(last_eval.get("eval_win_rate", 0.0), 3),
            "eval_return": round(last_eval.get("eval_return", 0.0), 3),
            "eval_survival_s": round(last_eval.get("eval_survival_s", 0.0), 2),
            "eval_ball_success": last_eval.get("eval_ball_success", 0),
            "policy_loss": round(float(pl), 4), "value_loss": round(float(vl), 4),
            "entropy": round(float(ent), 4),
            "ball_success": int(ball_success),
            "volley_won": int(volley_won), "volley_lost": int(volley_lost),
            "ball_dist": round(float(np.mean(ball_dists)) if ball_dists else 0.0, 2),
            "ball_touches": int(ball_touches),
        }
        with metrics_path.open("a", newline="") as f:
            w = csv.writer(f)
            if metrics_path.stat().st_size == 0:
                w.writerow(list(row.keys()))     # header == row order, always
            w.writerow(list(row.values()))
        if upd % 5 == 0 or upd == 1:
            print(" ".join(f"{k}={v}" for k, v in row.items() if k in
                  ("update", "wall_s", "env_steps_per_s", "mean_round_return", "eval_ball_success",
                   "win_rate_train", "eval_win_rate", "eval_survival_s", "entropy")))

        if wall > args.seconds:
            print(f"budget reached at update {upd} ({wall:.0f}s)")
            break

    torch.save({"model": policy.state_dict(), "obs_dim": obs_dim, "n_actions": n_actions,
                "mode": env.mode,
                "args": vars(args)}, CKPT / f"{args.tag}.pt")
    (RUNS / "summary.json").write_text(json.dumps({
        "tag": args.tag, "args": vars(args), "steps": total_steps,
        "wall_s": round(time.time() - t_start, 1),
        "final_eval": last_eval,
        "train_win_rate": rounds_train_won / max(1, rounds_train),
        "rounds_finished": rounds_train,
    }, indent=2))
    env.close()
    print(f"saved {CKPT / (args.tag + '.pt')}")


if __name__ == "__main__":
    main()
