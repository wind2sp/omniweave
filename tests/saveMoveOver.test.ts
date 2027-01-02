import { describe, expect, it } from "vitest";
import { moveOver } from "../src/io/platform";

/** a disk whose temp file another program holds for the first `held` renames */
function disk(held: number, lockedTarget = false) {
  const files = new Map<string, string>([["a.omw.omw-tmp", "new"], ["a.omw", "old"]]);
  let tries = 0;
  return {
    files,
    fs: {
      rename: async (a: string, b: string) => {
        if (tries++ < held) throw new Error("os error 32");
        files.set(b, files.get(a)!);
        files.delete(a);
      },
      writeFile: async (p: string, d: Uint8Array) => {
        if (lockedTarget) throw new Error("os error 32");
        files.set(p, new TextDecoder().decode(d));
      },
      remove: async (p: string) => void files.delete(p),
    },
  };
}
const data = new TextEncoder().encode("new");

describe("saving in a folder another program is reading", () => {
  it("waits for the program to let go", async () => {
    const d = disk(3);
    await moveOver(d.fs, "a.omw.omw-tmp", "a.omw", data, [1, 1, 1]);
    expect([...d.files]).toEqual([["a.omw", "new"]]);
  });
  it("writes the file itself when it never does", async () => {
    const d = disk(99);
    await moveOver(d.fs, "a.omw.omw-tmp", "a.omw", data, [1, 1]);
    expect([...d.files]).toEqual([["a.omw", "new"]]);
  });
  it("reports the failure and keeps the temp file when the file itself is locked too", async () => {
    const d = disk(99, true);
    await expect(moveOver(d.fs, "a.omw.omw-tmp", "a.omw", data, [1])).rejects.toThrow(/32/);
    expect(d.files.get("a.omw.omw-tmp")).toBe("new");
    expect(d.files.get("a.omw")).toBe("old");
  });
});
