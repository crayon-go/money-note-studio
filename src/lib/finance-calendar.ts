// 금융 일정 캘린더 — 달마다 검색이 몰리는 제도·세금 소재를 미리 알려주는 상수 테이블.
//
// **왜 트렌드 소스 4개로 부족한가.** 데이터랩·뉴스·검색광고·Google은 전부 **이미 일어난
// 일**을 본다. 그런데 금융 검색은 일정에 앞서 움직인다 — 연말정산은 1월에 검색이 터지지만
// 그때 쓴 글은 이미 늦다(경쟁 글이 11~12월에 다 올라가 있다). 종부세 납부(12월 초)도
// 마찬가지다. 즉 **선행 소재는 구조적으로 관측할 수 없고 알고 있어야 한다.**
//
// 그래서 `months`에 이벤트가 열리는 달이 아니라 **검색이 시작되는 구간**을 적는다.
// 연말정산의 `months`가 10월부터인 이유다(국세청 미리보기 서비스 개시 시점).
//
// 이 모듈은 상수만 담는다 — DB도 fetch도 없다. `trends.ts`의 소스로 넣지 않은 이유는
// 캐시·실패 처리·`errors[]`가 전부 무의미하기 때문이다(외부 호출이 없으니 실패할 게 없다).
// 소비처는 주제 추천 프롬프트다.

export interface FinanceCalendarEvent {
  /** 프롬프트에 그대로 들어가는 일정 이름 */
  label: string;
  /**
   * 이 소재가 **검색되는** 달(1~12). 이벤트가 열리는 달이 아니다 —
   * 12월 납부 종부세는 11월 고지서가 나올 때부터 검색되므로 `[11, 12]`다.
   */
  months: readonly number[];
  /** 자동완성·주제 시드로 쓰는 소재어 */
  keywords: readonly string[];
  /** 해당 카테고리에만 주입한다. 빈 배열이면 전 카테고리 공통. */
  categoryPrefixes: readonly string[];
  /**
   * 글에 반드시 들어가야 하는 시점·조건 주의. 금융 글은 시간이 지나면 **틀린 글**이 되므로
   * 프롬프트에 그대로 실어 보낸다(콘텐츠 방침: 금리·조건은 조회 시점, 세법은 시행 시점 명시).
   */
  caution: string;
}

// 세법·지방세 일정은 매년 같은 달에 반복되므로 달 단위로 고정할 수 있다.
// 반면 **금통위·FOMC는 날짜가 매년 바뀐다** — 그래서 날짜를 적지 않고 달만 적고,
// `caution`으로 "정확한 일정은 공식 공지 확인"을 요구한다. 날짜를 박아두면 이 파일이
// 조용히 틀린 정보의 출처가 된다.
export const FINANCE_CALENDAR: readonly FinanceCalendarEvent[] = [
  {
    label: "연말정산",
    months: [10, 11, 12, 1, 2],
    keywords: ["연말정산", "연말정산 미리보기", "소득공제", "세액공제", "간소화 서비스", "신용카드 소득공제"],
    categoryPrefixes: ["금융·재테크::", "경제이슈::"],
    caution: "공제 한도·요건은 귀속 연도에 따라 다르다. 어느 해 귀속 연말정산인지 본문에 명시.",
  },
  {
    label: "종합소득세 신고 (5월)",
    months: [4, 5],
    keywords: ["종합소득세", "종소세 신고", "프리랜서 세금", "경비율", "홈택스 신고"],
    categoryPrefixes: ["금융·재테크::", "경제이슈::"],
    caution: "신고 기간과 세율 구간은 매년 확인. 개별 사례는 세무 상담 권유를 함께 적는다.",
  },
  {
    label: "부가가치세 신고 (1·4·7·10월)",
    months: [1, 4, 7, 10],
    keywords: ["부가세 신고", "부가가치세", "사업자 세금", "간이과세자"],
    categoryPrefixes: ["금융·재테크::"],
    caution: "예정신고와 확정신고 대상이 다르다. 어느 쪽인지 구분해 적는다.",
  },
  {
    label: "재산세 (7·9월)",
    months: [6, 7, 8, 9],
    keywords: ["재산세", "재산세 납부", "주택 재산세", "재산세 계산"],
    categoryPrefixes: ["부동산::"],
    caution: "과세 기준일(6월 1일 소유자)과 분납 기준을 밝힌다. 세율은 지자체 조례로 달라질 수 있다.",
  },
  {
    label: "종합부동산세 (11월 고지·12월 납부)",
    months: [11, 12],
    keywords: ["종부세", "종합부동산세", "종부세 계산", "1주택 종부세", "합산배제 신고"],
    categoryPrefixes: ["부동산::", "경제이슈::"],
    caution: "공제액·세율이 개정 이력이 잦다. 적용 연도와 개정 가능성을 함께 밝힌다.",
  },
  {
    label: "공동주택 공시가격 (3월 열람·4월 결정)",
    months: [3, 4],
    keywords: ["공시가격", "공동주택 공시가격", "공시가격 이의신청", "보유세"],
    categoryPrefixes: ["부동산::"],
    caution: "열람안과 결정 공시는 값이 다를 수 있다. 어느 단계 수치인지 구분한다.",
  },
  {
    label: "자동차세 연납 (1월)",
    months: [12, 1],
    keywords: ["자동차세 연납", "자동차세 할인", "자동차세 납부"],
    categoryPrefixes: ["금융·재테크::"],
    caution: "연납 공제율은 신청 시기에 따라 달라지고 연도별로 조정된다.",
  },
  {
    label: "4대보험 보수총액 신고 (3월)·건강보험료 정산 (4월)",
    months: [3, 4],
    keywords: ["건강보험료 정산", "보수총액 신고", "4대보험료", "건보료 환급"],
    categoryPrefixes: ["금융·재테크::"],
    caution: "보험료율은 매년 고시된다. 조회 시점 요율임을 밝힌다.",
  },
  {
    label: "절세계좌 납입 마감 (12월 31일)",
    months: [10, 11, 12],
    keywords: ["ISA", "연금저축", "IRP", "세액공제 한도", "연금저축 납입"],
    categoryPrefixes: ["금융·재테크::", "주식·투자::"],
    caution: "납입 한도와 공제율은 계좌 종류·소득 구간별로 다르다. 상품 추천이 아니라 제도 설명으로 쓴다.",
  },
  {
    label: "배당기준일·배당 시즌",
    months: [3, 4, 12],
    keywords: ["배당기준일", "배당금 지급일", "배당락", "분기배당", "배당소득세"],
    categoryPrefixes: ["주식·투자::"],
    caution: "개별 종목의 배당 예상액·수익률을 단정하지 않는다. 제도와 일정 구조만 설명한다.",
  },
  {
    label: "한국은행 금융통화위원회 (연 8회)",
    months: [1, 2, 4, 5, 7, 8, 10, 11],
    keywords: ["기준금리", "금통위", "금리 인하", "금리 인상", "통화정책방향"],
    categoryPrefixes: ["경제이슈::", "금융·재테크::"],
    caution:
      "개최일은 매년 바뀐다 — 날짜를 단정하지 말고 한국은행 공지 확인을 안내한다. 결정 결과 예측도 금지.",
  },
  {
    label: "미국 FOMC (연 8회)",
    months: [1, 3, 4, 5, 6, 7, 9, 10, 11, 12],
    keywords: ["FOMC", "연준", "미국 기준금리", "점도표", "파월"],
    categoryPrefixes: ["경제이슈::", "주식·투자::"],
    caution: "개최일과 결과를 단정하지 않는다. 환율·금리 영향은 가능성으로만 서술한다.",
  },
  {
    label: "이사철·전월세 계약 시즌 (봄 2~4월·가을 9~11월)",
    months: [2, 3, 4, 9, 10, 11],
    keywords: ["전세 계약", "전월세 신고제", "확정일자", "중개보수", "전세자금대출", "임대차 계약 갱신"],
    categoryPrefixes: ["부동산::", "금융·재테크::"],
    caution: "보증금 보호 절차·대출 한도는 규제 변경이 잦다. 조회 시점과 지역 기준을 밝힌다.",
  },
  {
    label: "분기 실적 발표 시즌 (2·5·8·11월)",
    months: [2, 5, 8, 11],
    keywords: ["실적 발표", "분기 실적", "어닝 시즌", "분기보고서", "영업이익"],
    categoryPrefixes: ["주식·투자::"],
    caution: "개별 종목의 실적 전망·목표가를 쓰지 않는다. 실적 시즌의 구조와 확인 방법만 설명한다.",
  },
  {
    label: "3월 주주총회 시즌",
    months: [2, 3],
    keywords: ["주주총회", "의결권", "주주명부 폐쇄", "전자투표", "사업보고서"],
    categoryPrefixes: ["주식·투자::"],
    caution: "의결권 행사 절차는 회사별 공시로 확인. 특정 안건 찬반을 권유하지 않는다.",
  },
  {
    label: "반기 자산 점검 (6~7월·12~1월)",
    months: [1, 6, 7, 12],
    keywords: ["가계부", "자산 배분", "포트폴리오 점검", "비상금", "적금 만기", "리밸런싱"],
    categoryPrefixes: ["금융·재테크::", "주식·투자::"],
    caution: "특정 상품·종목 비중을 지시하지 않는다. 점검 항목과 기준을 제시하는 선까지.",
  },
  {
    label: "청약 일정 (상시 — 분기 공고 집중)",
    months: [1, 5, 6, 8, 10],
    keywords: ["청약 일정", "특별공급", "생애최초", "신혼부부 특별공급", "청약 가점", "무순위 청약"],
    categoryPrefixes: ["부동산::"],
    caution: "공고별 조건이 다르다. 개별 단지 당첨 가능성·투자 가치를 단정하지 않는다.",
  },
];

/** 해당 달에 검색이 도는 일정. month는 1~12. */
export function financeEventsForMonth(month: number): FinanceCalendarEvent[] {
  return FINANCE_CALENDAR.filter((event) => event.months.includes(month));
}

/**
 * 카테고리에 맞는 일정만 고른다.
 *
 * `categoryPrefixes`가 빈 배열이면 전 카테고리 공통으로 본다. 접두 일치를 쓰는 건
 * `CATEGORY_TREND_SOURCES`와 같은 이유다 — 하위 카테고리 이름이 바뀌어도 안 깨진다.
 */
export function financeEventsForCategory(cat: string, month: number): FinanceCalendarEvent[] {
  return financeEventsForMonth(month).filter(
    (event) =>
      event.categoryPrefixes.length === 0 ||
      event.categoryPrefixes.some((prefix) => cat.startsWith(prefix))
  );
}

/** 자동완성·주제 시드용 소재어. */
export function financeCalendarSeeds(cat: string, month: number): string[] {
  return [...new Set(financeEventsForCategory(cat, month).flatMap((event) => event.keywords))];
}

/**
 * 주제 추천 프롬프트에 넣을 줄. `caution`을 반드시 함께 실어 보낸다 —
 * 일정만 알려주고 주의를 빼면 "12월 15일까지 납부하세요" 같은 단정을 그대로 쓴다.
 */
export function financeCalendarPromptLines(cat: string, month: number): string[] {
  return financeEventsForCategory(cat, month).map(
    (event) => `- ${event.label}: ${event.keywords.slice(0, 4).join(", ")} — ⚠️ ${event.caution}`
  );
}
