// Objects moved, resized, turned and deleted in an opened .ai: written into Illustrator's own data (aiArrange.ts).
// Set QA_AI_OUT=<folder> to also write the results there (to open them in Illustrator).
import { describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { SceneNode, TextNode, VectorNode } from "../../src/core/types";
import { elevatePage, openSurgeonDoc, saveSurgical } from "../../src/io/pdfsurgeon";
import { aiNativeText } from "../../src/io/pdfsurgeon/aiPrivate";
import { interpretNative } from "../../src/io/pdfsurgeon/aiNative";
import { nodeBox, type Node } from "../../src/io/pdfsurgeon/aiNativeScene";

const PREFIX = "arr";
const AIF = "qa/interop/adobe-made/ai-fidelity";
const read = (p: string) => new Uint8Array(readFileSync(p));
const fallbackFont = async () => read("assets/fonts/Pretendard-Regular.ttf");
const lineText = (n: TextNode) => n.paragraphs.map((p) => p.runs.map((r) => r.text).join("")).join("\n");
const OUT = process.env.QA_AI_OUT;
if (OUT) mkdirSync(OUT, { recursive: true });

async function edit(src: Uint8Array, f: (n: SceneNode) => SceneNode | null, name = "") {
  const doc = await openSurgeonDoc(src);
  const nodes = elevatePage(doc, 0, { prefix: PREFIX, vectors: true }).nodes as SceneNode[];
  const r = await saveSurgical(doc, [{ pageIndex: 0, nodes: nodes.flatMap((n) => f(n) ?? []), elevated: true }], { prefix: PREFIX, vectors: true, fallbackFont });
  if (OUT && name) writeFileSync(`${OUT}/${name}.ai`, r.bytes);
  return r;
}
const scene = async (b: Uint8Array) => interpretNative(aiNativeText(await openSurgeonDoc(b))!)!;
const flat = (nodes: Node[]): Node[] => nodes.flatMap((n) => (n.t === "group" ? flat(n.kids) : [n]));
const textOf = (n: Node) => (n.t === "text" ? n.runs.flatMap((r) => r.glyphs.map((g) => g.ch)).join("") : "");
const paths = (ns: Node[]) => flat(ns).filter((n) => n.t === "path");
const move = (n: SceneNode, dx: number, dy: number): SceneNode => ({ ...n, transform: { ...n.transform, x: n.transform.x + dx, y: n.transform.y + dy } }) as SceneNode;
const isText = (n: SceneNode, re: RegExp) => n.type === "TEXT" && re.test(lineText(n as TextNode));

describe("arranging objects of an .ai keeps Illustrator's data", () => {
  const text = read(`${AIF}/omni-ai-text.ai`);
  const layers = read(`${AIF}/omni-ai-layers.ai`);

  it("a moved text object goes to its new place, the others stay", async () => {
    const before = flat((await scene(text)).art).filter((n) => n.t === "text");
    const r = await edit(text, (n) => (isText(n, /^Point text/) ? move(n, 40, 20) : n), "text-move");
    expect(r.report.illustratorNote).toBe("");
    expect(r.report.illustratorDataUpdated).toBe(true);
    const after = flat((await scene(r.bytes)).art).filter((n) => n.t === "text");
    expect(after.length).toBe(before.length);
    after.forEach((n, i) => {
      const a = nodeBox(before[i]), b = nodeBox(n), hit = /^Point text/.test(textOf(n));
      expect(b.x0 - a.x0).toBeCloseTo(hit ? 30 : 0, 2);
      expect(b.y0 - a.y0).toBeCloseTo(hit ? -15 : 0, 2);
    });
    // … and again from the saved file
    const again = await edit(r.bytes, (n) => (isText(n, /^Point text/) ? move(n, -40, -20) : n));
    expect(again.report.illustratorDataUpdated).toBe(true);
  });

  it("moved with other words in one save, and moved again although the story has no layout yet", async () => {
    const reword = (n: SceneNode) => {
      const t = n as TextNode;
      return { ...move(t, 40, 0), paragraphs: [{ ...t.paragraphs[0], runs: [{ ...t.paragraphs[0].runs[0], text: "Point moved" }] }] } as SceneNode;
    };
    const r = await edit(text, (n) => (isText(n, /^Point text/) ? reword(n) : n), "text-both");
    expect(r.report.illustratorNote).toBe("");
    const r2 = await edit(r.bytes, (n) => (isText(n, /^Point moved/) ? move(n, 0, 30) : n), "text-again");
    expect(r2.report.illustratorNote).toBe("");
    expect(r2.report.illustratorDataUpdated).toBe(true);
  });

  it("one line of a text object with several is refused; all of them together move, with its frame", async () => {
    const nodes = elevatePage(await openSurgeonDoc(text), 0, { prefix: PREFIX, vectors: true }).nodes as SceneNode[];
    const area = nodes.filter((n) => n.type === "TEXT" && n.transform.x > 20 && n.transform.x < 440 && /[a-z]/i.test(lineText(n as TextNode)));
    const one = area.find((n) => /^흐릅니다\. Area/.test(lineText(n as TextNode)))!;
    const r = await edit(text, (n) => (n.id === one.id ? move(n, 40, 0) : n));
    expect(r.report.illustratorDataUpdated).toBe(false);
    expect(r.report.illustratorReason).toMatch(/only part/);
  });

  it("a deleted text object and a deleted path leave the data; layers stay", async () => {
    const n0 = flat((await scene(text)).art).filter((n) => n.t === "text").length;
    const r = await edit(text, (n) => (isText(n, /^Point text/) ? null : n), "text-delete");
    expect(r.report.illustratorNote).toBe("");
    expect(flat((await scene(r.bytes)).art).filter((n) => n.t === "text").length).toBe(n0 - 1);

    expect(aiNativeText(await openSurgeonDoc(r.bytes))).not.toBe(null);

    let k = 0;
    const p0 = paths((await scene(layers)).art).length;
    const d = await edit(layers, (n) => (n.type === "VECTOR" && k++ === 1 ? null : n), "path-delete");
    expect(d.report.illustratorNote).toBe("");
    const s = await scene(d.bytes);
    expect(paths(s.art).length).toBe(p0 - 1);
    expect(aiNativeText(await openSurgeonDoc(d.bytes))!.match(/%AI5_BeginLayer/g)!.length).toBe(aiNativeText(await openSurgeonDoc(layers))!.match(/%AI5_BeginLayer/g)!.length);
  });

  it("a path moved, widened and recoloured", async () => {
    let k = 0;
    const before = paths((await scene(layers)).art);
    const r = await edit(
      layers,
      (n) => (n.type === "VECTOR" && k++ === 1 ? ({ ...(move(n, 20, 40) as VectorNode), fill: "#0000ff", transform: { ...move(n, 20, 40).transform, scale: n.transform.scale * 2, scaleY: n.transform.scale } } as SceneNode) : n),
      "path-move",
    );
    expect(r.report.illustratorNote).toBe("");
    const after = paths((await scene(r.bytes)).art);
    const moved = after.map((n, i) => [nodeBox(before[i]), nodeBox(n)]).filter(([a, b]) => Math.abs(a.x0 - b.x0) + Math.abs(a.y0 - b.y0) > 0.01);
    expect(moved.length).toBe(1);
    const [a, b] = moved[0];
    expect((b.x1 - b.x0) / (a.x1 - a.x0)).toBeCloseTo(2, 3);
    expect((b.y1 - b.y0) / (a.y1 - a.y0)).toBeCloseTo(1, 3);
    expect(b.y1 - a.y1).toBeCloseTo(-30, 1);
  });

  it("a text object and a path turned a quarter", async () => {
    const turn = (n: SceneNode): SceneNode => ({ ...n, transform: { ...n.transform, rotation: n.transform.rotation + 90 } }) as SceneNode;
    const size = (b: ReturnType<typeof nodeBox>) => [b.x1 - b.x0, b.y1 - b.y0];
    const t0 = flat((await scene(text)).art).filter((n) => /^Point text/.test(textOf(n)));
    const r = await edit(text, (n) => (isText(n, /^Point text/) ? turn(n) : n), "text-turn");
    expect(r.report.illustratorNote).toBe("");
    const t1 = flat((await scene(r.bytes)).art).filter((n) => /^Point text/.test(textOf(n)));
    expect(t1.length).toBe(1);
    const [w, h] = size(nodeBox(t0[0])), [w1, h1] = size(nodeBox(t1[0]));
    expect(w1).toBeCloseTo(h, 1);
    expect(h1).toBeCloseTo(w, 1);

    let k = 0;
    const before = paths((await scene(layers)).art);
    const p = await edit(layers, (n) => (n.type === "VECTOR" && k++ === 1 ? turn(n) : n), "path-turn");
    expect(p.report.illustratorNote).toBe("");
    const turned = paths((await scene(p.bytes)).art).map((n, i) => [nodeBox(before[i]), nodeBox(n)]).filter(([a, b]) => Math.abs(a.x0 - b.x0) + Math.abs(a.y0 - b.y0) > 0.01);
    expect(turned.length).toBe(1);
    expect(size(turned[0][1])[0]).toBeCloseTo(size(turned[0][0])[1], 2);
    expect(size(turned[0][1])[1]).toBeCloseTo(size(turned[0][0])[0], 2);
  });

  it("text shown as fractions (½ for the typed 1/2) is found too", async () => {
    const r = await edit(text, (n) => (isText(n, /fractions/) ? null : n));
    expect(r.report.illustratorNote).toBe("");
  });

  it("a moved gradient shape goes the old way, with the reason: its gradient would stay behind", async () => {
    let k = 0;
    const r = await edit(read(`${AIF}/omni-ai-gradients.ai`), (n) => (n.type === "VECTOR" && k++ === 0 ? move(n, 30, 0) : n));
    expect(r.report.illustratorDataRemoved).toBe(true);
    expect(r.report.illustratorNote).not.toBe("");
  });

  it("an added object still goes the old way, with the reason", async () => {
    const doc = await openSurgeonDoc(layers);
    const nodes = elevatePage(doc, 0, { prefix: PREFIX, vectors: true }).nodes as SceneNode[];
    const v = nodes.find((n) => n.type === "VECTOR")!;
    const r = await saveSurgical(doc, [{ pageIndex: 0, nodes: [...nodes, { ...move(v, 30, 30), id: "new" } as SceneNode], elevated: true }], { prefix: PREFIX, vectors: true, fallbackFont });
    expect(r.report.illustratorDataRemoved).toBe(true);
    expect(r.report.illustratorNote).not.toBe("");
  });
});
