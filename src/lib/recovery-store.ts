import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { db } from "./db";
import { dataPath } from "./data-path";
import { kstStamp, parseKstStamp } from "./kst";
import { intSetting } from "./settings";
import { isRecoveryCause, type RecoveryAction, type RecoveryAttempt, type RecoveryCause, type RecoverySummary } from "./recovery-model";

export interface RecoverySession {
  input_key: string; draft_id: number; topic_id: number; draft_ids: string;
  original_json: string; attempts_json: string; cache_json: string;
  status: RecoverySummary["status"]; reasons_json: string;
  owner_token: string | null; lease_until: string | null; created_at: string; updated_at: string;
}
export const recoveryHash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const recoveryLimits = (): Record<RecoveryAction, number> => ({
  collect: intSetting("recovery_collect_max_attempts"), write: intSetting("recovery_write_max_attempts"),
  images: intSetting("recovery_images_max_attempts"),
});
export function recoveryLeaseUntil(): string {
  // KST 저장 시각은 초 단위다. 절삭 때문에 실제 작업 제한보다 소유권이 먼저 끝나지 않게 한다.
  return kstStamp(new Date(Date.now() + intSetting("recovery_attempt_timeout_min") * 60_000 + 1000));
}
export function readRecoverySession(key: string): RecoverySession | undefined {
  return db().prepare("SELECT * FROM recovery_sessions WHERE input_key=?").get(key) as RecoverySession | undefined;
}
export function recoverySummary(row: RecoverySession): RecoverySummary {
  const attempts = JSON.parse(row.attempts_json) as RecoveryAttempt[];
  const remaining = recoveryLimits();
  for (const action of Object.keys(remaining) as RecoveryAction[]) {
    remaining[action] = Math.max(0, remaining[action] - attempts.filter((attempt) => attempt.action === action).length);
  }
  const last = attempts.at(-1);
  const blocked = (JSON.parse(row.cache_json) as { blockedAction?: RecoveryAction }).blockedAction;
  return {
    inputKey: row.input_key, attempts, remaining,
    exhausted: row.status !== "ready" && (blocked ? remaining[blocked] === 0 : !!last && last.outcome !== "success" && remaining[last.action] === 0),
    disabled: intSetting("recovery_per_run") === 0 || Object.values(recoveryLimits()).every((limit) => limit === 0) || (!!blocked && recoveryLimits()[blocked] === 0),
    status: row.status, reasons: JSON.parse(row.reasons_json), archivePath: `content-recoveries/${row.input_key}`,
    active: !!row.owner_token && !!row.lease_until && parseKstStamp(row.lease_until).getTime() > Date.now(),
  };
}
export function getRecoverySummary(draftId: number): RecoverySummary | undefined {
  const row = db().prepare(`SELECT * FROM recovery_sessions
    WHERE draft_id=? OR EXISTS (SELECT 1 FROM json_each(draft_ids) WHERE value=?)
    ORDER BY (owner_token IS NOT NULL) DESC, updated_at DESC, rowid DESC LIMIT 1`).get(draftId, draftId) as RecoverySession | undefined;
  return row ? recoverySummary(row) : undefined;
}
export function readKnownRecoveryCauses(): RecoveryCause[] {
  const rows = db().prepare(`SELECT DISTINCT json_extract(a.value, '$.cause') AS cause
    FROM recovery_sessions r, json_each(r.attempts_json) a`).all() as { cause: unknown }[];
  return rows.map((row) => row.cause).filter(isRecoveryCause).sort();
}

// claim과 만료 회수는 같은 즉시 트랜잭션이다. 중단된 외부 호출도 소진한 횟수에 남는다.
export function claimRecovery(key: string, draftId: number, topicId: number, original: unknown): RecoverySession | null {
  return db().transaction(() => {
    const conn = db();
    const now = new Date();
    const active = conn.prepare("SELECT * FROM recovery_sessions WHERE owner_token IS NOT NULL AND (topic_id=? OR input_key=?)")
      .all(topicId, key) as RecoverySession[];
    if (active.some((row) => row.lease_until && parseKstStamp(row.lease_until).getTime() > now.getTime())) return null;
    for (const row of active) {
      const attempts = JSON.parse(row.attempts_json) as RecoveryAttempt[];
      for (const attempt of attempts) if (attempt.outcome === "running") {
        attempt.outcome = "interrupted"; attempt.finishedAt = kstStamp(now); attempt.reasons = ["이전 복구 시도가 중단되었습니다."];
      }
      conn.prepare(`UPDATE recovery_sessions SET owner_token=NULL, lease_until=NULL, status='held', attempts_json=?, updated_at=? WHERE input_key=?`)
        .run(JSON.stringify(attempts), kstStamp(now), row.input_key);
    }
    const previous = readRecoverySession(key);
    const ids: number[] = previous ? JSON.parse(previous.draft_ids) : [];
    const token = randomUUID();
    const expires = recoveryLeaseUntil();
    if (previous) {
      conn.prepare(`UPDATE recovery_sessions SET draft_id=?, topic_id=?, draft_ids=?, owner_token=?, lease_until=?, status='running', updated_at=? WHERE input_key=?`)
        .run(draftId, topicId, JSON.stringify([...new Set([...ids, draftId])]), token, expires, kstStamp(now), key);
    } else {
      conn.prepare(`INSERT INTO recovery_sessions (input_key,draft_id,topic_id,draft_ids,original_json,attempts_json,cache_json,status,reasons_json,owner_token,lease_until,created_at,updated_at)
        VALUES (?,?,?,?,?,'[]','{}','running','[]',?,?,?,?)`)
        .run(key, draftId, topicId, JSON.stringify([draftId]), JSON.stringify(original), token, expires, kstStamp(now), kstStamp(now));
    }
    return readRecoverySession(key)!;
  }).immediate();
}
export function assertRecoveryOwner(row: RecoverySession): void {
  const current = readRecoverySession(row.input_key);
  if (!current || current.owner_token !== row.owner_token || !current.lease_until ||
      parseKstStamp(current.lease_until).getTime() <= Date.now()) throw new Error("복구 실행 권한이 만료되었습니다.");
}
export function saveRecoverySession(row: RecoverySession): void {
  assertRecoveryOwner(row);
  const changed = db().prepare(`UPDATE recovery_sessions SET attempts_json=?,cache_json=?,status=?,reasons_json=?,lease_until=?,updated_at=? WHERE input_key=? AND owner_token=?`)
    .run(row.attempts_json, row.cache_json, row.status, row.reasons_json, row.lease_until, kstStamp(), row.input_key, row.owner_token);
  if (changed.changes !== 1) throw new Error("복구 실행 권한이 변경되었습니다.");
}
export function releaseRecovery(row: RecoverySession): void {
  db().transaction(() => {
    const current = readRecoverySession(row.input_key);
    if (!current || current.owner_token !== row.owner_token) return;
    const attempts = JSON.parse(current.attempts_json) as RecoveryAttempt[];
    for (const attempt of attempts) if (attempt.outcome === "running") {
      attempt.outcome = "interrupted"; attempt.finishedAt = kstStamp(); attempt.reasons = ["복구 시도가 중단되었습니다."];
    }
    db().prepare(`UPDATE recovery_sessions SET owner_token=NULL,lease_until=NULL,attempts_json=?,status=?,updated_at=? WHERE input_key=? AND owner_token=?`)
      .run(JSON.stringify(attempts), current.status === "running" ? "held" : current.status, kstStamp(), row.input_key, row.owner_token);
  }).immediate();
}

export function recoveryImagePath(url: string, draftId: number): string {
  const match = /^\/api\/drafts\/(\d+)\/thumbnails\/images\/([A-Za-z0-9_.-]+)$/.exec(url);
  if (!match || Number(match[1]) !== draftId || [".", ".."].includes(match[2])) throw new Error("이미지 파일 주소가 안전한 내부 경로가 아닙니다.");
  const base = path.resolve(dataPath("thumbnails", String(draftId)));
  const file = path.resolve(base, match[2]);
  if (!file.startsWith(`${base}${path.sep}`)) throw new Error("이미지 파일 경로가 범위를 벗어났습니다.");
  if (fs.existsSync(file)) {
    const realBase = fs.realpathSync(dataPath());
    const real = fs.realpathSync(file);
    // 복구 대상은 실행 시 검사할 운영 파일이며 빌드에 묶지 않는다.
    if (real !== path.join(/* turbopackIgnore: true */ realBase, "thumbnails", String(draftId), match[2]) || fs.lstatSync(file).isSymbolicLink() || !fs.statSync(file).isFile()) {
      throw new Error("이미지 파일이 안전한 일반 파일이 아닙니다.");
    }
  }
  return file;
}

export function archiveRecovery(row: RecoverySession, draftId: number, snapshot: unknown, urls: string[]): void {
  const directory = dataPath("content-recoveries", row.input_key);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // 같은 입력의 새 초안도 독립 보존하되, 이전 보관 파일을 절대 덮어쓰지 않는다.
  const name = `${draftId}-${recoveryHash(snapshot)}`;
  const manifest = path.join(directory, `${name}.json`);
  const syncDirectory = () => {
    const fd = fs.openSync(directory, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  };
  const uniqueUrls = [...new Set(urls)];
  let partial: string | undefined;
  if (fs.existsSync(manifest)) {
    const raw = fs.readFileSync(manifest, "utf8");
    let saved: { schemaVersion: number; snapshot: unknown; files: { url: string; copy: string; hash: string }[]; missing: string[] } | undefined;
    try { saved = JSON.parse(raw); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; partial = raw; }
    if (partial === undefined) {
      // 읽히는 완성 기록의 손상은 중단 쓰기가 아니다. 원본으로 덮어 인증하지 않는다.
      if (!saved || saved.schemaVersion !== 1 || JSON.stringify(saved.snapshot) !== JSON.stringify(snapshot) ||
          !Array.isArray(saved.files) || !Array.isArray(saved.missing) ||
          saved.files.some((file) => !file || typeof file.copy !== "string" ||
            !/^[A-Za-z0-9_.-]+$/.test(file.copy) || [".", ".."].includes(file.copy) ||
            recoveryHash(fs.readFileSync(path.join(directory, file.copy))) !== file.hash) ||
          JSON.stringify([...saved.files.map((file) => file.url), ...saved.missing].sort()) !== JSON.stringify([...uniqueUrls].sort())) {
        throw new Error("복구 원문 보관 무결성을 확인할 수 없습니다.");
      }
      syncDirectory();
      return;
    }
  }
  const existing = fs.readdirSync(directory);
  const reconstructing = partial !== undefined || existing.some((file) => file.startsWith(`${name}.json.quarantine-`));
  if (reconstructing && row.original_json !== JSON.stringify(snapshot)) throw new Error("중단된 보관 기록의 원본이 변경되어 재구성할 수 없습니다.");
  const files: { url: string; copy: string; hash: string }[] = [];
  const missing: string[] = [];
  const originals: { source: string; hash: string | null }[] = [];
  for (const [index, url] of uniqueUrls.entries()) {
    const source = recoveryImagePath(url, draftId);
    const copies = existing.filter((file) => file.startsWith(`${name}-${index}-`));
    if (!fs.existsSync(source)) {
      if (copies.length) throw new Error("보관 중 원본 이미지가 사라져 재구성할 수 없습니다.");
      originals.push({ source, hash: null }); missing.push(url); continue;
    }
    if (reconstructing && !copies.length) throw new Error("중단된 보관의 이미지 사본이 없어 원본 불변을 확인할 수 없습니다.");
    const bytes = fs.readFileSync(source);
    const hash = recoveryHash(bytes);
    originals.push({ source, hash });
    // 이전 쓰기가 남긴 사본도 원본과 같아야 한다. 다르면 어느 쪽도 버리거나 덮지 않는다.
    if (copies.some((copy) => recoveryHash(fs.readFileSync(path.join(directory, copy))) !== hash)) throw new Error("보관 사본과 원본 이미지가 달라 재구성할 수 없습니다.");
    const copy = copies[0] ?? `${name}-${index}-${randomUUID()}${path.extname(source)}`;
    if (!copies.length) {
      const fd = fs.openSync(path.join(directory, copy), "wx", 0o600);
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    files.push({ url, copy, hash });
  }
  const content = JSON.stringify({ schemaVersion: 1, snapshot, files, missing });
  // 예전 직접 쓰기의 온전한 접두부만 복원한다. 임의 손상 JSON을 잘린 기록으로 추정하지 않는다.
  if (partial !== undefined && !content.startsWith(partial)) throw new Error("중단된 보관 기록이 원본과 일치하지 않습니다.");
  const staging = path.join(directory, `.${name}-${randomUUID()}.tmp`);
  const fd = fs.openSync(staging, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content); fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  for (const original of originals) {
    if ((fs.existsSync(original.source) ? recoveryHash(fs.readFileSync(original.source)) : null) !== original.hash) {
      throw new Error("보관 중 원본 이미지가 변경되었습니다.");
    }
  }
  if (partial !== undefined) {
    if (fs.readFileSync(manifest, "utf8") !== partial) throw new Error("보관 기록이 다른 실행에서 변경되었습니다.");
    // 잘린 원본도 증거로 남긴다. 이후 실패해도 격리 기록과 사본으로만 재구성한다.
    fs.renameSync(manifest, path.join(directory, `${name}.json.quarantine-${randomUUID()}`));
  }
  // 같은 디렉터리의 완성 파일을 원자적으로 게시한다. rename과 달리 기존 최종 파일을 덮지 않는다.
  fs.linkSync(staging, manifest);
  fs.unlinkSync(staging);
  syncDirectory();
}
