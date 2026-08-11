import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  NAVER_HARD_DAILY_LIMIT,
  isNeighborKind,
  kindLabel,
  requestDailyCap,
  runningNeighborJob,
  todayRequestCount,
} from "@/lib/neighbor-job";
import { syncAcceptedNeighbors } from "@/lib/neighbor-accept-sync";
import type { NeighborJobKind } from "@/lib/job-registry";
import { logOperation } from "@/lib/operation-log";
import { getNeighborActivitySummary } from "@/lib/neighbor-activity-summary";
import {
  currentNaverOperation,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "@/lib/naver-operation-lock";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

// 이웃 자동화 페이지 상태 요약:
//   - 오늘 신청 누적 / 일일 한도
//   - 현재 실행 중인 자동화 (동시 실행 가드 UI 표시용)
//   - 키워드별 신청→수락 전환율 (수락 동기화는 후속 작업, accepted_at 기반)
export async function GET() {
  const running = runningNeighborJob();
  const keywordStats = db()
    .prepare(
      `SELECT keyword,
              COUNT(*) AS requested,
              SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS accepted
       FROM neighbor_request_history
       WHERE keyword IS NOT NULL AND keyword != ''
       GROUP BY keyword
       ORDER BY requested DESC
       LIMIT 20`
    )
    .all() as { keyword: string; requested: number; accepted: number }[];

  return NextResponse.json({
    todayRequested: todayRequestCount(),
    // dailyLimit은 실제로 실행을 멈추는 사용자 상한. naverHardLimit은 네이버 자체 한도로
    // 참고 표시용이다. 이전에는 둘이 같은 숫자(100)라 구분이 없었다.
    dailyLimit: requestDailyCap(),
    naverHardLimit: NAVER_HARD_DAILY_LIMIT,
    runningKind: running && isNeighborKind(running.kind) ? running.kind : null,
    runningLabel: running && isNeighborKind(running.kind) ? kindLabel(running.kind as NeighborJobKind) : null,
    keywordStats,
    activitySummary: getNeighborActivitySummary(7),
  });
}

// POST — 수락 동기화 수동 트리거. 일일 루틴이 완주할 때마다 자동으로도 돈다
// (neighbor-routine.ts → syncAcceptedNeighbors). Playwright 수십 초 소요.
export async function POST() {
  const lease = tryAcquireNaverOperation("neighbor-accept-sync", "서로이웃 수락 동기화");
  if (!lease) {
    return NextResponse.json(
      { error: `다른 네이버 작업(${currentNaverOperation()?.label ?? "자동화"})이 실행 중입니다.` },
      { status: 409 }
    );
  }
  return runWithNaverOperation(lease, async () => {
    try {
      const result = await syncAcceptedNeighbors();
      return NextResponse.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logOperation({
        kind: "neighbor",
        status: "failed",
        message: `수락 동기화 실패: ${message}`,
      });
      return NextResponse.json({ error: message }, { status: 500 });
    }
  });
}
