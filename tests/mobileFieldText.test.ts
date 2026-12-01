// The phone editor's on-page paragraph field: the paragraph written from it and the caret counted in it are in one
// unit — the letters of its text nodes (fieldOffsets.ts). Its text as drawn (innerText) collapses double spaces under
// white-space: normal and adds a line break for a <br>: written from that while Enter split at the caret counted in
// text nodes, "작성: 오메 문서부  |  작성일: …  |  문서 번호" lost its double spaces and split 2 letters late, and a caret
// put "at the end" (innerText's length) stopped 4 letters short (QA p-doc-enter on Android, p-doc-enter-spaces).
import { describe, expect, it } from "vitest";
import * as RT from "../src/core/richtext";
import { fieldText } from "../src/ui/mobile/editor/fieldOffsets";

const RAW = "작성: 오메 문서부  |  작성일: 2026년 11월 12일  |  문서 번호: OMW-Q4-SAMPLE";
/** the field as a browser has it: text nodes as they are, innerText as drawn (white-space: normal) */
const field = (raw: string, extra = "") => ({ textContent: raw, innerText: raw.replace(/ +/g, " ") + extra }) as unknown as HTMLElement;
const split = (text: string, at: number) => RT.splitParagraph([{ id: "p", runs: [{ text } as any] } as any], { p: 0, o: at }).paras.map((p) => p.runs.map((r) => r.text).join(""));

describe("phone paragraph field: text and caret in one unit", () => {
  it("the field's text is its text nodes' letters, double spaces kept (not the text as drawn)", () => {
    expect(fieldText(field(RAW))).toBe(RAW);
    expect(fieldText(field(RAW, "\n")).length).toBe(RAW.length);
    expect(fieldText(field("a\nb"))).toBe("a b");
  });
  it("Enter splits at the caret: the text and the caret offset agree", () => {
    const caret = RAW.indexOf("  |  문서"); // after "12일", counted in text nodes (getOffsets)
    expect(split(fieldText(field(RAW)), caret)).toEqual(["작성: 오메 문서부  |  작성일: 2026년 11월 12일", "  |  문서 번호: OMW-Q4-SAMPLE"]);
    // (what the field did before: the drawn text with the text-node caret — late by the collapsed spaces, which are lost)
    const drawn = (field(RAW) as any).innerText as string;
    expect(split(drawn, caret)[1]).not.toBe("  |  문서 번호: OMW-Q4-SAMPLE");
  });
  it("the end of the field is the end of its letters (the caret put there on opening)", () => {
    const el = field(RAW);
    expect(fieldText(el).length).toBe(RAW.length);
    expect(RAW.length - (el as any).innerText.length).toBe(4);
  });
});
