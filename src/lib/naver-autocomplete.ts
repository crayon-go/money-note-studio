// 네이버 자동완성 — 반환된 검색어 후보이며 월간 검색량을 검증한 자료는 아니다.
// 공개 endpoint(ac.search.naver.com)라 인증 불필요. 주제 발굴의 핵심 소스.
//
// 예: "파킹통장" → ["파킹통장 금리", "파킹통장 추천", "파킹통장 한도", "파킹통장 이자 지급일", ...]

const AC_TIMEOUT = 5_000;

async function fetchAutocompleteResult(query: string, limit: number): Promise<{ keywords: string[]; unavailable: boolean }> {
  const url = `https://ac.search.naver.com/nx/ac?q=${encodeURIComponent(query)}&con=1&frm=nv&ans=2&r_format=json&st=100`;
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Referer: "https://www.naver.com/",
      },
      signal: AbortSignal.timeout(AC_TIMEOUT),
    });
    if (!res.ok) return { keywords: [], unavailable: true };
    const data: unknown = await res.json();
    if (!data || typeof data !== "object" || !("items" in data) || !Array.isArray(data.items)) {
      return { keywords: [], unavailable: true };
    }
    // items[0] = 후보 배열, 각 후보는 [표시문자열, ...]
    const items: unknown = data.items.length === 0 ? [] : data.items[0];
    if (!Array.isArray(items) || !items.every((item) => Array.isArray(item) && typeof item[0] === "string" && item[0].trim())) {
      return { keywords: [], unavailable: true };
    }
    return { keywords: items.map((item) => item[0] as string).slice(0, limit), unavailable: false };
  } catch {
    return { keywords: [], unavailable: true };
  }
}

// 기존 후보 목록 소비자는 실패 시 다른 소재 풀을 쓴다. 추천 화면은 아래 진단 포함 경로를 쓴다.
export async function fetchAutocomplete(query: string, limit = 10): Promise<string[]> {
  return (await fetchAutocompleteResult(query, limit)).keywords;
}

export async function expandSeedsWithDiagnostics(seeds: string[], perSeed = 10): Promise<{ keywords: string[]; unavailableSeeds: string[] }> {
  const uniqueSeeds = [...new Set(seeds)];
  const results = await Promise.all(uniqueSeeds.map((s) => fetchAutocompleteResult(s, perSeed)));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const result of results) {
    for (const kw of result.keywords) {
      const norm = kw.replace(/\s+/g, " ").trim();
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
  }
  return { keywords: out, unavailableSeeds: uniqueSeeds.filter((_, index) => results[index].unavailable) };
}

// 이웃 풀 등 기존 소비자는 후보만 필요하다. 실패를 검색량 0으로 해석하지 않는다.
export async function expandSeeds(seeds: string[], perSeed = 10): Promise<string[]> {
  return (await expandSeedsWithDiagnostics(seeds, perSeed)).keywords;
}

// 배열을 랜덤 셔플 후 앞 n개 (주제 다양성 확보용).
export function sampleRandom<T>(arr: T[], n: number): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, n);
}
