// The pasteboard: what lies outside an artboard (Illustrator) or a slide (PowerPoint) is still there — seen, picked,
// moved and brought back. The page itself is painted as before (render/weave.ts clips it to its frame, which is what is
// exported); this paints the rest of its objects around it, and hands an object dropped on another artboard over to it.
// Not for Word / 한글 (nothing lives beside the paper) and Photoshop (the canvas crops its layers).

import { groupIndex, groupPath, pickableOn } from "../core/layerTree";
import { nodeBounds, paintBounds } from "../core/loom";
import { unionRect, type Rect } from "../core/geom";
import { useStore } from "../core/store";
import type { LayerGroup, OmwDocument, Page, SceneNode } from "../core/types";
import { pageFrame } from "../render/weave";
import { boardsOf } from "./artboards";

const AREA: Rect = { x: -1e7, y: -1e7, w: 2e7, h: 2e7 };

const outMemo = new WeakMap<readonly SceneNode[], { w: number; h: number; groups: unknown; out: boolean }>();
/** Does anything on the page reach outside it? */
export function hasOutside(page: Page): boolean {
  const m = outMemo.get(page.nodes);
  if (m && m.w === page.width && m.h === page.height && m.groups === page.groups) return m.out;
  const idx = groupIndex(page.groups);
  const out = page.nodes.some((n) => {
    if (!n.visible || n.type === "PDF") return false;
    const b = paintBounds(n, groupPath(n.groupId, idx));
    return b.x < -0.5 || b.y < -0.5 || b.x + b.w > page.width + 0.5 || b.y + b.h > page.height + 0.5;
  });
  outMemo.set(page.nodes, { w: page.width, h: page.height, groups: page.groups, out });
  return out;
}

const bare = new WeakMap<Page, Page>();
/** The page without its paper, nor the PDF page behind the objects (paper too: its white edge showed as a line beside dark art). */
function bareOf(page: Page): Page {
  let b = bare.get(page);
  if (!b) bare.set(page, (b = { ...page, background: "rgba(0,0,0,0)", bgGrad: undefined, nodes: page.nodes.filter((n) => n.type !== "PDF") }));
  return b;
}

/** Paint the page's objects outside its frame. `render`: the tile renderer with this view and an unbounded area. */
export function drawOutside(c: CanvasRenderingContext2D, page: Page, view: { zoom: number; panX: number; panY: number }, dpr: number, render: (page: Page, area: Rect) => void) {
  if (!hasOutside(page)) return;
  c.save();
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.beginPath();
  c.rect(0, 0, c.canvas.width, c.canvas.height);
  c.rect(...pageFrame(page, view, dpr));
  c.clip("evenodd");
  render(bareOf(page), AREA);
  c.restore();
}

/** The top object of a page under a point (page px). */
export function objectAt(page: Page, p: [number, number], tol: number, hit: (n: SceneNode, p: [number, number], tol: number) => boolean): SceneNode | undefined {
  const can = pickableOn(page);
  for (let i = page.nodes.length - 1; i >= 0; i--) {
    const n = page.nodes[i];
    if (!can(n) || n.type === "PDF") continue;
    const b = nodeBounds(n);
    if (p[0] < b.x - tol || p[1] < b.y - tol || p[0] > b.x + b.w + tol || p[1] > b.y + b.h + tol) continue;
    if (hit(n, p, tol)) return n;
  }
}

/**
 * Objects dragged from the current artboard and let go over another one belong to that one from then on (it is what
 * shows and exports them, as in Illustrator, where the objects are on the canvas). Judged by the middle of what moved;
 * over no artboard they stay with theirs. Called inside the drag's gesture, so one undo takes it all back.
 */
export function dropOnBoard(ids: readonly string[]): boolean {
  const s = useStore.getState();
  const all = boardsOf(s.doc);
  const me = all.find((b) => b.page.id === s.pageId);
  if (!me || all.length < 2 || !s.gestureBase) return false;
  const moved = new Set(me.page.nodes.filter((n) => ids.includes(n.id) && !n.locked).map((n) => n.id));
  const box = me.page.nodes.reduce<Rect | null>((a, n) => (moved.has(n.id) ? unionRect(a, nodeBounds(n)) : a), null);
  if (!box) return false;
  const x = me.x + box.x + box.w / 2, y = me.y + box.y + box.h / 2;
  const on = (b: (typeof all)[number]) => x >= b.x && y >= b.y && x <= b.x + b.page.width && y <= b.y + b.page.height;
  if (on(me)) return false;
  const to = all.find((b) => b !== me && on(b));
  if (!to) return false;
  const dx = me.x - to.x, dy = me.y - to.y;
  // a layer group goes along when all of it does; members of one that stays leave it
  const idx = groupIndex(me.page.groups);
  const whole = (me.page.groups ?? []).filter((g) => {
    const inside = me.page.nodes.filter((n) => groupPath(n.groupId, idx).some((x) => x.id === g.id));
    return inside.length > 0 && inside.every((n) => moved.has(n.id));
  });
  const goes = new Set(whole.map((g) => g.id));
  const groups: LayerGroup[] = whole.map((g) => (g.parentId && !goes.has(g.parentId) ? { ...g, parentId: null } : g));
  const nodes = me.page.nodes
    .filter((n) => moved.has(n.id))
    .map((n) => {
      const c = { ...n, transform: { ...n.transform, x: n.transform.x + dx, y: n.transform.y + dy } } as SceneNode;
      if (c.groupId && !goes.has(c.groupId)) delete c.groupId;
      return c;
    });
  const pages = s.doc.pages.map((p): Page => {
    // (every artboard keeps its place: the automatic row does not change, as no page is added or resized)
    if (p.id === me.page.id) return { ...p, nodes: p.nodes.filter((n) => !moved.has(n.id)), ...(p.groups ? { groups: p.groups.filter((g) => !goes.has(g.id)) } : {}) };
    if (p.id === to.page.id) return { ...p, nodes: [...p.nodes, ...nodes], ...(groups.length ? { groups: [...(p.groups ?? []), ...groups] } : {}) };
    return p;
  });
  const { zoom, panX, panY } = s.view;
  s.set({ doc: { ...s.doc, pages } as OmwDocument, pageId: to.page.id, selection: nodes.map((n) => n.id), view: { zoom, panX: panX - dx * zoom, panY: panY - dy * zoom } });
  return true;
}
