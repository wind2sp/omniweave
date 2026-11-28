// The web version's spelling checker (src/ui/spellEngine.ts, Hunspell in WebAssembly): Word's behaviour for the
// real-use scenario doc-spell — "recieve" is misspelled and "receive" is offered first; 사전에 추가 makes a word right.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dictionaryOf, loadHunspell } from "../src/ui/spellEngine";

describe("web spelling (Hunspell)", () => {
  it("maps document languages to the dictionaries it has", () => {
    expect(dictionaryOf("en-US")).toBe("en-US");
    expect(dictionaryOf("EN")).toBe("en-US");
    expect(dictionaryOf("ko-KR")).toBe("ko-KR");
    expect(dictionaryOf("en-GB")).toBeNull(); // British spelling: not with the US dictionary (no false underlines)
    expect(dictionaryOf("ja-JP")).toBeNull();
  });

  it("checks and suggests like Word with the en-US dictionary", async () => {
    // (the runtime is the browser build: run it as in the web worker it is made for)
    const g = globalThis as Record<string, unknown>;
    const had = { importScripts: g.importScripts, self: g.self };
    g.importScripts = () => {};
    g.self ??= { location: { href: "http://localhost/" } };
    const make = await loadHunspell().finally(() => Object.assign(g, had));
    const sp = make("en-US", readFileSync("node_modules/dictionary-en/index.aff"), readFileSync("node_modules/dictionary-en/index.dic"));
    expect(sp.spell("receive")).toBe(true);
    expect(sp.spell("Receive")).toBe(true);
    expect(sp.spell("recieve")).toBe(false);
    expect(sp.suggest("recieve")[0]).toBe("receive");
    expect(sp.spell("Omniweave")).toBe(false);
    sp.addWord("Omniweave");
    expect(sp.spell("Omniweave")).toBe(true);
  });
});
