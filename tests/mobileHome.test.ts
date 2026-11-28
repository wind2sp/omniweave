// The phone home screen, 시안 A (2026-11-28, chosen by the CEO): the headline on the logo's colours, 파일 열기, the formats
// it opens as badges (each picking only the format it names), then 이어서 하기 in the Android app (recent files) or
// 열기 → 고치기 → 원래 형식으로 in the phone browser (no recent list there, 2026-11-26), 바로 하기 2 × 2, the promise line.
// 'PC 기능 전체' moved to the tools tab. Rendered to markup here for both builds (isTauri: the Android app).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ tauri: false, recent: [] as unknown[] }));
vi.mock("../src/io/platform", async (orig) => ({ ...(await orig<typeof import("../src/io/platform")>()), get isTauri() { return env.tauri; } }));
vi.mock("../src/ui/mobile/recent", async (orig) => ({ ...(await orig<typeof import("../src/ui/mobile/recent")>()), loadRecent: () => env.recent }));

async function home(tauri: boolean, recent: unknown[] = []) {
  env.tauri = tauri;
  env.recent = recent;
  vi.resetModules();
  const { useLang } = await import("../src/i18n");
  useLang.getState().set("ko", false);
  const m = await import("../src/ui/mobile/MobileApp");
  return { html: renderToStaticMarkup(createElement(m.MobileApp)), FORMATS: m.FORMATS };
}
afterEach(() => vi.resetModules());

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("phone home (시안 A)", () => {
  it("phone browser: headline, 파일 열기, the main format badges and 기타, the open → edit → save line, four jobs, the promise; no recent list, no PC screen row", async () => {
    const { html } = await home(false);
    const t = text(html);
    for (const s of ["무엇이든 열고 고쳐서", "원래 형식 그대로", "파일 열기", "휴대폰·드라이브·받은 파일에서", "열 수 있는 주요 형식", "기타", "바로 하기", "빠른 도구 전체", "문서 고치기", "PDF에 서명", "스캔 → PDF", "사진 배경 지우기", "인터넷으로 안 나감", "광고 없음", "로그인 없음"])
      expect(t, s).toContain(s);
    for (const ext of ["DOC", "HWP", "XLS", "PPT", "PDF", "PSD", "AI", "SVG", "DWG", "DXF", "JPG"]) expect(html).toContain(`aria-label="${ext} 파일 열기"`);
    expect(html).toContain("m-thread-intro");
    expect(html).not.toContain("m-home-continue");
    expect(t).not.toContain("PC 기능 전체");
    expect(t).not.toContain("이어서 하기");
    // the browser's bottom bar has no 파일 tab
    expect(html.match(/<nav class="m-nav">.*?<\/nav>/)?.[0]).not.toContain("파일");
  });

  it("Android app with recent files: 이어서 하기 lists the last two and links to all of them, in place of the line", async () => {
    const now = Date.now();
    const recent = [
      { name: "견적서_12월.hwpx", size: 1000, path: "content://a", at: now, saved: now },
      { name: "매출현황_4분기.xlsx", size: 2000, path: "content://b", at: now - 86400e3 },
      { name: "세 번째.pdf", size: 3000, path: "content://c", at: now - 2 * 86400e3 },
    ];
    const { html } = await home(true, recent);
    const t = text(html);
    expect(t).toContain("이어서 하기");
    expect(t).toContain("최근 파일 모두");
    expect(t).toContain("견적서_12월.hwpx");
    expect(t).toContain("매출현황_4분기.xlsx");
    expect(t).not.toContain("세 번째.pdf");
    expect(t).toContain("원래 형식으로 저장함");
    expect(html).not.toContain("m-thread-intro");
    expect(html.match(/m-cont-row/g)?.length).toBe(2);
  });

  it("Android app before its first file: the line, as in the browser", async () => {
    const { html } = await home(true, []);
    expect(html).toContain("m-thread-intro");
    expect(html).not.toContain("m-home-continue");
  });

  it("each format badge picks only the format it names (PSD no JPG / PNG, AI no SVG)", async () => {
    const { FORMATS } = await home(false);
    const own: Record<string, string[]> = { DOC: ["doc", "docx"], HWP: ["hwp", "hwpx"], XLS: ["xls", "xlsx", "xlsm", "csv"], PPT: ["ppt", "pptx"], PDF: ["pdf"], PSD: ["psd", "psb"], AI: ["ai"], SVG: ["svg"], DWG: ["dwg"], DXF: ["dxf"], JPG: ["jpg", "jpeg"] };
    expect(Object.fromEntries(FORMATS.map((f) => [f.ext, f.exts]))).toEqual(own);
  });

  it("every new home string is in all four languages", async () => {
    const { DICTS } = await import("../src/i18n");
    const keys = ["hero1", "hero2", "heroEm", "heroSub", "openFile", "openFrom", "canOpen", "fmtOther", "fmtOtherLabel", "recentAll", "toolsAll", "job.edit", "job.editSub", "job.cutout", "job.cutoutSub", "trust.offline", "trust.noAds", "trust.noLogin"].map((k) => "mobile.v2." + k);
    for (const lang of ["ko", "en", "ja", "zh"] as const)
      for (const k of keys) expect((DICTS as Record<string, Record<string, string>>)[lang][k], `${lang} ${k}`).toBeTruthy();
    for (const lang of ["ko", "en", "ja", "zh"] as const) expect((DICTS as Record<string, Record<string, string>>)[lang]["mobile.v2.hero2"]).toContain("{em}");
  });
});
