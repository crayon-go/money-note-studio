// 이웃 자동화 job 관리 — job-registry 위에 올린 이웃 자동화 전용 레이어.
//
// 책임:
//   1) 작업을 클라이언트 fetch와 분리: 시작하면 탭을 닫아도 완주, 재접속하면 로그·진행률 복원
//   2) 동시 실행 가드: 같은 네이버 계정을 쓰므로 이웃 자동화는 한 번에 1개만
//   3) 일일 신청 한도 추적: neighbor_request_history 기반 (서버가 최종 방어선)
//   4) 실행 요약을 operation_logs에 기록 (UI 로그는 휘발되므로)
//
// API 라우트 계약 (모든 이웃 자동화 공통):
//   POST   → 이미 실행 중인 같은 kind job이 있으면 재접속(attach), 없으면 새로 시작
//   GET    → 진행 중 job에 attach만 (새로 시작하지 않음 — 새로고침 복원용)
//   DELETE → 진행 중 job 취소

import {
  emitFinal,
  emitProgress,
  findRunningJob,
  getJob,
  getOrCreateJob,
  removeJob,
  subscribe,
  type Job,
  type JobEvent,
  type NeighborJobKind,
} from "./job-registry";
import { logOperation } from "./operation-log";
import {
  countsFromEvents,
  extractRunCounts,
  finishRun,
  keyLogLines,
  startRunNow,
} from "./auto-run-history";
import { ensureNaverSession } from "./ensure-naver-session";
import { syncAcceptedNeighbors } from "./neighbor-accept-sync";
import { db } from "./db";
import { intSetting } from "./settings";
import {
  currentNaverOperation,
  releaseNaverOperation,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "./naver-operation-lock";

const NEIGHBOR_KINDS: NeighborJobKind[] = [
  "neighbor-request",
  "neighbor-feed-like",
  "neighbor-search-like",
  "neighbor-comment",
  "neighbor-search-comment",
];

export function isNeighborKind(kind: string): kind is NeighborJobKind {
  return (NEIGHBOR_KINDS as string[]).includes(kind);
}

// kind당 job key는 고정 — 같은 자동화는 동시에 1개만 존재.
export function neighborJobKey(kind: NeighborJobKind): string {
  return `neighbor:${kind}`;
}

export function kindLabel(kind: NeighborJobKind): string {
  return {
    "neighbor-request": "서로이웃 신청",
    "neighbor-feed-like": "이웃새글 하트",
    "neighbor-search-like": "검색 하트",
    "neighbor-comment": "서로이웃 댓글",
    "neighbor-search-comment": "검색 글 댓글",
  }[kind];
}

// 실행 중인 이웃 자동화 job (어느 kind든). 동시 실행 가드의 판단 근거.
export function runningNeighborJob(): Job | undefined {
  return findRunningJob((job) => isNeighborKind(job.kind));
}

export interface StartNeighborJobOptions {
  detail?: Record<string, unknown>;
  /**
   * 이 실행을 기록할 자동실행 이력 행. 자동실행(대기열)이 미리 만들어 둔 행을 넘긴다.
   * 없으면 손으로 누른 실행으로 보고 여기서 행을 만든다 — 두 경로의 기록이 한 표에 모여야
   * 패널이 "언제 무엇을 얼마나 했는지"를 한 줄로 보여줄 수 있다.
   */
  historyId?: number;
  /** 검색형 자동화가 쓴 키워드. 이력에 남겨 "오늘 무엇으로 돌았는지"를 보여준다. */
  keyword?: string;
}

export interface StartNeighborJobResult {
  job?: Job;
  created: boolean;       // true면 새로 시작, false면 기존 job에 재접속
  conflict?: string;      // 다른 자동화가 실행 중이라 시작 거부된 경우 그 라벨
}

// 이웃 자동화 job 시작 (또는 재접속).
// runner는 (job, signal) => Promise<summary> — summary는 done 이벤트 payload가 된다.
export function startNeighborJob(
  kind: NeighborJobKind,
  runner: (job: Job, signal: AbortSignal) => Promise<unknown>,
  options?: StartNeighborJobOptions
): StartNeighborJobResult {
  const key = neighborJobKey(kind);

  // 같은 kind가 이미 실행 중 → 재접속.
  const existing = getJob(key);
  if (existing && existing.status === "running") {
    return { job: existing, created: false };
  }

  // 다른 kind의 이웃 자동화가 실행 중 → 시작 거부 (같은 계정 동시 활동은 봇 판정 위험).
  const other = runningNeighborJob();
  if (other) {
    return {
      job: other,
      created: false,
      conflict: kindLabel(other.kind as NeighborJobKind),
    };
  }

  const lease = tryAcquireNaverOperation(kind, kindLabel(kind));
  if (!lease) {
    return {
      created: false,
      conflict: currentNaverOperation()?.label ?? "네이버 자동화",
    };
  }

  let job: Job;
  try {
    // 같은 key의 종료된 job(grace period 보관분)이 남아 있으면 제거하고 새로 시작.
    removeJob(key);
    job = getOrCreateJob(key, kind, { withHistory: true, abortable: true }).job;
    logOperation({
      kind: "neighbor",
      status: "started",
      message: `${kindLabel(kind)} 시작`,
      detail: options?.detail,
    });
  } catch (error) {
    releaseNaverOperation(lease);
    throw error;
  }

  // 이력 행 — 자동실행은 대기열이 만든 행을 이어 쓰고, 손으로 누른 실행은 여기서 만든다.
  const historyId =
    options?.historyId ?? startRunNow({ kind, trigger: "manual", keyword: options?.keyword });

  const signal = job.abort!.signal;
  // 네이버 작업 시작 직전 세션 확인 — 만료됐고 자격증명이 있으면 1회 자동 재로그인.
  // 만료 + 자격증명 없음/캡차면 작업을 시작하지 않고 실패로 마감(만료 세션 강행은 통째 실패).
  const guarded = runWithNaverOperation(lease, async () => {
    const sess = await ensureNaverSession({ onStep: (m) => emitProgress(job, "step", { message: m }) });
    if (!sess.ok) throw new Error(sess.message);
    const summary = await runner(job, signal);
    // 서로이웃 신청 실행 뒤 수락 동기화를 1회 돌린다.
    //
    // 왜 여기인가: 예전에는 `neighbor_routines` 루틴이 완주할 때마다 돌았고, 루틴을 걷어낸 뒤
    // **아무 경로에서도 호출되지 않았다.** 그 결과 신청 이력 366건이 전부 `requested`로 남아
    // 수락률이 0으로 보였다 — 수락률은 "신청을 계속 늘려도 되는가"를 판단하는 유일한 근거이고,
    // 그게 안 보이는 동안 신청 수를 하루 100건(네이버 상한)까지 올렸다.
    //
    // 잠금은 새로 잡지 않는다 — 이미 이 작업의 잠금 안이라 `runNaverOperation`이 재진입으로
    // 통과한다. 실패해도 신청 실행은 성공으로 마감한다(내 이웃 목록 조회가 실패했을 뿐이다).
    if (kind === "neighbor-request" && !signal.aborted) {
      try {
        emitProgress(job, "step", { message: "수락 동기화 중…" });
        const sync = await syncAcceptedNeighbors();
        emitProgress(job, "step", {
          message: `수락 동기화 완료: 이웃 ${sync.buddies}명, 신규 수락 ${sync.newlyAccepted}건`,
        });
      } catch (err) {
        emitProgress(job, "step", {
          message: `수락 동기화 실패(신청 결과에는 영향 없음): ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    return summary;
  });
  guarded
    .then((summary) => {
      if (job.status !== "running") return;
      logOperation({
        kind: "neighbor",
        status: signal.aborted ? "cancelled" : "success",
        message: `${kindLabel(kind)} ${signal.aborted ? "취소됨" : "완료"}`,
        detail: { ...options?.detail, summary },
      });
      finishRun(historyId, {
        status: signal.aborted ? "cancelled" : "success",
        counts: extractRunCounts(summary),
        message: signal.aborted ? "작업이 취소되었습니다." : null,
        log: keyLogLines(job.history),
      });
      emitFinal(
        job,
        signal.aborted ? "cancelled" : "done",
        signal.aborted ? "cancelled" : "done",
        summary
      );
    })
    .catch((err) => {
      if (job.status !== "running") return;
      const message = err instanceof Error ? err.message : String(err);
      const cancelled = signal.aborted;
      logOperation({
        kind: "neighbor",
        status: cancelled ? "cancelled" : "failed",
        message: `${kindLabel(kind)} ${cancelled ? "취소됨" : "실패"}: ${message}`,
        detail: options?.detail,
      });
      finishRun(historyId, {
        // 실패·취소는 요약이 없다 — 그때까지 흐른 이벤트로 개수를 센다. 아무 것도 못 하고
        // 끝났는지, 40개 하고 끊겼는지가 다음 조치를 정하는 정보다.
        status: cancelled ? "cancelled" : "failed",
        counts: countsFromEvents(job.history),
        message,
        log: keyLogLines(job.history),
      });
      if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: "작업이 취소되었습니다." });
      else emitFinal(job, "error", "error", { message });
    });

  return { job, created: true };
}

// 진행 중 job 취소. 취소 신호는 runner의 signal로 전달된다.
export function cancelNeighborJob(kind: NeighborJobKind): boolean {
  const job = getJob(neighborJobKey(kind));
  if (!job || job.status !== "running") return false;
  job.abort?.abort();
  emitProgress(job, "step", { message: "취소 요청을 받았습니다. 현재 항목까지만 처리하고 멈춥니다." });
  return true;
}

// ---------------------------------------------------------------------
// SSE 응답 빌더 — 모든 이웃 자동화 라우트가 공유하는 보일러플레이트.
// ---------------------------------------------------------------------
export function neighborSseResponse(req: Request, job: Job): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      // 하트비트 타이머 — start() 본문 끝에서 할당. close()가 그 전에 불릴 수 있어 undefined 초기화.
      const timers: { heartbeat?: ReturnType<typeof setInterval> } = {};
      const send = (event: string, data: unknown) => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          return true;
        } catch {
          closed = true;
          return false;
        }
      };

      const close = () => {
        if (closed) return;
        closed = true;
        if (timers.heartbeat) clearInterval(timers.heartbeat);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      const detach = subscribe(job, (ev: JobEvent) => {
        const ok = send(ev.type, ev.data);
        if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") close();
        return ok;
      });

      // 하트비트 — 후보 사이 대기(수십 초) 동안 바이트가 안 흐르면 브라우저·프록시가
      // 죽은 연결로 보고 끊는다. SSE 주석(: ...)을 15초마다 흘려 연결을 살리고,
      // enqueue 실패(=클라이언트 끊김)를 조기에 감지해 정리한다.
      timers.heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: ping\n\n`));
        } catch {
          detach();
          close();
        }
      }, 15_000);
      timers.heartbeat.unref?.();

      // 클라이언트가 끊겨도 job은 계속 돈다 — 구독만 해제.
      req.signal.addEventListener("abort", () => {
        detach();
        close();
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

// 진행 중 job이 없을 때 GET attach에 돌려줄 "idle" 응답.
export function neighborIdleResponse(): Response {
  return new Response(`event: idle\ndata: {}\n\n`, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

// ---------------------------------------------------------------------
// 일일 서로이웃 신청 한도 추적
// ---------------------------------------------------------------------
// 두 개의 한도를 구분한다.
//
//   NAVER_HARD_DAILY_LIMIT — 네이버 자체 하드리밋. 우리가 정하는 값이 아니므로 상수다.
//     ① 네이버 "한도 안내" 문구의 오탐 검증  ② UI 현황 표시에 쓴다.
//   requestDailyCap() — 사용자가 정하는 상한. **실제로 실행을 멈춘다.**
//
// 2026-07-10에 자체 상한이 제거된 뒤로는 표시용 숫자만 남고 아무것도 막지 않았다.
// 사용자가 개수를 지정한다는 요구와 어긋나지 않는다 — 상한도 사용자가 정한다.
export const NAVER_HARD_DAILY_LIMIT = 100;

/** 오늘 누적 신청이 이 수에 닿으면 실행을 멈춘다(사용자 설정). */
export function requestDailyCap(): number {
  return intSetting("neighbor_request_daily_cap");
}

// 오늘(로컬 기준) 신청 성공 수.
export function todayRequestCount(): number {
  const row = db()
    .prepare(
      "SELECT COUNT(*) AS cnt FROM neighbor_request_history WHERE requested_at >= date('now', 'localtime')"
    )
    .get() as { cnt: number };
  return row.cnt;
}

export function recordNeighborRequest(blogId: string, keyword: string) {
  db()
    .prepare(
      `INSERT INTO neighbor_request_history (blog_id, keyword, status, requested_at)
       VALUES (?, ?, 'requested', datetime('now', 'localtime'))
       ON CONFLICT(blog_id) DO UPDATE SET
         keyword = excluded.keyword,
         requested_at = datetime('now', 'localtime')`
    )
    .run(blogId, keyword);
}

// 과거에 신청한 적 있는 blogId 집합 — 재신청 방지용 (이미 신청했다 거절된 곳 포함).
export function requestedBlogIds(): Set<string> {
  const rows = db().prepare("SELECT blog_id FROM neighbor_request_history").all() as { blog_id: string }[];
  return new Set(rows.map((r) => r.blog_id));
}
