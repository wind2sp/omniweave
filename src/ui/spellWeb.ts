// Spelling in the web version: the same commands as the desktop's Windows checker (src-tauri/src/spell.rs), answered
// by Hunspell in a worker (ui/spellWorker.ts: English bundled, Korean downloaded from the public site on first use,
// ui/spellDict.ts). ui/spell.ts calls this
// instead of Tauri's invoke when it runs in a browser. 사전에 추가 is kept in this browser (localStorage), as Windows
// keeps it in the user's dictionary; 모두 무시 lasts while the page is open (Windows: this session).

import type { SpellWorkerReply, SpellWorkerRequest } from "./spellWorker";

const USER = "omw.spell.user";

function userWords(): Record<string, string[]> {
  try {
    const v = JSON.parse(localStorage.getItem(USER) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function keepUserWord(lang: string, word: string) {
  try {
    const all = userWords();
    const list = all[lang] ?? [];
    if (!list.includes(word)) all[lang] = [...list, word];
    localStorage.setItem(USER, JSON.stringify(all));
  } catch {
    /* private window: for this page only (the worker has it) */
  }
}

/** A test copy of the Korean dictionary folder: `?spellDictUrl=` or localStorage `omw.spellDictUrl` (development, the
 *  real-use scenario's local copy); none = the public site (ui/spellDict.ts KO_DICT). */
export function spellDictOverride(): string | null {
  try {
    const q = new URLSearchParams(location.search).get("spellDictUrl");
    if (q) return new URL(q, location.href).href;
    const l = localStorage.getItem("omw.spellDictUrl");
    if (l) return new URL(l, location.href).href;
  } catch {
    /* no storage */
  }
  return null;
}

let worker: Worker | null = null;
let next = 1;
const waiting = new Map<number, { res: (v: unknown) => void; rej: (e: unknown) => void }>();

function start(): Worker {
  const w = new Worker(new URL("./spellWorker.ts", import.meta.url), { type: "module" });
  w.onmessage = (e: MessageEvent<SpellWorkerReply>) => {
    const r = e.data, p = waiting.get(r.id);
    if (!p) return;
    waiting.delete(r.id);
    if (r.ok) p.res(r.value);
    else p.rej(r.error);
  };
  w.onerror = () => {
    for (const p of waiting.values()) p.rej("unsupported (checker failed to start)");
    waiting.clear();
    worker = null;
  };
  return w;
}

export function webSpell<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const lang = String(args.lang ?? "");
  if (cmd === "spell_add" && typeof args.word === "string") keepUserWord(lang, args.word);
  const w = (worker ??= start());
  const id = next++;
  const msg: SpellWorkerRequest = { id, cmd, lang, words: args.words as string[] | undefined, word: args.word as string | undefined, user: userWords()[lang], dictBase: spellDictOverride() };
  return new Promise<T>((res, rej) => {
    waiting.set(id, { res: res as (v: unknown) => void, rej });
    w.postMessage(msg);
  });
}
