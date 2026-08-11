import * as React from "react";
import { cn } from "@/lib/utils";

type ButtonVariant = "default" | "outline" | "secondary" | "ghost" | "success" | "danger";
type ButtonSize = "sm" | "md";

export interface ButtonProps extends React.ComponentProps<"button"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

// 변형을 표면 계층(raised/line-soft)과 `-fg` 텍스트 토큰으로 짠다. MASTER.md의
// `.btn-secondary`(`color: #0F172A; border: 2px solid #0F172A`)를 그대로 쓰지 않는 이유는
// 색이 아니라 **구조**다 — 2px 검정 테두리는 밀도 9/10 대시보드에서 버튼 하나하나가
// 카드처럼 무거워진다. 여기서는 면(raised)으로 위계를 만들고 테두리는 `outline` 변형에만
// 남긴다.
const variants: Record<ButtonVariant, string> = {
  // 주 버튼만 accent를 칠한다. `#FFF on #15803D`는 5.02:1로 작은 글씨 기준까지 통과하지만
  // `font-semibold`는 유지한다 — 대비가 아니라 "이게 주 동작"이라는 시각 무게를 위한
  // 것이고, 호출부가 얇은 글씨로 덮으면 위계가 무너진다.
  default: "bg-accent text-on-accent font-semibold hover:bg-accent-hover",
  outline: "border border-line-strong bg-transparent text-ink hover:bg-raised",
  // 호버가 **더 어두워지는 방향**이다(raised #F1F5F9 → line-soft #E2E8F0, 1.13:1).
  // 라이트에서 `overlay`로 올리면 흰색이 되어 "면이 사라지는" 호버가 된다 — 다크에서는
  // overlay가 raised보다 밝아서 그게 맞았지만 방향이 반대라 그대로 쓸 수 없다.
  secondary: "bg-raised text-ink hover:bg-line-soft",
  // 면도 테두리도 없는 부수 동작(닫기·해제·복사). 평상시엔 `ink-mid`로 물러나 있다가
  // 호버에서 `ink`로 올라온다 — **테두리가 없으므로 아이콘만 두면 `aria-label`이 필수다**
  // (아이콘 전용 버튼에 접근 이름이 없으면 스크린리더에 "버튼"으로만 읽힌다).
  ghost: "bg-transparent text-ink-mid hover:bg-raised hover:text-ink",
  success: "border border-ok/40 bg-ok/15 text-ok-fg hover:bg-ok/25",
  // 파괴적 동작용. 텍스트는 `-fg`(#991B1B)를 쓴다 — 원색 #DC2626은 자기 알파 칠(`bg-fail/15`)
  // 위에서 대비를 거의 잃는다(같은 색이므로).
  danger: "border border-fail/40 bg-fail/15 text-fail-fg hover:bg-fail/25",
};

// 높이 32px(sm)은 WCAG 2.5.8(AA, 최소 24×24 CSS px)을 넘긴다. 2.5.5(AAA)의 44×44는
// 못 채우는데, 이건 **마우스·키보드로 쓰는 밀도 9/10 데스크톱 대시보드**라 의도한
// 선택이다. 터치로 쓰는 화면을 추가하면 그때 `md`(40px) 이상을 기본으로 올릴 것.
const sizes: Record<ButtonSize, string> = {
  sm: "h-8 rounded-md px-2.5 text-xs",
  md: "h-10 rounded-lg px-3 text-sm",
};

/**
 * 버튼 클래스만 만든다. **`<Link>`를 버튼처럼 보이게 할 때 쓴다.**
 *
 * `asChild`(Slot 패턴)를 넣지 않은 이유: 이 프로젝트에서 버튼 모양의 비버튼은 전부
 * `next/link`이고, Slot은 자식의 props를 병합하려고 `cloneElement`와 타입 곡예를 요구한다.
 * 클래스를 함수로 노출하면 `<Link className={buttonClass()}>` 한 줄로 끝나고, 무엇보다
 * **링크가 링크로 남는다**(Cmd+클릭·새 탭·미리 가져오기가 그대로 동작한다).
 */
export function buttonClass(
  variant: ButtonVariant = "default",
  size: ButtonSize = "sm",
  className?: string
): string {
  return cn(
    // `cursor-pointer`는 AGENTS.md 요구사항이다(Tailwind v4는 버튼에 기본으로 안 준다).
    // 전환 200ms는 150–300ms 범위 안. `transition-colors`로 좁혀 **레이아웃 속성이
    // 애니메이션되지 않게** 한다(width/height 전환은 매 프레임 리플로를 일으킨다).
    "inline-flex cursor-pointer items-center justify-center gap-1.5 font-medium transition-colors duration-200 ease-out-expo disabled:cursor-not-allowed disabled:opacity-50",
    variants[variant],
    sizes[size],
    className
  );
}

export function Button({ className, variant = "default", size = "sm", ...props }: ButtonProps) {
  return <button className={buttonClass(variant, size, className)} {...props} />;
}
