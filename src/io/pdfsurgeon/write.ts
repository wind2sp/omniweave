// PDF Surgeon — write edits back into the PDF.
// For every elevated node we compare the current node with the node rebuilt from the untouched
// PDF. Only the operations of changed nodes are replaced (text: neutralised in place and re-drawn
// after the text object in the ORIGINAL font; paths: replaced in place). All other bytes of the
// stream stay identical, unchanged streams/objects/pages are not touched at all, and the result is
// an incremental update appended to the original file.

import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, type PDFFont } from "pdf-lib";
import { applyTransform, invertTransform, scaleYOf } from "../../core/geom";
import type { ImageNode, Contour, PdfCover, SceneNode, TextNode, Transform, VectorNode } from "../../core/types";
import { contentParts, dictOf, hasIllustratorData, inherited, look, pageDict, pageView, type SurgeonDoc } from "./document";
import { BASELINE, LINE_SPACING, illustratorMarked, isSurgeonId, modelPage, pictureId, type ElevateOptions, type PageModel, type TextLine, type VectorItem } from "./elevate";
import { cloneDict, lastXref, reserveNumbers, writeFull, writeIncremental } from "./incremental";
import { PdfName, hexOf, num, serialize, type Op } from "./syntax";
import { apply, inv, mul, rotate, scaleOf, translate, type M } from "./matrix";
import { t } from "../../i18n";
import { dropXmpThumbnail, isIllustratorPdf, stripIllustratorData } from "./ai";
import { mirrorIllustratorEdits, type AiMirror } from "./aiPrivate";
import { writeOmwPiece, type OmwPageData } from "./omwPiece";
import { padTtfSubsetGlyphs } from "../fontkitPatch";
import type { ColorState } from "./interpret";
import { cmykToRgb, rgbToCmyk } from "./cmyk";
import { paintBox } from "../../core/vector";
import { arrowContours } from "../../core/arrowheads";
import { liveParts } from "../../core/liveVector";
import { pathTextGlyphs } from "../../core/pathText";
import type { Paint } from "../../core/style/types";
import { drawableGradient, gradientFades, shadingDict, type GradientPaint } from "../pdfGradient";
import { PDF_BLEND } from "../../core/style/blend";
import { isLatinCode } from "../../core/subsetFonts";
import type { FontInfo } from "./fonts";

export interface PageEditInput {
  /** page index in the original PDF */
  pageIndex: number;
  /** the Omniweave page's nodes (the PdfNode itself is ignored) */
  nodes: SceneNode[];
  /** the page was elevated by PDF Surgeon (its nodes carry surgeon ids) */
  elevated: boolean;
  /** rules the page was elevated under (index.ts ENGINE_VERSION; omitted = the current ones) */
  rules?: number;
  /** legacy "cover" rectangles from the old elevation method, painted as filled rectangles */
  covers?: PdfCover[];
  /** placement of the PdfNode on the Omniweave page (default: identity at page size) */
  pdfNode?: { transform: Transform; width: number; crop?: { x: number; y: number; w: number; h: number } };
  /**
   * Pictures placed from Illustrator's native data (aiPictures.ts), by node id. `view`: every picture of the page comes
   * out (the editor's background). `out`: the page was elevated with them out (index.ts PICTURES_MARK). `write`: pictures the PDF part lacks are written although nobody changed them.
   */
  pictures?: { refs: Record<string, AiPictureRef>; out?: boolean | readonly number[]; view?: boolean; write?: boolean };
  /** Omniweave's own page data to keep in the page (the perspective grid; io/pdfsurgeon/omwPiece.ts); omitted = left as it is */
  omw?: OmwPageData | null;
}

/** What an unchanged picture looks like (pictureSig), and whether the PDF part already draws it so. */
export interface AiPictureRef {
  sig: string;
  pdf: boolean;
  /** read without its empty margins (pdfPictures.ts): the whole picture's size and place */
  whole?: string;
}
const r3 = (v: number | undefined) => (v === undefined ? "" : Math.round(v * 1000) / 1000);
export const pictureSig = (n: ImageNode) =>
  [n.assetId, n.width, n.height, r3(n.transform.x), r3(n.transform.y), r3(n.transform.rotation), n.transform.scale.toPrecision(6), scaleYOf(n.transform).toPrecision(6), n.crop ? [n.crop.x, n.crop.y, n.crop.w, n.crop.h].map(r3).join(",") : "", r3(n.opacity), n.blendMode].join("|");

export interface SaveOptions extends ElevateOptions {
  /** fallback font (TTF/OTF) for characters the original font cannot show and for added text */
  fallbackFont?: () => Promise<Uint8Array>;
  /** its bold face, for bold text (without it bold is a stroke around the regular face) */
  boldFallbackFont?: () => Promise<Uint8Array>;
  /** the font a PDF font's PostScript name means, when this PC has it and it may be embedded: the screen draws with it */
  installedFont?: (name: string) => Promise<Uint8Array | null>;
  /** bytes of an image asset for added image nodes */
  imageBytes?: (assetId: string) => { bytes: Uint8Array; mime: string } | undefined;
  /** original page indices to keep, in output order (default: every page, unchanged order) */
  pageOrder?: number[];
  /** the editor's background, not a file to keep: Illustrator's data just goes */
  forView?: boolean;
}

export interface SaveReport {
  /** pictures Illustrator shows that the PDF part lacks were not written, as nothing else changed (index.ts saveSurgical) */
  picturesPending?: boolean;
  changed: boolean;
  editedText: number;
  deletedText: number;
  editedVectors: number;
  deletedVectors: number;
  addedNodes: number;
  /** characters drawn with the fallback font because the original (subset) font lacks them */
  fallbackChars: string[];
  /** Illustrator private data was removed so Illustrator reads the edited PDF content (layers merge in Illustrator) */
  illustratorDataRemoved: boolean;
  /** the edits were mirrored into Illustrator's private data (layers, hidden layers and text stay in Illustrator) */
  illustratorDataUpdated: boolean;
  /** why the edits could not be mirrored into Illustrator's private data (set with illustratorDataRemoved) */
  illustratorNote: string;
  /** the technical reason behind it (not shown) */
  illustratorReason?: string;
  /** things that could not be written (kept as in the original or left out) */
  skipped: string[];
  pagesReordered: boolean;
}

interface Splice {
  s: number;
  e: number;
  text: string;
}

const close = (a: number, b: number, eps = 0.01) => Math.abs(a - b) <= eps;

// ───────── change detection ─────────

const runSig = (n: TextNode) => n.paragraphs.map((p) => p.runs.map((r) => [r.text, Math.round(r.fontSize * 100), r.color.toLowerCase(), r.bold, r.italic]));

function sameTransform(a: Transform, b: Transform) {
  return close(a.x, b.x) && close(a.y, b.y) && close(a.rotation, b.rotation) && close(a.scale, b.scale, 1e-4) && close(scaleYOf(a), scaleYOf(b), 1e-4);
}

/** Compare an elevated text node with its current state (position compared in PDF page px). */
export function textChanged(orig: TextNode, cur: TextNode, toPx: (p: [number, number]) => [number, number] = (p) => p): boolean {
  if (JSON.stringify(runSig(orig)) !== JSON.stringify(runSig(cur))) return true;
  const p = toPx([cur.transform.x, cur.transform.y]);
  const t = orig.transform;
  return !close(p[0], t.x) || !close(p[1], t.y) || !close(cur.transform.rotation, t.rotation) || !close(cur.transform.scale, t.scale, 1e-4) || !close(scaleYOf(cur.transform), scaleYOf(t), 1e-4);
}

const geomSig = (c: Contour[]) => JSON.stringify(c);

export function vectorChanged(orig: VectorNode, cur: VectorNode): boolean {
  return (
    geomSig(orig.contours) !== geomSig(cur.contours) ||
    !sameTransform(orig.transform, cur.transform) ||
    (orig.fill ?? "").toLowerCase() !== (cur.fill ?? "").toLowerCase() ||
    (orig.stroke ?? "").toLowerCase() !== (cur.stroke ?? "").toLowerCase() ||
    !close(orig.strokeWidth, cur.strokeWidth, 1e-3) ||
    orig.fillRule !== cur.fillRule
  );
}

// ───────── colours ─────────

/** A colour with no paint at all (alpha 0, "transparent"): text in it is written invisible. */
export function isTransparentCss(c: string | null | undefined): boolean {
  const s = (c ?? "").trim().toLowerCase();
  return s === "transparent" || /^#[0-9a-f]{6}00$/.test(s) || /^#[0-9a-f]{3}0$/.test(s) || /^rgba\([^)]*[,\s/]\s*0(\.0+)?\s*\)$/.test(s);
}

export function parseCss(c: string | null | undefined): [number, number, number] | null {
  if (!c) return null;
  const s = c.trim().toLowerCase();
  if (s === "transparent" || s === "none") return null;
  let m = /^#([0-9a-f]{3})$/.exec(s);
  if (m) return [0, 1, 2].map((i) => parseInt(m![1][i] + m![1][i], 16) / 255) as [number, number, number];
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(s);
  if (m) {
    if (m[2] === "00") return null;
    return [0, 2, 4].map((i) => parseInt(m![1].slice(i, i + 2), 16) / 255) as [number, number, number];
  }
  m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    if (p.length >= 4 && p[3] === 0) return null;
    return [p[0] / 255, p[1] / 255, p[2] / 255];
  }
  return [0, 0, 0];
}

const rgbOp = (c: [number, number, number], op: "rg" | "RG") => `${num(c[0])} ${num(c[1])} ${num(c[2])} ${op}`;

/**
 * A changed colour, written in the colour space family the original used: DeviceCMYK stays k/K
 * (the inks that show as the colour, or the nearest to one ink cannot show: cmyk.ts) and DeviceGray
 * stays g/G for neutral colours. Other spaces (RGB, ICC, spot, Lab) cannot hold an arbitrary new
 * colour and are written as RGB.
 */
function colorOpLike(c: [number, number, number], orig: ColorState | null | undefined, stroke: boolean): string {
  const last = orig?.replay.trim().split(/\s+/).pop()?.toLowerCase();
  const [r, g, b] = c;
  if (last === "k") {
    return `${rgbToCmyk(c).map(num).join(" ")} ${stroke ? "K" : "k"}`;
  }
  if (last === "g" && r === g && g === b) return `${num(r)} ${stroke ? "G" : "g"}`;
  return rgbOp(c, stroke ? "RG" : "rg");
}
const mStr = (m: readonly number[]) => m.map((v) => num(v)).join(" ");

// ───────── session (one save) ─────────

class Session {
  readonly dirty: PDFRef[] = [];
  readonly report: SaveReport = { changed: false, editedText: 0, deletedText: 0, editedVectors: 0, deletedVectors: 0, addedNodes: 0, fallbackChars: [], illustratorDataRemoved: false, illustratorDataUpdated: false, illustratorNote: "", skipped: [], pagesReordered: false };
  private faces = new Map<string, Promise<Face | null>>();
  private fbNames = new Map<string, string>();
  private imgNames = new Map<string, { ref: PDFRef; w: number; h: number } | null>();
  readonly splices = new Map<string, Splice[]>();

  constructor(readonly doc: SurgeonDoc, readonly opts: SaveOptions) {}

  mark(r: PDFRef | null | undefined) {
    if (r) this.dirty.push(r);
  }

  splice(unit: string, s: Splice) {
    let list = this.splices.get(unit);
    if (!list) this.splices.set(unit, (list = []));
    list.push(s);
  }

  private face(key: string, load: () => Promise<Uint8Array | null>, bold: boolean, own: boolean): Promise<Face | null> {
    let f = this.faces.get(key);
    if (!f) {
      f = (async () => {
        const bytes = await load();
        if (!bytes) return null;
        this.doc.pdf.registerFontkit((await import("@pdf-lib/fontkit")).default); // loaded on first use
        // named as subsets are (ABCDEF+NanumSquareB): reopened, the name leads to the font itself
        const fontkit = (await import("@pdf-lib/fontkit")).default;
        const ps = (fontkit.create(bytes) as unknown as { postscriptName?: string }).postscriptName?.replace(/[^\x21-\x7e]|[()<>[\]{}/%#+]/g, "") || "Font";
        // no ligatures: letters keep the line's spacing one by one, as on screen
        const font = await this.doc.pdf.embedFont(bytes, { subset: true, customName: `${subsetTag(this.doc.ctx.largestObjectNumber)}+${ps}`, features: { liga: false, clig: false } });
        padTtfSubsetGlyphs((font as unknown as { embedder?: { subset?: object } }).embedder?.subset); // fontkit short-loca bug
        return { key, font, chars: new Set(font.getCharacterSet()), bold, own };
      })();
      this.faces.set(key, f);
    }
    return f;
  }

  /** the app's own stand-in font, in its bold face where there is one */
  private async plainFace(bold: boolean): Promise<Face | null> {
    const { fallbackFont, boldFallbackFont } = this.opts;
    if (bold && boldFallbackFont) return this.face("bold", boldFallbackFont, true, false);
    return fallbackFont ? this.face("regular", fallbackFont, false, false) : null;
  }

  /** the installed font a PDF font's name means (a font that cannot be read counts as not installed) */
  private ownFace(f: FontInfo): Promise<Face | null> | null {
    const get = this.opts.installedFont;
    if (!get || !f.baseFont) return null;
    return this.face(`own ${f.baseFont}`, () => get(f.baseFont), f.bold, true).catch(() => null);
  }

  /**
   * `text` in stand-in fonts: in `like` itself when this PC has it, else in the app's font. Characters none of them has
   * (Hanja, emoji with Pretendard…) would be written as .notdef — empty boxes that copy as U+0000 — so they are left out
   * and reported. Control characters (tab…) become spaces. Null without any stand-in font.
   */
  async standIn(text: string, bold: boolean, like?: FontInfo): Promise<{ face: Face; text: string }[] | null> {
    const own = like ? await this.ownFace(like) : null;
    let plain: Face | null = null;
    const out: { face: Face; text: string }[] = [];
    const missing = new Set<string>();
    for (let ch of text.replace(/[\u0000-\u001f\u007f]/g, " ")) {
      const has = (f: Face | null) => !!f?.chars.has(ch.codePointAt(0)!);
      if (!has(own)) plain ??= await this.plainFace(bold);
      if (!own && !plain) return null;
      if (!has(own) && !has(plain) && /\s/.test(ch)) ch = " ";
      const face = has(own) ? own! : has(plain) ? plain! : null;
      const last = out[out.length - 1];
      if (!face) missing.add(ch);
      else if (last?.face === face) last.text += ch;
      else out.push({ face, text: ch });
    }
    if (missing.size) this.report.skipped.push(t("engine.pdf.edit.charsDropped", { chars: [...missing].join("") }));
    return out;
  }

  /** every stand-in font used so far */
  async usedFaces(): Promise<Face[]> {
    return (await Promise.all([...this.faces.values()].map((f) => f.catch(() => null)))).flatMap((f) => (f && [...this.fbNames.keys()].some((k) => k.endsWith(`|${f.key}`)) ? [f] : []));
  }

  /** resource name of a stand-in font in the given resource owner */
  faceName(owner: ResOwner, f: Face): string {
    const k = `${owner.key}|${f.key}`;
    let n = this.fbNames.get(k);
    if (!n) this.fbNames.set(k, (n = addResource(this, owner, "Font", f.font.ref, "OmwFb")));
    return n;
  }

  private gsRefs = new Map<string, PDFRef>();
  private gsNames = new Map<string, string>();

  /** resource name of an ExtGState with fill and stroke alpha `alpha` (ca/CA) and a blend mode (BM) in the given owner */
  gsName(owner: ResOwner, alpha: number, blend = "NORMAL"): string {
    const a = Math.round(Math.min(1, Math.max(0, alpha)) * 1000) / 1000;
    const bm = blend !== "NORMAL" ? (PDF_BLEND as Record<string, string>)[blend] : undefined;
    const rk = `${a}|${bm ?? ""}`;
    let ref = this.gsRefs.get(rk);
    if (!ref) this.gsRefs.set(rk, (ref = this.doc.ctx.register(this.doc.ctx.obj({ Type: "ExtGState", ca: a, CA: a, ...(bm ? { BM: bm } : {}) }))));
    const k = `${owner.key}|${rk}`;
    let n = this.gsNames.get(k);
    if (!n) this.gsNames.set(k, (n = addResource(this, owner, "ExtGState", ref, "OmwGs")));
    return n;
  }

  async imageName(owner: ResOwner, assetId: string): Promise<{ name: string; w: number; h: number } | null> {
    let e = this.imgNames.get(assetId);
    if (e === undefined) {
      const src = this.opts.imageBytes?.(assetId);
      e = null;
      if (src) {
        try {
          const img = /png/.test(src.mime) ? await this.doc.pdf.embedPng(src.bytes) : /jpe?g/.test(src.mime) ? await this.doc.pdf.embedJpg(src.bytes) : null;
          // the picture object is written now (pdf-lib embeds lazily at its own save, which the incremental update does
          // not call: the page drew a reference to nothing — QA PDF 이미지 추가 lost on save)
          if (img) await img.embed();
          if (img) e = { ref: img.ref, w: img.width, h: img.height };
        } catch (err) {
          this.report.skipped.push(t("engine.pdf.edit.imageFailed", { error: (err as Error).message }));
        }
      }
      this.imgNames.set(assetId, e);
    }
    if (!e) return null;
    return { name: addResource(this, owner, "XObject", e.ref, "OmwIm"), w: e.w, h: e.h };
  }
}

/** A font the file did not have: letters typed that its own subset lacks, and added text. */
interface Face {
  key: string;
  font: PDFFont;
  chars: Set<number>;
  bold: boolean;
  /** the document's own font, found on this PC (not a substitute) */
  own: boolean;
}

const subsetTag = (n: number) => [...Array(6).keys()].map((i) => String.fromCharCode(65 + (Math.floor(n / 26 ** i) + i * 7) % 26)).join("");

/** Who owns the resources of a stream: a page dictionary or a Form XObject dictionary. */
interface ResOwner {
  key: string;
  dict: PDFDict;
  ref: PDFRef | null;
  inherited: PDFDict | undefined;
}

function addResource(se: Session, owner: ResOwner, cat: string, value: PDFRef, base: string): string {
  const ctx = se.doc.ctx;
  const raw = owner.dict.get(PDFName.of("Resources"));
  let res: PDFDict;
  if (raw instanceof PDFRef && ctx.lookup(raw) instanceof PDFDict) {
    res = ctx.lookup(raw) as PDFDict;
    se.mark(raw);
  } else if (raw instanceof PDFDict) {
    res = raw;
    se.mark(owner.ref);
  } else {
    res = owner.inherited ? cloneDict(ctx, owner.inherited) : (ctx.obj({}) as PDFDict);
    owner.dict.set(PDFName.of("Resources"), res);
    se.mark(owner.ref);
  }
  const rawCat = res.get(PDFName.of(cat));
  let catDict: PDFDict;
  const resolved = look(ctx, rawCat);
  if (rawCat instanceof PDFRef && resolved instanceof PDFDict) {
    catDict = cloneDict(ctx, resolved); // copy-on-write: the category dictionary may be shared
    res.set(PDFName.of(cat), catDict);
  } else if (resolved instanceof PDFDict) catDict = resolved;
  else {
    catDict = ctx.obj({}) as PDFDict;
    res.set(PDFName.of(cat), catDict);
  }
  let i = 0;
  while (catDict.has(PDFName.of(`${base}${i}`))) i++;
  const name = `${base}${i}`;
  catDict.set(PDFName.of(name), value);
  return name;
}

function ownerOf(se: Session, model: PageModel, unitKey: string): ResOwner {
  const doc = se.doc;
  const pd = pageDict(doc, model.pageIndex);
  const pageInherited = dictOf(inherited(doc.ctx, pd, "Resources"));
  if (unitKey === "page") return { key: `page${model.pageIndex}`, dict: pd, ref: doc.pageRefs[model.pageIndex], inherited: pageInherited };
  const u = model.analysis.units.get(unitKey)!;
  const st = doc.ctx.lookup(u.formRef!) as PDFStream;
  return { key: unitKey, dict: st.dict, ref: null, inherited: pageInherited };
}

// ───────── text ─────────

/** Map page coordinates of the Omniweave page to the PDF page's px space (PdfNode placement). */
function makeToPdfPx(input: PageEditInput, model: PageModel) {
  const pn = input.pdfNode;
  if (!pn) return (p: [number, number]) => p;
  const k = model.width / (pn.width || model.width);
  return (p: [number, number]): [number, number] => {
    const q = invertTransform(pn.transform, p);
    return [q[0] * k, q[1] * k];
  };
}

function baselineOrigin(n: TextNode, toPx: (p: [number, number]) => [number, number]) {
  const size = n.paragraphs[0]?.runs[0]?.fontSize ?? 12;
  const th = (n.transform.rotation * Math.PI) / 180;
  const h = BASELINE * size * n.transform.scale;
  return toPx([n.transform.x - h * Math.sin(th), n.transform.y + h * Math.cos(th)]);
}

function neutralizeText(se: Session, line: TextLine, ops: Op[]) {
  for (const s of line.shows) {
    const o = ops[s.op];
    let text = " ";
    if (o.op === "'") text = " T* ";
    else if (o.op === '"') text = ` ${serialize(o.args[0] ?? 0)} Tw ${serialize(o.args[1] ?? 0)} Tc T* `;
    se.splice(line.unit, { s: o.s, e: o.e, text });
  }
}

/**
 * `text` for writing in `font`: as on screen (core/subsetFonts.ts), a script with a letter the font lacks is written in
 * the stand-in as a whole — never two fonts inside a word.
 */
function byScript(font: FontInfo, text: string): { text: string; bytes: Uint8Array | null }[] {
  const segs = font.encode(text);
  const priv = (cp: number) => cp >= 0xe000 && cp <= 0xf8ff;
  let latin = false, cjk = false;
  for (const s of segs)
    if (!s.bytes)
      for (const ch of s.text.match(/[\p{L}\p{N}]/gu) ?? []) {
        if (isLatinCode(ch.codePointAt(0)!)) latin = true;
        else cjk = true;
      }
  if (!latin && !cjk) return segs;
  const parts: { text: string; own: boolean }[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const own = priv(cp) || !(isLatinCode(cp) ? latin : cjk);
    const last = parts[parts.length - 1];
    if (last?.own === own) last.text += ch;
    else parts.push({ text: ch, own });
  }
  return parts.flatMap((p) => (p.own ? font.encode(p.text) : [{ text: p.text, bytes: null }]));
}

/** Show operator of `text` in a stand-in font, kerned as the screen kerns it. */
function showKerned(f: PDFFont, text: string): { op: string; kern: number } {
  const hex = f.encodeText(text).toString().slice(1, -1);
  const fk = (f as unknown as { embedder: { font: { unitsPerEm: number; layout(t: string, x?: object): { glyphs: { advanceWidth: number }[]; positions: { xAdvance: number }[] } } } }).embedder.font;
  const { glyphs, positions } = fk.layout(text, { liga: false, clig: false });
  let op = "", from = 0, kern = 0;
  for (let i = 0; i < glyphs.length - 1; i++) {
    const d = ((positions[i]?.xAdvance ?? glyphs[i].advanceWidth) - glyphs[i].advanceWidth) / fk.unitsPerEm;
    if (Math.abs(d) < 5e-4) continue;
    op += `<${hex.slice(from, (i + 1) * 4)}> ${num(-d * 1000)} `;
    from = (i + 1) * 4;
    kern += d;
  }
  return { op: op ? `[${op}<${hex.slice(from)}>] TJ` : `<${hex}> Tj`, kern };
}

/** Width in unscaled text space (before Tz) of `text` written the way emitText writes it with `sh`'s state. */
async function writtenWidth(se: Session, sh: TextLine["runs"][0]["show"], text: string): Promise<number | null> {
  let w = 0;
  for (const seg of byScript(sh.font, text)) {
    if (seg.bytes) {
      for (const { code, len } of sh.font.codes(seg.bytes)) w += sh.font.advance(code) * sh.fontSize + sh.tc + (code === 32 && len === 1 ? sh.tw : 0);
    } else {
      const parts = await se.standIn(seg.text, sh.font.bold, sh.font);
      if (!parts) return null;
      for (const p of parts) w += p.face.font.widthOfTextAtSize(p.text, sh.fontSize) + showKerned(p.face.font, p.text).kern * sh.fontSize + sh.tc * [...p.text].length;
    }
  }
  return w;
}

async function emitText(se: Session, model: PageModel, line: TextLine, cur: TextNode, toPx: (p: [number, number]) => [number, number]): Promise<string | null> {
  const first = line.shows[0], last = line.shows[line.shows.length - 1];
  const P0 = first.start;
  const o0 = baselineOrigin(line.node, (p) => p);
  const o1 = baselineOrigin(cur, toPx);
  const r0 = (line.node.transform.rotation * Math.PI) / 180, r1 = (cur.transform.rotation * Math.PI) / 180;
  const kx = cur.transform.scale / (line.node.transform.scale || 1);
  const ky = scaleYOf(cur.transform) / (scaleYOf(line.node.transform) || 1);
  // undo the original rotation, scale in the node's own axes (x / y may differ), apply the new rotation
  // (for a uniform scale this is rotate(r1 − r0) · k)
  const delta = mul(mul(rotate(-r0), [kx, 0, 0, ky, 0, 0]), rotate(r1));
  const Pn = mul(mul(mul(P0, translate(-o0[0], -o0[1])), delta), translate(o1[0], o1[1]));
  const baseInv = inv(last.base);
  if (!baseInv) return null;
  const Tm0 = mul(Pn, baseInv);
  const yScale = Math.hypot(Pn[2], Pn[3]) || 1;
  const owner = ownerOf(se, model, line.unit);
  const srcRuns = line.runs;
  const origRuns = line.node.paragraphs[0].runs;
  const pickSrc = (r: TextNode["paragraphs"][0]["runs"][0], idx: number) => {
    if (cur.paragraphs.length === 1 && cur.paragraphs[0].runs.length === srcRuns.length) return srcRuns[idx] ? { src: srcRuns[idx], orig: origRuns[idx] } : null;
    let k = origRuns.findIndex((o) => o.bold === r.bold && o.italic === r.italic && o.fontFamily === r.fontFamily);
    if (k < 0) k = 0;
    return { src: srcRuns[k], orig: origRuns[k] };
  };
  let out = "\nq BT\n";
  let lineY = 0;
  for (let pi = 0; pi < cur.paragraphs.length; pi++) {
    const para = cur.paragraphs[pi];
    if (pi > 0) {
      const prevSize = Math.max(...cur.paragraphs[pi - 1].runs.map((r) => r.fontSize), 1);
      lineY += (prevSize * (cur.paragraphs[pi - 1].lineSpacing || LINE_SPACING) * Math.abs(scaleYOf(cur.transform))) / yScale;
    }
    out += `${mStr(mul(translate(0, -lineY), Tm0))} Tm\n`;
    for (let ri = 0; ri < para.runs.length; ri++) {
      const r = para.runs[ri];
      if (!r.text) continue;
      const pick = pickSrc(r, ri) ?? { src: srcRuns[0], orig: origRuns[0] };
      const sh = pick.src.show;
      const size = sh.fontSize * (r.fontSize / (pick.orig.fontSize || r.fontSize));
      const sameColor = r.color.toLowerCase() === pick.orig.color.toLowerCase();
      const rgb = parseCss(r.color) ?? [0, 0, 0];
      out += sameColor ? `${sh.fill.replay} ${sh.stroke.replay}\n` : `${rgbOp(rgb, "rg")} ${rgbOp(rgb, "RG")}\n`;
      // the original run's width (elevate.ts pdfWidth) against its text as written here: the difference (TJ gaps,
      // word gaps) spread over its characters as Tc, so a re-written line keeps the original's spacing
      let tc = sh.tc;
      const n0 = [...pick.orig.text].length;
      if (pick.src.pdfWidth !== undefined && n0 > 1) {
        const nat = await writtenWidth(se, sh, pick.orig.text);
        const extra = nat === null ? 0 : (pick.src.pdfWidth - nat) / n0;
        if (Math.abs(extra) > 1e-4 && Math.abs(extra) < Math.abs(sh.fontSize) * 0.4) tc += extra * (size / (sh.fontSize || size));
      }
      out += `${num(tc)} Tc ${num(sh.tw)} Tw ${num(sh.tz)} Tz ${num(sh.ts)} Ts ${sh.tr} Tr\n`;
      // bold letters of a face that is not bold: a stroke of the letters' colour around them, as the screen thickens them
      const weight = (bold: boolean) => (sh.tr !== 0 ? "" : r.bold && !bold ? `${sameColor ? sh.fill.replay.replace(/(?<=^|\s)(rg|g|k|cs|scn|sc)(?=\s|$)/g, (o) => o.toUpperCase()) : ""} ${num(Math.abs(size) * Math.hypot(Tm0[2], Tm0[3]) * BOLD_STROKE)} w 2 Tr ` : "0 Tr ");
      for (const seg of byScript(sh.font, r.text)) {
        if (seg.bytes) out += `${weight(sh.font.bold)}${serialize(new PdfName(sh.fontRes))} ${num(size)} Tf ${hexOf(seg.bytes)} Tj\n`;
        else {
          const parts = await se.standIn(seg.text, !!r.bold, sh.font);
          if (!parts) {
            se.report.skipped.push(t("engine.pdf.edit.noFallbackFont", { text: seg.text }));
            continue;
          }
          for (const p of parts) {
            if (!p.face.own) se.report.fallbackChars.push(...Array.from(p.text).filter((c) => c.trim()));
            out += `${weight(p.face.bold)}/${se.faceName(owner, p.face)} ${num(size)} Tf ${showKerned(p.face.font, p.text).op}\n`;
          }
        }
      }
    }
  }
  return out + "ET Q\n";
}

// ───────── vectors ─────────

function pathOps(contours: Contour[], map: (p: [number, number]) => [number, number]): string {
  let s = "";
  const P = (p: readonly number[]) => {
    const q = map([p[0], p[1]]);
    return `${num(q[0])} ${num(q[1])}`;
  };
  const seg = (a: Contour["nodes"][0], b: Contour["nodes"][0]) => {
    const straight = a.handleOut[0] === a.anchor[0] && a.handleOut[1] === a.anchor[1] && b.handleIn[0] === b.anchor[0] && b.handleIn[1] === b.anchor[1];
    return straight ? `${P(b.anchor)} l\n` : `${P(a.handleOut)} ${P(b.handleIn)} ${P(b.anchor)} c\n`;
  };
  for (const c of contours) {
    if (!c.nodes.length) continue;
    s += `${P(c.nodes[0].anchor)} m\n`;
    for (let i = 1; i < c.nodes.length; i++) s += seg(c.nodes[i - 1], c.nodes[i]);
    if (c.closed) {
      if (c.nodes.length > 1) s += seg(c.nodes[c.nodes.length - 1], c.nodes[0]);
      s += "h\n";
    }
  }
  return s;
}

function paintOp(fill: boolean, stroke: boolean, evenOdd: boolean) {
  if (fill && stroke) return evenOdd ? "B*" : "B";
  if (fill) return evenOdd ? "f*" : "f";
  return stroke ? "S" : "n";
}

/** The interpreter's path segments (user space at the paint operator) as path construction operators. */
function segOps(segs: readonly { op: string; pts: readonly number[] }[]): string {
  let s = "";
  for (const g of segs) {
    if (g.op === "h") s += "h\n";
    else s += `${g.pts.map((v) => num(v)).join(" ")} ${g.op}\n`;
  }
  return s;
}

const PATH_OPS = new Set(["m", "l", "c", "v", "y", "h", "re", "W", "W*"]);
const closeIfNeeded = (path: string, paintOp: string) => path + (paintOp === "s" || paintOp === "b" || paintOp === "b*" ? " h\n" : "\n");

/**
 * Re-paint an edited path. The original path construction and everything between it and the paint
 * operator stay byte-identical (pdf-lib's drawEllipse builds the path inside `q … Q` and paints after
 * the `Q`, so colour operators placed before or inside that range are undone by the `Q`). Only the
 * paint operator is replaced: by `n` (end the path without painting, any `W` clip still applies),
 * followed by `q <changed state> <path> <paint> Q` — the inserted `q` inherits exactly the graphics
 * state that was in effect at the original paint operator, so unchanged colours/patterns stay as they were.
 */
function emitVector(v: VectorItem, cur: VectorNode, toPx: (p: [number, number]) => [number, number], pathOnly: string | null, paintState = ""): string | null {
  const p = v.path;
  const orig = v.node;
  const baseInv = inv(p.base);
  if (!baseInv) return null;
  // a plain path object (only construction operators before the paint) is replaced as a whole
  let s = pathOnly == null ? "n\nq\n" : "\nq\n";
  // the path was built under p.base; the inserted q starts from the CTM at the paint operator
  const toBase = mul(p.base, inv(p.paintBase) ?? [1, 0, 0, 1, 0, 0]);
  if (toBase.some((x, i) => !close(x, [1, 0, 0, 1, 0, 0][i], 1e-9))) s += `${mStr(toBase)} cm\n`;
  const fill = parseCss(cur.fill), stroke = parseCss(cur.stroke);
  // an unchanged colour is not written: the inserted q inherits the original operators (k/K, cs/scn …)
  if ((cur.fill ?? "").toLowerCase() !== (orig.fill ?? "").toLowerCase() && fill) s += colorOpLike(fill, p.fill, false) + "\n";
  if ((cur.stroke ?? "").toLowerCase() !== (orig.stroke ?? "").toLowerCase() && stroke) s += colorOpLike(stroke, p.stroke, true) + "\n";
  if (!close(cur.strokeWidth, orig.strokeWidth, 1e-3)) s += `${num(cur.strokeWidth / (scaleOf(p.base) || 1))} w\n`;
  s += paintState;
  const sameGeom = geomSig(orig.contours) === geomSig(cur.contours) && sameTransform(orig.transform, cur.transform);
  if (sameGeom) s += pathOnly ?? segOps(p.segs);
  else {
    const t = cur.transform;
    s += pathOps(cur.contours, (q) => {
      const page = applyTransform(t, q);
      const px = toPx([page[0], page[1]]);
      const u = [baseInv[0] * px[0] + baseInv[2] * px[1] + baseInv[4], baseInv[1] * px[0] + baseInv[3] * px[1] + baseInv[5]];
      return [u[0], u[1]];
    });
  }
  s += paintOp(!!fill, !!stroke, cur.fillRule === "evenodd") + "\nQ\n";
  return s;
}

// ───────── gradient shapes ─────────

const paintsOf = (n: VectorNode, key: "fills" | "strokes"): Paint | undefined =>
  key === "fills" ? (n as VectorNode & { fills?: Paint[] }).fills?.[0] : (n as VectorNode & { strokes?: { paint: Paint }[] }).strokes?.[0]?.paint;
const paintsChanged = (a: VectorNode, b: VectorNode, key: "fills" | "strokes") => JSON.stringify(paintsOf(a, key) ?? null) !== JSON.stringify(paintsOf(b, key) ?? null);

/** Node-local point → the analysed page's px (the space the PDF model and its matrices use). */
const localToPx = (cur: VectorNode, toPx: (p: [number, number]) => [number, number]) => (q: [number, number]): [number, number] => {
  const page = applyTransform(cur.transform, q);
  return toPx([page[0], page[1]]);
};

/** A gradient's unit (box) coordinates of `cur` → page px → `then`. */
function gradientAt(cur: VectorNode, toPx: (p: [number, number]) => [number, number], then: (px: [number, number]) => [number, number]) {
  const b = paintBox(cur), L = localToPx(cur, toPx);
  return (u: [number, number]): [number, number] => then(L([b.x + u[0] * b.w, b.y + u[1] * b.h]));
}

/**
 * An edited gradient shape (clip path + sh): `q <path> W n /Sh sh Q` in the user space of the original clip path,
 * with a new shading. Opacity stops: a luminosity soft mask of their grey shading, written the way Illustrator writes
 * an opacity mask (a non-isolated grey group, perceptual intent), so Illustrator shows it as it shows its own; for an
 * Illustrator file the grey is the one Illustrator shows as that opacity (elevate.ts maskFade). Null when it cannot
 * be written so (no gradient fill, a degenerate matrix).
 */
function shadedShape(se: Session, model: PageModel, v: VectorItem, cur: VectorNode, toPx: (p: [number, number]) => [number, number], illustrator: boolean): string | null {
  const g = paintsOf(cur, "fills");
  const back = inv(v.path.base);
  if (!drawableGradient(g) || !back || !cur.fill) return null;
  const ctx = se.doc.ctx;
  const user = (px: [number, number]): [number, number] => apply(back, px[0], px[1]);
  const L = localToPx(cur, toPx);
  const at = gradientAt(cur, toPx, user);
  const owner = ownerOf(se, model, v.path.unit);
  const name = addResource(se, owner, "Shading", ctx.register(shadingDict(ctx, g, at)), "OmwSh");
  const path = pathOps(cur.contours, (q) => user(L(q)));
  let gs = "";
  if (gradientFades(g)) {
    const grey = (a: number) => (illustrator ? Math.min(1, Math.max(0, (a - 0.115) / 0.885)) : a);
    const mg: GradientPaint = { ...g, stops: g.stops.map((x) => ({ ...x, color: { hex: x.color.hex, a: Math.round(grey(x.color.a ?? 1) * 1e4) / 1e4 } })) };
    const form = ctx.stream("q 0 g /Perceptual ri BX /A sh EX Q", {
      Type: "XObject",
      Subtype: "Form",
      BBox: [-32768, 32767, 32767, -32768],
      Matrix: [1, 0, 0, 1, 0, 0],
      Resources: { Shading: { A: ctx.register(shadingDict(ctx, mg, at, true)) } },
      Group: ctx.register(ctx.obj({ Type: "Group", S: "Transparency", I: false, K: false, CS: "DeviceGray" })),
    });
    const mask = ctx.obj({ Type: "ExtGState", AIS: false, BM: "Normal", CA: 1, ca: 1, OP: false, op: false, OPM: 1, SA: true, SMask: ctx.register(ctx.obj({ Type: "Mask", S: "Luminosity", G: ctx.register(form) })) });
    gs = `/${addResource(se, owner, "ExtGState", ctx.register(mask), "OmwGS")} gs\n`;
  }
  return `\nq\n${path}${cur.fillRule === "evenodd" ? "W*" : "W"} n\nq\n/Perceptual ri\n${gs}BX\n/${name} sh\nEX\nQ\nQ\n`;
}

/**
 * A path of the file given a live appearance (core/liveVector.ts): the plain paths it draws, written where the original
 * path was drawn (its place in the stacking order), in the user space the original path was built in. Gradient fills
 * go in as shadings through the part as a clip.
 */
function liveInPlace(se: Session, model: PageModel, v: VectorItem, cur: VectorNode, toPx: (p: [number, number]) => [number, number], atPaint: boolean): string | null {
  const parts = liveParts(cur);
  const back = inv(v.path.base);
  if (!parts || !back) return null;
  const ctx = se.doc.ctx;
  const owner = ownerOf(se, model, v.path.unit);
  const user = (px: [number, number]): [number, number] => apply(back, px[0], px[1]);
  const k = scaleOf(v.path.base) || 1;
  // at the paint operator the CTM is the paint's: back to the space the path was built in (emitVector)
  const toBase = mul(v.path.base, inv(v.path.paintBase) ?? [1, 0, 0, 1, 0, 0]);
  let out = "\nq\n" + (atPaint && toBase.some((x, i) => !close(x, [1, 0, 0, 1, 0, 0][i], 1e-9)) ? `${mStr(toBase)} cm\n` : "");
  for (const q of parts) {
    const L = localToPx(q, toPx);
    const path = pathOps(q.contours, (pt) => user(L(pt)));
    if (!path.trim()) continue;
    const gs = q.opacity < 1 ? `/${se.gsName(owner, q.opacity)} gs ` : "";
    const g = paintsOf(q, "fills");
    let fill = parseCss(q.fill);
    const stroke = q.stroke && q.strokeWidth > 0 ? parseCss(q.stroke) : null;
    let s = `q ${gs}\n`;
    if (fill && drawableGradient(g) && !gradientFades(g)) {
      const name = addResource(se, owner, "Shading", ctx.register(shadingDict(ctx, g, gradientAt(q, toPx, user))), "OmwSh");
      s += `q ${path}${q.fillRule === "evenodd" ? "W*" : "W"} n /${name} sh Q\n`;
      fill = null;
    }
    if (!fill && !stroke) {
      out += s + "Q\n";
      continue;
    }
    if (fill) s += rgbOp(fill, "rg") + "\n";
    if (stroke) {
      const cap = { butt: 0, round: 1, square: 2 }[q.strokeCap ?? "round"], join = { miter: 0, round: 1, bevel: 2 }[q.strokeJoin ?? "round"];
      const w = (q.strokeWidth * (Math.abs(q.transform.scale) || 1)) / k;
      s += `${rgbOp(stroke, "RG")} ${num(w)} w ${cap} J ${join} j${q.strokeDash?.length ? ` [${q.strokeDash.map((d) => num(d / k)).join(" ")}] 0 d` : ""}\n`;
    }
    out += s + path + paintOp(!!fill, !!stroke, q.fillRule === "evenodd") + "\nQ\n";
  }
  return out + "Q\n";
}

/** The colour operators of a changed gradient fill / stroke of a pattern-painted path: new shading patterns. */
function patternState(se: Session, model: PageModel, v: VectorItem, cur: VectorNode, toPx: (p: [number, number]) => [number, number]): string | null {
  const u = model.analysis.units.get(v.path.unit);
  const back = u?.space ? inv(u.space) : null;
  if (!back) return null;
  let s = "";
  for (const key of ["fills", "strokes"] as const) {
    if (!paintsChanged(v.node, cur, key)) continue;
    const g = paintsOf(cur, key);
    if (!g) continue; // went plain: the plain colour is written by emitVector
    if (!drawableGradient(g) || gradientFades(g)) return null;
    const ctx = se.doc.ctx;
    const sh = shadingDict(ctx, g as GradientPaint, gradientAt(cur, toPx, (px) => apply(back, px[0], px[1])));
    const ref = ctx.register(ctx.obj({ Type: "Pattern", PatternType: 2, Shading: sh, Matrix: [1, 0, 0, 1, 0, 0] }));
    const name = addResource(se, ownerOf(se, model, v.path.unit), "Pattern", ref, "OmwP");
    s += key === "fills" ? `/Pattern cs /${name} scn\n` : `/Pattern CS /${name} SCN\n`;
  }
  return s;
}

// ───────── added nodes (appended to the page) ─────────

const nodeMatrix = (t: Transform): M => {
  const a = (t.rotation * Math.PI) / 180;
  // local → page: scale (x: scale, y: scaleY — absent = scale, negative = flip), then rotate, then move
  const c = Math.cos(a), s = Math.sin(a), sx = t.scale, sy = scaleYOf(t);
  return [c * sx, s * sx, -s * sy, c * sy, t.x, t.y];
};

/** synthetic italic: horizontal shear of the text matrix (about 11°, what viewers use for oblique) */
const ITALIC_SLANT = 0.2;
/** synthetic bold: glyph outline stroke width as a fraction of the font size */
const BOLD_STROKE = 0.03;

async function emitAdded(se: Session, n: SceneNode, owner: ResOwner, toPdfM: M): Promise<string | null> {
  // a live appearance: its plain parts (core/liveVector.ts), one after another
  const parts = n.type === "VECTOR" ? liveParts(n) : null;
  if (parts) {
    let all = "";
    for (const q of parts) all += (await emitAdded(se, q, owner, toPdfM)) ?? "";
    return all || null;
  }
  const m = mul(nodeMatrix(n.transform), toPdfM);
  // node opacity → ExtGState ca/CA (applied per painting operation: where a node's own fill, stroke or
  // glyphs overlap they compound, unlike the screen's whole-node opacity)
  // and its blend mode → BM (Illustrator's 투명도 패널: a shape drawn on a PDF / .ai page multiplied, screened …)
  const blended = n.blendMode && n.blendMode !== "NORMAL" && !!(PDF_BLEND as Record<string, string>)[n.blendMode];
  const gs = (n.opacity < 1 || blended) && (n.type === "VECTOR" || n.type === "IMAGE" || n.type === "TEXT") ? `/${se.gsName(owner, n.opacity, blended ? n.blendMode : "NORMAL")} gs ` : "";
  if (n.type === "VECTOR") {
    let fill = parseCss(n.fill);
    const stroke = parseCss(n.stroke);
    let s = `q ${mStr(m)} cm ${gs}\n`;
    // a gradient fill (an outlined gradient stroke, a shape drawn with one): its shading through the path as a clip,
    // then the stroke (if any) on top
    const g = (n as VectorNode & { fills?: Paint[] }).fills?.[0];
    if (fill && drawableGradient(g) && !gradientFades(g)) {
      const b = paintBox(n);
      const sh = addResource(se, owner, "Shading", se.doc.ctx.register(shadingDict(se.doc.ctx, g, (u) => [b.x + u[0] * b.w, b.y + u[1] * b.h])), "OmwSh");
      s += `q ${pathOps(n.contours, (p) => p)}${n.fillRule === "evenodd" ? "W*" : "W"} n /${sh} sh Q\n`;
      fill = null;
      if (!stroke) return s + "Q\n";
    }
    if (fill) s += rgbOp(fill, "rg") + "\n";
    // caps, corners and dashes as drawn (Illustrator's Stroke panel; round when the path has none)
    if (stroke) {
      const cap = { butt: 0, round: 1, square: 2 }[n.strokeCap ?? "round"], join = { miter: 0, round: 1, bevel: 2 }[n.strokeJoin ?? "round"];
      s += `${rgbOp(stroke, "RG")} ${num(n.strokeWidth)} w ${cap} J ${join} j${n.strokeDash?.length ? ` [${n.strokeDash.map(num).join(" ")}] 0 d` : ""}\n`;
    }
    s += pathOps(n.contours, (p) => p) + paintOp(!!fill, !!stroke, n.fillRule === "evenodd") + "\n";
    // arrowheads: filled in the stroke colour (core/arrowheads.ts)
    const heads = stroke ? arrowContours(n) : [];
    if (heads.length) s += `${rgbOp(stroke!, "rg")}\n${pathOps(heads, (p) => p)} f\n`;
    return s + "Q\n";
  }
  if (n.type === "IMAGE") {
    const img = await se.imageName(owner, n.assetId);
    if (!img) return null;
    // non-destructive crop → clip in node space (the image stays whole in the file, as in the vector export)
    const clipOp = n.crop ? `${num(n.crop.x)} ${num(n.crop.y)} ${num(n.crop.w)} ${num(n.crop.h)} re W n ` : "";
    return `q ${mStr(m)} cm ${gs}${clipOp}${num(n.width)} 0 0 ${num(-n.height)} 0 ${num(n.height)} cm /${img.name} Do Q\n`;
  }
  if (n.type === "TEXT") {
    if (!(await se.standIn(" ", false))) return null;
    // The app's font in its regular and bold faces (without a bold one, bold strokes the glyph outlines in the text
    // colour, Tr 2); italic slants the text matrix; underline is a filled bar.
    let s = `q ${mStr(m)} cm ${gs}BT\n`;
    // type on a path: each character with its own text matrix, turned with the path (core/pathText.ts)
    if (n.onPath) {
      for (const g of pathTextGlyphs(n)) {
        const p = (await se.standIn(g.ch, !!g.run.bold))?.[0];
        if (!p?.text.trim()) continue;
        const c = Math.cos(g.angle), sn = Math.sin(g.angle);
        const rgb = parseCss(g.run.color) ?? [0, 0, 0];
        s += `${num(c)} ${num(sn)} ${num(sn)} ${num(-c)} ${num(g.x)} ${num(g.y)} Tm ${rgbOp(rgb, "rg")} 0 Tr /${se.faceName(owner, p.face)} ${num(g.run.fontSize)} Tf ${p.face.font.encodeText(p.text).toString()} Tj\n`;
      }
      return s + "ET\nQ\n";
    }
    const bars: string[] = [];
    let y = 0;
    for (const p of n.paragraphs) {
      const size = Math.max(...p.runs.map((r) => r.fontSize), 1);
      const h = size * (p.lineSpacing || 1.2);
      const base = y + (h - size) / 2 + size * 0.8;
      let x = p.indent + (p.indentLeft ?? 0);
      for (const r of p.runs) {
        const p = r.text ? (await se.standIn(r.text, !!r.bold))?.[0] : undefined;
        if (!p) continue;
        const font = p.face.font, drawable = p.text;
        // a fully transparent run (OCR's searchable text layer over a scan) is written invisible (Tr 3): selectable and
        // searchable, never painted. It was written black — the hidden text showed over the page once saved (mobile
        // ux-audit #8); the PDF export already did this (io/pdfVector.ts textOps)
        const invisible = isTransparentCss(r.color);
        const rgb = parseCss(r.color) ?? [0, 0, 0];
        const w = font.widthOfTextAtSize(drawable, r.fontSize);
        s += `1 0 ${r.italic ? ITALIC_SLANT : 0} -1 ${num(x)} ${num(base)} Tm ${rgbOp(rgb, "rg")} `;
        s += invisible ? "3 Tr " : r.bold && !p.face.bold ? `${rgbOp(rgb, "RG")} ${num(r.fontSize * BOLD_STROKE)} w 2 Tr ` : "0 Tr ";
        s += `/${se.faceName(owner, p.face)} ${num(r.fontSize)} Tf ${font.encodeText(drawable).toString()} Tj\n`;
        if (r.underline && !invisible) bars.push(`${rgbOp(rgb, "rg")} ${num(x)} ${num(base + r.fontSize * 0.1)} ${num(w)} ${num(Math.max(0.5, r.fontSize * 0.06))} re f\n`);
        x += w;
      }
      y += h + p.spaceAfter;
    }
    return s + "ET\n" + bars.join("") + "Q\n";
  }
  se.report.skipped.push(t("engine.pdf.edit.objectUnsupported", { name: n.name, type: n.type }));
  return null;
}

// ───────── streams ─────────

function applySplices(bytes: Uint8Array, list: Splice[]): Uint8Array {
  const sorted = [...list].sort((a, b) => a.s - b.s || a.e - b.e);
  const parts: Uint8Array[] = [];
  let at = 0;
  for (const sp of sorted) {
    if (sp.s < at) throw new Error(t("engine.pdf.edit.overlap"));
    parts.push(bytes.subarray(at, sp.s), latin1Bytes(sp.text));
    at = sp.e;
  }
  parts.push(bytes.subarray(at));
  return concat(parts);
}

function latin1Bytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}

function newStream(se: Session, bytes: Uint8Array, from?: PDFDict): PDFRawStream {
  const st = se.doc.ctx.flateStream(bytes);
  if (from) for (const [k, v] of from.entries()) if (!["Length", "Filter", "DecodeParms", "DL"].includes(k.decodeText())) st.dict.set(k, v);
  return st;
}

function finishUnits(se: Session, model: PageModel, appended: string) {
  const doc = se.doc;
  const pd = pageDict(doc, model.pageIndex);
  const pageRef = doc.pageRefs[model.pageIndex];
  for (const [key, list] of se.splices) {
    const unit = model.analysis.units.get(key);
    if (!unit || !list.length) continue;
    const bytes = applySplices(unit.bytes, list);
    if (key === "page") {
      const body = appended ? concat([latin1Bytes("q\n"), bytes, latin1Bytes("\nQ\n" + appended)]) : bytes;
      const ref = doc.ctx.register(newStream(se, body));
      pd.set(PDFName.of("Contents"), ref);
      se.mark(ref);
      se.mark(pageRef);
    } else {
      const st = doc.ctx.lookup(unit.formRef!) as PDFStream;
      doc.ctx.assign(unit.formRef!, newStream(se, bytes, st.dict));
      se.mark(unit.formRef);
    }
  }
  if (appended && !se.splices.get("page")?.length) {
    // keep the original content streams as they are: wrap them between two new streams
    const pre = doc.ctx.register(newStream(se, latin1Bytes("q\n")));
    const post = doc.ctx.register(newStream(se, latin1Bytes("\nQ\n" + appended)));
    const parts = contentParts(doc, model.pageIndex);
    pd.set(PDFName.of("Contents"), doc.ctx.obj([pre, ...parts, post]));
    se.mark(pre);
    se.mark(post);
    se.mark(pageRef);
  }
  se.splices.clear();
}

// ───────── verification ─────────

/** Does a colour read back as written: itself, or (CMYK) as the inks nearest to it show? */
const reads = (got: string | null, want: string | null) => {
  if (!want || rgb255(got) === rgb255(want)) return true;
  const a = parseCss(got), w = parseCss(want);
  if (!a || !w) return false;
  const inks = cmykToRgb(...rgbToCmyk(w));
  return a.every((v, i) => Math.abs(v - inks[i]) < 2.5 / 255);
};
const rgb255 = (c: string | null | undefined) => {
  const v = parseCss(c);
  return v ? v.map((x) => Math.round(x * 255)).join(",") : "none";
};

/**
 * Re-interpret the written page and count a vector as edited only when the colours the reader now
 * sees at its paint operator are the requested ones (the report must not claim edits that a viewer
 * would not show).
 */
function verifyVectors(se: Session, pageIndex: number, opts: SaveOptions, edited: { id: string; name: string; cur: VectorNode }[]) {
  let after: PageModel;
  try {
    after = modelPage(se.doc, pageIndex, { ...opts, vectors: true });
  } catch (err) {
    se.report.skipped.push(t("engine.pdf.edit.verifyFailed", { error: (err as Error).message }));
    return;
  }
  const byId = new Map(after.vectors.map((v) => [v.id, v.node]));
  for (const e of edited) {
    const got = byId.get(e.id);
    const ok = !!got && reads(got.fill, e.cur.fill) && reads(got.stroke, e.cur.stroke);
    if (ok) se.report.editedVectors++;
    else se.report.skipped.push(t("engine.pdf.edit.colorMismatch", { name: e.name }));
  }
}

// ───────── page order ─────────

function reorderPages(se: Session, order: number[]) {
  const doc = se.doc;
  const ctx = doc.ctx;
  const rootRef = doc.pdf.catalog.get(PDFName.of("Pages"));
  if (!(rootRef instanceof PDFRef)) throw new Error(t("engine.pdf.edit.rootNotIndirect"));
  const root = ctx.lookup(rootRef) as PDFDict;
  const kids: PDFRef[] = [];
  for (const i of order) {
    const ref = doc.pageRefs[i];
    const pd = pageDict(doc, i);
    for (const k of ["Resources", "MediaBox", "CropBox", "Rotate"]) {
      if (pd.get(PDFName.of(k)) !== undefined) continue;
      const parent = dictOf(look(ctx, pd.get(PDFName.of("Parent"))));
      const v = parent ? inheritedRaw(ctx, parent, k) : undefined;
      if (v !== undefined) pd.set(PDFName.of(k), v);
    }
    pd.set(PDFName.of("Parent"), rootRef);
    kids.push(ref);
    se.mark(ref);
  }
  root.set(PDFName.of("Kids"), ctx.obj(kids));
  root.set(PDFName.of("Count"), PDFNumber.of(kids.length));
  se.mark(rootRef);
  se.report.pagesReordered = true;
}

function inheritedRaw(ctx: SurgeonDoc["ctx"], node: PDFDict, key: string) {
  let n: PDFDict | undefined = node;
  for (let g = 0; n && g < 64; g++) {
    const v = n.get(PDFName.of(key));
    if (v !== undefined) return v;
    n = dictOf(look(ctx, n.get(PDFName.of("Parent"))));
  }
  return undefined;
}

// ───────── pictures placed from Illustrator's native data ─────────

/**
 * Where a picture can be drawn in place of the one at `op` without the clips around that one: before the innermost
 * enclosing `q` no clip (but the page's own rectangle) was set at. `m`: user space there → page px.
 */
function outsideClips(model: PageModel, it: { unit: string; op: number; base: M }): { at: number; m: M } {
  const ops = model.analysis.units.get(it.unit)!.ops;
  const here = { at: ops[it.op].s, m: it.base };
  if (it.unit !== "page") return here; // (inside a form its clips stay)
  let m: M = model.viewport, clipped = false, whole = false;
  const stack: { at: number; m: M; clipped: boolean }[] = [];
  for (let i = 0; i < it.op; i++) {
    const { op, args, s } = ops[i];
    if (op === "q") stack.push({ at: s, m, clipped });
    else if (op === "Q") ({ m, clipped } = stack.pop() ?? { m, clipped });
    else if (op === "cm") m = mul(args as number[], m);
    else if (op === "re") {
      const [x, y, w, h] = args as number[];
      const [a, b] = [apply(m, x, y), apply(m, x + w, y + h)];
      whole = Math.min(a[0], b[0]) < 0.6 && Math.min(a[1], b[1]) < 0.6 && Math.max(a[0], b[0]) > model.width - 0.6 && Math.max(a[1], b[1]) > model.height - 0.6;
    } else if (op === "W" || op === "W*") clipped ||= !whole;
    else if (PATH_OPS.has(op)) whole = false;
  }
  if (!clipped) return here;
  return stack.filter((x) => !x.clipped).pop() ?? here;
}

async function writePictures(se: Session, model: PageModel, inp: PageEditInput, prefix: string, mirrored: (id: string, ref: AiPictureRef, cur: ImageNode | null) => boolean): Promise<{ appended: string; why: string | null; changed: boolean }> {
  const { refs, view, out, write } = inp.pictures!;
  const byId = new Map(inp.nodes.map((n) => [n.id, n]));
  const pn = inp.pdfNode;
  const k = pn ? model.width / (pn.width || model.width) : 1;
  const toPdfPx: M = pn ? mul(inv(nodeMatrix(pn.transform)) ?? [1, 0, 0, 1, 0, 0], [k, 0, 0, k, 0, 0]) : [1, 0, 0, 1, 0, 0];
  let appended = "", why: string | null = null, changed = false;
  const draw = async (n: SceneNode, unit: string, m: M) => {
    const owner = ownerOf(se, model, unit);
    const s = await emitAdded(se, n, owner, mul(toPdfPx, inv(m) ?? [1, 0, 0, 1, 0, 0]));
    return s ? `\nq /${se.gsName(owner, 1)} gs ${s}Q\n` : "";
  };
  const done = new Set<string>();
  for (const [i, it] of model.analysis.items.entries()) {
    if (it.kind !== "image" || it.name.startsWith("sh:") || it.hidden) continue;
    const op = model.analysis.units.get(it.unit)!.ops[it.op];
    if (view) {
      if (typeof out === "object" && !out.includes(i)) continue;
      se.splice(it.unit, { s: op.s, e: op.e, text: " " });
      continue;
    }
    const id = pictureId(prefix, inp.pageIndex, i, 0);
    const ref = refs[id];
    if (!ref) continue;
    done.add(id);
    const cur = byId.get(id);
    const shown = cur?.type === "IMAGE" && cur.visible ? cur : null;
    if (shown && pictureSig(shown) === ref.sig) {
      if (ref.pdf) continue;
      if (!write) {
        se.report.picturesPending = true;
        continue;
      }
    } else {
      changed = true;
      if (!mirrored(id, ref, shown)) why ??= shown ? "engine.ai.why.shape" : "engine.ai.why.delete";
    }
    if (shown) {
      const p = outsideClips(model, it);
      const text = await draw(shown, it.unit, p.m);
      if (!text) continue;
      if (p.at !== op.s) se.splice(it.unit, { s: p.at, e: p.at, text });
      se.splice(it.unit, { s: op.s, e: op.e, text: p.at === op.s ? text : " " });
    } else se.splice(it.unit, { s: op.s, e: op.e, text: " " });
  }
  // pictures the PDF part has none of: on top of the page
  for (const [id, ref] of Object.entries(refs)) {
    if (done.has(id)) continue;
    const cur = byId.get(id);
    const shown = cur?.type === "IMAGE" && cur.visible ? cur : null;
    if (shown && pictureSig(shown) === ref.sig) {
      if (!write) {
        se.report.picturesPending = true;
        continue;
      }
    } else {
      changed = true;
      if (!mirrored(id, ref, shown)) why ??= shown ? "engine.ai.why.shape" : "engine.ai.why.delete";
    }
    if (shown) appended += await draw(shown, "page", model.viewport);
  }
  return { appended, why, changed };
}

// ───────── entry point ─────────

/**
 * Apply Omniweave edits to a (forked) surgeon document. Returns the new file bytes, or the
 * original bytes untouched when nothing changed.
 */
export async function applyEdits(doc: SurgeonDoc, inputs: PageEditInput[], opts: SaveOptions): Promise<{ bytes: Uint8Array; report: SaveReport }> {
  const se = new Session(doc, opts);
  // a file without a usable startxref can still be "saved" unchanged; edits need the xref (checked on write)
  let firstNew = doc.ctx.largestObjectNumber + 1;
  try {
    firstNew = Math.max(firstNew, lastXref(doc.plain).size);
  } catch {
    /* writeIncremental re-checks and refuses */
  }
  reserveNumbers(doc.ctx, firstNew);
  // models first: they must see the untouched objects
  const models = new Map<number, PageModel>();
  for (const inp of inputs) if (inp.elevated) models.set(inp.pageIndex, modelPage(doc, inp.pageIndex, { ...opts, splitFrames: inp.rules === undefined || inp.rules >= 3, picturesOut: inp.pictures?.out ?? inp.pictures?.view }));
  // edits to mirror into Illustrator's private data (AI files); `aiWhy` = why they cannot be mirrored
  const ai = isIllustratorPdf(doc);
  const mirror: AiMirror = { texts: [], styles: [], pagePaths: new Map(), moves: [], lines: new Map(), pages: ai ? doc.pageRefs.map((_, i) => pageView(doc, i).view as [number, number, number, number]) : [] };
  let aiWhy = opts.forView ? "-" : "";
  // objects dropped on another artboard keep their id there: one move for Illustrator (removed here, added there)
  const elsewhere = new Map<string, { inp: PageEditInput; n: SceneNode }>();
  if (ai) for (const inp of inputs) for (const n of inp.nodes) if (n.visible && n.id.startsWith(`ps_${opts.prefix}_`) && !isSurgeonId(n.id, opts.prefix, inp.pageIndex)) elsewhere.set(n.id, { inp, n });
  const carried = new Set<string>();
  const spaceOf = (inp: PageEditInput) => {
    const model = models.get(inp.pageIndex) ?? modelPage(doc, inp.pageIndex, { ...opts, vectors: false });
    return { page: inp.pageIndex, toPx: makeToPdfPx(inp, model), viewport: model.viewport };
  };
  const block = (key: string) => (aiWhy ||= t(key));

  for (const inp of inputs) {
    const model = models.get(inp.pageIndex) ?? modelPage(doc, inp.pageIndex, { ...opts, vectors: false });
    const byId = new Map(inp.nodes.map((n) => [n.id, n]));
    const toPx = makeToPdfPx(inp, model);
    const edited: { id: string; name: string; cur: VectorNode }[] = [];
    // the file's own paths with a live appearance, written again as added objects (their plain parts)
    const liveOriginals: SceneNode[] = [];
    if (ai) mirror.pagePaths.set(inp.pageIndex, model.analysis.items.flatMap((it) => (it.kind === "path" ? [pdfPoints(it, model)] : [])));
    if (ai) mirror.lines!.set(inp.pageIndex, model.lines.map((l) => ({ text: plainText(l.node), points: linePoints(l, model) })));
    if (inp.elevated) {
      for (const line of model.lines) {
        const ops = model.analysis.units.get(line.unit)!.ops;
        const cur = byId.get(line.id);
        if (!cur || cur.type !== "TEXT" || !cur.visible) {
          neutralizeText(se, line, ops);
          se.report.deletedText++;
          if (ai) {
            const there = elsewhere.get(line.id);
            if (there?.n.type === "TEXT") {
              if (mirrorText(mirror, model, line, there.n, spaceOf(there.inp))) carried.add(line.id);
              else block("engine.ai.why.textStyle");
            } else mirror.moves!.push({ kind: "text", pageIndex: inp.pageIndex, toPage: inp.pageIndex, points: linePoints(line, model), d: null, text: plainText(line.node) });
          }
          continue;
        }
        if (!textChanged(line.node, cur, toPx)) continue;
        const text = await emitText(se, model, line, cur, toPx);
        if (text == null) {
          se.report.skipped.push(t("engine.pdf.edit.degenerateMatrix", { name: line.node.name }));
          continue;
        }
        neutralizeText(se, line, ops);
        const etOp = ops[line.shows[line.shows.length - 1].et];
        se.splice(line.unit, { s: etOp.e, e: etOp.e, text });
        se.report.editedText++;
        if (ai) {
          if (!mirrorText(mirror, model, line, cur, { page: inp.pageIndex, toPx, viewport: model.viewport })) block("engine.ai.why.textStyle");
        }
      }
      for (const v of model.vectors) {
        // a gradient-filled shape (clip path + shading): deleting it takes the shading out (the clip alone draws
        // nothing); its other edits are not written into the PDF yet — the original stays, said in the report
        if (v.shade) {
          const cur = byId.get(v.id);
          const su = model.analysis.units.get(v.shade.unit)!;
          // a live appearance on a gradient shape: its parts where it was drawn, the original shading out
          const live = cur?.type === "VECTOR" && cur.visible && liveParts(cur) ? liveInPlace(se, model, v, cur, toPx, false) : null;
          if (live != null) {
            const cu = model.analysis.units.get(v.path.unit)!;
            se.splice(v.path.unit, { s: cu.ops[v.path.first].s, e: cu.ops[v.path.first].s, text: live });
            se.splice(v.shade.unit, { s: su.ops[v.shade.op].s, e: su.ops[v.shade.op].e, text: " " });
            se.report.editedVectors++;
            block("engine.ai.why.shape");
            continue;
          }
          if (!cur || cur.type !== "VECTOR" || !cur.visible) {
            se.splice(v.shade.unit, { s: su.ops[v.shade.op].s, e: su.ops[v.shade.op].e, text: " " });
            se.report.deletedVectors++;
            block("engine.ai.why.delete");
          } else if (vectorChanged(v.node, cur) || paintsChanged(v.node, cur, "fills")) {
            // the changed shape and gradient go in where the original was drawn (before its clip path), the
            // original shading comes out; a fading one (opacity stops) keeps its original look
            const text = shadedShape(se, model, v, cur, toPx, hasIllustratorData(doc, inp.pageIndex) || illustratorMarked(doc));
            if (text == null) se.report.skipped.push(t("engine.pdf.edit.gradientKept", { name: v.node.name }));
            else {
              const cu = model.analysis.units.get(v.path.unit)!;
              se.splice(v.path.unit, { s: cu.ops[v.path.first].s, e: cu.ops[v.path.first].s, text });
              se.splice(v.shade.unit, { s: su.ops[v.shade.op].s, e: su.ops[v.shade.op].e, text: " " });
              se.report.editedVectors++;
              block("engine.ai.why.shape");
            }
          }
          continue;
        }
        const unit = model.analysis.units.get(v.path.unit)!;
        // A plain path object (construction operators, then the paint) is replaced as a whole. When the
        // producer put other operators in between (pdf-lib drawEllipse: `q m c… Q f`), only the paint
        // operator is replaced, so the q/Q nesting and the graphics state at the paint are never broken.
        const plain = unit.ops.slice(v.path.first, v.path.paint).every((o) => PATH_OPS.has(o.op));
        const range = plain ? { s: unit.ops[v.path.first].s, e: unit.ops[v.path.paint].e } : { s: unit.ops[v.path.paint].s, e: unit.ops[v.path.paint].e };
        const pathOnly = plain ? closeIfNeeded(new TextDecoder("latin1").decode(unit.bytes.subarray(unit.ops[v.path.first].s, unit.ops[v.path.paint].s)), v.path.paintOp) : null;
        const cur = byId.get(v.id);
        if (!cur || cur.type !== "VECTOR" || !cur.visible) {
          se.splice(v.path.unit, { ...range, text: plain ? " " : "n" });
          se.report.deletedVectors++;
          if (!ai) continue;
          const there = elsewhere.get(v.id);
          if (v.pattern) block(there ? "engine.ai.why.shape" : "engine.ai.why.delete");
          else if (there?.n.type === "VECTOR") {
            if (!liveParts(there.n) && mirrorVector(mirror, model, v, there.n, spaceOf(there.inp))) carried.add(v.id);
            else block("engine.ai.why.shape");
          } else mirror.moves!.push({ kind: "path", pageIndex: inp.pageIndex, toPage: inp.pageIndex, points: pdfPoints(v.path, model), d: null });
          continue;
        }
        // a live appearance on the file's own path (live corners, aligned stroke, live effects…; core/liveVector.ts):
        // the original path comes out and the plain paths it draws are appended with the added objects
        if (liveParts(cur)) {
          const live = liveInPlace(se, model, v, cur, toPx, true);
          // (written in the original's place: a path object replaced as a whole, else after its ended paint)
          if (live != null) {
            se.splice(v.path.unit, { ...range, text: plain ? live : "n" + live });
            se.report.editedVectors++;
          } else {
            se.splice(v.path.unit, { ...range, text: plain ? " " : "n" });
            liveOriginals.push(cur);
          }
          block("engine.ai.why.shape");
          continue;
        }
        const gradEdit = v.pattern && (paintsChanged(v.node, cur, "fills") || paintsChanged(v.node, cur, "strokes"));
        if (!vectorChanged(v.node, cur) && !gradEdit) continue;
        // a gradient fill / stroke (shading pattern) changed: a new pattern for it
        const paintState = gradEdit ? patternState(se, model, v, cur, toPx) : "";
        if (paintState == null) {
          se.report.skipped.push(t("engine.pdf.edit.gradientKept", { name: v.node.name }));
          continue;
        }
        const text = emitVector(v, cur, toPx, pathOnly, paintState);
        if (text == null) {
          se.report.skipped.push(t("engine.pdf.edit.degenerateMatrix", { name: v.node.name }));
          continue;
        }
        if (ai) {
          // (a gradient's place is in Illustrator's data of its own, not in the path's points: moved or changed, the PDF content is the truth)
          if ((v.pattern && (gradEdit || !sameTransform(v.node.transform, cur.transform))) || !mirrorVector(mirror, model, v, cur, { page: inp.pageIndex, toPx, viewport: model.viewport })) block("engine.ai.why.shape");
        }
        se.splice(v.path.unit, { ...range, text });
        if (v.pattern) se.report.editedVectors++;
        else edited.push({ id: v.id, name: v.node.name, cur });
      }
    }
    // nodes that did not come from this PDF page are appended on top
    let appended = "";
    if (inp.pictures) {
      const r = await writePictures(se, model, inp, opts.prefix, (id, ref, cur) => {
        if (!ai) return true;
        const there = cur ? undefined : elsewhere.get(id);
        const n = cur ?? (there?.n.type === "IMAGE" ? there.n : null);
        if (!mirrorPicture(mirror, model, ref, n, there ? spaceOf(there.inp) : { page: inp.pageIndex, toPx, viewport: model.viewport })) return false;
        if (there) carried.add(id);
        return true;
      });
      appended += r.appended;
      if (r.why) block(r.why);
      if (r.changed) {
        se.mark(doc.pageRefs[inp.pageIndex]); // (a picture only Illustrator's data had: that data has to change)
      }
    }
    const added = [...liveOriginals, ...inp.nodes.filter((n) => n.type !== "PDF" && n.visible && !isSurgeonId(n.id, opts.prefix, inp.pageIndex))];
    const covers = (inp.covers ?? []).filter((c) => c.w > 0 && c.h > 0 && parseCss(c.color));
    if (inp.pdfNode?.crop)
      se.report.skipped.push(t("engine.pdf.edit.cropIgnored"));
    if (added.length || covers.length) {
      // (those dropped here from another artboard are moves, settled after the last page)
      if (covers.length || added.some((n) => !elsewhere.has(n.id) || n.type === "PDF")) block("engine.ai.why.add");
      const owner = ownerOf(se, model, "page");
      const vpInv = inv(model.viewport)!;
      const pn = inp.pdfNode;
      const k = pn ? model.width / (pn.width || model.width) : 1;
      const pageToPx: M = pn ? mul(inv(nodeMatrix(pn.transform))!, [k, 0, 0, k, 0, 0]) : [1, 0, 0, 1, 0, 0];
      const toPdf = mul(pageToPx, vpInv);
      for (const c of covers) appended += `q ${mStr(toPdf)} cm ${rgbOp(parseCss(c.color)!, "rg")} ${num(c.x)} ${num(c.y)} ${num(c.w)} ${num(c.h)} re f Q\n`;
      for (const n of added) {
        const s = await emitAdded(se, n, owner, toPdf);
        if (s) (appended += s), se.report.addedNodes++;
      }
    }
    finishUnits(se, model, appended);
    if (edited.length) verifyVectors(se, inp.pageIndex, { ...opts, picturesOut: inp.pictures?.out }, edited);
  }

  if ([...elsewhere.keys()].some((id) => !carried.has(id))) block("engine.ai.why.add");

  // Omniweave's page data (page-piece dictionary): not an edit of the artwork, so Illustrator's data is not touched for it
  let pieces = 0;
  for (const inp of inputs) if (inp.omw !== undefined && writeOmwPiece(doc, inp.pageIndex, inp.omw)) se.mark(doc.pageRefs[inp.pageIndex]), pieces++;

  const order = opts.pageOrder;
  if (order && (order.length !== doc.pageRefs.length || order.some((p, i) => p !== i))) {
    reorderPages(se, order);
    block("engine.ai.why.pages");
  }

  if (se.dirty.length > pieces && ai) {
    // Illustrator reads its private data first: mirror the edits there, or remove it so Illustrator reads the
    // edited PDF content (layers then merge into one in Illustrator — the caller tells the person why)
    let why = aiWhy;
    if (!why) {
      let r: ReturnType<typeof mirrorIllustratorEdits>;
      try {
        r = mirrorIllustratorEdits(doc, (ref) => se.mark(ref), mirror);
      } catch (err) {
        r = { ok: false, reason: (err as Error).message };
      }
      if (r.ok) se.report.illustratorDataUpdated = true;
      else {
        why = t(/^only part of a text/.test(r.reason) ? "engine.ai.why.part" : "engine.ai.why.data");
        se.report.illustratorReason = r.reason;
      }
    }
    if (why && stripIllustratorData(doc, se)) {
      se.report.illustratorDataRemoved = true;
      se.report.illustratorNote = why;
    }
  }
  if (!se.dirty.length) return { bytes: doc.original, report: se.report };

  // the stand-in fonts' objects (font dictionary, CID font, descriptor, program, ToUnicode)
  for (const f of await se.usedFaces()) {
    await f.font.embed();
    if (!f.bold) continue;
    // a bold face says so (NanumSquareB does not by its name): opened again, its text is still marked bold
    const cid = dictOf(look(doc.ctx, (look(doc.ctx, dictOf(doc.ctx.lookup(f.font.ref))?.get(PDFName.of("DescendantFonts"))) as PDFArray | undefined)?.get(0)));
    const desc = dictOf(look(doc.ctx, cid?.get(PDFName.of("FontDescriptor"))));
    desc?.set(PDFName.of("FontWeight"), PDFNumber.of(700));
  }
  for (const [ref] of doc.ctx.enumerateIndirectObjects()) if (ref.objectNumber >= firstNew) se.mark(ref);
  se.report.changed = true;
  se.report.fallbackChars = [...new Set(se.report.fallbackChars)];
  // private data removed or replaced: write the file in full so the old private data (the unedited artwork and
  // text) does not stay in the file's earlier revision
  const full = se.report.illustratorDataRemoved || se.report.illustratorDataUpdated;
  // the XMP preview picture still shows the old artwork and text: drop it (Illustrator makes a new one when it saves)
  if (full) dropXmpThumbnail(doc);
  return { bytes: full ? writeFull(doc.plain, doc.ctx) : writeIncremental(doc.plain, doc.ctx, se.dirty), report: se.report };
}

// ───────── edits for Illustrator's data ─────────

interface Space {
  page: number;
  toPx: (p: [number, number]) => [number, number];
  viewport: M;
}

/** The affine map that takes p[0..2] to q[0..2], or null. */
function affine3(p: [number, number][], q: [number, number][]): M | null {
  const f = (a: [number, number][]): M => [a[1][0] - a[0][0], a[1][1] - a[0][1], a[2][0] - a[0][0], a[2][1] - a[0][1], a[0][0], a[0][1]];
  const i = inv(f(p));
  return i && inv(f(q)) ? mul(i, f(q)) : null;
}

/** old page px → new page px, as a map between the pages' PDF user spaces */
const userMap = (model: PageModel, px: M, to: Space): M | null => {
  const back = inv(to.viewport);
  if (!back) return null;
  const d = mul(mul(model.viewport, px), back);
  // (a plain move stays one: no scale of 1.0000005 from rounded numbers)
  if (Math.abs(d[0] - 1) + Math.abs(d[1]) + Math.abs(d[2]) + Math.abs(d[3] - 1) < 5e-6) d.splice(0, 4, 1, 0, 0, 1);
  return d;
};
const still = (d: M, model: PageModel, to: Space) => to.page === model.pageIndex && d.every((v, i) => Math.abs(v - [1, 0, 0, 1, 0, 0][i]) < (i < 4 ? 1e-6 : 1e-3));

/** The corners of a text line's box in PDF user space. */
const lineMemo = new WeakMap<TextLine, [number, number][]>();
function linePoints(line: TextLine, model: PageModel): [number, number][] {
  let p = lineMemo.get(line);
  if (!p) {
    const n = line.node, b = inv(model.viewport) ?? ([1, 0, 0, 1, 0, 0] as M);
    const size = Math.max(...n.paragraphs.flatMap((x) => x.runs.map((r) => r.fontSize)), 1);
    const h = Math.max(1, n.paragraphs.length) * size * 1.2;
    p = ([[0, 0], [n.width, 0], [n.width, h], [0, h]] as [number, number][]).map((q) => {
      const t = applyTransform(n.transform, q);
      return apply(b, t[0], t[1]);
    });
    lineMemo.set(line, p);
  }
  return p;
}

/** A text line edited (its characters) and / or moved, turned or resized: for Illustrator's data. False = something else changed too. */
function mirrorText(mirror: AiMirror, model: PageModel, line: TextLine, cur: TextNode, to: Space): boolean {
  const o = line.node;
  const same = (p: [number, number]) => p;
  const sizeOf = (n: TextNode) => n.paragraphs.flatMap((p) => p.runs).find((r) => r.text)?.fontSize ?? 12;
  let k = sizeOf(cur) / sizeOf(o);
  if (!(k > 0) || Math.abs(k - 1) < 1e-4) k = 1;
  const at: TextNode = { ...cur, transform: o.transform, ...(k === 1 ? {} : { paragraphs: cur.paragraphs.map((p) => ({ ...p, runs: p.runs.map((r) => ({ ...r, fontSize: r.fontSize / k })) })) }) };
  const words = textChanged(o, at, same);
  if (words && !textOnlyChanged(o, at, same)) return false;
  // the baseline's start, one em along and one em down
  const corners = (n: TextNode, px: Space["toPx"]): [number, number][] => {
    const s = sizeOf(n);
    return ([[0, BASELINE * s], [s, BASELINE * s], [0, (BASELINE + 1) * s]] as [number, number][]).map((q) => {
      const t = applyTransform(n.transform, q);
      return px([t[0], t[1]]);
    });
  };
  const px = affine3(corners(o, same), corners(cur, to.toPx));
  const d = px && userMap(model, px, to);
  if (!d) return false;
  if (words) mirror.texts.push({ from: plainText(o), to: plainText(cur) });
  if (!still(d, model, to)) mirror.moves!.push({ kind: "text", pageIndex: model.pageIndex, toPage: to.page, points: linePoints(line, model), d, text: plainText(o) });
  return true;
}

/** A path recoloured and / or moved, turned or resized: for Illustrator's data. False = reshaped or something else. */
function mirrorVector(mirror: AiMirror, model: PageModel, v: VectorItem, cur: VectorNode, to: Space): boolean {
  const o = v.node;
  if (geomSig(o.contours) !== geomSig(cur.contours) || o.fillRule !== cur.fillRule) return false;
  if (!(o.strokeWidth > 0 || close(o.strokeWidth, cur.strokeWidth, 1e-3))) return false;
  const corners = (n: VectorNode, px: Space["toPx"]): [number, number][] =>
    ([[0, 0], [100, 0], [0, 100]] as [number, number][]).map((q) => {
      const t = applyTransform(n.transform, q);
      return px([t[0], t[1]]);
    });
  const px = affine3(corners(o, (p) => p), corners(cur, to.toPx));
  const d = px && userMap(model, px, to);
  if (!d) return false;
  const points = pdfPoints(v.path, model);
  const fillChanged = (o.fill ?? "").toLowerCase() !== (cur.fill ?? "").toLowerCase();
  const strokeChanged = (o.stroke ?? "").toLowerCase() !== (cur.stroke ?? "").toLowerCase();
  const widthScale = o.strokeWidth > 0 ? cur.strokeWidth / o.strokeWidth : 1;
  if (fillChanged || strokeChanged || Math.abs(widthScale - 1) > 1e-6) mirror.styles.push({ pageIndex: model.pageIndex, points, fill: parseCss(cur.fill), stroke: parseCss(cur.stroke), fillChanged, strokeChanged, widthScale });
  if (!still(d, model, to)) mirror.moves!.push({ kind: "path", pageIndex: model.pageIndex, toPage: to.page, points, d });
  return true;
}

/** A picture moved, turned, resized (cur) or deleted (null): for Illustrator's data. False = its crop or look changed. */
function mirrorPicture(mirror: AiMirror, model: PageModel, ref: AiPictureRef, cur: ImageNode | null, to: Space): boolean {
  // (the signature says how it was: pictureSig)
  const [asset, w, h, x, y, rotation, scale, scaleY, crop, opacity, blend] = ref.sig.split("|");
  const b = inv(model.viewport);
  const t0: Transform = { x: +x, y: +y, rotation: +rotation, scale: +scale, scaleY: +scaleY };
  const corners = (t: Transform, W: number, H: number, px: Space["toPx"]) =>
    ([[0, 0], [W, 0], [0, H], [W, H]] as [number, number][]).map((q) => {
      const p = applyTransform(t, q);
      return px([p[0], p[1]]);
    });
  const was = corners(t0, +w, +h, (p) => p);
  // (read without its empty margins: Illustrator's data has the whole picture)
  const [fw, fh, fx, fy, fr, fs, fsy] = (ref.whole ?? "").split("|").map(Number);
  const full = ref.whole ? corners({ x: fx, y: fy, rotation: fr, scale: fs, scaleY: fsy }, fw, fh, (p) => p) : was;
  if (!b || ![...was.flat(), ...full.flat()].every(Number.isFinite)) return false;
  const move = { kind: "picture" as const, pageIndex: model.pageIndex, points: full.map((p) => apply(b, p[0], p[1])), cropped: !!crop };
  if (!cur) {
    mirror.moves!.push({ ...move, toPage: model.pageIndex, d: null });
    return true;
  }
  const c0 = crop ? crop.split(",").map(Number) : null, c = cur.crop;
  const part = (v: number, all: number) => v / (all || 1);
  const sameCrop = c0 ? !!c && [[c.x, c0[0]], [c.w, c0[2]]].every(([p, q]) => Math.abs(part(p, cur.width) - part(q, +w)) < 1e-4) && [[c.y, c0[1]], [c.h, c0[3]]].every(([p, q]) => Math.abs(part(p, cur.height) - part(q, +h)) < 1e-4) : !c;
  if (cur.assetId !== asset || !sameCrop || Math.abs((cur.opacity ?? 1) - +opacity) > 1e-3 || String(cur.blendMode) !== blend) return false;
  const px = affine3(was, corners(cur.transform, cur.width, cur.height, to.toPx));
  const d = px && userMap(model, px, to);
  if (!d) return false;
  mirror.moves!.push({ ...move, toPage: to.page, d });
  return true;
}

/** Path points (anchors and control points) in PDF default user space. */
function pdfPoints(p: { segs: readonly { pts: readonly number[] }[]; base: M }, model: PageModel): [number, number][] {
  const m = mul(p.base, inv(model.viewport) ?? [1, 0, 0, 1, 0, 0]);
  const out: [number, number][] = [];
  for (const s of p.segs) for (let i = 0; i + 1 < s.pts.length; i += 2) out.push(apply(m, s.pts[i], s.pts[i + 1]));
  return out;
}

const plainText = (n: TextNode) => n.paragraphs.map((p) => p.runs.map((r) => r.text).join("")).join("\n");

/**
 * Only the characters changed, the way aiPrivate.ts mirrors them: the line keeps its place and size, the unchanged
 * characters before and after the changed middle keep their style, and the new characters take the style of the
 * character before them (of the first replaced character at the start of the line) — so a style moved from one run
 * to another, which Illustrator's data would not get, is not mistaken for a text-only edit.
 */
function textOnlyChanged(orig: TextNode, cur: TextNode, toPx: (p: [number, number]) => [number, number]): boolean {
  const chars = (n: TextNode) => {
    const t: string[] = [];
    const st: string[] = [];
    n.paragraphs.forEach((p, i) => {
      if (i) (t.push("\n"), st.push(""));
      for (const r of p.runs) {
        const key = JSON.stringify([Math.round(r.fontSize * 100), r.color.toLowerCase(), r.bold, r.italic]);
        for (let k = 0; k < r.text.length; k++) (t.push(r.text[k]), st.push(key));
      }
    });
    return { t, st };
  };
  const a = chars(orig), b = chars(cur);
  let pre = 0;
  while (pre < a.t.length && pre < b.t.length && a.t[pre] === b.t[pre]) pre++;
  let suf = 0;
  while (suf < a.t.length - pre && suf < b.t.length - pre && a.t[a.t.length - 1 - suf] === b.t[b.t.length - 1 - suf]) suf++;
  for (let i = 0; i < pre; i++) if (a.st[i] !== b.st[i]) return false;
  for (let i = 1; i <= suf; i++) if (a.st[a.t.length - i] !== b.st[b.t.length - i]) return false;
  // the style the inserted characters get in Illustrator's data
  const near = (from: number, dir: number) => {
    for (let i = from; i >= 0 && i < a.st.length; i += dir) if (a.st[i]) return a.st[i];
    return "";
  };
  const want = pre > 0 ? near(pre - 1, -1) || near(pre, 1) : near(0, 1);
  for (let i = pre; i < b.t.length - suf; i++) if (b.st[i] && b.st[i] !== want) return false;
  return !textChanged({ ...orig, paragraphs: cur.paragraphs }, cur, toPx);
}


export type { Session };

