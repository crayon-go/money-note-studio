import { NextResponse } from "next/server";
import { autoRunStatus } from "@/lib/neighbor-auto-run-status";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// 자동실행 현황 — 이웃 페이지의 자동화별 패널과 홈 현황판이 같이 쓴다.
// 읽기 전용이다(네이버를 건드리지 않으므로 세션 확인도 필요 없다).
export async function GET() {
  return NextResponse.json(autoRunStatus());
}
