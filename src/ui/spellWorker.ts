// The web version's spelling checker (ui/spellWeb.ts starts it): Hunspell compiled to WebAssembly (hunspell-asm) with
// the en-US dictionary that ships with the web build (SCOWL, MIT AND BSD-3-Clause: dictionary-en, 0.55 MB) and the
// Korean one (hunspell-dict-ko 0.7.94, 14 MB) downloaded from the public site the first time a Korean word is checked,
// checked and kept (ui/spellDict.ts) — too big to ship with every page load. The same answers as the desktop's Windows checker (src-tauri/src/spell.rs): spell_check →
// misspelled-or-not per word, spell_suggest → the replacements, spell_add / spell_ignore → the word counts as right;
// a language without a dictionary → "unsupported".
// Built into the web build only (vite.config.ts __OMW_WEB_SPELL__): the desktop and phone apps use the system's checker.

import { dictionaryOf, loadHunspell, type Speller } from "./spellEngine";
import { ensureKoDict } from "./spellDict";
import enAff from "../../node_modules/dictionary-en/index.aff?url";
import enDic from "../../node_modules/dictionary-en/index.dic?url";

export type SpellWorkerRequest = { id: number; cmd: string; lang: string; words?: string[]; word?: string; user?: string[]; dictBase?: string | null };
export type SpellWorkerReply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };

interface WorkerScope {
  onmessage: ((e: MessageEvent<SpellWorkerRequest>) => void) | null;
  postMessage(msg: SpellWorkerReply): void;
  location: { href: string };
}
const scope = self as unknown as WorkerScope;

let factory: ReturnType<typeof loadHunspell> | null = null;
const spellers = new Map<string, Promise<Speller>>();
const userAdded = new Map<string, Set<string>>();

async function bytes(url: string): Promise<Uint8Array> {
  const r = await fetch(new URL(url, scope.location.href).href);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return new Uint8Array(await r.arrayBuffer());
}

function speller(dict: string, dictBase?: string | null): Promise<Speller> {
  let s = spellers.get(dict);
  if (!s) {
    s = (async () => {
      const make = await (factory ??= loadHunspell());
      if (dict === "ko-KR") {
        const ko = await ensureKoDict({ base: dictBase });
        return make(dict, ko.aff, ko.dic);
      }
      const [a, d] = await Promise.all([bytes(enAff), bytes(enDic)]);
      return make(dict, a, d);
    })();
    // a failed download is tried again next time (offline now, online later)
    s.catch(() => spellers.delete(dict));
    spellers.set(dict, s);
  }
  return s;
}

async function handle(m: SpellWorkerRequest): Promise<unknown> {
  const dict = dictionaryOf(m.lang);
  if (!dict) throw new Error(`unsupported language ${m.lang}`);
  let sp: Speller;
  try {
    sp = await speller(dict, m.dictBase);
  } catch (e) {
    throw new Error(`unsupported (dictionary not loaded: ${String(e)})`);
  }
  // the user's own words (사전에 추가, kept by the page in this browser)
  let mine = userAdded.get(dict);
  if (!mine) userAdded.set(dict, (mine = new Set()));
  for (const w of m.user ?? []) if (!mine.has(w)) (mine.add(w), sp.addWord(w));
  switch (m.cmd) {
    case "spell_check":
      return (m.words ?? []).map((w) => !sp.spell(w));
    case "spell_suggest":
      return m.word ? sp.suggest(m.word).slice(0, 8) : [];
    case "spell_add":
    case "spell_ignore":
      if (m.word) sp.addWord(m.word);
      return null;
  }
  throw new Error(`unknown command ${m.cmd}`);
}

scope.onmessage = (e) => {
  const m = e.data;
  handle(m).then(
    (value) => scope.postMessage({ id: m.id, ok: true, value }),
    (err) => scope.postMessage({ id: m.id, ok: false, error: String(err instanceof Error ? err.message : err) }),
  );
};
