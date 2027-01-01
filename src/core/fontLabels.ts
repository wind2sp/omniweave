// Names shown for the families the PDF engine registers for a file's embedded fonts ("omw-pdf-<hash>",
// io/pdfsurgeon/pdfFonts.ts): the font lists show the font's own name ("Futura PT Medium"), not the internal one.

const labels = new Map<string, string>();
export const setFontLabel = (family: string, label: string) => void labels.set(family, label);
/** The name to show for a font family. */
export const fontLabel = (family: string): string => labels.get(family) ?? family;
