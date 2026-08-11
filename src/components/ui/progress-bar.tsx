import { cn } from "@/lib/utils";

// 목표 대비 진행 바(불릿 차트). 오늘 발행 3/5, 이웃 신청 42/50 같은 값에 쓴다.
//
// **게이지 대신 불릿을 쓰는 이유**: 여러 KPI를 세로로 쌓아 한눈에 비교해야 하고,
// 반원 게이지는 같은 폭에서 정보 밀도가 훨씬 낮다(MASTER.md 밀도 9/10).
//
// 접근성:
//   · 수치를 **항상 텍스트로 병기**한다 — 막대 길이만으로 값을 읽히지 않는다.
//   · `role="progressbar"` + `aria-valuenow/min/max`로 스크린리더에 값을 준다.
//   · 막대는 색이 아니라 **채워진 길이**가 정보를 나르므로 색각과 무관하게 읽힌다.
type ProgressTone = "accent" | "ok" | "warn" | "fail" | "info";

const fills: Record<ProgressTone, string> = {
  accent: "bg-accent",
  ok: "bg-ok",
  warn: "bg-warn",
  fail: "bg-fail",
  info: "bg-info",
};

export function ProgressBar({
  label,
  value,
  target,
  tone = "accent",
  /** 값 뒤 단위(`건`). 라벨에 넣으면 "오늘 발행 건 3/5"처럼 어순이 깨진다. */
  unit,
  /** 목표를 넘겼을 때의 톤. 상한이 있는 값(이웃 신청)은 초과가 경고다. */
  overflowTone,
  className,
}: {
  label: string;
  value: number;
  target: number;
  tone?: ProgressTone;
  unit?: string;
  overflowTone?: ProgressTone;
  className?: string;
}) {
  // 목표가 0이면 나눗셈이 Infinity가 된다. "상한 0 = 기능 끔"이 실제 설정 값이므로
  // (`neighbor_request_daily_cap: 0`) 크래시가 아니라 빈 막대로 그린다.
  const ratio = target <= 0 ? 0 : Math.min(1, value / target);
  const over = target > 0 && value > target;
  const fill = over && overflowTone ? fills[overflowTone] : fills[tone];

  return (
    <div className={cn("min-w-0", className)}>
      <div className="mb-1.5 flex items-baseline justify-between gap-2 text-xs">
        <span className="truncate font-semibold text-ink-mid">{label}</span>
        <span className="tabular shrink-0 font-mono font-semibold text-ink">
          {value}
          <span className="text-ink-mid">
            /{target}
            {unit}
          </span>
        </span>
      </div>
      <div
        // 트랙은 `line-soft`. **두 방향을 동시에 만족시켜야 하는 자리다** — 트랙이 흰
        // 카드에서 보여야 하고(빈 막대가 안 보이면 목표 길이를 알 수 없다), 동시에 칠이
        // 트랙 위에서 3:1을 넘겨야 한다(칠의 끝이 진척도를 나른다). 실측:
        //   `raised`  → 트랙 가시성 1.10 (흰 카드에서 사실상 안 보임)
        //   `line`    → 칠 대비 info 2.76 ✗
        //   `line-soft` → 트랙 1.23 · 칠 최저 info 3.32 ✓  ← 유일하게 둘 다 통과
        className="h-1.5 overflow-hidden rounded-full bg-line-soft"
        role="progressbar"
        aria-label={label}
        aria-valuenow={value}
        aria-valuemin={0}
        aria-valuemax={target}
        // 스크린리더가 "43%"만 읽으면 "무엇의 43%"인지 알 수 없다.
        aria-valuetext={`${value} / ${target}${unit ?? ""}`}
      >
        {/* `transition-all`이 아니라 `transition-[width]`다 — `all`은 색·그림자까지 전환
            대상으로 잡아 매 프레임 비용을 낸다. 폭 전환은 리플로를 일으키지만 이 막대는
            형제 레이아웃에 영향을 주지 않는 고정 높이 컨테이너 안이라 안전하다. */}
        <div
          className={cn("h-full rounded-full transition-[width] duration-300 ease-out-expo", fill)}
          style={{ width: `${ratio * 100}%` }}
        />
      </div>
    </div>
  );
}
