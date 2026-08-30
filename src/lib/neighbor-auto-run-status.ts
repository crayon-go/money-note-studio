// 자동실행 현황 한 판 — 다섯 자동화의 켜짐·대기·진행·직전 결과를 한 덩어리로 만든다.
//
// 두 화면이 같은 데이터를 쓴다: 이웃 페이지의 자동화별 패널(그 종류 하나만)과 홈의 현황판
// (다섯 개 요약). 화면마다 따로 계산하면 같은 사실을 두 곳에서 다르게 보여주게 된다.
//
// 진행 중인 실행의 숫자는 **DB가 아니라 job 레지스트리**에서 온다. 실행 중에는 아직 요약이
// 없으므로(요약은 끝날 때 한 번 나온다) 그때까지 흐른 이벤트를 세는 것이 유일한 방법이다.

import { getJob } from "./job-registry";
import { neighborJobKey } from "./neighbor-job";
import { currentNaverOperation } from "./naver-operation-lock";
import { AUTO_RUN_KEYS } from "./neighbor-auto-run-keys";
import {
  countsFromEvents,
  keyLogLines,
  latestFinishedRun,
  queuedRuns,
  recentRuns,
  runningRuns,
  todayRunDate,
  type NeighborRunLogLine,
  type NeighborRunRecord,
} from "./neighbor-run-history";
import { boolSetting, intSetting, stringSetting } from "./settings";
import type { AutoRunKind } from "./neighbor-auto-run-keys";

/** 패널에 보여줄 실행 이력 한 줄. 로그는 무거워서 최근 1건에만 붙인다. */
export interface AutoRunRunView {
  id: number;
  trigger: "auto" | "manual";
  status: "queued" | "running" | "success" | "failed" | "cancelled";
  scheduledAt: string | null;
  keyword: string | null;
  target: number | null;
  visited: number | null;
  done: number | null;
  message: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationSec: number | null;
}

export interface AutoRunLive {
  /** 서버가 job을 시작한 시각(로컬 "HH:MM:SS"). */
  startedAt: string;
  elapsedSec: number;
  target: number | null;
  visited: number;
  done: number;
}

export type AutoRunState = "running" | "queued" | "idle" | "off";

export interface AutoRunKindStatus {
  kind: AutoRunKind;
  label: string;
  countNoun: string;
  enabled: boolean;
  /** 매일 예정 시각 "HH:MM". */
  scheduledAt: string;
  configuredCount: number;
  /** 직전에 쓴(또는 곧 쓸) 검색 키워드. 키워드를 안 쓰는 자동화는 빈 문자열. */
  keyword: string;
  /** 마지막으로 자동실행을 등록한 날짜(YYYY-MM-DD). 오늘이면 오늘 몫은 이미 나갔다. */
  lastRunDate: string;
  state: AutoRunState;
  live: AutoRunLive | null;
  /** 대기열에 들어간 시각(로컬 "YYYY-MM-DD HH:MM:SS"). 대기 중일 때만. */
  queuedAt: string | null;
  /** 마지막으로 끝난 실행. 없으면 null. */
  last: AutoRunRunView | null;
  recent: AutoRunRunView[];
  /** 진행 중이면 지금까지의 주요 로그, 아니면 마지막 실행의 주요 로그. */
  logs: NeighborRunLogLine[];
}

export interface AutoRunStatusPayload {
  today: string;
  tickSec: number;
  catchUpMin: number;
  /** 지금 네이버 계정을 쓰고 있는 작업 이름(발행 포함). 비어 있으면 null. */
  busyLabel: string | null;
  /** 대기 중인 자동화 종류(순서대로). */
  queue: AutoRunKind[];
  runs: AutoRunKindStatus[];
}

const RECENT_LIMIT = 5;

export function autoRunStatus(): AutoRunStatusPayload {
  const today = todayRunDate();
  const queued = queuedRuns(today);
  const running = runningRuns();
  const busy = currentNaverOperation();

  const runs = AUTO_RUN_KEYS.map((keys): AutoRunKindStatus => {
    const enabled = boolSetting(keys.enabled);
    const scheduledAt = `${String(intSetting(keys.hour)).padStart(2, "0")}:${String(
      intSetting(keys.minute)
    ).padStart(2, "0")}`;
    const job = getJob(neighborJobKey(keys.kind));
    const jobRunning = job?.status === "running";
    const historyRunning = running.find((row) => row.kind === keys.kind);
    const queuedRow = queued.find((row) => row.kind === keys.kind);
    const recent = recentRuns(keys.kind, RECENT_LIMIT);
    const finished = latestFinishedRun(keys.kind);

    // 진행 중 판정은 job 레지스트리를 우선한다 — 실제로 브라우저를 돌리고 있는 쪽이다.
    // DB의 'running' 행만 남았다면(프로세스가 죽은 뒤) 다음 tick의 정리가 마감한다.
    const state: AutoRunState = jobRunning || historyRunning
      ? "running"
      : queuedRow
        ? "queued"
        : enabled
          ? "idle"
          : "off";

    const liveCounts = jobRunning ? countsFromEvents(job?.history) : null;
    const live: AutoRunLive | null =
      jobRunning && job
        ? {
            startedAt: clockOf(job.startedAt),
            elapsedSec: Math.max(0, Math.round((Date.now() - job.startedAt) / 1000)),
            target: liveCounts?.target ?? null,
            visited: liveCounts?.visited ?? 0,
            done: liveCounts?.done ?? 0,
          }
        : null;

    return {
      kind: keys.kind,
      label: keys.label,
      countNoun: keys.countNoun,
      enabled,
      scheduledAt,
      configuredCount: intSetting(keys.perRun),
      keyword: keys.keyword ? stringSetting(keys.keyword) : "",
      lastRunDate: stringSetting(keys.lastRun),
      state,
      live,
      queuedAt: queuedRow?.queuedAt ?? null,
      last: finished ? toView(finished) : null,
      recent: recent.map(toView),
      logs: jobRunning ? keyLogLines(job?.history) : (recent[0]?.log ?? []),
    };
  });

  return {
    today,
    tickSec: intSetting("routine_tick_sec"),
    catchUpMin: intSetting("auto_run_catch_up_min"),
    busyLabel: busy?.label ?? null,
    queue: queued.map((row) => row.kind as AutoRunKind),
    runs,
  };
}

function toView(record: NeighborRunRecord): AutoRunRunView {
  return {
    id: record.id,
    trigger: record.trigger,
    status: record.status,
    scheduledAt: record.scheduledAt,
    keyword: record.keyword,
    target: record.target,
    visited: record.visited,
    done: record.done,
    message: record.message,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationSec: record.durationSec,
  };
}

function clockOf(ts: number): string {
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(
    date.getSeconds()
  ).padStart(2, "0")}`;
}
