import * as React from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Sparkline } from "./sparkline";

// KPI 타일. 대시보드 최상단에 4~5개가 한 줄로 놓인다.
//
// 톤이 색만 바꾸는 게 아니라 **의미를 정한다**: `up`/`down`은 시장 방향(한국 관례 —
// 상승 빨강·하락 파랑)이고 `ok`/`warn`/`fail`은 시스템 상태다. 같은 빨강이 두 뜻을
// 가지므로 시장 톤을 쓸 때는 `delta`에 `▲`/`▼`를 반드시 붙인다 — 아래 `deltaPrefix`가
// 그걸 강제한다(색에만 의존하지 않게 하는 접근성 요구사항이기도 하다).
export type StatTone = "neutral" | "ok" | "warn" | "fail" | "info" | "up" | "down";

const valueTones: Record<StatTone, string> = {
  neutral: "text-ink",
  ok: "text-ok-fg",
  warn: "text-warn-fg",
  fail: "text-fail-fg",
  info: "text-info-fg",
  up: "text-market-up",
  down: "text-market-down",
};

const iconTones: Record<StatTone, string> = {
  neutral: "bg-raised text-ink-mid",
  ok: "bg-ok/15 text-ok-fg",
  warn: "bg-warn/15 text-warn-fg",
  fail: "bg-fail/15 text-fail-fg",
  info: "bg-info/15 text-info-fg",
  up: "bg-market-up/15 text-market-up",
  down: "bg-market-down/15 text-market-down",
};

const sparklineTones: Record<StatTone, "info" | "ok" | "warn" | "up" | "down" | "neutral"> = {
  neutral: "neutral",
  ok: "ok",
  warn: "warn",
  // 스파크라인엔 fail 톤이 없다 — 실패 수치의 추이선은 warn과 같은 주의 신호로 읽으면 된다.
  fail: "warn",
  info: "info",
  up: "up",
  down: "down",
};

// 시장 방향 톤은 화살표를 강제한다. `up`/`down`인데 `delta`가 이미 화살표로 시작하면
// 그대로 두고(호출부가 직접 넣은 경우), 없으면 붙인다.
function withArrow(tone: StatTone, delta: string): string {
  if (tone !== "up" && tone !== "down") return delta;
  if (delta.startsWith("▲") || delta.startsWith("▼")) return delta;
  return `${tone === "up" ? "▲" : "▼"} ${delta}`;
}

export function StatTile({
  label,
  value,
  unit,
  delta,
  description,
  tone = "neutral",
  icon: Icon,
  trend,
  className,
}: {
  label: string;
  value: number | string;
  /** 값 뒤에 붙는 작은 단위(`건`·`%`). 값과 함께 굵게 쓰면 숫자가 안 읽힌다. */
  unit?: string;
  /** 증감 표시. 시장 톤(`up`/`down`)이면 화살표가 자동으로 붙는다. */
  delta?: string;
  description?: string;
  tone?: StatTone;
  icon?: LucideIcon;
  /** 스파크라인용 시계열. 2개 미만이면 자리만 잡는 점선이 그려진다. */
  trend?: number[];
  className?: string;
}) {
  return (
    <div
      className={cn(
        "rounded-2xl border border-line bg-surface p-4 shadow-sm",
        className
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {/* 라벨은 `ink-mid`(surface 7.58 · raised 6.92). `ink-dim`은 플레이스홀더 전용으로
              남겨둔다 — 대비는 통과하지만(surface 5.51) 위계가 겹친다(card.tsx 주석). */}
          <div className="truncate text-xs font-semibold text-ink-mid">{label}</div>
          <div className="mt-1.5 flex items-baseline gap-1">
            <span className={cn("tabular font-mono text-2xl font-black tracking-tight", valueTones[tone])}>
              {value}
            </span>
            {unit && <span className="text-xs font-medium text-ink-mid">{unit}</span>}
          </div>
        </div>
        {Icon && (
          <div className={cn("shrink-0 rounded-lg p-2", iconTones[tone])}>
            <Icon className="h-4 w-4" aria-hidden="true" />
          </div>
        )}
      </div>

      {(delta || trend) && (
        <div className="mt-2 flex items-center justify-between gap-2">
          {delta ? (
            <span className={cn("tabular text-xs font-semibold", valueTones[tone])}>
              {withArrow(tone, delta)}
            </span>
          ) : (
            <span />
          )}
          {trend && <Sparkline values={trend} tone={sparklineTones[tone]} />}
        </div>
      )}

      {description && (
        <div className="mt-2 text-[11px] leading-relaxed text-ink-mid">{description}</div>
      )}
    </div>
  );
}
