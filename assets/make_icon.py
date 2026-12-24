"""Omniweave (오메) icon generator: every icon file of the app, drawn by icon_art.py.

App icon: three cut-felt bands (violet / teal / coral) lap over each other three times and form an "O" with a 2x2 tile
mark in the centre (the Loom engine's tiles), on a cream tile. 40 px and below use a drawing fitted to the pixels.
File icons (Explorer, src-tauri/icons/files): a cream sheet with a quiet drawing of the kind and a small ring.

Outputs: app.ico (16..256), app.png (1024), app_small.png (64), preview.png and preview_files.png (light/dark sheets),
src-tauri/icons (desktop bundle, file type icons; afterwards run `node scripts/open-with.mjs`),
src/web/icons (web app: manifest icons, maskable, apple-touch-icon, iPhone start-up images; `--web` writes only these)
and public/app_small.png for the web build (the favicon; the 1024 px master stays here).
Needs Pillow and numpy.
"""
from __future__ import annotations

import os
import shutil

from PIL import Image, ImageDraw

from icon_art import BG, FILE_KINDS, app_icon as render, file_icon, ring, ring_mono

HERE = os.path.dirname(os.path.abspath(__file__))
SS = 4  # supersampling factor (round masks)

SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]


# the package's three type groups (AppxManifest.template.xml uap:Logo); one picture each
MSIX_FILES = {"FileWorkspace": "omw", "FileDocument": "doc", "FileGraphics": "image"}


def msix_assets(dest: str) -> int:
    """Microsoft Store package images (scripts/make-msix.mjs): tiles and logos at scale 100/125/150/200/400 and the
    taskbar / Explorer sizes 16..256 (plated and unplated). 40 px and below use the simple small drawing."""
    os.makedirs(dest, exist_ok=True)
    cache: dict[int, Image.Image] = {}

    def icon(n: int) -> Image.Image:
        if n not in cache:
            cache[n] = render(n)
        return cache[n]

    def on_canvas(w: int, h: int, frac: float) -> Image.Image:
        n = max(1, round(min(w, h) * frac))
        c = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        c.alpha_composite(icon(n), ((w - n) // 2, (h - n) // 2))
        return c

    count = 0

    def save(img: Image.Image, name: str):
        nonlocal count
        img.save(os.path.join(dest, name), optimize=True)
        count += 1

    for s in (100, 125, 150, 200, 400):
        k = s / 100
        q = f".scale-{s}.png"
        save(icon(round(44 * k)), "Square44x44Logo" + q)  # Start list, taskbar
        save(on_canvas(round(150 * k), round(150 * k), 0.66), "Square150x150Logo" + q)  # medium tile
        save(on_canvas(round(310 * k), round(150 * k), 0.66), "Wide310x150Logo" + q)  # wide tile
        save(on_canvas(round(71 * k), round(71 * k), 0.8), "Square71x71Logo" + q)  # small tile
        save(on_canvas(round(310 * k), round(310 * k), 0.6), "Square310x310Logo" + q)  # large tile
        save(icon(round(50 * k)), "StoreLogo" + q)  # package logo
        save(on_canvas(round(620 * k), round(300 * k), 0.5), "SplashScreen" + q)
    for t in (16, 20, 24, 32, 40, 48, 64, 256):  # taskbar, Explorer, file associations
        img = icon(t)
        for suffix in ("", "_altform-unplated", "_altform-lightunplated"):
            save(img, f"Square44x44Logo.targetsize-{t}{suffix}.png")
        for name, kind in MSIX_FILES.items():
            save(file_icon(t, kind), f"{name}.targetsize-{t}.png")
    return count


APP_BG = (21, 22, 24)  # the app window's own colour (src/ui/styles.css --bg-0, index.html start-up frame)

# iPhone screens (portrait px, device pixel ratio) for the home-screen app's start-up image (apple-touch-startup-image)
IPHONE_SPLASH = [
    (1320, 2868, 3), (1206, 2622, 3), (1290, 2796, 3), (1179, 2556, 3), (1284, 2778, 3),
    (1170, 2532, 3), (1125, 2436, 3), (1242, 2688, 3), (828, 1792, 2), (750, 1334, 2),
]


def full_bleed(size: int) -> Image.Image:
    """Opaque square without rounded corners: the home screen / launcher cuts its own shape (iOS rounds the corners,
    Android masks to a circle or squircle). The ring stays inside the maskable safe zone (radius 40 %)."""
    out = square_bg(size)
    out.alpha_composite(ring(size))
    return out


def web_icons(dest: str) -> int:
    """Web app (src/web): manifest icons 192/512 (rounded tile, transparent corners), maskable 512 and the iOS
    apple-touch-icon 180 (full bleed), and iPhone start-up images (window colour + mark). vite.config.ts webPwa
    emits them in the web build only, so the desktop installer does not carry them."""
    os.makedirs(dest, exist_ok=True)
    for f in os.listdir(dest):
        if f.endswith(".png"):
            os.remove(os.path.join(dest, f))
    render(192).save(os.path.join(dest, "icon-192.png"), optimize=True)
    render(512).save(os.path.join(dest, "icon-512.png"), optimize=True)
    full_bleed(512).save(os.path.join(dest, "maskable-512.png"), optimize=True)
    full_bleed(180).convert("RGB").save(os.path.join(dest, "apple-touch-icon.png"), optimize=True)
    n = 4
    marks: dict[int, Image.Image] = {}
    for w, h, dpr in IPHONE_SPLASH:
        m = 96 * dpr  # 96 pt mark, centred
        if m not in marks:
            marks[m] = render(m)
        img = Image.new("RGBA", (w, h), (*APP_BG, 255))
        img.alpha_composite(marks[m], ((w - m) // 2, (h - m) // 2))
        # few colours (flat window colour + the mark): a palette PNG is a fraction of the RGB size
        img.convert("RGB").quantize(colors=128, method=Image.Quantize.MEDIANCUT).save(
            os.path.join(dest, f"splash-{w}x{h}-{dpr}x.png"), optimize=True)
        n += 1
    return n


DENSITIES = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}


def square_bg(size: int) -> Image.Image:
    """The tile's gradient without the rounded corners (adaptive icon background, Play icon: the launcher / store masks it)."""
    col = Image.new("RGB", (1, size))
    for y in range(size):
        t = y / max(1, size - 1)
        col.putpixel((0, y), tuple(round(BG[0][i] + (BG[1][i] - BG[0][i]) * t) for i in range(3)))
    return col.resize((size, size)).convert("RGBA")


def ring_on(size: int, frac: float, draw=ring) -> Image.Image:
    """The ring on a transparent square, its outer edge `frac` of the side across (centred)."""
    big = draw(1024 if draw is ring else 512)
    big = big.crop(big.getbbox())
    n = max(1, round(size * frac))
    k = n / max(big.size)
    big = big.resize((max(1, round(big.width * k)), max(1, round(big.height * k))), Image.LANCZOS)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.alpha_composite(big, ((size - big.width) // 2, (size - big.height) // 2))
    return out


def android_assets(res: str) -> int:
    """Android launcher icons (src-tauri/gen/android/app/src/main/res): adaptive foreground / background / monochrome
    (108 dp; the ring stays inside the 66 dp circle every launcher mask keeps — 0.58 of the side), legacy square and
    round icons (48 dp) for Android 7. The splash screen (values-v31) reuses the adaptive foreground."""
    count = 0
    for name, k in DENSITIES.items():
        d = os.path.join(res, f"mipmap-{name}")
        os.makedirs(d, exist_ok=True)
        fg = round(108 * k)
        ring_on(fg, 0.58).save(os.path.join(d, "ic_launcher_foreground.png"), optimize=True)
        square_bg(fg).save(os.path.join(d, "ic_launcher_background.png"), optimize=True)
        # themed icon (Android 13+): the launcher tints the shape, only the alpha counts
        ring_on(fg, 0.58, ring_mono).save(os.path.join(d, "ic_launcher_monochrome.png"), optimize=True)
        legacy = round(48 * k)
        render(legacy).save(os.path.join(d, "ic_launcher.png"), optimize=True)
        sq = square_bg(legacy)
        sq.alpha_composite(ring_on(legacy, 0.74))
        mask = Image.new("L", (legacy * SS, legacy * SS), 0)
        ImageDraw.Draw(mask).ellipse([0, 0, legacy * SS - 1, legacy * SS - 1], fill=255)
        rnd = Image.new("RGBA", (legacy, legacy), (0, 0, 0, 0))
        rnd.paste(sq, (0, 0), mask.resize((legacy, legacy), Image.LANCZOS))
        rnd.save(os.path.join(d, "ic_launcher_round.png"), optimize=True)
        count += 5
    return count


def play_icon(path: str) -> None:
    """Google Play store icon: 512 × 512, full square (Play rounds the corners itself), no transparency."""
    img = square_bg(512)
    img.alpha_composite(ring_on(512, 0.74))
    img.convert("RGB").save(path, optimize=True)


def save_ico(path: str, draw) -> None:
    imgs = {n: draw(n) for n in SIZES}
    imgs[256].save(path, sizes=[(n, n) for n in SIZES], append_images=[imgs[n] for n in SIZES if n != 256])


def desktop_icons(dest: str) -> int:
    """src-tauri/icons: the exe / installer icon, the PNG sizes Tauri's bundle lists, and one .ico per file kind."""
    files = os.path.join(dest, "files")
    os.makedirs(files, exist_ok=True)
    save_ico(os.path.join(dest, "icon.ico"), render)
    for kind in FILE_KINDS:
        save_ico(os.path.join(files, kind + ".ico"), lambda n, k=kind: file_icon(n, k))
    named = {"32x32": 32, "128x128": 128, "128x128@2x": 256, "icon": 512, "StoreLogo": 50}
    named.update({f"Square{n}x{n}Logo": n for n in (30, 44, 71, 89, 107, 142, 150, 284, 310)})
    for name, n in named.items():
        render(n).save(os.path.join(dest, name + ".png"), optimize=True)
    render(1024).save(os.path.join(dest, "icon.icns"))
    return len(named) + len(FILE_KINDS) + 2


def preview(rows: list, path: str) -> None:
    """Every size of each drawing on a light and a dark background."""
    pad = 24
    w = sum(SIZES) + pad * (len(SIZES) + 1)
    h = pad + (256 + pad) * len(rows)
    sheet = Image.new("RGBA", (w * 2, h), (255, 255, 255, 255))
    ImageDraw.Draw(sheet).rectangle([w, 0, w * 2, h], fill=(32, 33, 38, 255))
    for j, draw in enumerate(rows):
        imgs = [draw(n) for n in SIZES]
        for x0 in (0, w):
            x = x0 + pad
            for n, im in zip(SIZES, imgs):
                sheet.alpha_composite(im, (x, pad + j * (256 + pad) + (256 - n) // 2))
                x += n + pad
    sheet.convert("RGB").save(path, optimize=True)


def main():
    import sys

    if len(sys.argv) == 3 and sys.argv[1] == "--msix":
        print(f"msix assets {msix_assets(sys.argv[2])}")
        return
    web = os.path.join(HERE, "..", "src", "web", "icons")
    if len(sys.argv) == 2 and sys.argv[1] == "--web":
        print(f"web icons {web_icons(web)}")
        return
    if len(sys.argv) == 3 and sys.argv[1] == "--android":
        print(f"android icons {android_assets(sys.argv[2])}")
        return
    if len(sys.argv) == 3 and sys.argv[1] == "--play-icon":
        play_icon(sys.argv[2])
        print("play icon written")
        return
    web_icons(web)
    master = render(1024)
    master.save(os.path.join(HERE, "app.png"))
    render(64).save(os.path.join(HERE, "app_small.png"))
    save_ico(os.path.join(HERE, "app.ico"), render)
    print(f"desktop icons {desktop_icons(os.path.join(HERE, '..', 'src-tauri', 'icons'))}")
    preview([render], os.path.join(HERE, "preview.png"))
    preview([lambda n, k=k: file_icon(n, k) for k in FILE_KINDS], os.path.join(HERE, "preview_files.png"))

    public = os.path.join(HERE, "..", "public")
    os.makedirs(public, exist_ok=True)
    shutil.copy(os.path.join(HERE, "app_small.png"), os.path.join(public, "app_small.png"))
    # the 1024 px master is not copied: nothing in the app loads it and the installer carried it (127 KB)
    print("icons written")


if __name__ == "__main__":
    main()
