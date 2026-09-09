// 이미지 개수의 유일한 출처. `markdown.ts`는 brand.ts만 import하는 순수 모듈이라
// (DB·node:* 없음) 클라이언트 번들 경계를 넘어도 안전하다 — AGENTS.md의 모듈 경계 참조.
import { plannedImageCount } from "./markdown";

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

// 글의 전개 골격. **소제목 개수가 아니라 서술 단계**를 담는다.
//
// 이전 버전은 `h2Count`(소제목 4~7개) + `quoteCount`(인용구 3~5개) +
// `preClosingChecklist`(마무리 앞 체크리스트) + `closing.required`(## 마무리)를 계약으로
// 강제했다. 생활건강 리뷰 블로그의 골격이고, 벤치마크 실측은 그 전부가 0건이었다
// (docs/benchmark-finance-blog.md §3-1: 소제목 0 · 인용구 0 · 구분선 0 · 표 0).
//
// 새 계약은 "사건 → 배경 → 인과 → 파급 → 한줄 코멘트"다(§4-2). 단계마다 문단 몇 개를
// 쓰는지로 분량을 잡고, 이미지는 소제목이 아니라 분량이 정한다(markdown.ts).
export interface StructureArchetype {
  id: string;
  label: string;
  /** 서술 단계 수. 소제목이 아니라 문단 묶음의 개수다. */
  stageCount: number;
  /** 목표 본문 글자수(공백 제외). 벤치마크 중앙값 2,747자 → 2,400~3,200 구간. */
  targetChars: number;
  /** 이 골격에서 원문 인용을 쓸 자리 수. 0이 기본이고 발표문·법 조항이 있을 때만 1~2. */
  quoteBudget: number;
  sectionPlan?: SectionStructurePlan;
}

export interface SectionStructureItem {
  index: number;
  /** 전개 단계 이름. 라벨을 "-"로 쪼갠 토큰이다. */
  stage: string;
  /** 이 단계에서 다룰 내용. **발행되지 않는다** — LLM 지시문에만 들어간다. */
  focus: string;
  /** 이 단계에서 허용하는 원문 인용 수. 대개 0이다. */
  quoteBudget: number;
}

export interface SectionStructurePlan {
  schemaVersion: 1;
  archetypeId: string;
  narrativeArchetype: string;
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
  /** 본문 이미지 수. **분량이 정한다**(markdown.ts의 400자/장), 소제목 수가 아니다. */
  expectedBodyImages: number;
  /** 대표 1장 + 본문. 벤치마크 중앙값 5장. */
  expectedTotalImages: number;
  diversity: {
    minSceneRoles: number;
    variedShotTypes: true;
    variedSubjects: true;
    variedActions: true;
  };
}

export interface TopicBlueprintShadow {
  schemaVersion: 1;
  primaryQuery: string;
  entity: EntityCandidate;
  intent: string;
  angle: string;
  situation: TopicSituation;
  seasonalContext: SeasonalContext;
  /**
   * 서술 각도 22개 중 하나. DB 컬럼 이름은 역사적 이유로 `experience_archetype`이다
   * (v2 마이그레이션이 NOT NULL로 고정해서 이름을 바꾸려면 v4가 필요하다). 값의 의미는
   * "필자가 겪은 경험 유형"이 아니라 **"이 소재를 어떤 각도로 해설하는가"**로 바뀌었다.
   */
  narrativeArchetype: string;
  titleArchetype: string;
  introArchetype: string;
  structureArchetype: StructureArchetype;
  fingerprint: string;
  visualPlan: VisualPlan;
}

// 서술 각도 22개. 같은 소재를 매번 다른 각도로 잡게 만드는 로테이션 어휘다.
//
// 이전 버전은 `첫시도`·`실패후조정`·`가족반응`처럼 **필자가 겪은 경험 유형**이었고
// (생활건강 리뷰 블로그 유래), 금융에서는 그게 곧 지어낸 경험·지어낸 수치가 됐다.
// 지금은 전부 "해설자가 소재를 붙잡는 방식"이다 — 1인칭이 필요 없다.
export const NARRATIVE_ARCHETYPES = [
  "발표해설", "숫자검증", "배경추적", "인과연결", "파급예측", "제도비교", "국제대조", "과거사례",
  "시나리오분기", "쟁점정리", "오해정정", "일정정리", "조건해부", "구조설명", "이해관계추적",
  "통계해석", "정책의도", "시장반응", "위험점검", "대안검토", "용어해설", "후속점검",
] as const;

// 제목 축 16개. docs/benchmark-finance-blog.md §4-5의 5개 축(질문형 32.1% · 미완 서술형 ·
// `(feat …)` 24.2% · 날짜·고유명사 25.8% · `A/S` 후속 8.3%)을 변형까지 펼친 것이다.
// **`총정리`·`알아보기`·`~하는법`·`신청방법` 계열은 240편 실측 0~0.8%라 축에서 뺐다.**
export const TITLE_ARCHETYPES = [
  "질문형", "미완서술형", "이유형", "속사정형", "feat부가형", "날짜명시형", "고유명사형",
  "숫자명시형", "후속점검형", "대조형", "전환점형", "쟁점형", "관건형", "역설형", "예고형", "인용형",
] as const;

// 도입 축 13개. 벤치마크 20편은 **전부 사건 제시로 시작한다**(인사말 0/20, 개인 회상 0/20).
// 우리도 인사말을 지웠으므로(brand.ts) 이 축이 **글의 첫 문장** 자체를 정한다.
export const INTRO_ARCHETYPES = [
  "사건제시", "날짜명시", "발표인용", "수치제시", "질문던지기", "대비제시", "일정예고", "용어정의",
  "과거대조", "시장반응", "소문확인", "후속연결", "배경요약",
] as const;

// 전개 골격. 라벨을 "-"로 쪼갠 **모든** 토큰이 section-structure.ts의 STAGE_FOCUS 키여야 한다.
// **키가 없으면 크래시가 아니라 일반 문구로 폴백한다** — 발행되지는 않지만(지시문 전용)
// 그 단계의 지시가 통째로 비어 LLM이 아무 내용이나 채운다. 테스트로 고정한다.
//
// `quoteBudget`은 **발표문·법 조항 원문이 실제로 있는 골격에만** 1을 준다(§4-3).
//
// `targetChars`는 **분량 계약이 아니라 이미지 배치용 기준값**이다. 문단 수 계약과 분량
// 밴드를 없앨 때(2026-08-14) 이 값도 지울지 검토했는데, `markdown.ts`의
// `plannedImageCount()`가 본문 이미지 몇 장을 만들지 정하는 데 숫자 하나가 필요하다 —
// 이미지 생성은 초안을 쓰기 **전에** 일어나므로 실제 분량을 알 수 없다. 그래서 남겼고,
// 이제 이 값을 검사하는 곳은 없다(`topic-universe-store.ts`의 범위 검사도 지웠다).
// 초안 프롬프트에는 "N자 내외"로만 들어가고, 벗어나도 아무것도 막지 않는다.
const STRUCTURE_SPECS = [
  { label: "사건-배경-인과-파급", targetChars: 2800, quoteBudget: 0 },
  { label: "발표-조건-쟁점-전망", targetChars: 3000, quoteBudget: 1 },
  { label: "수치-비교-해석-한계", targetChars: 2600, quoteBudget: 0 },
  { label: "제도-대상-절차-주의", targetChars: 3000, quoteBudget: 1 },
  { label: "시장-원인-반응-대응", targetChars: 2600, quoteBudget: 0 },
  { label: "일정-준비-변수-대비", targetChars: 2600, quoteBudget: 0 },
  { label: "주장-근거-반론-판단", targetChars: 2800, quoteBudget: 0 },
  { label: "과거-현재-차이-시사", targetChars: 2800, quoteBudget: 0 },
  { label: "구조-이해관계-마찰-귀결", targetChars: 3000, quoteBudget: 0 },
  { label: "오해-사실-근거-정정", targetChars: 2600, quoteBudget: 1 },
  { label: "신호-확인-분기-대비", targetChars: 2600, quoteBudget: 0 },
] as const;

// export하는 이유는 STAGE_FOCUS 커버리지 테스트 하나다 — 런타임은 STRUCTURE_ARCHETYPES만 쓴다.
export const STRUCTURE_NAMES: readonly string[] = STRUCTURE_SPECS.map((spec) => spec.label);

export const STRUCTURE_ARCHETYPES: readonly StructureArchetype[] = STRUCTURE_SPECS.map((spec, index) => ({
  id: `structure-${index + 1}`,
  label: spec.label,
  // 단계 수를 라벨에서 **파생**한다. 따로 적으면 둘이 어긋나 빈 단계가 생긴다.
  stageCount: spec.label.split("-").length,
  targetChars: spec.targetChars,
  quoteBudget: spec.quoteBudget,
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
// ⚠️ `Record<TopicIntent, string>`으로 좁히지 않는다 — 여기서 topic-strategy를 import하면
// 순환이 된다(topic-strategy는 지금 순수 상수 모듈이지만 그 불변을 이 방향 의존에 걸어두고
// 싶지 않다). 대신 키 집합 일치를 테스트가 단정한다.
export const ANGLES: Record<string, string> = {
  benefit: "기대 수익과 조건",
  risk: "위험과 손실 가능성",
  cause: "배경과 구분 기준",
  how_to: "신청 절차와 실수 방지",
  eligibility: "자격 조건과 제외 대상",
  // `impact`는 원래 `review`("직접 실행 경험과 재선택 판단")였다. 1인칭 경험을 금지하면서
  // 그 각도 자체가 지어낸 경험을 요구하게 돼 **독자에게 미치는 파급**으로 교체했다.
  impact: "가계·시장에 미치는 파급",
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
// 성립하지 않는다). 그래서 소재를 **장소·구조물·질감**으로 잡는다. 이미지 프롬프트 쪽에서
// 글자와 읽히는 수치를 금지하므로(thumbnails.ts) 여기 subject도 "내용이 읽히지 않는" 전제다.
//
// **2026-08-23 전면 교체.** 이전 풀은 subject가 전부 집 안의 책상 위였다(책상·서류와 계산기·
// 노트와 펜·스마트폰 화면·서류 더미). 역할 이름은 일곱 가지로 달랐지만 소재가 한 방 안에
// 있어서, 다른 촬영 지시를 받은 다섯 장이 같은 사진처럼 나왔다(초안 46 실측). 다양성 지시가
// **장르 안에 갇혀 있으면** 무력하다 — 그래서 장소 자체를 흩어 놓는다.
//
// 이미지 개수는 **분량이 정한다**(plannedImageCount → markdown.ts의 550자/장). 소제목이
// 없어졌으므로 H2 개수에서 파생시킬 수 없고, 애초에 벤치마크도 문단 수로 배치한다
// (docs/benchmark-finance-blog.md §3-4: 문단 5~10개마다 1장, 중앙값 5장).
function buildVisualPlan(structure: StructureArchetype): VisualPlan {
  // 대표는 본문과 결을 나눈다 — 표지는 스튜디오 정물, 본문은 현장 컷
  // (thumbnails.ts의 categoryVisual 주석).
  const representative = { role: "representative", shotType: "hero-still-life", subject: "주제를 압축한 오브제", action: "주제를 한 형태로 제시" };
  const sceneRolePool: VisualSceneRole[] = [
    { role: "context", shotType: "environment-wide", subject: "사건이 벌어지는 건축·공공 공간", action: "상황이 놓인 자리를 넓게 보여주기" },
    { role: "detail", shotType: "macro-texture", subject: "인쇄물·금속·유리의 표면", action: "조건 하나를 바짝 들여다보기" },
    { role: "process", shotType: "over-shoulder", subject: "창구·단말 앞의 어깨와 손", action: "절차가 진행되는 순간" },
    { role: "comparison", shotType: "split-view", subject: "나란히 놓인 두 구조물", action: "차이를 대조하기" },
    { role: "result", shotType: "reflection", subject: "유리에 반사된 도심과 불빛", action: "흐름이 남긴 결과를 비추기" },
    { role: "caution", shotType: "low-key", subject: "그림자가 깊은 복도와 모퉁이", action: "주의 지점을 어둡게 짚기" },
    { role: "scale", shotType: "low-angle", subject: "올려다본 고층 건물·단지의 아랫선", action: "규모를 가늠하기" },
  ];
  const planned = plannedImageCount(structure.targetChars);
  return {
    representative,
    sceneRolePool,
    expectedBodyImages: planned.body,
    expectedTotalImages: planned.total,
    // 하한 5. topic-universe-store.ts의 검증이 `minSceneRoles >= expectedTotalImages`를
    // 요구하므로 목표 분량이 큰 골격에서는 그만큼 올려 잡는다 — 5로 고정하면 3,200자
    // 골격(총 6장)이 Blueprint 저장 단계에서 던진다. 풀이 7개라 상한도 7이다.
    diversity: {
      minSceneRoles: Math.min(sceneRolePool.length, Math.max(5, planned.total)),
      variedShotTypes: true,
      variedSubjects: true,
      variedActions: true,
    },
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
  const narrativeArchetype = stablePick(NARRATIVE_ARCHETYPES, `${seed}:narrative`, recent, String);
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
    narrativeArchetype,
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
      item.narrativeArchetype,
      item.titleArchetype,
      item.introArchetype,
      item.structureArchetype.id,
    ])),
    entityCounts: count(blueprints.map((item) => item.entity.normalizedName)),
    angleCounts: count(blueprints.map((item) => item.angle)),
  };
}
