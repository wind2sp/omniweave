// The program of a font installed on this PC, by its PostScript (or full) name, for a PDF / .ai whose text was edited:
// the file's own subset lacks the letters typed, and the screen already draws them with the installed font
// (src/io/pdfsurgeon/pdfFonts.ts), so the saved file has to carry that font too (src/io/pdfsurgeon/write.ts embeds a
// subset). Only fonts whose OS/2 fsType lets them be embedded and subset; variable fonts are left out (the tables hold
// the default weight, not the instance asked for).

use std::collections::BTreeMap;
use windows::core::{BOOL, HSTRING, PCWSTR};
use windows::Win32::Graphics::DirectWrite::*;

const TABLES: [&[u8; 4]; 18] = [
    b"cmap", b"head", b"hhea", b"hmtx", b"maxp", b"name", b"OS/2", b"post", b"glyf", b"loca", b"CFF ", b"cvt ", b"fpgm", b"prep", b"GSUB", b"GPOS", b"GDEF", b"kern",
];

fn table(face: &IDWriteFontFace3, tag: &[u8; 4]) -> Option<Vec<u8>> {
    unsafe {
        let (mut data, mut size, mut ctx, mut exists) = (std::ptr::null_mut(), 0u32, std::ptr::null_mut(), BOOL(0));
        face.TryGetFontTable(u32::from_le_bytes(*tag), &mut data, &mut size, &mut ctx, &mut exists).ok()?;
        if !exists.as_bool() || data.is_null() {
            return None;
        }
        let v = std::slice::from_raw_parts(data as *const u8, size as usize).to_vec();
        face.ReleaseFontTable(ctx);
        Some(v)
    }
}

/// OS/2 fsType: may a document carry a subset of this font?
fn embeddable(os2: &[u8]) -> bool {
    if os2.len() < 10 {
        return false;
    }
    let t = u16::from_be_bytes([os2[8], os2[9]]);
    // restricted alone (preview / editable embedding beside it allows more), no subsetting, bitmaps only
    t & 0x000e != 0x0002 && t & 0x0300 == 0
}

fn sfnt(tables: &BTreeMap<[u8; 4], Vec<u8>>) -> Vec<u8> {
    let n = tables.len() as u16;
    let log = 15 - n.leading_zeros() as u16;
    let range = (1u16 << log) * 16;
    let mut out = Vec::new();
    out.extend_from_slice(if tables.contains_key(b"CFF ") { b"OTTO" } else { &[0, 1, 0, 0] });
    for v in [n, range, log, n * 16 - range] {
        out.extend_from_slice(&v.to_be_bytes());
    }
    let mut at = 12 + tables.len() * 16;
    for (tag, d) in tables {
        let sum = d.chunks(4).fold(0u32, |s, c| {
            let mut w = [0u8; 4];
            w[..c.len()].copy_from_slice(c);
            s.wrapping_add(u32::from_be_bytes(w))
        });
        out.extend_from_slice(tag);
        for v in [sum, at as u32, d.len() as u32] {
            out.extend_from_slice(&v.to_be_bytes());
        }
        at += (d.len() + 3) & !3;
    }
    for d in tables.values() {
        out.extend_from_slice(d);
        out.resize((out.len() + 3) & !3, 0);
    }
    out
}

pub fn program(name: &str) -> Option<Vec<u8>> {
    unsafe {
        let factory: IDWriteFactory3 = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED).ok()?;
        let set = factory.GetSystemFontSet().ok()?;
        let value = HSTRING::from(name);
        for id in [DWRITE_FONT_PROPERTY_ID_POSTSCRIPT_NAME, DWRITE_FONT_PROPERTY_ID_FULL_NAME] {
            let want = DWRITE_FONT_PROPERTY { propertyId: id, propertyValue: PCWSTR(value.as_ptr()), localeName: PCWSTR::null() };
            let Ok(found) = set.GetMatchingFonts2(&[want]) else { continue };
            for i in 0..found.GetFontCount() {
                let Ok(face) = found.GetFontFaceReference(i).and_then(|r| r.CreateFontFace()) else { continue };
                if table(&face, b"fvar").is_some() || !table(&face, b"OS/2").is_some_and(|t| embeddable(&t)) {
                    continue;
                }
                let tables: BTreeMap<[u8; 4], Vec<u8>> = TABLES.iter().filter_map(|t| Some((**t, table(&face, t)?))).collect();
                if tables.contains_key(b"glyf") || tables.contains_key(b"CFF ") {
                    return Some(sfnt(&tables));
                }
            }
        }
        None
    }
}

/// The installed font's file (tables of that one face), or nothing when it is not installed or may not be embedded.
#[tauri::command(async)]
pub fn installed_font(name: String) -> tauri::ipc::Response {
    tauri::ipc::Response::new(program(&name).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    #[test]
    fn finds_an_installed_font() {
        let b = super::program("ArialMT").expect("Arial");
        assert_eq!(&b[..4], &[0, 1, 0, 0]);
        assert_eq!(u16::from_be_bytes([b[4], b[5]]) as usize, (12..).step_by(16).take_while(|&i| b[i..i + 4].iter().all(|c| (32..127).contains(c)) && i < 12 + 16 * 18).count());
        assert!(super::program("MalgunGothicBold").is_some());
        assert!(super::program("No Such Font 123").is_none());
    }

    #[test]
    fn licence_bits() {
        let t = |v: u16| [&[0u8; 8][..], &v.to_be_bytes()].concat();
        assert!(super::embeddable(&t(0)) && super::embeddable(&t(8)) && super::embeddable(&t(4)));
        assert!(!super::embeddable(&t(2)) && !super::embeddable(&t(0x100)) && !super::embeddable(&t(0x208)) && !super::embeddable(&[]));
    }

    /// OMW_FONT=<PostScript name> OMW_FONT_OUT=<file> cargo test dump_font: for the JS side's checks
    #[test]
    fn dump_font() {
        if let (Ok(n), Ok(o)) = (std::env::var("OMW_FONT"), std::env::var("OMW_FONT_OUT")) {
            for (n, o) in n.split(',').zip(o.split(',')) {
                std::fs::write(o, super::program(n).unwrap_or_default()).unwrap();
            }
        }
    }
}
