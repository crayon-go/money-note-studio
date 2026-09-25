// 네이버 작업(발행·이웃·autopilot) 시작 직전에 호출하는 공용 세션 보증 헬퍼.
//
// 왜 필요한가:
//   네이버 세션(storageState)은 시간이 지나면 만료된다. 만료된 채로 Playwright 작업을 시작하면
//   글쓰기 페이지가 nidlogin으로 튕겨 작업이 통째로 실패한다. 그 직전에 한 번만 검사해,
//   만료됐으면 저장된 자격증명으로 1회 자동 재로그인을 시도하고 결과를 알려준다.
//
// 설계 원칙:
//   - 빠른 경로: 세션이 살아 있으면 즉시 통과(재로그인 시도 안 함).
//   - 자격증명이 없으면 재로그인 불가 → 수동 로그인 안내(작업은 호출부에서 중단).
//   - 자동 재로그인은 runAutoLogin이 내부에 백오프/캡차 가드를 이미 갖고 있으므로 1회만 위임.
//   - verifyNaverLogin은 헤드리스 브라우저를 띄우는 무거운 호출이라, 짧은 캐시(60초)로
//     연속 작업이 매번 브라우저를 띄우지 않게 한다. 단, 만료(ok:false)는 캐시하지 않는다
//     — 재로그인 직후 다시 살아났는데 캐시 때문에 만료로 오판하면 안 되기 때문.
//   - 보안: 비밀번호는 어디에도 싣지 않는다. getCredentialStatus(아이디/저장여부)만 참조.
//   - **보호조치는 만료와 다르게 다룬다**(2026-09-05). 홀드가 서 있으면 재로그인을 시도하지
//     않고 그대로 실패로 돌린다 — 보호조치 상태에서의 자동 로그인이 계정을 더 위험하게 만든다.
//     검증 화면에서 보호조치를 새로 발견하면 여기서 홀드를 세운다(`naver-session.ts`는 순환
//     import 때문에 못 한다).
//   - 계정 관점의 기록은 여기서 남긴다(`account-events.ts`). 네이버를 만지는 모든 경로가 이
//     함수를 지나므로, "이 시각에 무엇이 계정을 쓰고 있었는지"를 한 표로 모을 수 있는 유일한
//     자리다.

import { verifyNaverLogin } from "./naver-session";
import { getCredentialStatus } from "./naver-credentials";
import { readProtectionHold, runAutoLogin, setProtectionHold } from "./naver-auto-login";
import { recordAccountEvent } from "./account-events";
import { naverPageStateAdvice } from "./naver-page-state";

export interface EnsureSessionResult {
  ok: boolean;
  message: string;
  reloggedIn: boolean; // 이번 호출에서 자동 재로그인을 수행해 성공했는지
}

export interface EnsureSessionOptions {
  // 진행 메시지 콜백(SSE 로그·operation-log에 흘려보낼 용도). 부수효과 전용 — 반환 무시.
  onStep?: (msg: string) => void;
}

// 세션이 "살아 있음" 확인 결과만 짧게 캐시한다(만료는 캐시하지 않음 — 위 설계 참고).
const VERIFY_OK_TTL_MS = 60_000;
let lastVerifyOkAt = 0;

export async function ensureNaverSession(
  opts?: EnsureSessionOptions
): Promise<EnsureSessionResult> {
  const step = (msg: string) => {
    try {
      opts?.onStep?.(msg);
    } catch {
      // 로그 콜백 실패가 본 작업을 막아선 안 된다.
    }
  };

  // 0-a) 보호조치 홀드가 서 있으면 네이버를 아예 만지지 않는다. 세션이 살아 있어도 마찬가지다 —
  // 보호조치 중에는 활동을 멈추는 것이 조치다.
  const hold = readProtectionHold();
  if (hold) {
    const message = `계정 보호조치로 자동화를 멈춘 상태입니다(${new Date(hold.detectedAt).toLocaleString("ko-KR")} 감지). ${hold.message}`;
    step(message);
    recordAccountEvent({
      kind: "session",
      action: "보호조치 홀드로 작업 시작 거부",
      outcome: "blocked",
      pageState: hold.state,
      message,
    });
    return { ok: false, message, reloggedIn: false };
  }

  // 0) 최근에 "살아 있음"을 확인했으면 브라우저를 띄우지 않고 통과(빠른 경로).
  const now = Date.now();
  if (now - lastVerifyOkAt < VERIFY_OK_TTL_MS) {
    step("세션 확인 생략(최근 확인됨)");
    return { ok: true, message: "세션 유효(캐시).", reloggedIn: false };
  }

  // 1) 현재 세션 확인.
  step("세션 확인 중…");
  const verify = await verifyNaverLogin();
  if (verify.ok) {
    lastVerifyOkAt = Date.now();
    step("세션 유효 — 작업을 시작합니다.");
    return { ok: true, message: "세션 유효.", reloggedIn: false };
  }

  // 2-0) 다른 계정으로 로그인돼 있으면 그대로 작업하지 않는다 — 발행은 다른 블로그로 튕기고
  // 이웃 작업은 다른 계정의 이름으로 나간다. 멈추지도 않는다: 이 기기는 계정 여러 개를 시간대를
  // 나눠 운영하므로 다른 계정의 세션이 남는 것은 정상 상황이다. 이 프로필의 인증 쿠키만 지우고
  // 저장된 자격증명으로 이 블로그의 계정에 로그인한다(아래 3과 같은 가드를 지난다).
  const switchAccount = Boolean(verify.accountMismatch);
  if (switchAccount) {
    step(`${verify.detail} 이 프로필의 로그인 쿠키만 지우고 이 블로그의 계정으로 로그인합니다.`);
    recordAccountEvent({
      kind: "session",
      action: "다른 계정 세션 감지 — 계정 전환",
      outcome: "detected",
      pageState: verify.state,
      message: verify.detail,
    });
  }

  // 2-a) 보호조치 화면을 봤다면 재로그인하지 않는다. 홀드를 세워 다른 경로까지 멈춘다.
  if (verify.state === "protection") {
    const advice = naverPageStateAdvice(verify.state);
    setProtectionHold({ state: verify.state, message: advice });
    step(`계정 보호조치 감지 — 자동화를 멈춥니다. ${advice}`);
    recordAccountEvent({
      kind: "session",
      action: "세션 확인 중 보호조치 화면",
      outcome: "detected",
      pageState: verify.state,
      message: verify.detail,
    });
    return { ok: false, message: `계정 보호조치 감지 — ${advice}`, reloggedIn: false };
  }

  // 2-b) 캡차·추가 인증 화면도 자동으로는 못 넘는다. 재로그인은 같은 화면에서 다시 막힌다.
  if (verify.state === "captcha" || verify.state === "two-factor") {
    step(`추가 인증 화면 감지 — ${verify.detail}`);
    recordAccountEvent({
      kind: "session",
      action: "세션 확인 중 추가 인증 화면",
      outcome: "detected",
      pageState: verify.state,
      message: verify.detail,
    });
    return { ok: false, message: verify.detail, reloggedIn: false };
  }

  // 2) 만료(또는 다른 계정) — 자격증명이 없으면 자동 재로그인 불가. 수동 로그인 안내.
  const reason = switchAccount ? "다른 계정 로그인" : "세션 만료";
  if (!switchAccount) {
    step("세션 만료 감지.");
    recordAccountEvent({
      kind: "session",
      action: "세션 만료 감지",
      outcome: "fail",
      pageState: verify.state,
      message: verify.detail,
    });
  }
  const cred = getCredentialStatus();
  if (!cred.saved) {
    recordAccountEvent({
      kind: "session",
      action: "재로그인 불가(자격증명 없음)",
      outcome: "blocked",
      message: `${reason} + 자격증명 없음`,
    });
    return {
      ok: false,
      reloggedIn: false,
      message: `${reason} + 자격증명 없음 — 수동 로그인이 필요합니다(npm run naver:login 또는 대시보드에서 이 블로그 계정의 자격증명 저장).`,
    };
  }

  // 3) 자격증명 있음 → 1회 자동 재로그인 시도(백오프·캡차 가드는 runAutoLogin 내부).
  step(`${reason} — 저장된 자격증명으로 자동 재로그인 시도…`);
  const login = await runAutoLogin({ nowMs: Date.now(), switchAccount });
  if (login.ok) {
    lastVerifyOkAt = Date.now(); // 방금 로그인했으니 살아 있다고 본다.
    step("자동 재로그인 성공 — 작업을 시작합니다.");
    return { ok: true, message: "자동 재로그인 성공.", reloggedIn: true };
  }

  // 실패 — code별로 호출부/사용자가 다음 행동을 정할 수 있게 안내 메시지를 다듬는다.
  let message: string;
  switch (login.code) {
    case "protected":
      // 보호조치 — 홀드는 runAutoLogin이 이미 세웠다. 여기서는 안내만 다듬는다.
      message = `계정 보호조치로 자동 로그인을 잠갔습니다: ${login.message}`;
      break;
    case "captcha":
      // 캡차/2FA/신규기기 — 봇이 못 푼다. 수동 로그인으로 한 번 풀어야 함.
      message = `자동 재로그인 불가(캡차/추가 인증): ${login.message}`;
      break;
    case "bad-credentials":
      message = `자동 재로그인 실패(자격증명 확인 필요): ${login.message}`;
      break;
    case "backoff":
      // 연속 실패 누적으로 잠김/대기 — 지금은 재시도하지 말 것.
      message = `자동 재로그인 대기 중: ${login.message}`;
      break;
    case "no-credentials":
      // getCredentialStatus.saved와 어긋나는 드문 경우(키 손상 등).
      message = `자격증명을 읽지 못했습니다: ${login.message}`;
      break;
    case "account-mismatch":
      message = `계정 전환 실패: ${login.message}`;
      break;
    default:
      message = `자동 재로그인 오류: ${login.message}`;
  }
  step(message);
  recordAccountEvent({
    kind: "session",
    action: "자동 재로그인 실패로 작업 중단",
    outcome: login.code === "protected" ? "detected" : "fail",
    message,
    detail: { loginCode: login.code },
  });
  return { ok: false, message, reloggedIn: false };
}
