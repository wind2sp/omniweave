// PDF Surgeon — "elevation": turn recorded drawing operations into editable scene nodes that stay
// linked to the operations they came from. Node ids are deterministic (prefix + page + index), so
// the original state of every node can be rebuilt from the untouched PDF at save time.

import { PDFArray, PDFName, PDFRef, PDFStream } from "pdf-lib";
import { t } from "../../i18n";
import { newText, newVector, type Contour, type TextNode, type TextRun, type VectorAnchor, type VectorNode } from "../../core/types";
import { dget, dictOf, look, numArray, numOf, streamBytes, hasArtworkMark, hasIllustratorData, hiddenOcgs, pageContent, pageResources, pageView, refKey, type SurgeonDoc } from "./document";
import { analyzePage, patternGradient, shadingGradient, type ImageDraw, type PageAnalysis, type PathPaint, type ShadeGradient, type StreamUnit, type TextShow } from "./interpret";
import { parseOps } from "./syntax";
import { paintBox } from "../../core/vector";
import type { Paint } from "../../core/style/types";
import { gradientFallbackHex } from "../../core/style/paint";
import { apply, inv, mul, toM, viewportMatrix, type M } from "./matrix";
import { cssFont, measure } from "../../core/text";
import { embeddedFontFamily } from "./pdfFonts";

export const PDF_UNIT = 96 / 72;
/** first baseline below the node top, as a fraction of the font size (core/text.ts, lineSpacing 1.2) */
export const BASELINE = 0.9;
export const LINE_SPACING = 1.2;

export interface TextLine {
  id: string;
  unit: string;
  shows: TextShow[];
  /** one entry per run in the node, in order */
  runs: { show: TextShow; sizePx: number; pdfWidth?: number }[];
  node: TextNode;
}

export interface VectorItem {
  /** painted with a shading pattern (a gradient fill / stroke) */
  pattern?: boolean;
  id: string;
  path: PathPaint;
  node: VectorNode;
  /** a gradient-filled shape: `path` is its clip path and this the shading (sh) painted through it */
  shade?: ImageDraw;
}

export interface ElevateOptions {
  /** stable per-document prefix, e.g. the first characters of the asset hash */
  prefix: string;
  /** "auto": only on pages with Illustrator data (AI files); true/false force it */
  vectors?: boolean | "auto";
  /**
   * Illustrator pages: text boxes side by side stay apart (a gap wider than an em ends the line). Off for pages
   * elevated under rules 2, whose node ids count the joined lines and whose CMYK colours were converted plainly
   * (index.ts ENGINE_VERSION). Default on.
   */
  splitFrames?: boolean;
  /**
   * the page's pictures are objects too (aiPictures.ts) — or those of these item numbers (pdfPictures.ts): what is
   * under them does not stay in the background for them
   */
  picturesOut?: boolean | readonly number[];
  /** above this many paths a page keeps its vectors in the background */
  maxVectors?: number;
}

export interface PageModel {
  pageIndex: number;
  analysis: PageAnalysis;
  /** default user space → page px */
  viewport: M;
  width: number;
  height: number;
  lines: TextLine[];
  vectors: VectorItem[];
  notes: string[];
}

export const textId = (prefix: string, page: number, i: number) => `ps_${prefix}_${page}_t${i}`;
export const vectorId = (prefix: string, page: number, i: number) => `ps_${prefix}_${page}_v${i}`;
/** A picture placed from Illustrator's native data (aiPictures.ts): `item` = the PDF picture it stands for, -1 = none (then `k` counts). */
export const pictureId = (prefix: string, page: number, item: number, k: number) => `ps_${prefix}_${page}_${item < 0 ? `n${k}` : `i${item}`}`;
export const isSurgeonId = (id: string, prefix: string, page: number) => id.startsWith(`ps_${prefix}_${page}_`);

/**
 * Is a soft mask, fill / stroke alpha below 1 or a blend mode other than Normal in force at op `at`? One forward pass
 * per stream unit (q / Q save and restore it; a later gs can switch each part off again), cached. `maskState` also
 * gives the index of the gs operator that set the soft mask in force.
 */
type MaskUnit = { ops: { op: string; args: unknown[] }[]; resources?: unknown };
const maskStates = new WeakMap<object, { bits: Uint8Array; gsAt: Int32Array }>();
function maskState(doc: SurgeonDoc, unit: MaskUnit, at: number): { bits: number; gsAt: number } {
  let st = maskStates.get(unit);
  if (!st) {
    const bits = new Uint8Array(unit.ops.length), gsAt = new Int32Array(unit.ops.length);
    const egs = dictOf(dget(doc.ctx, unit.resources as never, "ExtGState"));
    // bit 1 soft mask, 2 fill alpha, 4 stroke alpha, 8 blend mode
    let cur = 0, smAt = -1;
    const stack: [number, number][] = [];
    unit.ops.forEach((o, i) => {
      bits[i] = cur;
      gsAt[i] = smAt;
      if (o.op === "q") stack.push([cur, smAt]);
      else if (o.op === "Q") [cur, smAt] = stack.pop() ?? [0, -1];
      else if (o.op === "gs") {
        const nm = (o.args[0] as { name?: string })?.name;
        const g = nm ? dictOf(egs?.get(PDFName.of(nm)) ? look(doc.ctx, egs.get(PDFName.of(nm))) : undefined) : undefined;
        if (!g) return;
        const sm = g.get(PDFName.of("SMask"));
        if (sm) {
          const none = sm instanceof PDFName && sm.asString() === "/None";
          cur = none ? cur & ~1 : cur | 1;
          smAt = none ? -1 : i;
        }
        const ca = numOf(look(doc.ctx, g.get(PDFName.of("ca")))), CA = numOf(look(doc.ctx, g.get(PDFName.of("CA"))));
        if (ca !== undefined) cur = ca < 1 ? cur | 2 : cur & ~2;
        if (CA !== undefined) cur = CA < 1 ? cur | 4 : cur & ~4;
        const bm = look(doc.ctx, g.get(PDFName.of("BM")));
        if (bm instanceof PDFName) cur = ["/Normal", "/Compatible"].includes(bm.asString()) ? cur & ~8 : cur | 8;
      }
    });
    st = { bits, gsAt };
    maskStates.set(unit, st);
  }
  return { bits: st.bits[at] ?? 0, gsAt: st.gsAt[at] ?? -1 };
}
export function maskedAt(doc: SurgeonDoc, unit: MaskUnit | undefined, at: number): boolean {
  return !unit || maskState(doc, unit, at).bits !== 0;
}

/**
 * The soft mask in force at a shading as opacity stops over the page (px): a luminosity mask whose group only paints
 * one axial / radial grey shading, extended at both ends — Illustrator's "opacity mask" of a gradient that fades out.
 * `illustrator`: the opacity Illustrator shows for its own opacity mask (a non-isolated DeviceGray group drawn with
 * perceptual intent): its colour management does not take the mask's black to 0 — measured 2026-11-23 against
 * Illustrator 2026, alpha ≈ 0.115 + 0.885 × grey, where PDF viewers show alpha = grey.
 */
function maskFade(doc: SurgeonDoc, unit: StreamUnit, sh: ImageDraw, illustrator: boolean): { g: ShadeGradient; toPage: M; alpha: (lum: number) => number } | null {
  const ms = maskState(doc, unit, sh.op);
  if (ms.bits !== 1 || ms.gsAt < 0) return null;
  const egs = dictOf(dget(doc.ctx, unit.resources as never, "ExtGState"));
  const nm = (unit.ops[ms.gsAt].args[0] as { name?: string })?.name;
  const gsd = nm ? dictOf(look(doc.ctx, egs?.get(PDFName.of(nm)))) : undefined;
  const sm = dictOf(look(doc.ctx, gsd?.get(PDFName.of("SMask"))));
  const sub = look(doc.ctx, sm?.get(PDFName.of("S")));
  if (!sm || !(sub instanceof PDFName) || sub.asString() !== "/Luminosity" || sm.has(PDFName.of("TR"))) return null;
  const bc = look(doc.ctx, sm.get(PDFName.of("BC")));
  if (bc !== undefined) return null;
  const form = look(doc.ctx, sm.get(PDFName.of("G")));
  if (!(form instanceof PDFStream)) return null;
  let ops: ReturnType<typeof parseOps>;
  try {
    ops = parseOps(streamBytes(doc.ctx, form));
  } catch {
    return null;
  }
  // only state operators and one sh
  const shOps = ops.filter((o) => o.op === "sh");
  if (shOps.length !== 1 || ops.some((o) => !["q", "Q", "g", "G", "rg", "RG", "k", "K", "cs", "CS", "sc", "scn", "SC", "SCN", "ri", "gs", "cm", "BX", "EX", "i", "w", "sh"].includes(o.op))) return null;
  let m: M = toM(numArray(doc.ctx, dget(doc.ctx, form.dict, "Matrix"))) ?? [1, 0, 0, 1, 0, 0];
  for (const o of ops) {
    if (o.op === "cm") m = mul(o.args.map(Number) as M, m);
    if (o.op === "sh") break;
  }
  const fres = dictOf(dget(doc.ctx, form.dict, "Resources"));
  const shName = (shOps[0].args[0] as { name?: string })?.name;
  if (!shName) return null;
  const sd = look(doc.ctx, dget(doc.ctx, dictOf(dget(doc.ctx, fres, "Shading")), shName));
  const extO = look(doc.ctx, dget(doc.ctx, sd instanceof PDFStream ? sd.dict : dictOf(sd), "Extend"));
  if (!(extO instanceof PDFArray) || extO.asArray().some((e) => String(look(doc.ctx, e)) !== "true")) return null;
  const g = shadingGradient(doc, fres, shName);
  if (!g) return null;
  // the mask's space is the CTM at the gs that set it: the shading's CTM without the cm operators after that gs
  let after: M = [1, 0, 0, 1, 0, 0];
  for (let i = ms.gsAt + 1; i < sh.op; i++) {
    const o = unit.ops[i];
    if (o.op === "Q" || o.op === "q") return null;
    if (o.op === "cm") after = mul(o.args.map(Number) as M, after);
  }
  const back = inv(after);
  if (!back) return null;
  const ctmGs = mul(back, sh.base);
  const alpha = illustrator ? (l: number) => Math.min(1, 0.115 + 0.885 * l) : (l: number) => l;
  return { g, toPage: mul(m, ctmGs), alpha };
}

const marked = new WeakMap<object, boolean>();
/**
 * An Illustrator file whose page lost its /PieceInfo (re-saved by another tool) still carries Illustrator's "%AI<n>_"
 * comments: its paths are artwork to edit too. So is one whose data our own save dropped. Cached per document.
 */
export function illustratorMarked(doc: SurgeonDoc): boolean {
  let v = marked.get(doc);
  if (v === undefined) {
    const b = doc.plain;
    v = hasArtworkMark(doc);
    for (let i = v ? -1 : b.indexOf(0x25); i >= 0 && i + 5 < b.length; i = b.indexOf(0x25, i + 1))
      if (b[i + 1] === 0x41 && b[i + 2] === 0x49 && b[i + 3] >= 0x30 && b[i + 3] <= 0x39 && b[i + 4] === 0x5f) {
        v = true;
        break;
      }
    marked.set(doc, v);
  }
  return v;
}

/** Analyse a page and build its elevated nodes (pure: the same PDF always gives the same model). */
export function modelPage(doc: SurgeonDoc, pageIndex: number, opts: ElevateOptions): PageModel {
  const { view, rotate, userUnit } = pageView(doc, pageIndex);
  const vp = viewportMatrix(view, rotate, PDF_UNIT * userUnit);
  const notes: string[] = [];
  let content: Uint8Array;
  try {
    content = pageContent(doc, pageIndex);
  } catch (e) {
    notes.push(t("engine.pdf.edit.contentUnreadable", { error: (e as Error).message }));
    content = new Uint8Array(0);
  }
  const analysis = analyzePage(doc, vp.m, pageResources(doc, pageIndex), content, hiddenOcgs(doc), opts.splitFrames === false);
  notes.push(...analysis.notes);
  const sharedForms = formsShared(doc);
  const editableUnit = (key: string) => {
    const u = analysis.units.get(key);
    return !!u && u.uses === 1 && !(u.formRef && sharedForms.has(refKey(u.formRef)));
  };
  // text an image painted later covers (Illustrator's PDF copy: a caption under its own raster preview) is not seen
  // on the page: elevated, it would be drawn above that image — it stays in the background, where it was
  const outSet = typeof opts.picturesOut === "object" ? new Set(opts.picturesOut) : null;
  const isOut = (k: number) => (outSet ? outSet.has(k) : !!opts.picturesOut);
  const pictures = analysis.items.map((x, k) => [x, k] as const).filter(([x]) => x.kind === "image" && !x.hidden && !x.name.startsWith("sh:"));
  const aiPage = hasIllustratorData(doc, pageIndex) || illustratorMarked(doc);
  const lines = buildLines(analysis, editableUnit, opts.prefix, pageIndex, vp.width, aiPage && opts.splitFrames !== false ? 1 : 2.5).filter((l) => {
    const gs = l.shows.flatMap((s) => s.glyphs);
    if (!pictures.length || !gs.length) return true;
    const box = { x0: Math.min(...gs.map((g) => g.x0)), y0: Math.min(...gs.map((g) => g.y0)), x1: Math.max(...gs.map((g) => g.x1)), y1: Math.max(...gs.map((g) => g.y1)) };
    const first = Math.min(...l.shows.map((s) => analysis.items.indexOf(s)));
    return !pictures.some(([x, k]) => k > first && !isOut(k) && x.kind === "image" && overlaps(imageBox(x.base), box));
  });
  const wantVectors = opts.vectors === true || (opts.vectors !== false && (hasIllustratorData(doc, pageIndex) || illustratorMarked(doc)));
  let vectors: VectorItem[] = [];
  if (wantVectors) {
    // Paint order: the elevated vectors are drawn above the page background (the PDF without them), so a path
    // painted BELOW something that stays in the background (an image, a gradient (sh), a path we cannot elevate)
    // would cover it once elevated — e.g. an artboard fill under a gradient (ai_layers). Such a path stays in the
    // background, where it was; paths no later background item overlaps are elevated as before.
    // gradient-filled shapes (Illustrator: a clip path, then the shading painted through it): the pair is one object
    const shaded = new Map<number, { clip: PathPaint; node: VectorNode }>();
    const aiDoc = hasIllustratorData(doc, pageIndex) || illustratorMarked(doc);
    analysis.items.forEach((x, k) => {
      const prev = analysis.items[k - 1];
      if (x.kind !== "image" || !x.name.startsWith("sh:") || x.hidden || !prev || prev.kind !== "path" || !prev.clip || prev.unit !== x.unit || !editableUnit(x.unit)) return;
      const u = analysis.units.get(x.unit)!;
      const g = shadingGradient(doc, u.resources, x.name.slice(3));
      const contours = contoursOf(prev);
      if (!g || !contours.length) return;
      const box = paintBox({ contours });
      let fill = gradientPaint(g, x.base, box);
      // painted through a soft mask or with transparency: only a fading gradient (a grey luminosity mask over one
      // colour, Illustrator's opacity mask) becomes opacity stops; anything else stays in the background
      if (maskedAt(doc, u, x.op)) {
        const f = maskFade(doc, u, x, aiDoc);
        const one = new Set(g.stops.map((s) => s.hex.toLowerCase())).size === 1;
        if (!f || !one) return;
        const lum = (hex: string) => (parseInt(hex.slice(1, 3), 16) * 0.3 + parseInt(hex.slice(3, 5), 16) * 0.59 + parseInt(hex.slice(5, 7), 16) * 0.11) / 255;
        const mp = gradientPaint(f.g, f.toPage, box);
        if (mp.type !== "gradient") return;
        fill = { ...mp, stops: mp.stops.map((s) => ({ ...s, color: { hex: g.stops[0].hex, a: Math.round(f.alpha(lum(s.color.hex)) * 1000) / 1000 } })) };
      }
      const node = newVector(contours, (x.layer ? x.layer + " · " : "") + t("engine.default.gradientShape"));
      node.fill = fill.type === "gradient" ? gradientFallbackHex(fill.stops) : g.stops[0].hex;
      node.stroke = null;
      node.strokeWidth = 0;
      node.fillRule = prev.evenOdd ? "evenodd" : "nonzero";
      (node as VectorNode & { fills?: Paint[] }).fills = [fill];
      shaded.set(k, { clip: prev, node });
    });
    // paths painted with a shading pattern (`/Pattern cs /P0 scn`: Illustrator's gradient stroke, other producers'
    // gradient fills): gradient fills / strokes of the path's box
    const patterned = new Map<number, { fill?: Paint; stroke?: Paint }>();
    analysis.items.forEach((x, k) => {
      if (x.kind !== "path" || x.clip || x.hidden || x.paintOp === "n" || !(x.fill?.pattern || x.stroke?.pattern)) return;
      const u = analysis.units.get(x.unit);
      if (!u?.space) return;
      const contours = contoursOf(x);
      if (!contours.length) return;
      const box = paintBox({ contours });
      const one = (c: PathPaint["fill"]): Paint | null | undefined => {
        if (!c?.pattern) return undefined;
        const pg = c.patternName ? patternGradient(doc, u.resources, c.patternName) : null;
        return pg ? gradientPaint(pg.g, mul(pg.matrix, u.space!), box) : null;
      };
      const fill = one(x.fill), stroke = one(x.stroke);
      if (fill === null || stroke === null) return;
      patterned.set(k, { ...(fill ? { fill } : {}), ...(stroke ? { stroke } : {}) });
    });
    const masked: (boolean | undefined)[] = [];
    const eligible = (x: PathPaint, k: number) => vectorEligible(x) || (patterned.has(k) && x.segs.some((s) => s.op !== "m"));
    const elevatable = (x: (typeof analysis.items)[number], k = analysis.items.indexOf(x)): boolean => (x.kind === "path" && eligible(x, k) && editableUnit(x.unit) && !(masked[k] ??= maskedAt(doc, analysis.units.get(x.unit), x.paint))) || shaded.has(k);
    const above: Box[] = [];
    const keep = new Set<number>();
    let lastClip: Box | null = null;
    const boxes = analysis.items.map((x) => {
      if (x.kind === "path") {
        // path operands are user space: into page px with the CTM at construction, as the vector nodes are
        const bx = segsBox(x.segs, x.base);
        if (x.clip) lastClip = bx;
        return bx;
      }
      if (x.kind === "image") return x.name.startsWith("sh:") ? lastClip ?? { x0: -1e9, y0: -1e9, x1: 1e9, y1: 1e9 } : imageBox(x.base);
      // text that stays in the background (not elevated) must not be covered either
      if (x.kind === "text" && x.glyphs.length && !lines.some((l) => l.shows.includes(x))) {
        const xs = x.glyphs.flatMap((g) => [g.x0, g.x1]), ys = x.glyphs.flatMap((g) => [g.y0, g.y1]);
        const h = Math.abs(x.fontSize) * Math.hypot(x.start[2], x.start[3]);
        return { x0: Math.min(...xs) - h, y0: Math.min(...ys) - h, x1: Math.max(...xs) + h, y1: Math.max(...ys) + h };
      }
      return null;
    });
    for (let k = analysis.items.length - 1; k >= 0; k--) {
      const x = analysis.items[k], bx = boxes[k];
      if (!bx) continue;
      const up = elevatable(x, k);
      if (up) {
        // kept in the background: then it is itself something the paths below it must not cover
        if (above.some((o) => overlaps(o, bx))) {
          keep.add(k);
          above.push(bx);
        }
      } else if (x.kind === "image" ? !x.hidden && !(isOut(k) && !x.name.startsWith("sh:")) : x.kind === "text" ? true : x.kind === "path" && !x.clip && x.paintOp !== "n" && !x.hidden) above.push(bx);
    }
    const paths = analysis.items.map((x, k) => [x, k] as const).filter(([x, k]) => elevatable(x, k) && !keep.has(k));
    const max = opts.maxVectors ?? 3000;
    if (paths.length > max) notes.push(t("engine.pdf.edit.tooManyPaths", { n: paths.length.toLocaleString(), max: max.toLocaleString() }));
    else
      vectors = paths.map(([x, k], i) => {
        const id = vectorId(opts.prefix, pageIndex, i);
        const sh = shaded.get(k);
        if (sh && x.kind === "image") return { id, path: sh.clip, node: { ...sh.node, id }, shade: x };
        const node = vectorNode(x as PathPaint, id, i);
        const pt = patterned.get(k);
        if (pt?.fill?.type === "gradient") {
          (node as VectorNode & { fills?: Paint[] }).fills = [pt.fill];
          node.fill = gradientFallbackHex(pt.fill.stops);
        }
        if (pt?.stroke?.type === "gradient") {
          (node as VectorNode & { strokes?: { paint: Paint; width: number }[] }).strokes = [{ paint: pt.stroke, width: node.strokeWidth }];
          node.stroke = gradientFallbackHex(pt.stroke.stops);
        }
        return { id, path: x as PathPaint, node, ...(pt ? { pattern: true } : {}) };
      });
  }
  return { pageIndex, analysis, viewport: vp.m, width: vp.width, height: vp.height, lines, vectors, notes };
}

/** Form XObjects listed in the resources of more than one page (editing them would change every page). */
function formsShared(doc: SurgeonDoc): Set<string> {
  const counts = new Map<string, number>();
  doc.pageRefs.forEach((_, i) => {
    const xo = dictOf(dget(doc.ctx, pageResources(doc, i), "XObject"));
    const seen = new Set<string>();
    for (const [, v] of xo?.entries() ?? []) if (v instanceof PDFRef) seen.add(refKey(v));
    for (const k of seen) counts.set(k, (counts.get(k) ?? 0) + 1);
  });
  return new Set([...counts].filter(([, n]) => n > 1).map(([k]) => k));
}

// ───────── text lines ─────────

function textEligible(s: TextShow): boolean {
  return !s.font.unsupported && s.et >= 0 && !s.hidden && !s.clipped && s.tr !== 3 && s.glyphs.length > 0 && s.glyphs.some((g) => g.ch.trim());
}

const angleOf = (m: M) => Math.atan2(m[1], m[0]);
const sizePxOf = (s: TextShow) => Math.abs(s.fontSize) * Math.hypot(s.start[2], s.start[3]);

/** Position of a point along / across the baseline direction of `ref`. */
function frame(ref: TextShow) {
  const ang = angleOf(ref.start);
  const ux = Math.cos(ang), uy = Math.sin(ang);
  const ox = ref.glyphs[0].x0, oy = ref.glyphs[0].y0;
  return (x: number, y: number) => ({ along: (x - ox) * ux + (y - oy) * uy, across: -(x - ox) * uy + (y - oy) * ux });
}

function buildLines(a: PageAnalysis, editable: (unit: string) => boolean, prefix: string, page: number, pageW: number, maxGap: number): TextLine[] {
  const groups: TextShow[][] = [];
  let cur: TextShow[] = [];
  let end = 0;
  let pos: ReturnType<typeof frame> | null = null;
  for (const it of a.items) {
    if (it.kind !== "text" || !textEligible(it) || !editable(it.unit)) continue;
    const size = sizePxOf(it);
    if (cur.length && pos) {
      const head = cur[0];
      const p0 = pos(it.glyphs[0].x0, it.glyphs[0].y0);
      const sameDir = Math.abs(angleOf(it.start) - angleOf(head.start)) < 0.02;
      const sameLine = Math.abs(p0.across) < Math.max(sizePxOf(head), size) * 0.35;
      const gap = p0.along - end;
      if (it.unit === head.unit && sameDir && sameLine && gap > -size * 0.5 && gap < size * maxGap) {
        cur.push(it);
        end = Math.max(end, pos(it.glyphs[it.glyphs.length - 1].x1, it.glyphs[it.glyphs.length - 1].y1).along);
        continue;
      }
    }
    if (cur.length) groups.push(cur);
    cur = [it];
    pos = frame(it);
    end = pos(it.glyphs[it.glyphs.length - 1].x1, it.glyphs[it.glyphs.length - 1].y1).along;
  }
  if (cur.length) groups.push(cur);
  return groups.map((g, i) => textLine(g, textId(prefix, page, i), pageW));
}

/** does it show a glyph that only the PDF's own font program has (small caps, swashes …)? */
const ownGlyphs = (s: TextShow) => !!s.font.glyphChars && s.glyphs.some((g) => s.font.glyphChars!.has(g.ch));
const runKey = (s: TextShow) => `${s.font.id}|${ownGlyphs(s) ? "own|" : ""}${Math.round(sizePxOf(s) * 100)}|${s.fill.hex}`;

function textLine(shows: TextShow[], id: string, pageW: number): TextLine {
  const head = shows[0];
  const sizePx = sizePxOf(head);
  const runs: { show: TextShow; sizePx: number; pdfWidth?: number }[] = [];
  const textRuns: TextRun[] = [];
  const pos = frame(head);
  let lastEnd: number | null = null;
  let lastCh = "";
  // where each text run ends along the line in the PDF (to match its width in the editing font, below)
  const runEnd: number[] = [];
  // each run's width in its own font without the PDF's character and word spacing
  const natural: number[] = [];
  const lineStart = pos(head.glyphs[0].x0, head.glyphs[0].y0).along;
  for (const s of shows) {
    let piece = "";
    let nat = 0;
    const th = ((s.tz || 100) / 100) * Math.hypot(s.start[0], s.start[1]);
    for (const g of s.glyphs) {
      const p = pos(g.x0, g.y0);
      const sz = sizePxOf(s);
      nat += Math.hypot(g.x1 - g.x0, g.y1 - g.y0) - (s.tc + (g.ch === " " && !s.font.composite ? s.tw : 0)) * th;
      if (lastEnd != null && p.along - lastEnd > sz * 0.2 && !/\s$/.test(lastCh) && !/^\s/.test(g.ch)) {
        piece += " ";
        nat += sz * 0.25;
      }
      piece += g.ch;
      lastCh = g.ch || lastCh;
      lastEnd = pos(g.x1, g.y1).along;
    }
    const prev = runs[runs.length - 1];
    if (prev && runKey(prev.show) === runKey(s)) {
      textRuns[textRuns.length - 1].text += piece;
      natural[natural.length - 1] += nat;
      runEnd[runEnd.length - 1] = lastEnd ?? lineStart;
    } else {
      runs.push({ show: s, sizePx: sizePxOf(s) });
      textRuns.push(runOf(s, piece));
      natural.push(nat);
      runEnd.push(lastEnd ?? lineStart);
    }
  }
  // The PDF places glyphs one by one (TJ adjustments, Tc / Tw, Word's word-by-word strings): laid out with natural
  // advances the line came out shorter or longer than the original. Each run gets the letter spacing that makes its
  // width in the editing font the PDF's (within ±40 % of the font size per character, else left alone).
  let from = lineStart;
  textRuns.forEach((r, k) => {
    const n = [...r.text].length;
    const want = runEnd[k] - from;
    from = runEnd[k];
    if (n < 2 || !(want > 0)) return;
    // saving an edited line writes its text again with one Tc: write.ts compares this width (unscaled text space)
    // with the run's text as it writes it and spreads the difference (TJ gaps, word gaps) over the characters
    const sh = runs[k].show;
    const th = (sh.tz || 100) / 100, hx = Math.hypot(sh.start[0], sh.start[1]);
    if (hx > 0) runs[k].pdfWidth = want / (th * hx);
    // the embedded font may still be loading, but its natural advances are the PDF's own: nothing to measure
    const own = r.fontFamily.startsWith("omw-pdf-");
    const ls = (want - (own ? natural[k] : measure(r.text, cssFont(r)))) / n;
    if (Math.abs(ls) > 0.01 && Math.abs(ls) < r.fontSize * 0.4) r.letterSpacing = Math.round(ls * 1000) / 1000;
  });
  const text = textRuns.map((r) => r.text).join("");
  const node = newText(text, 100, {});
  node.id = id;
  // (a glyph only the PDF's font has shows as a box in the layer list)
  node.name = text.trim().slice(0, 24).replace(/[\ue400-\uefff]/g, (c) => (shows.some((s) => s.font.glyphChars?.has(c)) ? "·" : c)) || t("engine.pdf.default.text");
  node.paragraphs = [{ ...node.paragraphs[0], id: `${id}_p0`, runs: textRuns, lineSpacing: LINE_SPACING, spaceAfter: 0 }];
  const ang = angleOf(head.start);
  const o = { x: head.glyphs[0].x0, y: head.glyphs[0].y0 };
  const h = BASELINE * sizePx;
  node.transform = { x: o.x + h * Math.sin(ang), y: o.y - h * Math.cos(ang), rotation: Math.abs(ang) < 1e-6 ? 0 : (ang * 180) / Math.PI, scale: 1 };
  const extent = Math.max(1, (lastEnd ?? 0) + sizePx * 2);
  node.width = Math.round(Math.min(Math.max(extent * 1.15, sizePx * 2), Math.max(pageW * 2, extent * 1.15)) * 100) / 100;
  return { id, unit: head.unit, shows, runs, node };
}

/** Omniweave families shown while editing (the saved PDF keeps the original font). */
function familyOf(s: TextShow): string {
  const own = ownGlyphs(s) && s.font.program ? embeddedFontFamily(s.font.program) : null;
  if (own) return own;
  // the PDF base-14 families have close system equivalents with the same advance widths, so the
  // editing view keeps the original line length (Pretendard is wider than Helvetica)
  const base = s.font.baseFont.toLowerCase();
  if (/^(helvetica|arial)/.test(base)) return "Arial";
  if (/^times/.test(base)) return "Times New Roman";
  if (/^courier/.test(base)) return "Courier New";
  // any other embedded font: its family name from the PostScript name (MalgunGothic → Malgun Gothic,
  // TimesNewRomanPSMT → Times New Roman); text.ts lists the document fallbacks after it, so a PC without the font
  // shows the same as before (the original glyphs on PCs that have it — Word-made PDFs mostly use system fonts)
  // (a face other than regular / bold — Futura PT Medium, Noto Sans Light — is not what its family name gives: the
  // file's own glyphs are)
  const face = /(thin|hairline|light|book|medium|demi|semi-?bold|extra-?bold|ultra|heavy|black|condensed|narrow|extended)/i.test(base) && !!s.font.program;
  const fam = face ? undefined : pdfFontFamilies(s.font.baseFont).find(fontInstalled);
  if (fam) return fam;
  // not installed: the PDF's own embedded glyphs (a rebuilt copy registered as a FontFace, pdfFonts.ts)
  const emb = s.font.program ? embeddedFontFamily(s.font.program) : null;
  if (emb) return emb;
  const any = face ? pdfFontFamilies(s.font.baseFont).find(fontInstalled) : undefined;
  if (any) return any;
  return s.font.serif ? "Noto Serif KR" : "Pretendard";
}

/**
 * Family names a PDF font's PostScript name may be installed under, most likely first: CamelCase words spaced
 * (MalgunGothic → Malgun Gothic, TimesNewRomanPSMT → Times New Roman), as written without the style suffix
 * (NanumGothic), as written (HYSinMyeongJo-Medium). Empty for names that are no family (Identity, CIDs).
 */
export function pdfFontFamilies(postscript: string): string[] {
  const full = postscript.replace(/^[A-Z]{6}\+/, "");
  let n = full.replace(/[,-](Bold|Italic|Oblique|BoldItalic|BoldOblique|Regular|Roman|Medium|Light|Semibold|SemiBold|Black|Heavy|Book)(MT)?$/i, "");
  n = n.replace(/(PSMT|PS|MT)$/, "").replace(/[,-]$/, "");
  if (!n || /^(Identity|Symbol|ZapfDingbats)/i.test(n) || /^[A-Z]?\d+$/.test(n)) return [];
  const spaced = /[^\x00-\x7f]/.test(n) ? n : n.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
  return [...new Set([spaced, n, full.replace(/,/g, "-")].filter(Boolean))];
}

const installed = new Map<string, boolean>();
/**
 * Is a font family available to the canvas? Measured against two generic families (a missing family falls back to
 * them). Without a canvas (Node tests) every family counts as available, so the first candidate is used.
 */
function fontInstalled(family: string): boolean {
  let v = installed.get(family);
  if (v !== undefined) return v;
  const g = globalThis as { OffscreenCanvas?: typeof OffscreenCanvas };
  if (!g.OffscreenCanvas) return true;
  const c = new g.OffscreenCanvas(8, 8).getContext("2d");
  if (!c) return true;
  const probe = "Wmgi \uac00\ub098 1lI"; // Hangul GA NA
  const w = (f: string) => ((c.font = f), c.measureText(probe).width);
  v = ["monospace", "serif"].some((base) => Math.abs(w(`40px "${family}", ${base}`) - w(`40px ${base}`)) > 0.01);
  installed.set(family, v);
  return v;
}

function runOf(s: TextShow, text: string): TextRun {
  return {
    text,
    fontFamily: familyOf(s),
    fontSize: Math.round(sizePxOf(s) * 100) / 100,
    bold: s.font.bold,
    italic: s.font.italic,
    underline: false,
    color: s.tr === 1 ? s.stroke.hex ?? "#000000" : s.fill.hex ?? "#000000",
  };
}

// ───────── vectors ─────────

interface Box { x0: number; y0: number; x1: number; y1: number }
function segsBox(segs: { pts: number[] }[], m: M): Box {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const g of segs)
    for (let i = 0; i + 1 < g.pts.length; i += 2) {
      const [x, y] = apply(m, g.pts[i], g.pts[i + 1]);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
  return { x0, y0, x1, y1 };
}
/** An image XObject fills the unit square under its CTM. */
function imageBox(m: M): Box {
  const pts = [apply(m, 0, 0), apply(m, 1, 0), apply(m, 0, 1), apply(m, 1, 1)];
  return { x0: Math.min(...pts.map((p) => p[0])), y0: Math.min(...pts.map((p) => p[1])), x1: Math.max(...pts.map((p) => p[0])), y1: Math.max(...pts.map((p) => p[1])) };
}
const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

function vectorEligible(p: PathPaint): boolean {
  if (p.clip || p.hidden || p.paintOp === "n") return false;
  if (p.fill?.pattern || p.stroke?.pattern) return false;
  return p.segs.some((s) => s.op !== "m");
}

const round = (v: number) => Math.round(v * 1000) / 1000;

export function contoursOf(p: PathPaint): Contour[] {
  const out: Contour[] = [];
  let c: Contour | null = null;
  const pt = (x: number, y: number): [number, number] => {
    const [px, py] = apply(p.base, x, y);
    return [round(px), round(py)];
  };
  const corner = (q: [number, number]): VectorAnchor => ({ anchor: q, handleIn: [...q] as [number, number], handleOut: [...q] as [number, number], isCorner: true });
  for (const s of p.segs) {
    if (s.op === "m") {
      if (c && c.nodes.length > 1) out.push(c);
      c = { nodes: [corner(pt(s.pts[0], s.pts[1]))], closed: false };
    } else if (s.op === "l" && c) c.nodes.push(corner(pt(s.pts[0], s.pts[1])));
    else if (s.op === "c" && c) {
      const last = c.nodes[c.nodes.length - 1];
      last.handleOut = pt(s.pts[0], s.pts[1]);
      last.isCorner = false;
      const a: VectorAnchor = { anchor: pt(s.pts[4], s.pts[5]), handleIn: pt(s.pts[2], s.pts[3]), handleOut: [0, 0], isCorner: false };
      a.handleOut = [...a.anchor] as [number, number];
      c.nodes.push(a);
    } else if (s.op === "h" && c) {
      c.closed = true;
      const first: VectorAnchor = c.nodes[0], last: VectorAnchor = c.nodes[c.nodes.length - 1];
      if (c.nodes.length > 1 && last.anchor[0] === first.anchor[0] && last.anchor[1] === first.anchor[1]) {
        first.handleIn = last.handleIn;
        first.isCorner = first.isCorner && last.isCorner;
        c.nodes.pop();
      }
      out.push(c);
      // a path continues from the closed subpath's start
      c = { nodes: [corner([...first.anchor] as [number, number])], closed: false };
    }
  }
  if (c && c.nodes.length > 1) out.push(c);
  return out;
}

/** A shading gradient whose space `toPage` maps into page px, as a paint in units of `box` (page px). */
function gradientPaint(g: ShadeGradient, toPage: M, box: { x: number; y: number; w: number; h: number }): Paint {
  const unit = (q: [number, number]): [number, number] => {
    const [px, py] = apply(toPage, q[0], q[1]);
    return [(px - box.x) / box.w, (py - box.y) / box.h];
  };
  const p: Paint = { type: "gradient", kind: g.kind, stops: g.stops.map((s) => ({ at: Math.min(1, Math.max(0, s.at)), color: { hex: s.hex } })), from: unit(g.p0), to: unit(g.p1) };
  if (g.focal && p.type === "gradient") {
    p.focal = unit(g.focal);
    p.focalRadius = Math.round(((g.r0 ?? 0) / Math.max(1e-9, Math.hypot(g.p1[0] - g.p0[0], g.p1[1] - g.p0[1]))) * 1e4) / 1e4;
  }
  return p;
}

function vectorNode(p: PathPaint, id: string, i: number): VectorNode {
  const n = newVector(contoursOf(p), (p.layer ? p.layer + " · " : "") + t("engine.default.pathN", { n: i + 1 }));
  n.id = id;
  n.fill = p.fill ? p.fill.hex ?? "#000000" : null;
  n.stroke = p.stroke ? p.stroke.hex ?? "#000000" : null;
  const scale = Math.sqrt(Math.abs(p.base[0] * p.base[3] - p.base[1] * p.base[2]));
  n.strokeWidth = round(Math.max(p.lineWidth * scale, p.stroke ? 0.75 : 0));
  n.fillRule = p.evenOdd ? "evenodd" : "nonzero";
  return n;
}

