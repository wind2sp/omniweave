// PDF Surgeon — objects moved, resized, turned or deleted, written into Illustrator's own data (aiPrivate.ts).
//
// The art section is read line by line into a tree of objects (layers, groups `u U`, clip groups `q W n Q`, compound
// paths `*u *U`, paths, rasters, text objects), each with the lines that hold its coordinates. An edited object is found
// by where it is on the page, its coordinates are rewritten, and nothing else changes:
//   * path: every coordinate line; raster: the two matrices of its header (and the clip path of a clip group that
//     holds only it: a cropped picture moves with its frame);
//   * text: the matrix of its frame in the text document (root /0 /8 /0 [f] /0 /2 /2, canvas space, y down), and the
//     confining path of area / path text;
//   * deleted: the object's own lines go; state lines (colours, widths) stay, later objects inherit them.
// An object with a live appearance is written twice: what it looks like (visible, its texts in the "undo free" text
// document), then the object itself behind `%_`. Both are changed, or neither.
// Anything that is not found exactly once, or is only partly covered by the edits, is refused: the caller then drops
// Illustrator's data instead of leaving it wrong.

import { readArtboardsOf, rulerOriginOf } from "./aiNative";
import { readTextLayout } from "./aiNativeText";
import { GLYPH_CHAR } from "./fonts";
import type { Box } from "./aiNativeScene";
import { apply, inv, mul, type M } from "./matrix";

export interface AiMove {
  kind: "text" | "path" | "picture";
  pageIndex: number;
  /** page it is on now (an object dropped on another artboard) */
  toPage: number;
  /**
   * PDF user space of `pageIndex`. path: anchors and control points; picture: the four corners of the whole (uncropped)
   * picture; text: the corners of the line's box
   */
  points: [number, number][];
  /** old → new place (user space of `pageIndex` → of `toPage`); null = deleted */
  d: M | null;
  /** the line's text before the edit */
  text?: string;
  /** picture: only part of it is shown */
  cropped?: boolean;
}

export interface AiLine {
  text: string;
  points: [number, number][];
}

export interface ArrangeInput {
  moves: AiMove[];
  /** every text line of the edited pages */
  lines: Map<number, AiLine[]>;
  /** visible page boxes (user space) by page index */
  pages: [number, number, number, number][];
  /** page → art offset measured on the page's paths, where it could be */
  offsets: Map<number, [number, number]>;
}

export interface FrameMatrixEdit {
  /** the visible copy's text document (/AI11UndoFreeTextDocument) */
  free: boolean;
  frame: number;
  /** canvas → canvas, applied after the frame's own matrix; null = the text object is gone: its story is emptied */
  d: M | null;
  story: number;
}

type Kind = "layer" | "group" | "clip" | "compound" | "path" | "raster" | "text" | "other";
interface Line {
  s: number;
  e: number;
  /** end including the line break */
  n: number;
}
interface Obj {
  kind: Kind;
  hidden: boolean;
  parent: Obj | null;
  kids: Obj[];
  /** its own lines (a group: the opening and closing line; a path: coordinates and paint) */
  own: Line[];
  /** lines with coordinates (`x y … op`), or a raster's matrices */
  coords: Line[];
  /** the dictionary after it */
  dict: Line[];
  /** the appearance line after it (`… XW`): it applies to this object */
  look: Line | null;
  pts: [number, number][];
  clip: boolean;
  story: number;
  frame: number;
  free: boolean;
  matrix: number[] | null;
  size: [number, number];
  /** inside a pattern, mask or other nested art */
  nested: boolean;
}

const COORD = /^\s*((?:-?[\d.]+(?:[eE][-+]?\d+)?\s+)+)([mLlCcVvYy])\s*$/;
const PAINT = /^\s*[NnFfSsBb]\s*$/;
const MATRIX = /^\s*\[\s*((?:-?[\d.]+(?:[eE][-+]?\d+)?\s+){6})\]/;

export function artObjects(s: string, from: number, to: number): Obj | null {
  let clipNext = false, nested = 0;
  const root = make("layer", null, false);
  let at: Obj = root;
  let path: Obj | null = null;
  let last: Obj | null = null;
  let i = from;
  function make(kind: Kind, parent: Obj | null, hidden: boolean): Obj {
    return { kind, hidden, parent, kids: [], own: [], coords: [], dict: [], look: null, pts: [], clip: false, story: -1, frame: 0, free: false, matrix: null, size: [0, 0], nested: nested > 0 };
  }
  const add = (kind: Kind, hidden: boolean) => {
    const o = make(kind, at, hidden);
    at.kids.push(o);
    return o;
  };
  const next = (): Line | null => {
    if (i >= to) return null;
    const a = i;
    while (i < to && s[i] !== "\n" && s[i] !== "\r") i++;
    const e = i;
    if (s[i] === "\r") i++;
    if (s[i] === "\n") i++;
    return { s: a, e, n: i };
  };
  /** the rest of a `/Name : … ;` block whose first line is `l`; its lines */
  const block = (l: Line, text: string, each?: (t: string, l: Line) => void): Line[] | null => {
    const out = [l];
    let depth = 0;
    const count = (raw: string) => {
      const t = raw.replace(/\((?:\\.|[^\\()])*\)/g, "()");
      for (const w of t.split(/\s+/)) if (w === ":") depth++;
      else if (w === ";") depth--;
    };
    count(text);
    while (depth > 0) {
      const x = next();
      if (!x) return null;
      out.push(x);
      let t = s.slice(x.s, x.e);
      if (t.startsWith("%_")) t = t.slice(2);
      if (/\/ASCII85Decode ,\s*$/.test(t)) {
        for (;;) {
          const y = next();
          if (!y) return null;
          out.push(y);
          if (s.slice(y.s, y.e).includes("~>")) break;
        }
        continue;
      }
      if (t.startsWith("%%BeginData")) {
        const k = s.indexOf("%%EndData", x.e);
        if (k < 0 || k > to) return null;
        out.push({ s: x.n, e: k, n: k });
        i = k;
        continue;
      }
      each?.(t, x);
      count(t);
    }
    return out;
  };
  for (let l = next(); l; l = next()) {
    let t = s.slice(l.s, Math.min(l.e, l.s + 400));
    const hidden = t.startsWith("%_");
    if (hidden) t = t.slice(2);
    if (t.startsWith("%%BeginData")) {
      const k = s.indexOf("%%EndData", l.e);
      if (k < 0 || k > to) return null;
      i = k + 9;
      continue;
    }
    if (t.startsWith("%AI5_BeginRaster")) {
      // the file name line before it belongs to it
      const o = add("raster", hidden);
      const end = s.indexOf("%AI5_EndRaster", l.e);
      if (end < 0 || end > to) return null;
      o.own.push(l);
      for (let x = next(); x; x = next()) {
        let u = s.slice(x.s, Math.min(x.e, x.s + 400));
        if (u.startsWith("%_")) u = u.slice(2);
        o.own.push(x);
        if (u.startsWith("%%BeginData")) {
          const k = s.indexOf("%%EndData", x.e);
          if (k < 0 || k > end) return null;
          o.own.push({ s: x.n, e: k, n: k });
          i = k;
          continue;
        }
        const m = MATRIX.exec(u);
        if (m) {
          const v = m[1].trim().split(/\s+/).map(Number);
          const rest = u.slice(m[0].length).trim().split(/\s+/).map(Number);
          const size: [number, number] = /Xh\s*$/.test(u) ? [parseFloat(u.slice(m[0].length)), rest[1]] : [rest[4], rest[5]];
          if (o.matrix && (o.matrix.some((q, k) => Math.abs(q - v[k]) > 1e-9) || size.some((q, k) => q !== o.size[k]))) return null;
          [o.matrix, o.size] = [v, size];
          o.coords.push(x);
        }
        if (u.startsWith("%AI5_EndRaster")) break;
      }
      const save = i, after = next();
      if (after && /^(%_)?N\s*$/.test(s.slice(after.s, after.e))) o.own.push(after);
      else i = save;
      last = o;
      continue;
    }
    if (t.startsWith("%")) continue;
    if (/^\/\S+ :(\s|$)/.test(t)) {
      const full = s.slice(l.s + (hidden ? 2 : 0), l.e);
      if (t.startsWith("/ArtDictionary :")) {
        const ls = block(l, full);
        if (!ls) return null;
        const save = i, after = next();
        if (after && /^%_\s*$/.test(s.slice(after.s, after.e))) ls.push(after);
        else i = save;
        if (last && !last.look && !last.dict.length) last.dict = ls;
        continue;
      }
      const isText = t.startsWith("/AI11Text :");
      const o = add(isText ? "text" : "other", hidden);
      const ls = block(l, full, (u, x) => {
        if (!isText) return;
        const m = /^\s*(-?\d+) \/(StoryIndex|FrameIndex|FreeUndo) ,/.exec(u);
        if (m) m[2] === "StoryIndex" ? (o.story = +m[1]) : m[2] === "FrameIndex" ? (o.frame = +m[1]) : (o.free = m[1] !== "0");
        else if (COORD.test(u)) o.coords.push(x);
      });
      if (!ls) return null;
      o.own = ls;
      last = o;
      path = null;
      continue;
    }
    const c = COORD.exec(t);
    if (c) {
      if (c[2] === "m" && !path) path = add("path", hidden);
      if (!path || path.hidden !== hidden) return null;
      const n = c[1].trim().split(/\s+/).map(Number);
      if (n.length % 2) return null;
      for (let k = 0; k < n.length; k += 2) path.pts.push([n[k], n[k + 1]]);
      path.own.push(l);
      path.coords.push(l);
      continue;
    }
    if (path && /^\s*[hH]\s*$/.test(t)) {
      path.own.push(l);
      continue;
    }
    if (/^\s*W\*?\s*$/.test(t)) {
      if (path) path.own.push(l);
      clipNext = true;
      continue;
    }
    if (PAINT.test(t)) {
      if (path) {
        path.own.push(l);
        path.clip = clipNext;
        last = path;
      }
      path = null;
      clipNext = false;
      continue;
    }
    const op = t.trim();
    if (op === "u" || op === "*u" || op === "q") {
      at = add(op === "u" ? "group" : op === "q" ? "clip" : "compound", hidden);
      at.own.push(l);
      last = null;
    } else if (op === "U" || op === "*U" || op === "Q") {
      const want = op === "U" ? "group" : op === "Q" ? "clip" : "compound";
      if (at.kind !== want || at.hidden !== hidden || !at.parent) return null;
      at.own.push(l);
      last = at;
      at = at.parent;
    } else if (/\bLb$/.test(op)) {
      at = add("layer", hidden);
      last = null;
    } else if (op === "LB") {
      if (at.kind !== "layer" || !at.parent) return null;
      at = at.parent;
      last = null;
    } else if (op === "X=" || /\bX=$/.test(op)) nested++;
    else if (op === "X+" || /\bX\+$/.test(op)) nested = Math.max(0, nested - 1);
    else if (/\)\s+XW$/.test(op)) {
      if (last && !last.look) last.look = l;
    }
  }
  return at === root ? root : null;
}

const ART: Kind[] = ["path", "raster", "text", "other", "compound"];
const leavesOf = (o: Obj, out: Obj[] = []): Obj[] => {
  for (const k of o.kids) ART.includes(k.kind) ? out.push(k) : leavesOf(k, out);
  return out;
};
const pointsOf = (o: Obj): [number, number][] => (o.kind === "compound" ? leavesOf(o).flatMap(pointsOf) : o.pts);

/** Are there pictures that only show how another object looks (a shadow, a brush)? They are not objects of their own. */
export function hasEffectPictures(native: string): boolean {
  const from = native.indexOf("%%EndSetup"), end = native.indexOf("%%PageTrailer", from);
  const root = from < 0 ? null : artObjects(native, native.indexOf("\n", from) + 1, end < 0 ? native.length : end);
  if (!root) return true;
  return leavesOf(root).some((o) => {
    if (o.kind !== "raster" || o.hidden) return false;
    for (let x = o; x.parent; x = x.parent) if (x.parent.kids[x.parent.kids.indexOf(x) + 1]?.hidden) return true;
    return false;
  });
}

const R2 = (v: number) => Math.round(v * 100) / 100;
const uniq = (p: [number, number][]): [number, number][] => [...new Map(p.map((q) => [`${R2(q[0])},${R2(q[1])}`, q])).values()];
const near = (a: readonly (readonly [number, number])[], b: readonly (readonly [number, number])[], tol: number) =>
  a.every(([x, y]) => b.some(([u, v]) => Math.abs(u - x) <= tol && Math.abs(v - y) <= tol)) && b.every(([x, y]) => a.some(([u, v]) => Math.abs(u - x) <= tol && Math.abs(v - y) <= tol));
const boxOf = (p: readonly (readonly [number, number])[]): Box => p.reduce((b, [x, y]) => ({ x0: Math.min(b.x0, x), y0: Math.min(b.y0, y), x1: Math.max(b.x1, x), y1: Math.max(b.y1, y) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
const area = (b: Box) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
const shared = (a: Box, b: Box) => area({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) }) / Math.max(1e-9, Math.min(area(a), area(b)));
/** the box reaches into the line's, grown by half its height */
const touches = (l: Box, b: Box) => {
  const g = (l.y1 - l.y0) / 2;
  return b.x1 > l.x0 - g && b.x0 < l.x1 + g && b.y1 > l.y0 - g && b.y0 < l.y1 + g;
};
const sameD = (a: M | null | undefined, b: M | null | undefined) => (!a || !b ? a === b : a.every((v, i) => Math.abs(v - b[i]) < (i < 4 ? 1e-4 : 0.02)));
const bare = (t: string) => t.normalize("NFKC").replace(/\u2044/g, "/").replace(/[\s\u0000-\u001f\u00ad\u200b-\u200f\ufeff]/g, "");
/** Is `part` in `whole`? A glyph the PDF names no character for (fonts.ts GLYPH_CHAR, in either) matches any one character. */
const within = (whole: string, part: string) => {
  if (whole.includes(part)) return true;
  if (!GLYPH_CHAR.test(whole + part)) return false;
  for (let k = 0; k + part.length <= whole.length; k++) {
    let j = 0;
    while (j < part.length && (part[j] === whole[k + j] || GLYPH_CHAR.test(part[j]) || GLYPH_CHAR.test(whole[k + j]))) j++;
    if (j === part.length) return true;
  }
  return false;
};
/** The same characters in any order; each unnamed glyph of `shown` takes one of those left over. */
const sameChars = (shown: string, native: string) => {
  const left = new Map<string, number>();
  for (const c of native) left.set(c, (left.get(c) ?? 0) + 1);
  let open = 0;
  for (const c of shown) {
    const n = left.get(c) ?? 0;
    if (n) left.set(c, n - 1);
    else if (GLYPH_CHAR.test(c)) open++;
    else return false;
  }
  return [...left.values()].reduce((a, n) => a + n, 0) === open;
};
const num = (v: number) => {
  const r = Number(v.toFixed(9));
  return Object.is(r, -0) ? "0" : String(r);
};
/** unit square → art, of a raster's matrix (v runs down the rows) */
const rasterM = (v: number[], [w, h]: [number, number]): M => [v[0] * w, v[1] * w, v[2] * h, v[3] * h, v[4] - v[2] * h, v[5] - v[3] * h];

export function arrangeArt(native: string, input: ArrangeInput): { native: string; frames: FrameMatrixEdit[] } | { reason: string } {
  const { moves } = input;
  if (!moves.length) return { native, frames: [] };
  const from = native.indexOf("%%EndSetup");
  if (from < 0) return { reason: "art section not found" };
  const scale = /%AI24_LargeCanvasScale: ([\d.]+)/.exec(native.slice(0, Math.min(from, 65536)));
  if (scale && +scale[1] !== 1) return { reason: "large canvas" };
  const end = native.indexOf("%%PageTrailer", from);
  const root = artObjects(native, native.indexOf("\n", from) + 1, end < 0 ? native.length : end);
  if (!root) return { reason: "art section not understood" };
  const all = leavesOf(root);

  // page → art
  const boards = readArtboardsOf(native);
  const offset = (page: number): [number, number] | null => {
    const v = input.offsets.get(page);
    if (v) return v;
    const b = boards.length === input.pages.length ? boards[page]?.box : undefined, p = input.pages[page];
    if (!b || !p) return null;
    return [(b.x0 + b.x1 - p[0] - p[2]) / 2, (b.y0 + b.y1 - p[1] - p[3]) / 2];
  };
  const change = new Map<Obj, M | null>();
  const artD = (m: AiMove): M | null | undefined => {
    if (!m.d) return null;
    const a = offset(m.pageIndex), b = offset(m.toPage);
    return a && b ? mul(mul([1, 0, 0, 1, -a[0], -a[1]], m.d), [1, 0, 0, 1, b[0], b[1]]) : undefined;
  };
  const inArt = (m: { pageIndex: number; points: [number, number][] }) => {
    const o = offset(m.pageIndex);
    return o && m.points.map(([x, y]): [number, number] => [x + o[0], y + o[1]]);
  };

  // ── paths and pictures: by their points ──
  const open = all.filter((o) => !o.hidden && !o.nested);
  const shapes = open.filter((o) => (o.kind === "path" && !o.clip) || o.kind === "compound").map((o) => ({ o, u: uniq(pointsOf(o)) }));
  const rasters = open.filter((o) => o.kind === "raster" && o.matrix);
  const groups: { at: [number, number][]; d: M | null; n: number; m: AiMove }[] = [];
  for (const m of moves) {
    if (m.kind === "text") continue;
    const p = inArt(m), d = artD(m);
    if (!p || d === undefined) return { reason: "artboard not found" };
    const u = uniq(p);
    const g = groups.find((x) => x.m.kind === m.kind && x.at.length === u.length && near(x.at, u, 0.005));
    if (!g) groups.push({ at: u, d, n: 1, m });
    else if (!sameD(g.d, d)) return { reason: "objects on top of each other" };
    else g.n++;
  }
  for (const g of groups) {
    const name = g.m.kind === "picture" ? "picture" : "path";
    const hits =
      g.m.kind === "picture"
        ? rasters.filter((o) => {
            const r = rasterM(o.matrix!, o.size);
            return near(g.at, [apply(r, 0, 0), apply(r, 1, 0), apply(r, 0, 1), apply(r, 1, 1)], 0.3);
          })
        : shapes.filter((x) => x.u.length === g.at.length && near(g.at, x.u, 0.03)).map((x) => x.o);
    if (hits.length !== g.n) return { reason: hits.length ? `${name} found more than once` : `${name} not found` };
    for (const o of hits) {
      change.set(o, g.d);
      if (g.m.kind !== "picture") continue;
      // a cropped picture takes its clip along: the clip group must hold nothing else
      let c: Obj | null = o.parent;
      while (c && c.kind === "group") c = c.parent;
      const clip = c?.kind === "clip" ? c : null;
      if (g.m.cropped && !clip) return { reason: "picture frame not found" };
      if (clip) {
        const inside = leavesOf(clip).filter((k) => !k.hidden);
        if (inside.some((k) => k !== o && !k.clip) || !inside.some((k) => k.clip)) return { reason: "picture shares its frame" };
        for (let up = clip.parent; up; up = up.parent) if (up.kind === "clip") return { reason: "picture shares its frame" };
        inside.forEach((k) => change.set(k, g.d));
      }
    }
  }

  // ── text: lines and frames that cover each other belong together ──
  const frames: FrameMatrixEdit[] = [];
  const texts = moves.filter((m) => m.kind === "text");
  const frameOf = new Map<Obj, { id: number; free: boolean }>();
  const ruler = rulerOriginOf(native);
  const layouts = [false, true].map((free) => () => {
    const key = "/AI11UndoFreeTextDocument :";
    const k = free ? native.indexOf(key) : 0;
    if (k < 0) return null;
    try {
      return readTextLayout(free ? "/AI11TextDocument :" + native.slice(k + key.length, native.indexOf("%AI11_EndTextDocument", k) + 1 || undefined) : native, ruler, new Map());
    } catch {
      return null;
    }
  });
  const made: (ReturnType<(typeof layouts)[0]> | undefined)[] = [];
  const layout = (free: boolean) => (made[+free] === undefined ? (made[+free] = layouts[+free]()) : made[+free]);
  const frameId = (o: Obj) => {
    let f = frameOf.get(o);
    if (!f) {
      const id = layout(o.free)?.frameId(o.story, o.frame) ?? -1;
      if (id >= 0) frameOf.set(o, (f = { id, free: o.free }));
    }
    return f;
  };
  if (texts.length) {
    if (!ruler) return { reason: "ruler origin not found" };
    const shown = open.filter((o) => o.kind === "text").map((o) => {
      const n = layout(o.free)?.frame(o.story, o.frame);
      const chars = bare(layout(o.free)?.frameText(o.story, o.frame) ?? n?.runs.flatMap((r) => r.glyphs.map((g) => g.ch)).join("") ?? "");
      // (a story edited here has no layout until Illustrator saves it again: its anchor or path tells where it is)
      const laid = !!n && n.box.x1 > n.box.x0;
      return { o, chars, laid, box: laid ? n!.box : layout(o.free)?.frameBox(o.story, o.frame) };
    });
    const pages = new Set(texts.map((m) => m.pageIndex));
    for (const page of pages) {
      const mine = texts.filter((m) => m.pageIndex === page);
      const lines = (input.lines.get(page) ?? []).map((l) => ({ text: bare(l.text), box: boxOf(inArt({ pageIndex: page, points: l.points }) ?? []), pts: l.points, move: undefined as AiMove | undefined }));
      for (const m of mine) {
        const l = lines.find((x) => x.pts === m.points);
        if (!l) return { reason: "text not found" };
        l.move = m;
      }
      const linked = (l: (typeof lines)[0], f: (typeof shown)[0]) => !!f.box && !!l.text && !!f.chars && (within(f.chars, l.text) || within(l.text, f.chars)) && (f.laid ? shared(l.box, f.box) > 0.5 : touches(l.box, f.box));
      const seen = new Set<(typeof lines)[0]>();
      for (const start of lines) {
        if (!start.move || seen.has(start)) continue;
        const ls = new Set([start]), fs = new Set<(typeof shown)[0]>();
        for (let grew = true; grew; ) {
          grew = false;
          for (const f of shown) if (!fs.has(f) && [...ls].some((l) => linked(l, f))) fs.add(f), (grew = true);
          for (const l of lines) if (!ls.has(l) && [...fs].some((f) => linked(l, f))) ls.add(l), (grew = true);
        }
        if (!fs.size) return { reason: "text not found" };
        if (!sameChars([...ls].map((l) => l.text).join(""), [...fs].map((f) => f.chars).join(""))) return { reason: "text lines do not match" };
        const d = artD(start.move);
        if (d === undefined) return { reason: "artboard not found" };
        for (const l of ls) {
          seen.add(l);
          if (!l.move || !sameD(artD(l.move), d)) return { reason: "only part of a text object changed" };
        }
        fs.forEach((f) => change.set(f.o, d));
      }
    }
  }

  // ── live appearances: the visible copy as a whole, and the object itself behind %_ ──
  for (const o of [...change.keys()]) {
    for (let x: Obj | null = o; x?.parent; x = x.parent) {
      const sib = x.parent.kids;
      const behind = sib[sib.indexOf(x) + 1];
      if (x.hidden || !behind?.hidden) continue;
      if (!["path", "compound", "text", "raster"].includes(behind.kind)) return { reason: "group with an appearance" };
      const d = change.get(o)!;
      if (leavesOf({ ...x, kids: [x] } as Obj).some((k) => !k.hidden && (!change.has(k) || !sameD(change.get(k), d)))) return { reason: "only part of an object with an appearance changed" };
      if (sib[sib.indexOf(behind) + 1]?.hidden) return { reason: "appearance not understood" };
      change.set(behind, d);
    }
  }

  // ── write ──
  const cut: { s: number; e: number; text: string }[] = [];
  const drop = (l: Line) => cut.push({ s: l.s, e: l.n, text: "" });
  const used = new Map<string, number>();
  if ([...change.keys()].some((o) => o.kind === "text"))
    for (const o of all) {
      if (o.kind !== "text") continue;
      const f = frameId(o);
      if (f) used.set(`${f.free}:${f.id}`, (used.get(`${f.free}:${f.id}`) ?? 0) + 1);
    }
  const moveLine = (l: Line, d: M) => {
    const t = native.slice(l.s, l.e);
    const pre = t.startsWith("%_") ? "%_" : "";
    const c = COORD.exec(t.slice(pre.length))!;
    const n = c[1].trim().split(/\s+/).map(Number);
    const out: string[] = [];
    for (let k = 0; k < n.length; k += 2) out.push(...apply(d, n[k], n[k + 1]).map(num));
    cut.push({ s: l.s, e: l.e, text: `${pre}${out.join(" ")} ${c[2]}` });
  };
  const moveDict = (o: Obj, d: M) => {
    // a live shape (rectangle, ellipse …) keeps its handles only when it was just moved: its centre goes along
    const at = o.dict.findIndex((l) => /^%_; \(ai::LiveShape\) ,/.test(native.slice(l.s, l.e)));
    if (at < 0) return;
    const moved = Math.abs(d[0] - 1) + Math.abs(d[1]) + Math.abs(d[2]) + Math.abs(d[3] - 1) < 1e-6;
    if (moved) {
      for (const l of o.dict) {
        const m = /^%_(-?[\d.]+) \/Real \(ai::\w+::Center([XY])\) ,/.exec(native.slice(l.s, l.e));
        if (m) cut.push({ s: l.s + 2, e: l.s + 2 + m[1].length, text: num(+m[1] + (m[2] === "X" ? d[4] : -d[5])) });
      }
      return;
    }
    let depth = 0, k = at;
    for (; k >= 0; k--) {
      const t = native.slice(o.dict[k].s, o.dict[k].e);
      if (/^%_;/.test(t)) depth++;
      else if (/^%_\/Dictionary :/.test(t) && --depth === 0) break;
    }
    if (k > 0) o.dict.slice(k, at + 1).forEach(drop);
  };
  const edit = (o: Obj, d: M | null): string | null => {
    if (o.kind === "compound") {
      if (!d) o.own.forEach(drop);
      for (const k of o.kids) {
        const why = edit(k, d);
        if (why) return why;
      }
    } else if (!d) {
      o.own.forEach(drop);
      // its words leave the file too (a story running on through other text objects stays)
      if (o.kind === "text" && layout(o.free)?.frameText(o.story, o.frame) !== null) frames.push({ free: o.free, frame: -1, story: o.story, d: null });
    }
    else if (o.kind === "path") {
      // (a gradient fill lies in matrices of its own after the path: not followed here)
      const last = o.coords[o.coords.length - 1];
      if (last && /^\r?\n?Bb\r?\n/.test(native.slice(last.e, last.e + 8))) return "gradient fill";
      o.coords.forEach((l) => moveLine(l, d));
    }
    else if (o.kind === "raster") {
      const m = mul(rasterM(o.matrix!, o.size), d), [w, h] = o.size;
      const v = [m[0] / w, m[1] / w, m[2] / h, m[3] / h, m[4] + m[2], m[5] + m[3]].map((x, i) => (i < 4 ? String(Number(x.toPrecision(15))) : num(x)));
      for (const l of o.coords) {
        const a = native.indexOf("[", l.s), b = native.indexOf("]", l.s);
        cut.push({ s: a, e: b + 1, text: `[ ${v.join(" ")} ]` });
      }
    } else if (o.kind === "text") {
      const f = frameId(o);
      if (!f || used.get(`${f.free}:${f.id}`) !== 1) return "text frame not understood";
      o.coords.forEach((l) => moveLine(l, d));
      const toArt: M = [1, 0, 0, -1, -ruler![0], ruler![1]];
      frames.push({ free: f.free, frame: f.id, story: o.story, d: mul(mul(toArt, d), inv(toArt)!) });
    } else return "object not understood";
    if (d) moveDict(o, d);
    else {
      o.dict.forEach(drop);
      if (o.look) drop(o.look);
    }
    return null;
  };
  for (const [o, d] of change) {
    const why = edit(o, d);
    if (why) return { reason: why };
  }
  // groups left empty go too (their state lines stay)
  const gone = new Set<Obj>([...change].filter(([, d]) => !d).map(([o]) => o));
  const sweep = (o: Obj) => {
    o.kids.forEach((k) => !ART.includes(k.kind) && sweep(k));
    if ((o.kind === "group" || o.kind === "clip") && o.kids.length && o.kids.every((k) => gone.has(k))) {
      gone.add(o);
      o.own.forEach(drop);
      o.dict.forEach(drop);
      if (o.look) drop(o.look);
    }
  };
  if (gone.size) sweep(root);
  // (the clip left alone by a deleted object under it)
  for (const o of gone) if (o.parent?.kind === "clip" && !gone.has(o.parent) && o.parent.kids.every((k) => gone.has(k) || k.clip)) return { reason: "clip left without art" };
  cut.sort((a, b) => a.s - b.s || a.e - b.e);
  const parts: string[] = [];
  let p = 0;
  for (const c of cut) {
    if (c.s < p) {
      if (c.e <= p && !c.text) continue;
      return { reason: "overlapping edits" };
    }
    parts.push(native.slice(p, c.s), c.text);
    p = c.e;
  }
  parts.push(native.slice(p));
  return { native: parts.join(""), frames };
}
