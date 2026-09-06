// 네이버 검색광고 API — 키워드 도구(RelKwdStat)로 월간 검색량 조회.
//
// 목적(2026-07 감사 P3-9): 지금까지 검색량 데이터 없이 주제를 골라 헤드 키워드
// 레드오션에 발행해 왔다(발행 98건, 네이버 검색 유입 ≈ 0). 월간 검색량과 경쟁도를
// 선정 게이트에 넣어 "검색량은 있고 경쟁은 낮은" 구간만 통과시킨다.
//
// 인증: HMAC-SHA256 서명 (시그니처 = base64(hmac(secret, `${timestamp}.${method}.${path}`))).
// 필요 환경변수: NAVER_SEARCHAD_ACCESS_LICENSE, NAVER_SEARCHAD_SECRET_KEY, NAVER_SEARCHAD_CUSTOMER_ID.
// 키가 없으면 null을 반환해 호출부가 검색량 조건 없이 동작하게 한다(soft-fail).

import crypto from "node:crypto";
import { db } from "./db";
import { SQL_NOW, sqlSince } from "./kst";

const API_BASE = "https://api.searchad.naver.com";
const KEYWORD_TOOL_PATH = "/keywordstool";
const CACHE_TTL_HOURS = 24 * 7; // 검색량은 월 단위 지표라 일주일 캐시면 충분

export interface KeywordVolume {
  keyword: string; // 정규화(공백 제거) 키워드
  monthlyPcQcCnt: number;
  monthlyMobileQcCnt: number;
  monthlyTotal: number;
  compIdx: "낮음" | "중간" | "높음" | null; // 광고 경쟁 지수 — 블로그 경쟁의 근사 신호
}

function credentials(): { license: string; secret: string; customerId: string } | null {
  const license = process.env.NAVER_SEARCHAD_ACCESS_LICENSE;
  const secret = process.env.NAVER_SEARCHAD_SECRET_KEY;
  const customerId = process.env.NAVER_SEARCHAD_CUSTOMER_ID;
  if (!license || !secret || !customerId) return null;
  return { license, secret, customerId };
}

export function searchAdConfigured(): boolean {
  return credentials() != null;
}

function signature(secret: string, timestamp: string, method: string, path: string): string {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${method}.${path}`).digest("base64");
}

// 검색광고 키워드 도구는 공백 없는 키워드만 받는다.
export function normalizeAdKeyword(keyword: string): string {
  return keyword.replace(/\s+/g, "").trim();
}

function readCache(keywords: string[]): Map<string, KeywordVolume> {
  const out = new Map<string, KeywordVolume>();
  if (keywords.length === 0) return out;
  const rows = db()
    .prepare(
      `SELECT keyword, monthly_pc, monthly_mobile, comp_idx, fetched_at
       FROM keyword_volume_cache
       WHERE keyword IN (${keywords.map(() => "?").join(",")})
         AND fetched_at >= ${sqlSince(`-${CACHE_TTL_HOURS} hours`)}`
    )
    .all(...keywords) as { keyword: string; monthly_pc: number; monthly_mobile: number; comp_idx: string | null }[];
  for (const r of rows) {
    out.set(r.keyword, {
      keyword: r.keyword,
      monthlyPcQcCnt: r.monthly_pc,
      monthlyMobileQcCnt: r.monthly_mobile,
      monthlyTotal: r.monthly_pc + r.monthly_mobile,
      compIdx: (r.comp_idx as KeywordVolume["compIdx"]) ?? null,
    });
  }
  return out;
}

function writeCache(volumes: KeywordVolume[]): void {
  if (volumes.length === 0) return;
  const stmt = db().prepare(
    `INSERT INTO keyword_volume_cache (keyword, monthly_pc, monthly_mobile, comp_idx, fetched_at)
     VALUES (?, ?, ?, ?, ${SQL_NOW})
     ON CONFLICT(keyword) DO UPDATE SET
       monthly_pc = excluded.monthly_pc,
       monthly_mobile = excluded.monthly_mobile,
       comp_idx = excluded.comp_idx,
       fetched_at = excluded.fetched_at`
  );
  const tx = db().transaction((items: KeywordVolume[]) => {
    for (const v of items) stmt.run(v.keyword, v.monthlyPcQcCnt, v.monthlyMobileQcCnt, v.compIdx);
  });
  tx(volumes);
}

// "< 10" 같은 문자열이 올 수 있다 — 10 미만은 5로 근사(0이 아님을 보존).
function parseQcCnt(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && raw.includes("<")) return 5;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

// 키워드 도구 API 1콜(최대 5개 키워드) — hintKeywords로 조회.
async function fetchBatch(keywords: string[]): Promise<KeywordVolume[]> {
  const creds = credentials();
  if (!creds) return [];
  const timestamp = String(Date.now());
  const query = `?hintKeywords=${encodeURIComponent(keywords.join(","))}&showDetail=1`;
  const res = await fetch(`${API_BASE}${KEYWORD_TOOL_PATH}${query}`, {
    headers: {
      "X-Timestamp": timestamp,
      "X-API-KEY": creds.license,
      "X-Customer": creds.customerId,
      "X-Signature": signature(creds.secret, timestamp, "GET", KEYWORD_TOOL_PATH),
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`검색광고 API HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const json = (await res.json()) as { keywordList?: { relKeyword: string; monthlyPcQcCnt: unknown; monthlyMobileQcCnt: unknown; compIdx?: string }[] };
  const wanted = new Set(keywords);
  return (json.keywordList ?? [])
    .filter((k) => wanted.has(normalizeAdKeyword(k.relKeyword)))
    .map((k) => {
      const pc = parseQcCnt(k.monthlyPcQcCnt);
      const mobile = parseQcCnt(k.monthlyMobileQcCnt);
      return {
        keyword: normalizeAdKeyword(k.relKeyword),
        monthlyPcQcCnt: pc,
        monthlyMobileQcCnt: mobile,
        monthlyTotal: pc + mobile,
        compIdx: (k.compIdx as KeywordVolume["compIdx"]) ?? null,
      };
    });
}

// 여러 키워드의 월간 검색량 조회 — 캐시 우선, 미스만 API(5개/콜). 실패는 조용히 건너뜀.
export async function fetchKeywordVolumes(rawKeywords: string[]): Promise<Map<string, KeywordVolume>> {
  const keywords = [...new Set(rawKeywords.map(normalizeAdKeyword).filter(Boolean))];
  const result = readCache(keywords);
  if (!searchAdConfigured()) return result;

  const misses = keywords.filter((k) => !result.has(k));
  for (let i = 0; i < misses.length; i += 5) {
    const batch = misses.slice(i, i + 5);
    try {
      const volumes = await fetchBatch(batch);
      writeCache(volumes);
      for (const v of volumes) result.set(v.keyword, v);
      // 조회 안 된 키워드(검색량 집계 미만)는 0으로 캐시해 재조회를 막는다.
      const returned = new Set(volumes.map((v) => v.keyword));
      const zeros = batch
        .filter((k) => !returned.has(k))
        .map((k) => ({ keyword: k, monthlyPcQcCnt: 0, monthlyMobileQcCnt: 0, monthlyTotal: 0, compIdx: null as KeywordVolume["compIdx"] }));
      writeCache(zeros);
      for (const z of zeros) result.set(z.keyword, z);
    } catch (err) {
      console.warn("[searchad] 검색량 조회 실패:", err instanceof Error ? err.message : err);
      break; // 인증 오류면 나머지 배치도 실패할 것 — 중단하고 있는 것만 반환
    }
    if (i + 5 < misses.length) await new Promise((r) => setTimeout(r, 300));
  }
  return result;
}

// 조회수 하나만 필요할 때의 편의 함수.
export async function fetchKeywordVolume(keyword: string): Promise<KeywordVolume | null> {
  const map = await fetchKeywordVolumes([keyword]);
  return map.get(normalizeAdKeyword(keyword)) ?? null;
}
