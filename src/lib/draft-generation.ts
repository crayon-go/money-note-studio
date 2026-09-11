import fs from "node:fs/promises";
import { anthropic, DRAFT_MODEL_ID, DRAFT_SYSTEM_PROMPT, categoryGuide } from "./anthropic";
import { buildTitleCandidates } from "./content-quality";
import { generateContentStudioSelection } from "./content-studio-generation";
import {
  replaceBodyIntro,
  type ContentStudioContext,
  type ContentStudioSelection,
} from "./content-studio";
import { dataPath } from "./data-path";
import { db } from "./db";
import { buildEvidencePrompt, collectDraftEvidence, type DraftEvidence } from "./draft-evidence";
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
}

interface DraftJSON {
  title: string;
  meta_description: string;
  tags: string[];
  body_md: string;
}

export type StartDraftGenerationResult =
  | { ok: true; job: Job; created: boolean }
  | { ok: false; status: 404 | 409; error: string };

export function startDraftGeneration(topicId: number): StartDraftGenerationResult {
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

  void runDraftJob(job, topic, failureStatus).catch((error) => {
    if (job.status === "running") {
      const message = error instanceof Error ? error.message : String(error);
      const cancelled = (job.meta.abort as AbortController | undefined)?.signal.aborted === true;
      try {
        conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(failureStatus, topic.id);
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

async function runDraftJob(job: Job, topic: TopicRow, failureStatus: TopicRow["status"]): Promise<void> {
  const conn = db();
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
  const narrativePrompt = buildNarrativePrompt(narrativePlan, {
    totalImages: blueprint.visualPlan.expectedTotalImages,
  });
  const narrativeProfile = getNarrativeProfile(narrativePlan.archetype);
  const abortController = new AbortController();
  job.meta.abort = abortController;

  try {
    const studioContext: ContentStudioContext = {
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
    // 근거 수집. **실패해도 초안 생성을 멈추지 않는다** — 근거가 없으면 근거 블록이
    // "시점 의존 수치를 쓰지 마세요"로 바뀌어 오히려 안전한 글이 나온다. 여기서 던지면
    // 뉴스 API가 잠깐 죽은 동안 초안이 통째로 실패한다.
    //
    // **스튜디오 호출보다 먼저 한다.** 도입 hook은 "날짜·주체·무슨 일"을 요구하는 자리라
    // 근거 없이 만들면 거기서 숫자를 지어내고, 그 한 줄이 글의 첫 문장으로 발행된다.
    let evidence: DraftEvidence | null = null;
    try {
      evidence = await collectDraftEvidence({
        title: topic.title,
        keyword: topic.keyword,
        today: new Date(),
      });
      if (evidence.failures.length > 0) {
        logOperation({
          kind: "draft",
          status: "warn",
          message: `근거 수집 일부 실패 (기사 ${evidence.articles.length}건 확보)`,
          topicId: topic.id,
          detail: { failures: evidence.failures },
        });
      }
      emitProgress(job, "notice", {
        message:
          evidence.articles.length > 0
            ? `근거 기사 ${evidence.articles.length}건 확보 — 이 안의 수치만 씁니다.`
            : "근거 기사를 찾지 못했습니다 — 시점 의존 수치 없이 작성합니다.",
      });
    } catch (error) {
      if (abortController.signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      evidence = null;
      logOperation({
        kind: "draft",
        status: "warn",
        message: "근거 수집 실패 — 수치 금지 모드로 작성",
        topicId: topic.id,
        detail: { error: error instanceof Error ? error.message : String(error) },
      });
    }
    // 두 LLM 호출이 **같은 근거 문자열**을 본다. 따로 만들면 도입과 본문이 서로 다른
    // 수치 집합을 근거로 삼아 글 안에서 숫자가 어긋난다.
    const evidencePrompt = buildEvidencePrompt(evidence);

    let studioSelection: ContentStudioSelection | null = null;
    try {
      studioSelection = await generateContentStudioSelection({
        context: studioContext,
        signal: abortController.signal,
        evidencePrompt,
      });
    } catch (error) {
      if (abortController.signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      studioSelection = null;
    }
    // **폴백을 화면에 띄운다.** 스튜디오가 폴백하면 제목과 도입 두 문단이 통째로
    // `buildFallbackStudioCandidates()`의 조립 문장이 된다 — `○○은 조건과 기준이 자료마다
    // 다르게 정리돼 있다` + `구성 요소는 자료마다 기준이 다르다…`. 정보가 0인 문단이고
    // 사건도 날짜도 없는데, **형태 검사는 전부 통과한다**(인사말·소제목·경어체·이미지
    // 지시가 없으므로). 그래서 지금까지 `detail.studioFallback`에만 남고 발행 직전까지
    // 아무도 몰랐다(draft 8). 초안 생성은 계속하되 검수자가 알고 보게 만든다.
    if (studioSelection == null || studioSelection.fallback) {
      const reason = studioSelection?.fallbackReason ?? "스튜디오 호출 자체가 실패";
      emitProgress(job, "notice", {
        message: `제목·도입 후보를 고르지 못했습니다 (${reason}). 작가가 쓴 제목과 도입을 그대로 씁니다.`,
      });
      logOperation({
        kind: "draft",
        status: "warn",
        message: "제목·도입 스튜디오 폴백",
        topicId: topic.id,
        detail: { reason },
      });
    }

    const userPrompt = buildDraftUserPrompt(
      topic,
      blueprint,
      narrativePrompt,
      recentArchetypes,
      studioSelection,
      evidence
    );
    // Opus 5는 thinking이 기본 on이고 max_tokens는 thinking+본문 합계 상한이다.
    // 본문 JSON만 2만 토큰 가까이 쓰므로 thinking 몫을 더 얹어야 잘리지 않는다
    // (잘리면 아래에서 에러로 폐기 → 초안 1편이 통째로 버려진다).
    const maxTokens = 40000;

    // 깨진 문자가 나오면 같은 프롬프트로 다시 부른다. 시도 상한을 2로 두는 이유는 이게
    // 프롬프트 문제가 아니라 전송·디코딩 쪽 사고라서, 재시도가 결정적으로 낫거나 나쁘지
    // 않고 그냥 다시 뽑으면 대개 깨끗하게 온다는 것뿐이다. 3회 이상은 초안 하나에 5분씩
    // 더 쓰면서 성공률은 안 올린다.
    const MAX_ATTEMPTS = 2;
    let parsed: DraftJSON | null = null;
    let message: Awaited<ReturnType<typeof callWriter>>["message"] | null = null;
    let outputChars = 0;

    async function callWriter(attempt: number) {
      const llmStream = anthropic().messages.stream(
        {
          model: DRAFT_MODEL_ID,
          max_tokens: maxTokens,
          system: [{ type: "text", text: DRAFT_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: userPrompt }],
        },
        { signal: abortController.signal }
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
    const normalizedBodyMd = normalizeGeneratedMarkdown(parsed.body_md);
    // 스튜디오가 후보를 고르지 못했으면(`fallback`) **작가가 쓴 제목·도입을 그대로 쓴다.**
    // 예전에는 여기서 조립 템플릿이 작가의 도입을 지우고 들어갔다(content-studio.ts의
    // `ContentStudioSelection.fallback` 주석).
    const finalTitle = studioSelection?.selectedTitle ?? parsed.title;
    const bodyMd = studioSelection?.selectedIntro
      ? replaceBodyIntro(normalizedBodyMd, studioSelection.selectedIntro)
      : normalizedBodyMd;
    // 초안 채점을 하지 않는다(content-quality.ts 위쪽 주석). 제목 후보만 만들어 편집
    // 화면에 대안으로 띄운다 — 이건 판정이 아니라 목록이고, 낮은 점수가 아무것도 막지 않는다.
    const titleCandidates = buildTitleCandidates({
      title: finalTitle,
      keyword: topic.keyword,
      topicTitle: topic.title,
      bodyMd,
    });
    const replaceDrafts = conn.transaction(() => {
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
          studioSelection ? JSON.stringify(studioSelection) : null
        );
      // 주제 제목을 확정 제목으로 맞춘다. **여기가 없으면 대시보드 카드(`topics.title`)와
      // 편집·발행 화면(`drafts.title`)이 서로 다른 제목을 보여준다** — 스튜디오가 고른 제목이
      // 초안에만 들어가고 주제 행은 추천 당시의 가제로 남기 때문이다. 실제로 카드는
      // '8월 금통위 기준금리 동결 관건은 무엇인가', 초안은 '금통위 기준금리, 기대와 실제 차이'로
      // 갈렸다. 발행되는 것은 `drafts.title`이므로 그쪽을 정본으로 삼아 주제를 따라가게 한다.
      conn.prepare("UPDATE topics SET status = 'thumbnailing', title = ? WHERE id = ?").run(finalTitle, topic.id);
      return { draftId: Number(result.lastInsertRowid), oldDraftIds: oldDrafts.map((draft) => draft.id) };
    });
    const { draftId, oldDraftIds } = replaceDrafts.immediate();
    for (const oldDraftId of oldDraftIds) {
      void fs.rm(dataPath("thumbnails", String(oldDraftId)), { recursive: true, force: true }).catch(() => {});
    }
    logOperation({
      kind: "draft",
      status: "success",
      message: `초안 생성 완료: ${finalTitle}`,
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
    try {
      conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(failureStatus, topic.id);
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

export function buildDraftUserPrompt(
  topic: TopicRow,
  blueprint: TopicBlueprintShadow,
  narrativePrompt: string,
  recentArchetypes: readonly string[],
  studioSelection?: ContentStudioSelection | null,
  evidence?: DraftEvidence | null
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
    "[Blueprint 현재 글 계약]",
    `검색 의도/각도: ${blueprint.intent} / ${blueprint.angle}`,
    `상황: ${situation}`,
    `계절·시기: ${season}`,
    `구조 유형: ${structure.label} (${structure.id})`,
    // **글자 수 목표를 이 줄에서 지웠다(2026-08-14).** 전에는 `본문 공백 제외 N자
    // 내외`를 요구했는데, 그 숫자가 남아 있으면 프롬프트 §2("글자 수를 세지 않는다")와
    // 정면으로 어긋나고 모델은 구체적인 숫자를 따른다. `targetChars`는 이제 이미지
    // 장수를 정하는 데만 쓴다(`topic-universe.ts` 위쪽 주석).
    `정확한 구조 계약: 소제목 없음, :::quote는 발표문·법 조항 원문 인용에만 최대 ${structure.quoteBudget}회. 발행 단계에서 이미지 ${blueprint.visualPlan.expectedTotalImages}장이 본문 길이에 맞춰 자동 배치되므로 본문에는 이미지 문법도, 이미지를 가리키는 표현도 쓰지 않는다.`,
    "Blueprint 구조 계약은 아래 일반 카테고리 가이드보다 우선합니다.",
    ...(structure.sectionPlan ? ["", buildSectionStructurePrompt(structure.sectionPlan)] : []),
    "",
    narrativePrompt,
    "",
    "[최근 실제 초안 서술 각도]",
    recentArchetypes.length > 0 ? recentArchetypes.join(", ") : "최근 이력 없음",
  ];
  // 폴백 선택(`selectedTitle`·`selectedIntro`가 null)은 계약을 만들지 않는다 — 그때는 작가가
  // 제목과 도입을 직접 쓴다. 예전에는 폴백 템플릿이 여기로 들어와 작가에게 "이 도입으로
  // 시작하라"고 강제했고, 그 문장이 발행 글 절반의 첫 문단이 됐다.
  if (studioSelection?.selectedTitle && studioSelection.selectedIntro) {
    lines.push(
      "",
      "[확정 제목·도입 계약]",
      `선택 제목 archetype: ${studioSelection.selectedTitleArchetype}`,
      `선택 도입 archetype: ${studioSelection.selectedIntroArchetype}`,
      `정확한 제목: ${studioSelection.selectedTitle}`,
      "정확한 조립 도입:",
      studioSelection.selectedIntro,
      "<title>에는 위 정확한 제목을 글자 하나도 바꾸지 말고 출력하세요.",
      // 이전 문구는 "첫 H2부터 이어지는 본문만 작성하세요"였다. 소제목을 쓰지 않는 골격에서는
      // 모델이 그 지시를 지키려고 없는 H2를 만들어 낸다. 도입 다음 문단부터로 바꿨다.
      "<body>는 위 정확한 조립 도입으로 시작하고, 도입을 다시 쓰거나 덧붙이지 마세요. 도입 다음 문단부터 이어지는 본문만 작성하세요."
    );
  }
  if (guide) lines.push("", guide);
  // 근거 블록은 **맨 끝**에 둔다. 시스템 프롬프트가 "숫자·기관명·날짜를 문장 안에 넣습니다"를
  // 요구하므로 수치 금지 규칙이 그것보다 나중에 읽혀야 한다. 앞에 두면 뒤에 오는 요구가
  // 이겨서 지어낸 숫자가 다시 들어온다.
  lines.push("", buildEvidencePrompt(evidence ?? null));
  lines.push(
    "",
    "시스템 프롬프트의 모든 규칙을 지키되, Blueprint와 서술 각도 필수 계약을 일반 카테고리 가이드보다 우선 적용하고, 근거 자료의 수치 규칙을 시스템 프롬프트의 \"수치를 넣으라\"는 요구보다 우선하며, 지정된 XML 태그(<title>/<meta>/<tags>/<body>) 형식으로만 응답하세요."
  );
  return lines.join("\n");
}

function extractDraftJSON(text: string): DraftJSON {
  const pick = (tag: string) => text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1].trim() ?? "";
  const title = pick("title");
  const metaDescription = pick("meta");
  const bodyMd = pick("body");
  if (!title || !bodyMd) {
    throw new Error(
      `필수 태그 누락. title=${title ? "✓" : "✗"}, body=${bodyMd ? "✓" : "✗"}. raw 응답 앞부분: ${text.slice(0, 200)}`
    );
  }
  return {
    title,
    meta_description: metaDescription,
    tags: pick("tags").split(",").map((tag) => tag.trim()).filter(Boolean),
    body_md: bodyMd,
  };
}
