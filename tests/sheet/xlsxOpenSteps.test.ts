// Opening a big workbook without holding the screen (사용자 신고 2026-11-29: a big .xlsx opened for a long time with no
// loading bar, so it could not be told whether it was still opening or had failed). The reader now parses each
// worksheet's rows in pieces and gives the main thread back between them (io/sheet/read.ts readXlsxAsync) — and it
// must read exactly what the one-parse reader read: every value, style, formula and sheet setting, cell for cell.
import { DOMParser } from "@xmldom/xmldom";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readXlsx, readXlsxAsync, readXlsxSteps, splitSheetXml, type ReadResult, type ReadStep } from "../../src/io/sheet/read";
import { openSheetBook, openSheetBookAsync, writeFreshXlsx } from "../../src/io/sheet/book";
import { tableToSheet, usedRange } from "../../src/io/sheet/pages";
import { documentRoot } from "../../src/core/loom";
import { newDocument } from "../../src/core/types";
import { ProgressCancelled, ProgressTimeout, useProgress, withProgress } from "../../src/ui/progress";
// @ts-expect-error — a plain .mjs helper of the real-use run (no types)
import { bigXlsx } from "../../qa/realuse/lib/bigXlsx.mjs";

beforeAll(() => {
  (globalThis as { DOMParser?: unknown }).DOMParser ??= DOMParser;
});
afterEach(() => vi.useRealTimers());

const run = (bytes: Uint8Array, piece?: number): ReadResult => {
  const g = readXlsxSteps(bytes, "ko", "bk", piece);
  for (;;) {
    const s = g.next();
    if (s.done) return s.value;
  }
};
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
const samples = walk("qa").filter((f) => /\.(xlsx|xlsm)$/i.test(f) && !/[\\/]out[\\/]/.test(f));

/** the same workbook with every SpreadsheetML element written with an x: prefix (some generators do that) */
function prefixed(bytes: Uint8Array): Uint8Array {
  const files = unzipSync(bytes);
  for (const [p, b] of Object.entries(files)) {
    if (!/^xl\/worksheets\/sheet\d+\.xml$/.test(p)) continue;
    const x = strFromU8(b)
      .replace(/xmlns="http:\/\/schemas\.openxmlformats\.org\/spreadsheetml\/2006\/main"/, 'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"')
      .replace(/<(\/?)(?![?!])([A-Za-z]+)([\s>/])/g, "<$1x:$2$3");
    files[p] = strToU8(x);
  }
  return zipSync(files);
}

describe("big workbook read in pieces = read in one parse", () => {
  it("has the QA workbooks to compare", () => expect(samples.length).toBeGreaterThan(5));

  for (const f of samples)
    it(`same sheets: ${f.replace(/\\/g, "/")}`, () => {
      const bytes = new Uint8Array(readFileSync(f));
      let whole: ReadResult;
      try {
        whole = run(bytes, 0);
      } catch (e) {
        // a workbook the reader refuses (encrypted…) is refused the same way in pieces
        expect(() => run(bytes)).toThrow(String((e as Error).message));
        return;
      }
      expect(run(bytes)).toEqual(whole);
      expect(run(bytes, 200)).toEqual(whole); // tiny pieces: many cuts, every one between two rows
    });

  it("a generated big book (sheets · strings · dates · styles · formulas · merges · freeze · picture)", () => {
    const bytes: Uint8Array = bigXlsx({ sheets: 3, rows: 1500, cols: 12 });
    const whole = run(bytes, 0);
    expect(whole.sheets).toHaveLength(3);
    expect(Object.keys(whole.sheets[0].cells).length).toBeGreaterThan(1500 * 10);
    expect(run(bytes, 4096)).toEqual(whole);
    const sh = whole.sheets[1];
    expect(sh.cells.L10.f).toBe("SUM(D10:K10)");
    expect(sh.freeze).toEqual({ rows: 1, cols: 0 });
    expect(sh.merges.length).toBeGreaterThan(2);
  });

  it("prefixed elements (x:row, x:c) are cut and read the same", () => {
    const plain = bigXlsx({ sheets: 1, rows: 300, cols: 6 });
    const bytes = prefixed(plain);
    expect(strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"])).toContain("<x:row ");
    const whole = run(bytes, 0);
    expect(Object.keys(whole.sheets[0].cells).length).toBeGreaterThan(300 * 5);
    expect(run(bytes, 500)).toEqual(whole);
    // and the same as the unprefixed file
    expect(whole.sheets[0].cells).toEqual(run(plain, 0).sheets[0].cells);
  });

  it("a workbook written by Omniweave reads back the same in pieces", () => {
    const sh = tableToSheet("표", Array.from({ length: 400 }, (_, r) => Array.from({ length: 5 }, (_, c) => ({ text: c ? String(r * c) : `행 ${r}` }))), [80, 64, 64, 64, 64]);
    const bytes = writeFreshXlsx([sh]);
    expect(run(bytes, 300)).toEqual(run(bytes, 0));
  });
});

describe("splitSheetXml", () => {
  const ws = (rows: string, tail = "") => `<?xml version="1.0"?><worksheet xmlns="urn:x" xmlns:r="urn:r"><sheetViews/><sheetData>${rows}</sheetData>${tail}</worksheet>`;
  it("rows in whole pieces, the rest of the sheet in the head", () => {
    const rows = Array.from({ length: 50 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i}</v></c></row>`).join("");
    const s = splitSheetXml(ws(rows, '<mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>'), 100)!;
    expect(s.head).toContain("<sheetData/>");
    expect(s.head).toContain('<mergeCell ref="A1:B1"/>');
    expect(s.head).not.toContain("<row");
    expect(s.rows.length).toBeGreaterThan(5);
    for (const p of s.rows) expect(p).toMatch(/^<worksheet xmlns="urn:x" xmlns:r="urn:r"><sheetData><row [\s\S]*<\/row><\/sheetData><\/worksheet>$/);
    expect(s.rows.map((p) => p.replace(/^.*?<sheetData>|<\/sheetData>.*$/g, "")).join("")).toBe(rows);
  });
  it("an empty sheet, and sheets it will not cut (CDATA, comments) stay whole", () => {
    expect(splitSheetXml(`<worksheet xmlns="urn:x"><sheetData/></worksheet>`)).toEqual({ head: `<worksheet xmlns="urn:x"><sheetData/></worksheet>`, rows: [] });
    expect(splitSheetXml(ws(`<row r="1"><c r="A1" t="inlineStr"><is><t><![CDATA[</row>]]></t></is></c></row>`))).toBeNull();
    expect(splitSheetXml(ws(`<!-- </row> --><row r="1"/>`))).toBeNull();
    expect(splitSheetXml(`<chartsheet xmlns="urn:x"/>`)).toBeNull();
  });
});

describe("reading with pauses", () => {
  const bytes: Uint8Array = bigXlsx({ sheets: 3, rows: 1200, cols: 10 });

  it("reports which sheet it is on, rising to the end, and gives the same result", async () => {
    const steps: ReadStep[] = [];
    let pauses = 0;
    const tick = setInterval(() => pauses++, 0);
    const r = await readXlsxAsync(bytes, "ko", "bk", { onStep: (s) => steps.push(s), sliceMs: 0 });
    clearInterval(tick);
    expect(r).toEqual(readXlsx(bytes, "ko", "bk"));
    expect(steps[0]).toEqual({ sheet: 1, sheets: 3, fraction: 0 });
    expect(steps.map((s) => s.sheet)).toEqual([...steps.map((s) => s.sheet)].sort((a, b) => a - b));
    expect(new Set(steps.map((s) => s.sheet))).toEqual(new Set([1, 2, 3]));
    for (let i = 1; i < steps.length; i++) expect(steps[i].fraction).toBeGreaterThanOrEqual(steps[i - 1].fraction);
    expect(steps[steps.length - 1].fraction).toBeCloseTo(1, 5);
    expect(pauses).toBeGreaterThan(0); // the event loop got its turns while reading
  });

  it("stops when the signal is aborted (Cancel), with its reason", async () => {
    const ctrl = new AbortController();
    const p = readXlsxAsync(bytes, "ko", "bk", { signal: ctrl.signal, sliceMs: 0, onStep: (s) => s.sheet === 2 && ctrl.abort(new ProgressCancelled()) });
    await expect(p).rejects.toBeInstanceOf(ProgressCancelled);
  });

  it("the async book has the same pages as the one-go book", async () => {
    const a = openSheetBook(bytes, "omw-big.xlsx", "ko", false);
    const b = await openSheetBookAsync(bytes, "omw-big.xlsx", "ko", false);
    const strip = (o: typeof a) => o.pages.map((p) => ({ ...p, id: "", sheet: { ...p.sheet!, book: "" } }));
    expect(strip(b)).toEqual(strip(a));
    // only the app's open (into the store) makes the cells read-only ahead; other callers may change them
    expect(Object.isFrozen(b.pages[0].sheet!.cells)).toBe(false);
    const c = await openSheetBookAsync(bytes, "omw-big.xlsx", "ko", false, { freeze: true });
    expect(Object.isFrozen(c.pages[0].sheet!.cells) && Object.isFrozen(c.pages[0].sheet!.cells.A2)).toBe(true);
    expect(strip(c)).toEqual(strip(a));
  });
});

describe("open progress (ui/progress.ts)", () => {
  it("an open shows its line and Cancel with the bar (prompt)", async () => {
    let seen: unknown = null;
    await withProgress("omw-big.xlsx 여는 중…", () => void (seen = useProgress.getState().tasks.at(-1)), { cancel: true, prompt: true });
    expect(seen).toMatchObject({ label: "omw-big.xlsx 여는 중…", prompt: true });
    expect((seen as { cancel?: unknown }).cancel).toBeTypeOf("function");
    expect(useProgress.getState().tasks).toHaveLength(0);
  });

  it("a reader that reported progress and then went quiet is stopped with ProgressTimeout, its signal aborted", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null = null;
    const p = withProgress("x", (c) => {
      signal = c.signal;
      c.set(0.2);
      return new Promise<never>(() => {}); // waits forever
    }, { stallMs: 5000 });
    const caught = p.catch((e) => e);
    await vi.advanceTimersByTimeAsync(7000);
    const e = await caught;
    expect(e).toBeInstanceOf(ProgressTimeout);
    expect((e as ProgressTimeout).seconds).toBe(5);
    expect(signal!.aborted).toBe(true);
    expect(useProgress.getState().tasks).toHaveLength(0);
  });

  it("work that keeps reporting is never cut off, and quiet work that never reported is not timed", async () => {
    vi.useFakeTimers();
    const moving = withProgress("x", async (c) => {
      for (let i = 0; i < 10; i++) {
        c.set(i / 10);
        await new Promise((r) => setTimeout(r, 2000));
      }
      return "done";
    }, { stallMs: 5000 });
    const quiet = withProgress("y", () => new Promise((r) => setTimeout(() => r("ok"), 20000)), { stallMs: 5000 });
    await vi.advanceTimersByTimeAsync(21000);
    await expect(moving).resolves.toBe("done");
    await expect(quiet).resolves.toBe("ok");
  });
});

describe("kept with frozen sheets: the same answers", () => {
  it("usedRange of a frozen sheet is kept and equals a fresh count", () => {
    const sh = tableToSheet("s", [[{ text: "a" }, { text: "b" }], [{ text: "" }, { text: "c" }]], [64, 64]);
    const live = usedRange(sh);
    Object.freeze(sh.cells);
    Object.freeze(sh.merges);
    expect(usedRange(sh)).toEqual(live);
    expect(usedRange(sh)).toEqual(live);
    const r = usedRange(sh);
    r.r1 = 99; // a caller changing its copy does not change the kept answer
    expect(usedRange(sh)).toEqual(live);
  });

  it("usedRange counts odd keys as parseAddr does (lower case, $, too long, row 0)", () => {
    const sh = tableToSheet("s", [[{ text: "a" }]], [64]);
    sh.cells = { A1: { v: 1 }, XFD3: { v: 1 }, a9: { v: 1 }, $B$4: { v: 1 }, A0: { v: 1 }, ABCD5: { v: 1 }, A1048577: { v: 1 }, C2: { s: 1 } };
    expect(usedRange(sh)).toEqual({ r1: 8, c1: 16383 });
  });

  it("documentRoot of a frozen document equals the root of the same document unfrozen", () => {
    const book = openSheetBook(bigXlsx({ sheets: 2, rows: 50, cols: 4 }), "omw-r.xlsx", "ko", false);
    const doc = { ...newDocument(), pages: book.pages };
    const root = documentRoot(doc);
    const deepFreeze = (o: any) => {
      if (o && typeof o === "object" && !ArrayBuffer.isView(o) && !Object.isFrozen(o)) {
        Object.freeze(o);
        for (const v of Object.values(o)) deepFreeze(v);
      }
      return o;
    };
    const frozen = deepFreeze(structuredClone(doc));
    expect(documentRoot(frozen)).toBe(root);
    expect(documentRoot(frozen)).toBe(root); // second time from the kept page hashes
  });
});
