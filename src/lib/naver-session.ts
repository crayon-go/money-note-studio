import fs from "node:fs";
import path from "node:path";
import { NAVER_SESSION_PATH, naverProfileDir, openNaverBrowser } from "./naver-browser";
import { classifyNaverPage, naverPageStateAdvice, probeNaverPage, type NaverPageState } from "./naver-page-state";
import { blogIdLower } from "./blog-id";
import { matchNaverAccount, NAVER_ACCOUNT_MISMATCH_MESSAGE } from "./naver-account-identity";

// 세션 경로 상수의 집은 `naver-browser.ts`다(그쪽 주석 참고 — 순환 import를 피하려고 옮겼다).
// 기존 호출부가 이 모듈에서 가져가고 있어 그대로 재수출한다.
export { NAVER_SESSION_PATH };

/** 저장된 세션이 있을 수 있는가. 프로필 디렉터리가 실제 저장소이고, 스냅샷은 표시·씨앗이다. */
export function storedNaverSessionExists(): boolean {
  if (fs.existsSync(NAVER_SESSION_PATH)) return true;
  return fs.existsSync(path.join(naverProfileDir(), "Default", "Cookies"));
}

// `state`를 함께 돌려주는 이유: 만료(`login-required`)와 **보호조치**를 호출부가 구분해야 한다.
// 예전에는 둘 다 `ok: false`였고, 그러면 호출부가 하는 일이 똑같아진다 — 자동 재로그인 시도.
// 보호조치 상태에서의 재로그인이 정확히 계정을 더 위험하게 만드는 행동이었다(2026-09-05).
//
// 홀드를 세우는 것은 여기가 아니라 호출부(`ensure-naver-session.ts`)다.
export interface NaverLoginVerification {
  ok: boolean;
  detail: string;
  state: NaverPageState;
  // 로그인은 돼 있지만 이 블로그의 계정이 아니다. 만료가 아니므로 재로그인으로 풀리지 않는다.
  accountMismatch?: boolean;
}

export async function verifyNaverLogin(): Promise<NaverLoginVerification> {
  if (!storedNaverSessionExists()) {
    return { ok: false, detail: "세션 없음. npm run naver:login 실행 필요", state: "login-required" };
  }

  const browser = await openNaverBrowser({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await browser.context.newPage();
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
    // MyBlog.naver는 로그인한 계정의 블로그로 간다 — 그 주소로 계정이 맞는지 본다.
    if (matchNaverAccount(url, blogIdLower()).status === "mismatch") {
      return { ok: false, detail: NAVER_ACCOUNT_MISMATCH_MESSAGE, state, accountMismatch: true };
    }
    return { ok: true, detail: "내 블로그 접근 가능", state };
  } catch (err) {
    // 네트워크·브라우저 오류로 화면을 못 본 경우. **만료로 취급한다**(기존 동작 유지) —
    // 호출부는 재로그인 1회를 시도하고 그 시도에는 자체 가드(홀드·잠금·대기)가 있다.
    // 여기서 정상(`ok`)으로 적으면 만료된 세션으로 작업을 강행해 통째로 실패한다.
    return { ok: false, detail: err instanceof Error ? err.message : String(err), state: "login-required" };
  } finally {
    await browser.close();
  }
}
