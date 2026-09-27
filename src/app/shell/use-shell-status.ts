"use client";

import { useEffect, useState } from "react";

export interface ShellStatus {
  session: "none" | "stale" | "present";
  sessionAgeDays: number | null;
  publishToday: { total: number; done: number; unverified: number; failed: number };
  reviewDoneCount: number;
  neighbor: { today: number; naverLimit: number };
  autopilotEnabled: boolean;
  runningOperation: { label: string; owner: string; elapsedMs: number } | null;
}

// 상태 바 폴링 주기. 30초는 "락 보유자 표시"가 쓸모 있으려면 이보다 느릴 수 없어서 정한
// 값이다 — 이웃 자동화 한 스텝이 수십 초라 1분 주기면 이미 끝난 작업을 보여준다.
// 라우트가 DB 집계뿐이라(외부 호출·락 없음) 이 주기로도 부담이 없다.
const POLL_MS = 30_000;

/**
 * 앱 셸 상태 바용 폴링 훅.
 *
 * 실패를 **조용히 무시한다.** 상태 바는 보조 정보이고, 서버 재시작 중이나 일시적 네트워크
 * 오류로 화면 상단에 오류 배너가 뜨면 실제 작업 화면을 가린다. 대신 마지막 성공 값을
 * 유지하고 `stale` 플래그로 "지금 값이 최신이 아닐 수 있다"만 알린다 — 값이 사라지는 것보다
 * 낡은 값이 낫다(발행 카운트는 분 단위로 변하지 않는다).
 */
export function useShellStatus(): { status: ShellStatus | null; stale: boolean } {
  const [status, setStatus] = useState<ShellStatus | null>(null);
  const [stale, setStale] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch("/api/shell-status", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as ShellStatus;
        if (!alive) return;
        setStatus(data);
        setStale(false);
      } catch {
        if (alive) setStale(true);
      }
    };
    void load();
    const timer = setInterval(load, POLL_MS);
    // 탭을 다시 활성화하면 즉시 갱신한다. 배경 탭에서는 브라우저가 타이머를 늘려
    // 돌아왔을 때 값이 몇 분 낡아 있다.
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return { status, stale };
}
