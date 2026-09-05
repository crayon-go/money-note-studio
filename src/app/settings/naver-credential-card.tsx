"use client";

import { useState } from "react";
import Link from "next/link";
import { KeyRound, ShieldAlert, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Label } from "@/components/ui/field";
import { useNaverCredentials, type CredentialTone } from "../use-naver-credentials";

// 설정 화면의 네이버 로그인 카드.
//
// 헤더 팝오버(`naver-session-control.tsx`)와 **같은 훅**을 쓴다 — 화면만 다르고 동작은 하나다.
// 여기 두는 이유는 세션이 끊겼을 때 자동으로 다시 로그인하려면 자격증명이 미리 저장돼
// 있어야 하고, 그 저장은 "지금 뭔가 하려다 막혔을 때"가 아니라 처음 설정할 때 하는 일이다.
// 팝오버는 좁아서 왜 필요한지 설명할 자리가 없다.
//
// 보안: 비밀번호는 저장 즉시 state에서 지워지고 GET 응답에도 실리지 않는다. 저장된 값을
// 화면에 되읽는 경로가 아예 없으므로 이 카드는 비밀번호를 "표시"하지 않는다.

// 상태 배지 톤. **초록을 쓰는 게 맞는 자리다** — 세션 정상은 시장 방향이 아니라 시스템
// 상태이고, 이 팔레트에서 초록은 정확히 그 용도로 예약돼 있다(globals.css 주석).
const BADGE_TONE: Record<CredentialTone, "ok" | "warn" | "neutral"> = {
  ok: "ok",
  warn: "warn",
  idle: "neutral",
};

const BADGE_LABEL: Record<CredentialTone, string> = {
  ok: "자동 로그인 준비됨",
  warn: "확인 필요",
  idle: "자격증명 미저장",
};

export function NaverCredentialCard() {
  const ctl = useNaverCredentials();
  const [confirmDelete, setConfirmDelete] = useState(false);

  return (
    <Card>
      {/* `CardHeader`의 기본 `flex justify-between`을 그대로 쓴다 — 제목 왼쪽, 상태 배지
          오른쪽. 배지가 카드 제목 줄에 있어야 카드를 접어봐도 상태가 보인다. */}
      <CardHeader className="pb-2">
        <div className="min-w-0">
          <CardTitle className="flex items-center gap-1.5 text-base">
            <KeyRound className="h-4 w-4 text-ink-mid" aria-hidden="true" />
            네이버 로그인
          </CardTitle>
          <CardDescription className="text-xs">
            아이디와 비밀번호를 저장해 두면 세션이 만료됐을 때 발행·이웃·성과 수집이 스스로 다시
            로그인합니다. 저장하지 않으면 만료 시점부터 자동화가 멈춥니다.
          </CardDescription>
        </div>
        {/* 배지는 색만으로 상태를 나르지 않게 문구를 그대로 쓴다(색 의존 금지). */}
        <Badge tone={BADGE_TONE[ctl.tone]} className="shrink-0 rounded">
          {BADGE_LABEL[ctl.tone]}
        </Badge>
      </CardHeader>

      <CardContent className="space-y-4">
        {/* 보호조치 배너 — 카드 맨 위. 이 상태에서는 아래 "자격증명 업데이트"·"지금 재로그인"이
            둘 다 하지 말아야 하는 행동이라, 사용자가 폼을 만지기 전에 읽어야 한다. */}
        {ctl.protectionText && (
          <div
            role="alert"
            className="space-y-2 rounded-md border border-fail/40 bg-fail/15 p-3 text-xs leading-snug text-fail-fg"
          >
            <p className="flex items-start gap-2 font-semibold">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              {ctl.protectionText}
            </p>
            <p className="font-normal">
              자격증명을 다시 저장해도 이 잠금은 풀리지 않습니다. 브라우저에서 네이버에 직접
              로그인해 본인 확인을 마친 뒤 아래 버튼을 누르세요. 이 상태에서 자동 로그인을 더
              시도하는 것이 보호조치가 다시 걸리는 가장 빠른 길입니다.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="md"
                onClick={() => void ctl.releaseProtection()}
                disabled={ctl.releasing}
                title="네이버에서 본인 확인을 끝낸 뒤에만 누르세요. 이 버튼은 로그인하지 않습니다."
              >
                {ctl.releasing ? "해제 중…" : "네이버에서 해제했습니다"}
              </Button>
              <Link href="/account" className="text-[11px] underline transition-colors duration-150 hover:text-ink">
                계정 보호 기록에서 당시 작업 보기
              </Link>
            </div>
          </div>
        )}

        {/* 현재 저장 상태 */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line p-3 text-xs">
          {ctl.saved ? (
            <span className="min-w-0 truncate text-ink-mid">
              저장된 계정: <span className="font-mono font-semibold text-ink">{ctl.cred?.id}</span>
            </span>
          ) : (
            <span className="text-ink-mid">저장된 자격증명이 없습니다.</span>
          )}
          {ctl.saved && (
            // 삭제는 자동 로그인을 끄는 되돌릴 수 없는 동작이라 `danger`가 맞다.
            // 이 카드에서 빨강을 쓰는 유일한 자리이므로 다른 의미와 겹치지 않는다.
            <Button variant="danger" onClick={() => setConfirmDelete(true)}>
              자격증명 삭제
            </Button>
          )}
        </div>

        {/* 입력 폼. 라벨은 보이는 라벨로 둔다 — 플레이스홀더만으로 대신하면 값을 넣은 순간
            무슨 칸이었는지 사라지고, 비밀번호 칸은 점으로 가려져 되짚을 방법이 없다.
            `autoComplete`을 주는 이유: 브라우저 비밀번호 관리자를 쓰는 사용자가 여기에
            정확한 값을 채울 수 있어야 한다(직접 타이핑하다 틀리면 백오프가 쌓인다). */}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <Label htmlFor="settings-naver-id">네이버 아이디</Label>
            <input
              id="settings-naver-id"
              type="text"
              value={ctl.idInput}
              disabled={ctl.saving}
              onChange={(e) => ctl.setIdInput(e.target.value)}
              autoComplete="username"
              className="mt-1.5 w-full rounded-md border border-line-strong bg-raised px-3 py-2 font-mono text-sm text-ink placeholder:text-ink-dim focus:border-info disabled:cursor-not-allowed disabled:opacity-50"
            />
          </div>
          <div className="min-w-0">
            <Label htmlFor="settings-naver-password">네이버 비밀번호</Label>
            <input
              id="settings-naver-password"
              type="password"
              value={ctl.pwInput}
              disabled={ctl.saving}
              onChange={(e) => ctl.setPwInput(e.target.value)}
              placeholder={ctl.saved ? "변경할 때만 입력" : undefined}
              autoComplete="current-password"
              className="mt-1.5 w-full rounded-md border border-line-strong bg-raised px-3 py-2 text-sm text-ink placeholder:text-ink-dim focus:border-info disabled:cursor-not-allowed disabled:opacity-50"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="md" onClick={() => void ctl.save()} disabled={ctl.saving}>
            {ctl.saving ? "저장 중…" : ctl.saved ? "자격증명 업데이트" : "자격증명 저장"}
          </Button>
          <Button
            size="md"
            onClick={() => void ctl.relogin()}
            disabled={ctl.reloginDisabled}
            // 비활성 사유를 `title`로도 준다 — 아래 문구가 있지만 마우스 사용자가
            // 눌리지 않는 버튼 위에서 바로 이유를 보는 편이 빠르다.
            title={ctl.reloginDisabled ? ctl.reloginReason ?? undefined : "저장된 자격증명으로 지금 다시 로그인"}
          >
            {ctl.relogging ? "로그인 중…" : "지금 재로그인"}
          </Button>
          {ctl.reloginDisabled && ctl.reloginReason && (
            <p className="text-[11px] leading-snug text-warn-fg">{ctl.reloginReason}</p>
          )}
          {/* 대기 안내는 **버튼을 막지 않는다** — 자동 재시도 시점만 알린다. 그래서
              `warn-fg`가 아니라 보조 색으로 두고, 비활성 사유 문구와 같은 자리에 겹치지
              않게 `reloginDisabled`가 아닐 때만 보여준다. */}
          {!ctl.reloginDisabled && ctl.waitText && (
            <p className="text-[11px] leading-snug text-ink-mid">{ctl.waitText}</p>
          )}
        </div>

        {/* 결과/안내 — 톤별 색상. 캡차 등은 주황으로 눈에 띄게. */}
        {ctl.notice && (
          <p
            role={ctl.notice.tone === "warn" ? "alert" : "status"}
            aria-live={ctl.notice.tone === "warn" ? "assertive" : "polite"}
            className={cn(
              "text-xs leading-snug",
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

        {/* 보관 방식과 자동 로그인의 한계를 함께 적는다. 캡차·2FA는 자동으로 못 넘기므로
            "저장했으니 이제 영원히 알아서 된다"고 믿게 두면 안 된다. */}
        <div className="flex gap-2 rounded-md border border-line bg-raised p-3 text-[11px] leading-relaxed text-ink-mid">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-mid" aria-hidden="true" />
          <span>
            비밀번호는 AES-256-GCM으로 암호화해 이 컴퓨터에만 저장하며, 저장 후에는 화면·로그·API
            응답 어디에도 다시 나타나지 않습니다. 캡차나 새 기기 인증이 뜨면 자동 로그인은 즉시
            중단하고 <span className="font-mono">npm run naver:login</span>으로 직접 로그인해야 합니다.
          </span>
        </div>
      </CardContent>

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
    </Card>
  );
}
