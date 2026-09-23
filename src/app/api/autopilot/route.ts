import { NextResponse } from "next/server";
import { AutopilotConfigError, getAutopilotConfig, getAutopilotPreview, setAutopilotConfig, startAutopilotRunInBackground } from "@/lib/autopilot";

// 자동 운전(autopilot) 설정.
//   GET   — 현재 설정 조회
//   PATCH — 설정 변경(부분). 원시 JSON 타입·정수 범위를 검증하며 보정하지 않는다.
//   POST  — 즉시 1회 수동 실행(테스트/강제). 백그라운드로 시작만 하고 바로 응답.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

export async function GET() {
  const config = getAutopilotConfig();
  return NextResponse.json({ ...config, preview: getAutopilotPreview() });
}

export async function PATCH(req: Request) {
  let body: unknown;
  try { body = await req.json(); }
  catch { return NextResponse.json({ ok: false, code: "INVALID_JSON", error: "올바른 JSON 객체를 보내주세요." }, { status: 400 }); }
  try {
    const config = setAutopilotConfig(body);
    return NextResponse.json({ ...config, preview: getAutopilotPreview() });
  } catch (error) {
    if (error instanceof AutopilotConfigError) {
      return NextResponse.json({ ok: false, code: "INVALID_CONFIG", error: error.message }, { status: 400 });
    }
    throw error;
  }
}

export async function POST() {
  // await하지 않고 백그라운드로 — 자동 운전은 수 분~수십 분 걸린다.
  const result = startAutopilotRunInBackground();
  if (!result.started) return NextResponse.json({ ok: false, started: false, error: result.message }, { status: 409 });
  return NextResponse.json({ ok: true, started: true });
}
