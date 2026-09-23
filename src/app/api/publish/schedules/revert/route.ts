import { NextResponse } from "next/server";
import { REVERT_SKIP_LABELS, revertScheduledTopics } from "@/lib/schedule-revert";

// 예약 등록됨 → 예약 대기 되돌리기. 한 건도 여러 건도 이 경로 하나로 온다
// (`schedule-revert.ts` 주석 참고 — 규칙이 두 벌이 되면 한쪽만 틀린다).
//
// 되돌릴 수 있는지 판단은 전부 lib이 한다. 여기서는 입력 모양만 본다.
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { topicIds?: unknown } | null;
  const raw = body?.topicIds;
  if (!Array.isArray(raw) || raw.length === 0) {
    return NextResponse.json({ error: "되돌릴 주제를 선택해주세요." }, { status: 400 });
  }
  const topicIds = raw.filter((id): id is number => Number.isSafeInteger(id) && (id as number) > 0);
  if (topicIds.length === 0) {
    return NextResponse.json({ error: "유효한 주제 ID가 없습니다." }, { status: 400 });
  }

  const result = await revertScheduledTopics(topicIds);
  return NextResponse.json({
    reverted: result.reverted.length,
    restored: result.restored,
    // 건너뛴 건은 사유 문장까지 내려보낸다 — 화면이 사유 표를 또 갖고 있으면
    // lib이 사유를 추가할 때 화면 문구가 조용히 낡는다.
    skipped: result.skipped.map((item) => ({
      topicId: item.topicId,
      title: item.title,
      reason: item.reason,
      message: REVERT_SKIP_LABELS[item.reason],
    })),
  });
}
