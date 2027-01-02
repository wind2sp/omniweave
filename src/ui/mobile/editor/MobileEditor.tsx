// Phone editor (docs/MOBILE_PLAN.md §3.8): one page at a time on a canvas, the desktop engine's document underneath.
// Gestures: one finger does what the tool says (select · move, pen, shapes, brush, text, measure) — with the select
// tool a drag that starts on empty paper moves the page; two fingers always zoom and move the page, except when they
// start on the selected object, which they then turn and scale. Bottom tool bar, sheets that come up from the bottom
// (properties, layers, text, save), 48 px targets, the system keyboard kept clear of the text being typed, back closes
// the newest sheet first. Sheets (XLSX) get their own cell grid (SheetEdit).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT, t } from "../../../i18n";
import { useStore } from "../../../core/store";
import { nodeBounds } from "../../../core/loom";
import type { Page, RasterNode, SceneNode, TextNode, TextRun, Vec2, VectorNode } from "../../../core/types";
import { useBackClose } from "../back";
import { layoutText } from "../../../core/text";
import { Icon, KindIcon, kindOf, type IconName } from "../icons";
import { ask } from "../prompt";
import type { MobileDoc } from "../MobileApp";
import { canOverwrite, overwrite, saveCopy, shareFile } from "../nativeFiles";
import {
  addPenPath,
  addShape,
  addTextAt,
  beginXform,
  deleteNodes,
  duplicateNodes,
  editKindOf,
  editParagraph,
  alignParagraph,
  commentParagraph,
  findParagraph,
  splitParagraphAt,
  leaveList,
  paragraphMarker,
  endXform,
  isFlowNode,
  measure,
  paragraphAt,
  paragraphText,
  pickAt,
  reorder,
  select,
  updateGroup,
  updateNodes,
  updateXform,
  type EditKind,
  type XformStart,
} from "./ops";
import { blit, boardPic, boardStale, outDone, outPic, paintBoard, paintOutside, picOf, type Pic } from "./boards";
import { isEdited, openForEdit, produce, saveTargets, type EditSession, type SaveKind, type SaveTarget } from "./session";
import { SheetEdit } from "./SheetEdit";
import { fieldText, getOffsets, setOffsets } from "./fieldOffsets";
import { sliceRuns } from "../../../core/richtext";
import "./editor.css";
import { docThumb } from "../../shell/recent";

/** small pictures of the slides, kept per page object (an edit makes a new page object: only that one is drawn again) */
const thumbCache = new WeakMap<Page, string | null>();
/** the slides of a deck as a strip of thumbnails above the page bar (PowerPoint's slide list on a phone) */
function SlideStrip({ pages, at, onPick, onMenu, onAdd }: { pages: Page[]; at: number; onPick: (i: number) => void; onMenu: () => void; onAdd: () => void }) {
  const tr = useT();
  const doc = useStore((s) => s.doc);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(`[data-i="${at}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [at]);
  return (
    <div className="m-ed-slides" ref={ref} role="list" aria-label={tr("mobile.ed.slides")}>
      {pages.map((p, i) => {
        let src = thumbCache.get(p);
        if (src === undefined) thumbCache.set(p, (src = docThumb(doc, 96, p)));
        return (
          // a tap on the slide already shown opens its commands (PowerPoint on a phone: 복제 · 삭제 · 숨기기 …)
          <button key={p.id} type="button" role="listitem" data-i={i} className={"m-ed-slide" + (i === at ? " on" : "") + (p.hidden ? " hidden" : "")} aria-current={i === at} aria-label={tr("mobile.page", { page: i + 1, total: pages.length }) + (p.hidden ? " · " + tr("mobile.of.sl.hiddenMark") : "")} onClick={() => (i === at ? onMenu() : onPick(i))}>
            {src ? <img src={src} alt="" /> : <span className="m-ed-slide-ph" />}
            <span className="m-ed-slide-n">{i + 1}</span>
          </button>
        );
      })}
      <button type="button" className="m-ed-slide-add" onClick={onAdd} aria-label={tr("mobile.of.sl.new")} title={tr("mobile.of.sl.new")}>
        <Icon name="plus" />
      </button>
    </div>
  );
}

type Tool = "select" | "pen" | "rect" | "ellipse" | "line" | "text" | "brush" | "eraser" | "measure";
type SheetKind = null | "props" | "layers" | "save" | "shapes";

const S = () => useStore.getState();
const PALETTE = ["#1d1f24", "#e5484d", "#f5a524", "#30a46c", "#2f6fdc", "#8e4ec6", "#ffffff"];
const BLENDS = ["NORMAL", "MULTIPLY", "SCREEN", "OVERLAY", "DARKEN", "LIGHTEN", "SOFT_LIGHT", "HARD_LIGHT", "COLOR_DODGE", "COLOR_BURN", "DIFFERENCE", "LUMINOSITY"];
/** most pixels the page picture may hold (≈ 64 MB RGBA); interactive frames at half that scale */
const MAX_PIXELS = 16_000_000;
const TOUCH = 24; // half a 48 px target
const LONG_PRESS_MS = 450;

interface View {
  z: number;
  x: number;
  y: number;
}

interface Props {
  doc: MobileDoc;
  onClose: () => void;
  /** a file made here, shown next in the viewer */
  onResult: (d: MobileDoc) => void;
  say: (msg: string) => void;
  /** go on with this document in the desktop editor on the phone (every PC command), optionally running one there;
   *  the session comes back in `resume` when the phone screen returns */
  onDesk?: (session: EditSession, command?: string) => void;
  /** the editing session to carry on with (back from the PC feature screen): the document in the store as it is now */
  resume?: EditSession | null;
  /** the file was saved in its own format (a new file or over the original): the phone's viewer shows and shares that */
  onSavedFile?: (d: MobileDoc) => void;
  /** the file opened for editing (it may go on the recent list) / could not be opened (it must not) */
  onOpened?: () => void;
  onFailed?: (why: string) => void;
}

/** testing hook (debug builds, scripts/mobile-edit-e2e.mjs) */
export const editorHook: { current: any } = { current: null };
/** where the page is on the screen now: page px → CSS px is (x · k + left + vx, y · k + top + vy) */
const viewState: { current: { k: number; vx: number; vy: number; left: number; top: number; z: number } | null } = { current: null };

export function MobileEditor({ doc, onClose, onResult, say, onDesk, resume, onSavedFile, onOpened, onFailed }: Props) {
  /** the document went on to the desktop editor: its pictures stay in the engine's memory when this closes */
  const handedOver = useRef(false);
  const tr = useT();
  const [session, setSession] = useState<EditSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tool, setTool] = useState<Tool>("select");
  const [sheet, setSheet] = useState<SheetKind>(null);
  const [textEdit, setTextEdit] = useState<{ id: string; para: number; isNew?: boolean; atStart?: number } | null>(null);
  /** "누르면 고칩니다" under the page until the first edit by tapping (once per phone) */
  const [hintSeen, setHintSeen] = useState(() => {
    try {
      return localStorage.getItem(HINT_KEY) === "1";
    } catch {
      return true;
    }
  });
  const seeHint = () => {
    setHintSeen(true);
    try {
      localStorage.setItem(HINT_KEY, "1");
    } catch {}
  };
  useEffect(() => {
    if (textEdit && !hintSeen) seeHint();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [textEdit]);
  const [color, setColor] = useState("#e5484d");
  const [width, setWidth] = useState(4);
  const [brushSize, setBrushSize] = useState(24);
  const [measured, setMeasured] = useState<string | null>(null);
  const [saveKey, setSaveKey] = useState(0);
  /** the 원본 button held down: the page as it was opened */
  const [showOriginal, setShowOriginal] = useState(false);
  useEffect(() => () => originals.clear(), []);
  const sdoc = useStore((s) => s.doc);
  const pageId = useStore((s) => s.pageId);
  const selection = useStore((s) => s.selection);
  const canUndo = useStore((s) => s.past.length > 0);
  const canRedo = useStore((s) => s.future.length > 0);
  const page = useMemo(() => sdoc.pages.find((p) => p.id === pageId) ?? sdoc.pages[0], [sdoc, pageId]);
  const kind: EditKind = editKindOf(page);
  const pageIndex = sdoc.pages.findIndex((p) => p.id === page?.id);

  // open
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        // back from the PC feature screen: the document as it is there (its edits kept), not the file again
        if (resume) return void setSession(resume);
        const s = await openForEdit(doc.name, doc.bytes);
        if (!alive) return;
        setSession(s);
        S().set({ pageId: S().doc.pages[0].id, selection: [] });
        onOpened?.();
        // (what the importer reports for the record — "XLSX 시트 2개 → 2쪽" — stays out of the way; only a warning shows)
        const first = s.warnings[0];
        if (first) say(first);
      } catch (e: any) {
        if (!alive) return;
        setError(e?.message ?? String(e));
        onFailed?.(e?.message ?? String(e));
      }
    })();
    return () => {
      alive = false;
      if (handedOver.current) return;
      void Promise.all([import("../../../core/assets"), import("../../../render/draw")]).then(([a, d]) => {
        a.clearBlobs();
        d.dropDecodedImages();
      });
    };
  }, [doc, say]);

  // autosave (the desktop's journal): a phone may close the app in the background at any time — the edits come back
  // at the next start (MobileApp offers them). Never for a protected file (no decrypted copy is written).
  useEffect(() => {
    if (!session) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = useStore.subscribe((s, prev) => {
      if (s.doc === prev.doc || s.gestureBase) return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (!isEdited(session)) return;
        const [j, ss, a] = await Promise.all([import("../../../io/journal"), import("../../../core/sessions"), import("../../actions")]);
        if (a.isDocProtected() || S().doc.pages.some((p) => p.source?.protection)) return;
        void j.journalSave(S().doc, ss.activeSessionId()).catch(() => {});
      }, 1500);
    });
    return () => {
      clearTimeout(timer);
      unsub();
    };
  }, [session]);

  const edited = isEdited(session) && !!session;
  /** the open text field's own "완료" */
  const finishText = useRef<(() => Promise<void>) | null>(null);
  // 저장 while a text is being typed: the text is finished first — its bar and the keyboard lay over the save sheet's
  // buttons, so the file could not be saved until 완료 was found under it (QA p-sl-save-typing)
  const openSave = async () => {
    await finishText.current?.();
    setSaveKey((n) => n + 1);
    setSheet("save");
  };
  const leave = useCallback(async () => {
    if (isEdited(session)) {
      // saving first is the first choice; throwing the edits away is there, marked as such
      const v = await ask({ title: t("mobile.ed.leaveTitle"), message: t("mobile.ed.leaveMsg"), choices: [{ label: t("mobile.ed.leaveSave"), value: "save" }, { label: t("mobile.ed.leaveOk"), value: "discard", danger: true }] });
      if (v == null) return;
      if (v === "save") return setSheet("save");
    }
    void Promise.all([import("../../../io/journal"), import("../../../core/sessions")]).then(([j, ss]) => j.journalClear(ss.activeSessionId()).catch(() => {}));
    onClose();
  }, [session, onClose]);
  useBackClose(true, () => void leave());
  // the browser tab (and the app switcher) says which file this is
  useEffect(() => {
    const before = document.title;
    document.title = `${doc.name} — Omniweave`;
    return () => void (document.title = before);
  }, [doc.name]);
  useBackClose(sheet !== null, () => setSheet(null));

  // testing hook: what the end-to-end check needs (debug builds only — WebView debugging is off in release builds)
  useEffect(() => {
    editorHook.current = { session, setTool, setSheet, setTextEdit, produce: (k: SaveKind) => session && produce(k, session, () => true), store: useStore, view: () => viewState.current, ops: { pickAt, editKindOf, paragraphAt, editParagraph, updateNodes, updateGroup, addShape, addPenPath, deleteNodes, duplicateNodes, beginXform, updateXform, endXform } };
  }, [session]);

  const elevate = async () => {
    const pg = page;
    const pdfNode = pg?.nodes.find((n) => n.type === "PDF");
    if (!pg || !pdfNode || pdfNode.type !== "PDF") return;
    if (pdfNode.covers.length) return say(tr("doc.toast.alreadyElevated"));
    setBusy(tr("doc.toast.analyzingPdf"));
    try {
      const { elevatePdfText } = await import("../../../io/pdf");
      const { nodes, covers } = await elevatePdfText(S().doc.assets[pdfNode.assetId].hash, pdfNode.pageIndex, pg.width);
      if (!nodes.length) return say(tr("doc.toast.nothingToEdit"));
      S().commit(tr("doc.history.elevatePdf"), (d) => {
        const p = d.pages.find((x) => x.id === pg.id)!;
        (p.nodes.find((x) => x.id === pdfNode.id) as any).covers = covers;
        p.nodes.push(...(nodes as any));
      });
      say(tr("mobile.ed.elevated", { n: nodes.filter((n) => n.type === "TEXT").length }));
      setTool("select");
    } catch (e: any) {
      say(tr("mobile.failed", { error: e?.message ?? String(e) }));
    } finally {
      setBusy(null);
    }
  };

  // a table's cell: the one under the finger, in the phone's text sheet (the PC program's own cell commit: one undo
  // step, merged cells edited at their top-left)
  const editTable = async (id: string, p: Vec2) => {
    const pg = S().doc.pages.find((x) => x.id === S().pageId);
    const n = pg?.nodes.find((x) => x.id === id);
    if (!n || n.type !== "TABLE") return;
    const [{ cellAt, anchorOf }, { commitCell }, { invertTransform }] = await Promise.all([import("../../../core/table"), import("../../CellEditor"), import("../../../core/geom")]);
    const lp = invertTransform(n.transform, p);
    const hit = cellAt(n, lp[0], lp[1]);
    if (!hit) return;
    const at = anchorOf(n, hit.row, hit.col);
    const cell = n.rows[at.row]?.[at.col];
    if (!cell) return;
    const v = await ask({ title: t("mobile.ed.cellTitle", { row: at.row + 1, col: at.col + 1 }), initial: cell.text, multiline: true, okLabel: t("mobile.ok") });
    if (v == null) return;
    commitCell(id, at.row, at.col, v);
  };

  /** the slide commands of the slide list (새 슬라이드 · 복제 · 순서 · 숨기기 · 노트 · 삭제): the desktop's own */
  const [slideMenu, setSlideMenu] = useState(false);
  const slideCmd = async (k: "new" | "duplicate" | "up" | "down" | "hide" | "notes" | "delete") => {
    const id = S().pageId;
    const [a, sa] = await Promise.all([import("../../actions"), import("../../slideActions")]);
    if (k === "new") sa.newSlide();
    else if (k === "duplicate") a.duplicatePage(id);
    else if (k === "up") a.movePage(id, -1);
    else if (k === "down") a.movePage(id, 1);
    else if (k === "hide") sa.toggleHidden([id]);
    else if (k === "notes") {
      const cur = S().doc.pages.find((p) => p.id === id);
      const v = await ask({ title: tr("mobile.of.sl.notes"), message: tr("mobile.of.sl.notesMsg"), multiline: true, initial: cur?.notes ?? "" });
      if (v != null) sa.setNotes(id, v.trim());
    } else if (k === "delete") {
      const ps = S().doc.pages;
      const i = ps.findIndex((p) => p.id === id);
      const next = ps[i + 1] ?? ps[i - 1];
      a.deletePage(id);
      if (next) S().set({ pageId: next.id, selection: [] });
    }
    setSlideMenu(false);
  };
  const goPage = (i: number) => {
    const p = sdoc.pages[Math.max(0, Math.min(sdoc.pages.length - 1, i))];
    if (p) S().set({ pageId: p.id, selection: [] });
  };

  if (error)
    return (
      <div className="m-viewer">
        <header className="m-top">
          <button className="m-icon-btn" onClick={onClose} aria-label={tr("mobile.back")}>
            ←
          </button>
          <h1 className="m-doc-name">{doc.name}</h1>
        </header>
        <div className="m-unsupported">{tr("mobile.failed", { error })}</div>
      </div>
    );

  const tools: { id: Tool | "layers" | "props" | "elevate" | "shapes"; icon: IconName; label: string }[] = [];
  if (kind !== "sheet") {
    tools.push({ id: "select", icon: kind === "doc" ? "edit" : "select", label: tr(kind === "doc" ? "mobile.ed.tool.edit" : "mobile.ed.tool.select") });
    if (kind === "pdf") tools.push({ id: "elevate", icon: "text", label: tr("mobile.ed.tool.elevate") });
    if (kind === "psd") tools.push({ id: "brush", icon: "brush", label: tr("mobile.ed.tool.brush") }, { id: "eraser", icon: "eraser", label: tr("mobile.ed.tool.eraser") });
    else tools.push({ id: "pen", icon: "pen", label: tr("mobile.ed.tool.pen") });
    tools.push({ id: "shapes", icon: "shapes", label: tr("mobile.ed.tool.shapes") });
    if (kind !== "doc") tools.push({ id: "text", icon: "text", label: tr("mobile.ed.tool.text") });
    if (kind === "cad") tools.push({ id: "measure", icon: "measure", label: tr("mobile.ed.tool.measure") });
    if (kind !== "doc") tools.push({ id: "layers", icon: "layers", label: tr("mobile.ed.tool.layers") });
    tools.push({ id: "props", icon: "props", label: tr("mobile.ed.tool.props") });
  }
  const shapeTool = tool === "rect" || tool === "ellipse" || tool === "line";

  return (
    <div className="m-viewer m-editor">
      <header className="m-top m-viewer-top">
        <button className="m-icon-btn" onClick={() => void leave()} aria-label={tr("mobile.back")}>
          <Icon name="back" />
        </button>
        <h1 className="m-doc-name">
          {edited && <span className="m-ed-dot" aria-label={tr("mobile.ed.edited")} />}
          {doc.name}
        </h1>
        <button className="m-icon-btn" onClick={() => S().undo()} disabled={!canUndo} aria-label={tr("mobile.ed.undo")}>
          <Icon name="undo" />
        </button>
        <button className="m-icon-btn" onClick={() => S().redo()} disabled={!canRedo} aria-label={tr("mobile.ed.redo")}>
          <Icon name="redo" />
        </button>

        {onDesk && (
          <button
            className="m-btn m-ed-all"
            disabled={!session}
            onClick={() => {
              if (!session) return;
              handedOver.current = true;
              onDesk(session);
            }}
            aria-label={tr("mobile.desk.allFeatures")}
            title={tr("mobile.desk.allFeatures")}
          >
            {tr("mobile.desk.fullEdit")}
          </button>
        )}
        <button className="m-btn m-btn-primary m-ed-save" onClick={() => void openSave()} disabled={!session}>
          {tr("mobile.ed.save")}
        </button>
      </header>
      {!session && <div className="m-spinner" role="progressbar" aria-label={tr("mobile.working")} />}
      {session && page && kind === "sheet" && <SheetEdit page={page} say={say} />}
      {session && page && kind !== "sheet" && (
        <Stage page={page} kind={kind} tool={tool} color={color} width={width} brushSize={brushSize} onText={(id, para, isNew) => setTextEdit({ id, para, isNew })} onLongPress={() => setSheet("props")} onMeasured={setMeasured} say={say} onTable={(id, p) => void editTable(id, p)} original={showOriginal} />
      )}
      {measured && (
        <div className="m-ed-measure" role="status">
          {measured}
          <button className="m-icon-btn" onClick={() => setMeasured(null)} aria-label={tr("mobile.close")}>
            <Icon name="close" />
          </button>
        </div>
      )}
      {session && page?.kind === "SLIDE" && <SlideStrip pages={sdoc.pages} at={pageIndex} onPick={goPage} onMenu={() => setSlideMenu(true)} onAdd={() => void slideCmd("new")} />}
      {slideMenu && page?.kind === "SLIDE" && (
        <Sheet title={tr("mobile.of.sl.menu", { n: pageIndex + 1 })} onClose={() => setSlideMenu(false)}>
          <div className="m-ed-cellbtns">
            {(
              [
                ["new", tr("mobile.of.sl.new")],
                ["duplicate", tr("mobile.of.sl.duplicate")],
                ["up", tr("mobile.of.sl.up")],
                ["down", tr("mobile.of.sl.down")],
                ["hide", tr(page.hidden ? "mobile.of.sl.unhide" : "mobile.of.sl.hide")],
                ["notes", tr("mobile.of.sl.notes")],
                ["delete", tr("mobile.of.sl.delete")],
              ] as const
            ).map(([k, label]) => (
              <button key={k} type="button" className={"m-tool" + (k === "delete" ? " m-ed-danger" : "")} disabled={(k === "up" && pageIndex <= 0) || (k === "down" && pageIndex >= sdoc.pages.length - 1) || (k === "delete" && sdoc.pages.length <= 1)} onClick={() => void slideCmd(k)}>
                {label}
              </button>
            ))}
          </div>
        </Sheet>
      )}
      {session && (sdoc.pages.length > 1 || (kind !== "sheet" && canUndo)) && (
        <div className="m-ed-pagebar">
          {kind !== "sheet" && canUndo && (
            // held down (thumb, lower left): the page as it was opened, before the edits; let go: as it is now
            <button
              className={"m-ed-orig" + (showOriginal ? " on" : "")}
              aria-label={tr("mobile.v2.holdOriginal")}
              title={tr("mobile.v2.holdOriginal")}
              onPointerDown={(e) => {
                (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
                setShowOriginal(true);
              }}
              onPointerUp={() => setShowOriginal(false)}
              onPointerCancel={() => setShowOriginal(false)}
              onContextMenu={(e) => e.preventDefault()}
            >
              <Icon name="compare" />
              {tr(showOriginal ? "mobile.v2.originalShown" : "mobile.v2.original")}
            </button>
          )}
          {sdoc.pages.length > 1 && (
            <>
          <button className="m-icon-btn" onClick={() => goPage(pageIndex - 1)} disabled={pageIndex <= 0} aria-label={tr("mobile.v2.prevPage")}>
            <Icon name="prev" />
          </button>
          <button
            className="m-ed-pageno"
            onClick={async () => {
              const v = await ask({ title: tr("mobile.goToPage"), message: tr("mobile.pageRange", { total: sdoc.pages.length }), number: true, initial: String(pageIndex + 1) });
              const n = Math.round(Number(v));
              if (v != null && n >= 1) goPage(n - 1);
            }}
          >
            {kind === "sheet" ? page?.name : tr("mobile.page", { page: pageIndex + 1, total: sdoc.pages.length })}
          </button>
          <button className="m-icon-btn" onClick={() => goPage(pageIndex + 1)} disabled={pageIndex >= sdoc.pages.length - 1} aria-label={tr("mobile.v2.nextPage")}>
            <Icon name="next" />
          </button>
            </>
          )}
        </div>
      )}
      {session && tools.length > 0 && tool === "select" && !hintSeen && (
        <div className="m-ed-hint" role="note">
          <Icon name="edit" />
          <span>{tr(kind === "doc" ? "mobile.v2.hint.doc" : kind === "pdf" ? "mobile.v2.hint.pdf" : "mobile.v2.hint.obj")}</span>
          <button className="m-icon-btn" onClick={seeHint} aria-label={tr("mobile.v2.hintClose")}>
            <Icon name="close" />
          </button>
        </div>
      )}
      {tools.length > 0 && (
        <nav className="m-nav m-ed-bar" aria-label={tr("mobile.ed.tools")}>
          {tools.map((x) => (
            <button
              key={x.id}
              data-id={x.id}
              className={x.id === tool || (x.id === "shapes" && shapeTool) || (x.id === "layers" && sheet === "layers") || (x.id === "props" && sheet === "props") ? "on" : ""}
              aria-pressed={x.id === tool}
              onClick={() => {
                if (x.id === "layers" || x.id === "props") return setSheet(sheet === x.id ? null : x.id);
                if (x.id === "shapes") return setSheet("shapes");
                if (x.id === "elevate") return void elevate();
                setTool(x.id);
                setMeasured(null);
                if (x.id === "text") say(tr("mobile.ed.hint.text"));
              }}
            >
              <Icon name={x.id === "shapes" && shapeTool ? (tool as "rect" | "ellipse" | "line") : x.icon} />
              {x.label}
            </button>
          ))}
        </nav>
      )}
      {sheet === "shapes" && (
        <Sheet title={tr("mobile.ed.tool.shapes")} onClose={() => setSheet(null)}>
          <div className="m-ed-grid">
            {(["rect", "ellipse", "line"] as const).map((k) => (
              <button
                key={k}
                className={"m-tool" + (tool === k ? " on" : "")}
                onClick={() => {
                  setTool(k);
                  setSheet(null);
                }}
              >
                <span className="m-tool-icon" aria-hidden>
                  <Icon name={k} />
                </span>
                {tr(`mobile.ed.shape.${k}`)}
              </button>
            ))}
          </div>
          <ColorRow value={color} onPick={(c) => c && setColor(c)} />
        </Sheet>
      )}
      {sheet === "props" && page && (
        <PropsSheet page={page} kind={kind} tool={tool} color={color} setColor={setColor} width={width} setWidth={setWidth} brushSize={brushSize} setBrushSize={setBrushSize} onClose={() => setSheet(null)} onEditText={(id, para) => (setSheet(null), setTextEdit({ id, para }))} />
      )}
      {sheet === "layers" && page && <LayersSheet page={page} kind={kind} onClose={() => setSheet(null)} />}
      {sheet === "save" && session && <SaveSheet key={saveKey} session={session} doc={doc} onClose={() => setSheet(null)} onResult={onResult} onSavedFile={onSavedFile} say={say} setBusy={setBusy} onSaved={(s) => setSession({ ...s })} />}
      {textEdit && page && (
        <TextSheet
          key={textEdit.id + ":" + textEdit.para}
          page={page}
          {...textEdit}
          color={color}
          say={say}
          finishRef={finishText}
          onClose={() => setTextEdit(null)}
          onNext={(at, caret) => {
            if (at.pageId !== S().pageId) S().set({ pageId: at.pageId, selection: [] });
            setTextEdit({ id: at.nodeId, para: at.para, atStart: caret });
          }}
        />
      )}
      {busy && (
        <div className="m-busy" role="status">
          <i />
          {busy}
        </div>
      )}
      {selection.length > 0 && kind !== "sheet" && !sheet && !textEdit && <SelectionBar page={page!} onProps={() => setSheet("props")} onText={(id, para) => setTextEdit({ id, para })} />}
    </div>
  );
}

// ───────── the page and its gestures ─────────

interface StageProps {
  page: Page;
  kind: EditKind;
  tool: Tool;
  color: string;
  width: number;
  brushSize: number;
  onText: (id: string, para: number, isNew?: boolean) => void;
  onLongPress: () => void;
  onMeasured: (text: string | null) => void;
  say: (msg: string) => void;
  /** a table was tapped: the cell under the finger (page point) is edited */
  onTable: (id: string, p: Vec2) => void;
  /** draw the page as it was opened (the 원본 button held down) */
  original?: boolean;
}

type Drag =
  | { kind: "pending"; start: Vec2; screen: Vec2; hit: SceneNode | null; time: number; moved: boolean }
  | { kind: "pan"; screen: Vec2; view: View }
  | { kind: "move"; xf: XformStart; start: Vec2 }
  | { kind: "scale"; xf: XformStart; d0: number }
  | { kind: "rotate"; xf: XformStart; a0: number }
  | { kind: "two-view"; d0: number; mid0: Vec2; view: View }
  | { kind: "two-obj"; xf: XformStart; d0: number; a0: number; mid0: Vec2; k: number }
  | { kind: "pen"; pts: Vec2[] }
  | { kind: "shape"; a: Vec2; b: Vec2 }
  | { kind: "measure"; a: Vec2; b: Vec2 }
  | { kind: "stroke"; stroke: import("../../../render/brush").Stroke; id: string };

/** each page as it was first drawn, before any edit (the editor's 원본 button); cleared with each editor */
const originals = new Map<string, HTMLCanvasElement>();

function Stage({ page, kind, tool, color, width, brushSize, onText, onLongPress, onMeasured, say, onTable, original }: StageProps) {
  const tr = useT();
  const host = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const doc = useStore((s) => s.doc);
  const selection = useStore((s) => s.selection);
  const [size, setSize] = useState({ w: 1, h: 1 });
  const [view, setView] = useState<View>({ z: 1, x: 0, y: 0 });
  useEffect(() => {
    const pan = (e: Event) => {
      const dy = (e as CustomEvent<number>).detail;
      if (dy) setView((v) => ({ ...v, y: v.y + dy }));
    };
    window.addEventListener(PAN_EVENT, pan);
    return () => window.removeEventListener(PAN_EVENT, pan);
  }, []);
  const viewRef = useRef(view);
  viewRef.current = view;
  const [overlay, setOverlay] = useState(0);
  const drag = useRef<Drag | null>(null);
  const pointers = useRef(new Map<number, Vec2>());
  const longTimer = useRef(0);
  const lastTap = useRef<{ t: number; p: Vec2 } | null>(null);
  const bitmap = useRef<{ c: HTMLCanvasElement; scale: number; doc: object; page: object } | null>(null);
  const interacting = useRef(false);
  // the brush engine is ready before the first touch (a quick stroke must not end before it loads)
  const brushMod = useRef<typeof import("../../../render/brush") | null>(null);
  useEffect(() => {
    if (kind === "psd") void import("../../../render/brush").then((m) => (brushMod.current = m));
    // a drawing: the DXF writer's code page table is built while the person looks, not when they export
    if (kind === "cad") {
      const t = window.setTimeout(() => void import("../../../io/formats/cad/dxfWrite").then((m) => m.warmDxfWriter()), 2500);
      return () => window.clearTimeout(t);
    }
  }, [kind]);

  // the document's other artboards around this one, as on the PC (ui/artboards.ts; boards.ts here)
  const [pc, setPc] = useState<{ a: typeof import("../../artboards"); p: typeof import("../../pasteboard"); m: typeof import("../../editModes"); w: typeof import("../../../render/weave"); master: typeof import("../../../core/headerFooter").renderMasterOf } | null>(null);
  useEffect(() => {
    void Promise.all([import("../../artboards"), import("../../pasteboard"), import("../../editModes"), import("../../../render/weave"), import("../../../core/headerFooter")]).then(([a, p, m, w, h]) => setPc({ a, p, m, w, master: h.renderMasterOf }));
  }, []);
  const boards = useMemo(() => {
    if (!pc || kind === "doc" || kind === "slide" || kind === "cad" || !pc.a.isBoard(page) || !pc.a.boardsShown(doc, pc.m.editModeOf(S().mode, page))) return [];
    const all = pc.a.boardsOf(doc);
    const me = all.find((b) => b.page.id === page.id);
    return me && all.length > 1 ? all.map((b) => ({ page: b.page, dx: b.x - me.x, dy: b.y - me.y })) : [];
  }, [pc, doc, page, kind]);

  // an object held by the finger: the page without it and the object, each painted once and then only moved
  const lift = useRef<{ base: HTMLCanvasElement; obj: Pic; pivot: Vec2; dx: number; dy: number; s: number; deg: number; done?: boolean } | null>(null);
  const liftUp = (xf: XformStart) => {
    lift.current = null;
    const b = bitmap.current;
    if (!pc || !b || kind === "psd" || b.page !== page) return;
    const held = page.nodes.filter((n) => xf.start.has(n.id));
    // (blended with what is below it, or cut by a mask: drawn in place, as before)
    if (held.some((n) => n.type === "PDF" || (n.blendMode && n.blendMode !== "NORMAL") || n.groupId)) return;
    const obj = picOf(pc.w, doc, page, held, b.scale);
    if (!obj) return;
    const c = document.createElement("canvas");
    (c.width = b.c.width), (c.height = b.c.height);
    const g = c.getContext("2d");
    if (!g) return;
    pc.w.paintPage(g, doc, { ...page, nodes: page.nodes.filter((n) => !xf.start.has(n.id)) }, pc.master(doc, page), b.scale);
    lift.current = { base: c, obj, pivot: xf.pivot, dx: 0, dy: 0, s: 1, deg: 0 };
  };
  const xform = (xf: XformStart, dx: number, dy: number, s = 1, deg = 0) => {
    if (lift.current) Object.assign(lift.current, { dx, dy, s, deg });
    updateXform(xf, dx, dy, s, deg);
  };
  /** let go: over another artboard the object is that one's from now on (one undo takes it all back) */
  const drop = () => {
    if (lift.current) lift.current.done = true;
    const from = page.id;
    if (boards.length && pc?.p.dropOnBoard(S().selection)) {
      const to = boards.find((b) => b.page.id === S().pageId);
      if (to && to.page.id !== from) keepPlace(to);
    }
    endXform(tr("mobile.ed.h.transform"));
  };
  /** another artboard becomes the current one with nothing moving on the screen */
  const stay = useRef<string | null>(null);
  const keepPlace = (b: { page: Page; dx: number; dy: number }) => {
    const v = viewRef.current, k0 = base * v.z;
    stay.current = b.page.id;
    setView({ z: k0 / (Math.min(size.w / b.page.width, size.h / b.page.height) * 0.94), x: v.x + b.dx * k0, y: v.y + b.dy * k0 });
  };
  const fitAll = () => {
    const x0 = Math.min(...boards.map((b) => b.dx)), y0 = Math.min(...boards.map((b) => b.dy));
    const w = Math.max(...boards.map((b) => b.dx + b.page.width)) - x0, h = Math.max(...boards.map((b) => b.dy + b.page.height)) - y0;
    const all = Math.min(size.w / w, (size.h - 40) / h) * 0.94;
    setView({ z: all / base, x: (size.w - w * all) / 2 - x0 * all, y: (size.h - h * all) / 2 + 8 - y0 * all });
  };

  // the page fits the screen when it is opened (and when the page changes)
  const base = Math.min(size.w / page.width, size.h / page.height) * 0.94;
  const fit = useCallback(() => {
    const b = Math.min(size.w / page.width, size.h / page.height) * 0.94;
    setView({ z: 1, x: (size.w - page.width * b) / 2, y: (size.h - page.height * b) / 2 });
  }, [size.w, size.h, page.width, page.height]);
  // a new page fits; a turned phone or a keyboard that changed the stage fits again unless the person zoomed in
  const fitFor = useRef<string | null>(null);
  useEffect(() => {
    if (stay.current === page.id) stay.current = null;
    else if (viewRef.current.z === 1 || fitFor.current !== page.id) fit();
    fitFor.current = page.id;
  }, [page.id, fit]);
  // a file with several artboards opens showing them all
  const showedAll = useRef(false);
  useEffect(() => {
    if (showedAll.current || !boards.length || size.w < 2) return;
    showedAll.current = true;
    fitAll();
  }, [boards.length, size.w]);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: Math.max(1, el.clientWidth), h: Math.max(1, el.clientHeight) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const k = base * view.z; // CSS px per page px
  useEffect(() => {
    const r = host.current?.getBoundingClientRect();
    viewState.current = { k, vx: view.x, vy: view.y, left: r?.left ?? 0, top: r?.top ?? 0, z: view.z };
  });
  const toPage = useCallback((sx: number, sy: number): Vec2 => [(sx - viewRef.current.x) / (base * viewRef.current.z), (sy - viewRef.current.y) / (base * viewRef.current.z)], [base]);
  const toScreen = (p: Vec2): Vec2 => [p[0] * k + view.x, p[1] * k + view.y];

  // paint: the page into a picture at the zoom (redrawn when the document, the page or the zoom changes), the picture
  // onto the screen at the view (cheap: moving and zooming only blit it until the next redraw)
  const [painted, setPainted] = useState(0);
  useEffect(() => {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const want = Math.min(k * dpr, Math.sqrt(MAX_PIXELS / (page.width * page.height)));
    const b = bitmap.current;
    const stale = !b || b.doc !== doc || b.page !== page;
    const zoomed = b && (want > b.scale * 1.4 || want < b.scale / 2);
    if (!stale && !zoomed) return;
    if (lift.current && !lift.current.done) return; // (held by the finger: the two pictures of it are moved)
    let cancelled = false;
    let again = 0;
    const draw = async () => {
      const [{ paintPage }, { renderMasterOf }, tx] = await Promise.all([import("../../../render/weave"), import("../../../core/headerFooter"), import("../../../core/text")]);
      if (!bitmap.current) await Promise.race([tx.pageFontsSettled([page]), new Promise((r) => setTimeout(r, 2500))]);
      if (cancelled) return;
      const scale = interacting.current ? want / 2 : want;
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(page.width * scale));
      c.height = Math.max(1, Math.round(page.height * scale));
      const ctx = c.getContext("2d");
      if (!ctx) return;
      paintPage(ctx, doc, page, renderMasterOf(doc, page), scale, undefined, () => {
        if (!cancelled && again++ < 6) window.setTimeout(() => !cancelled && void draw(), 120);
      });
      if (cancelled) return;
      lift.current = null;
      bitmap.current = { c, scale, doc, page };
      // not edited yet: this is the page as it was opened (kept at the sharpest scale drawn)
      if (!S().past.length && (originals.get(page.id)?.width ?? 0) < c.width) originals.set(page.id, c);
      setPainted((n) => n + 1);
    };
    const timer = window.setTimeout(() => void draw(), stale ? 0 : 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [doc, page, k]);

  // the other artboards and what reaches outside one: painted one at a time, those on the screen
  useEffect(() => {
    if (!pc || !boards.length || (lift.current && !lift.current.done)) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    let stop = false, timer = 0, again = 0;
    const next = () => {
      if (stop) return;
      const v = viewRef.current;
      const on = (b: (typeof boards)[number]) => v.x + b.dx * k < size.w && v.y + b.dy * k < size.h && v.x + (b.dx + b.page.width) * k > 0 && v.y + (b.dy + b.page.height) * k > 0;
      const b = boards.find((x) => on(x) && ((x.page.id !== page.id && boardStale(x.page, k * dpr)) || !outDone(x.page)));
      if (!b) return;
      const todo = b;
      if (todo.page.id !== page.id && boardStale(todo.page, k * dpr))
        paintBoard(pc.w, pc.master, doc, todo.page, k * dpr, () => {
          // (a picture or the PDF page behind it came in later)
          if (!stop && again++ < 12) window.setTimeout(() => !stop && (paintBoard(pc.w, pc.master, doc, todo.page, k * dpr, () => {}), setPainted((n) => n + 1)), 150);
        });
      paintOutside(pc.w, doc, todo.page, k * dpr);
      setPainted((n) => n + 1);
      timer = window.setTimeout(next, 30);
    };
    timer = window.setTimeout(next, 60);
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [pc, boards, doc, page, k, view.x, view.y, size]);

  useEffect(() => {
    const c = cv.current;
    if (!c) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    c.width = Math.round(size.w * dpr);
    c.height = Math.round(size.h * dpr);
    const ctx = c.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = getComputedStyle(c).getPropertyValue("--m-ed-desk") || "#8a8f98";
    ctx.fillRect(0, 0, size.w, size.h);
    ctx.fillStyle = "rgba(0,0,0,0.18)";
    ctx.fillRect(view.x + 2, view.y + 3, page.width * k, page.height * k);
    for (const o of boards) {
      if (o.page.id === page.id) continue;
      const x = view.x + o.dx * k, y = view.y + o.dy * k;
      ctx.fillStyle = o.page.background || "#ffffff";
      ctx.fillRect(x, y, o.page.width * k, o.page.height * k);
      const pic = boardPic(o.page);
      if (pic) blit(ctx, o.page, pic, x, y, k, false);
    }
    const b = bitmap.current;
    const up = original ? null : lift.current;
    const before = original ? originals.get(page.id) : undefined;
    if (before) ctx.drawImage(before, view.x, view.y, page.width * k, page.height * k);
    else if (up) ctx.drawImage(up.base, view.x, view.y, page.width * k, page.height * k);
    else if (b && b.page === page) ctx.drawImage(b.c, view.x, view.y, page.width * k, page.height * k);
    else {
      ctx.fillStyle = page.background || "#ffffff";
      ctx.fillRect(view.x, view.y, page.width * k, page.height * k);
    }
    // what lies beside the artboards, their edges and names
    if (boards.length) {
      ctx.font = "11px Pretendard, sans-serif";
      ctx.textBaseline = "bottom";
      boards.forEach((o, i) => {
        const x = view.x + o.dx * k, y = view.y + o.dy * k, here = o.page.id === page.id;
        const out = here && up ? undefined : outPic(o.page);
        if (out) blit(ctx, o.page, out, x, y, k, size);
        ctx.strokeStyle = here ? "#000000" : "rgba(0,0,0,.45)";
        ctx.lineWidth = 1;
        ctx.strokeRect(x - 0.5, y - 0.5, o.page.width * k + 1, o.page.height * k + 1);
        ctx.fillStyle = here ? "rgba(0,0,0,.9)" : "rgba(0,0,0,.6)";
        ctx.fillText(`${String(i + 1).padStart(2, "0")} - ${o.page.name}`, x, y - 4);
      });
    }
    if (up) {
      ctx.save();
      ctx.translate(view.x + (up.pivot[0] + up.dx) * k, view.y + (up.pivot[1] + up.dy) * k);
      ctx.rotate((up.deg * Math.PI) / 180);
      ctx.scale(up.s * k, up.s * k);
      ctx.drawImage(up.obj.c, up.obj.x - up.pivot[0], up.obj.y - up.pivot[1], up.obj.w, up.obj.h);
      ctx.restore();
    }
    // a brush stroke being painted
    const d = drag.current;
    if (d?.kind === "stroke") {
      const n = d.stroke.node;
      ctx.save();
      ctx.translate(view.x, view.y);
      ctx.scale(k, k);
      ctx.translate(n.transform.x, n.transform.y);
      ctx.rotate((n.transform.rotation * Math.PI) / 180);
      ctx.scale(n.transform.scale, n.transform.scaleY ?? n.transform.scale);
      ctx.globalAlpha = d.stroke.erase ? 0.45 : S().brush.opacity;
      if (d.stroke.erase) ctx.globalCompositeOperation = "destination-out";
      // the whole stroke, also where it went left of / above the layer's origin (a PSD layer's origin is its content's corner)
      ctx.drawImage(d.stroke.full as CanvasImageSource, -d.stroke.ox, -d.stroke.oy);
      ctx.restore();
    }
  }, [size, view, painted, page, k, overlay, original, boards]);

  // ── selection box ──
  const selNodes = page.nodes.filter((n) => selection.includes(n.id));
  const selBox = (() => {
    if (!selNodes.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of selNodes) {
      const b = nodeBounds(n);
      x0 = Math.min(x0, b.x), y0 = Math.min(y0, b.y), x1 = Math.max(x1, b.x + b.w), y1 = Math.max(y1, b.y + b.h);
    }
    return { x0, y0, x1, y1 };
  })();
  const movable = selNodes.length > 0 && selNodes.every((n) => !n.locked && !isFlowNode(n));
  const handles = selBox && movable && tool === "select" ? { scale: toScreen([selBox.x1, selBox.y1]), rotate: [toScreen([(selBox.x0 + selBox.x1) / 2, selBox.y0])[0], toScreen([0, selBox.y0])[1] - 40] as Vec2 } : null;

  // ── pointers ──
  const local = (e: { clientX: number; clientY: number }): Vec2 => {
    const r = host.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const pts = () => [...pointers.current.values()];
  const dist = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const angle = (a: Vec2, b: Vec2) => (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
  const midOf = (a: Vec2, b: Vec2): Vec2 => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

  const cancelOne = () => {
    const d = drag.current;
    if (!d) return;
    if (d.kind === "move" || d.kind === "scale" || d.kind === "rotate") S().cancelGesture();
    lift.current = null;
    drag.current = null;
    window.clearTimeout(longTimer.current);
    setOverlay((n) => n + 1);
  };

  const rasterTarget = (): RasterNode | null => {
    const sel = page.nodes.find((n) => selection.includes(n.id) && n.type === "RASTER" && !n.locked && !n.psdText && !n.adjust);
    if (sel) return sel as RasterNode;
    const top = [...page.nodes].reverse().find((n) => n.type === "RASTER" && n.visible && !n.locked && !n.psdText && !n.adjust);
    return (top as RasterNode) ?? null;
  };

  const down = async (e: React.PointerEvent) => {
    capture(e);
    const sp = local(e);
    pointers.current.set(e.pointerId, sp);
    window.clearTimeout(longTimer.current);
    if (pointers.current.size === 2) {
      const [a, b] = pts();
      const first = drag.current;
      const startedOnSel = first?.kind === "pending" || first?.kind === "move" ? !!(first.kind === "pending" ? first.hit && selection.includes(first.hit.id) : true) : false;
      cancelOne();
      if (tool === "select" && startedOnSel && movable) {
        const xf = beginXform(selection);
        if (xf) return void (liftUp(xf), drag.current = { kind: "two-obj", xf, d0: dist(a, b), a0: angle(a, b), mid0: midOf(a, b), k });
      }
      interacting.current = true;
      drag.current = { kind: "two-view", d0: dist(a, b), mid0: midOf(a, b), view: viewRef.current };
      return;
    }
    if (pointers.current.size > 2) return;
    const p = toPage(sp[0], sp[1]);
    // handles first (48 px targets)
    if (handles && tool === "select") {
      if (dist(sp, handles.scale) <= TOUCH) {
        const xf = beginXform(selection);
        if (xf) return void (liftUp(xf), drag.current = { kind: "scale", xf, d0: dist(toScreen(xf.pivot), sp) || 1 });
      }
      if (dist(sp, handles.rotate) <= TOUCH) {
        const xf = beginXform(selection);
        if (xf) return void (liftUp(xf), drag.current = { kind: "rotate", xf, a0: angle(toScreen(xf.pivot), sp) });
      }
    }
    switch (tool) {
      case "select": {
        const hit = pickAt(page, p, 10 / k);
        drag.current = { kind: "pending", start: p, screen: sp, hit, time: Date.now(), moved: false };
        // (a phone busy drawing runs the timer late, after the finger already lifted — the lift still waiting in the
        // queue: that quick tap must stay a tap, not open 속성 / pick the whole text block)
        const setAt = Date.now();
        longTimer.current = window.setTimeout(() => Date.now() - setAt < LONG_PRESS_MS + 300 && longPress(), LONG_PRESS_MS);
        return;
      }
      case "pen":
        drag.current = { kind: "pen", pts: [p] };
        break;
      case "rect":
      case "ellipse":
      case "line":
        drag.current = { kind: "shape", a: p, b: p };
        break;
      case "measure":
        drag.current = { kind: "measure", a: p, b: p };
        break;
      case "brush":
      case "eraser": {
        const r = rasterTarget();
        if (!r) return say(tr("mobile.ed.noPixelLayer"));
        if (page.width * page.height > 16_000_000) return say(tr("mobile.ed.brushTooBig"));
        const Stroke = brushMod.current?.Stroke ?? (await import("../../../render/brush")).Stroke;
        const st = new Stroke(r, page.width, page.height, { ...S().brush, size: brushSize / (r.transform.scale || 1), color }, tool === "eraser");
        st.add({ x: p[0], y: p[1], p: e.pointerType === "pen" ? e.pressure || 0.5 : 1 });
        drag.current = { kind: "stroke", stroke: st, id: r.id };
        break;
      }
      case "text": {
        const hit = pickAt(page, p, 10 / k);
        if (hit?.type === "TEXT") return onText(hit.id, paragraphAt(hit, p));
        if (hit?.type === "RASTER" && hit.psdText) return onText(hit.id, 0);
        const id = addTextAt(p, "", Math.max(12, Math.round(24 / Math.max(0.2, k))), color);
        onText(id, 0, true);
        return;
      }
    }
    setOverlay((n) => n + 1);
  };

  const move = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    const sp = local(e);
    pointers.current.set(e.pointerId, sp);
    const d = drag.current;
    if (!d) return;
    if (d.kind === "two-view" || d.kind === "two-obj") {
      if (pointers.current.size < 2) return;
      const [a, b] = pts();
      const m = midOf(a, b);
      if (d.kind === "two-view") {
        const z = Math.max(boards.length ? 0.03 : 0.25, Math.min(16, (d.view.z * dist(a, b)) / d.d0));
        const pk = base * d.view.z;
        const pp: Vec2 = [(d.mid0[0] - d.view.x) / pk, (d.mid0[1] - d.view.y) / pk];
        setView({ z, x: m[0] - pp[0] * base * z, y: m[1] - pp[1] * base * z });
      } else {
        const s = dist(a, b) / d.d0;
        xform(d.xf, (m[0] - d.mid0[0]) / d.k, (m[1] - d.mid0[1]) / d.k, s, angle(a, b) - d.a0);
      }
      return;
    }
    const p = toPage(sp[0], sp[1]);
    switch (d.kind) {
      case "pending": {
        if (dist(sp, d.screen) < 8) return;
        d.moved = true;
        window.clearTimeout(longTimer.current);
        // a drag from a selected object moves it; from anything else (the paper, a body text, an object not selected
        // yet — a full-size PSD layer would otherwise move with every scroll) moves the page
        const h = d.hit;
        const onSel = (h && selection.includes(h.id)) || (selBox && movable && d.start[0] >= selBox.x0 - 12 / k && d.start[0] <= selBox.x1 + 12 / k && d.start[1] >= selBox.y0 - 12 / k && d.start[1] <= selBox.y1 + 12 / k);
        if (onSel && movable) {
          const xf = beginXform(selection);
          if (xf) {
            liftUp(xf);
            drag.current = { kind: "move", xf, start: d.start };
            interacting.current = true;
            return;
          }
        }
        interacting.current = true;
        drag.current = { kind: "pan", screen: d.screen, view: viewRef.current };
        return;
      }
      case "pan":
        setView({ ...d.view, x: d.view.x + sp[0] - d.screen[0], y: d.view.y + sp[1] - d.screen[1] });
        return;
      case "move":
        xform(d.xf, p[0] - d.start[0], p[1] - d.start[1]);
        return;
      case "scale":
        xform(d.xf, 0, 0, Math.max(0.05, dist(toScreen(d.xf.pivot), sp) / d.d0));
        return;
      case "rotate": {
        let deg = angle(toScreen(d.xf.pivot), sp) - d.a0;
        // snaps to 15° steps near them
        const snap = Math.round(deg / 15) * 15;
        if (Math.abs(deg - snap) < 3) deg = snap;
        xform(d.xf, 0, 0, 1, deg);
        return;
      }
      case "pen":
        d.pts.push(p);
        break;
      case "shape":
      case "measure":
        d.b = p;
        if (d.kind === "measure") onMeasured(measure(page, d.a, d.b).text);
        break;
      case "stroke":
        d.stroke.add({ x: p[0], y: p[1], p: e.pointerType === "pen" ? e.pressure || 0.5 : 1 });
        break;
    }
    setOverlay((n) => n + 1);
  };

  const up = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    window.clearTimeout(longTimer.current);
    const d = drag.current;
    if (!d) return;
    if (d.kind === "two-view" || d.kind === "two-obj") {
      if (pointers.current.size > 0) return; // until the last finger lifts
      if (d.kind === "two-obj") drop();
      drag.current = null;
      interacting.current = false;
      setView((v) => ({ ...v }));
      return;
    }
    drag.current = null;
    interacting.current = false;
    const st = { fill: color, stroke: color, width };
    switch (d.kind) {
      case "pending": {
        // a tap: pick (a second tap on a selected text edits it), or clear; double tap on paper zooms
        const now = Date.now();
        const h = d.hit;
        if (h) {
          if (h.type === "TEXT" && (selection.includes(h.id) || isFlowNode(h) || kind === "doc")) onText(h.id, paragraphAt(h, d.start));
          else if (h.type === "RASTER" && h.psdText && selection.includes(h.id)) onText(h.id, 0);
          // a table's cells are edited with the PC program's table editor (the PC feature screen)
          else if (h.type === "TABLE" && (kind === "doc" || isFlowNode(h) || selection.includes(h.id))) (select([h.id]), onTable(h.id, d.start));
          else select([h.id]);
        } else {
          // another artboard: it becomes the current one where it is, with the object under the finger picked
          const at = boards.find((b) => b.page.id !== page.id && d.start[0] >= b.dx && d.start[1] >= b.dy && d.start[0] <= b.dx + b.page.width && d.start[1] <= b.dy + b.page.height);
          const inHere = d.start[0] >= 0 && d.start[1] >= 0 && d.start[0] <= page.width && d.start[1] <= page.height;
          if (at && !inHere) {
            const n = pickAt(at.page, [d.start[0] - at.dx, d.start[1] - at.dy], 10 / k);
            keepPlace(at);
            S().set({ pageId: at.page.id, selection: n ? [n.id] : [] });
            lastTap.current = null;
            break;
          }
          if (selection.length) select([]);
          else if (lastTap.current && now - lastTap.current.t < 320 && dist(lastTap.current.p, d.screen) < 30) {
            const z = viewRef.current.z > 1.2 ? 1 : 2.5;
            if (z === 1) fit();
            else {
              const pp = d.start;
              setView({ z, x: d.screen[0] - pp[0] * base * z, y: d.screen[1] - pp[1] * base * z });
            }
            lastTap.current = null;
            return;
          }
          if (kind === "pdf" && !page.nodes.some((n) => n.type === "PDF" && n.covers.length)) say(tr("mobile.ed.hint.elevate"));
        }
        lastTap.current = { t: now, p: d.screen };
        break;
      }
      case "pan":
        setView((v) => ({ ...v }));
        break;
      case "move":
      case "scale":
      case "rotate":
        drop();
        break;
      case "pen":
        addPenPath(d.pts, st);
        break;
      case "shape":
        if (tool === "line" && dist(d.a, d.b) * k < 6) break;
        // a drawing (DXF) draws outlines, as AutoCAD's RECTANG / CIRCLE do — a filled shape went out as a HATCH; its
        // 원 is a circle from the centre (where the finger went down) out to the radius, written as a DXF CIRCLE
        if (kind === "cad" && tool === "ellipse") {
          const r = dist(d.a, d.b);
          if (r * k < 3) break;
          addShape("ellipse", [d.a[0] - r, d.a[1] - r], [d.a[0] + r, d.a[1] + r], { fill: null, stroke: color, width });
          break;
        }
        addShape(tool as "rect", d.a, d.b, tool === "line" || kind === "cad" ? { fill: null, stroke: color, width } : { fill: color, stroke: null, width });
        break;
      case "measure":
        onMeasured(measure(page, d.a, d.b).text);
        break;
      case "stroke": {
        const tiles = d.stroke.commit();
        if (tiles)
          S().commit(tr(d.stroke.erase ? "cmd.image.eraser" : "cmd.image.brush"), (doc) => {
            const n = doc.pages.find((p) => p.id === page.id)?.nodes.find((x) => x.id === d.id) as any;
            if (n) n.tiles = tiles;
          });
        break;
      }
    }
    setOverlay((n) => n + 1);
  };

  /** a finger held still on an object: select it and open its properties (also from Android's own long-press, which
   *  cancels the pointer before our timer would fire) */
  function longPress() {
    window.clearTimeout(longTimer.current);
    const d = drag.current;
    if (d?.kind === "pending" && !d.moved && d.hit) {
      select([d.hit.id]);
      drag.current = null;
      navigator.vibrate?.(15);
      onLongPress();
    }
  }

  const cancel = (e: React.PointerEvent) => {
    if (drag.current?.kind === "pending" && !drag.current.moved && Date.now() - drag.current.time > 300) longPress();
    pointers.current.delete(e.pointerId);
    if (pointers.current.size === 0) {
      cancelOne();
      interacting.current = false;
    }
  };

  const d = drag.current;
  return (
    <div className="m-ed-stage" ref={host} onPointerDown={(e) => void down(e)} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} onContextMenu={(e) => (e.preventDefault(), longPress())} data-tool={tool}>
      <canvas ref={cv} style={{ width: size.w, height: size.h }} aria-label={page.name} role="img" />
      <svg className="m-ed-over" width={size.w} height={size.h} aria-hidden>
        {selNodes.map((n) => {
          const b = nodeBounds(n);
          const [x, y] = toScreen([b.x, b.y]);
          return <rect key={n.id} x={x} y={y} width={b.w * k} height={b.h * k} className="m-ed-selrect" />;
        })}
        {handles && (
          <>
            <line x1={handles.rotate[0]} y1={handles.rotate[1]} x2={handles.rotate[0]} y2={handles.rotate[1] + 40} className="m-ed-stem" />
            <circle cx={handles.rotate[0]} cy={handles.rotate[1]} r={12} className="m-ed-handle" />
            <text x={handles.rotate[0]} y={handles.rotate[1] + 5} className="m-ed-handle-ico">⟳</text>
            <circle cx={handles.scale[0]} cy={handles.scale[1]} r={12} className="m-ed-handle" />
          </>
        )}
        {d?.kind === "pen" && <polyline points={d.pts.map((p) => toScreen(p).join(",")).join(" ")} className="m-ed-ink" style={{ stroke: color, strokeWidth: Math.max(1, width * k) }} />}
        {d?.kind === "shape" &&
          (tool === "line" ? (
            <line x1={toScreen(d.a)[0]} y1={toScreen(d.a)[1]} x2={toScreen(d.b)[0]} y2={toScreen(d.b)[1]} className="m-ed-ink" style={{ stroke: color, strokeWidth: Math.max(1, width * k) }} />
          ) : tool === "ellipse" && kind === "cad" ? (
            <circle cx={toScreen(d.a)[0]} cy={toScreen(d.a)[1]} r={dist(toScreen(d.a), toScreen(d.b))} className="m-ed-ink" style={{ stroke: color, strokeWidth: Math.max(1, width * k), fill: "none" }} />
          ) : tool === "ellipse" ? (
            <ellipse cx={(toScreen(d.a)[0] + toScreen(d.b)[0]) / 2} cy={(toScreen(d.a)[1] + toScreen(d.b)[1]) / 2} rx={Math.abs(toScreen(d.b)[0] - toScreen(d.a)[0]) / 2} ry={Math.abs(toScreen(d.b)[1] - toScreen(d.a)[1]) / 2} className="m-ed-ghost" style={{ fill: color }} />
          ) : (
            <rect x={Math.min(toScreen(d.a)[0], toScreen(d.b)[0])} y={Math.min(toScreen(d.a)[1], toScreen(d.b)[1])} width={Math.abs(toScreen(d.b)[0] - toScreen(d.a)[0])} height={Math.abs(toScreen(d.b)[1] - toScreen(d.a)[1])} className="m-ed-ghost" style={{ fill: color }} />
          ))}
        {d?.kind === "measure" && (
          <>
            <line x1={toScreen(d.a)[0]} y1={toScreen(d.a)[1]} x2={toScreen(d.b)[0]} y2={toScreen(d.b)[1]} className="m-ed-rule" />
            <circle cx={toScreen(d.a)[0]} cy={toScreen(d.a)[1]} r={5} className="m-ed-handle" />
            <circle cx={toScreen(d.b)[0]} cy={toScreen(d.b)[1]} r={5} className="m-ed-handle" />
          </>
        )}
      </svg>
      <button className="m-ed-fit" onClick={() => (boards.length && Math.abs(view.z - 1) < 0.01 ? fitAll() : fit())} onPointerDown={(e) => e.stopPropagation()} aria-label={tr("mobile.ed.fit")}>
        {Math.round(view.z * 100)}%
      </button>
    </div>
  );
}

/** Keep a finger's events on the stage while it moves off it (synthetic test events have nothing to capture). */
export function capture(e: React.PointerEvent) {
  try {
    (e.target as Element).setPointerCapture?.(e.pointerId);
  } catch {
    /* not an active pointer */
  }
}

// ───────── sheets ─────────

export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const tr = useT();
  // a sheet opened by a held finger (long press → 속성): the finger lifting sends a click onto the scrim that came up
  // under it — only a press that also went down on the scrim closes it (a slow phone lifted later than any time window)
  const downOnScrim = useRef(false);
  return (
    <div
      className="m-sheet-scrim m-ed-scrim"
      onPointerDown={(e) => (downOnScrim.current = e.target === e.currentTarget)}
      onClick={(e) => {
        if (downOnScrim.current && e.target === e.currentTarget) onClose();
        downOnScrim.current = false;
      }}
    >
      <div className="m-sheet m-ed-sheet" role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="m-ed-sheet-head">
          <h2>{title}</h2>
          <button className="m-icon-btn" onClick={onClose} aria-label={tr("mobile.close")}>
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function ColorRow({ value, onPick, none }: { value: string | null; onPick: (c: string | null) => void; none?: boolean }) {
  const tr = useT();
  return (
    <div className="m-ed-colors" role="radiogroup" aria-label={tr("mobile.ed.color")}>
      {none && (
        <button className={"m-ed-swatch m-ed-none" + (value === null ? " on" : "")} onClick={() => onPick(null)} aria-label={tr("mobile.ed.noColor")} role="radio" aria-checked={value === null} />
      )}
      {PALETTE.map((c) => (
        <button key={c} className={"m-ed-swatch" + (value?.toLowerCase() === c ? " on" : "")} style={{ background: c }} onClick={() => onPick(c)} aria-label={c} role="radio" aria-checked={value?.toLowerCase() === c} />
      ))}
      <label className="m-ed-swatch m-ed-custom" aria-label={tr("mobile.ed.customColor")}>
        <input type="color" value={/^#[0-9a-f]{6}$/i.test(value ?? "") ? value! : "#000000"} onChange={(e) => onPick(e.target.value)} />
      </label>
    </div>
  );
}

/** A slider that makes one undo step when let go. */
function Slider({ label, value, min, max, step = 1, onCommit, unit = "" }: { label: string; value: number; min: number; max: number; step?: number; onCommit: (v: number) => void; unit?: string }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const done = () => v !== value && onCommit(v);
  return (
    <label className="m-ed-row">
      <span>{label}</span>
      <input type="range" min={min} max={max} step={step} value={v} onChange={(e) => setV(Number(e.target.value))} onPointerUp={done} onTouchEnd={done} onKeyUp={done} onBlur={done} />
      <output>
        {Math.round(v)}
        {unit}
      </output>
    </label>
  );
}

function SelectionBar({ page, onProps, onText }: { page: Page; onProps: () => void; onText: (id: string, para: number) => void }) {
  const tr = useT();
  const selection = useStore((s) => s.selection);
  const nodes = page.nodes.filter((n) => selection.includes(n.id));
  const textNode = nodes.length === 1 && (nodes[0].type === "TEXT" || (nodes[0].type === "RASTER" && nodes[0].psdText)) ? nodes[0] : null;
  const fixed = nodes.some((n) => isFlowNode(n));
  return (
    <div className="m-ed-selbar" role="toolbar" aria-label={tr("mobile.ed.selection")}>
      {textNode && (
        <button className="m-chip" onClick={() => onText(textNode.id, 0)}>
          {tr("mobile.ed.editText")}
        </button>
      )}
      {!fixed && (
        <button className="m-chip" onClick={() => duplicateNodes(selection)}>
          {tr("mobile.ed.duplicate")}
        </button>
      )}
      {!fixed && (
        <button className="m-chip m-ed-danger" onClick={() => deleteNodes(selection)}>
          {tr("mobile.ed.delete")}
        </button>
      )}
      <button className="m-chip" onClick={onProps}>
        {tr("mobile.ed.tool.props")}
      </button>
    </div>
  );
}

function PropsSheet(p: {
  page: Page;
  kind: EditKind;
  tool: Tool;
  color: string;
  setColor: (c: string) => void;
  width: number;
  setWidth: (w: number) => void;
  brushSize: number;
  setBrushSize: (w: number) => void;
  onClose: () => void;
  onEditText: (id: string, para: number) => void;
}) {
  const tr = useT();
  const selection = useStore((s) => s.selection);
  const nodes = p.page.nodes.filter((n) => selection.includes(n.id));
  const n = nodes[0];
  const ids = nodes.map((x) => x.id);
  const fixed = nodes.some((x) => isFlowNode(x));
  return (
    <Sheet title={n ? (nodes.length > 1 ? tr("mobile.ed.nSelected", { n: nodes.length }) : n.name) : tr("mobile.ed.tool.props")} onClose={p.onClose}>
      {!n && (
        <>
          <p className="m-sheet-msg">{tr("mobile.ed.noSelection")}</p>
          {(p.tool === "brush" || p.tool === "eraser") && <Slider label={tr("mobile.ed.brushSize")} value={p.brushSize} min={2} max={300} onCommit={p.setBrushSize} unit="px" />}
          <Slider label={tr("mobile.ed.lineWidth")} value={p.width} min={1} max={40} onCommit={p.setWidth} unit="px" />
          <ColorRow value={p.color} onPick={(c) => c && p.setColor(c)} />
        </>
      )}
      {n && (p.tool === "brush" || p.tool === "eraser") && <Slider label={tr("mobile.ed.brushSize")} value={p.brushSize} min={2} max={300} onCommit={p.setBrushSize} unit="px" />}
      {n && (
        <>
          <Slider label={tr("mobile.ed.opacity")} value={Math.round(n.opacity * 100)} min={0} max={100} unit="%" onCommit={(v) => updateNodes(ids, tr("mobile.ed.h.opacity"), (x) => (x.opacity = v / 100))} />
          {(p.kind === "psd" || p.kind === "vector" || p.kind === "design" || (p.kind === "pdf" && p.page.source?.format === "ai")) && (
            // (Photoshop's layer blend; Illustrator's 투명도 패널 blend for a shape)
            <label className="m-ed-row">
              <span>{tr("mobile.ed.blend")}</span>
              <select className="m-select" value={n.blendMode} onChange={(e) => updateNodes(ids, tr("mobile.ed.h.blend"), (x) => (x.blendMode = e.target.value))}>
                {[...new Set([n.blendMode, ...BLENDS])].map((b) => (
                  <option key={b} value={b}>
                    {tr(`mobile.ed.blend.${b}`, undefined, b)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {n.type === "VECTOR" && (
            <>
              <h3 className="m-ed-h3">{tr("mobile.ed.fill")}</h3>
              <ColorRow value={(n as VectorNode).fill} none onPick={(c) => updateNodes(ids, tr("mobile.ed.h.fill"), (x) => x.type === "VECTOR" && (x.fill = c))} />
              <h3 className="m-ed-h3">{tr("mobile.ed.stroke")}</h3>
              <ColorRow value={(n as VectorNode).stroke} none onPick={(c) => updateNodes(ids, tr("mobile.ed.h.stroke"), (x) => x.type === "VECTOR" && (x.stroke = c))} />
              <Slider label={tr("mobile.ed.lineWidth")} value={(n as VectorNode).strokeWidth} min={0} max={60} unit="px" onCommit={(v) => updateNodes(ids, tr("mobile.ed.h.stroke"), (x) => x.type === "VECTOR" && (x.strokeWidth = v))} />
            </>
          )}
          {n.type === "TEXT" && (
            <>
              <h3 className="m-ed-h3">{tr("mobile.ed.textColor")}</h3>
              <ColorRow value={(n as TextNode).paragraphs[0]?.runs[0]?.color ?? null} onPick={(c) => c && wholeText(n as TextNode, { color: c })} />
              <div className="m-sheet-btns">
                <button className="m-btn" onClick={() => wholeText(n as TextNode, { fontSize: -1 })}>
                  A−
                </button>
                <button className="m-btn" onClick={() => wholeText(n as TextNode, { fontSize: 1 })}>
                  A+
                </button>
                <button className="m-btn" onClick={() => wholeText(n as TextNode, { bold: !(n as TextNode).paragraphs[0]?.runs[0]?.bold })}>
                  <b>{tr("mobile.ed.bold")}</b>
                </button>
                <button className="m-btn" onClick={() => p.onEditText(n.id, 0)}>
                  {tr("mobile.ed.editText")}
                </button>
              </div>
            </>
          )}
          {n.type === "RASTER" && n.psdText && (
            <div className="m-sheet-btns">
              <button className="m-btn" onClick={() => p.onEditText(n.id, 0)}>
                {tr("mobile.ed.editText")}
              </button>
            </div>
          )}
          <div className="m-sheet-btns">
            <button className="m-btn" onClick={() => updateNodes(ids, tr("mobile.ed.h.visible"), (x) => (x.visible = !x.visible))}>
              {n.visible ? tr("mobile.ed.hide") : tr("mobile.ed.show")}
            </button>
            <button className="m-btn" onClick={() => updateNodes(ids, tr("mobile.ed.h.lock"), (x) => (x.locked = !x.locked))}>
              {n.locked ? tr("mobile.ed.unlock") : tr("mobile.ed.lock")}
            </button>
            {!fixed && (
              <>
                <button className="m-btn" onClick={() => reorder(ids, "up")}>
                  {tr("mobile.ed.forward")}
                </button>
                <button className="m-btn" onClick={() => reorder(ids, "down")}>
                  {tr("mobile.ed.backward")}
                </button>
                <button className="m-btn" onClick={() => duplicateNodes(ids)}>
                  {tr("mobile.ed.duplicate")}
                </button>
                <button
                  className="m-btn m-ed-danger"
                  onClick={() => {
                    deleteNodes(ids);
                    p.onClose();
                  }}
                >
                  {tr("mobile.ed.delete")}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}

/** A format for every run of a text object (font size ±1 step = relative). */
function wholeText(n: TextNode, patch: { color?: string; bold?: boolean; fontSize?: number }) {
  updateNodes([n.id], t("mobile.ed.h.textFormat"), (x: TextNode) => {
    for (const para of x.paragraphs)
      for (const r of para.runs) {
        if (patch.color) r.color = patch.color;
        if (patch.bold !== undefined) r.bold = patch.bold;
        if (patch.fontSize) r.fontSize = Math.max(4, Math.round(r.fontSize * (patch.fontSize > 0 ? 1.12 : 1 / 1.12) * 10) / 10);
      }
  });
}

function LayersSheet({ page, kind, onClose }: { page: Page; kind: EditKind; onClose: () => void }) {
  const tr = useT();
  const selection = useStore((s) => s.selection);
  const [cad, setCad] = useState<typeof import("../../cad/layers") | null>(null);
  useEffect(() => {
    if (kind === "cad") void import("../../cad/layers").then(setCad);
  }, [kind]);
  if (kind === "cad") {
    const rows = cad ? cad.cadPanelModel(page).filter((r): r is import("../../cad/layers").CadLayerRow => r.kind === "layer") : [];
    return (
      <Sheet title={tr("mobile.ed.cadLayers", { n: rows.length })} onClose={onClose}>
        <ul className="m-ed-layers">
          {rows.map((r) => (
            <li key={r.id} className={r.on ? "" : "off"}>
              <button className="m-ed-eye" onClick={() => cad!.setLayerOn(page, r.id, !r.on)} aria-label={tr(r.on ? "mobile.ed.hide" : "mobile.ed.show")} aria-pressed={r.on}>
                <Eye on={r.on} />
              </button>
              <label className="m-ed-swatch m-ed-custom m-ed-layer-color" style={{ background: r.color }} aria-label={tr("mobile.ed.layerColor", { name: r.name })}>
                <input type="color" value={/^#[0-9a-f]{6}$/i.test(r.color) ? r.color : "#000000"} onChange={(e) => cad!.setLayerColor(page, r.id, e.target.value)} />
              </label>
              <span className="m-ed-lname">
                {r.name}
                <small>{tr("mobile.ed.nObjects", { n: r.count })}</small>
              </span>
              <button className="m-ed-eye" onClick={() => cad!.setLayerLocked(page, r.id, !r.locked)} aria-label={tr(r.locked ? "mobile.ed.unlock" : "mobile.ed.lock")} aria-pressed={r.locked}>
                <Icon name={r.locked ? "lock" : "unlock"} />
              </button>
            </li>
          ))}
        </ul>
      </Sheet>
    );
  }
  // objects top first, under their folders
  const groups = new Map((page.groups ?? []).map((g) => [g.id, g]));
  const rows = [...page.nodes].reverse().filter((n) => !isFlowNode(n));
  let lastGroup: string | undefined;
  return (
    <Sheet title={tr("mobile.ed.layersN", { n: rows.length })} onClose={onClose}>
      <ul className="m-ed-layers">
        {rows.map((n) => {
          const g = n.groupId ? groups.get(n.groupId) : undefined;
          const head = g && g.id !== lastGroup ? g : null;
          lastGroup = g?.id;
          return [
            head && (
              <li key={"g" + head.id} className={"m-ed-group" + (head.visible ? "" : " off")}>
                <button className="m-ed-eye" onClick={() => updateGroup(head.id, tr("mobile.ed.h.visible"), (x) => (x.visible = !x.visible))} aria-label={tr(head.visible ? "mobile.ed.hide" : "mobile.ed.show")} aria-pressed={head.visible}>
                  <Eye on={head.visible} />
                </button>
                <span className="m-ed-lname">▾ {head.name}</span>
                <button className="m-ed-eye" onClick={() => updateGroup(head.id, tr("mobile.ed.h.lock"), (x) => (x.locked = !x.locked))} aria-pressed={head.locked} aria-label={tr(head.locked ? "mobile.ed.unlock" : "mobile.ed.lock")}>
                  <Icon name={head.locked ? "lock" : "unlock"} />
                </button>
              </li>
            ),
            <li key={n.id} className={(selection.includes(n.id) ? "on " : "") + (n.visible ? "" : "off ") + (g ? "m-ed-in" : "")}>
              <button className="m-ed-eye" onClick={() => updateNodes([n.id], tr("mobile.ed.h.visible"), (x) => (x.visible = !x.visible))} aria-label={tr(n.visible ? "mobile.ed.hide" : "mobile.ed.show")} aria-pressed={n.visible}>
                <Eye on={n.visible} />
              </button>
              <button className="m-ed-lname" onClick={() => select([n.id])}>
                {n.name || n.type}
                <small>
                  {tr(`mobile.ed.type.${n.type}`, undefined, n.type)}
                  {n.opacity < 1 ? ` · ${Math.round(n.opacity * 100)}%` : ""}
                  {n.blendMode !== "NORMAL" ? ` · ${tr(`mobile.ed.blend.${n.blendMode}`, undefined, n.blendMode)}` : ""}
                </small>
              </button>
              <button className="m-ed-eye" onClick={() => reorder([n.id], "up")} aria-label={tr("mobile.ed.forward")}>
                ▲
              </button>
              <button className="m-ed-eye" onClick={() => reorder([n.id], "down")} aria-label={tr("mobile.ed.backward")}>
                ▼
              </button>
              <button className="m-ed-eye" onClick={() => updateNodes([n.id], tr("mobile.ed.h.lock"), (x) => (x.locked = !x.locked))} aria-pressed={n.locked} aria-label={tr(n.locked ? "mobile.ed.unlock" : "mobile.ed.lock")}>
                <Icon name={n.locked ? "lock" : "unlock"} />
              </button>
            </li>,
          ];
        })}
      </ul>
    </Sheet>
  );
}

/**
 * Typing a paragraph (or a PSD text layer): the system keyboard in a plain text field — Hangul composes there as in any
 * app, and nothing is written into the document until "done" (one undo step). Bold · size · colour apply to the
 * selected characters (none selected: the whole paragraph).
 */
function TextSheet({ page, id, para, isNew, atStart, color, finishRef, onClose, onNext, say }: { finishRef?: { current: (() => Promise<void>) | null }; page: Page; id: string; para: number; isNew?: boolean; atStart?: number; color: string; onClose: () => void; onNext?: (at: { pageId: string; nodeId: string; para: number }, caret: number) => void; say?: (m: string) => void }) {
  const tr = useT();
  const node = page.nodes.find((n) => n.id === id);
  const psd = node?.type === "RASTER" && node.psdText ? node : null;
  const initial = node?.type === "TEXT" ? paragraphText(node, para) : psd ? psd.psdText!.text : "";
  const [text, setText] = useState(initial);
  const [p, setP] = useState(para);
  // where this paragraph is (the keyboard leaves little of the page in view: QA ux-audit 10 — 위치 파악 어려움)
  const pageNo = useStore((s) => s.doc.pages.filter((x) => x.kind === page.kind).findIndex((x) => x.id === page.id) + 1);
  const field = useRef<HTMLTextAreaElement>(null);
  /** typing on the page: the paragraph's runs as they look (contenteditable), redrawn when ver changes */
  const rich = useRef<HTMLDivElement>(null);
  const [ver, setVer] = useState(0);
  const [fit, setFit] = useState(1);
  const pendingSel = useRef<[number, number] | null>(null);
  /** the paragraph the on-page field shows now */
  const shownPara = useRef(-1);
  const live = useRef(0);
  /** the history before this edit: everything typed and formatted here becomes one undo step */
  const start = useRef({ past: useStore.getState().past.length, doc: useStore.getState().doc });
  const composing = useRef(false);
  const [kb, setKb] = useState(0);

  // keep the field above the keyboard (visual viewport: the part of the page the keyboard leaves visible)
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const on = () => setKb(Math.max(0, window.innerHeight - vv.height - vv.offsetTop));
    on();
    vv.addEventListener("resize", on);
    vv.addEventListener("scroll", on);
    return () => {
      vv.removeEventListener("resize", on);
      vv.removeEventListener("scroll", on);
    };
  }, []);
  /** the paragraph Enter made: typing goes on at once at its start (the keyboard stays up, no letter is lost) */
  const continuing = useRef(atStart !== undefined);
  useLayoutEffect(() => {
    if (!continuing.current) return;
    const el = field.current;
    if (el) (el.focus(), el.setSelectionRange(atStart ?? 0, atStart ?? 0), (continuing.current = false));
  }, []);
  useEffect(() => {
    if (atStart !== undefined) return;
    window.setTimeout(() => {
      const el = field.current;
      if (!el) return;
      el.focus();
      // the caret at the end of the paragraph, where typing usually continues
      el.setSelectionRange(el.value.length, el.value.length);
    }, 80);
    window.setTimeout(() => {
      const r = rich.current;
      if (!r) return;
      r.focus();
      const n = fieldText(r).length;
      setOffsets(r, n, n);
    }, 80);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const commitText = () => {
    if (node?.type === "TEXT" && text !== paragraphText(node, p)) editParagraph(id, p, { text });
  };
  // A list item's number ("2) ", "• ") is drawn before the on-page field, not in it (Word: the number is not text):
  // the caret cannot go before or into it, typing at the start goes after it, a selection or a format never takes it.
  // The paragraph's own text (and every offset given to the page) still starts with it — the field's letters and
  // offsets are those after the number (QA p-doc-list-start: typed before "2)", the number was saved as letters).
  const markerNow = () => {
    const cur = useStore.getState().doc.pages.find((x) => x.id === page.id)?.nodes.find((n) => n.id === id);
    return cur?.type === "TEXT" ? paragraphMarker(cur, p) : "";
  };
  /** the paragraph's text: its number and the field's letters */
  const richText = (r: HTMLElement) => markerNow() + fieldText(r);
  /** the field's selection in the paragraph's offsets (after the number) */
  const richSel = (r: HTMLElement): [number, number] => {
    const m = markerNow().length;
    const [a, b] = getOffsets(r);
    return [a + m, b + m];
  };
  const setRichSel = (r: HTMLElement, a: number, b: number) => {
    const m = markerNow().length;
    setOffsets(r, Math.max(0, a - m), Math.max(0, b - m));
  };
  /** Backspace at the start of a list item's text (Word): the number goes, the paragraph leaves the list */
  const atListStart = () => {
    const r = rich.current;
    if (!r || composing.current || node?.type !== "TEXT" || !markerNow()) return false;
    const [a, b] = getOffsets(r);
    return a === 0 && b === 0;
  };
  const dropNumber = () => {
    const r = rich.current;
    if (!r) return;
    window.clearTimeout(live.current);
    editParagraph(id, p, { text: richText(r) });
    if (!leaveList(id, p)) return;
    const cur = useStore.getState().doc.pages.find((x) => x.id === page.id)?.nodes.find((n) => n.id === id);
    if (cur?.type === "TEXT") setText(paragraphText(cur, p));
    pendingSel.current = [0, 0];
    setVer((v) => v + 1);
  };
  /** (Android's keyboard deletes with beforeinput, no Backspace key event) */
  const onBeforeInputRef = useRef<(e: InputEvent) => void>(() => {});
  onBeforeInputRef.current = (e: InputEvent) => {
    if (e.inputType === "deleteContentBackward" && atListStart()) (e.preventDefault(), dropNumber());
  };
  const squash = () => {
    const s0 = start.current;
    const s = useStore.getState();
    if (s.doc !== s0.doc && s.past.length > s0.past) useStore.setState({ past: [...s.past.slice(0, s0.past), { doc: s0.doc, label: t("mobile.ed.h.text") }] });
  };
  useEffect(() => () => squash(), []);
  const onRichInput = () => {
    const r = rich.current;
    if (!r) return;
    const v = richText(r);
    setText(v);
    window.clearTimeout(live.current);
    // into the page a moment after the last key: it re-flows, the paragraph's box (and what is below) follow
    live.current = window.setTimeout(() => {
      live.current = 0;
      editParagraph(id, p, { text: v });
    }, 120);
  };
  const finish = async () => {
    window.clearTimeout(live.current);
    if (psd) {
      const { applyPsdText } = await import("../../psdText/psdTextRender");
      if (text !== psd.psdText!.text) applyPsdText(page.id, id, { text });
    } else commitText();
    // an empty new text box is not kept
    const now = useStore.getState().doc.pages.find((x) => x.id === page.id)?.nodes.find((n) => n.id === id);
    if (isNew && now?.type === "TEXT" && !now.paragraphs.some((q) => q.runs.some((r) => r.text.trim()))) deleteNodes([id]);
    squash();
    onClose();
  };
  useBackClose(true, () => void finish());
  useLayoutEffect(() => {
    if (!finishRef) return;
    finishRef.current = finish;
    return () => void (finishRef.current = null);
  });

  const fmt = async (patch: { bold?: boolean; italic?: boolean; underline?: boolean; fontSize?: number; color?: string }) => {
    if (composing.current) return;
    if (psd) {
      const { applyPsdText } = await import("../../psdText/psdTextRender");
      const s = psd.psdText!;
      applyPsdText(page.id, id, { text, ...(patch.color ? { color: patch.color } : {}), ...(patch.fontSize ? { size: Math.max(1, Math.round(s.size * (patch.fontSize > 0 ? 1.12 : 1 / 1.12))) } : {}) });
      return;
    }
    if (node?.type !== "TEXT") return;
    window.clearTimeout(live.current);
    commitText();
    const el = field.current;
    const [a, b] = rich.current ? richSel(rich.current) : [el?.selectionStart ?? 0, el?.selectionEnd ?? 0];
    const cur = useStore.getState().doc.pages.find((x) => x.id === page.id)?.nodes.find((n) => n.id === id) as TextNode | undefined;
    // (nothing selected: the whole paragraph's text — after its number, which keeps its own look)
    const m = rich.current ? markerNow().length : 0;
    const [fa, fb] = a >= b && m && cur?.type === "TEXT" ? [m, paragraphText(cur, p).length] : [a, b];
    const run = cur?.paragraphs[p]?.runs.find((r) => r.text) ?? cur?.paragraphs[p]?.runs[0];
    const size = run ? Math.max(4, Math.round(run.fontSize * (patch.fontSize ? (patch.fontSize > 0 ? 1.12 : 1 / 1.12) : 1) * 10) / 10) : undefined;
    const flags = { ...(patch.bold !== undefined ? { bold: patch.bold } : {}), ...(patch.italic !== undefined ? { italic: patch.italic } : {}), ...(patch.underline !== undefined ? { underline: patch.underline } : {}) };
    editParagraph(id, p, { format: { a: fa, b: fb, patch: { ...flags, ...(patch.fontSize ? { fontSize: size } : {}), ...(patch.color ? { color: patch.color } : {}) } } }, t("mobile.ed.h.textFormat"));
    window.setTimeout(() => el?.setSelectionRange(a, b), 0);
    if (rich.current) (pendingSel.current = [a, b]), setVer((v) => v + 1);
  };
  /** the run at the start of the selection (whether 굵게 · 기울임 · 밑줄 is on there: the chip turns it off) */
  const runAtSel = (): TextRun | null => {
    const cur = useStore.getState().doc.pages.find((x) => x.id === page.id)?.nodes.find((n) => n.id === id);
    if (cur?.type !== "TEXT") return null;
    const el = field.current;
    const [a] = rich.current ? richSel(rich.current) : [el?.selectionStart ?? 0];
    let at = 0;
    for (const r of cur.paragraphs[p]?.runs ?? []) {
      if (r.text && a < at + r.text.length) return r;
      at += r.text.length;
    }
    return cur.paragraphs[p]?.runs.find((r) => r.text) ?? null;
  };
  /** the paragraph's alignment (Word / 한글's 왼쪽 · 가운데 · 오른쪽 맞춤) */
  const align = (a: "LEFT" | "CENTER" | "RIGHT") => {
    if (node?.type !== "TEXT" || composing.current) return;
    window.clearTimeout(live.current);
    commitText();
    if (alignParagraph(id, p, a)) setVer((v) => v + 1);
  };
  /** 메모: a comment on the selected words (nothing selected: the paragraph), its text asked for */
  const comment = async () => {
    if (node?.type !== "TEXT" || composing.current) return;
    window.clearTimeout(live.current);
    commitText();
    const el = field.current;
    let [a, b] = rich.current ? richSel(rich.current) : [el?.selectionStart ?? 0, el?.selectionEnd ?? 0];
    const v = await ask({ title: tr("mobile.of.comment"), message: tr(a < b ? "mobile.of.commentOnSel" : "mobile.of.commentOnPara"), multiline: true, okLabel: tr("mobile.of.commentOk") });
    if (v == null || !v.trim()) return;
    // (on the paragraph: its text after the number)
    const m = rich.current ? markerNow().length : 0;
    if (a >= b && m && node.type === "TEXT") [a, b] = [m, text.length];
    if (commentParagraph(id, p, a, b, v)) say?.(tr("mobile.of.commented"));
  };
  /** Enter: the paragraph is split at the caret and typing goes on in the new one (it may flow onto the next page) */
  const newPara = () => {
    if (node?.type !== "TEXT" || composing.current || !onNext) return;
    window.clearTimeout(live.current);
    const r = rich.current;
    const v = r ? richText(r) : text;
    if (v !== paragraphText(node, p)) editParagraph(id, p, { text: v });
    const el = field.current;
    const [, b] = r ? richSel(r) : [0, el?.selectionEnd ?? v.length];
    const made = splitParagraphAt(id, p, b);
    squash();
    const at = made ? findParagraph(made.id) : null;
    // (typing goes on after the next item's number — it went in front of it, and the number was saved as letters)
    if (at) onNext(at, made!.caret);
  };
  const paraCount = node?.type === "TEXT" ? node.paragraphs.length : 1;
  // where this paragraph is on the page: counted over every text on it, in page order (1쪽 · 문단 5/21)
  const texts = page.nodes.filter((n): n is TextNode => n.type === "TEXT");
  const before = texts.slice(0, Math.max(0, texts.findIndex((n) => n.id === id))).reduce((s, n) => s + n.paragraphs.length, 0);
  const pageParas = texts.reduce((s, n) => s + n.paragraphs.length, 0);
  const step = (dir: number) => {
    commitText();
    const cur = useStore.getState().doc.pages.find((x) => x.id === page.id)?.nodes.find((n) => n.id === id);
    if (cur?.type !== "TEXT") return;
    const np = Math.max(0, Math.min(cur.paragraphs.length - 1, p + dir));
    window.clearTimeout(live.current);
    setP(np);
    setText(paragraphText(cur, np));
    setVer((v) => v + 1);
  };
  const firstRun = node?.type === "TEXT" ? node.paragraphs[p]?.runs[0] : null;

  // on the page: the paragraph's own box on screen (its lines, the text box's width), in its font at this zoom
  const [, setTick] = useState(0);
  const bar = useRef<HTMLDivElement>(null);
  const vs = viewState.current;
  const T = node?.type === "TEXT" ? node.transform : null;
  const inPlace = !!(node?.type === "TEXT" && vs && T && !T.rotation);
  let box: { left: number; top: number; width: number; height: number; font: number; line: number } | null = null;
  if (inPlace && node?.type === "TEXT" && vs && T) {
    const lines = layoutText(node).lines.filter((l) => l.paragraph === p);
    const y0 = lines.length ? Math.min(...lines.map((l) => l.y)) : 0;
    const y1 = lines.length ? Math.max(...lines.map((l) => l.y + l.height)) : (firstRun?.fontSize ?? 12) * 1.4;
    const sx = T.scale, sy = T.scaleY ?? T.scale;
    const k = vs.k;
    box = {
      left: vs.left + vs.vx + T.x * k,
      top: vs.top + vs.vy + (T.y + y0 * sy) * k,
      width: Math.max(80, node.width * sx * k),
      height: Math.max(24, (y1 - y0) * sy * k),
      font: Math.max(8, (firstRun?.fontSize ?? 12) * sy * k),
      line: lines[0] ? (lines[0].height * sy * k) : 0,
    };
  }
  // follow the page when it moves (pinch, pan, the keyboard's nudge below)
  useEffect(() => {
    if (!inPlace) return;
    let raf = 0;
    let last = "";
    const loop = () => {
      const v = viewState.current;
      const key = v ? `${v.k}:${v.vx}:${v.vy}` : "";
      if (key !== last) (last = key), setTick((n) => n + 1);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [inPlace]);
  useLayoutEffect(() => {
    const r = rich.current;
    if (!r || !inPlace || !box) return;
    // (never under the keyboard's composition: a 한글 syllable being made would break)
    if (composing.current) return;
    // drawn again while the person types (the type shrinking to fit, the page re-flowing): the caret stays where it
    // was — it jumped to the start, and what was typed next went in front of the paragraph
    const keep = document.activeElement === r && !pendingSel.current ? richSel(r) : null;
    let cur = useStore.getState().doc.pages.find((x) => x.id === page.id)?.nodes.find((n) => n.id === id);
    if (cur?.type !== "TEXT") return;
    // letters typed in the last moment (they reach the page 120 ms after the last key) go in before the field is drawn
    // again — the field shrinking its type as the paragraph grows a line used to drop them (QA p-doc-hwpx-format)
    if (shownPara.current === p && text !== paragraphText(cur, p) && richText(r) === text) {
      window.clearTimeout(live.current);
      pendingSel.current ??= richSel(r);
      editParagraph(id, p, { text });
      cur = useStore.getState().doc.pages.find((x) => x.id === page.id)?.nodes.find((n) => n.id === id);
      if (cur?.type !== "TEXT") return;
    }
    shownPara.current = p;
    const k = (T!.scaleY ?? T!.scale) * (viewState.current?.k ?? 1) * fit;
    const runs = cur.paragraphs[p]?.runs ?? [];
    const mk = paragraphMarker(cur, p);
    // the number before the field (::before, theme.css), in its own run's look; the field holds the text after it
    if (mk) {
      const mr = runs.find((x) => x.text) ?? runs[0];
      r.dataset.mk = mk;
      r.style.setProperty("--m-mk-font", `"${mr?.fontFamily ?? ""}", var(--m-font)`);
      r.style.setProperty("--m-mk-size", `${Math.max(6, (mr?.fontSize ?? 12) * k).toFixed(2)}px`);
      r.style.setProperty("--m-mk-color", mr?.color || "#000");
      r.style.setProperty("--m-mk-weight", mr?.bold ? "700" : "400");
    } else delete r.dataset.mk;
    r.innerHTML = runsHtml(mk ? sliceRuns(runs as TextRun[], mk.length, paragraphText(cur, p).length) : runs, k);
    if (!r.dataset.bk) {
      r.dataset.bk = "1";
      r.addEventListener("beforeinput", (e) => onBeforeInputRef.current(e as InputEvent));
    }
    if (pendingSel.current) {
      setRichSel(r, ...pendingSel.current);
      pendingSel.current = null;
    } else if (continuing.current) {
      continuing.current = false;
      r.focus();
      setRichSel(r, atStart ?? 0, atStart ?? 0);
    } else if (keep) setRichSel(r, ...keep);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ver, p, fit, inPlace]);
  // the phone's fonts wrap a little wider than the page's: shrink the overlay's type until it fits the paragraph's
  // own lines (it never spills over the next paragraph; what is below moves as the page re-flows)
  useLayoutEffect(() => {
    const r = rich.current;
    if (!r || !box) return;
    if (r.scrollHeight > r.clientHeight + 2 && fit > 0.7) setFit((f) => Math.round(f * 0.96 * 1000) / 1000);
  });
  // the field as tall as its text (the phone's font wraps a little differently from the page's)
  useEffect(() => {
    const el = field.current;
    if (!inPlace || !el || !box) return;
    el.style.height = "auto";
    el.style.height = Math.max(box.height + 8, el.scrollHeight) + "px";
  });
  // the keyboard came up (or the text grew): keep the paragraph between the top bar and the format bar
  useEffect(() => {
    if (!inPlace || !box) return;
    const el = field.current;
    const vv = window.visualViewport;
    const visible = (vv ? vv.height + vv.offsetTop : window.innerHeight) - kb - (bar.current?.offsetHeight ?? 0) - 8;
    const caretBottom = Math.min(box.top + (el?.offsetHeight ?? box.height), box.top + box.height + 400);
    const topLimit = 64;
    let dy = 0;
    if (caretBottom > visible) dy = visible - caretBottom;
    else if (box.top < topLimit) dy = topLimit - box.top;
    if (Math.abs(dy) > 2) window.dispatchEvent(new CustomEvent(PAN_EVENT, { detail: dy }));
  });

  return (
    <>
      {inPlace && box && (
        <div
          ref={rich}
          className="m-field m-ed-inplace"
          contentEditable
          suppressContentEditableWarning
          spellCheck={false}
          role="textbox"
          aria-multiline="true"
          aria-label={tr("mobile.ed.editText")}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => {
            composing.current = false;
            onRichInput();
          }}
          onInput={() => !composing.current && onRichInput()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Backspace" && atListStart()) return void (e.preventDefault(), dropNumber());
            if (e.key !== "Enter") return;
            e.preventDefault();
            newPara();
          }}
          style={{
            left: box.left - 3,
            top: box.top - 3,
            width: box.width + 6,
            height: box.height + 6,
            lineHeight: box.line ? box.line * fit + "px" : 1.4,
            background: page.background || "#ffffff",
          }}
        />
      )}
    <div ref={bar} className={"m-ed-textsheet" + (inPlace ? " m-ed-textsheet-bar" : "")} style={{ bottom: kb }} role="dialog" aria-label={tr("mobile.ed.editText")}>
      <p className="m-ed-textpos m-ed-where" aria-live="polite">
        <Icon name="page" />
        {pageParas > 1 && node?.type === "TEXT" ? tr("mobile.ed.where", { page: pageNo, n: before + p + 1, total: pageParas }) : tr("mobile.ed.wherePage", { page: pageNo })}
      </p>
      <div className="m-ed-fmt" role="toolbar">
        <button className="m-chip" onPointerDown={(e) => e.preventDefault()} onClick={() => void fmt({ bold: !firstRun?.bold })} aria-label={tr("mobile.ed.bold")}>
          <b>B</b>
        </button>
        {node?.type === "TEXT" && (
          <>
            <button className="m-chip" onPointerDown={(e) => e.preventDefault()} onClick={() => void fmt({ italic: !runAtSel()?.italic })} aria-label={tr("mobile.of.italic")}>
              <i>I</i>
            </button>
            <button className="m-chip" onPointerDown={(e) => e.preventDefault()} onClick={() => void fmt({ underline: !runAtSel()?.underline })} aria-label={tr("mobile.of.underline")}>
              <u>U</u>
            </button>
          </>
        )}
        <button className="m-chip" onPointerDown={(e) => e.preventDefault()} onClick={() => void fmt({ fontSize: -1 })} aria-label={tr("mobile.ed.smaller")}>
          A−
        </button>
        <button className="m-chip" onPointerDown={(e) => e.preventDefault()} onClick={() => void fmt({ fontSize: 1 })} aria-label={tr("mobile.ed.bigger")}>
          A+
        </button>
        {PALETTE.slice(0, 5).map((c) => (
          <button key={c} className="m-ed-swatch m-ed-swatch-s" style={{ background: c }} onPointerDown={(e) => e.preventDefault()} onClick={() => void fmt({ color: c })} aria-label={c} />
        ))}
        {node?.type === "TEXT" && (
          <>
            {(["LEFT", "CENTER", "RIGHT"] as const).map((a) => (
              <button key={a} className={"m-chip" + (node.paragraphs[p]?.align === a ? " on" : "")} aria-pressed={node.paragraphs[p]?.align === a} onPointerDown={(e) => e.preventDefault()} onClick={() => align(a)} aria-label={tr(`mobile.of.align.${a}`)}>
                <Icon name={a === "LEFT" ? "alignLeft" : a === "CENTER" ? "alignCenter" : "alignRight"} />
              </button>
            ))}
            {page.kind === "DOCUMENT" && (
              <button className="m-chip" onPointerDown={(e) => e.preventDefault()} onClick={() => void comment()} aria-label={tr("mobile.of.comment")}>
                <Icon name="comment" />
              </button>
            )}
          </>
        )}
        {paraCount > 1 && (
          <>
            <button className="m-chip" onPointerDown={(e) => e.preventDefault()} onClick={() => step(-1)} disabled={p <= 0} aria-label={tr("mobile.ed.prevPara")}>
              <Icon name="up" />
            </button>
            <button className="m-chip" onPointerDown={(e) => e.preventDefault()} onClick={() => step(1)} disabled={p >= paraCount - 1} aria-label={tr("mobile.ed.nextPara")}>
              <Icon name="down" />
            </button>
          </>
        )}
      </div>
      <div className={"m-ed-textrow" + (inPlace ? " m-ed-textrow-done" : "")}>
        {!inPlace && (
        <textarea
          ref={field}
          className="m-field m-ed-textarea"
          value={text}
          rows={Math.min(6, Math.max(2, Math.ceil(text.length / 28)))}
          aria-label={tr("mobile.ed.editText")}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => (composing.current = false)}
          onChange={(e) => setText(psd ? e.target.value : e.target.value.replace(/\n/g, " "))}
          onKeyDown={(e) => {
            if (psd || e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            newPara();
          }}
          style={{ color: node?.type === "TEXT" ? undefined : color }}
        />
        )}
        <button className="m-btn m-btn-primary" onClick={() => void finish()}>
          {tr("mobile.ed.done")}
        </button>
      </div>
    </div>
    </>
  );
}

function SaveSheet({ session, doc, onClose, onResult, onSavedFile, say, setBusy, onSaved }: { session: EditSession; doc: MobileDoc; onClose: () => void; onResult: (d: MobileDoc) => void; onSavedFile?: (d: MobileDoc) => void; say: (m: string) => void; setBusy: (s: string | null) => void; onSaved: (s: EditSession) => void }) {
  const tr = useT();
  const pageId = useStore((s) => s.pageId);
  const sdoc = useStore((s) => s.doc);
  const [targets, setTargets] = useState<SaveTarget[]>([]);
  const [out, setOut] = useState<{ kind: SaveKind; name: string; bytes: Uint8Array; note?: string } | null>(null);
  /** 3 저장: saved — the name and where it went */
  const [done, setDone] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [writable, setWritable] = useState(false);
  useEffect(() => {
    void saveTargets(sdoc.pages.find((p) => p.id === pageId)).then(setTargets);
    void canOverwrite(doc.path).then(setWritable);
  }, [sdoc, pageId, doc.path]);
  const make = async (k: SaveKind) => {
    setBusy(tr("mobile.working"));
    const asked: string[] = [];
    try {
      const r = await produce(k, session, (msg) => (asked.push(msg.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2)).join(" · ") || msg.split("\n")[0]), true));
      setOut({ kind: k, ...r, note: [r.note, ...asked].filter(Boolean).join(" · ") || undefined });
    } catch (e: any) {
      say(tr("mobile.failed", { error: e?.message ?? String(e) }));
    } finally {
      setBusy(null);
    }
  };
  const savedAs = (o: { kind: SaveKind; bytes: Uint8Array; name: string }, overwrote: boolean) => {
    // the document now matches a saved file: leaving does not ask again (a file in the original format counts)
    if (o.kind === "same" || o.kind === "omw") onSaved(Object.assign(session, { loaded: useStore.getState().doc, ...(overwrote ? { original: o.bytes } : {}) }));
    // the phone's viewer (and its 공유) now has the saved file, not the one opened before the edits
    if (o.kind === "same") onSavedFile?.({ name: o.name, bytes: o.bytes, origin: "opened", path: overwrote ? doc.path : null });
    void Promise.all([import("../../../io/journal"), import("../../../core/sessions")]).then(([j, ss]) => j.journalClear(ss.activeSessionId()).catch(() => {}));
  };
  const origExt = doc.name.split(".").pop()?.toLowerCase();
  const same = targets.filter((x) => x.kind === "same");
  // 형식 바꾸기 first (한글 · Word · PDF …), pictures and the work file folded under them — except the pictures a
  // picture or design program saves most (Photoshop: PNG · JPG; Illustrator: SVG · PNG), shown first, not folded
  const PICTURES = ["png", "jpg", "svg", "omw"];
  const ORDER = ["hwpx", "docx", "pdf", "pptx", "xlsx", "csv", "odt", "dxf"];
  const shown = sdoc.pages.find((p) => p.id === pageId) ?? sdoc.pages[0];
  const editKind = editKindOf(shown);
  const up: string[] = editKind === "psd" ? ["png", "jpg"] : editKind === "vector" || editKind === "design" || shown?.source?.format === "ai" ? ["svg", "png"] : [];
  const folded = PICTURES.filter((k) => !up.includes(k));
  const rank = (k: string) => (up.includes(k) ? up.indexOf(k) - up.length : ORDER.indexOf(k));
  const others = targets.filter((x) => x.kind !== "same" && !folded.includes(x.kind)).sort((a, b) => rank(a.kind) - rank(b.kind));
  const pictures = targets.filter((x) => folded.includes(x.kind));
  const target = (x: SaveTarget) => (
    <li key={x.kind}>
      <button className={"m-tool" + (x.kind === "same" ? " m-ed-keep" : "")} disabled={!!x.why} onClick={() => void make(x.kind)}>
        <span className="m-tool-icon" aria-hidden>
          {x.kind === "same" ? <Icon name="save" /> : <KindIcon kind={kindOf("x." + (EXT_OF[x.kind] ?? x.kind))} />}
        </span>
        <span className="m-tool-text">
          <b>{x.label}</b>
          {x.kind === "same" && !x.why && <small>{tr("mobile.v2.keepFormat")}</small>}
          {x.why && <small className="m-ed-why">{x.why}</small>}
        </span>
      </button>
    </li>
  );
  return (
    <Sheet title={out ? out.name : tr("mobile.ed.saveTitle")} onClose={onClose}>
      <ol className="m-steps" aria-hidden>
        <li className={out ? "done" : "on"}>{tr("mobile.v2.step1")}</li>
        <li className={done ? "done" : out ? "on" : ""}>{tr("mobile.v2.step2")}</li>
        <li className={done ? "on" : ""}>{tr("mobile.v2.step3")}</li>
      </ol>
      {!out && (
        <>
          <ul className="m-ed-targets">{same.map(target)}</ul>
          {others.length > 0 && <h3 className="m-label">{tr("mobile.v2.otherFormats")}</h3>}
          <ul className="m-ed-targets">{others.map(target)}</ul>
          {pictures.length > 0 && (
            <button className="m-ed-fold" aria-expanded={more} onClick={() => setMore((v) => !v)}>
              {tr("mobile.v2.pictures")}
              <Icon name="next" className="m-ed-fold-chev" />
            </button>
          )}
          {more && <ul className="m-ed-targets">{pictures.map(target)}</ul>}
        </>
      )}
      {out && done && (
        <div className="m-ed-done" role="status">
          <span className="m-ed-done-mark">
            <Icon name="check" />
          </span>
          <b>{tr("mobile.v2.savedTitle")}</b>
          <p className="m-ed-path">
            <span>{tr(isTauriApp() ? "mobile.v2.pathApp" : "mobile.v2.pathWeb")}</span>
            <span aria-hidden> / </span>
            <b>{done}</b>
          </p>
          <div className="m-sheet-btns">
            <button className="m-btn" onClick={() => void shareFile(out.name, out.bytes)}>
              {tr("mobile.share")}
            </button>
            <button className="m-btn m-btn-primary" onClick={onClose}>
              {tr("mobile.v2.done")}
            </button>
          </div>
        </div>
      )}
      {out && !done && (
        <>
          <div className="m-ed-made">
            <KindIcon kind={kindOf(out.name)} />
            <span>
              <b>{out.name}</b>
              <small>
                {(out.bytes.length / 1024).toFixed(0)} KB{out.note ? " · " + out.note : ""}
              </small>
            </span>
          </div>
          <p className="m-ed-dest">
            <Icon name="save" />
            {tr(isTauriApp() ? "mobile.v2.whereApp" : "mobile.v2.whereWeb")}
          </p>
          <div className="m-sheet-btns">
            <button
              className="m-btn m-btn-primary"
              onClick={async () => {
                try {
                  if (await saveCopy(out.name, out.bytes)) {
                    savedAs(out, false);
                    setDone(out.name);
                  }
                } catch (e: any) {
                  say(tr("mobile.failed", { error: e?.message ?? String(e) }));
                }
              }}
            >
              {tr("mobile.saveCopy")}
            </button>
            {writable && out.kind === "same" && out.name.split(".").pop()?.toLowerCase() === origExt && (
              <button
                className="m-btn"
                onClick={async () => {
                  const v = await ask({ title: tr("mobile.ed.overwriteTitle"), message: tr("mobile.ed.overwriteMsg", { name: doc.name }), confirm: true, okLabel: tr("mobile.ed.overwriteOk") });
                  if (v == null) return;
                  try {
                    await overwrite(doc.path!, out.name, out.bytes);
                    say(tr("mobile.ed.overwritten", { name: doc.name }));
                    savedAs(out, true);
                    onClose();
                  } catch (e: any) {
                    say(tr("mobile.failed", { error: e?.message ?? String(e) }));
                  }
                }}
              >
                {tr("mobile.ed.overwrite")}
              </button>
            )}
            <button className="m-btn" onClick={() => void shareFile(out.name, out.bytes).catch((e) => say(tr("mobile.failed", { error: e?.message ?? String(e) })))}>
              {tr("mobile.share")}
            </button>
            {["pdf", "png", "jpg"].includes(out.kind) && (
              <button className="m-btn" onClick={() => onResult({ name: out.name, bytes: out.bytes, origin: "result" })}>
                {tr("mobile.ed.view")}
              </button>
            )}
            <button className="m-btn" onClick={() => setOut(null)}>
              {tr("mobile.ed.otherFormat")}
            </button>
          </div>
        </>
      )}
    </Sheet>
  );
}

/** a layer's show / hide mark in the layer sheets: an open eye or a struck-through one (Photoshop / AutoCAD) — it was a
 *  filled / empty circle, which did not read as "shown" (mobile review ux-audit 8: PSD) */
function Eye({ on }: { on: boolean }) {
  // (the phone's icon set: the same line and grid as every other icon)
  return <Icon name={on ? "eye" : "eyeOff"} className={on ? "m-ed-eye-on" : "m-ed-eye-off"} />;
}
/** a save target's file extension (its kind icon) */
const EXT_OF: Record<string, string> = { omw: "omw", pdf: "pdf", png: "png", jpg: "jpg", svg: "svg", dxf: "dxf", docx: "docx", hwpx: "hwpx", odt: "odt", pptx: "pptx", xlsx: "xlsx", csv: "csv", txt: "txt", md: "md", html: "html" };
const isTauriApp = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const HINT_KEY = "omniweave.mobile.hint.tapToEdit";
/** the typed paragraph asks the page to move (px, + = down) so it stays above the keyboard */
const PAN_EVENT = "omw-ed-pan";

/** a paragraph's runs as HTML spans in their own look at `k` CSS px per page px (the on-page field) */
function runsHtml(runs: readonly TextRun[], k: number): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const attr = (s: string) => esc(s).replace(/"/g, "&quot;");
  return runs
    .filter((r) => r.text)
    .map((r) => {
      const deco = [r.underline ? "underline" : "", r.strike ? "line-through" : ""].filter(Boolean).join(" ") || "none";
      const css = [
        `font-family:${attr(`"${r.fontFamily}", var(--m-font)`)}`,
        `font-size:${Math.max(6, r.fontSize * k * (r.script ? 0.66 : 1)).toFixed(2)}px`,
        `font-weight:${r.bold ? 700 : 400}`,
        `font-style:${r.italic ? "italic" : "normal"}`,
        `text-decoration:${deco}`,
        `color:${attr(r.color || "#000")}`,
        r.highlight ? `background:${attr(r.highlight)}` : "",
        // (raised / lowered without growing the line: the field keeps the page's line spacing)
        r.script ? `position:relative;top:${r.script === "super" ? "-0.45em" : "0.2em"}` : "",
        r.letterSpacing ? `letter-spacing:${(r.letterSpacing * k).toFixed(2)}px` : "",
      ].filter(Boolean);
      return `<span style="${css.join(";")}">${esc(r.text)}</span>`;
    })
    .join("");
}
