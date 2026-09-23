import { inferTopicIntent } from "./topic-strategy";
import { DESKTOP_UA_FALLBACK } from "./browser-ua";
import { MIN_BLOG_TITLE_SAMPLE, type BlogCompetitionResult } from "./recommendation-signals";

export type { BlogCompetitionResult } from "./recommendation-signals";

const SEARCH_TIMEOUT = 5_000;

function stripTags(s: string): string {
  return s
    .replace(/\\"/g, '"')
    .replace(/\\\//g, "/")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function normalize(s: string): string {
  return s.replace(/\s+/g, "").replace(/[,.!?~·'"“”‘’()[\]{}]/g, "").toLowerCase();
}

export function extractBlogSearchTitles(html: string): string[] {
  const candidates: string[] = [];
  const patterns = [
    /<a[^>]+class="[^"]*title_link[^"]*"[^>]*>([\s\S]*?)<\/a>/gi,
    /<a[^>]+class="[^"]*api_txt_lines[^"]*"[^>]*>([\s\S]*?)<\/a>/gi,
    /<a[^>]+class="[^"]*total_tit[^"]*"[^>]*>([\s\S]*?)<\/a>/gi,
    /"source":"네이버 블로그","title":"((?:\\"|[^"])*)"/gi,
    /"title":"((?:\\"|[^"])*)"[^{}]{0,600}"titleHref":"https:\/\/blog\.naver\.com\//gi,
  ];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const title = stripTags(match[1]);
      if (title && !candidates.includes(title)) candidates.push(title);
    }
    if (candidates.length >= 10) break;
  }
  return candidates.slice(0, 10);
}

export function scoreBlogCompetition(input: {
  query: string;
  title: string;
  keyword: string | null;
  titles: string[];
  fetchedAt?: string | null;
}): BlogCompetitionResult {
  const topTitles = [...new Set(input.titles.map((title) => title.trim()).filter(Boolean))].slice(0, 10);
  if (topTitles.length < MIN_BLOG_TITLE_SAMPLE) {
    return {
      query: input.query,
      titles: topTitles,
      opportunityScore: null,
      summary: `블로그 제목 표본 부족: ${topTitles.length}개 추출, 중복 정도를 판단하지 않음`,
      status: "insufficient",
      sampleCount: topTitles.length,
      fetchedAt: input.fetchedAt ?? null,
    };
  }

  const queryNorm = normalize(input.query);
  const titleNorm = normalize(input.title);
  const intent = inferTopicIntent(input.title, input.keyword);

  let exactKeywordMatches = 0;
  let sameIntentMatches = 0;
  let nearTitleMatches = 0;

  for (const title of topTitles) {
    const n = normalize(title);
    if (queryNorm && n.includes(queryNorm)) exactKeywordMatches++;
    // 조회어를 제목마다 붙이면 결과에 없는 의도까지 같은 것으로 세게 된다.
    if (intent !== "general" && inferTopicIntent(title, null) === intent) sameIntentMatches++;
    if (titleNorm && (n.includes(titleNorm) || titleNorm.includes(n))) nearTitleMatches++;
  }

  let score = 58;
  score -= Math.min(24, exactKeywordMatches * 4);
  score -= Math.min(20, sameIntentMatches * 3);
  score -= Math.min(18, nearTitleMatches * 9);

  const opportunityScore = Math.max(1, Math.min(100, Math.round(score)));
  const level = opportunityScore >= 65 ? "낮음" : opportunityScore >= 45 ? "보통" : "높음";
  return {
    query: input.query,
    titles: topTitles,
    opportunityScore,
    summary: `블로그 제목 중복 참고 ${level}: 추출 ${topTitles.length}개 중 키워드일치 ${exactKeywordMatches}, 의도일치 ${sameIntentMatches} (검색 경쟁도 아님)`,
    status: "assessed",
    sampleCount: topTitles.length,
    fetchedAt: input.fetchedAt ?? null,
  };
}

export async function fetchBlogCompetition(query: string, title: string, keyword: string | null): Promise<BlogCompetitionResult> {
  const q = query.trim();
  const fetchedAt = q ? new Date().toISOString() : null;
  const unavailable = (detail: string): BlogCompetitionResult => ({
    query: q, titles: [], opportunityScore: null, summary: `블로그 제목 확인 불가: ${detail}`,
    status: "unavailable", sampleCount: 0, fetchedAt,
  });
  if (!q) return unavailable("검색어 없음");
  try {
    const url = `https://search.naver.com/search.naver?where=blog&sm=tab_jum&query=${encodeURIComponent(q)}`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": DESKTOP_UA_FALLBACK,
        Referer: "https://www.naver.com/",
      },
      signal: AbortSignal.timeout(SEARCH_TIMEOUT),
    });
    if (!res.ok) return unavailable(`HTTP ${res.status}`);
    const html = await res.text();
    const titles = extractBlogSearchTitles(html);
    return scoreBlogCompetition({ query: q, title, keyword, titles, fetchedAt });
  } catch {
    return unavailable("요청 또는 응답 처리 실패");
  }
}
