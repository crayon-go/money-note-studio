import { dedupeTokens, WEAK_TOKENS } from "./topic-dedupe";
import {
  isBlogCompetitionResult,
  isKeywordVolumeEvidence,
  type BlogCompetitionResult,
  type KeywordVolumeEvidence,
} from "./recommendation-signals";

export interface EditorialBrief {
  kind: "search" | "news";
  reader: string;
  question: string;
  answerScope: string[];
  exclude: string[];
  evidenceNeeded: string[];
  followUp?: { previousTopicId: number; changedAnswer: string; sourceUrl: string | null };
}

export interface RecommendationContext {
  version: 1;
  createdAt: string;
  topic: { title: string; keyword: string; category: string };
  brief: EditorialBrief;
  volume: KeywordVolumeEvidence;
  blogTitles: BlogCompetitionResult;
  sources: { source: string; text: string; detail?: string }[];
}

export interface TopicSuggestion {
  title: string;
  keyword: string;
  category: string;
  difficulty: 1 | 2 | 3;
  rationale?: string;
  brief: EditorialBrief;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\uFFFD");
}

function texts(value: unknown, allowEmpty = false): value is string[] {
  return Array.isArray(value) && (allowEmpty || value.length > 0) && value.every(text);
}

export function isEditorialBrief(value: unknown): value is EditorialBrief {
  if (!record(value) || !["search", "news"].includes(value.kind as string) ||
      !text(value.reader) || !text(value.question) || !texts(value.answerScope) ||
      !texts(value.exclude, true) || !texts(value.evidenceNeeded, true) ||
      Object.keys(value).some((key) => !["kind", "reader", "question", "answerScope", "exclude", "evidenceNeeded", "followUp"].includes(key))) return false;
  if (!("followUp" in value)) return true;
  const follow = value.followUp;
  if (!record(follow) || !Number.isSafeInteger(follow.previousTopicId) || (follow.previousTopicId as number) <= 0 ||
      !text(follow.changedAnswer) || Object.keys(follow).some((key) => !["previousTopicId", "changedAnswer", "sourceUrl"].includes(key))) return false;
  if (follow.sourceUrl === null) return true;
  if (!text(follow.sourceUrl)) return false;
  try {
    return ["https:", "http:"].includes(new URL(follow.sourceUrl).protocol);
  } catch {
    return false;
  }
}

// 금융 일반어·독자·날짜만 겹치는 것은 질문이 검색 소재를 다룬다는 증거가 아니다.
export function hasEditorialKeywordOverlap(question: string, keyword: string): boolean {
  const general = new Set(["금융", "경제", "투자", "주식", "부동산", "재테크", "세금", "대출", "예금", "적금", "상품", "금융상품", "정보", "안내", "독자", "가입자", "고객", "최신", "현재", "올해", "내년"]);
  const substantive = (value: string) => dedupeTokens(value).filter((token) =>
    !WEAK_TOKENS.has(token) && !general.has(token) && !/^\d+(?:년|월|일|대)$/.test(token));
  const questions = substantive(question);
  const keywords = substantive(keyword);
  if (keywords.length === 0) return false;
  const compact = (value: string) => value.toLowerCase().replace(/[\s,.!?·'"“”‘’()[\]{}:;]/g, "");
  return compact(question).includes(compact(keyword)) || keywords.some((token) => questions.includes(token));
}

// 작가가 확정한 제목으로 카드 제목을 맞춰도 독자 질문·관측 신호는 그대로 이어간다.
export function rebindRecommendationTitle(raw: string | null | undefined, title: string): string | null {
  const context = parseRecommendationContext(raw);
  return context ? JSON.stringify({ ...context, topic: { ...context.topic, title } }) : null;
}

export function parseRecommendationContext(raw: string | null | undefined): RecommendationContext | null {
  // NULL만 구버전이다. 빈 문자열·손상 JSON을 구버전으로 숨기면 질문 계약이 사라진다.
  if (raw == null) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("추천 맥락 JSON이 손상되었습니다."); }
  if (!record(value) || value.version !== 1 || !text(value.createdAt) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value.createdAt) || !Number.isFinite(Date.parse(value.createdAt)) ||
      !record(value.topic) || !text(value.topic.title) || !text(value.topic.keyword) || !text(value.topic.category) ||
      !isEditorialBrief(value.brief) || !hasEditorialKeywordOverlap(value.brief.question, value.topic.keyword) ||
       !isKeywordVolumeEvidence(value.volume) || !isBlogCompetitionResult(value.blogTitles) ||
       value.volume.query.replace(/\s+/g, "") !== value.topic.keyword.replace(/\s+/g, "") ||
       value.blogTitles.query.replace(/\s+/g, "") !== value.topic.keyword.replace(/\s+/g, "") ||
      !Array.isArray(value.sources) || !value.sources.every((item) => record(item) && text(item.source) && text(item.text) &&
        (!("detail" in item) || text(item.detail)))) {
    throw new Error("추천 맥락 필드가 유효하지 않습니다.");
  }
  return value as unknown as RecommendationContext;
}

export function parseTopicSuggestions(xml: string): { suggestions: TopicSuggestion[]; rejected: { title: string; reason: string }[] } {
  const suggestions: TopicSuggestion[] = [];
  const rejected: { title: string; reason: string }[] = [];
  // 다음 topic 시작을 경계로 삼아 한 후보가 잘려도 뒤의 정상 후보를 삼키지 않는다.
  for (const match of xml.matchAll(/<topic>([\s\S]*?)(?=<topic>|$)/g)) {
    const block = match[1];
    const pick = (tag: string) => {
      const fields = [...block.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))];
      if (fields.length > 1) throw new Error(`${tag} 중복 필드`);
      return fields[0]?.[1].trim() ?? "";
    };
    let title = "";
    try {
      title = pick("title");
      if (!block.includes("</topic>")) throw new Error("topic 닫는 태그 누락");
      const keyword = pick("keyword");
      const category = pick("category");
      if (![title, keyword, category].every(text)) throw new Error("제목·키워드·카테고리 누락 또는 손상");
      const rawBrief = pick("brief");
      if (rawBrief.includes("\uFFFD")) throw new Error("편집 브리프 문자 손상");
      let brief: unknown;
      try { brief = JSON.parse(rawBrief); } catch { throw new Error("편집 브리프 JSON 누락 또는 손상"); }
      if (!isEditorialBrief(brief)) throw new Error("편집 브리프 필드 누락 또는 손상");
      if (!hasEditorialKeywordOverlap(brief.question, keyword)) throw new Error("질문과 키워드에 같은 구체 소재가 필요합니다. 금융 일반어만 있는 키워드는 더 좁혀주세요.");
      const difficulty = Number(pick("difficulty"));
      if (![1, 2, 3].includes(difficulty)) throw new Error("난이도는 1·2·3이어야 합니다.");
      const rationale = pick("rationale");
      if (rationale.includes("\uFFFD")) throw new Error("추천 근거 문자 손상");
      suggestions.push({ title, keyword, category, difficulty: difficulty as 1 | 2 | 3, ...(rationale ? { rationale } : {}), brief });
    } catch (error) {
      rejected.push({ title, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { suggestions, rejected };
}

export const EDITORIAL_BRIEF_OUTPUT = `<topic>
  <title>청약통장 해지 전에 확인할 납입 이력</title>
  <keyword>청약통장 해지</keyword>
  <category>청약·분양</category>
  <difficulty>1</difficulty>
  <rationale>독자가 결정 전에 확인할 사항</rationale>
  <brief>{"kind":"search","reader":"청약통장 해지를 고민하는 가입자","question":"청약통장을 해지하면 납입 이력은 어떻게 되는가?","answerScope":["해지 후 납입 이력 처리","재가입 시 인정 범위"],"exclude":["주택 가격 전망"],"evidenceNeeded":["해지 후 재가입 시 납입 인정 기준"]}</brief>
</topic>
brief는 version 없는 JSON 객체다. kind는 search 또는 news, reader·question은 비어 있지 않은 문자열, answerScope는 비어 있지 않은 문자열 배열, exclude·evidenceNeeded는 문자열 배열(빈 배열 허용)이다. evidenceNeeded는 글을 쓰며 기준 시점을 밝히거나 단정을 피해야 할 값의 메모다. 기관 이름이나 문서 제목을 채울 의무는 없다.
question에는 keyword의 구체적인 소재를 명시한다. 금융 일반어·날짜·독자만 겹치는 것은 안 된다.
후속 글이면 followUp: {"previousTopicId":발행된 기존 주제 ID,"changedAnswer":"달라졌다고 보는 답변과 확인할 근거","sourceUrl":원문 URL 또는 null}을 추가한다. URL이나 변경 주장 자체는 검증이 아니다.`;

export function buildEditorialBriefPrompt(brief: EditorialBrief): string {
  if (!isEditorialBrief(brief)) throw new Error("편집 브리프 필드가 유효하지 않습니다.");
  return `[편집 브리프: 독자 질문 우선]
${JSON.stringify(brief, null, 2)}
이 브리프는 작성 계획이며 검증된 사실이 아니다. answerScope는 답할 범위, evidenceNeeded는 기준 시점을 밝히거나 단정을 피해야 할 값의 메모이지 확인한 근거가 아니다.
독자 질문·답변 범위·제외 범위가 Blueprint 각도·서술 방향·카테고리의 일반 지시보다 우선한다. 관련 뉴스로 독자 질문을 대체하지 않는다.
${brief.kind === "search"
    ? "검색형은 독자의 상황과 질문에서 시작한다. 현재 날짜나 최신 사건 도입을 강제하지 않으며, 질문과 무관한 뉴스를 끌어오지 않는다."
    : "뉴스형은 확인된 사건과 그 의미에서 시작하되, 날짜·사건·수치를 지어내지 않는다. 확인할 수 없는 사건은 단정하지 않는다."}
followUp.changedAnswer는 미검증 주장이다. sourceUrl이 있다는 이유만으로 답변이 바뀌었다고 단정하지 않는다.
확실하지 않은 내용은 만들지 말고 기준 시점과 확인할 곳을 밝힌다.`;
}
