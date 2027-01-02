// PDF Surgeon — Omniweave's own PDF editing engine (public API).
//
//   bytes ──openSurgeonDoc──▶ SurgeonDoc (pdf-lib object graph; encrypted files decrypted first)
//         ──elevatePage────▶ TextNode / VectorNode with deterministic ids linked to operations
//         ──saveSurgical───▶ incremental update: only the operations of changed nodes are rewritten
//
// Layers: syntax (lexer/ops) · filters · crypto/decrypt · document · fonts/encodings ·
// interpret (graphics state) · elevate (nodes) · write/incremental (output) · ai (Illustrator).

import { PDFDocument } from "pdf-lib";
import type { TextNode, VectorNode } from "../../core/types";
import { hasIllustratorData, openSurgeonDoc, type SurgeonDoc } from "./document";
import { isAiWithoutPdfContent } from "./ai";
import { illustratorMarked, modelPage, type ElevateOptions } from "./elevate";
import { t } from "../../i18n";
import { applyEdits, type PageEditInput, type SaveOptions, type SaveReport } from "./write";

export { openSurgeonDoc, NeedPasswordError, type SurgeonDoc } from "./document";
export { PasswordError, UnsupportedSecurityError, decryptPdf, type EncryptionInfo } from "./decrypt";
export { aiNoPdfContentMsg, aiSaveNote, aiXmpThumbnail, isAiWithoutPdfContent, isIllustratorPdf } from "./ai";
export { isSurgeonId, modelPage, pictureId, textId, vectorId, type ElevateOptions, type PageModel } from "./elevate";
export { pictureSig } from "./write";
export type { AiPagePictures } from "./aiPictures";
export { pdfPictures, type PdfPicture } from "./pdfPictures";
export type { PageEditInput, SaveOptions, SaveReport } from "./write";
export { addAnnots, annotRect, type AnnotReport, type PdfAnnot, type PdfAnnotKind } from "./annots";
export { fillForm, formFields, type FillReport, type FormField, type FormFieldKind, type FormValue, type FormWidget } from "./forms";

/**
 * Version of the elevation rules. Node ids are only meaningful for the rules that produced them,
 * so the marker records it and saving refuses to apply edits made under different rules.
 */
export const ENGINE_VERSION = 3; // 2 (2026-11-13): vector paths under a gradient / image / kept path stay in the background (ids shift)
// 3 (2027-01-01): Illustrator text boxes side by side are lines of their own (ElevateOptions.splitFrames), CMYK colours as the page shows them; pages
// elevated under 2 are still saved, read with the joined lines they were made with
/** Can a page elevated under rules `v` be saved by this version? */
export const canSaveRules = (v: number) => v === 2 || v === ENGINE_VERSION;
/** Marker cover stored on a PdfNode once its page was elevated by PDF Surgeon (zero size: draws nothing). */
export const SURGEON_MARK = { x: ENGINE_VERSION, y: 0, w: 0, h: 0, color: "transparent" } as const;
/** The marker of a page whose pictures are objects too (aiPictures.ts): the background is drawn without the PDF's. */
export const PICTURES_MARK = { ...SURGEON_MARK, y: 1 } as const;
/** … and of a page where only some are (pdfPictures.ts): their item numbers. */
export const somePicturesMark = (items: readonly number[]) => ({ ...SURGEON_MARK, y: 2, items: [...items] });
/** Which pictures of an elevated page are objects. */
export const picturesOutOf = (covers: readonly { x: number; y: number; w: number; h: number; color: string; items?: number[] }[]): boolean | number[] => {
  const m = covers.find(isSurgeonMark);
  return m?.y === 2 ? (m.items ?? []) : m?.y === PICTURES_MARK.y;
};
export const isSurgeonMark = (c: { x: number; y: number; w: number; h: number; color: string }) => c.w === 0 && c.h === 0 && c.color === SURGEON_MARK.color;

/** A private copy of the document for one save (saving mutates pdf-lib's object graph). */
export async function forkDoc(doc: SurgeonDoc): Promise<SurgeonDoc> {
  const pdf = await PDFDocument.load(doc.plain, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  return { ...doc, pdf, ctx: pdf.context, pageRefs: pdf.getPages().map((p) => p.ref), fontCache: new Map() };
}

export interface ElevatedPage {
  nodes: (TextNode | VectorNode)[];
  textCount: number;
  vectorCount: number;
  notes: string[];
  /** shapes that stay in the page background: gradient fills (shadings) and paths kept under them */
  keptShapes: number;
  /** node id → its place in the page's drawing order (PageAnalysis.items) */
  order: Map<string, number>;
}

/** Editable nodes for one page, bottom → top in drawing order. */
export function elevatePage(doc: SurgeonDoc, pageIndex: number, opts: ElevateOptions): ElevatedPage {
  const m = modelPage(doc, pageIndex, opts);
  // keep the original painting order between text and vectors
  const order = new Map<object, number>(m.analysis.items.map((it, i) => [it, i]));
  const tagged: [number, TextNode | VectorNode][] = [
    ...m.lines.map((l) => [order.get(l.shows[0]) ?? 0, l.node] as [number, TextNode]),
    ...m.vectors.map((v) => [order.get(v.path) ?? 0, v.node] as [number, VectorNode]),
  ];
  tagged.sort((a, b) => a[0] - b[0]);
  // what stays a picture in the background: gradient-filled shapes (a clip path + a shading) and painted paths not elevated
  const elevated = new Set<object>(m.vectors.flatMap((v) => (v.shade ? [v.path, v.shade] : [v.path])));
  const vectorsWanted = opts.vectors === true || (opts.vectors !== false && (hasIllustratorData(doc, pageIndex) || illustratorMarked(doc)));
  const keptShapes = !vectorsWanted ? 0 : m.analysis.items.filter((x) => !x.hidden && ((x.kind === "image" && x.name.startsWith("sh:") && !elevated.has(x)) || (x.kind === "path" && !x.clip && x.paintOp !== "n" && !elevated.has(x)))).length;
  return { nodes: tagged.map(([, n]) => n), textCount: m.lines.length, vectorCount: m.vectors.length, notes: m.notes, keptShapes, order: new Map(tagged.map(([k, n]) => [n.id, k])) };
}

/**
 * Save edits. Returns the original bytes (same object) when nothing changed; otherwise the plain
 * (decrypted) file plus an incremental update. Re-encryption is the caller's choice.
 */
export async function saveSurgical(doc: SurgeonDoc, inputs: PageEditInput[], opts: SaveOptions): Promise<{ bytes: Uint8Array; report: SaveReport }> {
  if (doc.encryption && !doc.encryption.canModify) {
    const touched = inputs.some((i) => i.elevated || i.nodes.some((n) => n.type !== "PDF"));
    if (touched) throw new Error(t("engine.pdf.noModify"));
  }
  const r = await applyEdits(await forkDoc(doc), inputs, opts);
  // the file is written anyway: its pages get the pictures Illustrator shows and the PDF part was missing
  if (r.report.changed && r.report.picturesPending) return applyEdits(await forkDoc(doc), inputs.map((i) => (i.pictures ? { ...i, pictures: { ...i.pictures, write: true } } : i)), opts);
  return r;
}

/**
 * The page with every elevated operation removed — the background the editor shows under the
 * elevated nodes (no cover rectangles, so nothing shows through or looks patched).
 */
export async function strippedForView(doc: SurgeonDoc, pageIndex: number, opts: ElevateOptions & { pictures?: boolean | readonly number[] }): Promise<Uint8Array> {
  const { bytes, report } = await applyEdits(await forkDoc(doc), [{ pageIndex, nodes: [], elevated: true, ...(opts.pictures ? { pictures: { refs: {}, view: true, out: opts.pictures } } : {}) }], { ...opts, fallbackFont: undefined, forView: true });
  return report.changed ? bytes : doc.plain;
}


const AI_PRIVATE = Array.from("AIPrivateData", (c) => c.charCodeAt(0));
function containsAscii(b: Uint8Array, needle: number[]): boolean {
  const first = needle[0];
  outer: for (let i = b.indexOf(first); i >= 0 && i + needle.length <= b.length; i = b.indexOf(first, i + 1)) {
    for (let k = 1; k < needle.length; k++) if (b[i + k] !== needle[k]) continue outer;
    return true;
  }
  return false;
}

/**
 * True when `bytes` are an Illustrator file saved without PDF content (only a notice page).
 * Cheap for ordinary PDFs: the document is only parsed when the Illustrator marker is present.
 * Damaged or encrypted files answer false (the normal open path reports those).
 */
export async function detectAiWithoutPdfContent(bytes: Uint8Array): Promise<boolean> {
  if (!containsAscii(bytes, AI_PRIVATE)) return false;
  try {
    return isAiWithoutPdfContent(await openSurgeonDoc(bytes));
  } catch {
    return false;
  }
}