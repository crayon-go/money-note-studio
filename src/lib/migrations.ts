import type Database from "better-sqlite3";
import { SQL_NOW } from "./kst";

const LATEST_VERSION = 10;

const VERSION_2_TABLES = new Set(["content_entities", "topic_blueprints"]);

const VERSION_2_NOT_NULL_COLUMNS: Record<string, string[]> = {
  content_entities: ["entity_type", "canonical_name", "normalized_name", "aliases", "source", "first_seen_at", "last_seen_at"],
  topic_blueprints: [
    "entity_id", "schema_version", "primary_query", "intent", "angle", "situation", "seasonal_context",
    "experience_archetype", "title_archetype", "intro_archetype", "structure_archetype", "fingerprint",
    "visual_plan", "created_at", "updated_at",
  ],
};

const VERSION_2_SQL_FRAGMENTS: Record<string, string[]> = {
  content_entities: [
    "source text not null",
    "json_valid(aliases)",
    "json_type(aliases) = 'array'",
    "json_valid(source)",
    "json_type(source) = 'object'",
  ],
  topic_blueprints: [
    "entity_id integer not null",
    "check (schema_version = 1)",
    "json_valid(situation)",
    "json_type(situation) = 'object'",
    "json_valid(seasonal_context)",
    "json_type(seasonal_context) = 'object'",
    "json_valid(structure_archetype)",
    "json_type(structure_archetype) = 'object'",
    "json_valid(visual_plan)",
    "json_type(visual_plan) = 'object'",
  ],
};

// v4에서 새로 생기는 테이블. 낮은 버전 검증에서는 건너뛴다(v2 패턴과 동일).
//
// **v5에서 이름이 바뀌었다**(`neighbor_auto_run_history` → `auto_run_history`). 글 발행 자동
// 운전까지 같은 표에 기록하게 되면서 "neighbor"가 거짓이 됐다. 그래서 이 이름은 v4 검증에서만
// 요구하고 v5부터는 없어야 한다 — 아래 네 검증기가 양쪽을 버전으로 가른다.
const VERSION_4_TABLES = new Set(["neighbor_auto_run_history"]);

// v5에서 생기는(이름이 바뀐) 테이블.
const VERSION_5_TABLES = new Set(["auto_run_history"]);

// v6에서 생기는 테이블 — 계정 보호 기록(`account_events`).
const VERSION_6_TABLES = new Set(["account_events"]);

// v8에서 **없어지는** 테이블 — 성과 수집(공감·댓글·Creator Advisor·검색 노출 체크). 2026-09-06에
// 기능을 통째로 걷어냈다. 아래 표들은 baseline(v1)에서도 더 이상 만들지 않으므로 새 DB에는
// 처음부터 없고, 옛 DB에서는 v8이 지운다. 검증은 반대 방향이다 — v8 이후에 이 표가 **남아 있으면**
// 실패다(지우는 마이그레이션이 조용히 건너뛰어지면 죽은 표가 영구히 남는다).
const VERSION_8_DROPPED_TABLES = [
  "post_metrics",
  "creator_advisor_snapshots",
  "creator_advisor_daily_metrics",
  "creator_advisor_referrer_domains",
  "creator_advisor_trend_keywords",
  "creator_advisor_article_metrics",
  "search_exposure_checks",
] as const;

// v8이 함께 지우는 설정 키 — 성과 수집 티커의 시각·주기·상한과 마지막 성공일.
const VERSION_8_DROPPED_SETTINGS = [
  "metrics_collect_after_hour",
  "metrics_collect_after_minute",
  "metrics_collect_timeout_min",
  "metrics_tick_min",
  "metrics_collect_last_success_date",
] as const;

const VERSION_3_COLUMNS: Record<string, string[]> = {
  drafts: ["generation_choices"],
};

const VERSION_3_SQL_FRAGMENTS: Record<string, string[]> = {
  drafts: [
    "generation_choices text check",
    "generation_choices is null",
    "json_valid(generation_choices)",
    "json_type(generation_choices) = 'object'",
  ],
};

// v9의 추천 당시 근거. 기존 숫자 캐시만으로는 원래 응답을 복원할 수 없어 NULL로 남긴다.
const VERSION_9_COLUMNS = [
  ["topics", "recommendation_context"],
  ["keyword_volume_cache", "evidence_json"],
] as const;

const REQUIRED_COLUMNS: Record<string, string[]> = {
  schema_migrations: ["version", "name", "applied_at"],
  topics: [
    "id", "title", "keyword", "category", "difficulty", "status", "sort_order", "created_at",
    "topic_source", "topic_intent", "topic_cluster", "topic_strategy", "suggestion_score",
    "suggestion_reason", "competition_score", "competition_summary",
  ],
  drafts: [
    "id", "topic_id", "title", "body_md", "tags", "meta_description", "tistory_category",
    "generated_at", "updated_at", "quality_report", "title_candidates",
  ],
  draft_body_images: ["draft_id", "payload", "generated_at"],
  trend_cache: ["cache_key", "payload", "fetched_at"],
  publish_schedules: [
    "id", "draft_id", "scheduled_at", "slot_kind", "status", "naver_post_url", "error_message",
    "created_at", "submitted_at", "related_added_at",
  ],
  settings: ["key", "value", "updated_at"],
  operation_logs: ["id", "kind", "status", "message", "topic_id", "draft_id", "schedule_id", "detail", "created_at"],
  neighbor_comment_history: ["blog_id", "post_log_no", "post_url", "post_published_at", "comment_text", "commented_at"],
  search_comment_history: ["blog_id", "log_no", "post_url", "comment_text", "commented_at"],
  neighbor_comment_attempt_history: ["id", "source", "blog_id", "log_no", "post_url", "keyword", "status", "message", "comment_text", "attempted_at"],
  neighbor_request_history: ["blog_id", "keyword", "status", "requested_at", "accepted_at"],
  neighbor_like_history: ["id", "source", "blog_id", "log_no", "post_url", "keyword", "status", "message", "liked_at"],
  neighbor_routines: ["id", "run_at_hour", "run_at_minute", "steps", "enabled", "last_run_date", "created_at"],
  related_link_usage: ["draft_id", "used_count", "last_used_at"],
  keyword_volume_cache: ["keyword", "monthly_pc", "monthly_mobile", "comp_idx", "fetched_at"],
  content_entities: [
    "id", "entity_type", "canonical_name", "normalized_name", "aliases", "source", "first_seen_at", "last_seen_at",
  ],
  topic_blueprints: [
    "topic_id", "entity_id", "schema_version", "primary_query", "intent", "angle", "situation",
    "seasonal_context", "experience_archetype", "title_archetype", "intro_archetype", "structure_archetype",
    "fingerprint", "visual_plan", "created_at", "updated_at",
  ],
  // v4의 이름. v5에서 auto_run_history로 바뀌었으므로 v4 검증에서만 쓰인다.
  neighbor_auto_run_history: [
    "id", "kind", "trigger_source", "run_date", "scheduled_at", "status", "keyword", "target_count",
    "visited_count", "done_count", "message", "log", "queued_at", "started_at", "finished_at", "duration_sec",
  ],
  auto_run_history: [
    "id", "kind", "trigger_source", "run_date", "scheduled_at", "status", "keyword", "target_count",
    "visited_count", "done_count", "message", "log", "queued_at", "started_at", "finished_at", "duration_sec",
  ],
  account_events: [
    "id", "occurred_at", "kind", "action", "outcome", "trigger_source", "operation", "page_state",
    "url", "message", "detail",
  ],
};

const ENSURED_COLUMNS = [
  ["neighbor_comment_history", "post_log_no", "TEXT"],
  ["drafts", "quality_report", "TEXT"],
  ["drafts", "title_candidates", "TEXT"],
  ["topics", "topic_source", "TEXT"],
  ["topics", "topic_intent", "TEXT"],
  ["topics", "topic_cluster", "TEXT"],
  ["topics", "topic_strategy", "TEXT"],
  ["topics", "suggestion_score", "INTEGER"],
  ["topics", "suggestion_reason", "TEXT"],
  ["topics", "competition_score", "INTEGER"],
  ["topics", "competition_summary", "TEXT"],
  ["publish_schedules", "related_added_at", "TEXT"],
] as const;

const REQUIRED_INDEXES: Record<string, { table: string; columns: string[]; unique: boolean }> = {
  idx_topics_status: { table: "topics", columns: ["status"], unique: false },
  idx_drafts_topic: { table: "drafts", columns: ["topic_id"], unique: false },
  idx_publish_schedules_at: { table: "publish_schedules", columns: ["scheduled_at"], unique: false },
  idx_operation_logs_created: { table: "operation_logs", columns: ["created_at"], unique: false },
  idx_operation_logs_kind: { table: "operation_logs", columns: ["kind", "status"], unique: false },
  idx_neighbor_comment_history_date: { table: "neighbor_comment_history", columns: ["post_published_at"], unique: false },
  idx_neighbor_comment_attempt_blog: { table: "neighbor_comment_attempt_history", columns: ["source", "blog_id", "status", "attempted_at"], unique: false },
  idx_neighbor_request_history_date: { table: "neighbor_request_history", columns: ["requested_at"], unique: false },
  idx_neighbor_like_history_post: { table: "neighbor_like_history", columns: ["blog_id", "log_no", "liked_at"], unique: false },
  idx_neighbor_like_history_source: { table: "neighbor_like_history", columns: ["source", "liked_at"], unique: false },
  idx_content_entities_last_seen: { table: "content_entities", columns: ["last_seen_at"], unique: false },
  idx_topic_blueprints_entity: { table: "topic_blueprints", columns: ["entity_id"], unique: false },
  idx_topic_blueprints_fingerprint: { table: "topic_blueprints", columns: ["fingerprint"], unique: false },
  idx_neighbor_auto_run_history_kind: {
    table: "neighbor_auto_run_history",
    columns: ["kind", "queued_at"],
    unique: false,
  },
  idx_auto_run_history_kind: {
    table: "auto_run_history",
    columns: ["kind", "queued_at"],
    unique: false,
  },
  idx_account_events_at: { table: "account_events", columns: ["occurred_at"], unique: false },
  idx_account_events_kind: { table: "account_events", columns: ["kind", "occurred_at"], unique: false },
};

const REQUIRED_UNIQUE_KEYS: Record<string, string[][]> = {
  settings: [["key"]],
  publish_schedules: [["draft_id"]],
  neighbor_like_history: [["source", "blog_id", "log_no"]],
  keyword_volume_cache: [["keyword"]],
  content_entities: [["entity_type", "normalized_name"]],
  topic_blueprints: [["topic_id"]],
};

const REQUIRED_FOREIGN_KEYS = [
  ["drafts", "topic_id", "topics", "id", "CASCADE"],
  ["draft_body_images", "draft_id", "drafts", "id", "CASCADE"],
  ["publish_schedules", "draft_id", "drafts", "id", "CASCADE"],
  ["operation_logs", "topic_id", "topics", "id", "SET NULL"],
  ["operation_logs", "draft_id", "drafts", "id", "SET NULL"],
  ["operation_logs", "schedule_id", "publish_schedules", "id", "SET NULL"],
  ["related_link_usage", "draft_id", "drafts", "id", "CASCADE"],
  ["topic_blueprints", "topic_id", "topics", "id", "CASCADE"],
  ["topic_blueprints", "entity_id", "content_entities", "id", "RESTRICT"],
] as const;

export interface MigrationOptions {
  beforeRecordVersion?: (version: number) => void;
}

export function migrateDatabase(d: Database.Database, options: MigrationOptions = {}): void {
  const migrate = d.transaction(() => {
    const hasMigrationTable = tableExists(d, "schema_migrations");
    const versions = hasMigrationTable
      ? d.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]
      : [];
    const future = versions.find((row) => row.version > LATEST_VERSION);
    if (future) {
      throw new Error(`지원하지 않는 미래 데이터베이스 버전입니다: ${future.version} (최신 지원 버전: ${LATEST_VERSION})`);
    }
    const recordedVersions = new Set(versions.map((row) => row.version));
    if (recordedVersions.has(2) && !recordedVersions.has(1)) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 2가 있지만 version 1이 없습니다.");
    }
    if (recordedVersions.has(3) && (!recordedVersions.has(1) || !recordedVersions.has(2))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 3이 있지만 version 1 또는 version 2가 없습니다.");
    }
    if (recordedVersions.has(4) && (!recordedVersions.has(1) || !recordedVersions.has(2) || !recordedVersions.has(3))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 4가 있지만 version 1~3 중 빠진 버전이 있습니다.");
    }
    if (recordedVersions.has(5) && [1, 2, 3, 4].some((version) => !recordedVersions.has(version))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 5가 있지만 version 1~4 중 빠진 버전이 있습니다.");
    }
    if (recordedVersions.has(6) && [1, 2, 3, 4, 5].some((version) => !recordedVersions.has(version))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 6이 있지만 version 1~5 중 빠진 버전이 있습니다.");
    }
    if (recordedVersions.has(7) && [1, 2, 3, 4, 5, 6].some((version) => !recordedVersions.has(version))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 7이 있지만 version 1~6 중 빠진 버전이 있습니다.");
    }
    if (recordedVersions.has(8) && [1, 2, 3, 4, 5, 6, 7].some((version) => !recordedVersions.has(version))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 8이 있지만 version 1~7 중 빠진 버전이 있습니다.");
    }
    if (recordedVersions.has(9) && [1, 2, 3, 4, 5, 6, 7, 8].some((version) => !recordedVersions.has(version))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 9가 있지만 version 1~8 중 빠진 버전이 있습니다.");
    }
    if (recordedVersions.has(10) && [1, 2, 3, 4, 5, 6, 7, 8, 9].some((version) => !recordedVersions.has(version))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 10 이전 버전이 빠졌습니다.");
    }

    if (!hasMigrationTable) {
      d.exec(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
    }

    if (!versions.some((row) => row.version === 1)) {
      applyVersion1(d);
      validateSchema(d, 1);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(1);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(1, "baseline");
    }

    if (!versions.some((row) => row.version === 2)) {
      applyVersion2(d);
      validateSchema(d, 2);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(2);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(2, "content-blueprints");
    }

    if (!versions.some((row) => row.version === 3)) {
      applyVersion3(d);
      validateSchema(d, 3);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(3);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(3, "draft-generation-choices");
    }

    if (!versions.some((row) => row.version === 4)) {
      applyVersion4(d);
      validateSchema(d, 4);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(4);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(4, "neighbor-auto-run-history");
    }

    if (!versions.some((row) => row.version === 5)) {
      applyVersion5(d);
      validateSchema(d, 5);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(5);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(5, "auto-run-history");
    }

    if (!versions.some((row) => row.version === 6)) {
      applyVersion6(d);
      validateSchema(d, 6);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(6);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(6, "account-events");
    }

    if (!versions.some((row) => row.version === 7)) {
      applyVersion7(d);
      validateSchema(d, 7);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(7);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(7, "kst-timestamps");
    }

    if (!versions.some((row) => row.version === 8)) {
      applyVersion8(d);
      validateSchema(d, 8);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(8);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(8, "drop-metrics");
    }

    if (!versions.some((row) => row.version === 9)) {
      applyVersion9(d);
      validateSchema(d, 9);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(9);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(9, "recommendation-context");
    }

    if (!versions.some((row) => row.version === 10)) {
      // 초안 삭제 뒤에도 원문과 소진된 시도는 남아야 하므로 FK를 두지 않는다.
      d.exec(`CREATE TABLE recovery_sessions (
        input_key TEXT PRIMARY KEY NOT NULL,
        draft_id INTEGER NOT NULL,
        topic_id INTEGER NOT NULL,
        draft_ids TEXT NOT NULL CHECK (json_valid(draft_ids) AND json_type(draft_ids) = 'array'),
        original_json TEXT NOT NULL CHECK (json_valid(original_json) AND json_type(original_json) = 'object'),
        attempts_json TEXT NOT NULL CHECK (json_valid(attempts_json) AND json_type(attempts_json) = 'array'),
        cache_json TEXT NOT NULL CHECK (json_valid(cache_json) AND json_type(cache_json) = 'object'),
        status TEXT NOT NULL CHECK (status IN ('running', 'held', 'ready')),
        reasons_json TEXT NOT NULL CHECK (json_valid(reasons_json) AND json_type(reasons_json) = 'array'),
        owner_token TEXT,
        lease_until TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK ((owner_token IS NULL) = (lease_until IS NULL))
      );
      CREATE INDEX idx_recovery_sessions_draft ON recovery_sessions(draft_id);
      CREATE UNIQUE INDEX idx_recovery_sessions_owner ON recovery_sessions(topic_id) WHERE owner_token IS NOT NULL;`);
      validateSchema(d, 10);
      options.beforeRecordVersion?.(10);
      d.prepare(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (10, 'draft-recovery', ${SQL_NOW})`).run();
    }

    validateSchema(d, LATEST_VERSION);
    validateForeignKeys(d);
  });

  migrate.immediate();
}

// 계정 보호 기록(`account_events`) — 로그인·세션·보호조치·계정을 쓴 작업을 한 줄씩 남긴다.
//
// 왜 `operation_logs`로 안 하는가: 그 표의 `kind`는 콘텐츠 파이프라인(draft·images·publish·
// neighbor)이고, 로그인·세션 확인은 **어느 파이프라인에도 속하지 않는다**. 2026-08~09 보호조치
// 때 남은 기록이 `login-backoff.json`의 실패 횟수 하나뿐이어서 "무엇을 하다가 걸렸는지"를
// 재구성할 수 없었다. 그래서 이 표는 계정 관점의 시간표다 — 이 시각에 어떤 작업이 계정을 쓰고
// 있었고(`operation`), 네이버가 어떤 화면을 돌려줬는지(`page_state`)를 함께 적는다.
//
// `detail`에는 그 순간의 활동량(오늘 신청·하트·댓글·발행 수)을 넣는다. 보호조치는 단일 사건이
// 아니라 누적 신호로 걸리므로, 사후 판단에는 시각보다 그 직전 활동량이 중요하다.
//
// 시각은 `datetime('now','localtime')`으로 넣는다(다른 표와 같은 규칙 — CURRENT_TIMESTAMP는
// UTC라서 화면에 9시간 전으로 찍힌다). 그래서 DEFAULT를 두지 않고 INSERT에서 명시한다.
//
// 외래키를 두지 않는다: 이 표는 초안·예약과 무관하고, 계정 사건은 관련 행이 지워진 뒤에도
// 남아야 하는 기록이다.
function applyVersion6(d: Database.Database): void {
  d.exec(`
    CREATE TABLE account_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      occurred_at TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('login', 'session', 'protection', 'operation', 'guard')),
      action TEXT NOT NULL CHECK (trim(action) <> ''),
      outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'fail', 'blocked', 'detected', 'info')),
      trigger_source TEXT CHECK (trigger_source IS NULL OR trigger_source IN ('auto', 'manual')),
      operation TEXT,
      page_state TEXT,
      url TEXT,
      message TEXT,
      detail TEXT CHECK (detail IS NULL OR (json_valid(detail) AND json_type(detail) = 'object'))
    );

    CREATE INDEX idx_account_events_at ON account_events(occurred_at);
    CREATE INDEX idx_account_events_kind ON account_events(kind, occurred_at);
  `);
}

// 자동실행 이력 표를 이웃 전용에서 **전체 자동화 공용**으로 바꾼다.
//
// 두 가지가 함께 필요해서 한 버전으로 묶었다. ①이름 — 글 발행 자동 운전(autopilot)도 같은 표에
// 기록하므로 `neighbor_`가 거짓이 된다. ②status에 'warn' 추가 — 자동 운전은 단계가 여러 개라
// "발행은 됐는데 성과 수집이 실패한" 실행이 실제로 있다. 그걸 'failed'로 적으면 성공한 발행이
// 실패로 보이고, 'success'로 적으면 실패가 사라진다. CHECK 제약은 ALTER로 못 바꾸므로 어차피
// 표를 다시 만들어야 하고, 그 참에 이름도 같이 바꾼다.
//
// 행은 그대로 옮긴다(id 포함) — 화면의 "최근 5회"가 이 마이그레이션에서 비지 않아야 한다.
function applyVersion5(d: Database.Database): void {
  d.exec(`
    CREATE TABLE auto_run_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (trim(kind) <> ''),
      trigger_source TEXT NOT NULL CHECK (trigger_source IN ('auto', 'manual')),
      run_date TEXT NOT NULL CHECK (trim(run_date) <> ''),
      scheduled_at TEXT,
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'success', 'warn', 'failed', 'cancelled')),
      keyword TEXT,
      target_count INTEGER,
      visited_count INTEGER,
      done_count INTEGER,
      message TEXT,
      log TEXT CHECK (log IS NULL OR (json_valid(log) AND json_type(log) = 'array')),
      queued_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      duration_sec INTEGER
    );

    INSERT INTO auto_run_history (
      id, kind, trigger_source, run_date, scheduled_at, status, keyword, target_count,
      visited_count, done_count, message, log, queued_at, started_at, finished_at, duration_sec
    )
    SELECT id, kind, trigger_source, run_date, scheduled_at, status, keyword, target_count,
           visited_count, done_count, message, log, queued_at, started_at, finished_at, duration_sec
    FROM neighbor_auto_run_history;

    DROP TABLE neighbor_auto_run_history;

    CREATE INDEX idx_auto_run_history_kind ON auto_run_history(kind, queued_at);
  `);
}

// 이웃 자동실행 1회 = 1행. 화면이 "언제 시작해 언제 끝났고 몇 개 했는지"를 보여줄 유일한
// 근거다. operation_logs로는 못 한다 — 거기엔 시작·완료가 별개 행으로 흩어져 있고 한 쌍으로
// 묶을 키가 없다.
//
// 시각은 전부 `datetime('now','localtime')`으로 넣는다(다른 테이블과 같은 규칙 —
// SQLite의 CURRENT_TIMESTAMP는 UTC라서 화면에 9시간 전으로 찍힌다). 그래서 DEFAULT를 두지
// 않고 INSERT에서 명시한다.
function applyVersion4(d: Database.Database): void {
  d.exec(`
    CREATE TABLE neighbor_auto_run_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (trim(kind) <> ''),
      trigger_source TEXT NOT NULL CHECK (trigger_source IN ('auto', 'manual')),
      run_date TEXT NOT NULL CHECK (trim(run_date) <> ''),
      scheduled_at TEXT,
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'success', 'failed', 'cancelled')),
      keyword TEXT,
      target_count INTEGER,
      visited_count INTEGER,
      done_count INTEGER,
      message TEXT,
      log TEXT CHECK (log IS NULL OR (json_valid(log) AND json_type(log) = 'array')),
      queued_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      duration_sec INTEGER
    );

    CREATE INDEX idx_neighbor_auto_run_history_kind ON neighbor_auto_run_history(kind, queued_at);
  `);
}

function applyVersion3(d: Database.Database): void {
  d.exec(`
    ALTER TABLE drafts ADD COLUMN generation_choices TEXT CHECK (
      generation_choices IS NULL OR (
        json_valid(generation_choices) AND json_type(generation_choices) = 'object'
      )
    )
  `);
}

function applyVersion2(d: Database.Database): void {
  d.exec(`
    CREATE TABLE content_entities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL CHECK (trim(entity_type) <> ''),
      canonical_name TEXT NOT NULL CHECK (trim(canonical_name) <> ''),
      normalized_name TEXT NOT NULL CHECK (trim(normalized_name) <> ''),
      aliases TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(aliases) AND json_type(aliases) = 'array'),
      source TEXT NOT NULL DEFAULT '{"sources":[],"evidence":[]}' CHECK (
        json_valid(source) AND json_type(source) = 'object'
      ),
      first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(entity_type, normalized_name)
    );

    CREATE TABLE topic_blueprints (
      topic_id INTEGER PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
      entity_id INTEGER NOT NULL REFERENCES content_entities(id) ON DELETE RESTRICT,
      schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version = 1),
      primary_query TEXT NOT NULL CHECK (trim(primary_query) <> ''),
      intent TEXT NOT NULL CHECK (trim(intent) <> ''),
      angle TEXT NOT NULL CHECK (trim(angle) <> ''),
      situation TEXT NOT NULL CHECK (json_valid(situation) AND json_type(situation) = 'object'),
      seasonal_context TEXT NOT NULL CHECK (json_valid(seasonal_context) AND json_type(seasonal_context) = 'object'),
      experience_archetype TEXT NOT NULL CHECK (trim(experience_archetype) <> ''),
      title_archetype TEXT NOT NULL CHECK (trim(title_archetype) <> ''),
      intro_archetype TEXT NOT NULL CHECK (trim(intro_archetype) <> ''),
      structure_archetype TEXT NOT NULL CHECK (json_valid(structure_archetype) AND json_type(structure_archetype) = 'object'),
      fingerprint TEXT NOT NULL CHECK (trim(fingerprint) <> ''),
      visual_plan TEXT NOT NULL CHECK (json_valid(visual_plan) AND json_type(visual_plan) = 'object'),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX idx_content_entities_last_seen ON content_entities(last_seen_at);
    CREATE INDEX idx_topic_blueprints_entity ON topic_blueprints(entity_id);
    CREATE INDEX idx_topic_blueprints_fingerprint ON topic_blueprints(fingerprint);
  `);
}

function applyVersion1(d: Database.Database): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS topics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      keyword TEXT,
      category TEXT NOT NULL,
      difficulty INTEGER DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'queued',
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      topic_source TEXT,
      topic_intent TEXT,
      topic_cluster TEXT,
      topic_strategy TEXT,
      suggestion_score INTEGER,
      suggestion_reason TEXT,
      competition_score INTEGER,
      competition_summary TEXT
    );

    CREATE TABLE IF NOT EXISTS drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
      title TEXT,
      body_md TEXT,
      tags TEXT,
      meta_description TEXT,
      tistory_category TEXT,
      generated_at TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      quality_report TEXT,
      title_candidates TEXT
    );

    CREATE TABLE IF NOT EXISTS draft_body_images (
      draft_id INTEGER PRIMARY KEY REFERENCES drafts(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      generated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS trend_cache (
      cache_key TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      fetched_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS publish_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_id INTEGER NOT NULL UNIQUE REFERENCES drafts(id) ON DELETE CASCADE,
      scheduled_at TEXT NOT NULL,
      slot_kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      naver_post_url TEXT,
      error_message TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      submitted_at TEXT,
      related_added_at TEXT
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS operation_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      message TEXT NOT NULL,
      topic_id INTEGER REFERENCES topics(id) ON DELETE SET NULL,
      draft_id INTEGER REFERENCES drafts(id) ON DELETE SET NULL,
      schedule_id INTEGER REFERENCES publish_schedules(id) ON DELETE SET NULL,
      detail TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS neighbor_comment_history (
      blog_id TEXT PRIMARY KEY,
      post_log_no TEXT,
      post_url TEXT NOT NULL,
      post_published_at TEXT NOT NULL,
      comment_text TEXT,
      commented_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS search_comment_history (
      blog_id TEXT NOT NULL,
      log_no TEXT NOT NULL,
      post_url TEXT NOT NULL,
      comment_text TEXT,
      commented_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (blog_id, log_no)
    );

    CREATE TABLE IF NOT EXISTS neighbor_comment_attempt_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      blog_id TEXT NOT NULL,
      log_no TEXT,
      post_url TEXT,
      keyword TEXT,
      status TEXT NOT NULL,
      message TEXT,
      comment_text TEXT,
      attempted_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS neighbor_request_history (
      blog_id TEXT PRIMARY KEY,
      keyword TEXT,
      status TEXT NOT NULL DEFAULT 'requested',
      requested_at TEXT DEFAULT CURRENT_TIMESTAMP,
      accepted_at TEXT
    );

    CREATE TABLE IF NOT EXISTS neighbor_like_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      blog_id TEXT NOT NULL,
      log_no TEXT NOT NULL,
      post_url TEXT NOT NULL,
      keyword TEXT,
      status TEXT NOT NULL,
      message TEXT,
      liked_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(source, blog_id, log_no)
    );

    CREATE TABLE IF NOT EXISTS neighbor_routines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_at_hour INTEGER NOT NULL,
      run_at_minute INTEGER NOT NULL DEFAULT 0,
      steps TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_date TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS related_link_usage (
      draft_id INTEGER PRIMARY KEY REFERENCES drafts(id) ON DELETE CASCADE,
      used_count INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT
    );

    CREATE TABLE IF NOT EXISTS keyword_volume_cache (
      keyword TEXT PRIMARY KEY,
      monthly_pc INTEGER,
      monthly_mobile INTEGER,
      comp_idx TEXT,
      fetched_at TEXT NOT NULL
    );
  `);

  for (const [table, column, type] of ENSURED_COLUMNS) {
    ensureColumn(d, table, column, type);
  }

  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_topics_status ON topics(status);
    CREATE INDEX IF NOT EXISTS idx_drafts_topic ON drafts(topic_id);
    CREATE INDEX IF NOT EXISTS idx_publish_schedules_at ON publish_schedules(scheduled_at);
    CREATE INDEX IF NOT EXISTS idx_operation_logs_created ON operation_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_operation_logs_kind ON operation_logs(kind, status);
    CREATE INDEX IF NOT EXISTS idx_neighbor_comment_history_date ON neighbor_comment_history(post_published_at);
    CREATE INDEX IF NOT EXISTS idx_neighbor_comment_attempt_blog ON neighbor_comment_attempt_history(source, blog_id, status, attempted_at);
    CREATE INDEX IF NOT EXISTS idx_neighbor_request_history_date ON neighbor_request_history(requested_at);
    CREATE INDEX IF NOT EXISTS idx_neighbor_like_history_post ON neighbor_like_history(blog_id, log_no, liked_at);
    CREATE INDEX IF NOT EXISTS idx_neighbor_like_history_source ON neighbor_like_history(source, liked_at);
  `);

  d.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('daily_publish_count', '3')").run();
}

// 저장된 시각을 전부 KST로 옮긴다(2026-09-06).
//
// 무엇이 어긋나 있었나: 테이블 DEFAULT는 `CURRENT_TIMESTAMP`(**UTC**)인데, 이웃 이력 몇 개는
// 명시적으로 `datetime('now','localtime')`(**KST**)을 넘겼다. 그래서 같은 사건이
// `search_comment_history`에는 `2026-08-11 05:38:50`, `neighbor_comment_attempt_history`에는
// `2026-08-11 14:38:50`으로 — 정확히 9시간 차이로 — 남아 있었다(실측). 보호조치 사고를 되짚을 때
// 두 화면의 순서를 잘못 읽게 만드는 종류의 어긋남이고, 크래시도 경고도 없다.
// 여기서부터는 `src/lib/kst.ts`의 상수만 지나므로 새로 쓰는 값은 전부 KST다.
//
// 변환식은 `datetime(col, 'localtime')`이다 — SQLite는 인자를 UTC로 읽고 기기 지역 시각으로
// 바꾼다. ISO-Z(`2026-09-10T05:40:00.000Z`)도 같은 함수가 `2026-09-10 14:40:00`으로 정규화해서,
// 형식 통일까지 한 번에 된다.
//
// 조건 셋은 각각 이유가 있다:
//   - `COALESCE(datetime(...), col)` — 읽을 수 없는 값이면 `datetime()`이 NULL을 준다. 그대로
//     쓰면 원본이 지워지고 복구할 근거가 사라진다. 옛 값을 남기는 편이 낫다(폴백을 두는 이유:
//     손실이 되돌릴 수 없고, 남겨 두면 다음에 눈으로 볼 수 있다).
//   - `col LIKE '%:%'` — 시각 성분이 있는 값만. 날짜만 든 값(`2026-08-11`)에 씌우면
//     `2026-08-11 09:00:00`이 되어 없던 시각이 생긴다.
//   - ISO 컬럼은 `col LIKE '%T%'`까지 좁힌다. 이 컬럼들은 예전 코드가 `toISOString()`으로만
//     채웠으니, 새 코드가 이미 KST로 적은 행이 섞여 있어도 건드리지 않는다.
//
// **KST로 이미 적혀 있던 컬럼은 목록에 없다** — `neighbor_request_history`,
// `neighbor_like_history`, `neighbor_comment_attempt_history`, `account_events`,
// `auto_run_history`. 한 번 더 더하면 9시간이 앞으로 밀린다.
// 네이버가 준 값(`neighbor_comment_history.post_published_at`)과 날짜 컬럼(`measured_date`·
// `checked_date`·`run_date`), 시:분 문자열(`auto_run_history.scheduled_at`)도 대상이 아니다.
//
// 표를 다시 만들지 않으므로 `DEFAULT CURRENT_TIMESTAMP`는 그대로 남는다(SQLite는 컬럼 기본값을
// ALTER로 못 바꾸고, 이 마이그레이션은 `foreign_keys = ON`인 트랜잭션 안에서 돈다 — 그 안에서는
// PRAGMA를 끌 수 없어 부모 표를 재생성할 수 없다). 대신 **어느 경로도 기본값에 기대지 않는다**:
// 시각을 쓰는 자리는 전부 `SQL_NOW`를 명시하고, `scripts/test.ts`가 그것을 단정으로 막는다.
const VERSION_7_UTC_COLUMNS: Record<string, string[]> = {
  schema_migrations: ["applied_at"],
  content_entities: ["first_seen_at", "last_seen_at"],
  topic_blueprints: ["created_at", "updated_at"],
  topics: ["created_at"],
  drafts: ["generated_at", "updated_at"],
  draft_body_images: ["generated_at"],
  trend_cache: ["fetched_at"],
  keyword_volume_cache: ["fetched_at"],
  publish_schedules: ["created_at", "submitted_at", "related_added_at"],
  settings: ["updated_at"],
  operation_logs: ["created_at"],
  neighbor_comment_history: ["commented_at"],
  search_comment_history: ["commented_at"],
  neighbor_routines: ["created_at"],
  related_link_usage: ["last_used_at"],
};

// `toISOString()`으로 채워진 컬럼. 위와 같은 변환이지만 ISO 형태인 행만 손댄다.
//
// 두 목록에 성과 표(`post_metrics`·`creator_advisor_*`·`search_exposure_checks`)가 없는 이유:
// v8이 그 표들을 지우므로 v7이 값을 옮길 필요가 없다. v7·v8을 한 번에 지나는 옛 DB에서도
// 변환 직후 삭제될 값이라 결과는 같고, `convert()`가 표 존재를 먼저 보므로 없는 표도 안전하다.
const VERSION_7_ISO_COLUMNS: Record<string, string[]> = {
  publish_schedules: ["scheduled_at"],
};

function applyVersion7(d: Database.Database): void {
  const convert = (table: string, column: string, isoOnly: boolean) => {
    // 표·컬럼이 없는 DB도 있다(옛 백업에서 되살린 경우). 없으면 조용히 건너뛴다 —
    // 이 마이그레이션은 값의 기준 시간대만 바꾸므로 대상이 없으면 할 일도 없다.
    if (!tableExists(d, table)) return;
    const columns = d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
    if (!columns.some((item) => item.name === column)) return;
    const isoGuard = isoOnly ? ` AND "${column}" LIKE '%T%'` : "";
    d.exec(
      `UPDATE "${table}"
       SET "${column}" = COALESCE(datetime("${column}", 'localtime'), "${column}")
       WHERE "${column}" IS NOT NULL AND "${column}" LIKE '%:%'${isoGuard}`
    );
  };
  for (const [table, columns] of Object.entries(VERSION_7_UTC_COLUMNS)) {
    for (const column of columns) convert(table, column, false);
  }
  for (const [table, columns] of Object.entries(VERSION_7_ISO_COLUMNS)) {
    for (const column of columns) convert(table, column, true);
  }
}

// 성과 수집 제거(2026-09-06) — 표 7개와 설정 키 5개를 지운다.
//
// 왜 지우는가: 매일 05:30 로그인 세션으로 발행 글 전부(36편)와 Creator Advisor 페이지를 열어
// 모은 결과가 한 달 뒤에도 "공감 전부 0·댓글 0~2"였고, 글별 조회 수집은 매일 전부 실패했다.
// 판단에 쓸 숫자가 안 나오는데 규칙적인 접촉만 남는 기능이라 화면·티커·API를 함께 걷어냈다.
//
// DROP만 있고 데이터 이관은 없다 — 남길 만한 값이 없었다(백업은 `npm run backup`이 남긴다).
// 표 삭제는 인덱스까지 함께 지운다. 외래키 부모가 아닌 표들만이라(`related_link_usage`는
// 성과가 아니라 관련글 분배용이므로 남긴다) `foreign_keys = ON` 트랜잭션 안에서 그대로 된다.
// `IF EXISTS`인 이유: 새 DB는 baseline이 이 표를 만들지 않아 처음부터 없다.
function applyVersion8(d: Database.Database): void {
  for (const table of VERSION_8_DROPPED_TABLES) {
    d.exec(`DROP TABLE IF EXISTS "${table}"`);
  }
  const placeholders = VERSION_8_DROPPED_SETTINGS.map(() => "?").join(", ");
  d.prepare(`DELETE FROM settings WHERE key IN (${placeholders})`).run(...VERSION_8_DROPPED_SETTINGS);
}

function applyVersion9(d: Database.Database): void {
  for (const [table, column] of VERSION_9_COLUMNS) {
    // 일부 컬럼이 이미 있는 DB는 값을 보존하고, 아래 검증에서 제약까지 확인한다.
    ensureColumn(d, table, column, `TEXT CHECK (
      ${column} IS NULL OR (json_valid(${column}) AND json_type(${column}) = 'object')
    )`);
  }
}

function tableExists(d: Database.Database, table: string): boolean {
  return d.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) != null;
}

function ensureColumn(d: Database.Database, table: string, column: string, type: string): void {
  const columns = d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
  if (!columns.some((item) => item.name === column)) {
    d.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${type}`);
  }
}

function validateSchema(d: Database.Database, version: number): void {
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    if (version < 2 && VERSION_2_TABLES.has(table)) continue;
    if (version < 4 && VERSION_4_TABLES.has(table)) continue;
    // 이름이 바뀐 표 — v4에서만 옛 이름, v5부터 새 이름.
    if (version >= 5 && VERSION_4_TABLES.has(table)) continue;
    if (version < 5 && VERSION_5_TABLES.has(table)) continue;
    if (version < 6 && VERSION_6_TABLES.has(table)) continue;
    if (!tableExists(d, table)) throw new Error(`마이그레이션 검증 실패: 필수 테이블 ${table}이(가) 없습니다.`);
    const actual = new Set((d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name));
    const missing = required.filter((column) => !actual.has(column));
    if (missing.length > 0) {
      throw new Error(`마이그레이션 검증 실패: ${table} 필수 컬럼 누락 (${missing.join(", ")})`);
    }
  }
  if (version >= 3) {
    for (const [table, required] of Object.entries(VERSION_3_COLUMNS)) {
      const actual = new Set((d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name));
      const missing = required.filter((column) => !actual.has(column));
      if (missing.length > 0) {
        throw new Error(`마이그레이션 검증 실패: ${table} 필수 컬럼 누락 (${missing.join(", ")})`);
      }
    }
  }
  validateIndexes(d, version);
  validateUniqueKeys(d, version);
  validateForeignKeyDefinitions(d, version);
  if (version >= 2) validateVersion2Contracts(d);
  if (version >= 3) validateVersion3Contracts(d);
  if (version >= 9) validateVersion9Contracts(d);
  if (version >= 10) {
    const columns = d.prepare("PRAGMA table_info(recovery_sessions)").all() as { name: string; notnull: number; pk: number }[];
    for (const name of ["input_key", "draft_id", "topic_id", "draft_ids", "original_json", "attempts_json", "cache_json", "status", "reasons_json", "created_at", "updated_at"]) {
      if (!columns.some((column) => column.name === name && column.notnull === 1)) {
        throw new Error(`마이그레이션 검증 실패: recovery_sessions.${name} 계약 누락`);
      }
    }
    if (!columns.some((column) => column.name === "input_key" && column.pk === 1) ||
        !columns.some((column) => column.name === "owner_token") || !columns.some((column) => column.name === "lease_until") ||
        d.prepare("PRAGMA foreign_key_list(recovery_sessions)").all().length) {
      throw new Error("마이그레이션 검증 실패: 복구 이력 독립 보존 계약 누락");
    }
    const index = d.prepare("SELECT sql FROM sqlite_schema WHERE name='idx_recovery_sessions_owner'").get() as { sql: string } | undefined;
    if (!index?.sql.includes("UNIQUE INDEX") || !index.sql.includes("recovery_sessions(topic_id) WHERE owner_token IS NOT NULL")) {
      throw new Error("마이그레이션 검증 실패: 복구 동시 실행 잠금 계약 누락");
    }
    const table = d.prepare("SELECT sql FROM sqlite_schema WHERE name='recovery_sessions'").get() as { sql: string };
    const sql = table.sql.replace(/\s+/g, " ").toLowerCase();
    for (const [column, type] of [["draft_ids", "array"], ["original_json", "object"], ["attempts_json", "array"], ["cache_json", "object"], ["reasons_json", "array"]]) {
      if (!sql.includes(`check (json_valid(${column}) and json_type(${column}) = '${type}')`)) {
        throw new Error(`마이그레이션 검증 실패: recovery_sessions.${column} JSON 계약 누락`);
      }
    }
    if (!sql.includes("check ((owner_token is null) = (lease_until is null))") || !sql.includes("check (status in ('running', 'held', 'ready'))")) {
      throw new Error("마이그레이션 검증 실패: 복구 소유권·상태 계약 누락");
    }
  }
  if (version >= 8) {
    for (const table of VERSION_8_DROPPED_TABLES) {
      if (tableExists(d, table)) {
        throw new Error(`마이그레이션 검증 실패: v8에서 지운 표 ${table}이(가) 남아 있습니다.`);
      }
    }
  }
}

function validateVersion9Contracts(d: Database.Database): void {
  for (const [table, column] of VERSION_9_COLUMNS) {
    const columns = d.prepare(`PRAGMA table_info("${table}")`).all() as {
      name: string; type: string; notnull: number; dflt_value: string | null;
    }[];
    const actual = columns.find((item) => item.name === column);
    if (!actual) throw new Error(`마이그레이션 검증 실패: ${table} 필수 컬럼 누락 (${column})`);
    if (actual.type.toUpperCase() !== "TEXT" || actual.notnull !== 0 ||
        (actual.dflt_value !== null && actual.dflt_value.toUpperCase() !== "NULL")) {
      throw new Error(`마이그레이션 검증 실패: ${table}.${column} nullable TEXT 기본값 NULL 계약 누락`);
    }
    const row = d.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) as { sql: string };
    // 괄호 주변 공백 차이는 허용하되, OR로 무력화된 CHECK는 받아들이지 않는다.
    const normalizedSql = row.sql.replace(/"/g, "").replace(/\s+/g, " ")
      .replace(/\s*([()])\s*/g, "$1").toLowerCase();
    const fragment = `check(${column} is null or(json_valid(${column})and json_type(${column})= 'object'))`;
    if (!normalizedSql.includes(fragment)) {
      throw new Error(`마이그레이션 검증 실패: ${table}.${column} CHECK 계약 누락 (${fragment})`);
    }
  }
}

function validateVersion2Contracts(d: Database.Database): void {
  for (const [table, requiredColumns] of Object.entries(VERSION_2_NOT_NULL_COLUMNS)) {
    const columns = d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; notnull: number }[];
    for (const required of requiredColumns) {
      if (columns.find((column) => column.name === required)?.notnull !== 1) {
        throw new Error(`마이그레이션 검증 실패: ${table}.${required} NOT NULL 계약 누락`);
      }
    }
    const row = d.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) as
      | { sql: string | null }
      | undefined;
    const normalizedSql = (row?.sql ?? "").replace(/\s+/g, " ").toLowerCase();
    for (const fragment of VERSION_2_SQL_FRAGMENTS[table] ?? []) {
      if (!normalizedSql.includes(fragment.toLowerCase())) {
        throw new Error(`마이그레이션 검증 실패: ${table} CHECK 계약 누락 (${fragment})`);
      }
    }
  }
}

function validateVersion3Contracts(d: Database.Database): void {
  for (const [table, fragments] of Object.entries(VERSION_3_SQL_FRAGMENTS)) {
    const columns = d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; notnull: number }[];
    if (columns.find((column) => column.name === "generation_choices")?.notnull !== 0) {
      throw new Error(`마이그레이션 검증 실패: ${table}.generation_choices nullable 계약 누락`);
    }
    const row = d.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) as
      | { sql: string | null }
      | undefined;
    const normalizedSql = (row?.sql ?? "").replace(/\s+/g, " ").toLowerCase();
    for (const fragment of fragments) {
      if (!normalizedSql.includes(fragment.toLowerCase())) {
        throw new Error(`마이그레이션 검증 실패: ${table} CHECK 계약 누락 (${fragment})`);
      }
    }
  }
}

function validateIndexes(d: Database.Database, version: number): void {
  for (const [name, expected] of Object.entries(REQUIRED_INDEXES)) {
    if (version < 2 && VERSION_2_TABLES.has(expected.table)) continue;
    if (version < 4 && VERSION_4_TABLES.has(expected.table)) continue;
    if (version >= 5 && VERSION_4_TABLES.has(expected.table)) continue;
    if (version < 5 && VERSION_5_TABLES.has(expected.table)) continue;
    if (version < 6 && VERSION_6_TABLES.has(expected.table)) continue;
    const row = d.prepare("SELECT tbl_name FROM sqlite_schema WHERE type = 'index' AND name = ?").get(name) as
      | { tbl_name: string }
      | undefined;
    if (!row) throw new Error(`마이그레이션 검증 실패: 필수 인덱스 ${name}이(가) 없습니다.`);
    if (row.tbl_name !== expected.table) {
      throw new Error(`마이그레이션 검증 실패: ${name} 인덱스 테이블 불일치 (${row.tbl_name})`);
    }
    const actual = (d.prepare(`PRAGMA index_info("${name}")`).all() as { name: string }[]).map((item) => item.name);
    if (actual.join("\0") !== expected.columns.join("\0")) {
      throw new Error(`마이그레이션 검증 실패: ${name} 인덱스 컬럼 불일치 (${actual.join(", ")})`);
    }
    const index = (d.prepare(`PRAGMA index_list("${expected.table}")`).all() as { name: string; unique: number }[])
      .find((item) => item.name === name);
    if (!index || Boolean(index.unique) !== expected.unique) {
      throw new Error(`마이그레이션 검증 실패: ${name} UNIQUE 속성 불일치`);
    }
  }
}

function validateUniqueKeys(d: Database.Database, version: number): void {
  for (const [table, requiredKeys] of Object.entries(REQUIRED_UNIQUE_KEYS)) {
    if (version < 2 && VERSION_2_TABLES.has(table)) continue;
    if (version < 4 && VERSION_4_TABLES.has(table)) continue;
    // 이름이 바뀐 표 — v4에서만 옛 이름, v5부터 새 이름.
    if (version >= 5 && VERSION_4_TABLES.has(table)) continue;
    if (version < 5 && VERSION_5_TABLES.has(table)) continue;
    if (version < 6 && VERSION_6_TABLES.has(table)) continue;
    const available: string[][] = [];
    const primary = (d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; pk: number }[])
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);
    if (primary.length > 0) available.push(primary);
    const indexes = d.prepare(`PRAGMA index_list("${table}")`).all() as { name: string; unique: number }[];
    for (const index of indexes.filter((item) => item.unique === 1)) {
      available.push(
        (d.prepare(`PRAGMA index_info("${index.name}")`).all() as { name: string }[]).map((column) => column.name)
      );
    }
    for (const required of requiredKeys) {
      if (!available.some((columns) => columns.join("\0") === required.join("\0"))) {
        throw new Error(`마이그레이션 검증 실패: ${table} UNIQUE(${required.join(", ")}) 누락`);
      }
    }
  }
}

function validateForeignKeyDefinitions(d: Database.Database, version: number): void {
  for (const [table, from, targetTable, to, onDelete] of REQUIRED_FOREIGN_KEYS) {
    if (version < 2 && VERSION_2_TABLES.has(table)) continue;
    if (version < 4 && VERSION_4_TABLES.has(table)) continue;
    // 이름이 바뀐 표 — v4에서만 옛 이름, v5부터 새 이름.
    if (version >= 5 && VERSION_4_TABLES.has(table)) continue;
    if (version < 5 && VERSION_5_TABLES.has(table)) continue;
    if (version < 6 && VERSION_6_TABLES.has(table)) continue;
    const foreignKeys = d.prepare(`PRAGMA foreign_key_list("${table}")`).all() as {
      table: string;
      from: string;
      to: string;
      on_delete: string;
    }[];
    const found = foreignKeys.some((foreignKey) =>
      foreignKey.from === from &&
      foreignKey.table === targetTable &&
      foreignKey.to === to &&
      foreignKey.on_delete.toUpperCase() === onDelete
    );
    if (!found) {
      throw new Error(`마이그레이션 검증 실패: ${table}.${from} 외래키 정의 누락`);
    }
  }
}

function validateForeignKeys(d: Database.Database): void {
  const violations = d.prepare("PRAGMA foreign_key_check").all();
  if (violations.length > 0) {
    throw new Error(`마이그레이션 검증 실패: foreign_key_check 위반 ${violations.length}건`);
  }
}
