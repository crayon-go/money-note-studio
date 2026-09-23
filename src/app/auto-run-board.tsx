"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, CircleSlash, Clock, Hourglass } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { AutoRunKind } from "@/lib/neighbor-auto-run-keys";
import type {
  AutoRunKindStatus,
  AutoRunRunView,
  AutoRunState,
  AutoRunStatusPayload,
} from "@/lib/auto-run-status";

// 자동실행 현황 화면 — 이웃 페이지의 자동화별 패널과 홈 현황판이 **같은 컴포넌트**를 쓴다.
// 상태 문구·색·시간 표기를 한 곳에 두려는 것이다. 두 화면이 각자 만들면 같은 실행을
// 한쪽은 "완료", 다른 쪽은 "진행 중"으로 보여주는 일이 생긴다.
//
// 타입만 서버 모듈(`auto-run-status.ts`)에서 가져온다 — `import type`은 컴파일에서
// 지워지므로 better-sqlite3가 클라이언트 번들에 들어가지 않는다.

// 15초. 자동화 한 건은 수십 분 걸리므로 이보다 잦게 물어도 화면이 달라지지 않는다
// (이웃 페이지의 기존 상태 폴링과 같은 주기다).
const POLL_MS = 15_000;

export interface AutoRunStatusHook {
  status: AutoRunStatusPayload | null;
  error: string | null;
  refresh: () => void;
}

export function useAutoRunStatus(): AutoRunStatusHook {
  const [status, setStatus] = useState<AutoRunStatusPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const requestId = useRef(0);

  const refresh = useCallback(() => {
    if (!mounted.current) return;
    const request = ++requestId.current;
    fetch("/api/neighbors/auto-run", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`현황을 불러오지 못했습니다 (${res.status})`))))
      .then((data: AutoRunStatusPayload) => {
        if (!mounted.current || request !== requestId.current) return;
        setStatus(data);
        setError(null);
        window.dispatchEvent(new CustomEvent("studio:auto-run-status", { detail: data }));
      })
      .catch((err: unknown) => {
        if (mounted.current && request === requestId.current) setError(err instanceof Error ? err.message : String(err));
      });
  }, []);

  useEffect(() => {
    mounted.current = true;
    refresh();
    const timer = window.setInterval(refresh, POLL_MS);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

  return { status, error, refresh };
}

export function findAutoRun(
  status: AutoRunStatusPayload | null,
  kind: AutoRunKind
): AutoRunKindStatus | undefined {
  return status?.runs.find((run) => run.kind === kind);
}

// ---------------------------------------------------------------------
// 표기 규칙 (두 화면 공통)
// ---------------------------------------------------------------------

/** 오늘 날짜가 명시된 경우에만 날짜를 생략한다. 과거·자정 넘긴 실행을 오늘로 보이지 않게 한다. */
export function clockLabel(value: string | null, today?: string): string {
  if (!value) return "-";
  const match = /(\d{2}):(\d{2})/.exec(value);
  const date = /^(\d{4}-\d{2}-\d{2})/.exec(value)?.[1];
  return match ? `${date && date !== today ? `${date} ` : ""}${match[1]}:${match[2]}` : value;
}

export function durationLabel(seconds: number | null): string {
  if (seconds == null) return "-";
  if (seconds < 60) return `${seconds}초`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest === 0 ? `${minutes}분` : `${minutes}분 ${rest}초`;
  const hours = Math.floor(minutes / 60);
  return `${hours}시간 ${minutes % 60}분`;
}

const STATE_BADGE: Record<AutoRunState, { label: string; tone: "ok" | "info" | "warn" | "neutral" }> = {
  running: { label: "진행 중", tone: "info" },
  queued: { label: "대기 중", tone: "warn" },
  idle: { label: "예약됨", tone: "ok" },
  off: { label: "꺼짐", tone: "neutral" },
};

const RUN_BADGE: Record<AutoRunRunView["status"], { label: string; tone: "ok" | "fail" | "warn" | "info" }> = {
  queued: { label: "대기", tone: "warn" },
  running: { label: "진행 중", tone: "info" },
  success: { label: "완료", tone: "ok" },
  // 보류·확인 필요도 포함하므로 구체적인 원인은 이력의 message로 보여준다.
  warn: { label: "확인 필요", tone: "warn" },
  failed: { label: "실패", tone: "fail" },
  cancelled: { label: "취소", tone: "warn" },
};

/** "하트 47개 / 목표 50개 · 확인 62개" — 개수가 없으면(실패 직전) 있는 것만 적는다. */
function countText(run: AutoRunRunView, noun: string): string {
  const parts: string[] = [];
  if (run.done != null) parts.push(run.target != null ? `${noun} ${run.done}/${run.target}개` : `${noun} ${run.done}개`);
  if (run.visited != null) parts.push(`확인 ${run.visited}개`);
  return parts.join(" · ");
}

function stateIcon(state: AutoRunState) {
  if (state === "running") return <Activity className="h-3.5 w-3.5 text-info-fg" aria-hidden="true" />;
  if (state === "queued") return <Hourglass className="h-3.5 w-3.5 text-warn-fg" aria-hidden="true" />;
  if (state === "off") return <CircleSlash className="h-3.5 w-3.5 text-ink-dim" aria-hidden="true" />;
  return <Clock className="h-3.5 w-3.5 text-ink-mid" aria-hidden="true" />;
}

// ---------------------------------------------------------------------
// 홈 현황판 — 다섯 자동화를 한눈에
// ---------------------------------------------------------------------

export function AutoRunBoard({
  status,
  error,
  exclude,
}: {
  status: AutoRunStatusPayload | null;
  error: string | null;
  /** 이 화면과 무관한 줄을 뺀다(이웃 페이지에서는 글 발행 줄을 빼는 데 쓴다). */
  exclude?: AutoRunKindStatus["kind"][];
}) {
  if (error) {
    return (
      <p className="text-xs text-fail-fg" role="alert">
        {error}
      </p>
    );
  }
  if (!status) return <p className="text-xs text-ink-mid">현황을 불러오고 있습니다…</p>;

  const shown = exclude?.length ? status.runs.filter((run) => !exclude.includes(run.kind)) : status.runs;

  // 하루의 흐름 순서로 세운다 — 자동화들이 언제 어떻게 퍼져 있는지가 이 화면의 목적이다.
  // 꺼진 자동화는 예정 시각이 의미 없으므로 뒤로 내린다.
  const rows = [...shown].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.scheduledAt.localeCompare(b.scheduledAt);
  });
  const enabledCount = shown.filter((run) => run.enabled).length;
  const runningCount = shown.filter((run) => run.state === "running").length;
  const queuedCount = shown.filter((run) => run.state === "queued").length;
  const doneToday = shown.filter((run) => run.last && run.last.finishedAt?.startsWith(status.today)).length;

  // 주요 로그는 진행 중인 자동화가 있으면 그것을, 없으면 **가장 최근에 끝난** 자동화의 것을
  // 보여준다. 진행 중일 때만 보여주면 끝나는 순간 로그가 사라져 "무슨 일이 있었는지"를 볼 자리가
  // 없다 — 자동실행은 사람이 안 볼 때 도는 것이라 끝난 뒤에 보는 쪽이 오히려 기본이다.
  const runningRow = shown.find((run) => run.state === "running");
  const lastFinishedRow = shown
    .filter((run) => run.last?.finishedAt)
    .sort((a, b) => (b.last!.finishedAt ?? "").localeCompare(a.last!.finishedAt ?? ""))[0];
  const logRow = runningRow ?? lastFinishedRow;

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-mid">
        <Badge tone={enabledCount > 0 ? "ok" : "neutral"}>자동실행 {enabledCount}/{shown.length}개 켜짐</Badge>
        {runningCount > 0 && <Badge tone="info">진행 중 {runningCount}개</Badge>}
        {queuedCount > 0 && <Badge tone="warn">대기 {queuedCount}개</Badge>}
        <Badge tone="neutral">오늘 종료한 자동화 {doneToday}개</Badge>
        {status.busyLabel && <span>지금 네이버 작업: {status.busyLabel}</span>}
      </div>

      <ul className="grid gap-2">
        {rows.map((run) => (
          <li key={run.kind} className="rounded-lg border border-line-soft bg-raised p-3">
            <div className="flex flex-wrap items-center gap-2">
              {stateIcon(run.state)}
              <span className="text-sm font-semibold text-ink">{run.label}</span>
              <Badge tone={STATE_BADGE[run.state].tone}>{STATE_BADGE[run.state].label}</Badge>
              <span className="tabular text-[11px] text-ink-mid">
                {run.enabled ? `매일 ${run.scheduledAt}` : "예약 없음"} · 설정 {run.configuredCount}개
              </span>
              {run.keyword && <span className="text-[11px] text-ink-mid">키워드 {run.keyword}</span>}
            </div>

            {run.live ? (
              <p className="tabular mt-1 text-[11px] text-info-fg">
                {clockLabel(run.live.startedAt, status.today)} 시작 · {durationLabel(run.live.elapsedSec)} 경과 ·{" "}
                {run.countNoun} {run.live.done}
                {run.live.target != null ? `/${run.live.target}` : ""}개
                {run.live.visited != null ? ` · 확인 ${run.live.visited}개` : ""}
              </p>
            ) : run.state === "queued" ? (
              <p className="tabular mt-1 text-[11px] text-warn-fg">
                {clockLabel(run.queuedAt, status.today)} 대기열 등록 — 앞 작업이 끝나면 시작합니다.
              </p>
            ) : run.last ? (
              <p className="tabular mt-1 text-[11px] text-ink-mid">
                <span className="font-semibold text-ink">{RUN_BADGE[run.last.status].label}</span>{" "}
                실행일 {run.last.runDate} · {clockLabel(run.last.startedAt, status.today)} → {clockLabel(run.last.finishedAt, status.today)} (
                {durationLabel(run.last.durationSec)}) · {countText(run.last, run.countNoun) || "결과 없음"}
                {run.last.trigger === "manual" ? " · 직접 실행" : ""}
              </p>
            ) : (
              <p className="mt-1 text-[11px] text-ink-mid">아직 실행 기록이 없습니다.</p>
            )}

            {run.last?.message && !run.live && run.state !== "queued" && (
              <p className={cn("mt-1 text-[11px]", run.last.status === "failed" ? "text-fail-fg" : run.last.status === "success" ? "text-ink-mid" : "text-warn-fg")}>
                {run.last.message}
              </p>
            )}
          </li>
        ))}
      </ul>

      <AutoRunLogLines
        title={`${runningRow ? "진행 중" : "마지막 실행"} 주요 로그${logRow ? ` · ${logRow.label}` : ""}`}
        lines={logRow?.logs ?? []}
      />
    </div>
  );
}

// ---------------------------------------------------------------------
// 자동화 패널용 — 그 자동화의 최근 실행과 주요 로그
// ---------------------------------------------------------------------

export function AutoRunHistory({ run }: { run: AutoRunKindStatus | undefined }) {
  if (!run) return null;
  if (run.recent.length === 0 && !run.live) {
    return (
      <p className="mt-2 text-[11px] text-ink-dim">
        아직 실행 기록이 없습니다 — 자동실행이 처음 돌거나 버튼으로 실행하면 여기에 시작·완료 시각과
        개수가 남습니다.
      </p>
    );
  }

  return (
    <div className="mt-2 grid gap-2">
      {run.live && (
        <p className="tabular text-[11px] text-info-fg">
          진행 중 · {clockLabel(run.live.startedAt)} 시작 · {durationLabel(run.live.elapsedSec)} 경과 · {run.countNoun}{" "}
          {run.live.done}
          {run.live.target != null ? `/${run.live.target}` : ""}개
        </p>
      )}

      <ul className="grid gap-1">
        {run.recent.map((item) => (
          <li
            key={item.id}
            className="tabular flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-mid"
          >
            <Badge tone={RUN_BADGE[item.status].tone}>{RUN_BADGE[item.status].label}</Badge>
            <span className={cn("font-semibold", item.trigger === "auto" ? "text-ink" : "text-ink-mid")}>
              {item.trigger === "auto" ? `자동 ${item.scheduledAt ?? ""}` : "직접 실행"}
            </span>
            <span>
              실행일 {item.runDate} · {clockLabel(item.startedAt)} → {clockLabel(item.finishedAt)}
            </span>
            <span>({durationLabel(item.durationSec)})</span>
            {countText(item, run.countNoun) && <span>{countText(item, run.countNoun)}</span>}
            {item.keyword && <span>키워드 {item.keyword}</span>}
            {item.message && (
              <span className={item.status === "failed" ? "text-fail-fg" : item.status === "success" ? "text-ink-mid" : "text-warn-fg"}>{item.message}</span>
            )}
          </li>
        ))}
      </ul>

      <AutoRunLogLines title="주요 로그" lines={run.logs} />
    </div>
  );
}

/** 주요 로그만 — 대상 1건당 1줄인 결과 로그는 서버에서 이미 걸러져 온다. */
function AutoRunLogLines({ title, lines }: { title: string; lines: { at: string; message: string }[] }) {
  if (lines.length === 0) return null;
  return (
    <div className="rounded-md border border-line-soft bg-surface p-2">
      <p className="mb-1 text-[11px] font-semibold text-ink">{title}</p>
      <ol className="tabular grid gap-0.5 text-[11px] leading-snug text-ink-mid">
        {lines.slice(-8).map((line, index) => (
          <li key={`${line.at}-${index}`}>
            <span className="text-ink-dim">{line.at}</span> {line.message}
          </li>
        ))}
      </ol>
    </div>
  );
}
