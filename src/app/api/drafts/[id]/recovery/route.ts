import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { draftContentRevision, type DraftRevisionFields } from "@/lib/content-repair";
import { recoverDraft } from "@/lib/draft-recovery";
import { getJob, jobKey } from "@/lib/job-registry";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const draftId = Number((await params).id);
  let body: unknown;
  try { body = await req.json(); }
  catch { return NextResponse.json({ error: "잘못된 자동 복구 요청입니다." }, { status: 400 }); }
  if (!Number.isSafeInteger(draftId) || draftId < 1 || !body || typeof body !== "object" || Array.isArray(body) ||
      !("expectedRevision" in body) || typeof body.expectedRevision !== "string" || !body.expectedRevision ||
      Object.keys(body).some((key) => key !== "expectedRevision")) {
    return NextResponse.json({ error: "최신 원고 토큰만 포함한 자동 복구 요청이 필요합니다." }, { status: 400 });
  }
  const current = db().prepare("SELECT * FROM drafts WHERE id=?").get(draftId) as
    (DraftRevisionFields & { topic_id: number }) | undefined;
  if (!current) return NextResponse.json({ error: "초안을 찾을 수 없습니다." }, { status: 404 });
  if (body.expectedRevision !== draftContentRevision(current)) {
    return NextResponse.json({ error: "원고가 변경되었습니다. 입력 내용은 유지되며, 최신 원고와 비교한 뒤 다시 실행해주세요." }, { status: 409 });
  }
  if (getJob(jobKey("draft", current.topic_id))?.status === "running") {
    return NextResponse.json({ error: "같은 주제의 초안 생성 작업 중입니다. 작업이 끝난 뒤 다시 실행해주세요." }, { status: 409 });
  }
  try {
    // 등록 상태·스냅샷·누적 횟수는 관리자가 검사한다. 클라이언트에 강제 실행이나 횟수 초기화를 열지 않는다.
    const result = await recoverDraft(draftId, { signal: req.signal });
    return NextResponse.json({ ...result, ready: result.status === "ready" }, {
      status: result.status === "skipped" || result.status === "deferred" ? 409 : 200,
    });
  } catch {
    return NextResponse.json({ error: "자동 복구를 완료하지 못했습니다. 최신 원고와 복구 이력을 확인해주세요." }, { status: 500 });
  }
}
