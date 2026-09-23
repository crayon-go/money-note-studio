// 추천 근거의 순수 계약. 브라우저에서도 읽으므로 DB·환경변수·외부 요청을 끌어오지 않는다.
export interface SearchCount {
  kind: "exact" | "less-than";
  value: number;
}

export interface KeywordVolumeEvidence {
  status: "measured" | "bounded" | "not_returned" | "unavailable" | "legacy";
  query: string;
  matchedKeyword: string | null;
  pc: SearchCount | null;
  mobile: SearchCount | null;
  monthlyTotal: number | null;
  adCompetition: "낮음" | "중간" | "높음" | null;
  fetchedAt: string | null;
  reason: string | null;
}

// 이 점수는 추출한 제목 표본의 겹침 참고값이다. 자연검색 경쟁·노출 가능성을 뜻하지 않는다.
export interface BlogCompetitionResult {
  query: string;
  titles: string[];
  opportunityScore: number | null;
  summary: string;
  status: "assessed" | "insufficient" | "unavailable";
  sampleCount: number;
  fetchedAt: string | null;
}

export function volumeEvidenceReasonLabel(reason: string): string {
  const labels: Record<string, string> = {
    not_configured: "검색광고 연결 정보가 설정되지 않았습니다.",
    unverified_cache: "이전에 저장된 값은 정확한 집계인지 확인할 수 없습니다.",
    exact_keyword_not_returned: "요청한 키워드가 제공자 응답에 없었습니다.",
    ambiguous_response: "같은 키워드의 응답이 여러 개라 집계를 확정하지 않았습니다.",
    invalid_counts: "응답의 검색량을 숫자나 집계 범위로 해석할 수 없습니다.",
    invalid_response: "검색광고 응답 형식을 확인할 수 없습니다.",
    request_failed: "검색광고 요청에 실패했습니다.",
    batch_not_attempted: "앞선 조회가 실패해 이 키워드는 조회하지 않았습니다.",
    empty_query: "조회할 검색어가 없습니다.",
  };
  // 새 제공자 오류 코드는 사용자에게 성공처럼 보이지 않게 미확인 안내로 남긴다.
  return labels[reason] ?? (/^http_\d+$/.test(reason) ? "검색광고 서버가 오류를 반환했습니다." : "검색량을 확인하지 못했습니다.");
}

// 운영량 설정이 아니라 제목 표본 해석의 최소 조건이다.
export const MIN_BLOG_TITLE_SAMPLE = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): boolean {
  return value === null || (typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value)));
}

export function isSearchCount(value: unknown): value is SearchCount {
  return isRecord(value) && Number.isSafeInteger(value.value) &&
    ((value.kind === "exact" && (value.value as number) >= 0) ||
      (value.kind === "less-than" && (value.value as number) > 0));
}

export function parseSearchCount(raw: unknown): SearchCount | null {
  if (typeof raw === "number") return isSearchCount({ kind: "exact", value: raw }) ? { kind: "exact", value: raw } : null;
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  const bound = /^<\s*(\d+)$/.exec(text);
  const count = bound
    ? { kind: "less-than" as const, value: Number(bound[1]) }
    : /^\d+$/.test(text) ? { kind: "exact" as const, value: Number(text) } : null;
  return isSearchCount(count) ? count : null;
}

export function isKeywordVolumeEvidence(value: unknown): value is KeywordVolumeEvidence {
  if (!isRecord(value) || typeof value.query !== "string" ||
      !(value.matchedKeyword === null || typeof value.matchedKeyword === "string") ||
      !(value.reason === null || typeof value.reason === "string") || !isTimestamp(value.fetchedAt) ||
      ![null, "낮음", "중간", "높음"].includes(value.adCompetition as null | string)) return false;
  const matched = typeof value.matchedKeyword === "string" && value.query.replace(/\s+/g, "") !== "" &&
    value.matchedKeyword.replace(/\s+/g, "") === value.query.replace(/\s+/g, "");
  if (value.status === "measured" || value.status === "bounded") {
    if (!matched || !isSearchCount(value.pc) || !isSearchCount(value.mobile)) return false;
    if (value.status === "bounded") {
      return value.monthlyTotal === null && (value.pc.kind === "less-than" || value.mobile.kind === "less-than");
    }
    return value.pc.kind === "exact" && value.mobile.kind === "exact" &&
      Number.isSafeInteger(value.monthlyTotal) && value.monthlyTotal === value.pc.value + value.mobile.value;
  }
  if (!["not_returned", "unavailable", "legacy"].includes(value.status as string)) return false;
  return value.pc === null && value.mobile === null && value.monthlyTotal === null &&
    (value.status === "unavailable" ? value.matchedKeyword === null || matched : value.matchedKeyword === null) &&
    (value.matchedKeyword === null ? value.adCompetition === null : value.status === "unavailable");
}

export function isBlogCompetitionResult(value: unknown): value is BlogCompetitionResult {
  if (!isRecord(value) || typeof value.query !== "string" || typeof value.summary !== "string" ||
      !Array.isArray(value.titles) || !value.titles.every((title) => typeof title === "string" && title.trim()) ||
      value.titles.length > 10 || new Set(value.titles.map((title) => title.trim())).size !== value.titles.length ||
      value.sampleCount !== value.titles.length || !isTimestamp(value.fetchedAt)) return false;
  if (value.status === "assessed") return value.titles.length >= MIN_BLOG_TITLE_SAMPLE &&
    Number.isInteger(value.opportunityScore) && (value.opportunityScore as number) >= 1 && (value.opportunityScore as number) <= 100;
  if (value.status === "insufficient") return value.titles.length < MIN_BLOG_TITLE_SAMPLE && value.opportunityScore === null;
  return value.status === "unavailable" && value.titles.length === 0 && value.opportunityScore === null;
}
