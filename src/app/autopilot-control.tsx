"use client";

import { useEffect, useState } from "react";
import { Rocket, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Label, NumberField, Toggle } from "@/components/ui/field";

interface AutopilotConfig {
  enabled: boolean;
  hour: number;
  minCandidates: number;
  skipReview: boolean;
  neighborBoost: number;
  preview?: AutopilotPreview;
}

interface AutopilotPreview {
  running: boolean;
  publishCandidates: number;
  queued: number;
  review: number;
  reviewDone: number;
  scheduled: number;
  lowQualityReview: number;
  metricsCoverage: number;
  measuredPosts: number;
  publishedWithUrl: number;
  warnings: string[];
  nextSteps: string[];
  plan: AutopilotPlanStep[];
}

interface AutopilotPlanStep {
  type: string;
  label: string;
  count: number;
  enabled: boolean;
  detail: string;
  warnings: string[];
}

// 셀렉트 테두리에 `line-strong`을 쓰는 이유는 field.tsx 헤더 주석과 같다 — 컨트롤 경계는
// 선만으로 "여기가 입력 영역"을 전달하므로 3:1이 필요하다. **`outline-none`을 붙이지
// 않는다** — globals.css의 전역 `:focus-visible`이 2px 아우트라인을 그리고, 1px 테두리
// 색 변화만으로는 이 좁은 팝오버 안에서 포커스 위치가 잘 안 보인다.
const CONTROL =
  "h-8 cursor-pointer rounded-md border border-line-strong bg-raised px-2 text-xs text-ink focus:border-info";

// 자동 운전 설정 컨트롤 — 헤더 드롭다운.
// 매일 설정 시각에 [후보 부족 시 추천 → 초안·썸네일 생성 → (검수 스킵) → 예약발행 → 이웃 하트]를
// 사람 개입 없이 수행한다. 서버 ticker(instrumentation.ts → autopilot.ts)가 실제 실행을 담당.
export function AutopilotControl() {
  const [open, setOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [cfg, setCfg] = useState<AutopilotConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function loadConfig() {
    try {
      const res = await fetch("/api/autopilot", { cache: "no-store" });
      if (res.ok) setCfg((await res.json()) as AutopilotConfig);
    } catch {
      // 무시
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(loadConfig, 0);
    return () => window.clearTimeout(timer);
  }, []);

  // Esc로 드롭다운을 닫는다. 확인 모달이 열려 있을 때는 무시한다 — 네이티브 `<dialog>`가
  // Esc를 먼저 처리하는데 여기서도 닫으면 모달 하나 닫으려다 패널까지 사라진다.
  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !confirmOpen) setOpen(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, confirmOpen]);

  async function patch(next: Partial<AutopilotConfig>) {
    setSaving(true);
    try {
      const res = await fetch("/api/autopilot", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      if (res.ok) setCfg((await res.json()) as AutopilotConfig);
    } catch {
      // 무시
    } finally {
      setSaving(false);
    }
  }

  async function runNow() {
    setConfirmOpen(false);
    if (running) return;
    setRunning(true);
    setNotice(null);
    try {
      const res = await fetch("/api/autopilot", { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.ok) setNotice("자동 실행을 백그라운드에서 시작했습니다. 로그·예약 큐에서 진행 상황을 확인하세요.");
      else setNotice(data.error ?? "실행 시작 실패");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
      void loadConfig();
    }
  }

  const enabled = cfg?.enabled ?? false;
  const enabledSteps = cfg?.preview?.plan.filter((step) => step.enabled) ?? [];
  const previewWarnings = cfg?.preview?.warnings ?? [];

  return (
    <div className="relative">
      {/* 자동 실행 ON은 **시스템 상태**다. 이 팔레트에서 초록은 시스템 상태 전용이므로
          `success`가 정확하다(시장 색 빨강·파랑과 겹치지 않는다). OFF는 `outline`으로
          두어 헤더의 다른 보조 버튼들과 같은 무게를 갖게 한다. */}
      <Button
        variant={enabled ? "success" : "outline"}
        size="md"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="자동 실행 — 매일 추천·생성·예약 등록"
      >
        <Rocket className={cn("h-3.5 w-3.5", enabled && "animate-pulse")} aria-hidden="true" />
        {enabled ? `자동 실행 ON · ${cfg?.hour ?? 0}시` : "자동 실행"}
      </Button>
      {open && (
        // 부유 레이어라 `overlay`를 쓴다 — `surface`로 두면 뒤쪽 카드와 같은 톤이라
        // 경계가 사라진다(batch-draft-button 팝오버와 같은 판단).
        <div
          className="absolute top-full right-0 z-40 mt-2 w-80 rounded-xl border border-line bg-overlay p-3 shadow-lg"
          role="dialog"
          aria-label="자동 실행 설정"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-ink">자동 실행 설정</h3>
            <Button variant="ghost" onClick={() => setOpen(false)} aria-label="설정 닫기" className="w-8 px-0">
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
          {!cfg ? (
            <p className="py-3 text-center text-[11px] text-ink-mid" role="status">
              불러오는 중...
            </p>
          ) : (
            <div className="space-y-3">
              <Toggle
                checked={cfg.enabled}
                disabled={saving}
                onChange={(checked) => patch({ enabled: checked })}
                label="자동 실행 켜기"
                className="rounded-md border border-line p-2.5"
              />

              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="autopilot-hour">실행 시각</Label>
                <select
                  id="autopilot-hour"
                  value={cfg.hour}
                  disabled={saving}
                  onChange={(e) => patch({ hour: Number(e.target.value) })}
                  className={CONTROL}
                >
                  {Array.from({ length: 24 }, (_, i) => (
                    <option key={i} value={i}>
                      {i}시
                    </option>
                  ))}
                </select>
              </div>

              {/* `NumberField`로 바꾸면서 **PATCH 시점이 blur/Enter로 늦춰진다.** 전에는
                  글자 하나 지울 때마다 값이 0으로 튀며 서버에 저장됐다(예: "10"에서 "1"을
                  지우는 순간 빈 문자열 → 0 저장). 자동 실행 수치는 그 사이에 티커가 읽을
                  수 있으므로 중간값이 저장되지 않는 편이 안전하다. */}
              <NumberField
                label="발행 후보 최소 개수"
                value={cfg.minCandidates}
                min={0}
                disabled={saving}
                onChange={(value) => patch({ minCandidates: value })}
                help="부족하면 자동 추천으로 채웁니다."
              />

              <NumberField
                label="발행 후 이웃 하트 수"
                value={cfg.neighborBoost}
                min={0}
                suffix="건"
                disabled={saving}
                onChange={(value) => patch({ neighborBoost: value })}
                help="발행 후 이웃 새 글에 하트를 남깁니다. 0이면 실행하지 않습니다."
              />

              {/* 공용 `CheckboxField`를 쓰지 않는다 — 그건 선택 상태를 `accent`(초록)로
                  칠하는데, 이 항목은 켜는 것이 **위험한 방향**이다. 초록으로 칠하면
                  "정상 설정"으로 읽힌다. `fail` 알파 배경으로 두고 텍스트는 `fail-fg`를
                  쓴다(원색 #DC2626은 본문 대비 미달 — globals.css 주석). */}
              <label className="flex cursor-pointer items-start gap-2 rounded-md border border-fail/40 bg-fail/10 p-2.5 text-xs">
                <input
                  type="checkbox"
                  checked={cfg.skipReview}
                  disabled={saving}
                  onChange={(e) => patch({ skipReview: e.target.checked })}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-fail"
                />
                <span className="min-w-0">
                  <span className="block font-semibold text-fail-fg">검토 없이 예약 등록</span>
                  <span className="mt-0.5 block text-[10px] leading-snug text-fail-fg/80">
                    생성된 글이 사람 확인 없이 예약됩니다. 품질 확인이 필요한 경우 끄세요.
                  </span>
                </span>
              </label>

              {cfg.preview && <AutopilotPreviewBox preview={cfg.preview} />}

              <Button
                variant="success"
                size="md"
                onClick={() => setConfirmOpen(true)}
                disabled={running}
                className="w-full"
              >
                {running ? "실행 시작 중..." : "지금 1회 실행"}
              </Button>
              {notice && (
                // 실행 시작 성공과 실패가 같은 자리에 나온다. 성공마다 스크린리더를 끊을
                // 이유는 없으므로 `alert`가 아니라 `status`로 둔다.
                <p className="text-[10px] leading-snug text-ink-mid" role="status" aria-live="polite">
                  {notice}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {/* 네이티브 `confirm()`을 공용 `Dialog`로 바꿨다. 실행 계획이 여러 줄 목록이라
          `\n- `으로 이어 붙인 문자열은 OS 대화상자에서 읽기 어렵고, 스크린리더도 목록으로
          읽지 못한다. */}
      <Dialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title="지금 자동 실행을 1회 시작할까요?"
        description={
          cfg?.skipReview
            ? "검토 없이 예약 등록이 켜져 있어 생성된 글이 사람 확인 없이 네이버에 예약됩니다."
            : "생성까지만 진행하고 예약 등록 전 검토 단계에서 멈춥니다."
        }
        footer={
          <>
            <Button variant="outline" size="md" onClick={() => setConfirmOpen(false)}>
              취소
            </Button>
            {/* 검토 스킵이 켜져 있으면 되돌리기 어려운 대외 동작(네이버 예약)이 되므로
                `danger`로 무게를 올린다. 꺼져 있으면 검토 단계에서 멈추므로 평범한 실행이다. */}
            <Button variant={cfg?.skipReview ? "danger" : "default"} size="md" onClick={runNow}>
              지금 실행
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <div className="mb-1 text-xs font-bold text-ink">실행 예정</div>
            {enabledSteps.length > 0 ? (
              <ul className="space-y-0.5 text-xs">
                {enabledSteps.map((step) => (
                  <li key={step.type} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-ink">{step.label}</span>
                    {step.count > 0 && (
                      <span className="tabular shrink-0 font-mono text-ink-mid">{step.count}건</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-ink-mid">현재 즉시 처리할 작업이 적습니다.</p>
            )}
          </div>
          {previewWarnings.length > 0 && (
            // 확인 모달 안의 주의사항은 **사용자가 지금 판단해야 하는 정보**라 `role="alert"`를
            // 준다. 모달이 열리는 순간에만 발화하므로 반복 방해가 없다.
            <div
              className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-xs leading-relaxed text-warn-fg"
              role="alert"
            >
              <div className="mb-1 font-bold">주의</div>
              {previewWarnings.map((warning) => (
                <div key={warning}>- {warning}</div>
              ))}
            </div>
          )}
        </div>
      </Dialog>
    </div>
  );
}

function AutopilotPreviewBox({ preview }: { preview: AutopilotPreview }) {
  return (
    <div className="rounded-lg border border-line bg-raised p-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-bold text-ink">실행 미리보기</span>
        {/* 실행 중은 `info`(파랑)다. `ok`(초록)를 쓰면 "성공"으로 읽히는데 아직 끝나지
            않았다(neighbors 개요 타일과 같은 판단). */}
        <Badge tone={preview.running ? "info" : "neutral"}>{preview.running ? "실행 중" : "대기"}</Badge>
      </div>
      {/* 공용 `StatTile`을 쓰지 않는다 — 그건 값이 24px인 KPI 타일이라 한 줄에 4개가
          놓이는 페이지 폭을 전제한다. 여기는 320px 팝오버에 6개를 3열로 넣어야 해서
          타일 하나가 그 폭을 다 먹는다. 대신 같은 규칙(라벨 `ink-mid` · 값 `tabular
          font-mono`)만 지킨다. */}
      <div className="grid grid-cols-3 gap-1.5 text-center text-[10px]">
        <PreviewStat label="후보" value={preview.publishCandidates} />
        <PreviewStat label="대기" value={preview.queued} />
        <PreviewStat label="검토" value={preview.review} />
        <PreviewStat label="예약대기" value={preview.reviewDone} />
        <PreviewStat label="예약됨" value={preview.scheduled} />
        <PreviewStat label="성과" value={`${preview.metricsCoverage}%`} />
      </div>
      {preview.plan?.length > 0 ? (
        <div className="mt-2 space-y-1.5">
          {preview.plan.map((step) => (
            <div
              key={step.type}
              className={cn(
                "rounded-md p-2 text-[10px] leading-relaxed",
                // 스킵된 단계는 **아래로** 내린다(`line-soft`). 다크에서 쓴 `surface/50`은
                // 라이트에서 부모 `raised`와 1.05:1까지 붙어 활성/스킵 구분이 사라진다 —
                // 흰색 위로는 알파를 낮출수록 배경색으로 수렴하기 때문이다. `line-soft`로
                // 내리면 활성 타일(`surface`) 대비 1.23:1로 두 상태가 눈에 갈린다.
                // 글자는 `ink-mid`(line-soft에서 6.15:1) — 10px 글씨라 대비를 더 못 낮춘다.
                step.enabled ? "bg-surface text-ink" : "bg-line-soft text-ink-mid"
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold">{step.label}</span>
                <span className="tabular font-mono">{step.enabled ? `${step.count}건` : "스킵"}</span>
              </div>
              <div className="mt-0.5">{step.detail}</div>
              {step.warnings.map((warning) => (
                <div key={warning} className="mt-0.5 text-warn-fg">
                  주의: {warning}
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : (
        preview.nextSteps.length > 0 && (
          <div className="mt-2 rounded-md bg-surface p-2 text-[10px] leading-relaxed text-ink-mid">
            <div className="mb-1 font-bold text-ink">예상 작업</div>
            {preview.nextSteps.map((step) => (
              <div key={step}>- {step}</div>
            ))}
          </div>
        )
      )}
      {preview.warnings.length > 0 && (
        // 패널을 열 때마다 보이는 정보라 `role="alert"`를 붙이지 않는다 — 실행을 누르면
        // 확인 모달이 같은 내용을 alert로 다시 알린다.
        <div className="mt-2 rounded-md border border-warn/40 bg-warn/10 p-2 text-[10px] leading-relaxed text-warn-fg">
          <div className="mb-1 font-bold">주의</div>
          {preview.warnings.map((warning) => (
            <div key={warning}>- {warning}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function PreviewStat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-md bg-surface px-1.5 py-2">
      <div className="tabular font-mono font-bold text-ink">{value}</div>
      <div className="mt-0.5 text-ink-mid">{label}</div>
    </div>
  );
}
