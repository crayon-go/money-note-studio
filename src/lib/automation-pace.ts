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
//
// 설정의 단위는 **초**다(2026-08-11 변경). 서로이웃 신청 간격은 처음부터 초였는데 하트·댓글만
// ms였다 — 같은 설정 화면에서 `2000`과 `60`이 나란히 있으면 어느 쪽이 어느 단위인지 읽는
// 사람이 매번 다시 확인해야 한다. ms 변환은 이 파일 안에서만 한다(`page.waitForTimeout()`이
// ms를 받으므로 경계는 여기가 맞다).

import { intSetting } from "./settings";

/** 연속 실패가 이 횟수에 닿으면 세션 만료·차단으로 보고 작업을 중단한다. */
export function failureBreakerThreshold(): number {
  return intSetting("failure_breaker_threshold");
}

/** 동작 사이 대기 시간. 단위는 초 — 설정 화면에 보이는 값과 같다. */
export interface Pace {
  /** 기본으로 기다리는 초. */
  minSec: number;
  /** 여기에 0초~이 값 사이를 무작위로 더한다. */
  extraSec: number;
}

/** 하트(공감) 사이 간격. 이웃 새 글·검색 하트가 같은 값을 쓴다. */
export function likePace(): Pace {
  return {
    minSec: intSetting("like_pace_min_sec"),
    extraSec: intSetting("like_pace_extra_sec"),
  };
}

/** 댓글 사이 간격. 스팸 판정 위험이 커서 하트보다 길다. */
export function commentPace(): Pace {
  return {
    minSec: intSetting("comment_pace_min_sec"),
    extraSec: intSetting("comment_pace_extra_sec"),
  };
}

/**
 * 예약 등록 사이 간격(2026-09-05 추가).
 *
 * 왜 발행에도 간격이 필요한가: 예전에는 `pending` 예약을 전부 뽑아 **간격 없이** 연속으로
 * 올렸다. 실측으로 35편이 30분 안에 등록된 날이 두 번 있었다(8/22·8/31) — 사람이 글을
 * 쓰는 속도가 아니고, 로그인 이상 신호와 겹치면 보호조치의 재료가 된다.
 *
 * 한 실행의 개수 상한은 두지 않는다(2026-09-26, 사용자 결정). 하루치만 올리던 동안 19편이
 * 준비돼 있어도 5편만 올라가 나머지 날짜가 다음 실행까지 비었다. 폭발을 막는 것은 이 간격이다.
 */
export function publishRegisterPace(): Pace {
  return {
    minSec: intSetting("publish_register_pace_min_sec"),
    extraSec: intSetting("publish_register_pace_extra_sec"),
  };
}

/**
 * 다음 동작까지 기다릴 ms(`page.waitForTimeout()`에 그대로 넘긴다). `extraMs`는 실패 직후
 * 백오프처럼 상황에 따라 더하는 시간이라 호출부의 단위(ms)를 유지한다.
 *
 * 여기서는 `Math.random()`을 쓴다 — 스케줄러와 달리 재현성이 필요 없고, 오히려 간격이
 * 매번 같으면 그것만으로 자동화라는 게 드러난다.
 */
export function nextPaceMs(pace: Pace, extraMs = 0): number {
  return pace.minSec * 1000 + extraMs + Math.floor(Math.random() * pace.extraSec * 1000);
}

/**
 * 서로이웃 신청 사이 대기 ms. 기본 간격을 가운데 두고 ±폭 안에서 **호출할 때마다** 새로 뽑는다
 * (15초 ±5초 → 10~20초). 실행 시작에 한 번 정해 두면 30명 내내 같은 간격이 되므로 사람 사이마다
 * 부른다. 폭이 기본 간격보다 크면 음수가 되지 않게 0에서 멈춘다.
 */
export function requestGapMs(baseSec: number, spreadSec: number): number {
  const spreadMs = Math.max(0, spreadSec) * 1000;
  const offset = Math.floor(Math.random() * (spreadMs * 2 + 1)) - spreadMs;
  return Math.max(0, baseSec * 1000 + offset);
}

/** 사람이 읽을 수 있는 중단 사유. 5개 러너가 같은 문구를 쓴다. */
export function breakerMessage(threshold: number, cause: string): string {
  return `연속 실패 ${threshold}회 — ${cause} 가능성이 있어 중단합니다.`;
}
