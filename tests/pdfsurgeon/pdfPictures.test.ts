// 2027-01-02: the pictures of an .ai / PDF page as objects from the PDF part alone (the phone editor), what a save
// leaves for the next opening, and the preview in the XMP packet taken out without reading its padding again and again.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PDFDocument, PDFName, PDFRawStream, type PDFDict } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { newImage, type ImageNode } from "../../src/core/types";
import { encodePng } from "../../src/io/formats/png";
import { elevatePage, openSurgeonDoc, pdfPictures, pictureId, pictureSig, saveSurgical, type SurgeonDoc } from "../../src/io/pdfsurgeon";
import { withoutThumbnails } from "../../src/io/pdfsurgeon/ai";

const opts = { prefix: "a", vectors: "auto" as const };
const solid = (w: number, h: number, px: (x: number, y: number) => [number, number, number, number]) => {
  const d = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set(px(x, y), (y * w + x) * 4);
  return encodePng(d, w, h);
};
/** a 200 × 100 pt page with the given content; /P is the picture */
async function page(content: string, png = solid(10, 10, () => [255, 0, 0, 255])) {
  const doc = await PDFDocument.create();
  const im = await doc.embedPng(png);
  await im.embed();
  const p = doc.addPage([200, 100]);
  p.node.setXObject(PDFName.of("P"), im.ref);
  p.node.set(PDFName.of("Contents"), doc.context.register(PDFRawStream.of(doc.context.obj({}) as PDFDict, new TextEncoder().encode(content))));
  return openSurgeonDoc(await doc.save({ useObjectStreams: false }));
}
const AT = "q 40 0 0 40 60 30 cm /P Do Q\n";
const asNode = (i: number, p: ReturnType<typeof pdfPictures>[number]): ImageNode => ({
  ...newImage("as", p.w, p.h), id: pictureId("a", i, p.item), transform: p.transform,
  ...(p.crop ? { crop: { x: p.crop.x0, y: p.crop.y0, w: p.crop.x1 - p.crop.x0, h: p.crop.y1 - p.crop.y0 } } : {}),
});
/** saves the page with one of its pictures moved by 20 px */
const moved = (doc: SurgeonDoc, i: number, w = 0) => {
  const ps = pdfPictures(doc, i, opts), out = ps.map((p) => p.item), nodes = ps.map((p) => asNode(i, p));
  const refs = Object.fromEntries(ps.map((p, k) => [nodes[k].id, { sig: pictureSig(nodes[k]), pdf: true, ...(p.whole ? { whole: p.whole } : {}) }]));
  const el = elevatePage(doc, i, { ...opts, picturesOut: out });
  nodes[w] = { ...nodes[w], transform: { ...nodes[w].transform, x: nodes[w].transform.x + 20 } };
  return saveSurgical(doc, [{ pageIndex: i, nodes: [...el.nodes, ...nodes], elevated: true, rules: 3, pictures: { refs, out } }], { ...opts, imageBytes: () => ({ bytes: ps[w].bytes, mime: ps[w].mime }) });
};

describe("pictures read from the PDF part", () => {
  it("are objects at their places, cut by an upright frame", async () => {
    const [p] = pdfPictures(await page(AT), 0, opts);
    expect([p.w, p.h, p.crop]).toEqual([10, 10, undefined]);
    expect(p.transform.x).toBeCloseTo(80, 2);
    expect(p.transform.y).toBeCloseTo(40, 2);
    expect(p.transform.scale * 10).toBeCloseTo(40 * (96 / 72), 2);
    const [c] = pdfPictures(await page(`q 60 30 20 40 re W n ${AT} Q`), 0, opts);
    expect([c.crop!.x0, c.crop!.x1].map(Math.round)).toEqual([0, 5]);
  });

  it("stay in the background under another shape of frame, without keeping the others there", async () => {
    const ps = pdfPictures(await page(`q 60 30 m 100 30 l 80 70 l h W n ${AT} Q q 20 0 0 20 150 10 cm /P Do Q`), 0, opts);
    expect(ps.map((p) => Math.round(p.transform.x))).toEqual([200]);
  });

  it("stay there when something that is no object is painted over them", async () => {
    const over = "q 0.5 0 0 0.5 0 0 cm 10 0 0 10 130 70 cm /P Do Q"; // (a picture over a picture: both are objects)
    expect(pdfPictures(await page(AT + over), 0, opts).length).toBe(2);
    expect(pdfPictures(await page(`${AT} q 60 30 m 100 30 l 80 70 l h W n ${AT} Q`), 0, opts).length).toBe(0);
  });

  it("are read without large empty margins, and saved at the new place", async () => {
    const big = solid(2200, 2000, (x, y) => (x >= 1000 && x < 1100 && y >= 500 && y < 550 ? [0, 0, 255, 255] : [0, 0, 0, 0]));
    const doc = await page("q 88 0 0 80 20 10 cm /P Do Q", big);
    const [p] = pdfPictures(doc, 0, opts);
    expect(p.w).toBeLessThan(200);
    expect(p.h).toBeLessThan(200);
    expect(p.whole!.startsWith("2200|2000|")).toBe(true);
    const r = await moved(doc, 0);
    const [q] = pdfPictures(await openSurgeonDoc(r.bytes), 0, opts);
    expect(q.transform.x - p.transform.x).toBeCloseTo(20, 1);
    expect(q.transform.y).toBeCloseTo(p.transform.y, 1);
  });

  // (the sample is in the private repository only)
  it.skipIf(!existsSync(join(__dirname, "../../qa/interop/adobe-made/ai-fidelity/omni-ai-images.ai")))("moved in Illustrator's file: its own data is kept and changed too", async () => {
    const doc = await openSurgeonDoc(new Uint8Array(readFileSync(join(__dirname, "../../qa/interop/adobe-made/ai-fidelity/omni-ai-images.ai"))));
    const was = pdfPictures(doc, 0, opts);
    for (const k of [1, 2]) {
      const r = await moved(doc, 0, k);
      expect([r.report.illustratorReason ?? "", r.report.illustratorDataUpdated, r.report.illustratorDataRemoved]).toEqual(["", true, false]);
      const now = pdfPictures(await openSurgeonDoc(r.bytes), 0, opts);
      expect(now.map((p, j) => Math.round(p.transform.x - was[j].transform.x))).toEqual([0, 1, 2].map((j) => (j === k ? 20 : 0)));
    }
    // (a linked picture: Illustrator's data only names its file, so that data goes and the person is told)
    expect((await moved(doc, 0, 0)).report.illustratorDataRemoved).toBe(true);
  }, 30000);
});

describe("the preview in an XMP packet", () => {
  const pad = (" ".repeat(100) + "\n").repeat(4000);
  it("is taken out with the blank space before it", () => {
    const x = (t: string) => `<a>1</a>\n   ${t}\n<b/>`;
    expect(withoutThumbnails(x("<xmp:Thumbnails><i>AA</i></xmp:Thumbnails>"))).toBe("<a>1</a>\n<b/>");
    expect(withoutThumbnails(x("<xmp:Thumbnails />"))).toBe("<a>1</a>\n<b/>");
    expect(withoutThumbnails(x("<xmp:Thumbnails/> <xmp:Thumbnails>1</xmp:Thumbnails>"))).toBe("<a>1</a>\n<b/>");
    for (const same of ["<xmp:ThumbnailsX>1</xmp:ThumbnailsX>", "<xmp:Thumbnails>open", ""]) expect(withoutThumbnails(x(same))).toBe(x(same));
  });
  it("costs no more for a packet with long padding", () => {
    const t = performance.now();
    expect(withoutThumbnails(`<a/>${pad}<xmp:Thumbnails>1</xmp:Thumbnails>${pad}`)).toBe(`<a/>${pad}`);
    expect(performance.now() - t).toBeLessThan(1000);
  });
});
