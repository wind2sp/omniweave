// The on-page paragraph field (contenteditable) of the phone editor: its text and caret in one unit — the characters of
// its text nodes — for the paragraph written from it, the caret kept across a redraw and the offset Enter splits at.

/** the on-page field's text in the same units as getOffsets / setOffsets: its text nodes as they are. (innerText is
 *  the text as drawn — runs of spaces collapsed under white-space: normal, a line break for a <br> or a block — so the
 *  paragraph written from it and the caret counted in text nodes disagreed: "작성: 오메 문서부  |  작성일 …" lost its
 *  double spaces, the caret put "at the end" stopped 4 letters short, and Enter split the paragraph off by as many
 *  letters, the old paragraph's tail going into the new one — QA p-doc-enter on Android) */
export function fieldText(el: HTMLElement): string {
  return (el.textContent ?? "").replace(/\n/g, " ");
}

/** the selection inside `el` as plain-text offsets [start, end] */
export function getOffsets(el: HTMLElement): [number, number] {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return [0, 0];
  const at = (node: Node, off: number) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    try {
      r.setEnd(node, off);
    } catch {
      return 0;
    }
    return r.toString().length;
  };
  const rg = sel.getRangeAt(0);
  const a = at(rg.startContainer, rg.startOffset), b = at(rg.endContainer, rg.endOffset);
  return a <= b ? [a, b] : [b, a];
}

/** put the selection inside `el` at plain-text offsets */
export function setOffsets(el: HTMLElement, a: number, b: number) {
  const find = (n: number): [Node, number] => {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let left = n;
    let last: Text | null = null;
    for (let x = w.nextNode() as Text | null; x; x = w.nextNode() as Text | null) {
      if (left <= x.data.length) return [x, left];
      left -= x.data.length;
      last = x;
    }
    return last ? [last, last.data.length] : [el, 0];
  };
  const sel = window.getSelection();
  if (!sel) return;
  const r = document.createRange();
  r.setStart(...find(a));
  r.setEnd(...find(b));
  sel.removeAllRanges();
  sel.addRange(r);
}
