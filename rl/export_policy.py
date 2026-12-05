"""Export the trained policy MLP to JSON for the renderer (no torch at draw time)."""
import argparse, json, sys, torch
sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parents[1]))
from pathlib import Path
from rl.train_ppo import Policy

ap = argparse.ArgumentParser()
ap.add_argument("--ckpt", default="rl/checkpoints/dribble2.pt")
ap.add_argument("--out", default="runs/dribble_policy.json")
a = ap.parse_args()
blob = torch.load(a.ckpt, map_location="cpu", weights_only=False)
sd = blob.get("model", blob)
layers = []
names = [k for k in sd if k.endswith(".weight")]
for k in names:
    layers.append({"W": sd[k].tolist(), "b": sd[k.replace(".weight", ".bias")].tolist()})
# `mode` travels with the policy so the renderer/live player know which action
# table the output head is indexed by (7 = classic, 13 = grapple/arrows).
out = {"layers": layers, "act": "relu",
       "mode": blob.get("mode"), "obs_dim": blob.get("obs_dim"),
       "n_actions": blob.get("n_actions")}
Path(a.out).write_text(json.dumps(out))
print("exported", len(layers), "layers ->", a.out, [len(l["b"]) for l in layers],
      "| mode:", out["mode"], "obs:", out["obs_dim"], "actions:", out["n_actions"])
