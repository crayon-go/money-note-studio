export interface TopicSignalInput {
  text: string;
  source: string;
  category?: string;
  meta?: unknown;
}

export interface EntityCandidate {
  entityType: string;
  canonicalName: string;
  normalizedName: string;
  aliases: string[];
  source: string | string[];
  evidence: string[];
}

export interface TopicSituation {
  audience: string | null;
  timing: string | null;
  environment: string | null;
  constraint: string | null;
  goal: string | null;
  trigger: string | null;
  [key: string]: string | null;
}

export interface SeasonalContext {
  season: string | null;
  occasion: string | null;
  [key: string]: string | null;
}

export interface StructureArchetype {
  id: string;
  label: string;
  h2Count: number;
  quoteCount: number;
  preClosingChecklist: true;
  closing: {
    required: true;
    contract: string;
  };
  imageForEveryNonClosingH2: true;
  sectionPlan?: SectionStructurePlan;
}

export interface SectionStructureItem {
  index: number;
  heading: string;
  phase: string;
  purpose: string;
  experienceMoment: string | null;
  quoteCount: number;
  checklist: boolean;
  imageRole: string | null;
}

export interface SectionStructurePlan {
  schemaVersion: 1;
  archetypeId: string;
  experienceArchetype: string;
  subject: string;
  sourceKey: string;
  sections: SectionStructureItem[];
}

export interface VisualSceneRole {
  role: string;
  shotType: string;
  subject: string;
  action: string;
}

export interface VisualPlan {
  representative: VisualSceneRole;
  sceneRolePool: VisualSceneRole[];
  expectedNonClosingH2Images: number;
  expectedTotalImages: number;
  diversity: {
    minSceneRoles: number;
    variedShotTypes: true;
    variedSubjects: true;
    variedActions: true;
  };
  imageForEveryNonClosingH2: true;
}

export interface TopicBlueprintShadow {
  schemaVersion: 1;
  primaryQuery: string;
  entity: EntityCandidate;
  intent: string;
  angle: string;
  situation: TopicSituation;
  seasonalContext: SeasonalContext;
  experienceArchetype: string;
  titleArchetype: string;
  introArchetype: string;
  structureArchetype: StructureArchetype;
  fingerprint: string;
  visualPlan: VisualPlan;
}

// 경험 아키타입 22개. **이 배열과 experience-archetypes.ts의 EXPERIENCE_PROFILES 키가
// 정확히 같아야 한다** — 다르면 import 시점에 throw한다. 한쪽만 고치지 않는다.
export const EXPERIENCE_ARCHETYPES = [
  "첫시도", "실패후조정", "시간대비교", "조건비교", "중단", "상품이동", "신청실수", "비용고민",
  "지인질문", "일주일기록", "한달관찰", "가족반응", "창구상담", "대체재시도", "금액조절",
  "계절변화", "모바일신청", "재가입판단", "습관화과정", "예상밖결과", "초보자실수", "장단점재평가",
] as const;

export const TITLE_ARCHETYPES = [
  "질문해결형", "비교결론형", "실패교정형", "조건명시형", "체크리스트형", "경험고백형", "시간순서형",
  "오해교정형", "비용판단형", "초보가이드형", "상황대응형", "핵심요약형", "선택기준형", "변화관찰형",
  "주의환기형", "대안제시형",
] as const;

export const INTRO_ARCHETYPES = [
  "구체적장면", "독자질문", "실수회상", "결론선공개", "작은변화", "비교계기", "생활불편", "지인대화",
  "기대와현실", "관찰메모", "선택의고민", "오해에서출발", "검증동기",
] as const;

// 라벨을 "-"로 쪼갠 조각이 section-structure.ts의 PHASE_HEADINGS 키가 된다.
// **키가 없으면 크래시가 아니라 "○○에서 확인한 핵심" 류 일반 문구로 폴백해 그대로 발행된다.**
// 여기 phase 토큰을 바꾸거나 추가하면 PHASE_HEADINGS를 같이 고친다(테스트로 고정).
//
// export하는 이유는 그 테스트 하나다 — 런타임 코드는 STRUCTURE_ARCHETYPES만 쓴다.
export const STRUCTURE_NAMES = [
  "문제-관찰-조정-결론", "질문-기준-비교-선택", "계기-과정-실수-교훈", "현황-배경-대응-주의",
  "기대-사용-변화-판단", "상황-선택지-검증-추천", "준비-실행-점검-정리", "오해-사실-적용-한계",
  "비용-효율-대안-결론", "초보실수-교정-습관-회고", "시간대-차이-적응-결론",
] as const;

export const STRUCTURE_ARCHETYPES: readonly StructureArchetype[] = STRUCTURE_NAMES.map((label, index) => ({
  id: `structure-${index + 1}`,
  label,
  h2Count: 4 + (index % 4),
  quoteCount: 3 + (index % 3),
  preClosingChecklist: true,
  closing: { required: true, contract: "핵심 판단과 다음 행동을 독자 상황에 연결해 마무리" },
  imageForEveryNonClosingH2: true,
}));

// 검색어에 붙는 패턴어. cleanEntityText()가 이것들을 떼어내 "실체"만 남긴다
// (예: "파킹통장 금리 비교" → "파킹통장"). 금융 검색어는 조건·수치를 묻는 형태가 많아
// 건강 도메인의 효능·복용 계열과 어휘가 전혀 겹치지 않는다.
const QUERY_MODIFIERS = [
  "금리", "이자", "수익률", "조건", "자격", "자격 조건", "한도", "신청 방법", "신청방법", "신청",
  "가입 방법", "가입방법", "가입", "해지", "만기", "세금", "절세", "공제", "환급", "전망", "추이",
  "시세", "비교", "추천", "후기", "리뷰", "원인", "이유", "방법", "주의", "주의사항", "차이",
  "총정리", "알아보기", "알아봐요", "장단점", "순위", "계산", "계산법", "뜻", "언제", "얼마나",
  "얼마", "어디서", "가능할까", "해도 될까",
] as const;

// ⚠️ **붙여 쓰면 실체의 일부가 되는 패턴어.** 이것들은 공백으로 분리된 독립 토큰일 때만
// 떼어내고, 한 낱말에 붙어 있으면 건드리지 않는다.
//
// 이유: 건강 도메인에서는 뒷말이 거의 항상 패턴어였다("자두효능" → "자두"). 금융은 반대로
// **뒷말이 복합명사의 몸통**인 경우가 많다 — `기준금리`·`인적공제`·`납입한도`·`배당수익률`은
// 그 자체가 실체다. 접미어 규칙을 그대로 적용하면 `기준금리 전망`의 실체가 **`기준`으로
// 잘린다.** 크래시는 없다. 대신 클러스터·지문이 `기준`으로 뭉쳐 무관한 주제가 중복 판정되고,
// 소제목·이미지 프롬프트에도 `기준`이 주제로 들어간다.
//
// 대가는 붙여 쓴 검색어("파킹통장금리")가 "파킹통장"과 별개 실체로 남는 것이다. 둘 다
// 유효한 주제 이름이므로 잘못 자르는 쪽보다 낫다.
const FUSED_ENTITY_SUFFIXES = new Set<string>(["금리", "공제", "한도", "수익률", "시세", "추천", "가입"]);

// 검색어에 붙는 독자 상황·시기. 금융에서는 "생애 단계·자산 상태·일정"이 곧 상황이다.
const SITUATION_MODIFIERS = [
  "사회초년생", "신혼부부", "무주택자", "1주택자", "다주택자", "프리랜서", "자영업자", "직장인",
  "은퇴예정", "은퇴자", "청년", "학생", "주부", "초보자", "20대", "30대", "40대", "50대",
  "월급날", "연말", "연초", "만기", "이사철", "청약 전", "대출 전", "처음", "매달",
] as const;

// 이 토큰만 남으면 실체가 아니라고 본다(isUsefulEntity). 금융 도메인의 최상위 범주어들.
const GENERIC_ONLY = new Set([
  "경제", "금융", "투자", "재테크", "정보", "상품", "시장", "돈", "자산", "문제", "도움", "정리", "이것", "그것",
]);

const PARTICLE_SUFFIXES = [
  "으로는", "에서는", "에게는", "까지는", "부터는", "에서도", "에게도", "까지도", "부터도",
  "으로도", "에는", "에도", "에서", "은", "는", "이", "가", "을", "를", "과", "와", "도", "에",
  "의", "로", "으로", "까지", "부터",
] as const;

// 키는 TopicIntent(topic-strategy.ts)와 같은 집합이어야 한다. 없는 키는 intent 문자열이
// 그대로 각도로 쓰이는 폴백이 있어 조용히 지나가므로 테스트로 고정한다(그래서 export한다).
//
// ⚠️ `Record<TopicIntent, string>`으로 좁히지 않는다 — topic-universe.ts는 experience-archetypes.ts가
// import하는 하위 모듈이고, 여기서 topic-strategy를 import하면 순환이 된다(topic-strategy는
// 지금 순수 상수 모듈이지만 그 불변을 이 방향 의존에 걸어두고 싶지 않다). 대신 키 집합
// 일치를 테스트가 단정한다.
export const ANGLES: Record<string, string> = {
  benefit: "기대 수익과 조건",
  risk: "위험과 손실 가능성",
  cause: "배경과 구분 기준",
  how_to: "신청 절차와 실수 방지",
  eligibility: "자격 조건과 제외 대상",
  review: "직접 실행 경험과 재선택 판단",
  comparison: "조건별 비교와 선택 기준",
  seasonal: "시기·일정과 대응",
  outlook: "전망 시나리오와 대비",
  general: "핵심 정보와 적용 기준",
};

export function normalizeEntityName(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanEntityText(text: string): string {
  let value = text.normalize("NFKC").replace(/[|/,:;!?~()[\]{}<>·…]+/g, " ").replace(/\s+/g, " ").trim();
  for (const modifier of QUERY_MODIFIERS.toSorted((a, b) => b.length - a.length)) {
    value = FUSED_ENTITY_SUFFIXES.has(modifier)
      ? removePhrase(value, modifier)
      : removePhraseOrSuffix(value, modifier);
  }
  for (const modifier of SITUATION_MODIFIERS.toSorted((a, b) => b.length - a.length)) {
    value = removePhrase(value, modifier);
  }
  return value
    .replace(/\b(vs|추천템|best|top)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function removePhrase(value: string, modifier: string): string {
  const escaped = modifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const particles = PARTICLE_SUFFIXES.toSorted((a, b) => b.length - a.length).join("|");
  return value
    .replace(new RegExp(`(^|\\s)${escaped}(?:${particles})?(?=\\s|$)`, "g"), " ")
    .replace(/\s+/g, " ")
    .trim();
}

function removePhraseOrSuffix(value: string, modifier: string): string {
  const standaloneRemoved = removePhrase(value, modifier);
  const compactModifier = modifier.replace(/\s+/g, "");
  return standaloneRemoved.split(" ").map((token) => {
    const suffixes = [
      compactModifier,
      ...PARTICLE_SUFFIXES.map((particle) => `${compactModifier}${particle}`),
    ].sort((a, b) => b.length - a.length);
    for (const suffix of suffixes) {
      if (!token.endsWith(suffix)) continue;
      const remaining = token.slice(0, -suffix.length);
      if (remaining.length >= 2) return remaining;
    }
    return token;
  }).join(" ");
}

function isUsefulEntity(value: string): boolean {
  const normalized = normalizeEntityName(value);
  if (normalized.replace(/\s/g, "").length < 2) return false;
  const tokens = normalized.split(" ");
  return tokens.some((token) => token.length >= 2 && !GENERIC_ONLY.has(token));
}

function inferEntityType(category?: string): string {
  const value = category?.trim();
  if (!value) return "topic";
  return normalizeEntityName(value).replace(/\s+/g, "-") || "topic";
}

export function discoverEntities(signals: readonly TopicSignalInput[]): EntityCandidate[] {
  const merged = new Map<string, EntityCandidate>();
  for (const signal of signals) {
    const canonicalName = cleanEntityText(signal.text);
    if (!isUsefulEntity(canonicalName)) continue;
    const normalizedName = normalizeEntityName(canonicalName);
    const entityType = inferEntityType(signal.category);
    const key = `${entityType}\u0000${normalizedName}`;
    const existing = merged.get(key);
    if (existing) {
      existing.aliases = uniqueSorted([...existing.aliases, signal.text.trim(), canonicalName]);
      existing.source = uniqueSorted([...asArray(existing.source), signal.source]);
      existing.evidence = uniqueSorted([...existing.evidence, signal.text.trim()]);
      continue;
    }
    merged.set(key, {
      entityType,
      canonicalName,
      normalizedName,
      aliases: uniqueSorted([canonicalName, signal.text.trim()]),
      source: [signal.source],
      evidence: [signal.text.trim()],
    });
  }
  return [...merged.values()].sort((a, b) =>
    `${a.entityType}:${a.normalizedName}`.localeCompare(`${b.entityType}:${b.normalizedName}`, "ko")
  );
}

function asArray(value: string | readonly string[]): string[] {
  return typeof value === "string" ? [value] : [...value];
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ko"));
}

function firstMatch(text: string, patterns: readonly RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return (match[1] ?? match[0]).trim();
  }
  return null;
}

function extractSituation(text: string): TopicSituation {
  return {
    audience: firstMatch(text, [/(사회초년생|신혼부부|무주택자|1주택자|다주택자|프리랜서|자영업자|직장인|은퇴예정|은퇴자|청년|학생|초보자|\d+대)/]),
    timing: firstMatch(text, [/(월급날|만기|연말|연초|매달|매월|분기|상반기|하반기|이사철|청약 전|대출 전|가입 전|해지 전)/]),
    environment: firstMatch(text, [/(모바일로|앱에서|비대면으로|은행 창구에서|영업점에서|증권사에서|홈택스에서|인터넷뱅킹으로)/]),
    constraint: firstMatch(text, [/(소득이 적[^ ,.] *|여윳돈[^ ,.] *|신용점수[^ ,.] *|대출 한도[^ ,.] *|원금이 작[^ ,.] *|목돈이 없[^ ,.] *)/]),
    goal: firstMatch(text, [/(위해|하려고|하고 싶[^ ,.] *|모으기|늘리기|줄이기|갈아타기|절세|환급|마련|대비)/]),
    trigger: firstMatch(text, [/(만기가 와서|금리가 오르|금리가 내리|발표된 뒤|시행되면서|가입한 뒤|신청하고|상담받고|질문을 받고|헷갈려서)/]),
  };
}

// 금융의 "계절성"은 기온이 아니라 **일정성**이다 — 연말정산(1월), 종부세(12월),
// 금통위·FOMC 일정, 청약 공고. 그래서 season 자리에 절기 대신 시기 어휘를 넣는다.
function extractSeasonalContext(text: string): SeasonalContext {
  return {
    season: firstMatch(text, [/(연초|연말|상반기|하반기|1분기|2분기|3분기|4분기|\d+월)/]),
    occasion: firstMatch(text, [/(연말정산|종합소득세|종부세|재산세|금통위|FOMC|공시|청약 공고|배당 시즌|만기)/]),
  };
}

function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function semanticValue(value: string | null | undefined): string {
  return normalizeEntityName(value ?? "") || "none";
}

export function buildTopicFingerprint(input: {
  entity: EntityCandidate | string;
  intent: string;
  angle: string;
  situation: TopicSituation;
}): string {
  const entity = typeof input.entity === "string" ? input.entity : input.entity.normalizedName;
  const situation = Object.keys(input.situation)
    .sort()
    .map((key) => `${key}=${semanticValue(input.situation[key])}`)
    .join(",");
  const readable = `entity=${semanticValue(entity)}|intent=${semanticValue(input.intent)}|angle=${semanticValue(input.angle)}|${situation}`;
  return `v1:${readable}#${stableHash(readable)}`;
}

function recentIds(recent: readonly (string | { id?: string; label?: string })[] | undefined): string[] {
  return (recent ?? []).flatMap((item) =>
    typeof item === "string" ? [item] : [item.id, item.label].filter((value): value is string => Boolean(value))
  );
}

function stablePick<T>(items: readonly T[], seed: string, recent: readonly string[], identity: (item: T) => string): T {
  const available = items.filter((item) => !recent.includes(identity(item)));
  let pool = available;
  if (pool.length === 0) {
    const distances = items.map((item) => {
      const index = recent.indexOf(identity(item));
      return { item, distance: index < 0 ? Number.POSITIVE_INFINITY : index };
    });
    const leastRecentDistance = Math.max(...distances.map((entry) => entry.distance));
    pool = distances.filter((entry) => entry.distance === leastRecentDistance).map((entry) => entry.item);
  }
  return pool[parseInt(stableHash(seed), 16) % pool.length];
}

// 장면 역할 풀 — 금융 글에는 접사로 찍을 실물이 없다(기준금리·연말정산에 "핵심 소재 접사"가
// 성립하지 않는다). 그래서 소재를 **서류·화면·공간**으로 잡는다. 이미지 프롬프트 쪽에서
// 글자와 읽히는 수치를 금지하므로(thumbnails.ts) 여기 subject도 "내용이 읽히지 않는" 전제다.
function buildVisualPlan(structure: StructureArchetype): VisualPlan {
  const representative = { role: "representative", shotType: "hero-wide", subject: "주제를 상징하는 장면", action: "주제를 한 장면으로 제시" };
  const sceneRolePool: VisualSceneRole[] = [
    { role: "context", shotType: "environment-wide", subject: "일상 공간의 책상", action: "상황 보여주기" },
    { role: "detail", shotType: "close-up", subject: "서류와 계산기", action: "조건 살펴보기" },
    { role: "process", shotType: "overhead", subject: "노트와 펜", action: "단계 정리하기" },
    { role: "comparison", shotType: "split-view", subject: "두 선택지", action: "차이 비교하기" },
    { role: "result", shotType: "medium", subject: "추상적인 그래프 화면", action: "흐름 확인하기" },
    { role: "caution", shotType: "medium-close", subject: "스마트폰 앱 화면", action: "주의 지점 짚기" },
    { role: "checklist", shotType: "top-down", subject: "체크 항목이 적힌 메모", action: "마지막 확인하기" },
  ];
  return {
    representative,
    sceneRolePool,
    expectedNonClosingH2Images: structure.h2Count - 1,
    expectedTotalImages: structure.h2Count,
    // 하한 5. 원래 7 고정이었는데 h2Count가 4인 구조에서도 7개 역할을 요구해 빡빡했다.
    // h2Count로 올려 잡는 이유는 topic-universe-store.ts의 검증이
    // `minSceneRoles >= expectedTotalImages`를 요구하기 때문이다 — 5로 고정하면
    // h2Count 6·7 구조가 Blueprint 저장 단계에서 던진다.
    diversity: { minSceneRoles: Math.max(5, structure.h2Count), variedShotTypes: true, variedSubjects: true, variedActions: true },
    imageForEveryNonClosingH2: true,
  };
}

export function buildTopicBlueprint(input: {
  title: string;
  keyword?: string | null;
  category: string;
  intent: string;
  cluster?: string | null;
  rationale?: string | null;
  recentArchetypes?: readonly (string | { id?: string; label?: string })[];
}): TopicBlueprintShadow {
  const entitySeed = input.cluster?.trim() || input.keyword?.trim() || input.title.trim();
  const entity = discoverEntities([{ text: entitySeed, source: "blueprint", category: input.category }])[0] ?? {
    entityType: inferEntityType(input.category),
    canonicalName: entitySeed.normalize("NFKC").trim(),
    normalizedName: normalizeEntityName(entitySeed),
    aliases: [entitySeed.normalize("NFKC").trim()],
    source: ["blueprint"],
    evidence: [entitySeed],
  };
  const context = input.title.replace(/\s+/g, " ").trim();
  const situation = extractSituation(context);
  const seasonalContext = extractSeasonalContext(context);
  const angle = ANGLES[input.intent] ?? (input.intent.trim() || "핵심 정보와 적용 기준");
  const seed = [entity.normalizedName, input.intent, angle, ...Object.values(situation)].join("|");
  const recent = recentIds(input.recentArchetypes);
  const experienceArchetype = stablePick(EXPERIENCE_ARCHETYPES, `${seed}:experience`, recent, String);
  const titleArchetype = stablePick(TITLE_ARCHETYPES, `${seed}:title`, recent, String);
  const introArchetype = stablePick(INTRO_ARCHETYPES, `${seed}:intro`, recent, String);
  const structureArchetype = stablePick(STRUCTURE_ARCHETYPES, `${seed}:structure`, recent, (item) => item.id);
  return {
    schemaVersion: 1,
    primaryQuery: input.keyword?.trim() || input.title.trim(),
    entity,
    intent: input.intent,
    angle,
    situation,
    seasonalContext,
    experienceArchetype,
    titleArchetype,
    introArchetype,
    structureArchetype,
    fingerprint: buildTopicFingerprint({ entity, intent: input.intent, angle, situation }),
    visualPlan: buildVisualPlan(structureArchetype),
  };
}

export function candidatePoolTarget(dailyPublishCount: number): number {
  const daily = Number.isFinite(dailyPublishCount) ? Math.max(1, Math.floor(dailyPublishCount)) : 1;
  return Math.max(240, daily * 45);
}

export function summarizeBlueprintDiversity(blueprints: readonly TopicBlueprintShadow[]): {
  archetypeCounts: Record<string, number>;
  entityCounts: Record<string, number>;
  angleCounts: Record<string, number>;
} {
  const count = (values: readonly string[]) => values.reduce<Record<string, number>>((result, value) => {
    result[value] = (result[value] ?? 0) + 1;
    return result;
  }, {});
  return {
    archetypeCounts: count(blueprints.flatMap((item) => [
      item.experienceArchetype,
      item.titleArchetype,
      item.introArchetype,
      item.structureArchetype.id,
    ])),
    entityCounts: count(blueprints.map((item) => item.entity.normalizedName)),
    angleCounts: count(blueprints.map((item) => item.angle)),
  };
}
