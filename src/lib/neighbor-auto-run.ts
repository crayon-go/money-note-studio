// 이웃 자동화 자동실행 — 다섯 종이 각자 "매일 HH:MM에 켜짐"을 갖는다.
//
// 예전에는 `neighbor_routines` 테이블에 [하트 → 신청 → 댓글] 단계를 묶어 저장하는 '루틴'
// 기능이었다. 자동화 하나를 켜고 끄려면 루틴을 편집해야 했고, 루틴과 오토파일럿이 각각
// 이웃 작업을 돌릴 수 있어서 같은 자동화가 하루에 두 번 도는 조합이 존재했다. 지금은
// 스케줄러가 이 파일 하나이고, 자동화마다 `_last_run_date`가 있어 하루 두 번이 구조적으로
// 불가능하다.
//
// 실행 모델 — **예정 시각에 대기열에 넣고, 계정이 비는 순서대로 하나씩 돈다.**
//   - instrumentation.ts의 register()가 tick을 시작한다(서버 프로세스당 1개).
//   - tick마다 "켜져 있고, 예정 시각이 지났고, 오늘 아직 안 돈" 자동화를 **전부** 대기열에
//     등록한다(`neighbor_auto_run_history`의 queued 행). 다른 자동화가 돌고 있어도 등록은 한다.
//   - 그 다음 대기열을 앞에서부터 처리한다. 계정이 비어 있지 않으면(다른 자동화·발행 진행 중)
//     이번 tick은 물러나고 다음 tick에 다시 본다. 대기열에 남아 있으므로 잊히지 않는다.
//
// 왜 진짜 동시 실행이 아닌가: 네이버 계정과 브라우저 프로필이 하나다. 모든 네이버 작업이
// `naver-operation-lock.ts`의 잠금 하나를 지나고(발행도 같은 잠금이다), 같은 계정으로 두
// 브라우저가 동시에 활동하는 것은 봇 판정으로 가는 길이다. 그래서 "9시 자동화가 아직 도는데
// 10시 자동화가 시작될 수 있게"를 **대기열**로 풀었다. 10시가 되면 그 자리에서 등록되고,
// 계정이 비는 즉시 시작한다. 예전에는 이 상황에서 10시 것이 따라잡기 창(auto_run_catch_up_min)을
// 넘기면 조용히 그날을 건너뛰었다.
//
// 시각을 지나쳐 서버가 켜진 경우는 `auto_run_catch_up_min`까지만 **등록**한다. 자정에 켠
// 서버가 하루치 활동을 한꺼번에 쏟아내지 않게 하는 가드다.

import { boolSetting, intSetting, setSettingChecked, stringSetting } from "./settings";
import { emitProgress, waitForJobFinal, type Job, type NeighborJobKind } from "./job-registry";
import { kindLabel, startNeighborJob } from "./neighbor-job";
import { currentNaverOperation } from "./naver-operation-lock";
import { logOperation } from "./operation-log";
import { runNeighborRequests } from "./naver-neighbor";
import { runNeighborFeedLikes } from "./naver-neighbor-like";
import { runSearchLikes } from "./naver-search-like";
import { runNeighborComments } from "./naver-neighbor-comment";
import { runSearchComments } from "./naver-search-comment";
import { AUTO_RUN_KEYS, type AutoRunKeys } from "./neighbor-auto-run-keys";
import {
  finishRun,
  markRunStarted,
  nextQueuedRun,
  queueRun,
  reclaimInterruptedRuns,
  requeueRun,
  setRunKeyword,
  todayRunDate,
  type NeighborRunRecord,
} from "./neighbor-run-history";
import {
  DEFAULT_COMMENT_TEMPLATES,
  DEFAULT_NEIGHBOR_MESSAGES,
  parseTemplateList,
} from "./neighbor-templates";
import { suggestNeighborKeywords } from "./neighbor-keyword-pool";

declare global {
  // dev hot-reload에도 tick 루프가 중복 생성되지 않도록 globalThis에 보관.
  var __neighborAutoRunTimer__: NodeJS.Timeout | undefined;
}

// setInterval은 콜백을 기다리지 않는다. 자동화 한 건이 수십 분 돌고 그 뒤 휴식까지 자는
// 동안 tick이 계속 들어오므로, "지금 대기열을 처리 중"을 따로 들고 있어야 한다.
// 실행 중인 job을 보는 것만으로는 부족하다 — 휴식 중에는 도는 job이 없다.
//
// 이 표시는 **처리(drain)만** 막는다. 대기열 등록은 매 tick 그대로 돈다 — 그게 "앞 자동화가
// 도는 중에도 다음 자동화가 자기 시각에 시작될 수 있다"는 요구를 지키는 자리다.
let draining = false;

// 서버가 켜진 뒤 첫 tick에서 한 번, 중단된 행(어제 대기열·'running'으로 남은 행)을 정리한다.
let reclaimed = false;

export function startAutoRunTicker() {
  if (globalThis.__neighborAutoRunTimer__) return;
  // 주기는 설정값(routine_tick_sec). 부팅 시 한 번 읽으므로 변경 후 재시작이 필요하다
  // (레지스트리에 restartRequired로 표시돼 있다). unref로 프로세스 종료를 막지 않는다.
  const tickSec = intSetting("routine_tick_sec");
  const timer = setInterval(() => {
    tickAutoRuns().catch((err) => {
      console.warn("[neighbor-auto-run] tick 실패", err);
    });
  }, tickSec * 1000);
  timer.unref?.();
  globalThis.__neighborAutoRunTimer__ = timer;
  console.log(`[neighbor-auto-run] 이웃 자동실행 ticker 시작 (${tickSec}초 간격)`);
}

async function tickAutoRuns() {
  const today = todayRunDate();

  if (!reclaimed) {
    reclaimed = true;
    const reclaimedCount = reclaimInterruptedRuns(today);
    if (reclaimedCount > 0) {
      logOperation({
        kind: "neighbor",
        status: "failed",
        message: `자동실행 이력 ${reclaimedCount}건을 정리했습니다(서버 재시작으로 중단된 실행·지난 대기열).`,
      });
    }
  }

  // 등록은 항상 한다. 다른 자동화가 도는 중에도 예정 시각이 되면 대기열에 들어가야 한다.
  enqueueDueRuns(today);

  if (draining) return;
  draining = true;
  try {
    await drainQueue(today);
  } finally {
    draining = false;
  }
}

/** 예정 시각이 지난 자동화를 대기열에 등록한다. 등록 시점에 하루 1회 가드를 찍는다. */
function enqueueDueRuns(today: string) {
  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const catchUpMin = intSetting("auto_run_catch_up_min");

  const due = AUTO_RUN_KEYS.filter((keys) => {
    if (!boolSetting(keys.enabled)) return false;
    if (stringSetting(keys.lastRun) === today) return false;
    const runAt = intSetting(keys.hour) * 60 + intSetting(keys.minute);
    if (nowMinutes < runAt) return false;
    return nowMinutes - runAt <= catchUpMin;
  }).sort(
    (a, b) =>
      intSetting(a.hour) * 60 + intSetting(a.minute) - (intSetting(b.hour) * 60 + intSetting(b.minute))
  );

  for (const keys of due) {
    const scheduledAt = `${String(intSetting(keys.hour)).padStart(2, "0")}:${String(
      intSetting(keys.minute)
    ).padStart(2, "0")}`;
    // 완주 여부와 무관하게 등록 시점에 기록 — 실패해도 같은 날 무한 재시도하지 않는다.
    setStringSetting(keys.lastRun, today);
    queueRun({ kind: keys.kind, runDate: today, scheduledAt });
    logOperation({
      kind: "neighbor",
      status: "started",
      message: `${keys.label} 자동실행 대기열 등록 (예정 ${scheduledAt})`,
    });
  }
}

/**
 * 대기열을 앞에서부터 하나씩 처리한다.
 *
 * 계정이 비어 있지 않으면 **되돌아간다**(대기열에 그대로 남는다). 여기서 기다리며 붙잡고
 * 있으면 손으로 누른 실행이 끝나는 순간을 놓치고, tick 하나가 통째로 묶인다.
 */
async function drainQueue(today: string) {
  for (;;) {
    const head = nextQueuedRun(today);
    if (!head) return;

    const busy = currentNaverOperation();
    if (busy) return;

    const outcome = await executeQueuedRun(head);
    if (outcome === "waiting") return;

    // 신청→수락 전환율(keywordStats) 데이터를 채우는 동기화. 자동화 종류와 무관하게
    // 하루 한 번이면 충분하므로 자체 날짜 가드를 둔다.
    await syncAcceptanceOncePerDay(today);

    // 자동화 하나를 마치면 쉰다. 여러 자동화의 시각이 붙어 있어도 연달아 활동하지 않게
    // 하는 장치이고, 처리 중 표시(draining)를 들고 자므로 다음 tick이 끼어들지 않는다.
    await sleep(
      intSetting("routine_step_rest_sec") * 1000 +
        Math.floor(Math.random() * intSetting("routine_step_rest_extra_sec") * 1000)
    );
  }
}

type RunOutcome = "success" | "failed" | "waiting";

/**
 * 대기열 한 건을 실행한다.
 *
 * 이력 행의 마감 책임이 두 곳으로 갈린다는 점이 중요하다. job이 **시작된 뒤**의 마감은
 * `startNeighborJob`의 종료 경로가 한다(요약·주요 로그를 그쪽만 안다). 시작 전에 끝난 경우
 * (키워드를 못 뽑음)만 여기서 마감한다. 양쪽이 다 마감하면 나중에 쓴 쪽이 로그를 지운다.
 */
async function executeQueuedRun(row: NeighborRunRecord): Promise<RunOutcome> {
  const keys = AUTO_RUN_KEYS.find((entry) => entry.kind === row.kind);
  if (!keys) {
    // 표에 없는 종류 = 코드와 DB가 어긋난 상태. 대기열에 남겨 두면 그 행이 영원히 앞을 막는다.
    finishRun(row.id, { status: "failed", message: `자동실행 키 표에 없는 종류입니다: ${row.kind}` });
    return "failed";
  }

  markRunStarted(row.id);

  let keyword = "";
  if (keys.keyword) {
    try {
      keyword = await pickKeyword(keys);
      setRunKeyword(row.id, keyword);
    } catch (err) {
      const message = describe(err);
      finishRun(row.id, { status: "failed", message });
      logOperation({ kind: "neighbor", status: "failed", message: `${keys.label} 자동실행 실패: ${message}` });
      return "failed";
    }
  }

  logOperation({ kind: "neighbor", status: "started", message: `${keys.label} 자동실행 시작` });

  const result = startNeighborJob(keys.kind, (job, signal) => runAutomation(keys, keyword, job, signal), {
    historyId: row.id,
    keyword: keyword || undefined,
    detail: { trigger: "auto", scheduledAt: row.scheduledAt, keyword: keyword || undefined },
  });

  if (!result.created) {
    // 시작 직전에 다른 작업이 잠금을 가져갔다. 실패가 아니라 순서를 기다리는 상태다.
    const label = result.conflict ?? kindLabel(keys.kind);
    requeueRun(row.id, `${label} 실행이 끝난 뒤에 이어서 진행합니다.`);
    return "waiting";
  }

  try {
    await waitForJobFinal(result.job!);
    logOperation({ kind: "neighbor", status: "success", message: `${keys.label} 자동실행 종료` });
    return "success";
  } catch (err) {
    logOperation({
      kind: "neighbor",
      status: "failed",
      message: `${keys.label} 자동실행 실패: ${describe(err)}`,
    });
    return "failed";
  }
}

/**
 * 자동화 한 종을 실제로 돌린다.
 *
 * 수치·그룹·문구는 전부 설정에서 읽는다. 손으로 누른 실행이 라우트에서 읽는 것과 같은 값이다 —
 * 자동실행이 자기 기본값을 따로 갖고 있으면 화면의 숫자를 바꿔도 자동실행만 옛 값으로 돈다.
 */
function runAutomation(keys: AutoRunKeys, keyword: string, job: Job, signal: AbortSignal): Promise<unknown> {
  // 두 유니온이 어긋나면 여기서 컴파일이 깨진다(neighbor-auto-run-keys.ts 머리 주석).
  const kind: NeighborJobKind = keys.kind;
  const onEvent = (event: { type: string }) => emitProgress(job, event.type, event);
  switch (kind) {
    case "neighbor-request":
      return runNeighborRequests({
        keyword,
        limit: intSetting("neighbor_request_per_run"),
        intervalSeconds: intSetting("neighbor_request_interval_sec"),
        groupName: stringSetting("neighbor_request_group"),
        messages: parseTemplateList(stringSetting("neighbor_request_messages"), DEFAULT_NEIGHBOR_MESSAGES),
        signal,
        onEvent,
      });
    case "neighbor-feed-like":
      return runNeighborFeedLikes({ targetCount: intSetting("like_feed_per_run"), signal, onEvent });
    case "neighbor-search-like":
      return runSearchLikes({
        keyword,
        targetCount: intSetting("like_search_per_run"),
        signal,
        onEvent,
      });
    case "neighbor-comment":
      return runNeighborComments({
        sortType: stringSetting("neighbor_comment_sort") === "added" ? "added" : "updated",
        visitCount: intSetting("comment_neighbor_per_run"),
        // 전체 방문은 설정을 켜도 자동실행에서는 쓰지 않는다. 무인 실행이라 실수를 눈으로
        // 잡을 사람이 없고, 이웃이 늘수록 발송량이 자동으로 커진다.
        visitAll: false,
        commentTemplates: parseTemplateList(
          stringSetting("neighbor_comment_templates"),
          DEFAULT_COMMENT_TEMPLATES
        ),
        aiComment: boolSetting("comment_ai_enabled"),
        signal,
        onEvent,
      });
    case "neighbor-search-comment":
      return runSearchComments({
        keyword,
        visitCount: intSetting("comment_search_per_run"),
        commentTemplates: parseTemplateList(
          stringSetting("neighbor_comment_templates"),
          DEFAULT_COMMENT_TEMPLATES
        ),
        aiComment: boolSetting("comment_search_ai_enabled"),
        signal,
        onEvent,
      });
  }
}

async function syncAcceptanceOncePerDay(today: string) {
  if (stringSetting("neighbor_accept_sync_last_run_date") === today) return;
  setStringSetting("neighbor_accept_sync_last_run_date", today);
  try {
    const { syncAcceptedNeighbors } = await import("./neighbor-accept-sync");
    await syncAcceptedNeighbors();
  } catch (err) {
    logOperation({ kind: "neighbor", status: "failed", message: `수락 동기화 실패: ${describe(err)}` });
  }
}

/**
 * 검색형 자동화가 쓸 키워드를 실행 직전에 새로 뽑는다.
 *
 * 뽑은 키워드는 설정에 남긴다 — 화면이 "오늘 무엇으로 돌았는지"를 보여줄 유일한 근거이고,
 * 다음 실행에서 그 키워드를 제외해 이틀 연속 같은 검색을 하지 않게 하는 근거이기도 하다.
 *
 * 하나도 못 뽑으면 **던진다.** 키워드 없이 도는 경로를 만들면 검색 결과가 비거나 엉뚱한
 * 대상에 하트·댓글을 남긴다.
 */
async function pickKeyword(keys: AutoRunKeys): Promise<string> {
  const previous = stringSetting(keys.keyword);
  const exclude = new Set(previous ? [previous] : []);
  const picked = (await suggestNeighborKeywords(exclude, 1))[0] ?? "";
  if (!picked) {
    throw new Error("검색 키워드를 뽑지 못했습니다(트렌드 수집·주제 풀이 모두 비었습니다).");
  }
  setStringSetting(keys.keyword, picked);
  logOperation({ kind: "neighbor", status: "started", message: `${keys.label} 자동실행 키워드 선정: ${picked}` });
  return picked;
}

// 자동실행의 내부 상태 쓰기. 검증 실패는 키 오타나 레지스트리 불일치뿐이므로 조용히
// 넘기지 않고 로그를 남긴다 — 날짜 기록이 실패하면 하루 1회 가드가 풀린다.
function setStringSetting(key: string, value: string) {
  const result = setSettingChecked(key, value);
  if (!result.ok) console.warn(`[neighbor-auto-run] ${key} 저장 실패: ${result.error}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
