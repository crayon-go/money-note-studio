// 성과 자동 수집 ticker — Creator Advisor + 발행 글 공감/댓글을 매일 자동 수집.
//
// 기존엔 대시보드의 "통계 조회"/"성과 수집" 버튼을 눌러야만 수집됐고, 그 결과
// creator_advisor_daily_metrics가 며칠씩 끊기는 문제가 있었다(2026-06-28 이후 중단 실측).
// 매일 지정 시각(기본 05:30, autopilot 기본 06:00보다 앞) 이후 첫 tick에서 1회 수집한다.
//
// 브라우저 세션 충돌 방지: 발행/이웃 job이 돌고 있으면 그 tick은 건너뛰고
// 다음 tick(10분 후)에 재시도한다. 같은 날 성공하면 다시 돌지 않는다.

import fs from "node:fs";
import { getSetting, setSetting } from "./settings-store";
import { intSetting } from "./settings";
import { NAVER_SESSION_PATH } from "./naver-session";
import { logOperation } from "./operation-log";
import { runWithNaverOperation, tryAcquireNaverOperation } from "./naver-operation-lock";

declare global {
  var __metricsCollectTimer__: NodeJS.Timeout | undefined;
}

// 실행 시각·주기·타임아웃은 모두 설정값이다(그룹: 자동 실행 주기). 부팅 시 읽으므로
// 변경 후 재시작이 필요하다. LAST_SUCCESS_KEY는 내부 상태 키로 설정 화면에 노출하지 않는다.
const LAST_SUCCESS_KEY = "metrics_collect_last_success_date";

// 수집 전체 상한(metrics_collect_timeout_min). 이 시간을 넘기면 실패로 처리하고 락을 놓는다 —
// 수집이 매달려서 네이버 로그인·발행·이웃 작업까지 막는 상황을 막는다(2026-07-26 실측 교착).
// 글 500개 × (대기 1~2초 + 페이지 로드) 정상 소요는 30분 내외다.

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function runDailyCollection(): Promise<boolean> {
  // 세션 없으면 수집 불가 — 시도 자체를 미룬다(다음 tick 재시도).
  if (!fs.existsSync(NAVER_SESSION_PATH)) return false;

  const lease = tryAcquireNaverOperation("metrics-collect-auto", "자동 성과 수집");
  if (!lease) return false;
  const timeoutMin = intSetting("metrics_collect_timeout_min");
  await runWithNaverOperation(lease, async () => {
    const run = () =>
      withTimeout(
        collectDailyMetrics(),
        timeoutMin * 60_000,
        `성과 수집이 ${timeoutMin}분을 넘겨 중단했습니다.`
      );
    try {
      await run();
    } catch (first) {
      // 세션 만료가 원인일 때만 1회 복구 재시도.
      //
      // **사전 갱신이 아니라 사후 복구인 이유**: 매일 같은 시각에 세션 확인/재로그인을
      // 돌리면 그 자체가 규칙적인 반복 패턴이 된다(2026-07-03 판단). 그래서 성공하는
      // 날에는 로그인 관련 동작이 전혀 없고, 실제로 만료돼 실패한 날에만 재로그인한다.
      //
      // ensureNaverSession은 살아 있는 세션이면 재로그인하지 않으므로, 만료가 아닌
      // 원인(타임아웃·네이버 응답 변경 등)으로 실패한 경우엔 그대로 원래 오류를 던진다
      // — 무관한 실패를 로그인 문제로 덮어 원인을 가리지 않게.
      const { ensureNaverSession } = await import("./ensure-naver-session");
      const sess = await ensureNaverSession();
      if (!sess.reloggedIn) throw first;
      console.log("[metrics-collect] 세션 만료로 실패 → 자동 재로그인 후 1회 재시도");
      await run();
    }
  });
  return true;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function collectDailyMetrics(): Promise<void> {

  // 세션 사전 갱신(ensureNaverSession)은 여기서 하지 않는다 — 매일 같은 시각 세션 확인/
  // 재로그인은 그 자체가 반복 패턴이 된다(2026-07-03 사용자 판단). 대신 만료로 실패했을
  // 때만 호출부(runDailyCollection)가 재로그인 후 1회 재시도한다.

  const {
    fetchCreatorAdvisorSnapshot,
    saveCreatorAdvisorSnapshot,
    fetchCreatorAdvisorDetailSnapshot,
    saveCreatorAdvisorDetailSnapshot,
    fetchCreatorAdvisorArticleMetrics,
  } = await import("./creator-advisor");
  const { collectPublishedMetrics, syncViewCountsFromArticleMetrics } = await import("./post-metrics");
  const { backfillPostUrls } = await import("./post-url-backfill");

  // 1) Creator Advisor: 일별 지표 + referrer + 트렌드 키워드 + 글별 조회/체류
  const snapshot = await fetchCreatorAdvisorSnapshot();
  saveCreatorAdvisorSnapshot(snapshot);
  if (!snapshot.ok) throw new Error(snapshot.message ?? "Creator Advisor 스냅샷 실패");
  const detail = await fetchCreatorAdvisorDetailSnapshot(15);
  if (detail.ok) saveCreatorAdvisorDetailSnapshot(detail);
  const articleStats = await fetchCreatorAdvisorArticleMetrics(200, 15);

  // 2) 발행 글 공감/댓글 (URL 백필 먼저 — URL 없는 글은 측정 대상에서 빠지므로)
  await backfillPostUrls().catch(() => {});
  const postStats = await collectPublishedMetrics({ limit: 500 });

  // 3) 어드바이저 일별 조회수 → post_metrics.view_count 누적 백필
  const synced = syncViewCountsFromArticleMetrics();

  // 검색 노출 체크는 여기서 돌리지 않는다 — 매일 정시 실행은 반복 패턴이 된다는 사용자
  // 판단(2026-07-03)에 따라 "대시보드 새로고침 + 마지막 체크가 오래됐을 때"만 실행
  // (maybeCheckSearchExposure, /api/metrics/collect GET에서 트리거).

  logOperation({
    kind: "publish",
    status: postStats.failed > 0 || articleStats.failed > 0 ? "warn" : "success",
    message: `성과 수집 완료(자동): 글지표 ${articleStats.measured}건, 공감/댓글 ${postStats.measured}건, 조회수 백필 ${synced}행`,
    detail: { articleStats, postStats, synced, detailOk: detail.ok },
  });
}

export function startMetricsCollectTicker() {
  if (globalThis.__metricsCollectTimer__) return;

  const runAfterHour = intSetting("metrics_collect_after_hour");
  const runAfterMinute = intSetting("metrics_collect_after_minute");
  const tickMin = intSetting("metrics_tick_min");

  let running = false;
  const tick = () => {
    const now = new Date();
    if (now.getHours() < runAfterHour || (now.getHours() === runAfterHour && now.getMinutes() < runAfterMinute)) return;
    const today = todayLocal();
    if (getSetting(LAST_SUCCESS_KEY) === today) return;
    if (running) return;
    running = true;
    runDailyCollection()
      .then((ran) => {
        if (!ran) return;
        setSetting(LAST_SUCCESS_KEY, today);
        console.log("[metrics-collect] 일일 성과 수집 완료");
      })
      .catch((err) => {
        // 실패 시 last_success 미기록 → 다음 tick에서 자동 재시도
        console.warn("[metrics-collect] 수집 실패, 다음 tick 재시도", err instanceof Error ? err.message : err);
        logOperation({
          kind: "publish",
          status: "failed",
          message: `성과 수집 실패(자동): ${err instanceof Error ? err.message : String(err)}`,
        });
      })
      .finally(() => {
        running = false;
      });
  };

  tick();
  const timer = setInterval(tick, tickMin * 60 * 1000);
  timer.unref?.();
  globalThis.__metricsCollectTimer__ = timer;
  console.log(
    `[metrics-collect] 성과 자동 수집 ticker 시작 (매일 ${runAfterHour}:${String(runAfterMinute).padStart(2, "0")} 이후, ${tickMin}분 간격 체크)`
  );
}
