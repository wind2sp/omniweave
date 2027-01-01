import { useMemo, useState } from "react";
import { HistoryTab } from "./HistoryTab";
import { ReviewTab } from "./ReviewPanel";
import { hasReview } from "../../core/review";
import { hasPdfPages } from "../pdf/PdfCommentList";
import { ANIM_PRESETS, animDuration, type AnimPreset } from "../../core/anim";
import { draftPage, findPage, useStore } from "../../core/store";
import type { AnimTrigger, KeyframeAnimation, Page, PageKind, SceneNode } from "../../core/types";
import { addAnimation, elevatePdf, setPageProps, updateNodes, updateSelected } from "../actions";
import { ColorField, Field, IconBtn, NumField, Section, Select, Seg, SizeRow, cx } from "./controls";
import { Icon } from "./Icons";
import { KIND_META, NODE_ICON, NODE_KIND_LABEL } from "./LeftDock";
import { MediaPanel, TablePanel } from "./NodePanels";
import { nodeLive, pageLive } from "./ops";
import { BoxSizeRow, keepRatio, useAspectLock } from "./AspectRow";
import { BLEND_OPTIONS, TRANSITIONS } from "./Ribbon";
import { useUI } from "./uiStore";
import { AlignButtons } from "./ArrangeTools";
import { localBounds, rasterContentBounds } from "../../core/loom";
import { boxSize } from "../../core/transform";
import { setSelectedSize } from "../xform";
import { useT } from "../../i18n";
import { marginsOf, toUnit } from "../../core/pageSetup";
import { ClipSwitch, GroupProps, usePickedGroup } from "./GroupPanels";
import { GroupEffects, NodeEffects } from "../style/EffectsSection";
import { useArtwork, useCadScreenNow, useEditMode, useProfile } from "../editModes";
import { unitFor } from "../aids";
import { PX_PER } from "../../core/units";
import { CadProps } from "../cad/lazy";
import { DocPropsTab } from "./DocProps";
import { AppearanceSection, DesignStrokeSection, SymbolsSection } from "./DesignAppearance";
import { TextStylesPanel } from "./TextStylesPanel";
import { GradientFill } from "./GradientFill";
import { OpacityMaskRow } from "./DesignMaskBar";
import { meshPaint, pickedMeshColor, useMeshPick } from "../designMesh";

const S = () => useStore.getState();

function TextInput({ value, onCommit, ariaLabel }: { value: string; onCommit: (v: string) => void; ariaLabel: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      className="text-input"
      value={draft ?? value}
      aria-label={ariaLabel}
      spellCheck={false}
      onFocus={() => setDraft(value)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={(e) => {
        setDraft(null);
        const v = e.target.value.trim();
        if (v && v !== value) onCommit(v);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") setDraft(value);
        e.stopPropagation();
      }}
    />
  );
}

// ───────── page properties ─────────

/** A length field of the page's unit (the ruler's): mm on artboards of print size and documents, cm on slides, px else. */
function lengthField(page: Page | undefined, min = -Infinity, max = Infinity) {
  const u = page?.source?.cad ? "px" : unitFor(page);
  const k = 1 / PX_PER[u]; // (toUnit rounds)
  const precision = u === "px" ? 1 : 2;
  const r = (v: number) => (isFinite(v) ? Math.ceil(v * k * 100 - 1e-6) / 100 : v);
  return { unit: u as string, scale: k, precision, step: u === "cm" || u === "in" ? 0.1 : 1, min: r(min), max: r(max) };
}
/** A line's width: points where lengths are printed ones (Illustrator, PowerPoint, Word), px on screen designs. */
const strokeField = (page: Page | undefined) => (page?.source?.cad || unitFor(page) === "px" ? { unit: "px", scale: 1, max: 200 } : { unit: "pt", scale: 0.75, max: 150 });
const usePage = () => useStore((s) => s.doc.pages.find((p) => p.id === s.pageId) ?? s.doc.masters.find((p) => p.id === s.pageId));

function PageProps({ page }: { page: Page }) {
  const masters = useStore((s) => s.doc.masters);
  const isMaster = page.kind === "MASTER";
  const kinds: PageKind[] = ["DESIGN", "DOCUMENT", "SLIDE", "PDF"];
  const t = useT();
  const [lock, toggleLock] = useAspectLock();
  // artwork (Illustrator): the page is an artboard, measured in millimetres; no slide master, page kind or animation rows
  const art = useArtwork();
  // a picture (Photoshop) has no slide master, page kind or animations either
  const plain = useEditMode() === "IMAGE" || art;
  const size = lengthField(page, 16, 16384);
  return (
    <>
      <Section title={isMaster ? t("dock.props.master") : t(art ? "design.board.panel" : "dock.pages.title")}>
        <Field label={t("dock.props.name")} wide>
          <TextInput value={page.name} ariaLabel={t("dock.props.pageName")} onCommit={(v) => setPageProps({ name: v })} />
        </Field>
        <div className="grid2">
          <SizeRow
            on={lock}
            onToggle={toggleLock}
            w={<NumField label="W" tip={t("dock.width")} value={page.width} {...size} width={0} live={pageLive<number>((p, v) => { p.width = v; if (lock) p.height = keepRatio(v, page.width, page.height, 16, 16384, 1); }, t("dock.props.pageSize"))} />}
            h={<NumField label="H" tip={t("dock.height")} value={page.height} {...size} width={0} live={pageLive<number>((p, v) => { p.height = v; if (lock) p.width = keepRatio(v, page.height, page.width, 16, 16384, 1); }, t("dock.props.pageSize"))} />}
          />
        </div>
        <div className="preset-row">
          {(
            [
              ["A4", "A4", 794, 1123],
              ["16:9", "16:9", 1280, 720],
              ["FHD", "FHD", 1920, 1080],
              ["square", t("dock.props.square"), 1080, 1080],
            ] as const
          ).map(([id, l, w, h]) => (
            <button key={id} type="button" className={cx("chip", Math.abs(page.width - w) < 1 && Math.abs(page.height - h) < 1 && "on")} onClick={() => setPageProps({ width: w, height: h })}>
              {l}
            </button>
          ))}
          <IconBtn icon="rotate" size="sm" tip={t("dock.props.swap")} onClick={() => setPageProps({ width: page.height, height: page.width })} />
        </div>
        {page.kind === "DOCUMENT" && (
          <div className="media-row">
            <button type="button" className="chip" onClick={() => useUI.getState().set({ shellDialog: "pageSetup" })}>
              {t("cmd.page.setup")}…
            </button>
            <span className="muted-note">
              {(() => {
                const m = marginsOf(page);
                const mm = (v: number) => `${toUnit(v, "mm")}`;
                return t("pagesetup.margin.summary", { top: mm(m.top), bottom: mm(m.bottom), left: mm(m.left), right: `${mm(m.right)} mm` });
              })()}
            </span>
          </div>
        )}
        <Field label={t("dock.background")}>
          <ColorField value={page.background} showHex live={pageLive<string>((p, v) => (p.background = v), t("dock.props.bgColor"))} />
        </Field>
        {!isMaster && !plain && (
          <Field label={t("dock.props.kind")}>
            <Select<PageKind> value={page.kind} options={kinds.map((k) => ({ value: k, label: KIND_META[k].label }))} onChange={(v) => setPageProps({ kind: v })} />
          </Field>
        )}
        {!isMaster && !plain && (
          <Field label={t("dock.props.master")}>
            <Select
              value={page.masterId ?? "__none"}
              options={[{ value: "__none", label: t("dock.none") }, ...masters.map((m) => ({ value: m.id, label: m.name }))]}
              onChange={(v) => setPageProps({ masterId: v === "__none" ? null : v })}
            />
          </Field>
        )}
      </Section>
      {page.kind === "SLIDE" && (
        <Section title={t("dock.props.transition")}>
          <Field label={t("dock.props.effect")}>
            <Select value={page.transition.type} options={TRANSITIONS} onChange={(v) => setPageProps({ transition: { ...page.transition, type: v } })} />
          </Field>
          <Field label={t("dock.props.time")}>
            <NumField icon="clock" tip={t("dock.props.transitionTime")} value={page.transition.duration} min={0} max={5000} step={50} unit="ms" width={0} disabled={page.transition.type === "NONE"} live={pageLive<number>((p, v) => (p.transition = { ...page.transition, duration: v }), t("dock.props.transitionTime"))} />
          </Field>
        </Section>
      )}
      <Section title={t("dock.props.info")}>
        <dl className="info-list">
          <dt>{t("dock.props.objects")}</dt>
          <dd>{t("dock.count", { n: page.nodes.length })}</dd>
          {!plain && (
            <>
              <dt>{t("dock.props.animations")}</dt>
              <dd>{t("dock.count", { n: page.animations.length })}</dd>
            </>
          )}
          <dt>{t("dock.props.ratio")}</dt>
          <dd>{(page.width / page.height).toFixed(3)}</dd>
        </dl>
      </Section>
    </>
  );
}

// ───────── node properties ─────────

export function NodeProps({ nodes }: { nodes: SceneNode[] }) {
  const n = nodes[0];
  const multi = nodes.length > 1;
  const same = <K extends keyof SceneNode>(k: K) => nodes.every((x) => x[k] === n[k]);
  const sameT = (k: "x" | "y" | "rotation" | "scale") => (nodes.every((x) => x.transform[k] === n.transform[k]) ? n.transform[k] : null);
  const kinds = [...new Set(nodes.map((x) => x.type))];
  const t = useT();
  const design = useEditMode() === "DESIGN";
  const len = lengthField(usePage());
  return (
    <>
      <Section title={multi ? t("dock.props.selected", { n: nodes.length }) : NODE_KIND_LABEL[n.type]} actions={<Icon name={kinds.length === 1 ? NODE_ICON[n.type] : "layers"} size={14} />}>
        {!multi && (
          <Field label={t("dock.props.name")} wide>
            <TextInput value={n.name} ariaLabel={t("dock.props.objectName")} onCommit={(v) => updateNodes([n.id], t("dock.rename"), (x) => (x.name = v))} />
          </Field>
        )}
        <div className="grid2">
          <NumField label="X" tip={t("dock.props.xPos")} value={sameT("x")} {...len} width={0} live={nodeLive<number>(t("dock.props.position"), (x, v) => (x.transform.x = v))} />
          <NumField label="Y" tip={t("dock.props.yPos")} value={sameT("y")} {...len} width={0} live={nodeLive<number>(t("dock.props.position"), (x, v) => (x.transform.y = v))} />
          <NumField icon="rotate" tip={t("dock.props.rotation")} value={sameT("rotation")} min={-360} max={360} precision={1} unit="°" width={0} live={nodeLive<number>(t("dock.props.rotation"), (x, v) => (x.transform.rotation = v))} />
          <NumField label={t("dock.props.scale")} tip={t("dock.props.scale")} value={sameT("scale")} scale={100} min={1} max={5000} unit="%" width={0} live={nodeLive<number>(t("dock.props.scale"), (x, v) => (x.transform.scale = v))} />
          {!multi && <SizeFields node={n} />}
        </div>
      </Section>
      <Section title={t("dock.props.alignFlip")}>
        <div className="arrange-grid">
          <AlignButtons />
        </div>
      </Section>
      <Section title={t("dock.props.appearance")}>
        <div className="grid2">
          <NumField icon="opacity" tip={t("dock.props.opacity")} value={same("opacity") ? n.opacity : null} scale={100} min={0} max={100} unit="%" width={0} live={nodeLive<number>(t("dock.props.opacity"), (x, v) => (x.opacity = v))} />
          <Select icon="blend" tip={t("dock.props.blend")} value={same("blendMode") ? n.blendMode : ""} options={BLEND_OPTIONS} onChange={(v) => updateSelected(t("dock.props.blend"), (x) => (x.blendMode = v))} />
        </div>
        <div className="check-row">
          <label className="check">
            <input type="checkbox" checked={nodes.every((x) => x.visible)} onChange={(e) => updateSelected(t("dock.props.visibility"), (x) => (x.visible = e.target.checked))} />
            <span>{t("dock.show")}</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={nodes.every((x) => x.locked)} onChange={(e) => updateSelected(t("dock.lock"), (x) => (x.locked = e.target.checked))} />
            <span>{t("dock.lock")}</span>
          </label>
          <ClipSwitch nodes={nodes} />
        </div>
        {/* Illustrator's Transparency panel: Make Mask / Release (an opacity mask) */}
        {design && <OpacityMaskRow nodes={nodes} />}
      </Section>
      {!multi && <TypeProps node={n} />}
      {/* design mode (Illustrator): the Stroke panel's more settings and the Appearance panel (design 2) */}
      {design && n.type === "VECTOR" && nodes.every((x) => x.type === "VECTOR") && (
        <>
          <DesignStrokeSection node={n} />
          <AppearanceSection node={n} />
        </>
      )}
      <NodeEffects nodes={nodes} />
      {design && <SymbolsSection />}
      {design && <TextStylesPanel />}
    </>
  );
}

/** On-page width / height of one object (local size × scale); the top-left corner stays put. */
function SizeFields({ node }: { node: SceneNode }) {
  const sz = boxSize({ t: node.transform, lb: node.type === "RASTER" && !node.crop && !node.adjust ? rasterContentBounds(node) : localBounds(node) });
  const [lock, toggleLock] = useAspectLock();
  // a text box's height follows its text, so the chain has nothing to keep there
  const text = node.type === "TEXT";
  const len = lengthField(usePage(), 1);
  const plain = (dim: "w" | "h") => ({ set: (v: number) => setSelectedSize(dim, v, lock && !text) });
  const t = useT();
  return (
    <SizeRow
      on={lock && !text}
      onToggle={toggleLock}
      disabled={text}
      w={<NumField label="W" tip={t("dock.props.widthOnPage")} value={sz.w} {...len} width={0} live={plain("w")} />}
      h={<NumField label="H" tip={text ? t("dock.props.textHeight") : t("dock.props.heightOnPage")} value={sz.h} {...len} width={0} disabled={text} live={plain("h")} />}
    />
  );
}

function TypeProps({ node }: { node: SceneNode }) {
  const assets = useStore((s) => s.doc.assets);
  // with the Mesh tool and a mesh point picked, the Fill field is that point's colour (Illustrator)
  useStore((s) => s.tool);
  useMeshPick();
  const meshColor = pickedMeshColor(node);
  const page = usePage();
  const t = useT();
  switch (node.type) {
    case "VECTOR":
      return (
        <Section title={t("dock.node.VECTOR")}>
          <Field label={t("dock.props.fill")}>
            <ColorField value={meshColor ?? node.fill} showHex live={nodeLive<string>(t("dock.props.fill"), (x, v) => void (meshPaint(x, v) || ((x.fill = v), delete x.fills)))} onNone={() => updateSelected(t("dock.props.noFill"), (x) => ((x.fill = null), delete (x as { fills?: unknown }).fills))} />
          </Field>
          {/* solid / linear / radial and the gradient's stops (Illustrator's Gradient panel) */}
          {node.fill !== null && <GradientFill node={node} />}
          <Field label={t("dock.props.stroke")}>
            <ColorField value={node.stroke} showHex live={nodeLive<string>(t("dock.props.strokeColor"), (x, v) => (x.stroke = v))} onNone={() => updateSelected(t("dock.props.noStroke"), (x) => (x.stroke = null))} />
          </Field>
          <Field label={t("dock.props.strokeWidth")}>
            <NumField icon="minus" tip={t("dock.props.strokeWidth")} value={node.strokeWidth} min={0} step={0.5} precision={2} {...strokeField(page)} width={0} live={nodeLive<number>(t("dock.props.strokeWidth"), (x, v) => (x.strokeWidth = v))} />
          </Field>
          <Field label={t("dock.props.fillRule")}>
            <Seg
              value={node.fillRule}
              onChange={(v) => updateSelected(t("dock.props.fillRule"), (x) => (x.fillRule = v))}
              options={[
                { value: "nonzero", label: t("dock.props.nonzero") },
                { value: "evenodd", label: t("dock.props.evenodd") },
              ]}
            />
          </Field>
          <p className="muted-note">{t("dock.props.vectorInfo", { paths: node.contours.length, points: node.contours.reduce((a, c) => a + c.nodes.length, 0) })}</p>
        </Section>
      );
    case "TEXT":
      return (
        <Section title={t("dock.props.textBox")}>
          <Field label={t("dock.width")}>
            <NumField label="W" tip={t("dock.props.boxWidth")} value={node.width} min={20} max={10000} unit="px" width={0} live={nodeLive<number>(t("dock.props.textWidth"), (x, v) => (x.width = v))} />
          </Field>
          <Field label={t("dock.background")}>
            <ColorField value={node.background} showHex live={nodeLive<string>(t("dock.props.textBg"), (x, v) => (x.background = v))} onNone={() => updateSelected(t("dock.props.textNoBg"), (x) => (x.background = null))} />
          </Field>
          <Field label={t("dock.props.wrap")}>
            <Seg
              value={node.wordBreak}
              onChange={(v) => updateSelected(t("dock.props.wrap"), (x) => (x.wordBreak = v))}
              options={[
                { value: "keep-all", label: t("dock.props.wrapWord"), tip: "keep-all" },
                { value: "normal", label: t("dock.props.wrapChar"), tip: "normal" },
              ]}
            />
          </Field>
          <Field label={t("dock.props.spaceAfter")}>
            <NumField label="↧" tip={t("dock.props.spaceAfterTip")} value={node.paragraphs[0]?.spaceAfter ?? 0} min={0} max={200} unit="px" width={0} live={nodeLive<number>(t("dock.props.paraSpacing"), (x, v) => x.paragraphs.forEach((p: any) => (p.spaceAfter = v)))} />
          </Field>
          <Field label={t("dock.props.indent")}>
            <NumField label="⇥" tip={t("dock.props.firstIndent")} value={node.paragraphs[0]?.indent ?? 0} min={-200} max={400} unit="px" width={0} live={nodeLive<number>(t("dock.props.indent"), (x, v) => x.paragraphs.forEach((p: any) => (p.indent = v)))} />
          </Field>
          <p className="muted-note">{t("dock.props.textInfo", { n: node.paragraphs.length })}</p>
        </Section>
      );
    case "IMAGE":
      return (
        <Section title={t("dock.node.IMAGE")}>
          <div className="grid2">
            <BoxSizeRow node={node} label={t("dock.props.imageSize")} />
          </div>
          <p className="muted-note">{assets[node.assetId] ? `${assets[node.assetId].name} · ${(assets[node.assetId].size / 1024).toFixed(0)}KB` : t("dock.props.noAsset")}</p>
        </Section>
      );
    case "PDF":
      return (
        <Section title={t("dock.props.pdfPage")}>
          <dl className="info-list">
            <dt>{t("dock.props.srcPage")}</dt>
            <dd>{node.pageIndex + 1}</dd>
            <dt>{t("dock.props.size")}</dt>
            <dd>
              {Math.round(node.width)} × {Math.round(node.height)}
            </dd>
            <dt>{t("dock.props.elevated")}</dt>
            <dd>{t("dock.count", { n: node.covers.length })}</dd>
          </dl>
          <button type="button" className="btn btn-accent btn-block" disabled={node.covers.length > 0} onClick={() => void elevatePdf()}>
            <Icon name="elevate" size={14} />
            <span>{node.covers.length ? t("dock.props.elevateDone") : t("dock.props.elevate")}</span>
          </button>
        </Section>
      );
    case "TABLE":
      return <TablePanel node={node} />;
    case "MEDIA":
      return <MediaPanel node={node} />;
    case "RASTER":
      return (
        <Section title={t("dock.node.RASTER")}>
          <dl className="info-list">
            <dt>{t("dock.props.tiles")}</dt>
            <dd>{t("dock.props.tileCount", { n: Object.keys(node.tiles).length })}</dd>
            <dt>{t("dock.props.memory")}</dt>
            <dd>{((Object.keys(node.tiles).length * 256 * 256 * 4) / 1048576).toFixed(1)}MB</dd>
          </dl>
          <button type="button" className="btn btn-ghost btn-block" onClick={() => S().set({ tool: "brush" })}>
            <Icon name="brush" size={14} />
            <span>{t("dock.props.paintBrush")}</span>
          </button>
        </Section>
      );
  }
}

function PropsTab() {
  const page = useStore((s) => findPage(s.doc, s.pageId));
  const selection = useStore((s) => s.selection);
  const picked = usePickedGroup();
  const t = useT();
  const design = useEditMode() === "DESIGN";
  if (!page) return <div className="empty-state">{t("dock.props.noPage")}</div>;
  const nodes = page.nodes.filter((n) => selection.includes(n.id));
  return (
    <div className="dock-scroll pad">
      {picked && <GroupProps group={picked.group} count={picked.count} />}
      {picked && <GroupEffects group={picked.group} />}
      {nodes.length ? <NodeProps nodes={nodes} /> : !picked && <PageProps page={page} />}
      {!nodes.length && design && <SymbolsSection />}
      {!nodes.length && design && <TextStylesPanel />}
    </div>
  );
}

// ───────── animations ─────────

// ids only; labels are looked up at render time (dock.anim.trigger.* / dock.anim.prop.*)
const TRIGGER_IDS: AnimTrigger[] = ["ON_CLICK", "WITH_PREVIOUS", "AFTER_PREVIOUS"];

function editAnims(label: string, fn: (list: KeyframeAnimation[]) => KeyframeAnimation[] | void) {
  const s = S();
  s.commit(label, (d) => {
    const pg = draftPage(d, s.pageId);
    if (!pg) return;
    const r = fn(pg.animations as KeyframeAnimation[]);
    if (r) pg.animations = r as any;
  });
}

/**
 * The rows of the effect row `i` belongs to: one PowerPoint effect is a start row and the with-previous rows on the same
 * object right after it (a fly-in = its move and its fade) — a trigger or delay set on one row is set on the effect.
 */
function effectRows(l: readonly KeyframeAnimation[], i: number): number[] {
  let a = i;
  while (a > 0 && l[a].trigger === "WITH_PREVIOUS" && l[a - 1].targetNodeId === l[a].targetNodeId) a--;
  let b = a + 1;
  while (b < l.length && l[b].trigger === "WITH_PREVIOUS" && l[b].targetNodeId === l[a].targetNodeId) b++;
  return Array.from({ length: b - a }, (_, k) => a + k);
}

function AnimTab() {
  const page = useStore((s) => findPage(s.doc, s.pageId));
  const selection = useStore((s) => s.selection);
  const [trigger, setTrigger] = useState<AnimTrigger>("ON_CLICK");
  const t = useT();
  if (!page) return null;
  const triggers = TRIGGER_IDS.map((value) => ({ value, label: t(`dock.anim.trigger.${value}`) }));
  const nameOf = (id: string) => page.nodes.find((n) => n.id === id)?.name ?? t("dock.anim.deleted");
  let step = 0;
  return (
    <div className="dock-scroll pad">
      <Section title={t("dock.anim.add")}>
        {!selection.length && <p className="muted-note">{t("dock.anim.selectFirst")}</p>}
        <Field label={t("dock.anim.start")}>
          <Select value={trigger} options={triggers} onChange={setTrigger} />
        </Field>
        <div className="preset-grid">
          {(Object.keys(ANIM_PRESETS) as AnimPreset[]).map((k) => (
            <button key={k} type="button" className="preset" disabled={!selection.length} onClick={() => addAnimation(k, trigger)}>
              <Icon name="sparkle" size={14} />
              <span>{t(`dock.anim.preset.${k}`, undefined, ANIM_PRESETS[k].label)}</span>
            </button>
          ))}
        </div>
      </Section>
      <Section title={t("dock.anim.order", { n: page.animations.length })} actions={page.animations.length ? <button type="button" className="link-btn" onClick={() => editAnims(t("dock.anim.clearAll"), () => [])}>{t("dock.anim.deleteAll")}</button> : undefined}>
        {!page.animations.length && (
          <div className="empty-state small">
            <Icon name="sparkle" size={20} />
            <p>{t("dock.anim.empty")}</p>
          </div>
        )}
        <ol className="anim-list">
          {page.animations.map((a, i) => {
            if (a.trigger === "ON_CLICK" && !a.triggerId) step++;
            const sel = selection.includes(a.targetNodeId);
            return (
              <li key={a.id} className={cx("anim-row", sel && "active")} onClick={() => S().set({ selection: [a.targetNodeId] })}>
                <span className={cx("anim-step", (a.trigger !== "ON_CLICK" || a.triggerId) && "cont")} data-tip={a.trigger === "ON_CLICK" ? t("dock.anim.click", { n: step }) : step ? t("dock.anim.afterClick", { n: step }) : t("dock.anim.auto")}>
                  {a.trigger === "ON_CLICK" ? step : "·"}
                </span>
                <div className="anim-main">
                  <span className="anim-name">{nameOf(a.targetNodeId)}</span>
                  <span className="anim-sub">
                    {t(`dock.anim.prop.${a.property}`)} · {animDuration(a)}ms
                  </span>
                </div>
                <span onClick={(e) => e.stopPropagation()} className="anim-ctl">
                  <Select<AnimTrigger> value={a.trigger} options={triggers} width={88} onChange={(v) => editAnims(t("dock.anim.changeTrigger"), (l) => void (l[i].trigger = v))} />
                  {/* duration in seconds (the keyframes keep their proportions) */}
                  <NumField
                    tip={t("slide.anim.duration")}
                    value={animDuration(a) / 1000}
                    min={0.05}
                    max={60}
                    step={0.25}
                    precision={2}
                    unit="s"
                    width={64}
                    live={{
                      set: (v) => {
                        const old = animDuration(a);
                        if (old > 0 && v > 0) editAnims(t("slide.anim.duration"), (l) => void (l[i].keyframes = l[i].keyframes.map((k) => ({ ...k, time: (k.time * v * 1000) / old }))));
                      },
                    }}
                  />
                  {/* 지연 (seconds after its start) */}
                  <NumField
                    tip={t("slideppt.anim.delay")}
                    icon="clock"
                    value={(a.delay ?? 0) / 1000}
                    min={0}
                    max={60}
                    step={0.25}
                    precision={2}
                    unit="s"
                    width={70}
                    live={{ set: (v) => editAnims(t("slideppt.anim.delay"), (l) => void effectRows(l, i).forEach((k) => (k === effectRows(l, i)[0] ? (v > 0 ? (l[k].delay = Math.round(v * 1000)) : delete l[k].delay) : undefined))) }}
                  />
                  {/* 트리거: in the click sequence, or when another shape is clicked */}
                  <Select<string>
                    tip={t("slideppt.anim.trigger")}
                    value={a.triggerId ?? "__seq"}
                    width={96}
                    options={[{ value: "__seq", label: t("slideppt.anim.inSequence") }, ...page.nodes.filter((n) => n.id !== a.targetNodeId && n.visible).map((n) => ({ value: n.id, label: t("slideppt.anim.onClickOf", { name: n.name }) }))]}
                    onChange={(v) => editAnims(t("slideppt.anim.trigger"), (l) => void effectRows(l, i).forEach((k) => (v === "__seq" ? delete l[k].triggerId : (l[k].triggerId = v))))}
                  />
                  <IconBtn icon="up" size="sm" tip={t("dock.moveUp")} disabled={i === 0} onClick={() => editAnims(t("dock.anim.reorder"), (l) => void ([l[i - 1], l[i]] = [l[i], l[i - 1]]))} />
                  <IconBtn icon="down" size="sm" tip={t("dock.moveDown")} disabled={i === page.animations.length - 1} onClick={() => editAnims(t("dock.anim.reorder"), (l) => void ([l[i], l[i + 1]] = [l[i + 1], l[i]]))} />
                  <IconBtn icon="trash" size="sm" tip={t("dock.delete")} className="danger" onClick={() => editAnims(t("dock.anim.delete"), (l) => l.filter((x) => x.id !== a.id && !(a.pptx && x.pptx?.g === a.pptx.g)))} />
                </span>
              </li>
            );
          })}
        </ol>
      </Section>
    </div>
  );
}

export function RightDock() {
  const set = useUI((s) => s.set);
  const nAnim = useStore((s) => findPage(s.doc, s.pageId)?.animations.length ?? 0);
  const t = useT();
  // the edit mode decides the tabs (no animations in documents and images) and what Properties shows
  const mode = useEditMode();
  // a drawing: AutoCAD's Properties palette (general · geometry in drawing units)
  const cadOn = useCadScreenNow();
  const anim = useProfile().animations;
  const want = useUI((s) => s.rightTab);
  const doc = mode === "DOCUMENT";
  // the review pane (메모·변경 내용): documents with comments or tracked changes, and every document page (stage 2:
  // comments are added and changes recorded there)
  const pages = useStore((s) => s.doc.pages);
  // (a PDF too: its comment list — Acrobat's 주석 목록, ui/pdf/PdfCommentList.tsx)
  const review = useMemo(() => doc && (hasReview(pages) || pages.some((p) => p.kind === "DOCUMENT") || hasPdfPages(pages)), [doc, pages]);
  const tab = (want === "anim" && !anim) || (want === "review" && !review) ? "props" : want;
  return (
    <aside className="dock dock-right" aria-label={t("dock.right.label")}>
      <div className="dock-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "props"} className={cx("dock-tab", tab === "props" && "on")} onClick={() => set({ rightTab: "props" })}>
          <Icon name="sliders" size={14} />
          <span className="dock-tab-label" title={doc ? t("docmode.format") : t("dock.tab.props")}>{doc ? t("docmode.format") : cadOn ? t("cadui.props.tab") : t("dock.tab.props")}</span>
        </button>
        {anim && (
          <button type="button" role="tab" aria-selected={tab === "anim"} className={cx("dock-tab", tab === "anim" && "on")} onClick={() => set({ rightTab: "anim" })}>
            <Icon name="sparkle" size={14} />
            <span className="dock-tab-label" title={t("dock.props.animations")}>{t("dock.props.animations")}</span> {nAnim > 0 && <span className="count">{nAnim}</span>}
          </button>
        )}
        {review && (
          <button type="button" role="tab" aria-selected={tab === "review"} className={cx("dock-tab", tab === "review" && "on")} onClick={() => set({ rightTab: "review" })}>
            <Icon name="comment" size={14} />
            <span className="dock-tab-label" title={t("review.tab")}>{t("review.tab")}</span>
          </button>
        )}
        <button type="button" role="tab" aria-selected={tab === "history"} className={cx("dock-tab", tab === "history" && "on")} onClick={() => set({ rightTab: "history" })}>
          <Icon name="clock" size={14} />
          <span className="dock-tab-label" title={t("dock.tab.history")}>{t("dock.tab.history")}</span>
        </button>
        <span className="dock-tabs-spacer" />
        <IconBtn icon="panelRight" size="sm" tip={t("dock.collapse")} kbd="Ctrl+Alt+2" onClick={() => set({ rightOpen: false })} />
      </div>
      <div className="dock-body">{tab === "props" ? doc ? <DocPropsTab /> : cadOn ? <CadProps /> : <PropsTab /> : tab === "anim" ? <AnimTab /> : tab === "review" ? <ReviewTab /> : <HistoryTab />}</div>
    </aside>
  );
}
