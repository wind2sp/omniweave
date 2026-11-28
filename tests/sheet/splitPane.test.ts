// 창 나누기 lands on a row boundary in Excel (src/io/sheet/excelScreen.ts): the split's ySplit is written in the rows of
// an Excel on the screen's scale. Measured in Excel 16 (hidden instance, 2026-11-26): a 4-row split Excel made at
// 125 % is ySplit="1740" (4 × 17.4 pt + the 17.4 pt heading row); our file with 16.5 pt rows (ySplit 1650) opened there
// at Window.SplitRow 3.7586 — the "3.76 rows"; ySplit 1740 → SplitRow 4.
import { DOMParser } from "@xmldom/xmldom";
import { strFromU8, unzipSync, zipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import { tableToSheet } from "../../src/io/sheet/pages";
import { writeFreshXlsx } from "../../src/io/sheet/book";
import { readXlsx } from "../../src/io/sheet/read";
import { excelDefaultRowPx, excelSplitYTwips, screenDpi } from "../../src/io/sheet/excelScreen";
import { splitPaneXml } from "../../src/io/sheet/writeParts";

const newSheet = () => tableToSheet("Data", Array.from({ length: 30 }, (_, i) => [{ text: `r${i + 1}` }]), [64]);
const ySplitOf = (xml: string) => Number(/ySplit="(\d+)"/.exec(xml)?.[1]);

beforeAll(() => {
  (globalThis as { DOMParser?: unknown }).DOMParser ??= DOMParser;
});

describe("창 나누기 on Excel's rows", () => {
  it("Excel's default row of 맑은 고딕 11: 22 px at 96 dpi, 29 px at 120 dpi", () => {
    expect(excelDefaultRowPx("맑은 고딕", 11, 96)).toBe(22);
    expect(excelDefaultRowPx("맑은 고딕", 11, 120)).toBe(29);
    expect(excelDefaultRowPx("Calibri", 11, 120)).toBe(24);
  });

  it("a new sheet split after 4 rows: Excel's own ySplit at 125 % (1740) and at 100 % (1650)", () => {
    const sh = newSheet();
    sh.split = { rows: 4, cols: 0, top: 0, left: 0, row: 4, col: 0 };
    expect(ySplitOf(splitPaneXml("", sh, 120))).toBe(1740);
    expect(ySplitOf(splitPaneXml("", sh, 96))).toBe(1650);
    // what Excel at 120 dpi does with it: (ySplit in px − the heading row) ÷ its row = whole rows
    for (const dpi of [96, 120]) {
      const head = excelDefaultRowPx("맑은 고딕", 11, dpi)!;
      const px = Math.round((excelSplitYTwips(sh, 0, 4, dpi) / 20) * (dpi / 72));
      expect((px - head) / head).toBe(4);
    }
  });

  it("set row heights count as Excel shows them (16.5 pt at 120 dpi: 27 px); hidden rows not at all", () => {
    const sh = newSheet();
    sh.rowH[1] = 40; // 30 pt → 50 px at 120 dpi
    sh.hiddenRows = [2];
    // heading 29 + 29 + 50 + 0 + 29 = 137 px = 82.2 pt
    expect(excelSplitYTwips(sh, 0, 4, 120)).toBe(Math.round((137 * 72 * 20) / 120));
    sh.defRowCustom = true; // the sheet's own 16.5 pt default: 27 px rows, the heading stays the font's 29
    expect(excelSplitYTwips(sh, 0, 4, 120)).toBe(Math.round(((29 + 27 + 50 + 0 + 27) * 72 * 20) / 120));
  });

  it("written and read back as the same rows; the screen's scale without a window is 100 %", () => {
    expect(screenDpi()).toBe(96);
    const sh = newSheet();
    sh.split = { rows: 4, cols: 2, top: 0, left: 0, row: 4, col: 2 };
    const x = strFromU8(unzipSync(writeFreshXlsx([sh]))["xl/worksheets/sheet1.xml"]);
    expect(x).toMatch(/<pane xSplit="\d+" ySplit="1650" topLeftCell="C5" activePane="bottomRight" state="split"\/>/);
    expect(readXlsx(writeFreshXlsx([sh]), "en", "b").sheets[0].split).toMatchObject({ rows: 4, cols: 2 });
    // a file Excel wrote at 125 % (17.4 pt rows, ySplit 1740) reads as 4 rows
    const ex = x.replace('ySplit="1650"', 'ySplit="1740"').replace(/<sheetFormatPr defaultRowHeight="[^"]*"/, '<sheetFormatPr defaultRowHeight="17.399999999999999"');
    const zip = unzipSync(writeFreshXlsx([sh]));
    zip["xl/worksheets/sheet1.xml"] = new TextEncoder().encode(ex);
    expect(readXlsx(zipSync(zip), "en", "b").sheets[0].split).toMatchObject({ rows: 4 });
  });
});
