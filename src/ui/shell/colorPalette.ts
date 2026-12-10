// The colour drop-down of every colour well (controls.tsx ColorField), laid out like Word / Excel / PowerPoint:
// 테마 색 (ten theme colours, each over five lighter / darker variations), 표준 색 (ten), the colours used lately,
// and 다른 색… for the system picker.

/** Office theme (2013–2022): 배경 1, 텍스트 1, 배경 2, 텍스트 2, 강조 1–6 */
export const OFFICE_THEME = ["#ffffff", "#000000", "#e7e6e6", "#44546a", "#4472c4", "#ed7d31", "#a5a5a5", "#ffc000", "#5b9bd5", "#70ad47"];

/** 표준 색: 진한 빨강 … 자주 */
export const STANDARD_COLORS = ["#c00000", "#ff0000", "#ffc000", "#ffff00", "#92d050", "#00b050", "#00b0f0", "#0070c0", "#002060", "#7030a0"];

/** A variation of a theme colour: + lighter, − darker, by this fraction (0.4 = 40%). */
export type Variation = number;

function toHsl(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}

function fromHsl(h: number, s: number, l: number): string {
  const f = (p: number, q: number, t: number) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  let r = l, g = l, b = l;
  if (s) {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    r = f(p, q, h + 1 / 3);
    g = f(p, q, h);
    b = f(p, q, h - 1 / 3);
  }
  return "#" + [r, g, b].map((x) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, "0")).join("");
}

/** The five variations Office lists under a theme colour, by how light the colour is. */
export function variationsOf(hex: string): Variation[] {
  const l = toHsl(hex)[2];
  if (l <= 0.001) return [0.5, 0.35, 0.25, 0.15, 0.05];
  if (l >= 0.999) return [-0.05, -0.15, -0.25, -0.35, -0.5];
  if (l < 0.2) return [0.9, 0.75, 0.5, 0.25, 0.1];
  if (l > 0.8) return [-0.1, -0.25, -0.5, -0.75, -0.9];
  return [0.8, 0.6, 0.4, -0.25, -0.5];
}

/** DrawingML lumMod / lumOff: lighter x → l·(1−x)+x, darker x → l·(1−x). */
export function vary(hex: string, v: Variation): string {
  const [h, s, l] = toHsl(hex);
  return fromHsl(h, s, v > 0 ? l * (1 - v) + v : l * (1 + v));
}

// ── 최근에 사용한 색 (shared by every colour well, kept between runs) ──

const RECENT_KEY = "omw.recentColors";
const RECENT_MAX = 10;
let recent: string[] | null = null;

export function recentColors(): string[] {
  if (recent) return recent;
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    recent = Array.isArray(v) ? v.filter((x) => typeof x === "string" && /^#[0-9a-f]{6}$/.test(x)).slice(0, RECENT_MAX) : [];
  } catch {
    recent = [];
  }
  return recent;
}

/** A colour picked from 다른 색… (theme and standard colours are on the palette already, as in Office). */
export function rememberColor(hex: string) {
  const h = hex.toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(h)) return;
  recent = [h, ...recentColors().filter((x) => x !== h)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  } catch {
    /* private window: remembered for this run only */
  }
}
