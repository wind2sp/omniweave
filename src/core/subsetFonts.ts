// A file's embedded font holds only the letters the file used (io/pdfsurgeon/pdfFonts.ts). Letters typed later come from
// another font, and mixed inside a word they look like different sizes — "Head Pro" in a Futura that only has e, P, r
// and o (the owner, 2027-01-02: "왜 head pro 로 text 수정하는데 e 만 크기가 다르지?"). A run whose Latin (or Hangul …)
// letters are not all in the font takes all of them from the stand-in; its other script keeps the embedded font.

/** family → does its subset have this character? Absent: a complete font (or the real one is installed here). */
const subsets = new Map<string, (cp: number) => boolean>();
export const setSubsetFont = (family: string, has: (cp: number) => boolean) => void subsets.set(family, has);
/** The font itself turned out to be installed on this PC: nothing is missing. */
export const subsetComplete = (family: string) => void subsets.delete(family);

/** CSS unicode-range of each half, registered as families of their own: `<family>-latin` and `<family>-cjk`. */
export const isLatinCode = (cp: number) => cp < 0x1100;

const answers = new Map<string, string>();
/** The family to draw `text` with: itself, one of its halves, or "" (the stand-in fonts only). */
export function familyForText(family: string, text: string | undefined): string {
  const has = text ? subsets.get(family) : undefined;
  if (!has || !text) return family;
  const key = `${family}|${text}`;
  let out = answers.get(key);
  if (out === undefined) {
    let latin = true, cjk = true;
    for (const ch of text.match(/[\p{L}\p{N}]/gu) ?? []) {
      const cp = ch.codePointAt(0)!;
      if (cp >= 0xe000 && cp <= 0xf8ff) continue;
      if (has(cp)) continue;
      if (isLatinCode(cp)) latin = false;
      else cjk = false;
    }
    out = latin && cjk ? family : latin ? `${family}-latin` : cjk ? `${family}-cjk` : "";
    if (answers.size > 5000) answers.clear();
    answers.set(key, out);
  }
  return out;
}
