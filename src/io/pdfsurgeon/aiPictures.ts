// PDF Surgeon — the pictures of an .ai as Illustrator has them. Illustrator draws a file from its native data; the PDF
// part beside it can be behind (a picture missing from it, or at its former place — seen with Illustrator 30.5,
// 2027-01-01). This compares the two and gives every picture of the native data to be placed as an object. Pages where
// the PDF has every picture at its place get objects too, unless art that stays in the background is drawn over one.
// Pure engine code (runs in the fidelity worker, core/fidelity/worker.ts).

import { encodePng } from "../formats/png";
import { PDF_BLEND } from "../../core/style/blend";
import type { BlendMode, Transform } from "../../core/types";
import { interpretNative } from "./aiNative";
import { aiNativeText } from "./aiPrivate";
import { hasEffectPictures } from "./aiArrange";
import { boxOk, mapBox, nodeBox, type Box, type ImageNode, type Node } from "./aiNativeScene";
import { cmykPixel } from "./cmyk";
import { openSurgeonDoc } from "./document";
import { modelPage } from "./elevate";
import { apply, inv, mul, type M } from "./matrix";

export interface AiPicture {
  /** index of the PDF picture it stands for (PageAnalysis.items), or -1 when the PDF page has none */
  item: number;
  /** the PDF already draws it at this place */
  pdf: boolean;
  png: Uint8Array;
  w: number;
  h: number;
  name: string;
  transform: Transform;
  /** visible part, in picture pixels */
  crop?: Box;
  opacity: number;
  blendMode: BlendMode;
  /** page boxes (px) of the art drawn over it: it goes under those */
  under: Box[];
}
export interface AiPagePictures {
  /** every picture of the PDF page is one of `pictures` (or is not seen in Illustrator): the background goes without them */
  strip: boolean;
  pictures: AiPicture[];
}

const U = 96 / 72;
const BLEND = ["Normal", "Multiply", "Screen", "Overlay", "SoftLight", "HardLight", "ColorDodge", "ColorBurn", "Darken", "Lighten", "Difference", "Exclusion", "Hue", "Saturation", "Color", "Luminosity"];
const blendOf = (k: number) => (Object.entries(PDF_BLEND).find(([, v]) => v === BLEND[k])?.[0] ?? "NORMAL") as BlendMode;
const cross = (a: Box, b: Box): Box => ({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });
const seen = (b: Box) => boxOk(b) && b.x1 - b.x0 > 0.05 && b.y1 - b.y0 > 0.05;

interface Leaf {
  node: Node;
  /** node space → art space */
  m: M;
  /** what its clips leave of it (art space) */
  box: Box;
  /** a clip that is not an upright rectangle, or a group's own transparency that one object cannot carry */
  odd: boolean;
  opacity: number;
  mode: number;
  name: string;
}

/** Is this path an upright rectangle? */
function isRect(d: string, b: Box): boolean {
  if (/[cvy]/.test(d)) return false;
  const pts = [...d.matchAll(/(-?[\d.eE+-]+) (-?[\d.eE+-]+) [ml]/g)].map((x) => [+x[1], +x[2]]);
  const near = (v: number, a: number, c: number) => Math.abs(v - a) < 0.02 || Math.abs(v - c) < 0.02;
  return pts.length >= 4 && pts.length <= 5 && pts.every(([x, y]) => near(x, b.x0, b.x1) && near(y, b.y0, b.y1));
}

function leaves(nodes: Node[], m: M, clip: Box, odd: boolean, opacity: number, mode: number, name: string, out: Leaf[]) {
  for (const n of nodes) {
    if ("clip" in n && n.clip && n.t !== "group") continue;
    if (n.t !== "group") {
      const xp = "xp" in n ? n.xp : undefined;
      const box = cross(clip, mapBox(m, nodeBox(n)));
      if (seen(box)) out.push({ node: n, m, box, odd, opacity: opacity * (xp?.opacity ?? 1), mode: xp?.mode || mode, name });
      continue;
    }
    const gm = n.m ? mul(n.m, m) : m;
    let c = clip, o = odd;
    if (n.clip) {
      const by = n.kids.filter((k) => (k.t === "path" || k.t === "text") && k.clip);
      if (by.length !== 1 || by[0].t !== "path" || !isRect(by[0].d, by[0].box) || Math.abs(gm[1]) + Math.abs(gm[2]) > 1e-6) o = true;
      if (by.length) c = cross(c, mapBox(gm, nodeBox({ ...n, m: undefined })));
    }
    // several objects under one group opacity / blend mode are not the same as each with its own
    if ((n.xp.opacity < 0.999 || n.xp.mode) && n.kids.filter((k) => !("clip" in k && k.clip && k.t !== "group")).length > 1) o = true;
    leaves(n.kids, gm, c, o, opacity * n.xp.opacity, n.xp.mode || mode, n.name || name, out);
  }
}

function pngOf(n: ImageNode): Uint8Array {
  const px = n.w * n.h, out = new Uint8Array(px * 4), d = n.data, a = n.alpha;
  let last = 0, rgb: number[] | null = null;
  for (let i = 0, o = 0; i < px; i++, o += 4) {
    out[o + 3] = a ? a[i] : 255;
    if (!out[o + 3]) continue;
    if (n.cs === "rgb") (out[o] = d[i * 3]), (out[o + 1] = d[i * 3 + 1]), (out[o + 2] = d[i * 3 + 2]);
    else if (n.cs === "gray") out[o] = out[o + 1] = out[o + 2] = d[i];
    else {
      // (as the rest of the page is shown; the same inks often follow each other)
      const key = (d[i * 4] << 24) | (d[i * 4 + 1] << 16) | (d[i * 4 + 2] << 8) | d[i * 4 + 3];
      if (key !== last || !rgb) (last = key), (rgb = cmykPixel(d[i * 4] / 255, d[i * 4 + 1] / 255, d[i * 4 + 2] / 255, d[i * 4 + 3] / 255).map((v) => Math.min(255, Math.max(0, Math.round(v)))));
      (out[o] = rgb[0]), (out[o + 1] = rgb[1]), (out[o + 2] = rgb[2]);
    }
  }
  return encodePng(out, n.w, n.h, px > 4e6 ? 2 : 5);
}

/** Picture pixels (y down) → page px as a node transform, or null when it is skewed. */
export function placedPicture(m: M, w: number, h: number): Transform | null {
  // unit square (y up) → picture pixels (y down)
  const p = mul([1 / w, 0, 0, -1 / h, 0, 1], m);
  const sx = Math.hypot(p[0], p[1]), det = p[0] * p[3] - p[1] * p[2];
  if (!(sx > 0) || !det) return null;
  const sy = det / sx;
  if (Math.abs(p[0] * p[2] + p[1] * p[3]) > 1e-3 * sx * Math.abs(sy)) return null;
  return { x: p[4], y: p[5], rotation: (Math.atan2(p[1], p[0]) * 180) / Math.PI, scale: sx, ...(Math.abs(sy - sx) > 1e-9 * sx ? { scaleY: sy } : {}) };
}

/** Pixel sizes of every picture, also of those clipped away. */
const sizes = (nodes: Node[], out = new Set<string>()): Set<string> => {
  for (const n of nodes) n.t === "group" ? sizes(n.kids, out) : n.t === "image" && out.add(`${n.w}x${n.h}`);
  return out;
};
const same = (a: readonly number[], b: readonly number[], tol: number) => a.every((v, i) => Math.abs(v - b[i]) < tol);

/** Is a picture of the page under something that does not become an object? (Placed above the background, it would hide it.) */
function buried(doc: Awaited<ReturnType<typeof openSurgeonDoc>>, page: number): boolean {
  const m = modelPage(doc, page, { prefix: "", vectors: "auto", picturesOut: true });
  const up = new Set<unknown>([...m.lines.flatMap((l) => l.shows), ...m.vectors.flatMap((v) => [v.path, v.shade])]);
  const at = (b: M) => mapBox(b, { x0: 0, y0: 0, x1: 1, y1: 1 });
  const below: Box[] = [];
  return m.analysis.items.some((x) => {
    if (x.kind === "image" && !x.name.startsWith("sh:")) {
      if (!x.hidden) below.push(at(x.base));
      return false;
    }
    if (!below.length || up.has(x) || ("hidden" in x && x.hidden)) return false;
    if (x.kind === "path" && (x.clip || x.paintOp === "n")) return false;
    const b: Box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    const add = (px: number, py: number) => ((b.x0 = Math.min(b.x0, px)), (b.y0 = Math.min(b.y0, py)), (b.x1 = Math.max(b.x1, px)), (b.y1 = Math.max(b.y1, py)));
    if (x.kind === "path") for (const s of x.segs) for (let i = 0; i + 1 < s.pts.length; i += 2) add(...apply(x.base, s.pts[i], s.pts[i + 1]));
    else if (x.kind === "text") {
      if (!x.glyphs.length) return false;
      x.glyphs.forEach((g) => (add(g.x0, g.y0), add(g.x1, g.y1)));
    } else return true; // (a shading kept in the background: its extent is its clip's)
    return below.some((o) => b.x1 > o.x0 && b.x0 < o.x1 && b.y1 > o.y0 && b.y0 < o.y1);
  });
}

/** The pages (index → pictures) whose pictures become objects. */
export async function aiPictures(bytes: Uint8Array): Promise<[number, AiPagePictures][]> {
  const doc = await openSurgeonDoc(bytes);
  const text = aiNativeText(doc);
  const native = text ? interpretNative(text) : null;
  if (!native || native.artboards.length !== doc.pageRefs.length || native.notes.has("damaged") || native.notes.has("too-large")) return [];
  const all: Leaf[] = [];
  leaves(native.art, [1, 0, 0, 1, 0, 0], { x0: -1e9, y0: -1e9, x1: 1e9, y1: 1e9 }, false, 1, 0, "", all);
  if (!all.some((l) => l.node.t === "image")) return [];
  const out: [number, AiPagePictures][] = [];
  let effects: boolean | undefined;
  native.artboards.forEach(({ box: b }, page) => {
    const model = modelPage(doc, page, { prefix: "", vectors: false });
    // (a page with bleed is larger than its artboard: centred on it)
    const sx = model.width / U - (b.x1 - b.x0), sy = model.height / U - (b.y1 - b.y0);
    if (!(sx > -1.5 && sx < 150 && sy > -1.5 && sy < 150)) return;
    const toPx: M = [U, 0, 0, -U, (sx / 2 - b.x0) * U, (b.y1 + sy / 2) * U];
    const pageBox: Box = { x0: 0, y0: 0, x1: model.width, y1: model.height };
    const here = all.map((l, z) => ({ l, z, px: cross(pageBox, mapBox(toPx, l.box)) })).filter((x) => seen(x.px));
    const pics = here.filter((x) => x.l.node.t === "image").map((x) => ({ ...x, n: x.l.node as ImageNode, m: mul(mul((x.l.node as ImageNode).m, x.l.m), toPx) }));
    // pair them with the PDF's pictures: the same place first, then the same pixels in drawing order
    const draws = model.analysis.items.flatMap((it, item) => (it.kind === "image" && !it.name.startsWith("sh:") && !it.hidden ? [{ item, it }] : []));
    const pair = new Map<(typeof pics)[number], { item: number; pdf: boolean; exact: boolean }>();
    const free = new Set(draws);
    for (const at of [true, false])
      for (const p of pics) {
        if (pair.has(p)) continue;
        for (const d of free) {
          const px = d.it.w === p.n.w && d.it.h === p.n.h, place = same(d.it.base, p.m, 0.75);
          if (at ? !place : !px) continue;
          free.delete(d);
          pair.set(p, { item: d.item, pdf: place, exact: px });
          break;
        }
      }
    // a picture of the PDF that the native data draws out of sight is no loss; any other (an effect made into a
    // picture, art split in tiles …) means the two parts cannot be matched picture by picture
    const size = sizes(native.art);
    if ([...free].some((d) => !size.has(`${d.it.w}x${d.it.h}`))) return;
    const ok = (p: (typeof pics)[number]) => !p.l.odd && !p.n.jpeg && !!placedPicture(p.m, p.n.w, p.n.h);
    const strip = pics.every((p) => ok(p) && pair.get(p)?.exact !== false);
    // the PDF shows them all: nothing has to be put right, so only where taking them out of it cannot change the look
    if (pics.every((p) => pair.get(p)?.pdf)) {
      if (!pics.length) return;
      // (what an effect drew is no picture of its own: none of this page's is taken out, pdfPictures.ts included)
      if ((effects ??= hasEffectPictures(text!))) return void out.push([page, { strip: false, pictures: [] }]);
      if (!strip || buried(doc, page)) return;
    }
    const pictures = pics
      .filter((p) => ok(p) && (strip || !pair.has(p)))
      .map((p): AiPicture => {
        const { w, h } = p.n;
        const back = inv(mul([1 / w, 0, 0, -1 / h, 0, 1], p.m))!;
        const c = cross({ x0: 0, y0: 0, x1: w, y1: h }, mapBox(back, mapBox(toPx, p.l.box)));
        const cut = c.x0 > 0.01 || c.y0 > 0.01 || c.x1 < w - 0.01 || c.y1 < h - 0.01;
        const t = pair.get(p);
        return {
          item: t?.item ?? -1,
          pdf: !!t?.pdf,
          png: pngOf(p.n),
          w,
          h,
          name: p.l.name,
          transform: placedPicture(p.m, w, h)!,
          ...(cut ? { crop: c } : {}),
          opacity: Math.round(p.l.opacity * 1000) / 1000,
          blendMode: blendOf(p.l.mode),
          under: here.filter((x) => x.z > p.z && seen(cross(x.px, p.px))).map((x) => mapBox(toPx, x.l.box)),
        };
      });
    if (pictures.length || (strip && draws.length)) out.push([page, { strip, pictures }]);
  });
  return out;
}
