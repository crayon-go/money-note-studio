"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { BLOG_NAME } from "@/lib/brand";
import { cn } from "@/lib/utils";
import { NAV_ITEMS, activeNavHref } from "./nav-items";

/**
 * 좌측 사이드바. 1024px 미만에서는 화면 아래 가로 바로 바뀐다.
 *
 * 데스크톱/모바일 마크업을 **두 벌 쓴다.** 하나로 만들려면 `flex-col lg:flex-row`류로
 * 방향만 뒤집으면 될 것 같은데, 실제로는 세로 사이드바(라벨을 아이콘 옆에)와 하단 탭
 * (라벨을 아이콘 아래, 6개가 균등 분할)이 내부 배치까지 달라서 조건부 클래스가 오히려
 * 읽기 어려워진다. 항목 정의는 `NAV_ITEMS` 하나를 공유하므로 드리프트는 안 생긴다.
 */
export function Sidebar() {
  const pathname = usePathname();
  const active = activeNavHref(pathname);

  return (
    <>
      {/* 데스크톱: 좌측 고정 사이드바 */}
      <nav
        aria-label="주요 메뉴"
        className="hidden w-56 shrink-0 flex-col border-r border-line bg-surface lg:flex"
      >
        <div className="border-b border-line px-4 py-4">
          <Link href="/" className="block">
            <div className="text-sm font-black tracking-tight text-ink">{BLOG_NAME}</div>
            <div className="mt-0.5 text-[11px] text-ink-mid">발행 스튜디오</div>
          </Link>
        </div>
        <ul className="flex flex-1 flex-col gap-0.5 p-2">
          {NAV_ITEMS.map((item) => {
            const isActive = active === item.href;
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  // 활성 항목에 `aria-current="page"`를 준다 — 스크린리더가 색 강조를
                  // 읽지 못하므로 이게 없으면 현재 위치가 전달되지 않는다.
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors duration-200 ease-out-expo",
                    isActive
                      ? "bg-raised font-semibold text-ink"
                      : "text-ink-mid hover:bg-raised hover:text-ink"
                  )}
                >
                  <item.icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">{item.label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      {/* 모바일: 하단 탭 바.
          `pb-[env(safe-area-inset-bottom)]`은 iOS 홈 인디케이터 영역을 피하는 것이다 —
          없으면 마지막 항목이 제스처 바에 가려 눌리지 않는다. */}
      <nav
        aria-label="주요 메뉴"
        className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        <ul className="flex">
          {NAV_ITEMS.map((item) => {
            const isActive = active === item.href;
            return (
              <li key={item.href} className="flex-1">
                <Link
                  href={item.href}
                  aria-current={isActive ? "page" : undefined}
                  // 높이 56px — 터치 대상 44×44px 최소 기준을 넘긴다(AGENTS.md 접근성).
                  className={cn(
                    "flex h-14 flex-col items-center justify-center gap-1 text-[10px] transition-colors duration-200",
                    isActive ? "font-semibold text-ink" : "text-ink-mid"
                  )}
                >
                  <item.icon className="h-4 w-4" aria-hidden="true" />
                  <span className="truncate px-1">{item.label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </>
  );
}
