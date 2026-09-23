import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { buildTitleCandidates } from "@/lib/content-quality";
import { buildNarrativeMetadata, getNarrativeProfile, type NarrativeMetadata } from "@/lib/narrative-archetypes";
import type { TopicBlueprintShadow } from "@/lib/topic-universe";
import { loadTopicBlueprint } from "@/lib/topic-universe-store";
import { SQL_NOW, parseKstStamp } from "@/lib/kst";
import { draftContentRevision, type DraftRevisionFields } from "@/lib/content-repair";
import { parseContentRepairHistory } from "@/lib/content-repair-rules";
import { tryAcquireDraftImageLock, releaseDraftImageLock } from "@/lib/draft-image-lock";
import { evidenceIssuesForDraft, parseEvidenceRecord } from "@/lib/draft-evidence-record";
import { getRecoverySummary } from "@/lib/recovery-store";

interface EvidenceDraftFields {
  topic_title: string;
  keyword: string | null;
  topic_category: string;
  topic_recommendation_context: string | null;
  generation_choices: string | null;
  evidence_scheduled_at?: string | null;
}

function evidenceIssues(draft: DraftRevisionFields & EvidenceDraftFields) {
  return evidenceIssuesForDraft({ title: draft.title, bodyMd: draft.body_md, generationChoices: draft.generation_choices,
    topic: { title: draft.topic_title, keyword: draft.keyword, category: draft.topic_category,
      recommendation_context: draft.topic_recommendation_context },
    at: draft.evidence_scheduled_at ? parseKstStamp(draft.evidence_scheduled_at) : undefined });
}

function metadataForBlueprint(blueprint: TopicBlueprintShadow | null): NarrativeMetadata | null {
  if (!blueprint) return null;
  const profile = getNarrativeProfile(blueprint.narrativeArchetype);
  if (!profile) return null;
  return buildNarrativeMetadata(
    { archetype: profile.id, profile, stance: profile.stance },
    blueprint.structureArchetype
  );
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const conn = db();
  const draft = conn
    .prepare(
       `SELECT d.*, t.title as topic_title, t.keyword, t.category as topic_category, t.status as topic_status,
           t.recommendation_context AS topic_recommendation_context,
           (SELECT scheduled_at FROM publish_schedules WHERE draft_id=d.id AND status='pending') AS evidence_scheduled_at,
          EXISTS (SELECT 1 FROM publish_schedules ps JOIN drafts other ON other.id=ps.draft_id
            WHERE other.topic_id=t.id AND ps.status IN ('processing','submitted','submitted_unverified')) AS evidence_locked
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(Number(id)) as (DraftRevisionFields & EvidenceDraftFields & { topic_id: number } & Record<string, unknown>) | undefined;
  if (!draft) return NextResponse.json({ error: "not found" }, { status: 404 });
  const narrativeMetadata = metadataForBlueprint(loadTopicBlueprint(conn, draft.topic_id));
  return NextResponse.json({ ...draft, recoverySummary: getRecoverySummary(Number(id)), evidenceIssues: evidenceIssues(draft), revision: draftContentRevision(draft), narrative_metadata: narrativeMetadata });
}

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = await req.json();
  const draftId = Number(id);
  if (!Number.isSafeInteger(draftId) || draftId < 1 || !body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "잘못된 초안 저장 요청입니다." }, { status: 400 });
  }
  const conn = db();
  const lease = tryAcquireDraftImageLock(draftId, "초안 저장");
  if (!lease) return NextResponse.json({ error: "이미지 또는 교정 작업 중입니다. 입력 내용은 유지되며, 작업이 끝난 뒤 다시 저장해주세요." }, { status: 409 });
  try {
    return conn.transaction(() => {
      const current = conn.prepare(
        `SELECT d.*, t.title AS topic_title, t.keyword, t.status AS topic_status, t.category AS topic_category,
          t.recommendation_context AS topic_recommendation_context
         FROM drafts d JOIN topics t ON t.id = d.topic_id WHERE d.id = ?`
      ).get(draftId) as (DraftRevisionFields & EvidenceDraftFields & {
        topic_id: number; title_candidates: string | null;
        topic_status: string; generation_choices: string | null;
      }) | undefined;
      if (!current) return NextResponse.json({ error: "not found" }, { status: 404 });
      const revision = draftContentRevision(current);
      let hasHistory: boolean;
      try {
        const evidence = parseEvidenceRecord(current.generation_choices);
        hasHistory = (parseContentRepairHistory(current.generation_choices)?.records.length ?? 0) > 0 || evidence !== null;
      }
      catch { return NextResponse.json({ error: "자동 교정 또는 원문 근거 기록을 읽을 수 없어 저장을 중단했습니다." }, { status: 409 }); }
      // 교정·근거 기록이 있는 원고는 토큰 없는 저장도 거절한다. 초 단위 수정 시각은 비교하지 않는다.
      if (("expectedRevision" in body && body.expectedRevision !== revision) ||
          (!("expectedRevision" in body) && hasHistory)) {
        return NextResponse.json({ error: "서버의 원문이 변경되었거나 교정 이력이 있습니다. 입력 내용은 유지됩니다. 별도 탭에서 최신 원문과 비교한 뒤 다시 편집해주세요." }, { status: 409 });
      }
      const registered = conn.prepare(`SELECT 1 FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id
        WHERE d.topic_id = ? AND ps.status IN ('pending', 'processing', 'submitted', 'submitted_unverified') LIMIT 1`).get(current.topic_id);
      if (registered || current.topic_status === "scheduled" || current.topic_status === "published") {
        return NextResponse.json({ error: "예약 또는 발행 상태의 초안은 수정할 수 없습니다. 등록 전 예약은 먼저 되돌려주세요." }, { status: 409 });
      }
      const fields: string[] = [];
      const values: (string | number | null)[] = [];
      const next = { ...current };
      for (const k of ["title", "body_md", "tags", "meta_description", "tistory_category"] as const) {
        if (k in body) {
          if (body[k] !== null && typeof body[k] !== "string") {
            return NextResponse.json({ error: "초안 필드는 문자열이어야 합니다." }, { status: 400 });
          }
          fields.push(`${k} = ?`);
          values.push(body[k]);
          next[k] = body[k];
        }
      }
      const narrativeMetadata = metadataForBlueprint(loadTopicBlueprint(conn, current.topic_id));
      if (fields.length === 0) return NextResponse.json({ ok: true, revision, narrative_metadata: narrativeMetadata });
      const contentChanged = next.title !== current.title || next.body_md !== current.body_md;
      const titlePayload = { title_candidates: contentChanged ? JSON.stringify(buildTitleCandidates({
        title: next.title ?? "", keyword: current.keyword, topicTitle: current.topic_title, bodyMd: next.body_md ?? "",
      })) : current.title_candidates };
      fields.push("title_candidates = ?", `updated_at = ${SQL_NOW}`);
      values.push(titlePayload.title_candidates, draftId);
      conn.prepare(`UPDATE drafts SET ${fields.join(", ")} WHERE id = ?`).run(...values);
      if (current.topic_status === "review_done") {
        conn.prepare("UPDATE topics SET status = 'review' WHERE id = ? AND status = 'review_done'").run(current.topic_id);
      }
      return NextResponse.json({ ok: true, ...titlePayload, generation_choices: current.generation_choices,
        evidenceIssues: evidenceIssues(next), topic_status: current.topic_status === "review_done" ? "review" : current.topic_status,
        revision: draftContentRevision(next), narrative_metadata: narrativeMetadata });
    }).immediate();
  } finally { releaseDraftImageLock(lease); }
}
