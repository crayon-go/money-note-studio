import type * as React from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

// 빈 상태. **"데이터 없음"만 쓰지 않고 다음 행동을 준다** — 이 대시보드에서 빈 화면은
// 대부분 오류가 아니라 순서 문제다(트렌드를 먼저 갱신해야 주제가 나오고, 글이 쌓여야
// 유입 검색어가 생긴다). 이유와 다음 단계를 적어야 사용자가 멈추지 않는다.
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
}: {
  icon?: LucideIcon;
  title: string;
  /** 왜 비었는지 + 무엇을 하면 채워지는지. */
  description?: string;
  /** 다음 행동 버튼. */
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        // 점선 테두리로 "여기에 들어올 것이 있다"는 자리 표시를 만든다.
        "flex flex-col items-center justify-center rounded-xl border border-dashed border-line px-4 py-8 text-center",
        className
      )}
    >
      {Icon && (
        <div className="mb-3 rounded-full bg-raised p-2.5 text-ink-mid">
          <Icon className="h-5 w-5" aria-hidden="true" />
        </div>
      )}
      {/* 18px 이상이라 `ink-mid`도 큰 글씨 기준(3:1)을 넘지만, 제목은 읽혀야 하는 정보라
          `ink`를 쓴다. 설명은 본문이므로 `ink-mid`(surface 7.58 · canvas 6.38로 통과). */}
      <div className="text-sm font-bold text-ink">{title}</div>
      {description && (
        <p className="mt-1.5 max-w-md text-xs leading-relaxed text-ink-mid">{description}</p>
      )}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}
