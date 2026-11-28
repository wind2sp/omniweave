// A phone screenshot handed to the app ("공유" / "연결 프로그램" from the gallery, 2026-11-28: an empty screen, and the
// recent list had it after a restart) and the editor's '상세 편집' button.
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { displayName } from "../src/io/platform";
import { fingerprint } from "../src/ui/mobile/recent";
import { droppedFile, growing, pendingRecent, readCode, readHandedOver, uriSource } from "../src/ui/mobile/received";
import { nameWithExt } from "../src/ui/mobile/MobileApp";
import { viewKind } from "../src/ui/mobile/openDoc";

const png = (n = 64) => {
  const b = new Uint8Array(n);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return b;
};
const jpg = (n = 64) => {
  const b = new Uint8Array(n);
  b.set([0xff, 0xd8, 0xff, 0xe1]);
  return b;
};

describe("a screenshot handed to the phone app", () => {
  it("goes on the recent list only once it is shown (pending until then), never a result made here or on the web", () => {
    const d = { name: "Screenshot_20261128.png", bytes: png(), origin: "received" };
    const p = pendingRecent(true, 7, d, "content://media/external/images/media/31", fingerprint, 1000);
    expect(p).toEqual({ key: 7, item: { name: d.name, size: 64, path: "content://media/external/images/media/31", at: 1000, fp: fingerprint(d.bytes) } });
    expect(pendingRecent(false, 7, d, null, fingerprint)).toBeNull();
    expect(pendingRecent(true, 7, { ...d, origin: "result" }, null, fingerprint)).toBeNull();
  });

  it("is named and shown as a picture whatever the gallery calls it", () => {
    // a MediaStore URI has only the id: the name comes from the provider, or the bytes say what it is
    expect(displayName("content://media/external/images/media/1000012345")).toBe("1000012345");
    expect(nameWithExt("1000012345", png())).toBe("사진.png");
    expect(nameWithExt("", jpg())).toBe("사진.jpg");
    expect(nameWithExt("스크린샷 2026-11-28 오후 9", png())).toBe("스크린샷 2026-11-28 오후 9.png");
    expect(nameWithExt("Screenshot_20261128-215501_One UI Home.JPG", jpg())).toBe("Screenshot_20261128-215501_One UI Home.JPG");
    for (const n of ["a.PNG", "b.JPG", "c.jpeg", "사진.png", nameWithExt("1000012345", png())]) expect(viewKind(n)).toBe("image");
  });

  it("dropped on the phone web screen: the first file", () => {
    const f1 = { name: "omw-a.PNG" } as File;
    expect(droppedFile({ files: [f1, { name: "b" }] } as unknown as DataTransfer)).toBe(f1);
    expect(droppedFile({ files: [] } as unknown as DataTransfer)).toBeNull();
    expect(droppedFile(null)).toBeNull();
  });

  it("a viewer or editor that breaks says so in place of an empty screen; a picture that cannot be decoded too", () => {
    const app = readFileSync("src/ui/mobile/MobileApp.tsx", "utf8");
    expect(app).toMatch(/class OpenGuard extends Component/);
    expect(app).toMatch(/<OpenGuard key=\{"v" \+ doc\.key\}/);
    expect(app).toMatch(/<OpenGuard key=\{"e" \+ editing\.key\}/);
    // show() itself no longer puts the file on the list (only opened() does, after the viewer / editor said so)
    const show = app.slice(app.indexOf("const show = useCallback"), app.indexOf("const run = useCallback"));
    expect(show).not.toMatch(/addRecent\(/);
    const viewer = readFileSync("src/ui/mobile/MobileViewer.tsx", "utf8");
    expect(viewer).toMatch(/onError=\{imageFailed\}/);
  });
});

describe("the editor's way to the PC editing screen", () => {
  it("is a word, '상세 편집', in every language", () => {
    const want = { ko: "상세 편집", en: "Full edit", ja: "詳細編集", zh: "详细编辑" } as const;
    for (const [lang, word] of Object.entries(want)) {
      const d = JSON.parse(readFileSync(`src/i18n/parts/mobile-desk/${lang}.json`, "utf8"));
      expect(d["mobile.desk.fullEdit"]).toBe(word);
      for (const k of ["mobile.open.badImage", "mobile.open.crashed", "mobile.open.back"]) expect(d[k], `${lang} ${k}`).toBeTruthy();
    }
    const ed = readFileSync("src/ui/mobile/editor/MobileEditor.tsx", "utf8");
    const btn = ed.slice(ed.indexOf('className="m-btn m-ed-all"'), ed.indexOf("m-ed-save"));
    expect(btn).toMatch(/tr\("mobile\.desk\.fullEdit"\)/);
    expect(btn).not.toMatch(/<Icon name="more"/);
  });
});

describe("a file handed over the moment it was made (a screenshot from the system's thumbnail)", () => {
  const jpgDone = (n = 40) => { const b = jpg(n); b[n - 2] = 0xff; b[n - 1] = 0xd9; return b; };
  const fast = { waitMs: 0, sleep: async () => {} };

  it("is read again while it fails or is empty, then taken", async () => {
    const answers: (Uint8Array | Error)[] = [new Error("java.io.FileNotFoundException: pending"), new Uint8Array(0), jpgDone()];
    const r = await readHandedOver(async () => { const a = answers.shift()!; if (a instanceof Error) throw a; return a; }, fast);
    expect(r.bytes?.length).toBe(40);
    expect(r.attempts).toBe(3);
  });

  it("waits for a picture still being written (no end marker) until its size settles", async () => {
    const part = jpg(20);
    const reads = [part, jpgDone(40)];
    const r = await readHandedOver(async () => reads.shift() ?? jpgDone(40), fast);
    expect(r.bytes?.length).toBe(40);
    // a JPEG without its end marker whose size no longer changes is taken as it is
    const r2 = await readHandedOver(async () => jpg(30), fast);
    expect(r2.bytes?.length).toBe(30);
    expect(r2.attempts).toBe(2);
  });

  it("gives up after the tries with a short reason code", async () => {
    const perm = await readHandedOver(async () => { throw new Error("SecurityException: app has no access to content://media/external/images/media/31"); }, { ...fast, tries: 3 });
    expect(perm.bytes).toBeUndefined();
    expect(perm.code).toBe("R-PERM");
    expect((await readHandedOver(async () => new Uint8Array(0), { ...fast, tries: 3 })).code).toBe("R-EMPTY");
    expect(readCode(new Error("No such file or directory"))).toBe("R-GONE");
  });

  it("records where a file came from, never its name", () => {
    expect(uriSource("content://media/external/images/media/31")).toBe("content://media");
    expect(uriSource("content://com.samsung.android.app.smartcapture.fileprovider/x/Screenshot_1.jpg")).toBe("content://com.samsung.android.app.smartcapture.fileprovider");
    expect(growing(jpgDone())).toBe(false);
    expect(growing(jpg(20))).toBe(true);
    expect(growing(new TextEncoder().encode("%PDF-1.7"))).toBe(false);
  });

  it("other apps' files come in through OpenActivity, which passes them on without the caller's task flags", () => {
    const kt = readFileSync("src-tauri/gen/android/app/src/main/java/app/omniweave/studio/OpenActivity.kt", "utf8");
    expect(kt).toMatch(/setClass\(this, MainActivity::class\.java\)/);
    expect(kt).toMatch(/fwd\.flags = grants or Intent\.FLAG_GRANT_READ_URI_PERMISSION or Intent\.FLAG_ACTIVITY_NEW_TASK/);
    const app = readFileSync("src/ui/mobile/MobileApp.tsx", "utf8");
    expect(app).toMatch(/readHandedOver\(\(\) => readFile\(u\)\)/);
    for (const lang of ["ko", "en", "ja", "zh"]) {
      const d = JSON.parse(readFileSync(`src/i18n/parts/mobile-desk/${lang}.json`, "utf8"));
      expect(d["mobile.recv.failMsg"]).toContain("{code}");
    }
  });
});

describe("the notice for a handed-over file that could not be read", () => {
  it("has only 확인, and comes after the busy cover is gone", () => {
    const app = readFileSync("src/ui/mobile/MobileApp.tsx", "utf8");
    const take = app.slice(app.indexOf("let failedCode"), app.indexOf("nothing of it is lost"));
    expect(take).toMatch(/noCancel: true/);
    // asked outside run(): the 처리하는 중 cover is gone by then
    expect(take.indexOf("if (failedCode)")).toBeGreaterThan(take.indexOf("show({ name, bytes: r.bytes"));
    expect(take.indexOf("await ask(")).toBeGreaterThan(take.indexOf("if (failedCode)"));
    expect(readFileSync("src/ui/mobile/prompt.tsx", "utf8")).toMatch(/!a\.noCancel &&/);
  });
});
