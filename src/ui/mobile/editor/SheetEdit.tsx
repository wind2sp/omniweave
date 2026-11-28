// Phone sheet editing (XLSX): the desktop's cell grid painter (render/sheet paintSheet) on a canvas — one finger
// scrolls, two fingers zoom, a tap picks a cell — and an entry bar above it that types into the cell through the
// desktop's own entry rule (ui/sheet/sheetActions enterText: numbers, dates, formulas as Excel reads them).

import { useEffect, useRef, useState } from "react";
import { useT } from "../../../i18n";
import type { Page } from "../../../core/types";
import { capture, Sheet } from "./MobileEditor";
import { Icon } from "../icons";
import { ask } from "../prompt";
import { useStore } from "../../../core/store";

type Sel = { r: number; c: number };

export function SheetEdit({ page, say }: { page: Page; say: (m: string) => void }) {
  const tr = useT();
  const host = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 1, h: 1 });
  const [scroll, setScroll] = useState({ x: 0, y: 0, z: 1 });
  const [sel, setSel] = useState<Sel>({ r: 0, c: 0 });
  const [text, setText] = useState("");
  const [mods, setMods] = useState<{ sheet: typeof import("../../../render/sheet"); act: typeof import("../../sheet/sheetActions"); edit: typeof import("../../sheet/sheetEdit") } | null>(null);
  /** the cell's commands (Excel on a phone: 서식 · 행·열 · 정렬 · 시트) */
  const [menu, setMenu] = useState(false);
  const sh = page.sheet!;
  const pointers = useRef(new Map<number, [number, number]>());
  const g = useRef<{ kind: "pan" | "pinch" | "tap"; x: number; y: number; s: typeof scroll; d?: number; moved?: boolean } | null>(null);

  useEffect(() => {
    void Promise.all([import("../../../render/sheet"), import("../../sheet/sheetActions"), import("../../sheet/sheetEdit")]).then(([sheet, act, edit]) => setMods({ sheet, act, edit }));
  }, []);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: Math.max(1, el.clientWidth), h: Math.max(1, el.clientHeight) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (mods) setText(mods.act.editText(sh, sh.cells[addr(sel.r, sel.c)]));
  }, [mods, sh, sel]);

  const paintOpts = () => ({ width: size.w, height: size.h, zoom: scroll.z, scrollX: scroll.x, scrollY: scroll.y, headings: true, lang: (sh.lang ?? "en") as any, sel: { g: { r0: sel.r, c0: sel.c, r1: sel.r, c1: sel.c }, ar: sel.r, ac: sel.c }, theme: document.documentElement.dataset.theme === "dark" ? ("dark" as const) : ("light" as const) });

  useEffect(() => {
    const c = cv.current;
    if (!c || !mods) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    c.width = Math.round(size.w * dpr);
    c.height = Math.round(size.h * dpr);
    const ctx = c.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    mods.sheet.paintSheet(ctx, sh, paintOpts());
  });

  const local = (e: React.PointerEvent): [number, number] => {
    const r = host.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const down = (e: React.PointerEvent) => {
    capture(e);
    const p = local(e);
    pointers.current.set(e.pointerId, p);
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      g.current = { kind: "pinch", x: 0, y: 0, s: scroll, d: Math.hypot(a[0] - b[0], a[1] - b[1]) };
    } else g.current = { kind: "tap", x: p[0], y: p[1], s: scroll };
  };
  const move = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    const p = local(e);
    pointers.current.set(e.pointerId, p);
    const d = g.current;
    if (!d) return;
    if (d.kind === "pinch" && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const z = Math.max(0.4, Math.min(3, (d.s.z * Math.hypot(a[0] - b[0], a[1] - b[1])) / (d.d || 1)));
      setScroll({ ...d.s, z });
      return;
    }
    if (d.kind === "tap" && Math.hypot(p[0] - d.x, p[1] - d.y) > 8) d.kind = "pan";
    if (d.kind === "pan") setScroll({ ...d.s, x: Math.max(0, d.s.x - (p[0] - d.x) / d.s.z), y: Math.max(0, d.s.y - (p[1] - d.y) / d.s.z) });
  };
  const up = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    const d = g.current;
    if (pointers.current.size) return;
    g.current = null;
    if (d?.kind === "tap" && mods) {
      const h = mods.sheet.hitCell(sh, paintOpts(), d.x, d.y);
      if (!h.head) setSel({ r: h.r, c: h.c });
    }
  };

  const enter = (dr = 1) => {
    if (!mods) return;
    const before = mods.act.editText(sh, sh.cells[addr(sel.r, sel.c)]);
    if (text !== before && !mods.act.enterText(page.id, sel.r, sel.c, text)) say(tr("mobile.ed.cellRefused"));
    setSel((s) => ({ r: Math.max(0, s.r + dr), c: s.c }));
  };

  /** what was typed goes in first (a command acts on the cell as it reads now) */
  const settle = () => {
    if (!mods) return;
    const before = mods.act.editText(sh, sh.cells[addr(sel.r, sel.c)]);
    if (text !== before) mods.act.enterText(page.id, sel.r, sel.c, text);
  };
  const one = { r0: sel.r, c0: sel.c, r1: sel.r, c1: sel.c };
  const style = () => sh.styles[sh.cells[addr(sel.r, sel.c)]?.s ?? 0] ?? {};
  const cmd = async (k: string) => {
    if (!mods) return;
    settle();
    const { act, edit } = mods;
    const fmts = act.numberFormats();
    // the desktop's commands that act on the sheet's selection: the cell picked here
    act.setSel(page.id, act.one(sel.r, sel.c));
    switch (k) {
      case "bold":
        act.formatRange(page.id, one, (st) => ({ ...st, bold: !style().bold || undefined }));
        break;
      case "italic":
        act.formatRange(page.id, one, (st) => ({ ...st, italic: !style().italic || undefined }));
        break;
      case "fill":
        act.formatRange(page.id, one, (st) => ({ ...st, fill: style().fill ? undefined : "#FFF2CC" }));
        break;
      case "center":
        act.formatRange(page.id, one, (st) => ({ ...st, h: style().h === "center" ? undefined : "center" }));
        break;
      case "comma":
        act.formatRange(page.id, one, (st) => ({ ...st, fmt: "#,##0" }));
        break;
      case "currency":
        act.formatRange(page.id, one, (st) => ({ ...st, fmt: fmts.currency }));
        break;
      case "percent":
        act.formatRange(page.id, one, (st) => ({ ...st, fmt: fmts.percent }));
        break;
      case "rowAbove":
        edit.changeLines(page.id, { axis: "row", at: sel.r, n: 1 });
        break;
      case "rowBelow":
        if (edit.changeLines(page.id, { axis: "row", at: sel.r + 1, n: 1 })) setSel({ r: sel.r + 1, c: sel.c });
        break;
      case "rowDelete":
        edit.changeLines(page.id, { axis: "row", at: sel.r, n: -1 });
        break;
      case "colLeft":
        edit.changeLines(page.id, { axis: "col", at: sel.c, n: 1 });
        break;
      case "colDelete":
        edit.changeLines(page.id, { axis: "col", at: sel.c, n: -1 });
        break;
      case "sortAsc":
      case "sortDesc":
        edit.quickSort(page.id, k === "sortDesc");
        break;
      case "clear":
        act.clearRange(page.id, one);
        break;
      case "addSheet": {
        const id = act.addSheet(page.id);
        if (id) useStore.getState().set({ pageId: id, selection: [] });
        break;
      }
      case "rename": {
        const v = await ask({ title: tr("mobile.of.sx.rename"), initial: page.name });
        if (v != null && v.trim() && v.trim() !== page.name && !act.renameSheet(page.id, v.trim())) say(tr("mobile.of.sx.renameRefused"));
        break;
      }
    }
    setMenu(false);
  };
  const groups: { title: string; items: { k: string; label: string; on?: boolean }[] }[] = [
    {
      title: tr("mobile.of.sx.format"),
      items: [
        { k: "bold", label: tr("mobile.ed.bold"), on: !!style().bold },
        { k: "italic", label: tr("mobile.of.italic"), on: !!style().italic },
        { k: "fill", label: tr("mobile.of.sx.fill"), on: !!style().fill },
        { k: "center", label: tr("mobile.of.align.CENTER"), on: style().h === "center" },
        { k: "comma", label: tr("mobile.of.sx.comma") },
        { k: "currency", label: tr("mobile.of.sx.currency") },
        { k: "percent", label: tr("mobile.of.sx.percent") },
        { k: "clear", label: tr("mobile.of.sx.clear") },
      ],
    },
    {
      title: tr("mobile.of.sx.lines"),
      items: [
        { k: "rowAbove", label: tr("mobile.of.sx.rowAbove") },
        { k: "rowBelow", label: tr("mobile.of.sx.rowBelow") },
        { k: "rowDelete", label: tr("mobile.of.sx.rowDelete") },
        { k: "colLeft", label: tr("mobile.of.sx.colLeft") },
        { k: "colDelete", label: tr("mobile.of.sx.colDelete") },
      ],
    },
    {
      title: tr("mobile.of.sx.sortTitle"),
      items: [
        { k: "sortAsc", label: tr("mobile.of.sx.sortAsc") },
        { k: "sortDesc", label: tr("mobile.of.sx.sortDesc") },
      ],
    },
    {
      title: tr("mobile.of.sx.sheet"),
      items: [
        { k: "addSheet", label: tr("mobile.of.sx.addSheet") },
        { k: "rename", label: tr("mobile.of.sx.rename") },
      ],
    },
  ];

  return (
    <div className="m-ed-sheetwrap">
      <form
        className="m-ed-cellbar"
        onSubmit={(e) => {
          e.preventDefault();
          enter(1);
        }}
      >
        <span className="m-ed-addr">{addr(sel.r, sel.c)}</span>
        <input className="m-field" value={text} onChange={(e) => setText(e.target.value)} aria-label={tr("mobile.ed.cellValue", { cell: addr(sel.r, sel.c) })} enterKeyHint="next" />
        <button type="submit" className="m-btn m-btn-primary">
          {tr("mobile.ed.enter")}
        </button>
        <button type="button" className="m-icon-btn m-ed-cellmenu" onClick={() => setMenu(true)} disabled={!mods} aria-label={tr("mobile.of.sx.menu", { cell: addr(sel.r, sel.c) })} title={tr("mobile.of.sx.menu", { cell: addr(sel.r, sel.c) })}>
          <Icon name="cell" />
        </button>
      </form>
      {menu && (
        <Sheet title={tr("mobile.of.sx.menu", { cell: addr(sel.r, sel.c) })} onClose={() => setMenu(false)}>
          {groups.map((g) => (
            <section key={g.title} className="m-ed-cellgroup">
              <h3 className="m-label">{g.title}</h3>
              <div className="m-ed-cellbtns">
                {g.items.map((x) => (
                  <button key={x.k} type="button" className={"m-tool" + (x.on ? " on" : "")} aria-pressed={x.on} onClick={() => void cmd(x.k)}>
                    {x.label}
                  </button>
                ))}
              </div>
            </section>
          ))}
        </Sheet>
      )}
      <div className="m-ed-stage" ref={host} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <canvas ref={cv} style={{ width: size.w, height: size.h }} role="grid" aria-label={page.name} />
      </div>
    </div>
  );
}

function addr(r: number, c: number): string {
  let s = "";
  let n = c + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s + (r + 1);
}
