import fs from "node:fs";
import { dataPath } from "./data-path";
import { db, type BodyImagesPayload } from "./db";
import { imagePayloadIssues } from "./draft-image-integrity";
import { collectDraftEvidence, readEvidenceLimits } from "./draft-evidence";
import { isDraftEvidence, type DraftEvidence } from "./evidence-contract";
import { createEvidenceRecord, evidenceContentHash, evidenceIssuesForDraft, evidenceTopicKey, parseEvidenceRecord, type EvidenceRecord, type EvidenceTopic } from "./draft-evidence-record";
import { contentProhibitionIssues } from "./content-prohibitions";
import { inspectDraftForPublication, prepareDraftForPublication } from "./content-repair";
import { currentDraftImageOperation, releaseDraftImageLock, tryAcquireDraftImageLock } from "./draft-image-lock";
import { reviewCompletionIssues } from "./topic-state";
import { parseRecommendationContext, rebindRecommendationTitle } from "./topic-editorial";
import { imageSlotsForBody } from "./markdown";
import { intSetting } from "./settings";
import { kstStamp, parseKstStamp, SQL_NOW } from "./kst";
import { createRecoveryBudget, isRecoveryCause, recoveryImageSourceKey, type RecoveryAction, type RecoveryAttempt, type RecoveryBudget,
  type RecoveryCandidate, type RecoveryCause, type RecoveryImageInput, type RecoveryResult, type RecoveryWriteInput } from "./recovery-model";
import { archiveRecovery, assertRecoveryOwner, claimRecovery, getRecoverySummary, readRecoverySession, recoveryHash,
  recoveryImagePath, recoveryLeaseUntil, recoveryLimits, recoverySummary, releaseRecovery, saveRecoverySession, type RecoverySession } from "./recovery-store";

export { createRecoveryBudget, buildRecoveryPreventionPrompt, RecoveryCause, RECOVERY_CAUSE_LABELS, recoveryImageSourceKey } from "./recovery-model";
export type { RecoveryBudget, RecoveryCandidate, RecoveryImageInput, RecoveryResult, RecoverySummary, RecoveryWriteInput } from "./recovery-model";
export { getRecoverySummary, readKnownRecoveryCauses } from "./recovery-store";

type Topic = RecoveryWriteInput["topic"] & { status: string; [key: string]: unknown };
interface Draft {
  id: number; topic_id: number; title: string | null; body_md: string | null; tags: string | null;
  meta_description: string | null; generation_choices: string | null; [key: string]: unknown;
}
interface Schedule { draft_id: number; status: string; scheduled_at: string; [key: string]: unknown }
interface Snapshot {
  draft: Draft; topic: Topic; images: { payload: string; [key: string]: unknown } | null;
  schedules: Schedule[]; latest: number;
}
function snapshot(draftId: number): Snapshot | null {
  const conn = db();
  const draft = conn.prepare("SELECT * FROM drafts WHERE id=?").get(draftId) as Draft | undefined;
  if (!draft) return null;
  const topic = conn.prepare("SELECT * FROM topics WHERE id=?").get(draft.topic_id) as Topic;
  const images = conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(draftId) as Snapshot["images"];
  const schedules = conn.prepare(`SELECT ps.* FROM publish_schedules ps JOIN drafts d ON d.id=ps.draft_id
    WHERE d.topic_id=? ORDER BY ps.id`).all(topic.id) as Schedule[];
  const latest = conn.prepare("SELECT id FROM drafts WHERE topic_id=? ORDER BY id DESC LIMIT 1").get(topic.id) as { id: number };
  return { draft, topic, images: images ?? null, schedules, latest: latest.id };
}
function immutable(s: Snapshot): boolean {
  return ["published", "archived"].includes(s.topic.status) ||
    s.schedules.some((item) => ["processing", "submitted", "submitted_unverified"].includes(item.status));
}
function eligible(s: Snapshot): boolean {
  const pending = s.schedules.filter((item) => item.status === "pending");
  if (immutable(s)) return false;
  if (pending.length) return pending.some((item) => item.draft_id === s.draft.id);
  // 실패한 기존 예약 역시 최신 형제 초안으로 바꿔 끼우지 않는다.
  if (s.schedules.some((item) => item.draft_id === s.draft.id && item.status === "failed")) return true;
  return s.topic.status !== "scheduled" && s.latest === s.draft.id;
}
function objectChoices(raw: string | null): Record<string, unknown> {
  const result: unknown = raw === null ? {} : JSON.parse(raw);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("초안 선택 기록이 손상되었습니다.");
  return result as Record<string, unknown>;
}
function imagePayload(s: Snapshot): BodyImagesPayload | undefined {
  if (!s.images) return undefined;
  const value = JSON.parse(s.images.payload) as BodyImagesPayload;
  if (!value || !Array.isArray(value.images)) throw new Error("이미지 기록이 손상되었습니다.");
  return value;
}
function matchingImages(payload: BodyImagesPayload | undefined, candidate: RecoveryCandidate): boolean {
  if (!payload || (payload as BodyImagesPayload & { sourceKey?: string }).sourceKey !== recoveryImageSourceKey(candidate.title, candidate.bodyMd)) return false;
  return Array.isArray(payload.images) && imageSlotsForBody(candidate.bodyMd).every((slot) => payload.images.some((image) =>
    image && image.sectionIndex === slot.sectionIndex && image.status === "done" && image.imageUrl));
}
async function validImages(payload: BodyImagesPayload | undefined, candidate: RecoveryCandidate, draftId: number): Promise<boolean> {
  return matchingImages(payload, candidate) && (await imagePayloadIssues(draftId, payload)).length === 0;
}
function imageFileRevision(payload: BodyImagesPayload, draftId: number): string {
  return JSON.stringify(payload.images.map((image) => {
    if (!image.imageUrl) return null;
    const stat = fs.statSync(recoveryImagePath(image.imageUrl, draftId), { bigint: true });
    return [image.imageUrl, ...[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)];
  }));
}
class RecoveryConflict extends Error {}
class RecoveryStopped extends Error {}
class RecoveryValidationError extends Error {
  constructor(readonly cause: RecoveryCause, reasons: string[]) { super(reasons.join("\n")); }
}

interface EvidenceRecheck {
  schemaVersion: 1; draftId: number; inputKey: string; topicKey: string; contentHash: string;
  collectionHash: string; collectedAt: string;
}

type EvidenceRequest = DraftEvidence["request"];

function normalizedRequirements(values: string[]): string[] {
  return [...new Set(values.map((value) => value.replace(/\s+/g, " ").trim()).filter(Boolean))];
}

function sameRequestFields(previous: EvidenceRequest, current: EvidenceRequest): boolean {
  return (["title", "keyword", "category", "question", "kind", "requestedPeriod"] as const)
    .every((key) => previous[key] === current[key]);
}

function requestForms(topic: Topic): { legacy: string[]; current: string[]; question: string; kind: EvidenceRequest["kind"] } {
  const context = parseRecommendationContext(topic.recommendation_context);
  evidenceTopicKey(topic);
  if (!context) {
    const current = normalizedRequirements([`기존 주제 질문: ${topic.title}${topic.keyword ? ` (키워드: ${topic.keyword})` : ""}`]);
    return { legacy: current, current, question: topic.title, kind: "search" };
  }
  const current = normalizedRequirements(context.brief.answerScope);
  return { legacy: normalizedRequirements([...context.brief.answerScope, ...context.brief.evidenceNeeded]), current,
    question: context.brief.question, kind: context.brief.kind };
}

function requestBelongsToTopic(request: EvidenceRequest, topic: Topic): boolean {
  const context = parseRecommendationContext(topic.recommendation_context);
  evidenceTopicKey(topic);
  if (request.title !== topic.title || request.keyword !== (topic.keyword?.trim() || null) || request.category !== topic.category) return false;
  if (!context) return request.question === topic.title && request.kind === "search";
  const forms = requestForms(topic);
  const requirements = normalizedRequirements(request.requirements);
  return request.question === forms.question && request.kind === forms.kind &&
    [forms.legacy, forms.current].some((form) => recoveryHash(requirements) === recoveryHash(form));
}

function compatibleRecheckRequest(previous: EvidenceRequest, current: EvidenceRequest, topic: Topic): boolean {
  if (!sameRequestFields(previous, current)) return false;
  const before = normalizedRequirements(previous.requirements);
  const after = normalizedRequirements(current.requirements);
  if (recoveryHash(before) === recoveryHash(after)) return true;
  if (!requestBelongsToTopic(previous, topic) || !requestBelongsToTopic(current, topic)) return false;
  const forms = requestForms(topic);
  // 수집기 변경 전의 answerScope+evidenceNeeded에서 새 answerScope만 정확히 제거한 한 방향만 허용한다.
  return recoveryHash(before) === recoveryHash(forms.legacy) && recoveryHash(after) === recoveryHash(forms.current);
}

export function isEvidenceRequestFamily(collection: DraftEvidence, reference: DraftEvidence, topic: EvidenceTopic): boolean {
  if (!isDraftEvidence(collection) || !isDraftEvidence(reference)) return false;
  return compatibleRecheckRequest(reference.request, collection.request, topic as Topic) ||
    compatibleRecheckRequest(collection.request, reference.request, topic as Topic);
}

export function isEvidenceCollectionForTopic(collection: unknown, topic: EvidenceTopic): collection is DraftEvidence {
  return isDraftEvidence(collection) && requestBelongsToTopic(collection.request, topic as Topic);
}

export function recoveryCachedEvidenceCollection(draftId: number): DraftEvidence | undefined {
  const summary = getRecoverySummary(draftId);
  const session = summary && readRecoverySession(summary.inputKey);
  if (!session) return undefined;
  const collection = (JSON.parse(session.cache_json) as { collection?: unknown }).collection;
  return isDraftEvidence(collection) ? collection : undefined;
}

function recheckBinding(current: Snapshot, session: RecoverySession, collection: DraftEvidence, at: Date): EvidenceRecheck | null {
  const original = JSON.parse(session.original_json) as Snapshot;
  const cached = JSON.parse(session.cache_json) as { collection?: unknown };
  const choices = objectChoices(original.draft.generation_choices);
  const pending = choices.recoveryPending as { collection?: unknown } | undefined;
  const previous = parseEvidenceRecord(original.draft.generation_choices)?.collection ?? pending?.collection ?? cached.collection;
  const contentHash = evidenceContentHash(current.draft.title ?? "", current.draft.body_md ?? "");
  const topicKey = evidenceTopicKey(current.topic);
  if (current.draft.body_md?.trim() || original.draft.body_md?.trim() || current.topic.status !== "review" ||
      current.draft.id !== session.draft_id || current.draft.id !== original.draft.id || current.topic.id !== session.topic_id ||
      topicKey !== evidenceTopicKey(original.topic) ||
      contentHash !== evidenceContentHash(original.draft.title ?? "", original.draft.body_md ?? "") ||
      recoveryHash(current.schedules.map((s) => [s.draft_id, s.scheduled_at])) !== recoveryHash(original.schedules.map((s) => [s.draft_id, s.scheduled_at])) ||
      !isDraftEvidence(previous) || !isDraftEvidence(collection) || collection.status !== "ready" ||
      !compatibleRecheckRequest(previous.request, collection.request, original.topic) ||
      Date.parse(collection.collectedAt) < Date.parse(previous.collectedAt) ||
      Date.parse(collection.collectedAt) > Math.min(Date.now(), at.getTime()) ||
      Date.parse(collection.collectedAt) + intSetting("draft_staleness_days") * 86_400_000 <= at.getTime()) return null;
  return { schemaVersion: 1, draftId: current.draft.id, inputKey: session.input_key, topicKey, contentHash,
    collectionHash: recoveryHash(collection), collectedAt: collection.collectedAt };
}

// 실제 수집을 마친 원문 POST만 호출한다. 횟수·원본은 그대로 두고 서버 기록으로 재개 근거를 묶는다.
export function createRecoveryEvidenceRecheck(draftId: number, collection: DraftEvidence): EvidenceRecheck | null {
  const current = snapshot(draftId);
  const summary = getRecoverySummary(draftId);
  const session = summary && readRecoverySession(summary.inputKey);
  if (!current || !eligible(current) || !session || session.owner_token || session.status !== "held" ||
      intSetting("recovery_per_run") === 0 || !summary.exhausted ||
      !summary.attempts.some((attempt) => attempt.action === "collect") ||
      JSON.parse(session.cache_json).blockedAction !== "collect") return null;
  return recheckBinding(current, session, collection, new Date());
}

export async function recoverDraft(
  draftId: number,
  options: { signal?: AbortSignal; at?: Date; budget?: RecoveryBudget; force?: { cause: RecoveryCause; reasons: string[] }; collection?: DraftEvidence;
    onStep?: (message: string) => void } = {},
  deps: { collect?: typeof collectDraftEvidence; write?: (input: RecoveryWriteInput) => Promise<RecoveryCandidate>;
    images?: (input: RecoveryImageInput) => Promise<BodyImagesPayload> } = {},
): Promise<RecoveryResult> {
  const original = snapshot(draftId);
  const result: RecoveryResult = { status: "held", draftId, topicId: original?.topic.id ?? 0, reasons: [], wasRepaired: false, recovered: false, imagesReady: false };
  const finish = (status: RecoveryResult["status"], reasons: string[]): RecoveryResult => ({ ...result, status, reasons, summary: getRecoverySummary(draftId) });
  if (!original || !eligible(original)) return finish("skipped", ["이미 등록됐거나 현재 복구 대상으로 선택할 수 없는 초안입니다."]);
  if (options.signal?.aborted) return finish("deferred", ["복구 실행이 취소되었습니다."]);
  if (currentDraftImageOperation(draftId)) return finish("deferred", ["이미지 작업이 끝나기를 기다립니다."]);
  const planned = original.schedules.find((s) => s.draft_id === draftId && ["pending", "failed"].includes(s.status))?.scheduled_at;
  const requestedAt = options.at ?? new Date();
  const plannedAt = planned ? parseKstStamp(planned) : requestedAt;
  const at = new Date(Math.max(requestedAt.getTime(), plannedAt.getTime()));
  if (!Number.isFinite(at.getTime())) return finish("held", ["발행 기준 시각을 확인할 수 없습니다."]);
  let record: EvidenceRecord | null;
  let previousImages: BodyImagesPayload | undefined;
  let originalChoices: Record<string, unknown>;
  let context: ReturnType<typeof parseRecommendationContext>;
  try {
    originalChoices = objectChoices(original.draft.generation_choices);
    record = parseEvidenceRecord(original.draft.generation_choices);
    context = parseRecommendationContext(original.topic.recommendation_context);
    evidenceTopicKey(original.topic);
    previousImages = imagePayload(original);
  } catch (error) { return finish("held", [error instanceof Error ? error.message : "복구 기록을 확인할 수 없습니다."]); }
  const pending = originalChoices.recoveryPending as { cause?: unknown; reasons?: unknown; collection?: unknown } | undefined;
  const forced = options.force ?? (pending && isRecoveryCause(pending.cause) && Array.isArray(pending.reasons) && pending.reasons.every((reason) => typeof reason === "string")
    ? { cause: pending.cause, reasons: pending.reasons as string[] } : undefined);
  if (pending && !forced) return finish("held", ["복구 대기 원인 기록을 읽을 수 없습니다."]);
  const recoveryInfo = originalChoices.recovery as { status?: string } | undefined;
  result.recovered = recoveryInfo?.status === "ready";
  const current: RecoveryCandidate = { title: original.draft.title ?? "", bodyMd: original.draft.body_md ?? "",
    tags: original.draft.tags ?? "", metaDescription: original.draft.meta_description ?? "",
    topic: { title: original.topic.title, keyword: original.topic.keyword, category: original.topic.category, recommendation_context: original.topic.recommendation_context },
    choices: original.draft.generation_choices ?? "{}" };
  const textIssues = (candidate: RecoveryCandidate) => [
    ...contentProhibitionIssues(candidate.title, candidate.bodyMd),
    ...evidenceIssuesForDraft({ title: candidate.title, bodyMd: candidate.bodyMd, generationChoices: candidate.choices, topic: candidate.topic, at }),
  ];
  const initialIssues = textIssues(current);
  result.imagesReady = await validImages(previousImages, current, draftId);
  if (options.signal?.aborted) return finish("deferred", ["복구 실행이 취소되었습니다."]);
  if (JSON.stringify(snapshot(draftId)) !== JSON.stringify(original)) return finish("skipped", ["검사 중 원고가 변경되었습니다."]);
  if (!forced && initialIssues.length === 0) {
    const issues = [...reviewCompletionIssues(original.topic.id, draftId, at), ...await imagePayloadIssues(draftId, previousImages)];
    if (options.signal?.aborted) return finish("deferred", ["복구 실행이 취소되었습니다."]);
    if (JSON.stringify(snapshot(draftId)) !== JSON.stringify(original)) return finish("skipped", ["검사 중 원고가 변경되었습니다."]);
    if (issues.length === 0) {
      // 기존의 정상 원고는 새 복구용 키가 없다는 이유만으로 다시 생성하지 않는다.
      result.imagesReady = true;
      result.wasRepaired = inspectDraftForPublication(draftId, at).wasRepaired;
      return finish("ready", []);
    }
  }
  // 기존 좁은 독자 안내 교정만 먼저 쓴다. 강제 재작성 실패를 건강한 옛 원고로 숨기지 않는다.
  if (!forced && inspectDraftForPublication(draftId, at).status === "repairable") {
    const repaired = prepareDraftForPublication(draftId, at);
    if (repaired.status === "repaired") {
      const repairedSnapshot = snapshot(draftId);
      const issues = [...reviewCompletionIssues(original.topic.id, draftId, at),
        ...await imagePayloadIssues(draftId, repairedSnapshot ? imagePayload(repairedSnapshot) : undefined)];
      if (options.signal?.aborted) issues.push("복구 실행이 취소되었습니다.");
      if (JSON.stringify(snapshot(draftId)) !== JSON.stringify(repairedSnapshot)) issues.push("검사 중 원고가 변경되었습니다.");
      return { ...result, status: issues.length ? "held" : "ready", reasons: issues, wasRepaired: true, imagesReady: issues.length === 0 };
    }
    return finish("held", repaired.reasons);
  }
  const limits = recoveryLimits();
  // 규칙 교정은 content_repair_max_attempts를 따로 따른다. AI 복구 끄기는 재작성·완료 캐시 설치만 막는다.
  if (intSetting("recovery_per_run") === 0 || Object.values(limits).every((limit) => limit === 0)) {
    return finish("held", [...(forced?.reasons ?? initialIssues), "자동 복구가 꺼져 있습니다."]);
  }
  let cause: RecoveryCause;
  if (forced) {
    if (!isRecoveryCause(forced.cause)) return finish("held", ["알 수 없는 복구 원인입니다."]);
    cause = forced.cause;
  } else if (!record) cause = "evidence_missing";
  else if (record.collection.status !== "ready") cause = "source_gap";
  else if (record.expiresAt && at.getTime() >= Date.parse(record.expiresAt)) cause = "evidence_stale";
  else if (record.gaps.length || record.binding.contentHash !== evidenceContentHash(current.title, current.bodyMd) ||
      record.binding.topicKey !== evidenceTopicKey(original.topic) || !current.bodyMd.trim() || !current.title.trim()) cause = "binding_failed";
  else if (contentProhibitionIssues(current.title, current.bodyMd).length) cause = "prohibited_content";
  else if (initialIssues.length) cause = "binding_failed";
  else cause = "images_missing";
  if (["input_changed", "record_invalid"].includes(cause)) return finish("held", forced?.reasons ?? ["원고를 직접 확인해야 합니다."]);
  let key = recoveryHash([
    original.topic.id,
    original.topic.title, original.topic.keyword, original.topic.category, context?.brief ?? null,
    current.bodyMd.trim() ? current.title : "", current.bodyMd.trim() ? current.bodyMd : "",
    original.schedules.filter((s) => s.draft_id === draftId && ["pending", "failed"].includes(s.status)).map((s) => s.scheduled_at),
    record?.expiresAt && at.getTime() >= Date.parse(record.expiresAt) ? record.expiresAt : null,
  ]);
  const recheck = originalChoices.evidenceRecheck as EvidenceRecheck | undefined;
  if (recheck !== undefined) {
    // 바뀐 질문·본문·수집 기록은 새 입력 키로 우회하지 않는다. 서버에 저장된 실제 재확인만 허용한다.
    try {
      const session = recheck && typeof recheck.inputKey === "string" ? readRecoverySession(recheck.inputKey) : undefined;
      const expected = session && record && recheckBinding(original, session, record.collection, at);
      if (!expected || recoveryHash(recheck) !== recoveryHash(expected) || options.force || options.collection ||
          (pending?.collection !== undefined && recoveryHash(pending.collection) !== recheck.collectionHash)) {
        return finish("held", ["원문 재확인 기록이 현재 원고·질문·복구 입력과 일치하지 않습니다."]);
      }
      key = recheck.inputKey;
    } catch { return finish("held", ["원문 재확인 기록을 확인할 수 없습니다."]); }
  }
  // 추가된 교정·복구 진단은 재작성 입력이 아니다. 진행 중 CAS는 여전히 전체 스냅샷을 대조한다.
  const cacheRevision = recoveryHash([
    current.title, current.bodyMd, current.tags, current.metaDescription,
    original.topic.id, original.topic.title, original.topic.keyword, original.topic.category, original.topic.difficulty,
    original.topic.topic_intent, original.topic.topic_cluster, original.topic.suggestion_reason, context?.brief ?? null,
    record, forced ? [forced.cause, options.collection ?? (isDraftEvidence(pending?.collection) ? pending.collection : null)] : null,
    previousImages, planned,
  ]);
  const priorSession = readRecoverySession(key);
  let resumeOnly = false;
  let revalidatedCollect = false;
  if (priorSession) {
    const priorSummary = recoverySummary(priorSession);
    resumeOnly = !priorSummary.active && (priorSummary.exhausted || priorSummary.disabled);
    revalidatedCollect = !!recheck && !priorSession.owner_token && priorSession.status === "held" && priorSummary.exhausted &&
      JSON.parse(priorSession.cache_json).blockedAction === "collect" &&
      priorSummary.attempts.some((attempt) => attempt.action === "collect") &&
      priorSummary.remaining.write > 0 && priorSummary.remaining.images > 0;
    if (revalidatedCollect) resumeOnly = false;
    const cached = JSON.parse(priorSession.cache_json) as { revision?: string; candidate?: RecoveryCandidate; images?: BodyImagesPayload };
    if (priorSession.status === "held" && !priorSession.owner_token && resumeOnly &&
        !(cached.revision === cacheRevision && cached.candidate && typeof cached.candidate.title === "string" &&
          typeof cached.candidate.bodyMd === "string" && cached.images && matchingImages(cached.images, cached.candidate))) {
      const ids = JSON.parse(priorSession.draft_ids) as number[];
      if (!ids.includes(draftId)) db().prepare("UPDATE recovery_sessions SET draft_id=?,draft_ids=?,updated_at=? WHERE input_key=? AND owner_token IS NULL")
        .run(draftId, JSON.stringify([...ids, draftId]), kstStamp(), key);
      return { ...result, status: "held", reasons: priorSummary.reasons, summary: priorSummary };
    }
  }
  const budget = options.budget ?? createRecoveryBudget(intSetting("recovery_per_run"));
  if (!budget.used.has(key) && budget.remaining <= 0) return finish("deferred", ["이번 실행의 자동 복구 상한에 도달했습니다."]);
  const imageLease = tryAcquireDraftImageLock(draftId, "원문 및 원고 복구");
  if (!imageLease) return finish("deferred", ["이미지 작업이 끝나기를 기다립니다."]);
  let session: ReturnType<typeof claimRecovery>;
  try { session = claimRecovery(key, draftId, original.topic.id, original); }
  catch (error) { releaseDraftImageLock(imageLease); return finish("held", [error instanceof Error ? error.message : String(error)]); }
  if (!session) { releaseDraftImageLock(imageLease); return finish("deferred", ["다른 실행에서 이 원고를 복구하고 있습니다."]); }
  const finishRecovery = (status: RecoveryResult["status"], reasons: string[]): RecoveryResult => {
    // 만료로 save가 거절된 running 시도도 먼저 마감한 뒤 완료 응답을 읽는다.
    releaseRecovery(session);
    return finish(status, reasons);
  };
  let reasons = forced?.reasons ?? initialIssues;
  const attempts = JSON.parse(session.attempts_json) as RecoveryAttempt[];
  const used = (action: RecoveryAction) => attempts.filter((item) => item.action === action).length;
  let cache = JSON.parse(session.cache_json) as { revision?: string; collection?: DraftEvidence; candidate?: RecoveryCandidate; images?: BodyImagesPayload; blockedAction?: RecoveryAction };
  if (cache.revision !== cacheRevision) cache = { revision: cacheRevision, ...(resumeOnly ? { blockedAction: cache.blockedAction } : {}) };
  if (revalidatedCollect) {
    // 수집 차단은 한 번만 해소한다. 이후 작성·이미지 소진을 이 표식으로 다시 열지 않는다.
    cache = { revision: cacheRevision, collection: record!.collection, blockedAction: "write" };
  }
  const assertUnchanged = () => {
    try { assertRecoveryOwner(session); }
    catch { throw new RecoveryStopped("복구 실행 권한이 만료되거나 다른 실행으로 바뀌었습니다."); }
    const now = snapshot(draftId);
    if (!now || !eligible(now) || JSON.stringify(now) !== JSON.stringify(original)) throw new RecoveryConflict("복구 중 원고·이미지·주제·예약이 변경되어 기존 원고를 유지했습니다.");
  };
  const save = () => {
    session.attempts_json = JSON.stringify(attempts); session.cache_json = JSON.stringify(cache); session.reasons_json = JSON.stringify(reasons);
    saveRecoverySession(session);
  };
  const consumeBudget = () => {
    if (!budget.used.has(key)) { budget.used.add(key); budget.remaining--; }
  };
  const action = async <T>(phase: RecoveryAction, work: (signal: AbortSignal, attempt: number) => Promise<T>): Promise<T> => {
    if (resumeOnly || used(phase) >= limits[phase]) throw new RecoveryStopped("완료된 복구 결과만 재개할 수 있습니다.");
    assertUnchanged();
    if (options.signal?.aborted) throw new RecoveryStopped("복구 실행이 취소되었습니다.");
    const controller = new AbortController();
    consumeBudget();
    const attempt: RecoveryAttempt = { phase, action: phase, cause, outcome: "running", attempt: used(phase) + 1, startedAt: kstStamp(), reasons: [...reasons] };
    attempts.push(attempt);
    if (recheck) cache.blockedAction = phase;
    const timeout = intSetting("recovery_attempt_timeout_min") * 60_000;
    session.lease_until = recoveryLeaseUntil();
    save();
    try { options.onStep?.(`${phase === "collect" ? "원문 재탐색" : phase === "write" ? "원고 재작성" : "이미지 보완"} ${attempt.attempt}회차`); }
    catch { /* 진행 표시 실패가 예약한 복구 횟수나 실제 작업을 바꾸지는 않는다. */ }
    let rejectStop: (error: Error) => void = () => {};
    const stopped = new Promise<never>((_, reject) => { rejectStop = reject; });
    let stopError: RecoveryStopped | undefined;
    let drainLease: ReturnType<typeof setInterval> | undefined;
    const stop = (message: string) => {
      if (stopError) return;
      stopError = new RecoveryStopped(message);
      reasons = [message, "진행 중인 작업의 종료를 기다립니다."];
      // 실제 외부 작업이 남아 있는 동안만 소유권을 연장한다. 시도는 종료 전까지 running이다.
      const retainOwner = () => {
        session.lease_until = recoveryLeaseUntil();
        try {
          db().prepare("UPDATE recovery_sessions SET lease_until=? WHERE input_key=? AND owner_token=?")
            .run(session.lease_until, session.input_key, session.owner_token);
          save();
        } catch { /* 소유권이 바뀌어도 실제 작업과 이미지 잠금은 종료까지 회수한다. */ }
      };
      retainOwner();
      drainLease = setInterval(retainOwner, Math.max(1, timeout / 2));
      controller.abort(); rejectStop(stopError);
    };
    const cancel = () => stop("복구 실행이 취소되었습니다.");
    const timer = setTimeout(() => stop("복구 시도 대기 시간이 지났습니다."), timeout);
    options.signal?.addEventListener("abort", cancel, { once: true });
    const pendingWork = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return work(controller.signal, attempt.attempt);
    });
    if (options.signal?.aborted) cancel();
    try {
      const value = await Promise.race([pendingWork, stopped]);
      assertUnchanged();
      if (controller.signal.aborted) throw new RecoveryStopped("복구 실행이 취소되었습니다.");
      attempt.outcome = "success"; attempt.reasons = []; return value;
    } catch (error) {
      controller.abort();
      // abort는 요청일 뿐이다. 공급자·파일 쓰기가 정착하기 전에는 잠금이나 완료 응답을 내보내지 않는다.
      await pendingWork.catch(() => {});
      if (stopError) error = stopError;
      if (error instanceof RecoveryValidationError) { cause = error.cause; attempt.cause = error.cause; }
      attempt.outcome = error instanceof RecoveryStopped || error instanceof RecoveryConflict ? "interrupted" : "failed";
      attempt.reasons = [error instanceof Error ? error.message : String(error)];
      reasons = attempt.reasons;
      throw error;
    } finally {
      controller.abort();
      clearTimeout(timer); options.signal?.removeEventListener("abort", cancel);
      if (drainLease) clearInterval(drainLease);
      attempt.finishedAt = kstStamp();
      // 만료된 소유자는 기록도 덮어쓰지 않는다. 다음 claim이 running을 중단으로 마감한다.
      try { save(); } catch { /* 실행 권한이 사라진 이력은 새 소유자가 보존한다. */ }
    }
  };
  const fresh = (value: DraftEvidence | undefined): boolean => !!value && isDraftEvidence(value) && value.status === "ready" &&
    Date.parse(value.collectedAt) <= Math.min(Date.now(), at.getTime()) &&
    (!value.timeSensitive || Date.parse(value.collectedAt) + intSetting("draft_staleness_days") * 86_400_000 > at.getTime()) &&
    value.request.title === original.topic.title && value.request.keyword === original.topic.keyword && value.request.category === original.topic.category;
  const validateCandidate = (value: RecoveryCandidate, collection: DraftEvidence): RecoveryCandidate => {
    if (!value || ![value.title, value.bodyMd, value.tags, value.metaDescription, value.choices].every((field) => typeof field === "string") || !value.title.trim() || !value.bodyMd.trim()) {
      throw new Error("재작성 후보의 제목·본문·필드가 유효하지 않습니다.");
    }
    const topic = { title: value.title, keyword: original.topic.keyword, category: original.topic.category,
      recommendation_context: rebindRecommendationTitle(original.topic.recommendation_context, value.title) };
    if (!value.topic || evidenceTopicKey(value.topic) !== evidenceTopicKey(topic)) throw new Error("재작성 후보가 원래 독자 질문을 변경했습니다.");
    const choices = objectChoices(value.choices);
    const candidateRecord = parseEvidenceRecord(value.choices);
    if (!candidateRecord || JSON.stringify(candidateRecord.collection) !== JSON.stringify(collection)) throw new Error("재작성 후보가 수집한 원문과 다른 근거를 사용했습니다.");
    const prohibited = contentProhibitionIssues(value.title, value.bodyMd);
    if (prohibited.length) throw new RecoveryValidationError("prohibited_content", prohibited);
    const originalBindingIssues = textIssues(value);
    if (originalBindingIssues.length) throw new RecoveryValidationError("binding_failed", originalBindingIssues);
    const checked = { ...value, topic, choices: JSON.stringify({ ...choices,
      evidence: createEvidenceRecord(collection, value.title, value.bodyMd, topic, candidateRecord.uses, intSetting("draft_staleness_days")) }) };
    const issues = textIssues(checked);
    if (issues.length) throw new RecoveryValidationError("binding_failed", issues);
    return checked;
  };
  const install = (candidate: RecoveryCandidate, images: BodyImagesPayload) => {
    const summary = recoverySummary(session);
    // 소유권 관측은 현재 세션 조회에서만 제공한다. 원고의 역사 기록에 true를 고정하지 않는다.
    delete summary.active;
    const choices: Record<string, unknown> = { ...originalChoices, ...objectChoices(candidate.choices), recovery: summary };
    // 교정 원문·기존 진단은 재작성 공급자가 덮어쓰지 못한다.
    if (Object.hasOwn(originalChoices, "contentRepair")) choices.contentRepair = originalChoices.contentRepair;
    delete (choices as Record<string, unknown>).recoveryPending;
    delete choices.evidenceRecheck;
    db().prepare(`UPDATE drafts SET title=?,body_md=?,tags=?,meta_description=?,generation_choices=?,title_candidates=NULL,quality_report=NULL,updated_at=${SQL_NOW} WHERE id=?`)
      .run(candidate.title, candidate.bodyMd, candidate.tags, candidate.metaDescription, JSON.stringify(choices), draftId);
    db().prepare("UPDATE topics SET title=?,recommendation_context=? WHERE id=?")
      .run(candidate.topic.title, candidate.topic.recommendation_context ?? null, original.topic.id);
    db().prepare(`INSERT INTO draft_body_images (draft_id,payload,generated_at) VALUES (?,?,${SQL_NOW})
      ON CONFLICT(draft_id) DO UPDATE SET payload=excluded.payload,generated_at=excluded.generated_at`).run(draftId, JSON.stringify(images));
  };
  const validateAll = async (candidate: RecoveryCandidate, images: BodyImagesPayload, commit = false) => {
    const candidateRevision = JSON.stringify(candidate);
    const payloadRevision = JSON.stringify(images);
    const fileRevision = imageFileRevision(images, draftId);
    if (!await validImages(images, candidate, draftId)) throw new RecoveryValidationError("images_missing", ["확정 원고와 연결된 이미지가 부족하거나 손상되었습니다."]);
    const rollback = new Error("복구 후보 검사 롤백");
    try {
      db().transaction(() => {
        assertUnchanged();
        // 디코드는 위에서 마쳤다. SQLite 트랜잭션 안에는 await를 넣지 않고 같은 파일·후보만 설치한다.
        if (JSON.stringify(candidate) !== candidateRevision || !matchingImages(images, candidate) || JSON.stringify(images) !== payloadRevision || imageFileRevision(images, draftId) !== fileRevision) {
          throw new RecoveryValidationError("images_missing", ["검사 중 이미지 파일이나 기록이 변경되었습니다."]);
        }
        if (options.signal?.aborted) throw new RecoveryStopped("복구 실행이 취소되었습니다.");
        install(candidate, images);
        const issues = reviewCompletionIssues(original.topic.id, draftId, at);
        if (issues.length) throw new Error(issues.join("\n"));
        if (!commit) throw rollback;
        session.status = "ready"; reasons = []; save();
      }).immediate();
    } catch (error) { if (error !== rollback) throw error; }
  };
  try {
    assertUnchanged();
    archiveRecovery(session, draftId, original, (previousImages?.images ?? []).flatMap((image) => image.imageUrl ? [image.imageUrl] : []));
    assertUnchanged();
    let collection = cache.collection ?? options.collection ?? (isDraftEvidence(pending?.collection) ? pending.collection : undefined) ?? record?.collection;
    if (collection && isDraftEvidence(collection)) { cache.collection = collection; save(); }
    let candidate: RecoveryCandidate | undefined;
    if (!resumeOnly && !forced && initialIssues.length === 0) candidate = current;
    if (cache.candidate && collection) {
      try { candidate = validateCandidate(cache.candidate, collection); } catch { delete cache.candidate; delete cache.images; }
    }
    while (!resumeOnly && !candidate && !fresh(collection) && used("collect") < limits.collect) {
      try {
        collection = await action("collect", async (signal, attempt) => {
          const input = { title: original.topic.title, keyword: original.topic.keyword, category: original.topic.category,
            brief: context?.brief, signal, sourceUrls: record?.collection.sources.map((source) => source.url),
            recovery: { attempt, missingRequirements: collection?.requirements.filter((item) => item.status !== "available").map((item) => item.text) ?? context?.brief.evidenceNeeded ?? [], previous: collection } };
          const value = await (deps.collect ?? collectDraftEvidence)(input, { limits: readEvidenceLimits(intSetting) });
          signal.throwIfAborted();
          assertUnchanged();
          if (!isDraftEvidence(value)) throw new Error("수집한 원문 근거 계약이 유효하지 않습니다.");
          cache.collection = value; collection = value;
          if (!fresh(value)) throw new RecoveryValidationError("source_gap", ["필수 원문을 확보하지 못했습니다.", ...value.requirements.filter((item) => item.status !== "available").map((item) => item.text), ...value.failures.map((item) => item.message)]);
          return value;
        });
      } catch (error) { if (error instanceof RecoveryConflict || error instanceof RecoveryStopped) throw error; }
    }
    if (!resumeOnly && !candidate && collection && fresh(collection)) {
      // 유효했던 연결만 같은 본문에서 재확인한다. 미기록·변경 바인딩은 새 작성자를 거친다.
      if (!forced && cause === "evidence_stale" && record && record.gaps.length === 0 &&
          createEvidenceRecord(record.collection, current.title, current.bodyMd, current.topic, record.uses, intSetting("draft_staleness_days")).gaps.length === 0 &&
          record.binding.contentHash === evidenceContentHash(current.title, current.bodyMd) && record.binding.topicKey === evidenceTopicKey(original.topic)) {
        const refreshed = { ...current, choices: JSON.stringify({ ...originalChoices,
          evidence: createEvidenceRecord(collection, current.title, current.bodyMd, current.topic, record.uses, intSetting("draft_staleness_days")) }) };
        const refreshIssues = textIssues(refreshed);
        if (!refreshIssues.length) candidate = refreshed;
        else { cause = "binding_failed"; reasons = refreshIssues; }
      }
      while (!candidate && used("write") < limits.write) {
        try {
          candidate = await action("write", async (signal) => {
            const write = deps.write ?? (await import("./recovery-candidate")).generateRecoveryCandidate;
            const value = await write({ topic: original.topic, evidence: collection!, previous: { title: current.title, bodyMd: current.bodyMd }, feedback: { cause, reasons }, signal });
            signal.throwIfAborted();
            return validateCandidate(value, collection!);
          });
          cache.candidate = candidate; cache.collection = collection; save();
        } catch (error) { if (error instanceof RecoveryConflict || error instanceof RecoveryStopped) throw error; }
      }
    }
    if (candidate) {
      cache.candidate = candidate; save();
      let images = cache.images ?? (resumeOnly ? undefined : previousImages);
      if (await validImages(images, candidate, draftId)) {
        try { await validateAll(candidate, images!); } catch (error) {
          if (error instanceof RecoveryConflict || error instanceof RecoveryStopped) throw error;
          images = undefined;
        }
      }
      while (!resumeOnly && !await validImages(images, candidate, draftId) && used("images") < limits.images) {
        try {
          images = await action("images", async (signal) => {
            const generate = deps.images ?? (await import("./recovery-candidate")).stageRecoveryImages;
            const sourceKey = recoveryImageSourceKey(candidate!.title, candidate!.bodyMd);
            const checkpoint = (payload: BodyImagesPayload) => {
              db().transaction(() => {
                assertUnchanged();
                if (signal.aborted || options.signal?.aborted) throw new RecoveryStopped("복구 실행이 취소되었습니다.");
                if (!payload || payload.sourceKey !== sourceKey || !Array.isArray(payload.images)) {
                  throw new RecoveryValidationError("images_missing", ["이미지 중간 결과가 확정 원고와 연결되지 않았습니다."]);
                }
                // 공급자가 같은 객체를 계속 채워도 저장한 체크포인트는 뒤늦게 변하지 않는다.
                const retained = cache.images ?? images;
                cache.images = structuredClone({ ...payload, images: [...payload.images,
                  ...(retained?.sourceKey === sourceKey ? retained.images.filter((old) => old.status === "done" &&
                    !payload.images.some((image) => image.sectionIndex === old.sectionIndex)) : [])] });
                save();
              }).immediate();
            };
            const directory = dataPath("thumbnails", String(draftId));
            let beforeFiles: Set<string> | undefined;
            try { beforeFiles = new Set(fs.readdirSync(directory)); }
            catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") beforeFiles = new Set(); }
            try {
              const value = await generate({ draftId, topicId: original.topic.id, candidate: candidate!, previous: images ? structuredClone(images) : undefined, signal, checkpoint });
              checkpoint(value);
              await validateAll(candidate!, value); return value;
            } finally {
              // 반환 없이 늦게 쓴 파일도 회수한다. 기존 파일·DB·준비분·복구 원본의 참조는 절대 지우지 않는다.
              // 목록이나 참조를 확정할 수 없으면 보존한다. 추측 삭제로 원본을 잃는 것보다 안전하다.
              if (beforeFiles) {
                try {
                  const references = new Set<string>();
                  const visit = (value: unknown): void => {
                    if (typeof value === "string") {
                      references.add(value);
                      if (value.startsWith("{") || value.startsWith("[")) visit(JSON.parse(value));
                    } else if (value && typeof value === "object") Object.values(value).forEach(visit);
                  };
                  visit(original); visit(cache);
                  for (const row of db().prepare("SELECT payload FROM draft_body_images").all() as { payload: string }[]) visit(JSON.parse(row.payload));
                  for (const row of db().prepare("SELECT cache_json,original_json FROM recovery_sessions").all() as { cache_json: string; original_json: string }[]) {
                    visit(JSON.parse(row.cache_json)); visit(JSON.parse(row.original_json));
                  }
                  for (const name of fs.readdirSync(directory)) {
                    const url = `/api/drafts/${draftId}/thumbnails/images/${name}`;
                    if (!beforeFiles.has(name) && !references.has(url)) fs.unlinkSync(recoveryImagePath(url, draftId));
                  }
                } catch { /* 참조를 확인하지 못한 파일은 명시적으로 남겨 원본 유실을 막는다. */ }
              }
            }
          });
          cache.images = images; save();
        } catch (error) { images = cache.images; if (error instanceof RecoveryConflict || error instanceof RecoveryStopped) throw error; }
      }
      if (await validImages(images, candidate, draftId)) {
        consumeBudget();
        session.status = "ready"; await validateAll(candidate, images!, true);
        result.recovered = true; result.imagesReady = true;
        return finishRecovery("ready", []);
      }
    }
    // 완료 재개 실패를 다른 단계의 새 예산으로 바꾸지 않는다. 다음 호출도 같은 소진 경계를 지킨다.
    if (!resumeOnly) cache.blockedAction = candidate ? "images" : fresh(collection) ? "write" : "collect";
    reasons = [...reasons, "이 원고의 자동 복구 시도 상한에 도달했거나 필요한 단계가 꺼져 있습니다."];
    db().transaction(() => {
      assertUnchanged(); session.status = "held"; save();
      db().prepare("UPDATE topics SET status='review' WHERE id=?").run(original.topic.id);
      db().prepare("UPDATE publish_schedules SET status='failed',error_message=? WHERE draft_id=? AND status='pending'").run(reasons.join("\n"), draftId);
    }).immediate();
    return finishRecovery("held", reasons);
  } catch (error) {
    reasons = [error instanceof Error ? error.message : String(error)];
    session.status = "held";
    try { save(); } catch { /* 새 소유자나 만료된 이력은 여기서 변경하지 않는다. */ }
    return finishRecovery(error instanceof RecoveryConflict ? "skipped" : "held", reasons);
  } finally {
    releaseRecovery(session); releaseDraftImageLock(imageLease);
  }
}
