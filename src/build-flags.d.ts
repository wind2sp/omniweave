/** true in the phone app's own build (vite build --mode mobile, vite.config.ts): the desktop editor is left out */
declare const __OMW_MOBILE__: boolean;
/** true in a build for the browser (not `tauri build`, not the phone app): the web spelling checker (ui/spellWeb.ts,
 *  Hunspell + dictionaries) is built in; the desktop and phone apps use the system's checker and leave it out */
declare const __OMW_WEB_SPELL__: boolean;

/** hunspell-asm's Emscripten runtime (CommonJS, no types): ui/spellWorker.ts */
declare module "*/hunspell-asm/dist/esm/lib/browser/hunspell.js" {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const runtime: (module: Record<string, unknown>) => any;
  export default runtime;
}
