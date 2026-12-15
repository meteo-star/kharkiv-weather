"""Backgrounds of the "Meteo Star · Glass" iPhone widget, made from the hero photos of the site.

For each family of the widget and each sky (time of day x cloud level) it writes one JPEG at 2x:
the photo cropped to the family, darkened under the words at the top as much as its light needs,
and the pane of frosted glass under the days already blurred and tinted in the picture.
iOS gives a widget no live blur of what lies behind it, so the glass is baked in here; the widget
draws only the thin rim of the pane and its words over the picture.

The panes must stand where the widget draws its rims: keep PANES in step with GLASS in the widget code.

    python scripts/widget-backgrounds.py              # writes assets/widget/<family>/<sky>.jpg
    python scripts/widget-backgrounds.py --sheet x.png  # also a contact sheet of all of them, to look at
"""
import argparse
from pathlib import Path
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
SCENES = ROOT / "assets" / "scenes"
OUT = ROOT / "assets" / "widget"
SCALE = 2
NAVY = (2, 6, 26)

# Family: size in points, the glass pane (x, y, width, height, corner span) and how the darkening of the top runs.
# The corner is the "concentric" one of iOS 27 at 8 pt inside the widget, a continuous curve: span is where it leaves the straight edge.
PANES = {
    "small": ((162, 162), (8, 94, 146, 60, 29.87), "down"),
    "medium": ((342, 162), (8, 96, 326, 58, 29.87), "across"),
    "large": ((342, 358), (8, 114, 326, 236, 29.5), "across"),
    "extraLarge": ((342, 554), (8, 114, 326, 432, 29.5), "across"),
}
# One continuous corner of iOS as cubic curves, for the corner at the origin with its edges along -y and -x, in shares of its span.
CORNER = [((0, -1),), ((0, -0.712), (0, -0.568), (-0.0489, -0.4132)), ((-0.1105, -0.2437), (-0.2437, -0.1105), (-0.4132, -0.0489)),
          ((-0.568, 0), (-0.712, 0), (-1, 0))]


def squircle(x, y, w, h, span, k):
    """The outline of a pane with continuous corners, as points k times larger, to fill as a polygon."""
    sx, sy = min(span, w / 2), min(span, h / 2)
    pts = []
    # bottom right, bottom left, top left, top right: each corner is the first one mirrored
    for cx, cy, mx, my, flip in ((x + w, y + h, 1, 1, False), (x, y + h, -1, 1, True), (x, y, -1, -1, False), (x + w, y, 1, -1, True)):
        seq = [CORNER[0][0]] + [p for seg in CORNER[1:] for p in seg]
        if flip:
            seq = list(reversed(seq))
        local = [(cx + mx * px * sx, cy + my * py * sy) for px, py in seq]
        pts.append(local[0])
        for i in range(1, len(local), 3):
            p0, c1, c2, p3 = pts[-1], local[i], local[i + 1], local[i + 2]
            for n in range(1, 13):
                t = n / 12
                u = 1 - t
                pts.append((u ** 3 * p0[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t ** 3 * p3[0],
                            u ** 3 * p0[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t ** 3 * p3[1]))
    return [(px * k, py * k) for px, py in pts]

# Each sky the widget asks for, from which photo. Night under thick clouds is the cloudy night with its moon
# kept out of the frame; the night with lightning is kept for thunderstorms alone.
SKIES = {f"{t}-{g}": f"{t}-{g}" for t in ("dawn", "day", "dusk", "night") for g in ("clear", "partly", "cloudy", "overcast")}
SKIES["night-overcast"] = "night-cloudy"
SKIES["night-storm"] = "night-overcast"
# Bright moons that must not stand under the words: their centre in the photo (1600x600) and a radius with their glow.
MOONS = {"night-clear": (548, 148, 70), "night-partly": (1060, 280, 90), "night-cloudy": (984, 232, 80)}
KEEP_OUT = {"night-overcast"}   # this sky crops the moon of its photo away in every family


def lin(c):
    c = c / 255
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def light(im, pct=None):
    """Relative luminance of a picture: its mean, or the given share of its pixels lies below the value."""
    px = sorted(0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b) for r, g, b in im.convert("RGB").resize((80, 40)).getdata())
    return sum(px) / len(px) if pct is None else px[int(len(px) * pct)]


def shade(L, lo, hi, target=0.10):
    """How much navy over a ground of light L keeps light words at about 4.5:1 or better."""
    return max(lo, min(hi, 1 - target / max(L, 1e-4)))


def frame_of(photo, sky, w, h):
    """The crop of the photo for a family: centred, or the nearest one that leaves a bright moon out."""
    W, H = photo.size
    cover = max(w / W, h / H)
    moon = MOONS.get(SKIES[sky]) if (sky in KEEP_OUT or SKIES[sky] in MOONS) else None
    for zoom in [1 + k * 0.05 for k in range(41)]:
        cw, ch = w / cover / zoom, h / cover / zoom
        best = None
        for i in range(41):
            x = (W - cw) * i / 40
            for j in range(11):
                y = (H - ch) * j / 10
                if moon:
                    mx, my, r = moon
                    nx, ny = min(max(mx, x), x + cw), min(max(my, y), y + ch)
                    if (nx - mx) ** 2 + (ny - my) ** 2 < r * r:
                        continue
                d = (x + cw / 2 - W / 2) ** 2 + (y + ch / 2 - H / 2) ** 2
                if best is None or d < best[0]:
                    best = (d, x, y)
        if best:
            _, x, y = best
            return photo.crop((round(x), round(y), round(x + cw), round(y + ch))).resize((w * SCALE, h * SCALE), Image.LANCZOS)
    raise SystemExit(f"{sky}: no crop leaves the moon out")


def make(sky, family):
    (w, h), (px, py, pw, ph, r), way = PANES[family]
    photo = Image.open(SCENES / f"{SKIES[sky]}.webp").convert("RGB")
    pic = frame_of(photo, sky, w, h)
    S = SCALE
    # The top: navy over the photo, as strong as the brightest part of the sky under the words needs.
    a = shade(light(pic.crop((0, 0, w * S, py * S)), 0.85), 0.25, 0.78)
    veil = Image.new("L", pic.size)
    d = ImageDraw.Draw(veil)
    if way == "down":
        for y in range(h * S):
            d.line([(0, y), (w * S, y)], fill=round(255 * a * (1 - 0.45 * min(1, y / (0.7 * h * S)))))
    else:
        for x in range(w * S):
            d.line([(x, 0), (x, h * S)], fill=round(255 * a * (1 - 0.2 * x / (w * S))))
    top = Image.composite(Image.new("RGB", pic.size, NAVY), pic, veil)
    # The pane: the same photo blurred and a little more vivid, darkened for its words, a faint light wash from the top.
    blur = ImageEnhance.Color(pic.filter(ImageFilter.GaussianBlur(9 * S))).enhance(1.35)
    g = shade(light(blur.crop((px * S, py * S, (px + pw) * S, (py + ph) * S))), 0.32, 0.82)
    pane = Image.blend(blur, Image.new("RGB", pic.size, NAVY), g)
    wash = Image.new("L", pic.size)
    dw = ImageDraw.Draw(wash)
    for y in range(py * S, (py + ph) * S):
        dw.line([(0, y), (w * S, y)], fill=round(255 * (0.08 - 0.06 * (y - py * S) / (ph * S))))
    pane = Image.composite(Image.new("RGB", pic.size, (255, 255, 255)), pane, wash)
    # Its rounded shape, smoothed at 4x.
    big = Image.new("L", (w * S * 4, h * S * 4))
    ImageDraw.Draw(big).polygon(squircle(px, py, pw, ph, r, S * 4), fill=255)
    out = Image.composite(pane, top, big.resize(pic.size, Image.LANCZOS))
    dest = OUT / family / f"{sky}.jpg"
    dest.parent.mkdir(parents=True, exist_ok=True)
    out.save(dest, "JPEG", quality=82, optimize=True, progressive=True)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sheet", help="also write a contact sheet of all backgrounds to this PNG")
    args = ap.parse_args()
    made = {f: [(s, make(s, f)) for s in sorted(SKIES)] for f in PANES}
    total = sum(p.stat().st_size for p in OUT.rglob("*.jpg"))
    print(f"{sum(len(v) for v in made.values())} backgrounds, {total // 1024} KB in {OUT}")
    if args.sheet:
        rows = []
        for f, items in made.items():
            w = PANES[f][0][0]
            cols = 6 if w == 162 else 4
            thumbs = [im.resize((im.width // 2, im.height // 2)) for _, im in items]
            tw, th = thumbs[0].size
            n = (len(thumbs) + cols - 1) // cols
            sheet = Image.new("RGB", (cols * (tw + 8), n * (th + 8)), (20, 20, 24))
            for k, t in enumerate(thumbs):
                sheet.paste(t, ((k % cols) * (tw + 8), (k // cols) * (th + 8)))
            rows.append(sheet)
        full = Image.new("RGB", (max(r.width for r in rows), sum(r.height + 16 for r in rows)), (20, 20, 24))
        y = 0
        for r in rows:
            full.paste(r, (0, y))
            y += r.height + 16
        full.save(args.sheet)


if __name__ == "__main__":
    main()
