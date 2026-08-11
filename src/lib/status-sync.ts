// 발행 상태 동기화 ticker — scheduled→published 전환을 페이지 로드와 무관하게 주기 실행.
//
// 기존엔 listTopics()(페이지 로드/topics API)가 호출될 때만 전환됐다. 페이지를 안 열면
// 통계 수집·이웃 키워드 추출·autopilot이 옛 상태(scheduled)를 보는 문제가 있었다.
// 주기(설정: status_sync_interval_min, 기본 5분)마다 syncPublishedStatus()를 돌려
// 서버가 항상 최신 상태를 유지한다.

import { syncPublishedStatus } from "./topics-query";
import { intSetting } from "./settings";

declare global {
  var __statusSyncTimer__: NodeJS.Timeout | undefined;
}

export function startStatusSyncTicker() {
  if (globalThis.__statusSyncTimer__) return;
  const tick = () => {
    try {
      const changed = syncPublishedStatus();
      if (changed > 0) console.log(`[status-sync] ${changed}건 published 전환`);
    } catch (err) {
      console.warn("[status-sync] tick 실패", err);
    }
  };
  tick(); // 기동 직후 1회
  // 부팅 시 한 번 읽는다 — 설정 변경 후에는 재시작이 필요하다(레지스트리 restartRequired).
  const intervalMin = intSetting("status_sync_interval_min");
  const timer = setInterval(tick, intervalMin * 60 * 1000);
  timer.unref?.();
  globalThis.__statusSyncTimer__ = timer;
  console.log(`[status-sync] 발행 상태 동기화 ticker 시작 (${intervalMin}분 간격)`);
}
