// Illustrator names no character (U+FFFD in ToUnicode) for glyphs reached by an OpenType feature — small caps, old-style
// figures, swashes. Each must stay a glyph of its own: on screen, in the saved PDF and in Illustrator's own data.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import fontkit from "@pdf-lib/fontkit";
import { PDFDict, PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
import { describe, expect, it } from "vitest";
import type { SceneNode, TextNode } from "../../src/core/types";
import { elevatePage, openSurgeonDoc, saveSurgical } from "../../src/io/pdfsurgeon";
import { GLYPH_CHAR, loadFont } from "../../src/io/pdfsurgeon/fonts";

const read = (p: string) => new Uint8Array(readFileSync(p));
const PRETENDARD = join(__dirname, "../../assets/fonts/Pretendard-Regular.ttf");
const opts = { prefix: "q", vectors: true };
const textOf = (n: SceneNode) => (n as TextNode).paragraphs.map((p) => p.runs.map((r) => r.text).join("")).join("\n");
const save = async (src: Uint8Array, f: (n: SceneNode) => SceneNode) => {
  const doc = await openSurgeonDoc(src);
  const nodes = elevatePage(doc, 0, opts).nodes as SceneNode[];
  return saveSurgical(doc, [{ pageIndex: 0, nodes: nodes.map(f), elevated: true }], { ...opts, fallbackFont: async () => read(PRETENDARD) });
};
const append = (n: SceneNode): SceneNode => {
  const c = structuredClone(n) as TextNode;
  c.paragraphs[0].runs[c.paragraphs[0].runs.length - 1].text += "D";
  return c;
};

/** "ABCD" in an embedded font whose ToUnicode says U+FFFD for B and C. */
async function unnamed() {
  const d = await PDFDocument.create();
  d.registerFontkit(fontkit);
  const font = await d.embedFont(read(PRETENDARD));
  d.addPage([300, 100]).drawText("ABCD", { x: 20, y: 40, size: 24, font });
  const doc = await PDFDocument.load(await d.save());
  const codes = [..."ABCD"].map((c) => font.encodeText(c).toString().replace(/[<>]/g, ""));
  const uni = ["0041", "FFFD", "FFFD", "0044"];
  const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n1 begincodespacerange\n<0000><ffff>\nendcodespacerange\n4 beginbfchar\n${codes.map((c, i) => `<${c}> <${uni[i]}>`).join("\n")}\nendbfchar\nendcmap\nend\nend`;
  for (const [, o] of doc.context.enumerateIndirectObjects())
    if (o instanceof PDFDict && o.get(PDFName.of("Subtype")) === PDFName.of("Type0")) o.set(PDFName.of("ToUnicode"), doc.context.register(PDFRawStream.of(doc.context.obj({}) as PDFDict, new TextEncoder().encode(cmap))));
  return doc.save();
}

describe("glyphs without a character", () => {
  it("each has its own character, drawn by the embedded program and written back as the same glyph", async () => {
    const src = await unnamed();
    const doc = await openSurgeonDoc(src);
    const n = (elevatePage(doc, 0, opts).nodes as SceneNode[]).find((x) => x.type === "TEXT")!;
    const t = textOf(n);
    expect(t).toMatch(/^A[\ue400-\uefff]{2}D$/);
    expect(t[1]).not.toBe(t[2]);
    const ref = doc.ctx.enumerateIndirectObjects().find(([, o]) => o instanceof PDFDict && o.get(PDFName.of("Subtype")) === PDFName.of("Type0"))![0];
    const font = loadFont(doc, ref, "f")!;
    const map = font.program!.uniToGid();
    expect(new Set([...t].map((c) => map.get(c.codePointAt(0)!))).size).toBe(4);
    const r = await save(src, (x) => (x.type === "TEXT" ? append(x) : x));
    expect(r.report.fallbackChars).toEqual([]);
    const back = (elevatePage(await openSurgeonDoc(r.bytes), 0, opts).nodes as SceneNode[]).filter((x) => x.type === "TEXT").map(textOf);
    expect(back).toContain(t + "D");
  });
});

const AI = join(__dirname, "../../qa/interop/adobe-made/ai-fidelity/omni-ai-text.ai");
describe.skipIf(!existsSync(AI))("small caps, old-style figures and swashes of an .ai", () => {
  it("no � is left, and moving or rewording the line keeps Illustrator's data", async () => {
    const src = read(AI);
    const nodes = elevatePage(await openSurgeonDoc(src), 0, opts).nodes as SceneNode[];
    const texts = nodes.filter((n) => n.type === "TEXT");
    expect(texts.map(textOf).join("")).not.toContain("\ufffd");
    const own = texts.filter((n) => GLYPH_CHAR.test(textOf(n)));
    expect(own.length).toBe(3);
    for (const n of own) {
      const moved = await save(src, (x) => (x.id === n.id ? ({ ...x, transform: { ...x.transform, x: x.transform.x + 30 } } as SceneNode) : x));
      expect(moved.report.illustratorDataUpdated).toBe(true);
      const worded = await save(src, (x) => (x.id === n.id ? append(x) : x));
      expect(worded.report.illustratorDataUpdated).toBe(true);
    }
    // such a glyph pasted into another line has no character to write into the data: said, not written as a wrong one
    const pasted = await save(src, (x) => {
      if (x.id !== own[1].id) return x;
      const c = structuredClone(x) as TextNode;
      c.paragraphs[0].runs[0].text += textOf(own[0])[1];
      return c;
    });
    expect(pasted.report.illustratorDataUpdated).toBe(false);
  }, 60000);
});
