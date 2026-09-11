"use client";

import { useEffect, useRef, useState } from "react";
import { consumeSseResponse } from "@/lib/sse-client";
import { cn } from "@/lib/utils";
import { Send, Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ProgressBar } from "@/components/ui/progress-bar";
import type { PublishCardProgress } from "./types";
import { publishStepPercent } from "./publish-progress";
import { formatScheduledAt } from "./topic-utils";

// =================================
// '발행' 버튼 — review_done 초안을 분배 + 네이버 예약등록까지 한 흐름으로.
// 진행 상황은 SSE로 받아 카운터 표시.
// =================================
interface PublishProgress {
  total: number;
  done: number;
  failed: number;
  current?: { draft_id: number; title: string; scheduled_at: string };
}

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

interface PublishSummary {
  success: number;
  failed: number;
  total: number;
}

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
  // 완료 요약. 네이티브 `alert()`를 대체한다 — 아래 setSummary 주석 참고.
  const [summary, setSummary] = useState<PublishSummary | null>(null);
  // onPublished/onItemProgress는 렌더마다 새 함수일 수 있어 ref로 고정 — 마운트 effect deps 안정화.
  const cbRef = useRef({ onPublished, onItemProgress });
  useEffect(() => {
    cbRef.current = { onPublished, onItemProgress };
  });
  // 동시에 두 스트림(마운트 GET attach + 사용자 POST)이 같은 job을 구독해 카운터가 2배로
  // 튀는 것을 막는 동기 가드. 한 번에 하나의 consumeStream만 진행.
  const consumingRef = useRef(false);
  const publishTargetCount = reviewDoneCount + pendingScheduleCount;

  // 발행 SSE 스트림 소비 — POST(새 시작)와 GET(재접속) 양쪽이 공유.
  // 서버 job-registry 기반: 재접속 시 권위 있는 resume 스냅샷을 먼저 받고, item-done은
  // 누적 카운터(_total/_done/_failed)를 실어 보내므로 "설정"으로 처리(누적 아님) — history
  // 절단·이중 구독에도 카운터가 어긋나지 않는다.
  // showSummary: 새로 시작(POST)일 때만 완료 요약을 남긴다(재접속 복원 시엔 조용히).
  async function consumeStream(res: Response, showSummary: boolean) {
    if (!res.body) throw new Error("응답 스트림을 열 수 없습니다.");
    if (consumingRef.current) return; // 이미 다른 스트림이 소비 중 — 이중 구독 방지.
    consumingRef.current = true;

    try {
      await consumeSseResponse(res, ({ type, data }) => {
          if (type === "idle") {
            return false;
          } else if (type === "resume") {
            // 재접속 권위 스냅샷 — total/done/failed를 그대로 세팅(history 절단 무관 정확).
            const p = data as { total: number; done: number; failed: number; current?: { draft_id: number; title: string; scheduled_at: string } };
            setRunning(true);
            setProgress({ total: Math.max(p.total, publishTargetCount), done: p.done, failed: p.failed, current: p.current });
            cbRef.current.onPublished();
          } else if (type === "plan") {
            const p = data as { scheduled: number };
            setRunning(true);
            setProgress((prev) => prev ?? { total: p.scheduled, done: 0, failed: 0 });
            cbRef.current.onPublished();
          } else if (type === "item-start") {
            const p = data as { draft_id: number; title: string; scheduled_at: string };
            setRunning(true);
            if (p.draft_id > 0) {
              cbRef.current.onItemProgress({ draftId: p.draft_id, step: "navigate", percent: publishStepPercent("navigate") });
            }
            setProgress((prev) =>
              prev
                ? { ...prev, current: { draft_id: p.draft_id, title: p.title, scheduled_at: p.scheduled_at } }
                : { total: 1, done: 0, failed: 0, current: { draft_id: p.draft_id, title: p.title, scheduled_at: p.scheduled_at } }
            );
          } else if (type === "item-step") {
            const p = data as { draft_id: number; step: string };
            if (p.draft_id > 0) {
              cbRef.current.onItemProgress({ draftId: p.draft_id, step: p.step, percent: publishStepPercent(p.step) });
            }
          } else if (type === "item-done") {
            const p = data as { draft_id: number; ok: boolean; _total?: number; _done?: number; _failed?: number };
            if (p.draft_id > 0) {
              cbRef.current.onItemProgress({ draftId: p.draft_id, step: p.ok ? "done" : "failed", percent: 1 });
            }
            // 서버가 누적 카운터를 실어 보내면 그걸로 "설정"(이중 카운트 방지). 없으면 누적 폴백.
            setProgress((prev) => {
              if (!prev) return prev;
              if (typeof p._done === "number") {
                return { ...prev, total: Math.max(prev.total, p._total ?? 0), done: p._done, failed: p._failed ?? prev.failed, current: undefined };
              }
              return { ...prev, done: prev.done + (p.ok ? 1 : 0), failed: prev.failed + (p.ok ? 0 : 1), current: undefined };
            });
            cbRef.current.onPublished();
          } else if (type === "notice") {
            // 취소 안내 등 — 진행 카운터와 무관. 무시(필요 시 토스트 가능).
          } else if (type === "summary") {
            const p = data as PublishSummary;
            // 네이티브 `alert()`를 상태 패널로 바꿨다. OS 대화상자는 (1)화면을 가로막아
            // 뒤에서 흐르는 진행 로그를 가리고 (2)**메인 스레드를 막아** 뒤따르는 SSE 이벤트 처리와
            // 카드 진행률 갱신이 사용자가 확인을 누를 때까지 멈춘다. 결과는 급한 정보가
            // 아니라 남아 있어야 하는 정보라 닫을 수 있는 패널이 맞다.
            if (showSummary) setSummary(p);
          } else if (type === "done" || type === "cancelled") {
            return false;
          } else if (type === "error") {
            const p = data as { message: string };
            throw new Error(p.message);
          }
      });
    } finally {
      consumingRef.current = false;
    }
  }

  // 마운트 시 진행 중 발행 작업에 재접속(새로고침/탭 재오픈 복원).
  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch("/api/publish/schedule", { method: "GET", cache: "no-store", signal: controller.signal });
        if (res.ok) await consumeStream(res, false);
      } catch {
        // attach 실패는 무시
      } finally {
        // 취소 상태는 running을 내리는 자리에서 함께 내린다. 이펙트로 되맞추면 렌더 후
        // 한 번 더 렌더가 돌고(react-hooks/set-state-in-effect), 무엇보다 "언제 풀리는가"가
        // 코드에서 안 보인다 — 작업 종료가 유일한 해제 시점이다.
        setRunning(false);
        setCancelling(false);
        setProgress(null);
        cbRef.current.onPublished();
      }
    })();
    return () => controller.abort();
    // 진행 중 job 자동 attach는 마운트 시 한 번만 실행한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function publish() {
    if (running || checking || consumingRef.current) return;
    if (publishTargetCount === 0) {
      setError("'검토 완료' 상태인 초안이나 재개할 예약 작업이 없습니다.");
      return;
    }
    setChecking(true);
    setError(null);
    setSummary(null);
    let check: PublishPreflight;
    try {
      const res = await fetch("/api/publish/preflight", { cache: "no-store" });
      if (!res.ok) throw new Error(`점검 실패: HTTP ${res.status}`);
      check = (await res.json()) as PublishPreflight;
    } catch (err) {
      setChecking(false);
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setChecking(false);

    if (!check.canPublish) {
      setError("예약 등록 전 점검 실패 항목을 먼저 해결해주세요.");
      return;
    }

    setRunning(true);
    setError(null);
    setProgress({ total: publishTargetCount, done: 0, failed: 0 });

    try {
      const res = await fetch("/api/publish/schedule", { method: "POST" });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
      await consumeStream(res, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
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
    if (!progress) return "예약 중...";
    return `등록 중 ${progress.done}/${progress.total}` +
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
      {running && progress && <PublishProgressPanel progress={progress} />}
      {summary && !running && (
        <PublishSummaryPanel summary={summary} onClose={() => setSummary(null)} />
      )}
      {error && (
        // 발행이 시작되지 않았거나 중단됐다는 뜻이라 사용자가 조치해야 한다 → `alert`.
        <p
          className="absolute top-full right-0 z-30 mt-1 w-64 rounded-md border border-fail/40 bg-overlay p-2 text-[11px] leading-snug font-semibold text-fail-fg shadow-lg"
          role="alert"
        >
          {error}
        </p>
      )}
    </div>
  );
}

function PublishProgressPanel({ progress }: { progress: PublishProgress }) {
  const completed = progress.done + progress.failed;
  const currentNo = progress.current ? Math.min(progress.total, completed + 1) : completed;
  return (
    // 부유 패널이라 `overlay`. 진행 상황은 스스로 끝나는 정보이므로 `status`(공손한 알림)다
    // — `alert`로 두면 항목마다 스크린리더를 끊는다.
    <div
      className="absolute top-full right-0 z-30 mt-1 w-80 rounded-xl border border-line bg-overlay p-3 text-[11px] shadow-lg"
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
        tone={progress.failed > 0 ? "warn" : "accent"}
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

function PublishSummaryPanel({
  summary,
  onClose,
}: {
  summary: PublishSummary;
  onClose: () => void;
}) {
  const allOk = summary.failed === 0;
  return (
    <div
      className={cn(
        "absolute top-full right-0 z-30 mt-1 w-72 rounded-xl border bg-overlay p-3 text-[11px] shadow-lg",
        // 전건 성공은 시스템 작업 성공이라 초록이 맞다. 일부 실패는 사람이 예약 큐를
        // 봐야 하므로 `warn` — `fail`(빨강)로 두면 성공한 건까지 실패로 읽힌다.
        allOk ? "border-ok/40" : "border-warn/40"
      )}
      // 실패가 섞였으면 조치가 필요하므로 `alert`, 전건 성공은 `status`로 둔다.
      role={allOk ? "status" : "alert"}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className={cn("text-xs font-bold", allOk ? "text-ok-fg" : "text-warn-fg")}>
            {allOk ? "예약 등록 완료" : "예약 등록 완료 — 일부 실패"}
          </div>
          <div className="tabular mt-1 font-mono text-ink-mid">
            성공 {summary.success} · 실패 {summary.failed} · 총 {summary.total}
          </div>
          {!allOk && (
            <p className="mt-1 leading-snug text-ink-mid">
              실패한 글은 예약 큐에서 사유를 보고 다시 등록할 수 있습니다.
            </p>
          )}
        </div>
        <Button variant="ghost" onClick={onClose} aria-label="예약 등록 결과 닫기" className="w-7 shrink-0 px-0">
          <X className="h-3 w-3" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
