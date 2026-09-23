import { db, type BodyImagesPayload, type TopicStatus } from "./db";
import { imageSlotsForBody } from "./markdown";
import { dataPath } from "./data-path";
import { contentProhibitionIssues } from "./content-prohibitions";
import { evidenceIssuesForDraft } from "./draft-evidence-record";
import { parseKstStamp } from "./kst";
import { recoveryImageSourceKey } from "./recovery-model";
import { imagePayloadIssues } from "./draft-image-integrity";
import fs from "node:fs";
import path from "node:path";

const TOPIC_STATUSES = new Set<TopicStatus>([
  "queued",
  "drafting",
  "thumbnailing",
  "review",
  "review_done",
  "scheduled",
  "published",
  "archived",
]);

const ALLOWED_TRANSITIONS: Record<TopicStatus, readonly TopicStatus[]> = {
  queued: ["drafting", "archived"],
  drafting: ["queued", "thumbnailing"],
  thumbnailing: ["queued", "review"],
  review: ["queued", "review_done", "archived"],
  review_done: ["review", "scheduled", "archived"],
  scheduled: ["review_done", "published", "archived"],
  published: ["archived"],
  archived: ["queued"],
};

export function isTopicStatus(value: unknown): value is TopicStatus {
  return typeof value === "string" && TOPIC_STATUSES.has(value as TopicStatus);
}

export function canTransitionTopicStatus(from: TopicStatus, to: TopicStatus): boolean {
  return from === to || ALLOWED_TRANSITIONS[from].includes(to);
}

export function reviewCompletionIssues(topicId: number, draftId?: number, at?: Date): string[] {
  const row = db()
    .prepare(
       `SELECT d.id AS draft_id, d.title, d.body_md, d.generation_choices, dbi.payload AS images_payload
       FROM drafts d
       JOIN topics t ON t.id = d.topic_id
       LEFT JOIN draft_body_images dbi ON dbi.draft_id = d.id
        WHERE d.topic_id = ? AND (? IS NULL OR d.id = ?)
       ORDER BY d.id DESC
       LIMIT 1`
    )
    .get(topicId, draftId ?? null, draftId ?? null) as
    | {
        draft_id: number;
        title: string | null;
         body_md: string | null;
         generation_choices: string | null;
        images_payload: string | null;
      }
    | undefined;

  if (!row) return ["초안이 없습니다."];

  const issues = contentProhibitionIssues(row.title, row.body_md);
  const choices = parseJson<{ recoveryPending?: unknown }>(row.generation_choices);
  if (choices?.recoveryPending) issues.push("차단 원인에 대한 자동 복구가 대기 중입니다.");
  issues.push(...draftEvidenceIssues(row.draft_id, at));
  if (!row.title?.trim()) issues.push("초안 제목이 비어 있습니다.");
  if (!row.body_md?.trim()) issues.push("초안 본문이 비어 있습니다.");

  // 점수는 매기지 않는다. 완성된 제목·본문의 금지 표현과 발행 준비 상태만 검사한다.

  const imagePayload = parseJson<BodyImagesPayload>(row.images_payload);
  if (imagePayload?.sourceKey !== undefined && imagePayload.sourceKey !== recoveryImageSourceKey(row.title ?? "", row.body_md ?? "")) {
    issues.push("이미지가 현재 제목·본문을 기준으로 만들어진 기록과 다릅니다.");
  }
  const images = Array.isArray(imagePayload?.images) ? imagePayload.images.filter((image) => image && typeof image === "object") : [];
  const representative = images.find((image) => image.sectionIndex === -1);
  if (!representative || representative.status !== "done" || !representative.imageUrl || !imageFileExists(representative.imageUrl, row.draft_id)) {
    issues.push("대표 이미지가 없습니다.");
  }
  // 이미지 슬롯은 분량(400자)이 정한다. 라벨 문자열은 대조하지 않는다 — 본문을 한 글자 고쳐
  // 조각 첫 문장이 바뀌어도 이미지는 여전히 그 자리의 것이고, 슬롯 개수가 달라지는 경우는
  // sectionIndex 누락으로 이미 잡힌다.
  const expectedBodyImages = imageSlotsForBody(row.body_md ?? "").filter((slot) => slot.sectionIndex >= 0);
  const missingBodyImages = expectedBodyImages.filter((slot) => {
    const image = images.find((item) => item.sectionIndex === slot.sectionIndex);
    return !image || image.status !== "done" || !image.imageUrl ||
      !imageFileExists(image.imageUrl, row.draft_id);
  });
  if (missingBodyImages.length > 0) {
    issues.push(`본문 이미지 ${missingBodyImages.length}개가 없습니다.`);
  }
  return issues;
}

// 동기 검사는 트랜잭션 안의 구조 검사로 유지한다. 실제 승인·현재 상태 조회는 이 검사를 기다린다.
export async function draftImageIntegrityIssues(draftId: number): Promise<string[]> {
  const read = () => db().prepare(`SELECT d.*, t.title AS topic_title, t.keyword, t.category,
    t.status AS topic_status, t.recommendation_context, dbi.payload AS images_payload
    FROM drafts d JOIN topics t ON t.id=d.topic_id
    LEFT JOIN draft_body_images dbi ON dbi.draft_id=d.id WHERE d.id=?`).get(draftId) as
    { images_payload: string | null } | undefined;
  const before = read();
  if (!before) return ["초안이 없습니다."];
  const issues = await imagePayloadIssues(draftId, parseJson<BodyImagesPayload>(before.images_payload));
  if (JSON.stringify(before) !== JSON.stringify(read())) {
    issues.push("이미지 검사 중 원고·이미지·상태가 바뀌었습니다. 다시 확인해 주세요.");
  }
  return issues;
}

export async function reviewCompletionIssuesAsync(topicId: number, draftId?: number, at?: Date): Promise<string[]> {
  const current = () => db().prepare("SELECT id FROM drafts WHERE topic_id=? ORDER BY id DESC LIMIT 1")
    .get(topicId) as { id: number } | undefined;
  const id = draftId ?? current()?.id;
  if (id === undefined) return ["초안이 없습니다."];
  const files = await draftImageIntegrityIssues(id);
  if (draftId === undefined && current()?.id !== id) files.push("검사 중 새 초안이 생겼습니다. 다시 확인해 주세요.");
  return [...new Set([...reviewCompletionIssues(topicId, id, at), ...files])];
}

// 조회만 한다. 기존 예약은 최신 초안이 아니라 등록할 draft_id와 예정 공개 시각으로 검사한다.
export function draftEvidenceIssues(draftId: number, at?: Date): string[] {
  const row = db().prepare(`SELECT d.title, d.body_md, d.generation_choices,
    t.title AS topic_title, t.keyword, t.category, t.recommendation_context,
    (SELECT scheduled_at FROM publish_schedules WHERE draft_id=d.id AND status='pending') AS scheduled_at
    FROM drafts d JOIN topics t ON t.id=d.topic_id WHERE d.id=?`).get(draftId) as {
      title: string | null; body_md: string | null; generation_choices: string | null;
      topic_title: string; keyword: string | null; category: string; recommendation_context: string | null;
      scheduled_at: string | null;
    } | undefined;
  if (!row) return ["초안이 없습니다."];
  return evidenceIssuesForDraft({ title: row.title, bodyMd: row.body_md, generationChoices: row.generation_choices,
    topic: { title: row.topic_title, keyword: row.keyword, category: row.category, recommendation_context: row.recommendation_context },
    at: at ?? (row.scheduled_at ? parseKstStamp(row.scheduled_at) : undefined) });
}

function imageFileExists(url: string, draftId: number): boolean {
  if (typeof url !== "string") return false;
  const match = url.match(/^\/api\/drafts\/(\d+)\/thumbnails\/images\/([^/]+)$/);
  if (!match || Number(match[1]) !== draftId) return false;
  const base = path.resolve(dataPath("thumbnails", String(draftId)));
  const candidate = path.resolve(base, match[2]);
  return candidate.startsWith(`${base}${path.sep}`) && fs.existsSync(candidate);
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
