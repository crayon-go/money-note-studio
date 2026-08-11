"use client";

import { usePathname } from "next/navigation";
import { Sidebar } from "./sidebar";
import { StatusBar } from "./status-bar";

// 셸을 씌우지 않는 경로.
//
// 초안 편집기는 **집중 화면**이다: 좌측에 마크다운 편집기, 우측에 프리뷰와 품질 패널이
// 나란히 놓여 1600px를 다 쓴다. 여기에 사이드바 224px를 더하면 편집 폭이 줄고, 편집기가
// 이미 자기 헤더(뒤로·저장·검토 완료)를 갖고 있어 상태 바와 두 줄이 된다.
//
// **접두 매칭이다.** `/edit/12`처럼 id가 붙으므로 완전 일치로는 못 잡는다.
const BARE_PREFIXES = ["/edit"] as const;

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const bare = BARE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));

  if (bare) return <>{children}</>;

  return (
    <div className="flex min-h-screen">
      <Sidebar />
      {/* `min-w-0`이 없으면 본문의 넓은 표·코드 블록이 flex 아이템을 밀어내 사이드바가
          찌그러진다(flex 기본 `min-width: auto`). */}
      <div className="flex min-w-0 flex-1 flex-col">
        <StatusBar />
        {/* 모바일 하단 탭 바(56px + safe-area)에 마지막 콘텐츠가 가리지 않게 여백을 준다. */}
        <main className="flex-1 pb-[calc(3.5rem+env(safe-area-inset-bottom))] lg:pb-0">
          {children}
        </main>
      </div>
    </div>
  );
}
