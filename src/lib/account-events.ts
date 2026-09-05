// 계정 보호 기록 — "무엇을 하다가 네이버가 계정을 막았는지"를 남기는 유일한 자리.
//
// 왜 만들었나(2026-09-05):
//   아이디 보호조치가 두 번 걸렸는데 남아 있던 기록은 `login-backoff.json`의 실패 횟수 하나가
//   전부였다. 로그인 시도가 몇 번 있었는지, 그 시각에 이웃 신청이 돌고 있었는지, 네이버가 어떤
//   화면을 돌려줬는지가 어디에도 없어서 원인을 이력 표(신청·하트·발행)에서 거꾸로 추정해야 했다.
//   `operation_logs`로는 안 된다 — 그 표의 `kind`는 콘텐츠 파이프라인이고 로그인·세션은 거기
//   속하지 않는다(마이그레이션 v6 주석 참고).
//
// 기록 원칙:
//   - 계정을 쓰는 사건은 **성공도 남긴다**. 실패만 남기면 "정상 로그인이 하루 몇 번 일어나는지"를
//     알 수 없고, 그 빈도가 이번 사고의 핵심이었다(만료마다 새 기기 로그인).
//   - 사건마다 `operation`(그 순간 계정을 점유한 작업)과 `detail.activity`(오늘 활동량)를 함께
//     적는다. 보호조치는 단일 사건이 아니라 누적 신호로 걸리므로, 사후 판단에는 직전 활동량이
//     시각보다 중요하다.
//   - 쓰기 실패가 본 작업을 막지 않는다(아래 catch). 로그를 남기려다 발행이 죽으면 안 된다.
//     대신 콘솔에 남겨 조용히 사라지지 않게 한다 — `operation_logs`와 같은 규칙이다.
//   - **자격증명은 절대 남기지 않는다.** 페이지 본문·URL을 그대로 넣는 경로가 있으므로
//     저장 직전에 `maskAccountSecrets()`를 지난다.

import { db } from "./db";
import { getCredentialStatus } from "./naver-credentials";
import { currentNaverOperation } from "./naver-operation-lock";
import type { NaverPageState } from "./naver-page-state";

export type AccountEventKind =
  /** 로그인 시도·결과(자동·수동). */
  | "login"
  /** 세션 확인·만료 감지. */
  | "session"
  /** 보호조치·캡차·추가 인증 화면 감지. */
  | "protection"
  /** 계정을 점유한 작업의 시작·종료(발행·이웃·수집). */
  | "operation"
  /** 상한·한도 안내 등 네이버가 속도를 문제 삼은 신호. */
  | "guard";

export type AccountEventOutcome =
  | "ok"
  /** 시도했지만 실패. */
  | "fail"
  /** 가드가 시도 자체를 막음(잠금·대기). */
  | "blocked"
  /** 네이버가 사람을 붙잡는 화면을 돌려줌. */
  | "detected"
  /** 사실 기록(작업 시작·종료 등). */
  | "info";

export interface AccountEventInput {
  kind: AccountEventKind;
  action: string;
  outcome: AccountEventOutcome;
  triggerSource?: "auto" | "manual" | null;
  /** 비우면 그 순간의 네이버 작업 잠금에서 가져온다. */
  operation?: string | null;
  pageState?: NaverPageState | null;
  url?: string | null;
  message?: string | null;
  detail?: Record<string, unknown> | null;
}

export interface AccountEventRow {
  id: number;
  occurred_at: string;
  kind: AccountEventKind;
  action: string;
  outcome: AccountEventOutcome;
  trigger_source: "auto" | "manual" | null;
  operation: string | null;
  page_state: string | null;
  url: string | null;
  message: string | null;
  detail: string | null;
}

/** 오늘 이 계정으로 실제로 한 활동. 보호조치 판단에 쓰는 유일한 수치 묶음이다. */
export interface AccountActivity {
  requests: number;
  likes: number;
  comments: number;
  publishes: number;
  logins: number;
}

/**
 * 저장 직전 마스킹. 페이지 본문·URL에 아이디가 섞여 들어오는 경로가 있다.
 *
 * 비밀번호는 애초에 이 모듈로 오지 않지만(호출부가 넘기지 않는다), 값이 실려 오는 실수를
 * 코드 한 곳에서 막는 편이 안전하다 — 그래서 `pw=`류 쿼리도 함께 지운다.
 */
export function maskAccountSecrets(text: string, credentialId?: string | null): string {
  let out = text;
  const id = credentialId ?? null;
  if (id && id.length >= 3) {
    out = out.split(id).join(`${id.slice(0, 2)}***`);
  }
  out = out.replace(/([?&](pw|password|passwd)=)[^&\s]+/gi, "$1***");
  return out;
}

/** 오늘 활동량. 표가 없거나 컬럼이 다르면 0으로 둔다 — 로그 부가정보가 로그를 막으면 안 된다. */
export function todayAccountActivity(): AccountActivity {
  const count = (sql: string): number => {
    try {
      const row = db().prepare(sql).get() as { c: number } | undefined;
      return row?.c ?? 0;
    } catch {
      // 활동량은 부가정보다. 실패해도 사건 자체는 남아야 한다.
      return 0;
    }
  };
  const today = "date('now', 'localtime')";
  return {
    requests: count(`SELECT COUNT(*) AS c FROM neighbor_request_history WHERE date(requested_at) = ${today}`),
    likes: count(`SELECT COUNT(*) AS c FROM neighbor_like_history WHERE date(liked_at) = ${today} AND status = 'liked'`),
    comments:
      count(`SELECT COUNT(*) AS c FROM neighbor_comment_history WHERE date(commented_at) = ${today}`) +
      count(`SELECT COUNT(*) AS c FROM search_comment_history WHERE date(commented_at) = ${today}`),
    publishes: count(`SELECT COUNT(*) AS c FROM publish_schedules WHERE date(submitted_at) = ${today}`),
    logins: count(
      `SELECT COUNT(*) AS c FROM account_events WHERE kind = 'login' AND outcome = 'ok' AND date(occurred_at) = ${today}`
    ),
  };
}

export function recordAccountEvent(input: AccountEventInput): void {
  try {
    const credentialId = getCredentialStatus().id;
    const mask = (value: string | null | undefined): string | null =>
      value == null ? null : maskAccountSecrets(value, credentialId);
    const detail: Record<string, unknown> = {
      ...(input.detail ?? {}),
      activity: todayAccountActivity(),
    };
    db()
      .prepare(
        `INSERT INTO account_events
           (occurred_at, kind, action, outcome, trigger_source, operation, page_state, url, message, detail)
         VALUES (datetime('now', 'localtime'), ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.kind,
        input.action,
        input.outcome,
        input.triggerSource ?? null,
        input.operation ?? currentNaverOperation()?.label ?? null,
        input.pageState ?? null,
        mask(input.url),
        mask(input.message),
        mask(JSON.stringify(detail))
      );
  } catch (err) {
    console.warn("[account-events] write failed", err);
  }
}

export interface ListAccountEventsOptions {
  limit?: number;
  kind?: AccountEventKind;
  /** 최근 며칠분만. 비우면 전체에서 limit개. */
  days?: number;
}

export function listAccountEvents(options: ListAccountEventsOptions = {}): AccountEventRow[] {
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options.kind) {
    conditions.push("kind = ?");
    params.push(options.kind);
  }
  if (options.days != null) {
    conditions.push("occurred_at >= datetime('now', 'localtime', ?)");
    params.push(`-${Math.max(1, Math.floor(options.days))} days`);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  return db()
    .prepare(
      `SELECT id, occurred_at, kind, action, outcome, trigger_source, operation, page_state, url, message, detail
       FROM account_events ${where}
       ORDER BY occurred_at DESC, id DESC
       LIMIT ?`
    )
    .all(...params, limit) as AccountEventRow[];
}

/** 가장 최근 보호조치·캡차 감지. 화면 맨 위 경고와 자동 로그인 잠금 안내가 이걸 쓴다. */
export function latestProtectionEvent(): AccountEventRow | null {
  const row = db()
    .prepare(
      `SELECT id, occurred_at, kind, action, outcome, trigger_source, operation, page_state, url, message, detail
       FROM account_events
       WHERE kind = 'protection'
       ORDER BY occurred_at DESC, id DESC
       LIMIT 1`
    )
    .get() as AccountEventRow | undefined;
  return row ?? null;
}

export interface AccountEventSummary {
  /** 최근 7일 로그인 성공·실패 횟수. 이번 사고의 핵심 지표다. */
  loginOk: number;
  loginFail: number;
  protectionCount: number;
  guardCount: number;
}

export function accountEventSummary(days = 7): AccountEventSummary {
  const rows = db()
    .prepare(
      `SELECT kind, outcome, COUNT(*) AS c
       FROM account_events
       WHERE occurred_at >= datetime('now', 'localtime', ?)
       GROUP BY kind, outcome`
    )
    .all(`-${Math.max(1, Math.floor(days))} days`) as { kind: string; outcome: string; c: number }[];
  const pick = (kind: string, outcome?: string) =>
    rows
      .filter((row) => row.kind === kind && (outcome === undefined || row.outcome === outcome))
      .reduce((sum, row) => sum + row.c, 0);
  return {
    loginOk: pick("login", "ok"),
    loginFail: pick("login", "fail") + pick("login", "blocked"),
    protectionCount: pick("protection"),
    guardCount: pick("guard"),
  };
}
