// 설정 읽기·쓰기 API. 레지스트리 기반이라 항목이 늘어도 이 파일은 그대로다.
//
// 복제 전에는 daily_publish_count / publish_headed 두 키만 다뤘고 1~10 클램프가
// 여기·클라이언트·스케줄러 세 곳에 복제돼 있었다. 경계는 레지스트리에만 있다.

import { NextResponse } from "next/server";
import { allSettings, setSettingsChecked } from "@/lib/settings";
import { SETTING_GROUP_LABELS, SETTING_GROUP_ORDER, visibleSettingDefs } from "@/lib/settings-registry";

export async function GET(req: Request) {
  const values = allSettings();
  // ?withDefs=1이면 설정 화면이 라벨·경계·그룹까지 한 번에 받는다. 기본 응답은
  // 값만 담은 평평한 객체 — 발행 설정 컨트롤 같은 기존 소비자와 호환된다.
  if (new URL(req.url).searchParams.get("withDefs") === "1") {
    return NextResponse.json({
      values,
      defs: visibleSettingDefs(),
      groupLabels: SETTING_GROUP_LABELS,
      groupOrder: SETTING_GROUP_ORDER,
    });
  }
  return NextResponse.json(values);
}

export async function PATCH(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON 본문이 필요합니다." }, { status: 400 });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: "설정 키-값 객체를 보내주세요." }, { status: 400 });
  }

  // 하나라도 경계를 벗어나면 아무것도 저장하지 않고 이유를 돌려준다. 조용한 클램프를
  // 하지 않는 이유: 사용자가 넣은 값과 실제 동작이 달라진다.
  const result = setSettingsChecked(body as Record<string, unknown>);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }
  return NextResponse.json(allSettings());
}
