// PDF Surgeon — the pictures of a page as objects, read from the PDF part alone: one by one, so a picture that cannot
// be an object (cut to a shape, see-through by a mask, inside a shared form) leaves the others free. Light enough for a
// phone, where Illustrator's native data (aiPictures.ts, hundreds of MB unpacked) is not read.
// A picture is taken out only when nothing that stays in the background is painted over it: as an object it lies above
// the background and would hide that.
// Pure engine code (no DOM).

import { applyTransform } from "../../core/geom";
import type { Transform } from "../../core/types";
import { encodePng } from "../formats/png";
import { PDFRawStream, PDFStream } from "pdf-lib";
import { placedPicture } from "./aiPictures";
import { cmykPixel } from "./cmyk";
import { dget, look, nameOf, numArray, numOf, streamBytes, toVal, type SurgeonDoc } from "./document";
import { maskedAt, modelPage, type ElevateOptions, type PageModel } from "./elevate";
import { decodeFilters, filtersOf, isImageFilter } from "./filters";
import { resCategory, type ImageDraw } from "./interpret";
import { apply, mul, type M } from "./matrix";

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface PdfPicture {
  /** index in PageAnalysis.items */
  item: number;
  bytes: Uint8Array;
  mime: "image/png" | "image/jpeg";
  /** a JPEG's transparency (w × h, 8 bit), which the caller puts in */
  alpha?: Uint8Array;
  w: number;
  h: number;
  name: string;
  transform: Transform;
  crop?: Box;
  /** a large picture without its empty margins: the whole one (w|h|x|y|rotation|scale|scaleY), as Illustrator's data has it */
  whole?: string;
}

/** Pictures with more pixels than this stay in the background (unpacked: 4 bytes each). */
const MAX_PIXELS = 24e6;
/** Larger ones with transparency are read without their empty margins (a logo on a 35-megapixel canvas). */
const TRIM_FROM = 4e6;
const MAX_SAMPLES = 64e6;
const PATH_END = new Set(["S", "s", "f", "F", "f*", "B", "B*", "b", "b*", "n"]);
const cross = (a: Box, b: Box): Box => ({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });
const EVERYWHERE: Box = { x0: -1e9, y0: -1e9, x1: 1e9, y1: 1e9 };

/** What the clips leave visible at each picture of the page's own content (page px); null = a clip that is not an upright rectangle. */
function clipsAt(model: PageModel): Map<number, Box | null> {
  const out = new Map<number, Box | null>();
  let m: M = model.viewport, clip: Box | null = EVERYWHERE;
  const stack: { m: M; clip: Box | null }[] = [];
  let pts: [number, number][] = [], starts = 0, curved = false, pending = false;
  const upright = (): Box | null => {
    if (curved || starts !== 1 || pts.length < 4 || pts.length > 5) return null;
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const b = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
    const near = (v: number, a: number, c: number) => Math.abs(v - a) < 0.02 || Math.abs(v - c) < 0.02;
    // (every corner of the box is a point, each side is straight along an axis)
    const ok = pts.every(([x, y]) => near(x, b.x0, b.x1) && near(y, b.y0, b.y1)) && pts.slice(1).every((p, i) => Math.abs(p[0] - pts[i][0]) < 0.02 || Math.abs(p[1] - pts[i][1]) < 0.02);
    return ok ? b : null;
  };
  model.analysis.units.get("page")?.ops.forEach(({ op, args }, i) => {
    const n = args as number[];
    if (op === "q") stack.push({ m, clip });
    else if (op === "Q") ({ m, clip } = stack.pop() ?? { m, clip });
    else if (op === "cm") m = mul(n as unknown as M, m);
    else if (op === "m") (pts.push(apply(m, n[0], n[1])), starts++);
    else if (op === "l") pts.push(apply(m, n[0], n[1]));
    else if (op === "c" || op === "v" || op === "y") curved = true;
    else if (op === "re") {
      const [x, y, w, h] = n;
      pts.push(apply(m, x, y), apply(m, x + w, y), apply(m, x + w, y + h), apply(m, x, y + h));
      starts++;
    } else if (op === "W" || op === "W*") pending = true;
    else if (PATH_END.has(op)) {
      if (pending) {
        const b = upright();
        clip = b && clip ? cross(clip, b) : null;
      }
      (pts = []), (starts = 0), (curved = pending = false);
    } else if (op === "Do") out.set(i, clip);
  });
  return out;
}

/** Components of a baseline / progressive JPEG (0 = not one). */
function jpegParts(b: Uint8Array): number {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 0;
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) return 0;
    const k = b[i + 1];
    if (k === 0xff) {
      i++;
      continue;
    }
    if (k >= 0xc0 && k <= 0xcf && k !== 0xc4 && k !== 0xc8 && k !== 0xcc) return b[i + 9];
    i += 2 + ((b[i + 2] << 8) | b[i + 3]);
  }
  return 0;
}

/** Colour components of a picture's colour space, with the palette of an indexed one; null = not read here. */
function spaceOf(doc: SurgeonDoc, res: unknown, cs: ReturnType<typeof look>): { n: 1 | 3 | 4; palette?: Uint8Array } | null {
  const ctx = doc.ctx;
  let name = nameOf(cs);
  if (name) {
    const base = { DeviceGray: 1, G: 1, CalGray: 1, DeviceRGB: 3, RGB: 3, DeviceCMYK: 4, CMYK: 4 }[name];
    if (base) return { n: base as 1 | 3 | 4 };
    cs = look(ctx, resCategory(doc, res as never, "ColorSpace", name));
    if (!cs || nameOf(cs)) return null;
  }
  const arr = cs as unknown as { size?: () => number; get?: (i: number) => never };
  if (!arr?.get || !arr.size) return null;
  name = nameOf(look(ctx, arr.get(0)));
  if (name === "CalRGB") return { n: 3 };
  if (name === "CalGray") return { n: 1 };
  if (name === "ICCBased") {
    const s = look(ctx, arr.get(1));
    const n = s instanceof PDFStream ? numOf(dget(ctx, s.dict, "N")) : undefined;
    return n === 1 || n === 3 || n === 4 ? { n } : null;
  }
  if (name === "Indexed" || name === "I") {
    const base = spaceOf(doc, res, look(ctx, arr.get(1)));
    const table = look(ctx, arr.get(3));
    const bytes = table instanceof PDFStream ? streamBytes(ctx, table) : (table as unknown as { asBytes?: () => Uint8Array })?.asBytes?.();
    return base && !base.palette && bytes ? { n: base.n, palette: bytes } : null;
  }
  return null;
}

/** An 8-bit one-channel picture (a soft mask) at w × h, or null. */
function maskBytes(doc: SurgeonDoc, s: PDFStream, w: number, h: number): Uint8Array | null {
  const d = s.dict, mw = numOf(dget(doc.ctx, d, "Width")) ?? 0, mh = numOf(dget(doc.ctx, d, "Height")) ?? 0;
  if (numOf(dget(doc.ctx, d, "BitsPerComponent")) !== 8 || dget(doc.ctx, d, "Matte") || !mw || !mh || mw * mh > MAX_SAMPLES) return null;
  const dec = numArray(doc.ctx, dget(doc.ctx, d, "Decode"));
  if (dec && !(dec[0] === 0 && dec[1] === 1)) return null;
  const px = streamBytes(doc.ctx, s);
  if (px.length < mw * mh) return null;
  if (mw === w && mh === h) return px.subarray(0, w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0, o = 0; y < h; y++) {
    const row = Math.floor(((y + 0.5) * mh) / h) * mw;
    for (let x = 0; x < w; x++) out[o++] = px[row + Math.floor(((x + 0.5) * mw) / w)];
  }
  return out;
}

/** The part of a picture that is not fully transparent. */
function filled(alpha: Uint8Array, w: number, h: number): Box | null {
  let x0 = w, x1 = 0, y0 = h, y1 = 0;
  for (let y = 0; y < h; y++) {
    const row = alpha.subarray(y * w, (y + 1) * w);
    let a = 0;
    while (a < w && !row[a]) a++;
    if (a === w) continue;
    let b = w;
    while (!row[b - 1]) b--;
    (x0 = Math.min(x0, a)), (x1 = Math.max(x1, b)), (y0 = Math.min(y0, y)), (y1 = y + 1);
  }
  return x1 > x0 ? { x0, y0, x1, y1 } : null;
}

/** The picture's file: its own JPEG, or its samples as a PNG. Null = a kind that stays in the background. */
function fileOf(doc: SurgeonDoc, model: PageModel, it: ImageDraw): (Pick<PdfPicture, "bytes" | "mime" | "alpha"> & { part?: Box }) | null {
  const ctx = doc.ctx, res = model.analysis.units.get(it.unit)!.resources;
  const xo = look(ctx, resCategory(doc, res, "XObject", it.name));
  if (!(xo instanceof PDFRawStream)) return null;
  const d = xo.dict, { w, h } = it;
  if (dget(ctx, d, "ImageMask") || dget(ctx, d, "Mask") || numOf(dget(ctx, d, "BitsPerComponent")) !== 8) return null;
  const sm = look(ctx, dget(ctx, d, "SMask"));
  const alpha = sm instanceof PDFStream ? maskBytes(doc, sm, w, h) : undefined;
  if (alpha === null) return null;
  const cs = spaceOf(doc, res, look(ctx, dget(ctx, d, "ColorSpace")));
  if (!cs) return null;
  const range = numArray(ctx, dget(ctx, d, "Decode"));
  if (range && !(cs.palette ? range[0] === 0 && range[1] === 255 : range.every((v, i) => v === i % 2))) return null;
  const filters = filtersOf(toVal(dget(ctx, d, "Filter")), toVal(dget(ctx, d, "DecodeParms")));
  const last = filters[filters.length - 1];
  if (last && isImageFilter(last.name)) {
    if (!/^DCT/.test(last.name) || cs.palette || w * h > MAX_PIXELS) return null;
    const bytes = decodeFilters(xo.contents, filters.slice(0, -1)).slice();
    const parts = jpegParts(bytes);
    return parts === cs.n && parts !== 4 ? { bytes, mime: "image/jpeg", ...(alpha ? { alpha } : {}) } : null;
  }
  const part = (alpha && w * h > TRIM_FROM && filled(alpha, w, h)) || { x0: 0, y0: 0, x1: w, y1: h };
  const W = part.x1 - part.x0, H = part.y1 - part.y0, n = W * H, step = cs.palette ? 1 : cs.n;
  if (n > MAX_PIXELS) return null;
  const px = decodeFilters(xo.contents, filters);
  if (px.length < w * h * step) return null;
  const from = cs.palette ?? px, out = new Uint8Array(n * 4);
  let key = -1, rgb: readonly number[] = [0, 0, 0];
  for (let j = 0, o = 0; j < n; j++, o += 4) {
    const i = (part.y0 + Math.floor(j / W)) * w + part.x0 + (j % W);
    const at = cs.palette ? px[i] * cs.n : i * cs.n;
    if (cs.n === 1) out[o] = out[o + 1] = out[o + 2] = from[at];
    else if (cs.n === 3) (out[o] = from[at]), (out[o + 1] = from[at + 1]), (out[o + 2] = from[at + 2]);
    else {
      const k = ((from[at] << 24) | (from[at + 1] << 16) | (from[at + 2] << 8) | from[at + 3]) >>> 0;
      if (k !== key) (key = k), (rgb = cmykPixel(from[at] / 255, from[at + 1] / 255, from[at + 2] / 255, from[at + 3] / 255).map((v) => Math.min(255, Math.max(0, Math.round(v)))));
      (out[o] = rgb[0]), (out[o + 1] = rgb[1]), (out[o + 2] = rgb[2]);
    }
    out[o + 3] = alpha ? alpha[i] : 255;
  }
  return { bytes: encodePng(out, W, H, n > 4e6 ? 2 : 5), mime: "image/png", ...(n < w * h ? { part } : {}) };
}

/** Page box of everything painted that is not an object of `m` (k → box), pictures in `out` left aside. */
function staying(m: PageModel, out: ReadonlySet<number>): [number, Box][] {
  const up = new Set<unknown>([...m.lines.flatMap((l) => l.shows), ...m.vectors.flatMap((v) => [v.path, v.shade])]);
  return m.analysis.items.flatMap((x, k): [number, Box][] => {
    if (out.has(k) || up.has(x) || ("hidden" in x && x.hidden)) return [];
    if (x.kind === "path" && (x.clip || x.paintOp === "n")) return [];
    const b: Box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    const add = (p: [number, number]) => ((b.x0 = Math.min(b.x0, p[0])), (b.y0 = Math.min(b.y0, p[1])), (b.x1 = Math.max(b.x1, p[0])), (b.y1 = Math.max(b.y1, p[1])));
    if (x.kind === "path") for (const s of x.segs) for (let i = 0; i + 1 < s.pts.length; i += 2) add(apply(x.base, s.pts[i], s.pts[i + 1]));
    else if (x.kind === "text") for (const g of x.glyphs) (add([g.x0, g.y0]), add([g.x1, g.y1]));
    else if (x.name.startsWith("sh:")) return [[k, EVERYWHERE]]; // (as large as its clip)
    else for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) add(apply(x.base, u, v));
    return b.x1 >= b.x0 ? [[k, b]] : [];
  });
}

/** The pictures of a page that can be objects, in drawing order. */
export function pdfPictures(doc: SurgeonDoc, pageIndex: number, opts: Omit<ElevateOptions, "picturesOut">): PdfPicture[] {
  const plain = modelPage(doc, pageIndex, { ...opts, vectors: false });
  const unit = plain.analysis.units.get("page");
  if (!unit) return [];
  const clips = clipsAt(plain), page: Box = { x0: 0, y0: 0, x1: plain.width, y1: plain.height };
  const found = new Map<number, { it: ImageDraw; transform: Transform; box: Box; crop?: Box }>();
  plain.analysis.items.forEach((it, k) => {
    if (it.kind !== "image" || it.hidden || it.name.startsWith("sh:") || it.unit !== "page" || !it.w || !it.h || it.w * it.h > MAX_SAMPLES || maskedAt(doc, unit, it.op)) return;
    const clip = clips.get(it.op), transform = placedPicture(it.base, it.w, it.h);
    if (!clip || !transform) return;
    const c = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) => apply(it.base, u, v));
    const whole = { x0: Math.min(...c.map((p) => p[0])), y0: Math.min(...c.map((p) => p[1])), x1: Math.max(...c.map((p) => p[0])), y1: Math.max(...c.map((p) => p[1])) };
    const box = cross(whole, clip), seen = cross(box, page);
    if (!(seen.x1 - seen.x0 > 0.05 && seen.y1 - seen.y0 > 0.05)) return;
    let crop: Box | undefined;
    if (box.x0 > whole.x0 + 0.05 || box.y0 > whole.y0 + 0.05 || box.x1 < whole.x1 - 0.05 || box.y1 < whole.y1 - 0.05) {
      const [a, b, cc, d, e, f] = it.base;
      if (Math.abs(b) + Math.abs(cc) > 1e-6) return; // (a turned picture in an upright window)
      const us = [(box.x0 - e) / a, (box.x1 - e) / a], vs = [1 - (box.y0 - f) / d, 1 - (box.y1 - f) / d];
      crop = { x0: Math.min(...us) * it.w, x1: Math.max(...us) * it.w, y0: Math.min(...vs) * it.h, y1: Math.max(...vs) * it.h };
    }
    found.set(k, { it, transform, box, ...(crop ? { crop } : {}) });
  });
  // what stays behind decides which pictures can come out, and the other way round: until nothing changes
  const files = new Map<number, ReturnType<typeof fileOf>>();
  for (let again = found.size > 0; again; ) {
    again = false;
    const set = new Set(found.keys());
    const back = staying(modelPage(doc, pageIndex, { ...opts, picturesOut: [...set] }), set);
    for (const [k, p] of found) if (back.some(([j, b]) => j > k && b.x1 > p.box.x0 && b.x0 < p.box.x1 && b.y1 > p.box.y0 && b.y0 < p.box.y1)) again = found.delete(k);
    if (again) continue;
    for (const [k, p] of found) {
      if (files.has(k)) continue;
      let f: ReturnType<typeof fileOf> = null;
      try {
        f = fileOf(doc, plain, p.it);
      } catch {
        /* unreadable here: it stays where it is */
      }
      files.set(k, f);
      if (!f) again = found.delete(k);
    }
  }
  return [...found].map(([item, p]): PdfPicture => {
    const { part, ...file } = files.get(item)!, { w, h } = p.it, t = p.transform, name = p.it.layer ?? "";
    if (!part) return { item, ...file, w, h, name, transform: t, ...(p.crop ? { crop: p.crop } : {}) };
    // the same place without the margins
    const [x, y] = applyTransform(t, [part.x0, part.y0]), W = part.x1 - part.x0, H = part.y1 - part.y0;
    const c = p.crop && cross({ x0: p.crop.x0 - part.x0, y0: p.crop.y0 - part.y0, x1: p.crop.x1 - part.x0, y1: p.crop.y1 - part.y0 }, { x0: 0, y0: 0, x1: W, y1: H });
    const cut = c && (c.x0 > 0.01 || c.y0 > 0.01 || c.x1 < W - 0.01 || c.y1 < H - 0.01);
    return { item, ...file, w: W, h: H, name, transform: { ...t, x, y }, ...(cut ? { crop: c } : {}), whole: [w, h, t.x, t.y, t.rotation, t.scale, t.scaleY ?? t.scale].join("|") };
  });
}
