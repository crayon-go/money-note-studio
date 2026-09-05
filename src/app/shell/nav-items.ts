import {
  Gauge,
  Lightbulb,
  CalendarClock,
  Users,
  BarChart3,
  ShieldAlert,
  Settings,
  type LucideIcon,
} from "lucide-react";

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /**
   * 이 항목이 활성인지 판정하는 방식.
   *   `exact`  — 경로가 정확히 같을 때만 (루트 `/`는 이걸 써야 한다)
   *   `prefix` — 하위 경로까지 포함 (`/neighbors/xxx`도 이웃 자동화로 본다)
   */
  match: "exact" | "prefix";
}

// 사이드바 항목. **아이콘은 lucide-react만 쓴다**(AGENTS.md — 이모지를 아이콘으로 쓰지 않는다).
//
// 대시보드·주제·발행 큐가 지금은 모두 `/`인데 항목을 나눠 둔 이유: 이 세 개가 한 화면에
// 섹션으로 붙어 있어 **해시 앵커로 이동**한다. Phase 4-6에서 라우트로 쪼갤 때
// `href`만 바꾸면 되고, 그 전에도 긴 대시보드 안에서 길찾기가 된다.
//
// ⚠️ 해시가 붙은 항목은 `match: "exact"`로 둬야 한다. `prefix`면 `/`가 모든 경로의
// 접두라서 이웃·설정 화면에서도 전부 활성으로 칠해진다.
export const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", label: "대시보드", icon: Gauge, match: "exact" },
  { href: "/#topics", label: "주제·초안", icon: Lightbulb, match: "exact" },
  { href: "/#queue", label: "발행 큐", icon: CalendarClock, match: "exact" },
  { href: "/neighbors", label: "이웃 자동화", icon: Users, match: "prefix" },
  { href: "/#metrics", label: "지표", icon: BarChart3, match: "exact" },
  { href: "/account", label: "계정 보호", icon: ShieldAlert, match: "prefix" },
  { href: "/settings", label: "설정", icon: Settings, match: "prefix" },
] as const;

/**
 * 현재 경로에서 활성 항목의 `href`를 고른다.
 *
 * 해시(`/#topics`)는 서버 렌더 시점에 알 수 없고(`usePathname()`이 해시를 주지 않는다)
 * 스크롤에 따라 바뀌어야 맞는 값이라, **경로만으로 판정한다** — 해시 항목들은 경로가
 * `/`일 때 "대시보드" 하나만 활성으로 표시된다. 스크롤 연동 하이라이트는 넣지 않았다:
 * IntersectionObserver로 섹션을 추적해야 하고, 사이드바 강조가 스크롤마다 움직이면
 * 밀도 높은 화면에서 오히려 시선을 뺏는다.
 */
export function activeNavHref(pathname: string): string {
  // 긴 경로부터 본다 — `/settings`가 `/`보다 먼저 매칭돼야 한다.
  const prefixMatch = NAV_ITEMS.filter((item) => item.match === "prefix")
    .sort((a, b) => b.href.length - a.href.length)
    .find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`));
  if (prefixMatch) return prefixMatch.href;
  return pathname === "/" ? "/" : "";
}
