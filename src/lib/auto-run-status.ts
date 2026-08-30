// 자동실행 현황 한 판 — 이웃 자동화 다섯 개 + 글 발행의 켜짐·대기·진행·직전 결과를 한 덩어리로 만든다.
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
  latestRun,
  queuedRuns,
  recentRuns,
  runningRuns,
  todayRunDate,
  type AutoRunLogLine,
  type AutoRunRecord,
} from "./auto-run-history";
import { boolSetting, intSetting, stringSetting } from "./settings";
import type { AutoRunKind } from "./neighbor-auto-run-keys";

/** 글 발행 줄의 종류 키. 이웃 종류와 섞이지 않게 상수로 둔다. */
export const PUBLISH_RUN_KIND = "publish";

/** 패널에 보여줄 실행 이력 한 줄. 로그는 무거워서 최근 1건에만 붙인다. */
export interface AutoRunRunView {
  id: number;
  trigger: "auto" | "manual";
  status: "queued" | "running" | "success" | "warn" | "failed" | "cancelled";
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
  /** 실행이 시작된 시각(로컬 "HH:MM:SS"). */
  startedAt: string;
  elapsedSec: number;
  target: number | null;
  /** 지금까지 열어 본 대상 수. 세지 않는 자동화(글 발행)는 null. */
  visited: number | null;
  done: number;
}

export type AutoRunState = "running" | "queued" | "idle" | "off";

export interface AutoRunKindStatus {
  /**
   * 이웃 자동화 다섯 종류 + 글 발행.
   *
   * 글 발행을 `AUTO_RUN_KEYS`에 넣지 않은 이유가 여기 있다 — 그 목록은 이웃 티커가 순회하며
   * 대기열에 넣는 대상이라, 발행을 끼우면 이웃 스케줄러가 발행까지 돌리려 든다. 발행은 자기
   * 스케줄러(`autopilot.ts`)를 갖고 있고, 공유하는 것은 이력 표와 이 화면뿐이다.
   */
  kind: AutoRunKind | typeof PUBLISH_RUN_KIND;
  label: string;
  countNoun: string;
  enabled: boolean;
  /** 매일 예정 시각 "HH:MM". 글 발행은 분이 0 고정이다. */
  scheduledAt: string;
  configuredCount: number;
  /** 직전에 쓴(또는 곧 쓸) 검색 키워드. 키워드를 안 쓰는 자동화(글 발행 포함)는 빈 문자열. */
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
  logs: AutoRunLogLine[];
}

export interface AutoRunStatusPayload {
  today: string;
  tickSec: number;
  catchUpMin: number;
  /** 지금 네이버 계정을 쓰고 있는 작업 이름(발행 포함). 비어 있으면 null. */
  busyLabel: string | null;
  /** 대기 중인 자동화 종류(순서대로). 글 발행은 이웃 대기열을 타지 않으므로 여기 오지 않는다. */
  queue: AutoRunKind[];
  runs: AutoRunKindStatus[];
}

const RECENT_LIMIT = 5;

export function autoRunStatus(): AutoRunStatusPayload {
  const today = todayRunDate();
  const queued = queuedRuns(today);
  const running = runningRuns();
  const busy = currentNaverOperation();

  const runs: AutoRunKindStatus[] = AUTO_RUN_KEYS.map((keys): AutoRunKindStatus => {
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

  runs.push(publishStatus(running));

  return {
    today,
    tickSec: intSetting("routine_tick_sec"),
    catchUpMin: intSetting("auto_run_catch_up_min"),
    busyLabel: busy?.label ?? null,
    queue: queued.map((row) => row.kind as AutoRunKind),
    runs,
  };
}

/**
 * 글 발행 줄. 자동 운전(autopilot)이 만든 행과 사람이 누른 예약 등록이 같은 종류로 쌓인다 —
 * 이웃 자동화에서 자동/직접 실행을 한 줄에 모아 보여주는 것과 같은 규칙이다.
 *
 * 진행 중 숫자를 job 레지스트리에서 읽지 않는다. 발행 job 모듈은 Playwright·워커까지 끌고
 * 오므로 현황 조회 경로에 import할 것이 아니고, 발행 쪽이 진행 개수를 이력 행에 적어 둔다.
 */
function publishStatus(running: AutoRunRecord[]): AutoRunKindStatus {
  const enabled = boolSetting("autopilot_enabled");
  const scheduledAt = `${String(intSetting("autopilot_hour")).padStart(2, "0")}:00`;
  const recent = recentRuns(PUBLISH_RUN_KIND, RECENT_LIMIT);
  const finished = latestFinishedRun(PUBLISH_RUN_KIND);
  const current = running.find((row) => row.kind === PUBLISH_RUN_KIND);
  // 진행 중이면 그 행의 로그가 최신이다(자동 운전이 단계마다 갱신한다).
  const logSource = current ?? latestRun(PUBLISH_RUN_KIND);

  return {
    kind: PUBLISH_RUN_KIND,
    label: "글 발행",
    countNoun: "발행",
    enabled,
    scheduledAt,
    configuredCount: intSetting("daily_publish_count"),
    keyword: "",
    lastRunDate: stringSetting("autopilot_last_run_date"),
    state: current ? "running" : enabled ? "idle" : "off",
    live: current ? liveFromRecord(current) : null,
    queuedAt: null,
    last: finished ? toView(finished) : null,
    recent: recent.map(toView),
    logs: logSource?.log ?? [],
  };
}

/** 진행 중 행의 시작 시각·경과·개수. DB의 "YYYY-MM-DD HH:MM:SS"는 로컬 시각이다. */
function liveFromRecord(record: AutoRunRecord): AutoRunLive {
  const started = record.startedAt ? new Date(record.startedAt.replace(" ", "T")) : null;
  const startedMs = started && !Number.isNaN(started.getTime()) ? started.getTime() : Date.now();
  return {
    startedAt: record.startedAt?.slice(11) ?? clockOf(startedMs),
    elapsedSec: Math.max(0, Math.round((Date.now() - startedMs) / 1000)),
    target: record.target,
    // 발행에는 "확인" 개수가 없다 — 0으로 채우면 화면에 "확인 0개"가 붙어 안 한 일을
    // 실패한 것처럼 보인다. null이면 그 문구를 아예 안 붙인다(이웃 쪽은 0에서 시작한다).
    visited: record.visited,
    done: record.done ?? 0,
  };
}

function toView(record: AutoRunRecord): AutoRunRunView {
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
