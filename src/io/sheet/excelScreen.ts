// Excel's own screen rows, for what a file says in screen units: the 창 나누기 position (<pane state="split">
// ySplit, twips from the sheet's top including the column headings). Excel writes it from the rows it shows and reads
// it back against the rows it shows — and those depend on the Windows display scale: 맑은 고딕 11's default row is
// 22 px (16.5 pt) at 96 dpi but 29 px (17.4 pt) at 120 dpi (125 %), so a split written from 16.5 pt rows opens in an
// Excel at 125 % at 3.76 rows instead of 4 (measured 2026-11-26: Window.SplitRow 3.7586). The split is therefore
// written in the rows of an Excel on this screen, as Excel itself does.
// Measured: 96 dpi = io/sheet/printFont.ts screenRowPx; 120 dpi = Excel 16's StandardHeight of each font and size
// (qa/interop/excel-made/omni-xlsx-print-fonts.truth.json); other scales in proportion to the nearest measured one.

import type { SheetData } from "../../core/sheetTypes";
import { screenRowPx } from "./printFont";

/** Excel's default row at 120 dpi (device px) by font and size: 8, 9, 10, 11, 12, 14, 16, 20 pt. */
const SIZES = [8, 9, 10, 11, 12, 14, 16, 20];
const ROW120: [string[], number[]][] = [
  [["arial", "cambria", "tahoma"], [17, 19, 22, 23, 25, 29, 34, 41]],
  [["calibri"], [17, 20, 23, 24, 26, 30, 35, 43]],
  [["consolas"], [17, 20, 22, 24, 26, 30, 35, 42]],
  [["georgia"], [17, 19, 22, 23, 26, 30, 34, 41]],
  [["times new roman"], [17, 20, 22, 23, 26, 30, 35, 42]],
  [["verdana"], [17, 19, 21, 23, 27, 29, 33, 41]],
  [["segoe ui"], [19, 22, 25, 28, 32, 34, 41, 49]],
  [["맑은 고딕", "malgun gothic"], [18, 22, 26, 29, 32, 35, 42, 50]], // i18n: keep — font names
  [["바탕", "batang", "굴림", "gulim", "돋움", "dotum"], [16, 18, 22, 24, 26, 29, 34, 43]], // i18n: keep — font names
];
const BY_FONT = new Map(ROW120.flatMap(([names, rows]) => names.map((n) => [n, rows] as const)));

/** The screen's resolution as Windows scales it (96 × the device pixel ratio, to the 24-dpi steps of 100 %, 125 %…). */
export function screenDpi(): number {
  const r = typeof globalThis.devicePixelRatio === "number" && globalThis.devicePixelRatio > 0 ? globalThis.devicePixelRatio : 1;
  return Math.max(96, Math.round((96 * r) / 24) * 24);
}

/** Excel's default row of a font on a screen of `dpi` (device px), or null for a font it has no measure of. */
export function excelDefaultRowPx(font: string, size: number, dpi: number): number | null {
  const row96 = screenRowPx(font, size);
  const rows = BY_FONT.get(font.trim().toLowerCase());
  const k = SIZES.indexOf(size);
  const row120 = rows && k >= 0 ? rows[k] : null;
  if (dpi === 96) return row96;
  if (row120 != null) return dpi === 120 ? row120 : Math.round((row120 * dpi) / 120);
  return row96 != null ? Math.round((row96 * dpi) / 96) : null;
}

/** Rows of a sheet as an Excel on a `dpi` screen shows them (device px): a set height to whole pixels (down: 16.5 pt
 *  is 27 px at 120 dpi, measured), the default row the font's own unless the sheet sets it (customHeight). */
export function excelRowsPx(sh: SheetData, dpi: number) {
  const font = excelDefaultRowPx(sh.baseFont, sh.baseSize, dpi);
  const set = (px: number) => Math.floor((px * dpi) / 96 + 1e-6);
  const def = sh.defRowCustom || font == null ? set(sh.defRowH) : font;
  return {
    /** the column headings' row: as tall as the font's default row */
    head: font ?? set(sh.defRowH),
    row: (r: number) => (sh.hiddenRows?.includes(r) ? 0 : sh.rowH[r] != null ? set(sh.rowH[r]) : def),
  };
}

/** ySplit (twips) for a split after `rows` rows from `top`, so that an Excel on a `dpi` screen splits on that row. */
export function excelSplitYTwips(sh: SheetData, top: number, rows: number, dpi = screenDpi()): number {
  const ex = excelRowsPx(sh, dpi);
  let px = ex.head;
  for (let r = top; r < top + rows; r++) px += ex.row(r);
  return Math.round((px * 72 * 20) / dpi);
}
