// Text edited in a PDF / .ai whose font lacks the letters typed: a script is written in one font, bold stays bold, and
// the font itself is used when this PC has it (src/io/pdfsurgeon/write.ts standIn, byScript).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SceneNode, TextNode } from "../../src/core/types";
import { elevatePage, openSurgeonDoc, saveSurgical } from "../../src/io/pdfsurgeon";
import { fallbackFont, openJs, pageText, ROOT } from "./helpers";

const FILE = join(ROOT, "qa/interop/adobe-made/ai-fidelity/omni-ai-text.ai");
const boldFallbackFont = async () => new Uint8Array(readFileSync(join(ROOT, "assets/fonts/Pretendard-Bold.ttf")));
const text = (n: TextNode) => n.paragraphs.map((p) => p.runs.map((r) => r.text).join("")).join("\n");

async function edit(opts: object, bold: boolean, to: string) {
  const doc = await openSurgeonDoc(new Uint8Array(readFileSync(FILE)));
  const el = await elevatePage(doc, 0, { prefix: "ps_standin", vectors: true });
  const line = el.nodes.find((n): n is TextNode => n.type === "TEXT" && n.paragraphs[0].runs.length === 1 && !!n.paragraphs[0].runs[0].bold === bold && /[A-Za-z]{3}/.test(text(n)))!;
  const nodes = el.nodes.map((n) => (n !== line ? n : { ...line, paragraphs: [{ ...line.paragraphs[0], runs: [{ ...line.paragraphs[0].runs[0], text: to }] }] })) as SceneNode[];
  const r = await saveSurgical(doc, [{ pageIndex: 0, nodes, elevated: true }], { prefix: "ps_standin", vectors: true, fallbackFont, ...opts });
  const back = await elevatePage(await openSurgeonDoc(r.bytes), 0, { prefix: "ps_standin", vectors: true });
  return { ...r, line: back.nodes.find((n): n is TextNode => n.type === "TEXT" && text(n).includes(to)), src: new TextDecoder("latin1").decode(r.bytes) };
}

describe("letters the file's font lacks", () => {
  it("writes the whole word in one font", async () => {
    const r = await edit({}, false, "Wq7ŽKQ");
    expect(r.line).toBeTruthy();
    expect(r.line!.paragraphs[0].runs).toHaveLength(1);
    expect((await pageText(await openJs(r.bytes), 0)).some((x) => x.str.includes("Wq7ŽKQ"))).toBe(true);
  });
  it("uses the font itself when it is installed, under its own name", async () => {
    const asked: string[] = [];
    const r = await edit({ installedFont: async (n: string) => (asked.push(n), boldFallbackFont()) }, false, "Wq7ŽKQ");
    expect(asked).toHaveLength(1);
    expect(r.report.fallbackChars).toEqual([]);
    expect(r.line!.paragraphs[0].runs.map((x) => x.bold)).toEqual([true]); // (the bold face stands for it here)
  });
  it("an installed font that cannot be read falls back", async () => {
    const r = await edit({ installedFont: async () => new Uint8Array([1, 2, 3]) }, false, "Wq7ŽKQ");
    expect(r.report.fallbackChars.length).toBeGreaterThan(0);
    expect(r.line).toBeTruthy();
  });
});

describe("bold text", () => {
  it("added bold text comes back bold", async () => {
    const doc = await openSurgeonDoc(new Uint8Array(readFileSync(FILE)));
    const el = await elevatePage(doc, 0, { prefix: "ps_standin", vectors: true });
    const src = el.nodes.find((n): n is TextNode => n.type === "TEXT")!;
    const n = { ...src, id: "added1", paragraphs: [{ ...src.paragraphs[0], runs: [{ ...src.paragraphs[0].runs[0], text: "굵은글", bold: true }] }] } as TextNode;
    const r = await saveSurgical(doc, [{ pageIndex: 0, nodes: [...el.nodes, n], elevated: true }], { prefix: "ps_standin", vectors: true, fallbackFont, boldFallbackFont });
    const back = await elevatePage(await openSurgeonDoc(r.bytes), 0, { prefix: "ps_standin", vectors: true });
    const got = back.nodes.find((x): x is TextNode => x.type === "TEXT" && text(x).includes("굵은글"))!;
    expect(got.paragraphs[0].runs.every((x) => x.bold)).toBe(true);
    // edited again, in the installed font (one whose name does not say it is bold): still marked bold
    const again = back.nodes.map((x) => (x !== got ? x : { ...got, paragraphs: [{ ...got.paragraphs[0], runs: [{ ...got.paragraphs[0].runs[0], text: "새이름" }] }] })) as SceneNode[];
    const r2 = await saveSurgical(await openSurgeonDoc(r.bytes), [{ pageIndex: 0, nodes: again, elevated: true }], { prefix: "ps_standin", vectors: true, fallbackFont, installedFont: fallbackFont });
    expect(r2.report.fallbackChars).toEqual([]);
    const last = (await elevatePage(await openSurgeonDoc(r2.bytes), 0, { prefix: "ps_standin", vectors: true })).nodes.find((x): x is TextNode => x.type === "TEXT" && text(x).includes("새이름"))!;
    expect(last.paragraphs[0].runs.map((x) => x.bold)).toEqual([true]);
  });
});
