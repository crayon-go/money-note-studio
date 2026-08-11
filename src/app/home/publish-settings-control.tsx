"use client";

import { useEffect, useState } from "react";
import { CalendarClock, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/field";
import { intRange, settingDef } from "@/lib/settings-registry";

// =================================
// 일일 발행 수 (고정) 설정 컨트롤
// =================================
// 선택 가능한 개수는 레지스트리의 min~max에서 파생한다. 여기 배열을 손으로 유지하면
// 서버 경계와 어긋나고, 그러면 UI에서 통과한 값이 서버에서 거부된다.
// settings-registry는 순수 상수 모듈이라 클라이언트에서 import해도 DB가 따라오지 않는다.
const PUBLISH_COUNT_DEF = settingDef("daily_publish_count")!;
export const PUBLISH_COUNT_OPTIONS = intRange(PUBLISH_COUNT_DEF);

export function PublishSettingsControl() {
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState(Number(PUBLISH_COUNT_DEF.default));
  const [headed, setHeaded] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((s: { daily_publish_count: number; publish_headed?: boolean }) => {
        setCount(s.daily_publish_count);
        setHeaded(Boolean(s.publish_headed));
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  // Esc로 닫는다 — 헤더의 다른 팝오버와 동작을 맞춘다.
  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  async function save(next: { daily_publish_count?: number; publish_headed?: boolean }) {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function update(nextCount: number) {
    setCount(nextCount);
    save({ daily_publish_count: nextCount });
  }

  function updateHeaded(nextHeaded: boolean) {
    setHeaded(nextHeaded);
    save({ publish_headed: nextHeaded });
  }

  return (
    <div className="relative">
      <Button
        variant="outline"
        size="md"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="하루에 발행할 글 수"
      >
        <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
        {loaded ? (
          <>
            하루 <span className="tabular font-mono">{count}</span>건
          </>
        ) : (
          "..."
        )}
      </Button>
      {open && (
        // 부유 레이어라 `overlay`(다른 헤더 팝오버와 같은 판단).
        <div
          className="absolute top-full right-0 z-30 mt-2 w-72 rounded-xl border border-line bg-overlay p-3 shadow-lg"
          role="dialog"
          aria-label="발행 설정"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-ink">발행 설정</h3>
            <Button
              variant="ghost"
              onClick={() => setOpen(false)}
              aria-label="발행 설정 닫기"
              className="w-8 px-0"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
          <p id="publish-count-help" className="mb-3 text-[11px] leading-snug text-ink-mid">
            예약은 다음날부터 잡힙니다. 발행 시간대를 선택한 수만큼 구간으로 나누고 각 구간에서
            한 시각을 골라 발행합니다. 시간대와 휴무일은 설정 화면에서 바꿀 수 있습니다.
          </p>
          {/* 숫자 칩은 서로 배타적인 선택이라 `radiogroup`처럼 보이지만, `role="radio"`를
              쓰면 좌우 화살표 이동·초점 관리를 직접 구현해야 한다. 여기서는 각 칩이
              `aria-pressed` 토글 버튼이고 Tab으로 순회한다 — WAI-ARIA가 인정하는 패턴이고
              선택 상태가 색이 아니라 `aria-pressed`로 전달된다. */}
          <div
            className="flex flex-wrap gap-1.5"
            role="group"
            aria-label="하루 발행 글 수"
            aria-describedby="publish-count-help"
          >
            {PUBLISH_COUNT_OPTIONS.map((n) => (
              <button
                key={n}
                onClick={() => update(n)}
                disabled={saving}
                aria-pressed={n === count}
                aria-label={`하루 ${n}건`}
                className={cn(
                  "tabular h-8 w-8 cursor-pointer rounded-md border font-mono text-sm transition-colors duration-200 ease-out-expo disabled:cursor-not-allowed disabled:opacity-50",
                  // 선택된 칩만 `accent`를 칠한다. `#FFF on #16A34A`는 3.30:1이라 큰·굵은
                  // 글씨 기준으로만 통과하므로 `font-semibold`를 함께 준다(button.tsx 주석).
                  n === count
                    ? "border-accent bg-accent font-semibold text-on-accent"
                    : "border-line-strong text-ink hover:bg-raised"
                )}
              >
                {n}
              </button>
            ))}
          </div>
          {/* 헤드풀 발행은 위험한 설정이 아니라 **디버깅 옵션**이라 공용 `CheckboxField`를
              그대로 쓴다(선택 상태 초록). 켜도 대외 동작이 달라지지 않고 크롬 창이 보일
              뿐이다 — 자동 실행의 "검토 없이 예약 등록"과 달리 방향에 위험이 없다. */}
          <CheckboxField
            checked={headed}
            disabled={saving}
            onChange={updateHeaded}
            title="브라우저 화면 보며 발행"
            description="네이버 에디터 조작 과정을 크롬 창으로 확인합니다. 디버깅할 때만 켜두세요."
            className="mt-3"
          />
          {saving && (
            <p className="mt-2 text-[10px] text-ink-mid" role="status" aria-live="polite">
              저장 중...
            </p>
          )}
          {error && (
            // 저장 실패는 값이 서버에 반영되지 않았다는 뜻이라 사용자가 다시 눌러야 한다.
            <p className="mt-2 text-[10px] font-semibold text-fail-fg" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
