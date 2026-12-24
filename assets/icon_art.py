"""오메 아이콘 그림 (assets/make_icon.py가 쓴다): 앱 아이콘 = 재단한 펠트 띠 셋이 물린 고리 + 2x2 타일, 크림 바탕.
파일 아이콘 = 크림 종이에 종류 그림(FILE_KINDS).

앞부분은 높이가 있는 띠를 그리는 작은 2.5D 렌더러다 (numpy + Pillow). 가닥(Layer)마다 윗면·아랫면 높이, 법선, 색을 갖고
기울인 직교 카메라로 앞에서부터 훑어 처음 만나는 면을 칠한다. 그래서 겹침·옆면·그늘이 실제 높이에서 나온다.
크기별 판: 128px 이상 큰 판, 41~127px 중간 판, 40px 이하는 화소에 맞춘 단순 판.
"""
from __future__ import annotations

import math
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

FONT = Path(__file__).resolve().parent / "fonts" / "Pretendard-Bold.ttf"
EXT = 1.12
F = np.float32
POOL = 16


def ss(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


class Grid:
    def __init__(self, n):
        self.n = n
        a = (np.arange(n, dtype=F) + 0.5) / n * 2 * EXT - EXT
        self.a = a
        self.x, self.y = np.meshgrid(a, a)
        self.px = 2 * EXT / n
        self.r = np.hypot(self.x, self.y)
        self.th = np.arctan2(self.y, self.x)      # 화면 기준 시계 방향


class Layer:
    """top/bot: 높이, mask: 있는 곳, rgb: 0..1 색, out: 가장자리 바깥 방향 (nx, ny), side: 옆면 색"""
    def __init__(self, g, top, bot, mask, rgb, out, side, bump=None, tag=""):
        self.top = top.astype(F)
        self.bot = bot.astype(F)
        self.mask = mask
        h = self.top if bump is None else self.top + bump
        gy, gx = np.gradient(h.astype(F), g.px)
        inv = 1 / np.sqrt(gx * gx + gy * gy + 1)
        self.nx, self.ny, self.nz = -gx * inv, -gy * inv, inv
        self.rgb = rgb.astype(F)
        self.out = out
        self.side = np.asarray(side, F) / 255
        self.tag = tag


def _norm(v):
    m = math.sqrt(sum(c * c for c in v))
    return tuple(c / m for c in v)
KEY = _norm((-0.38, -0.62, 1.0))


def _shift(a, dy, dx, fill):
    out = np.full_like(a, fill)
    n = a.shape[0]
    ys, yd = (slice(max(0, dy), min(n, n + dy)), slice(max(0, -dy), min(n, n - dy)))
    xs, xd = (slice(max(0, dx), min(n, n + dx)), slice(max(0, -dx), min(n, n - dx)))
    out[yd, xd] = a[ys, xs]
    return out


def occlusion(g, layers, zmaps, soft=0.16, q=4, reach=0.5, zmax=0.6):
    """zmaps: 높이 지도들. 각 점에서 광원(여러 방향)과 하늘이 얼마나 가려지는지 -> (key, sky) 0..1"""
    lo = [(np.where(L.mask, L.top, -9)[::q, ::q], np.where(L.mask, L.bot, 9)[::q, ::q]) for L in layers]
    px = g.px * q
    base = math.atan2(KEY[1], KEY[0])
    hz = KEY[2] / math.hypot(KEY[0], KEY[1])
    key = [(base + da, hz * m) for da, m in ((-.3, .8), (0, .75), (.3, .8), (-.16, 1.05), (.16, 1.05), (0, 1.35), (-.3, 1.3), (.3, 1.3), (0, 1.8))]
    sky = [(i * math.pi / 4, t) for i in range(8) for t in (0.45, 1.3)]
    def one(z):
        z0 = z[::q, ::q]
        maps = []
        for spec in (key, sky):
            acc = np.zeros_like(z0)
            for a, t in spec:
                hit = np.zeros(z0.shape, bool)
                d = px * 1.0
                while d * t < zmax and d < reach:
                    dy, dx = round(math.sin(a) * d / px), round(math.cos(a) * d / px)
                    zz = z0 + d * t
                    for tp, bt in lo:
                        T = _shift(tp, dy, dx, -9)
                        B = _shift(bt, dy, dx, 9)
                        hit |= (zz < T - .004) & (zz > B + .004)
                    d *= 1.22
                    d += px * .6
                acc += hit
            maps.append(acc / len(spec))
        up = []
        for m in maps:
            im = Image.fromarray((m * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(soft / px * .12))
            up.append(np.asarray(im.resize((g.n, g.n), Image.BICUBIC), F) / 255)
        return up
    with ThreadPoolExecutor(POOL) as ex:
        return list(ex.map(one, zmaps))
SHADE = np.array([.80, .84, 1.0], F)          # 그늘은 차가운 쪽으로 살짝


def lift(c, k=1.0, a=0):
    return tuple(min(255, int(v * k + a)) for v in c)


def lit(rgb, nx, ny, nz, key_occ, sky_occ, amb=.45, dif=.58, ink=.0):
    ndl = np.clip(nx * KEY[0] + ny * KEY[1] + nz * KEY[2], 0, 1)
    ndl = ndl * .85 + .15 * ndl * ndl
    k = ndl / KEY[2] * dif * (1 - key_occ)
    s = amb * (1 - .75 * sky_occ) * (.72 + .28 * nz)
    v = (k + s)[..., None]
    # 어두워질수록 색을 조금 진하게 (회색으로 탁해지지 않게)
    dark = np.clip(1 - v, 0, 1)
    return rgb * v * (1 - dark * .22 * (1 - SHADE)) + rgb * rgb * dark * .10


def render_layers(n, build, tilt=18, oy=0.0, ground=True, steps=64, amb=.45, dif=.58, side_gain=1.0, zg=0.0):
    """-> (물체 RGBA float n x n, 바닥 그늘 알파 n x n). build(g) -> [Layer]. 화면은 [-1,1]."""
    N = round(n * EXT)
    g = Grid(N)
    layers = build(g)
    zs = [L.top for L in layers] + [np.full((N, N), zg, F)]
    occ = occlusion(g, layers, zs)
    T = math.radians(tilt)
    ct, st = math.cos(T), math.sin(T)
    zmax = max(float(L.top[L.mask].max()) for L in layers)
    zmin = min(float(L.bot[L.mask].min()) for L in layers)
    shaded = [lit(L.rgb, L.nx, L.ny, L.nz, *occ[i], amb=amb, dif=dif) for i, L in enumerate(layers)]
    sy = g.a - oy
    rgb = np.zeros((N, N, 3), F)
    done = np.zeros((N, N), bool)
    dz = (zmax - zmin) / steps
    boxes, tops, bots = [], [], []
    for L in layers:
        iy, ix = np.nonzero(L.mask.any(1))[0], np.nonzero(L.mask.any(0))[0]
        boxes.append((iy[0], iy[-1] + 1, ix[0], ix[-1] + 1))
        tops.append(np.where(L.mask, L.top, F(-9)))
        bots.append(L.bot)

    def band(y0, y1):
        for z in np.linspace(zmax, zmin, steps + 1, dtype=F):
            rows = np.round(((sy[y0:y1] + z * st) / ct + EXT) / g.px - .5).astype(int)
            for i, L in enumerate(layers):
                by0, by1, bx0, bx1 = boxes[i]
                sel = np.nonzero((rows >= by0) & (rows < by1))[0]
                if not len(sel):
                    continue
                rr = rows[sel]
                hit = (tops[i][rr, bx0:bx1] >= z) & (bots[i][rr, bx0:bx1] <= z) & ~done[y0 + sel, bx0:bx1]
                if not hit.any():
                    continue
                jy, ix = np.nonzero(hit)
                gy, iy = rr[jy], y0 + sel[jy]
                ix = ix + bx0
                depth = L.top[gy, ix] - z
                c = shaded[i][gy, ix]
                wall = depth > dz * 1.6
                if wall.any():
                    wy, wx = gy[wall], ix[wall]
                    ox, oy_ = L.out[0][wy, wx], L.out[1][wy, wx]
                    sh = .80 + .20 * (-(ox * .5 + oy_ * .55))
                    full = np.maximum(L.top[wy, wx] - L.bot[wy, wx], 1e-4)
                    f = np.clip(depth[wall] / full, 0, 1)
                    sh = sh * (1.04 - .24 * f) * side_gain * (1 - .35 * occ[i][0][wy, wx])
                    c[wall] = L.side * sh[:, None]
                rgb[iy, ix] = c
                done[iy, ix] = True

    e = np.linspace(0, N, POOL * 2 + 1).astype(int)
    with ThreadPoolExecutor(POOL) as ex:
        list(ex.map(lambda p: band(*p), zip(e[:-1], e[1:])))
    rows = np.clip(np.round(((sy + zg * st) / ct + EXT) / g.px - .5).astype(int), 0, N - 1)
    k, s = occ[-1]
    raw = np.clip(.62 * k + .40 * s, 0, 1)
    im = Image.fromarray((raw * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(.012 / g.px))
    sha = np.clip((np.asarray(im, F) / 255 - .04) / .96, 0, 1)[rows]
    m = (N - n) // 2
    cut = slice(m, m + n)
    return np.dstack([np.clip(rgb, 0, 1), done.astype(F)])[cut, cut], sha[cut, cut]


def to_img(arr, size):
    """RGBA float -> 줄인 이미지 (미리 곱한 알파로 줄여 가장자리에 검은 테가 안 생기게)"""
    a = arr[..., 3:4]
    pm = np.dstack([arr[..., :3] * a, a])
    chans = [np.asarray(Image.fromarray(pm[..., i].astype(F), "F").resize((size, size), Image.LANCZOS)) for i in range(4)]
    a = np.clip(chans[3], 0, 1)
    out = np.dstack([np.clip(c / np.maximum(a, 1e-4), 0, 1) for c in chans[:3]] + [a])
    return Image.fromarray((out * 255 + .5).astype(np.uint8), "RGBA")


def shade_img(sha, size, color, k=1.0):
    a = np.asarray(Image.fromarray(sha.astype(F), "F").resize((size, size), Image.LANCZOS))
    im = Image.new("RGBA", (size, size), tuple(color) + (0,))
    im.putalpha(Image.fromarray((np.clip(a * k, 0, 1) * 255).astype(np.uint8)))
    return im


def flat_rgb(g, c):
    return np.broadcast_to(np.asarray(c, F) / 255, (g.n, g.n, 3)).copy()


def box_layer(g, cx, cy, h, r, z0, t, color, side, bevel=.02, rgb=None, bump=None, rot=0.0):
    """둥근 네모 타일"""
    X, Y = g.x - cx, g.y - cy
    qx, qy = np.abs(X) - (h - r), np.abs(Y) - (h - r)
    d = np.hypot(np.maximum(qx, 0), np.maximum(qy, 0)) + np.minimum(np.maximum(qx, qy), 0) - r
    b = np.clip((d + bevel) / bevel, 0, 1.6)
    top = z0 + t - bevel * .55 * b * b
    gy, gx = np.gradient(d.astype(F), g.px)
    return Layer(g, top, np.full_like(top, z0), d < 0, flat_rgb(g, color) if rgb is None else rgb, (gx, gy), side, bump, "tile")


def squircle_mask(size, half=.5, n=5.0, k=4, dy=0):
    N = size * k
    a = np.abs((np.arange(N) + .5) / N - .5) / half
    b = np.abs((np.arange(N) + .5) / N - .5 - dy) / half
    v = (a[None, :] ** n + b[:, None] ** n) <= 1
    return Image.fromarray((v * 255).astype(np.uint8)).resize((size, size), Image.BOX if k <= 8 else Image.LANCZOS)


def tile_bg(size, top, bot, half=.43, n=5.0):
    im = Image.new("RGBA", (1, size))
    for y in range(size):
        t = y / max(1, size - 1)
        im.putpixel((0, y), tuple(round(top[i] + (bot[i] - top[i]) * t) for i in range(3)) + (255,))
    im = im.resize((size, size))
    im.putalpha(squircle_mask(size, half, n))
    return over(Image.new("RGBA", im.size, (0, 0, 0, 0)), im)


def over(*ims):
    out = ims[0].copy()
    for i in ims[1:]:
        out.alpha_composite(i)
    return out


def clip_to(im, mask):
    im = im.copy()
    im.putalpha(ImageChops.multiply(im.getchannel("A"), mask))
    return im


def _box(arr, size, k):
    a = arr[..., 3:4]
    pm = np.dstack([arr[..., :3] * a, a]).reshape(size, k, size, k, 4).mean((1, 3))
    al = pm[..., 3:4]
    rgb = pm[..., :3] / np.maximum(al, 1e-4)
    return Image.fromarray((np.clip(np.dstack([rgb, al]), 0, 1) * 255 + .5).astype(np.uint8), "RGBA")


# ---------- 펠트 고리 ----------

class PlanGrid(Grid):
    """작은 판용 격자: 한 변이 정확히 2.0"""
    def __init__(self, n):
        self.n = n
        a = (np.arange(n, dtype=F) + .5) / n * 2 - 1
        self.a = a
        self.x, self.y = np.meshgrid(a, a)
        self.px = 2 / n
        self.r = np.hypot(self.x, self.y)
        self.th = np.arctan2(self.y, self.x)


def pillow(inside, b):
    """가장자리에서 b만큼 안쪽까지 둥글게 굴린 모서리의 내려간 높이"""
    k = np.clip(1 - inside / b, 0, 1)
    return b * (1 - np.sqrt(np.clip(1 - k * k, 0, 1)))
_noise = {}


def grain(g, seed, fine=.0022, amp=1.0):
    """1024px에서만 은은한 결 (평균 0)"""
    key = (g.n, seed, fine)
    if key not in _noise:
        r = np.random.default_rng(seed).random((g.n, g.n)) * 255
        im = Image.fromarray(r.astype(np.uint8)).filter(ImageFilter.GaussianBlur(max(.6, fine / g.px)))
        a = np.asarray(im, F)
        _noise[key] = (a - a.mean()) / (a.std() + 1e-6)
    return _noise[key] * amp


def strip(g, inside, zc, t, bevel, color, seed=None, side_k=.70, texture=.0):
    """inside: 가장자리에서 안쪽까지 거리(바깥은 음수)"""
    top = zc + t / 2 - pillow(inside, bevel) * .9
    gy, gx = np.gradient(-inside.astype(F), g.px)
    m = np.maximum(np.hypot(gx, gy), 1e-4)
    rgb, bump = flat_rgb(g, color), None
    if texture:
        n = grain(g, seed or 1)
        rgb = rgb * (1 + .010 * texture * n)[..., None]
        bump = .00007 * texture * n
    L = Layer(g, top, zc - t / 2, inside > 0, rgb, (gx / m, gy / m), lift(color, side_k), bump)
    L.plan = zc
    return L


def tiles(g, th_, gp, t, cols, r=.02, bevel=.014):
    out = []
    for n, (x, y) in enumerate(((-1, -1), (1, -1), (-1, 1), (1, 1))):
        c = cols[0] if n in (0, 3) else cols[1]
        L = box_layer(g, x * (th_ + gp), y * (th_ + gp), th_, r, 0, t, c, lift(c, .74), bevel)
        L.plan = np.full((g.n, g.n), .0, F)
        out.append(L)
    return out


def plate(size, top, bot, rim, half):
    """바탕판. 가장자리 안쪽에 가는 테를 둘러 밝은/어두운 탐색기 모두에서 경계가 보인다."""
    w = max(1.0, size * .005) / size
    a = tile_bg(size, rim, lift(rim, .92), half)
    return over(a, tile_bg(size, top, bot, half - w))


def small_from(build, size, P, gap, dark=.52, k=16):
    """같은 도형을 화소 격자에 맞춘 치수 P로 평평하게 그린다. 위 가닥 바로 옆 gap 화소는 어둡게."""
    g = PlanGrid(size * k)
    Ls = build(g, P)
    win = np.full((g.n, g.n), -9, F)
    rgb = np.zeros((g.n, g.n, 3), F)
    for L in Ls:
        b = L.mask & (L.plan > win)
        win[b] = L.plan[b]
        rgb[b] = L.flat
    d = np.zeros(win.shape, bool)
    for L in Ls[:3]:                                            # 다른 가닥이 더 높이 지나가는 바로 옆만 어둡게
        vis = L.mask & (L.plan >= win)
        m = Image.fromarray(np.where(vis, np.clip((L.plan + .5) * 200, 0, 255), 0).astype(np.uint8))
        for _ in range(max(1, round(gap * k / 3))):
            m = m.filter(ImageFilter.MaxFilter(7))
        d |= (np.asarray(m).astype(F) / 200 - .5 > win + P.get("thr", .02)) & ~vis & (win > .005)
    rgb[d] *= dark
    return _box(np.dstack([rgb, (win > -5).astype(F)]), size, k)


# ---------- 앱 아이콘 ----------
BG = ((247, 242, 231), (238, 231, 216))
THEME = dict(bg=BG, rim=(214, 204, 184), cols=((138, 125, 190), (92, 158, 151), (219, 134, 118)),
             tile=((122, 115, 142), (190, 181, 183)), sha=(108, 90, 70), k=.34)
LARGE = dict(R=.565, w=.270, t=.052, b=.013, th=.088, gp=.019, tt=.034, tex=1)
MID = dict(R=.63, w=.31, t=.062, b=.014, th=.115, gp=.042, tt=.045, tex=0)
SMALL = {16: (7, 3, 0, 0, .5), 20: (9, 4, 0, 0, .6), 24: (11, 6, 2, 2, .7), 32: (14, 8, 3, 2, .8), 40: (18, 10, 4, 2, 1)}


def build(g, P, T):
    out = []
    R, hw, t = P["R"], P["w"] / 2, P["t"]
    band = hw - np.abs(g.r - R)
    k = np.clip((g.r - R) / hw, -1.15, 1.15) * math.pi / 2 * .8
    lead = P["w"] * .20                                      # 이음새: 거의 곧게 자른 끝, 아주 살짝 휘었다
    qe = lead * np.sin(k)
    n = 1 / np.sqrt(1 + (lead / hw * math.pi / 2 * .8 * np.cos(k)) ** 2)
    for i, c in enumerate(T["cols"]):
        v = np.mod(g.th - math.radians(-120 + 120 * i) + math.pi / 2, 2 * math.pi) - math.pi / 2
        q = (v - math.radians(120)) * g.r - qe
        e = np.minimum(-q * n, (v * g.r - qe) * n + P["w"] * .14)
        rc = P["w"] * .10                                    # 가위로 자른 모서리: 아주 조금만 둥글다
        cx, cy = np.maximum(rc - e, 0), np.maximum(rc - band, 0)
        inside = np.where((cx > 0) & (cy > 0), rc - np.hypot(cx, cy), np.minimum(e, band))
        z = t / 2 + t * .85 * ss(-.75, -.04, q + qe)
        L = strip(g, inside, z.astype(F), t, P["b"], c, i + 1, .78, P["tex"])
        L.flat = np.array(c, F) / 255
        out.append(L)
    if P["th"]:
        ts = tiles(g, P["th"], P["gp"], P["tt"], T["tile"], r=.02, bevel=.008)
        for j, L in enumerate(ts):
            L.flat = np.array(T["tile"][0 if j in (0, 3) else 1], F) / 255
        out += ts
    return out


@lru_cache(8)
def raw(n, level):
    return render_layers(n, lambda g: build(g, LARGE if level == "large" else MID, THEME), tilt=13, oy=.012, amb=.60, dif=.42, side_gain=1.05)


def small_ring(size):
    """40px 이하: 고리만 (바탕 없이)"""
    T = THEME
    ro, ri, tl, gp, dk = SMALL[min(SMALL, key=lambda s: abs(s - size))]
    u = 2 / size
    P = dict(R=(ro + ri) / 2 * u, w=(ro - ri) * u, t=.06, b=.01, th=tl * u / 2, gp=gp * u / 2, tt=.02, tex=0, thr=.02)
    return small_from(lambda g, p: build(g, p, T), size, P, dk, dark=.74)


def ring(size):
    """고리와 타일만 (바탕·그늘 없이), 앱 아이콘 안에서와 같은 자리와 크기"""
    if size <= 40:
        return small_ring(size)
    return to_img(raw(max(size * 2, 1024), "large" if size >= 128 else "mid")[0], size)


@lru_cache(2)
def ring_mono(size):
    """한 색 테마 아이콘용(Android 13+): 흰 고리, 띠가 겹치는 자리는 빈틈"""
    im = small_from(lambda g, p: build(g, p, THEME), size, dict(LARGE, tex=0, thr=.02), size * .022, dark=0, k=2)
    v = np.asarray(im).astype(F)
    al = v[..., 3] * np.clip(v[..., :3].max(-1) / 120, 0, 1)
    out = np.full((size, size, 4), 255, np.uint8)
    out[..., 3] = al.astype(np.uint8)
    return Image.fromarray(out, "RGBA")


def app_icon(size):
    bg = plate(size, *BG, THEME["rim"], .5 if size <= 64 else .46)
    if size <= 40:
        return over(bg, small_ring(size))
    sha = raw(max(size * 2, 1024), "large" if size >= 128 else "mid")[1]
    return over(bg, clip_to(shade_img(sha, size, THEME["sha"], THEME["k"]), bg.getchannel("A")), ring(size))


# ---------- 파일 아이콘 ----------
FILE_KINDS = ("doc", "sheet", "slide", "pdf", "image", "vector", "cad", "omw")
COL = dict(doc=(132, 124, 168), sheet=(98, 150, 140), slide=(204, 156, 104), pdf=(198, 126, 114), image=(112, 148, 176),
           vector=(174, 126, 158), cad=(124, 134, 146), omw=(138, 125, 190))
RING3 = ((150, 138, 196), (108, 168, 160), (222, 146, 130))
PAPER, PAPER2, LINE = (249, 245, 235), (232, 225, 209), (210, 201, 182)


def mix(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def ring2d(d, cols, ri=.60, seam=.14, thick=0.0, k=8, tile=None):
    """D 고리의 납작한 판. d: 지름(px)"""
    N = d * k
    a = (np.arange(N) + .5) / N * 2 - 1
    X, Y = np.meshgrid(a, a)

    def lab(X, Y):
        r, th = np.hypot(X, Y), np.arctan2(Y, X)
        s = np.clip((r - (1 + ri) / 2) / ((1 - ri) / 2), -1.1, 1.1)
        q = np.mod(th - math.radians(-120) - .10 * np.sin(s * 1.25) / np.maximum(r, .3), 2 * math.pi) / (2 * math.pi / 3)
        i = np.floor(q).astype(int) % 3
        return (r <= 1) & (r >= ri), i, (q - np.floor(q)) * (2 * math.pi / 3) * r
    out = np.zeros((N, N, 4), F)
    C = np.array(cols, F) / 255
    sc = 1 - thick
    if thick:
        m, i, _ = lab(X / sc, (Y - thick) / sc)
        out[m, :3] = C[i[m]] * .80
        out[m, 3] = 1
        Y0, X0 = (Y + thick) / sc, X / sc
    else:
        X0, Y0 = X, Y
    m, i, q = lab(X0, Y0)
    sh = 1 - seam * np.clip(1 - q / .16, 0, 1) ** 1.5
    if d < 20:
        sh = np.ones_like(sh)
    out[m, :3] = C[i[m]] * sh[m][:, None]
    out[m, 3] = 1
    im = _box(out, d, k)
    if tile:
        w, g, cs = tile
        dr = Pen(im)
        for n, (x, y) in enumerate(((0, 0), (1, 0), (0, 1), (1, 1))):
            x0, y0 = d / 2 - g / 2 - w + x * (w + g), d / 2 - g / 2 - w + y * (w + g)
            dr.rr(x0, y0, x0 + w, y0 + w, w * .16 if w > 5 else 0, cs[0 if n in (0, 3) else 1])
        im = dr.done()
    return im


class Pen:
    """px 단위로 그리고 8배로 뽑아 줄이는 붓"""
    K = 8

    def __init__(self, base):
        self.base = base
        self.im = Image.new("RGBA", (base.width * self.K, base.height * self.K), (0, 0, 0, 0))
        self.d = ImageDraw.Draw(self.im)

    def rr(self, x0, y0, x1, y1, r, c):
        k = self.K
        self.d.rounded_rectangle([x0 * k, y0 * k, x1 * k - 1, y1 * k - 1], r * k, fill=tuple(c) + (255,))

    def frame(self, x0, y0, x1, y1, r, w, c, inner):
        self.rr(x0, y0, x1, y1, r, c)
        self.rr(x0 + w, y0 + w, x1 - w, y1 - w, max(0, r - w), inner)

    def poly(self, pts, c):
        self.d.polygon([(x * self.K, y * self.K) for x, y in pts], fill=tuple(c) + (255,))

    def line(self, pts, w, c):
        k = self.K
        p = [(x * k, y * k) for x, y in pts]
        self.d.line(p, fill=tuple(c) + (255,), width=round(w * k), joint="curve")
        r = w * k / 2
        for x, y in (p[0], p[-1]):
            self.d.ellipse([x - r, y - r, x + r, y + r], fill=tuple(c) + (255,))

    def dot(self, x, y, r, c):
        k = self.K
        self.d.ellipse([(x - r) * k, (y - r) * k, (x + r) * k, (y + r) * k], fill=tuple(c) + (255,))

    def text(self, x, y, s, px, c):
        self.d.text((x * self.K, y * self.K), s, font=ImageFont.truetype(str(FONT), round(px * self.K)), fill=tuple(c) + (255,), anchor="mm")

    def done(self):
        s = self.im.resize(self.base.size, Image.BOX)
        return over(self.base, s)


def glyph(p, kind, x, y, b, c, bg=PAPER, big=None):
    """(x,y)에서 한 변 b인 자리에 종류 그림. 선 굵기와 자리는 정수 화소로 맞춘다."""
    lt = mix(c, bg, .58)
    w = max(1, round(b * .062))
    q = (lambda v: round(v)) if b < 60 else (lambda v: v)
    X, Y = (lambda t: x + q(b * t)), (lambda t: y + q(b * t))
    r = b * .07 if b > 14 else 0
    if kind == "doc":
        h = max(1, round(b * .085)) if b < 60 else b * .075
        n = 5 if b >= 16 else 4 if b >= 9 else 3
        step = max(2, q(b * .92 / n))
        off = q((b - step * (n - 1) - h) / 2)
        for i in range(n):
            e = (.62, 1, 1, .92, .55)[i] if n == 5 else (.62, 1, 1 if n == 4 else .7, .6)[i]
            p.rr(X(0), y + off + i * step, X(e), y + off + i * step + h, h / 2 if b > 24 else 0, c if i == 0 else lt if b >= 24 else mix(c, bg, .25))
    elif kind == "sheet":
        y0, y1 = Y(.08), Y(.92)
        p.frame(X(0), y0, X(1), y1, r, w, c, bg)
        hh = y0 + max(w + 1, q(b * .22))
        p.rr(X(0), y0, X(1), hh, r, c)
        p.rr(X(0), y0 + r, X(1), hh, 0, c)
        for t in ((.34, .67) if b >= 14 else (.4,)):
            p.rr(X(t), hh, X(t) + w, y1 - w, 0, lt)
        for t in ((.5, .71) if b >= 14 else (.6,)):
            p.rr(X(0) + w, Y(t), X(1) - w, Y(t) + w, 0, lt)
    elif kind == "slide":
        y0, y1 = Y(.06), Y(.68)
        p.frame(X(0), y0, X(1), y1, r, w, c, bg)
        if b >= 14:
            p.rr(X(.18), Y(.21), X(.62), Y(.21) + w, 0, c)
            p.rr(X(.18), Y(.37), X(.82), Y(.37) + max(w, q(b * .14)), 0, lt)
        else:
            p.rr(X(.25), Y(.3), X(.75), Y(.3) + w, 0, lt)
        gg = max(1, q(b * .09))
        u = (X(1) - X(0) - 2 * gg) / 3
        for i in range(3):
            xx = X(0) + (i * (u + gg) if b >= 60 else round(i * (u + gg)))
            p.rr(xx, Y(.79), xx + (u if b >= 60 else int(u)), max(Y(.94), Y(.79) + 1), r * .4, c if i == 0 else lt)
    elif kind == "pdf":
        p.text(x + b / 2, y + b * .40, "PDF", b * .45, mix(c, bg, .10))
        for i, e in enumerate((1, .6)):
            p.rr(X(0), Y(.72 + i * .17), X(e), Y(.72 + i * .17) + max(1, round(b * .06)), 0, lt)
    elif kind == "image":
        y0, y1 = Y(.10), Y(.90)
        p.frame(X(0), y0, X(1), y1, r, w, c, mix(c, bg, .80))
        p.dot(x + b * .30, y + b * .34, max(1, b * .085), c)
        base = y1 - w
        p.poly([(X(0) + w, base), (X(0) + w, y + b * .72), (x + b * .28, y + b * .56), (x + b * .60, base)], lt)
        p.poly([(x + b * .30, base), (x + b * .64, y + b * .40), (X(1) - w, y + b * .70), (X(1) - w, base)], c)
    elif kind == "vector":
        P0, P1, P2, P3 = (.10, .86), (.10, .30), (.42, .16), (.90, .16)
        pts = []
        for i in range(41):
            t = i / 40
            v = 1 - t
            pts.append(tuple((x, y)[n] + b * (v**3 * P0[n] + 3 * v * v * t * P1[n] + 3 * v * t * t * P2[n] + t**3 * P3[n]) for n in (0, 1)))
        if b >= 14:
            hx, hy = x + b * .90, y + b * .16
            p.line([(x + b * .34, hy), (hx, hy)], max(1, w * .6), lt)
            p.line([(hx, hy), (hx, y + b * .16)], max(1, w * .6), lt)
        p.line(pts, w * 1.2, c)
        s = max(1.5, b * .10)
        for (a, e) in (P0, P3):
            cx, cy = (round(x + b * a), round(y + b * e)) if b < 60 else (x + b * a, y + b * e)
            p.frame(cx - s, cy - s, cx + s, cy + s, 0, w if b >= 20 else 0, c, bg if b >= 20 else c)
        if b >= 14:
            p.dot(x + b * .34, y + b * .16, max(1.2, b * .055), c)
    elif kind == "cad":
        # 방 하나짜리 평면: 벽, 칸막이, 문 여는 호, 치수선
        y0, y1 = Y(0), Y(.80)
        p.frame(X(0), y0, X(1), y1, 0, w, c, bg)
        p.rr(X(.56), y0, X(.56) + w, Y(.42), 0, c)
        if b >= 14:
            gx0, gx1 = X(.18), X(.46)
            p.rr(gx0, y1 - w, gx1, y1, 0, bg)
            rr = gx1 - gx0
            p.line([(gx0 + rr * math.sin(a), y1 - w / 2 - rr * math.cos(a)) for a in np.linspace(0, math.pi / 2, 24)], max(1, w * .6), lt)
            p.rr(gx0, y1 - w / 2 - rr, gx0 + max(1, w * .6), y1, 0, lt)
        yy = Y(.95)
        p.rr(X(0), yy - w / 2 if b >= 60 else yy, X(1), yy + w / 2 if b >= 60 else yy + 1, 0, lt)
        for t in (0, 1):
            xx = X(t) - (w if t else 0)
            p.rr(xx, yy - b * .055, xx + w, yy + b * .055 + (0 if b >= 60 else 1), 0, lt)
BITS = {
    "doc": ["#####...", "........", "++++++++", "........", "++++++++", "........", "+++++..."],
    "sheet": ["########", "########", "+..+...+", "++++++++", "+..+...+", "++++++++"],
    "slide": ["########", "#......#", "#.+++..#", "#......#", "########", "........", "##.++.++"],
    "pdf": ["##..##..###", "#.#.#.#.#..", "##..#.#.##.", "#...#.#.#..", "#...##..#.."],
    "image": ["++++++++", "+##+++++", "+##++#++", "++++###+", "+#+#####", "########"],
    "vector": [".....##.", "..#####.", ".#...++.", "#.......", "#.......", "##......", "##......"],
    "cad": ["########", "#...#..#", "#...#..#", "#......#", "#......#", "#..#####", "........", "++++++++"],
}


def bits(im, kind, cx, y, c, bg=PAPER, rows=None):
    b = rows or BITS[kind]
    x0 = cx - len(b[0]) // 2
    lt = mix(c, bg, .45)
    for j, r in enumerate(b):
        for i, ch in enumerate(r):
            if ch != ".":
                im.putpixel((x0 + i, y + j), (c if ch == "#" else lt) + (255,))


def geom(s):
    """종이 자리 (x0,y0,x1,y1), 접힌 귀, 모서리"""
    if s <= 16:
        return 1, 0, 15, 16, 4, 1
    if s <= 20:
        return 2, 0, 18, 20, 5, 1
    m = 256 / s
    return round(40 / m), round(12 / m), s - round(40 / m), s - round(12 / m), round(40 / m), max(2, round(16 / m)) if s < 96 else 16 / m


def sheet_paper(s, fold=True, paper=PAPER, edge=LINE, under=PAPER2):
    """얇은 종이 한 장: 옅은 테두리 한 줄, 살짝 접힌 귀, 아래 두께 한 줄"""
    im = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    x0, y0, x1, y1, f, r = geom(s)
    if s <= 20:
        d = ImageDraw.Draw(im)
        d.rectangle([x0, y0, x1 - 1, y1 - 1], fill=paper + (255,), outline=edge + (255,))
        for a, b in ((x0, y0), (x0, y1 - 1), (x1 - 1, y1 - 1)):
            im.putpixel((a, b), edge + (120,))
        if fold:
            for j in range(f):
                for i in range(f):
                    X, Y = x1 - f + i, y0 + j
                    im.putpixel((X, Y), (0, 0, 0, 0) if i > j else edge + (255,) if i == j else under + (255,))
            for i in range(f):
                im.putpixel((x1 - f + i, y0 + f - 1), edge + (255,) if i == f - 1 else under + (255,))
        return im
    p = Pen(im)
    K = p.K
    t = max(1, round(s * .012)) if s < 96 else s * .014
    e = 1 if s < 96 else s * .006

    def shape(g, dy, c):
        m = Image.new("L", p.im.size, 0)
        d = ImageDraw.Draw(m)
        d.rounded_rectangle([(x0 + g) * K, (y0 + g + dy) * K, (x1 - g) * K - 1, (y1 - g - t + dy) * K - 1], max(1, r - g) * K, fill=255)
        if fold:
            ff = f - g * .42
            d.polygon([((x1 - g - ff) * K, (y0 + dy) * K - 2), (x1 * K + 2, (y0 + dy) * K - 2), (x1 * K + 2, (y0 + g + dy + ff) * K)], fill=0)
        p.im.paste(tuple(c) + (255,), (0, 0), m)
    shape(0, t, mix(edge, (120, 105, 85), .18))
    shape(0, 0, edge)
    shape(e, 0, paper)
    if fold:
        rr = f * .22
        X, Y = x1 - f, y0 + f
        arc = [(X + rr - rr * math.sin(a), Y - rr + rr * math.cos(a)) for a in np.linspace(math.pi / 2, 0, 10)]
        p.poly([(X, y0 + e * .4)] + arc + [(x1 - e * .4, Y)], under)
        p.line([(X + e * .2, y0 + e), (x1 - e, Y - e * .2)], e * .8, edge)
    return p.done()
PALE = tuple(mix(c, PAPER, .12) for c in RING3)


def file_icon(size, kind):
    s = 256 if size >= 96 else size
    c = COL[kind]
    im = sheet_paper(s)
    if s <= 20:
        if kind == "omw":
            r = ring2d(10, PALE, ri=.5)
            im.alpha_composite(r, (s // 2 - 5, s // 2 - 4))
        else:
            h = len(BITS[kind])
            bits(im, kind, s // 2, max(5, s // 2 + 1 - h // 2 + (1 if h < 7 else 0)), c)
        return im
    big = s == 256
    if kind == "omw":
        d = 112 if big else round(s * .5) // 2 * 2
        tl = (d * .13, d * .03, ((132, 126, 152), (196, 188, 188))) if big else (max(2, round(d * .13)), 2, ((138, 132, 156), (196, 188, 188)))
        im.alpha_composite(ring2d(d, PALE, thick=.02 if big else 0, tile=tl), (s // 2 - d // 2, round(s * .30)))
    else:
        p = Pen(im)
        b = 100 if big else round(s * .42)
        glyph(p, kind, s / 2 - b / 2 if big else s // 2 - b // 2, round(s * (.27 if big else .22 if s >= 40 else .27)), b, c)
        im = p.done()
        if s >= 40:
            d = 34 if big else round(s * .17) // 2 * 2
            x0, y0, x1, y1, *_ = geom(s)
            g = 18 if big else 3
            im.alpha_composite(ring2d(d, PALE, ri=.55), (x1 - g - d, y1 - g - d - (4 if big else 1)))
    return im if s == size else im.resize((size, size), Image.LANCZOS)
