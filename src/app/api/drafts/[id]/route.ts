import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { buildTitleCandidates } from "@/lib/content-quality";
import { buildNarrativeMetadata, getNarrativeProfile, type NarrativeMetadata } from "@/lib/narrative-archetypes";
import type { TopicBlueprintShadow } from "@/lib/topic-universe";
import { loadTopicBlueprint } from "@/lib/topic-universe-store";
import { SQL_NOW } from "@/lib/kst";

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
      `SELECT d.*, t.title as topic_title, t.keyword, t.category as topic_category, t.status as topic_status
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(Number(id)) as ({ topic_id: number } & Record<string, unknown>) | undefined;
  if (!draft) return NextResponse.json({ error: "not found" }, { status: 404 });
  const narrativeMetadata = metadataForBlueprint(loadTopicBlueprint(conn, draft.topic_id));
  return NextResponse.json({ ...draft, narrative_metadata: narrativeMetadata });
}

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = await req.json();
  const conn = db();
  const fields: string[] = [];
  const values: (string | number)[] = [];
  let titlePayload: { title_candidates: string } | null = null;
  for (const k of ["title", "body_md", "tags", "meta_description", "tistory_category"]) {
    if (k in body) {
      fields.push(`${k} = ?`);
      values.push(body[k]);
    }
  }
  const current = conn
    .prepare(
      `SELECT d.title, d.body_md, d.meta_description, d.topic_id, t.title AS topic_title, t.keyword, t.status AS topic_status
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(Number(id)) as
    | { title: string | null; body_md: string | null; meta_description: string | null; topic_id: number; topic_title: string | null; keyword: string | null; topic_status: string }
    | undefined;
  if (!current) return NextResponse.json({ error: "not found" }, { status: 404 });
  const blueprint = current ? loadTopicBlueprint(conn, current.topic_id) : null;
  const narrativeMetadata = metadataForBlueprint(blueprint);
  if (fields.length === 0) return NextResponse.json({ ok: true, narrative_metadata: narrativeMetadata });
  if (current && (current.topic_status === "scheduled" || current.topic_status === "published")) {
    return NextResponse.json(
      { error: "예약 또는 발행 상태의 초안은 수정할 수 없습니다. 예약을 검토 완료 상태로 되돌린 뒤 수정해주세요." },
      { status: 409 }
    );
  }
  if (current) {
    const nextTitle = "title" in body ? String(body.title ?? "") : current.title ?? "";
    const nextBody = "body_md" in body ? String(body.body_md ?? "") : current.body_md ?? "";
    const nextMeta = "meta_description" in body ? String(body.meta_description ?? "") : current.meta_description ?? "";
    // 저장할 때마다 제목 후보만 다시 만든다. 초안 채점은 없어졌다(content-quality.ts).
    // 후보를 다시 만드는 이유는 제목을 고치면 그 제목이 후보 목록의 기준점이기 때문이다.
    titlePayload = {
      title_candidates: JSON.stringify(
        buildTitleCandidates({
          title: nextTitle,
          keyword: current.keyword,
          topicTitle: current.topic_title,
          bodyMd: nextBody,
        })
      ),
    };
    fields.push("title_candidates = ?");
    values.push(titlePayload.title_candidates);
  }
  fields.push(`updated_at = ${SQL_NOW}`);
  values.push(Number(id));
  conn.transaction(() => {
    conn.prepare(`UPDATE drafts SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    if (current?.topic_status === "review_done") {
      conn.prepare("UPDATE topics SET status = 'review' WHERE id = ? AND status = 'review_done'").run(current.topic_id);
    }
  })();
  return NextResponse.json({ ok: true, ...titlePayload, narrative_metadata: narrativeMetadata });
}
