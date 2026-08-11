import * as React from "react";
import { cn } from "@/lib/utils";

// 톤 이름을 색이 아니라 **의미**로 둔다(`emerald`가 아니라 `ok`).
//
// 복제 원본은 `zinc`·`emerald`·`rose`처럼 색 이름을 썼는데, 한국 금융 관례에서 빨강이
// "실패"와 "상승" 두 뜻을 갖게 되자(globals.css 시장 색 주석) 색 이름이 호출부에서
// 거짓말을 하기 시작한다 — 상승 배지에 `tone="rose"`를 쓰면 다음 사람이 실패로 읽는다.
// 의미 이름이면 토큰 값이 바뀌어도 호출부가 그대로 맞다.
type BadgeTone = "neutral" | "ok" | "warn" | "fail" | "info" | "up" | "down";

// 텍스트에는 `-fg` 토큰만 쓴다. 배경은 `/15` 알파로 깔아 배지 면적을 만든다 —
// `-soft` 상수보다 어느 표면 위에서든 자연스럽다.
//
// **원색을 못 쓰는 이유가 라이트에서는 페이지 배경이 아니라 자기 알파 칠이다.** 흰
// surface 위라면 원색도 통과한다(fail 4.83 · ok 5.02 · warn 5.02). 그런데 배지 글자가
// 실제로 놓이는 면은 `bg-<x>/15`, 즉 **같은 색을 15% 섞은 면**이라 원색과 배경이 같은
// 방향이다: fail 3.81 · ok 4.09 · warn 4.08 · info 3.39로 전부 미달한다. `-fg`(900단)로
// 내리면 6.27~7.62가 나온다. 다크에서도 `-fg`를 썼지만 그때는 **더 밝은 쪽**이었고
// 이유는 "원색이 어두운 배경에서 안 보인다"였다 — 방향과 근거가 둘 다 반대다.
const tones: Record<BadgeTone, string> = {
  neutral: "bg-raised text-ink-mid",
  ok: "bg-ok/15 text-ok-fg",
  warn: "bg-warn/15 text-warn-fg",
  fail: "bg-fail/15 text-fail-fg",
  info: "bg-info/15 text-info-fg",
  // 시장 방향 배지는 색만으로 뜻을 전하지 않는다 — 호출부가 `▲`/`▼`를 문자로 넣는다.
  up: "bg-market-up/15 text-market-up",
  down: "bg-market-down/15 text-market-down",
};

export function Badge({
  className,
  tone = "neutral",
  ...props
}: React.ComponentProps<"span"> & { tone?: BadgeTone }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold",
        tones[tone],
        className
      )}
      {...props}
    />
  );
}
