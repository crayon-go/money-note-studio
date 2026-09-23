// 검색 의도 10개. 이 목록은 INTENT_LABELS(topic-card.tsx)·ANGLES(topic-universe.ts)·
// INTENT_PATTERNS(아래)·INTENT_TERMS(content-studio.ts)·NARRATIVE_INTENT_COMPATIBILITY
// (narrative-archetypes.ts)의 키 집합과 같아야 한다. 어긋나도 컴파일은 통과하고 해당
// 의도만 조용히 폴백한다.
//
// **유니언을 타입으로 직접 쓰지 않고 배열에서 파생시킨다.** 타입만 있으면 런타임에 멤버를
// 열거할 수 없어 위 다섯 곳과의 일치를 테스트로 고정할 방법이 없다(타입은 컴파일 후 사라진다).
// 배열이 유일한 출처가 되면 `scripts/test.ts`가 키 집합을 실제로 비교할 수 있다.
export const TOPIC_INTENTS = [
  "benefit",
  "risk",
  "cause",
  "how_to",
  "eligibility",
  "impact",
  "comparison",
  "seasonal",
  "outlook",
  "general",
] as const;

export type TopicIntent = (typeof TOPIC_INTENTS)[number];

// 의도 라벨(대시보드 주제 카드 표시용). **topic-card.tsx가 아니라 여기 둔다** —
// `Record<TopicIntent, string>`으로 못박으면 의도를 추가·개명할 때 라벨 누락이
// 컴파일 오류가 된다. 컴포넌트 안에 있으면 누락이 "빈 배지"로만 조용히 나타난다.
export const INTENT_LABELS: Record<TopicIntent, string> = {
  benefit: "혜택",
  risk: "주의",
  cause: "배경",
  how_to: "방법",
  eligibility: "자격",
  impact: "파급",
  comparison: "비교",
  seasonal: "시의성",
  outlook: "전망",
  general: "일반",
};

// DB에서 읽은 `topic_intent`는 `TEXT` 무제약이라 런타임 타입이 `string`이다(과거 값·수동
// 입력이 섞일 수 있다). 캐스팅을 호출부에 흘리지 않고 여기서 한 번만 좁힌다 —
// 못 찾으면 원문을 그대로 보여준다(라벨이 비면 배지가 빈칸으로 나가는 것보다 낫다).
export function intentLabel(value: string): string {
  return INTENT_LABELS[value as TopicIntent] ?? value;
}

export interface TopicSignal {
  text: string;
  source?: string;
  meta?: string;
}

export interface ExistingTopicSignal {
  title: string;
  keyword: string | null;
  category: string;
}

export interface TopicStrategyResult {
  intent: TopicIntent;
  cluster: string;
  source: string;
  strategy: TopicStrategyKind;
  score: number;
  reason: string;
}

// `performance`(성과확장형)는 2026-09-06에 뺐다 — 내 블로그 공감·댓글이 붙은 키워드를 확장하는
// 유형이었는데, 성과 수집을 걷어내면서 신호가 사라졌다. DB에 남은 옛 주제의 `topic_strategy`에는
// 그 값이 그대로 있을 수 있으니 화면은 모르는 값을 그대로 보여 준다(topic-card.tsx).
export type TopicStrategyKind = "trend" | "longtail" | "evergreen" | "experiment";

export interface TopicCompetitionSignal {
  opportunityScore: number | null;
  summary: string;
  status?: "assessed" | "insufficient" | "unavailable";
}

// 성과확장형이 갖던 15%는 트렌드·롱테일이 나눠 받았다 — 성과 키워드는 결국 "이미 반응이 있던
// 소재를 다른 각도로"였고, 그 역할에 가장 가까운 것이 자동완성 롱테일이다.
export const TOPIC_STRATEGY_PORTFOLIO: { strategy: TopicStrategyKind; label: string; weight: number }[] = [
  { strategy: "trend", label: "트렌드형", weight: 0.35 },
  { strategy: "evergreen", label: "상시검색형", weight: 0.3 },
  { strategy: "longtail", label: "롱테일형", weight: 0.3 },
  { strategy: "experiment", label: "실험형", weight: 0.05 },
];

// **순서가 의미를 갖는다** — find()가 먼저 맞는 패턴을 쓴다. benefit이 맨 끝인 이유는
// `금리|수익` 같은 광범위 어휘를 담고 있어 앞에 두면 다른 의도를 전부 잡아먹기 때문이다.
export const INTENT_PATTERNS: { intent: TopicIntent; re: RegExp }[] = [
  { intent: "risk", re: /(위험|주의|손실|리스크|함정|폭락|하락장|연체|부실|사기|피해야|하면 안)/ },
  { intent: "eligibility", re: /(자격|조건|대상|한도|요건|가능한가|가입 ?가능|무주택|소득 ?기준|가점)/ },
  { intent: "how_to", re: /(신청 ?방법|가입 ?방법|하는 ?법|방법|절차|서류|해지|발급|계산 ?법|등록)/ },
  { intent: "cause", re: /(원인|이유|왜|배경|뜻|의미|무엇|구조)/ },
  // `영향`은 cause에서 뺐다. find()가 위에서부터 첫 매칭을 쓰므로 남겨두면
  // "금리 인상이 대출에 미치는 영향"이 impact가 아니라 cause로 잡힌다.
  { intent: "impact", re: /(파급|영향|여파|충격|타격|부담|가계|체감|미치는)/ },
  { intent: "comparison", re: /(비교|추천|차이|순위|대신|고르|어디가|vs)/ },
  { intent: "seasonal", re: /(연말정산|종합소득세|종부세|재산세|만기|납부|공고|일정|분기|상반기|하반기)/ },
  { intent: "outlook", re: /(전망|예상|시나리오|앞으로|추이|향방|내년|다음 ?달|흐름)/ },
  { intent: "benefit", re: /(금리|이자|수익|혜택|공제|환급|절세|배당|우대|좋은|도움)/ },
];

// 클러스터(주제 묶음) 판정에서 떼어낼 패턴어. 남겨두면 "전세대출 신청 방법"과
// "주담대 신청 방법"이 같은 클러스터로 묶여 정상 주제가 반복피로도 감점을 받는다.
const CLUSTER_STOPWORDS = [
  "금리",
  "이자",
  "수익률",
  "조건",
  "자격",
  "한도",
  "신청방법",
  "신청 방법",
  "신청",
  "가입방법",
  "가입 방법",
  "가입",
  "방법",
  "절차",
  "서류",
  "세금",
  "공제",
  "환급",
  "전망",
  "추이",
  "후기",
  "리뷰",
  "추천",
  "비교",
  "차이",
  "총정리",
  "알아봐요",
  "알아보기",
  "정리",
  "계산",
  "하는법",
  "하는 법",
];

export function inferTopicIntent(title: string, keyword: string | null | undefined): TopicIntent {
  const text = `${title} ${keyword ?? ""}`.replace(/\s+/g, " ");
  return INTENT_PATTERNS.find((p) => p.re.test(text))?.intent ?? "general";
}

export function inferTopicCluster(title: string, keyword: string | null | undefined): string {
  // 복합명사 내부의 '금리'·'공제'까지 지우면 기준금리와 인적공제가 다른 소재로 잘린다.
  const base = (keyword?.trim() || title.trim()).replace(/[,.!?~·]/g, " ")
    .split(/\s+/).filter((word) => !CLUSTER_STOPWORDS.includes(word)).join(" ").trim();
  return base.split(" ").slice(0, 3).join(" ") || title.trim().split(/\s+/).slice(0, 2).join(" ");
}

function includesSignal(haystack: string, needle: string): boolean {
  const h = haystack.replace(/\s+/g, "").toLowerCase();
  const n = needle.replace(/\s+/g, "").toLowerCase();
  return n.length >= 2 && (h.includes(n) || n.includes(h));
}

// 채택 점수와 저장할 발견 단서가 서로 다른 검색어를 보지 않게 같은 매칭을 사용한다.
export function matchedTopicSignals(input: { title: string; keyword: string | null; trends: TopicSignal[]; longtails: string[] }) {
  const haystack = `${input.title} ${input.keyword ?? ""}`;
  return {
    discoveries: input.trends.filter((item) => includesSignal(haystack, item.text)),
    autocompleteHit: input.longtails.find((keyword) => includesSignal(haystack, keyword)),
  };
}

function clampScore(n: number): number {
  return Math.max(1, Math.min(100, Math.round(n)));
}

export function scoreTopicSuggestion(input: {
  title: string;
  keyword: string | null;
  category: string;
  rationale?: string;
  trends: TopicSignal[];
  longtails: string[];
  existing: ExistingTopicSignal[];
  competition?: TopicCompetitionSignal | null;
}): TopicStrategyResult {
  const intent = inferTopicIntent(input.title, input.keyword);
  const cluster = inferTopicCluster(input.title, input.keyword);
  const { discoveries, autocompleteHit } = matchedTopicSignals(input);
  const trendHit = discoveries.find((t) => t.source === "naver-news" ||
    ((t.source === "datalab-trend" || t.source === "google") && t.meta?.includes("급상승")));

  let score = 50;
  const sources: string[] = [];
  const reasons: string[] = [];

  if (trendHit) score += trendHit.source === "naver-news" ? 12 : 18;
  for (const hit of discoveries.filter((item, index) => discoveries.findIndex((other) => other.source === item.source) === index)) {
    sources.push(hit.source ?? "trend");
    const label = hit.source === "naver-news" ? "뉴스 소재 연관" : hit.source === "searchad" ? "검색광고 연관어" : "검색 추이·연관어";
    reasons.push(`${label}: ${hit.text}${hit.meta ? ` (${hit.meta})` : ""}`);
  }
  if (autocompleteHit) {
    score += 12;
    sources.push("autocomplete");
    reasons.push(`자동완성: ${autocompleteHit}`);
  }
  if (intent !== "general") score += 8;
  if (input.rationale?.trim()) score += 4;

  if (input.competition?.status === "assessed" && input.competition.opportunityScore !== null) {
    score += Math.round((input.competition.opportunityScore - 50) * 0.35);
    reasons.push(input.competition.summary);
  }

  const sameCategory = input.existing.filter((t) => t.category === input.category);
  const sameCluster = sameCategory.filter((t) => inferTopicCluster(t.title, t.keyword) === cluster);
  const sameIntent = sameCluster.filter((t) => inferTopicIntent(t.title, t.keyword) === intent);
  const fatiguePenalty = Math.min(14, sameCluster.length * 2) + Math.min(18, sameIntent.length * 6);
  score -= fatiguePenalty;
  if (fatiguePenalty > 0) reasons.push(`반복피로도 -${fatiguePenalty}`);

  const finalScore = clampScore(score);
  const strategy = classifyTopicStrategy({
    trend: Boolean(trendHit),
    autocomplete: Boolean(autocompleteHit),
    intent,
    competition: input.competition ?? null,
  });
  return {
    intent,
    cluster,
    source: sources.length ? [...new Set(sources)].join(",") : "llm",
    strategy,
    score: finalScore,
    reason: reasons.length ? reasons.join(" · ") : input.rationale?.trim() || "LLM 편집 후보",
  };
}

function classifyTopicStrategy(input: {
  trend: boolean;
  autocomplete: boolean;
  intent: TopicIntent;
  competition: TopicCompetitionSignal | null;
}): TopicStrategyKind {
  if (input.trend) return "trend";
  if (input.autocomplete && input.intent !== "general") return "longtail";
  if (input.intent === "outlook" || input.intent === "impact") return "experiment";
  return "evergreen";
}

// 카테고리별 정원(limit). 숫자를 주면 모든 카테고리에 같은 값,
// 맵을 주면 카테고리별로 다른 값(카테고리 가중치 — CATEGORY_SUGGEST_WEIGHTS).
export type PerCategoryLimit = number | Readonly<Record<string, number>>;

export function resolveCategoryLimit(limit: PerCategoryLimit, category: string): number {
  const raw = typeof limit === "number" ? limit : limit[category] ?? 0;
  return Math.max(0, Math.floor(raw));
}

// 카테고리별 선별 순위는 유지하고 한 바퀴에 한 건씩 채택한다. 같은 차례라면 최근 추천이
// 적은 카테고리부터 고른다. 전체 상한이 1이어도 매번 입력의 첫 카테고리만 뽑지 않는다.
export function limitTopicPortfolio<T extends { category: string }>(
  items: readonly T[],
  totalLimit?: number,
  recentCounts: Readonly<Record<string, number>> = {}
): T[] {
  if (totalLimit === undefined) return [...items];
  if (!Number.isSafeInteger(totalLimit) || totalLimit < 0) throw new Error("추천 전체 상한이 올바르지 않습니다.");
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const bucket = buckets.get(item.category) ?? [];
    bucket.push(item);
    buckets.set(item.category, bucket);
  }
  const categories = [...buckets.keys()].sort((a, b) =>
    (recentCounts[a] ?? 0) - (recentCounts[b] ?? 0) || a.localeCompare(b)
  );
  const selected: T[] = [];
  for (let round = 0; selected.length < totalLimit; round++) {
    let added = false;
    for (const category of categories) {
      const item = buckets.get(category)![round];
      if (!item) continue;
      selected.push(item);
      added = true;
      if (selected.length === totalLimit) break;
    }
    if (!added) break;
  }
  return selected;
}

export function selectTopicPortfolio<T extends { category: string; strategy: TopicStrategyKind; score: number }>(
  items: T[],
  perCategory: PerCategoryLimit
): T[] {
  const selected: T[] = [];
  const categories = [...new Set(items.map((item) => item.category))];

  for (const category of categories) {
    const limit = resolveCategoryLimit(perCategory, category);
    const pool = items
      .filter((item) => item.category === category)
      .sort((a, b) => b.score - a.score);
    const picked = new Set<T>();

    for (const { strategy, weight } of TOPIC_STRATEGY_PORTFOLIO) {
      if (picked.size >= limit) break;
      const quota = Math.max(strategy === "trend" ? 1 : 0, Math.round(limit * weight));
      const candidates = pool.filter((item) => item.strategy === strategy && !picked.has(item));
      for (const item of candidates.slice(0, quota)) {
        if (picked.size >= limit) break;
        picked.add(item);
      }
    }

    for (const item of pool) {
      if (picked.size >= limit) break;
      picked.add(item);
    }

    selected.push(...picked);
  }

  return selected;
}
