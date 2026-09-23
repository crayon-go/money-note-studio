"use client";

import { useEffect, useRef, useState } from "react";
import { consumeSseResponse } from "@/lib/sse-client";
import { cn } from "@/lib/utils";
import { Send, Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ProgressBar } from "@/components/ui/progress-bar";
import type { PublishCardProgress } from "./types";
import { publishStepLabel, publishStepPercent } from "./publish-progress";
import { formatScheduledAt } from "./topic-utils";
import type { WorkerSummary } from "@/lib/naver-worker";
import type { PublishSnapshot } from "@/lib/publish-job";
import type { AutoRunStatusPayload } from "@/lib/auto-run-status";

// =================================
// '발행' 버튼 — review_done 초안을 분배 + 네이버 예약등록까지 한 흐름으로.
// 진행 상황은 SSE로 받아 카운터 표시.
// =================================
type PublishProgress = PublishSnapshot;

interface PublishPreflight {
  canPublish: boolean;
  pendingCount?: number;
  checks: {
    id: string;
    label: string;
    status: "ok" | "warn" | "down";
    detail: string;
  }[];
  preview: {
    scheduled: { draft_id: number; title: string; scheduled_at: string }[];
    remaining: number;
  };
}

type PublishSummary = WorkerSummary;
export type PublishFinalStatus = "done" | "error" | "cancelled";

export function PublishButton({
  reviewDoneCount,
  pendingScheduleCount,
  onPublished,
  onItemProgress,
}: {
  reviewDoneCount: number;
  pendingScheduleCount: number;
  onPublished: () => void;
  onItemProgress: (progress: PublishCardProgress) => void;
}) {
  const [running, setRunning] = useState(false);
  const [checking, setChecking] = useState(false);
  // 취소 요청을 보낸 뒤 스트림이 끝날 때까지의 구간. 이 동안 버튼을 잠그는 이유는
  // 취소가 **즉시 멈추는 것이 아니기 때문**이다 — 진행 중인 1건은 끝까지 등록한다.
  // 잠그지 않으면 사용자가 반응 없는 버튼을 여러 번 누르고 "취소가 안 듣는다"로 읽는다.
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<PublishProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<PublishPreflight["checks"]>([]);
  // 완료 요약. 네이티브 `alert()`를 대체한다 — 아래 setSummary 주석 참고.
  const [summary, setSummary] = useState<PublishSummary | null>(null);
  const [finalStatus, setFinalStatus] = useState<PublishFinalStatus | null>(null);
  const [finalMessage, setFinalMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // onPublished/onItemProgress는 렌더마다 새 함수일 수 있어 ref로 고정 — 마운트 effect deps 안정화.
  const cbRef = useRef({ onPublished, onItemProgress });
  useEffect(() => {
    cbRef.current = { onPublished, onItemProgress };
  });
  // 동시에 두 스트림(마운트 GET attach + 사용자 POST)이 같은 job을 구독해 카운터가 2배로
  // 튀는 것을 막는 동기 가드. 한 번에 하나의 consumeStream만 진행.
  const consumingRef = useRef(false);
  const requestRef = useRef(false);
  const publishTargetCount = reviewDoneCount + pendingScheduleCount;

  // 발행 SSE 스트림 소비 — POST(새 시작)와 GET(재접속) 양쪽이 공유.
  // 서버 job-registry 기반: 재접속 시 권위 있는 resume 스냅샷을 먼저 받고, item-done은
  // 누적 카운터(_total/_done/_failed)를 실어 보내므로 "설정"으로 처리(누적 아님) — history
  // 절단·이중 구독에도 카운터가 어긋나지 않는다.
  // 재접속해도 최종 보류 사유를 확인할 수 있도록 완료 요약은 남긴다.
  async function consumeStream(res: Response) {
    if (!res.body) throw new Error("응답 스트림을 열 수 없습니다.");
    if (consumingRef.current) return; // 이미 다른 스트림이 소비 중 — 이중 구독 방지.
    consumingRef.current = true;
    let active = false;
    let terminal = false;
    const percentages = new Map<number, number>();

    try {
      await consumeSseResponse(res, ({ type, data }) => {
          if (!active && ["resume", "plan", "batch", "item-start", "item-step", "item-done", "notice"].includes(type)) {
            active = true;
            setRunning(true);
            setSummary(null);
            setFinalStatus(null);
            setFinalMessage(null);
            setError(null);
            setNotice(null);
          }
          if (type === "idle") {
            return false;
          } else if (type === "resume") {
            // 재접속 권위 스냅샷 — total/done/failed를 그대로 세팅(history 절단 무관 정확).
            const p = data as PublishProgress;
            setRunning(true);
            // 배포 전 실행돼 보관 중인 job에는 새 카운터가 없을 수 있다.
            setProgress({ ...p, held: p.held ?? 0, repaired: p.repaired ?? 0 });
            cbRef.current.onPublished();
          } else if (type === "plan") {
            const p = data as { scheduled: number };
            setRunning(true);
            setProgress((prev) => prev ?? { total: p.scheduled, done: 0, failed: 0, held: 0, repaired: 0 });
            cbRef.current.onPublished();
          } else if (type === "batch") {
            const p = data as { total: number; held: number; repaired?: number; preparationRemaining?: number };
            setRunning(true);
            setProgress((prev) => {
              // resume 뒤 과거 batch가 재생돼도 완료 카운터를 되감지 않는다.
              if (prev && prev.done + prev.failed + prev.held > p.held) return prev;
              return { total: p.total, done: prev?.done ?? 0, failed: prev?.failed ?? 0,
                held: p.held, repaired: p.repaired ?? prev?.repaired ?? 0, current: prev?.current,
                preparationRemaining: p.preparationRemaining };
            });
          } else if (type === "item-start") {
            const p = data as { draft_id: number; title: string; scheduled_at: string };
            setRunning(true);
            if (p.draft_id > 0) {
              cbRef.current.onItemProgress({ draftId: p.draft_id, step: "navigate", percent: publishStepPercent("navigate") });
            }
            setProgress((prev) =>
              prev
                ? { ...prev, current: { draft_id: p.draft_id, title: p.title, scheduled_at: p.scheduled_at } }
                : { total: 1, done: 0, failed: 0, held: 0, repaired: 0, current: { draft_id: p.draft_id, title: p.title, scheduled_at: p.scheduled_at } }
            );
          } else if (type === "item-step") {
            const p = data as { draft_id: number; step: string };
            setNotice(publishStepLabel(p.step));
            if (p.draft_id > 0) {
              const percent = publishStepPercent(p.step, percentages.get(p.draft_id) ?? 0);
              percentages.set(p.draft_id, percent);
              cbRef.current.onItemProgress({ draftId: p.draft_id, step: p.step, percent });
            }
          } else if (type === "item-done") {
            const p = data as { draft_id: number; ok: boolean; held?: boolean; repaired?: boolean;
              _total?: number; _done?: number; _failed?: number; _held?: number; _repaired?: number };
            if (p.draft_id > 0) {
              cbRef.current.onItemProgress({ draftId: p.draft_id, step: p.held ? "보류" : p.ok ? "done" : "failed", percent: 1 });
            }
            // 서버가 누적 카운터를 실어 보내면 그걸로 "설정"(이중 카운트 방지). 없으면 누적 폴백.
            setProgress((prev) => {
              prev ??= { total: p._total ?? 0, done: 0, failed: 0, held: 0, repaired: 0 };
              if (typeof p._done === "number") {
                const next = { total: p._total ?? prev.total, done: p._done, failed: p._failed ?? prev.failed,
                  held: p._held ?? 0, repaired: p._repaired ?? 0, current: undefined,
                  preparationRemaining: prev.preparationRemaining };
                if (next.done + next.failed + next.held < prev.done + prev.failed + prev.held) return prev;
                return next;
              }
              return { ...prev, done: prev.done + (p.ok ? 1 : 0),
                failed: prev.failed + (!p.ok && !p.held ? 1 : 0), held: prev.held + (p.held ? 1 : 0),
                repaired: prev.repaired + (p.ok && p.repaired ? 1 : 0), current: undefined };
            });
            cbRef.current.onPublished();
          } else if (type === "notice") {
            setNotice((data as { message: string }).message);
          } else if (type === "summary" || type === "done" || type === "cancelled" || type === "error") {
            const p = (type === "cancelled" || type === "error" ? (data as { summary?: PublishSummary }).summary : data) as PublishSummary | undefined;
            // 네이티브 `alert()`를 상태 패널로 바꿨다. OS 대화상자는 (1)화면을 가로막아
            // 뒤에서 흐르는 진행 로그를 가리고 (2)**메인 스레드를 막아** 뒤따르는 SSE 이벤트 처리와
            // 카드 진행률 갱신이 사용자가 확인을 누를 때까지 멈춘다. 결과는 급한 정보가
            // 아니라 남아 있어야 하는 정보라 닫을 수 있는 패널이 맞다.
            if (p && typeof p.success === "number") {
              setSummary({ ...p, held: p.held ?? 0, repaired: p.repaired ?? 0,
                deferred: p.deferred ?? 0, heldItems: p.heldItems ?? [] });
            }
            if (type !== "summary") {
              terminal = true;
              setFinalStatus(type);
              setFinalMessage((data as { message?: string }).message ?? null);
              return false;
            }
          }
      });
      if (active && !terminal) throw new Error("진행 연결이 끊겼습니다. 종료 여부는 현황에서 다시 확인합니다.");
    } finally {
      consumingRef.current = false;
    }
  }

  // 기존 현황 폴링의 알림을 재사용한다. 열어 둔 탭 밖에서 시작한 작업도 GET으로만 구독한다.
  useEffect(() => {
    const controller = new AbortController();
    const attach = async () => {
      if (requestRef.current || consumingRef.current || controller.signal.aborted) return;
      requestRef.current = true;
      try {
        const res = await fetch("/api/publish/schedule", { method: "GET", cache: "no-store", signal: controller.signal });
        if (!res.ok) throw new Error(`진행 연결 실패: HTTP ${res.status}`);
        await consumeStream(res);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      } finally {
        requestRef.current = false;
        if (!controller.signal.aborted) {
          setRunning(false);
          setCancelling(false);
          setProgress(null);
          cbRef.current.onPublished();
        }
      }
    };
    const onStatus = (event: Event) => {
      const data = (event as CustomEvent<AutoRunStatusPayload>).detail;
      if (data?.runs.some((run) => run.kind === "publish" && run.state === "running")) void attach();
    };
    window.addEventListener("studio:auto-run-status", onStatus);
    void attach();
    return () => {
      controller.abort();
      window.removeEventListener("studio:auto-run-status", onStatus);
    };
  }, []);

  async function publish() {
    if (running || checking || consumingRef.current || requestRef.current) return;
    if (publishTargetCount === 0) {
      setError("'검토 완료' 상태인 초안이나 재개할 예약 작업이 없습니다.");
      return;
    }
    setChecking(true);
    requestRef.current = true;
    setError(null);
    setSummary(null);
    setFinalStatus(null);
    setFinalMessage(null);
    setNotice(null);
    setWarnings([]);
    let check: PublishPreflight;
    try {
      const res = await fetch("/api/publish/preflight", { cache: "no-store" });
      if (!res.ok) {
        const result = await res.json().catch(() => ({}));
        throw new Error(result.error ?? `점검 실패: HTTP ${res.status}`);
      }
      check = (await res.json()) as PublishPreflight;
    } catch (err) {
      requestRef.current = false;
      setChecking(false);
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setChecking(false);
    setWarnings(check.checks.filter((item) => item.status === "warn" && item.id !== "naver-session"));

    if (!check.canPublish) {
      requestRef.current = false;
      setError(check.checks.filter((item) => item.status === "down")
        .map((item) => `${item.label}: ${item.detail}`).join("\n\n") || "예약 등록 전 점검 실패 항목을 먼저 해결해주세요.");
      return;
    }

    setRunning(true);
    setError(null);
    // 대상 전체 수는 실행 상한과 다르다. 실제 분모는 서버의 batch가 정한다.
    setProgress(null);

    try {
      const res = await fetch("/api/publish/schedule", { method: "POST" });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
      await consumeStream(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      requestRef.current = false;
      setRunning(false);
      setCancelling(false);
      setProgress(null);
      onPublished();
    }
  }

  // 진행 중인 발행 배치 전체를 취소한다.
  //
  // 서버는 이미 이 경로를 갖고 있었다(`DELETE /api/publish/schedule` → `cancelPublishJob()`).
  // 없던 것은 **화면에서 부를 방법**뿐이었고, 그래서 한 번 시작하면 33건이 남았어도 멈출
  // 수단이 없었다. 실패가 반복되는 날(네이버가 셀렉터 해시를 바꾼 날처럼) 그 차이가 크다.
  async function cancelRun() {
    if (!running || cancelling) return;
    setCancelling(true);
    setError(null);
    try {
      const res = await fetch("/api/publish/schedule", { method: "DELETE" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = (await res.json()) as { cancelled: boolean };
      if (!j.cancelled) {
        // 이미 끝난 작업이었다는 뜻 — 버튼을 계속 잠가 두면 안 된다.
        setCancelling(false);
        setError("이미 끝난 작업입니다.");
      }
    } catch (err) {
      setCancelling(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const label = (() => {
    if (checking) return "점검 중...";
    if (!running && reviewDoneCount === 0 && pendingScheduleCount > 0) {
      return `예약 등록 재개 (${pendingScheduleCount})`;
    }
    if (!running) return `예약 등록 (${publishTargetCount})`;
    if (!progress) return "예약 등록 준비 중...";
    return `등록 중 ${progress.done}/${progress.total}` +
      (progress.held > 0 ? ` (보류 ${progress.held})` : "") +
      (progress.failed > 0 ? ` (실패 ${progress.failed})` : "");
  })();

  return (
    <div className="relative">
      {/* 진행 중에는 **같은 자리가 취소 버튼이 된다.** 카드의 초안 생성 버튼과 같은 방식이고
          (topic-card.tsx `CardAction`), 이유도 같다 — 진행 상황을 보는 자리와 멈추는 자리가
          떨어져 있으면 멈출 방법을 찾다가 못 찾는다. 실제로 33건이 남은 배치를 세울 수단이
          화면에 없었다.

          평상시에 빨강을 칠하지 않고 **호버에서만** fail로 바꾼다. 진행 중 버튼이 처음부터
          빨강이면 "이미 실패한 작업"으로 읽힌다. Tailwind는 hover 변형을 base 뒤에 출력하므로
          `secondary` 위에 무조건 덮인다. */}
      {running ? (
        <Button
          variant="secondary"
          size="md"
          onClick={cancelRun}
          disabled={cancelling}
          className="group/pubcancel hover:bg-fail/15 hover:text-fail-fg"
          title={
            cancelling
              ? "취소를 요청했습니다. 진행 중인 1건은 끝까지 등록한 뒤 멈춥니다."
              : "클릭하면 남은 예약 등록을 모두 중단합니다(진행 중인 1건은 완주). 남은 예약은 그대로 남아 다음에 이어서 등록합니다."
          }
        >
          {cancelling ? (
            <>
              <Square className="h-3.5 w-3.5 animate-pulse" aria-hidden="true" />
              취소 중 — 진행 중 1건 마무리
            </>
          ) : (
            <>
              <Send
                className="h-3.5 w-3.5 animate-pulse group-hover/pubcancel:hidden"
                aria-hidden="true"
              />
              <Square
                className="hidden h-3.5 w-3.5 group-hover/pubcancel:block"
                aria-hidden="true"
              />
              <span className="group-hover/pubcancel:hidden">{label}</span>
              <span className="hidden group-hover/pubcancel:inline">전체 진행 취소</span>
            </>
          )}
        </Button>
      ) : (
        /* 이 화면의 주 동작이라 `default`(accent 채움)를 쓴다 — 헤더의 다른 버튼은 전부
           `outline`이므로 무게 차이로 위계가 드러난다. */
        <Button
          variant="default"
          size="md"
          onClick={publish}
          disabled={checking || publishTargetCount === 0}
          title={
            publishTargetCount === 0
              ? "'검토 완료' 상태 초안이나 재개할 예약 작업이 없습니다"
              : reviewDoneCount === 0
                ? "미처리 예약 등록 작업 재개"
              : "검토 완료된 초안을 일괄 예약등록"
          }
        >
          <Send className={cn("h-3.5 w-3.5", checking && "animate-pulse")} aria-hidden="true" />
          {label}
        </Button>
      )}
      {running && progress && <PublishProgressPanel progress={progress} warnings={warnings} />}
      {running && notice && <p className="mt-1 max-w-80 whitespace-pre-wrap text-[11px] text-info-fg" role="status">{notice}</p>}
      {!error && !summary && (!running || !progress) && warnings.length > 0 && (
        <div className="absolute top-full right-0 z-30 mt-1 max-h-80 w-80 overflow-y-auto rounded-xl border border-line bg-overlay p-3 text-[11px] text-warn-fg shadow-lg" role="status">
          정상 글은 계속 등록하고, 자동수정으로 해결되지 않는 글은 보류합니다.
          <details className="mt-2">
            <summary className="cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-accent">사전 점검 경고 {warnings.length}개</summary>
            {warnings.map((item) => <p key={item.id} className="mt-2 whitespace-pre-wrap break-words">{item.label}: {item.detail}</p>)}
          </details>
        </div>
      )}
      {(summary || finalStatus) && !running && (
        <PublishSummaryPanel summary={summary} finalStatus={finalStatus} message={finalMessage}
          onClose={() => { setSummary(null); setFinalStatus(null); setFinalMessage(null); }} />
      )}
      {error && (
        // 발행이 시작되지 않았거나 중단됐다는 뜻이라 사용자가 조치해야 한다 → `alert`.
        <p
          className="absolute top-full right-0 z-30 mt-1 max-h-96 w-96 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-fail/40 bg-overlay p-2 text-[11px] leading-snug font-semibold text-fail-fg shadow-lg"
          role="alert"
        >
          {error}
        </p>
      )}
    </div>
  );
}

function PublishProgressPanel({ progress, warnings }: { progress: PublishProgress; warnings: PublishPreflight["checks"] }) {
  const completed = progress.done + progress.failed + progress.held;
  const currentNo = progress.current ? Math.min(progress.total, completed + 1) : completed;
  return (
    // 부유 패널이라 `overlay`. 진행 상황은 스스로 끝나는 정보이므로 `status`(공손한 알림)다
    // — `alert`로 두면 항목마다 스크린리더를 끊는다.
    <div
      className="absolute top-full right-0 z-30 mt-1 max-h-96 w-80 overflow-y-auto rounded-xl border border-line bg-overlay p-3 text-[11px] shadow-lg"
      role="status"
      aria-live="polite"
    >
      {/* 공용 `ProgressBar`를 쓴다 — 여기는 목표가 **추정치가 아니라 확정 건수**라
          "완료/전체"를 숫자로 보여주는 게 정확하다(카드의 초안 생성 바는 반대라서
          퍼센트만 쓴다 — topic-card.tsx `DraftProgressBar` 주석 참고).
          실패가 있으면 톤을 올린다. 막대는 계속 차오르지만 색이 "무사히 끝나지 않았다"를
          함께 전하고, 아래 실패 건수가 같은 정보를 글로도 준다. */}
      <ProgressBar
        label="예약 등록 진행률"
        value={completed}
        target={progress.total}
        unit="건"
        tone={progress.failed > 0 || progress.held > 0 ? "warn" : "accent"}
      />
      {progress.current ? (
        <div className="mt-2 text-ink-mid">
          <div className="font-semibold text-ink">
            <span className="tabular font-mono">{currentNo}</span>번째 등록 중: {progress.current.title}
          </div>
          <div>
            예약 시각 <span className="tabular font-mono">{formatScheduledAt(progress.current.scheduled_at)}</span>
          </div>
        </div>
      ) : (
        <div className="mt-2 text-ink-mid">다음 글 준비 중...</div>
      )}
      <p className="tabular mt-2 font-mono text-ink-mid">
        등록 {progress.done}(일반 {progress.done - progress.repaired} 자동수정 {progress.repaired}) / 보류 {progress.held} / 실패 {progress.failed}
      </p>
      {(progress.preparationRemaining ?? 0) > 0 && <p className="mt-1 text-ink-mid">예약 배정 전 대기 {progress.preparationRemaining}건</p>}
      {warnings.length > 0 && (
        <details className="mt-2 text-warn-fg">
          <summary className="cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-accent">사전 점검 경고 {warnings.length}개</summary>
          <p className="mt-2">정상 글은 계속 등록하고, 자동수정으로 해결되지 않는 글은 보류합니다.</p>
          {warnings.map((item) => <p key={item.id} className="mt-2 whitespace-pre-wrap break-words">{item.label}: {item.detail}</p>)}
        </details>
      )}
      {progress.failed > 0 && (
        <div className="mt-2 font-semibold text-warn-fg">
          실패 <span className="tabular font-mono">{progress.failed}</span>건 — 예약 큐에서 사유를 확인하세요.
        </div>
      )}
      {/* 호버로만 드러나는 동작은 **찾지 못하면 없는 것과 같다.** 진행 패널은 사용자가 이미
          보고 있는 자리라 안내를 여기에 둔다. */}
      <div className="mt-2 border-t border-line-soft pt-2 text-ink-dim">
        멈추려면 위 버튼에 마우스를 올려 <span className="font-semibold text-ink-mid">전체 진행 취소</span>를 누르세요.
        진행 중인 1건은 완주하고, 남은 예약은 다음에 이어서 등록합니다.
      </div>
    </div>
  );
}

export function PublishSummaryPanel({
  summary,
  finalStatus,
  message,
  onClose,
}: {
  summary: PublishSummary | null;
  finalStatus: PublishFinalStatus | null;
  message?: string | null;
  onClose: () => void;
}) {
  const allOk = finalStatus === "done" && summary != null && summary.failed === 0 && summary.held === 0 &&
    (summary.remaining ?? 0) === 0 && (summary.preparationRemaining ?? 0) === 0 && summary.success === summary.total;
  return (
    <div
      className={cn(
        "absolute top-full right-0 z-30 mt-1 max-h-96 w-80 overflow-y-auto rounded-xl border bg-overlay p-3 text-[11px] shadow-lg",
        // 전건 성공은 시스템 작업 성공이라 초록이 맞다. 일부 실패는 사람이 예약 큐를
        // 봐야 하므로 `warn` — `fail`(빨강)로 두면 성공한 건까지 실패로 읽힌다.
        finalStatus === "error" ? "border-fail/40" : allOk ? "border-ok/40" : "border-warn/40"
      )}
      // 실패가 섞였으면 조치가 필요하므로 `alert`, 전건 성공은 `status`로 둔다.
      role={allOk ? "status" : "alert"}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className={cn("text-xs font-bold", finalStatus === "error" ? "text-fail-fg" : allOk ? "text-ok-fg" : "text-warn-fg")}>
            {finalStatus === "cancelled" ? "예약 등록 취소" : finalStatus === "error" ? "예약 등록 중단: 오류" : finalStatus !== "done" ? "예약 등록 종료 상태 확인 필요" : allOk ? "예약 등록 종료" : "예약 등록 종료: 보류·실패·미처리 확인"}
          </div>
          {message && <p className="mt-1 whitespace-pre-wrap break-words text-ink-mid">{message}</p>}
          {summary && <div className="tabular mt-1 font-mono text-ink-mid">
            대상 {summary.total}건 / 등록 {summary.success}(일반 {summary.success - summary.repaired} 자동수정 {summary.repaired}) / 보류 {summary.held} / 실패 {summary.failed} / 미처리 {summary.remaining ?? "미기록"} / 상한 초과 대기 {summary.deferred}
          </div>}
          {(summary?.preparationRemaining ?? 0) > 0 && <p className="mt-1 text-warn-fg">예약 배정 전 대기 {summary!.preparationRemaining}건</p>}
          <p className="mt-1 text-ink-mid">등록한 예약은 유지됩니다. 예약 등록 완료는 글의 공개 완료가 아닙니다.</p>
          {summary && (summary.held > 0 || summary.failed > 0) && (
            <p className="mt-1 leading-snug text-ink-mid">
              보류된 글은 원문과 사유를 확인하세요. 등록 실패는 예약 큐에서 확인할 수 있습니다.
            </p>
          )}
          {summary && summary.heldItems.length > 0 && (
            <details className="mt-2 text-ink-mid">
              <summary className="cursor-pointer rounded font-semibold focus-visible:outline-2 focus-visible:outline-accent">보류 사유 {summary.heldItems.length}건</summary>
              {summary.heldItems.map((item) => (
                <div key={item.draftId} className="mt-2 border-t border-line-soft pt-2">
                  <a href={`/edit/${item.draftId}`} className="cursor-pointer font-semibold text-ink underline focus-visible:outline-2 focus-visible:outline-accent">#{item.draftId} {item.title}</a>
                  {item.reasons.map((reason, index) => <p key={index} className="mt-1 whitespace-pre-wrap break-words">{reason}</p>)}
                </div>
              ))}
            </details>
          )}
        </div>
        <Button variant="ghost" onClick={onClose} aria-label="예약 등록 결과 닫기" className="w-7 shrink-0 px-0">
          <X className="h-3 w-3" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
