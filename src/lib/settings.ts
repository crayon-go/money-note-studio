// 설정 읽기·쓰기의 타입 계층 (서버 전용).
//
// 3층 구조다:
//   settings-store.ts  원시 문자열 SELECT/UPSERT (settings 테이블)
//   settings-registry.ts  키·타입·기본값·경계의 정의 (순수 상수)
//   settings.ts (여기)  정의를 적용해 타입이 붙은 값을 돌려준다
//
// 호출부는 이 파일만 쓴다. `getSetting("like_feed_per_run")`처럼 원시 계층을 직접 부르면
// 기본값·경계가 빠져 예전의 `?? 20` 상태로 되돌아간다.
//
// db.ts가 아니라 여기 있는 이유: settings-store가 db()를 import하므로 db.ts에서 이걸
// 재수출하면 순환 import가 된다.

import { getSetting, getSettingsMap, setSetting } from "./settings-store";
import {
  SETTING_DEFS,
  clampInt,
  coerceSettingValue,
  settingDef,
  validateSettingInput,
  type SettingDef,
  type SettingValue,
} from "./settings-registry";

function requireDef(key: string): SettingDef {
  const def = settingDef(key);
  // 레지스트리에 없는 키를 읽으려 하면 기본값도 경계도 없다. 폴백하면 그 키만
  // 조용히 0이나 빈 문자열로 동작하므로 던진다(오타는 개발 중에 잡혀야 한다).
  if (!def) throw new Error(`설정 레지스트리에 없는 키입니다: ${key}`);
  return def;
}

/** int 설정. 미저장·해석불가면 기본값, 경계 밖이면 경계값. */
export function intSetting(key: string): number {
  const def = requireDef(key);
  if (def.type !== "int") throw new Error(`${key}는 int 설정이 아닙니다(${def.type}).`);
  return coerceSettingValue(def, getSetting(key)) as number;
}

/** bool 설정. 미저장이면 기본값. */
export function boolSetting(key: string): boolean {
  const def = requireDef(key);
  if (def.type !== "bool") throw new Error(`${key}는 bool 설정이 아닙니다(${def.type}).`);
  return coerceSettingValue(def, getSetting(key)) as boolean;
}

/** string 설정. 미저장이면 기본값. */
export function stringSetting(key: string): string {
  const def = requireDef(key);
  if (def.type !== "string") throw new Error(`${key}는 string 설정이 아닙니다(${def.type}).`);
  return coerceSettingValue(def, getSetting(key)) as string;
}

/**
 * 여러 키를 한 번의 쿼리로 읽는다. 한 요청에서 3개 이상 볼 때 쓴다
 * (스케줄러·이웃 러너처럼 같은 그룹의 값을 함께 보는 경우).
 */
export function readSettings<K extends string>(keys: readonly K[]): Record<K, SettingValue> {
  const defs = keys.map((key) => requireDef(key));
  const stored = getSettingsMap(keys);
  const out = {} as Record<K, SettingValue>;
  for (let i = 0; i < keys.length; i++) {
    out[keys[i]] = coerceSettingValue(defs[i], stored.get(keys[i]) ?? null);
  }
  return out;
}

/** 레지스트리 전체를 한 번의 쿼리로 읽는다. 설정 화면·API GET용. */
export function allSettings(): Record<string, SettingValue> {
  const stored = getSettingsMap(SETTING_DEFS.map((def) => def.key));
  const out: Record<string, SettingValue> = {};
  for (const def of SETTING_DEFS) {
    out[def.key] = coerceSettingValue(def, stored.get(def.key) ?? null);
  }
  return out;
}

/**
 * 검증을 통과한 값만 저장한다. 경계를 벗어난 입력은 클램프하지 않고 거부한다 —
 * UI에서 100을 넣었는데 서버가 조용히 50으로 깎으면 사용자는 100으로 돌고 있다고 믿는다.
 */
export function setSettingChecked(
  key: string,
  value: unknown
): { ok: true } | { ok: false; error: string } {
  const def = settingDef(key);
  if (!def) return { ok: false, error: `알 수 없는 설정 키: ${key}` };
  const result = validateSettingInput(def, value);
  if (!result.ok) return result;
  setSetting(key, result.stored);
  return { ok: true };
}

/**
 * 여러 설정을 한 번에 저장한다. **하나라도 검증에 실패하면 아무것도 저장하지 않는다** —
 * 부분 저장은 화면과 DB가 어긋난 상태를 만든다.
 */
export function setSettingsChecked(
  patch: Record<string, unknown>
): { ok: true; keys: string[] } | { ok: false; error: string } {
  const validated: { key: string; stored: string }[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const def = settingDef(key);
    if (!def) return { ok: false, error: `알 수 없는 설정 키: ${key}` };
    const result = validateSettingInput(def, value);
    if (!result.ok) return result;
    validated.push({ key, stored: result.stored });
  }
  for (const { key, stored } of validated) setSetting(key, stored);
  return { ok: true, keys: validated.map((v) => v.key) };
}

/**
 * 정의된 경계로 값을 자른다. **설정 키가 아닌 값**을 방어할 때만 쓴다.
 *
 * 이웃 러너의 개수·간격에는 쓰지 않는다. 한때 라우트 body의 `visitCount`를 이 함수로
 * 통과시켰는데, 자르는 기준이 **레지스트리 max**라서 설정을 10으로 둬도 body가 보낸
 * 100이 그대로 통했다. 개수를 안 보내는 게 정상인 지금은 그 경로로 값이 들어오는 경우가
 * "예전 화면이 열려 있는 탭"뿐이고, 그건 정확히 2026-07-31 어뷰징 경고의 형태다.
 * 그래서 러너 인자는 전부 `intSetting()`으로 설정을 직접 읽는다.
 */
export function clampToSetting(key: string, value: unknown): number {
  const def = requireDef(key);
  if (def.type !== "int") throw new Error(`${key}는 int 설정이 아닙니다(${def.type}).`);
  const n = Number(value);
  if (!Number.isFinite(n)) return intSetting(key);
  return clampInt(def, Math.floor(n));
}
