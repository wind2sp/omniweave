"""Google Play feature graphic (1024 × 500, no transparency) for the phone app, one per store language.

What the phone app is for, in the phone screen's own look: a flat light ground (no gradient), the app icon and the
name, one line — edit on the phone, save in the file's own format — and the eight formats it edits as tags in the
phone's file-kind colours, strung on one violet thread (the logo's thread, the phone screen's single accent). A last
quiet line says what it does not do (no upload, ads or account). Text stays inside the middle area (Play may crop the
edges). Output: docs/play/feature-{ko,en,ja,zh}.png. Run:
    python assets/brand/make_play_graphic.py
"""
from __future__ import annotations

import os

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", ".."))

FONT_B = os.path.join(ROOT, "assets", "fonts", "Pretendard-Bold.ttf")
FONT_R = os.path.join(ROOT, "assets", "fonts", "Pretendard-Regular.ttf")
# Pretendard has no kanji / hanzi: Japanese and Chinese lines use the OS font when it is there (bold, regular)
CJK = {
    "ja": (["C:/Windows/Fonts/YuGothB.ttc", "C:/Windows/Fonts/meiryob.ttc"], ["C:/Windows/Fonts/YuGothM.ttc", "C:/Windows/Fonts/meiryo.ttc"]),
    "zh": (["C:/Windows/Fonts/msyhbd.ttc", "C:/Windows/Fonts/simhei.ttf"], ["C:/Windows/Fonts/msyh.ttc", "C:/Windows/Fonts/simsun.ttc"]),
}

# the phone screen's light theme (src/ui/mobile/theme.css)
BG = (246, 245, 250)
INK = (24, 24, 28)
INK_2 = (79, 80, 89)
ACCENT = (90, 72, 214)  # --m-accent: the logo's violet thread, deepened
KIND = {"doc": (54, 102, 214), "sheet": (22, 133, 90), "slide": (201, 98, 42), "pdf": (201, 52, 72), "photo": (168, 116, 16), "design": (113, 73, 214), "cad": (23, 128, 155)}
FORMATS = [("DOCX", "doc"), ("HWPX", "doc"), ("XLSX", "sheet"), ("PPTX", "slide"), ("PDF", "pdf"), ("PSD", "photo"), ("AI", "design"), ("DXF", "cad")]

LINES = {
    "ko": ("휴대폰에서 고치고,", "원래 형식 그대로 저장", "업로드 없음 · 광고 없음 · 계정 없음"),
    "en": ("Edit on your phone,", "save in the file's own format", "Nothing uploaded · No ads · No account"),
    "ja": ("スマホで編集して、", "元の形式のまま保存", "アップロードなし · 広告なし · アカウント不要"),
    "zh": ("在手机上编辑，", "按原格式保存", "无需上传 · 无广告 · 无需账号"),
}


def font(lang: str, bold: bool, size: int):
    for p in CJK.get(lang, ([], []))[0 if bold else 1]:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.truetype(FONT_B if bold else FONT_R, size)


def make(lang: str, out: str) -> None:
    W, H = 1024, 500
    S = 2  # drawn at twice the size, then reduced: smooth edges on the thread and the tags
    img = Image.new("RGB", (W * S, H * S), BG)
    d = ImageDraw.Draw(img)
    t1, t2, t3 = LINES[lang]

    # the app's icon (assets/app.png, as on the phone) and the name, the two lines of what it does
    icon = Image.open(os.path.join(ROOT, "assets", "app.png")).convert("RGBA").resize((168 * S, 168 * S), Image.LANCZOS)
    img.paste(icon, (96 * S, 62 * S), icon)
    x = 290 * S
    d.text((x, 70 * S), "Omniweave", font=ImageFont.truetype(FONT_B, 56 * S), fill=INK)
    d.text((x + 2 * S, 146 * S), t1, font=font(lang, False, 32 * S), fill=INK_2)
    d.text((x + 2 * S, 190 * S), t2, font=font(lang, True, 36 * S), fill=ACCENT)

    # the eight formats it edits, strung on one violet thread across the picture
    tag_font = ImageFont.truetype(FONT_B, 24 * S)
    pad_x, tag_h, gap = 18 * S, 48 * S, 16 * S
    widths = [d.textlength(n, font=tag_font) + 2 * pad_x for n, _ in FORMATS]
    total = sum(widths) + gap * (len(FORMATS) - 1)
    x = (W * S - total) / 2
    y = 300 * S
    cy = y + tag_h / 2
    d.line([(0, cy), (W * S, cy)], fill=ACCENT, width=4 * S)
    for (name, kind), w in zip(FORMATS, widths):
        c = KIND[kind]
        d.rounded_rectangle([x, y, x + w, y + tag_h], radius=12 * S, fill=(255, 255, 255), outline=c, width=3 * S)
        tw = d.textlength(name, font=tag_font)
        d.text((x + (w - tw) / 2, y + 10 * S), name, font=tag_font, fill=c)
        x += w + gap

    small = font(lang, False, 22 * S)
    tw = d.textlength(t3, font=small)
    d.text(((W * S - tw) / 2, 396 * S), t3, font=small, fill=INK_2)
    img.resize((W, H), Image.LANCZOS).save(out, optimize=True)


def main():
    dest = os.path.join(ROOT, "docs", "play")
    os.makedirs(dest, exist_ok=True)
    for lang in LINES:
        make(lang, os.path.join(dest, f"feature-{lang}.png"))
    print("feature graphics written")


if __name__ == "__main__":
    main()
