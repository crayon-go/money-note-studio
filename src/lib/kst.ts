// 이 스튜디오의 시각 기준은 **한국시간 하나**다(2026-09-06 통일).
//
// 왜 한 곳에 모으는가: 예전에는 테이블 DEFAULT가 `CURRENT_TIMESTAMP`(UTC)인데 명시적으로
// `datetime('now','localtime')`(KST)을 넘기는 자리가 18곳이었다. 그래서 같은 사건이
// `operation_logs`에는 UTC로, `neighbor_request_history`에는 KST로 남아 **화면끼리 9시간
// 어긋났다.** 크래시도 경고도 없었고, 보호조치 사고를 되짚을 때 순서를 잘못 읽게 만들었다.
// 게다가 `neighbor-activity-summary.ts`의 "최근 7일"은 KST 컬럼을 UTC 기준 'now'와 비교해
// 실제로는 6일 15시간을 세고 있었다.
//
// 규칙은 두 줄이다:
//   1. **DB 시각 컬럼은 KST 문자열**(`YYYY-MM-DD HH:MM:SS`). 쓰기·비교 모두 이 파일의
//      상수·함수만 지난다. SQL에 `datetime('now')`·`CURRENT_TIMESTAMP`를 직접 쓰지 않는다.
//   2. **JSON·API 응답은 ISO 8601(Z)을 그대로 쓴다.** 전선 위에서는 시간대가 문자에 박혀
//      있는 편이 안전하고, 브라우저가 알아서 보는 사람의 지역 시각으로 표시한다. DB 컬럼에
//      들어갈 때만 `kstStamp()`로 바꾼다.
//
// `localtime`은 "기기의 지역 시각"이지 "한국시간"이라고 적힌 값이 아니다. 그래도 `'+9 hours'`로
// 고정하지 않은 이유가 있다 — JS 쪽이 전부 기기 지역 시각으로 돈다. `new Date(...)`가 공백
// 형식을 지역 시각으로 파싱하고, 발행 슬롯(07~21시)도 `getHours()`로 고르고, 네이버 예약 폼에
// 넣는 시각도 지역 시각이다. SQLite를 기기에 맞추는 것이 DB와 JS를 **동시에** 맞추는 유일한
// 방법이고, `'+9 hours'`로 박으면 KST가 아닌 기기에서 DB만 KST가 되어 새 어긋남이 생긴다.
// 이 스튜디오는 KST 기기에서 돈다(네이버가 KST이므로 그 외의 설정은 애초에 쓸 수 없다).

/** SQL에 그대로 박는 "지금"(KST). 시각 컬럼에 쓰는 값은 전부 이걸 지난다. */
export const SQL_NOW = "datetime('now', 'localtime')";

/** SQL에 그대로 박는 "오늘"(KST, `YYYY-MM-DD`). 날짜 컬럼·`date()` 비교용. */
export const SQL_TODAY = "date('now', 'localtime')";

/**
 * 저장된 KST 시각을 지금과 비교할 때 쓰는 julianday 기준.
 *
 * `julianday('now')`는 UTC라서 KST로 저장된 컬럼과 비교하면 9시간 어긋난다. 두 값이
 * 모두 KST여야 비교가 맞는다.
 */
export const SQL_JULIAN_NOW = "julianday('now', 'localtime')";

/**
 * "지금부터 얼마 전"(KST)을 SQL 조각으로. 폭은 바인딩 파라미터로 받는다.
 *
 * `WHERE created_at >= ${SQL_SINCE}` + `.get("-7 days")` 형태로 쓴다. 파라미터를 쓰는 쪽이
 * 많아서 상수로 둔다 — 문자열 보간으로 기간을 끼우면 호출부가 늘어날 때 SQL 주입 경로가 된다.
 */
export const SQL_SINCE = "datetime('now', 'localtime', ?)";

/** 같은 것의 날짜 단위 버전(`date('now','localtime',?)`). */
export const SQL_SINCE_DATE = "date('now', 'localtime', ?)";

/** 기간을 코드에서 고정할 때만 쓰는 형태. `sqlSince("-7 days")` */
export function sqlSince(modifier: string): string {
  if (!/^[-+]\d+ (second|minute|hour|day|month|year)s?$/.test(modifier)) {
    // 문자열을 SQL에 그대로 박으므로 형태를 좁혀 둔다. 호출부가 사용자 입력을 넘기는
    // 실수를 컴파일이 아니라 여기서 잡는다.
    throw new Error(`허용하지 않는 시각 수정자입니다: ${modifier}`);
  }
  return `datetime('now', 'localtime', '${modifier}')`;
}

/** Date → DB 시각 컬럼에 넣을 KST 문자열(`YYYY-MM-DD HH:MM:SS`). */
export function kstStamp(d: Date = new Date()): string {
  return `${kstDateKey(d)} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/**
 * Date → KST 날짜 키(`YYYY-MM-DD`).
 *
 * `toISOString().slice(0, 10)`을 쓰지 않는 이유: 그건 UTC 날짜라서 00:00~09:00 KST 사이에는
 * **어제 날짜**가 나온다. 하루 상한·오늘 활동량을 세는 자리에서 그 9시간이 조용히 새 하루로
 * 읽혔다. 같은 계산이 `ymd()` 이름으로 세 파일에, `todayLocal()` 이름으로 한 파일에 복사돼
 * 있던 것도 여기로 모았다.
 */
export function kstDateKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/**
 * DB에 저장된 KST 시각 문자열 → Date.
 *
 * 공백을 `T`로 바꿔서 넘긴다. `new Date("2026-09-10 14:40:00")`은 V8에서는 지역 시각으로
 * 파싱되지만 규격에 없는 형태라 엔진에 따라 NaN이 되고, 그러면 화면에 문자열이 그대로
 * 찍히거나 날짜 그룹이 통째로 어긋난다. `"2026-09-10T14:40:00"`(오프셋 없음)은 규격상
 * 지역 시각으로 읽히는 것이 보장된다.
 */
export function parseKstStamp(value: string): Date {
  return new Date(value.includes("T") ? value : value.replace(" ", "T"));
}

function two(n: number): string {
  return String(n).padStart(2, "0");
}
