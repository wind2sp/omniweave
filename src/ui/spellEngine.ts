// Hunspell (hunspell-asm's WebAssembly build of it) for the web version's spelling checker: ui/spellWorker.ts runs it
// off the UI thread; tests/spellEngine.test.ts checks it with the English dictionary. No DOM.

// hunspell-asm's WebAssembly runtime itself (its own loader calls a CommonJS nanoid that the build cannot call)
import hunspellRuntime from "../../node_modules/hunspell-asm/dist/esm/lib/browser/hunspell.js";

/** The dictionary of a language tag, or null (not checked here). */
export function dictionaryOf(lang: string): string | null {
  const l = lang.toLowerCase();
  if (l === "en" || l === "en-us") return "en-US";
  if (l === "ko" || l === "ko-kr") return "ko-KR";
  return null;
}

export type Speller = { spell(w: string): boolean; suggest(w: string): string[]; addWord(w: string): void };

/** The Hunspell C API over the Emscripten module (what hunspell-asm's hunspellLoader does, without its file names). */
export function loadHunspell(): Promise<(name: string, aff: Uint8Array, dic: Uint8Array) => Speller> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("hunspell runtime timeout")), 30000);
    // (the runtime fills in this very object: it is the module, whenever initialisation finishes)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m: any = {
      onAbort: (why: unknown) => (clearTimeout(timer), reject(new Error(String(why)))),
      onRuntimeInitialized: () => {
        clearTimeout(timer);
        const { cwrap, FS, _free, _malloc, allocateUTF8, getValue, UTF8ToString } = m;
        const api = {
          create: cwrap("Hunspell_create", "number", ["number", "number"]),
          spell: cwrap("Hunspell_spell", "number", ["number", "number"]),
          suggest: cwrap("Hunspell_suggest", "number", ["number", "number", "number"]),
          free_list: cwrap("Hunspell_free_list", null, ["number", "number", "number"]),
          add: cwrap("Hunspell_add", "number", ["number", "number"]),
        };
        const withStr = <T>(s: string, f: (p: number) => T): T => {
          const p = allocateUTF8(s.normalize());
          try {
            return f(p);
          } finally {
            _free(p);
          }
        };
        FS.mkdir("/dict");
        resolve((name, aff, dic) => {
          FS.writeFile(`/dict/${name}.aff`, aff, { encoding: "binary" });
          FS.writeFile(`/dict/${name}.dic`, dic, { encoding: "binary" });
          const h = withStr(`/dict/${name}.aff`, (a) => withStr(`/dict/${name}.dic`, (d) => api.create(a, d)));
          return {
            spell: (w) => !!withStr(w, (p) => api.spell(h, p)),
            suggest: (w) => {
              const list = _malloc(4);
              const n = withStr(w, (p) => api.suggest(h, list, p));
              const at = getValue(list, "*");
              const out: string[] = [];
              for (let i = 0; i < n; i++) out.push(UTF8ToString(getValue(at + i * 4, "*")));
              api.free_list(h, list, n);
              _free(list);
              return out;
            },
            addWord: (w) => void withStr(w, (p) => api.add(h, p)),
          };
        });
      },
    };
    hunspellRuntime(m);
  });
}
