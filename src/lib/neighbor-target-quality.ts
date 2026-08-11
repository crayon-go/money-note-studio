// 이웃 신청 대상 블로그의 광고성 판별.
//
// 왜 필요한가: 금융 키워드로 네이버 블로그를 검색하면 대출중개·리딩방·유사투자자문
// 업체 블로그가 대량으로 걸린다. 건강 도메인에는 없던 문제다(그쪽은 상품 공동구매 글이
// 문제였고 그건 키워드 단계에서 걸러졌다). 서로이웃은 한 번 맺으면 서로의 피드에 남으므로,
// 이런 블로그와 이웃이 되면 내 블로그 이웃 목록의 성격 자체가 오염된다.
//
// ⚠️ **정상 주제를 광고로 오인하는 게 이 모듈의 유일한 실패 방식이다.**
// `대출`·`청약`·`분양`·`세금`·`개인회생`은 이 블로그가 다루는 정상 소재고
// (금융·재테크::대출·신용관리, 부동산::청약·분양), 그 주제를 쓰는 이웃도 정상이다.
// 그래서 **단어 하나로 판정하지 않는다** — `대출`이 아니라 `대출상담`·`무직자대출`처럼
// **영업 행위가 드러난 결합형**만 본다. 오인하면 오류 없이 "이웃이 안 늘어난다"로만 나타난다.
//
// 구조는 neighbor-template-quality.ts의 RISK_PATTERNS를 그대로 따랐다.

export type TargetRiskLevel = "ok" | "suspect" | "block";

export interface TargetRisk {
  level: TargetRiskLevel;
  reasons: string[];
}

// 한 번만 나와도 광고로 보는 신호. 정보 전달 글에는 나올 이유가 없는 것들만 넣는다.
//   - 연락처 유도(카톡·텔레그램·전화번호)는 정보성 글에 들어가지 않는다.
//   - `리딩`·`작업대출`·`카드깡`은 그 자체로 불법·유사투자자문 영업어다.
const HARD_PATTERNS: { re: RegExp; reason: string }[] = [
  { re: /(리딩방|주식리딩|코인리딩|리딩\s*가입)/, reason: "리딩방 영업" },
  { re: /(작업대출|서류조작|신용조작|대출작업)/, reason: "불법 대출 영업" },
  { re: /(카드깡|현금화\s*업체|소액결제\s*현금)/, reason: "결제 현금화 영업" },
  { re: /(텔레그램|텔레\s*그램|오픈\s*카톡|오픈채팅)/, reason: "외부 채널 유도" },
  { re: /(카톡\s*[:：]?\s*[A-Za-z0-9]{3,}|카카오톡\s*아이디)/, reason: "카톡 아이디 노출" },
  { re: /0\d{1,2}[-.\s]?\d{3,4}[-.\s]?\d{4}/, reason: "전화번호 노출" },
  { re: /(원금\s*보장|확정\s*수익|수익\s*보장|무조건\s*수익)/, reason: "원금·수익 보장 표현" },
  { re: /(토토|배팅|베팅\s*사이트|먹튀)/, reason: "도박 영업" },
];

// 두 글 이상에서 반복되면 광고로 본다. 한 번은 정보성 글일 수 있는 표현들이다.
// (예: "개인회생 후 대출 조건"은 정상 정보 글이지만, 매 글이 그러면 상담 유도 블로그다.)
const SOFT_PATTERNS: { re: RegExp; reason: string }[] = [
  { re: /(대출\s*상담|대출\s*문의|대출\s*가능|대출\s*한도\s*조회|대출\s*중개)/, reason: "대출 상담 유도" },
  { re: /(무직자|주부\s*대출|당일\s*대출|급전|일수|월변|미납자|신용불량)/, reason: "고위험 대출 영업" },
  { re: /(신용회복|채무통합|채무조정|파산\s*상담|개인회생\s*상담)/, reason: "채무 상담 영업" },
  { re: /(종목\s*추천|추천\s*종목|급등주|상한가\s*종목|매수\s*추천|목표가\s*제시)/, reason: "종목 추천" },
  { re: /(수익률?\s*인증|수익\s*공개|계좌\s*인증|수익금\s*후기)/, reason: "수익 인증" },
  { re: /(무료\s*상담|상담\s*신청|지금\s*문의|문의\s*주세요|연락\s*주세요)/, reason: "상담 유도" },
  { re: /(재테크\s*강의|투자\s*강의|수강생\s*모집|비법\s*공개)/, reason: "강의 판매" },
];

// SOFT 신호를 광고로 확정하는 최소 반복 수.
// 2로 두는 근거: 최근 글 3편을 보는데(fetchRecentPosts) 그중 2편이 상담 유도면
// 정보 블로그가 아니다. 1로 낮추면 정상 주제를 쓰는 이웃이 대량으로 탈락한다.
const SOFT_REPEAT_THRESHOLD = 2;

export interface NeighborTargetInput {
  // 최근 글의 제목·요약. 어느 쪽이 어느 글인지는 판정에 쓰지 않으므로 합쳐서 넘겨도 된다.
  // 다만 SOFT 반복 계산이 "몇 편에서 나왔나"이므로 **글 단위로 나눠서** 넘겨야 정확하다.
  texts: string[];
}

export function analyzeNeighborTarget(input: NeighborTargetInput): TargetRisk {
  const texts = input.texts.map((t) => t.trim()).filter(Boolean);
  // 글을 하나도 못 읽었으면 판단 근거가 없다. **보수적으로 통과**시킨다 —
  // 비공개·API 실패로 못 읽은 정상 블로그를 광고로 몰지 않는 게 더 중요하다.
  // (기존 활동 필터도 날짜 조회 실패를 같은 이유로 통과시킨다.)
  if (texts.length === 0) return { level: "ok", reasons: [] };

  const reasons: string[] = [];
  let level: TargetRiskLevel = "ok";

  for (const pattern of HARD_PATTERNS) {
    if (texts.some((text) => pattern.re.test(text))) {
      reasons.push(pattern.reason);
      level = "block";
    }
  }

  for (const pattern of SOFT_PATTERNS) {
    const hits = texts.filter((text) => pattern.re.test(text)).length;
    if (hits === 0) continue;
    reasons.push(pattern.reason);
    if (hits >= SOFT_REPEAT_THRESHOLD) level = "block";
    else if (level === "ok") level = "suspect";
  }

  return { level, reasons: [...new Set(reasons)] };
}

// 신청을 건너뛸지 여부. `suspect`는 통과시킨다 — 정상 주제 한 편이 걸린 것일 수 있다.
export function shouldSkipNeighborTarget(input: NeighborTargetInput): TargetRisk | null {
  const risk = analyzeNeighborTarget(input);
  return risk.level === "block" ? risk : null;
}
