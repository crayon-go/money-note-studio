import { OVERCLAIM_RE } from "./content-quality";
import { INTRO_ARCHETYPES, TITLE_ARCHETYPES } from "./topic-universe";
// 패턴어 목록. `topic-dedupe.ts`는 import가 없는 순수 모듈이라 클라이언트 번들
// 경계(edit/[id]/page.tsx → content-studio.ts)를 넘지 않는다.
import { WEAK_TOKENS } from "./topic-dedupe";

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
  model: string;
  /**
   * 모델 후보가 하나도 채택되지 못했다는 표시. **폴백 문구는 없다(2026-09-09).**
   *
   * 예전에는 이 플래그가 서면 `buildFallbackStudioCandidates()`의 조립 문장이 제목과 도입
   * 두 문단을 대신했다 — `○○, 여기까지 온 배경부터 짚어보면` + `○○은 조건과 기준이 자료마다
   * 다르게 정리돼 있다. 영향 경로는 자료마다 기준이 다르다…`. 발행 75편 중 35편(47%)이 그
   * 문장으로 시작했고, 제목 꼬리 8개가 블로그 목록에서 반복됐다. 소재와 무관한 문장을
   * 본문 맨 앞에 박는 경로 자체를 없앴다. 지금은 폴백이면 `selected*`가 전부 null이고
   * **작가가 쓴 제목·도입이 그대로 남는다.**
   */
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

const MAX_XML_BYTES = 30 * 1024;

// 제목·인트로 후보에서 걸러낼 과장 표현.
//
// 두 층으로 본다:
//   ① OVERCLAIM_RE — content-quality.ts와 **공유**한다. 초안 채점(-45)과 후보 심사가 같은
//      기준이어야 스튜디오가 뽑은 제목이 품질 검사에서 감점되는 모순이 안 생긴다.
//   ② HYPE_WORDS — 제목에만 적용하는 추가 층. 결합형이 아니어도 제목에 들어가면 안 되는
//      단어들이다. 본문 전체에 -45를 주기엔 과하지만(문맥에 따라 정상 문장일 수 있다),
//      후보는 버리고 다른 걸 고르면 되므로 제목 단계에선 엄하게 잡는 게 싸다.
//      `보장`을 넣은 이유: "원금 보장"이 아니어도 금융 제목의 "보장"은 거의 항상 과장이다.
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
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-f]+;)/i.test(value)) throw new Error("지원하지 않는 XML entity입니다.");
  return value
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) => ({
    amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'",
  })[entity] ?? _);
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

// 도입 lead의 문장 수 계약.
//
// **줄 수 계약(3~5줄)에서 문장 수 계약(2~4문장)으로 바뀌었다(2026-08-13).** 예전에는
// 한 줄 = 한 문장 = 한 문단이었는데, 그 모양으로 발행해 보니 문장이 하나씩 떨어진 메모
// 목록으로 읽혔다(markdown.ts 위쪽 주석). 지금 lead는 **문단 하나**이고 그 안에 2~4문장이
// 줄바꿈 없이 들어간다(DRAFT_SYSTEM_PROMPT §3과 같은 계약이다).
//
// **이 상수가 유일한 출처다.** 이전 버전은 생성 프롬프트가 "정확히 4~6개"라고 말하고
// 채점기는 4~7을 봤다 — 계약이 어긋난 채로 컴파일과 테스트가 통과했다.
export const LEAD_SENTENCE_MIN = 2;
export const LEAD_SENTENCE_MAX = 4;

// 문장 수를 센다. 한국어 종결부호(`.`·`?`·`!`)로만 자른다 — 마지막 문장에 부호가 없어도
// 한 문장으로 센다(모델이 종결부호를 빼먹는 경우가 있다).
export function countSentences(text: string): number {
  return text
    .split(/(?<=[.!?。])\s*/)
    .map((sentence) => sentence.trim())
    .filter(Boolean).length;
}

// 제목 길이 계약. 벤치마크 240편의 제목 중앙값이 29자다
// (docs/benchmark-finance-blog.md §2). 가점 구간을 그 중앙값을 감싸는 25~32로 잡고,
// 탈락 하한·상한은 그보다 넉넉히 둔다(짧은 고유명사형·긴 `(feat …)`형이 둘 다 유효하다).
//
// **anthropic.ts:219의 `<title>궁금증을 여는 제목 (25~32자)`와 같은 숫자여야 한다.**
// 이전에는 프롬프트가 25~32를 요구하고 채점기는 18~30에 가점을 줘서, 프롬프트를 잘 따른
// 31~32자 제목이 오히려 6점을 못 받았다.
export const TITLE_PREFERRED_MIN = 25;
export const TITLE_PREFERRED_MAX = 32;
export const TITLE_HARD_MIN = 16;
export const TITLE_HARD_MAX = 42;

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
    const attrs = parseAttributes(attributeSource, ["id", "archetype"]);
    if (!attrs.id || !attrs.archetype) throw new Error(`${tag}에는 id와 archetype이 필요합니다.`);
    if (ids.has(attrs.id)) throw new Error(`중복 candidate id: ${attrs.id}`);
    ids.add(attrs.id);
    if (tag === "title") {
      if (!TITLE_ARCHETYPES.includes(attrs.archetype as typeof TITLE_ARCHETYPES[number])) throw new Error(`지원하지 않는 title archetype: ${attrs.archetype}`);
      const text = decodeXml(body.trim());
      assertCandidateText(text, "title");
      const key = normalizedDuplicateKey(text);
      if (titleTexts.has(key)) throw new Error("정규화 후 중복된 title입니다.");
      titleTexts.add(key);
      titles.push({ id: attrs.id, text, archetype: attrs.archetype });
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
  if (titles.length < 8 || titles.length > 12) throw new Error("title candidate는 8~12개여야 합니다.");
  if (intros.length < 3 || intros.length > 5) throw new Error("intro candidate는 3~5개여야 합니다.");
  return { titles, intros };
}

// 도입 = 사건 제시(hook) + 도입 문단(lead) **두 덩이.**
//
// **인사말 3줄이 앞에서 사라졌다(2026-08-13, brand.ts 참고).** 글은 첫 문장부터 사건이다.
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
 * 본문 앞머리의 도입부. 글 앞에서 **두 덩이**(사건 제시 + 도입 문단)를 돌려준다.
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

// 제목의 "공식"(어떤 각도로 썼는가)을 지문으로 뽑는다. 최근 제목과 지문이 같으면
// scoreTitleCandidates가 -12를 준다 — 소재만 갈아끼운 같은 틀의 제목이 반복되는 걸 막는 장치다.
//
// ⚠️ **금융 어휘로 매칭되지 않으면 이 감점이 조용히 죽는다.** 모든 제목이 `PLAIN`으로
// 수렴해 지문이 항상 같아지는 게 아니라(그건 오히려 전부 감점된다) — 실제로는 마커가 하나도
// 안 붙어 `PLAIN` 대 `PLAIN` 비교가 되면서 **서로 다른 틀의 제목까지 중복으로 몰린다.**
// 어느 쪽이든 다양성 신호가 망가지므로 어휘를 좁히지 않는다.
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

function containsAny(value: string, candidates: readonly string[]): boolean {
  const normalized = normalizedText(value).replace(/\s/g, "");
  return candidates.some((candidate) => normalized.includes(normalizedText(candidate).replace(/\s/g, "")));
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

function addReason(reasons: string[], condition: boolean, score: number, label: string): number {
  if (!condition) return 0;
  reasons.push(`${label} +${score}`);
  return score;
}

// 키는 TopicIntent(topic-strategy.ts) 10개와 같은 집합이어야 한다.
// export하는 이유는 그 일치를 테스트로 고정하기 위함이다 — 키가 빠지면 예외 없이
// `[intent]` 폴백으로 새고, 그 의도의 제목 후보만 intent 가점(+5)을 영구히 못 받는다.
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

export function scoreTitleCandidates(
  candidates: readonly RawStudioTitleCandidate[] | readonly StudioTitleCandidate[],
  context: ContentStudioContext
): StudioTitleCandidate[] {
  const queryTokens = tokens(context.primaryQuery);
  return candidates.map((candidate) => {
    const reasons: string[] = [];
    const rejectionReasons: string[] = [];
    const length = [...candidate.text.trim()].length;
    const entityPresent = containsEntity(candidate.text, context);
    const coverage = keywordCoverage(candidate.text, context.primaryQuery);
    const similarity = maxSimilarity(candidate.text, context.recentSnapshots.map((item) => item.title));
    let score = 28;
    score += addReason(reasons, entityPresent, 20, "entity");
    if (coverage > 0) {
      const keywordScore = Math.round(coverage * 14);
      score += keywordScore;
      reasons.push(`keyword token ${keywordScore >= 0 ? "+" : ""}${keywordScore}`);
    }
    score += addReason(reasons, candidate.archetype === context.assignedTitleArchetype, 10, "assigned archetype");
    score += addReason(reasons, containsAny(candidate.text, INTENT_TERMS[context.intent] ?? [context.intent]), 5, "intent");
    score += addReason(reasons, containsAny(candidate.text, tokens(context.angle)), 5, "angle");
    score += addReason(reasons, length >= TITLE_PREFERRED_MIN && length <= TITLE_PREFERRED_MAX, 6, "preferred length");
    if (similarity >= 0.72) { score -= 26; reasons.push("recent similarity -26"); }
    else if (similarity >= 0.5) { score -= 14; reasons.push("recent similarity -14"); }
    const signature = formulaSignature(candidate.text);
    const formulaRepeated = context.recentSnapshots.some((item) => formulaSignature(item.title) === signature);
    if (formulaRepeated) { score -= 12; reasons.push("recent formula -12"); }
    if (/왜\s*좋을까.*찾는\s*이유|\d+대\s*\d+대.*찾는\s*이유/.test(candidate.text)) {
      score -= 14;
      reasons.push("generic formula -14");
    }
    if (length < TITLE_HARD_MIN || length > TITLE_HARD_MAX) {
      rejectionReasons.push(`title length must be ${TITLE_HARD_MIN}~${TITLE_HARD_MAX} characters`);
    }
    // 실체 이름 **또는** 검색어 토큰 중 하나는 있어야 한다. 예전에는 실체가 없으면 곧바로
    // 탈락(`entity is required`)이었고, 그게 발행 제목 절반이 폴백 꼬리로 나간 첫째 원인이었다
    // (실측 2026-09-09: 탈락 사유 대부분이 이 한 줄). 검색어 토큰이 들어간 제목은 소재를
    // 가리키고 있으므로 실체 표기가 달라도 통과시킨다. 둘 다 없으면 그 글의 제목이 아니다.
    if (!entityPresent && coverage === 0) rejectionReasons.push("title must contain the entity or keyword tokens");
    if (isOverclaim(candidate.text)) rejectionReasons.push("overclaim");
    if (CLICKBAIT.test(candidate.text)) rejectionReasons.push("clickbait");
    if (MARKUP.test(candidate.text)) rejectionReasons.push("markdown/html");
    if (!queryTokens.length) reasons.push("empty primary query");
    return {
      id: candidate.id, text: candidate.text, archetype: candidate.archetype,
      score: Math.max(0, Math.min(100, score)), reasons, rejected: rejectionReasons.length > 0,
      rejectionReasons, similarity,
    };
  });
}

// 서술 각도가 실제로 이행됐는지 볼 어휘. `signals`는 본문에 나타나야 하는 표지,
// `sourceAxes`는 딛어야 하는 근거 축이다(narrative-archetypes.ts).
//
// 이전 버전은 같은 값을 `experienceProfile`과 납작하게 펼친 필드 5개로 이중 수신했고,
// 한쪽만 채워지면 가점이 조용히 0이 됐다. 프로필 하나만 본다.
function narrativeSignals(context: ContentStudioContext): string[] {
  return [
    ...(context.narrativeProfile?.signals ?? []),
    ...(context.narrativeProfile?.sourceAxes ?? []),
    context.narrativeProfile?.id,
    context.narrativeProfile?.stance,
    context.narrativeArchetype,
  ].filter((value): value is string => Boolean(value));
}

export function scoreIntroCandidates(
  candidates: readonly RawStudioIntroCandidate[] | readonly StudioIntroCandidate[],
  context: ContentStudioContext
): StudioIntroCandidate[] {
  const previewCounts = new Map<string, number>();
  for (const candidate of candidates) {
    const preview = normalizedText(candidate.hook).split(/\s+/).slice(0, 3).join(" ");
    previewCounts.set(preview, (previewCounts.get(preview) ?? 0) + 1);
  }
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
    const leadSentences = countSentences(candidate.lead);
    const signalCount = narrativeSignals(context).filter((signal) => containsAny(`${candidate.hook}\n${candidate.lead}`, [signal])).length;
    const similarity = maxSimilarity(
      normalizeIntroForCompare(assembled),
      context.recentSnapshots.map((item) => normalizeIntroForCompare(item.intro))
    );
    const preview = normalizedText(candidate.hook).split(/\s+/).slice(0, 3).join(" ");
    let score = 27;
    score += addReason(reasons, entityPresent, 16, "hook entity");
    if (coverage > 0) {
      const keywordScore = Math.round(coverage * 12);
      score += keywordScore;
      reasons.push(`hook keyword +${keywordScore}`);
    }
    score += addReason(reasons, candidate.archetype === context.assignedIntroArchetype, 10, "assigned archetype");
    score += addReason(reasons, leadSentences >= LEAD_SENTENCE_MIN && leadSentences <= LEAD_SENTENCE_MAX, 10, "lead sentences");
    if (signalCount) {
      const signalScore = Math.min(10, signalCount * 3);
      score += signalScore;
      reasons.push(`narrative signal +${signalScore}`);
    }
    if ((previewCounts.get(preview) ?? 0) === 1) { score += 4; reasons.push("scroll preview variation +4"); }
    else { score -= 7; reasons.push("repeated scroll preview -7"); }
    if (similarity >= 0.72) { score -= 25; reasons.push("recent similarity -25"); }
    else if (similarity >= 0.5) { score -= 13; reasons.push("recent similarity -13"); }
    if (!entityPresent || coverage === 0) rejectionReasons.push("hook must contain the entity or keyword tokens");
    // lead는 **한 문단**이라 줄바꿈이 있으면 계약 위반이다(§3). `normalizeLeadParagraph()`가
    // 파서 경로에서 이미 합치지만, 테스트가 직접 만든 후보는 그 경로를 안 지난다.
    if (candidate.lead.includes("\n")) rejectionReasons.push("lead must be a single paragraph without line breaks");
    if (leadSentences < LEAD_SENTENCE_MIN || leadSentences > LEAD_SENTENCE_MAX) {
      rejectionReasons.push(`lead must have ${LEAD_SENTENCE_MIN}~${LEAD_SENTENCE_MAX} sentences`);
    }
    if (INTRO_FORBIDDEN.test(`${candidate.hook}\n${candidate.lead}`)) rejectionReasons.push("intro contains greeting, H2, fence, or image syntax");
    if (isOverclaim(`${candidate.hook}\n${candidate.lead}`)) rejectionReasons.push("overclaim");
    if (CLICKBAIT.test(`${candidate.hook}\n${candidate.lead}`)) rejectionReasons.push("clickbait");
    const avoided = context.narrativeProfile?.avoidPhrases?.filter((phrase) => phrase && `${candidate.hook}\n${candidate.lead}`.includes(phrase)) ?? [];
    if (avoided.length > 0) rejectionReasons.push(`avoided narrative phrase: ${avoided.join(", ")}`);
    return {
      id: candidate.id, hook: candidate.hook, lead: candidate.lead, archetype: candidate.archetype,
      assembled, score: Math.max(0, Math.min(100, score)), reasons,
      rejected: rejectionReasons.length > 0, rejectionReasons, similarity,
    };
  });
}

function pairCoherence(title: StudioTitleCandidate, intro: StudioIntroCandidate, context: ContentStudioContext): number {
  const lexical = textSimilarity(title.text, `${intro.hook} ${intro.lead}`) * 6;
  const assigned = title.archetype === context.assignedTitleArchetype && intro.archetype === context.assignedIntroArchetype ? 4 : 0;
  return Math.min(10, lexical + assigned);
}

export function selectContentStudio(
  titleCandidates: readonly RawStudioTitleCandidate[] | readonly StudioTitleCandidate[],
  introCandidates: readonly RawStudioIntroCandidate[] | readonly StudioIntroCandidate[],
  context: ContentStudioContext
): SelectedStudioPair | null {
  const titles = scoreTitleCandidates(titleCandidates, context).filter((candidate) => !candidate.rejected && candidate.score >= 55);
  const intros = scoreIntroCandidates(introCandidates, context).filter((candidate) => !candidate.rejected && candidate.score >= 55);
  const pairs: SelectedStudioPair[] = [];
  for (const title of titles) for (const intro of intros) {
    pairs.push({ title, intro, score: title.score * 0.55 + intro.score * 0.35 + pairCoherence(title, intro, context) });
  }
  return pairs.sort((left, right) =>
    right.score - left.score ||
    (left.title.similarity + left.intro.similarity) - (right.title.similarity + right.intro.similarity) ||
    left.title.id.localeCompare(right.title.id) || left.intro.id.localeCompare(right.intro.id)
  )[0] ?? null;
}



/**
 * 모델 후보가 전부 탈락했을 때 왜 그랬는지 한 줄로 요약한다.
 *
 * 점수 미달(rejected는 아닌데 55점을 못 넘김)과 규칙 위반(rejectionReasons)을 구분해서
 * 적는다 — 전자는 프롬프트에 신호를 더 넣어야 하고, 후자는 규칙을 프롬프트에 명시해야
 * 하는 다른 문제다. 최고 점수를 함께 남겨 "얼마나 모자랐나"를 보이게 한다.
 */
function summarizeRejections(
  titles: readonly StudioTitleCandidate[],
  intros: readonly StudioIntroCandidate[]
): string {
  const describe = (label: string, candidates: readonly { score: number; rejected: boolean; rejectionReasons: string[] }[]) => {
    if (candidates.length === 0) return `${label} 후보 없음`;
    const violations = [...new Set(candidates.flatMap((candidate) => candidate.rejectionReasons))];
    const best = Math.max(...candidates.map((candidate) => candidate.score));
    const parts = [`${label} ${candidates.length}개 최고 ${best}점`];
    if (violations.length > 0) parts.push(`위반: ${violations.join(" / ")}`);
    return parts.join(" · ");
  };
  return `${describe("title", titles)} | ${describe("intro", intros)}`;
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
        : `candidate score threshold not met — ${summarizeRejections(titles, intros)}`);
  return {
    schemaVersion: 1, model, fallback: selected == null, fallbackReason: selected ? null : reason,
    titles, intros,
    selectedTitleId: selected?.title.id ?? null,
    selectedTitle: selected?.title.text ?? null,
    selectedTitleArchetype: selected?.title.archetype ?? null,
    selectedIntroId: selected?.intro.id ?? null,
    selectedIntro: selected?.intro.assembled ?? null,
    selectedIntroArchetype: selected?.intro.archetype ?? null,
  };
}

/**
 * 초안의 도입부를 스튜디오가 고른 도입으로 교체한다.
 *
 * **던지지 않는다.** 이전 버전은 `fence가 닫히지 않았습니다`·`fence 밖 H2가 없습니다` 두
 * 예외를 갖고 있었고, 소제목을 안 쓰는 새 골격에서는 후자가 **모든 초안에서** 터져
 * draft-generation.ts:261이 초안을 통째로 버렸다. 도입 경계를 못 잡으면 앞에 붙이는 편이
 * 안전하다 — 도입이 두 번 나오는 초안은 편집 화면에서 눈에 보이지만, 폐기된 초안은
 * "생성 실패"로만 보인다.
 */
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
