// 이웃 자동화 다섯 종의 자동실행 설정 키 표.
//
// **순수 상수만 둔다.** 티커(`neighbor-auto-run.ts`, 서버)와 자동실행 UI
// (`neighbors/auto-run.tsx`, 클라이언트)가 같은 표를 봐야 하기 때문이다. 양쪽이 키 이름을
// 따로 적으면 오타 하나로 "화면의 스위치는 켜지는데 티커는 다른 키를 읽어 영원히 돌지
// 않는" 상태가 된다 — 예외도 로그도 없이 조용하다.
//
// `kind`는 `job-registry.ts`의 `NeighborJobKind`와 같은 값이어야 한다. 그쪽은 `node:events`를
// import해서 클라이언트에서 쓸 수 없으므로 타입을 여기 다시 적고, 티커 쪽에서 두 유니온이
// 어긋나면 컴파일이 깨지도록 대입해 확인한다.

export type AutoRunKind =
  | "neighbor-request"
  | "neighbor-feed-like"
  | "neighbor-search-like"
  | "neighbor-comment"
  | "neighbor-search-comment";

export interface AutoRunKeys {
  kind: AutoRunKind;
  /** 화면에 쓰는 이름. `kindLabel()`과 같은 문구다(그쪽은 서버 전용 모듈에 있다). */
  label: string;
  enabled: string;
  hour: string;
  minute: string;
  /** 하루 1회 가드. 시작 시점에 오늘 날짜를 쓴다. */
  lastRun: string;
  /** 자동실행이 직전에 뽑은 검색 키워드. 다섯 종 모두 검색으로 대상을 찾는다. */
  keyword: string;
  /** 1회 실행 개수 설정 키. 현황판이 "설정 50개 → 이번 47개"를 보여줄 근거다. */
  perRun: string;
  /** 개수의 단위 이름. 자동화마다 세는 대상이 다르다(하트·신청·댓글). */
  countNoun: string;
}

export const AUTO_RUN_KEYS: readonly AutoRunKeys[] = [
  {
    kind: "neighbor-feed-like",
    label: "이웃새글 하트",
    enabled: "auto_feed_like_enabled",
    hour: "auto_feed_like_hour",
    minute: "auto_feed_like_minute",
    lastRun: "auto_feed_like_last_run_date",
    // 이웃 새 글 하트는 내 이웃 피드를 보므로 검색 키워드를 쓰지 않는다. 표의 모양을
    // 맞추려고 억지 키를 만들지 않고, 이 종류만 keyword를 빈 문자열로 둔다.
    keyword: "",
    perRun: "like_feed_per_run",
    countNoun: "하트",
  },
  {
    kind: "neighbor-request",
    label: "서로이웃 신청",
    enabled: "auto_request_enabled",
    hour: "auto_request_hour",
    minute: "auto_request_minute",
    lastRun: "auto_request_last_run_date",
    keyword: "auto_request_keyword",
    perRun: "neighbor_request_per_run",
    countNoun: "신청",
  },
  {
    kind: "neighbor-search-like",
    label: "검색 하트",
    enabled: "auto_search_like_enabled",
    hour: "auto_search_like_hour",
    minute: "auto_search_like_minute",
    lastRun: "auto_search_like_last_run_date",
    keyword: "auto_search_like_keyword",
    perRun: "like_search_per_run",
    countNoun: "하트",
  },
  {
    kind: "neighbor-comment",
    label: "서로이웃 댓글",
    enabled: "auto_comment_enabled",
    hour: "auto_comment_hour",
    minute: "auto_comment_minute",
    lastRun: "auto_comment_last_run_date",
    keyword: "",
    perRun: "comment_neighbor_per_run",
    countNoun: "댓글",
  },
  {
    kind: "neighbor-search-comment",
    label: "검색 글 댓글",
    enabled: "auto_search_comment_enabled",
    hour: "auto_search_comment_hour",
    minute: "auto_search_comment_minute",
    lastRun: "auto_search_comment_last_run_date",
    keyword: "auto_search_comment_keyword",
    perRun: "comment_search_per_run",
    countNoun: "댓글",
  },
];

/** 없는 종류를 물으면 던진다 — 조용히 undefined를 돌려주면 그 자동화만 안 돈다. */
export function autoRunKeys(kind: AutoRunKind): AutoRunKeys {
  const found = AUTO_RUN_KEYS.find((entry) => entry.kind === kind);
  if (!found) throw new Error(`자동실행 키 표에 없는 종류입니다: ${kind}`);
  return found;
}
