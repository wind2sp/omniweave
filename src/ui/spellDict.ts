// The Korean spelling dictionary of the web version (hunspell-dict-ko 0.7.94, GPL-3.0-or-later / CC-BY-SA-4.0 word
// data, unmodified): NOT shipped with the web build (14 MB). The worker (ui/spellWorker.ts) downloads it from the
// public site the first time a Korean word is checked, checks size + SHA-256 and keeps it in Cache Storage — the same
// way as the high-quality background removal model (core/image/matte/birefnetModel.ts). The files, their LICENSE and
// a README are published by the coordinator under website/dict/ko/.
// No DOM, no localStorage here (it runs in the worker): the page passes a test URL (spellDictBase) with each request.

export const KO_DICT = {
  /** folder of ko.aff, ko.dic and LICENSE */
  base: "https://wind2sp.github.io/omniweave/dict/ko/",
  aff: { file: "ko.aff", size: 11_094_418, sha256: "7b8930ce1357691591a3c38afc9cba787ec6dce0e30d0438bd156c4b4c94dbdf" },
  dic: { file: "ko.dic", size: 2_864_525, sha256: "ea275b5fe256925a95f9192a173f7c3d3c2480fa748371c64b89d7e0cc531b1d" },
  license: "https://wind2sp.github.io/omniweave/dict/ko/LICENSE",
} as const;

/** the Cache Storage cache of downloaded dictionaries (not "omw-…": the service worker deletes every "omw-" cache that
 *  is not its own when it updates, src/web/sw.js) */
export const DICT_CACHE = "hq-dicts";

type DictFile = { readonly file: string; readonly size: number; readonly sha256: string };

/** where a checked file is kept (by its hash: a new dictionary is a new entry) */
const keyOf = (f: DictFile) => `https://omniweave.invalid/dict/ko/${f.sha256.slice(0, 16)}-${f.file}`;

/** The download folder: the page's override (`?spellDictUrl=` / localStorage `omw.spellDictUrl`, ui/spellWeb.ts) or
 *  the public site. */
export function koDictBase(override?: string | null): string {
  const b = override || KO_DICT.base;
  return b.endsWith("/") ? b : b + "/";
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(h), (x) => x.toString(16).padStart(2, "0")).join("");
}

/** the bytes are the expected file (size first: cheap) */
export async function checkDictFile(f: DictFile, bytes: Uint8Array): Promise<void> {
  if (bytes.length !== f.size) throw new Error(`${f.file}: size ${bytes.length} ≠ ${f.size}`);
  const h = await sha256Hex(bytes);
  if (h !== f.sha256) throw new Error(`${f.file}: sha256 ${h.slice(0, 12)}`);
}

async function cache(): Promise<Cache | null> {
  try {
    return typeof caches !== "undefined" ? await caches.open(DICT_CACHE) : null;
  } catch {
    return null;
  }
}

async function one(f: DictFile, base: string, fetchFn: typeof fetch): Promise<Uint8Array> {
  const c = await cache();
  const kept = await c?.match(keyOf(f)).catch(() => undefined);
  if (kept) {
    const b = new Uint8Array(await kept.arrayBuffer());
    try {
      await checkDictFile(f, b);
      return b;
    } catch {
      await c?.delete(keyOf(f)).catch(() => undefined); // a broken kept copy: download again
    }
  }
  const r = await fetchFn(new URL(f.file, base).href, { cache: "no-store" });
  if (!r.ok) throw new Error(`${f.file}: HTTP ${r.status}`);
  const b = new Uint8Array(await r.arrayBuffer());
  await checkDictFile(f, b);
  // kept only when it passed the check (no Cache Storage: used for this page only)
  await c?.put(keyOf(f), new Response(b as BlobPart, { headers: { "content-type": "application/octet-stream" } })).catch(() => undefined);
  return b;
}

/** ko.aff and ko.dic, checked: the kept copies, or downloaded and kept. Throws when either cannot be had. */
export async function ensureKoDict(o: { base?: string | null; fetch?: typeof fetch } = {}): Promise<{ aff: Uint8Array; dic: Uint8Array }> {
  const base = koDictBase(o.base);
  const f = o.fetch ?? fetch;
  const [aff, dic] = await Promise.all([one(KO_DICT.aff, base, f), one(KO_DICT.dic, base, f)]);
  return { aff, dic };
}
