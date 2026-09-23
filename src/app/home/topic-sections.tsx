import { ChevronDown, ChevronRight, RefreshCw, Undo2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { categoryStyle } from "./category-style";
import { TopicCard } from "./topic-card";
import { SECTIONS, sectionOf, subCategory, workflowOf } from "./topic-utils";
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
  selectedScheduledIds,
  publishProgressMap,
  batchRunning,
  reverting,
  onToggleGroup,
  onSuggestTopics,
  onToggleQueuedSelection,
  onToggleScheduledSelection,
  onSelectAllScheduled,
  onClearScheduledSelection,
  onRevertSelectedScheduled,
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
  selectedScheduledIds: ReadonlySet<number>;
  publishProgressMap: ReadonlyMap<number, PublishCardProgress>;
  batchRunning: boolean;
  reverting: boolean;
  onToggleGroup: (groupKey: string) => void;
  onSuggestTopics: (category: string) => void;
  onToggleQueuedSelection: (topicId: number) => void;
  onToggleScheduledSelection: (topicId: number) => void;
  onSelectAllScheduled: () => void;
  onClearScheduledSelection: () => void;
  onRevertSelectedScheduled: () => void;
  onGenerate: (topicId: number) => void;
  onCancel: (topicId: number) => void;
  onRevertScheduled: (topicId: number) => void;
  onDelete: (topicId: number, status: TopicStatus) => void;
}) {
  return SECTIONS.map((sec) => {
    const items = filteredTopics.filter((t) => sectionOf(t.status) === sec.key);
    const groups = grouped[sec.key] ?? [];
    if (sec.key === "archived" && items.length === 0) return null;
    const revertible = items.filter((topic) => workflowOf(topic).canRevert);
    // 선택 개수는 **보이는 카드** 기준이다. 필터로 감춰 둔 카드까지 세면 버튼의 숫자와
    // 실제로 되돌아가는 글이 어긋난다(되돌리기 실행도 같은 집합을 쓴다).
    const selectedScheduledCount =
      sec.key === "scheduled" ? revertible.filter((t) => selectedScheduledIds.has(t.id)).length : 0;
    return (
      // `scroll-mt`가 필요하다 — 상태 바가 `sticky top-0`이라 해시로 점프하면 제목이
      // 그 아래로 숨는다(home-client.tsx의 `#topics`·`#metrics`와 같은 처리).
      <section key={sec.key} id={sec.anchorId} className="flex scroll-mt-16 flex-col gap-3">
        {/* 제목과 컨트롤을 한 줄에 두되 **버튼을 `<h2>` 안에 넣지 않는다** — 머리글은
            스크린리더의 목차에 그대로 읽혀서, 안에 컨트롤을 넣으면 "예약 등록됨 전체 선택
            체크박스 되돌리기 버튼"이 목차의 한 항목이 된다. */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="text-xl font-black tracking-tight text-ink">{sec.title}</h2>
            {sec.key === "scheduled" && revertible.length > 0 && (
              <ScheduledRevertControls
                total={revertible.length}
                selectedCount={selectedScheduledCount}
                reverting={reverting}
                onSelectAll={onSelectAllScheduled}
                onClear={onClearScheduledSelection}
                onRevert={onRevertSelectedScheduled}
              />
            )}
          </div>
          <span className="tabular rounded-full bg-raised px-2.5 py-1 font-mono text-xs font-bold text-ink-mid">
            {items.length}
          </span>
        </div>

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
                          selected={
                            t.status === "scheduled"
                              ? selectedScheduledIds.has(t.id)
                              : selectedQueuedIds.has(t.id)
                          }
                          selectLabel={
                            t.status === "scheduled" ? "되돌리기 대상 선택" : "일괄 생성 대상 선택"
                          }
                          publishProgress={
                            t.draft_id ? publishProgressMap.get(t.draft_id) ?? null : null
                          }
                          onToggleSelected={
                            t.status === "queued" && !batchRunning
                              ? () => onToggleQueuedSelection(t.id)
                              : t.status === "scheduled" && workflowOf(t).canRevert && !reverting
                                ? () => onToggleScheduledSelection(t.id)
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

/**
 * "예약 등록됨" 머리글 옆 컨트롤 — 전체 선택과 선택분 되돌리기.
 *
 * 왜 이 섹션에만 있나: 슬롯 배정은 `publish_schedules`에 `pending` 행을 넣으면서 토픽을
 * 곧바로 `scheduled`로 올린다. 그래서 이 칸에는 **네이버에 아직 올라가지 않은 글**이 섞일 수
 * 있고, 그것을 다시 "예약 대기"로 내리는 것이 이 버튼이다(판단 규칙은 `schedule-revert.ts`).
 *
 * 되돌리기에 `danger`를 쓰지 않는다 — 카드 안에서 빨강은 이미 "예약 실패"를 뜻하고
 * (topic-card.tsx의 배지), 이 동작은 글을 지우는 게 아니라 한 칸 앞으로 되돌리는 것이다.
 */
function ScheduledRevertControls({
  total,
  selectedCount,
  reverting,
  onSelectAll,
  onClear,
  onRevert,
}: {
  total: number;
  selectedCount: number;
  reverting: boolean;
  onSelectAll: () => void;
  onClear: () => void;
  onRevert: () => void;
}) {
  const allSelected = total > 0 && selectedCount === total;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {/* 테두리를 `line-strong`(4.01:1)으로 잡아 옆의 `outline` 버튼과 같은 선을 쓴다.
          `line`(1.48:1)은 흰 면에서 사실상 안 보여서 체크박스만 떠 있는 것처럼 된다. */}
      <label className="flex cursor-pointer items-center gap-1.5 rounded-md border border-line-strong px-2 py-1 text-xs font-semibold text-ink-mid transition-colors duration-200 ease-out-expo hover:bg-ink/5">
        <input
          type="checkbox"
          checked={allSelected}
          // 일부만 골랐을 때 체크가 비어 있으면 "아무것도 안 골랐다"로 읽힌다. 중간 상태는
          // DOM 속성이라 ref로 넣는다(React의 `checked`로는 표현할 수 없다).
          ref={(el) => {
            if (el) el.indeterminate = selectedCount > 0 && !allSelected;
          }}
          onChange={allSelected ? onClear : onSelectAll}
          disabled={reverting}
            aria-label={`되돌릴 수 있는 예약 ${total}건 전체 선택`}
          className="h-3.5 w-3.5 cursor-pointer accent-accent"
        />
        전체 선택
      </label>
      <Button
        variant="outline"
        onClick={onRevert}
        disabled={selectedCount === 0 || reverting}
        title="선택한 글의 예약을 되돌립니다. 현재 검사에서 보류된 글은 검토 중으로 이동하며, 이미 등록된 예약은 되돌리지 않습니다."
      >
        <Undo2 className={cn("h-3 w-3", reverting && "animate-spin")} aria-hidden="true" />
        {reverting
          ? "되돌리는 중"
          : `예약 되돌리기${selectedCount > 0 ? ` (${selectedCount})` : ""}`}
      </Button>
      {selectedCount > 0 && !reverting && (
        <Button variant="ghost" onClick={onClear}>
          선택 해제
        </Button>
      )}
    </div>
  );
}
