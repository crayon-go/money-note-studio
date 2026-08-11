import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// 난이도 라벨. **별 이모지를 쓰지 않는다** — AGENTS.md가 이모지를 아이콘 대용으로 쓰는
// 것을 금지한다. 스크린리더가 "흰색 중간 별 흰색 중간 별"로 읽고, 폰트마다 자형과 폭이
// 달라 카드가 격자로 놓일 때 정렬이 흔들린다. 글자로 두면 그 자체가 접근 이름이 된다.
export const DIFFICULTY_LABELS: Record<number, string> = {
  1: "입문",
  2: "중급",
  3: "심화",
};
