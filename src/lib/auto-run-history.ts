// 자동실행 1회 = auto_run_history 1행. 이웃 자동화 다섯 개와 글 발행(자동 운전·수동 예약 등록)이
// 같은 표를 쓴다 — 현황판이 "무엇이 언제 시작해 언제 끝났는지"를 한 목록으로 보여주기 때문이다.
//
// 왜 operation_logs로 안 되는가: 거기엔 "시작"과 "완료"가 별개 행으로 들어가고 둘을 한 쌍으로
// 묶을 키가 없다. 화면에 "9시 12분 시작 → 9시 41분 완료(29분) · 하트 47개"를 만들려면 한 실행이
// 한 행이어야 한다. 대기열도 같은 표에 둔다(status='queued') — 프로세스 메모리에 두면 서버를
// 다시 켰을 때 대기 중이던 자동화가 조용히 사라진다(`_last_run_date`는 이미 오늘로 찍혀 있어서
// 다시 등록되지도 않는다).
//
// 시각은 전부 KST다 — `kst.ts`의 `SQL_NOW`만 지난다(SQLite의 CURRENT_TIMESTAMP는 UTC라
// 화면에 9시간 전으로 찍힌다).

import { db } from "./db";
import type { JobEvent, NeighborJobKind } from "./job-registry";
import { kstDateKey, kstStamp, SQL_JULIAN_NOW, SQL_NOW } from "./kst";

/**
 * 이력에 남는 자동실행 종류. 이웃 job 종류 + 글 발행이다.
 *
 * `"publish"`는 **이웃 자동실행 목록(`AUTO_RUN_KEYS`)에 넣지 않는다** — 그 목록은 이웃 티커가
 * 순회하며 대기열에 넣는 대상이고, 발행은 자동 운전(`autopilot.ts`)이 자기 시각에 돈다.
 * 여기서만 같은 표를 공유한다.
 */
export type AutoRunHistoryKind = NeighborJobKind | "publish";

/**
 * `warn`은 글 발행 때문에 있다. 자동 운전은 단계가 네 개라 "발행은 됐는데 초안 한 건이 실패한"
 * 실행이 실제로 나온다. 실패로 적으면 나간 글이 실패로 보이고, 성공으로 적으면 실패가 사라진다.
 */
export type AutoRunRecordStatus = "queued" | "running" | "success" | "warn" | "failed" | "cancelled";
export type AutoRunTrigger = "auto" | "manual";

export interface AutoRunLogLine {
  at: string;
  message: string;
}

export interface AutoRunRecord {
  id: number;
  kind: AutoRunHistoryKind;
  trigger: AutoRunTrigger;
  runDate: string;
  /** 자동실행이 예정돼 있던 시각("HH:MM"). 손으로 누른 실행은 null. */
  scheduledAt: string | null;
  status: AutoRunRecordStatus;
  keyword: string | null;
  target: number | null;
  visited: number | null;
  done: number | null;
  message: string | null;
  log: AutoRunLogLine[];
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationSec: number | null;
}

// 한 실행에 보관할 주요 로그 줄 수. 사용자 요구가 "모든 진행 로그를 보여줄 필요는 없고 주요
// 내용들에 대한 로그만"이라 대상 1건당 1줄인 result 이벤트는 아예 담지 않는다(단계 안내만).
// 이 숫자는 운영 수치가 아니라 메모리·행 크기 보호용이라 코드에 둔다(job-registry의
// HISTORY_LIMIT과 같은 성격).
const KEY_LOG_LIMIT = 60;

const SELECT = `SELECT id, kind, trigger_source, run_date, scheduled_at, status, keyword, target_count,
                       visited_count, done_count, message, log, queued_at, started_at, finished_at, duration_sec
                FROM auto_run_history`;

interface Row {
  id: number;
  kind: string;
  trigger_source: string;
  run_date: string;
  scheduled_at: string | null;
  status: string;
  keyword: string | null;
  target_count: number | null;
  visited_count: number | null;
  done_count: number | null;
  message: string | null;
  log: string | null;
  queued_at: string;
  started_at: string | null;
  finished_at: string | null;
  duration_sec: number | null;
}

function toRecord(row: Row): AutoRunRecord {
  return {
    id: row.id,
    kind: row.kind as AutoRunHistoryKind,
    trigger: row.trigger_source as AutoRunTrigger,
    runDate: row.run_date,
    scheduledAt: row.scheduled_at,
    status: row.status as AutoRunRecordStatus,
    keyword: row.keyword,
    target: row.target_count,
    visited: row.visited_count,
    done: row.done_count,
    message: row.message,
    log: parseLog(row.log),
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationSec: row.duration_sec,
  };
}

// 로그는 우리가 쓴 JSON이지만 형태가 어긋나면 화면 전체가 깨지는 것보다 그 실행의 로그만
// 비는 쪽이 낫다 — 이력은 참고용이고, 실행 결과(개수·시각)는 별도 컬럼에 있다.
function parseLog(raw: string | null): AutoRunLogLine[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((line): line is AutoRunLogLine =>
        Boolean(line) && typeof line === "object" && typeof (line as AutoRunLogLine).message === "string"
      )
      .map((line) => ({ at: typeof line.at === "string" ? line.at : "", message: line.message }));
  } catch {
    return [];
  }
}

export function todayRunDate(): string {
  return kstDateKey();
}

/** 예정 시각이 된 자동실행을 대기열에 넣는다. 반환값은 행 id. */
export function queueRun(input: {
  kind: AutoRunHistoryKind;
  runDate: string;
  scheduledAt: string | null;
  trigger?: AutoRunTrigger;
}): number {
  const result = db()
    .prepare(
      `INSERT INTO auto_run_history (kind, trigger_source, run_date, scheduled_at, status, queued_at)
       VALUES (?, ?, ?, ?, 'queued', ${SQL_NOW})`
    )
    .run(input.kind, input.trigger ?? "auto", input.runDate, input.scheduledAt);
  return Number(result.lastInsertRowid);
}

/**
 * 대기열을 거치지 않고 바로 시작하는 실행 — 손으로 누른 이웃 자동화, 그리고 글 발행 전부가
 * 이 경로다(발행은 이웃 대기열을 타지 않는다).
 *
 * `trigger`에 기본값을 두지 않는다. "자동으로 돈 실행"과 "사람이 누른 실행"은 화면에서 다르게
 * 읽히므로 새 호출부가 빼먹고 조용히 한쪽으로 몰리면 안 된다.
 */
export function startRunNow(input: {
  kind: AutoRunHistoryKind;
  trigger: AutoRunTrigger;
  keyword?: string | null;
  /** 자동으로 시작했다면 예정 시각("HH:MM"). 사람이 누른 실행은 넣지 않는다. */
  scheduledAt?: string | null;
}): number {
  const result = db()
    .prepare(
      `INSERT INTO auto_run_history
         (kind, trigger_source, run_date, scheduled_at, status, keyword, queued_at, started_at)
       VALUES (?, ?, ?, ?, 'running', ?, ${SQL_NOW}, ${SQL_NOW})`
    )
    .run(
      input.kind,
      input.trigger,
      todayRunDate(),
      input.scheduledAt ?? null,
      input.keyword?.trim() || null
    );
  return Number(result.lastInsertRowid);
}

export function markRunStarted(id: number, keyword?: string | null): void {
  db()
    .prepare(
      `UPDATE auto_run_history
       SET status = 'running',
           started_at = ${SQL_NOW},
           keyword = COALESCE(?, keyword)
       WHERE id = ?`
    )
    .run(keyword?.trim() || null, id);
}

export function setRunKeyword(id: number, keyword: string): void {
  if (!keyword.trim()) return;
  db().prepare("UPDATE auto_run_history SET keyword = ? WHERE id = ?").run(keyword.trim(), id);
}

/**
 * 진행 중인 실행의 개수를 갱신한다.
 *
 * 이웃 자동화는 job 레지스트리의 이벤트를 세면 되지만(`countsFromEvents`), 글 발행은 현황판이
 * job을 직접 볼 수 없다 — 발행 job 모듈은 Playwright까지 끌고 오므로 현황 조회 경로에 import할
 * 것이 아니다. 그래서 발행 쪽은 진행을 이 표에 적어 두고 화면은 표만 읽는다.
 */
export function updateRunProgress(id: number, counts: Partial<AutoRunCounts>): void {
  db()
    .prepare(
      `UPDATE auto_run_history
       SET target_count = COALESCE(?, target_count),
           visited_count = COALESCE(?, visited_count),
           done_count = COALESCE(?, done_count)
       WHERE id = ?`
    )
    .run(counts.target ?? null, counts.visited ?? null, counts.done ?? null, id);
}

/**
 * 진행 중에도 주요 로그를 보이게 한다. 자동 운전은 job 레지스트리에 없어서(단계마다 다른 job을
 * 만든다) 끝날 때까지 기다리면 한 시간 넘게 "진행 중"만 보인다.
 */
export function setRunLog(id: number, lines: AutoRunLogLine[]): void {
  // 명시적인 스냅샷 교체다. 여러 작성자가 이어 쓰는 실행은 appendRunLog를 사용한다.
  const bounded = lines.slice(-KEY_LOG_LIMIT).map((line) => ({ ...line, message: line.message.slice(0, 1000) }));
  db().prepare("UPDATE auto_run_history SET log = ? WHERE id = ?")
    .run(bounded.length ? JSON.stringify(bounded) : null, id);
}

/** SE3 세부 조작 대신 등록·복구·대기·중단의 주요 안내만 호출부에서 보낸다. */
export function appendRunLog(id: number, message: string): void {
  if (!message.trim()) return;
  const conn = db();
  conn.transaction(() => {
    const row = conn.prepare("SELECT log FROM auto_run_history WHERE id = ?").get(id) as { log: string | null } | undefined;
    const lines = parseLog(row?.log ?? null);
    lines.push({ at: kstStamp(), message: message.trim() });
    setRunLog(id, lines);
  })();
}

/**
 * 시작 직전에 다른 네이버 작업이 끼어들어 시작하지 못한 경우 — 대기열로 돌려놓는다.
 * 실패로 마감하면 그 자동화는 하루를 건너뛴다(`_last_run_date`가 이미 오늘이라 다시
 * 등록되지 않는다). 순서를 기다리는 것과 실패는 다르다.
 */
export function requeueRun(id: number, message: string): void {
  db()
    .prepare(
      `UPDATE auto_run_history
       SET status = 'queued', started_at = NULL, message = ?
       WHERE id = ?`
    )
    .run(message, id);
}

export interface AutoRunCounts {
  target: number | null;
  visited: number | null;
  done: number | null;
}

export function finishRun(
  id: number,
  input: {
    status: Exclude<AutoRunRecordStatus, "queued" | "running">;
    counts?: AutoRunCounts;
    message?: string | null;
    log?: AutoRunLogLine[] | null;
  }
): void {
  const counts = input.counts ?? { target: null, visited: null, done: null };
  const conn = db();
  conn.transaction(() => {
    if (input.log !== undefined) setRunLog(id, input.log ?? []);
    conn
      .prepare(
        `UPDATE auto_run_history
         SET status = ?,
             finished_at = ${SQL_NOW},
             duration_sec = CASE
               WHEN started_at IS NULL THEN NULL
               ELSE CAST(round((${SQL_JULIAN_NOW} - julianday(started_at)) * 86400) AS INTEGER)
             END,
             target_count = COALESCE(?, target_count),
             visited_count = COALESCE(?, visited_count),
             done_count = COALESCE(?, done_count),
             message = ?
         WHERE id = ?`
      )
      .run(input.status, counts.target, counts.visited, counts.done, input.message ?? null, id);
  })();
}

/**
 * 요약에서 개수를 뽑는다. 완료 수의 이름이 자동화마다 다르다(requested·liked·commented) —
 * 셋 중 있는 것이 그 자동화의 "몇 개 했는지"다. 없으면 null로 남긴다(0으로 채우면 실패한
 * 실행이 "0개 완료"로 보여 성공한 0건과 구분되지 않는다).
 */
export function extractRunCounts(summary: unknown): AutoRunCounts {
  if (!summary || typeof summary !== "object") return { target: null, visited: null, done: null };
  const source = summary as Record<string, unknown>;
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  return {
    target: num(source.target),
    visited: num(source.visited),
    done: num(source.requested) ?? num(source.liked) ?? num(source.commented),
  };
}

/**
 * 아직 요약이 없을 때(진행 중이거나 실패로 끝났을 때) job 이벤트로 개수를 센다.
 *
 * 대상 1건당 result 이벤트가 1개이므로 result 수 = 방문 수이고, 그중 완료 상태
 * (신청/하트/댓글)만 세면 완료 수다. 목표는 러너가 실행 시작에 흘린 `target` 이벤트에서 온다 —
 * 문구를 되파싱하지 않는다.
 */
export function countsFromEvents(history: JobEvent[] | undefined): AutoRunCounts {
  if (!history) return { target: null, visited: null, done: null };
  const DONE_STATUSES = new Set(["requested", "liked", "commented"]);
  let target: number | null = null;
  let visited = 0;
  let done = 0;
  for (const event of history) {
    if (event.type === "target") {
      const value = (event.data as { target?: unknown } | undefined)?.target;
      if (typeof value === "number" && Number.isFinite(value)) target = value;
      continue;
    }
    if (event.type !== "result") continue;
    visited++;
    const status = (event.data as { status?: unknown } | undefined)?.status;
    if (typeof status === "string" && DONE_STATUSES.has(status)) done++;
  }
  return { target, visited, done };
}

/**
 * job 이벤트에서 주요 로그만 남긴다 — 단계 안내(step)만 담고 대상 1건당 1줄인 result는 버린다.
 * 마지막 KEY_LOG_LIMIT줄만 보관한다(앞부분보다 끝이 더 중요한 기록이다).
 */
export function keyLogLines(history: JobEvent[] | undefined): AutoRunLogLine[] {
  if (!history) return [];
  const lines: AutoRunLogLine[] = [];
  for (const event of history) {
    if (event.type !== "step") continue;
    const message = (event.data as { message?: unknown } | undefined)?.message;
    if (typeof message !== "string" || !message.trim()) continue;
    lines.push({ at: clockOf(event.ts), message: message.trim() });
  }
  return lines.slice(-KEY_LOG_LIMIT);
}

function clockOf(ts: number): string {
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(
    date.getSeconds()
  ).padStart(2, "0")}`;
}

/** 대기열의 맨 앞(등록 순서). 오늘 날짜 것만 본다. */
export function nextQueuedRun(runDate: string): AutoRunRecord | undefined {
  const row = db()
    .prepare(`${SELECT} WHERE status = 'queued' AND run_date = ? ORDER BY id LIMIT 1`)
    .get(runDate) as Row | undefined;
  return row ? toRecord(row) : undefined;
}

export function queuedRuns(runDate: string): AutoRunRecord[] {
  const rows = db()
    .prepare(`${SELECT} WHERE status = 'queued' AND run_date = ? ORDER BY id`)
    .all(runDate) as Row[];
  return rows.map(toRecord);
}

export function runningRuns(): AutoRunRecord[] {
  const rows = db().prepare(`${SELECT} WHERE status = 'running' ORDER BY id`).all() as Row[];
  return rows.map(toRecord);
}

export function latestRun(kind: AutoRunHistoryKind): AutoRunRecord | undefined {
  const row = db().prepare(`${SELECT} WHERE kind = ? ORDER BY id DESC LIMIT 1`).get(kind) as Row | undefined;
  return row ? toRecord(row) : undefined;
}

/** 마지막으로 **끝난** 실행. 대기 중·진행 중 행은 결과가 없으므로 건너뛴다. */
export function latestFinishedRun(kind: AutoRunHistoryKind): AutoRunRecord | undefined {
  const row = db()
    .prepare(`${SELECT} WHERE kind = ? AND status NOT IN ('queued', 'running') ORDER BY id DESC LIMIT 1`)
    .get(kind) as Row | undefined;
  return row ? toRecord(row) : undefined;
}

export function recentRuns(kind: AutoRunHistoryKind, limit: number): AutoRunRecord[] {
  const rows = db().prepare(`${SELECT} WHERE kind = ? ORDER BY id DESC LIMIT ?`).all(kind, limit) as Row[];
  return rows.map(toRecord);
}

/**
 * 서버가 다시 켜졌을 때의 정리. 두 가지를 마감한다.
 *   - 어제(또는 그 전) 대기열에 남은 행: 그 날의 활동이므로 취소로 마감한다. 다음 날 아침에
 *     하루치가 한꺼번에 도는 것을 막는 자리다.
 *   - 'running'으로 남은 행: 프로세스가 죽어 결과를 아무도 모른다. 계속 running이면 화면이
 *     영원히 "진행 중"으로 보인다.
 */
export function reclaimInterruptedRuns(runDate: string): number {
  const staleQueued = db()
    .prepare(
      `UPDATE auto_run_history
       SET status = 'cancelled',
           finished_at = ${SQL_NOW},
           message = '실행 전에 날이 바뀌어 취소했습니다.'
       WHERE status = 'queued' AND run_date <> ?`
    )
    .run(runDate);
  const staleRunning = db()
    .prepare(
      `UPDATE auto_run_history
       SET status = 'failed',
           finished_at = ${SQL_NOW},
           duration_sec = CASE
             WHEN started_at IS NULL THEN NULL
             ELSE CAST(round((${SQL_JULIAN_NOW} - julianday(started_at)) * 86400) AS INTEGER)
           END,
           message = '서버가 다시 시작돼 결과를 확인하지 못했습니다.'
       WHERE status = 'running'`
    )
    .run();
  return staleQueued.changes + staleRunning.changes;
}
