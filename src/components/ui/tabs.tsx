"use client";

import type * as React from "react";
import { useId, useRef } from "react";
import { cn } from "@/lib/utils";

// 탭. 이웃 자동화 화면(신청·하트·댓글·이력)과 지표 화면에서 쓴다.
//
// **키보드 조작을 직접 구현한다.** WAI-ARIA 탭 패턴은 방향키로 탭 사이를 이동하고
// Home/End로 양 끝으로 간다. `<button>`을 나열만 하면 Tab 키로 탭 하나하나를 지나야
// 패널에 도달하는데, 탭이 6개면 패널까지 6번을 눌러야 한다. `tabIndex`를 활성 탭에만
// 0으로 주고(나머지 -1) 방향키로 이동하는 게 표준 동작이다.

export interface TabItem {
  id: string;
  label: string;
  /** 배지 숫자(대기 3건 등). 없으면 표시하지 않는다. */
  count?: number;
}

export function Tabs({
  items,
  active,
  onChange,
  baseId,
  className,
  /** 탭 목록의 용도. 화면에 제목이 따로 있으면 그 문구를 그대로 준다. */
  label,
}: {
  items: TabItem[];
  active: string;
  onChange: (id: string) => void;
  /**
   * `useTabsId()`로 만든 값. **필수다** — `Tabs`가 내부에서 `useId()`를 부르면 짝이 되는
   * `TabPanel`이 같은 값을 알 수 없어 `aria-controls`가 없는 id를 가리킨다.
   */
  baseId: string;
  className?: string;
  label: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  function move(delta: number) {
    const index = items.findIndex((item) => item.id === active);
    if (index < 0) return;
    // 양 끝에서 순환한다(ARIA 권고). 끝에서 멈추면 "더 눌러도 안 움직인다"로 읽힌다.
    const next = items[(index + delta + items.length) % items.length];
    onChange(next.id);
    // 포커스를 옮겨야 방향키 연속 이동이 이어진다 — 값만 바꾸면 포커스가 이전 탭에 남는다.
    listRef.current?.querySelector<HTMLButtonElement>(`#${cssId(baseId, next.id)}`)?.focus();
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={label}
      className={cn("flex gap-1 overflow-x-auto border-b border-line", className)}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          move(1);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          move(-1);
        } else if (e.key === "Home") {
          e.preventDefault();
          onChange(items[0].id);
        } else if (e.key === "End") {
          e.preventDefault();
          onChange(items[items.length - 1].id);
        }
      }}
    >
      {items.map((item) => {
        const isActive = item.id === active;
        return (
          <button
            key={item.id}
            id={cssId(baseId, item.id)}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-controls={panelId(baseId, item.id)}
            // 비활성 탭은 -1. 이래야 Tab 키가 탭 목록을 한 번에 지나 패널로 간다.
            tabIndex={isActive ? 0 : -1}
            onClick={() => onChange(item.id)}
            className={cn(
              // 높이 36px — WCAG 2.5.8(24×24)을 넘긴다.
              "-mb-px inline-flex h-9 cursor-pointer items-center gap-1.5 border-b-2 px-3 text-sm whitespace-nowrap transition-colors duration-200 ease-out-expo",
              isActive
                ? // 활성 표시를 **밑줄 + 글자 굵기 + 색** 셋으로 준다. 색만으로 구분하면
                  // 색각 이상 사용자에게 어느 탭이 열려 있는지 전달되지 않는다.
                  "border-accent font-bold text-ink"
                : "border-transparent font-medium text-ink-mid hover:border-line-strong hover:text-ink"
            )}
          >
            {item.label}
            {item.count !== undefined && (
              <span
                className={cn(
                  "tabular rounded-full px-1.5 py-0.5 font-mono text-[10px] font-bold",
                  isActive ? "bg-accent/20 text-ok-fg" : "bg-raised text-ink-mid"
                )}
              >
                {item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** 탭 하나에 대응하는 패널. `Tabs`와 같은 `label`을 쓰지 않고 id로 연결한다. */
export function TabPanel({
  id,
  active,
  baseId,
  children,
  className,
}: {
  id: string;
  active: string;
  /** `useTabsId()`가 준 값. `Tabs`가 만든 id와 짝이 맞아야 `aria-controls`가 유효하다. */
  baseId: string;
  children: React.ReactNode;
  className?: string;
}) {
  if (id !== active) return null;
  return (
    <div
      id={panelId(baseId, id)}
      role="tabpanel"
      aria-labelledby={cssId(baseId, id)}
      // 패널 자체가 포커스를 받아야 탭에서 Tab 키로 내용에 들어올 수 있다(ARIA 권고).
      tabIndex={0}
      className={className}
    >
      {children}
    </div>
  );
}

/**
 * `Tabs`와 `TabPanel`이 같은 id 접두를 공유하도록 호출부에서 한 번 만든다.
 *
 * `Tabs`가 내부에서 `useId()`를 부르면 패널은 그 값을 알 수 없어 `aria-controls`가
 * 존재하지 않는 id를 가리킨다 — 스크린리더에서 탭과 패널의 연결이 끊긴다.
 */
export function useTabsId(): string {
  return useId();
}

// `useId()`는 `:r0:`처럼 콜론이 든 값을 준다. 콜론은 CSS 선택자에서 의사클래스로 해석되므로
// `querySelector`에 그대로 넣으면 던진다. id 속성값으로는 유효하니 선택자용으로만 치환한다.
function cssId(baseId: string, id: string): string {
  return `tab-${baseId.replace(/:/g, "")}-${id}`;
}

function panelId(baseId: string, id: string): string {
  return `panel-${baseId.replace(/:/g, "")}-${id}`;
}
