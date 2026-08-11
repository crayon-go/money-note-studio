"use client";

import * as React from "react";
import { useEffect, useId, useRef } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

// 모달. 확인이 필요한 동작(발행 취소·이력 삭제·상한 초과 실행)에 쓴다.
//
// **네이티브 `<dialog>`를 쓴다.** 직접 만들면 포커스 트랩·Esc 닫기·배경 스크롤 잠금·
// 인접 콘텐츠 `inert` 처리를 전부 손으로 구현해야 하고, 그중 하나라도 빠지면 키보드
// 사용자가 모달 밖으로 탈출해 뒤쪽 버튼을 누를 수 있다. `showModal()`은 그걸 브라우저가
// 해준다(Baseline 2022부터 전 브라우저 지원).
//
// MASTER.md의 `.modal { background: white }`는 값으로는 맞지만 **하드코딩된 hex라 쓰지
// 않는다** — `bg-surface`로 받아야 팔레트를 다시 흔들 때 여기가 따라온다(다크였을 때
// 이 파일이 그 규칙을 어겼다면 흰 모달이 남아 있었을 것이다).

export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  className,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children?: React.ReactNode;
  /** 확인·취소 버튼 자리. 호출부가 `Button`을 직접 넣는다. */
  footer?: React.ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // 제목 id를 고정 문자열로 두면 모달 두 개가 동시에 마운트될 때 중복 id가 되고
  // `aria-labelledby`가 엉뚱한 제목을 가리킨다.
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      // Esc는 브라우저가 처리하지만 **`onClose`를 우리 상태와 동기화해야 한다** —
      // 안 하면 Esc로 닫은 뒤에도 `open`이 true로 남아 다시 열리지 않는다.
      onClose={onClose}
      // 배경(::backdrop) 클릭으로 닫기. `<dialog>` 자신이 배경까지 포함하는 요소라
      // 이벤트 타깃이 dialog 본인일 때만 배경 클릭이다(내용은 자식 div가 받는다).
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      className={cn(
        // `<dialog>`의 기본 스타일(흰 배경·검정 테두리·자동 마진)을 전부 덮는다.
        "m-auto w-[min(32rem,calc(100vw-2rem))] rounded-2xl border border-line bg-surface p-0 text-ink shadow-lg backdrop:bg-black/70 backdrop:backdrop-blur-sm",
        className
      )}
      aria-labelledby={titleId}
    >
      <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
        <div className="min-w-0">
          <h2 id={titleId} className="text-base font-black tracking-tight text-ink">
            {title}
          </h2>
          {description && (
            <p className="mt-1 text-sm leading-relaxed text-ink-mid">{description}</p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          // 아이콘만 있는 버튼에는 반드시 접근 가능한 이름을 준다(AGENTS.md 안티패턴).
          aria-label="닫기"
          // 32×32px — WCAG 2.5.8(24×24)을 넘긴다.
          className="shrink-0 cursor-pointer rounded-md p-1.5 text-ink-mid transition-colors duration-150 hover:bg-raised hover:text-ink"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      {children && <div className="px-5 py-4 text-sm leading-relaxed text-ink-mid">{children}</div>}

      {footer && (
        <div className="flex justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>
      )}
    </dialog>
  );
}
