import * as React from "react";
import { cn } from "@/lib/utils";

// 카드는 캔버스(#E7ECF3)보다 **한 단 밝은** `surface`(#FFFFFF)다. 페이지 배경과 같은
// 값으로 두면 카드 경계가 테두리 1px에만 의존해 밀도 9/10에서 화면이 뭉갠다.
//
// 라이트에서는 이 방향이 강제된다 — 흰색 위로 더 올릴 여지가 없으니 카드를 밝게 하려면
// **캔버스를 회색으로 내리는 수밖에 없다.** 그래서 canvas가 순백이 아니다(globals.css
// 표면 주석). 다크에서는 캔버스가 가장 어둡고 카드를 올려 붙였는데, 값은 반대지만
// "카드가 배경보다 밝다"는 관계는 그대로다.
export function Card({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("rounded-2xl border border-line bg-surface shadow-sm", className)}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("flex items-start justify-between gap-3 p-5", className)} {...props} />;
}

export function CardTitle({ className, ...props }: React.ComponentProps<"h2">) {
  return <h2 className={cn("text-lg font-black tracking-tight text-ink", className)} {...props} />;
}

export function CardDescription({ className, ...props }: React.ComponentProps<"p">) {
  // `ink-dim`이 아니라 `ink-mid`다. **라이트로 오면서 대비 근거가 사라졌다** —
  // `ink-dim`(#5A6A80)은 surface에서 5.51:1로 본문 기준을 넘긴다(다크의 #64748B는
  // canvas에서 4.24:1로 미달이었다). 그래도 `ink-mid`를 유지하는 이유는 위계다:
  // `ink-dim`은 **플레이스홀더 전용 토큰**으로 남겨둔다(`placeholder:text-ink-dim`이
  // 유일한 사용처). 설명문에 같은 톤을 쓰면 "아직 입력되지 않은 값"과 구분이 사라진다.
  return <p className={cn("mt-1 text-sm leading-relaxed text-ink-mid", className)} {...props} />;
}

export function CardContent({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("px-5 pb-5", className)} {...props} />;
}
