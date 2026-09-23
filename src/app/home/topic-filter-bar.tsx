import { Button } from "@/components/ui/button";
import { subCategory } from "./topic-utils";
import type { Status } from "./types";

const STATUS_FILTERS: { value: Status | "all"; label: string }[] = [
  { value: "all", label: "전체 상태" },
  { value: "queued", label: "대기" },
  { value: "drafting", label: "초안 작성 중" },
  { value: "thumbnailing", label: "이미지 생성 중" },
  { value: "review", label: "검토 필요" },
  { value: "review_done", label: "검토 완료" },
  { value: "scheduled", label: "예약 현황" },
  { value: "published", label: "발행 완료" },
  { value: "archived", label: "보관됨" },
];

// 입력·선택 요소의 공통 클래스. `line-strong`을 쓰는 이유는 field.tsx 헤더 주석과 같다 —
// 입력창 테두리는 "여기가 입력 영역"이라는 정보를 선만으로 전달하므로 3:1이 필요하다.
// **`outline-none`을 붙이지 않는다** — globals.css의 전역 `:focus-visible`이 2px 아우트라인을
// 그리고, 이걸 지우면 테두리 1px 색 변화만 남아 키보드 사용자가 포커스 위치를 잃는다.
const CONTROL = "h-9 rounded-md border border-line-strong bg-raised px-2.5 text-sm text-ink focus:border-info";

export function TopicFilterBar({
  query,
  status,
  category,
  categories,
  totalCount,
  filteredCount,
  visibleQueuedCount,
  visibleReviewCount,
  hasActiveFilters,
  batchRunning,
  onQueryChange,
  onStatusChange,
  onCategoryChange,
  onClear,
  onSelectQueued,
  onCompleteReviews,
}: {
  query: string;
  status: Status | "all";
  category: string;
  categories: string[];
  totalCount: number;
  filteredCount: number;
  visibleQueuedCount: number;
  visibleReviewCount: number;
  hasActiveFilters: boolean;
  batchRunning: boolean;
  onQueryChange: (value: string) => void;
  onStatusChange: (value: Status | "all") => void;
  onCategoryChange: (value: string) => void;
  onClear: () => void;
  onSelectQueued: () => void;
  onCompleteReviews: () => void;
}) {
  return (
    <div className="rounded-xl border border-line bg-surface p-3 shadow-sm">
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
        <input
          aria-label="주제 검색"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="제목, 키워드, 카테고리 검색"
          className={`${CONTROL} min-w-0 flex-1 placeholder:text-ink-dim`}
        />
        <select
          aria-label="상태 필터"
          value={status}
          onChange={(e) => onStatusChange(e.target.value as Status | "all")}
          className={`${CONTROL} cursor-pointer`}
        >
          {STATUS_FILTERS.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
        <select
          aria-label="카테고리 필터"
          value={category}
          onChange={(e) => onCategoryChange(e.target.value)}
          className={`${CONTROL} max-w-xs cursor-pointer`}
        >
          <option value="all">전체 카테고리</option>
          {categories.map((item) => (
            <option key={item} value={item}>
              {subCategory(item)}
            </option>
          ))}
        </select>
        <Button
          variant="outline"
          size="md"
          onClick={onSelectQueued}
          disabled={batchRunning || visibleQueuedCount === 0}
          title="현재 필터 결과의 대기 주제를 모두 선택"
        >
          대기 주제 선택 ({visibleQueuedCount})
        </Button>
        {/* 검토 완료는 되돌리기 번거로운 일괄 상태 변경이라 `success` 변형으로 시각적
            무게를 준다 — outline 버튼들 사이에 섞이면 실수로 누르기 쉽다. */}
        <Button
          variant="success"
          size="md"
          onClick={onCompleteReviews}
          disabled={visibleReviewCount === 0}
          title="현재 필터 결과 중 현재 검사를 통과한 초안만 검토 완료로 변경하며, 나머지는 이유와 함께 보류합니다."
        >
          보이는 초안 검토 완료 ({visibleReviewCount})
        </Button>
        {hasActiveFilters && (
          <Button variant="ghost" size="md" onClick={onClear}>
            필터 초기화
          </Button>
        )}
      </div>
      <div className="tabular mt-2 text-[11px] text-ink-mid">
        표시 {filteredCount} / 전체 {totalCount}
      </div>
    </div>
  );
}
