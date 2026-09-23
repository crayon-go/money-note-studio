import { OVERCLAIM_RE } from "./content-quality";
import { FABRICATED_EXPERIENCE_RE, IMAGE_POINTING_RE } from "./narrative-archetypes";
import { INTRO_ARCHETYPES, TITLE_ARCHETYPES } from "./topic-universe";
// 패턴어 목록. `topic-dedupe.ts`는 순수 모듈이라 클라이언트 번들
// 경계(edit/[id]/page.tsx → content-studio.ts)를 넘지 않는다.
import { WEAK_TOKENS } from "./topic-dedupe";
import type { EditorialBrief } from "./topic-editorial";

export interface RecentTitleIntroSnapshot {
  title: string;
  intro: string;
  titleArchetype: string | null;
  introArchetype: string | null;
}

export interface StudioTitleCandidate {
  id: string;
  text: string;
  archetype: string;
  support?: string;
  supportId?: string;
  score: number;
  reasons: string[];
  rejected: boolean;
  rejectionReasons: string[];
  similarity: number;
}

export interface StudioIntroCandidate {
  id: string;
  hook: string;
  lead: string;
  archetype: string;
  assembled: string;
  score: number;
  reasons: string[];
  rejected: boolean;
  rejectionReasons: string[];
  similarity: number;
}

export interface RawStudioTitleCandidate {
  id: string;
  text: string;
  archetype: string;
  support?: string;
  supportId?: string;
}

export interface RawStudioIntroCandidate {
  id: string;
  hook: string;
  lead: string;
  archetype: string;
}

export interface RawContentStudioCandidates {
  titles: RawStudioTitleCandidate[];
  intros: RawStudioIntroCandidate[];
}

export interface ContentStudioContext {
  brief?: EditorialBrief | null;
  draft?: { title: string; bodyMd: string };
  primaryQuery: string;
  entity: string | { canonicalName: string; aliases?: readonly string[] };
  intent: string;
  angle: string;
  assignedTitleArchetype: string;
  assignedIntroArchetype: string;
  /**
   * 서술 각도 프로필(narrative-archetypes.ts). 이전 버전은 여기에 `experienceProfile`과
   * 그것을 납작하게 펼친 필드 5개(`experienceId`·`experienceOutcome`…)를 함께 받았는데,
   * 같은 값을 두 경로로 받으면서 한쪽만 채워지는 사고가 있었다. 프로필 하나로 줄였다.
   */
  narrativeProfile?: {
    id?: string;
    stance?: string;
    signals?: readonly string[];
    sourceAxes?: readonly string[];
    introDirection?: string;
    avoidPhrases?: readonly string[];
  };
  narrativeArchetype?: string;
  recentSnapshots: readonly RecentTitleIntroSnapshot[];
}

export interface ContentStudioSelection {
  schemaVersion: 1;
  appliedContentHash?: string;
  model: string;
  /** 제목 미선정 시 작가 원문을 보존한다. 조립 문구로 대체하지 않는다. */
  fallback: boolean;
  fallbackReason: string | null;
  titles: StudioTitleCandidate[];
  intros: StudioIntroCandidate[];
  selectedTitleId: string | null;
  selectedTitle: string | null;
  selectedTitleArchetype: string | null;
  selectedIntroId: string | null;
  selectedIntro: string | null;
  selectedIntroArchetype: string | null;
}

export type GenerationChoices = ContentStudioSelection;

export interface SelectedStudioPair {
  title: StudioTitleCandidate;
  intro: StudioIntroCandidate;
  score: number;
}

export interface SelectedStudioTitle {
  title: StudioTitleCandidate;
  score: number;
}

const MAX_XML_BYTES = 30 * 1024;

// 후보는 완성 원고의 금지 정규식에 더해 과장·낚시 표현도 보수적으로 차단한다.
const HYPE_WORDS = /(?:무조건|반드시|절대|보장|누구나|최고의?|필수템|인생템|대박|떡상|폭등|초대박)/i;

function isOverclaim(text: string): boolean {
  return OVERCLAIM_RE.test(text) || HYPE_WORDS.test(text);
}
// 낚시성 제목. `모르면 손해`·`지금 당장`은 금융 광고 블로그의 상투구라 특히 피한다.
//
// **`비밀`을 목록에서 뺐다.** 벤치마크 240편의 제목 축 하나가 "이유·비밀·속사정"이고
// 실측 18.3%다(docs/benchmark-finance-blog.md §4-5). `제도 설계의 비밀`처럼 속사정을
// 가리키는 정상 용법이라 여기 남겨두면 그 축의 후보가 전부 탈락한다.
const CLICKBAIT = /(?:충격|소름|절대\s*(?:보지|하지|가입하지|사지)|모르면\s*손해|지금\s*당장|서두르세요|경악|난리)/i;
const MARKUP = /(?:^|\n)\s{0,3}(?:#{1,6}\s|```|~~~|:::)|!\[[^\]]*\]\(|\[[^\]]+\]\([^)]*\)|<\/?[a-z][^>]*>|\*\*|__/i;
// 도입 후보에 들어오면 안 되는 것들.
//
// **인사말은 이제 조립기가 붙이지 않고 아예 쓰지 않는다**(brand.ts 참고). 그래서 기준이
// "특정 문구 세 줄"에서 **인사말류 전반**으로 바뀌었다 — 상수가 없어졌으므로 문구를
// 대조할 수 없고, 모델은 지우면 다시 만들어 넣는다(실측: 프롬프트에서 §4-1로 금지한 뒤에도
// `안녕하세요, 오늘은`으로 시작하는 후보가 나왔다). 첫 인상 문구와 자기소개를 함께 막는다.
const INTRO_FORBIDDEN = new RegExp(
  [
    String.raw`안녕하[세십]`,
    String.raw`반갑습니다`,
    String.raw`찾아주셔서\s*감사`,
    String.raw`(?:^|\n)\s*##(?:\s|$)`,
    "```",
    "~~~",
    String.raw`!\[[^\]]*\]\(`,
  ].join("|")
);

function decodeXml(value: string): string {
  if (value.includes("<") || value.includes("]]>")) throw new Error("XML text의 특수 문자는 escape해야 합니다.");
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/.test(value)) throw new Error("지원하지 않는 XML entity입니다.");
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, entity: string) => {
    if (!entity.startsWith("#")) return ({ amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" })[entity]!;
    const code = entity.startsWith("#x") ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    if (![9, 10, 13].includes(code) && !(code >= 0x20 && code <= 0xD7FF) &&
        !(code >= 0xE000 && code <= 0xFFFD) && !(code >= 0x10000 && code <= 0x10FFFF)) {
      throw new Error("유효하지 않은 XML 문자입니다.");
    }
    return String.fromCodePoint(code);
  });
}

function parseAttributes(source: string, allowed: readonly string[]): Record<string, string> {
  const attributes: Record<string, string> = {};
  let cursor = 0;
  const pattern = /\s+([A-Za-z][\w-]*)\s*=\s*("[^"]*"|'[^']*')/gy;
  while (cursor < source.length) {
    pattern.lastIndex = cursor;
    const match = pattern.exec(source);
    if (!match) throw new Error("잘못된 XML attribute입니다.");
    const name = match[1];
    if (!allowed.includes(name) || attributes[name] != null) throw new Error(`허용되지 않거나 중복된 attribute: ${name}`);
    if (match[2].includes("<")) throw new Error("XML attribute의 꺾쇠는 escape해야 합니다.");
    attributes[name] = decodeXml(match[2].slice(1, -1));
    cursor = pattern.lastIndex;
  }
  return attributes;
}

function assertCandidateText(value: string, label: string): void {
  if (!value || MARKUP.test(value)) throw new Error(`${label}에 markdown/html을 사용할 수 없습니다.`);
  if ((label === "title" || label === "hook") && /\r|\n/.test(value)) throw new Error(`${label}은 한 줄이어야 합니다.`);
}

function normalizedDuplicateKey(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ko-KR").replace(/[\s\p{P}\p{S}]+/gu, "");
}

// lead를 **한 문단으로 이어 붙인다.** 방향이 예전과 반대다 — 이전 `normalizeLeadLines()`는
// 줄 수가 부족하면 문장 단위로 쪼개 줄을 늘렸다. 지금은 모델이 줄을 나눠 보내도 공백으로
// 합쳐 한 줄로 만든다. 문장마다 줄을 바꾸지 않는 것이 계약이므로(§3), 여기서 쪼개진 줄이
// 남으면 발행문에 그대로 빈 줄이 생긴다.
function normalizeLeadParagraph(lead: string): string {
  return lead.split("\n").map((line) => line.trim()).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

function parseIntroBody(body: string): { hook: string; lead: string } {
  const match = body.match(/^\s*<hook>([\s\S]*?)<\/hook>\s*<lead>([\s\S]*?)<\/lead>\s*$/);
  if (!match) throw new Error("intro는 hook과 lead를 이 순서로 한 번씩 포함해야 합니다.");
  const hook = decodeXml(match[1].trim());
  const lead = normalizeLeadParagraph(decodeXml(match[2].trim()));
  assertCandidateText(hook, "hook");
  assertCandidateText(lead, "lead");
  if (INTRO_FORBIDDEN.test(`${hook}\n${lead}`)) throw new Error("intro candidate에 인사말, H2, fence 또는 이미지를 넣을 수 없습니다.");
  return { hook, lead };
}

export function parseContentStudioXml(raw: string): RawContentStudioCandidates {
  if (new TextEncoder().encode(raw).byteLength > MAX_XML_BYTES) throw new Error("candidates XML은 30KB 이하여야 합니다.");
  if (/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(raw)) throw new Error("유효하지 않은 XML 문자입니다.");
  if (/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?|<!DOCTYPE/i.test(raw)) {
    throw new Error("주석, CDATA, 선언 및 DOCTYPE은 허용되지 않습니다.");
  }
  let trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:xml)?\s*\n([\s\S]*?)\n```$/i);
  if (fenced) trimmed = fenced[1].trim();
  const root = trimmed.match(/^<candidates\s+version=(['"])1\1>([\s\S]*)<\/candidates>$/);
  if (!root) throw new Error('root는 version="1"인 candidates여야 합니다.');
  const content = root[2];
  const titles: RawStudioTitleCandidate[] = [];
  const intros: RawStudioIntroCandidate[] = [];
  const ids = new Set<string>();
  const titleTexts = new Set<string>();
  const introTexts = new Set<string>();
  const node = /\s*<([A-Za-z][\w-]*)([^>]*)>([\s\S]*?)<\/\1>/gy;
  let cursor = 0;
  while (cursor < content.length) {
    node.lastIndex = cursor;
    const match = node.exec(content);
    if (!match) {
      if (content.slice(cursor).trim()) throw new Error("root 내부의 외부 text 또는 잘못된 tag는 허용되지 않습니다.");
      break;
    }
    const [whole, tag, attributeSource, body] = match;
    if (match.index !== cursor || !["title", "intro"].includes(tag)) throw new Error(`허용되지 않는 tag 또는 외부 text: ${tag}`);
    const attrs = parseAttributes(attributeSource, tag === "title" ? ["id", "archetype", "support", "supportId"] : ["id", "archetype"]);
    if (!attrs.id || !attrs.archetype) throw new Error(`${tag}에는 id와 archetype이 필요합니다.`);
    if (ids.has(attrs.id)) throw new Error(`중복 candidate id: ${attrs.id}`);
    ids.add(attrs.id);
    if (tag === "title") {
      if (attrs.supportId !== undefined && (attrs.support !== undefined || !attrs.supportId.trim())) {
        throw new Error("supportId는 비어 있지 않아야 하며 support와 함께 제출할 수 없습니다.");
      }
      if (!TITLE_ARCHETYPES.includes(attrs.archetype as typeof TITLE_ARCHETYPES[number])) throw new Error(`지원하지 않는 title archetype: ${attrs.archetype}`);
      const text = decodeXml(body.trim());
      assertCandidateText(text, "title");
      const key = normalizedDuplicateKey(text);
      if (titleTexts.has(key)) throw new Error("정규화 후 중복된 title입니다.");
      titleTexts.add(key);
      titles.push({ id: attrs.id, text, archetype: attrs.archetype,
        ...(attrs.support !== undefined ? { support: attrs.support } : {}),
        ...(attrs.supportId !== undefined ? { supportId: attrs.supportId } : {}) });
    } else {
      if (!INTRO_ARCHETYPES.includes(attrs.archetype as typeof INTRO_ARCHETYPES[number])) throw new Error(`지원하지 않는 intro archetype: ${attrs.archetype}`);
      const { hook, lead } = parseIntroBody(body);
      const key = normalizedDuplicateKey(`${hook}\n${lead}`);
      if (introTexts.has(key)) throw new Error("정규화 후 중복된 intro입니다.");
      introTexts.add(key);
      intros.push({ id: attrs.id, hook, lead, archetype: attrs.archetype });
    }
    cursor += whole.length;
  }
  if (titles.length < 1 || titles.length > 12) throw new Error("title candidate는 1~12개여야 합니다.");
  if (intros.length > 5) throw new Error("intro candidate는 0~5개여야 합니다.");
  return { titles, intros };
}

// 도입 = 확인된 답·관련 사건(hook) + 조건·의미를 더하는 문단(lead) **두 덩이.**
//
// **인사말 3줄이 앞에서 사라졌다(2026-08-13, brand.ts 참고).** 첫 문장부터 독자에게 필요한 내용이다.
// 그래서 `hook`이 글의 맨 앞이고, 대표 이미지도 그 뒤에 들어간다
// (naver-worker.splitIntroAfterFirstBlock).
export function assembleCanonicalIntro(hook: string, lead: string): string {
  return `${hook}\n\n${lead}`;
}

// 도입이 차지하는 문단 덩이 수. hook · lead 두 덩이다(assembleCanonicalIntro).
const INTRO_BLOCK_COUNT = 2;

// 빈 줄로 갈린 문단 덩이의 줄 범위.
//
// **도입 경계를 H2가 아니라 문단으로 잡는다.** 이전 구현(`findFirstH2OutsideFences`)은
// 첫 H2를 못 찾으면 null을 반환했는데, 새 골격에는 소제목이 아예 없어서
// (docs/benchmark-finance-blog.md §3-1: 벤치마크 20편의 소제목 0건) **모든 초안에서**
// null이 됐다 — `replaceBodyIntro()`가 매번 던져 초안이 통째로 폐기되는 자리였다.
function blockRanges(lines: readonly string[]): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  let start = -1;
  for (let index = 0; index < lines.length; index++) {
    const filled = lines[index].trim().length > 0;
    if (filled && start < 0) start = index;
    if (!filled && start >= 0) {
      ranges.push({ start, end: index - 1 });
      start = -1;
    }
  }
  if (start >= 0) ranges.push({ start, end: lines.length - 1 });
  return ranges;
}

// 도입부가 끝나는 줄 번호. **글 앞에서 두 덩이**가 도입이다.
//
// 인사말이 없어진 뒤로 기점을 찾을 필요가 없어졌다 — 예전에는 인사말 덩이를 찾아 거기서
// 세 덩이를 셌고, 못 찾으면 앞에서 세 덩이로 폴백했다. 지금은 폴백 경로가 유일한 경로다.
// 본문이 비었을 때만 null이다.
function introEndLine(lines: readonly string[]): number | null {
  const ranges = blockRanges(lines);
  if (ranges.length === 0) return null;
  return ranges[Math.min(INTRO_BLOCK_COUNT, ranges.length) - 1].end;
}

/**
 * 본문 앞머리의 도입부. 글 앞에서 **두 덩이**(hook + lead)를 돌려준다.
 * 본문이 비었을 때만 null이다 — 이전처럼 "H2가 없으면 null"이 아니다.
 */
export function extractBodyIntro(bodyMd: string): string | null {
  const lines = bodyMd.replace(/\r\n?/g, "\n").split("\n");
  const end = introEndLine(lines);
  return end == null ? null : lines.slice(0, end + 1).join("\n").trim();
}

/**
 * 도입을 비교·저장용으로 정규화한다(개행 통일 + 앞뒤 공백 제거).
 *
 * **이전 이름은 `stripCanonicalGreeting()`이었고 인사말 3줄을 잘라내는 일을 했다.**
 * 인사말이 사라져(brand.ts) 잘라낼 대상이 없어졌지만 함수 자체는 남긴다 — 유사도 비교와
 * 스냅샷 저장이 같은 정규화를 지나야 하고, 한쪽만 개행을 통일하면 같은 도입이 다르게
 * 비교된다. 이름만 하는 일에 맞게 바꿨다.
 */
export function normalizeIntroForCompare(intro: string): string {
  return intro.replace(/\r\n?/g, "\n").trim();
}

function normalizedText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ko-KR").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function tokens(value: string): string[] {
  return normalizedText(value).split(/\s+/).filter(Boolean);
}

function trigrams(value: string): Set<string> {
  const compact = normalizedDuplicateKey(value);
  if (compact.length <= 3) return new Set(compact ? [compact] : []);
  const result = new Set<string>();
  for (let index = 0; index <= compact.length - 3; index++) result.add(compact.slice(index, index + 3));
  return result;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (!left.size && !right.size) return 1;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection++;
  return intersection / (left.size + right.size - intersection);
}

export function textSimilarity(left: string, right: string): number {
  const tokenScore = jaccard(new Set(tokens(left)), new Set(tokens(right)));
  const trigramScore = jaccard(trigrams(left), trigrams(right));
  return Number((tokenScore * 0.45 + trigramScore * 0.55).toFixed(4));
}

// 기존 기록의 제목 형식 조회용이다. 현재 제목 선정에는 사용하지 않는다.
export function formulaSignature(value: string): string {
  const text = normalizedText(value);
  const markers = [
    /\d+(?:일|주|개월|년|월)/.test(text) ? "PERIOD" : "",
    /\d+가지|\d+단계/.test(text) ? "COUNT" : "",
    // 후속 점검 각도. 이전 버전은 여기가 `후기|해보니|가입해|받아보니`(REVIEW)였는데
    // 1인칭 경험을 금지한 뒤로는 그 제목이 애초에 나오지 않아 마커가 죽은 코드가 됐다.
    // 벤치마크의 `A/S` 축(docs/benchmark-finance-blog.md §4-5, 실측 8.3%)으로 교체했다.
    /그 뒤|이후|후속|근황|다시 보|재점검/.test(text) ? "FOLLOWUP" : "",
    // 혜택·수익 각도. 금융에서는 금리·수익률·공제액이 "효능"의 자리를 차지한다.
    /금리|이자|수익률|혜택|공제|환급|절세|우대/.test(text) ? "BENEFIT" : "",
    // 위험·주의 각도. 손실·불이익·가산세가 "부작용"의 자리다.
    /주의|위험|손실|불이익|함정|가산세|실수|놓치/.test(text) ? "CAUTION" : "",
    /원인|이유|배경/.test(text) ? "CAUSE" : "",
    /방법|신청|절차|서류|계산법|하는 법/.test(text) ? "METHOD" : "",
    /비교|차이|어디가|보다/.test(text) ? "COMPARE" : "",
    // 자격·요건 각도 — 금융 검색의 큰 축인데 건강엔 대응물이 없어 새로 만든 마커다.
    /조건|자격|요건|대상|한도|기준/.test(text) ? "ELIGIBILITY" : "",
    // 전망·시나리오 각도. 단정을 피한 "지금 어디까지 왔나" 류 제목이 여기 걸린다.
    /전망|추이|흐름|시황|앞으로/.test(text) ? "OUTLOOK" : "",
    /왜|어떻게|할까|될까|\?/.test(value) ? "QUESTION" : "",
    /처음|초보|사회초년생/.test(text) ? "BEGINNER" : "",
    /수수료|비용|세금|납입액/.test(text) ? "COST" : "",
  ].filter(Boolean);
  return markers.length ? markers.join("|") : "PLAIN";
}

function entityNames(context: ContentStudioContext): string[] {
  return typeof context.entity === "string"
    ? [context.entity]
    : [context.entity.canonicalName, ...(context.entity.aliases ?? [])];
}

/**
 * 후보 문장이 이 글의 실체를 가리키는가.
 *
 * ⚠️ **패턴어를 뺀 뒤에 비율을 잰다.** 실체 이름에는 `금통위 일정`·`전세대출 조건`처럼
 * 뒤에 패턴어(`일정`·`조건`·`방법`)가 붙어 오는 경우가 많다. 그걸 소재 토큰으로 세면
 * 2토큰 실체에서 임계 0.6이 **양쪽 다 있어야 참**이 되고, 실체의 알맹이를 정확히 집은
 * 후보가 패턴어 한 개 때문에 탈락한다.
 *
 * 실측(2026-08-16, topic 7 `금통위 일정`): 모델이 낸 도입 5개가 전부
 * `hook must contain the entity or keyword tokens`로 탈락했다. 탈락한 hook은
 * `8월 13일 한은 금통위 본회의가 비통방으로 열렸다.` — **§4-2가 요구하는 날짜+주체+무슨 일**
 * 그 자체였고, `일정` 대신 `본회의`라고 썼다는 것이 유일한 차이였다. 제목 12개 중 8개도
 * 같은 이유로 `entity is required`였다. 그래서 폴백 템플릿이 선택되고, 정보가 0인 도입
 * 두 문단이 형태 검사를 모두 통과한 채 발행 직전까지 갔다(draft 8·10).
 *
 * 패턴어 판정은 `topic-dedupe.ts`의 `WEAK_TOKENS`를 그대로 쓴다. 목록을 여기 복제하면
 * 두 판단이 갈라지고, 갈라진 쪽이 바로 이 버그다.
 */
function containsEntity(value: string, context: ContentStudioContext): boolean {
  const valueCompact = normalizedDuplicateKey(value);
  const valueTokens = tokens(value);
  return entityNames(context).some((name) => {
    const entityCompact = normalizedDuplicateKey(name);
    if (!entityCompact) return false;
    if (valueCompact.includes(entityCompact)) return true;
    const entityTokens = tokens(name);
    // 패턴어만으로 이뤄진 실체(`금리`, `조건`)는 소재 토큰이 남지 않으므로 원래 목록을
    // 그대로 쓴다 — 그때는 패턴어가 그 실체의 알맹이다.
    const strongTokens = entityTokens.filter((token) => !WEAK_TOKENS.has(token));
    const judged = strongTokens.length > 0 ? strongTokens : entityTokens;
    if (judged.length > 1) {
      const matched = judged.filter((token) => valueTokens.includes(token)).length;
      if (matched / judged.length >= 0.6) return true;
    } else if (judged.length === 1) {
      if (valueTokens.includes(judged[0])) return true;
    }
    return valueTokens.some((token) => token.length >= 4 && entityCompact.startsWith(normalizedDuplicateKey(token)));
  });
}

function keywordCoverage(value: string, query: string): number {
  const valueTokens = new Set(tokens(value));
  const queryTokens = tokens(query);
  if (!queryTokens.length) return 0;
  if (queryTokens.length === 1 && queryTokens[0].length > 12) {
    const longQuery = queryTokens[0];
    if ([...valueTokens].some((token) => token.length >= 8 && (longQuery.startsWith(token) || token.startsWith(longQuery)))) {
      return 1;
    }
  }
  return queryTokens.filter((token) => valueTokens.has(token) || normalizedText(value).includes(token)).length / queryTokens.length;
}

function maxSimilarity(value: string, recent: readonly string[]): number {
  return recent.reduce((maximum, item) => Math.max(maximum, textSimilarity(value, item)), 0);
}

// 기존 의도 분류를 읽는 소비자용이며 제목 선정 가점은 아니다.
export const INTENT_TERMS: Record<string, string[]> = {
  benefit: ["금리", "혜택", "공제", "환급", "우대"],
  risk: ["위험", "주의", "손실", "리스크", "함정"],
  cause: ["원인", "이유", "배경", "영향", "뜻"],
  how_to: ["방법", "신청", "절차", "서류", "계산"],
  eligibility: ["자격", "조건", "대상", "한도", "요건"],
  // `review`("후기·리뷰·해보니")를 `impact`로 교체했다. 1인칭 경험을 금지한 뒤로는
  // 그 의도 자체가 지어낸 경험을 요구하게 됐다(topic-universe.ts의 ANGLES와 같은 이유).
  impact: ["파급", "영향", "여파", "부담", "가계"],
  comparison: ["비교", "차이", "선택", "어디가"],
  seasonal: ["연말정산", "만기", "납부", "일정", "분기"],
  outlook: ["전망", "추이", "시나리오", "앞으로", "흐름"],
  general: [],
};

export function titleSupportParagraphs(draft: ContentStudioContext["draft"]): string[] {
  if (!draft?.bodyMd.trim()) return [];
  let fence: string | null = null;
  let quote = false;
  let sourceTail = false;
  const paragraphs: string[] = [];
  for (const part of draft.bodyMd.split(/\r?\n\s*\r?\n/)) {
    const paragraph = part.trim();
    if (!paragraph) continue;
    let excluded = false;
    for (const line of part.split(/\r?\n/)) {
      const marker = line.replace(/^(?:\s*>\s?)+/, "").trim().match(/^(`{3,}|~{3,})(.*)$/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
        excluded = true;
        continue;
      }
      if (fence) { excluded = true; continue; }
      if (/^\s*:::quote\b/.test(line)) { quote = true; excluded = true; continue; }
      if (/^\s*:::\s*$/.test(line)) { quote = false; excluded = true; continue; }
      if (quote) { excluded = true; continue; }
      const plainLine = line.replace(/[*_`]/g, "");
      if (/^\s*(?:#{1,6}\s*)?(?:출처|자료\s*출처|참고(?:\s*(?:자료|문헌|링크))?|sources?|references?)\s*(?:[:：]|$)/i.test(plainLine)) sourceTail = true;
      if (sourceTail || /^(?: {4}|\t)|^\s*(?:#{1,6}\s|>|:::|(?:출처|자료|참고)\s*[:：]|[-*+]\s|\d+[.)]\s|\|)/.test(line) ||
          /https?:\/\/|!\[|<\/?[a-z]|`/i.test(line)) excluded = true;
    }
    // 출처 줄을 잘라낸 나머지를 새 문단으로 인증하지 않는다.
    if (excluded || !/[가-힣a-z]/i.test(paragraph) ||
        /^\[?(?:(?:source|excerpt|support|requirement)[_-][\w-]+|p\d+(?:-[\da-f]+)?)\]?(?:\s|$)/i.test(paragraph) ||
        normalizedDuplicateKey(paragraph) === normalizedDuplicateKey(draft.title)) continue;
    paragraphs.push(paragraph);
  }
  return paragraphs;
}

function bodySupportPassages(draft: ContentStudioContext["draft"]): Set<string> {
  const segmenter = new Intl.Segmenter("ko", { granularity: "sentence" });
  const passages = new Set<string>();
  for (const original of titleSupportParagraphs(draft)) {
    const paragraph = original.replace(/\r\n?/g, "\n");
    passages.add(paragraph);
    for (const { segment } of segmenter.segment(paragraph)) passages.add(segment.trim());
  }
  return passages;
}

// 수치와 단위를 한 묶음으로 비교한다. %와 %p, 원과 억원, 부호를 서로 바꾸지 않는다.
const TITLE_QUANTITY = /[+\-−]?\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:%\s*(?:p|포인트)|퍼센트포인트|퍼센트|%|[a-z]+|[십백천만억조]+\s*(?:원|달러|명|가구|건|주|배)?|개월|포인트|제곱미터|평|㎡|원|달러|년|월|일|주|명|가구|건|회|개|가지|단계|배|세|시간|분|초))?/gi;

function supportTokens(value: string): string[] {
  const filler = new Set(["왜", "어떻게", "무엇", "어떤", "얼마", "얼마나", "언제", "어디", "누가", "누구", "할까", "될까", "있는가", "되는가", "인가", "것", "수"]);
  return [...new Set(tokens(value.replace(TITLE_QUANTITY, " ")).map((token) => {
    // 어근·부정은 남기고 제한된 서술형/관형형만 맞춘다. 일반 어미 제거는 명사까지 훼손한다.
    if (/(?:않는|않는다)$/.test(token)) return token.replace(/않(?:는|는다)$/, "않다");
    if (/(?:받는|받는다)$/.test(token)) return token.replace(/받(?:는|는다)$/, "받다");
    if (/(?:된|되는|된다)$/.test(token)) return token.replace(/(?:된|되는|된다)$/, "되다");
    if (token === "아니라" || token === "아니다") return "아니다";
    if (token.endsWith("한도")) return token;
    const stem = token.replace(/(?:에서는|으로는|에서|까지|부터|보다|으로|은|는|이|가|을|를|의|에|와|과|도|만|로)$/, "");
    return stem.length >= 2 ? stem : token;
  }).map((token) => token === "요건" ? "조건" : token).filter((token) => !filler.has(token)))];
}

function supportedToken(token: string, passageTokens: readonly string[]): boolean {
  return passageTokens.some((word) => word === token || (word.startsWith(token) &&
    /^(?:이다|이다가|이고|이며|인|인지|인가|했다|한다|하는|하면|하며|한|할|하다|됐다|된다|되는|된|될|되다)$/.test(word.slice(token.length))));
}

// 방향·변경·확정 표현의 명백한 충돌만 잡는다. 주체·시점·인과 전체의 의미 검증은 아니다.
function titleClaimMismatch(title: string, support: string): boolean {
  const directions = [
    /인상|상승|증가|확대|상향|오르|올랐|오른|늘었|늘어|늘어난/,
    /인하|하락|감소|축소|하향|내렸|내린|내려|낮아|줄었|줄어|줄어든/,
    /동결|유지|변동\s*없|변화\s*없|그대로/,
    /변경|개정|전환|바뀌|바뀐|달라/,
    /폐지|종료|중단/,
    /신설|도입/,
    /확정/,
    /시행/,
    /적용/,
  ];
  const negated = /(?:하지|되지|한\s*것이|된\s*것이)?\s*(?:않|못|아니|없)|불가|미정|미확정/;
  const tentative = /검토|논의|예정|계획|추진|가능성|전망|예상|미정|미확정/;
  // 계좌 이체의 조건부 비인출 판정을 조건 없는 결론으로 줄이지 않는다.
  if (/조건|요건|예외/.test(support) && /인출(?:로|이)?\s*(?:보지\s*않|아니)/.test(title) &&
      !/조건|요건|예외|여부|확인|개시\s*전|\d+\s*(?:년|월|일|세|개월)\s*(?:이상|이후|이전)/.test(title)) return true;
  // 대상·지급처럼 방향 동사가 없는 명사형 제목도 본문의 명시적 부정을 지우면 안 된다.
  if (negated.test(support) && !negated.test(title)) return true;
  for (const direction of directions) {
    const titleMatch = direction.exec(title);
    if (!titleMatch) continue;
    const supportMatches = [...support.matchAll(new RegExp(direction.source, "g"))];
    const titleNegative = negated.test(title.slice(titleMatch.index).split(/[,!?。]|(?<!\d)\.(?!\d)|지만|으나/)[0]);
    if (!supportMatches.some((match) => {
      const clause = support.slice(match.index).split(/[,!?。]|(?<!\d)\.(?!\d)|지만|으나/)[0];
      const supportNegative = negated.test(clause);
      return titleNegative === supportNegative && (tentative.test(title) || !tentative.test(clause));
    })) return true;
  }
  return false;
}

export function scoreTitleCandidates(
  candidates: readonly RawStudioTitleCandidate[] | readonly StudioTitleCandidate[],
  context: ContentStudioContext
): StudioTitleCandidate[] {
  const passages = bodySupportPassages(context.draft);
  const questionTokens = supportTokens(context.brief?.question || context.primaryQuery);
  return candidates.map((candidate) => {
    const reasons: string[] = [];
    const rejectionReasons: string[] = [];
    // ID 해석은 생성 응답 경계에서만 한다. 직접 채점·재채점으로 미해석 ID를 승인하지 않는다.
    if (candidate.supportId !== undefined) rejectionReasons.push("supportId는 서버에서 현재 본문의 support로 해석해야 합니다");
    const entityPresent = containsEntity(candidate.text, context);
    const coverage = keywordCoverage(candidate.text, context.primaryQuery);
    const similarity = maxSimilarity(candidate.text, context.recentSnapshots.map((item) => item.title));
    const support = candidate.support?.replace(/\r\n?/g, "\n").trim() ?? "";
    const grounded = support.length > 0 && passages.has(support) &&
      normalizedDuplicateKey(support) !== normalizedDuplicateKey(context.draft?.title ?? "");
    const titleTokens = supportTokens(candidate.text);
    const passageTokens = grounded ? supportTokens(support) : [];
    const bodyCoverage = titleTokens.length ? titleTokens.filter((token) => supportedToken(token, passageTokens)).length / titleTokens.length : 0;
    const questionCoverage = questionTokens.length ? questionTokens.filter((token) => supportedToken(token, titleTokens)).length / questionTokens.length : 0;
    // 점수는 통과 후보의 순서만 정한다. 근거 미확인을 점수로 상쇄하지 않는다.
    const score = Math.max(0, Math.round(bodyCoverage * 50 + questionCoverage * 50 - similarity * 20));
    reasons.push(`본문 어휘 대응 ${Math.round(bodyCoverage * 100)}%`, `질문 어휘 대응 ${Math.round(questionCoverage * 100)}%`, `최근 제목 유사도 ${similarity}`);
    if (!context.draft?.bodyMd.trim()) rejectionReasons.push("본문이 없어 제목 근거를 확인할 수 없습니다");
    if (!support) rejectionReasons.push("본문 근거 support가 필요합니다");
    else if (!grounded) rejectionReasons.push("support는 제목·출처 목록이 아닌 본문의 온전한 문장 또는 문단이어야 합니다");
    if (!titleTokens.length || bodyCoverage === 0) rejectionReasons.push("제목의 핵심 어휘가 본문 근거와 연결되지 않습니다");
    const unsupported = titleTokens.filter((token) => !supportedToken(token, passageTokens));
    if (unsupported.length) rejectionReasons.push(`본문 근거에 없는 제목 어휘: ${unsupported.join(", ")}`);
    const quantities = (value: string) => [...value.normalize("NFKC").matchAll(TITLE_QUANTITY)].map((match) => match[0].replace(/[\s,]/g, "").toLowerCase());
    const supportQuantities = new Set(quantities(support));
    if (quantities(candidate.text).some((quantity) => !supportQuantities.has(quantity))) rejectionReasons.push("제목의 수치·단위가 본문 근거와 일치하지 않습니다");
    if (quantities(candidate.text).length) {
      // 단일·반복 수치도 바로 앞 항목명을 맞춘다. 원금의 금액을 이자로 옮겨 쓰면 안 된다.
      const labeledQuantities = (text: string) => {
        const normalized = text.normalize("NFKC");
        const matches = [...normalized.matchAll(TITLE_QUANTITY)];
        const products = new Set(["예금", "적금", "파킹통장", "대출", "계좌", "상품"]);
        const labelTokens = (value: string) => tokens(value).flatMap(supportTokens)
          .filter((token) => !["연", "월", "총", "약", "최대", "최소"].includes(token));
        const labelOf = (parts: string[]) => {
          // '원금 합계'와 '이자 합계'를 같은 항목으로 합치지 않는다.
          while (parts.length > 1 && ["합계", "총액", "금액", "총합"].includes(parts.at(-1)!)) parts.pop();
          const last = parts.at(-1);
          const modifier = parts.at(-2);
          return last && modifier && ["기본", "우대", "세전", "세후"].includes(modifier)
            ? modifier + last : last;
        };
        let previousEnd = 0;
        return matches.map((match, index) => {
          // 반복 항목명도 순서대로 남겨 수치에 가장 가까운 이름을 고른다.
          const prefix = normalized.slice(previousEnd, match.index);
          let before = labelOf(labelTokens(prefix));
          // '공제율은 월세액의 15%'만 바로 붙은 비율 술어로 연결한다. 다른 절·항목으로 넓히지 않는다.
          const ratePredicate = prefix.match(/(?:^|\s)((?:(?:기본|우대|세전|세후)\s*)?(?:세액공제율|공제율|세율|금리|이율))(?:은|는|이|가)\s+[가-힣]+의\s*$/);
          if (/%$/.test(match[0].trim()) && ratePredicate) before = ratePredicate[1].replace(/\s/g, "");
          previousEnd = match.index + match[0].length;
          const after = labelTokens(normalized.slice(previousEnd, matches[index + 1]?.index).split(/[.!?,;]|(?:이다|이고|이며)(?:\s|$)/)[0]);
          let label = before;
          if (!before || products.has(before)) {
            // 수치가 앞선 명사형 제목은 상품명 다음의 첫 항목으로 연결한다.
            const item = after.findIndex((token) => !products.has(token));
            if (item >= 0) label = labelOf(after.slice(item, item + (["기본", "우대", "세전", "세후"].includes(after[item]) ? 2 : 1)));
            else if (!label) label = after[0];
          }
          // '근로자 15% 공제'는 뒤의 공제가 비율 항목이다. 앞에 수수료·원금 등 항목이 있으면 바꾸지 않는다.
          if (/%$/.test(match[0].trim()) && ["공제", "세액공제", "공제율"].includes(after[0] ?? "") &&
              (!before || products.has(before) || ["근로자", "가입자", "대상자"].includes(before))) label = "공제율";
          return { label, implicitRate: !!label && products.has(label) && after.every((token) => products.has(token)),
            quantity: match[0].replace(/[\s,]/g, "").toLowerCase() };
        });
      };
      const sourceItems = labeledQuantities(support);
      if (labeledQuantities(candidate.text).some((item) =>
        !sourceItems.some((source) => source.quantity === item.quantity && (source.label === item.label ||
          (item.implicitRate && /%$/.test(item.quantity) && /^(?:기본|우대|세전|세후)?(?:금리|이율)$/.test(source.label ?? "")))))) {
        rejectionReasons.push("제목의 수치가 가리키는 항목을 본문에서 확인할 수 없습니다");
      }
    }
    if (grounded && titleClaimMismatch(candidate.text, support)) rejectionReasons.push("제목의 방향·변경·확정 표현이 본문 근거와 일치하지 않습니다");
    if (!candidate.text.trim() || /\r|\n/.test(candidate.text)) rejectionReasons.push("title must be nonempty and on one line");
    if (!entityPresent && coverage === 0) rejectionReasons.push("title must contain the entity or keyword tokens");
    if (isOverclaim(candidate.text)) rejectionReasons.push("overclaim");
    if (CLICKBAIT.test(candidate.text)) rejectionReasons.push("clickbait");
    if (FABRICATED_EXPERIENCE_RE.test(candidate.text)) rejectionReasons.push("fabricated experience");
    if (IMAGE_POINTING_RE.test(candidate.text)) rejectionReasons.push("image pointing");
    if (MARKUP.test(candidate.text)) rejectionReasons.push("markdown/html");
    return {
      id: candidate.id, text: candidate.text, archetype: candidate.archetype,
      ...(candidate.support !== undefined ? { support: candidate.support } : {}),
      ...(candidate.supportId !== undefined ? { supportId: candidate.supportId } : {}),
      score, reasons, rejected: rejectionReasons.length > 0,
      rejectionReasons, similarity,
    };
  });
}

// 저장된 도입 후보의 조회·진단용이다. 새 선정 경로에서는 도입을 고르지 않는다.
export function scoreIntroCandidates(
  candidates: readonly RawStudioIntroCandidate[] | readonly StudioIntroCandidate[],
  context: ContentStudioContext
): StudioIntroCandidate[] {
  return candidates.map((candidate) => {
    const reasons: string[] = [];
    const rejectionReasons: string[] = [];
    const assembled = assembleCanonicalIntro(candidate.hook, candidate.lead);
    // 실체·검색어는 hook과 lead를 **합쳐서** 본다. hook만 보면 "2026년 8월 12일, 한국은행
    // 금통위가 기준금리를 발표했다"처럼 §4-2가 요구하는 날짜·주체·사건 문장이 검색어를
    // 안 담았다는 이유로 탈락하고, lead에서 바로 실체를 짚는 정상 도입이 버려진다.
    const introText = `${candidate.hook}\n${candidate.lead}`;
    const entityPresent = containsEntity(introText, context);
    const coverage = keywordCoverage(introText, context.primaryQuery);
    const similarity = maxSimilarity(
      normalizeIntroForCompare(assembled),
      context.recentSnapshots.map((item) => normalizeIntroForCompare(item.intro))
    );
    const score = Math.max(0, Math.round(coverage * 100 - similarity * 20));
    reasons.push(`검색어 대응 ${Math.round(coverage * 100)}%`, `최근 도입 유사도 ${similarity}`);
    if (!entityPresent && coverage === 0) rejectionReasons.push("hook must contain the entity or keyword tokens");
    // lead는 비어 있지 않은 **한 문단**이다. 문장 수·길이는 판정하지 않는다.
    // 파서를 거치지 않은 후보도 같은 형태를 지킨다.
    if (!candidate.lead.trim()) rejectionReasons.push("lead must not be empty");
    if (/\r|\n/.test(candidate.lead)) rejectionReasons.push("lead must be a single paragraph without line breaks");
    if (!candidate.hook.trim() || /\r|\n/.test(candidate.hook)) rejectionReasons.push("hook must be nonempty and on one line");
    if (INTRO_FORBIDDEN.test(`${candidate.hook}\n${candidate.lead}`)) rejectionReasons.push("intro contains greeting, H2, fence, or image syntax");
    if (isOverclaim(`${candidate.hook}\n${candidate.lead}`)) rejectionReasons.push("overclaim");
    if (CLICKBAIT.test(`${candidate.hook}\n${candidate.lead}`)) rejectionReasons.push("clickbait");
    if (FABRICATED_EXPERIENCE_RE.test(introText)) rejectionReasons.push("fabricated experience");
    if (IMAGE_POINTING_RE.test(introText)) rejectionReasons.push("image pointing");
    if (MARKUP.test(introText)) rejectionReasons.push("markdown/html");
    const avoided = context.narrativeProfile?.avoidPhrases?.filter((phrase) => phrase && `${candidate.hook}\n${candidate.lead}`.includes(phrase)) ?? [];
    if (avoided.length > 0) rejectionReasons.push(`avoided narrative phrase: ${avoided.join(", ")}`);
    return {
      id: candidate.id, hook: candidate.hook, lead: candidate.lead, archetype: candidate.archetype,
      assembled, score: Math.max(0, Math.min(100, score)), reasons,
      rejected: rejectionReasons.length > 0, rejectionReasons, similarity,
    };
  });
}

export function selectContentStudio(
  titleCandidates: readonly RawStudioTitleCandidate[] | readonly StudioTitleCandidate[],
  _introCandidates: readonly RawStudioIntroCandidate[] | readonly StudioIntroCandidate[],
  context: ContentStudioContext
): SelectedStudioTitle | null {
  const title = scoreTitleCandidates(titleCandidates, context).filter((candidate) => !candidate.rejected).sort((left, right) =>
    right.score - left.score || left.similarity - right.similarity || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  )[0];
  return title ? { title, score: title.score } : null;
}

function summarizeRejections(titles: readonly StudioTitleCandidate[]): string {
  if (!titles.length) return "제목 후보 없음";
  return [...new Set(titles.flatMap((candidate) => candidate.rejectionReasons))].join(" / ");
}

export function createContentStudioSelection(
  candidates: RawContentStudioCandidates | { titles: readonly StudioTitleCandidate[]; intros: readonly StudioIntroCandidate[] } | null,
  context: ContentStudioContext,
  model: string,
  fallbackReason: string | null = null
): GenerationChoices {
  const titles = candidates ? scoreTitleCandidates(candidates.titles, context) : [];
  const intros = candidates ? scoreIntroCandidates(candidates.intros, context) : [];
  const selected = candidates && fallbackReason == null ? selectContentStudio(titles, intros, context) : null;
  // 후보가 없거나(호출 실패·XML 파싱 실패) 전부 탈락했으면 **아무것도 고르지 않는다.**
  // 탈락 진단은 reason에 실어 둔다 — `titles`/`intros`에 채점 결과가 그대로 남으므로
  // "왜 전부 떨어졌나"를 편집 화면에서 볼 수 있다(예전에는 폴백 후보로 덮어써서 사라졌다).
  const reason = fallbackReason
    ?? (candidates == null
      ? "candidate generation unavailable"
      : selected
        ? null
        : `검증을 통과한 제목 후보 없음: ${summarizeRejections(titles)}`);
  return {
    schemaVersion: 1, model, fallback: selected == null, fallbackReason: selected ? null : reason,
    titles, intros,
    selectedTitleId: selected?.title.id ?? null,
    selectedTitle: selected?.title.text ?? null,
    selectedTitleArchetype: selected?.title.archetype ?? null,
    selectedIntroId: null,
    selectedIntro: null,
    selectedIntroArchetype: null,
  };
}

// 기존 저장 도입을 명시적으로 적용하는 소비자용이다. 현재 자동 선정에서는 호출하지 않는다.
// 빈 본문에는 보존된 도입만 반환해 기존 저장 자료를 잃지 않는다.
export function replaceBodyIntro(bodyMd: string, assembledIntro: string): string {
  const intro = assembledIntro.replace(/\r\n?/g, "\n");
  const lines = bodyMd.replace(/\r\n?/g, "\n").split("\n");
  const end = introEndLine(lines);
  let rest = end == null ? lines : lines.slice(end + 1);
  rest = dropRepeatedIntroLines(rest, intro);
  return `${intro}\n\n${rest.join("\n").trimStart()}`.trimEnd();
}

/**
 * 교체한 도입과 **같은 문장**으로 시작하는 본문 앞부분을 걷어낸다.
 *
 * 왜 필요한가: 작가가 도입을 몇 덩이로 쪼갤지는 초안마다 다르다. `INTRO_BLOCK_COUNT = 2`로
 * 앞 두 덩이만 자르면, 작가가 도입을 세 덩이로 쓴 초안에서 세 번째 덩이가 본문 첫 문단으로
 * 살아남아 같은 문장이 두 번 나온다(실측: 문장마다 줄을 바꾸던 시절 lead의 2~4번째 문장이
 * 그대로 세 번 더 반복돼 발행 직전까지 갔다).
 *
 * `INTRO_BLOCK_COUNT`를 늘려 해결할 수는 없다 — 고정 수를 키우면 반대로 도입을 짧게 쓴
 * 초안에서 **본문 첫 문단을 잘라먹는다.** 그래서 개수가 아니라 **내용 일치**로 자른다.
 *
 * 앞에서 연속으로 일치하는 동안만 지운다. 중간에 다른 문장이 나오면 멈춘다 — 본문 뒤쪽에서
 * 같은 표현이 다시 나오는 것은 정상적인 재언급이고, 그걸 지우면 문맥이 끊긴다.
 *
 * **줄이 아니라 문장 단위로 모은다.** lead가 한 문단(한 줄)이 된 뒤로 줄 단위 비교로는
 * 작가가 그 문단을 문장별로 쪼갠 경우를 못 잡는다 — 줄 하나(4문장)와 줄 하나(1문장)는
 * 다른 문자열이다. 문장으로 쪼개 두면 두 형태 모두 걸린다.
 */
function dropRepeatedIntroLines(rest: readonly string[], intro: string): string[] {
  const introSentences = new Set(
    intro
      .split("\n")
      .flatMap((line) => line.split(/(?<=[.!?。])\s*/))
      .map((sentence) => normalizedText(sentence))
      .filter((sentence) => sentence.length > 0)
  );
  if (introSentences.size === 0) return [...rest];
  let index = 0;
  while (index < rest.length) {
    const line = rest[index].trim();
    if (line.length === 0) {
      index++;
      continue;
    }
    if (!introSentences.has(normalizedText(line))) break;
    index++;
  }
  // 앞의 빈 줄까지 함께 넘긴다(위 루프가 빈 줄을 통과시켜 index가 문장 뒤에서 멈춘다).
  return [...rest.slice(index)];
}
