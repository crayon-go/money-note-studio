"use client";

import { useEffect, useState } from "react";
import { Activity, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

export interface ServiceHealth {
  id: string;
  label: string;
  status: "ok" | "warn" | "down" | "off";
  detail: string;
  latencyMs?: number;
}

export const HEALTH_ENDPOINTS = [
  "bedrock",
  "azure-openai",
  "naver",
  "google-trends",
] as const;

// 상태 점 색. **초록을 쓰는 게 맞는 자리다** — 외부 서비스 연결은 시장 방향이 아니라
// 시스템 상태이고, 이 팔레트에서 초록은 정확히 그 용도로 예약돼 있다(globals.css 주석).
const STATUS_DOTS: Record<ServiceHealth["status"], string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  down: "bg-fail",
  off: "bg-ink-dim",
};

// 점 4개가 나란히 놓이는데 **색 말고는 구분이 없다.** 스크린리더용 문구를 함께 넣어
// 색에만 의존하지 않게 한다(AGENTS.md 접근성 요구사항).
const STATUS_LABELS: Record<ServiceHealth["status"], string> = {
  ok: "정상",
  warn: "경고",
  down: "장애",
  off: "미설정",
};

export function HealthIndicator() {
  const [services, setServices] = useState<ServiceHealth[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    const results = await Promise.all(
      HEALTH_ENDPOINTS.map(async (id) => {
        try {
          const res = await fetch(`/api/health/${id}`);
          return (await res.json()) as ServiceHealth;
        } catch (e) {
          return {
            id,
            label: id,
            status: "down" as const,
            detail: e instanceof Error ? e.message : String(e),
          };
        }
      })
    );
    setServices(results);
    setFetchedAt(new Date().toISOString());
    setLoading(false);
    setLoadedOnce(true);
  }

  function toggleOpen() {
    setOpen((v) => {
      const next = !v;
      if (next && !loadedOnce && !loading) load();
      return next;
    });
  }

  // Esc로 닫는다 — 헤더의 다른 팝오버와 동작을 맞춘다.
  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const summary = (() => {
    // 아직 점검하지 않은 상태와 점검 중을 같은 회색으로 둔다 — 둘 다 "결과를 모른다"이고,
    // 여기서 초록/빨강을 잠깐이라도 보여주면 확인되지 않은 상태를 단정하게 된다.
    if (!loadedOnce) return { status: "off" as const, label: "헬스체크" };
    if (loading) return { status: "off" as const, label: "확인 중" };
    const downs = services.filter((s) => s.status === "down").length;
    const warns = services.filter((s) => s.status === "warn").length;
    if (downs > 0) return { status: "down" as const, label: `${downs}개 장애` };
    if (warns > 0) return { status: "warn" as const, label: `${warns}개 경고` };
    return { status: "ok" as const, label: "정상" };
  })();

  return (
    <div className="relative">
      <Button
        variant="outline"
        size="md"
        onClick={toggleOpen}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="외부 서비스 연결 상태 (클릭해서 점검)"
      >
        {/* 점 묶음 전체를 하나의 그룹으로 읽히게 한다 — 점마다 `sr-only`를 붙이면
            "Bedrock 정상 Azure 정상 …"이 버튼 이름 안에 길게 이어진다. 점은 시각
            요약이고, 상세는 패널을 열어야 나오므로 여기서는 요약만 읽어준다. */}
        <span className="flex items-center gap-1" aria-hidden="true">
          {services.length > 0 ? (
            services.map((s) => (
              <span key={s.id} className={cn("h-2 w-2 rounded-full", STATUS_DOTS[s.status])} />
            ))
          ) : (
            <span className={cn("h-2 w-2 rounded-full", STATUS_DOTS[summary.status])} />
          )}
        </span>
        <span className="text-ink-mid">{loading ? "확인 중..." : summary.label}</span>
      </Button>
      {open && (
        // 부유 레이어라 `overlay`. 목록 항목에 면을 깔지 않으므로 대비가 유지된다.
        <div
          className="absolute top-full right-0 z-30 mt-2 w-80 rounded-xl border border-line bg-overlay p-3 shadow-lg"
          role="dialog"
          aria-label="외부 서비스 상태"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-ink">외부 서비스 상태</h3>
            <Button
              variant="ghost"
              onClick={load}
              disabled={loading}
              aria-label="외부 서비스 상태 다시 확인"
              className="w-8 px-0"
              title="다시 확인"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} aria-hidden="true" />
            </Button>
          </div>
          {loading && services.length === 0 ? (
            <p className="px-1 py-2 text-[11px] text-ink-mid" role="status" aria-live="polite">
              서비스 점검 중…
            </p>
          ) : services.length === 0 ? (
            // 점검을 한 번도 안 한 상태. `EmptyState`를 쓰지 않는다 — 점선 테두리 카드가
            // 320px 팝오버 안에서 패널 테두리와 이중으로 겹쳐 보인다.
            <p className="flex items-center gap-1.5 px-1 py-2 text-[11px] text-ink-mid">
              <Activity className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              위 새로고침 버튼으로 점검을 시작하세요.
            </p>
          ) : (
            <ul className="space-y-1.5">
              {services.map((s) => (
                <li key={s.id} className="flex items-start gap-2">
                  <span
                    className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", STATUS_DOTS[s.status])}
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-ink">
                        {s.label}
                        {/* 상태를 글로도 준다 — 여기서는 항목별 상태가 핵심 정보라
                            점 색만으로 두면 색을 못 보는 사용자가 아무것도 얻지 못한다. */}
                        <span className="sr-only"> — {STATUS_LABELS[s.status]}</span>
                      </span>
                      {s.latencyMs !== undefined && (
                        <span className="tabular shrink-0 font-mono text-[10px] text-ink-mid">
                          {s.latencyMs}ms
                        </span>
                      )}
                    </div>
                    <p
                      className={cn(
                        "text-[11px] leading-snug",
                        // 장애·경고 사유는 조치의 근거라 톤을 올린다. 정상·미설정 설명은
                        // 배경 정보이므로 `ink-mid`로 물러난다.
                        s.status === "down"
                          ? "text-fail-fg"
                          : s.status === "warn"
                            ? "text-warn-fg"
                            : "text-ink-mid"
                      )}
                    >
                      {s.detail}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {fetchedAt && (
            <p className="mt-2 border-t border-line pt-2 text-[10px] text-ink-mid">
              마지막 확인: <span className="tabular font-mono">{new Date(fetchedAt).toLocaleTimeString()}</span>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
