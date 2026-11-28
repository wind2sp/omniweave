// 쪽 정리 on the phone (ui/mobile/pdfPages.tsx): the new PDF holds the source pages in the planned order, turned by
// the planned degrees, with blank pages where asked — pages copied whole (their text stays).
import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import { organizePdf } from "../src/ui/mobile/pdfPages";

async function sample(n: number) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < n; i++) {
    const p = doc.addPage(i === 1 ? [842, 595] : [595, 842]);
    p.drawText(`page ${i + 1}`, { x: 50, y: 500, size: 24, font });
    if (i === 2) p.setRotation(degrees(90));
  }
  return doc.save();
}

describe("phone page organizer", () => {
  it("reorders, turns, drops and adds pages", async () => {
    const src = await sample(4);
    const out = await PDFDocument.load(
      await organizePdf(src, [
        { src: 3, rot: 0 },
        { src: 0, rot: 90 },
        { src: null, rot: 0, size: [300, 400] },
        { src: 2, rot: 270 },
      ]),
    );
    expect(out.getPageCount()).toBe(4);
    const pages = out.getPages();
    expect(pages[0].getSize()).toEqual({ width: 595, height: 842 });
    expect(pages[1].getRotation().angle).toBe(90);
    expect(pages[2].getSize()).toEqual({ width: 300, height: 400 });
    // a page already turned 90° turned 270° more is upright again
    expect(pages[3].getRotation().angle).toBe(0);
  });

  it("takes some pages out as their own PDF", async () => {
    const out = await PDFDocument.load(await organizePdf(await sample(4), [{ src: 1, rot: 0 }]));
    expect(out.getPageCount()).toBe(1);
    expect(out.getPage(0).getSize()).toEqual({ width: 842, height: 595 });
  });
});
