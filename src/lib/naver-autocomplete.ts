// 네이버 자동완성 — 키워드를 넣으면 실제 사람들이 검색하는 롱테일 후보를 반환.
// 공개 endpoint(ac.search.naver.com)라 인증 불필요. 주제 발굴의 핵심 소스.
//
// 예: "파킹통장" → ["파킹통장 금리", "파킹통장 추천", "파킹통장 한도", "파킹통장 이자 지급일", ...]

const AC_TIMEOUT = 5_000;

// 키워드 1개의 자동완성 후보를 반환 (최대 limit개).
export async function fetchAutocomplete(query: string, limit = 10): Promise<string[]> {
  const url = `https://ac.search.naver.com/nx/ac?q=${encodeURIComponent(query)}&con=1&frm=nv&ans=2&r_format=json&st=100`;
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Referer: "https://www.naver.com/",
      },
      signal: AbortSignal.timeout(AC_TIMEOUT),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { items?: string[][][] };
    // items[0] = 후보 배열, 각 후보는 [표시문자열, ...]
    const items = data.items?.[0] ?? [];
    return items
      .map((x) => x?.[0])
      .filter((s): s is string => typeof s === "string" && s.length > 0)
      .slice(0, limit);
  } catch {
    return [];
  }
}

// 여러 시드 키워드를 병렬로 자동완성 확장. 중복 제거해서 반환.
export async function expandSeeds(seeds: string[], perSeed = 10): Promise<string[]> {
  const results = await Promise.all(seeds.map((s) => fetchAutocomplete(s, perSeed)));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of results) {
    for (const kw of list) {
      const norm = kw.replace(/\s+/g, " ").trim();
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
  }
  return out;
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
