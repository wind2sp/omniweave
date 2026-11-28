// The web version's Korean dictionary download (src/ui/spellDict.ts): from the public site (or a test folder), size and
// SHA-256 checked before use; a wrong or missing file fails (the page then shows Korean as not checked).
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KO_DICT, checkDictFile, ensureKoDict, koDictBase } from "../src/ui/spellDict";

const fakeFetch = (files: Record<string, Uint8Array | number>) =>
  (async (url: string) => {
    const name = String(url).split("/").pop()!;
    const v = files[name];
    if (typeof v === "number" || v === undefined) return new Response(null, { status: typeof v === "number" ? v : 404 });
    return new Response(v as BlobPart, { status: 200 });
  }) as unknown as typeof fetch;

describe("Korean spelling dictionary download", () => {
  it("comes from the public site unless a test folder is given", () => {
    expect(KO_DICT.base).toBe("https://wind2sp.github.io/omniweave/dict/ko/");
    expect(KO_DICT.license).toBe("https://wind2sp.github.io/omniweave/dict/ko/LICENSE");
    expect(koDictBase(null)).toBe(KO_DICT.base);
    expect(koDictBase("http://127.0.0.1:5000/dict/ko")).toBe("http://127.0.0.1:5000/dict/ko/");
  });

  it("refuses a file of the wrong size or hash, and an HTTP error", async () => {
    await expect(checkDictFile(KO_DICT.aff, new Uint8Array(10))).rejects.toThrow(/size/);
    await expect(checkDictFile({ file: "x", size: 3, sha256: "0".repeat(64) }, new Uint8Array(3))).rejects.toThrow(/sha256/);
    await expect(ensureKoDict({ fetch: fakeFetch({ "ko.aff": 404, "ko.dic": 404 }) })).rejects.toThrow(/HTTP 404/);
    await expect(ensureKoDict({ fetch: fakeFetch({ "ko.aff": new Uint8Array(5), "ko.dic": new Uint8Array(5) }) })).rejects.toThrow(/size/);
  });

  // the files prepared for the public site (folder in OMW_DICT_PUBLISH, set only where they are prepared): the constants match
  const PUB = process.env.OMW_DICT_PUBLISH ?? "";
  it.skipIf(!PUB || !existsSync(`${PUB}/ko.aff`))("the prepared ko.aff / ko.dic pass the check", async () => {
    const files = { "ko.aff": new Uint8Array(readFileSync(`${PUB}/ko.aff`)), "ko.dic": new Uint8Array(readFileSync(`${PUB}/ko.dic`)) };
    const d = await ensureKoDict({ fetch: fakeFetch(files) });
    expect(d.aff.length).toBe(KO_DICT.aff.size);
    expect(d.dic.length).toBe(KO_DICT.dic.size);
  });
});
