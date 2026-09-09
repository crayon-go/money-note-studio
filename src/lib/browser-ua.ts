// 데스크톱 User-Agent — 실제 Chrome의 메이저 버전에서 만든다.
//
// 배경 ①(2026-07 감사): "Chrome/130.0.0.0" 하드코딩이 9곳에 있었는데, Playwright는 UA만
// 바꾸고 sec-ch-ua 클라이언트 힌트는 번들 실버전을 그대로 내보내 UA ↔ 힌트 불일치가 봇
// 시그니처로 남았다. 실제 버전으로 UA를 만들면 힌트와 자동으로 일치한다.
//
// 배경 ②(2026-09-09): UA에 **빌드 번호를 넣지 않는다.** 실제 Chrome은 UA 축약(Chrome 110+)
// 이후 항상 `MAJOR.0.0.0`만 보낸다 — 실측으로 확인했다(실제 Chrome 152가 보낸 UA의 버전
// 부분이 `152.0.0.0`이다). `browser.version()`이 주는 `152.0.7977.83`을 그대로 쓰면 어떤
// 실제 Chrome도 보내지 않는 형태가 되어, 가리려던 것과 반대로 그 자체가 신호가 된다.
//
// 배경 ③(2026-09-09): 실제 Chrome도 **헤드리스에서는 기본 UA에 `HeadlessChrome`을 넣는다**
// (실측: `HeadlessChrome/152.0.0.0`). 그래서 브라우저를 실제 Chrome으로 바꾼 뒤에도 UA 덮어
// 쓰기는 계속 필요하다. 반대로 클라이언트 힌트는 실제 Chrome이면 `"Google Chrome";v="152"`로
// 정상이라 손댈 것이 없다(`naver-browser.ts` 주석의 실측 표).

/** 실제 Chrome을 못 물어봤을 때만 쓰는 메이저 버전. 갱신 안 해도 launch 실패가 먼저 보인다. */
export const FALLBACK_CHROME_MAJOR = 152;

/**
 * 데스크톱 Chrome UA. 인자는 메이저 버전(숫자) 또는 `browser.version()` 형태의 전체 버전.
 * 어느 쪽을 받아도 축약형(`MAJOR.0.0.0`)으로 내보낸다.
 */
export function desktopUserAgent(chromeVersion: number | string): string {
  const major = String(chromeVersion).split(".")[0];
  return (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
    `(KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
  );
}

// 브라우저 없는 순수 fetch()용. Node fetch는 sec-ch-ua를 안 보내므로 정합 문제는 없지만,
// 낡은 버전 문자열 자체가 이상 신호가 되는 것을 피한다.
export const DESKTOP_UA_FALLBACK = desktopUserAgent(FALLBACK_CHROME_MAJOR);
