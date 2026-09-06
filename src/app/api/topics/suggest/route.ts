import { NextResponse } from "next/server";
import { BLOG_NAME } from "@/lib/brand";
import { db } from "@/lib/db";
import { intSetting } from "@/lib/settings";
import {
  anthropic,
  DRAFT_MODEL_ID,
  SUGGEST_CATEGORIES,
  allocateCategoryCounts,
  categoryGuide,
  categoryTheme,
  categoryWeeklyCap,
} from "@/lib/anthropic";
import { getTrends, filterTrends, type TrendItem } from "@/lib/trends";
import { expandSeeds, sampleRandom } from "@/lib/naver-autocomplete";
import { getMetricsSummary } from "@/lib/post-metrics";
import { getLatestCreatorAdvisorSnapshot, getRecentCreatorAdvisorTrendKeywords } from "@/lib/creator-advisor";
import { CREATOR_ADVISOR_CATEGORY } from "@/lib/creator-advisor-category";
import { financeCalendarPromptLines, financeCalendarSeeds } from "@/lib/finance-calendar";
import { findReplacementChars } from "@/lib/markdown";
import { backfillPostUrls } from "@/lib/post-url-backfill";
import { runningPublishJob } from "@/lib/publish-job";
import { runningNeighborJob } from "@/lib/neighbor-job";
import {
  TOPIC_STRATEGY_PORTFOLIO,
  scoreTopicSuggestion,
  selectTopicPortfolio,
  type TopicStrategyResult,
} from "@/lib/topic-strategy";
import { fetchBlogCompetition } from "@/lib/naver-blog-competition";
import { explorationSeeds, underexploredGroups } from "@/lib/theme-coverage";
import { findNearDuplicate } from "@/lib/topic-dedupe";
import { fetchKeywordVolumes, normalizeAdKeyword } from "@/lib/naver-searchad";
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
} from "@/lib/topic-diversity";
import { loadRecentDiversityProfile } from "@/lib/topic-diversity-store";
import { SQL_SINCE } from "@/lib/kst";

// 데이터랩(Playwright) + 자동완성 + LLM이라 넉넉히.
export const maxDuration = 180;

interface SuggestRequest {
  // 비우면 전체 새로고침. 있으면 해당 카테고리만 추천.
  category?: string;
  // 추천 개수 (기본: 카테고리당 5개, 전체 시 카테고리당 3개)
  count?: number;
}

interface Suggestion {
  title: string;
  keyword: string;
  category: string;
  difficulty: 1 | 2 | 3;
  rationale?: string;
}

export async function POST(req: Request) {
  const { category, count }: SuggestRequest = await req.json().catch(() => ({}));
  if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 10)) {
    return NextResponse.json({ error: "count는 1~10 사이 정수여야 합니다." }, { status: 400 });
  }

  // 자동 추천 대상은 SUGGEST_CATEGORIES. 단일 요청이면 그 카테고리만.
  const requestedCategories = category ? [category] : [...SUGGEST_CATEGORIES];
  const perCategory = count ?? (category ? 5 : 3);
  // 성과 기반 차등 배분 — 균등 배분은 저성과 카테고리에 발행 자원을 계속 쏟는 구조였다.
  // 가중치는 CATEGORY_SUGGEST_WEIGHTS(최근 45일 평균 조회수 실측 기반).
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
  // 후보 생성량은 최종 배분 중 가장 큰 카테고리 기준(한 번의 LLM 호출로 전 카테고리를 함께 만든다).
  // 경쟁도·검색량 게이트 도입 후 탈락률이 높아져 3배수로 생성한다 (게이트 전엔 1.8배수).
  const maxAllocation = Math.max(...targetCategories.map((cat) => allocation[cat] ?? 0));
  const generationPerCategory = calculateGenerationTarget(maxAllocation);

  // 예약 발행 글의 URL을 채운다(관련글 후보 확보). 발행/이웃 자동화 중이면 세션 충돌을 피해 건너뛴다.
  // 대상이 0개면 backfill 내부에서 브라우저를 안 띄우므로 비용이 없다.
  if (!runningPublishJob() && !runningNeighborJob()) {
    await backfillPostUrls().catch(() => {});
  }

  // 1. 컨텍스트 수집
  const existing = collectExistingTopics();
  const trends = await getTrends(false).catch(() => null);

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
      const expanded = seeds.length ? await expandSeeds(seeds, 8) : [];
      // 다양성: 매번 다른 조합이 나오도록 랜덤 샘플.
      longtailByCategory[cat] = sampleRandom(expanded, 30);
    })
  );

  // 성과 좋은 키워드 — 공감·댓글이 붙은 소재를 더 발굴하도록 프롬프트에 주입.
  const topKeywords = getMetricsSummary()
    .byKeyword.filter((k) => k.totalSympathy > 0 || k.totalComment > 0)
    .slice(0, 10)
    .map((k) => ({ keyword: k.keyword, posts: k.posts, avgSympathy: k.avgSympathy, avgComment: k.avgComment }));
  const creatorTopContents = (getLatestCreatorAdvisorSnapshot()?.topContents ?? []).slice(0, 5);
  const creatorInflowKeywords = getRecentCreatorAdvisorTrendKeywords(12);
  const strategySignals: TrendItem[] = [
    ...(trends?.items ?? []),
    ...creatorInflowKeywords.map((text) => ({ source: "creator-finance" as TrendItem["source"], text, meta: `Creator Advisor ${CREATOR_ADVISOR_CATEGORY} 유입검색어` })),
  ];

  // 2. LLM 호출
  try {
      const userPrompt = buildPrompt({
        targetCategories,
      perCategory: generationPerCategory,
      finalPerCategory: allocation,
        existing,
        trends,
        longtailByCategory,
        priorityGroupsByCategory,
        topKeywords,
        creatorTopContents,
        creatorInflowKeywords,
        month,
    });

    const stream = anthropic().messages.stream({
      model: DRAFT_MODEL_ID,
      // Opus 5는 thinking이 기본 on이고 max_tokens는 thinking+응답 합계 상한 →
      // 추천 목록이 잘리면 파싱 실패로 전량 폐기되므로 thinking 몫을 얹어둔다.
      max_tokens: 32000,
      system: SUGGESTION_SYSTEM,
      messages: [{ role: "user", content: userPrompt }],
    });
    const message = await stream.finalMessage();
    const text = message.content.find((b) => b.type === "text");
    if (!text || text.type !== "text") throw new Error("응답 텍스트 없음");

    const suggestions = parseSuggestions(text.text);
    if (suggestions.length === 0) {
      throw new Error(`추천 결과 파싱 실패. raw: ${text.text.slice(0, 300)}`);
    }

    // 근접 중복 하드 차단 — 사실상 같은 제목/키워드의 재발행이 유사문서 필터를 부른다.
    // 기존 전체 토픽 + 이번 배치 내 상호 중복을 모두 검사한다.
    const dedupePool: { title: string; keyword: string | null }[] = existing.map((t) => ({ title: t.title, keyword: t.keyword }));
    const deduped: Suggestion[] = [];
    const rejected: { title: string; against: string; reason: string }[] = [];
    for (const s of suggestions) {
      const match = findNearDuplicate({ title: s.title, keyword: s.keyword || null }, dedupePool);
      if (match) {
        rejected.push({ title: s.title, against: match.existingTitle, reason: match.reason });
        continue;
      }
      deduped.push(s);
      dedupePool.push({ title: s.title, keyword: s.keyword || null });
    }

    // 경쟁도+검색량 게이트 — 포트폴리오 선별 "이전"에 전 후보를 검사한다.
    // 과거에는 선별 후 조회라 기록용일 뿐이었다(저경쟁 선정 0건 실측, 2026-07 감사).
    //   탈락 A: 블로그탭 경쟁도 opportunityScore < 40 (트렌드 전략은 시의성이 무기라 예외)
    //   탈락 B: 월간 검색량 10 미만 (검색광고 API 설정 시에만 — 아무도 안 찾는 키워드)
    // fetch 실패(null)는 중립 취급해 통과시킨다 — 게이트가 데이터 장애로 전멸하는 것 방지.
    const competitionByTitle = new Map<string, Awaited<ReturnType<typeof fetchBlogCompetition>>>();
    const volumes = await fetchKeywordVolumes(deduped.map((s) => s.keyword || s.title));
    await Promise.all(
      deduped.map(async (s) => {
        const query = s.keyword || s.title;
        const competition = await fetchBlogCompetition(query, s.title, s.keyword || null);
        competitionByTitle.set(s.title, competition);
      })
    );
    const gated: Suggestion[] = [];
    for (const s of deduped) {
      const competition = competitionByTitle.get(s.title);
      const volume = volumes.get(normalizeAdKeyword(s.keyword || s.title));
      const isTrend = hasMatchedTrendSignal(s, targetCategories, strategySignals, longtailByCategory, topKeywords, existing);
      if (competition && competition.opportunityScore < 40 && !isTrend) {
        rejected.push({ title: s.title, against: "(경쟁도)", reason: `경쟁 과열 ${competition.opportunityScore}점: ${competition.summary}` });
        continue;
      }
      if (volume && volume.monthlyTotal < 10) {
        rejected.push({ title: s.title, against: "(검색량)", reason: `월간 검색량 ${volume.monthlyTotal}건 — 수요 없음` });
        continue;
      }
      gated.push(s);
    }

    const preliminary = gated.map((s) => enrichSuggestion(
      s,
      targetCategories,
      strategySignals,
      longtailByCategory,
      topKeywords,
      existing,
      competitionByTitle.get(s.title)
    ));
    const baselinePicked = selectTopicPortfolio(preliminary, allocation);
    const conn = db();
    const dailyPublishCount = intSetting("daily_publish_count");
    let picked = baselinePicked;
    let diversitySelection: ReturnType<typeof selectDiverseTopicPortfolio<EnrichedSuggestion>> | null = null;
    const blueprintBySuggestion = new Map<Suggestion, ReturnType<typeof buildTopicBlueprint>>();
    let recentArchetypes: string[] = [];
    try {
      recentArchetypes = loadRecentArchetypes(conn);
      const recentProfile = loadRecentDiversityProfile(conn, dailyPublishCount);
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

    const enriched = picked.map(({ suggestion: s }) => enrichSuggestion(
      s,
      targetCategories,
      strategySignals,
      longtailByCategory,
      topKeywords,
      existing,
      competitionByTitle.get(s.title)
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
      ...creatorInflowKeywords.map((text) => ({ text, source: "creator-finance" })),
      ...topKeywords.map((item) => ({ text: item.keyword, source: "performance", meta: item })),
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
        const r = conn
          .prepare(
            `INSERT INTO topics (
               title, keyword, category, difficulty, status, sort_order,
               topic_source, topic_intent, topic_cluster, topic_strategy,
               suggestion_score, suggestion_reason, competition_score, competition_summary
             )
             VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            s.title,
            s.keyword || null,
            cat,
            s.difficulty,
            sort++,
            strategyResult.source,
            strategyResult.intent,
            strategyResult.cluster,
            strategyResult.strategy,
            strategyResult.score,
            strategyResult.reason,
            competitionByTitle.get(s.title)?.opportunityScore ?? null,
            competitionByTitle.get(s.title)?.summary ?? null
          );
        const topicId = Number(r.lastInsertRowid);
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
      dedupeRejected: rejected,
      portfolio: summarizePortfolio(enriched),
      sources: {
        trends_count: trends?.items.length ?? 0,
        trend_errors: trends?.errors ?? [],
      },
      shadow: {
        schemaVersion: 1,
        candidatePoolTarget: candidatePoolTarget(dailyPublishCount),
        currentGenerationTarget: generationPerCategory * targetCategories.length,
        discoveredEntities: discoveredEntities.length,
        blueprintsStored,
        entityStoreErrors: shadowEntityErrors,
        blueprintStoreErrors: shadowBlueprintErrors,
        diversity: summarizeBlueprintDiversity(validBlueprints),
        selection: diversitySelection ? {
          applied: true,
          changedFromBaseline: diversitySelection.selected.filter((item, index) => item !== baselinePicked[index]).length,
          summary: diversitySelection.summary,
          diagnostics: diversitySelection.diagnostics.map((item) => ({
            title: item.item.suggestion.title,
            baseline: item.baseline,
            adjustment: item.adjustment,
            adjusted: item.adjusted,
            reasons: item.reasons,
          })),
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

function hasMatchedTrendSignal(
  suggestion: Suggestion,
  targetCategories: string[],
  trends: TrendItem[],
  longtailByCategory: Record<string, string[]>,
  topKeywords: { keyword: string; posts: number; avgSympathy: number; avgComment: number }[],
  existing: { title: string; category: string; keyword: string | null }[]
): boolean {
  const result = enrichSuggestion(
    suggestion,
    targetCategories,
    trends,
    longtailByCategory,
    topKeywords,
    existing
  ).strategyResult;
  return result.source
    .split(",")
    .some((source) => !["autocomplete", "performance", "llm"].includes(source));
}

interface EnrichedSuggestion {
  suggestion: Suggestion;
  category: string;
  strategy: TopicStrategyResult["strategy"];
  strategyResult: TopicStrategyResult;
  score: number;
}

export function validCategory(category: string, targetCategories: string[]): string {
  return targetCategories.includes(category) ? category : targetCategories[0];
}

function enrichSuggestion(
  suggestion: Suggestion,
  targetCategories: string[],
  trends: TrendItem[],
  longtailByCategory: Record<string, string[]>,
  topKeywords: { keyword: string; posts: number; avgSympathy: number; avgComment: number }[],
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
    topKeywords,
    existing,
    competition,
  });
  return { suggestion, category, strategy: strategyResult.strategy, strategyResult, score: strategyResult.score };
}

function summarizePortfolio(items: EnrichedSuggestion[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[item.strategy] = (out[item.strategy] ?? 0) + 1;
  return out;
}

// 최근 N일 안에 만들어진 토픽 수를 카테고리별로 집계 — 주간 발행 상한(categoryWeeklyCap) 계산용.
// archived는 취소된 후보라 상한 계산에서 제외한다.
function recentTopicCountsByCategory(days: number): Record<string, number> {
  const rows = db()
    .prepare(
      `SELECT category, COUNT(*) AS count FROM topics
       WHERE status != 'archived'
         AND created_at >= ${SQL_SINCE}
       GROUP BY category`
    )
    .all(`-${Math.max(1, Math.floor(days))} days`) as { category: string; count: number }[];
  const out: Record<string, number> = {};
  for (const row of rows) out[row.category] = row.count;
  return out;
}

// 기존 활성 토픽 — 중복 차단이 아니라 "최근 다룬 소재/각도" 컨텍스트로만 사용한다.
// 같은 소재라도 의도와 각도가 다르면 추천될 수 있어야 한다.
function collectExistingTopics(): { title: string; category: string; keyword: string | null }[] {
  return db()
    .prepare(
      `SELECT title, category, keyword FROM topics
       WHERE status IN ('queued','drafting','thumbnailing','review','review_done','scheduled','published')
       ORDER BY id DESC`
    )
    .all() as { title: string; category: string; keyword: string | null }[];
}

const SUGGESTION_SYSTEM = `당신은 한국어 경제·금융 블로그 "${BLOG_NAME}"의 콘텐츠 전략 담당자입니다.
독자는 **사회초년생~40대 직장인**으로 자산을 모으는 중입니다. 금리·예적금·청약·연말정산·ETF·대출을 검색해서 들어오고,
"내 경우엔 어떻게 되는지"를 빠르게 확인하고 싶어 합니다.

## 임무
제공되는 1) 카테고리별 소재 분류, 2) 실시간 인기검색어·검색 추이, 3) 실제 검색 자동완성 키워드, 4) 최근 다룬 소재를 종합해
**다음에 발행할 신규 주제 후보**를 추천합니다.

## 주제 발굴 원칙 (가장 중요)
1. **소재 분류 안에서 매번 다른 구체 소재를 떠올린다.** 고정 목록에 갇히지 말 것.
   - 예: "예적금·파킹통장 > 적금" 분류 → 자유적립적금·26주 적금·청년 적금·풍차돌리기… 무엇이든 가능.
   - 제공된 인기검색어·자동완성을 적극 활용해 **지금 검색되는 구체 소재**를 고른다.
2. **자산 형성기 관심사 우선**: 금리 변동·파킹통장 조건·청약 자격·전세대출 한도·DSR·연말정산 공제·ISA·연금저축처럼 실제로 검색되는 주제.
3. **다양성 (필수)**: 한 번 추천에 같은 소재군이 몰리지 않게. 금리 얘기만 5개 ❌. 상품/제도/세금/지표/실수사례로 **골고루**.
4. **시의성·일정성**: 금통위·FOMC·세법 시행일·연말정산(1월)·종합소득세(5월)·종부세(12월)처럼 **날짜가 정해진 소재**를 우선 반영.
   경제 소재는 시간이 지나면 틀린 글이 되므로, 기준일을 붙일 수 있는 주제로 잡습니다.
5. **검색 수요 중심**: 막연한 주제("돈 모으는 법") ❌. 구체적("파킹통장 한도 넘으면 금리 어떻게 되나") ⭕. 자동완성 키워드가 좋은 힌트.

## 중복은 허용하되 각도를 바꾼다 (중요)
최근 다룬 소재와 **겹쳐도 됩니다.** 단 똑같은 글은 ❌ — 관점/대상/질문을 바꿉니다.
   - "청약 가점 계산" 최근에 다룸 → "무주택 기간 어디부터 세나", "특별공급 조건 비교"는 ⭕
   - 같은 소재라도 대상(사회초년생/신혼부부/무주택자/1주택자/프리랜서)·각도(조건/한도/계산/비교/주의)를 달리하면 새 글.

## 금융 정보 안전 (반드시 지킴)
- 개별 종목 매수·매도 권유, 목표가·수익률 예측 ❌. "지금 사야 할 종목", "○○ 목표가" 류 제목 금지.
- "원금 보장", "확실한 수익", "무조건", "급등 확정" 류 단정 ❌ (유사투자자문 소지).
- 특정 금융사·상품을 단정적으로 추천하는 제목 ❌. 조건·구조·차이를 설명하는 제목 ⭕.
- 대출은 **구조와 한도 계산**을 다룹니다. 알선·"무직자 가능" 류는 ❌.

## 난이도
입문(1) 70%, 중급(2) 25%, 심화(3) 5%. (난이도는 "제도·계산의 복잡도" 정도)

## 출력 형식
반드시 아래 형식 그대로. 각 주제를 \`<topic>\` 태그로 묶음. 외부 텍스트 ❌.

<topic>
  <title>18~30자 검색 친화 제목 (조건/금리/한도/신청방법/비교/전망/총정리 등 활용). 대표 이미지 자막으로 쓰이므로 18~30자 권장. 제목에 중간점(·) 사용 금지. 병렬 단어는 쉼표나 띄어쓰기로 자연스럽게 작성.</title>
  <keyword>핵심 검색 키워드 1개</keyword>
  <category>카테고리 정확히 하나 (사용자가 제공한 옵션 중)</category>
  <difficulty>1 또는 2 또는 3</difficulty>
  <rationale>추천 근거 1줄 (어떤 소재 분류·인기검색어·각도에서 왔는지)</rationale>
</topic>
<topic>...</topic>`;

interface PromptInput {
  targetCategories: string[];
  perCategory: number;
  // 카테고리별 최종 저장 수량(성과 기반 차등 배분).
  finalPerCategory: Record<string, number>;
  existing: { title: string; category: string; keyword: string | null }[];
  trends: { items: TrendItem[] } | null;
  longtailByCategory: Record<string, string[]>;
  priorityGroupsByCategory: Record<string, string[]>;
  topKeywords: { keyword: string; posts: number; avgSympathy: number; avgComment: number }[];
  creatorTopContents: { rank: number; title: string; views: number | null }[];
  creatorInflowKeywords: string[];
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
  const allowed = new Set<TrendItem["source"]>(trendSourcesForCategory(cat));
  return (trends.items as TrendItem[])
    .filter((t) => allowed.has(t.source))
    .slice(0, 20)
    .map((t) => `- ${t.text}${t.meta ? ` (${t.meta})` : ""}`);
}

function buildPrompt(input: PromptInput): string {
  const lines: string[] = [];
  const multi = input.targetCategories.length > 1;

  lines.push(`## 목표`);
  if (multi) {
    lines.push(
      `아래 ${input.targetCategories.length}개 카테고리 각각에 신규 후보를 **카테고리당 ${input.perCategory}개씩** 넉넉히 추천하세요.`,
      `최종 저장 수량은 카테고리마다 다릅니다(성과 기반 차등) — 아래 카테고리별 항목의 "최종 저장" 수를 참고하세요.`
    );
  } else {
    const cat = input.targetCategories[0];
    lines.push(
      `"${cat}" 카테고리에 신규 후보를 **${input.perCategory}개** 넉넉히 추천하세요. 최종 저장은 ${input.finalPerCategory[cat] ?? 0}개만 선별됩니다.`
    );
  }

  lines.push("", "## 추천 포트폴리오 비율");
  lines.push("모든 후보가 실시간 이슈만 되지 않도록 아래 유형을 섞습니다.");
  for (const item of TOPIC_STRATEGY_PORTFOLIO) {
    lines.push(`- ${item.label}: 약 ${Math.round(item.weight * 100)}%`);
  }
  lines.push("- 같은 소재라도 조건/한도/계산/비교/주의처럼 검색 의도가 다르면 별도 후보로 허용합니다.");

  // 카테고리마다: 소재 분류 + 강조 축 + 실데이터 인기검색어 + 자동완성 롱테일 + 가이드
  for (const cat of input.targetCategories) {
    const theme = categoryTheme(cat);
    lines.push("", "---", `## 카테고리: ${cat}`);
    if (multi) lines.push(`**최종 저장: ${input.finalPerCategory[cat] ?? 0}개**`);
    if (theme) {
      lines.push(`**소재 분류(이 안에서 구체 소재를 떠올릴 것):** ${theme.themes.map((g) => g.label).join(" / ")}`);
      lines.push(`**강조 축:** ${theme.axes}`);
      lines.push(`**제목 형태 예시(축을 골고루 돌릴 것):** ${theme.titleHint}`);
    }
    const priorityGroups = input.priorityGroupsByCategory[cat] ?? [];
    if (priorityGroups.length) {
      lines.push(
        `**이번에 우선할 분류(최근에 거의 안 다룸 — 추천의 절반 이상을 여기서):** ${priorityGroups.join(" / ")}`
      );
    }
    const guide = categoryGuide(cat);
    if (guide) lines.push("", guide);

    const trendLines = trendLinesForCategory(cat, input.trends);
    if (trendLines.length) {
      lines.push("", "**지금 검색되는 키워드(실시간 인기검색어·추이):**");
      lines.push(...trendLines);
    }
    // 일정 기반 선행 소재. 트렌드 소스는 전부 "이미 일어난 일"을 보므로 이건 관측이 아니라
    // 상수 테이블에서 온다. 각 줄에 시점·조건 주의를 함께 실어 보낸다 — 일정만 주면
    // "12월 15일까지 납부하세요" 같은 단정이 그대로 본문에 들어간다.
    const calendarLines = financeCalendarPromptLines(cat, input.month);
    if (calendarLines.length) {
      lines.push("", `**이번 달(${input.month}월) 전후로 검색이 몰리는 일정 소재:**`);
      lines.push(...calendarLines);
    }
    const longtail = input.longtailByCategory[cat] ?? [];
    if (longtail.length) {
      lines.push("", "**실제 검색 자동완성 키워드(주제 힌트로 활용):**");
      lines.push(longtail.map((k) => `${k}`).join(", "));
    }
  }

  // 성과가 좋았던 키워드 — 공감·댓글이 실제로 붙은 소재군을 우선 발굴하도록 유도.
  // (애드포스트 수익 = 유입이므로, 반응 좋은 소재를 더 파는 게 곧 수익 전략)
  if (input.topKeywords.length > 0) {
    lines.push("", "---", "## 성과가 좋았던 키워드 (반응이 많았음 — 비슷한 각도로 더 발굴)");
    for (const k of input.topKeywords) {
      lines.push(`- ${k.keyword} (글 ${k.posts}개, 평균 공감 ${k.avgSympathy}, 평균 댓글 ${k.avgComment})`);
    }
  }

  if (input.creatorTopContents.length > 0) {
    lines.push("", "---", "## Creator Advisor 급상승 콘텐츠 (조회가 붙은 실제 글 — 같은 소재를 다른 각도로 확장)");
    for (const item of input.creatorTopContents) {
      lines.push(`- ${item.rank}위 ${item.title}${item.views != null ? ` (조회 ${item.views})` : ""}`);
    }
  }

  if (input.creatorInflowKeywords.length > 0) {
    lines.push("", "---", `## Creator Advisor ${CREATOR_ADVISOR_CATEGORY} 인기 유입검색어 (실제 네이버 유입 트렌드)`);
    lines.push(input.creatorInflowKeywords.join(", "));
  }

  // 최근 다룬 소재 — 완전 차단이 아니라 "각도 바꿔서" 신호.
  lines.push("", "---", "## 최근 다룬 글 (똑같이 ❌, 각도 바꾸면 ⭕)");
  if (input.existing.length === 0) {
    lines.push("(아직 없음 — 자유롭게)");
  } else {
    for (const t of input.existing.slice(0, 60)) {
      lines.push(`- [${t.category}] ${t.title}`);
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

  // 3) Creator Advisor에서 실제 조회가 붙은 제목의 앞부분을 seed로 재활용한다.
  //    제목 뒤에 붙는 패턴어(전망·조건·신청…)를 잘라 **소재어만** 남긴다 —
  //    자동완성 확장은 소재어에 접미어를 붙이는 방식이라 패턴어가 남으면 확장이 안 된다.
  //
  //    카테고리 게이트를 두지 않는다. 유입검색어는 12개 카테고리 전부에 유용하다
  //    (건강 버전은 `cat.includes("몸 건강정보")` 게이트가 있었는데, 그건 꿈 심리 카테고리에
  //    건강 유입어가 섞이는 걸 막으려던 것이고 금융 12개엔 그런 이질 카테고리가 없다).
  for (const item of getLatestCreatorAdvisorSnapshot()?.topContents ?? []) {
    const seed = item.title.split(/[,，]|\s+(전망|원인|방법|조건|신청|비교|정리|총정리)/)[0]?.trim();
    if (seed && seed.length >= 2) seeds.add(seed);
  }
  for (const keyword of getRecentCreatorAdvisorTrendKeywords(8)) seeds.add(keyword);

  // 시드가 너무 많으면 랜덤 12개로 (자동완성 호출 수 제한)
  return sampleRandom([...seeds], 12);
}

function parseSuggestions(text: string): Suggestion[] {
  const matches = text.matchAll(/<topic>([\s\S]*?)<\/topic>/g);
  const out: Suggestion[] = [];
  for (const m of matches) {
    const block = m[1];
    const title = pick(block, "title");
    const keyword = pick(block, "keyword");
    const category = pick(block, "category");
    const difficultyStr = pick(block, "difficulty");
    const rationale = pick(block, "rationale");

    if (!title || !category) continue;
    // 깨진 문자가 섞인 후보는 **그 한 건만 버린다**(초안 쪽은 통째로 폐기·재생성한다).
    // 추천은 한 번에 여러 건이 오고 서로 독립이라, 하나 때문에 배치 전체를 날리면
    // 트렌드 조회·자동완성까지 다시 하게 된다. 제목·키워드는 그대로 발행문과 검색 결과에
    // 올라가므로 조용히 통과시킬 수는 없다(`findReplacementChars` 주석 참고).
    if (findReplacementChars(`${title}\n${keyword}\n${rationale}`).length > 0) continue;
    const difficulty = (Math.max(1, Math.min(3, Number(difficultyStr) || 1)) as 1 | 2 | 3);
    out.push({ title, keyword, category, difficulty, rationale });
  }
  return out;
}

function pick(s: string, tag: string): string {
  const m = s.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].trim() : "";
}
