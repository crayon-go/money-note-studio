import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { logOperation } from "@/lib/operation-log";
import { canTransitionTopicStatus, isTopicStatus, reviewCompletionIssues, reviewCompletionIssuesAsync } from "@/lib/topic-state";
import { SQL_NOW } from "@/lib/kst";

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const topicId = Number(id);
  if (!Number.isSafeInteger(topicId) || topicId < 1) {
    return NextResponse.json({ error: "잘못된 topic ID입니다." }, { status: 400 });
  }
  const body = await req.json();
  const conn = db();
  const imageReasons = body.status === "review_done" ? await reviewCompletionIssuesAsync(topicId) : [];
  return conn.transaction(() => {
    const current = conn.prepare("SELECT status, title, keyword, category FROM topics WHERE id = ?").get(topicId) as
      | { status: string; title: string; keyword: string | null; category: string }
      | undefined;
    if (!current) return NextResponse.json({ error: "not found" }, { status: 404 });
    const registrations = conn.prepare(`SELECT ps.status FROM publish_schedules ps JOIN drafts d ON d.id=ps.draft_id
      WHERE d.topic_id=? AND ps.status IN ('processing','submitted','submitted_unverified')`).all(topicId) as { status: string }[];
    if (registrations.some((row) => row.status === "processing") ||
        (registrations.length > 0 && body.status && body.status !== current.status &&
         body.status !== "published" && body.status !== "archived")) {
      return NextResponse.json({ error: "등록 중이거나 네이버에 등록된 글입니다. 예약 기록을 지우거나 재등록 대기로 돌릴 수 없습니다." }, { status: 409 });
    }

    if ("status" in body) {
      if (!isTopicStatus(current.status) || !isTopicStatus(body.status)) {
        return NextResponse.json({ error: "유효하지 않은 상태입니다." }, { status: 400 });
      }
      if (!canTransitionTopicStatus(current.status, body.status)) {
        return NextResponse.json(
          { error: `${current.status} 상태에서 ${body.status} 상태로 변경할 수 없습니다.` },
          { status: 409 }
        );
      }
      if (body.status === "review_done") {
        if (["title", "keyword", "category"].some((key) => key in body && body[key] !== current[key as "title" | "keyword" | "category"])) {
          return NextResponse.json({ error: "주제 수정과 검토 완료는 함께 처리할 수 없습니다. 수정 후 원문 근거를 다시 확인해주세요." }, { status: 422 });
        }
        const reasons = [...new Set([...imageReasons, ...reviewCompletionIssues(topicId)])];
        if (reasons.length > 0) {
          return NextResponse.json(
            { error: "검토 완료 조건을 충족하지 못했습니다.", reasons },
            { status: 422 }
          );
        }
      }
    }
    const fields: string[] = [];
    const values: (string | number)[] = [];
    for (const k of ["title", "keyword", "category", "difficulty", "status", "sort_order"]) {
      if (k in body) {
        fields.push(`${k} = ?`);
        values.push(body[k]);
      }
    }
    if (["title", "keyword", "category"].some((key) => key in body && body[key] !== current[key as "title" | "keyword" | "category"])) {
      // 사람이 주제를 바꿨으면 이전 질문·검색량을 새 주제의 검증 근거로 보여 주지 않는다.
      fields.push("recommendation_context = NULL");
    }
    if (fields.length === 0) return NextResponse.json({ ok: true });
    values.push(topicId);
    conn.prepare(`UPDATE topics SET ${fields.join(", ")} WHERE id = ?`).run(...values);

    if (body.status === "published") {
      conn
        .prepare(
          `UPDATE publish_schedules
           SET status = 'submitted',
               error_message = NULL,
               submitted_at = COALESCE(submitted_at, ${SQL_NOW})
           WHERE status = 'submitted_unverified'
             AND draft_id IN (SELECT id FROM drafts WHERE topic_id = ?)`
        )
        .run(topicId);
      logOperation({
        kind: "publish",
        status: "success",
        message: `네이버 예약 수동 확인 완료: topic ${id}`,
        topicId: Number(id),
      });
    }

    // 되돌리거나 보관해도 실제 등록·확인 대기 기록은 보존한다. 재예약 가능한 미등록 행만 비운다.
    if (body.status && body.status !== "scheduled" && body.status !== "published") {
      conn
        .prepare(
          `DELETE FROM publish_schedules
           WHERE draft_id IN (SELECT id FROM drafts WHERE topic_id = ?)
             AND status IN ('pending', 'failed')`
        )
        .run(topicId);
    }
    return NextResponse.json({ ok: true });
  }).immediate();
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const conn = db();
  return conn.transaction(() => {
    const registered = conn.prepare(`SELECT 1 FROM publish_schedules ps JOIN drafts d ON d.id=ps.draft_id
      WHERE d.topic_id=? AND ps.status IN ('processing','submitted','submitted_unverified') LIMIT 1`).get(Number(id));
    if (registered) return NextResponse.json({ error: "네이버 등록 기록이 있는 글은 삭제 대신 보관해주세요." }, { status: 409 });
    conn.prepare("DELETE FROM topics WHERE id = ?").run(Number(id));
    return NextResponse.json({ ok: true });
  }).immediate();
}
