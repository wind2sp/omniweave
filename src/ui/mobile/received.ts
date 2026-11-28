// A file handed to the phone shell (picked, shared from another app, "Open with"): what goes on the recent list, and
// when. The list gets it only once the viewer / editor has it on the screen — a file that could not be shown was
// listed all the same and the screen stayed empty (a phone screenshot shared from the gallery, 2026-11-28).

import type { RecentItem } from "./recent";

export interface PendingRecent {
  /** the MobileDoc.key of the file shown */
  key: number;
  item: RecentItem;
}

/** The recent-list entry to add once file `key` is on the screen; null when this shell keeps no list or the file was
 *  made here (a result not saved yet). */
export function pendingRecent(
  keeps: boolean,
  key: number,
  d: { name: string; bytes: Uint8Array; origin: string },
  path: string | null,
  fingerprint: (b: Uint8Array) => string,
  now = Date.now(),
): PendingRecent | null {
  if (!keeps || d.origin === "result") return null;
  return { key, item: { name: d.name, size: d.bytes.length, path, at: now, fp: fingerprint(d.bytes) } };
}

/** Files dropped on the page (phone web, a tablet with a mouse): the first one that is a file. */
export function droppedFile(dt: DataTransfer | null | undefined): File | null {
  if (!dt) return null;
  for (const f of Array.from(dt.files ?? [])) if (f) return f;
  return null;
}

/** Why a handed-over file could not be read, as a short code shown on the screen and in the 정보 record. */
export type ReadCode = "R-PERM" | "R-GONE" | "R-EMPTY" | "R-READ";

export function readCode(e: unknown): ReadCode {
  const m = String((e as Error)?.message ?? e).toLowerCase();
  if (/securityexception|permission|denied|no access/.test(m)) return "R-PERM";
  if (/filenotfound|not found|no such|enoent|pending/.test(m)) return "R-GONE";
  return "R-READ";
}

export interface ReadResult {
  bytes?: Uint8Array;
  code?: ReadCode;
  error?: string;
  attempts: number;
  ms: number;
}

/**
 * Read a handed-over file, again for a few seconds while it fails or comes back empty: a screenshot opened from the
 * system's thumbnail the moment it was taken may still be being written (MediaStore IS_PENDING, 0 bytes) — read once,
 * the screen stayed empty. A file whose size still changes between two reads is read again too.
 */
export async function readHandedOver(read: () => Promise<Uint8Array>, { tries = 10, waitMs = 500, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), now = () => Date.now() } = {}): Promise<ReadResult> {
  const t0 = now();
  let last: { code: ReadCode; error: string } = { code: "R-READ", error: "" };
  let prev = -1;
  for (let i = 1; i <= tries; i++) {
    try {
      const b = await read();
      if (b.length > 0 && (b.length === prev || !growing(b))) return { bytes: b, attempts: i, ms: now() - t0 };
      last = b.length ? { code: "R-READ", error: "incomplete" } : { code: "R-EMPTY", error: "0 bytes" };
      prev = b.length;
    } catch (e) {
      last = { code: readCode(e), error: String((e as Error)?.message ?? e).slice(0, 120) };
    }
    if (i < tries) await sleep(waitMs);
  }
  return { ...last, attempts: tries, ms: now() - t0 };
}

/** a picture whose end marker is missing is still being written (JPEG without FFD9, PNG without IEND); other files are
 *  taken as they are */
export function growing(b: Uint8Array): boolean {
  const n = b.length;
  if (n > 3 && b[0] === 0xff && b[1] === 0xd8) {
    // (a few bytes of padding may follow the end marker)
    for (let i = n - 2; i >= Math.max(0, n - 64); i--) if (b[i] === 0xff && b[i + 1] === 0xd9) return false;
    return true;
  }
  if (n > 8 && b[0] === 0x89 && b[1] === 0x50) {
    const tail = String.fromCharCode(...b.subarray(Math.max(0, n - 12)));
    return !tail.includes("IEND");
  }
  return false;
}

/** "content://media/…" → "content://media" (the record never holds a file name or path) */
export function uriSource(u: string): string {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(u);
  return m ? `${m[1]}://${m[2]}` : u.split(":")[0];
}
