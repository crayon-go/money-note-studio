// 검색광고 월간 조회량은 요청 키워드의 일치 여부와 집계 상태를 함께 보존한다.
// 광고 경쟁 지수는 광고 시장의 값이며 블로그 제목 중복·자연검색 경쟁의 대용이 아니다.
import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { db } from "./db";
import { SQL_NOW, sqlSince } from "./kst";
import { isKeywordVolumeEvidence, parseSearchCount, type KeywordVolumeEvidence } from "./recommendation-signals";

export type { KeywordVolumeEvidence, SearchCount } from "./recommendation-signals";

const API_BASE = "https://api.searchad.naver.com";
const KEYWORD_TOOL_PATH = "/keywordstool";
const CACHE_TTL_HOURS = 24 * 7; // 검색량은 월 단위 지표라 일주일 캐시면 충분

export interface KeywordVolume {
  keyword: string;
  monthlyPcQcCnt: number;
  monthlyMobileQcCnt: number;
  monthlyTotal: number;
  compIdx: "낮음" | "중간" | "높음" | null; // 광고 경쟁만 나타낸다.
}

function credentials(): { license: string; secret: string; customerId: string } | null {
  const license = process.env.NAVER_SEARCHAD_ACCESS_LICENSE;
  const secret = process.env.NAVER_SEARCHAD_SECRET_KEY;
  const customerId = process.env.NAVER_SEARCHAD_CUSTOMER_ID;
  return license && secret && customerId ? { license, secret, customerId } : null;
}

export function searchAdConfigured(): boolean {
  return credentials() != null;
}

// 검색광고 키워드 도구는 공백 없는 키워드만 받는다. 관련어·대소문자까지 합치지 않는다.
export function normalizeAdKeyword(keyword: string): string {
  return keyword.replace(/\s+/g, "").trim();
}

function unknownEvidence(query: string, status: "unavailable" | "not_returned" | "legacy", reason: string, fetchedAt: string | null = null): KeywordVolumeEvidence {
  return { status, query, matchedKeyword: null, pc: null, mobile: null, monthlyTotal: null, adCompetition: null, fetchedAt, reason };
}

function readCache(conn: Database.Database, keywords: string[]): Map<string, KeywordVolumeEvidence> {
  const rows = conn.prepare(
    `SELECT keyword, evidence_json FROM keyword_volume_cache
     WHERE keyword IN (${keywords.map(() => "?").join(",")})
       AND fetched_at >= ${sqlSince(`-${CACHE_TTL_HOURS} hours`)}`
  ).all(...keywords) as { keyword: string; evidence_json: string | null }[];
  const result = new Map<string, KeywordVolumeEvidence>();
  for (const row of rows) {
    let evidence: unknown;
    try {
      evidence = row.evidence_json ? JSON.parse(row.evidence_json) : null;
    } catch {
      // 구버전·손상 캐시는 측정 근거가 아니다. 설정이 있으면 다시 조회하고 없으면 legacy로 알린다.
      evidence = null;
    }
    result.set(row.keyword, isKeywordVolumeEvidence(evidence) && normalizeAdKeyword(evidence.query) === row.keyword
      ? evidence : unknownEvidence(row.keyword, "legacy", "unverified_cache"));
  }
  return result;
}

function writeCache(conn: Database.Database, evidence: KeywordVolumeEvidence[]): void {
  if (evidence.length === 0) return;
  const stmt = conn.prepare(
    `INSERT INTO keyword_volume_cache (keyword, monthly_pc, monthly_mobile, comp_idx, fetched_at, evidence_json)
     VALUES (?, ?, ?, ?, ${SQL_NOW}, ?)
     ON CONFLICT(keyword) DO UPDATE SET monthly_pc = excluded.monthly_pc,
       monthly_mobile = excluded.monthly_mobile, comp_idx = excluded.comp_idx,
       fetched_at = excluded.fetched_at, evidence_json = excluded.evidence_json`
  );
  conn.transaction(() => {
    for (const item of evidence) {
      stmt.run(item.query, item.pc?.kind === "exact" ? item.pc.value : null,
        item.mobile?.kind === "exact" ? item.mobile.value : null, item.adCompetition, JSON.stringify(item));
    }
  })();
}

// 응답 본문·예외 메시지를 밖으로 전달하지 않는다. 제공자 오류에 계정 정보가 섞일 수 있다.
async function fetchBatch(keywords: string[]): Promise<{ evidence: KeywordVolumeEvidence[]; failed: boolean }> {
  const creds = credentials();
  if (!creds) return { evidence: keywords.map((q) => unknownEvidence(q, "unavailable", "not_configured")), failed: true };
  const fetchedAt = new Date().toISOString();
  const failed = (reason: string) => ({ evidence: keywords.map((q) => unknownEvidence(q, "unavailable", reason, fetchedAt)), failed: true });
  try {
    const timestamp = String(Date.now());
    const signature = crypto.createHmac("sha256", creds.secret).update(`${timestamp}.GET.${KEYWORD_TOOL_PATH}`).digest("base64");
    const res = await fetch(`${API_BASE}${KEYWORD_TOOL_PATH}?hintKeywords=${encodeURIComponent(keywords.join(","))}&showDetail=1`, {
      headers: { "X-Timestamp": timestamp, "X-API-KEY": creds.license, "X-Customer": creds.customerId, "X-Signature": signature },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return failed(`http_${res.status}`);
    const json: unknown = await res.json();
    if (!json || typeof json !== "object" || !("keywordList" in json) || !Array.isArray(json.keywordList) ||
        !json.keywordList.every((row: unknown) => row !== null && typeof row === "object" && "relKeyword" in row &&
          typeof row.relKeyword === "string" && normalizeAdKeyword(row.relKeyword))) return failed("invalid_response");
    const rows = json.keywordList as { relKeyword: string; monthlyPcQcCnt?: unknown; monthlyMobileQcCnt?: unknown; compIdx?: unknown }[];
    const evidence = keywords.map((query): KeywordVolumeEvidence => {
      const matches = rows.filter((row) => normalizeAdKeyword(row.relKeyword) === query);
      if (matches.length === 0) return unknownEvidence(query, "not_returned", "exact_keyword_not_returned", fetchedAt);
      if (matches.length !== 1) return unknownEvidence(query, "unavailable", "ambiguous_response", fetchedAt);
      const row = matches[0];
      const pc = parseSearchCount(row.monthlyPcQcCnt);
      const mobile = parseSearchCount(row.monthlyMobileQcCnt);
      const matchedKeyword = normalizeAdKeyword(row.relKeyword);
      const adCompetition = row.compIdx === "낮음" || row.compIdx === "중간" || row.compIdx === "높음" ? row.compIdx : null;
      if (!pc || !mobile) return { ...unknownEvidence(query, "unavailable", "invalid_counts", fetchedAt), matchedKeyword, adCompetition };
      const monthlyTotal = pc.kind === "exact" && mobile.kind === "exact" ? pc.value + mobile.value : null;
      if (monthlyTotal !== null && !Number.isSafeInteger(monthlyTotal)) return unknownEvidence(query, "unavailable", "invalid_counts", fetchedAt);
      return { status: monthlyTotal === null ? "bounded" : "measured", query, matchedKeyword, pc, mobile,
        monthlyTotal, adCompetition, fetchedAt, reason: null };
    });
    return { evidence, failed: false };
  } catch {
    return failed("request_failed");
  }
}

// 선택적 연결은 격리 테스트용이다. 요청한 정규화 키마다 실패·미집계도 명시해서 반환한다.
export async function fetchKeywordVolumeEvidence(rawKeywords: string[], connection?: Database.Database): Promise<Map<string, KeywordVolumeEvidence>> {
  const keywords = [...new Set(rawKeywords.map(normalizeAdKeyword))];
  if (keywords.length === 0) return new Map();
  const validKeywords = keywords.filter(Boolean);
  const conn = validKeywords.length ? connection ?? db() : null;
  const result = conn ? readCache(conn, validKeywords) : new Map<string, KeywordVolumeEvidence>();
  if (keywords.includes("")) result.set("", unknownEvidence("", "unavailable", "empty_query"));
  const misses = validKeywords.filter((q) => !result.has(q) || ["legacy", "unavailable"].includes(result.get(q)!.status));
  if (!searchAdConfigured()) {
    for (const q of misses) if (!result.has(q)) result.set(q, unknownEvidence(q, "unavailable", "not_configured"));
    return result;
  }
  for (let i = 0; i < misses.length; i += 5) {
    const { evidence, failed } = await fetchBatch(misses.slice(i, i + 5));
    for (const item of evidence) result.set(item.query, item);
    // 일시 장애를 일주일 동안 고정하지 않는다. 집계 결과·미반환만 캐시한다.
    writeCache(conn!, evidence.filter((item) => item.status !== "unavailable"));
    if (failed) {
      for (const q of misses.slice(i + 5)) result.set(q, unknownEvidence(q, "unavailable", "batch_not_attempted"));
      break;
    }
    if (i + 5 < misses.length) await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return result;
}

// 기존 숫자 소비자(초안 근거·이웃 풀)와의 호환이다. 모르는 값을 0·추정치로 꾸미지 않는다.
export async function fetchKeywordVolumes(rawKeywords: string[], connection?: Database.Database): Promise<Map<string, KeywordVolume>> {
  const evidence = await fetchKeywordVolumeEvidence(rawKeywords, connection);
  const result = new Map<string, KeywordVolume>();
  for (const [key, item] of evidence) {
    if (item.status !== "measured" || item.monthlyTotal === null || !item.pc || !item.mobile) continue;
    result.set(key, { keyword: key, monthlyPcQcCnt: item.pc.value, monthlyMobileQcCnt: item.mobile.value,
      monthlyTotal: item.monthlyTotal, compIdx: item.adCompetition });
  }
  return result;
}

export async function fetchKeywordVolume(keyword: string, connection?: Database.Database): Promise<KeywordVolume | null> {
  return (await fetchKeywordVolumes([keyword], connection)).get(normalizeAdKeyword(keyword)) ?? null;
}
