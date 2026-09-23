// 발행(예약 등록) job 관리 — job-registry 위에 올린 발행 전용 레이어.
//
// 이웃 자동화(neighbor-job.ts)에서 검증된 패턴을 발행 흐름에 그대로 모사한다.
// 기존 POST /api/publish/schedule 은 ReadableStream을 클라이언트가 직접 소비했기에
//   - 탭을 닫으면 진행을 다시 볼 수 없고
//   - 이중 실행(같은 항목을 두 번 등록) 방지가 없었다.
// 이 레이어로 옮기면:
//   1) 작업이 클라이언트 fetch와 분리 → 탭을 닫아도 완주, 재접속하면 진행률 복원
//   2) 같은 key 고정 → 동시에 1개만 (이중 실행 방지)
//   3) 실행 요약을 operation_logs(kind:'publish')에 기록
//
// API 라우트 계약 (이웃 자동화와 동일):
//   POST   → 이미 실행 중이면 재접속(attach), 없으면 분배 후 새로 시작
//   GET    → 진행 중 job에 attach만 (새로고침 복원용)
//   DELETE → 진행 중 job 취소 (best-effort, 아래 주의 참고)
//
// SSE 이벤트 계약(기존 route.ts와 호환):
//   plan       — 분배 결과 ({scheduled, remaining, startedFrom})
//   item-start — 한 글 등록 시작 ({schedule_id, draft_id, title, scheduled_at})
//   item-step  — 한 글 등록 단계 ({schedule_id, draft_id, step})
//   item-done  — 한 글 등록 결과 ({schedule_id, draft_id, ok, naver_post_url?, error?})
//   summary    — 전체 완료 ({success, failed, total})   ← 기존 UI 호환용으로 유지
//   done       — 종료 신호. payload는 summary와 동일 → SSE 응답이 이걸 보고 close.
//   error      — 치명적 오류 ({message})
//   cancelled  — 취소됨 ({message})
//
// 취소 동작: runScheduledRegistrations에 signal을 전달한다(naver-worker.ts WorkerOptions.signal).
// 등록 루프가 매 항목 시작 전 signal.aborted를 검사하므로, 취소 시 "다음 항목부터" 멈춘다.
// 다만 진행 중인 Playwright 등록 1건은 중간에 끊을 수 없어 끝까지 완주한 뒤 멈춘다(best-effort).

import {
  emitFinal,
  emitProgress,
  getJob,
  getOrCreateJob,
  removeJob,
  subscribe,
  type Job,
  type JobEvent,
} from "./job-registry";
import { logOperation } from "./operation-log";
import { appendRunLog, finishRun, startRunNow, updateRunProgress } from "./auto-run-history";
import { boolSetting, intSetting } from "./settings";
import { planAndPersistSchedules } from "./scheduler";
import { runScheduledRegistrations, type WorkerSummary } from "./naver-worker";
import { prepareDraftForPublicationAsync } from "./content-repair";
import { recoverDraft, createRecoveryBudget, type RecoveryBudget } from "./draft-recovery";
import { db } from "./db";
import {
  currentNaverOperation,
  releaseNaverOperation,
  runWithNaverOperation,
  tryAcquireNaverOperation,
  touchNaverOperation,
} from "./naver-operation-lock";

// 발행 job은 계정당 1개뿐이므로 key를 고정 문자열로 둔다.
const PUBLISH_JOB_KEY = "publish:run";

export interface StartPublishJobOptions {
  recoveryBudget?: RecoveryBudget;
  /**
   * 자동 운전이 자기 이력 행을 이미 만들어 뒀을 때 그 id. 넘어오면 새 행을 만들지 않고 진행
   * 개수만 그 행에 적는다 — 자동 운전 1회가 현황판에 두 줄로 보이면 "발행이 두 번 돌았나"로 읽힌다.
   * 행을 마감하는 것도 만든 쪽 책임이므로 이 경우 여기서는 마감하지 않는다.
   */
  historyId?: number;
}

export interface StartPublishJobResult {
  job?: Job;
  created: boolean; // true면 새로 시작, false면 기존 job에 재접속
  conflict?: string; // (예약) 다른 발행이 이미 도는 경우 라벨 — 현재는 재접속으로 처리하므로 미사용
}

// 실행 중인 발행 job (있으면). 동시 실행 가드의 판단 근거.
export function runningPublishJob(): Job | undefined {
  const job = getJob(PUBLISH_JOB_KEY);
  return job && job.status === "running" ? job : undefined;
}

// 발행 job 시작 (또는 재접속).
//   1) 이미 실행 중이면 그 job에 재접속(created=false)
//   2) 새로 시작하면 planAndPersistSchedules(now)로 분배 → plan emit
//      → runScheduledRegistrations를 hooks로 연결해 항목별 진행을 emit
//      → 완료 시 summary emit + emitFinal(done), operation_logs 기록
export function startPublishJob(options?: StartPublishJobOptions, dependencies: {
  register?: typeof runScheduledRegistrations;
  recover?: typeof recoverDraft;
} = {}): StartPublishJobResult {
  // 같은 key가 이미 실행 중 → 재접속.
  const existing = runningPublishJob();
  if (existing) return { job: existing, created: false };

  const lease = tryAcquireNaverOperation("publish", "예약 발행");
  if (!lease) {
    return { created: false, conflict: currentNaverOperation()?.label ?? "네이버 자동화" };
  }

  let job: Job;
  try {
    // 같은 key의 종료된 job(grace period 보관분)이 남아 있으면 제거하고 새로 시작.
    removeJob(PUBLISH_JOB_KEY);
    // withHistory: 재접속 시 항목별 로그를 처음부터 복원하기 위함.
    // abortable: cancel(best-effort) 신호 전달용.
    job = getOrCreateJob(PUBLISH_JOB_KEY, "publish-run", {
      withHistory: true,
      abortable: true,
    }).job;

    logOperation({
      kind: "publish",
      status: "started",
      message: "발행(예약 등록) 시작",
    });
  } catch (error) {
    releaseNaverOperation(lease);
    throw error;
  }

  // 현황판용 이력 행. 자동 운전이 준 id가 있으면 그 행에 진행만 적고(ownHistoryId=null) 마감은
  // 자동 운전이 한다. 없으면 사람이 누른 발행이므로 여기서 만들고 여기서 마감한다.
  const historyId = options?.historyId ?? startRunNow({ kind: "publish", trigger: "manual" });
  const ownHistoryId = options?.historyId == null ? historyId : null;
  job.meta.publishHistoryId = historyId;
  appendRunLog(historyId, "예약 등록 준비 시작");

  const signal = job.abort!.signal;

  // 백그라운드 실행 — 클라이언트 fetch와 무관하게 완주한다.
  runWithNaverOperation(lease, () => runPublish(job, signal, historyId,
    options?.recoveryBudget ?? createRecoveryBudget(intSetting("recovery_per_run")), dependencies))
    .then((summary) => {
      const message = `예약 등록 ${signal.aborted ? "취소" : "종료"}: ${summary.total}건 중 ${summary.success}건 등록(자동 교정 ${summary.repaired}건), 보류 ${summary.held}건, 실패 ${summary.failed}건, 미처리 ${summary.remaining ?? 0}건, 예약 배정 전 대기 ${summary.preparationRemaining ?? 0}건, 상한 초과 대기 ${summary.deferred}건`;
      appendRunLog(historyId, message);
      if (ownHistoryId != null) {
        finishRun(ownHistoryId, {
          status: signal.aborted ? "cancelled" : summary.failed > 0 || summary.held > 0 || (summary.remaining ?? 0) > 0 || (summary.preparationRemaining ?? 0) > 0 ? "warn" : "success",
          counts: { target: summary.total, visited: null, done: summary.success },
          message,
        });
      }
      if (job.status !== "running") return;
      const cancelled = signal.aborted;
      logOperation({
        kind: "publish",
        status: cancelled ? "cancelled" : summary.held > 0 || summary.failed > 0 || (summary.remaining ?? 0) > 0 || (summary.preparationRemaining ?? 0) > 0 ? "warn" : "success",
        message: `발행 ${cancelled ? "취소됨" : "완료"}`,
        detail: { summary },
      });
      // summary 이벤트는 기존 UI 호환용. done은 SSE close 신호 겸 최종 payload.
      emitProgress(job, "summary", summary);
      if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: "발행이 취소되었습니다.", summary });
      else emitFinal(job, "done", "done", summary);
    })
    .catch((err) => {
      const failMessage = err instanceof Error ? err.message : String(err);
      const s = snapshot(job);
      const summary: WorkerSummary = { total: s.total, success: s.done, failed: s.failed, held: s.held,
        repaired: s.repaired, deferred: s.deferred ?? 0, heldItems: s.heldItems ?? [],
        remaining: Math.max(0, s.total - s.done - s.failed - s.held - (s.preparationRemaining ?? 0)),
        ...(s.preparationRemaining ? { preparationRemaining: s.preparationRemaining } : {}) };
      const failureNote = `예약 등록 ${signal.aborted ? "취소" : "중단"}: ${failMessage} (등록 ${s.done}건, 미처리 ${summary.remaining}건, 예약 배정 전 대기 ${summary.preparationRemaining ?? 0}건)`;
      appendRunLog(historyId, failureNote);
      if (ownHistoryId != null) {
        finishRun(ownHistoryId, {
          status: signal.aborted ? "cancelled" : "failed",
          counts: { target: summary.total, visited: null, done: summary.success },
          message: failureNote,
        });
      }
      if (job.status !== "running") return;
      const message = failMessage;
      const cancelled = signal.aborted;
      logOperation({
        kind: "publish",
        status: cancelled ? "cancelled" : "failed",
        message: `발행 ${cancelled ? "취소됨" : "실패"}: ${message}`,
      });
      emitProgress(job, "summary", summary);
      if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: "예약 등록이 취소되었습니다.", summary });
      else emitFinal(job, "error", "error", { message, summary });
    });

  return { job, created: true };
}

// 발행 진행 요약 — history가 잘려도(HISTORY_LIMIT) 재접속 시 total/done을 정확히 복원하기 위한
// "권위 있는 상태". job.meta.publishSnapshot에 항상 최신으로 유지하고, 재접속 첫 이벤트로 내려준다.
export interface PublishSnapshot {
  total: number;
  done: number;
  failed: number;
  held: number;
  repaired: number;
  deferred?: number;
  preparationRemaining?: number;
  heldItems?: WorkerSummary["heldItems"];
  current?: { draft_id: number; title: string; scheduled_at: string };
}

function snapshot(job: Job): PublishSnapshot {
  return (job.meta.publishSnapshot as PublishSnapshot | undefined) ?? { total: 0, done: 0, failed: 0, held: 0, repaired: 0 };
}

function setSnapshot(job: Job, next: PublishSnapshot) {
  job.meta.publishSnapshot = next;
}

// 실제 발행 본체 — 분배 후 항목별 등록을 진행하며 이벤트를 emit한다.
async function runPublish(job: Job, signal: AbortSignal, historyId: number, recoveryBudget: RecoveryBudget,
  dependencies: { register?: typeof runScheduledRegistrations; recover?: typeof recoverDraft }) {
  const note = (message: string) => {
    appendRunLog(historyId, message);
    emitProgress(job, "notice", { message });
  };
  // 기존 미처리 예약은 워커가 자기 상한 안에서 검사한다. 신규 원고만 먼저 준비해 슬롯을 배정한다.
  const drafts = db().prepare(`SELECT d.id, d.title FROM drafts d JOIN topics t ON t.id=d.topic_id
    WHERE t.status='review_done' AND d.id=(SELECT MAX(latest.id) FROM drafts latest WHERE latest.topic_id=t.id)
      AND NOT EXISTS (SELECT 1 FROM publish_schedules ps JOIN drafts other ON other.id=ps.draft_id
        WHERE other.topic_id=t.id AND ps.status IN ('pending','processing','submitted','submitted_unverified'))
    ORDER BY d.id`).all() as { id: number; title: string }[];
  const readyIds: number[] = [];
  const heldItems: WorkerSummary["heldItems"] = [];
  // 준비를 마친 글도 실제 슬롯을 받기 전까지는 배정 전 대기다. 중간 취소·예외에도 남긴다.
  setSnapshot(job, { total: drafts.length, done: 0, failed: 0, held: 0, repaired: 0,
    preparationRemaining: drafts.length, heldItems });
  updateRunProgress(historyId, { target: drafts.length, done: 0 });
  for (const draft of drafts) {
    if (signal.aborted) break;
    try {
      const recovery = await (dependencies.recover ?? recoverDraft)(draft.id, { signal, budget: recoveryBudget,
        onStep: (message) => { touchNaverOperation(); note(`초안 #${draft.id} 자동 복구: ${message}`); } });
      if (signal.aborted) break;
      if (recovery.status !== "ready") {
        if (recovery.status === "held") await prepareDraftForPublicationAsync(draft.id);
        heldItems.push({ draftId: draft.id, title: draft.title, reasons: recovery.reasons });
        continue;
      }
      const result = await prepareDraftForPublicationAsync(draft.id);
      if (result.status === "ready" || result.status === "repaired") readyIds.push(draft.id);
      else heldItems.push({ draftId: draft.id, title: draft.title, reasons: result.reasons });
    } catch (error) {
      if (signal.aborted) break;
      heldItems.push({ draftId: draft.id, title: draft.title, reasons: [error instanceof Error ? error.message : String(error)] });
    } finally {
      setSnapshot(job, { ...snapshot(job), held: heldItems.length, preparationRemaining: drafts.length - heldItems.length });
    }
  }

  // 1) 분배 — review_done 초안을 가용 슬롯에 INSERT.
  const plan = planAndPersistSchedules(new Date(), signal.aborted ? [] : readyIds);
  // 배정된 글은 워커의 선택분/상한 초과분으로 넘어갔으므로 준비 대기에 다시 더하지 않는다.
  const preparationRemaining = Math.max(0, drafts.length - heldItems.length - plan.scheduled);
  setSnapshot(job, { total: plan.scheduled + heldItems.length + preparationRemaining, done: 0, failed: 0,
    held: heldItems.length, repaired: 0, heldItems, preparationRemaining });
  updateRunProgress(historyId, { target: snapshot(job).total, done: 0 });
  emitProgress(job, "plan", plan);
  note(`예약 배정 ${plan.scheduled}건, 준비 보류 ${heldItems.length}건, 예약 배정 전 대기 ${preparationRemaining}건`);
  for (const item of heldItems) note(`초안 #${item.draftId} 보류: ${item.reasons.join(" / ")}`);

  const headed = boolSetting("publish_headed");

  // 2) 등록 — 한 항목씩 직렬. 각 단계/결과를 SSE로 통지. snapshot도 함께 갱신.
  //    signal을 worker에 전달 — 취소 시 다음 항목을 시작하지 않는다(진행 중 1건은 완주).
  const summary = await (dependencies.register ?? runScheduledRegistrations)(
    {
      onBatchStart: ({ total, deferred }) => {
        const next = { ...snapshot(job), total: total + heldItems.length + preparationRemaining, deferred };
        setSnapshot(job, next);
        updateRunProgress(historyId, { target: next.total, done: 0 });
        emitProgress(job, "batch", next);
        note(`이번 예약 등록 대상 ${total}건, 상한 초과 대기 ${deferred}건`);
      },
      onItemStart: (it) => {
        setSnapshot(job, { ...snapshot(job), current: { draft_id: it.draft_id, title: it.title, scheduled_at: it.scheduled_at } });
        emitProgress(job, "item-start", it);
        note(`초안 #${it.draft_id} 예약 등록 시작`);
      },
      onItemStep: (it) => {
        emitProgress(job, "item-step", it);
        if (/^(자동 복구:|다음 등록까지 )/.test(it.step)) note(`초안 #${it.draft_id} ${it.step}`);
      },
      onNotice: note,
      onItemDone: (it) => {
        const s = snapshot(job);
        const next = {
          ...s,
          done: s.done + (it.ok ? 1 : 0),
          failed: s.failed + (!it.ok && !it.held ? 1 : 0),
          held: s.held + (it.held ? 1 : 0),
          repaired: s.repaired + (it.ok && it.repaired ? 1 : 0),
          heldItems: it.held ? [...(s.heldItems ?? []), { draftId: it.draft_id, title: s.current?.title ?? `초안 #${it.draft_id}`, reasons: [it.error ?? "보류"] }] : s.heldItems,
          current: undefined,
        };
        setSnapshot(job, next);
        updateRunProgress(historyId, { target: next.total, done: next.done });
        // 누적 카운터(_total/_done/_failed)를 함께 실어 보낸다 → 클라이언트가 누적이 아니라
        // "설정"으로 처리해 history 절단·이중 구독에도 카운터가 어긋나지 않는다.
        emitProgress(job, "item-done", { ...it, _total: next.total, _done: next.done, _failed: next.failed, _held: next.held, _repaired: next.repaired });
        note(`초안 #${it.draft_id} ${it.held ? "보류" : it.ok ? "예약 등록 완료" : "등록 실패"}${it.error ? `: ${it.error}` : ""}`);
      },
    },
    { headed, signal, recoveryBudget }
  );

  return { ...summary, total: summary.total + heldItems.length + preparationRemaining,
    held: summary.held + heldItems.length, heldItems: [...heldItems, ...summary.heldItems],
    ...(preparationRemaining ? { preparationRemaining } : {}) };
}

// 진행 중 발행 job 취소 (best-effort). 다음 항목부터 멈춘다 — 현재 처리 중 1건은 완주.
export function cancelPublishJob(): boolean {
  const job = runningPublishJob();
  if (!job) return false;
  job.abort?.abort();
  if (typeof job.meta.publishHistoryId === "number") appendRunLog(job.meta.publishHistoryId, "취소 요청: 현재 항목 처리 후 남은 예약 등록을 멈춥니다.");
  // draft_id:0으로 item-step을 쏘면 publishProgressMap이 오염되므로 별도 notice 이벤트로.
  emitProgress(job, "notice", {
    message: "취소 요청을 받았습니다. 현재 항목까지 처리 후 멈춥니다.",
  });
  return true;
}

// ---------------------------------------------------------------------
// SSE 응답 빌더 — neighborSseResponse와 동일 구조.
// 히스토리 재생 → done/error/cancelled에 close.
// ---------------------------------------------------------------------
export function publishSseResponse(req: Request, job: Job): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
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
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      // 재접속 시 history(잘릴 수 있음) 재생 '전에' 권위 있는 진행 스냅샷을 1회 내려준다.
      // 클라이언트는 이걸로 total/done을 먼저 세팅하고, 이후 item-* 이벤트는 화면 표시용으로만 본다.
      if (job.status === "running") {
        send("resume", snapshot(job));
      }

      const detach = subscribe(job, (ev: JobEvent) => {
        const ok = send(ev.type, ev.data);
        if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") close();
        return ok;
      });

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
export function publishIdleResponse(): Response {
  return new Response(`event: idle\ndata: {}\n\n`, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}
