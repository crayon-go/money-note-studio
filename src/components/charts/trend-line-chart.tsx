"use client";

import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

// 시계열 라인 차트. 발행 추이·유입 추이에 쓴다.
//
// **`"use client"`가 필수다.** recharts는 ResizeObserver로 컨테이너 크기를 재고 SVG를
// 브라우저에서 계산하므로 서버 컴포넌트에서 렌더할 수 없다. 이 파일을 클라이언트로 두면
// 호출부(서버 컴포넌트)는 그냥 import해서 쓸 수 있다.
//
// 차트 규칙(MASTER.md · AGENTS.md):
//   · 데이터 4개 미만이면 차트 대신 StatTile을 쓴다 — 점 3개를 잇는 선은 추세가 아니다.
//   · 시리즈는 **색 + 선 스타일**로 구분한다. 색만으로 구분하면 색각 이상 사용자에게
//     두 선이 같은 선이 된다.
//   · 수치는 툴팁에만 두지 않는다 — 호출부가 현재값을 StatTile로 병기한다.

export interface TrendSeries {
  key: string;
  label: string;
  /** 시리즈 색. `var(--color-chart-N)`을 쓴다. */
  color: string;
  /** 두 번째 이후 시리즈는 파선으로 구분한다. `"4 3"` 형태의 SVG dasharray. */
  dash?: string;
}

export function TrendLineChart({
  data,
  series,
  xKey,
  height = 200,
  /** Y축 단위 접미(`건`). 축 라벨 대신 눈금에 붙여 폭을 아낀다(밀도 9/10). */
  unit,
}: {
  data: Record<string, string | number>[];
  series: TrendSeries[];
  xKey: string;
  height?: number;
  unit?: string;
}) {
  return (
    <div style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -16 }}>
          {/* 격자는 가로선만. 세로선까지 그리면 밀도 높은 화면에서 배경이 시끄러워진다. */}
          <CartesianGrid stroke="var(--color-line-soft)" vertical={false} />
          <XAxis
            dataKey={xKey}
            tick={{ fill: "var(--color-ink-mid)", fontSize: 11 }}
            stroke="var(--color-line)"
            tickLine={false}
          />
          <YAxis
            tick={{ fill: "var(--color-ink-mid)", fontSize: 11 }}
            stroke="var(--color-line)"
            tickLine={false}
            width={44}
            tickFormatter={(v: number) => `${v}${unit ?? ""}`}
            // 발행 건수처럼 정수만 나오는 값에 0.5 눈금이 생기면 없는 상태를 그린다.
            allowDecimals={false}
          />
          <Tooltip
            contentStyle={{
              background: "var(--color-surface)",
              border: "1px solid var(--color-line)",
              borderRadius: 8,
              fontSize: 12,
            }}
            labelStyle={{ color: "var(--color-ink)", fontWeight: 700 }}
            itemStyle={{ color: "var(--color-ink-mid)" }}
            // recharts 3.x의 formatter 인자는 `ValueType | undefined`다(아래 category-bar-chart
            // 주석 참고). 좁은 타입으로 받으면 컴파일되지 않는다.
            formatter={(value, name) => [`${value ?? 0}${unit ?? ""}`, name]}
          />
          {series.map((s) => (
            <Line
              key={s.key}
              type="monotone"
              dataKey={s.key}
              name={s.label}
              stroke={s.color}
              strokeWidth={2}
              strokeDasharray={s.dash}
              dot={false}
              // `activeDot`은 남긴다 — 마우스를 올린 지점이 어디인지 툴팁만으로는 모른다.
              activeDot={{ r: 3, strokeWidth: 0 }}
              // **애니메이션을 끈다.** 실시간 폴링으로 데이터가 갱신되는 차트라, 갱신마다
              // 선이 다시 그려지면 값을 읽는 중에 화면이 계속 움직인다. `prefers-reduced-motion`
              // 대응도 겸한다(globals.css는 CSS 전환만 줄이고 SVG 재생성은 못 막는다).
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
