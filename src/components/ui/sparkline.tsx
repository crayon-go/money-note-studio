import { cn } from "@/lib/utils";

// 스파크라인 — **Recharts를 쓰지 않고 직접 SVG를 그린다.**
//
// 이건 취향이 아니라 비용 문제다. 스파크라인은 KPI 타일마다 하나씩 들어가 한 화면에
// 6~10개가 동시에 뜨는데, Recharts는 차트 하나마다 ResponsiveContainer의 ResizeObserver와
// 여러 겹의 컨텍스트를 만든다. 축·툴팁·범례가 전부 필요 없는 그림에 그 오버헤드를 낼
// 이유가 없다. 반대로 발행 추이·카테고리 분포처럼 축과 툴팁이 필요한 차트는 Recharts를 쓴다.

type SparklineTone = "info" | "ok" | "warn" | "up" | "down" | "neutral";

const strokes: Record<SparklineTone, string> = {
  info: "var(--color-info)",
  ok: "var(--color-ok)",
  warn: "var(--color-warn)",
  up: "var(--color-market-up)",
  down: "var(--color-market-down)",
  neutral: "var(--color-ink-dim)",
};

export function Sparkline({
  values,
  tone = "info",
  width = 96,
  height = 24,
  className,
}: {
  values: number[];
  tone?: SparklineTone;
  width?: number;
  height?: number;
  className?: string;
}) {
  // 점이 1개면 선이 안 그려지고, 0개면 그릴 것이 없다. 이때 빈 SVG를 남기면 타일 높이가
  // 달라져 그리드가 어긋나므로 **자리를 차지하는 점선**을 대신 그린다(레이아웃 안정성).
  if (values.length < 2) {
    return (
      <svg
        width={width}
        height={height}
        className={cn("overflow-visible", className)}
        aria-hidden="true"
        focusable="false"
      >
        <line
          x1={0}
          y1={height / 2}
          x2={width}
          y2={height / 2}
          stroke="var(--color-line)"
          strokeWidth={1}
          strokeDasharray="2 3"
        />
      </svg>
    );
  }

  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min;
  // 상하 1px 여백. 없으면 최고점·최저점의 선이 절반만 보인다(stroke가 경계에 걸린다).
  const pad = 1;
  const usable = height - pad * 2;
  const stepX = width / (values.length - 1);

  // 값이 전부 같으면 span이 0이라 나눗셈이 NaN이 된다 → 가운데 수평선으로 그린다.
  // 이 경우가 실제로 자주 나온다(발행 0건이 며칠 이어지는 구간).
  const yOf = (value: number) => pad + (1 - (span === 0 ? 0.5 : (value - min) / span)) * usable;
  const points = values.map((value, index) => `${(index * stepX).toFixed(2)},${yOf(value).toFixed(2)}`);

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={cn("overflow-visible", className)}
      // **`aria-hidden`이 맞다.** 스파크라인은 항상 옆에 숫자(현재값·증감)를 텍스트로
      // 병기해서 쓴다(StatTile). 같은 정보를 두 번 읽히면 스크린리더 사용자에게 소음이 된다.
      // 숫자 없이 이 컴포넌트만 단독으로 놓으면 그 자리에서 대체 텍스트를 붙여야 한다.
      aria-hidden="true"
      focusable="false"
    >
      <polyline
        points={points.join(" ")}
        fill="none"
        stroke={strokes[tone]}
        strokeWidth={1.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {/* 마지막 점만 찍어 "지금 여기" 를 표시한다. 전체 점을 찍으면 24px 높이에서 뭉갠다. */}
      <circle
        cx={(values.length - 1) * stepX}
        cy={yOf(values[values.length - 1])}
        r={2}
        fill={strokes[tone]}
      />
    </svg>
  );
}
