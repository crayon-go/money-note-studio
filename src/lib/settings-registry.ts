// 운영 수치의 단일 출처 — 모든 발행량·이웃 개수·간격·상한·쿨다운의 정의가 여기 있다.
//
// 사용자 요구사항이 출발점이다("개수는 내가 지정할거야"). 복제 전 프로젝트는 같은 수치가
// 세 군데에 각자 흩어져 서로를 몰랐다:
//   ① API 라우트 기본값 (`?? 30`, `?? 20`)
//   ② 루틴 기본값 (`?? 5`, `?? 10`)
//   ③ 브라우저 localStorage 23개 키
// 사용자가 실제로 만지는 건 ③인데 루틴 티커와 오토파일럿은 ③을 읽을 수 없다. 그래서
// 수동 실행과 예약 실행의 수치가 달랐고(`search-comment`는 라우트 20 / UI 5 / 루틴 5로
// 3중 불일치), 2026-07-31 어뷰징 경고는 브라우저에 남은 `commentVisitAll=true`가
// 안전해진 코드 기본값보다 오래 살아남은 결과였다.
//
// 여기 정의된 값은 서버가 단일 출처로 읽는다. 클라이언트는 min/max를 이 레지스트리에서
// 받아 같은 경계를 쓴다 — UI에서 통과한 값이 서버에서 조용히 클램프되는 일이 없어야 한다.
//
// 순수 상수·순수 함수만 둔다. DB 접근은 settings.ts(레지스트리 위의 읽기·쓰기 계층)에 있다.

import {
  DEFAULT_COMMENT_TEMPLATES,
  DEFAULT_NEIGHBOR_GROUP,
  DEFAULT_NEIGHBOR_MESSAGES,
  stringifyTemplateList,
} from "./neighbor-templates";

export type SettingType = "int" | "bool" | "string";

export type SettingGroup =
  | "blog"
  | "publish"
  | "neighbor_request"
  | "neighbor_like"
  | "neighbor_comment"
  | "safety"
  | "content"
  | "ticker"
  | "internal";

export interface SettingDef {
  key: string;
  type: SettingType;
  default: number | boolean | string;
  /** int 전용. 서버·클라이언트가 같은 경계를 공유한다. */
  min?: number;
  max?: number;
  group: SettingGroup;
  label: string;
  help?: string;
  /** 사고 이력이 있는 항목. UI에서 경고 배지를 붙인다. */
  danger?: boolean;
  /** 서버 부팅 시점에 읽히는 값. UI에서 "재시작 필요" 배지를 붙인다. */
  restartRequired?: boolean;
  /** 설정 화면에 노출하지 않는다(실행 이력 등 내부 상태). */
  internal?: boolean;
  /** int 전용. UI에서 이 단위를 값 뒤에 붙인다. */
  unit?: string;
  /** string 전용. 여러 줄 값(키워드 그룹 목록 등)은 한 줄 입력창에 들어가지 않는다. */
  multiline?: boolean;
}

export const SETTING_GROUP_LABELS: Record<SettingGroup, string> = {
  blog: "블로그 계정",
  publish: "발행",
  neighbor_request: "서로이웃 신청",
  neighbor_like: "하트",
  neighbor_comment: "댓글",
  safety: "안전장치",
  content: "콘텐츠 생성",
  ticker: "자동 실행 주기",
  internal: "내부 상태",
};

// 설정 화면의 그룹 표시 순서.
export const SETTING_GROUP_ORDER: readonly SettingGroup[] = [
  "blog",
  "publish",
  "neighbor_request",
  "neighbor_like",
  "neighbor_comment",
  "safety",
  "content",
  "ticker",
] as const;

// ── 트렌드 수집 키워드 기본값 ───────────────────────────────────────────
//
// 문자열 설정으로 두는 이유: 금융 소재는 분기마다 관심축이 옮겨간다(금리 인상기 → 인하기,
// 청약 규제 → 완화). 코드에 박아 두면 그때마다 배포를 해야 한다.
//
// 형식을 파서로 감싼 이유: 사용자가 형식을 틀리게 입력하면 **그 소스만 조용히 빈다.**
// 그래서 파서는 틀린 줄을 버리고 나머지를 살리되, 전부 틀리면 기본값으로 되돌린다
// (parseDatalabGroups 주석 참고).
export const DEFAULT_TREND_DATALAB_GROUPS = [
  "금리·통화: 기준금리, 금리 인하, 한국은행, 예금 금리",
  "환율: 원달러 환율, 달러, 엔화 환율, 환율 전망",
  "주식·투자: 코스피, 미국 주식, ETF, 배당주",
  "부동산: 아파트 시세, 청약, 전세, 부동산 전망",
  "절세·정책: 연말정산, ISA, 연금저축, 종합소득세",
].join("\n");

// 뉴스 시드는 **정책 논쟁어가 아니라 생활 금융어**로 둔다.
//
// 처음엔 `부동산 대책`·`세금`·`대출 규제`를 넣었는데, 실제 응답이 국회 공방 기사로 덮였다:
// `화들짝 놀란 여야`·`정치공세 멈춰라`·`보완수사권 3축`·`대여투쟁 강화`. 제목 구절 추출을
// 아무리 다듬어도 못 고치는 문제다 — **기사 자체가 금융 기사가 아니다.** 정책어로 검색하면
// 정치면이 걸리고, 상품·지표어로 검색하면 경제면이 걸린다.
//
// 그래서 시드는 독자가 실제로 검색하는 말로 고른다(`전세 대출`·`예금 금리`). 정책 소재가
// 필요할 땐 `finance-calendar.ts`가 일정 기반으로 공급하므로 여기서 중복할 필요도 없다.
export const DEFAULT_TREND_NEWS_SEEDS =
  "기준금리, 원달러 환율, 코스피, 아파트 전세, 예금 금리, 주택담보대출, 연말정산";

export const DEFAULT_TREND_GOOGLE_SEEDS = "금리, 환율, 부동산, 연말정산, 주식";

/** 네이버 데이터랩 검색어트렌드 API의 계약. 넘기면 400이 난다. */
export const DATALAB_MAX_GROUPS = 5;
export const DATALAB_MAX_KEYWORDS_PER_GROUP = 20;

export interface DatalabKeywordGroup {
  groupName: string;
  keywords: string[];
}

/**
 * `그룹명: 키워드,키워드` 줄 목록을 파싱한다. 구분자는 줄바꿈 또는 `|`.
 *
 * 형식이 틀린 줄은 **버리고 나머지를 살린다** — 5줄 중 1줄 오타로 트렌드 소스 전체가
 * 죽는 게 더 나쁘다. 단 결과가 하나도 없으면 기본값으로 되돌린다. 빈 배열을 그대로
 * 넘기면 API가 400을 내고 `errors`에 남지만, 사용자는 설정 화면에서 이유를 알 수 없다.
 */
export function parseDatalabGroups(raw: string): DatalabKeywordGroup[] {
  const parse = (text: string): DatalabKeywordGroup[] =>
    text
      .split(/[\n|]+/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const idx = line.indexOf(":");
        if (idx <= 0) return null;
        const groupName = line.slice(0, idx).trim();
        const keywords = line
          .slice(idx + 1)
          .split(",")
          .map((k) => k.trim())
          .filter(Boolean)
          .slice(0, DATALAB_MAX_KEYWORDS_PER_GROUP);
        if (!groupName || keywords.length === 0) return null;
        return { groupName, keywords };
      })
      .filter((g): g is DatalabKeywordGroup => g !== null)
      .slice(0, DATALAB_MAX_GROUPS);

  const parsed = parse(raw);
  return parsed.length > 0 ? parsed : parse(DEFAULT_TREND_DATALAB_GROUPS);
}

/** 쉼표 구분 시드 목록. 비면 기본값으로 되돌린다(빈 시드는 그 소스를 조용히 없앤다). */
export function parseSeedList(raw: string, fallback: string): string[] {
  const split = (text: string) =>
    text
      .split(/[,\n|]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  const parsed = split(raw);
  return parsed.length > 0 ? parsed : split(fallback);
}

export const SETTING_DEFS: readonly SettingDef[] = [
  // ── 블로그 계정 ───────────────────────────────────────────────────────
  {
    key: "naver_blog_id",
    type: "string",
    default: "",
    group: "blog",
    label: "네이버 블로그 ID",
    help: "blog.naver.com/{ID}의 ID. 비우면 .env.local의 NAVER_BLOG_ID를 쓴다. 둘 다 비면 발행이 시작 단계에서 멈춘다.",
  },

  // ── 발행 ──────────────────────────────────────────────────────────────
  {
    key: "daily_publish_count",
    type: "int",
    default: 1,
    min: 0,
    max: 10,
    group: "publish",
    label: "하루 발행 개수",
    unit: "건",
    help: "발행 가능 시간대를 이 개수만큼 균등 분할하고 각 구간에서 시각 하나를 고른다. 0이면 새 예약을 잡지 않는다.",
  },
  {
    key: "publish_headed",
    type: "bool",
    default: false,
    group: "publish",
    label: "브라우저 화면 보며 발행",
    help: "네이버 에디터 조작을 크롬 창으로 확인한다. 디버깅용.",
  },
  {
    key: "publish_day_start_hour",
    type: "int",
    default: 7,
    min: 0,
    max: 23,
    group: "publish",
    label: "발행 시작 시각",
    unit: "시",
  },
  {
    key: "publish_day_end_hour",
    type: "int",
    default: 21,
    min: 1,
    max: 24,
    group: "publish",
    label: "발행 종료 시각",
    unit: "시",
    help: "이 시각은 포함하지 않는다(21이면 20:50이 마지막 후보). 시작보다 커야 한다.",
  },
  {
    key: "publish_rest_day_enabled",
    type: "bool",
    default: true,
    group: "publish",
    label: "주 1일 휴무",
    help: "주마다 정해지는 하루는 발행을 건너뛴다. 하루도 빠짐없이 같은 개수를 올리면 사람이 쓰는 블로그로 보이지 않는다.",
  },
  {
    key: "publish_lookahead_days",
    type: "int",
    default: 30,
    min: 1,
    max: 90,
    group: "publish",
    label: "예약을 잡을 기간",
    unit: "일",
    help: "내일부터 이 일수까지 비어 있는 발행 시각을 찾는다. 초안이 많고 하루 발행 개수가 적으면 늘린다.",
  },
  {
    key: "content_repair_max_attempts",
    type: "int",
    default: 1,
    min: 0,
    max: 3,
    group: "publish",
    label: "원문별 자동 문구 교정 시도 상한",
    unit: "회",
    help: "독자에게 확인을 안내하는 일부 표현만 고칩니다. 제목·수치·수익 보장은 고치지 않습니다. 0이면 끄며, 안전하게 고칠 수 없는 원문은 다시 시도하지 않습니다.",
  },
  {
    key: "publish_register_per_run",
    type: "int",
    default: 3,
    min: 1,
    max: 20,
    group: "publish",
    label: "한 번에 등록할 예약 개수",
    unit: "건",
    help: "예약 등록은 네이버 에디터를 한 건마다 새로 열고 닫는다. 남은 예약이 많아도 한 실행에서는 이 개수까지만 올리고 나머지는 다음 실행이 이어받는다.",
  },
  {
    key: "publish_register_pace_min_sec",
    type: "int",
    default: 90,
    min: 0,
    max: 1800,
    group: "publish",
    label: "예약 등록 사이 기본 간격",
    unit: "초",
    help: "한 건을 올린 뒤 다음 건을 시작하기 전에 기다리는 시간이다.",
  },
  {
    key: "publish_register_pace_extra_sec",
    type: "int",
    default: 120,
    min: 0,
    max: 1800,
    group: "publish",
    label: "예약 등록 사이 추가 간격",
    unit: "초",
    help: "기본 간격에 0초부터 이 값 사이를 더해 간격이 매번 달라지게 한다.",
  },

  // ── 서로이웃 신청 ──────────────────────────────────────────────────────
  {
    key: "neighbor_request_per_run",
    type: "int",
    default: 20,
    min: 0,
    max: 100,
    group: "neighbor_request",
    label: "1회 신청 개수",
    unit: "명",
  },
  {
    key: "neighbor_request_count_spread",
    type: "int",
    default: 5,
    min: 0,
    max: 20,
    group: "neighbor_request",
    label: "신청 개수 무작위 폭",
    unit: "명",
    help: "실행할 때마다 위 '1회 신청 개수'에서 이 폭만큼 위아래로 무작위로 달라진다. 20명에 5명이면 15~25명. 0이면 매일 정확히 같은 개수로 도는데, 같은 숫자가 반복되면 사람이 아니라는 게 드러난다.",
  },
  {
    key: "neighbor_request_interval_sec",
    type: "int",
    default: 60,
    min: 10,
    max: 600,
    group: "neighbor_request",
    label: "신청 사이 기본 간격",
    unit: "초",
    help: "신청 하나를 마치고 다음 신청까지 기본으로 기다리는 시간. 여기에 아래 '추가 대기 시간'이 무작위로 더해진다.",
  },
  {
    key: "neighbor_request_extra_sec",
    type: "int",
    default: 5,
    min: 0,
    max: 60,
    group: "neighbor_request",
    label: "신청 추가 대기 시간",
    unit: "초",
    help: "기본 간격에 0초~이 값 사이의 무작위 시간을 더한다. 0으로 두면 매번 정확히 같은 간격으로 신청해서 사람이 아니라는 게 드러난다.",
  },
  {
    key: "neighbor_request_daily_cap",
    type: "int",
    default: 50,
    min: 0,
    max: 100,
    group: "neighbor_request",
    label: "일일 신청 상한",
    unit: "명",
    danger: true,
    help: "오늘 누적 신청이 이 수에 닿으면 실행을 멈춘다. 네이버 자체 한도는 100/일이라 그 이상은 설정할 수 없다.",
  },
  {
    key: "neighbor_ghost_blog_days",
    type: "int",
    default: 30,
    min: 1,
    max: 365,
    group: "neighbor_request",
    label: "활동 없는 블로그 기준",
    unit: "일",
    help: "최근 이 기간 안에 새 글이 없는 블로그는 신청해도 수락 가능성이 낮아 건너뛴다.",
  },

  // ── 하트 ──────────────────────────────────────────────────────────────
  {
    key: "like_feed_per_run",
    type: "int",
    default: 20,
    min: 0,
    max: 200,
    group: "neighbor_like",
    label: "이웃 새 글 하트 개수",
    unit: "건",
  },
  {
    key: "like_search_per_run",
    type: "int",
    default: 20,
    min: 0,
    max: 200,
    group: "neighbor_like",
    label: "검색 하트 개수",
    unit: "건",
  },
  {
    key: "like_count_spread",
    type: "int",
    default: 5,
    min: 0,
    max: 20,
    group: "neighbor_like",
    label: "하트 개수 무작위 폭",
    unit: "건",
    help: "실행할 때마다 위 두 하트 개수에서 이 폭만큼 위아래로 무작위로 달라진다. 50건에 5건이면 45~55건. 0이면 매일 정확히 같은 개수로 도는데, 같은 숫자가 반복되면 사람이 아니라는 게 드러난다.",
  },
  {
    key: "like_pace_min_sec",
    type: "int",
    default: 2,
    min: 1,
    max: 60,
    group: "neighbor_like",
    label: "하트 사이 기본 간격",
    unit: "초",
    help: "글 하나에 하트를 누르고 다음 글까지 기본으로 기다리는 시간.",
  },
  {
    key: "like_pace_extra_sec",
    type: "int",
    default: 3,
    min: 0,
    max: 60,
    group: "neighbor_like",
    label: "하트 추가 대기 시간",
    unit: "초",
    help: "기본 간격에 0초~이 값 사이의 무작위 시간을 더한다. 0으로 두면 매번 같은 간격이 되어 사람이 아니라는 게 드러난다.",
  },

  // ── 댓글 ──────────────────────────────────────────────────────────────
  {
    key: "comment_neighbor_per_run",
    type: "int",
    default: 10,
    min: 0,
    max: 100,
    group: "neighbor_comment",
    label: "이웃 댓글 방문 수",
    unit: "명",
  },
  {
    key: "comment_search_per_run",
    type: "int",
    default: 10,
    min: 0,
    max: 100,
    group: "neighbor_comment",
    label: "검색 댓글 개수",
    unit: "건",
    help: "검색으로 찾은 남의 글에 남기는 댓글은 이웃 글 댓글보다 스팸으로 보일 위험이 크다. 적게 유지한다.",
  },
  {
    key: "comment_count_spread",
    type: "int",
    default: 5,
    min: 0,
    max: 20,
    group: "neighbor_comment",
    label: "댓글 개수 무작위 폭",
    unit: "건",
    help: "실행할 때마다 위 두 댓글 개수에서 이 폭만큼 위아래로 무작위로 달라진다. 10건에 5건이면 5~15건. 0이면 매일 정확히 같은 개수로 도는데, 같은 숫자가 반복되면 사람이 아니라는 게 드러난다.",
  },
  {
    key: "comment_ai_enabled",
    type: "bool",
    default: true,
    group: "neighbor_comment",
    label: "이웃 댓글 AI 맞춤 생성",
    help: "글을 읽고 그 글에 맞는 댓글을 만든다. 끄면 미리 적어 둔 문구만 돌려 쓰게 되어 같은 문구가 수백 번 나간다(2026-07 점검: 서로 다른 문구 27개로 550건).",
  },
  {
    key: "comment_search_ai_enabled",
    type: "bool",
    default: true,
    group: "neighbor_comment",
    label: "검색 댓글 AI 맞춤 생성",
    help: "검색으로 찾은 글은 이웃 글보다 스팸으로 판정될 위험이 커서 같은 문구 반복이 특히 위험하다.",
  },
  {
    key: "comment_pace_min_sec",
    type: "int",
    default: 4,
    min: 1,
    max: 120,
    group: "neighbor_comment",
    label: "댓글 사이 기본 간격",
    unit: "초",
    help: "댓글 하나를 남기고 다음 글까지 기본으로 기다리는 시간.",
  },
  {
    key: "comment_pace_extra_sec",
    type: "int",
    default: 5,
    min: 0,
    max: 120,
    group: "neighbor_comment",
    label: "댓글 추가 대기 시간",
    unit: "초",
    help: "기본 간격에 0초~이 값 사이의 무작위 시간을 더한다. 0으로 두면 매번 같은 간격이 되어 사람이 아니라는 게 드러난다.",
  },
  {
    key: "comment_blog_cooldown_days",
    type: "int",
    default: 14,
    min: 1,
    max: 365,
    group: "neighbor_comment",
    label: "같은 블로그에 다시 댓글 남기지 않을 기간",
    unit: "일",
    help: "최근 이 기간 안에 검색 댓글을 남긴 블로그는 건너뛴다. 짧은 기간에 같은 블로그를 반복 방문하면 스팸으로 보인다.",
  },
  {
    key: "comment_visit_all_enabled",
    type: "bool",
    default: false,
    group: "neighbor_comment",
    label: "전체 방문 모드",
    danger: true,
    help: "'이웃 댓글 방문 수'를 무시하고 찾아낸 이웃 전체(아래 상한까지)에 댓글을 남긴다. 이 항목이 브라우저에 켜진 채로 남아 있던 것이 2026-07-31 네이버 어뷰징 경고(한 번에 429개 댓글)의 원인이었다.",
  },
  {
    key: "comment_visit_all_cap",
    type: "int",
    default: 100,
    min: 1,
    max: 100,
    group: "neighbor_comment",
    label: "전체 방문 모드 상한",
    unit: "명",
    danger: true,
    help: "'전체 방문'을 켜도 이 수를 넘지 않는다. 예전 값 500이 2026-07-31 네이버 어뷰징 경고(한 번에 429개 댓글)를 그대로 허용했다.",
  },

  // ── 안전장치 ──────────────────────────────────────────────────────────
  {
    key: "failure_breaker_threshold",
    type: "int",
    default: 8,
    min: 1,
    max: 50,
    group: "safety",
    label: "연속 실패 시 중단 횟수",
    unit: "회",
    help: "연속으로 이 횟수만큼 실패하면 로그인 만료나 네이버 차단으로 보고 작업 전체를 멈춘다. 신청·하트·댓글 자동화가 모두 이 값을 쓴다.",
  },

  // ── 콘텐츠 생성 ───────────────────────────────────────────────────────
  {
    key: "recovery_collect_max_attempts", type: "int", default: 2, min: 0, max: 3,
    group: "content", label: "원문 보완 시도 상한", unit: "회",
    help: "같은 원고의 원문 보완 시도 횟수입니다. 중단된 시도도 포함하며 0이면 끕니다.",
  },
  {
    key: "recovery_write_max_attempts", type: "int", default: 2, min: 0, max: 3,
    group: "content", label: "원고 재작성 시도 상한", unit: "회",
    help: "검증에 실패한 원고를 다시 작성할 횟수입니다. 실패한 후보는 기존 원고를 덮어쓰지 않습니다. 0이면 끕니다.",
  },
  {
    key: "recovery_images_max_attempts", type: "int", default: 2, min: 0, max: 4,
    group: "content", label: "이미지 보완 시도 상한", unit: "회",
    help: "검증된 원고의 이미지만 다시 만들 횟수입니다. 0이면 끕니다.",
  },
  {
    key: "recovery_per_run", type: "int", default: 1, min: 0, max: 10,
    group: "content", label: "한 실행의 자동 복구 원고 상한", unit: "개",
    help: "제작부터 발행 준비까지 같은 실행에서 보완할 서로 다른 원고 수입니다. 0이면 끕니다.",
  },
  {
    key: "recovery_attempt_timeout_min", type: "int", default: 15, min: 1, max: 60,
    group: "content", label: "자동 복구 한 시도 대기 한도", unit: "분",
    help: "원문 조회, 재작성, 이미지 보완 각각의 한 시도가 끝나기를 기다릴 시간입니다.",
  },
  {
    key: "evidence_query_limit", type: "int", default: 3, min: 1, max: 6,
    group: "content", label: "원문 근거 검색어 상한", unit: "개",
    help: "글 하나의 공식 원문을 찾을 때 사용할 검색어 수입니다.",
  },
  {
    key: "evidence_source_limit", type: "int", default: 6, min: 1, max: 12,
    group: "content", label: "원문 근거 조회 문서 상한", unit: "개",
    help: "검색 결과와 직접 지정한 주소에서 실제 조회할 공식 문서 수입니다.",
  },
  {
    key: "evidence_fetch_attempts", type: "int", default: 2, min: 1, max: 3,
    group: "content", label: "원문 근거 조회 시도 상한", unit: "회",
    help: "일시적인 통신 오류가 나면 이 횟수 안에서 다시 조회합니다. 첫 시도를 포함합니다.",
  },
  {
    key: "evidence_timeout_sec", type: "int", default: 10, min: 1, max: 30,
    group: "content", label: "원문 근거 조회 대기 한도", unit: "초",
    help: "문서 한 번 조회 시 주소 이동과 본문 수신까지 기다릴 시간입니다.",
  },
  {
    key: "suggest_per_category",
    type: "int",
    default: 5,
    min: 1,
    max: 20,
    group: "content",
    label: "카테고리당 추천 개수",
    unit: "개",
  },
  {
    key: "batch_draft_concurrency",
    type: "int",
    default: 2,
    min: 1,
    max: 6,
    group: "content",
    label: "초안 한꺼번에 만드는 개수",
    unit: "개",
    help: "여러 주제의 초안을 한꺼번에 만들 때 동시에 진행하는 개수. 높이면 이미지 생성까지 겹쳐 오히려 느려질 수 있다.",
  },
  {
    key: "body_image_concurrency",
    type: "int",
    default: 3,
    min: 1,
    max: 8,
    group: "content",
    label: "본문 이미지 동시 생성",
    unit: "장",
  },
  {
    key: "draft_staleness_days",
    type: "int",
    default: 7,
    min: 1,
    max: 90,
    group: "content",
    label: "시점 의존 근거 재확인 기간",
    unit: "일",
    help: "금리·조건·뉴스처럼 시점에 따라 달라지는 원문은 이 기간이 지나면 재확인합니다. 예약 글은 실제 공개 예정 시각을 기준으로 검사합니다.",
  },
  {
    key: "trend_cache_ttl_min",
    type: "int",
    default: 180,
    min: 5,
    max: 1440,
    group: "content",
    label: "트렌드 다시 불러오는 주기",
    unit: "분",
    help: "한 번 받아 온 트렌드 키워드를 이 시간 동안 그대로 쓴다. 짧게 두면 화면을 열 때마다 네이버·Google에 다시 물어본다.",
  },
  {
    key: "trend_datalab_groups",
    type: "string",
    default: DEFAULT_TREND_DATALAB_GROUPS,
    group: "content",
    label: "데이터랩에서 볼 키워드 묶음",
    multiline: true,
    help: "`묶음 이름: 키워드,키워드` 형식을 한 줄에 하나씩. 네이버 데이터랩은 한 번에 묶음 5개·묶음당 키워드 20개까지 받는다. 비우면 기본값을 쓴다.",
  },
  {
    key: "trend_news_seeds",
    type: "string",
    default: DEFAULT_TREND_NEWS_SEEDS,
    group: "content",
    label: "뉴스에서 찾을 키워드",
    help: "네이버 뉴스 최신순 검색에 쓸 키워드. 쉼표로 구분. 금융 소재는 금통위·세법 시행일처럼 그날 일어난 일이 중요한데, 데이터랩은 주 단위로 집계해서 어제 일을 못 본다. 그 빈틈을 이 항목이 메운다.",
  },
  {
    key: "trend_google_seeds",
    type: "string",
    default: DEFAULT_TREND_GOOGLE_SEEDS,
    group: "content",
    label: "Google에서 찾을 키워드",
    help: "Google 트렌드의 연관 급상승 검색어를 찾을 때 쓸 키워드. 쉼표로 구분. 공식 API가 아니라 조회가 실패할 수 있고, 그때는 나머지 트렌드 소스만으로 진행한다.",
  },

  // ── 자동 실행 주기 (서버 부팅 시 읽힘) ─────────────────────────────────
  {
    key: "status_sync_interval_min",
    type: "int",
    default: 5,
    min: 1,
    max: 120,
    group: "ticker",
    label: "발행 상태 동기화 주기",
    unit: "분",
    restartRequired: true,
  },
  // 아래 세 키의 이름은 `routine_`으로 시작한다 — 루틴 기능이 사라진 뒤에도 이름을 그대로
  // 둔 것은 사용자가 저장해 둔 값이 `settings` 테이블에 이 키로 들어 있어서다. 키를 바꾸면
  // 저장값이 조용히 기본값으로 되돌아간다. 화면에 보이는 라벨만 지금 동작에 맞춰 바꿨다.
  {
    key: "routine_tick_sec",
    type: "int",
    default: 60,
    min: 10,
    max: 3600,
    group: "ticker",
    label: "자동실행 확인 주기",
    unit: "초",
    restartRequired: true,
    help: "이웃 자동화 자동실행과 글 자동 실행이 '지금 실행할 시각인가'를 확인하는 간격.",
  },
  {
    key: "routine_step_rest_sec",
    type: "int",
    default: 60,
    min: 10,
    max: 1800,
    group: "ticker",
    label: "자동실행 사이 휴식",
    unit: "초",
    help: "자동실행 하나를 마치고 다음 자동실행을 시작하기 전에 쉬는 기본 시간. 여러 자동화의 실행 시각이 붙어 있어도 쉬지 않고 몰아서 활동하지 않게 한다.",
  },
  {
    key: "routine_step_rest_extra_sec",
    type: "int",
    default: 120,
    min: 0,
    max: 1800,
    group: "ticker",
    label: "자동실행 휴식 추가 시간",
    unit: "초",
    help: "휴식 시간에 0초~이 값 사이의 무작위 시간을 더한다.",
  },
  {
    key: "auto_run_catch_up_min",
    type: "int",
    default: 180,
    min: 10,
    max: 1440,
    group: "ticker",
    label: "지난 실행 따라잡기 한도",
    unit: "분",
    help: "예정 시각이 지나서야 서버가 켜졌을 때 몇 분까지 그날 실행을 따라잡을지. 이 시간을 넘겼으면 그날은 건너뛴다 — 밤늦게 서버를 켰다고 하루치 활동이 한꺼번에 몰리면 사람의 사용 양상이 아니다.",
  },

  // ── 내부 상태 (설정 화면에 노출하지 않는다) ────────────────────────────
  {
    key: "autopilot_enabled",
    type: "bool",
    default: false,
    group: "internal",
    internal: true,
    label: "자동 운전 사용",
  },
  {
    key: "autopilot_hour",
    type: "int",
    default: 6,
    min: 0,
    max: 23,
    group: "internal",
    internal: true,
    label: "자동 운전 실행 시각",
    unit: "시",
  },
  // autopilot_min_candidates / autopilot_skip_review는 없다(2026-08-30).
  // 만들 개수는 `daily_publish_count`에서 다음 발행일에 이미 예약된 만큼을 뺀 수다
  // (`nextPublishDayOpening()`) — 하루 건수를 정하는 자리가 두 곳이면 어느 쪽이 실제
  // 발행량인지 알 수 없다. 검수 승격은 조건 없이 한다 — 자동 발행은 사람이 안 볼 때
  // 도는 것이고, 끌 수 있게 두면 "켜 뒀는데 아무것도 안 나가는" 상태가 조용히 생긴다.
  {
    key: "autopilot_last_run_date",
    type: "string",
    default: "",
    group: "internal",
    internal: true,
    label: "자동 운전 마지막 실행일",
  },

  // ── 이웃 자동화 자동실행 (이웃 자동화 화면의 각 패널에서 다룬다) ─────────
  //
  // 자동화 다섯 종이 각자 켜짐 여부와 시각(시·분)을 갖는다. 설정 화면이 아니라 그 자동화
  // 패널 안에서 켜는 값이라 internal이다 — 실행 개수·간격과 달리 "이 자동화를 매일 돌릴
  // 것인가"는 그 자동화를 보면서 판단하는 항목이다.
  //
  // 기본 시각을 서로 다르게 깔아 둔 이유: 다섯 개가 같은 시각이면 티커가 한 tick에 하나만
  // 돌리므로 나머지는 휴식 시간만큼 밀린다. 하루 활동이 한 시간에 몰리는 것도 사람의
  // 사용 양상이 아니다. `_last_run_date`는 하루 1회 가드(시작 시점에 기록한다).
  {
    key: "auto_feed_like_enabled",
    type: "bool",
    default: false,
    group: "internal",
    internal: true,
    label: "이웃새글 하트 자동실행",
  },
  {
    key: "auto_feed_like_hour",
    type: "int",
    default: 8,
    min: 0,
    max: 23,
    group: "internal",
    internal: true,
    label: "이웃새글 하트 자동실행 시각(시)",
    unit: "시",
  },
  {
    key: "auto_feed_like_minute",
    type: "int",
    default: 10,
    min: 0,
    max: 59,
    group: "internal",
    internal: true,
    label: "이웃새글 하트 자동실행 시각(분)",
    unit: "분",
  },
  {
    key: "auto_feed_like_last_run_date",
    type: "string",
    default: "",
    group: "internal",
    internal: true,
    label: "이웃새글 하트 자동실행 마지막 실행일",
  },
  {
    key: "auto_request_enabled",
    type: "bool",
    default: false,
    group: "internal",
    internal: true,
    label: "서로이웃 신청 자동실행",
  },
  {
    key: "auto_request_hour",
    type: "int",
    default: 9,
    min: 0,
    max: 23,
    group: "internal",
    internal: true,
    label: "서로이웃 신청 자동실행 시각(시)",
    unit: "시",
  },
  {
    key: "auto_request_minute",
    type: "int",
    default: 20,
    min: 0,
    max: 59,
    group: "internal",
    internal: true,
    label: "서로이웃 신청 자동실행 시각(분)",
    unit: "분",
  },
  {
    key: "auto_request_last_run_date",
    type: "string",
    default: "",
    group: "internal",
    internal: true,
    label: "서로이웃 신청 자동실행 마지막 실행일",
  },
  {
    // 신청도 검색으로 대상을 찾으므로 키워드가 없으면 돌 수 없다. 화면에서 고른 키워드를
    // 굳혀 두는 대신 자동실행이 매일 새로 뽑는다 — 같은 키워드로 매일 검색하면 같은
    // 블로그가 계속 걸려 후보가 마르고, 그건 실패가 아니라 "요즘 잘 안 걸린다"로만 보인다.
    key: "auto_request_keyword",
    type: "string",
    default: "",
    group: "internal",
    internal: true,
    label: "서로이웃 신청 자동실행 선정 키워드",
  },
  {
    key: "auto_search_like_enabled",
    type: "bool",
    default: false,
    group: "internal",
    internal: true,
    label: "검색 하트 자동실행",
  },
  {
    key: "auto_search_like_hour",
    type: "int",
    default: 10,
    min: 0,
    max: 23,
    group: "internal",
    internal: true,
    label: "검색 하트 자동실행 시각(시)",
    unit: "시",
  },
  {
    key: "auto_search_like_minute",
    type: "int",
    default: 30,
    min: 0,
    max: 59,
    group: "internal",
    internal: true,
    label: "검색 하트 자동실행 시각(분)",
    unit: "분",
  },
  {
    key: "auto_search_like_last_run_date",
    type: "string",
    default: "",
    group: "internal",
    internal: true,
    label: "검색 하트 자동실행 마지막 실행일",
  },
  {
    // 자동실행이 직전에 고른 검색 키워드. 화면이 "무엇으로 돌았는지"를 보여줄 유일한 근거다.
    key: "auto_search_like_keyword",
    type: "string",
    default: "",
    group: "internal",
    internal: true,
    label: "검색 하트 자동실행 선정 키워드",
  },
  {
    key: "auto_comment_enabled",
    type: "bool",
    default: false,
    group: "internal",
    internal: true,
    label: "서로이웃 댓글 자동실행",
  },
  {
    key: "auto_comment_hour",
    type: "int",
    default: 13,
    min: 0,
    max: 23,
    group: "internal",
    internal: true,
    label: "서로이웃 댓글 자동실행 시각(시)",
    unit: "시",
  },
  {
    key: "auto_comment_minute",
    type: "int",
    default: 40,
    min: 0,
    max: 59,
    group: "internal",
    internal: true,
    label: "서로이웃 댓글 자동실행 시각(분)",
    unit: "분",
  },
  {
    key: "auto_comment_last_run_date",
    type: "string",
    default: "",
    group: "internal",
    internal: true,
    label: "서로이웃 댓글 자동실행 마지막 실행일",
  },
  {
    key: "auto_search_comment_enabled",
    type: "bool",
    default: false,
    group: "internal",
    internal: true,
    label: "검색 글 댓글 자동실행",
  },
  {
    key: "auto_search_comment_hour",
    type: "int",
    default: 15,
    min: 0,
    max: 23,
    group: "internal",
    internal: true,
    label: "검색 글 댓글 자동실행 시각(시)",
    unit: "시",
  },
  {
    key: "auto_search_comment_minute",
    type: "int",
    default: 50,
    min: 0,
    max: 59,
    group: "internal",
    internal: true,
    label: "검색 글 댓글 자동실행 시각(분)",
    unit: "분",
  },
  {
    key: "auto_search_comment_last_run_date",
    type: "string",
    default: "",
    group: "internal",
    internal: true,
    label: "검색 글 댓글 자동실행 마지막 실행일",
  },
  {
    key: "auto_search_comment_keyword",
    type: "string",
    default: "",
    group: "internal",
    internal: true,
    label: "검색 글 댓글 자동실행 선정 키워드",
  },
  {
    key: "neighbor_accept_sync_last_run_date",
    type: "string",
    default: "",
    group: "internal",
    internal: true,
    label: "이웃 수락 동기화 마지막 실행일",
  },

  // ── 화면에서 고르는 실행 값 (자동실행이 같은 값을 봐야 한다) ──────────────
  //
  // 그룹·문구·정렬은 사람이 이웃 자동화 화면에서 고르는 값이지 설정 화면 항목이 아니다.
  // 그래도 브라우저가 아니라 서버에 둔다 — 티커는 localStorage를 볼 수 없어서, 문구가
  // 브라우저에만 있으면 손으로 누른 실행과 자동실행이 서로 다른 문구를 쓴다.
  {
    key: "neighbor_request_group",
    type: "string",
    default: DEFAULT_NEIGHBOR_GROUP,
    group: "internal",
    internal: true,
    label: "서로이웃 추가 그룹",
  },
  {
    key: "neighbor_request_messages",
    type: "string",
    default: stringifyTemplateList(DEFAULT_NEIGHBOR_MESSAGES),
    group: "internal",
    internal: true,
    label: "서로이웃 신청 메시지 목록",
  },
  {
    key: "neighbor_comment_templates",
    type: "string",
    default: stringifyTemplateList(DEFAULT_COMMENT_TEMPLATES),
    group: "internal",
    internal: true,
    label: "댓글 문구 목록",
  },
  {
    key: "neighbor_comment_sort",
    type: "string",
    default: "updated",
    group: "internal",
    internal: true,
    label: "서로이웃 댓글 대상 정렬",
  },
] as const;

// 키 → 정의. 조회가 잦아 한 번만 만든다.
const DEF_BY_KEY: Map<string, SettingDef> = new Map(SETTING_DEFS.map((def) => [def.key, def]));

// 같은 키가 두 번 정의되면 Map이 뒤 것만 남기고 앞 것을 조용히 버린다. 그 상태로
// 돌면 설정 화면에는 두 줄이 보이는데 실제로는 한쪽만 읽히므로 import 시점에 던진다.
if (DEF_BY_KEY.size !== SETTING_DEFS.length) {
  const seen = new Set<string>();
  const duplicates = SETTING_DEFS.map((d) => d.key).filter((key) => !seen.add(key));
  throw new Error(`설정 레지스트리에 중복 키가 있습니다: ${[...new Set(duplicates)].join(", ")}`);
}

export function settingDef(key: string): SettingDef | undefined {
  return DEF_BY_KEY.get(key);
}

/** 설정 화면에 노출할 정의들(internal 제외). */
export function visibleSettingDefs(): SettingDef[] {
  return SETTING_DEFS.filter((def) => !def.internal);
}

export type SettingValue = number | boolean | string;

/**
 * DB에 저장된 문자열(또는 미저장 시 null)을 정의의 타입으로 해석한다.
 *
 * 해석 불가·경계 밖이면 **던지지 않고 기본값이나 경계값으로 수렴한다.** 설정 하나가
 * 깨졌다고 대시보드 전체가 뜨지 않으면 고칠 방법도 없어지기 때문이다. 반대로 사용자
 * 입력을 받는 경로는 `validateSettingInput()`으로 거부해서 조용한 클램프를 막는다.
 */
export function coerceSettingValue(def: SettingDef, raw: string | null): SettingValue {
  if (raw === null) return def.default;
  switch (def.type) {
    case "bool":
      return raw === "true";
    case "int": {
      const n = Number(raw);
      if (!Number.isFinite(n)) return def.default;
      return clampInt(def, Math.floor(n));
    }
    case "string":
      return raw;
  }
}

/**
 * int 설정의 선택 가능한 값 목록(min~max). 버튼 그리드처럼 값을 나열하는 UI용이다.
 * 범위가 넓으면 목록이 커지므로 최대 40개까지만 만든다 — 그보다 넓으면 숫자 입력이 맞다.
 */
export function intRange(def: SettingDef): number[] {
  const min = def.min ?? 0;
  const max = def.max ?? min;
  if (max - min > 40) {
    throw new Error(`${def.key}의 범위가 넓어 목록으로 만들 수 없습니다(${min}~${max}). 숫자 입력을 쓰세요.`);
  }
  return Array.from({ length: max - min + 1 }, (_, i) => min + i);
}

export function clampInt(def: SettingDef, value: number): number {
  let out = value;
  if (def.min !== undefined) out = Math.max(def.min, out);
  if (def.max !== undefined) out = Math.min(def.max, out);
  return out;
}

/** 저장 직전 검증. 정상이면 DB에 넣을 문자열, 아니면 사람이 읽을 수 있는 이유. */
export function validateSettingInput(
  def: SettingDef,
  value: unknown
): { ok: true; stored: string } | { ok: false; error: string } {
  switch (def.type) {
    case "bool":
      if (typeof value !== "boolean") return { ok: false, error: `${def.key}는 true/false여야 합니다.` };
      return { ok: true, stored: value ? "true" : "false" };
    case "int": {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        return { ok: false, error: `${def.key}는 정수여야 합니다.` };
      }
      if (def.min !== undefined && value < def.min) {
        return { ok: false, error: `${def.key}는 ${def.min} 이상이어야 합니다.` };
      }
      if (def.max !== undefined && value > def.max) {
        return { ok: false, error: `${def.key}는 ${def.max} 이하여야 합니다.` };
      }
      return { ok: true, stored: String(value) };
    }
    case "string": {
      if (typeof value !== "string") return { ok: false, error: `${def.key}는 문자열이어야 합니다.` };
      return { ok: true, stored: value.trim() };
    }
  }
}
