// 네이버 1회 수동 로그인 → 자동화 전용 Chrome 프로필에 세션 저장.
//
// 사용법: `npm run naver:login`
//   - 헤드 브라우저(설치된 실제 Chrome)가 뜨면 직접 ID/PW를 입력하고 로그인.
//   - 자동 입력 ❌ — 네이버 자동화 탐지에 걸려 캡차/잠금이 뜨기 때문.
//   - 로그인 후 스크립트가 내 블로그(MyBlog.naver)에 접근해 세션과 계정을
//     검증하고, 성공 시 프로필에 남은 세션을 스냅샷(.playwright-session/naver.json)으로도 적는다.
//   - 이후 자동 발행은 **같은 프로필**을 열어 그 세션을 그대로 쓴다.
//
// 브라우저를 여는 자리는 `src/lib/naver-browser.ts` 하나다. 여기서 따로 띄우면 수동 로그인과
// 자동화가 서로 다른 브라우저·다른 프로필을 쓰게 되고, 그러면 사람이 등록한 기기가
// 자동화에 이어지지 않는다 — 그게 보호조치의 가장 큰 재료였다.
//
// 검증 로직: `MyBlog.naver`는 로그인한 계정의 블로그로 리다이렉트한다.
//   - nid.naver.com/nidlogin으로 튕기면 로그인 안 된 상태.
//   - 리다이렉트된 블로그가 이 블로그(`blogId()`)가 아니면 **다른 계정으로 로그인한 것**이다
//     (2026-09-25). 예전에는 "naver.com 안이면 성공"이라 복제 원본 블로그의 계정으로 로그인해도
//     성공으로 기록됐고, 이후 발행이 전부 다른 블로그 홈으로 튕겼다. 그 경우 이 창에서
//     로그아웃한 뒤 한 번 더 로그인할 기회를 주고, 그래도 다르면 세션을 저장하지 않고 끝낸다.

import path from "node:path";
import fs from "node:fs/promises";
import {
  NAVER_SESSION_PATH,
  naverProfileDir,
  openNaverBrowser,
  saveNaverSessionSnapshot,
} from "../src/lib/naver-browser";
import { storedNaverSessionExists } from "../src/lib/naver-session";
import { clearProtectionHold, readProtectionHold } from "../src/lib/naver-auto-login";
import { recordAccountEvent } from "../src/lib/account-events";
import { blogIdLower } from "../src/lib/blog-id";
import { matchNaverAccount, NAVER_AUTH_COOKIE_RE } from "../src/lib/naver-account-identity";

const SESSION_DIR = path.join(process.cwd(), ".playwright-session");

const LOGIN_URL = "https://nid.naver.com/nidlogin.login";
// PostWriteForm은 세션이 죽어도 에러 화면에 머물러 검증이 샌다(`naver-auto-login.ts`와 같은 기준).
const VERIFY_URL = "https://blog.naver.com/MyBlog.naver";
// 다른 계정이면 이 프로필의 로그인 쿠키를 지우고 다시 로그인할 기회. 무한히 돌지 않게 묶는다.
const ACCOUNT_RETRIES = 1;

async function main() {
  await fs.mkdir(SESSION_DIR, { recursive: true });

  console.log("[naver-login] 브라우저를 띄웁니다. 직접 로그인해주세요.");
  console.log("[naver-login] 자동 입력은 네이버 봇 탐지에 걸려 의도적으로 사용하지 않습니다.");

  // 기기를 이어받는다(2026-09-05). 프로필에는 만료된 인증 쿠키와 **기기 식별 쿠키가 함께**
  // 있고, 버리면 네이버 입장에서 매번 처음 보는 기기다 — 그 반복이 보호조치의 재료였다.
  const reuseSession = storedNaverSessionExists();
  const browser = await openNaverBrowser({
    headed: true,
    viewport: { width: 1280, height: 900 },
  });
  const context = browser.context;
  console.log(`[naver-login] 브라우저 프로필: ${naverProfileDir()}`);

  const page = await context.newPage();
  await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });

  // "로그인 상태 유지"를 미리 켜 둔다. 세션이 오래 살면 자동 재로그인 횟수가 줄고,
  // 재로그인 한 번이 곧 로그인 시도 1회라는 신호다. 못 켜도 진행한다(사람이 직접 켤 수 있다).
  //
  // 후보를 순서대로 시도하는 이유(2026-09-09): 여기도 `label[for='keep']` 하나만 눌러서
  // 현재 폼(`#loginStay`, name `nvlong`)에서는 아무 일도 하지 않고 있었다.
  const keepClicked = await clickKeepLogin(page);
  if (!keepClicked) {
    console.log("[naver-login] '로그인 상태 유지' 체크박스를 찾지 못했습니다 — 화면에서 직접 켜 주세요.");
  }

  const hold = readProtectionHold();
  if (hold) {
    console.log(
      `[naver-login] ⚠ 계정 보호조치가 감지된 상태입니다(${new Date(hold.detectedAt).toLocaleString("ko-KR")}).`
    );
    console.log(`[naver-login]   ${hold.message}`);
    console.log("[naver-login]   이 창에서 본인 확인까지 마치면 잠금을 해제합니다.");
  }

  console.log("[naver-login] 로그인 후 스크립트가 자동으로 검증합니다.");
  console.log("[naver-login] 검증을 위해 잠시 후 내 블로그로 이동합니다...");

  const expected = blogIdLower();
  if (!expected) {
    console.log("[naver-login] ⚠ 블로그 ID가 설정되지 않아 로그인한 계정이 맞는지 확인하지 못합니다.");
  }

  for (let round = 0; ; round++) {
    // 사용자가 로그인 완료할 시간 — 최대 5분 대기.
    // 네이버는 로그인 직후 main 페이지로 리디렉트되므로 nid가 빠지는 순간을 기준 삼는다.
    // 프로필에 이미 로그인된 계정이 있으면 로그인 화면이 곧바로 넘어가므로 여기서 기다리지 않는다.
    try {
      await page.waitForURL(
        (url) => !/nid\.naver\.com\/nidlogin/.test(url.toString()),
        { timeout: 5 * 60 * 1000 }
      );
    } catch {
      console.error("[naver-login] 5분 안에 로그인 완료를 감지하지 못했습니다.");
      await browser.close();
      process.exit(1);
    }

    console.log("[naver-login] 로그인 감지 완료. 내 블로그로 세션 검증 중...");
    await page.goto(VERIFY_URL, { waitUntil: "domcontentloaded" });
    const finalUrl = page.url();
    if (/nid\.naver\.com\/nidlogin/.test(finalUrl) || !/naver\.com/.test(finalUrl)) {
      // 주소에 계정 ID가 들어 있을 수 있어 출력하지 않는다.
      console.error("[naver-login] 검증 실패: 로그인 상태가 확인되지 않습니다. 다시 시도해주세요.");
      await browser.close();
      process.exit(1);
    }

    if (matchNaverAccount(finalUrl, expected).status !== "mismatch") break;

    // 계정 값은 출력하지 않는다(공개 저장소·로그 마스킹 규칙).
    console.error("[naver-login] ✖ 이 블로그와 다른 네이버 계정으로 로그인돼 있습니다.");
    recordAccountEvent({
      kind: "login",
      action: "수동 로그인 — 다른 계정 확인",
      outcome: "blocked",
      triggerSource: "manual",
      detail: { round },
    });
    if (round >= ACCOUNT_RETRIES) {
      console.error("[naver-login]   세션을 저장하지 않고 종료합니다. 이 블로그의 계정으로 다시 실행해주세요.");
      await browser.close();
      process.exit(1);
    }
    console.log("[naver-login]   이 창의 로그인을 지웁니다. 이 블로그의 계정으로 다시 로그인해주세요.");
    // 네이버 로그아웃 주소를 부르지 않는다 — 서버에서 그 계정의 세션을 끊으면 그 계정을 쓰는 다른
    // 프로젝트까지 흔들린다. 이 프로필의 인증 쿠키만 지우고 기기 쿠키는 남긴다(`naver-auto-login.ts`와 같다).
    await context.clearCookies({ name: NAVER_AUTH_COOKIE_RE });
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
    await clickKeepLogin(page);
  }

  await saveNaverSessionSnapshot(context);
  // 수동 로그인 성공 → 자동 로그인 백오프(연속 실패 잠금) 해제. 다음 자동 재로그인이 다시 가능해진다.
  await fs.rm(path.join(SESSION_DIR, "login-backoff.json"), { force: true }).catch(() => {});
  // 보호조치 홀드도 여기서 푼다. **사람이 헤드풀 창에서 실제로 로그인에 성공한 것**이
  // 보호조치가 풀렸다는 유일하게 믿을 수 있는 신호다 — 네이버가 아직 붙잡고 있으면
  // 위 검증이 통과하지 못한다. (대시보드 버튼은 사람의 확인만 받으므로 별도 경로다.)
  clearProtectionHold();
  recordAccountEvent({
    kind: "login",
    action: "수동 로그인 성공(헤드풀)",
    outcome: "ok",
    triggerSource: "manual",
    detail: { reuseSession, releasedHold: Boolean(hold) },
  });
  console.log(`[naver-login] ✅ 세션 저장: 프로필 ${naverProfileDir()} (스냅샷 ${NAVER_SESSION_PATH})`);
  console.log("[naver-login] 이후 자동 발행은 같은 프로필을 열어 이 세션을 그대로 씁니다.");

  // 사용자가 결과를 확인할 수 있게 잠시 대기.
  await page.waitForTimeout(2000);
  await browser.close();
}

// "로그인 상태 유지" 체크박스 후보. 자동 로그인(`naver-auto-login.ts`)과 같은 순서다 —
// 한쪽만 고치면 수동·자동의 세션 길이가 달라진다.
async function clickKeepLogin(page: import("playwright").Page): Promise<boolean> {
  for (const selector of ["#loginStay", "input[name='nvlong']", "#keep"]) {
    const box = page.locator(selector).first();
    if ((await box.count()) === 0) continue;
    if (await box.isChecked().catch(() => false)) return true;
    const id = await box.getAttribute("id").catch(() => null);
    if (id) {
      const clicked = await page
        .locator(`label[for='${id}']`)
        .first()
        .click({ timeout: 3_000 })
        .then(() => true)
        .catch(() => false);
      if (clicked && (await box.isChecked().catch(() => false))) return true;
    }
    await box.check({ force: true, timeout: 3_000 }).catch(() => {});
    if (await box.isChecked().catch(() => false)) return true;
  }
  return false;
}

main().catch((err) => {
  console.error("[naver-login] 실패:", err);
  process.exit(1);
});
