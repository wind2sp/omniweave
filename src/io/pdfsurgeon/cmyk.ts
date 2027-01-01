// CMYK ↔ RGB for the screen. The polynomial is pdf.js' (Apache-2.0, src/core/colorspace.js DeviceCmykCS: US Web Coated
// SWOP), so an object elevated from a page has the colour the page shows; the inverse finds the inks of a picked colour.

type V3 = [number, number, number];
type V4 = [number, number, number, number];
const unit = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 0..1 inks → 0..255 RGB, not rounded. */
function raw(c: number, m: number, y: number, k: number): V3 {
  return [
    255 + c * (-4.387332384609988 * c + 54.48615194189176 * m + 18.82290502165302 * y + 212.25662451639585 * k - 285.2331026137004) + m * (1.7149763477362134 * m - 5.6096736904047315 * y - 17.873870861415444 * k - 5.497006427196366) + y * (-2.5217340131683033 * y - 21.248923337353073 * k + 17.5119270841813) + k * (-21.86122147463605 * k - 189.48180835922747),
    255 + c * (8.841041422036149 * c + 60.118027045597366 * m + 6.871425592049007 * y + 31.159100130055922 * k - 79.2970844816548) + m * (-15.310361306967817 * m + 17.575251261109482 * y + 131.35250912493976 * k - 190.9453302588951) + y * (4.444339102852739 * y + 9.8632861493405 * k - 24.86741582555878) + k * (-20.737325471181034 * k - 187.80453709719578),
    255 + c * (0.8842522430003296 * c + 8.078677503112928 * m + 30.89978309703729 * y - 0.23883238689178934 * k - 14.183576799673286) + m * (10.49593273432072 * m + 63.02378494754052 * y + 50.606957656360734 * k - 112.23884253719248) + y * (0.03296041114873217 * y + 115.60384449646641 * k - 193.58209356861505) + k * (-22.33816807309886 * k - 180.12613974708367),
  ];
}

/** Picture samples: 0..255 RGB. */
export const cmykPixel = (c: number, m: number, y: number, k: number): V3 => raw(c, m, y, k);

/**
 * 0..1 inks → 0..1 RGB of an object's colour. Black ink alone at 100 % is shown black, as Illustrator and Acrobat do
 * ("Display All Blacks as Rich Black").
 */
export function cmykToRgb(c: number, m: number, y: number, k: number): V3 {
  [c, m, y, k] = [unit(c), unit(m), unit(y), unit(k)];
  if (k > 0.9995 && c + m + y < 0.0015) return [0, 0, 0];
  return raw(c, m, y, k).map((v) => unit(v / 255)) as V3;
}

const off = (a: V3, b: V3) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

/** The inks that show as an RGB colour (0..1) — the nearest ones for a colour ink cannot show. */
export function rgbToCmyk(rgb: V3): V4 {
  if (Math.max(...rgb) < 0.002) return [0, 0, 0, 1];
  if (Math.min(...rgb) > 0.998) return [0, 0, 0, 0];
  const want = rgb.map((v) => v * 255) as V3;
  const miss = (x: V4) => off(raw(...x).map((v) => Math.min(255, Math.max(0, v))) as V3, want);
  // a grey: black ink alone
  if (Math.max(...rgb) - Math.min(...rgb) < 0.02) {
    let lo = 0, hi = 1;
    for (let i = 0; i < 24; i++) {
      const k = (lo + hi) / 2;
      if (raw(0, 0, 0, k)[1] > want[1]) lo = k;
      else hi = k;
    }
    const g: V4 = [0, 0, 0, lo];
    if (miss(g) < 6) return g;
  }
  const k0 = 1 - Math.max(...rgb);
  let best: V4 = [0, 0, 0, k0], err = Infinity;
  // less black first (the plain conversion's share shows too dark); every share up to it only for colours near the edge
  // of the inks, and never more black than the colour has: a pure red stays 0 100 100 0
  for (const k of [k0, k0 * 0.6, 0, ...Array.from({ length: 21 }, (_, i) => i / 20).filter((v) => v <= k0 * 1.5)]) {
    if (err < 0.5) break;
    let x: V3 = rgb.map((v) => unit((1 - v - k0) / Math.max(1e-6, 1 - k0))) as V3;
    for (let it = 0; it < 40; it++) {
      const f = raw(...x, k), e = miss([...x, k]);
      if (e < err) (err = e), (best = [...x, k]);
      if (e < 0.05) break;
      // one damped Gauss–Newton step on the three inks that can still move
      const h = 1e-4;
      const J = [0, 1, 2].map((j) => raw(...(x.map((v, i) => (i === j ? v + h : v)) as V3), k).map((v, i) => (v - f[i]) / h));
      const r = want.map((v, i) => v - f[i]);
      const A = [0, 1, 2].map((a) => [0, 1, 2].map((b) => J[a].reduce((s, v, i) => s + v * J[b][i], 0) + (a === b ? 30 : 0)));
      const g = [0, 1, 2].map((a) => J[a].reduce((s, v, i) => s + v * r[i], 0));
      const d = solve(A, g);
      const next = x.map((v, i) => unit(v + d[i])) as V3;
      if (next.every((v, i) => Math.abs(v - x[i]) < 1e-6)) break;
      x = next;
    }
  }
  // a trace of an ink that does not change what is seen is left out (a pure red is 0 100 100 0)
  for (let i = 0; i < 4; i++) {
    if (best[i] === 0 || best[i] >= 0.03) continue;
    const x = best.slice() as V4;
    x[i] = 0;
    if (miss(x) < err + 1.5) best = x;
  }
  return best;
}

function solve(A: number[][], g: number[]): V3 {
  const det = (m: number[][]) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const D = det(A) || 1;
  return [0, 1, 2].map((j) => det(A.map((row, i) => row.map((v, c) => (c === j ? g[i] : v)))) / D) as V3;
}
