// 이번 실행의 목표 개수 — 설정값을 무작위 폭만큼 위아래로 흔든다(50개 ± 5개 → 45~55개).
//
// 사용자 요구가 출발점이다: "50으로 설정하면 매일 50이면 이상하잖아? 45~55 사이의 랜덤값으로
// 실제로 돌아줘." 매일 같은 시각에 정확히 같은 개수가 반복되는 것은 사람의 사용 양상이 아니다.
//
// `Math.random()`을 쓴다. AGENTS.md의 금지는 **발행 시각**에 대한 것이고(재계산 시 같은 결과가
// 나와야 이월이 안정적이다), 여기는 반대로 매번 달라지는 것이 목적이라 결정적 해시를 쓰면
// 기능이 사라진다. 간격을 흔드는 `automation-pace.ts`와 같은 판단이다.
//
// 흔드는 자리를 **러너 안**에 둔 이유: 호출부가 손으로 누른 실행(API 라우트)과 자동실행 둘이라
// 한쪽이 빼먹으면 그 경로만 조용히 같은 숫자로 돈다. 러너에 두면 두 경로가 같은 값을 받는다.

/**
 * 이번 실행의 목표를 알리는 이벤트. 다섯 러너의 이벤트 유니온이 모두 이걸 포함한다.
 *
 * 문구(step)로만 알리면 화면이 진행 중에 "완료 12개 / 목표 45개"를 못 만든다 — 목표가
 * 러너 안에서 정해지고, 최종 summary는 끝날 때 한 번만 오기 때문이다. 숫자를 따로 흘려
 * job 히스토리에 남겨 두면 상황판이 그걸 읽는다(문구를 정규식으로 되파싱하지 않는다).
 */
export interface RunTargetEvent {
  type: "target";
  target: number;
  configured: number;
}

/** 설정 개수를 폭 안에서 흔든다. 폭 0이면 설정값 그대로, 음수로는 내려가지 않는다. */
export function rollRunTarget(configured: number, spread: number): number {
  if (spread <= 0) return configured;
  const offset = Math.floor(Math.random() * (spread * 2 + 1)) - spread;
  return Math.max(0, configured + offset);
}

/**
 * 흔든 결과를 사람이 읽을 한 줄로. 설정값과 같으면(폭 0이거나 우연히 같으면) null —
 * "목표 50, 설정 50"은 알려줄 것이 없는 줄이라 로그를 늘리기만 한다.
 */
export function runTargetNotice(
  target: number,
  configured: number,
  spread: number,
  unit: string
): string | null {
  if (target === configured) return null;
  return `이번 실행 목표 ${target}${unit} — 설정 ${configured}${unit}에서 무작위 폭 ±${spread}${unit} 안에서 정했습니다.`;
}
