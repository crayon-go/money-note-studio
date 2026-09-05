import { chromium } from "playwright";
import { desktopUserAgent } from "./browser-ua";
import fs from "node:fs";
import path from "node:path";
import { classifyNaverPage, naverPageStateAdvice, probeNaverPage, type NaverPageState } from "./naver-page-state";

export const NAVER_SESSION_PATH = path.join(process.cwd(), ".playwright-session", "naver.json");

// `state`를 함께 돌려주는 이유: 만료(`login-required`)와 **보호조치**를 호출부가 구분해야 한다.
// 예전에는 둘 다 `ok: false`였고, 그러면 호출부가 하는 일이 똑같아진다 — 자동 재로그인 시도.
// 보호조치 상태에서의 재로그인이 정확히 계정을 더 위험하게 만드는 행동이었다(2026-09-05).
//
// 홀드를 세우는 것은 여기가 아니라 호출부(`ensure-naver-session.ts`)다. 이 모듈은
// `naver-auto-login.ts`가 세션 경로 상수를 가져가는 곳이라, 반대로 그쪽을 import하면
// 순환 import가 된다.
export async function verifyNaverLogin(): Promise<{ ok: boolean; detail: string; state: NaverPageState }> {
  if (!fs.existsSync(NAVER_SESSION_PATH)) {
    return { ok: false, detail: "세션 없음. npm run naver:login 실행 필요", state: "login-required" };
  }

  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  try {
    const context = await browser.newContext({
      storageState: NAVER_SESSION_PATH,
      locale: "ko-KR",
      timezoneId: "Asia/Seoul",
      viewport: { width: 1280, height: 900 },
      userAgent: desktopUserAgent(browser),
    });
    const page = await context.newPage();
    // 인증 검증 URL로 MyBlog.naver를 쓴다. PostWriteForm.naver는 세션이 죽어도 nidlogin으로
    // '리다이렉트'하지 않고 "유효하지 않은 요청" 에러 페이지를 그대로 보여줘서, URL만 보면
    // 만료를 못 잡는 false positive가 났다(2026-06-17 실측). MyBlog.naver는 미인증 시
    // nidlogin으로 깔끔하게 튕기므로 만료 감지가 확실하다.
    await page.goto("https://blog.naver.com/MyBlog.naver", {
      waitUntil: "commit",
      timeout: 20_000,
    });
    await page.waitForTimeout(2500);
    const probe = await probeNaverPage(page);
    const state = classifyNaverPage(probe);
    const url = probe.url;
    await context.close().catch(() => {});
    if (state === "protection") {
      return { ok: false, detail: `계정 보호조치 화면. ${naverPageStateAdvice(state)}`, state };
    }
    if (state === "login-required") {
      return { ok: false, detail: "네이버 로그인 만료. npm run naver:login 실행 필요", state };
    }
    if (!/naver\.com/.test(url)) {
      return { ok: false, detail: `예상하지 못한 URL: ${url}`, state };
    }
    // 리다이렉트는 없지만 "유효하지 않은 요청/로그인이 필요" 류 에러 본문이면 만료로 본다.
    if (/유효하지 않은 요청|로그인이 필요|페이지를 찾을 수 없/.test(probe.bodyText)) {
      return { ok: false, detail: "네이버 로그인 만료(에러 페이지). npm run naver:login 실행 필요", state: "login-required" };
    }
    if (state !== "ok") {
      // 캡차·추가 인증 화면이 내 블로그 검증 단계에서 뜬 경우. 만료로 적으면 호출부가
      // 자동 재로그인을 시도하고, 그 시도는 같은 화면에서 다시 막힌다.
      return { ok: false, detail: naverPageStateAdvice(state), state };
    }
    return { ok: true, detail: "내 블로그 접근 가능", state };
  } catch (err) {
    // 네트워크·브라우저 오류로 화면을 못 본 경우. **만료로 취급한다**(기존 동작 유지) —
    // 호출부는 재로그인 1회를 시도하고 그 시도에는 자체 가드(홀드·잠금·대기)가 있다.
    // 여기서 정상(`ok`)으로 적으면 만료된 세션으로 작업을 강행해 통째로 실패한다.
    return { ok: false, detail: err instanceof Error ? err.message : String(err), state: "login-required" };
  } finally {
    await browser.close().catch(() => {});
  }
}
