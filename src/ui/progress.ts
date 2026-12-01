// Delayed progress for work that can take a moment (open, save, export, OCR, background removal…).
// docs/design/VISUAL_DESIGN.md §로딩·진행: nothing shows for the first 0.3 s; then a bar in the status bar (a filling bar
// when the work reports how far it is, a moving one when it cannot); after 2 s one line says what is happening and,
// where the work can be stopped, a Cancel button. The thresholds are CSS animation delays (ProgressIndicator.tsx), so
// they keep running on the compositor even while synchronous work holds the main thread. Work the person sits waiting
// on (opening a file) shows its line and Cancel with the bar, after 0.3 s (`prompt`).
//
//   await withProgress(t("progress.export", { fmt: "PDF" }), (p) => exportPdf(doc, pages, { onProgress: p.set }), { cancel: true });
//
// Cancelling rejects withProgress at once with ProgressCancelled (the caller's work may finish in the background; its
// result is dropped), aborts `p.signal`, and calls `cancel` when it is a function (e.g. terminate a worker).
// `stallMs`: work that has reported progress and then goes quiet that long while the app is idle is stopped the same
// way, with ProgressTimeout (the caller says so; nothing is left turning without an end).

import { create } from "zustand";
import { useSessions } from "../core/sessions";

export interface ProgressTask {
  id: number;
  /** what is happening, in the viewer's language ("Saving…", "Exporting PDF…") */
  label: string;
  /** 0..1 when known, null for an indeterminate bar */
  fraction: number | null;
  /** present when the work can be stopped */
  cancel?: () => void;
  /** the document tab that was active when the work started: it shows a busy mark meanwhile (DocTabs .doc-tab-busy) */
  tab?: string;
  /** the line (and Cancel) shows with the bar after 0.3 s instead of after 2 s */
  prompt?: boolean;
  /** shown as a card in the middle of the work area (opening a file: OpenProgressCard.tsx), not in the status bar */
  center?: boolean;
  /** the card's heading (the file's name); the label then says the step */
  title?: string;
}

export const useProgress = create<{ tasks: ProgressTask[] }>(() => ({ tasks: [] }));

export class ProgressCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "ProgressCancelled";
  }
}
export const isCancelled = (e: unknown): e is ProgressCancelled => e instanceof ProgressCancelled;

/** The work reported nothing for `seconds` while the app sat idle: it was waiting on something that did not come. */
export class ProgressTimeout extends Error {
  constructor(readonly seconds: number) {
    super(`no progress for ${seconds} s`);
    this.name = "ProgressTimeout";
  }
}
export const isTimedOut = (e: unknown): e is ProgressTimeout => e instanceof ProgressTimeout;

export interface ProgressControl {
  /** report how far the work is (0..1), or null to go back to an indeterminate bar */
  set(fraction: number | null): void;
  /** change the line shown with the bar ("Reading pages…" → "Building fonts…") */
  label(text: string): void;
  /** aborted when the person presses Cancel (or the work timed out: `stallMs`) */
  readonly signal: AbortSignal;
}

export interface ProgressOptions {
  /** true or a stop function: offer Cancel after 2 s (with `prompt`, after 0.3 s) */
  cancel?: boolean | (() => void);
  /** show the line and Cancel together with the bar, after 0.3 s (opening a file: the person is waiting on it) */
  prompt?: boolean;
  /** a card in the middle of the work area, with `title` as its heading (ProgressTask.center) */
  center?: boolean;
  title?: string;
  /**
   * Stop with ProgressTimeout when the work, once it has reported progress (set / label), reports nothing for this
   * long while the app is idle. Time the main thread spends busy (the work itself running) does not count, so slow
   * but moving work is never cut off; what is caught is work left waiting on something that never comes.
   */
  stallMs?: number;
}

let nextId = 1;

function patch(id: number, p: Partial<ProgressTask>) {
  useProgress.setState((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...p } : t)) }));
}
function drop(id: number) {
  useProgress.setState((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) }));
}

/**
 * Let the indicator reach the screen before `fn` starts, so synchronous work (packing a file, parsing a PDF) that
 * holds the main thread still shows it after 0.3 s. About one frame; skipped where there is no rendering (tests).
 */
export function nextPaint(): Promise<void> {
  if (typeof requestAnimationFrame !== "function" || typeof document === "undefined" || document.hidden) return Promise.resolve();
  return new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0)));
}

/** Run `fn` with a delayed progress indicator; see the file comment. */
export async function withProgress<T>(label: string, fn: (p: ProgressControl) => Promise<T> | T, opts: ProgressOptions = {}): Promise<T> {
  const id = nextId++;
  const ctrl = new AbortController();
  let stopped: (e: Error) => void = () => {};
  const whenStopped = new Promise<never>((_, rej) => (stopped = rej));
  whenStopped.catch(() => {}); // only observed through the race below
  const task: ProgressTask = { id, label, fraction: null, tab: useSessions.getState().active };
  if (opts.prompt) task.prompt = true;
  if (opts.center) task.center = true;
  if (opts.title) task.title = opts.title;
  const stop = (e: Error) => {
    if (ctrl.signal.aborted) return;
    ctrl.abort(e);
    drop(id);
    if (typeof opts.cancel === "function") opts.cancel();
    stopped(e);
  };
  if (opts.cancel) task.cancel = () => stop(new ProgressCancelled());
  useProgress.setState((s) => ({ tasks: [...s.tasks, task] }));
  // stall watch: armed by the first report; a tick that comes late means the main thread was busy (work running)
  let heard = 0;
  let watch: ReturnType<typeof setInterval> | null = null;
  const TICK = 1000;
  if (opts.stallMs && opts.stallMs > 0) {
    let last = Date.now();
    watch = setInterval(() => {
      const now = Date.now();
      if (now - last > TICK * 3) heard = heard && now; // the thread was held: that is the work, not a stall
      last = now;
      if (heard && now - heard > opts.stallMs!) stop(new ProgressTimeout(Math.round(opts.stallMs! / 1000)));
    }, TICK);
  }
  const control: ProgressControl = {
    set: (f) => {
      if (ctrl.signal.aborted) return;
      heard = Date.now();
      patch(id, { fraction: f == null || !Number.isFinite(f) ? null : Math.max(0, Math.min(1, f)) });
    },
    label: (text) => {
      if (ctrl.signal.aborted) return;
      heard = Date.now();
      patch(id, { label: text });
    },
    signal: ctrl.signal,
  };
  try {
    await nextPaint();
    if (ctrl.signal.aborted) throw ctrl.signal.reason instanceof Error ? ctrl.signal.reason : new ProgressCancelled();
    return await Promise.race([Promise.resolve().then(() => fn(control)), whenStopped]);
  } finally {
    if (watch) clearInterval(watch);
    drop(id);
  }
}

/** Is work running for this tab (its busy mark)? */
export const useTabWorking = (tab: string) => useProgress((s) => s.tasks.some((t) => t.tab === tab));

/** The task the status bar shows: the most recent one still running that is not a centred card. */
export const currentTask = (tasks: ProgressTask[]): ProgressTask | null => tasks.filter((t) => !t.center).at(-1) ?? null;

/** The open shown as the card in the middle of the work area: the most recent centred task. */
export const currentCenterTask = (tasks: ProgressTask[]): ProgressTask | null => tasks.filter((t) => t.center).at(-1) ?? null;

/**
 * The step a centred task is on, without its heading: "omni.xlsx · 시트 읽는 중 2/5" → "시트 읽는 중 2/5"; the label it
 * started with ("omni.xlsx 여는 중…") → `fallback` ("여는 중…").
 */
export function stepOf(task: Pick<ProgressTask, "label" | "title">, startLabel: string | null, fallback: string): string {
  const { label, title } = task;
  if (title && label.startsWith(title + " · ")) return label.slice(title.length + 3);
  if (startLabel != null && label === startLabel) return fallback;
  return label;
}
