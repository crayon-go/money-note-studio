import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { migrateDatabase } from "../src/lib/migrations";

export function runRecommendationStorageTests(): void {
  const targets = [
    ["topics", "recommendation_context"],
    ["keyword_volume_cache", "evidence_json"],
  ] as const;
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    // v7의 시각 변환은 건드리지 않고 v10의 독립 표를 먼저 걷어낸 뒤 v9만 재현한다.
    conn.exec("DROP TABLE recovery_sessions; DELETE FROM schema_migrations WHERE version = 10");
    for (const [table, column] of targets) conn.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    conn.exec("DELETE FROM schema_migrations WHERE version = 9");
    conn.exec(`
      INSERT INTO topics (title, keyword, category, suggestion_reason, created_at)
      VALUES ('legacy', 'legacy', 'test', 'old reason', '2026-09-19 12:00:00');
      INSERT INTO keyword_volume_cache (keyword, monthly_pc, monthly_mobile, comp_idx, fetched_at)
      VALUES ('legacy', 5, 120, 'HIGH', '2026-09-19 12:00:00'),
             ('unknown', NULL, 0, NULL, '2026-09-19 12:00:00');
    `);
    const oldTopics = conn.prepare("SELECT * FROM topics").all();
    const oldCache = conn.prepare("SELECT * FROM keyword_volume_cache ORDER BY keyword").all();
    const oldVersions = conn.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
    assert.throws(() => migrateDatabase(conn, {
      beforeRecordVersion: (version) => {
        assert.equal(version, 9);
        for (const [table, column] of targets) {
          assert.ok((conn.pragma(`table_info(${table})`) as { name: string }[]).some((item) => item.name === column));
        }
        throw new Error("injected v9 failure");
      },
    }), /injected v9 failure/);
    assert.deepEqual(conn.prepare("SELECT * FROM schema_migrations ORDER BY version").all(), oldVersions);
    assert.deepEqual(conn.prepare("SELECT * FROM topics").all(), oldTopics);
    assert.deepEqual(conn.prepare("SELECT * FROM keyword_volume_cache ORDER BY keyword").all(), oldCache);

    migrateDatabase(conn);
    assert.deepEqual(conn.prepare("SELECT * FROM topics").all(),
      oldTopics.map((row) => ({ ...(row as object), recommendation_context: null })));
    assert.deepEqual(conn.prepare("SELECT * FROM keyword_volume_cache ORDER BY keyword").all(),
      oldCache.map((row) => ({ ...(row as object), evidence_json: null })));
    assert.deepEqual(conn.prepare("SELECT version, name FROM schema_migrations WHERE version = 9").get(),
      { version: 9, name: "recommendation-context" });

    for (const [table, column] of targets) {
      const update = conn.prepare(`UPDATE ${table} SET ${column} = ?`);
      for (const valid of [null, "{}", '{"source":{"raw":"< 10"},"items":[]}']) {
        update.run(valid);
        assert.equal((conn.prepare(`SELECT ${column} AS value FROM ${table}`).get() as { value: unknown }).value, valid);
      }
      for (const invalid of ["not-json", "{", "[]", '"text"', "null", "true", "0"]) {
        assert.throws(() => update.run(invalid), /CHECK constraint failed|malformed JSON/);
      }
    }
    const schema = conn.prepare("SELECT * FROM sqlite_schema ORDER BY name").all();
    const topics = conn.prepare("SELECT * FROM topics").all();
    const cache = conn.prepare("SELECT * FROM keyword_volume_cache ORDER BY keyword").all();
    const versions = conn.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
    migrateDatabase(conn, { beforeRecordVersion: () => assert.fail("v9 재실행") });
    assert.deepEqual(conn.prepare("SELECT * FROM sqlite_schema ORDER BY name").all(), schema);
    assert.deepEqual(conn.prepare("SELECT * FROM topics").all(), topics);
    assert.deepEqual(conn.prepare("SELECT * FROM keyword_volume_cache ORDER BY keyword").all(), cache);
    assert.deepEqual(conn.prepare("SELECT * FROM schema_migrations ORDER BY version").all(), versions);
  } finally {
    conn.close();
  }

  for (const [table, column] of targets) {
    const partial = new Database(":memory:");
    try {
      partial.pragma("foreign_keys = ON");
      migrateDatabase(partial);
      // 기록된 v9에서 컬럼이 빠지면 조용히 복구하지 않고 스키마 손상으로 알린다.
      partial.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      assert.throws(() => migrateDatabase(partial), new RegExp(`${table} 필수 컬럼 누락.*${column}`));
      partial.exec("DROP TABLE recovery_sessions; DELETE FROM schema_migrations WHERE version >= 9");
      // 한쪽만 이미 있는 경우에는 나머지 컬럼을 더하고 기존 값을 보존한다.
      partial.exec(`
        INSERT INTO topics (title, category) VALUES ('partial', 'test');
        INSERT INTO keyword_volume_cache (keyword, fetched_at) VALUES ('partial', '2026-09-19 12:00:00');
      `);
      const [existingTable, existingColumn] = targets.find(([name]) => name !== table)!;
      partial.exec(`UPDATE ${existingTable} SET ${existingColumn} = '{"kept":true}'`);
      migrateDatabase(partial);
      assert.deepEqual(partial.prepare(`SELECT ${existingColumn} AS value FROM ${existingTable}`).get(), { value: '{"kept":true}' });
      assert.deepEqual(partial.prepare(`SELECT ${column} AS value FROM ${table}`).get(), { value: null });

      // 두 컬럼은 있지만 버전 행이 없는 경우에도 기존 근거를 유지한다.
      partial.exec("DROP TABLE recovery_sessions; DELETE FROM schema_migrations WHERE version >= 9");
      migrateDatabase(partial);
      assert.deepEqual(partial.prepare(`SELECT ${existingColumn} AS value FROM ${existingTable}`).get(), { value: '{"kept":true}' });

      for (const definition of [
        "TEXT",
        `TEXT CHECK (${column} IS NULL OR (json_valid(${column}) AND json_type(${column}) = 'array'))`,
        `TEXT CHECK (${column} IS NULL OR (json_valid(${column}) AND json_type(${column}) = 'object') OR 1)`,
        `TEXT NOT NULL DEFAULT '{}' CHECK (${column} IS NULL OR (json_valid(${column}) AND json_type(${column}) = 'object'))`,
        `TEXT DEFAULT '{}' CHECK (${column} IS NULL OR (json_valid(${column}) AND json_type(${column}) = 'object'))`,
      ]) {
        partial.exec(`ALTER TABLE ${table} DROP COLUMN ${column}; ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
        assert.throws(() => migrateDatabase(partial), /CHECK 계약 누락|nullable TEXT 기본값 NULL 계약 누락/);
        partial.exec(`DROP TABLE recovery_sessions; DELETE FROM schema_migrations WHERE version >= 9; ALTER TABLE ${existingTable} DROP COLUMN ${existingColumn}`);
        assert.throws(() => migrateDatabase(partial), /CHECK 계약 누락|nullable TEXT 기본값 NULL 계약 누락/);
        assert.equal(partial.prepare("SELECT 1 FROM schema_migrations WHERE version = 9").get(), undefined);
        assert.ok(!(partial.pragma(`table_info(${existingTable})`) as { name: string }[]).some((item) => item.name === existingColumn));
        partial.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
        migrateDatabase(partial);
      }

      partial.exec("DELETE FROM schema_migrations WHERE version = 8");
      assert.throws(() => migrateDatabase(partial), /버전 간격.*version 9/);
    } finally {
      partial.close();
    }
  }
}
