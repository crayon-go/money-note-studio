// 저장된 자격증명으로 네이버 자동 로그인 → 자동화 전용 Chrome 프로필에 세션 저장.
//
// 주의(왜 이렇게 조심하는가):
//   기존 scripts/naver-login.ts 주석대로, 네이버는 자동 입력을 탐지하면 캡차·2단계 인증·
//   신규기기 등록을 띄운다. 봇은 이걸 못 푼다. 그래서 이 엔진은:
//     1) 사람처럼 한 글자씩 지연을 두고 타이핑(탐지 완화 — 완전 우회는 아님)
//     2) 캡차/2FA/신규기기 화면을 감지하면 "성공인 척" 하지 않고 즉시 실패로 반환
//        → 사용자에게 수동 로그인(npm run naver:login 또는 헤디드)을 안내한다.
//     3) 연속 실패가 누적되면 계정 잠금 위험 → 실패 캡 + 백오프로 시도 자체를 막는다.
//   selector는 probe(2026-06-13)로 확정: #id, #pw, .btn_login(id=log.login).
//
// 가드 ③은 **두 조각**이다. 섞어 두면 UI가 못 쓰게 된다(아래 `AutoLoginGate` 주석 참고).
//
// 2026-09-05 추가 — 보호조치가 두 번 걸린 뒤 세 가지를 더 넣었다:
//   ④ **기기 쿠키를 이어받는다.** 이전에는 매 재로그인이 storageState 없는 새 컨텍스트였다.
//      네이버는 기기 쿠키(NNB 등)로 기기를 식별하므로, 세션이 만료될 때마다 "처음 보는
//      기기에서의 로그인"이 반복됐다. 그게 보호조치의 가장 큰 재료다.
//   ⑤ **"로그인 상태 유지"를 켠다.** 로그인 횟수 자체를 줄이는 것이 가장 확실한 완화다.
//   ⑥ **보호조치 화면을 따로 알아본다**(`naver-page-state.ts`). 예전에는 이 화면이
//      "아이디/비밀번호 불일치"로 오분류돼, 안내가 "자격증명을 다시 저장하세요"였고 그러면
//      잠금이 풀려 **이미 걸린 계정에 로그인을 또 밀어넣었다.** 그래서 보호조치는 연속 실패
//      카운터가 아니라 **별도 홀드 파일**로 잠근다 — 자격증명을 다시 저장해도 풀리지 않고,
//      사람이 네이버에서 직접 해제하고 화면에서 "해제 확인"을 눌러야 풀린다.
//
// 2026-09-09 재발 뒤 실측으로 고친 것(그날 계정을 만진 것은 이 경로 **한 번**뿐이었다):
//   ⑦ **브라우저를 `naver-browser.ts`가 만든다.** 이 파일이 띄우던 headless shell 바이너리가
//      요청마다 `sec-ch-ua`에 HeadlessChrome을 적어 보내고 있었다(그쪽 주석에 실측값).
//   ⑧ **"로그인 상태 유지"가 켜진 적이 없었다.** `#keep`을 찾고 있었는데 현재 폼의 체크박스는
//      `#loginStay`(name `nvlong`)라 `count()===0`으로 조용히 false였다 — ⑤의 절반이 실효가
//      없었다. 지금은 후보를 순서대로 시도하고, **켜졌는지와 인증 쿠키가 만료 시각을 받았는지**를
//      따로 확인해 둘 다 기록한다. 못 켜면 계정 기록에 실패로 남긴다(조용히 넘기지 않는다).
//   ⑨ **타이핑 간격이 등차수열이었다.** `80 + ((nowMs + i*37) % 100)`은 80·117·154·91…로
//      차이가 +37/−63만 반복하고, 아이디와 비밀번호가 같은 seed를 써서 첫 글자 간격까지 같았다.
//      로그인 폼에는 행위 수집 필드(`#bvsd`)가 있다. 지금은 필드별 seed + 섞는 해시이고,
//      **마우스 이동이 0이었던 것**도 함께 고쳤다.
//   ⑩ **실패로 끝난 화면의 증거를 남긴다.** 그날 보호조치를 우리 코드가 본 적이 없어
//      `account_events`에 화면이 하나도 없었다. 이제 `ok`가 아닌 결말에는 제목·URL·본문
//      앞부분을 함께 적는다(저장 직전 `maskAccountSecrets()`를 지난다).

import type { BrowserContext, Page } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { getCredentials, type NaverCredentials } from "./naver-credentials";
import { openNaverBrowser, saveNaverSessionSnapshot } from "./naver-browser";
import { storedNaverSessionExists } from "./naver-session";
import { recordAccountEvent } from "./account-events";
import { blogIdLower } from "./blog-id";
import {
  matchNaverAccount,
  NAVER_ACCOUNT_SWITCH_FAILED_MESSAGE,
  NAVER_AUTH_COOKIE_RE,
  NAVER_CREDENTIAL_ACCOUNT_MISMATCH_MESSAGE,
} from "./naver-account-identity";
import {
  classifyNaverPage,
  naverPageStateAdvice,
  probeNaverPage,
  type NaverPageProbe,
  type NaverPageState,
} from "./naver-page-state";

const SESSION_DIR = path.join(process.cwd(), ".playwright-session");
const BACKOFF_PATH = path.join(SESSION_DIR, "login-backoff.json");
// 보호조치 홀드. 연속 실패 카운터(`login-backoff.json`)와 **다른 파일**인 이유는 해제 경로가
// 달라야 하기 때문이다(위 ⑥ 참고).
const PROTECTION_HOLD_PATH = path.join(SESSION_DIR, "protection-hold.json");

const LOGIN_URL = "https://nid.naver.com/nidlogin.login";
// PostWriteForm.naver는 세션이 죽어도 리다이렉트 없이 에러 페이지를 보여줘 검증이 새기 때문에
// 미인증 시 nidlogin으로 확실히 튕기는 MyBlog.naver로 검증한다(verifyNaverLogin과 동일 기준).
const VERIFY_URL = "https://blog.naver.com/MyBlog.naver";

// 연속 실패가 이 횟수에 도달하면 자동 로그인을 잠근다(계정 잠금 방지). 수동 로그인 성공 시 해제.
const MAX_CONSECUTIVE_FAILURES = 3;
// 실패 후 다음 시도까지 최소 대기(분). 시도마다 늘린다(2^n).
const BASE_BACKOFF_MIN = 5;

// 이 시도를 **누가 일으켰는가**. 백오프 대기를 적용할지 가르는 유일한 기준이다.
//   "auto"  — 워커·발행·이웃 러너가 `ensureNaverSession()`을 지나며 부른 것. 보는 사람이
//             없으므로 실패가 쌓이면 그대로 계속 두드린다. 대기를 반드시 지킨다.
//   "manual" — 사용자가 대시보드에서 "지금 재로그인"을 누른 것. 사람이 화면을 보고 있고,
//             보통 방금 비밀번호를 고쳤거나 캡차를 풀고 온 직후다.
// **기본값은 "auto"다** — 새 호출부가 빼먹으면 보수적인 쪽으로 떨어져야 한다.
export type AutoLoginTrigger = "auto" | "manual";

export type AutoLoginCode =
  | "ok"
  | "no-credentials" // 저장된 자격증명 없음
  | "captcha" // 캡차/2FA/신규기기 — 사람이 풀어야 함
  | "bad-credentials" // 아이디/비번 틀림(추정)
  | "backoff" // 연속 실패로 잠김 — 수동 로그인 필요
  | "protected" // 계정에 보호조치 — 사람이 네이버에서 풀어야 함(재시도 금지)
  | "account-mismatch" // 로그인 쿠키를 지워도 다른 계정 세션이 남음 — 사람이 계정을 바꿔야 함
  | "error"; // 그 외 오류

export interface AutoLoginResult {
  ok: boolean;
  code: AutoLoginCode;
  message: string;
}

interface BackoffState {
  failures: number;
  lastAttempt: number; // epoch ms
}

function readBackoff(): BackoffState {
  try {
    return JSON.parse(fs.readFileSync(BACKOFF_PATH, "utf8")) as BackoffState;
  } catch {
    return { failures: 0, lastAttempt: 0 };
  }
}

function writeBackoff(state: BackoffState) {
  fs.mkdirSync(SESSION_DIR, { recursive: true });
  fs.writeFileSync(BACKOFF_PATH, JSON.stringify(state), { mode: 0o600 });
}

// 보호조치 홀드 — 네이버가 계정을 붙잡은 상태. 이 파일이 있으면 자동·수동 모두 로그인하지 않는다.
//
// **수동까지 막는 이유**가 백오프 대기와 정반대라는 점이 중요하다. 백오프는 사람이 보고 있으면
// 건너뛰어도 되는 값이었다(고칠 방법을 찾으러 온 사용자를 막을 이유가 없다). 보호조치는 반대다 —
// 이 상태에서 자동 입력으로 로그인을 더 시도하는 것이 정확히 계정을 더 위험하게 만드는 행동이고,
// 사람이 할 일은 이 화면에서 버튼을 누르는 게 아니라 **브라우저에서 직접 네이버에 들어가
// 본인 확인을 마치는 것**이다. 그걸 끝냈다는 신호만 이 홀드를 지운다.
export interface ProtectionHold {
  detectedAt: number;
  state: NaverPageState;
  message: string;
  /** 감지 순간 계정을 쓰고 있던 작업(있으면). 원인 추적의 출발점이다. */
  operation: string | null;
}

export function readProtectionHold(): ProtectionHold | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(PROTECTION_HOLD_PATH, "utf8")) as ProtectionHold;
    return parsed && typeof parsed.detectedAt === "number" ? parsed : null;
  } catch {
    // 파일이 없거나 깨졌으면 홀드 없음으로 본다. 깨진 파일 때문에 영구히 잠기면
    // 사용자가 지울 파일을 찾아야 하고, 그건 화면에서 안내할 수 있는 상태가 아니다.
    return null;
  }
}

/** 보호조치 감지 — 홀드를 세우고 계정 기록에 남긴다. 이미 홀드가 있으면 첫 감지 시각을 유지한다. */
export function setProtectionHold(input: {
  state: NaverPageState;
  message: string;
  operation?: string | null;
  url?: string | null;
  nowMs?: number;
}): ProtectionHold {
  const existing = readProtectionHold();
  const hold: ProtectionHold = {
    detectedAt: existing?.detectedAt ?? (input.nowMs ?? Date.now()),
    state: input.state,
    message: input.message,
    operation: input.operation ?? null,
  };
  fs.mkdirSync(SESSION_DIR, { recursive: true });
  fs.writeFileSync(PROTECTION_HOLD_PATH, JSON.stringify(hold), { mode: 0o600 });
  if (!existing) {
    recordAccountEvent({
      kind: "protection",
      action: "보호조치 화면 감지 — 자동 로그인 잠금",
      outcome: "detected",
      pageState: input.state,
      url: input.url ?? null,
      message: input.message,
      operation: input.operation ?? undefined,
    });
  }
  return hold;
}

/** 사람이 네이버에서 보호조치를 해제했다고 알린 경우에만 호출한다. */
export function clearProtectionHold(): void {
  const hold = readProtectionHold();
  if (fs.existsSync(PROTECTION_HOLD_PATH)) fs.rmSync(PROTECTION_HOLD_PATH);
  if (hold) {
    recordAccountEvent({
      kind: "protection",
      action: "보호조치 해제 확인 — 자동 로그인 잠금 해제",
      outcome: "info",
      pageState: hold.state,
      message: `홀드 유지 ${Math.round((Date.now() - hold.detectedAt) / 60_000)}분`,
    });
  }
}

// 지금 자동 로그인이 허용되는가. **잠금과 대기를 분리해 돌려준다** — 이 둘은 막는 이유가
// 다르고, 하나로 뭉쳐 두면(예전 `autoLoginCooldownMs`가 잠김을 Infinity로 표현했다) 호출부가
// 구분할 수 없어 UI까지 같이 막혔다.
//
//   locked — 연속 실패가 상한에 도달했다. **계정 잠금을 막는 실질적인 가드가 이것이다.**
//            사람이 눌렀든 워커가 불렀든 시도하지 않는다. 자격증명을 다시 저장하거나
//            수동 로그인에 성공하면 풀린다.
//   waitMs — 다음 시도까지 남은 간격(지수 백오프). 상한에 도달하기 전 1~2회를 **띄워 놓는**
//            역할뿐이다. 시도 자체는 이미 3회로 묶여 있으므로 이 간격이 계정을 지키는 것은
//            아니다. 그래서 `trigger: "manual"`은 이 대기를 건너뛴다.
export interface AutoLoginGate {
  locked: boolean;
  waitMs: number;
  failures: number;
  // 보호조치 홀드. `locked`와 **함께** 싣는 이유: 화면이 잠긴 이유를 구분해야 안내가 달라진다.
  // 연속 실패 잠금은 "자격증명을 다시 저장"으로 풀리고, 보호조치는 그걸로 풀리지 않는다.
  protection: ProtectionHold | null;
  // 잠금까지의 상한. UI가 "3회 중 1회 실패"를 적으려면 필요한데, 화면에 숫자를 박아 두면
  // 여기 값을 바꿨을 때 안내만 조용히 낡는다. 그래서 서버가 함께 내려보낸다.
  maxFailures: number;
}

export function autoLoginGate(nowMs: number): AutoLoginGate {
  const state = readBackoff();
  const max = MAX_CONSECUTIVE_FAILURES;
  const protection = readProtectionHold();
  // 보호조치는 실패 횟수와 무관하게 잠근다.
  if (protection) {
    return { locked: true, waitMs: 0, failures: state.failures, maxFailures: max, protection };
  }
  if (state.failures === 0) return { locked: false, waitMs: 0, failures: 0, maxFailures: max, protection: null };
  if (state.failures >= max) {
    return { locked: true, waitMs: 0, failures: state.failures, maxFailures: max, protection: null };
  }
  const waitMin = BASE_BACKOFF_MIN * Math.pow(2, state.failures - 1);
  const readyAt = state.lastAttempt + waitMin * 60_000;
  return {
    locked: false,
    waitMs: Math.max(0, readyAt - nowMs),
    failures: state.failures,
    maxFailures: max,
    protection: null,
  };
}

export function clearLoginBackoff() {
  if (fs.existsSync(BACKOFF_PATH)) fs.rmSync(BACKOFF_PATH);
}

// 결정적 의사난수. `Math.random()`을 쓰지 않는 이유는 발행 시각 규칙과 같다 — 같은 입력에
// 같은 수열이 나와야 테스트가 분포를 잴 수 있다. 대신 **섞는다**: 예전 식은 나머지 연산만 써서
// 간격이 등차수열(+37/−63 반복)이었고, 그건 흔들림이 아니라 규칙적인 패턴이다.
function mix32(value: number): number {
  let x = value | 0;
  x = (x ^ (x >>> 16)) * 0x7feb352d;
  x = (x ^ (x >>> 15)) * 0x846ca68b;
  x = x ^ (x >>> 16);
  return x >>> 0;
}

// 필드마다 다른 seed. 아이디와 비밀번호가 같은 `nowMs`를 쓰면 두 필드의 간격 수열이 통째로
// 같아진다(첫 글자 간격까지 같았다).
function typingSeed(field: string, nowMs: number): number {
  let hash = nowMs | 0;
  for (let i = 0; i < field.length; i++) hash = mix32(hash + field.charCodeAt(i) * 0x9e3779b1);
  return hash;
}

/** 글자당 지연(ms). 범위는 80~180 — 가드 ①이 정한 값이고 좁히지 않는다. */
export function keystrokeDelayMs(seed: number, index: number): number {
  return 80 + (mix32(seed + index * 0x9e3779b1) % 101);
}

// 클릭 전에 마우스를 실제로 움직인다.
//
// 왜: 실측에서 자동 로그인은 마우스 이벤트가 **0**이었다. 사람이 아이디 칸을 누르려면 반드시
// 궤적이 남는다. 목표점 근처까지 두 번에 나눠 옮기고, 클릭 자체는 locator에 맡긴다 —
// 좌표로 직접 누르면 화면이 조금 밀렸을 때 빈 곳을 누르고, 그건 로그인 실패로 나타난다.
//
// 요소를 못 찾으면 조용히 넘어간다: 이동은 보조 신호이고, 여기서 던지면 이동 하나 때문에
// 로그인 경로 전체가 막힌다.
async function moveMouseTo(page: Page, selector: string, seed: number): Promise<void> {
  try {
    const box = await page.locator(selector).first().boundingBox({ timeout: 3_000 });
    if (!box) return;
    const jitterX = (mix32(seed) % 11) - 5;
    const jitterY = (mix32(seed + 7) % 7) - 3;
    const targetX = box.x + box.width / 2 + jitterX;
    const targetY = box.y + box.height / 2 + jitterY;
    const wayX = box.x + (mix32(seed + 13) % Math.max(1, Math.round(box.width)));
    const wayY = box.y - 40 - (mix32(seed + 19) % 40);
    await page.mouse.move(Math.max(0, wayX), Math.max(0, wayY), { steps: 12 });
    await page.waitForTimeout(40 + (mix32(seed + 23) % 90));
    await page.mouse.move(targetX, targetY, { steps: 10 });
    await page.waitForTimeout(30 + (mix32(seed + 29) % 70));
  } catch {
    // 위 주석 참고 — 이동 실패는 로그인 실패가 아니다.
  }
}

// 사람처럼 한 글자씩 입력. 칸으로 마우스를 옮긴 뒤 클릭하고, 글자마다 80~180ms 쉰다.
async function humanType(page: Page, selector: string, text: string, nowMs: number) {
  const seed = typingSeed(selector, nowMs);
  await moveMouseTo(page, selector, seed);
  await page.click(selector);
  await page.waitForTimeout(120 + (mix32(seed + 31) % 180));
  for (let i = 0; i < text.length; i++) {
    await page.type(selector, text[i], { delay: 0 });
    const jitter = keystrokeDelayMs(seed, i);
    await page.waitForTimeout(jitter);
  }
}

// 로그인 버튼 클릭. 네이버 반응형 개편으로 버튼 셀렉터가 여러 개라, 후보를 순서대로 시도한다.
// 각 후보는 보일 때만(visible) 짧은 타임아웃으로 클릭 — 없는 셀렉터에서 30초씩 낭비하지 않게.
async function clickLoginButton(page: Page, nowMs: number): Promise<void> {
  const candidates = [
    "#loginBtn_row",
    "#loginBtn_column",
    "button:has-text('로그인')",
    ".btn_login", // 구버전 fallback
    "#log\\.login",
  ];
  for (const sel of candidates) {
    const locator = page.locator(sel).first();
    try {
      if (await locator.isVisible({ timeout: 1500 }).catch(() => false)) {
        // 버튼도 마우스로 다가가서 누른다(비밀번호 칸에서 버튼까지의 이동이 남는다).
        await moveMouseTo(page, sel, typingSeed(sel, nowMs));
        await locator.click({ timeout: 5_000 });
        return;
      }
    } catch {
      // 이 후보 실패 — 다음 후보로.
    }
  }
  // 마지막 수단: 비밀번호 필드에서 Enter로 폼 제출.
  await page.locator("#pw").press("Enter").catch(() => {});
}

// "로그인 상태 유지" 체크박스를 켠다.
//
// 왜 켜는가: 세션이 오래 살아 있으면 재로그인 횟수가 줄고, 재로그인 한 번이 곧 "로그인 시도
// 1회"라는 신호다. 2026-08~09 보호조치 구간에서 세션 만료 → 자동 재로그인이 하루에 여러 번
// 일어났고, 그 빈도 자체가 사람의 사용 패턴과 달랐다.
//
// 못 켜도 로그인은 계속 진행한다(조용한 폴백을 허용하는 이유): 체크박스를 못 찾는 경우는
// 네이버가 화면을 바꾼 경우뿐이고, 그때도 로그인 자체는 된다. 실패하는 것보다 세션이 짧아지는
// 편이 낫다. **다만 조용히 넘기지는 않는다** — 못 켰으면 계정 기록에 실패로 남긴다.
//
// 셀렉터가 후보 목록인 이유(2026-09-09): 이 함수는 `#keep`만 찾고 있었고 현재 폼의 체크박스는
// `#loginStay`(name `nvlong`)다. `count()===0`으로 조용히 false를 돌려줬기 때문에 이 기능이
// **켜진 적이 없었다.** 다음에 네이버가 id를 또 바꾸면 name 후보가 받아낸다.
const KEEP_LOGIN_SELECTORS = ["#loginStay", "input[name='nvlong']", "#keep"] as const;

interface KeepLoginResult {
  /** 체크박스가 켜진 상태로 확인됐는가. */
  on: boolean;
  /** 실제로 걸린 셀렉터. 네이버가 화면을 바꿨을 때 어느 후보가 살아 있는지 기록에 남는다. */
  selector: string | null;
}

async function enableKeepLogin(page: Page): Promise<KeepLoginResult> {
  for (const selector of KEEP_LOGIN_SELECTORS) {
    try {
      const keep = page.locator(selector).first();
      if ((await keep.count()) === 0) continue;
      if (await keep.isChecked().catch(() => false)) return { on: true, selector };
      // 체크박스는 CSS로 숨겨져 있을 수 있어 라벨을 먼저 누른다.
      const id = await keep.getAttribute("id").catch(() => null);
      const label = id ? page.locator(`label[for='${id}']`).first() : null;
      if (label && (await label.isVisible({ timeout: 1_000 }).catch(() => false))) {
        await label.click({ timeout: 3_000 });
      } else {
        await keep.check({ force: true, timeout: 3_000 });
      }
      const on = await keep.isChecked().catch(() => false);
      if (on) return { on, selector };
    } catch {
      // 이 후보 실패 — 다음 후보로.
    }
  }
  return { on: false, selector: null };
}

/**
 * 인증 쿠키가 **만료 시각을 받았는가**. "로그인 상태 유지"가 실제로 먹었는지의 결과 확인이다.
 *
 * 체크박스가 켜진 것과 세션이 오래 사는 것은 다른 사실이다 — 켜졌다고 기록하고 쿠키는 여전히
 * 세션 쿠키(브라우저를 닫으면 사라짐)일 수 있고, 그러면 재로그인 빈도는 하나도 줄지 않는다.
 * 실패해도 로그인은 성공으로 둔다(확인 실패가 로그인 실패는 아니다).
 */
async function authCookiePersistence(
  context: BrowserContext
): Promise<{ persistent: boolean; expiresInDays: number | null }> {
  try {
    const cookies = await context.cookies(["https://nid.naver.com", "https://www.naver.com", "https://blog.naver.com"]);
    const auth = cookies.filter((cookie) => cookie.name === "NID_AUT" || cookie.name === "NID_SES");
    const latest = auth.reduce((max, cookie) => Math.max(max, cookie.expires ?? -1), -1);
    if (auth.length === 0 || latest <= 0) return { persistent: false, expiresInDays: null };
    return { persistent: true, expiresInDays: Math.round((latest * 1000 - Date.now()) / 86_400_000) };
  } catch {
    return { persistent: false, expiresInDays: null };
  }
}

/**
 * 실패로 끝난 화면의 증거. `ok`가 아닌 결말에는 이걸 계정 기록의 detail로 함께 넣는다.
 *
 * 2026-09-09 보호조치 때 `account_events`에는 "자동 로그인 성공"만 있고 네이버가 무슨 화면을
 * 돌려줬는지는 어디에도 없었다 — 사용자가 자기 브라우저에서 발견해 알려줘야 했다.
 * 본문은 앞부분만 넣고, 저장 직전 `maskAccountSecrets()`가 아이디를 지운다(account-events.ts).
 */
function pageEvidence(probe: NaverPageProbe): Record<string, unknown> {
  return {
    pageTitle: (probe.title ?? "").slice(0, 200),
    pageUrl: probe.url,
    pageText: probe.bodyText.replace(/\s+/g, " ").trim().slice(0, 600),
    hasCaptchaElement: Boolean(probe.hasCaptchaElement),
  };
}

// 화면 상태를 로그인 결과 코드로. 보호조치만 별도 코드(`protected`)로 가른다 — 나머지는
// 기존 동작(캡차·2FA는 `captcha`, 문구상 불일치는 `bad-credentials`)을 그대로 유지한다.
function resultForState(state: NaverPageState): AutoLoginResult {
  const advice = naverPageStateAdvice(state);
  switch (state) {
    case "protection":
      return { ok: false, code: "protected", message: advice };
    case "captcha":
    case "two-factor":
      return { ok: false, code: "captcha", message: advice };
    case "login-error":
      return { ok: false, code: "bad-credentials", message: advice };
    case "login-required":
      return { ok: false, code: "error", message: "로그인이 완료되지 않았습니다. 잠시 후 다시 시도하거나 수동 로그인을 이용하세요." };
    case "ok":
      return { ok: true, code: "ok", message: "" };
  }
}

// 자동 로그인 수행. nowMs는 호출부에서 Date.now()를 받아 넘긴다(백오프 계산·타이핑 흔들림용).
//
// 다른 계정 세션(2026-09-26): 이 기기는 네이버 계정 여러 개를 운영하므로 자동화 프로필에 다른
// 계정의 로그인이 남을 수 있다. 이어받은 쿠키로 이미 로그인된 화면이면 입력을 건너뛰므로 그대로는
// 계정을 바꿀 수 없다. 그래서 다른 계정이 확인되면 **이 프로필의 인증 쿠키만 지우고 한 번 더**
// 로그인한다. `switchAccount`는 호출부가 이미 다른 계정임을 알 때 첫 시도부터 쿠키를 지우라는 뜻이다
// (브라우저를 한 번 덜 띄운다). 가드(홀드·잠금·대기·캡차)는 두 시도 모두 그대로 지난다.
export async function runAutoLogin(opts: {
  nowMs: number;
  headed?: boolean;
  trigger?: AutoLoginTrigger;
  switchAccount?: boolean;
}): Promise<AutoLoginResult> {
  const trigger = opts.trigger ?? "auto";
  const creds = getCredentials();
  if (!creds) {
    return { ok: false, code: "no-credentials", message: "저장된 네이버 자격증명이 없습니다. 대시보드에서 아이디/비밀번호를 먼저 저장하세요." };
  }

  // 보호조치 홀드 — 자동·수동을 **모두** 막는다(위 ProtectionHold 주석 참고).
  const hold = readProtectionHold();
  if (hold) {
    const message = `계정 보호조치로 자동 로그인을 잠갔습니다(${new Date(hold.detectedAt).toLocaleString("ko-KR")} 감지). ${hold.message}`;
    recordAccountEvent({
      kind: "login",
      action: "자동 로그인 시도 차단(보호조치 홀드)",
      outcome: "blocked",
      triggerSource: trigger,
      pageState: hold.state,
      message,
    });
    return { ok: false, code: "protected", message };
  }

  // 백오프 가드 — 연속 실패가 쌓였으면 시도 자체를 막아 계정 잠금을 방지한다.
  const gate = autoLoginGate(opts.nowMs);
  if (gate.locked) {
    const message = `자동 로그인 연속 실패 ${MAX_CONSECUTIVE_FAILURES}회 — 잠금. 자격증명을 다시 저장하거나 수동 로그인(npm run naver:login)으로 해제하세요.`;
    recordAccountEvent({
      kind: "login",
      action: "자동 로그인 시도 차단(연속 실패 잠금)",
      outcome: "blocked",
      triggerSource: trigger,
      message,
      detail: { failures: gate.failures },
    });
    return { ok: false, code: "backoff", message };
  }
  // 대기 간격은 **자동 경로에만** 적용한다. 사람이 누른 시도까지 막으면, 고칠 방법을 찾으러
  // 온 사용자가 정확히 그 순간 아무것도 못 하게 된다(비밀번호를 방금 바로잡았어도 5분·10분을
  // 기다려야 했다). 시도 횟수는 위 `locked`가 이미 3회로 묶으므로 상한은 그대로다.
  if (gate.waitMs > 0 && trigger === "auto") {
    const message = `최근 로그인 실패로 대기 중입니다. ${Math.ceil(gate.waitMs / 60_000)}분 후 다시 시도하거나, 대시보드에서 "지금 재로그인"을 누르세요.`;
    recordAccountEvent({
      kind: "login",
      action: "자동 로그인 대기(다음 시도까지 간격)",
      outcome: "blocked",
      triggerSource: trigger,
      message,
      detail: { failures: gate.failures, waitMinutes: Math.ceil(gate.waitMs / 60_000) },
    });
    return { ok: false, code: "backoff", message };
  }

  // 기기를 이어받는다. 예전에는 매 재로그인이 storageState 없는 새 컨텍스트였고, 네이버는 기기
  // 쿠키(NNB 등)로 기기를 식별하므로 세션이 만료될 때마다 "처음 보는 기기에서의 로그인"이
  // 반복됐다(2026-09-05 보호조치 원인 ①). 지금은 쿠키뿐 아니라 캐시·로컬 저장소까지 프로필
  // 디렉터리에 남는다 — 이어받는 대상이 더 넓어졌다(`naver-browser.ts`).
  const reuseSession = storedNaverSessionExists();
  recordAccountEvent({
    kind: "login",
    action: "자동 로그인 시도",
    outcome: "info",
    triggerSource: trigger,
    detail: { reuseSession, headed: Boolean(opts.headed), switchAccount: Boolean(opts.switchAccount) },
  });

  const attempt = { creds, nowMs: opts.nowMs, headed: opts.headed, trigger, reuseSession };
  const first = await loginInBrowser({ ...attempt, switchAccount: Boolean(opts.switchAccount) });
  // 입력 없이 다른 계정으로 확인된 경우에만 한 번 더 간다. 입력해서 다른 계정이면 저장된 자격증명의
  // 문제라 다시 시도해도 같은 계정으로 들어간다(그 경우는 bad-credentials로 돌아온다).
  if (first.code !== "account-mismatch" || opts.switchAccount) return first;
  return loginInBrowser({ ...attempt, switchAccount: true });
}

async function loginInBrowser(p: {
  creds: NaverCredentials;
  nowMs: number;
  headed?: boolean;
  trigger: AutoLoginTrigger;
  reuseSession: boolean;
  switchAccount: boolean;
}): Promise<AutoLoginResult> {
  const { creds, trigger, reuseSession } = p;
  const opts = { nowMs: p.nowMs };
  const browser = await openNaverBrowser({
    headed: p.headed,
    viewport: { width: 1280, height: 900 },
  });
  const context = browser.context;
  try {
    if (p.switchAccount) {
      // 네이버 로그아웃 주소를 부르지 않고 **이 프로필의 쿠키만** 지운다. 로그아웃 요청은 서버에서
      // 그 계정의 세션을 끊으므로, 같은 계정을 쓰는 다른 프로젝트의 세션까지 흔들 수 있다.
      // 이 프로필에서 그 계정의 인증만 사라지면 충분하다.
      await context.clearCookies({ name: NAVER_AUTH_COOKIE_RE });
      recordAccountEvent({
        kind: "login",
        action: "다른 계정 세션 — 이 프로필의 로그인 쿠키 삭제",
        outcome: "info",
        triggerSource: trigger,
      });
    }
    const page = await context.newPage();
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForTimeout(800);

    // 로그인 화면에 도착하기 전에 이미 보호조치·캡차 화면이면 입력하지 않는다.
    const beforeProbe = await probeNaverPage(page);
    const before = classifyNaverPage(beforeProbe);
    if (before === "protection") {
      return failProtection(before, beforeProbe, trigger, opts.nowMs);
    }

    // 이어받은 쿠키로 이미 로그인 상태일 수 있다(만료 판정이 캐시·타이밍으로 어긋난 경우).
    // 그때는 타이핑을 아예 하지 않는다 — 자동 입력이 탐지의 대상이므로 건너뛸 수 있으면 이득이다.
    const needsForm = await page.locator("#id").first().isVisible({ timeout: 3_000 }).catch(() => false);
    let keepLogin: KeepLoginResult = { on: false, selector: null };
    if (needsForm) {
      keepLogin = await enableKeepLogin(page);

      // 입력 — 사람처럼 타이핑(칸마다 마우스로 다가가고 글자마다 80~180ms 쉰다).
      await humanType(page, "#id", creds.id, opts.nowMs);
      await page.waitForTimeout(300);
      await humanType(page, "#pw", creds.password, opts.nowMs);
      await page.waitForTimeout(400);

      // 로그인 버튼 클릭 후 네비게이션 대기.
      // 네이버가 반응형 개편(2026-07 실측)으로 버튼을 #loginBtn_row / #loginBtn_column 두 개로
      // 나눴고, 뷰포트에 따라 하나만 visible이다. 기존 .btn_login / #log.login은 사라졌다.
      // 보이는 버튼을 먼저 누르고, 안 되면 나머지 후보를 순서대로 시도한다.
      await Promise.all([
        page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {}),
        clickLoginButton(page, opts.nowMs),
      ]);
      await page.waitForTimeout(2500);
    }

    // 보호조치/캡차/2FA/오류 화면 감지 — 봇은 못 푸므로 즉시 실패.
    const afterProbe = await probeNaverPage(page);
    const state = classifyNaverPage(afterProbe);
    if (state !== "ok") {
      if (state === "protection") {
        return failProtection(state, afterProbe, trigger, opts.nowMs);
      }
      const verdict = resultForState(state);
      recordFailure(opts.nowMs);
      recordAccountEvent({
        kind: "login",
        action: "자동 로그인 실패",
        outcome: "fail",
        triggerSource: trigger,
        pageState: state,
        url: afterProbe.url,
        message: verdict.message,
        detail: pageEvidence(afterProbe),
      });
      return verdict;
    }

    // 세션 검증 — 내 블로그가 열리면 성공.
    await page.goto(VERIFY_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForTimeout(2000);
    const verifyProbe = await probeNaverPage(page);
    const verifyState = classifyNaverPage(verifyProbe);
    const finalUrl = verifyProbe.url;
    if (verifyState === "protection") {
      return failProtection(verifyState, verifyProbe, trigger, opts.nowMs);
    }
    if (verifyState !== "ok" || !/naver\.com/.test(finalUrl)) {
      recordFailure(opts.nowMs);
      const message =
        verifyState === "ok"
          ? `로그인 후 내 블로그 접근에 실패했습니다(예상하지 못한 URL: ${finalUrl}).`
          : `로그인 후 내 블로그 접근에 실패했습니다. ${naverPageStateAdvice(verifyState)}`;
      recordAccountEvent({
        kind: "login",
        action: "자동 로그인 후 검증 실패",
        outcome: "fail",
        triggerSource: trigger,
        pageState: verifyState,
        url: finalUrl,
        message,
        detail: pageEvidence(verifyProbe),
      });
      return { ok: false, code: verifyState === "login-error" ? "bad-credentials" : "error", message };
    }

    // 다른 계정으로 로그인된 상태면 성공이 아니다. 입력 없이 끝났다면 이어받은 쿠키가 다른 계정의
    // 것이다 — runAutoLogin이 쿠키를 지우고 한 번 더 온다. 그 시도는 네이버에 로그인을 보낸 것이
    // 아니라 연속 실패로 세지 않는다. 입력해서 다른 계정이면 저장된 자격증명이 틀린 것이다.
    if (matchNaverAccount(finalUrl, blogIdLower()).status === "mismatch") {
      const message = needsForm
        ? NAVER_CREDENTIAL_ACCOUNT_MISMATCH_MESSAGE
        : NAVER_ACCOUNT_SWITCH_FAILED_MESSAGE;
      if (needsForm) recordFailure(opts.nowMs);
      recordAccountEvent({
        kind: "login",
        action: needsForm ? "자동 로그인 후 다른 계정 확인" : "이어받은 쿠키가 다른 계정",
        outcome: needsForm || p.switchAccount ? "blocked" : "info",
        triggerSource: trigger,
        pageState: verifyState,
        message,
        detail: { typed: needsForm, cookiesCleared: p.switchAccount },
      });
      return { ok: false, code: needsForm ? "bad-credentials" : "account-mismatch", message };
    }

    // 로그인 상태 유지가 실제로 먹었는지 확인한다(체크박스 상태 ≠ 쿠키 만료 시각).
    const persistence = await authCookiePersistence(context);
    await saveNaverSessionSnapshot(context);
    clearLoginBackoff(); // 성공 — 실패 카운터 리셋.
    recordAccountEvent({
      kind: "login",
      action: needsForm ? "자동 로그인 성공" : "기존 기기 쿠키로 세션 복구(입력 없음)",
      outcome: "ok",
      triggerSource: trigger,
      detail: {
        reuseSession,
        keepLogin: keepLogin.on,
        keepLoginSelector: keepLogin.selector,
        sessionPersistent: persistence.persistent,
        sessionExpiresInDays: persistence.expiresInDays,
        typed: needsForm,
      },
    });
    // 타이핑을 했는데 유지가 안 걸렸으면 남긴다. 로그인 자체는 성공이지만, 이 상태가 오래
    // 이어지면 세션이 짧아 재로그인이 잦아지고 그 빈도가 보호조치의 재료였다(⑧).
    if (needsForm && (!keepLogin.on || !persistence.persistent)) {
      recordAccountEvent({
        kind: "guard",
        action: "로그인 상태 유지가 걸리지 않음",
        outcome: "fail",
        triggerSource: trigger,
        message:
          "로그인은 됐지만 세션이 짧게 유지됩니다. 네이버 로그인 폼이 바뀌었을 수 있습니다 — " +
          "`KEEP_LOGIN_SELECTORS` 후보를 실제 화면에서 다시 확인하세요.",
        detail: {
          keepLogin: keepLogin.on,
          keepLoginSelector: keepLogin.selector,
          keepLoginCandidates: [...KEEP_LOGIN_SELECTORS],
          sessionPersistent: persistence.persistent,
        },
      });
    }
    return { ok: true, code: "ok", message: "자동 로그인 성공. 세션을 저장했습니다." };
  } catch (err) {
    recordFailure(opts.nowMs);
    const message = err instanceof Error ? err.message : String(err);
    recordAccountEvent({
      kind: "login",
      action: "자동 로그인 오류",
      outcome: "fail",
      triggerSource: trigger,
      message,
    });
    return { ok: false, code: "error", message };
  } finally {
    await browser.close();
  }
}

// 보호조치 감지 시 공통 처리 — 홀드를 세우고 컨텍스트를 닫는다.
//
// 연속 실패 카운터는 **올리지 않는다.** 홀드가 이미 잠금이고, 두 카운터가 함께 올라가면
// 사용자에게 "연속 실패 3회" 안내가 같이 떠서 조치(자격증명 재저장)를 틀린 쪽으로 유도한다.
async function failProtection(
  state: NaverPageState,
  probe: NaverPageProbe,
  trigger: AutoLoginTrigger,
  nowMs: number
): Promise<AutoLoginResult> {
  const advice = naverPageStateAdvice(state);
  setProtectionHold({ state, message: advice, url: probe.url, nowMs });
  recordAccountEvent({
    kind: "login",
    action: "자동 로그인 중 보호조치 화면",
    outcome: "detected",
    triggerSource: trigger,
    pageState: state,
    url: probe.url,
    // 화면 증거를 함께 남긴다 — 이 사건이 "무슨 화면이었나"를 되짚을 유일한 자리다(⑩).
    message: advice,
    detail: pageEvidence(probe),
  });
  return { ok: false, code: "protected", message: advice };
}

function recordFailure(nowMs: number) {
  const state = readBackoff();
  writeBackoff({ failures: state.failures + 1, lastAttempt: nowMs });
}
