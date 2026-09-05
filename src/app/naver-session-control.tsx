"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { KeyRound, Settings, ShieldAlert, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Label } from "@/components/ui/field";
import { useNaverCredentials, type CredentialTone } from "./use-naver-credentials";

// 상태 점 색. **초록을 쓰는 게 맞는 자리다** — 세션 정상은 시장 방향이 아니라 시스템
// 상태이고, 이 팔레트에서 초록은 정확히 그 용도로 예약돼 있다(globals.css 주석).
const DOT_TONES: Record<CredentialTone, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  idle: "bg-ink-dim",
};

// 상태 점은 장식이 아니라 정보다. 그런데 `ok`와 `idle`은 버튼 문구가 둘 다 "네이버 세션"이라
// **색 말고는 구분이 없다.** 스크린리더용 문구를 함께 넣어 색에만 의존하지 않게 한다.
const DOT_LABELS: Record<CredentialTone, string> = {
  ok: "세션 준비됨",
  warn: "확인 필요",
  idle: "자격증명 미저장",
};

// 트리거 버튼 색. `Button`에 warn 변형이 없다 — 파괴적이지도 성공도 아닌 "주의" 상태
// 버튼이 이 프로젝트에 여기 하나뿐이라 변형을 늘리는 대신 `outline` 위에 덮어쓴다.
// (`cn`이 twMerge라 `outline`의 `hover:bg-raised`는 뒤 클래스로 대체된다.)
const TRIGGER_TONES: Record<CredentialTone, string> = {
  ok: "border-ok/40 bg-ok/15 text-ok-fg hover:bg-ok/25",
  warn: "border-warn/40 bg-warn/15 text-warn-fg hover:bg-warn/25",
  idle: "",
};

// 네이버 세션/자격증명 헤더 컨트롤.
// 헤더의 모니터링 그룹에 들어가는 단일 진입점으로, (1)자격증명 저장 (2)삭제
// (3)지금 재로그인을 한 드롭다운에서 처리한다. autopilot-control.tsx의 드롭다운 패턴을 모사.
//
// 상태·fetch·검증은 전부 `useNaverCredentials`에 있다 — 설정 화면 카드
// (`settings/naver-credential-card.tsx`)와 **같은 훅**이라 한쪽만 고쳐질 수 없다.
// 여기 남는 건 팝오버 껍데기와 색 매핑뿐이다.
// ※ 비밀번호는 입력 즉시 PUT으로만 전송하고 저장 후 state에서 비운다 — 화면·GET에 다시 노출되지 않는다.
export function NaverSessionControl() {
  const ctl = useNaverCredentials();
  const [open, setOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Esc로 드롭다운을 닫는다. 삭제 확인 모달이 열려 있을 때는 무시한다 — 네이티브
  // `<dialog>`가 Esc를 먼저 처리하는데 여기서도 닫으면 모달 하나 닫으려다 패널까지 사라진다.
  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !confirmDelete) setOpen(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, confirmDelete]);

  // 헤더 버튼 라벨은 **잠금일 때만** 바꾼다. 백오프 대기는 사람이 누르면 건너뛰므로
  // "재로그인 대기"라고 적으면 지금 할 수 있는 일을 못 하는 것처럼 보인다.
  // 보호조치는 잠금 중에서도 조치가 다른 상태라 라벨을 따로 쓴다 — "재로그인 잠김"으로
  // 뭉치면 사용자는 자격증명을 다시 저장하려 들고, 그건 이 상태에서 정확히 하지 말아야 하는
  // 행동이다(자격증명 재저장은 보호조치 홀드를 풀지 않는다).
  const buttonLabel = !ctl.saved
    ? "네이버 세션"
    : ctl.protectionText
      ? "계정 보호조치"
      : ctl.lockedText
        ? "재로그인 잠김"
        : "네이버 세션";

  return (
    <div className="relative">
      <Button
        variant="outline"
        size="md"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={TRIGGER_TONES[ctl.tone]}
        title="네이버 로그인 자격증명·세션 관리"
      >
        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", DOT_TONES[ctl.tone])} aria-hidden="true" />
        <span className="sr-only">{DOT_LABELS[ctl.tone]} · </span>
        <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
        {buttonLabel}
      </Button>
      {open && (
        // 부유 레이어라 `overlay`를 쓴다 — `surface`로 두면 뒤쪽 카드와 같은 톤이라
        // 경계가 사라진다(autopilot-control 팝오버와 같은 판단).
        <div
          className="absolute top-full right-0 z-40 mt-2 w-80 rounded-xl border border-line bg-overlay p-3 shadow-lg"
          role="dialog"
          aria-label="네이버 로그인"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-ink">네이버 로그인</h3>
            <Button
              variant="ghost"
              onClick={() => setOpen(false)}
              aria-label="네이버 로그인 설정 닫기"
              className="w-8 px-0"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>

          <div className="space-y-3">
            {/* 현재 저장 상태 */}
            <div className="rounded-md border border-line p-2.5 text-xs">
              {ctl.saved ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-ink-mid">
                    저장됨: <span className="font-semibold text-ink">{ctl.cred?.id}</span>
                  </span>
                  {/* 삭제는 자동 로그인을 끄는 되돌릴 수 없는 동작이라 `danger`가 맞다.
                      이 패널에서 빨강을 쓰는 유일한 자리이므로 다른 의미와 겹치지 않는다. */}
                  <Button variant="danger" onClick={() => setConfirmDelete(true)}>
                    자격증명 삭제
                  </Button>
                </div>
              ) : (
                <span className="text-ink-mid">저장된 자격증명이 없습니다.</span>
              )}
            </div>

            {/* 자격증명 입력 폼.
                라벨을 `sr-only`에서 **보이는 라벨로 올렸다.** 플레이스홀더만으로 라벨을
                대신하면 값을 입력한 순간 무슨 칸이었는지 사라지고, 비밀번호 칸은 값이
                점으로 가려져 되짚을 방법이 없다. */}
            <div className="space-y-2">
              <div>
                <Label htmlFor="naver-credential-id">네이버 아이디</Label>
                <input
                  id="naver-credential-id"
                  type="text"
                  value={ctl.idInput}
                  disabled={ctl.saving}
                  onChange={(e) => ctl.setIdInput(e.target.value)}
                  autoComplete="username"
                  className="mt-1 w-full rounded-md border border-line-strong bg-raised px-2.5 py-1.5 text-xs text-ink focus:border-info disabled:opacity-50"
                />
              </div>
              <div>
                <Label htmlFor="naver-credential-password">네이버 비밀번호</Label>
                <input
                  id="naver-credential-password"
                  type="password"
                  value={ctl.pwInput}
                  disabled={ctl.saving}
                  onChange={(e) => ctl.setPwInput(e.target.value)}
                  placeholder={ctl.saved ? "변경할 때만 입력" : undefined}
                  autoComplete="current-password"
                  className="mt-1 w-full rounded-md border border-line-strong bg-raised px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-mid focus:border-info disabled:opacity-50"
                />
              </div>
              <Button
                variant="outline"
                size="md"
                onClick={() => void ctl.save()}
                disabled={ctl.saving}
                className="w-full"
              >
                {ctl.saving ? "저장 중..." : ctl.saved ? "자격증명 업데이트" : "자격증명 저장"}
              </Button>
              <p className="text-[10px] leading-snug text-ink-mid">
                비밀번호는 암호화되어 로컬에만 저장되며, 저장 후 화면·로그에 다시 표시되지 않습니다.
              </p>
            </div>

            {/* 보호조치 — 다른 안내보다 위에 둔다. 이 상태에서는 아래 재로그인 버튼이
                눌리지 않고, 사용자가 할 일이 이 블록 안에 전부 있다. */}
            {ctl.protectionText && (
              <div
                role="alert"
                className="space-y-2 rounded-md border border-fail/40 bg-fail/15 p-2.5 text-[11px] leading-snug text-fail-fg"
              >
                <p className="flex items-start gap-1.5 font-semibold">
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  {ctl.protectionText}
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    variant="outline"
                    onClick={() => void ctl.releaseProtection()}
                    disabled={ctl.releasing}
                    title="네이버에서 본인 확인을 끝낸 뒤에만 누르세요. 이 버튼은 로그인하지 않습니다."
                  >
                    {ctl.releasing ? "해제 중..." : "네이버에서 해제했습니다"}
                  </Button>
                  <Link
                    href="/account"
                    className="text-[10px] underline transition-colors duration-150 hover:text-ink"
                  >
                    계정 기록 보기
                  </Link>
                </div>
              </div>
            )}

            {/* 지금 재로그인 */}
            <div className="space-y-1.5 border-t border-line pt-3">
              <Button
                size="md"
                onClick={() => void ctl.relogin()}
                disabled={ctl.reloginDisabled}
                className="w-full"
                // 비활성 사유를 `title`로도 준다 — 아래 문구가 있지만 마우스 사용자가
                // 눌리지 않는 버튼 위에서 바로 이유를 보는 편이 빠르다.
                title={ctl.reloginDisabled ? ctl.reloginReason ?? undefined : "저장된 자격증명으로 다시 로그인"}
              >
                {ctl.relogging ? "로그인 중..." : "지금 재로그인"}
              </Button>
              {ctl.reloginDisabled && ctl.reloginReason && (
                <p className="text-[10px] leading-snug text-warn-fg">{ctl.reloginReason}</p>
              )}
              {/* 대기 안내는 막는 문구가 아니다 — 자동 재시도 시점만 알린다(카드와 같은 판단). */}
              {!ctl.reloginDisabled && ctl.waitText && (
                <p className="text-[10px] leading-snug text-ink-mid">{ctl.waitText}</p>
              )}
            </div>

            {/* 결과/안내 — 톤별 색상. 캡차 등은 주황으로 눈에 띄게. */}
            {ctl.notice && (
              <p
                role={ctl.notice.tone === "warn" ? "alert" : "status"}
                aria-live={ctl.notice.tone === "warn" ? "assertive" : "polite"}
                className={cn(
                  "text-[11px] leading-snug",
                  ctl.notice.tone === "ok"
                    ? "text-ok-fg"
                    : ctl.notice.tone === "warn"
                      ? "rounded-md border border-warn/40 bg-warn/10 p-2 font-semibold text-warn-fg"
                      : "text-ink-mid"
                )}
              >
                {ctl.notice.text}
              </p>
            )}

            {/* 같은 기능이 설정 화면에 더 넓은 설명과 함께 있다. 좁은 팝오버에 캡차·백오프
                설명을 다 넣을 수는 없으니 처음 저장하는 사용자를 그쪽으로 보낸다. */}
            <Link
              href="/settings"
              className="flex items-center gap-1 border-t border-line pt-2.5 text-[10px] text-ink-mid transition-colors duration-150 hover:text-ink"
            >
              <Settings className="h-3 w-3" aria-hidden="true" />
              설정 화면에서 자세히 보기
            </Link>
          </div>
        </div>
      )}

      {/* 네이티브 `confirm()`을 공용 `Dialog`로 바꿨다 — OS 대화상자는 문구를 한 덩어리
          문자열로만 받아서, 자격증명 삭제의 **결과**(자동 로그인이 꺼지고 수동 로그인이
          필요해진다)를 제목과 설명으로 나눠 보여줄 수 없다. */}
      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="저장된 네이버 자격증명을 삭제할까요?"
        description="자동 로그인이 비활성화됩니다. 세션이 만료되면 `npm run naver:login`으로 직접 로그인해야 합니다."
        footer={
          <>
            <Button variant="outline" size="md" onClick={() => setConfirmDelete(false)}>
              취소
            </Button>
            <Button
              variant="danger"
              size="md"
              onClick={() => {
                setConfirmDelete(false);
                void ctl.remove();
              }}
            >
              삭제
            </Button>
          </>
        }
      />
    </div>
  );
}
