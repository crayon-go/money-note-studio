"use client";

import { Clock } from "lucide-react";
import { settingDef } from "@/lib/settings-registry";
import type { AutoRunKeys } from "@/lib/neighbor-auto-run-keys";
import type { AutoRunKindStatus } from "@/lib/neighbor-auto-run-status";
import type { ServerSettings } from "../use-server-settings";
import { AutoRunHistory } from "../auto-run-status";
import { CheckboxField } from "./components";

// 자동화 패널 안에 들어가는 자동실행 블록 — 켜짐 여부와 매일 실행할 시각(시·분).
//
// 다섯 자동화가 같은 컴포넌트를 쓰고, 어떤 설정 키를 읽고 쓸지는 `AUTO_RUN_KEYS` 표에서
// 온다(`lib/neighbor-auto-run-keys.ts`). 화면과 티커가 같은 표를 보므로 키 이름이 어긋나
// "스위치는 켜지는데 아무 일도 안 일어나는" 상태가 생기지 않는다.
//
// 시각을 시·분으로 나눈 이유: 다섯 자동화가 같은 시각이면 티커가 한 번에 하나만 돌리므로
// 나머지가 밀린다. 10분씩 벌려 두면 하루에 골고루 퍼진다.

const CONTROL =
  // 컨트롤 경계는 선만으로 "여기가 입력 영역"을 전달하므로 3:1이 필요하다(`line-strong`).
  // `outline-none`을 붙이지 않는다 — 전역 `:focus-visible`이 2px 아우트라인을 그린다.
  "h-8 cursor-pointer rounded-md border border-line-strong bg-surface px-2 text-xs text-ink focus:border-info";

export function AutoRunSection({
  settings,
  keys,
  /** 이 자동화가 실제로 무엇을 할지 한 줄. 개수·간격은 패널의 다른 항목이 이미 보여준다. */
  summary,
  /** 이 종류의 실행 현황(진행 중·최근 이력·주요 로그). 아직 안 불러왔으면 undefined. */
  status,
}: {
  settings: ServerSettings;
  keys: AutoRunKeys;
  summary: string;
  status?: AutoRunKindStatus;
}) {
  const enabled = settings.bool(keys.enabled);
  const hour = settings.int(keys.hour);
  const minute = settings.int(keys.minute);
  const lastRun = settings.text(keys.lastRun);
  const keyword = keys.keyword ? settings.text(keys.keyword) : "";
  const hourId = `auto-run-hour-${keys.kind}`;
  const minuteId = `auto-run-minute-${keys.kind}`;

  return (
    <div className="rounded-lg border border-line bg-raised p-3">
      <div className="flex items-center gap-1.5">
        <Clock className="h-4 w-4 text-ink-mid" aria-hidden="true" />
        <span className="text-sm font-semibold text-ink">자동실행</span>
      </div>
      <p className="mt-1 text-[11px] leading-snug text-ink-mid">
        켜 두면 매일 정한 시각에 이 패널의 설정값으로 한 번 실행됩니다. 같은 날 두 번 돌지 않습니다.
        다른 자동화가 아직 돌고 있어도 정한 시각에 대기열에 들어가고, 네이버 계정이 비는 순서대로
        시작합니다(계정이 하나라 동시에 두 개는 돌 수 없습니다).
      </p>

      <div className="mt-2 grid gap-2">
        <CheckboxField
          checked={enabled}
          onChange={(next) => {
            void settings.set({ [keys.enabled]: next });
          }}
          title={`매일 자동으로 실행 (${keys.label})`}
          description={summary}
        />

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-ink-mid">실행 시각</span>
          {/* 분은 0~59 전체를 둔다. 5분 단위로 줄이면 저장된 값(예: 7분)을 고를 수 없어
              화면과 실제 실행 시각이 어긋난다. */}
          <select
            id={hourId}
            aria-label={`${keys.label} 자동실행 시각(시)`}
            value={hour}
            onChange={(e) => {
              void settings.set({ [keys.hour]: Number(e.target.value) });
            }}
            className={CONTROL}
          >
            {Array.from({ length: 24 }, (_, i) => (
              <option key={i} value={i}>
                {i}
              </option>
            ))}
          </select>
          <label htmlFor={hourId} className="text-xs text-ink-mid">
            시
          </label>
          <select
            id={minuteId}
            aria-label={`${keys.label} 자동실행 시각(분)`}
            value={minute}
            onChange={(e) => {
              void settings.set({ [keys.minute]: Number(e.target.value) });
            }}
            className={CONTROL}
          >
            {Array.from({ length: 60 }, (_, i) => (
              <option key={i} value={i}>
                {String(i).padStart(2, "0")}
              </option>
            ))}
          </select>
          <label htmlFor={minuteId} className="text-xs text-ink-mid">
            분
          </label>
        </div>

        {keys.keyword && (
          // 검색형 자동화는 실행 직전에 키워드를 새로 뽑는다. 무엇으로 돌았는지 알 수
          // 있어야 결과(하트·댓글이 붙은 글)를 해석할 수 있으므로 화면에 남긴다.
          <p className="text-[11px] text-ink-mid">
            자동실행 키워드:{" "}
            {keyword ? (
              <span className="font-semibold text-ink">{keyword}</span>
            ) : (
              <span>아직 없습니다 — 실행 직전에 실시간 인기 키워드에서 새로 뽑습니다.</span>
            )}
          </p>
        )}

        <p className="tabular text-[11px] text-ink-dim">
          {enabled
            ? `매일 ${hour}시 ${String(minute).padStart(2, "0")}분`
            : "꺼져 있습니다 — 지금은 버튼을 눌러야만 실행됩니다."}
          {lastRun ? ` · 마지막 자동실행 ${lastRun}` : " · 자동실행 기록 없음"}
        </p>

        {/* 시작·완료 시각과 소요 시간, 개수, 주요 로그. 손으로 누른 실행도 같은 표에 남으므로
            자동실행이 꺼져 있어도 보여 준다. */}
        <AutoRunHistory run={status} />
      </div>
    </div>
  );
}

/**
 * 자동실행이 정확히 그 시각에 시작하지 않는 두 이유를 한 줄로 알려준다. 값은 설정 화면에서
 * 바꾸므로 여기서는 **레지스트리 기본값이 아니라 저장된 값**을 읽는다 — 기본값을 적어두면
 * 설정을 바꾼 사용자에게 틀린 안내가 된다.
 */
export function AutoRunTimingNote({ settings }: { settings: ServerSettings }) {
  const tickLabel = settingDef("routine_tick_sec")?.label ?? "";
  return (
    <p className="text-[11px] text-ink-mid">
      자동실행은 {settings.int("routine_tick_sec")}초 간격으로 실행 시각을 확인하고(설정 화면 ·{" "}
      {tickLabel}), 예정 시각이 지나서야 서버가 켜졌으면 {settings.int("auto_run_catch_up_min")}분까지만
      그날 실행을 따라잡습니다. 자동화 하나를 마치면 다음 자동실행 전에 잠시 쉽니다.
    </p>
  );
}
