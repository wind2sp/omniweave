import { describe, expect, it } from "vitest";
import { androidSaveMime } from "../src/ui/mobile/nativeFiles";

// Android's save screen splits "name.ext" into name and extension (and numbers a second one "name (1).ext") only when
// the type it is given goes with the extension, or is application/octet-stream
describe("androidSaveMime", () => {
  it("a type Android knows for its own extensions", () => {
    expect(androidSaveMime("a.docx")).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(androidSaveMime("a.PDF")).toBe("application/pdf");
    expect(androidSaveMime("사진.png")).toBe("image/png");
  });
  it("octet-stream for the ones it does not know (never */*)", () => {
    for (const n of ["omni-sample.hwpx", "a.hwp", "a.omw", "a.psd", "a.ai", "a.dxf", "a.dwg", "noext"]) expect(androidSaveMime(n)).toBe("application/octet-stream");
  });
});
