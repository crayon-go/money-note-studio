import { NextResponse } from "next/server";
import { runAutoLogin, autoLoginGate, clearProtectionHold } from "@/lib/naver-auto-login";
import { getCredentialStatus } from "@/lib/naver-credentials";
import {
  currentNaverOperation,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "@/lib/naver-operation-lock";

// 네이버 자동 로그인 트리거.
//   POST — 저장된 자격증명으로 자동 로그인 실행(Playwright). 동시 1개만 — 같은 계정에 로그인이
//          겹치면 봇 판정·세션 충돌 위험이 커서 중복 실행을 막는다(이미 실행 중이면 409).
//   GET  — 버튼 활성/비활성 판단용 상태(자격증명 유무·잠금·대기·실행 여부) 조회.
//   DELETE — 보호조치 홀드 해제. **로그인을 하지 않는다** — 사람이 네이버에서 본인 확인을
//          마쳤다고 알리는 신호일 뿐이다(자동 로그인 잠금만 풀린다).
//
// 이 라우트를 지나는 시도는 **전부 사람이 누른 것**이다(UI의 "지금 재로그인" 버튼뿐).
// 그래서 `trigger: "manual"`을 넘겨 백오프 대기 간격을 건너뛴다. 연속 실패 상한(잠금)은
// 그대로 적용된다 — 계정 잠금을 막는 가드는 그쪽이다(naver-auto-login.ts의 AutoLoginGate).
// 보안: 비밀번호는 어떤 응답에도 노출하지 않는다(runAutoLogin 결과는 ok/code/message만).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120; // 로그인 Playwright(타이핑 흔들림·네비게이션 대기) 여유.

export async function GET() {
  // UI가 버튼 상태를 정하는 데 쓰는 값만. 비밀번호는 saved 여부로만 노출.
  // blockedBy: 로그인이 아닌 다른 네이버 작업이 락을 쥐고 있을 때 그 정체와 경과 시간.
  // 이게 없으면 재로그인이 409로 막힐 때 화면에는 이유가 안 보인다(2026-07-26).
  const active = currentNaverOperation();
  const isLogin = active?.owner === "naver-login";
  // locked와 waitMs를 **따로** 싣는다. 예전에는 잠김을 `cooldownMs: Infinity`로 표현했는데
  // JSON에서 Infinity는 null이 되고, UI는 "대기"와 "잠김"을 구분할 수 없어 둘 다 버튼을
  // 막았다 — 대기는 사람이 누르면 건너뛰는 값이라 막을 이유가 없다.
  const gate = autoLoginGate(Date.now());
  return NextResponse.json({
    hasCredentials: getCredentialStatus().saved,
    locked: gate.locked,
    waitMs: gate.waitMs,
    failures: gate.failures,
    maxFailures: gate.maxFailures,
    // 보호조치 홀드는 `locked`와 **따로** 싣는다. 잠긴 이유가 다르면 조치가 다르다 —
    // 연속 실패는 자격증명을 다시 저장하면 풀리고, 보호조치는 그걸로 풀리지 않는다.
    protection: gate.protection,
    running: isLogin,
    blockedBy:
      active && !isLogin
        ? { label: active.label, owner: active.owner, elapsedMs: Date.now() - active.startedAt }
        : null,
  });
}

export async function POST() {
  const lease = tryAcquireNaverOperation("naver-login", "네이버 로그인");
  if (!lease) {
    return NextResponse.json(
      { ok: false, code: "running", message: `다른 네이버 작업(${currentNaverOperation()?.label ?? "자동화"})이 진행 중입니다.` },
      { status: 409 }
    );
  }
  return runWithNaverOperation(lease, async () => {
    const result = await runAutoLogin({ nowMs: Date.now(), headed: false, trigger: "manual" });
    // code별 HTTP: 진짜 서버 오류(error)만 500, 나머지는 200 + ok=false로 UI가 code 분기.
    // no-credentials는 "선행 조건 미충족"이라 409로 구분(UI가 자격증명 입력을 유도).
    const status = result.code === "error" ? 500 : result.code === "no-credentials" ? 409 : 200;
    return NextResponse.json(result, { status });
  });
}

// 보호조치 홀드 해제. 사람이 네이버에서 본인 확인·비밀번호 변경을 끝냈을 때만 누른다.
//
// 이 경로가 로그인을 하지 않는 이유: 해제 직후 자동 입력으로 로그인을 또 시도하는 것이
// 보호조치가 다시 걸리는 가장 빠른 길이다. 홀드만 풀고, 실제 로그인은 사용자가
// `npm run naver:login`(헤드풀)으로 사람이 보는 창에서 하거나, 다음 작업이 필요할 때
// 자동 경로가 스스로 시도하게 둔다.
export async function DELETE() {
  clearProtectionHold();
  return NextResponse.json({
    ok: true,
    message:
      "보호조치 잠금을 해제했습니다. 네이버에서 본인 확인이 끝났다면 `npm run naver:login`으로 창을 띄워 한 번 로그인해 두는 편이 안전합니다.",
  });
}
