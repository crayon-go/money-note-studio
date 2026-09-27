"use client";

import { CircleDot, Loader2, ShieldCheck, ShieldAlert, ShieldX } from "lucide-react";
import { useShellStatus, type ShellStatus } from "./use-shell-status";

/**
 * 상단 상태 바. 모든 화면에 상주하며 "지금 운영이 정상인가"만 한 줄로 답한다.
 *
 * 담는 것: 네이버 세션 · 오늘 발행 진행 · 검토 완료 대기 · 오늘 이웃 신청 · 자동 운전 ·
 * 실행 중인 네이버 작업. 이것들이 한 줄에 있어야 하는 이유는 **모두 서로를 막기 때문**이다
 * — 세션이 죽으면 발행도 이웃도 멈추고, 네이버 작업 락이 잡혀 있으면 버튼이 409를 낸다.
 * 화면마다 따로 확인하면 "왜 안 되지"를 매번 다시 추적한다.
 */
export function StatusBar() {
  const { status, stale } = useShellStatus();

  return (
    <header className="sticky top-0 z-30 border-b border-line bg-canvas/95 backdrop-blur">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2 text-xs">
        {status === null ? (
          // 첫 로드. 자리를 잡아 두어 값이 도착할 때 레이아웃이 튀지 않게 한다(CLS).
          <span className="text-ink-mid">상태 확인 중…</span>
        ) : (
          <>
            <SessionChip status={status} />
            <Divider />
            <PublishChip status={status} />
            <Divider />
            <NeighborChip status={status} />
            <Divider />
            <AutopilotChip enabled={status.autopilotEnabled} />
            {status.runningOperation && (
              <>
                <Divider />
                <span className="inline-flex items-center gap-1.5 text-info-fg">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  {status.runningOperation.label} 실행 중 (
                  {Math.floor(status.runningOperation.elapsedMs / 60_000)}분)
                </span>
              </>
            )}
            {stale && (
              // 폴링 실패. 값을 지우지 않고 낡았다는 것만 알린다(use-shell-status 주석).
              <>
                <Divider />
                <span className="text-warn-fg">상태 갱신 실패 — 아래 값은 최신이 아닐 수 있음</span>
              </>
            )}
          </>
        )}
      </div>
    </header>
  );
}

function Divider() {
  return <span className="text-line-strong" aria-hidden="true">|</span>;
}

function SessionChip({ status }: { status: ShellStatus }) {
  // 세 단계다. `stale`은 "만료됐다"가 아니라 "오래됐으니 재로그인을 권한다"는 뜻이다 —
  // 실제 만료는 네이버 서버가 정하므로 파일 나이로 단정할 수 없다(shell-status 라우트 주석).
  if (status.session === "none") {
    return (
      <span className="inline-flex items-center gap-1.5 text-fail-fg">
        <ShieldX className="h-3.5 w-3.5" aria-hidden="true" />
        세션 없음 — <code className="font-mono">npm run naver:login</code>
      </span>
    );
  }
  if (status.session === "stale") {
    return (
      <span className="inline-flex items-center gap-1.5 text-warn-fg">
        <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
        세션 {status.sessionAgeDays}일 경과 — 재로그인 권장
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-ok-fg">
      <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
      세션 정상
      {status.sessionAgeDays !== null && (
        <span className="text-ink-mid">({status.sessionAgeDays}일)</span>
      )}
    </span>
  );
}

function PublishChip({ status }: { status: ShellStatus }) {
  const { done, total, unverified, failed } = status.publishToday;
  return (
    <span className="inline-flex items-center gap-1.5 text-ink-mid">
      오늘 등록{" "}
      <span className="tabular font-mono font-semibold text-ink">
        {done}/{total}
      </span>
      {unverified > 0 && <span className="text-warn-fg">확인 필요 {unverified}</span>}
      {failed > 0 && (
        // 실패는 role="alert"이 아니라 조용한 표시다 — 이미 지난 일이고, 상태 바가
        // 폴링마다 alert을 재발화하면 스크린리더가 30초마다 같은 말을 읽는다.
        <span className="text-fail-fg">실패 {failed}</span>
      )}
      {status.reviewDoneCount > 0 && (
        <span className="text-ink-mid">· 검토완료 대기 {status.reviewDoneCount}</span>
      )}
    </span>
  );
}

function NeighborChip({ status }: { status: ShellStatus }) {
  // 자체 상한은 없다. 분모는 네이버 자체 한도이고, 닿으면 네이버가 신청을 막는다.
  const { today, naverLimit } = status.neighbor;
  const atLimit = today >= naverLimit;
  return (
    <span className="inline-flex items-center gap-1.5 text-ink-mid">
      이웃 신청{" "}
      <span className={`tabular font-mono font-semibold ${atLimit ? "text-warn-fg" : "text-ink"}`}>
        {today}/{naverLimit}
      </span>
      {atLimit && <span className="text-warn-fg">네이버 한도 도달</span>}
    </span>
  );
}

function AutopilotChip({ enabled }: { enabled: boolean }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 ${enabled ? "text-ok-fg" : "text-ink-mid"}`}
    >
      <CircleDot className="h-3.5 w-3.5" aria-hidden="true" />
      자동 운전 {enabled ? "켜짐" : "꺼짐"}
    </span>
  );
}
