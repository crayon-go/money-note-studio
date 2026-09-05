import { NextResponse } from "next/server";
import {
  accountEventSummary,
  latestProtectionEvent,
  listAccountEvents,
  todayAccountActivity,
  type AccountEventKind,
} from "@/lib/account-events";
import { readProtectionHold } from "@/lib/naver-auto-login";

// 계정 보호 기록 조회.
//
// 왜 전용 라우트인가: `operation_logs`에는 로그인·세션·보호조치 종류가 없다. 보호조치가
// 걸렸을 때 "그 시각에 계정으로 무엇을 하고 있었는가"를 알려면 발행·이웃 로그가 아니라
// 로그인 시도와 작업 점유가 **한 시간축에** 있어야 한다(`account_events`).
//
// 락을 잡지 않고 외부 호출도 하지 않는다 — 화면이 주기적으로 폴링해도 자동화를 막지 않게.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const KINDS: readonly AccountEventKind[] = ["login", "session", "protection", "operation", "guard"];

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const kindParam = params.get("kind");
  const kind = KINDS.find((k) => k === kindParam);
  const limitParam = Number(params.get("limit"));
  const daysParam = Number(params.get("days"));

  return NextResponse.json({
    events: listAccountEvents({
      kind,
      limit: Number.isFinite(limitParam) && limitParam > 0 ? limitParam : 200,
      days: Number.isFinite(daysParam) && daysParam > 0 ? daysParam : undefined,
    }),
    summary: accountEventSummary(7),
    activity: todayAccountActivity(),
    // 홀드는 파일에, 감지 사건은 표에 있다. 화면은 둘을 같이 봐야 "지금 잠겨 있는가"와
    // "언제 무엇 때문에 잠겼는가"를 한 번에 말할 수 있다.
    hold: readProtectionHold(),
    latestProtection: latestProtectionEvent(),
  });
}
