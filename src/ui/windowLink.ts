// Several Omniweave windows side by side (the owner, 2027-01-02: "오브젝트를 드래그 드랍해서 옮기거나 ctrl+c, ctrl+v 해서도
// 안되고, 새로 열린 창을 기존 작업 탭 옆으로 옮기는 것도 안되는데"): objects copied in one paste in another, objects dragged out
// of one drop into the one under the mouse, and a tab dragged out moves to the window it is dropped on.
//
// The windows (each a program of its own on the PC, tabs of one browser on the web) talk over a BroadcastChannel; what
// travels stays in memory and is only ever sent to windows of the same app and user.

import { getBlob, putBlob } from "../core/assets";
import { adoptSession, packSession, removeSession, sessionCount, tabMeta, type SessionCargo } from "../core/sessions";
import { uid, type AssetRef, type SceneNode, type Vec2 } from "../core/types";
import { embeddedFamiliesIn, embeddedFont, useEmbeddedFont, type EmbeddedFont } from "../io/pdfsurgeon/pdfFonts";
import { isTauri } from "../io/platform";

/** Copied objects with everything they need in another window. */
export interface ObjectsCargo {
  nodes: SceneNode[];
  assets: Record<string, AssetRef>;
  token: string;
  /** when they were copied: of two windows' copies the later one counts */
  at: number;
}
interface Extras {
  blobs: Uint8Array[];
  fonts: EmbeddedFont[];
}
type Msg =
  | { k: "hello" }
  | { k: "copied"; clip: ObjectsCargo; extras: Extras; to?: string }
  | { k: "drop"; clip: ObjectsCargo; extras: Extras; grab: Vec2; sx: number; sy: number }
  | { k: "wantTab"; owner: string; tab: string; at?: number }
  | { k: "tab"; to: string; owner: string; tab: string; cargo: SessionCargo; extras: Extras; at?: number }
  | { k: "tookTab"; owner: string; tab: string };

export const WINDOW_ID = uid("win");
export const TAB_MIME = "application/x-omniweave-tab";

let channel: BroadcastChannel | null = null;
/** windows heard from: with nobody else there, a copy sends nothing */
let others = false;
let hooks: {
  clip: () => ObjectsCargo | null;
  setClip: (c: ObjectsCargo) => void;
  drop: (c: ObjectsCargo, grab: Vec2, at: Vec2) => void;
  /** false: this tab cannot leave its window (the reason was shown) */
  canMove: (tab: string) => boolean;
  /** a tab went to another window (`last`: it was the only one here) */
  moved: (last: boolean) => void;
} | null = null;

/** The bytes and fonts `v` refers to, wherever in it they are named. */
function extrasOf(v: unknown): Extras {
  const hashes = new Map<string, Uint8Array>(), families = new Set<string>();
  const seen = new WeakSet<object>();
  const walk = (x: unknown) => {
    if (typeof x === "string") {
      const b = getBlob(x);
      if (b) hashes.set(x, b);
      else if (x.startsWith("omw-pdf-")) for (const f of embeddedFamiliesIn(x)) families.add(f);
      return;
    }
    if (!x || typeof x !== "object" || ArrayBuffer.isView(x) || seen.has(x)) return;
    seen.add(x);
    for (const y of Array.isArray(x) ? x : Object.values(x)) walk(y);
  };
  walk(v);
  return { blobs: [...hashes.values()], fonts: [...families].flatMap((f) => embeddedFont(f) ?? []) };
}
function unpack(x: Extras) {
  for (const b of x.blobs) putBlob(b);
  for (const f of x.fonts) useEmbeddedFont(f);
}

const send = (m: Msg) => channel?.postMessage({ ...m, from: WINDOW_ID });

/** The copied objects go to the other windows, ready for their Ctrl+V. */
export function shareClip(clip: ObjectsCargo) {
  if (others) send({ k: "copied", clip, extras: extrasOf(clip) });
}

/** Objects let go at screen point (sx, sy) outside this window: the Omniweave window there takes copies of them. */
export function dropOutside(clip: ObjectsCargo, grab: Vec2, sx: number, sy: number) {
  send({ k: "drop", clip, extras: extrasOf(clip), grab, sx, sy });
}
export const windowsOpen = () => others;

/** The mouse's place in this page when it is over this window. */
async function mouseHere(sx: number, sy: number): Promise<Vec2 | null> {
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<Vec2 | null>("cursor_here").catch(() => null);
  }
  const side = (window.outerWidth - window.innerWidth) / 2;
  const x = sx - window.screenX - side, y = sy - window.screenY - (window.outerHeight - window.innerHeight - side);
  return document.visibilityState === "visible" && x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight ? [x, y] : null;
}

/** A tab of another window was dropped here (`data`: its TAB_MIME): ask that window for it. */
export function takeTab(data: string, at?: number): boolean {
  const [owner, tab] = data.split(" ");
  if (!owner || !tab || owner === WINDOW_ID) return false;
  send({ k: "wantTab", owner, tab, at });
  return true;
}

async function receive(m: Msg & { from: string }) {
  if (!hooks || m.from === WINDOW_ID) return;
  const met = others;
  others = true;
  switch (m.k) {
    case "hello": {
      // a window that opens after the copy gets it too, and learns that it is not alone
      const clip = hooks.clip();
      if (clip) send({ k: "copied", clip, extras: extrasOf(clip), to: m.from });
      else if (!met) send({ k: "hello" });
      break;
    }
    case "copied": {
      if (m.to && m.to !== WINDOW_ID) break;
      unpack(m.extras);
      const own = hooks.clip();
      if (!own || own.at < m.clip.at) hooks.setClip(m.clip);
      break;
    }
    case "drop": {
      const at = await mouseHere(m.sx, m.sy);
      if (!at) break;
      unpack(m.extras);
      hooks.drop(m.clip, m.grab, at);
      if (isTauri) void import("@tauri-apps/api/window").then((w) => w.getCurrentWindow().setFocus()).catch(() => {});
      break;
    }
    case "wantTab": {
      if (m.owner !== WINDOW_ID || !tabMeta(m.tab) || !hooks.canMove(m.tab)) break;
      const cargo = packSession(m.tab);
      if (cargo) send({ k: "tab", to: m.from, owner: WINDOW_ID, tab: m.tab, cargo, extras: extrasOf(cargo), at: m.at });
      break;
    }
    case "tab":
      if (m.to !== WINDOW_ID) break;
      unpack(m.extras);
      adoptSession(m.cargo, m.at);
      // only now does the other window let go of it
      send({ k: "tookTab", owner: m.owner, tab: m.tab });
      break;
    case "tookTab": {
      if (m.owner !== WINDOW_ID || !tabMeta(m.tab)) break;
      const last = sessionCount() === 1;
      removeSession(m.tab);
      hooks.moved(last);
    }
  }
}

export function startWindowLink(h: NonNullable<typeof hooks>): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  hooks = h;
  const c = (channel = new BroadcastChannel("omniweave-windows"));
  c.onmessage = (e) => void receive(e.data).catch((x) => console.error("window link", x));
  send({ k: "hello" });
  return () => {
    c.close();
    if (channel === c) channel = null;
  };
}
