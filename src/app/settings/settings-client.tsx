"use client";

import Link from "next/link";
import { useState } from "react";
import { AlertTriangle, ArrowLeft, RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  SETTING_GROUP_LABELS,
  SETTING_GROUP_ORDER,
  validateSettingInput,
  visibleSettingDefs,
  type SettingDef,
  type SettingGroup,
  type SettingValue,
} from "@/lib/settings-registry";
import { useServerSettings, type ServerSettings } from "../use-server-settings";
import { NaverCredentialCard } from "./naver-credential-card";

// 설정 화면.
//
// 항목을 이 파일에 나열하지 않는다 — `visibleSettingDefs()`를 group으로 묶어 그린다.
// 레지스트리에 항목을 추가하면 여기 자동으로 나타나고, 라벨·경계·도움말·경고 배지가
// 서버가 실제로 쓰는 정의와 어긋날 수 없다.
//
// 경계 검사도 서버와 **같은 함수**(`validateSettingInput`)로 한다. UI가 자체 검사 로직을
// 따로 갖고 있으면 통과했는데 서버가 거부하는(또는 반대의) 조합이 생긴다.

const GROUP_HELP: Partial<Record<SettingGroup, string>> = {
  publish: "예약은 다음날부터 잡힙니다. 발행 가능 시간대를 하루 발행 개수만큼 균등 분할하고, 각 구간에서 시각 하나를 고릅니다.",
  neighbor_request:
    "네이버 서로이웃 신청은 계정당 하루 100명이 한도입니다. 이 앱은 하루 누적으로 자르지 않으니, 같은 날 여러 번 돌릴 때는 1회 신청 개수를 합쳐 보세요.",
  neighbor_comment: "댓글은 이웃 자동화 중 스팸 판정 위험이 가장 큽니다. 개수를 올릴 때는 간격도 함께 올리세요.",
  ticker: "이 그룹의 값은 서버가 부팅할 때 한 번 읽습니다. 바꾼 뒤에는 개발 서버를 재시작해야 적용됩니다.",
};

export default function SettingsClient({ initialValues }: { initialValues: Record<string, SettingValue> }) {
  const settings = useServerSettings(initialValues);
  const defs = visibleSettingDefs();

  return (
    <div className="min-h-screen bg-canvas text-ink">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto max-w-4xl px-6 py-4">
          <Link
            href="/"
            className="mb-2 inline-flex items-center gap-1 text-xs text-ink-mid transition-colors duration-150 hover:text-ink"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> 발행 스튜디오로 돌아가기
          </Link>
          <h1 className="text-xl font-black tracking-tight text-ink">설정</h1>
          <p className="text-sm text-ink-mid">
            발행량·이웃 개수·간격·상한을 여기서 정합니다. 수동 실행·일일 루틴·자동 운전이 모두 이 값을 읽습니다.
          </p>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-6 py-6">
        {/* 이 래퍼에 `role="status"`를 걸지 않는다 — 안쪽 오류 문단이 이미 `role="alert"`다.
            둘 다 라이브 영역이면 저장 실패 한 번에 스크린리더가 정중한 알림과 강한 알림을
            **두 번** 읽는다. 상태별로 필요한 역할만 각 문단에 준다. */}
        <div className="sticky top-0 z-10 -mx-6 mb-4 bg-canvas/90 px-6 py-2 backdrop-blur">
          {settings.error ? (
            <p
              className="rounded-md border border-fail/40 bg-fail/10 px-3 py-2 text-xs font-semibold text-fail-fg"
              role="alert"
            >
              {settings.error}
            </p>
          ) : settings.saving ? (
            <p className="text-xs text-ink-mid" role="status" aria-live="polite">
              저장 중…
            </p>
          ) : (
            // 안내 문구는 화면을 열 때부터 늘 같은 값이라 라이브 영역이 아니다.
            <p className="text-xs text-ink-mid">값을 바꾸면 곧바로 저장됩니다.</p>
          )}
        </div>

        <div className="space-y-6">
          {/* 자격증명 카드는 레지스트리 항목이 **아니다** — `settings` 테이블에 넣으면
              비밀번호가 평문으로 DB에 앉고 GET /api/settings 응답에 실려 나간다. 전용
              암호화 저장소(`naver-credentials.ts`)를 쓰는 별개 카드로 맨 위에 둔다.
              위치가 맨 위인 이유: 이게 비어 있으면 아래 수치를 아무리 맞춰도 세션 만료
              시점부터 자동화 전체가 멈춘다(선행 조건이다). */}
          <NaverCredentialCard />

          {SETTING_GROUP_ORDER.map((group) => {
            const groupDefs = defs.filter((def) => def.group === group);
            if (groupDefs.length === 0) return null;
            return (
              // `<section>`으로 감싸지 않는다 — `section`은 접근 가능한 이름이 있을 때만
              // region 랜드마크가 되고, 여기는 `CardTitle`이 그리는 `<h2>`가 이미 문서
              // 개요를 만든다. 이름 없는 section을 겹치면 마크업만 늘고 얻는 게 없다.
              <Card key={group}>
                {/* `CardHeader`의 기본은 `flex justify-between`(제목 왼쪽·버튼 오른쪽)인데
                    여기는 제목 아래 설명이 이어지는 세로 배치라 `block`으로 덮는다. */}
                <CardHeader className="block pb-2">
                  <CardTitle className="text-base">{SETTING_GROUP_LABELS[group]}</CardTitle>
                  {GROUP_HELP[group] && <CardDescription className="text-xs">{GROUP_HELP[group]}</CardDescription>}
                </CardHeader>
                <CardContent>
                  <div className="divide-y divide-line">
                    {groupDefs.map((def) => (
                      <SettingRow key={def.key} def={def} settings={settings} />
                    ))}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      </main>
    </div>
  );
}

function SettingRow({ def, settings }: { def: SettingDef; settings: ServerSettings }) {
  // 입력 중인 문자열. null이면 서버 값을 그대로 보여준다. 타이핑 도중 매 글자를 검증하면
  // "10"을 지우고 "20"을 쓰는 동안 빈 문자열이 오류로 뜬다.
  const [draft, setDraft] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const helpId = `${def.key}-help`;
  const errorId = `${def.key}-error`;
  const isDefault =
    def.type === "int"
      ? settings.int(def.key) === Number(def.default)
      : def.type === "bool"
        ? settings.bool(def.key) === Boolean(def.default)
        : settings.text(def.key) === String(def.default);

  async function commit(value: SettingValue) {
    // 서버와 같은 함수로 먼저 막는다 — 경계를 벗어난 값이 왕복하고 되돌려지는 대신
    // 입력창 옆에서 바로 이유를 본다.
    const check = validateSettingInput(def, value);
    if (!check.ok) {
      setLocalError(check.error);
      return;
    }
    setLocalError(null);
    await settings.set({ [def.key]: value });
    // 성공·실패 모두 draft를 놓는다. 성공하면 서버 값이 곧 입력값이고, 실패하면 훅이
    // 값을 되돌리므로 draft를 남기면 저장되지 않은 숫자가 화면에 계속 남는다.
    setDraft(null);
  }

  return (
    <div className="flex flex-wrap items-start justify-between gap-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <label htmlFor={def.key} className="text-sm font-semibold text-ink">
            {def.label}
          </label>
          {/* "사고 이력"은 `fail`이 아니라 `warn`이다 — 값이 지금 잘못됐다는 뜻이 아니고
              **올릴 때 조심하라**는 경고다. `fail`(빨강)로 두면 기본값 상태에서도 설정이
              깨져 있는 것처럼 읽힌다. */}
          {def.danger && (
            <Badge tone="warn" className="gap-1 rounded">
              <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
              사고 이력
            </Badge>
          )}
          {def.restartRequired && (
            <Badge tone="neutral" className="rounded">
              재시작 필요
            </Badge>
          )}
        </div>
        <p id={helpId} className="mt-1 text-xs leading-relaxed text-ink-mid">
          {def.help ? `${def.help} ` : ""}
          {/* 경계·기본값은 도움말보다 한 단 물러나야 하지만 `ink-dim`은 플레이스홀더 전용
              토큰으로 남겨 뒀다(card.tsx 주석 — 라이트에서는 대비는 통과하지만 "아직
              입력 안 된 값"과 위계가 겹친다). 색을 더 낮추는 대신 `font-mono`로 질감을
              달리해 층을 만든다 — 숫자 범위라 등폭이 오히려 읽기 좋다. */}
          <span className="tabular font-mono">
            {def.type === "int" && def.min !== undefined && def.max !== undefined
              ? `${def.min}~${def.max}${def.unit ?? ""} · 기본 ${def.default}${def.unit ?? ""}`
              : def.multiline
                ? // 여러 줄 기본값을 여기 펼치면 도움말이 항목보다 길어진다. 오른쪽 되돌리기 버튼으로 복원한다.
                  "기본값은 되돌리기 버튼으로 복원"
                : `기본 ${def.type === "bool" ? (def.default ? "켬" : "끔") : def.default === "" ? "(비움)" : def.default}`}
          </span>
        </p>
        {localError && (
          <p id={errorId} className="mt-1 text-xs font-semibold text-fail-fg" role="alert">
            {localError}
          </p>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {def.type === "bool" ? (
          // 공용 `Toggle`을 쓰지 않는다 — 그건 라벨·설명을 스위치 오른쪽에 직접 렌더하는데
          // 이 행은 라벨과 도움말이 **왼쪽 열**에 이미 있다. 네이티브 체크박스에 `accent-*`를
          // 주면 고대비·강제 색 모드에서 OS가 알아서 처리한다(field.tsx 주석과 같은 이유).
          <input
            id={def.key}
            type="checkbox"
            checked={settings.bool(def.key)}
            aria-describedby={helpId}
            onChange={(e) => void commit(e.target.checked)}
            className="h-5 w-5 cursor-pointer accent-accent"
          />
        ) : def.type === "int" ? (
          // 포커스 링을 **바깥 래퍼에** 그린다. 안쪽 input에 두면 `overflow-hidden`이
          // 아우트라인을 잘라 단위 칸 쪽 절반이 사라진다. 래퍼 자신의 아우트라인은
          // `overflow-hidden`의 클리핑 대상이 아니라 온전히 그려진다.
          <div className="flex items-center overflow-hidden rounded-md border border-line-strong bg-raised focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-info">
            <input
              id={def.key}
              type="number"
              inputMode="numeric"
              value={draft ?? settings.int(def.key)}
              min={def.min}
              max={def.max}
              aria-describedby={localError ? `${helpId} ${errorId}` : helpId}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={(e) => void commitInt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void commitInt((e.target as HTMLInputElement).value);
              }}
              className="tabular w-24 bg-transparent px-3 py-2 text-right font-mono text-sm text-ink outline-none"
            />
            {def.unit && (
              <span className="border-l border-line-strong bg-surface px-2 py-2 text-xs text-ink-mid">
                {def.unit}
              </span>
            )}
          </div>
        ) : def.multiline ? (
          // 여러 줄 값은 Enter가 줄바꿈이어야 하므로 onKeyDown 커밋을 걸지 않는다.
          // 포커스를 벗어날 때만 저장한다.
          <textarea
            id={def.key}
            rows={5}
            value={draft ?? settings.text(def.key)}
            aria-describedby={localError ? `${helpId} ${errorId}` : helpId}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={(e) => void commit(e.target.value)}
            className="w-80 resize-y rounded-md border border-line-strong bg-raised px-3 py-2 font-mono text-xs leading-relaxed text-ink focus:border-info"
          />
        ) : (
          <input
            id={def.key}
            type="text"
            value={draft ?? settings.text(def.key)}
            aria-describedby={localError ? `${helpId} ${errorId}` : helpId}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={(e) => void commit(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commit((e.target as HTMLInputElement).value);
            }}
            className="w-48 rounded-md border border-line-strong bg-raised px-3 py-2 text-sm text-ink focus:border-info"
          />
        )}
        {/* 되돌리기는 값을 지우는 동작이지만 `danger`를 쓰지 않는다 — 복원 대상이 항상
            레지스트리 기본값이라 잃는 것이 사용자가 방금 넣은 한 값뿐이고, 설정 화면에
            빨강 버튼이 항목마다 늘어서면 어느 것이 위험한 설정인지("사고 이력" 배지)
            구분이 안 된다. */}
        <Button
          variant="outline"
          onClick={() => {
            setDraft(null);
            void commit(def.default);
          }}
          disabled={isDefault}
          aria-label={`${def.label} 기본값으로 되돌리기`}
          title={
            def.multiline
              ? "기본값으로 되돌리기"
              : `기본값(${def.type === "bool" ? (def.default ? "켬" : "끔") : def.default === "" ? "비움" : def.default})으로 되돌리기`
          }
          className="w-8 px-0"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );

  // 빈 입력은 저장 대상이 아니다 — 지우고 다시 쓰는 중일 뿐이므로 서버 값으로 되돌린다.
  function commitInt(raw: string) {
    if (raw.trim() === "") {
      setDraft(null);
      setLocalError(null);
      return;
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) {
      setLocalError(`${def.label}은(는) 숫자여야 합니다.`);
      return;
    }
    return commit(Math.floor(n));
  }
}
