// Illustrator's Type › Create Outlines (Ctrl+Shift+O): the selected text boxes become vector paths exactly as the screen
// shows them (2026-11-24, the owner: "AI에서 개체 TEXT 아웃라인 만들기 등도 구현이 안되는 거 같아"; 2027-01-02: "작업하던
// 상태 그대로 아웃라인으로 바껴야"). Nothing is laid out a second time: render/draw.ts draws the text into a recorder and
// every command — characters, underline, shading, ruby, type on a path — becomes paths at the place it was drawn.
//
// A character the embedded font program (or the bundled Pretendard) draws gets that font's own curves; any other — typed
// after the file was made, so missing from its subset font, or in a font of this PC, whose file a web view cannot read —
// is drawn very large with the font the screen uses and traced. Each word is then drawn both ways and compared: where
// one path per character is not what the screen shows (ligatures, fractions, joined scripts …), the word is traced whole.

import { currentPage, draftPage, useStore } from "../core/store";
import { applyTransform } from "../core/geom";
import { traceImage } from "../core/image/trace";
import { graphemes } from "../core/text";
import { drawVerticalText } from "../core/textVertical";
import { newGroup, newVector, type Contour, type TextNode, type VectorAnchor, type VectorNode } from "../core/types";
import { embeddedFontBytes, embeddedFontStyle } from "../io/pdfsurgeon/pdfFonts";
import { pretendardTtf } from "../io/pretendard";
import { drawText } from "../render/draw";
import { t } from "../i18n";

const S = () => useStore.getState();

type Cmd = { command: string; args: number[] };
type FkFont = { unitsPerEm: number; hasGlyphForCodePoint(cp: number): boolean; glyphForCodePoint(cp: number): { id: number; path: { commands: Cmd[] } } };

const fonts = new Map<string, Promise<FkFont | null>>();

/** The font file the screen takes this CSS font's glyphs from; null when none can be read, or its bold / italic is made by the browser. */
async function fontFor(css: string): Promise<FkFont | null> {
  const m = /^(italic )?(?:(\d+|bold) )?[\d.]+px\s+"?([^",]+)"?/.exec(css);
  if (!m) return null;
  const italic = !!m[1], bold = m[2] === "bold" || +m[2] >= 600, family = m[3].trim();
  const own = embeddedFontBytes(family);
  if (own) {
    const st = embeddedFontStyle(family);
    if ((bold && !st.bold) || (italic && !st.italic)) return null;
  } else if (family !== "Pretendard" || italic) return null;
  const key = own ? `own:${family}` : `pretendard:${bold}`;
  let p = fonts.get(key);
  if (!p) {
    p = (async () => {
      try {
        const fk = (await import("@pdf-lib/fontkit")).default as unknown as { create(b: Uint8Array): FkFont };
        return fk.create(own ?? (await pretendardTtf(bold ? "bold" : "regular")));
      } catch {
        return null;
      }
    })();
    fonts.set(key, p);
  }
  return p;
}

const corner = (x: number, y: number): VectorAnchor => ({ anchor: [x, y], handleIn: [x, y], handleOut: [x, y], isCorner: true });

/** A glyph's path commands (font units, y up) as contours in text-box space through `map`. */
function glyphContours(cmds: Cmd[], map: (x: number, y: number) => [number, number]): Contour[] {
  const out: Contour[] = [];
  let c: Contour | null = null;
  let cur: [number, number] = [0, 0];
  const close = () => {
    if (c && c.nodes.length > 1) {
      const a = c.nodes[0], b = c.nodes[c.nodes.length - 1];
      // the last point on the first one: the closing segment's handle goes to the first anchor
      if (Math.abs(a.anchor[0] - b.anchor[0]) < 1e-6 && Math.abs(a.anchor[1] - b.anchor[1]) < 1e-6) {
        a.handleIn = b.handleIn;
        c.nodes.pop();
      }
      c.closed = true;
      out.push(c);
    }
    c = null;
  };
  for (const { command, args } of cmds) {
    if (command === "moveTo") {
      close();
      cur = map(args[0], args[1]);
      c = { closed: false, nodes: [corner(cur[0], cur[1])] };
    } else if (!c) continue;
    else if (command === "lineTo") {
      cur = map(args[0], args[1]);
      c.nodes.push(corner(cur[0], cur[1]));
    } else if (command === "quadraticCurveTo") {
      const q = map(args[0], args[1]), e = map(args[2], args[3]);
      const prev = c.nodes[c.nodes.length - 1];
      prev.handleOut = [cur[0] + (2 / 3) * (q[0] - cur[0]), cur[1] + (2 / 3) * (q[1] - cur[1])];
      prev.isCorner = false;
      c.nodes.push({ anchor: e, handleIn: [e[0] + (2 / 3) * (q[0] - e[0]), e[1] + (2 / 3) * (q[1] - e[1])], handleOut: [...e] as [number, number], isCorner: false });
      cur = e;
    } else if (command === "bezierCurveTo") {
      const h1 = map(args[0], args[1]), h2 = map(args[2], args[3]), e = map(args[4], args[5]);
      const prev = c.nodes[c.nodes.length - 1];
      prev.handleOut = h1;
      prev.isCorner = false;
      c.nodes.push({ anchor: e, handleIn: h2, handleOut: [...e] as [number, number], isCorner: false });
      cur = e;
    } else if (command === "closePath") close();
  }
  close();
  return out;
}

type Mat = [number, number, number, number, number, number];
const at = (m: Mat, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

interface TextCmd { k: "text"; m: Mat; color: string; font: string; ls: number; text: string; x: number; y: number }
interface PathCmd { k: "path"; m: Mat; color: string; pts: [number, number][]; line?: { w: number; dash: number[] } }

/** The drawing commands of a text box, in its own coordinates, from the code that draws it on screen. */
function record(n: TextNode): (TextCmd | PathCmd)[] {
  const out: (TextCmd | PathCmd)[] = [];
  const st = { m: [1, 0, 0, 1, 0, 0] as Mat, font: "", fillStyle: "#000000", strokeStyle: "#000000", lineWidth: 1, letterSpacing: "0px", textBaseline: "alphabetic", textAlign: "left", lineCap: "butt", dash: [] as number[] };
  const stack: (typeof st)[] = [];
  let pts: [number, number][] = [];
  const by = (q: Mat) => {
    const m = st.m;
    st.m = [m[0] * q[0] + m[2] * q[1], m[1] * q[0] + m[3] * q[1], m[0] * q[2] + m[2] * q[3], m[1] * q[2] + m[3] * q[3], ...at(m, q[4], q[5])];
  };
  const real = probe();
  const calls: Record<string, unknown> = {
    save: () => void stack.push({ ...st }),
    restore: () => void Object.assign(st, stack.pop() ?? {}),
    translate: (x: number, y: number) => by([1, 0, 0, 1, x, y]),
    scale: (x: number, y: number) => by([x, 0, 0, y, 0, 0]),
    rotate: (r: number) => by([Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0]),
    transform: (...q: Mat) => by(q),
    setLineDash: (d: number[]) => void (st.dash = d),
    measureText: (s: string) => ((real!.font = st.font), (real!.letterSpacing = st.letterSpacing), real!.measureText(s)),
    fillText: (text: string, x: number, y: number) => {
      if (!text.trim() || !real) return;
      // vertical type is drawn centred on its cell: the same place from the left end of the baseline
      const size = parseFloat(PX.exec(st.font)?.[0] ?? "") || 16;
      real.font = st.font.replace(PX, "200px");
      real.letterSpacing = "0px";
      real.textBaseline = st.textBaseline as CanvasTextBaseline;
      const m = real.measureText(text);
      real.textBaseline = "alphabetic";
      const dy = st.textBaseline === "alphabetic" ? 0 : ((real.measureText(text).actualBoundingBoxAscent - m.actualBoundingBoxAscent) * size) / 200;
      const dx = st.textAlign === "center" ? (m.width * size) / 400 : 0;
      out.push({ k: "text", m: st.m, color: st.fillStyle, font: st.font, ls: parseFloat(st.letterSpacing) || 0, text, x: x - dx, y: y + dy });
    },
    fillRect: (x: number, y: number, w: number, h: number) => void (w && h && out.push({ k: "path", m: st.m, color: st.fillStyle, pts: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]] })),
    beginPath: () => void (pts = []),
    moveTo: (x: number, y: number) => void (pts = [[x, y]]),
    lineTo: (x: number, y: number) => void pts.push([x, y]),
    stroke: () => void (pts.length > 1 && out.push({ k: "path", m: st.m, color: st.strokeStyle, pts, line: { w: st.lineWidth, dash: st.dash } })),
  };
  const ctx = new Proxy(calls, {
    get: (c, k: string) => c[k] ?? (st as Record<string, unknown>)[k],
    set: (_, k: string, v) => ((st as Record<string, unknown>)[k] = v, true),
    has: (c, k: string) => k in c || k in st,
  }) as unknown as CanvasRenderingContext2D;
  if (n.vertical) drawVerticalText(ctx, n);
  else drawText(ctx, n);
  return out;
}

let probeCtx: CanvasRenderingContext2D | null | undefined;
/** a canvas to measure and draw single words on (with letterSpacing, which the DOM types may lack) */
function probe(): (CanvasRenderingContext2D & { letterSpacing: string }) | null {
  if (probeCtx === undefined) probeCtx = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  return probeCtx as never;
}

const PX = /[\d.]+px/;
const TRACE_EM = 1200, CHECK_EM = 120;
const traced = new Map<string, Contour[]>();

const sizeOf = (font: string) => parseFloat(PX.exec(font)?.[0] ?? "") || 16;

/**
 * `text` drawn by the browser, magnified to `px` per em; null when it has no ink. The font keeps its own size under a
 * scale, as on a zoomed page: 굴림, 바탕 … space their letters otherwise at small sizes. (`ls`: letter spacing, px)
 */
function drawn(text: string, font: string, ls: number, px: number, pad = 4): { img: ImageData; left: number; up: number } | null {
  const ctx = probe();
  if (!ctx) return null;
  const k = px / sizeOf(font);
  const set = () => ((ctx.font = font), (ctx.letterSpacing = `${ls}px`), (ctx.fillStyle = "#000"), (ctx.textBaseline = "alphabetic"));
  set();
  const m = ctx.measureText(text);
  // (boxes measured at a small size are rounded to its pixels: room for one more on every side)
  const left = Math.ceil((m.actualBoundingBoxLeft + 1) * k) + pad, up = Math.ceil((m.actualBoundingBoxAscent + 1) * k) + pad;
  const w = left + Math.ceil((m.actualBoundingBoxRight + 1) * k) + pad, h = up + Math.ceil((m.actualBoundingBoxDescent + 1) * k) + pad;
  if (!(w > 0 && h > 0) || w * h > 2e8) return null;
  ctx.canvas.width = w;
  ctx.canvas.height = h;
  set();
  ctx.setTransform(k, 0, 0, k, left, up);
  ctx.fillText(text, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return { img: ctx.getImageData(0, 0, w, h), left, up };
}

/** The outline of `text` as the browser draws it, in em units from its origin (y down). */
function traceText(text: string, font: string, ls: number): Contour[] {
  const key = `${font}|${ls}|${text}`;
  let out = traced.get(key);
  if (out) return out;
  const em = Math.min(TRACE_EM, Math.max(200, 20000 / Math.max(1, text.length)));
  const d = drawn(text, font, ls, em);
  out = d ? traceImage(d.img, { threshold: 256, precision: 0.8, cornerAngle: 35, minArea: 12 }, { sx: 1 / em, ox: -d.left / em, oy: -d.up / em }).layers.flatMap((l) => l.contours) : [];
  if (traced.size > 2000) traced.clear();
  traced.set(key, out);
  return out;
}

/** Contours in other coordinates. */
const mapped = (cs: Contour[], f: (x: number, y: number) => [number, number]): Contour[] =>
  cs.map((c) => ({ ...c, nodes: c.nodes.map((a) => ({ ...a, anchor: f(a.anchor[0], a.anchor[1]), handleIn: f(a.handleIn[0], a.handleIn[1]), handleOut: f(a.handleOut[0], a.handleOut[1]) })) }));

/** Do these contours (em units) look like the word as the browser draws it? */
function sameAsDrawn(cs: Contour[], word: string, font: string, ls: number): boolean {
  const d = drawn(word, font, ls, CHECK_EM, 12);
  const ctx = probe();
  if (!d || !ctx) return !cs.length;
  const { width: w, height: h, data: a } = d.img;
  ctx.clearRect(0, 0, w, h);
  ctx.beginPath();
  for (const c of mapped(cs, (x, y) => [d.left + x * CHECK_EM, d.up + y * CHECK_EM])) {
    c.nodes.forEach((q, i) => {
      if (!i) return ctx.moveTo(...q.anchor);
      ctx.bezierCurveTo(...c.nodes[i - 1].handleOut, ...q.handleIn, ...q.anchor);
    });
    const l = c.nodes[c.nodes.length - 1], f = c.nodes[0];
    ctx.bezierCurveTo(...l.handleOut, ...f.handleIn, ...f.anchor);
    ctx.closePath();
  }
  ctx.fill("nonzero");
  const b = ctx.getImageData(0, 0, w, h).data;
  // mean difference of the ink of every 8 × 8 block, the best of a pixel's play either way (the browser sets letters on
  // pixels): edges differ a little, a missing, moved or other shape a lot
  const off = (x: number, y: number, dx: number, dy: number) => {
    let s = 0;
    for (let j = y; j < Math.min(h, y + 8); j++) for (let i = x; i < Math.min(w, x + 8); i++) s += a[(j * w + i) * 4 + 3] - (b[((j + dy) * w + i + dx) * 4 + 3] ?? 0);
    return Math.abs(s) / 64;
  };
  for (let y = 0; y < h; y += 4)
    for (let x = 0; x < w; x += 4) if (off(x, y, 0, 0) > 64 && ![-1, 0, 1].some((dy) => [-1, 0, 1].some((dx) => off(x, y, dx, dy) <= 64))) return false;
  return true;
}

/** One word as paths (em units from its start): per character when that is what the screen shows, else the word whole. */
function wordPaths(word: string, css: string, ls: number, font: FkFont | null): { text: string; em: Contour[] }[] {
  const width = (s: string) => {
    const ctx = probe();
    if (!ctx || !s) return 0;
    ctx.font = css;
    ctx.letterSpacing = `${ls}px`;
    return ctx.measureText(s).width / sizeOf(css);
  };
  const out: { text: string; em: Contour[] }[] = [];
  let before = "";
  for (const ch of graphemes(word)) {
    const cp = ch.codePointAt(0)!;
    const g = font && [...ch].length === 1 && font.hasGlyphForCodePoint(cp) ? font.glyphForCodePoint(cp) : null;
    const em = g && g.id > 0 ? glyphContours(g.path.commands, (x, y) => [x / font!.unitsPerEm, -y / font!.unitsPerEm]) : traceText(ch, css, 0);
    const x0 = before ? width(before + ch) - width(ch) : 0; // (kerned against what comes before)
    before += ch;
    if (em.length) out.push({ text: ch, em: mapped(em, (x, y) => [x + x0, y]) });
  }
  return sameAsDrawn(out.flatMap((o) => o.em), word, css, ls) ? out : [{ text: word, em: traceText(word, css, ls) }].filter((o) => o.em.length);
}

/** The vector paths of one text box (page space), one per character that draws something, and its lines and shading. */
export async function outlinesOf(n: TextNode): Promise<{ vectors: VectorNode[] }> {
  const vectors: VectorNode[] = [];
  const add = (cs: Contour[], m: Mat, name: string, color: string) => {
    const v = newVector(mapped(cs, (x, y) => applyTransform(n.transform, at(m, x, y)) as [number, number]), name);
    v.fill = color;
    v.stroke = null;
    v.strokeWidth = 0;
    v.fillRule = "nonzero";
    vectors.push(v);
    return v;
  };
  for (const c of record(n)) {
    if (c.k === "path") {
      const v = add([{ closed: !c.line, nodes: c.pts.map(([x, y]) => corner(x, y)) }], c.m, n.name, c.color);
      if (c.line) {
        const k = Math.hypot(c.m[0], c.m[1]) * n.transform.scale;
        Object.assign(v, { fill: null, stroke: c.color, strokeWidth: c.line.w * k, strokeCap: "butt" }, c.line.dash.length ? { strokeDash: c.line.dash.map((d) => d * k) } : {});
      }
      continue;
    }
    const size = parseFloat(PX.exec(c.font)?.[0] ?? "");
    const ctx = probe();
    if (!size || !ctx) continue;
    const font = await fontFor(c.font);
    for (const w of c.text.matchAll(/\S+/g)) {
      const before = c.text.slice(0, w.index);
      ctx.font = c.font;
      ctx.letterSpacing = `${c.ls}px`;
      const x0 = before ? ctx.measureText(before + w[0]).width - ctx.measureText(w[0]).width : 0;
      for (const u of wordPaths(w[0], c.font, c.ls, font))
        add(mapped(u.em, (x, y) => [c.x + x0 + x * size, c.y + y * size]), c.m, /[\ue000-\uf8ff]/.test(u.text) ? n.name : u.text, c.color);
    }
  }
  return { vectors };
}

/** Type › Create Outlines on the selection: each text box becomes a group of its characters' paths. Returns how many. */
export async function createOutlines(): Promise<number> {
  const s = S();
  const page = currentPage();
  if (!page) return 0;
  const texts = page.nodes.filter((n): n is TextNode => n.type === "TEXT" && s.selection.includes(n.id) && !n.locked);
  if (!texts.length) {
    s.notify(t("design.outlines.needText"));
    return 0;
  }
  const made: { from: TextNode; vectors: VectorNode[]; group: ReturnType<typeof newGroup> }[] = [];
  for (const n of texts) {
    const r = await outlinesOf(n);
    if (r.vectors.length) {
      // what applied to the text as one object applies to the group: its characters do not show through each other
      const group = { ...newGroup(n.name || t("design.outlines.group"), n.groupId ?? null), opacity: n.opacity, ...(n.blendMode === "NORMAL" ? {} : { blendMode: n.blendMode }), ...(n.effects?.length ? { effects: n.effects } : {}) };
      for (const v of r.vectors) Object.assign(v, n.fillOpacity === undefined ? {} : { fillOpacity: n.fillOpacity }, n.clip ? { clip: true } : {});
      made.push({ from: n, vectors: r.vectors, group });
    }
  }
  if (!made.length) return 0;
  s.commit(t("design.outlines.hist"), (d) => {
    const pg = draftPage(d, page.id);
    if (!pg) return;
    for (const m of made) {
      const i = pg.nodes.findIndex((x) => x.id === m.from.id);
      if (i < 0) continue;
      for (const v of m.vectors) v.groupId = m.group.id;
      pg.groups = [...(pg.groups ?? []), m.group] as any;
      pg.nodes.splice(i, 1, ...(m.vectors as any));
    }
  });
  S().set({ selection: made.flatMap((m) => m.vectors.map((v) => v.id)) });
  return made.reduce((a, m) => a + m.vectors.length, 0);
}
