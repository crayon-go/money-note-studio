import fs from "node:fs/promises";
import { anthropic, DRAFT_MODEL_ID, DRAFT_OUTPUT_CONFIG, DRAFT_SYSTEM_PROMPT, categoryGuide } from "./anthropic";
import { buildTitleCandidates } from "./content-quality";
import { generateContentStudioSelection } from "./content-studio-generation";
import {
  type ContentStudioContext,
  type ContentStudioSelection,
} from "./content-studio";
import { dataPath } from "./data-path";
import { db } from "./db";
import { buildEvidencePrompt, collectDraftEvidence, readEvidenceLimits, type DraftEvidence } from "./draft-evidence";
import { appendEvidenceCitations, createEvidenceRecord, evidenceContentHash, evidenceIssuesForDraft, evidenceTopicKey, parseEvidenceRecord } from "./draft-evidence-record";
import { intSetting } from "./settings";
import { recoverDraft, createRecoveryBudget, readKnownRecoveryCauses, buildRecoveryPreventionPrompt, type RecoveryBudget } from "./draft-recovery";
import { contentProhibitionIssues } from "./content-prohibitions";
import type { RecoveryCause } from "./recovery-model";
import {
  emitFinal,
  emitProgress,
  getJob,
  getOrCreateJob,
  jobKey,
  removeJob,
  type Job,
} from "./job-registry";
import { findReplacementChars, normalizeGeneratedMarkdown } from "./markdown";
import { logOperation } from "./operation-log";
import { normalizeNaverTags } from "./tags";
import { buildNarrativePrompt, getNarrativeProfile, resolveNarrativePlan } from "./narrative-archetypes";
import { assembleSectionStructure, buildSectionStructurePrompt } from "./section-structure";
import { inferTopicIntent } from "./topic-strategy";
import { buildTopicBlueprint, type TopicBlueprintShadow } from "./topic-universe";
import { SQL_NOW } from "./kst";
import { buildEditorialBriefPrompt, parseRecommendationContext, rebindRecommendationTitle, type EditorialBrief } from "./topic-editorial";
import {
  insertTopicBlueprint,
  loadRecentDraftNarrativeArchetypes,
  loadRecentDraftTitleIntroSnapshots,
  loadTopicBlueprint,
} from "./topic-universe-store";

interface TopicRow {
  id: number;
  title: string;
  keyword: string | null;
  category: string;
  difficulty: number;
  status: string;
  topic_intent: string | null;
  topic_cluster: string | null;
  suggestion_reason: string | null;
  recommendation_context?: string | null;
}

interface DraftJSON {
  title: string;
  meta_description: string;
  tags: string[];
  body_md: string;
  source_uses: unknown;
}

class DraftInputChangedError extends Error {}

export type StartDraftGenerationResult =
  | { ok: true; job: Job; created: boolean }
  | { ok: false; status: 404 | 409; error: string };

export interface DraftGenerationOptions {
  recoveryBudget?: RecoveryBudget;
  recover?: typeof recoverDraft;
}

export function startDraftGeneration(topicId: number, options: DraftGenerationOptions = {}): StartDraftGenerationResult {
  const existing = getDraftGenerationJob(topicId);
  if (existing?.status === "running") return { ok: true, job: existing, created: false };

  const conn = db();
  const topic = conn.prepare("SELECT * FROM topics WHERE id = ?").get(topicId) as TopicRow | undefined;
  if (!topic) return { ok: false, status: 404, error: "topic not found" };
  if (topic.status !== "queued" && topic.status !== "drafting") {
    return {
      ok: false,
      status: 409,
      error: `초안을 새로 만들 수 없는 상태입니다 (현재: ${topic.status}). 카드 삭제 후 다시 시도해주세요.`,
    };
  }
  if (conn.prepare(`SELECT 1 FROM publish_schedules ps JOIN drafts d ON d.id=ps.draft_id
    WHERE d.topic_id=? AND ps.status IN ('pending','processing','submitted','submitted_unverified') LIMIT 1`).get(topic.id)) {
    return { ok: false, status: 409, error: "예약·등록 기록이 있는 원고는 다시 생성할 수 없습니다." };
  }
  const failureStatus = topic.status === "drafting" ? "queued" : topic.status;

  const key = jobKey("draft", topic.id);
  removeJob(key);
  const { job } = getOrCreateJob(key, "draft");
  conn.prepare("UPDATE topics SET status = 'drafting' WHERE id = ?").run(topic.id);
  logOperation({
    kind: "draft",
    status: "started",
    message: `초안 생성 시작: ${topic.title}`,
    topicId: topic.id,
    detail: { category: topic.category, keyword: topic.keyword },
  });

  void runDraftJob(job, topic, failureStatus, options).catch((error) => {
    if (job.status === "running") {
      const message = error instanceof Error ? error.message : String(error);
      const cancelled = (job.meta.abort as AbortController | undefined)?.signal.aborted === true;
      try {
        const nextStatus = error instanceof DraftInputChangedError && conn.prepare("SELECT 1 FROM drafts WHERE topic_id=? LIMIT 1").get(topic.id) ? "review" : failureStatus;
        conn.prepare("UPDATE topics SET status = ? WHERE id = ? AND status = 'drafting'").run(nextStatus, topic.id);
        logOperation({
          kind: "draft",
          status: cancelled ? "cancelled" : "failed",
          message: `초안 생성 ${cancelled ? "취소" : "실패"}: ${topic.title}`,
          topicId: topic.id,
          detail: { error: message },
        });
      } catch {
        // 로깅 실패가 job 종료 이벤트를 막지 않게 한다.
      }
      if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: "초안 생성이 취소되었습니다." });
      else emitFinal(job, "error", "error", { message });
    }
  });
  return { ok: true, job, created: true };
}

export function getDraftGenerationJob(topicId: number): Job | undefined {
  return getJob(jobKey("draft", topicId));
}

export function cancelDraftGeneration(topicId: number): boolean {
  const job = getDraftGenerationJob(topicId);
  if (!job || job.status !== "running") return false;
  const abort = job.meta.abort as AbortController | undefined;
  abort?.abort();
  emitProgress(job, "notice", { message: "초안 생성 취소 요청을 받았습니다." });
  return true;
}

async function runDraftJob(job: Job, topic: TopicRow, failureStatus: TopicRow["status"], options: DraftGenerationOptions): Promise<void> {
  const brief = loadDraftEditorialBrief(topic);
  const conn = db();
  const draftSnapshot = () => JSON.stringify(conn.prepare(`SELECT d.*, i.payload AS image_payload, i.generated_at AS image_generated_at
    FROM drafts d LEFT JOIN draft_body_images i ON i.draft_id=d.id WHERE d.topic_id=? ORDER BY d.id`).all(topic.id));
  const originalDraftSnapshot = draftSnapshot();
  const previous = conn.prepare("SELECT generation_choices FROM drafts WHERE topic_id=? ORDER BY id DESC LIMIT 1").get(topic.id) as { generation_choices: string | null } | undefined;
  const previousEvidence = parseEvidenceRecord(previous?.generation_choices);
  const reusableSources = previousEvidence?.binding.topicKey === evidenceTopicKey(topic) ? previousEvidence.collection.sources : [];
  const assertCurrentTopic = () => {
    const current = conn.prepare("SELECT title, keyword, category, status, recommendation_context FROM topics WHERE id=?").get(topic.id) as TopicRow | undefined;
    if (!current || current.status !== "drafting" || current.title !== topic.title || current.keyword !== topic.keyword || current.category !== topic.category ||
        (current.recommendation_context ?? null) !== (topic.recommendation_context ?? null) ||
        draftSnapshot() !== originalDraftSnapshot || conn.prepare(`SELECT 1 FROM publish_schedules ps JOIN drafts d ON d.id=ps.draft_id
          WHERE d.topic_id=? AND ps.status IN ('pending','processing','submitted','submitted_unverified') LIMIT 1`).get(topic.id)) {
      throw new DraftInputChangedError("생성 도중 원고·이미지·주제·질문·예약 상태가 변경되어 덮어쓰지 않았습니다.");
    }
  };
  const recentArchetypes = loadRecentDraftNarrativeArchetypes(conn, 30, topic.id);
  const currentPrimaryQuery = topic.keyword?.trim() || topic.title.trim();
  const sectionSourceKey = JSON.stringify([
    topic.title.trim(), topic.keyword?.trim() ?? "", topic.category, topic.topic_intent ?? "",
  ]);
  let blueprint = loadTopicBlueprint(conn, topic.id);
  if (
    blueprint &&
    (blueprint.primaryQuery !== currentPrimaryQuery ||
      (blueprint.structureArchetype.sectionPlan && blueprint.structureArchetype.sectionPlan.sourceKey !== sectionSourceKey))
  ) {
    blueprint = null;
  }
  if (!blueprint) {
    blueprint = buildTopicBlueprint({
      title: topic.title,
      keyword: topic.keyword,
      category: topic.category,
      intent: topic.topic_intent || inferTopicIntent(topic.title, topic.keyword),
      cluster: topic.topic_cluster,
      rationale: topic.suggestion_reason,
      recentArchetypes,
    });
  }
  const narrativePlan = resolveNarrativePlan({
    requestedArchetype: blueprint.narrativeArchetype,
    title: topic.title,
    keyword: topic.keyword,
    recentArchetypes,
    intent: blueprint.intent,
  });
  if (narrativePlan.archetype !== blueprint.narrativeArchetype) {
    blueprint = { ...blueprint, narrativeArchetype: narrativePlan.archetype };
  }
  if (
    blueprint.structureArchetype.sectionPlan?.narrativeArchetype !== narrativePlan.archetype ||
    blueprint.structureArchetype.sectionPlan.sourceKey !== sectionSourceKey
  ) {
    const sectionPlan = assembleSectionStructure({
      structure: blueprint.structureArchetype,
      subject: currentPrimaryQuery || blueprint.entity.canonicalName,
      sourceKey: sectionSourceKey,
      narrativeArchetype: narrativePlan.archetype,
    });
    blueprint = {
      ...blueprint,
      structureArchetype: { ...blueprint.structureArchetype, sectionPlan },
    };
  }
  insertTopicBlueprint(conn, topic.id, blueprint);
  const narrativePrompt = buildNarrativePrompt(narrativePlan);
  const narrativeProfile = getNarrativeProfile(narrativePlan.archetype);
  const abortController = new AbortController();
  job.meta.abort = abortController;
  const recoveryBudget = options.recoveryBudget ?? createRecoveryBudget(intSetting("recovery_per_run"));
  let collectedEvidence: DraftEvidence | null = null;
  let writing = false;

  const preserveFailure = (collection: DraftEvidence, cause: RecoveryCause, reasons: string[], candidate?: {
    title: string; bodyMd: string; tags: string; meta: string; choices: string;
  }) => conn.transaction(() => {
    assertCurrentTopic();
    const old = conn.prepare("SELECT id,title,body_md,generation_choices FROM drafts WHERE topic_id=? ORDER BY id DESC LIMIT 1").get(topic.id) as
      { id: number; title: string | null; body_md: string | null; generation_choices: string | null } | undefined;
    const choices = old?.generation_choices ? JSON.parse(old.generation_choices) as Record<string, unknown> : candidate ? JSON.parse(candidate.choices) as Record<string, unknown> : {};
    const title = old?.title ?? candidate?.title ?? topic.title;
    const body = old?.body_md ?? candidate?.bodyMd ?? "";
    // 실패한 후보가 건강한 기존 원고·근거·이미지를 덮지 않는다. 실패 정보만 별도로 남긴다.
    if (!choices.evidence) choices.evidence = createEvidenceRecord(collection, title, body, topic, [], intSetting("draft_staleness_days"));
    choices.recoveryPending = { cause, reasons, collection };
    const raw = JSON.stringify(choices);
    let id = old?.id;
    if (id) conn.prepare(`UPDATE drafts SET generation_choices=?,updated_at=${SQL_NOW} WHERE id=?`).run(raw, id);
    else id = Number(conn.prepare(`INSERT INTO drafts (topic_id,title,body_md,tags,meta_description,tistory_category,generation_choices,generated_at,updated_at)
      VALUES (?,?,?,?,?,?,?,${SQL_NOW},${SQL_NOW})`).run(topic.id, title, body, candidate?.tags ?? "", candidate?.meta ?? "", topic.category, raw).lastInsertRowid);
    conn.prepare("UPDATE topics SET status='review' WHERE id=?").run(topic.id);
    return id;
  }).immediate();

  const recoverAndFinish = async (draftId: number, collection: DraftEvidence, cause: RecoveryCause, reasons: string[]) => {
    const result = await (options.recover ?? recoverDraft)(draftId, { collection, force: { cause, reasons }, budget: recoveryBudget,
      signal: abortController.signal,
      onStep: (message) => emitProgress(job, "notice", { message: `자동 복구: ${message}`, recovery: true }),
    });
    abortController.signal.throwIfAborted();
    const held = result.status !== "ready";
    logOperation({ kind: "draft", status: held ? "warn" : "success", topicId: topic.id, draftId,
      message: held ? "원인별 자동 복구 후에도 확인이 필요합니다." : "원인별 자동 복구와 이미지 준비를 마쳤습니다.", detail: { recovery: result.summary, reasons: result.reasons } });
    emitFinal(job, "done", "done", { draft_id: draftId, held, imagesReady: !held && result.imagesReady,
      recovered: result.recovered, reasons: held ? [...new Set([...reasons, ...result.reasons])] : [] });
  };

  try {
    const studioContext: ContentStudioContext = {
      brief,
      primaryQuery: blueprint.primaryQuery,
      entity: blueprint.entity,
      intent: blueprint.intent,
      angle: blueprint.angle,
      assignedTitleArchetype: blueprint.titleArchetype,
      assignedIntroArchetype: blueprint.introArchetype,
      narrativeProfile: narrativeProfile ? {
        id: narrativeProfile.id,
        stance: narrativeProfile.stance,
        signals: narrativeProfile.signals,
        sourceAxes: narrativeProfile.sourceAxes,
        introDirection: narrativeProfile.introDirection,
        avoidPhrases: narrativeProfile.avoidPhrases,
      } : undefined,
      narrativeArchetype: narrativePlan.archetype,
      recentSnapshots: loadRecentDraftTitleIntroSnapshots(conn, 30, topic.id),
    };
    // 필수 원문을 먼저 찾는다. 뉴스 요약·조회 실패를 일반론으로 바꿔 작성하지 않는다.
    emitProgress(job, "notice", { message: "독자 질문에 필요한 공식 원문을 확인합니다." });
    const evidence = await collectDraftEvidence({ title: topic.title, keyword: topic.keyword, category: topic.category,
      brief, today: new Date(), signal: abortController.signal,
      sourceUrls: reusableSources.filter((source) => source.excerpts.length > 0).map((source) => source.url),
      discoveryUrls: reusableSources.filter((source) => source.excerpts.length === 0).map((source) => source.requestedUrl),
    }, { limits: readEvidenceLimits(intSetting) });
    collectedEvidence = evidence;
    abortController.signal.throwIfAborted();
    if (evidence.status !== "ready") {
      const reasons = [...evidence.requirements.filter((item) => item.status === "missing").map((item) => `원문 미확보: ${item.text}`), ...evidence.failures.map((item) => item.message)];
      const draftId = preserveFailure(evidence, "source_gap", reasons);
      await recoverAndFinish(draftId, evidence, "source_gap", reasons);
      return;
    }
    logOperation({ kind: "draft", status: evidence.failures.length ? "warn" : "progress", topicId: topic.id,
      message: `필수 원문 구절 확보: 자료 ${evidence.sources.filter((source) => source.excerpts.length > 0).length}건`, detail: { failures: evidence.failures } });
    // 두 LLM 호출이 **같은 근거 문자열**을 본다. 따로 만들면 도입과 본문이 서로 다른
    // 수치 집합을 근거로 삼아 글 안에서 숫자가 어긋난다.
    const evidencePrompt = buildEvidencePrompt(evidence);

    let studioSelection: ContentStudioSelection | null = null;

    const prevention = buildRecoveryPreventionPrompt(readKnownRecoveryCauses());
    const userPrompt = buildDraftUserPrompt(
      topic,
      blueprint,
      narrativePrompt,
      recentArchetypes,
      evidence,
      brief
    ) + (prevention ? `\n\n[반복 실패 예방]\n${prevention}` : "");
    // Opus 5.x는 thinking이 기본 on이고 max_tokens는 thinking+본문 합계 상한이다.
    // 본문 JSON만 2만 토큰 가까이 쓰므로 thinking 몫을 더 얹어야 잘리지 않는다
    // (잘리면 아래에서 에러로 폐기 → 초안 1편이 통째로 버려진다).
    const maxTokens = 40000;

    // 추가 작성은 원인 피드백과 영속 횟수를 갖는 복구 엔진만 맡는다. 같은 입력을 숨겨서 반복하지 않는다.
    const MAX_ATTEMPTS = 1;
    let parsed: DraftJSON | null = null;
    let message: Awaited<ReturnType<typeof callWriter>>["message"] | null = null;
    let outputChars = 0;

    async function callWriter(attempt: number) {
      const llmStream = anthropic().messages.stream(
        {
          model: DRAFT_MODEL_ID,
          max_tokens: maxTokens,
          output_config: DRAFT_OUTPUT_CONFIG,
          system: [{ type: "text", text: DRAFT_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: userPrompt }],
        },
        { signal: abortController.signal, maxRetries: 0 }
      );

      let lastEmit = 0;
      // 재시도면 진행률이 뒤로 가지 않게 이어서 센다(0으로 되돌리면 UI가 멈춘 것처럼 보인다).
      const baseChars = attempt > 1 ? outputChars : 0;
      let attemptChars = 0;
      llmStream.on("text", (delta: string) => {
        attemptChars += delta.length;
        outputChars = baseChars + attemptChars;
        const now = Date.now();
        if (now - lastEmit > 200) {
          lastEmit = now;
          emitProgress(job, "progress", {
            outputTokens: Math.round(outputChars * 1.2),
            outputChars,
            elapsed: now - job.startedAt,
            estimatedTotal: 5000,
          });
        }
      });

      const finalMessage = await llmStream.finalMessage();
      if (finalMessage.stop_reason === "max_tokens") {
        throw new Error(`응답이 max_tokens 한도(${maxTokens})에 걸려 잘렸습니다.`);
      }
      const textBlock = finalMessage.content.find((block) => block.type === "text");
      if (!textBlock || textBlock.type !== "text") throw new Error("Claude 응답에 텍스트 블록이 없음");
      return { message: finalMessage, draft: extractDraftJSON(textBlock.text) };
    }

    writing = true;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const result = await callWriter(attempt);
      // 제목·본문·메타를 함께 본다. 깨진 문자가 제목에 있으면 발행 목록과 검색 결과에까지
      // 남아서 본문보다 눈에 잘 띈다.
      const broken = findReplacementChars(
        [result.draft.title, result.draft.meta_description, result.draft.body_md].join("\n")
      );
      if (broken.length === 0) {
        parsed = result.draft;
        message = result.message;
        break;
      }
      logOperation({
        kind: "draft",
        status: attempt < MAX_ATTEMPTS ? "warn" : "failed",
        message: `초안에 깨진 문자 ${broken.length}개 — ${attempt < MAX_ATTEMPTS ? "재생성" : "폐기"}`,
        topicId: topic.id,
        detail: { attempt, contexts: broken.map((b) => b.context) },
      });
      if (attempt === MAX_ATTEMPTS) {
        throw new Error(
          `본문에 깨진 문자(U+FFFD)가 ${broken.length}개 남아 폐기했습니다. 주변 문맥: ${broken
            .map((b) => `…${b.context}…`)
            .join(" / ")}`
        );
      }
    }
    // 위 루프는 성공하면 break하고 실패하면 throw하므로 여기서 둘 다 null일 수 없다.
    // 그래도 좁혀 두는 이유는 타입이 아니라, 나중에 루프 조건을 손댔을 때 `parsed!`가
    // 조용히 빈 초안을 저장하는 경로가 되지 않게 하려는 것이다.
    if (!parsed || !message) throw new Error("초안 생성이 결과 없이 끝났습니다.");
    writing = false;
    const normalizedBodyMd = normalizeGeneratedMarkdown(parsed.body_md);
    // 먼저 작가 원고를 검사한다. 잘못된 본문을 제목 후보로 포장하거나 도입으로 덮지 않는다.
    const writerTopic = { ...topic, title: parsed.title,
      recommendation_context: rebindRecommendationTitle(topic.recommendation_context, parsed.title) };
    const writerEvidence = createEvidenceRecord(evidence, parsed.title, normalizedBodyMd, writerTopic, parsed.source_uses, intSetting("draft_staleness_days"));
    const writerChoices = JSON.stringify({ evidence: writerEvidence });
    const writerProhibited = contentProhibitionIssues(parsed.title, normalizedBodyMd);
    const writerIssues = [...writerProhibited, ...evidenceIssuesForDraft({ title: parsed.title, bodyMd: normalizedBodyMd,
      topic: writerTopic, generationChoices: writerChoices })];
    if (writerIssues.length) {
      const cause: RecoveryCause = writerProhibited.length ? "prohibited_content" : "binding_failed";
      const draftId = preserveFailure(evidence, cause, writerIssues, { title: parsed.title, bodyMd: normalizedBodyMd,
        tags: normalizeNaverTags(parsed.tags).join(","), meta: parsed.meta_description, choices: writerChoices });
      await recoverAndFinish(draftId, evidence, cause, writerIssues);
      return;
    }
    emitProgress(job, "notice", { phase: "title", message: "완성된 본문에 맞는 제목을 확인합니다. 도입과 본문은 그대로 보존합니다." });
    studioSelection = await generateContentStudioSelection({
      context: { ...studioContext, draft: { title: parsed.title, bodyMd: normalizedBodyMd } },
      signal: abortController.signal, evidencePrompt,
    });
    abortController.signal.throwIfAborted();
    if (studioSelection.fallback) {
      const reason = studioSelection.fallbackReason;
      emitProgress(job, "notice", { message: `제목 후보를 채택하지 못했습니다 (${reason}). 작가의 제목과 도입을 그대로 씁니다.` });
      logOperation({ kind: "draft", status: "warn", message: "본문 기반 제목 후보 미채택", topicId: topic.id, detail: { reason } });
    }
    const finalTitle = studioSelection?.selectedTitle ?? parsed.title;
    const assembledBody = normalizedBodyMd;
    const finalContext = rebindRecommendationTitle(topic.recommendation_context, finalTitle);
    const finalTopic = { ...topic, title: finalTitle, recommendation_context: finalContext };
    // 자동 출처 목록이 아니라 실제 본문에서 사용한 문장을 먼저 대조한다.
    const evidenceRecord = createEvidenceRecord(evidence, finalTitle, assembledBody, finalTopic, parsed.source_uses, intSetting("draft_staleness_days"));
    const bodyMd = appendEvidenceCitations(assembledBody, evidence, parsed.source_uses);
    evidenceRecord.binding.contentHash = evidenceContentHash(finalTitle, bodyMd);
    const generationChoices = JSON.stringify({ ...studioSelection, appliedContentHash: evidenceRecord.binding.contentHash, evidence: evidenceRecord });
    const evidenceIssues = evidenceIssuesForDraft({ title: finalTitle, bodyMd, topic: finalTopic, generationChoices });
    const prohibited = contentProhibitionIssues(finalTitle, bodyMd);
    if (evidenceIssues.length || prohibited.length) {
      const cause: RecoveryCause = prohibited.length ? "prohibited_content" : "binding_failed";
      const reasons = [...prohibited, ...evidenceIssues];
      const draftId = preserveFailure(evidence, cause, reasons, { title: finalTitle, bodyMd,
        tags: normalizeNaverTags(parsed.tags).join(","), meta: parsed.meta_description, choices: generationChoices });
      await recoverAndFinish(draftId, evidence, cause, reasons);
      return;
    }
    // 초안 채점을 하지 않는다(content-quality.ts 위쪽 주석). 제목 후보만 만들어 편집
    // 화면에 대안으로 띄운다 — 이건 판정이 아니라 목록이고, 낮은 점수가 아무것도 막지 않는다.
    const titleCandidates = buildTitleCandidates({
      title: finalTitle,
      keyword: topic.keyword,
      topicTitle: topic.title,
      bodyMd,
      alternatives: studioSelection.titles.filter((candidate) => !candidate.rejected)
        .map((candidate) => ({ title: candidate.text, score: candidate.score, reason: "본문 기반 후보" })),
    });
    const replaceDrafts = conn.transaction(() => {
      assertCurrentTopic();
      const oldDrafts = conn
        .prepare("SELECT id FROM drafts WHERE topic_id = ?")
        .all(topic.id) as { id: number }[];
      conn.prepare("DELETE FROM drafts WHERE topic_id = ?").run(topic.id);
      const result = conn
        .prepare(
           // `updated_at`까지 명시한다 — 표의 DEFAULT가 `CURRENT_TIMESTAMP`(UTC)라
           // 생략하면 방금 만든 초안의 수정 시각만 9시간 전으로 찍힌다.
           `INSERT INTO drafts (
             topic_id, title, body_md, tags, meta_description, tistory_category,
             title_candidates, generation_choices, generated_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${SQL_NOW}, ${SQL_NOW})`
        )
        .run(
          topic.id,
          finalTitle,
          bodyMd,
          normalizeNaverTags(parsed.tags).join(","),
          parsed.meta_description,
          topic.category,
          JSON.stringify(titleCandidates),
          generationChoices
        );
      // 주제 제목을 확정 제목으로 맞춘다. **여기가 없으면 대시보드 카드(`topics.title`)와
      // 편집·발행 화면(`drafts.title`)이 서로 다른 제목을 보여준다** — 스튜디오가 고른 제목이
      // 초안에만 들어가고 주제 행은 추천 당시의 가제로 남기 때문이다. 실제로 카드는
      // '8월 금통위 기준금리 동결 관건은 무엇인가', 초안은 '금통위 기준금리, 기대와 실제 차이'로
      // 갈렸다. 발행되는 것은 `drafts.title`이므로 그쪽을 정본으로 삼아 주제를 따라가게 한다.
      conn.prepare("UPDATE topics SET status = ?, title = ?, recommendation_context = ? WHERE id = ?")
        .run(evidenceIssues.length ? "review" : "thumbnailing", finalTitle, finalContext, topic.id);
      return { draftId: Number(result.lastInsertRowid), oldDraftIds: oldDrafts.map((draft) => draft.id) };
    });
    const { draftId, oldDraftIds } = replaceDrafts.immediate();
    for (const oldDraftId of oldDraftIds) {
      // 완료 알림 뒤까지 삭제가 남지 않게 기다린다. 정리 실패는 이미 저장된 새 원고를 무효화하지 않는다.
      await fs.rm(dataPath("thumbnails", String(oldDraftId)), { recursive: true, force: true }).catch(() => {});
    }
    logOperation({
      kind: "draft",
      status: evidenceIssues.length ? "warn" : "success",
      message: `${evidenceIssues.length ? "초안 저장·근거 연결 확인 필요" : "초안 생성 완료"}: ${finalTitle}`,
      topicId: topic.id,
      draftId,
      detail: {
        elapsedMs: Date.now() - job.startedAt,
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        cacheReadTokens: message.usage.cache_read_input_tokens,
        cacheCreateTokens: message.usage.cache_creation_input_tokens,
        narrativeArchetype: narrativePlan.archetype,
        structureId: blueprint.structureArchetype.id,
        studioModel: studioSelection?.model ?? null,
        studioFallback: studioSelection?.fallback ?? null,
        studioTitleArchetype: studioSelection?.selectedTitleArchetype ?? null,
        studioIntroArchetype: studioSelection?.selectedIntroArchetype ?? null,
        writerTitleOverridden: studioSelection != null && parsed.title !== finalTitle,
      },
    });
    emitFinal(job, "done", "done", {
      draft_id: draftId,
      held: evidenceIssues.length > 0,
      reasons: evidenceIssues,
      elapsed: Date.now() - job.startedAt,
      usage: {
        input: message.usage.input_tokens,
        cache_read: message.usage.cache_read_input_tokens,
        cache_create: message.usage.cache_creation_input_tokens,
        output: message.usage.output_tokens,
      },
    });
  } catch (error) {
    if (job.status !== "running") return;
    const message = error instanceof Error ? error.message : String(error);
    const cancelled = abortController.signal.aborted || (error instanceof Error && error.name === "AbortError");
    if (writing && !cancelled && !(error instanceof DraftInputChangedError) && collectedEvidence?.status === "ready") {
      writing = false;
      const reasons = [`작가 응답을 완성하지 못했습니다: ${message}`];
      const draftId = preserveFailure(collectedEvidence, "binding_failed", reasons);
      await recoverAndFinish(draftId, collectedEvidence, "binding_failed", reasons);
      return;
    }
    try {
      const nextStatus = error instanceof DraftInputChangedError && conn.prepare("SELECT 1 FROM drafts WHERE topic_id=? LIMIT 1").get(topic.id) ? "review" : failureStatus;
      conn.prepare("UPDATE topics SET status = ? WHERE id = ? AND status = 'drafting'").run(nextStatus, topic.id);
      logOperation({
        kind: "draft",
        status: cancelled ? "cancelled" : "failed",
        message: `초안 생성 ${cancelled ? "취소" : "실패"}: ${topic.title}`,
        topicId: topic.id,
        detail: { error: message },
      });
    } catch {
      // 로깅 실패가 job 종료 이벤트를 막지 않게 한다.
    }
    if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: "초안 생성이 취소되었습니다." });
    else emitFinal(job, "error", "error", { message });
  }
}

export function loadDraftEditorialBrief(topic: Pick<TopicRow, "title" | "keyword" | "category" | "recommendation_context">): EditorialBrief | null {
  const context = parseRecommendationContext(topic.recommendation_context);
  if (!context) return null;
  if (context.topic.title !== topic.title || context.topic.keyword !== topic.keyword || context.topic.category !== topic.category) {
    throw new Error("추천 당시 주제와 현재 제목·키워드·카테고리가 다릅니다. 편집 브리프를 다시 확인해주세요.");
  }
  return context.brief;
}

export function buildDraftUserPrompt(
  topic: TopicRow,
  blueprint: TopicBlueprintShadow,
  narrativePrompt: string,
  recentArchetypes: readonly string[],
  evidence?: DraftEvidence | null,
  brief: EditorialBrief | null = loadDraftEditorialBrief(topic)
): string {
  const guide = categoryGuide(topic.category);
  const situation = Object.entries(blueprint.situation)
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ") || "지정 없음";
  const season = Object.entries(blueprint.seasonalContext)
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ") || "지정 없음";
  const structure = blueprint.structureArchetype;
  const lines = [
    "다음 주제로 블로그 글 초안을 작성해주세요.",
    "",
    `**제목 후보**: ${topic.title}`,
    `**핵심 키워드**: ${topic.keyword ?? "(없음 — 제목에서 추출)"}`,
    `**카테고리**: ${topic.category}`,
    `**난이도**: ${topic.difficulty === 1 ? "입문" : topic.difficulty === 2 ? "중급" : "심화"}`,
    "",
    "[소재 참고 정보]",
    `검색 의도/각도: ${blueprint.intent} / ${blueprint.angle}`,
    `상황: ${situation}`,
    `계절·시기: ${season}`,
    "형태: 소제목 없음. 이미지는 본문 길이에 맞춰 자동 배치되므로 본문에는 이미지 문법도, 이미지를 가리키는 표현도 쓰지 않는다.",
    ...(structure.sectionPlan ? ["", buildSectionStructurePrompt(structure.sectionPlan)] : []),
    "",
    narrativePrompt,
    "",
    "[최근 실제 초안 서술 각도]",
    recentArchetypes.length > 0 ? recentArchetypes.join(", ") : "최근 이력 없음",
    "이력과 다른 형태를 만들려고 질문에 필요 없는 설명을 추가하지 않습니다.",
  ];
  if (guide) lines.push("", guide);
  // 선택적인 편집 참고 뒤에 실제 질문과 필수 원문을 둔다. 초기 작성·복구 작가가 같은 우선순위를 쓴다.
  if (brief) lines.push("", buildEditorialBriefPrompt(brief));
  lines.push("", buildEvidencePrompt(evidence ?? null));
  lines.push(
    "",
    brief
      ? "편집 브리프의 독자 질문·답변 범위·제외 범위를 모든 편집 참고보다 우선 적용하세요. 검색형에 최신 사건 도입을 강제하지 마세요."
      : "별도 독자 질문 계획이 없으면 제목과 검색어가 묻는 범위 안에서만 답하세요. 독자의 사정이나 최신 사건을 추정해 추가하지 마세요.",
    "답과 적용 조건을 먼저 전달하고 필요한 설명만 이어가세요. 원문 근거와 금융 안전 규칙은 선택 사항이 아닙니다. 지정된 XML 태그(<title>/<meta>/<tags>/<body>/<source_uses>) 형식으로 응답하세요.",
    "<source_uses>에는 원문 근거의 requirementId·sourceId·excerptId와 실제 본문 문장 claim을 연결한 JSON 배열을 넣으세요. 모든 필수 요구사항에 대응하는 본문 근거가 필요합니다."
  );
  return lines.join("\n");
}

export function extractDraftJSON(text: string): DraftJSON {
  const pick = (tag: string) => text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1].trim() ?? "";
  const title = pick("title");
  const metaDescription = pick("meta");
  const bodyMd = pick("body");
  if (!title || !bodyMd) {
    throw new Error(
      `필수 태그 누락. title=${title ? "✓" : "✗"}, body=${bodyMd ? "✓" : "✗"}. raw 응답 앞부분: ${text.slice(0, 200)}`
    );
  }
  let sourceUses: unknown;
  try { sourceUses = JSON.parse(pick("source_uses")); } catch { sourceUses = null; }
  return {
    title,
    meta_description: metaDescription,
    tags: pick("tags").split(",").map((tag) => tag.trim()).filter(Boolean),
    body_md: bodyMd,
    source_uses: sourceUses,
  };
}
