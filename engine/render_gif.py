"""Render a trace.json produced by engine/dump_frames.mjs into a GIF.

    node engine/dump_frames.mjs real 140 runs/trace_real.json
    python3 engine/render_gif.py runs/trace_real.json docs/demo_real.gif

Shape placement mirrors Physics.step() exactly:
    bx : corners = rotate((±w/2, ±h/2), shape.a) + shape.c   -> body transform
    ci : local centre = shape.c, radius shape.r              -> body transform
    po : vertices are already body-local; step() ignores po.c / po.a
    body transform: world = rotate(local, body.a) + body.p

Getting this wrong is what makes a real map look "broken": 28 of Volleyball's 40
shapes carry a centre offset and 19 carry their own rotation, so a renderer that
only honours body.a draws every panel on top of the body origin.
"""
import json
import math
import os
import sys

from PIL import Image, ImageDraw

SRC = sys.argv[1] if len(sys.argv) > 1 else "runs/trace.json"
OUT = sys.argv[2] if len(sys.argv) > 2 else "docs/demo.gif"
EVERY = int(sys.argv[3]) if len(sys.argv) > 3 else 3

tr = json.load(open(SRC))
W, H, PPM = tr["stage"]["w"], tr["stage"]["h"], tr["ppm"]
PPM_PX = 12.0                       # render pixels per world metre
cw, ch = int(W / PPM * PPM_PX), int(H / PPM * PPM_PX)
S = PPM_PX

BG = (13, 15, 20)
PAL = [(77, 214, 193), (122, 162, 255), (197, 139, 255), (255, 184, 107), (255, 123, 156)]


def rot(x, y, a):
    c, s = math.cos(a), math.sin(a)
    return (x * c - y * s, x * s + y * c)


def px(x, y):
    return (x * S, y * S)


def tint(col, alpha):
    c = ((col >> 16) & 255, (col >> 8) & 255, col & 255)
    return tuple(int(v * alpha + b * (1 - alpha)) for v, b in zip(c, BG))


def draw_body(d, body, want_np, alpha):
    bx, by = body["p"]
    ba = body.get("a", 0) or 0
    for fi in body.get("fx", []):
        fx = tr["fixtures"][fi]
        sh = tr["shapes"][fx["sh"]]
        if bool(fx.get("np")) != want_np:
            continue
        col = tint(fx.get("f", 0x77C6C1), alpha)

        if sh["type"] == "bx":
            hw, hh = sh["w"] / 2, sh["h"] / 2
            sx, sy = sh.get("a", 0) or 0, 0
            cx, cy = (sh.get("c") or [0, 0])[:2]
            local = []
            for corner in ((-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)):
                rx, ry = rot(corner[0], corner[1], sh.get("a", 0) or 0)
                local.append((rx + cx, ry + cy))
            world = [rot(p[0], p[1], ba) for p in local]
            d.polygon([px(bx + p[0], by + p[1]) for p in world], fill=col)

        elif sh["type"] == "ci":
            cx, cy = (sh.get("c") or [0, 0])[:2]
            wx, wy = rot(cx, cy, ba)
            ccx, ccy = px(bx + wx, by + wy)
            r = sh["r"] * S
            d.ellipse([ccx - r, ccy - r, ccx + r, ccy + r], fill=col)

        elif sh["type"] == "po":
            world = [rot(p[0], p[1], ba) for p in sh["v"]]
            d.polygon([px(bx + p[0], by + p[1]) for p in world], fill=col)


def render(fr):
    img = Image.new("RGB", (cw, ch), BG)
    stage = Image.new("RGB", (cw, ch), BG)     # everything is clipped to this
    d = ImageDraw.Draw(stage, "RGBA")

    # live poses when the trace carries them (moving platforms / ball), else the
    # round-start layout
    # NB: do not filter on body.p — bodies parked outside the stage often carry a
    # large shape centre offset that puts their panel back inside the court (the
    # "bg" body sits at y=175 but draws at y≈24). The canvas clip handles the rest.
    bodies = [b for b in (fr.get("bodies") or tr["bodies"]) if b and b.get("p")]
    for body in bodies:                      # decoration, dimmed
        draw_body(d, body, True, 0.34)
    for body in bodies:                      # solid colliders
        draw_body(d, body, False, 1.0)

    for idx, disc in enumerate(fr["discs"]):
        if not disc:
            continue
        cx, cy = px(disc["x"], disc["y"])
        r = 1.0 * S
        col = PAL[idx % len(PAL)]
        if disc["heavy"]:
            d.ellipse([cx - r * 1.3, cy - r * 1.3, cx + r * 1.3, cy + r * 1.3],
                      outline=(255, 90, 90), width=2)
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=col, outline=(11, 13, 18), width=2)
        d.line([cx, cy, cx + r * 0.6 * math.cos(disc["a"]), cy + r * 0.6 * math.sin(disc["a"])],
               fill=(255, 255, 255, 160), width=2)
        if disc["vigor"] < 1000:
            d.arc([cx - r * 1.35, cy - r * 1.35, cx + r * 1.35, cy + r * 1.35],
                  -90, -90 + 360 * disc["vigor"] / 1000, fill=(122, 162, 255), width=3)

    img.paste(stage, (0, 0))
    ImageDraw.Draw(img).text((10, 8), f"bonk.io sim - real engine - {tr['arena']} - t={fr['tick']}",
                             fill=(140, 150, 170))
    return img


frames = [render(fr) for i, fr in list(enumerate(tr["frames"]))[::EVERY]]
os.makedirs(os.path.dirname(OUT) or ".", exist_ok=True)
frames[0].save(OUT, save_all=True, append_images=frames[1:], duration=100, loop=0, optimize=True)
print(f"wrote {OUT} ({len(frames)} frames, {cw}x{ch})")
