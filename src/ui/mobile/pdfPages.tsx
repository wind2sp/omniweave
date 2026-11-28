// 쪽 정리 on the phone (Acrobat's "Organize Pages" on a phone): the PDF's pages as a grid of small pictures; tap to
// pick, then turn · delete · move earlier / later · add a blank page · take the picked pages out as a new PDF · split
// into files of n pages. "완료" writes a NEW PDF (pdf-lib, the pages copied whole — text, links and annotations stay)
// in the new order; the original bytes are never changed. A password-protected PDF is decrypted with the password it
// was opened with and the result protected again with it.

import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import type { MobileDoc } from "./MobileApp";
import { pdfPassword, type openPdf } from "./openDoc";
import { ask } from "./prompt";
import { useBackClose } from "./back";
import { Icon } from "./icons";
import "./pdfPages.css";

type PdfDoc = Awaited<ReturnType<typeof openPdf>>;

/** one page of the result: a page of the source (0-based) or a blank page, turned by `rot` degrees more */
export interface PagePlan {
  src: number | null;
  rot: number;
  /** a blank page's size in points (the neighbour's) */
  size?: [number, number];
}

/** Bytes of a PDF made of `plan` (pages copied whole from `bytes`). */
export async function organizePdf(bytes: Uint8Array, plan: PagePlan[], password: string | null = null): Promise<Uint8Array> {
  const { PDFDocument, degrees } = await import("pdf-lib");
  let src = bytes;
  if (password != null) src = (await (await import("../../io/pdfsurgeon/decrypt")).decryptPdf(bytes, password)).plain;
  const from = await PDFDocument.load(src, { updateMetadata: false });
  const out = await PDFDocument.create({ updateMetadata: false });
  const used = plan.filter((p) => p.src != null).map((p) => p.src!);
  const copied = await out.copyPages(from, used);
  let k = 0;
  for (const p of plan) {
    const page = p.src == null ? out.addPage(p.size ?? [595.28, 841.89]) : out.addPage(copied[k++]);
    if (p.rot) page.setRotation(degrees((((page.getRotation().angle + p.rot) % 360) + 360) % 360));
  }
  let result = await out.save();
  if (password != null) result = await (await import("../../io/crypto/pdfEncrypt")).encryptPdf(result, password);
  return result;
}

interface Entry {
  key: number;
  src: number | null;
  rot: number;
  size: [number, number];
}

interface Props {
  doc: MobileDoc;
  pdf: PdfDoc;
  onCancel: () => void;
  /** a new PDF (the whole document reorganized, or the pages taken out); `zip` = several PDFs in one ZIP */
  onDone: (d: MobileDoc) => void;
  say: (msg: string) => void;
}

export function PdfPages({ doc, pdf, onCancel, onDone, say }: Props) {
  const tr = useT();
  const nextKey = useRef(0);
  const [list, setList] = useState<Entry[]>(() => Array.from({ length: pdf.numPages }, (_, i) => ({ key: nextKey.current++, src: i, rot: 0, size: [595.28, 841.89] as [number, number] })));
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<Entry[][]>([]);
  useBackClose(true, onCancel);

  // the pages' own sizes (blank pages take their neighbour's)
  useEffect(() => {
    let alive = true;
    void (async () => {
      const sizes: [number, number][] = [];
      for (let i = 0; i < pdf.numPages && alive; i++) {
        const v = (await pdf.getPage(i + 1)).getViewport({ scale: 1, rotation: 0 });
        sizes.push([v.width, v.height]);
      }
      if (alive) setList((l) => l.map((e) => (e.src != null && sizes[e.src] ? { ...e, size: sizes[e.src] } : e)));
    })();
    return () => void (alive = false);
  }, [pdf]);

  const stem = doc.name.replace(/\.pdf$/i, "");
  const changed = useMemo(() => list.length !== pdf.numPages || list.some((e, i) => e.src !== i || e.rot % 360 !== 0), [list, pdf.numPages]);
  const sel = list.filter((e) => picked.has(e.key));
  const commit = (next: Entry[]) => {
    setHistory((h) => [...h.slice(-30), list]);
    setList(next);
  };
  const plan = (entries: Entry[]): PagePlan[] => entries.map((e) => ({ src: e.src, rot: e.rot, size: e.size }));
  const make = async (entries: Entry[]) => organizePdf(doc.bytes, plan(entries), pdfPassword(pdf));

  const turn = () => commit(list.map((e) => (picked.has(e.key) ? { ...e, rot: (e.rot + 90) % 360 } : e)));
  const remove = () => {
    if (sel.length >= list.length) return say(tr("mobile.pg.keepOne"));
    commit(list.filter((e) => !picked.has(e.key)));
    setPicked(new Set());
  };
  /** the picked pages one place earlier (-1) / later (+1), keeping their order among themselves */
  const shift = (dir: -1 | 1) => {
    const next = list.slice();
    const idx = next.map((e, i) => (picked.has(e.key) ? i : -1)).filter((i) => i >= 0);
    if (!idx.length) return;
    if (dir < 0 ? idx[0] === 0 : idx[idx.length - 1] === next.length - 1) return;
    for (const i of dir < 0 ? idx : idx.reverse()) [next[i], next[i + dir]] = [next[i + dir], next[i]];
    commit(next);
  };
  const blank = () => {
    const last = list.map((e, i) => (picked.has(e.key) ? i : -1)).filter((i) => i >= 0).pop();
    const at = last == null ? list.length : last + 1;
    const like = list[Math.max(0, at - 1)];
    const e: Entry = { key: nextKey.current++, src: null, rot: 0, size: like ? ((like.rot / 90) % 2 ? [like.size[1], like.size[0]] : like.size) : [595.28, 841.89] };
    commit([...list.slice(0, at), e, ...list.slice(at)]);
    setPicked(new Set([e.key]));
  };
  const run = async (job: () => Promise<void>) => {
    setBusy(true);
    try {
      await job();
    } catch (e: any) {
      say(tr("mobile.failed", { error: e?.message ?? String(e) }));
    } finally {
      setBusy(false);
    }
  };
  /** 빼내기: the picked pages as a new PDF (the document itself stays as it is) */
  const extract = () =>
    run(async () => {
      const pages = list.filter((e) => picked.has(e.key));
      const nums = pages.map((e) => (e.src == null ? "" : String(e.src + 1))).filter(Boolean);
      onDone({ name: `${stem}_${nums.length ? nums.join(",").slice(0, 40) : tr("mobile.pg.blankName")}${tr("mobile.pg.pagesSuffix")}.pdf`, bytes: await make(pages), origin: "result" });
    });
  /** 나누기: files of n pages each, in one ZIP */
  const split = async () => {
    const v = await ask({ title: tr("mobile.pg.splitTitle"), message: tr("mobile.pg.splitMsg", { total: list.length }), number: true, initial: "1" });
    const n = Math.round(Number(v));
    if (v == null || !(n >= 1)) return;
    if (n >= list.length) return say(tr("mobile.pg.splitNothing"));
    await run(async () => {
      const files: { name: string; bytes: Uint8Array }[] = [];
      for (let i = 0; i < list.length; i += n) {
        const part = list.slice(i, i + n);
        files.push({ name: `${stem}_${i + 1}-${i + part.length}.pdf`, bytes: await make(part) });
      }
      const { zipFiles } = await import("../../io/tools/imageTools");
      onDone({ name: `${stem}_${tr("mobile.pg.splitSuffix")}.zip`, bytes: zipFiles(files), origin: "result" });
    });
  };
  const done = () => run(async () => onDone({ name: `${stem}.pdf`, bytes: await make(list), origin: "result" }));

  const none = sel.length === 0;
  const actions: { id: string; icon: Parameters<typeof Icon>[0]["name"]; label: string; on: () => void; off?: boolean; danger?: boolean }[] = [
    { id: "turn", icon: "rotate", label: tr("mobile.pg.turn"), on: turn, off: none },
    { id: "earlier", icon: "prev", label: tr("mobile.pg.earlier"), on: () => shift(-1), off: none },
    { id: "later", icon: "next", label: tr("mobile.pg.later"), on: () => shift(1), off: none },
    { id: "blank", icon: "plus", label: tr("mobile.pg.blank"), on: blank },
    { id: "extract", icon: "toPdf", label: tr("mobile.pg.extract"), on: () => void extract(), off: none },
    { id: "split", icon: "pages", label: tr("mobile.pg.split"), on: () => void split(), off: list.length < 2 },
    { id: "delete", icon: "close", label: tr("mobile.pg.delete"), on: remove, off: none, danger: true },
  ];

  return (
    <div className="m-viewer m-pg">
      <header className="m-top m-viewer-top">
        <button className="m-icon-btn" onClick={onCancel} aria-label={tr("mobile.cancel")}>
          <Icon name="close" />
        </button>
        <h1 className="m-doc-name">{none ? tr("mobile.pg.title") : tr("mobile.pg.picked", { n: sel.length })}</h1>
        <button className="m-icon-btn" onClick={() => history.length && (setList(history[history.length - 1]), setHistory((h) => h.slice(0, -1)))} disabled={!history.length} aria-label={tr("mobile.mk.undo")}>
          <Icon name="undo" />
        </button>
        <button className="m-btn m-btn-primary m-btn-small" onClick={() => void done()} disabled={!changed || busy}>
          {tr("mobile.mk.done")}
        </button>
      </header>
      <div className="m-pg-bar">
        <span>{tr("mobile.pg.hint")}</span>
        <button className="m-btn m-btn-small" onClick={() => setPicked(picked.size === list.length ? new Set() : new Set(list.map((e) => e.key)))}>
          {picked.size === list.length ? tr("mobile.pg.pickNone") : tr("mobile.pg.pickAll")}
        </button>
      </div>
      <ol className="m-pg-grid" aria-label={tr("mobile.pg.title")}>
        {list.map((e, i) => (
          <li key={e.key}>
            <button
              className={"m-pg-cell" + (picked.has(e.key) ? " on" : "")}
              aria-pressed={picked.has(e.key)}
              aria-label={tr("mobile.pg.cell", { n: i + 1 })}
              onClick={() =>
                setPicked((s) => {
                  const n = new Set(s);
                  if (n.has(e.key)) n.delete(e.key);
                  else n.add(e.key);
                  return n;
                })
              }
            >
              <Thumb pdf={pdf} src={e.src} rot={e.rot} size={e.size} />
              <span className="m-pg-no">{i + 1}</span>
              {picked.has(e.key) && (
                <span className="m-pg-check" aria-hidden>
                  <Icon name="check" />
                </span>
              )}
            </button>
          </li>
        ))}
      </ol>
      <nav className="m-pg-actions" role="toolbar" aria-label={tr("mobile.pg.actions")}>
        {actions.map((a) => (
          <button key={a.id} data-id={a.id} className={a.danger ? "m-pg-danger" : ""} disabled={a.off || busy} onClick={a.on}>
            <Icon name={a.icon} />
            {a.label}
          </button>
        ))}
      </nav>
      {busy && (
        <div className="m-busy" role="status">
          <i />
          {tr("mobile.working")}
        </div>
      )}
    </div>
  );
}

/** a page's small picture (drawn when it comes near the screen), turned as the page will be */
function Thumb({ pdf, src, rot, size }: { pdf: PdfDoc; src: number | null; rot: number; size: [number, number] }) {
  const box = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const io = new IntersectionObserver((es) => es.forEach((x) => x.isIntersecting && setNear(true)), { rootMargin: "100% 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!near || src == null) return;
    let task: { cancel: () => void; promise: Promise<void> } | null = null;
    let alive = true;
    void (async () => {
      const page = await pdf.getPage(src + 1);
      if (!alive || !canvas.current) return;
      const v1 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: (150 * Math.min(window.devicePixelRatio || 1, 2)) / Math.max(v1.width, v1.height) });
      const c = canvas.current;
      c.width = Math.round(vp.width);
      c.height = Math.round(vp.height);
      task = page.render({ canvasContext: c.getContext("2d")!, viewport: vp }) as any;
      await task!.promise.catch(() => {});
    })();
    return () => {
      alive = false;
      task?.cancel();
    };
  }, [near, pdf, src]);
  const [w, h] = size;
  return (
    <span className="m-pg-thumb" ref={box}>
      {src == null ? (
        <span className="m-pg-blank" style={{ aspectRatio: `${w} / ${h}`, transform: `rotate(${rot}deg)` }} />
      ) : (
        <canvas ref={canvas} style={{ transform: `rotate(${rot}deg)` }} />
      )}
    </span>
  );
}
