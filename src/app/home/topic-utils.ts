import type { Section, Status, TopicRow } from "./types";
import { projectTopicWorkflow } from "@/lib/topic-workflow";

// 구버전 응답에는 현재 검사 결과가 없으므로 준비 완료로 추정하지 않는다.
export function workflowOf(topic: TopicRow) {
  return topic.workflow ?? projectTopicWorkflow({ status: topic.status, draftId: topic.draft_id,
    scheduleStatus: topic.schedule_status });
}

// `anchorId`는 사이드바 해시 링크(`nav-items.ts`)의 도착지다. 섹션 키를 그대로 쓰지 않는
// 이유는 내비 라벨("발행 큐")과 섹션 제목("예약 대기")이 다르고, 링크 주소는 내비를 따라야
// 하기 때문이다. **없는 id로 링크하면 크래시가 아니라 아무 일도 안 일어난다** — 실제로
// 재디자인 전까지 `/#queue`가 그 상태였다.
export const SECTIONS: { key: Section; title: string; defaultExpanded: boolean; anchorId?: string }[] = [
  { key: "candidates", title: "발행 후보", defaultExpanded: true },
  { key: "review_done", title: "예약 대기", defaultExpanded: true, anchorId: "queue" },
  { key: "scheduled", title: "예약 현황", defaultExpanded: true },
  { key: "published", title: "발행 완료", defaultExpanded: false },
  { key: "archived", title: "보관됨", defaultExpanded: true },
];

// src/lib/anthropic.ts의 CATEGORY_THEMES(=SUGGEST_CATEGORIES)와 순서까지 일치해야 한다.
// 서버 상수를 직접 import하지 않고 복제해 둔 이유: 이 파일은 클라이언트 번들에 들어가고
// anthropic.ts는 Bedrock SDK를 끌어온다. 대신 scripts/test.ts가 두 목록의 일치를 단정한다.
export const SUGGEST_CATEGORIES = [
  "경제이슈::경제뉴스 해설",
  "경제이슈::금리·환율",
  "경제이슈::정책·제도",
  "주식·투자::국내주식",
  "주식·투자::해외주식·ETF",
  "주식·투자::배당·연금",
  "부동산::시장동향",
  "부동산::청약·분양",
  "부동산::부동산 세금·정책",
  "금융·재테크::예적금·파킹통장",
  "금융·재테크::대출·신용관리",
  "금융·재테크::절세·연말정산",
];

const ACTIVE_STATUSES = new Set<Status>([
  "queued",
  "drafting",
  "thumbnailing",
  "review",
]);

export function sectionOf(status: Status): Section | null {
  if (status === "published") return "published";
  if (status === "scheduled") return "scheduled";
  if (status === "review_done") return "review_done";
  if (status === "archived") return "archived";
  if (ACTIVE_STATUSES.has(status)) return "candidates";
  return null;
}

export function groupBySection(
  topics: TopicRow[],
  options: { includeEmptyCandidates?: boolean } = {}
): Record<Section, { category: string; items: TopicRow[] }[]> {
  const order: Record<Section, Map<string, TopicRow[]>> = {
    candidates: new Map(),
    review_done: new Map(),
    scheduled: new Map(),
    published: new Map(),
    archived: new Map(),
  };
  for (const t of topics) {
    const sec = sectionOf(t.status);
    if (!sec) continue;
    const map = order[sec];
    if (!map.has(t.category)) map.set(t.category, []);
    map.get(t.category)!.push(t);
  }
  for (const category of options.includeEmptyCandidates === false ? [] : SUGGEST_CATEGORIES) {
    if (!order.candidates.has(category)) order.candidates.set(category, []);
  }
  // 섹션 안에서도 status 우선순위로 정렬: review > thumbnailing > drafting > queued
  const STATUS_RANK: Record<Status, number> = {
    review: 0,
    thumbnailing: 1,
    drafting: 2,
    queued: 3,
    review_done: 4,
    scheduled: 5,
    published: 6,
    archived: 7,
  };
  const result: Record<Section, { category: string; items: TopicRow[] }[]> = {
    candidates: [],
    review_done: [],
    scheduled: [],
    published: [],
    archived: [],
  };
  for (const sec of Object.keys(order) as Section[]) {
    for (const [category, items] of order[sec]) {
      items.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.id - b.id);
      result[sec].push({ category, items });
    }
  }
  return result;
}

export function filterTopics(
  topics: TopicRow[],
  query: string,
  status: Status | "all",
  category: string
): TopicRow[] {
  const q = query.trim().toLowerCase();
  return topics.filter((topic) => {
    if (status !== "all" && topic.status !== status) return false;
    if (category !== "all" && topic.category !== category) return false;
    if (!q) return true;
    return [topic.title, topic.keyword ?? "", topic.category]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });
}

export function collectGroupKeys(topics: TopicRow[], status: Status, sec: Section): string[] {
  const set = new Set<string>();
  for (const t of topics) {
    if (t.status === status) set.add(`${sec}::${t.category}`);
  }
  return [...set];
}

// "경제이슈::금리·환율" → 하위 카테고리만 추출 ("금리·환율")
export function subCategory(category: string): string {
  const idx = category.indexOf("::");
  return idx >= 0 ? category.slice(idx + 2) : category;
}

// scheduled_at → "5/19 (월) 09:30" 같은 짧은 표기.
//
// 값은 KST 문자열(`2026-09-10 14:40:00`)이다. 공백 형식은 규격에 없어 엔진에 따라 NaN이
// 되므로 `T`로 바꿔 넘긴다(오프셋이 없으면 지역 시각으로 읽히는 것이 보장된다). 예전 ISO-Z
// 값이 들어와도 그대로 파싱된다.
export function formatScheduledAt(value: string): string {
  const d = new Date(value.includes("T") ? value : value.replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return value;
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const dow = ["일", "월", "화", "수", "목", "금", "토"][d.getDay()];
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${m}/${day} (${dow}) ${hh}:${mm}`;
}
