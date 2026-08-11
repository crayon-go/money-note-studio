"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { CheckboxField, Label, NumberField } from "@/components/ui/field";
import { LogConsole, type LogConnection } from "@/components/ui/log-console";
import { analyzeTemplateRisk, summarizeTemplateRisks } from "@/lib/neighbor-template-quality";
import { cn } from "@/lib/utils";

// 이웃 자동화 페이지 공용 UI 조각들.
//
// `Label`·`NumberField`·`CheckboxField`는 이제 `@/components/ui/field`가 원본이다.
// 여기서는 **재수출만** 한다 — 기존 import 경로(`./components`)를 유지하면서 구현을
// 한 곳으로 모으기 위한 것이고, 이 파일이 사라질 때 함께 없어진다.
export { Label, NumberField, CheckboxField };

/** 통계·톤 이름은 색이 아니라 의미다. `emerald`가 아니라 `ok`. */
export type NeighborTone = "neutral" | "ok" | "warn" | "fail";

export function Panel({
  icon,
  title,
  description,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-line bg-surface p-5 shadow-sm">
      <div className="mb-5 flex items-start gap-3">
        {/* 아이콘은 옆의 `<h2>` 제목을 반복하는 장식이라 보조기기에서 숨긴다. 호출부
            6곳이 각자 `aria-hidden`을 붙이는 대신 래퍼에서 한 번에 처리한다 — 개별
            호출부에 맡기면 새 패널을 추가할 때 조용히 빠진다. */}
        <div className="rounded-lg bg-raised p-2 text-ink-mid" aria-hidden="true">
          {icon}
        </div>
        <div className="min-w-0">
          <h2 className="text-base font-black tracking-tight text-ink">{title}</h2>
          <p className="mt-1 text-xs leading-relaxed text-ink-mid">{description}</p>
        </div>
      </div>
      {children}
    </section>
  );
}

// 상단 `검색 키워드 관리`에서 고른 키워드를 각 패널에 보여주는 읽기 전용 표시.
export function SelectedKeywordBadge({ keyword }: { keyword: string }) {
  const empty = !keyword;
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-line bg-raised px-3 py-2">
      <span className="text-xs text-ink-mid">적용 검색 키워드 (상단에서 변경)</span>
      {/* 키워드가 비어 있으면 **경고 톤**으로 바꾼다. 이 값이 빈 채로 실행하면 검색
          기반 자동화가 아무것도 못 찾고 조용히 0건으로 끝나는데, 전에는 회색 뱃지에
          "(키워드 없음)"만 적혀 있어 정상 상태처럼 보였다. */}
      <span
        className={cn(
          "shrink-0 rounded-full px-3 py-1 text-xs font-bold",
          empty ? "bg-warn/15 text-warn-fg" : "bg-accent text-on-accent"
        )}
      >
        {keyword || "키워드 없음"}
      </span>
    </div>
  );
}

/**
 * 목록에서 하나를 고르는 알약 버튼. 검색 키워드·서로이웃 그룹 선택에 쓴다.
 *
 * **`aria-pressed`가 아니라 `role="radio"`+`aria-checked`다.** 이 버튼들은 여러 개 중
 * 하나만 켜지는 배타 선택이고, `aria-pressed`는 각 버튼이 독립적으로 눌렸다/안 눌렸다를
 * 뜻해서 "6개 중 1개 선택"이라는 관계를 전달하지 못한다. 감싸는 쪽이 `role="radiogroup"`을
 * 준다(`PillGroup`).
 *
 * 선택 상태를 **색만으로 표시하지 않는다** — 배경 + 테두리 + 글자 굵기가 함께 바뀐다.
 */
export function SelectablePill({
  label,
  selected,
  onSelect,
}: {
  label: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        "cursor-pointer rounded-full border px-3 py-1.5 text-xs transition-colors duration-200 ease-out-expo",
        selected
          ? "border-accent bg-accent font-bold text-on-accent"
          : "border-line-strong bg-raised text-ink-mid hover:bg-line-soft hover:text-ink"
      )}
    >
      {label}
    </button>
  );
}

export function PillGroup({
  label,
  children,
  className,
}: {
  /** 스크린리더용 그룹 이름. 시각 라벨이 이미 있으면 같은 문구를 넣는다. */
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className={cn("flex flex-wrap gap-2", className)}>
      {children}
    </div>
  );
}

// 문구 리스트 편집기 — 댓글 문구·신청 메시지 공용.
export function TemplateListEditor({
  templates,
  onAdd,
  onRemove,
  placeholder,
  countLabel,
  multiline = false,
}: {
  templates: string[];
  onAdd: (value: string) => void;
  onRemove: (index: number) => void;
  placeholder: string;
  countLabel: string;
  multiline?: boolean;
}) {
  const [draft, setDraft] = useState("");
  const summary = summarizeTemplateRisks(templates);

  function submit() {
    const value = draft.trim();
    if (!value) return;
    onAdd(value);
    setDraft("");
  }

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <Label>{countLabel}</Label>
        <div className="tabular flex items-center gap-1.5 text-[11px] text-ink-mid">
          {summary.risky > 0 && (
            <span className="rounded bg-fail/15 px-1.5 py-0.5 font-bold text-fail-fg">
              위험 {summary.risky}
            </span>
          )}
          {summary.warn > 0 && (
            <span className="rounded bg-warn/15 px-1.5 py-0.5 font-bold text-warn-fg">
              주의 {summary.warn}
            </span>
          )}
          <span>{templates.length}개</span>
        </div>
      </div>
      <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-md border border-line bg-canvas p-2">
        {templates.map((template, index) => {
          const risk = analyzeTemplateRisk(template);
          return (
            <div
              key={`${template}-${index}`}
              className="flex items-start gap-2 rounded-md bg-raised p-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="leading-relaxed whitespace-pre-wrap text-ink">{template}</div>
                {risk.level !== "safe" && (
                  <div
                    className={cn(
                      "mt-1 inline-flex rounded px-1.5 py-0.5 text-[10px] font-bold",
                      risk.level === "risky"
                        ? "bg-fail/15 text-fail-fg"
                        : "bg-warn/15 text-warn-fg"
                    )}
                  >
                    {risk.level === "risky" ? "위험" : "주의"}: {risk.reasons.join(", ")}
                  </div>
                )}
              </div>
              <Button
                variant="ghost"
                onClick={() => onRemove(index)}
                className="shrink-0 text-fail-fg hover:bg-fail/15 hover:text-fail-fg"
                aria-label={`문구 ${index + 1} 삭제`}
              >
                삭제
              </Button>
            </div>
          );
        })}
        {templates.length === 0 && (
          // `ink-dim`이 아니라 `ink-mid`다 — 빈 상태 문구는 그 영역의 유일한 내용이라
          // 장식이 아니다. `ink-dim`은 플레이스홀더 전용으로 남겨 뒀다(card.tsx 주석).
          <div className="p-2 text-center text-[11px] text-ink-mid">
            문구가 없습니다. 아래에서 추가해주세요.
          </div>
        )}
      </div>
      <div className="mt-2 flex gap-2">
        {multiline ? (
          <textarea
            aria-label={placeholder}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={3}
            placeholder={placeholder}
            // `outline-none`을 붙이지 않는다 — 전역 `:focus-visible`이 2px 아우트라인을
            // 그린다. 테두리 색만 바꾸면(1px) 포커스 위치가 잘 안 보인다.
            className="min-w-0 flex-1 rounded-md border border-line-strong bg-raised px-3 py-2 text-sm leading-relaxed text-ink placeholder:text-ink-dim focus:border-info"
          />
        ) : (
          <input
            aria-label={placeholder}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
            }}
            placeholder={placeholder}
            className="min-w-0 flex-1 rounded-md border border-line-strong bg-raised px-3 py-2 text-sm text-ink placeholder:text-ink-dim focus:border-info"
          />
        )}
        <Button size="md" onClick={submit} className="self-start">
          추가
        </Button>
      </div>
    </div>
  );
}

export function ProgressStat({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: number;
  tone?: NeighborTone;
}) {
  const color: Record<NeighborTone, string> = {
    neutral: "text-ink",
    ok: "text-ok-fg",
    warn: "text-warn-fg",
    fail: "text-fail-fg",
  };
  return (
    <div className="rounded-md bg-raised px-2 py-1.5 text-center">
      <div className="text-ink-mid">{label}</div>
      <div className={cn("tabular font-mono font-bold", color[tone])}>{value}</div>
    </div>
  );
}

// 성공 수 기준 진행 바 + 통계 그리드 (모든 자동화 공용).
export function ProgressBoard({
  doneLabel,
  done,
  target,
  stats,
}: {
  doneLabel: string;
  done: number;
  target: number;
  stats: { label: string; value: number; tone?: NeighborTone }[];
}) {
  const ratio = target === 0 ? 0 : Math.min(1, done / target);
  return (
    <div className="mb-3 rounded-lg border border-line bg-surface p-3">
      <div className="mb-2 flex items-center justify-between text-xs font-semibold text-ink">
        <span>진행상황 ({doneLabel} 기준)</span>
        <span className="tabular font-mono">
          {Math.min(done, target)}/{target}
        </span>
      </div>
      <div
        className="mb-3 h-1.5 overflow-hidden rounded-full bg-line-soft"
        role="progressbar"
        aria-label={`${doneLabel} 진행률`}
        aria-valuenow={Math.min(done, target)}
        aria-valuemin={0}
        aria-valuemax={target}
        aria-valuetext={`${Math.min(done, target)} / ${target}`}
      >
        {/* 막대 색을 자동화별로 나누지 않고 `accent` 하나로 통일한다. 전에는 신청=초록·
            하트=분홍·댓글=파랑이었는데, 파랑은 이 대시보드에서 **시장 하락**을 뜻하고
            (globals.css 시장 색) 초록은 시스템 성공을 뜻해 의미가 겹쳤다. 어느 자동화의
            막대인지는 패널 제목이 이미 말해준다. */}
        <div
          className="h-full rounded-full bg-accent transition-[width] duration-300 ease-out-expo"
          style={{ width: `${ratio * 100}%` }}
        />
      </div>
      {/* ⚠️ `md:grid-cols-${n}`처럼 **조립한 클래스를 쓰지 않는다.** Tailwind는 소스를
          정적으로 스캔하므로 그런 클래스는 CSS에 생성되지 않는다(전에 이 자리에 있었고
          조용히 무효였다). 통계는 3~6개라 고정 그리드로 충분하다. */}
      <div className="grid grid-cols-3 gap-2 text-[11px] md:grid-cols-6">
        {stats.map((s) => (
          <ProgressStat key={s.label} label={s.label} value={s.value} tone={s.tone} />
        ))}
      </div>
    </div>
  );
}

/**
 * 진행 로그. `LogConsole`을 감싸 **로그도 안내도 없으면 아무것도 그리지 않는** 기존
 * 동작을 유지한다 — 실행 전 패널에 빈 콘솔 상자가 남아 있으면 이미 실행한 것처럼 보인다.
 */
export function LogViewer({
  title,
  logs,
  notice,
  connection,
}: {
  title: string;
  logs: string[];
  notice?: string | null;
  connection?: LogConnection;
}) {
  if (logs.length === 0 && !notice) return null;
  return <LogConsole title={title} lines={logs} notice={notice} connection={connection} />;
}

export function RunButton({
  running,
  onStart,
  onCancel,
  idleText,
  runningText,
  disabled,
  disabledReason,
}: {
  running: boolean;
  onStart: () => void;
  onCancel: () => void;
  idleText: string;
  runningText: string;
  disabled?: boolean;
  disabledReason?: string | null;
}) {
  return (
    // **호버 시 빨강은 실행 중일 때만 적용한다.** 전에는 `hover:bg-red-600`이 변형과
    // 무관하게 항상 걸려 있어서, 아직 시작하지 않은 버튼에 마우스를 올리면 빨갛게 변해
    // 취소 버튼처럼 보였다(Tailwind는 hover 변형을 base 뒤에 출력하므로 색이 덮인다).
    <Button
      size="md"
      variant={running ? "danger" : "default"}
      onClick={running ? onCancel : onStart}
      disabled={!running && disabled}
      title={running ? "진행 취소" : disabled ? disabledReason ?? "" : idleText}
      className={cn("group", running && "hover:bg-fail hover:text-on-accent")}
    >
      {running ? (
        <>
          <span className="group-hover:hidden">{runningText}</span>
          <span className="hidden group-hover:inline">진행 취소</span>
        </>
      ) : (
        idleText
      )}
    </Button>
  );
}

export function statusLabel(status: string): string {
  const map: Record<string, string> = {
    requested: "신청 완료",
    "already-neighbor": "이미 서로이웃",
    "already-pending": "신청 진행중",
    commented: "댓글 완료",
    "no-new-post": "새 글 없음",
    liked: "하트 완료",
    "already-liked": "이미 하트",
    skipped: "건너뜀",
    failed: "실패",
  };
  return map[status] ?? status;
}
