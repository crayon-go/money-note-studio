import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { categoryStyle } from "./category-style";
import { TopicCard } from "./topic-card";
import { SECTIONS, sectionOf, subCategory } from "./topic-utils";
import type {
  CreatingState,
  PublishCardProgress,
  Section,
  TopicRow,
  TopicStatus,
} from "./types";

export function TopicSections({
  filteredTopics,
  grouped,
  collapsed,
  suggesting,
  creatingMap,
  progressNow,
  newIds,
  selectedQueuedIds,
  publishProgressMap,
  batchRunning,
  onToggleGroup,
  onSuggestTopics,
  onToggleQueuedSelection,
  onGenerate,
  onCancel,
  onRevertScheduled,
  onDelete,
}: {
  filteredTopics: TopicRow[];
  grouped: Record<Section, { category: string; items: TopicRow[] }[]>;
  collapsed: ReadonlySet<string>;
  suggesting: string | null;
  creatingMap: ReadonlyMap<number, CreatingState>;
  progressNow: number;
  newIds: ReadonlySet<number>;
  selectedQueuedIds: ReadonlySet<number>;
  publishProgressMap: ReadonlyMap<number, PublishCardProgress>;
  batchRunning: boolean;
  onToggleGroup: (groupKey: string) => void;
  onSuggestTopics: (category: string) => void;
  onToggleQueuedSelection: (topicId: number) => void;
  onGenerate: (topicId: number) => void;
  onCancel: (topicId: number) => void;
  onRevertScheduled: (topicId: number) => void;
  onDelete: (topicId: number, status: TopicStatus) => void;
}) {
  return SECTIONS.map((sec) => {
    const items = filteredTopics.filter((t) => sectionOf(t.status) === sec.key);
    const groups = grouped[sec.key] ?? [];
    return (
      // `scroll-mt`가 필요하다 — 상태 바가 `sticky top-0`이라 해시로 점프하면 제목이
      // 그 아래로 숨는다(home-client.tsx의 `#topics`·`#metrics`와 같은 처리).
      <section key={sec.key} id={sec.anchorId} className="flex scroll-mt-16 flex-col gap-3">
        <h2 className="flex items-center justify-between px-1 text-xl font-black tracking-tight text-ink">
          <span>{sec.title}</span>
          <span className="tabular rounded-full bg-raised px-2.5 py-1 font-mono text-xs font-bold text-ink-mid">
            {items.length}
          </span>
        </h2>

        {groups.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-sm text-ink-mid">
            현재 항목이 없습니다.
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {groups.map((g) => {
              const groupKey = `${sec.key}::${g.category}`;
              const isCollapsed = collapsed.has(groupKey);
              const style = categoryStyle(g.category);
              const sub = subCategory(g.category);
              return (
                <div key={g.category} className="flex flex-col gap-2">
                  <div
                    className={cn(
                      "group flex items-center justify-between gap-2 overflow-hidden rounded-md border border-line-soft transition-colors duration-200 ease-out-expo",
                      style.bg
                    )}
                  >
                    <button
                      onClick={() => onToggleGroup(groupKey)}
                      aria-expanded={!isCollapsed}
                      // 호버가 **어두워지는 방향**이다(`ink/5`). 카테고리 배경이 이미
                      // 6~16% 투명도인 연한 면이라 라이트에서 밝게 올리면 곧바로 흰색으로
                      // 수렴해 카테고리 색이 사라진다 — `brightness-105`도 같은 이유로 못
                      // 쓴다. 대신 어둡게 5%만 얹으면(1.10:1) 색조는 유지하면서 눌린 느낌이
                      // 나온다. 이 5%가 category-style.ts가 텍스트를 800단으로 잡은 이유다
                      // (700단은 호버가 겹치면 4.5:1을 놓친다).
                      className="flex min-w-0 flex-1 cursor-pointer items-center text-left transition-colors duration-200 ease-out-expo hover:bg-ink/5"
                    >
                      <span className={cn("h-8 w-1.5 shrink-0", style.bar)} />
                      <span
                        className={cn(
                          "ml-2 flex min-w-0 items-center gap-1.5",
                          style.text
                        )}
                      >
                        {/* 펼침 상태는 `aria-expanded`가 전하므로 화살표는 장식이다. */}
                        {isCollapsed ? (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
                        )}
                        <span className="truncate text-sm font-semibold tracking-tight">
                          {sub}
                        </span>
                      </span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1.5 pr-2">
                      <span
                        className={cn(
                          "tabular rounded-full px-2 py-0.5 font-mono text-[11px] font-bold",
                          style.badge
                        )}
                      >
                        {g.items.length}
                      </span>
                      {sec.key === "candidates" && (
                        <button
                          onClick={() => onSuggestTopics(g.category)}
                          disabled={suggesting !== null}
                          className={cn(
                            "inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-semibold transition-colors duration-200 ease-out-expo hover:bg-ink/10 disabled:cursor-not-allowed disabled:opacity-50",
                            style.text
                          )}
                          title="이 카테고리에 신규 주제 추천"
                        >
                          <RefreshCw
                            className={cn(
                              "h-3 w-3",
                              suggesting === g.category && "animate-spin"
                            )}
                            aria-hidden="true"
                          />
                          {suggesting === g.category ? "추천 중" : "추천"}
                        </button>
                      )}
                    </div>
                  </div>
                  {!isCollapsed && (
                    <div className="grid grid-cols-1 gap-2 pl-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                      {g.items.map((t) => (
                        <TopicCard
                          key={t.id}
                          topic={t}
                          creating={creatingMap.get(t.id) ?? null}
                          now={progressNow}
                          isNew={newIds.has(t.id)}
                          selected={selectedQueuedIds.has(t.id)}
                          publishProgress={
                            t.draft_id ? publishProgressMap.get(t.draft_id) ?? null : null
                          }
                          onToggleSelected={
                            t.status === "queued" && !batchRunning
                              ? () => onToggleQueuedSelection(t.id)
                              : undefined
                          }
                          onGenerate={() => onGenerate(t.id)}
                          onCancel={() => onCancel(t.id)}
                          onRevertScheduled={() => onRevertScheduled(t.id)}
                          onDelete={
                            t.status === "queued" ||
                            t.status === "review" ||
                            t.status === "review_done" ||
                            t.status === "scheduled"
                              ? () => onDelete(t.id, t.status)
                              : undefined
                          }
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    );
  });
}
