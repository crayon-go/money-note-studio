import * as React from "react";
import { cn } from "@/lib/utils";

// 데이터 테이블. 발행 큐·이웃 이력·유입 검색어 목록에 쓴다.
//
// **진짜 `<table>`을 쓴다.** div 격자로 만들면 스크린리더가 "3열 5행" 구조를 알 수 없고
// 셀 사이 이동(Ctrl+Alt+방향키)이 안 된다. 열 정렬·너비는 `align`/`className`으로 준다.
//
// 애니메이션을 넣지 않는다 — MASTER.md가 데이터 테이블에 `back.out` 오버슈트를 명시적으로
// 금지한다. 행이 튀어오르면 값을 읽는 동안 시선이 흔들린다.

export interface Column<T> {
  /** 열 머리글. */
  header: string;
  /** 셀 렌더러. 문자열을 반환하지 않고 노드를 반환할 수 있다(배지·링크). */
  cell: (row: T, index: number) => React.ReactNode;
  /** 숫자 열은 `right`로 두고 셀에 `tabular font-mono`를 준다. */
  align?: "left" | "right" | "center";
  /** 열 폭 고정이 필요할 때(`w-24` 등). */
  className?: string;
  /** 머리글만 다르게 줄 때(예: 좁은 화면에서 숨김 `hidden md:table-cell`). */
  headerClassName?: string;
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  empty = "데이터가 없습니다.",
  caption,
  className,
  onRowClick,
}: {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string;
  empty?: React.ReactNode;
  /**
   * 표의 목적을 한 줄로. **`sr-only`로 숨겨 스크린리더에만 읽힌다** — 표 위에 이미 제목이
   * 보이는 경우가 많아 화면에 두 번 나오면 밀도만 잡아먹는다. 시각적 제목이 없는 자리에는
   * 호출부가 별도 heading을 둔다.
   */
  caption?: string;
  className?: string;
  onRowClick?: (row: T, index: number) => void;
}) {
  const align = (a: Column<T>["align"]) =>
    a === "right" ? "text-right" : a === "center" ? "text-center" : "text-left";

  return (
    // 가로 스크롤은 **표 컨테이너 안에서만** 일어나게 가둔다. 페이지 전체가 가로로
    // 스크롤되면(AGENTS.md 금지) 좁은 화면에서 내비게이션까지 밀린다.
    <div className={cn("overflow-x-auto", className)}>
      <table className="w-full border-collapse text-sm">
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead>
          <tr className="border-b border-line">
            {columns.map((col) => (
              <th
                key={col.header}
                scope="col"
                className={cn(
                  "px-3 py-2 text-xs font-semibold whitespace-nowrap text-ink-mid",
                  align(col.align),
                  col.className,
                  col.headerClassName
                )}
              >
                {col.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={columns.length} className="px-3 py-8 text-center text-sm text-ink-mid">
                {empty}
              </td>
            </tr>
          ) : (
            rows.map((row, index) => (
              <tr
                key={rowKey(row, index)}
                onClick={onRowClick ? () => onRowClick(row, index) : undefined}
                // 클릭 가능한 행은 **키보드로도 눌려야 한다.** `onClick`만 달면 마우스 없는
                // 사용자에게 그 행은 존재하지 않는다. `<tr>`에 tabIndex를 주는 건 편법이지만,
                // 대안(셀 안에 링크를 넣기)은 행 전체를 클릭 영역으로 쓰지 못한다.
                tabIndex={onRowClick ? 0 : undefined}
                onKeyDown={
                  onRowClick
                    ? (e) => {
                        if (e.key !== "Enter" && e.key !== " ") return;
                        // Space는 기본 동작이 페이지 스크롤이라 막아야 한다.
                        e.preventDefault();
                        onRowClick(row, index);
                      }
                    : undefined
                }
                className={cn(
                  // 행 구분선은 `line-soft`. `line`은 밀도 높은 표에서 격자가 너무 강해진다.
                  "border-b border-line-soft last:border-0",
                  onRowClick && "cursor-pointer transition-colors duration-150 hover:bg-raised"
                )}
              >
                {columns.map((col) => (
                  <td
                    key={col.header}
                    className={cn("px-3 py-2 text-ink", align(col.align), col.className)}
                  >
                    {col.cell(row, index)}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
