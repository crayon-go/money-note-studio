"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SETTING_DEFS, settingDef, type SettingValue } from "@/lib/settings-registry";

// 서버 설정(settings 테이블)을 클라이언트에서 읽고 쓰는 훅.
//
// 이웃 자동화의 개수·간격이 브라우저 localStorage에 있던 게 문제였다. 자동실행 티커와
// 오토파일럿은 브라우저를 볼 수 없어서 수동 실행과 예약 실행의 수치가 달랐고(검색 댓글은
// 라우트 20 / UI 5 / 예약 5로 3중 불일치였다), 코드 기본값이 더 안전하게 바뀌어도
// 브라우저에 남은 값이 계속 이겼다 — 2026-07-31 어뷰징 경고의 실제 원인이다.
// 값을 서버 한 곳에 두면 수동·자동실행·오토파일럿 세 경로가 같은 숫자를 본다.
//
// 경계와 기본값은 settings-registry에서 온다. 순수 상수 모듈이라 클라이언트에서 import해도
// DB가 따라오지 않고, 덕분에 서버가 거부할 값을 UI가 먼저 막을 수 있다.

const REGISTRY_DEFAULTS: Record<string, SettingValue> = Object.fromEntries(
  SETTING_DEFS.map((def) => [def.key, def.default])
);

export interface ServerSettings {
  /** 서버 값을 한 번이라도 받았는지. false 동안 보이는 값은 레지스트리 기본값이다. */
  loaded: boolean;
  saving: boolean;
  /** 불러오기·저장 실패 사유. 저장이 실패하면 화면 값도 되돌린다. */
  error: string | null;
  values: Record<string, SettingValue>;
  int(key: string): number;
  bool(key: string): boolean;
  text(key: string): string;
  /** 부분 저장. 하나라도 경계를 벗어나면 서버가 전체를 거부한다. */
  set(patch: Record<string, SettingValue>): Promise<boolean>;
  clearError(): void;
}

/**
 * @param initialValues 서버 컴포넌트가 `allSettings()`로 미리 읽어 내려준 값.
 *   주면 fetch를 생략하고 첫 렌더부터 실제 값을 보여준다. 없으면 마운트 후 GET한다
 *   (이웃 페이지처럼 페이지 전체가 클라이언트 컴포넌트인 경우).
 */
export function useServerSettings(initialValues?: Record<string, SettingValue>): ServerSettings {
  const [values, setValues] = useState<Record<string, SettingValue>>(() => ({
    ...REGISTRY_DEFAULTS,
    ...initialValues,
  }));
  const [loaded, setLoaded] = useState(initialValues !== undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 화면 상태의 원본. 저장 실패 시 되돌릴 직전 값을 알아야 하는데, state를 읽으면
  // 연속 저장에서 한 박자 늦은 값을 잡는다. 쓰기를 전부 applyValues로 모아 ref를 항상 최신으로 둔다.
  const valuesRef = useRef(values);
  const applyValues = useCallback((next: Record<string, SettingValue>) => {
    valuesRef.current = next;
    setValues(next);
  }, []);

  // 응답 순서가 뒤집혀도 마지막 요청의 결과만 반영한다.
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (initialValues !== undefined) return;
    let cancelled = false;
    fetch("/api/settings", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((json: Record<string, SettingValue>) => {
        if (cancelled) return;
        applyValues({ ...REGISTRY_DEFAULTS, ...json });
        setLoaded(true);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // 실패해도 loaded를 올린다 — 화면이 "..."에서 멈추면 고칠 방법이 없다.
        // PATCH는 보낸 키만 바꾸므로, 못 읽은 값을 이 상태에서 덮어쓸 위험은 없다.
        setError(`설정을 불러오지 못했습니다: ${describe(err)}`);
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
    // initialValues는 서버가 내려준 고정값이라 마운트 1회만 본다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyValues]);

  const set = useCallback(
    async (patch: Record<string, SettingValue>): Promise<boolean> => {
      const before = valuesRef.current;
      // 낙관적 반영 — 서버 왕복 동안 입력값이 이전 숫자로 튀어 보이지 않게 한다.
      applyValues({ ...before, ...patch });
      setSaving(true);
      setError(null);
      const seq = ++seqRef.current;
      const stale = () => !mountedRef.current || seq !== seqRef.current;
      try {
        const res = await fetch("/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        const json = (await res.json().catch(() => ({}))) as Record<string, SettingValue> & { error?: string };
        if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
        if (stale()) return true;
        applyValues({ ...REGISTRY_DEFAULTS, ...json });
        return true;
      } catch (err: unknown) {
        if (stale()) return false;
        // 실패한 값을 화면에 남기면 저장되지 않은 수치로 자동화가 돈다고 믿게 된다.
        const reverted = { ...valuesRef.current };
        for (const key of Object.keys(patch)) reverted[key] = before[key];
        applyValues(reverted);
        setError(`설정 저장 실패: ${describe(err)}`);
        return false;
      } finally {
        if (!stale()) setSaving(false);
      }
    },
    [applyValues]
  );

  const int = useCallback(
    (key: string) => {
      const value = values[key];
      if (typeof value === "number") return value;
      return Number(settingDef(key)?.default ?? 0);
    },
    [values]
  );

  const bool = useCallback(
    (key: string) => {
      const value = values[key];
      if (typeof value === "boolean") return value;
      return Boolean(settingDef(key)?.default ?? false);
    },
    [values]
  );

  const text = useCallback(
    (key: string) => {
      const value = values[key];
      if (typeof value === "string") return value;
      return String(settingDef(key)?.default ?? "");
    },
    [values]
  );

  const clearError = useCallback(() => setError(null), []);

  return { loaded, saving, error, values, int, bool, text, set, clearError };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
