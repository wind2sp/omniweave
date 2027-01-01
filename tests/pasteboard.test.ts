// 2027-01-01: objects outside an artboard or a slide stay seen and editable, and one dropped on another artboard is its.
import { beforeEach, describe, expect, it } from "vitest";
import { useStore } from "../src/core/store";
import { newDocument, newPage, newVector, type SceneNode } from "../src/core/types";
import { boardsShown, pickBoardAt } from "../src/ui/artboards";
import { dropOnBoard, hasOutside, objectAt } from "../src/ui/pasteboard";

const S = () => useStore.getState();
const box = (x: number, y: number) => {
  const n = newVector([{ closed: true, nodes: [[0, 0], [20, 0], [20, 20], [0, 20]].map((p) => ({ anchor: p, handleIn: p, handleOut: p })) } as never]) as SceneNode;
  n.transform.x = x;
  n.transform.y = y;
  return n;
};
const always = () => true;

beforeEach(() => {
  const d = newDocument();
  const a = newPage("DESIGN", 200, 100, "A"), b = newPage("DESIGN", 200, 100, "B");
  a.board = { x: 0, y: 0 };
  b.board = { x: 0, y: 150 };
  a.nodes = [box(250, 10)];
  b.nodes = [];
  S().set({ doc: { ...d, pages: [a, b] }, pageId: a.id, selection: [], mode: "AUTO", past: [], future: [], gestureBase: null, editingTextId: null, view: { zoom: 1, panX: 0, panY: 0 } });
});

describe("the pasteboard", () => {
  it("knows what lies outside a page and finds an object there", () => {
    const [a, b] = S().doc.pages;
    expect([hasOutside(a), hasOutside(b)]).toEqual([true, false]);
    expect(objectAt(a, [260, 20], 0, always)?.id).toBe(a.nodes[0].id);
    expect(objectAt(a, [100, 50], 0, always)).toBeUndefined();
  });

  it("an object let go over another artboard belongs to it, where it was dropped; undo brings it back", () => {
    const [a, b] = S().doc.pages;
    const id = a.nodes[0].id;
    S().beginGesture();
    S().updateGesture((d) => void ((d.pages[0].nodes[0].transform.x = 50), (d.pages[0].nodes[0].transform.y = 180)));
    expect(dropOnBoard([id])).toBe(true);
    S().endGesture("move");
    expect(S().pageId).toBe(b.id);
    expect(S().doc.pages.map((p) => p.nodes.length)).toEqual([0, 1]);
    expect(S().doc.pages[1].nodes[0].transform).toMatchObject({ x: 50, y: 30 });
    expect(S().view.panY).toBe(150);
    expect(S().past.length).toBe(1);
    S().undo();
    expect(S().doc.pages.map((p) => p.nodes.length)).toEqual([1, 0]);
  });

  it("over no artboard it stays with its own", () => {
    S().beginGesture();
    S().updateGesture((d) => void (d.pages[0].nodes[0].transform.x = 400));
    expect(dropOnBoard([S().doc.pages[0].nodes[0].id])).toBe(false);
  });

  it("a press on an object of another artboard lying outside it makes that artboard current", () => {
    const [a, b] = S().doc.pages;
    S().set({ pageId: b.id, view: { zoom: 1, panX: 0, panY: 150 } });
    expect(pickBoardAt(260, 20, always)).toBe(true);
    expect(S().pageId).toBe(a.id);
    // the current artboard's own object, outside it: stays
    expect(pickBoardAt(260, 20, always)).toBe(false);
  });

  it("a picture shows other artboards only once one was added", () => {
    const d = S().doc;
    expect(boardsShown(d, "IMAGE")).toBe(true);
    expect(boardsShown({ ...d, pages: d.pages.map((p) => ({ ...p, board: undefined })) }, "IMAGE")).toBe(false);
  });
});
