"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CalendarClock, ExternalLink, Pencil, RefreshCw, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClass } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import type { TopicStatus } from "./types";
import { formatScheduledAt, subCategory } from "./topic-utils";

type ScheduleStatus = "pending" | "processing" | "submitted" | "submitted_unverified" | "failed";

interface ScheduleQueueRow {
  id: number;
  draft_id: number;
  topic_id: number;
  title: string;
  category: string;
  topic_status: TopicStatus;
  scheduled_at: string;
  slot_kind: string;
  status: ScheduleStatus;
  naver_post_url: string | null;
  error_message: string | null;
  created_at: string;
  submitted_at: string | null;
}

export function ScheduleQueueControl() {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [rows, setRows] = useState<ScheduleQueueRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/publish/schedules", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { schedules?: ScheduleQueueRow[] };
      setRows(data.schedules ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  function toggle() {
    setOpen((v) => {
      const next = !v;
      if (next) load();
      return next;
    });
  }

  // Esc로 닫는다 — 헤더의 다른 팝오버(자동 실행·네이버 세션)와 동작을 맞춘다.
  // 이 패널은 폭 520px로 화면을 크게 덮으므로 닫는 방법이 하나뿐이면 답답하다.
  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const failed = rows.filter((r) => r.status === "failed").length;
  const pending = rows.filter((r) => r.status === "pending" || r.status === "processing").length;
  const grouped = groupSchedulesByDay(rows);

  return (
    <div className="relative">
      <Button
        variant="outline"
        size="md"
        onClick={toggle}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="예약 큐 확인"
      >
        <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
        예약 큐
        {failed > 0 && (
          // 실패 건수만 배지로 올린다. 대기 수는 급한 정보가 아니라 패널 안에 두고,
          // 여기서는 **사람이 손을 봐야 하는 숫자**만 헤더에 새어 나오게 한다.
          <Badge tone="fail" className="tabular font-mono">
            {failed}
            <span className="sr-only">건 예약 실패</span>
          </Badge>
        )}
      </Button>
      {open && (
        // 부유 레이어라 `overlay`. 목록 항목이 `surface`를 쓰므로 배경이 같으면 카드
        // 경계가 사라진다(다른 헤더 팝오버와 같은 판단).
        <div
          // 폭을 `min()`으로 잠근다 — 고정 `520px`은 375px 화면에서 145px 넘쳐 가로
          // 스크롤을 만든다. 뷰포트에서 좌우 여백 2rem을 뺀 값이 상한이다.
          className="absolute top-full right-0 z-40 mt-2 w-[min(32.5rem,calc(100vw-2rem))] rounded-xl border border-line bg-overlay p-3 shadow-lg"
          role="dialog"
          aria-label="예약 큐"
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-ink">예약 큐</h3>
              <p className="tabular text-[11px] font-mono text-ink-mid">
                대기 {pending} · 실패 {failed} · 전체 {rows.length}
              </p>
            </div>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                onClick={load}
                disabled={loading}
                aria-label="예약 큐 새로고침"
                className="w-8 px-0"
                title="새로고침"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                onClick={() => setOpen(false)}
                aria-label="예약 큐 닫기"
                className="w-8 px-0"
                title="닫기"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          </div>
          {error && (
            // 조회 실패는 사용자가 새로고침을 눌러야 해결되므로 `role="alert"`.
            <p
              className="mb-2 rounded-md border border-fail/40 bg-fail/10 p-2 text-[11px] font-semibold text-fail-fg"
              role="alert"
            >
              예약 큐 조회 실패: {error}
            </p>
          )}
          {loading && rows.length === 0 ? (
            <p className="py-6 text-center text-xs text-ink-mid" role="status" aria-live="polite">
              불러오는 중...
            </p>
          ) : rows.length === 0 ? (
            // 예약이 없는 건 오류가 아니라 순서 문제다 — 검토를 마친 초안이 있어야 예약이
            // 생긴다. `EmptyState`로 다음 단계를 적어준다.
            <EmptyState
              icon={CalendarClock}
              title="예약 기록이 없습니다"
              description="검토를 마친 초안을 예약 발행하면 여기에 시각별로 쌓입니다."
              className="py-6"
            />
          ) : (
            <div className="max-h-[520px] space-y-3 overflow-y-auto pr-1">
              {grouped.map((group) => (
                <div key={group.day}>
                  {/* 날짜 머리글은 스크롤에 붙는다. **불투명 배경이 필요하다** — 반투명으로
                      두면 아래 항목이 글자 사이로 비쳐 읽히지 않는다. 팝오버 배경과 같은
                      `overlay`를 쓴다. */}
                  <div className="sticky top-0 z-10 mb-1 bg-overlay py-1 text-[11px] font-bold text-ink-mid">
                    {group.label} · {group.items.length}건
                  </div>
                  <div className="space-y-1.5">
                    {group.items.map((row) => (
                      <ScheduleQueueItem key={row.id} row={row} />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ScheduleQueueItem({ row }: { row: ScheduleQueueRow }) {
  const badge = SCHEDULE_STATUS_BADGES[row.status];
  return (
    <div className="rounded-md border border-line bg-surface p-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold text-ink">{row.title}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-ink-mid">
            <span className="tabular font-mono">{formatScheduledAt(row.scheduled_at)}</span>
            <span aria-hidden="true">·</span>
            <span>{subCategory(row.category)}</span>
            {row.error_message && (
              <span className="truncate text-fail-fg">· {row.error_message}</span>
            )}
          </div>
        </div>
        <Badge tone={badge.tone} className="shrink-0 rounded-md text-[10px]">
          {badge.label}
        </Badge>
      </div>
      <div className="mt-2 flex justify-end gap-1.5">
        {row.naver_post_url && (
          // 발행된 글로 나가는 링크. `secondary`(raised 면)로 두어 옆 "초안"(ghost)보다
          // 한 단 위에 놓는다 — 등록이 끝난 행에서는 이게 확인하러 갈 곳이다.
          <a
            href={row.naver_post_url}
            target="_blank"
            rel="noreferrer"
            className={buttonClass("secondary", "sm", "h-7 px-2 text-[10px]")}
          >
            <ExternalLink className="h-3 w-3" aria-hidden="true" /> 네이버
          </a>
        )}
        <Link href={`/edit/${row.draft_id}`} className={buttonClass("ghost", "sm", "h-7 px-2 text-[10px]")}>
          <Pencil className="h-3 w-3" aria-hidden="true" /> 초안
        </Link>
      </div>
    </div>
  );
}

function groupSchedulesByDay(rows: ScheduleQueueRow[]) {
  const map = new Map<string, ScheduleQueueRow[]>();
  for (const row of rows) {
    const day = dayKey(row.scheduled_at);
    if (!map.has(day)) map.set(day, []);
    map.get(day)!.push(row);
  }
  return [...map.entries()].map(([day, items]) => ({
    day,
    label: dayLabel(day),
    items,
  }));
}

// scheduled_at은 KST 문자열이다. 공백 형식을 그대로 `new Date()`에 넘기면 엔진에 따라
// NaN이 되어 날짜 묶음이 통째로 어긋나므로 `T`로 바꿔서 넘긴다.
function dayKey(value: string): string {
  const d = new Date(value.includes("T") ? value : value.replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return value.slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function dayLabel(day: string): string {
  const d = new Date(`${day}T00:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  const dow = ["일", "월", "화", "수", "목", "금", "토"][d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()} (${dow})`;
}

/**
 * 예약 상태 배지.
 *
 * **초록(`ok`)은 `submitted`에만 준다** — 네이버에 등록이 확인된 상태만 "성공"이다.
 * `submitted_unverified`는 제출은 했는데 예약 목록에서 확인이 안 된 상태라 사람이
 * 눈으로 봐야 하므로 `warn`이다(전에는 주황 계열 두 가지를 써서 `pending`과 구분이
 * 색으로만 됐는데, 문구가 "대기"/"확인 필요"로 이미 다르므로 톤을 나눌 필요가 없다).
 *
 * `processing`은 `info`(파랑)다. 진행 중을 `ok`로 두면 끝난 것처럼 읽힌다.
 */
const SCHEDULE_STATUS_BADGES: Record<
  ScheduleStatus,
  { label: string; tone: "ok" | "warn" | "fail" | "info" }
> = {
  failed: { label: "실패", tone: "fail" },
  submitted_unverified: { label: "확인 필요", tone: "warn" },
  processing: { label: "등록 중", tone: "info" },
  pending: { label: "대기", tone: "warn" },
  submitted: { label: "등록됨", tone: "ok" },
};
