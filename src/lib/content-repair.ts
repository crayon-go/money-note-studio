import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { db } from "./db";
import { dataPath } from "./data-path";
import { contentProhibitionIssues } from "./content-prohibitions";
import { parseContentRepairHistory, repairReaderPerspective, type ContentRepairRecord } from "./content-repair-rules";
import { currentDraftImageOperation, tryAcquireDraftImageLock, releaseDraftImageLock } from "./draft-image-lock";
import { splitBodyForImages } from "./markdown";
import { draftImageIntegrityIssues, reviewCompletionIssues } from "./topic-state";
import { intSetting } from "./settings";
import { SQL_NOW, kstStamp } from "./kst";
import { buildTitleCandidates } from "./content-quality";
import { recoveryImageSourceKey } from "./recovery-model";

export interface PreparationResult {
  draftId: number;
  topicId: number;
  status: "ready" | "repaired" | "held" | "skipped" | "repairable";
  reasons: string[];
  wasRepaired: boolean;
}

export interface DraftRevisionFields {
  title: string | null;
  body_md: string | null;
  tags: string | null;
  meta_description: string | null;
  tistory_category: string | null;
}

export function draftContentRevision(draft: DraftRevisionFields): string {
  return createHash("sha256").update(JSON.stringify([
    draft.title, draft.body_md, draft.tags, draft.meta_description, draft.tistory_category,
  ])).digest("hex");
}

interface DraftRow extends DraftRevisionFields {
  id: number;
  topic_id: number;
  topic_status: string;
  topic_title: string;
  keyword: string | null;
  generation_choices: string | null;
}

interface Assessment {
  result: PreparationResult;
  draft?: DraftRow;
  body?: string;
  sourceHash?: string;
  attempted?: boolean;
  terminal?: boolean;
}

// 개수뿐 아니라 조각 전체를 대조한다. 글자 감소로 경계가 옮겨진 이미지는 재사용하지 않는다.
export function repairPreservesImageSegments(before: string, after: string): boolean {
  const oldSegments = splitBodyForImages(before);
  const nextSegments = splitBodyForImages(after);
  return oldSegments.length === nextSegments.length && oldSegments.every((segment, i) => {
    const next = nextSegments[i];
    return segment.sectionIndex === next.sectionIndex && segment.isClosing === next.isClosing &&
      repairReaderPerspective(segment.md) === next.md;
  });
}

function assess(draftId: number, at?: Date): Assessment {
  const conn = db();
  const draft = conn.prepare(`SELECT d.*, t.status AS topic_status, t.title AS topic_title, t.keyword
    FROM drafts d JOIN topics t ON t.id = d.topic_id WHERE d.id = ?`).get(draftId) as DraftRow | undefined;
  const result: PreparationResult = { draftId, topicId: draft?.topic_id ?? 0, status: "skipped", reasons: [], wasRepaired: false };
  const state: Assessment = { result, draft };
  if (!draft) { result.reasons = ["초안을 찾을 수 없습니다."]; return state; }
  const schedules = conn.prepare(`SELECT ps.draft_id, ps.status FROM publish_schedules ps
    JOIN drafts d ON d.id = ps.draft_id WHERE d.topic_id = ?`).all(draft.topic_id) as { draft_id: number; status: string }[];
  if (schedules.some((s) => ["processing", "submitted", "submitted_unverified"].includes(s.status))) {
    result.reasons = ["이미 등록됐거나 등록 중인 주제는 자동 교정하지 않습니다."]; return state;
  }
  const pending = schedules.filter((s) => s.status === "pending");
  const actualPending = pending.some((s) => s.draft_id === draftId);
  const latest = conn.prepare("SELECT id FROM drafts WHERE topic_id = ? ORDER BY id DESC LIMIT 1").get(draft.topic_id) as { id: number };
  if (!["review", "review_done", "scheduled"].includes(draft.topic_status) ||
      (draft.topic_status === "scheduled" && !actualPending) ||
      (pending.length > 0 && !actualPending) || (!actualPending && latest.id !== draftId)) {
    result.reasons = ["현재 발행 대상으로 선택할 수 없는 초안입니다."]; return state;
  }
  const original = { title: draft.title, body_md: draft.body_md };
  state.sourceHash = createHash("sha256").update(JSON.stringify(original)).digest("hex");
  let records: ContentRepairRecord[];
  try { records = parseContentRepairHistory(draft.generation_choices)?.records ?? []; }
  catch (error) {
    result.reasons = [error instanceof Error ? error.message : String(error)]; return state;
  }
  result.wasRepaired = records.some((r) => r.outcome === "repaired" && r.after.title === draft.title && r.after.body_md === draft.body_md);
  const issues = contentProhibitionIssues(draft.title, draft.body_md);
  const readiness = reviewCompletionIssues(draft.topic_id, draftId, at).filter((issue) => !issues.includes(issue));
  result.status = "held";
  if (issues.length === 0) {
    result.status = readiness.length ? "held" : "ready";
    result.reasons = readiness;
    return state;
  }
  const prior = records.filter((r) => r.sourceHash === state.sourceHash);
  const terminal = prior.find((r) => r.terminal && r.outcome === "held");
  if (terminal) { result.reasons = terminal.reasons; return state; }
  const limit = intSetting("content_repair_max_attempts");
  if (limit === 0 || prior.filter((r) => r.attempted).length >= limit) {
    result.reasons = [...issues, limit === 0 ? "자동 문구 교정이 꺼져 있습니다." : "이 원문의 자동 교정 시도 한도에 도달했습니다."];
    return state;
  }
  if (readiness.length) { result.reasons = [...issues, ...readiness]; return state; }
  state.attempted = true;
  state.terminal = true;
  if (contentProhibitionIssues(draft.title, null).length) {
    result.reasons = [...issues, "제목은 자동 교정하지 않습니다."];
    return state;
  }
  const candidate = repairReaderPerspective(draft.body_md ?? "");
  const remaining = contentProhibitionIssues(draft.title, candidate);
  if (candidate === draft.body_md || remaining.length) {
    result.reasons = [...issues, "안전한 독자 안내 문구 교정만으로 해결할 수 없어 원문을 유지했습니다."];
    return state;
  }
  if (!repairPreservesImageSegments(draft.body_md ?? "", candidate)) {
    result.reasons = ["교정하면 본문 이미지의 조각 경계가 바뀌므로 원문을 유지했습니다."];
    return state;
  }
  state.body = candidate;
  result.status = "repairable";
  result.reasons = issues;
  return state;
}

export function inspectDraftForPublication(draftId: number, at?: Date): PreparationResult {
  if (currentDraftImageOperation(draftId)) {
    const row = db().prepare("SELECT topic_id FROM drafts WHERE id = ?").get(draftId) as { topic_id: number } | undefined;
    return { draftId, topicId: row?.topic_id ?? 0, status: "skipped", reasons: ["이미지 작업 중입니다."], wasRepaired: false };
  }
  return assess(draftId, at).result;
}

export async function inspectDraftForPublicationAsync(draftId: number, at?: Date): Promise<PreparationResult> {
  const issues = await draftImageIntegrityIssues(draftId);
  const result = inspectDraftForPublication(draftId, at);
  return result.status === "skipped" || !issues.length ? result :
    { ...result, status: "held", reasons: [...new Set([...result.reasons, ...issues])] };
}

export async function prepareDraftForPublicationAsync(draftId: number, at?: Date): Promise<PreparationResult> {
  const issues = await draftImageIntegrityIssues(draftId);
  if (issues.length) {
    const result = inspectDraftForPublication(draftId, at);
    return result.status === "skipped" ? result :
      { ...result, status: "held", reasons: [...new Set([...result.reasons, ...issues])] };
  }
  // 디코딩 뒤 동기 교정·트랜잭션 사이에는 대기하지 않는다. 교정은 사진 파일을 바꾸지 않는다.
  return prepareDraftForPublication(draftId, at);
}

// 원문은 초안 삭제/재생성과 무관하게 남긴다. 보관 실패 시 DB 변경도 하지 않는다.
function archiveRecord(draft: DraftRow, record: ContentRepairRecord): void {
  const directory = dataPath("content-repairs");
  fs.mkdirSync(directory, { recursive: true });
  const file = dataPath("content-repairs", `${draft.id}-${record.id}.json`);
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ schemaVersion: 1, draftId: draft.id, topicId: draft.topic_id, record }));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

export function prepareDraftForPublication(draftId: number, at?: Date): PreparationResult {
  const lease = tryAcquireDraftImageLock(draftId, "독자 안내 문구 교정");
  if (!lease) return inspectDraftForPublication(draftId, at);
  try {
    // await가 없는 즉시 트랜잭션 안에서 원문·예약을 다시 읽는다. 사람의 저장/예약 claim과 섞이지 않는다.
    return db().transaction(() => {
      const state = assess(draftId, at);
      const { result, draft } = state;
      if (!draft || result.status === "skipped" || result.status === "ready") return result;
      const conn = db();
      const choices = draft.generation_choices ? JSON.parse(draft.generation_choices) as Record<string, unknown> : {};
      const records = parseContentRepairHistory(draft.generation_choices)?.records ?? [];
      const originalReasons = [...result.reasons];
      if (result.status === "repairable") {
        // 같은 슬롯임을 확인한 후보만 임시 저장 후 공통 검사로 실제 파일까지 재검증한다.
        const savedImages = conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(draftId) as { payload: string } | undefined;
        if (savedImages) {
          const payload = JSON.parse(savedImages.payload) as { sourceKey?: string };
          if (payload.sourceKey === recoveryImageSourceKey(draft.title ?? "", draft.body_md ?? "")) {
            payload.sourceKey = recoveryImageSourceKey(draft.title ?? "", state.body!);
            conn.prepare("UPDATE draft_body_images SET payload=? WHERE draft_id=?").run(JSON.stringify(payload), draftId);
          }
        }
        conn.prepare("UPDATE drafts SET body_md = ? WHERE id = ?").run(state.body!, draftId);
        const reasons = reviewCompletionIssues(draft.topic_id, draftId, at);
        if (reasons.length) {
          conn.prepare("UPDATE drafts SET body_md = ? WHERE id = ?").run(draft.body_md, draftId);
          if (savedImages) conn.prepare("UPDATE draft_body_images SET payload=? WHERE draft_id=?").run(savedImages.payload, draftId);
          result.status = "held";
          result.reasons = reasons;
        } else {
          result.status = "repaired";
          result.wasRepaired = true;
          result.reasons = [];
        }
      }
      const record: ContentRepairRecord = {
        id: randomUUID(), sourceHash: state.sourceHash!, at: kstStamp(),
        before: { title: draft.title, body_md: draft.body_md },
        after: { title: draft.title, body_md: result.status === "repaired" ? state.body! : draft.body_md },
        outcome: result.status === "repaired" ? "repaired" : "held",
        reasons: result.status === "repaired" ? ["독자 안내 문구만 교정했습니다.", ...originalReasons] : result.reasons,
        attempted: state.attempted ?? false, terminal: state.terminal ?? false,
      };
      const duplicate = records.some((r) => r.sourceHash === record.sourceHash && r.outcome === record.outcome &&
        JSON.stringify(r.reasons) === JSON.stringify(record.reasons));
      if (!duplicate) {
        archiveRecord(draft, record);
        choices.contentRepair = { schemaVersion: 1, records: [...records, record] };
        conn.prepare(`UPDATE drafts SET generation_choices = ?, updated_at = ${SQL_NOW} WHERE id = ?`)
          .run(JSON.stringify(choices), draftId);
      }
      if (result.status === "repaired") {
        conn.prepare(`UPDATE drafts SET title_candidates = ?, updated_at = ${SQL_NOW} WHERE id = ?`).run(
          JSON.stringify(buildTitleCandidates({ title: draft.title ?? "", keyword: draft.keyword, topicTitle: draft.topic_title, bodyMd: state.body! })), draftId);
      } else {
        conn.prepare("UPDATE topics SET status = 'review' WHERE id = ?").run(draft.topic_id);
        conn.prepare("UPDATE publish_schedules SET status = 'failed', error_message = ? WHERE draft_id = ? AND status = 'pending'")
          .run(result.reasons.join("\n"), draftId);
      }
      return result;
    }).immediate();
  } finally { releaseDraftImageLock(lease); }
}
