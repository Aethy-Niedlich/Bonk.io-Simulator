"""Assemble bonk-renderer PNG frames into a looping GIF.

    python3 engine/pngs_to_gif.py <frames_dir> <out.gif> [fps]

Frames come from engine/render_frames.mjs (bonk.io's own CanvasHandler), so the
GIF is the real renderer's output, not a re-implementation.
"""
import sys, glob, os
from PIL import Image

SRC = sys.argv[1] if len(sys.argv) > 1 else "runs/bonk_frames"
OUT = sys.argv[2] if len(sys.argv) > 2 else "docs/demo_bonk.gif"
FPS = int(sys.argv[3]) if len(sys.argv) > 3 else 15

paths = sorted(glob.glob(os.path.join(SRC, "f*.png")))
if not paths:
    sys.exit(f"no frames in {SRC}")
imgs = [Image.open(p).convert("RGB") for p in paths]
os.makedirs(os.path.dirname(OUT) or ".", exist_ok=True)
imgs[0].save(OUT, save_all=True, append_images=imgs[1:],
             duration=int(round(1000 / FPS)), loop=0, optimize=True)
print(f"wrote {OUT} ({len(imgs)} frames, {imgs[0].size[0]}x{imgs[0].size[1]}, {FPS} fps)")
