import { NextResponse } from "next/server";
import { HEALTH_TIMEOUT_MS, ServiceHealth, timed } from "../_lib/types";
import { kstDateKey } from "@/lib/kst";

export const maxDuration = 30;

async function check(): Promise<ServiceHealth> {
  const id = process.env.NAVER_CLIENT_ID;
  const secret = process.env.NAVER_CLIENT_SECRET;
  if (!id || !secret) {
    return {
      id: "naver",
      label: "네이버 데이터랩",
      status: "off",
      detail: "API 키 미설정",
    };
  }
  // 데이터랩은 한국 서비스라 조회 구간도 KST 날짜다. `toISOString()`은 UTC라서
  // KST 00:00~09:00에는 하루 전 구간을 물어보게 된다.
  const today = kstDateKey();
  const start = kstDateKey(new Date(Date.now() - 7 * 86400_000));
  const result = await timed(async () => {
    return await fetch("https://openapi.naver.com/v1/datalab/search", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Naver-Client-Id": id,
        "X-Naver-Client-Secret": secret,
      },
      body: JSON.stringify({
        startDate: start,
        endDate: today,
        timeUnit: "week",
        keywordGroups: [{ groupName: "헬스체크", keywords: ["AI"] }],
      }),
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
  });
  if (!result.ok) {
    return {
      id: "naver",
      label: "네이버 데이터랩",
      status: "down",
      detail: result.err.slice(0, 100),
      latencyMs: result.ms,
    };
  }
  if (!result.value.ok) {
    return {
      id: "naver",
      label: "네이버 데이터랩",
      status: "down",
      detail: `HTTP ${result.value.status}`,
      latencyMs: result.ms,
    };
  }
  return {
    id: "naver",
    label: "네이버 데이터랩",
    status: "ok",
    detail: `정상 (${result.ms}ms)`,
    latencyMs: result.ms,
  };
}

export async function GET() {
  return NextResponse.json(await check(), {
    headers: { "Cache-Control": "public, max-age=60" },
  });
}
