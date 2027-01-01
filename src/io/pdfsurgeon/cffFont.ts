// PDF Surgeon — the editing view's copy of a PDF's embedded CFF font (FontFile3: Type1C, CIDFontType0C, OpenType).
// Illustrator embeds its OpenType / Adobe fonts this way (Futura PT, Noto Sans CJK …). A bare CFF program is no font
// file a browser can load: cffSfnt() puts it, byte for byte, into an OpenType wrapper (cmap, head, hhea, hmtx, maxp,
// name, OS/2, post) so the text is drawn with the original glyphs. The PDF itself is never changed.
// Specification: Adobe Technical Note #5176 (CFF) — header, INDEX, DICT, charsets; Appendix A, standard strings.

/** CFF standard strings, SID 0–390 (Appendix A). */
const STD = (
  ".notdef space exclam quotedbl numbersign dollar percent ampersand quoteright parenleft parenright asterisk plus " +
  "comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater " +
  "question at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum " +
  "underscore quoteleft a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde " +
  "exclamdown cent sterling fraction yen florin section currency quotesingle quotedblleft guillemotleft guilsinglleft " +
  "guilsinglright fi fl endash dagger daggerdbl periodcentered paragraph bullet quotesinglbase quotedblbase " +
  "quotedblright guillemotright ellipsis perthousand questiondown grave acute circumflex tilde macron breve dotaccent " +
  "dieresis ring cedilla hungarumlaut ogonek caron emdash AE ordfeminine Lslash Oslash OE ordmasculine ae dotlessi " +
  "lslash oslash oe germandbls onesuperior logicalnot mu trademark Eth onehalf plusminus Thorn onequarter divide " +
  "brokenbar degree thorn threequarters twosuperior registered minus eth multiply threesuperior copyright Aacute " +
  "Acircumflex Adieresis Agrave Aring Atilde Ccedilla Eacute Ecircumflex Edieresis Egrave Iacute Icircumflex Idieresis " +
  "Igrave Ntilde Oacute Ocircumflex Odieresis Ograve Otilde Scaron Uacute Ucircumflex Udieresis Ugrave Yacute Ydieresis " +
  "Zcaron aacute acircumflex adieresis agrave aring atilde ccedilla eacute ecircumflex edieresis egrave iacute " +
  "icircumflex idieresis igrave ntilde oacute ocircumflex odieresis ograve otilde scaron uacute ucircumflex udieresis " +
  "ugrave yacute ydieresis zcaron exclamsmall Hungarumlautsmall dollaroldstyle dollarsuperior ampersandsmall Acutesmall " +
  "parenleftsuperior parenrightsuperior twodotenleader onedotenleader zerooldstyle oneoldstyle twooldstyle " +
  "threeoldstyle fouroldstyle fiveoldstyle sixoldstyle sevenoldstyle eightoldstyle nineoldstyle commasuperior " +
  "threequartersemdash periodsuperior questionsmall asuperior bsuperior centsuperior dsuperior esuperior isuperior " +
  "lsuperior msuperior nsuperior osuperior rsuperior ssuperior tsuperior ff ffi ffl parenleftinferior " +
  "parenrightinferior Circumflexsmall hyphensuperior Gravesmall Asmall Bsmall Csmall Dsmall Esmall Fsmall Gsmall Hsmall " +
  "Ismall Jsmall Ksmall Lsmall Msmall Nsmall Osmall Psmall Qsmall Rsmall Ssmall Tsmall Usmall Vsmall Wsmall Xsmall " +
  "Ysmall Zsmall colonmonetary onefitted rupiah Tildesmall exclamdownsmall centoldstyle Lslashsmall Scaronsmall " +
  "Zcaronsmall Dieresissmall Brevesmall Caronsmall Dotaccentsmall Macronsmall figuredash hypheninferior Ogoneksmall " +
  "Ringsmall Cedillasmall questiondownsmall oneeighth threeeighths fiveeighths seveneighths onethird twothirds " +
  "zerosuperior foursuperior fivesuperior sixsuperior sevensuperior eightsuperior ninesuperior zeroinferior oneinferior " +
  "twoinferior threeinferior fourinferior fiveinferior sixinferior seveninferior eightinferior nineinferior " +
  "centinferior dollarinferior periodinferior commainferior Agravesmall Aacutesmall Acircumflexsmall Atildesmall " +
  "Adieresissmall Aringsmall AEsmall Ccedillasmall Egravesmall Eacutesmall Ecircumflexsmall Edieresissmall Igravesmall " +
  "Iacutesmall Icircumflexsmall Idieresissmall Ethsmall Ntildesmall Ogravesmall Oacutesmall Ocircumflexsmall " +
  "Otildesmall Odieresissmall OEsmall Oslashsmall Ugravesmall Uacutesmall Ucircumflexsmall Udieresissmall Yacutesmall " +
  "Thornsmall Ydieresissmall 001.000 001.001 001.002 001.003 Black Bold Book Light Medium Regular Roman Semibold"
).split(" ");

export interface CffInfo {
  glyphs: number;
  /** CID-keyed (ROS operator): the charset holds CIDs, not glyph names */
  cid: boolean;
  /** glyph name of each glyph (empty for CID-keyed fonts) */
  names: string[];
  /** CID → glyph id (CID-keyed fonts) */
  cidToGid: Map<number, number>;
  /** units per em (from FontMatrix) */
  upm: number;
  bbox: [number, number, number, number];
}

/** A table of an sfnt (OpenType) program, or null. */
function sfntTable(b: Uint8Array, tag: string): Uint8Array | null {
  if (b.length < 12) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = dv.getUint16(4);
  for (let i = 0; i < n && 12 + i * 16 + 16 <= b.length; i++) {
    const r = 12 + i * 16;
    if (String.fromCharCode(b[r], b[r + 1], b[r + 2], b[r + 3]) !== tag) continue;
    const off = dv.getUint32(r + 8), len = dv.getUint32(r + 12);
    return off + len <= b.length ? b.subarray(off, off + len) : null;
  }
  return null;
}

/** The bare CFF program of a FontFile3 stream (an OpenType one holds it in its 'CFF ' table), or null. */
export function bareCff(data: Uint8Array): Uint8Array | null {
  if (data.length > 4 && String.fromCharCode(data[0], data[1], data[2], data[3]) === "OTTO") return sfntTable(data, "CFF ");
  return data.length > 4 && data[0] === 1 && data[2] >= 4 ? data : null;
}

/** What the editing view needs from a CFF program; null when it cannot be read. */
export function readCff(b: Uint8Array): CffInfo | null {
  try {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    /** [start, end] of each object of the INDEX at `p`, and where it ends */
    const index = (p: number): { items: [number, number][]; end: number } => {
      const count = dv.getUint16(p);
      if (!count) return { items: [], end: p + 2 };
      const size = b[p + 2];
      if (size < 1 || size > 4) throw new Error("cff: offSize");
      const at = (i: number) => {
        let v = 0;
        for (let k = 0; k < size; k++) v = v * 256 + dv.getUint8(p + 3 + i * size + k);
        return v;
      };
      const base = p + 2 + (count + 1) * size;
      const items: [number, number][] = [];
      for (let i = 0; i < count; i++) items.push([base + at(i), base + at(i + 1)]);
      const end = base + at(count);
      if (end > b.length || items.some(([s, e]) => s > e || e > end)) throw new Error("cff: INDEX");
      return { items, end };
    };
    const dict = (from: number, to: number): Map<number, number[]> => {
      const out = new Map<number, number[]>();
      let st: number[] = [];
      for (let p = from; p < to; ) {
        const v = b[p++];
        if (v <= 21) {
          out.set(v === 12 ? 1200 + b[p++] : v, st);
          st = [];
        } else if (v === 28) (st.push(dv.getInt16(p)), (p += 2));
        else if (v === 29) (st.push(dv.getInt32(p)), (p += 4));
        else if (v === 30) {
          let s = "";
          for (let done = false; !done && p < to; ) {
            const x = b[p++];
            for (const n of [x >> 4, x & 15]) {
              if (n === 15) {
                done = true;
                break;
              }
              s += n < 10 ? String(n) : n === 10 ? "." : n === 11 ? "E" : n === 12 ? "E-" : n === 14 ? "-" : "";
            }
          }
          st.push(Number(s) || 0);
        } else if (v >= 32 && v <= 246) st.push(v - 139);
        else if (v >= 247 && v <= 250) st.push((v - 247) * 256 + b[p++] + 108);
        else if (v >= 251 && v <= 254) st.push(-(v - 251) * 256 - b[p++] - 108);
      }
      return out;
    };
    const nameIx = index(b[2]);
    const topIx = index(nameIx.end);
    const strIx = index(topIx.end);
    if (!topIx.items.length) return null;
    const top = dict(...topIx.items[0]);
    const csOff = top.get(17)?.[0];
    if (!csOff) return null;
    const glyphs = index(csOff).items.length;
    if (!glyphs || glyphs > 65535) return null;
    const cid = top.has(1230);
    const ids: number[] = [0];
    const charset = top.get(15)?.[0] ?? 0;
    if (charset > 2) {
      let p = charset;
      const fmt = b[p++];
      while (ids.length < glyphs) {
        const first = dv.getUint16(p);
        p += 2;
        let left = 0;
        if (fmt === 1) left = dv.getUint8(p++);
        else if (fmt === 2) (left = dv.getUint16(p)), (p += 2);
        else if (fmt !== 0) return null;
        for (let k = 0; k <= left && ids.length < glyphs; k++) ids.push(first + k);
      }
    } else if (charset === 0) for (let g = 1; g < glyphs; g++) ids.push(g);
    else return null; // Expert / ExpertSubset: no text font
    const str = (sid: number) => {
      if (sid < STD.length) return STD[sid];
      const s = strIx.items[sid - STD.length];
      return s ? String.fromCharCode(...b.subarray(s[0], s[1])) : "";
    };
    const fm = top.get(1207);
    const upm = fm && fm[0] > 0 ? Math.round(1 / fm[0]) : 1000;
    const bb = top.get(5);
    return {
      glyphs,
      cid,
      names: cid ? [] : ids.map(str),
      cidToGid: cid ? new Map(ids.map((c, g) => [c, g])) : new Map(),
      upm: upm >= 16 && upm <= 16384 ? upm : 1000,
      bbox: bb?.length === 4 && bb.some(Boolean) ? (bb.map(Math.round) as CffInfo["bbox"]) : [0, -200, 1000, 800],
    };
  } catch {
    return null;
  }
}

/** The tables (besides cmap, name, OS/2, post) of an OpenType font around the CFF program `cff`. */
export function cffTables(cff: Uint8Array, info: CffInfo, advance: (gid: number) => number | undefined): Map<string, Uint8Array> {
  const make = (n: number, fill: (dv: DataView) => void) => {
    const b = new Uint8Array(n);
    fill(new DataView(b.buffer));
    return b;
  };
  const clamp = (v: number) => Math.max(-32768, Math.min(32767, v));
  const [x0, y0, x1, y1] = info.bbox.map(clamp);
  const asc = Math.round(info.upm * 0.8), desc = -Math.round(info.upm * 0.2);
  let widest = 0;
  const hmtx = make(info.glyphs * 4, (dv) => {
    for (let g = 0; g < info.glyphs; g++) {
      const w = Math.max(0, Math.min(65535, Math.round(((advance(g) ?? 0.5) * info.upm))));
      widest = Math.max(widest, w);
      dv.setUint16(g * 4, w);
    }
  });
  return new Map([
    ["CFF ", cff],
    ["hmtx", hmtx],
    ["maxp", make(6, (dv) => (dv.setUint32(0, 0x00005000), dv.setUint16(4, info.glyphs)))],
    [
      "head",
      make(54, (dv) => {
        dv.setUint32(0, 0x00010000);
        dv.setUint32(4, 0x00010000);
        dv.setUint32(12, 0x5f0f3cf5);
        dv.setUint16(16, 3);
        dv.setUint16(18, info.upm);
        [x0, y0, x1, y1].forEach((v, i) => dv.setInt16(36 + i * 2, v));
        dv.setUint16(46, 8);
        dv.setInt16(48, 2);
      }),
    ],
    [
      "hhea",
      make(36, (dv) => {
        dv.setUint32(0, 0x00010000);
        dv.setInt16(4, asc);
        dv.setInt16(6, desc);
        dv.setUint16(10, widest);
        dv.setInt16(16, x1);
        dv.setInt16(18, 1);
        dv.setUint16(34, info.glyphs);
      }),
    ],
  ]);
}
