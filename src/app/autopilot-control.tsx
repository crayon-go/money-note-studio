"use client";

import { useEffect, useRef, useState } from "react";
import { Rocket, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Label, Toggle } from "@/components/ui/field";
import type { AutopilotPreview } from "@/lib/autopilot";

interface AutopilotConfig {
  enabled: boolean;
  hour: number;
  preview?: AutopilotPreview;
}

// 셀렉트 테두리에 `line-strong`을 쓰는 이유는 field.tsx 헤더 주석과 같다 — 컨트롤 경계는
// 선만으로 "여기가 입력 영역"을 전달하므로 3:1이 필요하다. **`outline-none`을 붙이지
// 않는다** — globals.css의 전역 `:focus-visible`이 2px 아우트라인을 그리고, 1px 테두리
// 색 변화만으로는 이 좁은 팝오버 안에서 포커스 위치가 잘 안 보인다.
const CONTROL =
  "h-8 cursor-pointer rounded-md border border-line-strong bg-raised px-2 text-xs text-ink focus:border-info";

// 자동 운전 설정 컨트롤 — 헤더 드롭다운.
// 매일 설정 시각에 [후보 부족 시 추천 → 초안·썸네일 생성 → 자동 검사 → 예약발행]을 사람
// 개입 없이 수행한다. 서버 ticker(instrumentation.ts → autopilot.ts)가 실제 실행을 담당.
//
// **글 업로드 파이프라인만 다룬다.** 하트·댓글·신청 자동실행은 각 자동화 패널
// (이웃 자동화 화면)에서 켠다 — 어떤 값으로 돌지 그 자리에서 보면서 판단하는 항목이다.
export function AutopilotControl() {
  const [open, setOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [cfg, setCfg] = useState<AutopilotConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const actionInFlight = useRef(false);
  const loadInFlight = useRef<Promise<AutopilotConfig | null> | null>(null);

  function loadConfig(): Promise<AutopilotConfig | null> {
    if (loadInFlight.current) return loadInFlight.current;
    setLoading(true);
    setLoadError(null);
    const request = (async () => {
      try {
        const config = await requestConfig();
        setCfg(config);
        return config;
      } catch (error) {
        setLoadError(`설정·실행 현황 조회 실패: ${errorText(error)}`);
        return null;
      } finally {
        setLoading(false);
        loadInFlight.current = null;
      }
    })();
    loadInFlight.current = request;
    return request;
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
    if (actionInFlight.current || loadInFlight.current) return;
    actionInFlight.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const config = await requestConfig({
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      setCfg(config);
    } catch (error) {
      setSaveError(`설정 저장 실패: ${errorText(error)}`);
    } finally {
      setSaving(false);
      actionInFlight.current = false;
    }
  }

  async function prepareConfirm() {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setRunError(null);
    try {
      const fresh = await loadConfig();
      if (!fresh?.preview) return;
      if (fresh.preview.running) {
        setRunError("자동 실행이 이미 진행 중입니다.");
        return;
      }
      setConfirmOpen(true);
    } finally {
      actionInFlight.current = false;
    }
  }

  async function runNow() {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setConfirmOpen(false);
    setRunning(true);
    setNotice(null);
    setRunError(null);
    try {
      const fresh = await loadConfig();
      if (!fresh?.preview) return;
      if (fresh.preview.running) {
        setRunError("자동 실행이 이미 진행 중입니다.");
        return;
      }
      const res = await fetch("/api/autopilot", { method: "POST" });
      const data = (await res.json()) as { started?: boolean; error?: string };
      if (!res.ok || data.started !== true) throw new Error(data.error ?? "실행 시작을 확인하지 못했습니다.");
      setNotice("자동 실행을 백그라운드에서 시작했습니다. 로그·예약 큐에서 진행 상황을 확인하세요.");
      await loadConfig();
    } catch (err) {
      setRunError(errorText(err));
      await loadConfig();
    } finally {
      setRunning(false);
      actionInFlight.current = false;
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
        onClick={() => {
          setOpen(!open);
          if (!open) void loadConfig();
        }}
        disabled={saving || running}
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
          className="absolute top-full right-0 z-40 mt-2 max-h-[80dvh] w-80 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-line bg-overlay p-3 shadow-lg"
          role="dialog"
          aria-label="자동 실행 설정"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-ink">자동 실행 설정</h3>
            <Button variant="ghost" onClick={() => setOpen(false)} aria-label="설정 닫기" className="w-8 px-0">
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
          {[loadError, saveError, runError].filter(Boolean).map((error) => (
            <p key={error} className="mb-2 text-xs text-fail-fg" role="alert">{error}</p>
          ))}
          <Button variant="ghost" size="sm" disabled={loading || saving || running} onClick={() => void loadConfig()}>
            {loading ? "현황 확인 중..." : "현황 새로고침"}
          </Button>
          {!cfg ? (
            <p className="py-3 text-center text-[11px] text-ink-mid" role="status">
              {loading ? "불러오는 중..." : "설정을 불러오지 못했습니다. 다시 조회해주세요."}
            </p>
          ) : (
            <div className="space-y-3">
              <Toggle
                checked={cfg.enabled}
                disabled={saving || loading || running}
                onChange={(checked) => patch({ enabled: checked })}
                label="자동 실행 켜기"
                className="rounded-md border border-line p-2.5"
              />

              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="autopilot-hour">실행 시각</Label>
                <select
                  id="autopilot-hour"
                  value={cfg.hour}
                  disabled={saving || loading || running}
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

              {/* 만들 개수를 여기서 입력하지 않는다 — 하루 발행 건수(발행 설정)에서 다음
                  발행일에 이미 잡힌 예약을 뺀 만큼을 만든다. 같은 숫자를 두 자리에서 고칠 수
                  있으면 어느 쪽이 실제 발행량인지 알 수 없다. 대신 그 계산 결과를 읽기 전용으로
                  보여 준다 — 지금 누르면 몇 개가 나가는지가 판단에 필요한 정보다.
                  사람 검토를 기다리지는 않지만 자동 검사는 통과해야 한다. */}
              <div className="rounded-md border border-line bg-raised p-2.5 text-[11px] leading-snug text-ink-mid">
                <span className="font-semibold text-ink">생성 개수는 하루 발행 건수를 따릅니다.</span>
                <div className="mt-1">{targetLine(cfg.preview)}</div>
                <div className="mt-1">사람 확인 없이 진행하지만 자동 검사·슬롯 배정을 통과한 글만 예약합니다. 빈자리를 모두 채우거나 등록 성공을 보장하지 않습니다.</div>
              </div>

              {cfg.preview && <AutopilotPreviewBox preview={cfg.preview} />}

              <Button
                variant="success"
                size="md"
                onClick={() => void prepareConfirm()}
                disabled={running || saving || loading || !cfg.preview || cfg.preview.running}
                className="w-full"
              >
                {running ? "실행 시작 중..." : cfg.preview?.running ? "자동 실행 진행 중" : "지금 1회 실행"}
              </Button>
              {notice && (
                // 시작 성공은 상태 안내, 오류는 위쪽 alert에서 따로 알린다.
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
        description="사람 확인 없이 진행합니다. 아래 건수는 상한이며 자동 검사·예약 슬롯·계정 상태에 따라 보류되거나 줄어들 수 있습니다."
        footer={
          <>
            <Button variant="outline" size="md" onClick={() => setConfirmOpen(false)}>
              취소
            </Button>
            {/* 사람 확인 없이 네이버에 예약하므로 대외 동작의 무게를 유지한다. */}
            <Button variant="danger" size="md" onClick={runNow} disabled={running || saving || loading || !cfg?.preview || cfg.preview.running}>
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
                      <span className="tabular shrink-0 font-mono text-ink-mid">최대 {step.count}건</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-ink-mid">현재 즉시 처리할 작업이 적습니다.</p>
            )}
          </div>
          {cfg?.preview && <p className="text-xs leading-relaxed text-ink-mid">
            기존 대기 {cfg.preview.selectedQueuedIds.length}건 선택, 새 추천 최대 {cfg.preview.newRecommendationUpperBound}건.
            제작 중·검토 글 {cfg.preview.pipelineReserved}건은 자리를 유지합니다.
            자동 복구는 전체 단계 합쳐 최대 {cfg.preview.recoveryLimit}편,
            기존 미등록 예약 {cfg.preview.pendingRegistrations}건을 포함해 등록 처리는 최대 {cfg.preview.registerPerRun}건입니다.
          </p>}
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

// 다음 발행일 빈자리 문장. 미리보기가 아직 안 왔으면 근거를 만들지 않고 계산 중이라고만 한다 —
// 여기서 하루 건수를 추측해 보여주면 실제 발행량과 다른 숫자가 화면에 남는다.
function targetLine(preview?: AutopilotPreview): string {
  if (!preview) return "다음 발행일 빈자리를 계산합니다.";
  if (preview.nextPublishDay === null) return "조회 범위 안에 발행일이 없습니다(발행 설정 확인).";
  return `${preview.nextPublishDay} 하루 ${preview.dailyPublishCount}건 중 ${preview.nextDayTaken}건 예약됨 → 빈자리 ${preview.nextDayOpen}건. 제작 중·검토 글 ${preview.pipelineReserved}건을 빼고 새 제작 상한을 정합니다.`;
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
        {/* "후보"(파이프라인 전체 수) 대신 **빈자리**를 세운다 — 이제 이 숫자가 이번 실행이
            몇 개를 만들지 정하는 값이다. 후보 수는 최소 후보 설정이 있던 시절의 기준이었다. */}
        <PreviewStat label="빈자리" value={preview.nextDayOpen} />
        <PreviewStat label="대기" value={preview.queued} />
        <PreviewStat label="검토" value={preview.review} />
        <PreviewStat label="예약대기" value={preview.reviewDone} />
        <PreviewStat label="미등록 예약" value={preview.pendingRegistrations} />
        <PreviewStat label="등록 처리 상한" value={preview.registerPerRun} />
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
                <span className="tabular font-mono">{step.enabled ? `최대 ${step.count}건` : "현재 대상 없음"}</span>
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function requestConfig(init?: RequestInit): Promise<AutopilotConfig> {
  const response = await fetch("/api/autopilot", { ...init, cache: "no-store" });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error ?? `요청 실패 (HTTP ${response.status})`);
  if (typeof data?.enabled !== "boolean" || !Number.isInteger(data?.hour) ||
      typeof data?.preview?.running !== "boolean" || !Array.isArray(data.preview.plan)) {
    throw new Error("설정·실행 현황 응답을 확인할 수 없습니다.");
  }
  return data;
}
