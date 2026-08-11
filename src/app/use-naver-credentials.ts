"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// 네이버 자격증명·자동 로그인 상태를 다루는 훅.
//
// 화면이 두 곳이라 훅으로 뽑았다 — 헤더의 팝오버(`naver-session-control.tsx`)와 설정 화면의
// 카드(`settings/naver-credential-card.tsx`). 같은 fetch·검증·백오프 해석을 두 벌 두면
// 한쪽만 고쳐지고, 그 어긋남은 **저장은 됐는데 재로그인 버튼만 안 눌리는** 식으로
// 조용히 나타난다(자격증명은 화면에 되읽을 수 없으니 눈으로 비교할 방법도 없다).
//
// 보안: 비밀번호는 PUT 본문으로만 나가고 저장 직후 state에서 지운다. GET 응답에는
// 애초에 비밀번호가 없다(`getCredentialStatus()`가 saved/id만 반환).

/** GET /api/naver-credentials 응답 — 저장여부 + 아이디만(비밀번호는 절대 반환 안 됨). */
export interface CredentialStatus {
  saved: boolean;
  id: string | null;
}

// GET /api/naver-login 응답 — 자동 로그인 가능 여부 판단용.
//   cooldownMs: 백오프 잔여 시간(>0이면 대기 중, Infinity는 잠김).
//   running: 다른 로그인 작업이 진행 중(동시 1개 가드).
//   blockedBy: 로그인이 아닌 다른 네이버 작업이 락을 점유 중일 때 그 정체(없으면 null).
export interface LoginStatus {
  hasCredentials: boolean;
  cooldownMs: number;
  running: boolean;
  blockedBy: { label: string; owner: string; elapsedMs: number } | null;
}

/** POST /api/naver-login 응답 — 자동 로그인 엔진(runAutoLogin)의 AutoLoginResult 그대로. */
export interface LoginResult {
  ok: boolean;
  code: "ok" | "no-credentials" | "captcha" | "bad-credentials" | "backoff" | "error";
  message: string;
}

/** 상태 톤: ok(준비됨) · warn(대기/문제) · idle(미저장). 색은 호출부가 정한다. */
export type CredentialTone = "ok" | "warn" | "idle";

export interface NaverCredentialControl {
  cred: CredentialStatus | null;
  login: LoginStatus | null;
  /** 자격증명이 저장돼 있는지. */
  saved: boolean;
  /** 상태 요약 톤 — 점·배지 색과 스크린리더 문구의 근거. */
  tone: CredentialTone;
  /** 백오프 대기·잠금 안내(없으면 null). */
  cooldownText: string | null;
  /** 다른 네이버 작업이 락을 쥐고 있을 때의 안내(없으면 null). */
  blockedText: string | null;

  idInput: string;
  setIdInput: (value: string) => void;
  pwInput: string;
  setPwInput: (value: string) => void;

  saving: boolean;
  relogging: boolean;
  notice: { tone: CredentialTone; text: string } | null;

  reloginDisabled: boolean;
  reloginReason: string | null;

  refresh: () => Promise<void>;
  save: () => Promise<void>;
  remove: () => Promise<void>;
  relogin: () => Promise<void>;
}

// 백오프 잔여 시간을 사람이 읽을 문구로. JSON으로 Infinity는 null로 직렬화되므로 null도 잠금으로 본다.
function cooldownLabel(ms: number | null): string | null {
  if (ms == null || !Number.isFinite(ms)) return "연속 실패로 잠김 — 수동 로그인 필요";
  if (ms <= 0) return null;
  return `최근 실패로 대기 중 — ${Math.ceil(ms / 60_000)}분 후 가능`;
}

export function useNaverCredentials(): NaverCredentialControl {
  const [cred, setCred] = useState<CredentialStatus | null>(null);
  const [login, setLogin] = useState<LoginStatus | null>(null);

  // 입력 폼 상태. password는 저장 직후 반드시 비운다(보안).
  const [idInput, setIdInputRaw] = useState("");
  const [pwInput, setPwInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [relogging, setRelogging] = useState(false);
  const [notice, setNotice] = useState<{ tone: CredentialTone; text: string } | null>(null);

  // 아이디 칸은 저장된 값으로 미리 채운다 — 어느 계정이 설정돼 있는지 화면에서 확인해야
  // 하는 값이고, 비밀번호와 달리 되읽어도 되는 값이다. 단 **사용자가 한 번 손댔으면
  // 다시 덮지 않는다** — 계정을 바꿔 입력하는 중에 refresh가 돌면 타이핑이 되돌려진다.
  const idTouched = useRef(false);
  const setIdInput = useCallback((value: string) => {
    idTouched.current = true;
    setIdInputRaw(value);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [cRes, lRes] = await Promise.all([
        fetch("/api/naver-credentials", { cache: "no-store" }),
        fetch("/api/naver-login", { cache: "no-store" }),
      ]);
      if (cRes.ok) {
        const status = (await cRes.json()) as CredentialStatus;
        setCred(status);
        if (!idTouched.current && status.id) setIdInputRaw(status.id);
      }
      if (lRes.ok) setLogin((await lRes.json()) as LoginStatus);
    } catch {
      // 무시 — 상태 표시는 실패해도 치명적이지 않다(저장·로그인은 각자 오류를 낸다).
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(refresh, 0);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  const save = useCallback(async () => {
    if (saving) return;
    const id = idInput.trim();
    if (!id || !pwInput) {
      setNotice({ tone: "warn", text: "아이디와 비밀번호를 모두 입력하세요." });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const res = await fetch("/api/naver-credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, password: pwInput }),
      });
      if (res.ok) {
        // 보안: 저장에 성공하면 비밀번호는 즉시 메모리에서 지운다.
        setPwInput("");
        setNotice({ tone: "ok", text: `자격증명을 저장했습니다: ${id}` });
        await refresh();
      } else {
        setNotice({ tone: "warn", text: "자격증명 저장에 실패했습니다." });
      }
    } catch (err) {
      setNotice({ tone: "warn", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  }, [idInput, pwInput, refresh, saving]);

  const remove = useCallback(async () => {
    setNotice(null);
    try {
      const res = await fetch("/api/naver-credentials", { method: "DELETE" });
      if (res.ok) {
        // 삭제 후에는 아이디 칸도 비운다. 여기서 idTouched를 되돌려야 다음 refresh가
        // (이제 없는) 저장값으로 다시 채우려 들지 않는다.
        idTouched.current = false;
        setIdInputRaw("");
        setPwInput("");
        setNotice({ tone: "idle", text: "자격증명을 삭제했습니다." });
        await refresh();
      } else {
        setNotice({ tone: "warn", text: "삭제에 실패했습니다." });
      }
    } catch (err) {
      setNotice({ tone: "warn", text: err instanceof Error ? err.message : String(err) });
    }
  }, [refresh]);

  const relogin = useCallback(async () => {
    if (relogging) return;
    setRelogging(true);
    setNotice(null);
    try {
      const res = await fetch("/api/naver-login", { method: "POST" });
      const data = (await res.json()) as LoginResult;
      // 캡차/2FA는 봇이 못 푸므로 눈에 띄게 경고(주황)하고 수동 로그인을 안내.
      const tone: CredentialTone = data.ok ? "ok" : "warn";
      const text =
        data.code === "captcha" ? `${data.message} (수동 로그인 필요: npm run naver:login)` : data.message;
      setNotice({ tone, text });
      await refresh();
    } catch (err) {
      setNotice({ tone: "warn", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRelogging(false);
    }
  }, [refresh, relogging]);

  const saved = cred?.saved ?? false;
  const cooldownText = cooldownLabel(login?.cooldownMs ?? 0);

  // 다른 네이버 작업이 락을 오래 쥐고 있으면 멈춘 것으로 안내한다 — 정상 작업은 이만큼 안 걸린다.
  const blockedBy = login?.blockedBy ?? null;
  const blockedMin = blockedBy ? Math.floor(blockedBy.elapsedMs / 60_000) : 0;
  const blockedText = blockedBy
    ? blockedMin >= 60
      ? `${blockedBy.label}이 ${Math.floor(blockedMin / 60)}시간 ${blockedMin % 60}분째 멈춰 있습니다 — 서버 재시작이 필요합니다.`
      : `${blockedBy.label} 진행 중 (${blockedMin}분 경과)`
    : null;

  const tone: CredentialTone = !saved
    ? "idle"
    : cooldownText || login?.running || blockedBy
      ? "warn"
      : "ok";

  // 재로그인 버튼 비활성 사유: 진행 중 / 다른 작업 점유 / 자격증명 없음 / 백오프 대기·잠금.
  const reloginDisabled =
    relogging || !saved || Boolean(cooldownText) || (login?.running ?? false) || Boolean(blockedBy);
  const reloginReason = !saved
    ? "자격증명을 먼저 저장하세요."
    : login?.running
      ? "다른 로그인 작업이 진행 중입니다."
      : blockedText ?? cooldownText;

  return {
    cred,
    login,
    saved,
    tone,
    cooldownText,
    blockedText,
    idInput,
    setIdInput,
    pwInput,
    setPwInput,
    saving,
    relogging,
    notice,
    reloginDisabled,
    reloginReason,
    refresh,
    save,
    remove,
    relogin,
  };
}
