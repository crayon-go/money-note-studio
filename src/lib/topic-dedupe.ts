// 근접 중복 주제 차단 — 유사문서 필터 방어의 1차 게이트.
//
// 배경: 앞선 블로그 감사에서 같은 소재의 근접 중복이 12쌍+ 발행되어 네이버 유사문서
// 판정 리스크가 확인됐다. 프롬프트의 "각도 바꾸면 허용" 정책과 반복 피로도 감점뿐이라
// 하드 차단이 없었다. 이 모듈은 제목·키워드의 토큰 겹침으로 근접 중복을 판정해
// 주제 선정 단계에서 탈락시킨다.
//
// 판정 기준(보수적 — 진짜 중복만 자르고 인접 소재는 허용):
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

// candidate가 existing 중 하나와 근접 중복이면 해당 매치를 반환, 아니면 null.
export function findNearDuplicate(candidate: DedupeCandidate, existing: DedupeCandidate[]): DedupeMatch | null {
  const candKeyword = candidate.keyword ? normalizeForDedupe(candidate.keyword).replace(/ /g, "") : null;
  const candTokens = dedupeTokens(candidate.title);

  for (const ex of existing) {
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
