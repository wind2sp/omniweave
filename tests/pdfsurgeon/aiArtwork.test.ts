// 2027-01-01: an .ai opens as in Illustrator — its artboards at their places (Illustrator 30 writes the array in another
// order), the pictures as Illustrator's native data has them (the PDF part can lack one or have it elsewhere), colours
// as the page shows them, its own fonts (CFF programs too), text boxes side by side kept apart.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, PDFName, PDFRawStream, PDFString, cmyk, type PDFDict } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { newImage, newPage, type ImageNode, type VectorNode } from "../../src/core/types";
import { encodePng } from "../../src/io/formats/png";
import { elevatePage, modelPage, openSurgeonDoc, pictureId, pictureSig, saveSurgical } from "../../src/io/pdfsurgeon";
import { readAiArtboards } from "../../src/io/pdfsurgeon/aiNative";
import { aiPictures } from "../../src/io/pdfsurgeon/aiPictures";
import { aiNativeText } from "../../src/io/pdfsurgeon/aiPrivate";
import { cmykToRgb, rgbToCmyk } from "../../src/io/pdfsurgeon/cmyk";
import { cffSfnt } from "../../src/io/pdfsurgeon/pdfFonts";
import { ART_PROFILE, PROFILES, isArtwork } from "../../src/ui/editModes";
import { opList, openJs } from "./helpers";

const board = (name: string, x0: number, y0: number, x1: number, y1: number, old = false) => {
  const p = (n: number, x: number, y: number) => `%_${x} ${y} /RealPointRelToROrigin\n%_ (PositionPoint${n}) ,\n`;
  const nm = `%_(${name}) /UnicodeString (Name) ,\n`;
  return `%_/Dictionary :\n${old ? nm + p(1, x0, y1) + p(2, x1, y0) : p(2, x1, y0) + "%_1 /Bool (IsArtboardSelected) ,\n" + p(1, x0, y1) + nm}%_1 /Real (PAR) ,\n%_; ,\n`;
};
const raster = (x: number, y: number, w: number, rgb: string) => `%AI5_BeginRaster\n[ ${w / 10} 0 0 ${w / 10} ${x} ${y} ] 0 0 10 10 10 10 8 3 0 0 0 0\n%%BeginData: 300\nXI\n${rgb.repeat(100)}\n%%EndData\n%AI5_EndRaster\n`;

/** Two 200 × 100 pt artboards, one under the other; page 1's picture is 20 pt left of where Illustrator has it, page 2's is missing. */
async function aiFile(opts: { same?: boolean } = {}) {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const png = await doc.embedPng(encodePng(new Uint8Array(400).map((_, i) => (i % 4 === 0 || i % 4 === 3 ? 255 : 0)), 10, 10));
  const native = (ys: [number, number]) => `%!PS-Adobe-3.0\n%%EndComments\n%%BeginSetup\n%_/Array :\n${board("Front", 0, -100, 200, 0)}${board("Back", 0, -220, 200, -120)}%_; (ArtboardArray) ,\n%%EndSetup\n${raster(60, ys[0], 40, "\xff\x00\x00")}${opts.same ? "" : raster(20, ys[1], 50, "\x00\xff\x00")}%%PageTrailer\n`;
  const data = ctx.register(PDFRawStream.of(ctx.obj({}) as PDFDict, Uint8Array.from(native([-30, -150]), (c) => c.charCodeAt(0))));
  const priv = ctx.register(ctx.obj({ AIPrivateData1: data }));
  for (let i = 0; i < 2; i++) {
    const page = doc.addPage([200, 100]);
    page.drawRectangle({ x: 0, y: 0, width: 200, height: 100, color: cmyk(1, 0.887, 0.215, 0.07) });
    if (i === 0) page.drawImage(png, { x: opts.same ? 60 : 40, y: 30, width: 40, height: 40 });
    page.node.set(PDFName.of("PieceInfo"), ctx.obj({ Illustrator: { LastModified: PDFString.of("D:20270101"), Private: priv } }));
  }
  return doc.save({ useObjectStreams: false });
}

describe("artboards of an .ai", () => {
  it("are read in either order of their points, with their names", async () => {
    const doc = await openSurgeonDoc(await aiFile());
    const b = readAiArtboards(doc, 2)!;
    expect(b.map((x) => x.name)).toEqual(["Front", "Back"]);
    expect(b[1].box).toEqual({ x0: 0, y0: -220, x1: 200, y1: -120 });
    expect(readAiArtboards(doc, 3)).toBeNull();
  });
});

describe("pictures of an .ai", () => {
  it("come from Illustrator's data where the PDF part lacks or misplaces them", async () => {
    const pages = new Map(await aiPictures(await aiFile()));
    const [p0, p1] = [pages.get(0)!, pages.get(1)!];
    expect(p0.strip && p1.strip).toBe(true);
    expect(p0.pictures.map((p) => [p.item >= 0, p.pdf])).toEqual([[true, false]]);
    expect(p1.pictures.map((p) => [p.item, p.pdf])).toEqual([[-1, false]]);
    const t = p0.pictures[0].transform;
    expect(t.x).toBeCloseTo(60 * (96 / 72), 2);
    expect(t.scale * 10).toBeCloseTo(40 * (96 / 72), 2);
  });

  it("are objects also when the PDF part has them all at their places", async () => {
    const pages = await aiPictures(await aiFile({ same: true }));
    expect(pages.map(([i, p]) => [i, p.strip, p.pictures.map((x) => x.pdf)])).toEqual([[0, true, [true]]]);
  });

  it("are written where Illustrator has them once the file changes, and never for an untouched file", async () => {
    const bytes = await aiFile();
    const doc = await openSurgeonDoc(bytes);
    const found = new Map(await aiPictures(bytes));
    const png = new Map<string, Uint8Array>();
    const opts = { prefix: "a", vectors: "auto" as const, imageBytes: (id: string) => ({ bytes: png.get(id)!, mime: "image/png" }) };
    const inputs = [0, 1].map((i) => {
      const el = elevatePage(doc, i, { ...opts, picturesOut: true });
      // the fill behind the picture is an object too, in the colour the page shows
      expect((el.nodes[0] as VectorNode).fill).toBe("#11357f");
      const refs: Record<string, { sig: string; pdf: boolean }> = {};
      const nodes = found.get(i)!.pictures.map((p, k) => {
        const n: ImageNode = { ...newImage(`as${i}${k}`, p.w, p.h), id: pictureId("a", i, p.item, k), transform: p.transform, ...(p.crop ? { crop: { x: p.crop.x0, y: p.crop.y0, w: p.crop.x1 - p.crop.x0, h: p.crop.y1 - p.crop.y0 } } : {}) };
        png.set(n.assetId, p.png);
        refs[n.id] = { sig: pictureSig(n), pdf: p.pdf };
        return n;
      });
      return { pageIndex: i, nodes: [...el.nodes, ...nodes], elevated: true, rules: 3, pictures: { refs, out: true } };
    });
    expect((await saveSurgical(doc, inputs, opts)).bytes).toBe(bytes);
    const edited = structuredClone(inputs);
    (edited[1].nodes[0] as VectorNode).fill = "#aa2211";
    const r = await saveSurgical(doc, edited, opts);
    expect(r.report.skipped).toEqual([]);
    const at = async (i: number) => (await openSurgeonDoc(r.bytes).then((d) => modelPage(d, i, { prefix: "a", vectors: false }))).analysis.items.flatMap((x) => (x.kind === "image" ? [x.base.map((v) => Math.round(v * 0.75))] : []));
    expect((await at(0)).map((m) => [m[4], m[0]])).toEqual([[60, 40]]);
    expect((await at(1)).map((m) => [m[4], m[0]])).toEqual([[20, 50]]);
    const js = await openJs(r.bytes);
    expect((await opList(js, 1)).filter((o) => /^paintImageX/.test(o)).length).toBe(1);
    // moved: written at its new place; deleted: gone
    const moved = structuredClone(inputs);
    (moved[0].nodes.at(-1) as ImageNode).transform.x += 40;
    moved[1].nodes.pop();
    const m = await saveSurgical(doc, moved, opts);
    const d = await openSurgeonDoc(m.bytes);
    const pics = (i: number) => modelPage(d, i, { prefix: "a", vectors: false }).analysis.items.flatMap((x) => (x.kind === "image" ? [Math.round(x.base[4] * 0.75)] : []));
    expect([pics(0), pics(1)]).toEqual([[90], []]);
    // … and in Illustrator's data, which stays
    expect(m.report.illustratorNote).toBe("");
    const rasters = async (b: Uint8Array) => [...aiNativeText(await openSurgeonDoc(b))!.matchAll(/%AI5_BeginRaster\n\[ (.*?) \]/g)].map((x) => x[1].split(" ").map(Number));
    const kept = await rasters(m.bytes);
    expect(kept.length).toBe(1);
    [4, 0, 0, 4, 90, -30].forEach((v, i) => expect(kept[0][i]).toBeCloseTo(v, 3));
    // turned a quarter
    const turned = structuredClone(inputs);
    (turned[0].nodes.at(-1) as ImageNode).transform.rotation += 90;
    const q = await saveSurgical(doc, turned, opts);
    expect(q.report.illustratorNote).toBe("");
    const rq = (await rasters(q.bytes))[0];
    [0, -4, 4, 0].forEach((v, i) => expect(Math.abs((rq[i] ?? NaN) - v)).toBeLessThan(0.01));
    // dropped on the other artboard, twice as large
    const other = structuredClone(inputs);
    const pic = other[0].nodes.pop() as ImageNode;
    other[1].nodes.push({ ...pic, transform: { ...pic.transform, x: 40, y: 20 }, width: pic.width * 2, height: pic.height * 2 });
    const o = await saveSurgical(doc, other, opts);
    expect(o.report.illustratorNote).toBe("");
    const r0 = (await rasters(o.bytes))[0];
    [8, 0, 0, 8, 30, -135].forEach((v, i) => expect(r0[i]).toBeCloseTo(v, 2));
  });
});

describe("CMYK colours", () => {
  it("are shown as the page shows them and go back to inks that show the same", () => {
    expect(cmykToRgb(0, 0, 0, 1)).toEqual([0, 0, 0]);
    expect(cmykToRgb(0, 0, 0, 0)).toEqual([1, 1, 1]);
    for (const ink of [[0.2, 0.5, 0.7, 0.1], [1, 0.887, 0.215, 0.07], [0, 0, 0, 0.5], [0.1, 0.1, 0.6, 0]] as const) {
      const rgb = cmykToRgb(...ink);
      const back = cmykToRgb(...rgbToCmyk(rgb));
      back.forEach((v, i) => expect(Math.abs(v - rgb[i])).toBeLessThan(1.5 / 255));
    }
    // a colour ink cannot show: the nearest, within range
    expect(rgbToCmyk([0, 0, 1]).every((v) => v >= 0 && v <= 1)).toBe(true);
    expect(rgbToCmyk([0.5, 0.5, 0.5]).slice(0, 3)).toEqual([0, 0, 0]);
  });
});

// (needs the private sample files: skipped where the source tree has none, as the public one)
const AI_SAMPLES = join(__dirname, "../../qa/interop/adobe-made");

describe("the fonts of an .ai", () => {
  it.skipIf(!existsSync(AI_SAMPLES))("CFF programs become fonts a browser can load, each character at the PDF's glyph", async () => {
    let n = 0;
    for (const f of ["ai_text_only.ai", "ai_layers.ai"]) {
      const doc = await openSurgeonDoc(new Uint8Array(readFileSync(join(AI_SAMPLES, f))));
      const m = modelPage(doc, 0, { prefix: "t", vectors: false });
      for (const font of new Set(m.analysis.items.flatMap((x) => (x.kind === "text" && x.font.program?.cff ? [x.font] : [])))) {
        const map = font.program!.uniToGid();
        const sfnt = cffSfnt(font.program!, map, "omw-pdf-test")!;
        const k: any = (fontkit as any).create(sfnt);
        for (const tag of ["CFF ", "cmap", "hmtx", "name", "OS/2"]) expect(k.directory.tables[tag]).toBeTruthy();
        for (const [cp, gid] of map) expect(k.glyphForCodePoint(cp).id).toBe(gid);
        n++;
      }
    }
    expect(n).toBeGreaterThan(0);
  });
});

describe("the screen of an opened .ai", () => {
  it("is Illustrator's: artboards, no masters, slide show or animations", () => {
    const p = newPage("PDF", 340.157, 188.976, "Front");
    p.source = { format: "ai", name: "card.ai" };
    const added = newPage("DESIGN", 340.157, 188.976, "New");
    const other = newPage("DESIGN", 100, 100, "x");
    expect(isArtwork("AUTO" as never, { pages: [p, added] }, p.id)).toBe(true);
    expect(isArtwork("DESIGN", { pages: [p, added] }, added.id)).toBe(true);
    // a new artboard is one too; a slide looked at in the design mode stays a slide
    expect(isArtwork("DESIGN", { pages: [other] }, other.id)).toBe(true);
    const slide = newPage("SLIDE", 960, 540, "s");
    expect(isArtwork("DESIGN", { pages: [slide] }, slide.id)).toBe(false);
    expect([ART_PROFILE.masters, ART_PROFILE.slideshow, ART_PROFILE.animations]).toEqual([false, false, false]);
    expect(ART_PROFILE.keys).toBe(PROFILES.DESIGN.keys);
  });
});
