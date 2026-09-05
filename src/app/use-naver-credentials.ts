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
//   locked: 연속 실패 상한 도달. **버튼을 막는 것은 이것뿐이다**(계정 잠금 방지).
//   waitMs: 자동 경로의 다음 시도까지 남은 간격. 사람이 누르는 시도는 이 대기를 건너뛰므로
//           버튼을 막지 않는다 — 안내만 한다(naver-auto-login.ts의 AutoLoginGate 주석).
//   failures/maxFailures: 연속 실패 횟수와 잠금 상한. 대기가 버튼을 막지 않게 되면서
//           "몇 번 더 눌러도 되는가"가 사용자가 실제로 알아야 하는 값이 됐다. 상한은
//           **서버가 내려보낸 값을 쓴다** — 화면에 3을 박으면 엔진 값을 바꿨을 때 안내만 낡는다.
//   running: 다른 로그인 작업이 진행 중(동시 1개 가드).
//   blockedBy: 로그인이 아닌 다른 네이버 작업이 락을 점유 중일 때 그 정체(없으면 null).
/** 보호조치 홀드(GET /api/naver-login). 있으면 자동·수동 로그인이 모두 잠긴다. */
export interface ProtectionHoldStatus {
  detectedAt: number;
  state: string;
  message: string;
  operation: string | null;
}

export interface LoginStatus {
  hasCredentials: boolean;
  locked: boolean;
  waitMs: number;
  failures: number;
  maxFailures: number;
  running: boolean;
  blockedBy: { label: string; owner: string; elapsedMs: number } | null;
  //   protection: 계정 보호조치로 잠긴 상태. `locked`가 켜지는 두 번째 이유이고, 조치가
  //           연속 실패와 **정반대**다 — 자격증명을 다시 저장해도 풀리지 않고, 사람이
  //           네이버에서 본인 확인을 끝낸 뒤 "해제 확인"을 눌러야 한다.
  protection: ProtectionHoldStatus | null;
}

/** POST /api/naver-login 응답 — 자동 로그인 엔진(runAutoLogin)의 AutoLoginResult 그대로. */
export interface LoginResult {
  ok: boolean;
  code: "ok" | "no-credentials" | "captcha" | "bad-credentials" | "backoff" | "protected" | "error";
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
  /** 연속 실패 잠금 안내(없으면 null). 이 값이 있을 때만 재로그인이 막힌다. */
  lockedText: string | null;
  /** 보호조치 잠금 안내(없으면 null). 자격증명 재저장으로는 풀리지 않는다. */
  protectionText: string | null;
  /** 보호조치 홀드 원본(배너에서 감지 시각·작업을 보여줄 때 쓴다). */
  protection: ProtectionHoldStatus | null;
  releasing: boolean;
  /** 사람이 네이버에서 보호조치를 해제했다고 알린다. 로그인은 하지 않는다. */
  releaseProtection: () => Promise<void>;
  /** 자동 재시도 대기 안내(없으면 null). **막는 문구가 아니다** — 지금 눌러도 된다. */
  waitText: string | null;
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

// 자동 재시도까지 남은 간격을 사람이 읽을 문구로.
//
// **"N분 후 가능"이라고 쓰지 않는다.** 사람이 누른 재로그인은 이 대기를 건너뛰므로 지금도
// 가능하다. 그렇게 쓰면 정확히 반대되는 안내가 되고, 사용자는 눌러도 되는 버튼을 두고
// 기다린다(2026-08-24 수정 이유). 여기 문구는 **자동 경로**가 언제 스스로 다시 시도하는지만
// 알린다.
// 남은 시도 횟수도 함께 알린다. 대기가 버튼을 막지 않게 되면서 사용자가 연달아 누를 수 있게
// 됐고, 그러면 잠금까지 몇 번 남았는지가 실제로 필요한 정보가 된다.
function waitLabel(ms: number | null, failures: number, maxFailures: number): string | null {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return null;
  const left = maxFailures > 0 ? Math.max(0, maxFailures - failures) : 0;
  const remain = left > 0 ? ` ${left}번 더 실패하면 잠깁니다.` : "";
  return `최근 로그인 실패(${failures}회) — 자동 재시도는 ${Math.ceil(ms / 60_000)}분 뒤입니다. 지금 바로 눌러도 됩니다.${remain}`;
}

export function useNaverCredentials(): NaverCredentialControl {
  const [cred, setCred] = useState<CredentialStatus | null>(null);
  const [login, setLogin] = useState<LoginStatus | null>(null);

  // 입력 폼 상태. password는 저장 직후 반드시 비운다(보안).
  const [idInput, setIdInputRaw] = useState("");
  const [pwInput, setPwInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [relogging, setRelogging] = useState(false);
  const [releasing, setReleasing] = useState(false);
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

  const releaseProtection = useCallback(async () => {
    if (releasing) return;
    setReleasing(true);
    setNotice(null);
    try {
      const res = await fetch("/api/naver-login", { method: "DELETE" });
      const data = (await res.json()) as { ok: boolean; message: string };
      setNotice({ tone: data.ok ? "ok" : "warn", text: data.message });
      await refresh();
    } catch (err) {
      setNotice({ tone: "warn", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setReleasing(false);
    }
  }, [refresh, releasing]);

  const saved = cred?.saved ?? false;
  const protection = login?.protection ?? null;
  const locked = login?.locked ?? false;
  // 보호조치가 있으면 연속 실패 문구를 **띄우지 않는다.** 둘이 함께 뜨면 "자격증명을 다시
  // 저장하면 풀립니다"가 같이 읽혀, 이미 걸린 계정에 로그인을 더 밀어넣는 쪽으로 유도한다.
  const protectionText = protection
    ? `계정 보호조치로 자동 로그인을 잠갔습니다(${new Date(protection.detectedAt).toLocaleString("ko-KR")} 감지${protection.operation ? `, 당시 작업: ${protection.operation}` : ""}). ${protection.message}`
    : null;
  const lockedText = protection
    ? null
    : locked
    ? `자동 로그인 연속 실패 ${login?.failures ?? 0}회로 잠겼습니다 — 자격증명을 다시 저장하면 풀립니다.`
    : null;
  const waitText = locked
    ? null
    : waitLabel(login?.waitMs ?? 0, login?.failures ?? 0, login?.maxFailures ?? 0);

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
    : protectionText || lockedText || waitText || login?.running || blockedBy
      ? "warn"
      : "ok";

  // 재로그인 버튼 비활성 사유: 진행 중 / 다른 작업 점유 / 자격증명 없음 / 연속 실패 잠금.
  //
  // **백오프 대기(waitText)는 여기 들어가지 않는다.** 사람이 누른 시도는 서버에서
  // `trigger: "manual"`로 대기를 건너뛰므로, 버튼을 막으면 눌리지도 않는 버튼과
  // "몇 분 후 가능"이라는 틀린 안내만 남는다.
  const reloginDisabled =
    relogging || !saved || locked || (login?.running ?? false) || Boolean(blockedBy);
  const reloginReason = !saved
    ? "자격증명을 먼저 저장하세요."
    : login?.running
      ? "다른 로그인 작업이 진행 중입니다."
      : protectionText ?? blockedText ?? lockedText;

  return {
    cred,
    login,
    saved,
    tone,
    lockedText,
    protectionText,
    protection,
    releasing,
    releaseProtection,
    waitText,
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
