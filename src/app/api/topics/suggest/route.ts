import { NextResponse } from "next/server";
import { BLOG_NAME } from "@/lib/brand";
import { db } from "@/lib/db";
import { intSetting } from "@/lib/settings";
import {
  anthropic,
  DRAFT_MODEL_ID,
  DRAFT_OUTPUT_CONFIG,
  SUGGEST_CATEGORIES,
  allocateCategoryCounts,
  categoryGuide,
  categoryTheme,
  categoryWeeklyCap,
} from "@/lib/anthropic";
import { getTrends, filterTrends, type TrendItem } from "@/lib/trends";
import { expandSeedsWithDiagnostics, sampleRandom } from "@/lib/naver-autocomplete";
import { financeCalendarPromptLines, financeCalendarSeeds } from "@/lib/finance-calendar";
import {
  TOPIC_STRATEGY_PORTFOLIO,
  scoreTopicSuggestion,
  matchedTopicSignals,
  selectTopicPortfolio,
  limitTopicPortfolio,
  type TopicStrategyResult,
} from "@/lib/topic-strategy";
import { fetchBlogCompetition } from "@/lib/naver-blog-competition";
import { explorationSeeds, underexploredGroups } from "@/lib/theme-coverage";
import { findNearDuplicate, type DedupeCandidate } from "@/lib/topic-dedupe";
import { fetchKeywordVolumeEvidence, normalizeAdKeyword } from "@/lib/naver-searchad";
import { parseRecommendationContext, parseTopicSuggestions, EDITORIAL_BRIEF_OUTPUT, type TopicSuggestion, type RecommendationContext } from "@/lib/topic-editorial";
import { insertTopicRecommendation } from "@/lib/topic-recommendation-store";
import { contentProhibitionIssues } from "@/lib/content-prohibitions";
import {
  buildTopicBlueprint,
  candidatePoolTarget,
  discoverEntities,
  summarizeBlueprintDiversity,
  type TopicSignalInput,
} from "@/lib/topic-universe";
import { insertTopicBlueprint, loadRecentArchetypes, upsertContentEntity } from "@/lib/topic-universe-store";
import {
  blueprintToDiversitySnapshot,
  calculateGenerationTarget,
  selectDiverseTopicPortfolio,
  scoreCandidateDiversity,
  summarizeDiversityDistribution,
  type RecentDiversityProfile,
} from "@/lib/topic-diversity";
import { loadRecentDiversityProfile } from "@/lib/topic-diversity-store";
import { SQL_NOW, SQL_SINCE } from "@/lib/kst";

// 공개 검색 신호 수집 + 자동완성 + 카테고리별 LLM 호출이 동시 요청 수만큼 나눠 돌아서 넉넉히 둔다.
// 추천은 네이버 계정 브라우저를 열지 않는다.
export const maxDuration = 300;

interface SuggestRequest {
  // 비우면 전체 새로고침. 있으면 해당 카테고리만 추천.
  category?: string;
  // 추천 개수 (기본: 카테고리당 5개, 전체 시 카테고리당 3개)
  count?: number;
  // 탐색 후보 수와 별개인 최종 저장 상한. 생략하면 기존 수동 추천 수량을 유지한다.
  totalLimit?: number;
}

type Suggestion = TopicSuggestion;
type ExistingSuggestion = DedupeCandidate & { id: number; category: string; published: boolean };

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "추천 요청 형식을 확인해주세요." }, { status: 400 });
  }
  const { category, count, totalLimit }: SuggestRequest = body;
  if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 10)) {
    return NextResponse.json({ error: "count는 1~10 사이 정수여야 합니다." }, { status: 400 });
  }
  if (totalLimit !== undefined && (!Number.isSafeInteger(totalLimit) || totalLimit < 0)) {
    return NextResponse.json({ error: "totalLimit는 0 이상의 안전한 정수여야 합니다." }, { status: 400 });
  }
  if (category !== undefined && (typeof category !== "string" || !SUGGEST_CATEGORIES.includes(category))) {
    return NextResponse.json({ error: "현재 추천 가능한 카테고리를 선택해주세요." }, { status: 400 });
  }
  if (totalLimit === 0) return NextResponse.json({ added: 0, ids: [] });

  // 자동 추천 대상은 SUGGEST_CATEGORIES. 단일 요청이면 그 카테고리만.
  const requestedCategories = category ? [category] : [...SUGGEST_CATEGORIES];
  const perCategory = count ?? (category ? 5 : 3);
  // 기존 카테고리 배분과 사용자가 정한 제작량은 유지한다. 검색 유입 성과로 계산한 값이 아니다.
  const allocation = allocateCategoryCounts(requestedCategories, perCategory);
  // 주간 상한이 걸린 카테고리(예: 대출·신용관리 주 2건)는 최근 7일 신규 토픽 수를 빼서 남은 몫만 추천한다.
  const weeklyCounts = recentTopicCountsByCategory(7);
  const cappedOut: string[] = [];
  for (const cat of requestedCategories) {
    const cap = categoryWeeklyCap(cat);
    if (cap == null) continue;
    const remaining = Math.max(0, cap - (weeklyCounts[cat] ?? 0));
    allocation[cat] = Math.min(allocation[cat] ?? 0, remaining);
    if (allocation[cat] === 0) cappedOut.push(cat);
  }
  // 배분이 0인 카테고리는 LLM에게 아예 요청하지 않는다(후보를 만들어도 버려질 몫).
  const targetCategories = requestedCategories.filter((cat) => (allocation[cat] ?? 0) > 0);
  // 전 카테고리가 주간 상한에 걸려 뽑을 게 없으면 LLM 호출 없이 종료한다.
  if (targetCategories.length === 0) {
    return NextResponse.json({
      added: 0,
      ids: [],
      allocation,
      skipped: `주간 발행 상한에 걸려 추천을 건너뜀: ${cappedOut.join(", ")}`,
    });
  }
  // 후보 생성량은 카테고리마다 그 카테고리의 최종 배분 기준이다(호출도 카테고리마다 따로 한다).
  const generationByCategory: Record<string, number> = {};
  for (const cat of targetCategories) generationByCategory[cat] = calculateGenerationTarget(allocation[cat] ?? 0);

  // 1. 컨텍스트 수집
  const warnings: string[] = [];
  const existing = collectExistingTopics(warnings);
  const trends = await getTrends(false).catch(() => null);
  if (!trends) warnings.push("트렌드 자료를 확인하지 못했습니다. 확인된 다른 신호만 사용합니다.");
  else if (trends.errors.length) warnings.push(`일부 소재 발견 신호 확인 불가: ${[...new Set(trends.errors.map((item) => item.source))].join(", ")}`);
  let unavailableAutocomplete = 0;

  // 커버리지 로테이션 — 최근 안 다룬 소재 분류를 카테고리별로 뽑아
  // ① 프롬프트 "우선 분류" 지시 ② 자동완성 탐험 시드에 쓴다.
  const priorityGroupsByCategory: Record<string, string[]> = {};
  for (const cat of targetCategories) {
    priorityGroupsByCategory[cat] = underexploredGroups(cat, 3).map((g) => g.label);
  }

  // 이번 달 — 금융 일정 캘린더(finance-calendar.ts)를 고르는 기준.
  // 요청 시점에 한 번만 읽어 프롬프트와 시드가 같은 달을 보게 한다.
  const month = new Date().getMonth() + 1;

  // 자동완성 롱테일 풀 — 카테고리별로 "실데이터 인기검색어 + 기존 키워드"를 시드로 확장.
  // 탐험 시드(덜 다룬 분류의 새 소재)를 섞어 기존 글 주변만 맴도는 피드백 루프를 깬다.
  const longtailByCategory: Record<string, string[]> = {};
  await Promise.all(
    targetCategories.map(async (cat) => {
      const seeds = [
        ...buildAutocompleteSeeds(cat, trends, existing),
        ...explorationSeeds(cat, 6),
        // 일정 시드는 트렌드 소스가 구조적으로 못 보는 선행 소재다(연말정산을 11월에).
        ...financeCalendarSeeds(cat, month),
      ];
      const expanded = seeds.length ? await expandSeedsWithDiagnostics(seeds, 8) : { keywords: [], unavailableSeeds: [] };
      unavailableAutocomplete += expanded.unavailableSeeds.length;
      // 다양성: 매번 다른 조합이 나오도록 랜덤 샘플.
      longtailByCategory[cat] = sampleRandom(expanded.keywords, 30);
    })
  );
  if (unavailableAutocomplete) warnings.push(`자동완성 시드 ${unavailableAutocomplete}개를 확인하지 못했습니다.`);

  // 전략 신호는 외부 트렌드만이다. 예전에는 내 블로그 성과(공감·댓글이 붙은 키워드, Creator
  // Advisor 유입검색어)도 섞었는데 2026-09-06에 성과 수집을 걷어냈다 — 한 달 돌린 결과가
  // 댓글 1~2개 수준이라 추천을 바꿀 신호가 아니었고, 그걸 모으느라 매일 아침 로그인 세션으로
  // 발행 글 전부를 열어 보는 접촉만 남았다.
  const strategySignals: TrendItem[] = trends?.items ?? [];

  // 2. LLM 호출 — 카테고리마다 따로 부른다.
  //
  // 예전에는 전 카테고리(12개 × 9개 후보 + 브리프)를 한 응답으로 받았다. 응답이 max_tokens에서
  // 잘리면 파서는 완성된 앞쪽 <topic>만 남기고, stop_reason을 보지 않았으므로 **뒤쪽 카테고리가
  // 경고 없이 통째로 빠졌다**(2026-09-25 두 번 연속 앞의 3~4개 카테고리만 저장됐다).
  // 카테고리별 호출이면 한 응답이 짧아 잘리지 않고, 잘리거나 실패해도 그 카테고리 이름이 경고로 남는다.
  try {
    const generated = await mapWithLimit(targetCategories, intSetting("suggest_concurrency"), (cat) =>
      generateCategorySuggestions(cat, buildPrompt({
        category: cat,
        perCategory: generationByCategory[cat],
        finalPerCategory: allocation,
        existing,
        trends,
        longtailByCategory,
        priorityGroupsByCategory,
        month,
      })));
    const failures = generated.filter((result) => result.error !== undefined);
    if (failures.length === generated.length) throw new Error(failures[0].error);

    const suggestions: Suggestion[] = [];
    const rejected: { title: string; against: string; reason: string }[] = [];
    let unreadable = 0;
    for (const result of generated) {
      if (result.error !== undefined) {
        warnings.push(`${result.category}: 후보 생성에 실패해 이 카테고리는 이번 추천에서 빠졌습니다(${result.error}).`);
        continue;
      }
      if (result.truncated) {
        warnings.push(`${result.category}: 응답이 길이 상한에서 잘려 완성된 후보 ${result.suggestions.length}개만 사용했습니다.`);
      }
      if (!result.suggestions.length && !result.truncated) {
        warnings.push(`${result.category}: 읽을 수 있는 후보를 받지 못했습니다.`);
      }
      suggestions.push(...result.suggestions);
      rejected.push(...result.rejected);
      unreadable += result.unreadable;
    }

    // 근접 중복 하드 차단 — 사실상 같은 제목/키워드의 재발행이 유사문서 필터를 부른다.
    // 기존 전체 토픽 + 이번 배치 내 상호 중복을 모두 검사한다.
    const dedupePool: DedupeCandidate[] = [...existing];
    const deduped: Suggestion[] = [];
    for (const s of suggestions) {
      const titleIssues = contentProhibitionIssues(s.title, null);
      if (titleIssues.length) {
        rejected.push({ title: s.title, against: "(제목)", reason: titleIssues.join(" / ") });
        continue;
      }
      const match = findNearDuplicate({ title: s.title, keyword: s.keyword, brief: s.brief }, dedupePool);
      if (match) {
        rejected.push({ title: s.title, against: match.existingTitle, reason: match.reason });
        continue;
      }
      deduped.push(s);
      dedupePool.push({ title: s.title, keyword: s.keyword, brief: s.brief });
    }

    // 검색량이 실제로 확인된 경우에만 기존 하한을 적용한다. 제목 표본 겹침은 순위 참고일 뿐
    // 새로운 답변의 가치를 판단할 수 없으므로 경쟁 점수만으로 좋은 질문을 탈락시키지 않는다.
    const competitionBySuggestion = new Map<Suggestion, Awaited<ReturnType<typeof fetchBlogCompetition>>>();
    const volumes = await fetchKeywordVolumeEvidence(deduped.map((s) => s.keyword));
    await Promise.all(
      deduped.map(async (s) => {
        const query = s.keyword || s.title;
        const competition = await fetchBlogCompetition(query, s.title, s.keyword || null);
        competitionBySuggestion.set(s, competition);
      })
    );
    const gated: Suggestion[] = [];
    for (const s of deduped) {
      const volume = volumes.get(normalizeAdKeyword(s.keyword || s.title));
      if (volume?.status === "measured" && volume.monthlyTotal !== null && volume.monthlyTotal < 10) {
        rejected.push({ title: s.title, against: "(검색량)", reason: `일치 키워드 월간 집계 ${volume.monthlyTotal}회: 현재 추천 하한 미만` });
        continue;
      }
      gated.push(s);
    }
    const unknownVolumes = [...volumes.values()].filter((item) => ["unavailable", "not_returned", "legacy"].includes(item.status)).length;
    const unknownTitles = [...competitionBySuggestion.values()].filter((item) => item?.status !== "assessed").length;
    if (unknownVolumes) warnings.push(`후보 ${unknownVolumes}개의 일치 키워드 검색량이 미확인입니다. 수요가 없다는 뜻은 아닙니다.`);
    if (unknownTitles) warnings.push(`후보 ${unknownTitles}개의 검색 제목 표본이 부족하거나 확인되지 않았습니다.`);
    if (unreadable) warnings.push(`독자 질문·답변 범위를 읽을 수 없는 후보 ${unreadable}개를 제외했습니다.`);
    if (!gated.length) return NextResponse.json({ added: 0, ids: [], warnings, dedupeRejected: rejected,
      skipped: "질문 계획·중복·집계 조건을 통과한 후보가 없습니다. 자동 재시도하지 않습니다." });

    const preliminary = gated.map((s) => enrichSuggestion(
      s,
      targetCategories,
      strategySignals,
      longtailByCategory,
      existing,
      competitionBySuggestion.get(s)
    ));
    const baselinePicked = selectTopicPortfolio(preliminary, allocation);
    const conn = db();
    const dailyPublishCount = intSetting("daily_publish_count");
    let picked = baselinePicked;
    let diversitySelection: ReturnType<typeof selectDiverseTopicPortfolio<EnrichedSuggestion>> | null = null;
    let recentProfile: RecentDiversityProfile | null = null;
    const blueprintBySuggestion = new Map<Suggestion, ReturnType<typeof buildTopicBlueprint>>();
    let recentArchetypes: string[] = [];
    try {
      recentArchetypes = loadRecentArchetypes(conn);
      recentProfile = loadRecentDiversityProfile(conn, dailyPublishCount);
      const diversityCandidates = preliminary.map((item, originalIndex) => {
        let blueprint: ReturnType<typeof buildTopicBlueprint> | null = null;
        try {
          blueprint = buildTopicBlueprint({
            title: item.suggestion.title,
            keyword: item.suggestion.keyword || null,
            category: item.category,
            intent: item.strategyResult.intent,
            cluster: item.strategyResult.cluster,
            rationale: item.suggestion.rationale,
            recentArchetypes,
          });
          blueprintBySuggestion.set(item.suggestion, blueprint);
        } catch {
          // Blueprint가 없는 후보도 기존 점수 기준으로 selector fallback에 참여한다.
        }
        return {
          item,
          category: item.category,
          strategy: item.strategy,
          baselineScore: item.score,
          blueprint: blueprint ? blueprintToDiversitySnapshot(item.category, blueprint) : null,
          originalIndex,
        };
      });
      diversitySelection = selectDiverseTopicPortfolio(diversityCandidates, allocation, recentProfile);
      if (diversitySelection.selected.length > 0) picked = diversitySelection.selected;
    } catch {
      picked = baselinePicked;
      diversitySelection = null;
    }

    // 폴백도 같은 전체 상한을 지난다. 탐색 중 탈락한 후보를 저장했다가 지우지 않는다.
    picked = limitTopicPortfolio(picked, totalLimit, weeklyCounts);
    const acceptedBaseline = limitTopicPortfolio(baselinePicked, totalLimit, weeklyCounts);

    const enriched = picked.map(({ suggestion: s }) => enrichSuggestion(
      s,
      targetCategories,
      strategySignals,
      longtailByCategory,
      existing,
      competitionBySuggestion.get(s)
    ));

    const blueprints = enriched.map((item) => {
      const existingBlueprint = blueprintBySuggestion.get(item.suggestion);
      if (existingBlueprint) return existingBlueprint;
      try {
        return buildTopicBlueprint({
          title: item.suggestion.title,
          keyword: item.suggestion.keyword || null,
          category: item.category,
          intent: item.strategyResult.intent,
          cluster: item.strategyResult.cluster,
          rationale: item.suggestion.rationale,
          recentArchetypes,
        });
      } catch {
        return null;
      }
    });
    const validBlueprints = blueprints.filter((blueprint) => blueprint !== null);
    // 전체 배치에서 제외된 후보가 통계·감점에 남지 않도록 실제 채택 순서로 다시 계산한다.
    const acceptedCandidates = picked.map((item, originalIndex) => ({
      item,
      category: item.category,
      strategy: item.strategy,
      baselineScore: item.score,
      blueprint: blueprints[originalIndex] ? blueprintToDiversitySnapshot(item.category, blueprints[originalIndex]) : null,
      originalIndex,
    }));
    const acceptedDiagnostics = diversitySelection && recentProfile
      ? acceptedCandidates.map((candidate, index) => {
          const diversity = scoreCandidateDiversity(candidate, recentProfile!, acceptedCandidates.slice(0, index));
          return {
            title: candidate.item.suggestion.title,
            baseline: candidate.baselineScore,
            adjustment: diversity.adjustment,
            adjusted: candidate.baselineScore + diversity.adjustment,
            reasons: diversity.reasons,
          };
        })
      : [];
    const discoverySignals: TopicSignalInput[] = [
      ...(trends?.items ?? []).map((item) => ({
        text: item.text,
        source: `trend:${item.source}`,
        meta: item.meta,
      })),
      ...Object.entries(longtailByCategory).flatMap(([cat, keywords]) => keywords.map((text) => ({
        text,
        source: "autocomplete",
        category: cat,
      }))),
      ...enriched.map((item) => ({
        text: item.suggestion.keyword || item.suggestion.title,
        source: "suggestion",
        category: item.category,
        meta: { title: item.suggestion.title },
      })),
    ];
    const discoveredEntities = discoverEntities(discoverySignals);

    // 3. DB에 추가 (queued 상태)
    const insertedIds: number[] = [];
    let shadowEntityErrors = 0;
    let shadowBlueprintErrors = 0;
    let blueprintsStored = 0;
    const tx = conn.transaction(() => {
      for (const candidate of discoveredEntities) {
        try {
          upsertContentEntity(conn, candidate);
        } catch {
          shadowEntityErrors++;
        }
      }

      const lastSort = conn
        .prepare("SELECT COALESCE(MAX(sort_order), 0) AS s FROM topics")
        .get() as { s: number };
      let sort = lastSort.s + 1;

      for (const [index, { suggestion: s, category: cat, strategyResult }] of enriched.entries()) {
        const volume = volumes.get(normalizeAdKeyword(s.keyword));
        const blogTitles = competitionBySuggestion.get(s);
        if (!volume || !blogTitles) throw new Error("추천 후보의 검색 신호 상태가 누락되었습니다.");
        const { discoveries, autocompleteHit } = matchedTopicSignals({ title: s.title, keyword: s.keyword,
          trends: strategySignals, longtails: longtailByCategory[cat] ?? [] });
        const context: RecommendationContext = {
          version: 1, createdAt: new Date().toISOString(),
          topic: { title: s.title, keyword: s.keyword, category: cat }, brief: s.brief, volume, blogTitles,
          sources: [
            ...discoveries.map((signal) => ({ source: signal.source ?? "unknown", text: signal.text, ...(signal.meta ? { detail: signal.meta } : {}) })),
            ...(autocompleteHit ? [{ source: "autocomplete", text: autocompleteHit }] : []),
          ],
        };
        const topicId = insertTopicRecommendation(conn, { suggestion: s, category: cat, strategyResult, context }, sort++);
        insertedIds.push(topicId);
        const blueprint = blueprints[index];
        if (blueprint) {
          try {
            insertTopicBlueprint(conn, topicId, blueprint);
            blueprintsStored++;
          } catch {
            shadowBlueprintErrors++;
          }
        }
      }
    });
    tx();

    return NextResponse.json({
      added: insertedIds.length,
      ids: insertedIds,
      warnings,
      dedupeRejected: rejected,
      portfolio: summarizePortfolio(enriched),
      sources: {
        trends_count: trends?.items.length ?? 0,
        trend_errors: trends?.errors ?? [],
      },
      shadow: {
        schemaVersion: 1,
        candidatePoolTarget: candidatePoolTarget(dailyPublishCount),
        currentGenerationTarget: Object.values(generationByCategory).reduce((sum, value) => sum + value, 0),
        discoveredEntities: discoveredEntities.length,
        blueprintsStored,
        entityStoreErrors: shadowEntityErrors,
        blueprintStoreErrors: shadowBlueprintErrors,
        diversity: summarizeBlueprintDiversity(validBlueprints),
        selection: diversitySelection ? {
          applied: true,
          changedFromBaseline: picked.filter((item, index) => item !== acceptedBaseline[index]).length,
          summary: summarizeDiversityDistribution(acceptedCandidates),
          diagnostics: acceptedDiagnostics,
        } : { applied: false, changedFromBaseline: 0 },
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

interface EnrichedSuggestion {
  suggestion: Suggestion;
  category: string;
  strategy: TopicStrategyResult["strategy"];
  strategyResult: TopicStrategyResult;
  score: number;
}

export function validCategory(category: string, targetCategories: string[]): string {
  if (!targetCategories.includes(category)) throw new Error("요청한 카테고리에 속하지 않는 후보입니다.");
  return category;
}

function enrichSuggestion(
  suggestion: Suggestion,
  targetCategories: string[],
  trends: TrendItem[],
  longtailByCategory: Record<string, string[]>,
  existing: { title: string; category: string; keyword: string | null }[],
  competition?: Awaited<ReturnType<typeof fetchBlogCompetition>>
): EnrichedSuggestion {
  const category = validCategory(suggestion.category, targetCategories);
  const strategyResult = scoreTopicSuggestion({
    title: suggestion.title,
    keyword: suggestion.keyword || null,
    category,
    rationale: suggestion.rationale,
    trends,
    longtails: longtailByCategory[category] ?? [],
    existing,
    competition,
  });
  return { suggestion, category, strategy: strategyResult.strategy, strategyResult, score: strategyResult.score };
}

interface CategoryGeneration {
  category: string;
  suggestions: Suggestion[];
  rejected: { title: string; against: string; reason: string }[];
  unreadable: number;
  truncated: boolean;
  error?: string;
}

// 한 카테고리의 실패는 그 카테고리만 뺀다. 다른 카테고리 후보까지 버리면 한 번의 요청 오류로
// 추천 전체가 0건이 되고, 빠진 카테고리는 호출부가 이름을 붙여 경고로 남긴다.
async function generateCategorySuggestions(category: string, userPrompt: string): Promise<CategoryGeneration> {
  try {
    const message = await anthropic().messages.stream({
      model: DRAFT_MODEL_ID,
      // Opus 5.x는 thinking이 기본 on이고 max_tokens는 thinking+응답 합계 상한이다.
      max_tokens: 32000,
      output_config: DRAFT_OUTPUT_CONFIG,
      system: SUGGESTION_SYSTEM,
      messages: [{ role: "user", content: userPrompt }],
    }).finalMessage();
    const text = message.content.find((b) => b.type === "text");
    if (!text || text.type !== "text") throw new Error("응답 텍스트 없음");
    const parsed = parseTopicSuggestions(text.text);
    const rejected = parsed.rejected.map((item) => ({ ...item, against: "(추천 계획)" }));
    const suggestions: Suggestion[] = [];
    for (const s of parsed.suggestions) {
      if (s.category !== category) {
        rejected.push({ title: s.title, against: "(카테고리)", reason: "요청한 카테고리에 속하지 않는 후보입니다." });
        continue;
      }
      suggestions.push(s);
    }
    return { category, suggestions, rejected, unreadable: parsed.rejected.length, truncated: message.stop_reason === "max_tokens" };
  } catch (err) {
    return { category, suggestions: [], rejected: [], unreadable: 0, truncated: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// 결과는 입력 순서로 돌려준다. 완료 순서로 모으면 중복 검사에서 어느 후보가 남는지가 실행마다 달라진다.
async function mapWithLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function summarizePortfolio(items: EnrichedSuggestion[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[item.strategy] = (out[item.strategy] ?? 0) + 1;
  return out;
}

// 최근 N일 안에 만들어진 토픽 수를 카테고리별로 집계 — 주간 발행 상한(categoryWeeklyCap) 계산용.
function recentTopicCountsByCategory(days: number): Record<string, number> {
  const rows = db()
    .prepare(
      `SELECT category, COUNT(*) AS count FROM topics
       WHERE created_at >= ${SQL_SINCE}
       GROUP BY category`
    )
    .all(`-${Math.max(1, Math.floor(days))} days`) as { category: string; count: number }[];
  const out: Record<string, number> = {};
  for (const row of rows) out[row.category] = row.count;
  return out;
}

function collectExistingTopics(warnings: string[]): ExistingSuggestion[] {
  const rows = db()
    .prepare(
      `SELECT t.id, t.title, t.category, t.keyword, t.status, t.recommendation_context,
         (t.status = 'published' OR EXISTS (SELECT 1 FROM publish_schedules ps JOIN drafts d ON d.id=ps.draft_id
           WHERE d.topic_id=t.id AND ps.status='submitted' AND ps.scheduled_at <= ${SQL_NOW})) AS published
       FROM topics t
       ORDER BY t.id DESC`
    )
    .all() as { id: number; title: string; category: string; keyword: string | null; status: string; recommendation_context: string | null; published: number }[];
  return rows.map((row) => {
    let brief = null;
    try { brief = parseRecommendationContext(row.recommendation_context)?.brief ?? null; }
    catch { warnings.push(`기존 주제 #${row.id}의 질문 계획을 읽지 못해 제목·키워드로 보수적으로 중복 확인합니다.`); }
    return { ...row, published: Boolean(row.published), brief };
  });
}

const SUGGESTION_SYSTEM = `당신은 한국어 경제·금융 블로그 "${BLOG_NAME}"의 편집자입니다.
독자는 예금·대출·세금·투자·주거의 구체적인 문제로 검색한 일반 개인입니다.

## 추천 순서
독자의 상황과 질문을 먼저 정하고, 답할 범위를 정한 뒤 제목을 씁니다.
키워드가 겹친다는 이유만으로 관련 없는 사건을 붙이지 않습니다. 입주 전 점검 질문을 보험사의 활동 실적으로 바꾸는 식의 추천은 제외합니다.
search는 조건·비교·계산·절차처럼 검색자의 문제를 해결하는 글입니다. 관련 뉴스가 없어도 됩니다.
news는 실제 변화가 독자의 생활·금융 판단에 주는 영향을 설명하는 글입니다. 근거 없는 발표·통계·시행일을 만들어 붙이지 않습니다.
answerScope에는 독자가 읽고 알게 될 내용을, exclude에는 옆길로 새지 않을 범위를 적습니다.
evidenceNeeded에는 금리·한도·세율·시행일처럼 글에서 기준 시점을 밝히거나 단정을 피해야 할 값을 짧게 적습니다(없으면 빈 배열). 기관 이름이나 문서 제목을 채울 의무는 없습니다. 편집 계획은 사실검증 완료가 아닙니다.

## 신호 해석
뉴스는 소재 발견 단서이지 검색량이 아닙니다. 자동완성은 반환된 연관 검색어이지 인기 순위가 아닙니다.
데이터랩은 묶음의 상대 추이, 검색광고는 일치 키워드의 월간 집계입니다. 광고 경쟁과 블로그 경쟁은 다릅니다.
자료가 없거나 미확인이라고 명시된 신호를 인기·확정·급상승으로 꾸미지 않습니다. 캘린더는 관심 시기의 힌트이지 해당 연도 시행일의 근거가 아닙니다.

## 중복과 후속
날짜·대상 독자·문체·서술 각도만 바꾼 같은 답변은 새 글이 아닙니다.
같은 키워드라도 질문과 답할 내용이 실제로 다를 때만 별도 후보로 제안합니다.
같은 질문의 답이 바뀌었다면 기존 발행 주제 ID와 달라진 답을 followUp에 적습니다. 이런 후보는 자동 신규 저장이 아니라 갱신 검토로 안내됩니다.

## 금융 안전
개별 종목 매수·매도 권유, 목표가·수익률 예측, 원금·수익·승인 보장, 대출 알선은 금지합니다.
검색 친화적인 제목을 쓰되, 내용에 없는 변화나 결과를 약속하지 않습니다. 총정리·관건 같은 꼬리를 기계적으로 붙이지 않습니다.
난이도는 제도·계산의 복잡도에 따라 입문 1, 중급 2, 심화 3으로 표시합니다.

## 출력
아래는 형식 예시입니다. 예시 소재·카테고리를 복사하지 말고 제공된 카테고리 전체 이름을 정확히 사용합니다.
${EDITORIAL_BRIEF_OUTPUT}`;

interface PromptInput {
  category: string;
  perCategory: number;
  // 카테고리별 선별 상한. 최종 전체 상한은 별도로 적용한다.
  finalPerCategory: Record<string, number>;
  existing: ExistingSuggestion[];
  trends: { items: TrendItem[] } | null;
  longtailByCategory: Record<string, string[]>;
  priorityGroupsByCategory: Record<string, string[]>;
  /** 이번 달(1~12). 금융 일정 캘린더를 고르는 기준. */
  month: number;
}

// 대분류별 트렌드 소스 우선순위.
//
// **완전 일치(`cat === "…"`) 비교를 쓰지 않는다.** 이전 구현은 `cat === "생활건강::몸 건강정보"`
// 형태였는데, 카테고리 문자열을 한 글자만 손대면 조용히 else 분기로 빠져 엉뚱한 신호를 받았다.
// 하위 카테고리가 12개고 대분류만 4개이므로 대분류 접두 일치로 본다 — 하위 이름이 바뀌어도 안전하다.
//
// 소스 배정 근거:
//   - 경제이슈·주식: 이벤트 구동 소재라 최신성(naver-news)이 1순위. datalab-trend는 주 단위
//     집계라 어제 있었던 금리 결정을 구조적으로 못 본다.
//   - 부동산: 지역·상품명 검색이 많아 실검색량(searchad)이 순위 신호보다 정확하다.
//   - 금융·재테크: 상시 소재(파킹통장·연말정산)라 뉴스보다 검색량·검색추이가 유효하다.
const CATEGORY_TREND_SOURCES: { prefix: string; sources: TrendItem["source"][] }[] = [
  { prefix: "경제이슈::", sources: ["naver-news", "datalab-trend", "google"] },
  { prefix: "주식·투자::", sources: ["naver-news", "datalab-trend", "searchad"] },
  { prefix: "부동산::", sources: ["naver-news", "searchad", "google"] },
  { prefix: "금융·재테크::", sources: ["searchad", "datalab-trend", "google"] },
];

// 매핑에 없는 카테고리(오타·신규 추가 직후)도 신호를 아예 잃지 않게 하는 폴백.
// 조용히 빈 배열을 주면 그 카테고리만 트렌드 없이 추천돼 원인을 찾기 어렵다.
const FALLBACK_TREND_SOURCES: TrendItem["source"][] = ["naver-news", "datalab-trend", "google"];

export function trendSourcesForCategory(cat: string): TrendItem["source"][] {
  return CATEGORY_TREND_SOURCES.find((entry) => cat.startsWith(entry.prefix))?.sources ?? FALLBACK_TREND_SOURCES;
}

function trendLinesForCategory(cat: string, trends: PromptInput["trends"]): string[] {
  if (!trends) return [];
  const groups = trendSourcesForCategory(cat).map((source) => trends.items.filter((item) => item.source === source));
  const selected: TrendItem[] = [];
  // 앞에 합쳐진 뉴스가 모든 자리를 차지하지 않게 소스별로 번갈아 넣는다.
  for (let round = 0; round < 20 && selected.length < 20; round++) {
    for (const group of groups) {
      if (group[round]) selected.push(group[round]);
      if (selected.length === 20) break;
    }
  }
  return selected.map((t) => `- [${t.source}] ${t.text}${t.meta ? ` (${t.meta})` : ""}`);
}

function buildPrompt(input: PromptInput): string {
  const lines: string[] = [];
  const cat = input.category;

  lines.push(`## 목표`);
  lines.push(
    `"${cat}" 카테고리에 신규 후보를 **${input.perCategory}개** 넉넉히 추천하세요. 최종 저장은 ${input.finalPerCategory[cat] ?? 0}개만 선별됩니다.`
  );

  lines.push("", "## 추천 포트폴리오 비율");
  lines.push("모든 후보가 실시간 이슈만 되지 않도록 아래 유형을 섞습니다.");
  for (const item of TOPIC_STRATEGY_PORTFOLIO) {
    lines.push(`- ${item.label}: 약 ${Math.round(item.weight * 100)}%`);
  }
  lines.push("- 유형 비율보다 독자 질문과 답변의 차이가 우선입니다. 같은 답에 다른 각도만 붙이지 않습니다.");

  // 소재 분류 + 강조 축 + 실데이터 인기검색어 + 자동완성 롱테일 + 가이드
  const theme = categoryTheme(cat);
  lines.push("", "---", `## 카테고리: ${cat}`);
  if (theme) {
    lines.push(`**소재 분류(이 안에서 구체 소재를 떠올릴 것):** ${theme.themes.map((g) => g.label).join(" / ")}`);
    lines.push(`**강조 축:** ${theme.axes}`);
    lines.push(`**제목 형태 예시(축을 골고루 돌릴 것):** ${theme.titleHint}`);
  }
  const priorityGroups = input.priorityGroupsByCategory[cat] ?? [];
  if (priorityGroups.length) {
    lines.push(
      `**덜 다룬 분류(참고용, 독자 질문과 자료 확인 가능성이 우선):** ${priorityGroups.join(" / ")}`
    );
  }
  const guide = categoryGuide(cat);
  if (guide) lines.push("", guide);

  const trendLines = trendLinesForCategory(cat, input.trends);
  if (trendLines.length) {
    lines.push("", "**출처별 소재 발견 단서(검색 수요·사실 확인과 구분):**");
    lines.push(...trendLines);
  }
  // 일정 기반 선행 소재. 트렌드 소스는 전부 "이미 일어난 일"을 보므로 이건 관측이 아니라
  // 상수 테이블에서 온다. 각 줄에 시점·조건 주의를 함께 실어 보낸다 — 일정만 주면
  // "12월 15일까지 납부하세요" 같은 단정이 그대로 본문에 들어간다.
  const calendarLines = financeCalendarPromptLines(cat, input.month);
  if (calendarLines.length) {
    lines.push("", `**이번 달(${input.month}월) 전후 일정 소재(관심 시기 가설, 시행일 미검증):**`);
    lines.push(...calendarLines);
  }
  const longtail = input.longtailByCategory[cat] ?? [];
  if (longtail.length) {
    lines.push("", "**실제 검색 자동완성 키워드(주제 힌트로 활용):**");
    lines.push(longtail.map((k) => `${k}`).join(", "));
  }

  lines.push("", "---", "## 기존 글과 질문 (같은 답의 반복은 제외)");
  if (input.existing.length === 0) {
    lines.push("(아직 없음 — 자유롭게)");
  } else {
    for (const t of input.existing.slice(0, 60)) {
      lines.push(`- 주제 #${t.id} [${t.category}] ${t.title}${t.published ? " (발행됨)" : ""}`);
      if (t.brief) lines.push(`  질문: ${t.brief.question} / 답할 범위: ${t.brief.answerScope.join("; ")}`);
    }
  }

  lines.push("", "---", "위 자료를 종합해, 소재가 골고루 다양하도록 시스템 프롬프트의 출력 형식 그대로 추천하세요.");
  return lines.join("\n");
}

// 자동완성 시드 만들기 — 카테고리별 실데이터 인기검색어 + 최근 글 키워드 + 테마 힌트 단어.
function buildAutocompleteSeeds(
  cat: string,
  trends: { items: TrendItem[] } | null,
  existing: { category: string; keyword: string | null; title: string }[]
): string[] {
  const seeds = new Set<string>();

  // 1) 카테고리에 맞는 실데이터 인기검색어를 시드로 (매핑은 trendSourcesForCategory 한 곳)
  if (trends) {
    for (const t of filterTrends(trends as never, trendSourcesForCategory(cat))) seeds.add(t.text);
  }

  // 2) 같은 카테고리 최근 글 키워드도 시드(자동완성으로 다른 각도 발굴)
  for (const e of existing) {
    if (e.category === cat && e.keyword) seeds.add(e.keyword);
  }

  // 시드가 너무 많으면 랜덤 12개로 (자동완성 호출 수 제한)
  return sampleRandom([...seeds], 12);
}
