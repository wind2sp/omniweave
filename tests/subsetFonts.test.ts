import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { familyForText, setSubsetFont, subsetComplete } from "../src/core/subsetFonts";
import { cssFont } from "../src/core/text";
import { packOmw, unpackOmw } from "../src/io/omw";
import { embeddedFont, useEmbeddedFont } from "../src/io/pdfsurgeon/pdfFonts";
import { newDocument, newText } from "../src/core/types";
import { activeSessionId, adoptSession, packSession, removeSession, resetSessionsForTest, tabMeta } from "../src/core/sessions";
import { useStore } from "../src/core/store";

const F = "omw-pdf-0a1b2c";
const has = (s: string) => (cp: number) => [...s].some((c) => c.codePointAt(0) === cp);

describe("a file's embedded font that lacks typed letters", () => {
  it("does not mix two fonts inside one script of a text", () => {
    setSubsetFont(F, has("Progle 프로골"));
    expect(familyForText(F, "Pro 골프".replace("프", "로"))).toBe(F);
    expect(familyForText(F, "Head Pro")).toBe(`${F}-cjk`);
    expect(familyForText(F, "Pro 헤드")).toBe(`${F}-latin`);
    expect(familyForText(F, "Head 헤드")).toBe("");
    expect(familyForText(F, "Pro, (프로) !")).toBe(F); // (marks may come from elsewhere)
    expect(cssFont({ fontFamily: F, fontSize: 10, bold: false, italic: false, text: "Head Pro" })).toMatch(new RegExp(`^400 10px "${F}-cjk", "`));
    subsetComplete(F);
    expect(familyForText(F, "Head Pro")).toBe(F);
  });
  it("travels in the .omw that uses it", () => {
    const sfnt = new Uint8Array([0, 1, 0, 0, 9, 9]);
    useEmbeddedFont({ family: F, sfnt, range: "U+41-5a", bold: true, italic: false, label: "Futura" });
    const doc = newDocument();
    const size = Object.keys(packed(doc)).length;
    doc.pages[0].nodes.push(newText("AB", 100, { fontFamily: F }));
    const files = packed(doc);
    expect(Object.keys(files).length).toBe(size + 2);
    expect(embeddedFont(F)!.sfnt).toEqual(sfnt);
  });
});
const packed = (doc: ReturnType<typeof newDocument>) => {
  const { bytes } = packOmw(doc);
  unpackOmw(bytes);
  return unzipSync(bytes);
};

describe("a tab moved to another window", () => {
  it("arrives with its undo history, unsaved mark and path", () => {
    resetSessionsForTest();
    const S = () => useStore.getState();
    S().load({ ...newDocument(), title: "옮길 문서" }, "C:/x/a.omw");
    S().commit("한 번", (d) => void (d.pages[0].name = "바꿈"));
    const id = activeSessionId(), cargo = structuredClone(packSession(id)!);
    removeSession(id);
    expect(S().doc.title).not.toBe("옮길 문서");
    const now = adoptSession(cargo);
    expect(tabMeta(now)).toMatchObject({ title: "옮길 문서", dirty: true, filePath: "C:/x/a.omw" });
    expect(S().doc.pages[0].name).toBe("바꿈");
    S().undo();
    expect(S().doc.pages[0].name).not.toBe("바꿈");
  });
});
