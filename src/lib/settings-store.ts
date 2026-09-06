// settings 테이블의 원시 접근 계층 (서버 전용).
//
// settings는 `key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT`의 제네릭
// 키·값 테이블이다(migrations.ts:330). 그런데 지금까지 같은 SELECT/UPSERT가 세 군데에
// 각자 복제돼 있었다 — db.ts의 setSetting(), metrics-collect-ticker.ts의 사설 사본,
// 그리고 db.ts의 getSettings()가 키 2개를 각각 하드코딩한 SELECT.
//
// 여기가 그 유일한 출처다. Phase 1의 설정 레지스트리는 이 위에 타입·경계·기본값을
// 얹는다. 그때까지는 원시 문자열 접근만 제공한다.

import { db } from "./db";
import { SQL_NOW } from "./kst";

/** 키가 없으면 null. 값의 타입 해석은 호출부(또는 레지스트리)의 책임. */
export function getSetting(key: string): string | null {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

/** 여러 키를 한 번의 쿼리로 읽는다. 없는 키는 결과 Map에 들어가지 않는다. */
export function getSettingsMap(keys: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (keys.length === 0) return out;
  const placeholders = keys.map(() => "?").join(", ");
  const rows = db()
    .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
    .all(...keys) as { key: string; value: string }[];
  for (const row of rows) out.set(row.key, row.value);
  return out;
}

export function setSetting(key: string, value: string): void {
  db()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ${SQL_NOW})
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = ${SQL_NOW}`
    )
    .run(key, value);
}
