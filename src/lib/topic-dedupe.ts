import type { EditorialBrief } from "./topic-editorial";

// 근접 중복 주제 차단 — 유사문서 필터 방어의 1차 게이트.
//
// 배경: 앞선 블로그 감사에서 같은 소재의 근접 중복이 12쌍+ 발행되어 네이버 유사문서
// 판정 리스크가 확인됐다. 프롬프트의 "각도 바꾸면 허용" 정책과 반복 피로도 감점뿐이라
// 하드 차단이 없었다. 이 모듈은 제목·키워드의 토큰 겹침으로 근접 중복을 판정해
// 주제 선정 단계에서 탈락시킨다.
//
// 브리프가 양쪽에 있으면 독자 질문·답변 범위를 먼저 본다. 구버전 비교 기준은 유지한다:
//   1) 정규화 키워드 완전 일치 → 중복
//   2) 제목 소재 토큰(패턴어 제외) 겹침 3개 이상 → 중복 (사실상 같은 제목 수준)
// 같은 소재라도 각도가 다르면(청약통장 자격 vs 청약통장 해지) 중복이 아니다 —
// 소재 토큰 2개 겹침은 허용한다.

// 조사·형식어 등 변별력 없는 토큰. "금리", "신청방법", "나는 해당될까" 같은 제목
// 패턴어는 소재가 달라도 반복되므로("파킹통장 금리" vs "정기예금 금리") 소재 토큰으로
// 세지 않는다.
//
// ⚠️ **금융 패턴어를 여기 넣지 않으면 중복 판정이 반대로 과해진다.** 금융 제목은
// `조건·신청·방법·금리·한도`가 거의 모든 글에 들어가므로, 이것들이 strong 토큰으로
// 남으면 "전세대출 신청 방법 조건"과 "주담대 신청 방법 조건"이 strongOverlap >= 3으로
// 묶여 **정상 주제가 차단**된다. 크래시가 아니라 "주제가 안 나온다"로 나타난다.
//
// **export하는 이유**는 `content-studio.ts`의 `containsEntity()`도 같은 구분이 필요하기
// 때문이다. 그쪽에서 자체 목록을 두면 두 판단이 조용히 갈라진다 — 여기서 `일정`을
// 패턴어로 보면서 저쪽에서 소재로 보면, `금통위 일정`이라는 실체가 `금통위 본회의`라고
// 쓴 후보를 인식하지 못한다. 실제로 그렇게 됐다(2026-08-16, 아래 참조).
export const WEAK_TOKENS = new Set([
  "금리", "이자", "수익률", "조건", "자격", "요건", "대상", "한도", "방법", "신청",
  "신청방법", "가입", "가입방법", "해지", "절차", "서류", "이유", "원인", "배경",
  "추천", "종류", "정리", "총정리", "가지", "때", "법", "팁", "주의", "주의점",
  "하는법", "계산", "계산법", "좋은", "유리한", "불리한", "전망", "추이", "흐름",
  "될까", "좋을까", "해도", "해야", "정말", "도움될까", "처음", "하는", "받는",
  "오래", "쓰는", "고르는", "고르", "종류별", "장단점", "비교", "차이", "기준",
  "자꾸", "자주", "계속", "직장인", "초보", "초보자", "사회초년생",
  "법과", "시기", "일정", "후기", "리뷰", "알아보기", "알아봐요", "확인", "체크",
]);

export interface DedupeCandidate {
  title: string;
  keyword: string | null;
  id?: number;
  published?: boolean;
  status?: string;
  brief?: EditorialBrief | null;
}

export interface DedupeMatch {
  existingTitle: string;
  reason: string;
}

export function normalizeForDedupe(s: string): string {
  return s
    .toLowerCase()
    .replace(/[,.!?~·'"“”‘’()[\]{}:;]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// 어절 끝 조사를 벗겨 어간을 맞춘다("이유와"/"이유", "조건과"/"조건").
// 형태소 분석 없이 접미 1~2자 제거의 근사 — 3자 이상 어절에만 적용해
// "예금"·"청약" 같은 짧은 명사가 "예"·"청"으로 깎이는 오탐을 막는다.
const PARTICLE_RE = /(?:와|과|은|는|이|가|을|를|의|에|로|도|만|에서|까지|부터|보다|하고)$/;

function stripParticle(token: string): string {
  if (token.length < 3) return token;
  const stripped = token.replace(PARTICLE_RE, "");
  return stripped.length >= 2 ? stripped : token;
}

// 2자 이상 토큰만. 숫자 단독("5")·순수 숫자+가지("5가지")는 제외.
export function dedupeTokens(title: string): string[] {
  return normalizeForDedupe(title)
    .split(" ")
    .map(stripParticle)
    .filter((t) => t.length >= 2 && !/^\d+(가지)?$/.test(t));
}

// 소재(강) 토큰 겹침 수 — 패턴어(WEAK_TOKENS)는 세지 않는다.
// "전세대출 신청 방법 조건" vs "주담대 신청 방법 조건"처럼 패턴만 같은 글이
// 서로 중복 판정되는 오탐을 막고, 소재가 실제로 겹칠 때만 차단한다.
function strongOverlap(a: string[], b: string[]): number {
  const setB = new Set(b);
  let count = 0;
  for (const token of new Set(a)) {
    if (setB.has(token) && !WEAK_TOKENS.has(token)) count++;
  }
  return count;
}

// 날짜·대상 독자·질문 말투는 새 답변이 아니다. 자주 쓰는 동의어만 맞추는 순수 어휘 근사다.
function answerTokens(value: string): string[] {
  const normalized = value.toLowerCase()
    .replace(/\b\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?\b/g, " ")
    .replace(/\d+\s*(?:년|월|일|분기|대)/g, " ")
    .replace(/(?:^|\s)(?:오늘|올해|내년|작년|이번|최근|최신|현재|직장인|사회초년생|초보자|초보|은퇴자|청년|독자)(?=\s|[은는이가을를의에]|$)/g, " ")
    .replace(/가입\s*(?:조건|자격|요건|대상)|신청\s*(?:조건|자격|요건|대상)|자격|요건|대상/g, " 자격 ")
    .replace(/중도\s*해지|탈퇴|해약|해지/g, " 해지 ")
    .replace(/신청\s*(?:방법|절차)|가입\s*(?:방법|절차)/g, " 절차 ")
    .replace(/필요\s*서류|구비\s*서류|제출\s*서류/g, " 서류 ")
    .replace(/나이(?=\s|[은는이가을를의]|$)|연령/g, " 연령 ")
    .replace(/비과세/g, " 면세 ")
    .replace(/과세|세금/g, " 세금 ")
    .replace(/어떻게|무엇|어떤|누구|얼마나|얼마|있는가|되는가|인가|할까|될까|하나요|하나(?=\s|[?.]|$)|되나요|있나요|알아보기|살펴보기|관점|중심/g, " ");
  const filler = new Set(["이것", "그것", "해당", "상품", "통장", "경우", "대한", "위한", "확인", "정리", "기준", "방법", "차이", "가능", "한다", "되는", "하는", "필요"]);
  return [...new Set(dedupeTokens(normalized).filter((token) => !filler.has(token)))];
}

function overlapRatio(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const set = new Set(b);
  return a.filter((token) => set.has(token)).length / Math.max(a.length, b.length);
}

// candidate가 existing 중 하나와 근접 중복이면 해당 매치를 반환, 아니면 null.
export function findNearDuplicate(candidate: DedupeCandidate, existing: DedupeCandidate[]): DedupeMatch | null {
  const candKeyword = candidate.keyword ? normalizeForDedupe(candidate.keyword).replace(/ /g, "") : null;
  const candTokens = dedupeTokens(candidate.title);

  // 모델의 변경 주장·URL은 검증이 아니다. 연결된 발행 글은 별도 갱신 검토로만 보낸다.
  if (candidate.brief?.followUp) {
    const previous = existing.find((ex) => ex.id === candidate.brief?.followUp?.previousTopicId &&
      (ex.published === true || ex.status === "published"));
    return previous
      ? { existingTitle: previous.title, reason: "기존 글 갱신/변경 근거 확인 필요" }
      : { existingTitle: "", reason: "후속 글의 기존 발행 주제 참조가 유효하지 않습니다." };
  }

  for (const ex of existing) {
    if (candidate.brief && ex.brief) {
      const question = answerTokens(candidate.brief.question);
      const previousQuestion = answerTokens(ex.brief.question);
      const sameKeyword = Boolean(candKeyword && ex.keyword && candKeyword === normalizeForDedupe(ex.keyword).replace(/ /g, ""));
      const subject = new Set([
        ...dedupeTokens(candidate.keyword ?? ""), ...dedupeTokens(ex.keyword ?? ""),
      ].filter((token) => !WEAK_TOKENS.has(token)));
      const sharedSubject = [...subject].some((token) => question.includes(token) && previousQuestion.includes(token));
      // 주어·대명사만 바뀐 범위를 놓치지 않도록 소재 이름을 제외한 답변도 비교한다.
      const scope = answerTokens(candidate.brief.answerScope.join(" ")).filter((token) => !subject.has(token));
      const previousScope = answerTokens(ex.brief.answerScope.join(" ")).filter((token) => !subject.has(token));
      const questionOverlap = overlapRatio(question, previousQuestion);
      const scopeOverlap = overlapRatio(scope, previousScope);
      if ((sharedSubject && questionOverlap >= 0.5 && scopeOverlap >= 0.6) ||
          (sameKeyword && (scopeOverlap >= 0.6 || !scope.length || !previousScope.length)) ||
          (question.length > 0 && question.join(" ") === previousQuestion.join(" "))) {
        return { existingTitle: ex.title, reason: "독자 질문·답변 범위 중복" };
      }
      // 양쪽 계획이 서로 다른 답변이면 키워드 일치만으로 막지 않는다.
      continue;
    }
    if (candKeyword && ex.keyword) {
      const exKeyword = normalizeForDedupe(ex.keyword).replace(/ /g, "");
      if (exKeyword && exKeyword === candKeyword) {
        return { existingTitle: ex.title, reason: `키워드 일치("${candidate.keyword}")` };
      }
    }
    const exTokens = dedupeTokens(ex.title);
    if (candTokens.length === 0 || exTokens.length === 0) continue;
    const strong = strongOverlap(candTokens, exTokens);
    // 소재 토큰 3개 이상 겹침 = 사실상 같은 제목("새벽+5시+깨는+숙면" 류)만 차단.
    if (strong >= 3) {
      return { existingTitle: ex.title, reason: `소재 토큰 겹침 ${strong}` };
    }
  }
  return null;
}
