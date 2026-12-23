import { describe, expect, it } from "vitest";
import { imageDpi } from "../src/io/formats/sniff";
import { placedSize } from "../src/ui/actions";

const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const png = (phys?: number[]) =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, ...u32(13), 0x49, 0x48, 0x44, 0x52, ...u32(600), ...u32(300), 8, 6, 0, 0, 0, ...u32(0),
    ...(phys ? [...u32(9), 0x70, 0x48, 0x59, 0x73, ...phys, ...u32(0)] : []), ...u32(0), 0x49, 0x44, 0x41, 0x54, ...u32(0)]);
const jpg = (unit: number, d: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, unit, d >> 8, d & 255, d >> 8, d & 255, 0, 0]);

describe("imageDpi", () => {
  it("reads PNG pHYs and JFIF density", () => {
    expect(imageDpi(png([...u32(11811), ...u32(11811), 1]))).toEqual({ x: 300, y: 300 });
    expect(imageDpi(jpg(1, 300))).toEqual({ x: 300, y: 300 });
    expect(imageDpi(jpg(2, 118))!.x).toBeCloseTo(299.7, 1);
  });
  it("JPEG: the JFIF segment after others (Illustrator), or EXIF alone", () => {
    const xmp = [0xff, 0xe1, 0, 8, 0x68, 0x74, 0x74, 0x70, 0x3a, 0];
    expect(imageDpi(new Uint8Array([0xff, 0xd8, ...xmp, ...jpg(1, 300).slice(2)]))).toEqual({ x: 300, y: 300 });
    const tiff = [0x4d, 0x4d, 0, 42, ...u32(8), 0, 3, 1, 0x1a, 0, 5, ...u32(1), ...u32(50), 1, 0x1b, 0, 5, ...u32(1), ...u32(50), 1, 0x28, 0, 3, ...u32(1), 0, 2, 0, 0, ...u32(0), ...u32(200), ...u32(1)];
    const len = tiff.length + 8;
    expect(imageDpi(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, len, 0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff, 0xff, 0xda, 0, 2]))).toEqual({ x: 200, y: 200 });
  });
  it("none stated, an aspect ratio only, or nonsense: null", () => {
    expect(imageDpi(png())).toBeNull();
    expect(imageDpi(png([...u32(1), ...u32(1), 0]))).toBeNull();
    expect(imageDpi(jpg(0, 1))).toBeNull();
    expect(imageDpi(jpg(1, 1))).toBeNull();
  });
});

describe("placedSize", () => {
  const pdf = { width: 793.7, height: 1122.5, nodes: [], source: { format: "pdf", name: "a.pdf" } };
  it("a PDF page: the printed size at the stated resolution, 72 dpi when none", () => {
    expect(placedSize(pdf, { width: 600, height: 300 }, { x: 300, y: 300 })).toEqual({ width: 192, height: 96 });
    expect(placedSize(pdf, { width: 300, height: 150 }, null)).toEqual({ width: 400, height: 200 });
  });
  it("a scan of the whole sheet covers the page; a larger one is fitted to it", () => {
    expect(placedSize(pdf, { width: 2480, height: 3508 }, { x: 300, y: 300 }).width).toBeCloseTo(793.6, 0);
    const big = placedSize(pdf, { width: 5000, height: 5000 }, null);
    expect(big.width).toBeCloseTo(793.7, 3);
    expect(big.height).toBeCloseTo(793.7, 3);
  });
  it("other pages stay as they were", () => {
    expect(placedSize({ ...pdf, width: 1000, height: 1000, source: undefined }, { width: 2000, height: 1000 }, { x: 300, y: 300 })).toEqual({ width: 800, height: 400 });
  });
});
