// The phone editor's pictures beside the current page: the document's other artboards (Illustrator keeps them all on one
// canvas, as the PC program does — ui/artboards.ts), objects reaching outside a page, and the object being dragged.
// Each is painted once into a small canvas and only blitted while the finger moves.

import { groupIndex, groupPath } from "../../../core/layerTree";
import { paintBounds } from "../../../core/loom";
import type { OmwDocument, Page, SceneNode } from "../../../core/types";

type Weave = typeof import("../../../render/weave");
type Master = (doc: OmwDocument, page: Page) => Page | null;

export interface Pic {
  c: HTMLCanvasElement;
  /** canvas px per page px */
  scale: number;
  /** its place on the page (page px) */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Most pixels of one such picture (≈ 10 MB each). */
const MAX = 2_500_000;

function canvasOf(w: number, h: number, scale: number): [HTMLCanvasElement, CanvasRenderingContext2D, number] | null {
  const s = Math.min(scale, Math.sqrt(MAX / Math.max(1, w * h)), 4096 / Math.max(w, h, 1));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * s));
  c.height = Math.max(1, Math.round(h * s));
  const g = c.getContext("2d");
  return g && [c, g, s];
}

/** Some objects of a page alone, without the paper. */
export function picOf(weave: Weave, doc: OmwDocument, page: Page, nodes: readonly SceneNode[], scale: number): Pic | null {
  const idx = groupIndex(page.groups);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) {
    const b = paintBounds(n, groupPath(n.groupId, idx));
    (x0 = Math.min(x0, b.x)), (y0 = Math.min(y0, b.y)), (x1 = Math.max(x1, b.x + b.w)), (y1 = Math.max(y1, b.y + b.h));
  }
  // (an object far larger than the page: the part near it)
  (x0 = Math.max(x0, -2 * page.width)), (y0 = Math.max(y0, -2 * page.height)), (x1 = Math.min(x1, 3 * page.width)), (y1 = Math.min(y1, 3 * page.height));
  const w = x1 - x0 + 2, h = y1 - y0 + 2;
  if (!(w > 2 && h > 2)) return null;
  (x0 -= 1), (y0 -= 1);
  const made = canvasOf(w, h, scale);
  if (!made) return null;
  const moved = nodes.map((n) => ({ ...n, transform: { ...n.transform, x: n.transform.x - x0, y: n.transform.y - y0 } }) as SceneNode);
  weave.paintPage(made[1], doc, { ...page, width: w, height: h, background: "rgba(0,0,0,0)", bgGrad: undefined, source: undefined, nodes: moved }, null, made[2]);
  return { c: made[0], scale: made[2], x: x0, y: y0, w, h };
}

const boardPics = new WeakMap<Page, Pic>();
const outPics = new WeakMap<Page, Pic | null>();
export const boardPic = (p: Page) => boardPics.get(p);
export const outPic = (p: Page) => outPics.get(p) ?? undefined;
export const outDone = (p: Page) => outPics.has(p);

/** Is the picture of an artboard missing, or much coarser than the screen shows it now? */
export function boardStale(p: Page, want: number): boolean {
  const b = boardPics.get(p);
  return !b || (b.scale < want / 1.5 && b.scale * b.scale * p.width * p.height < MAX * 0.9);
}

export function paintBoard(weave: Weave, masterOf: Master, doc: OmwDocument, p: Page, want: number, again: () => void) {
  const made = canvasOf(p.width, p.height, want);
  if (!made) return;
  weave.paintPage(made[1], doc, p, masterOf(doc, p), made[2], undefined, again);
  boardPics.set(p, { c: made[0], scale: made[2], x: 0, y: 0, w: p.width, h: p.height });
}

/** The objects of a page that reach outside it. */
export function paintOutside(weave: Weave, doc: OmwDocument, p: Page, want: number) {
  if (outPics.has(p)) return;
  const idx = groupIndex(p.groups);
  const out = p.nodes.filter((n) => {
    if (!n.visible || n.type === "PDF") return false;
    const b = paintBounds(n, groupPath(n.groupId, idx));
    return b.x < -0.5 || b.y < -0.5 || b.x + b.w > p.width + 0.5 || b.y + b.h > p.height + 0.5;
  });
  outPics.set(p, out.length ? picOf(weave, doc, p, out, want) : null);
}

/** Draw a picture where the view has it; `beside`: only the part outside the page. */
export function blit(c: CanvasRenderingContext2D, p: Page, pic: Pic, x: number, y: number, k: number, beside: false | { w: number; h: number }) {
  c.save();
  if (beside) {
    c.beginPath();
    c.rect(0, 0, beside.w, beside.h);
    c.rect(x, y, p.width * k, p.height * k);
    c.clip("evenodd");
  }
  c.drawImage(pic.c, x + pic.x * k, y + pic.y * k, pic.w * k, pic.h * k);
  c.restore();
}
