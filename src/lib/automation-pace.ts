// 이웃 자동화 러너 5종이 공유하는 속도·중단 규칙.
//
// 복제 전에는 같은 숫자가 파일마다 복붙돼 있었다:
//   - `consecutiveFailures >= 8` 5곳 (naver-neighbor / -like / -comment, naver-search-like / -comment)
//   - `2000 + Math.random() * 3000` 하트 2곳, `4000 + Math.random() * 5000` 댓글 2곳
//   - `waitWithJitter`의 `Math.random() * 5_000` 1곳
// 한 곳만 고치고 나머지를 놓치면 "댓글은 느려졌는데 하트는 그대로" 같은 반쪽 상태가 되고,
// 그건 로그를 봐도 드러나지 않는다. 여기 한 곳에서만 읽는다.
//
// 값은 **실행 시작 시점에 한 번** 읽는 것을 권한다(러너 상단에서 지역 변수로). 반복마다
// 읽으면 실행 중 설정을 바꿨을 때 같은 루프 안에서 속도가 바뀌어 로그 해석이 어려워진다.

import { intSetting } from "./settings";

/** 연속 실패가 이 횟수에 닿으면 세션 만료·차단으로 보고 작업을 중단한다. */
export function failureBreakerThreshold(): number {
  return intSetting("failure_breaker_threshold");
}

export interface Pace {
  minMs: number;
  jitterMs: number;
}

/** 하트(공감) 사이 간격. 이웃 새 글·검색 하트가 같은 값을 쓴다. */
export function likePace(): Pace {
  return {
    minMs: intSetting("like_pace_min_ms"),
    jitterMs: intSetting("like_pace_jitter_ms"),
  };
}

/** 댓글 사이 간격. 스팸 판정 위험이 커서 하트보다 길다. */
export function commentPace(): Pace {
  return {
    minMs: intSetting("comment_pace_min_ms"),
    jitterMs: intSetting("comment_pace_jitter_ms"),
  };
}

/**
 * 다음 동작까지 기다릴 ms. `extraMs`는 실패 직후 백오프처럼 상황에 따라 더하는 시간.
 *
 * 여기서는 `Math.random()`을 쓴다 — 스케줄러와 달리 재현성이 필요 없고, 오히려 간격이
 * 매번 같으면 그 자체가 봇 시그니처다.
 */
export function nextPaceMs(pace: Pace, extraMs = 0): number {
  return pace.minMs + extraMs + Math.floor(Math.random() * pace.jitterMs);
}

/** 사람이 읽을 수 있는 중단 사유. 5개 러너가 같은 문구를 쓴다. */
export function breakerMessage(threshold: number, cause: string): string {
  return `연속 실패 ${threshold}회 — ${cause} 가능성이 있어 중단합니다.`;
}
