"use client";

import { Bar, BarChart, Cell, LabelList, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

// 가로 막대 차트. 카테고리 분포·유입 검색어 랭킹처럼 **항목 이름이 긴 값**에 쓴다.
//
// 세로 막대가 아니라 가로인 이유가 이 도메인에 있다: 항목 이름이 `금융·재테크::예적금·
// 파킹통장`처럼 길어서 세로 막대의 X축에 두면 45도로 기울거나 잘린다. 가로로 두면
// 이름이 왼쪽에 그대로 읽힌다.

export interface CategoryBarDatum {
  label: string;
  value: number;
  /** 항목별 색. 카테고리 색 체계를 그대로 쓸 때 지정한다. 없으면 기본 chart-1. */
  color?: string;
}

export function CategoryBarChart({
  data,
  unit,
  /** 막대 하나의 높이(px). 항목 수 × 이 값이 차트 높이가 된다. */
  barHeight = 26,
  labelWidth = 120,
}: {
  data: CategoryBarDatum[];
  unit?: string;
  barHeight?: number;
  labelWidth?: number;
}) {
  // 항목 수에 따라 높이를 계산한다. 고정 높이로 두면 항목이 12개일 때 막대가 실처럼 얇아지고
  // 3개일 때는 축 사이가 텅 빈다.
  const height = Math.max(barHeight * data.length + 24, 80);

  return (
    <div style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} layout="vertical" margin={{ top: 0, right: 40, bottom: 0, left: 0 }}>
          <XAxis type="number" hide allowDecimals={false} />
          <YAxis
            type="category"
            dataKey="label"
            width={labelWidth}
            tick={{ fill: "var(--color-ink-mid)", fontSize: 11 }}
            tickLine={false}
            axisLine={false}
          />
          <Tooltip
            // recharts 기본 hover 하이라이트는 반투명 회색(`rgba(204,204,204,0.4)`)이라
            // 라이트 카드 위에서 **막대 색까지 흐려 놓는다** — 값을 읽는 중에 대상이 바래는
            // 게 가장 나쁘다. `raised`(#F1F5F9)로 낮춰 커서 위치만 알리고 막대는 그대로 둔다.
            // (다크에서는 같은 자리에 밝은 사각형이 떠서 막대를 지우는 것처럼 보였다 —
            // 증상이 반대인데 처방은 같다.)
            cursor={{ fill: "var(--color-raised)" }}
            contentStyle={{
              background: "var(--color-surface)",
              border: "1px solid var(--color-line)",
              borderRadius: 8,
              fontSize: 12,
            }}
            labelStyle={{ color: "var(--color-ink)", fontWeight: 700 }}
            itemStyle={{ color: "var(--color-ink-mid)" }}
            // recharts 3.x의 formatter 인자는 `ValueType | undefined`다 — 좁은 시그니처를
            // 쓰면 타입이 맞지 않는다. 값이 없는 경우는 실제로 생기므로(빈 구간) 방어한다.
            formatter={(value) => [`${value ?? 0}${unit ?? ""}`, "값"]}
          />
          <Bar dataKey="value" radius={[0, 4, 4, 0]} isAnimationActive={false}>
            {data.map((d) => (
              <Cell key={d.label} fill={d.color ?? "var(--color-chart-1)"} />
            ))}
            {/* **값을 막대 끝에 텍스트로 박는다.** 툴팁만 두면 hover-only가 되어 터치
                기기와 키보드 사용자에게 수치가 아예 전달되지 않는다(MASTER.md 차트 규칙).
                그래서 오른쪽 margin을 40px 비워 뒀다. */}
            <LabelList
              dataKey="value"
              position="right"
              formatter={(value) => `${value ?? 0}${unit ?? ""}`}
              fill="var(--color-ink-mid)"
              fontSize={11}
            />
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
