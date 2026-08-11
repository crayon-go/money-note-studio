import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  getTrends,
  filterTrends,
  parseNewsMentions,
  parseSearchAdVolume,
  type TrendsBundle,
} from "@/lib/trends";
import { expandSeeds, sampleRandom } from "@/lib/naver-autocomplete";

// 새로고침마다 키워드를 랜덤 샘플링하므로 절대 캐시되면 안 된다.
export const dynamic = "force-dynamic";

// 이웃 자동화용 검색 키워드 공급.
//
// 사용자 요구의 핵심 경로다 — "주제에 맞는 현재 이슈 키워드를 찾아 그걸로 검색해서
// 서로이웃을 신청한다". 즉 이 라우트가 내놓는 키워드가 이웃 대상의 질을 결정한다.
//
// 구성: 고정 시드 대신 실시간 신호를 주력으로 쓴다.
//   1) 실시간 인기 풀 (trends.ts — 캐시 TTL은 `trend_cache_ttl_min` 설정):
//      - 검색광고 월간 검색량(구간 가중) + 뉴스 소재 구절(최신성 프리미엄)
//      - 데이터랩 검색어트렌드 상승 그룹 + Google 급상승 연관어
//      - 위 인기 키워드 일부를 네이버 자동완성으로 롱테일 확장(실제 검색되는 문구)
//   2) 내 블로그 주제 풀(보조): 작성/발행한 topics에서 추출
//      — 서로이웃·하트·댓글 대상이 내 블로그와 결이 같도록 관련성을 유지하는 역할.
// 트렌드 수집이 전부 실패하면 주제 풀만으로 채운다(기존 동작으로 자연 강등).
//
// ⚠️ 금융 키워드로 검색하면 대출중개·리딩방·유사투자자문 광고 블로그가 대량으로 걸린다.
// 그건 키워드 단계에서 막을 수 없으므로 대상 판별(neighbor-target-quality.ts)에서 걸러낸다.

interface TopicKeywordRow {
  title: string;
  keyword: string | null;
  category: string;
  status: string;
}

// 단독으로는 이웃 검색에 쓸모없는 제목 패턴어. 소재어가 아니라 "어떤 각도로 썼는가"만
// 나타내므로, 이것들끼리 붙은 2어절("조건 신청방법")은 검색 키워드가 되지 못한다.
//
// ⚠️ 소재어와 짝이 되면 오히려 최고의 검색어다 — "파킹통장 금리", "청약 조건"으로
// 검색해야 금융 블로거가 걸린다. 그래서 tokenBigrams는 **양쪽이 다 패턴어일 때만** 버린다.
// (건강 버전은 패턴어를 토큰 단계에서 통째로 걷어내 `소재어 + 패턴어` 조합 자체를 만들 수 없었다.)
const PATTERN_WORDS = new Set([
  "금리", "이자", "수익률", "조건", "자격", "요건", "대상", "한도", "방법", "신청",
  "신청방법", "가입", "해지", "절차", "서류", "이유", "원인", "배경", "추천", "종류",
  "정리", "총정리", "가지", "주의", "주의점", "계산", "계산법", "전망", "추이", "흐름",
  "비교", "차이", "기준", "장단점", "후기", "리뷰", "알아보기", "알아봐요", "확인",
  "될까", "좋을까", "좋은", "유리한", "불리한", "시기", "일정",
]);

// `${token} 정보` 합성 시 토큰이 조사·어미로 끝나면 "조건과 정보", "가족인데 정보" 같은
// 비문이 만들어지므로 걸러낸다. 합성은 순수 한글 명사형 토큰에만 허용한다.
const JOSA_ENDING = /(과|와|은|는|을|를|의|에|로|으로|도|만|에서|에게|인데|하는|해서|했던|보다|까지|부터)$/;
const PURE_HANGUL = /^[가-힣]{2,8}$/;

// 문장형 구절("~일 수 있어요", "~될까?")은 검색 키워드로 부적합하다.
const SENTENCE_ENDING = /(어요|아요|봐요|세요|에요|예요|네요|줘요|되요|돼요|습니다|입니다|할까|될까|일까|하자|해요|하기)$/;

// 쇼핑·커뮤니티 검색어에 붙는 비정보성 꼬리.
//
// ⚠️ **`추천`·`가격`·`구매`를 의도적으로 뺐다.** 건강 도메인에서는 상품 검색 신호였지만
// 금융에서는 "파킹통장 추천", "청약통장 추천", "전세대출 금리 비교"가 **정확히 우리가
// 원하는 키워드**다. 남겨두면 이웃 검색 풀에서 가장 좋은 키워드부터 사라진다 —
// 오류 없이 "이웃이 잘 안 걸린다"로만 나타난다.
const NON_INFO_TAIL = /(최저가|할인|파는곳|판매|후기모음|갤러리|디시|dc|짤|밈)$/i;

// 금융 도메인의 정상 약어. 이웃 검색에 그대로 쓰이는 실검색어이므로 라틴 문자 토큰
// 필터에서 반드시 살려야 한다. 이게 없으면 "ETF 투자"·"ISA 계좌"가 전량 버려진다.
const FINANCE_ACRONYM = /^(etf|isa|irp|dsr|dti|ltv|cma|fomc|reits?|tdf|ipo|per|pbr|roe|elf|els|dls|mmf)$/i;

// 이웃 검색 키워드로 부적합한 것들.
//
// 건강 버전의 상품 blocklist(PRODUCT_WORDS ~100개·PRODUCT_SUBSTR·PRODUCT_UNIT)는
// **쇼핑인사이트 인기검색어에 상품 검색어가 섞여 들어오는 문제**를 막는 장치였다.
// 그 소스를 제거하므로(Phase 3) 존재 이유가 사라져 함께 삭제했다.
// 데이터랩 검색어트렌드·Google 급상승·검색광고 조회량·뉴스는 상품 검색어를 뿜지 않는다.
// 남긴 건 도메인과 무관한 위생 검사뿐이다.
//
// export하는 이유: 이 판정이 틀리면 예외 없이 "이웃이 잘 안 걸린다"로만 나타나므로
// 테스트로 고정해야 한다(`suggest/route.ts`의 `validCategory`와 같은 선례).
export function isJunkKeyword(keyword: string): boolean {
  // 한자 포함. 기사 제목의 인물·국가 약칭(`李정부`·`美 금리`)이 그대로 흘러든다 —
  // `trends.ts`의 뉴스 소스에도 같은 가드가 있지만 **자동완성·Google·데이터랩은 그 가드를
  // 지나지 않는다.** 아무도 한자로 네이버 검색을 하지 않으므로 소스와 무관한 위생 검사다.
  //
  // 범위는 `trends.ts`의 `NEWS_HANJA`와 같아야 한다 — 특히 **호환 한자(U+F900–U+FAFF)**.
  // 네이버가 돌려주는 `李`가 그 블록에 있고 통합 한자와 눈으로 구별되지 않는다(그쪽 주석 참고).
  if (/[㐀-䶿一-鿿\u{F900}-\u{FAFF}\u{20000}-\u{2FA1F}]/u.test(keyword)) return true;
  const tokens = keyword.split(/\s+/);
  // 마지막 토큰만 보면 안 된다 — 자동완성·Google 급상승은 `디시 부동산`처럼 커뮤니티
  // 접두를 앞에 붙인 형태로도 나온다. 어느 위치든 걸리면 버린다.
  if (tokens.some((t) => NON_INFO_TAIL.test(t))) return true;
  // 문장형 수식 구절. `망설이게 하는`처럼 서술어로만 된 조각은 검색어가 아니다.
  // (뉴스 구절 추출이 2자 어미를 못 잡는 걸 여기서 한 번 더 받는다)
  //
  // ⚠️ 관형형 어미 `한$`(`과감한`·`중요한`)을 여기 넣으려다 **뺐다.** 3자 하한을 둬도
  // `최대한`·`최소한`이 걸리고, 예외 목록으로 막으려 하면 `한`으로 끝나는 한국어 명사를
  // 전부 열거하는 일이 된다. 게다가 `유리한`·`불리한`은 금융에서 실제로 쓰는 수식어라
  // 이 필터가 얻는 것도 적다. 어미 1자 판정의 한계를 그냥 받아들이는 쪽이 맞다.
  if (tokens.some((t) => /(하는|되는|있는|없는|같은|위한|따른|만든|이게|하게|지게)$/.test(t))) return true;
  // 숫자만으로 된 토큰("2026" 단독) — 검색해도 아무 맥락이 없다.
  // 숫자가 섞인 토큰 자체는 막지 않는다("1주택자", "2026연말정산"은 정상 검색어다).
  if (tokens.every((t) => /^\d+$/.test(t))) return true;
  // 라틴 문자만으로 된 토큰 — 단, 금융 약어는 살린다.
  if (tokens.some((t) => /^[a-z]+$/i.test(t) && !FINANCE_ACRONYM.test(t))) return true;
  return false;
}

export async function GET(request: Request) {
  // 클라이언트가 현재 표시 중인 키워드를 exclude로 보내면 풀에서 빼고 샘플링한다.
  // 새로고침할 때마다 직전 결과와 겹치지 않는 키워드가 나오도록 보장하는 장치.
  const excludeParam = new URL(request.url).searchParams.get("exclude") ?? "";
  const exclude = new Set(
    excludeParam
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  );

  // 트렌드는 1시간 DB 캐시를 사용(force=false). 캐시가 식었을 때만 수집이 돌아
  // 수 초~수십 초 걸릴 수 있다. 실패해도 주제 풀로 동작하도록 에러는 삼킨다.
  const trendsBundle = await getTrends(false).catch(() => null);
  const trendPool = await buildTrendPool(trendsBundle);
  const topicPool = buildTopicPool();

  const keywords = mixKeywords(trendPool, topicPool, exclude, 12);
  return NextResponse.json({ keywords });
}

// ---------------------------------------------------------------------
// 실시간 인기 풀
// ---------------------------------------------------------------------
async function buildTrendPool(bundle: TrendsBundle | null): Promise<[string, number][]> {
  if (!bundle) return [];
  const scores = new Map<string, number>();

  // 검색광고 월간 검색량: 구간 가중. 쇼핑인사이트 순위 가중(1위=23…20위=4)이 있던
  // 자리를 대신한다 — 상품 판매 순위가 아니라 실제 검색량이라 이웃 풀에 더 맞다.
  // 검색량이 큰 키워드는 그만큼 그 주제로 글을 쓰는 블로거도 많아 이웃 후보가 잘 걸린다.
  for (const item of filterTrends(bundle, ["searchad"])) {
    addScore(scores, item.text, searchAdWeight(parseSearchAdVolume(item.meta)));
  }
  // 뉴스에서 뽑은 소재 구절: 최신성 프리미엄. 금융은 이벤트 구동이라 어제 일로 검색하는
  // 사람이 가장 많고, 그 주제로 방금 글을 쓴 블로거가 이웃 후보로 가장 적합하다.
  for (const item of filterTrends(bundle, ["naver-news"])) {
    addScore(scores, item.text, newsWeight(parseNewsMentions(item.meta)));
  }
  // 검색 추이 상승 그룹·Google 급상승 연관어
  for (const item of filterTrends(bundle, ["datalab-trend"])) {
    if (/상승/.test(item.meta ?? "")) addScore(scores, item.text, 8);
  }
  for (const item of filterTrends(bundle, ["google"])) {
    addScore(scores, item.text, 8);
  }

  // 인기 키워드 일부를 자동완성으로 확장 — 실제 검색되는 롱테일 문구를 풀에 주입.
  // 매 호출 다른 시드를 뽑으므로 새로고침마다 확장 결과도 달라진다.
  const seeds = sampleRandom([...scores.keys()], 3);
  if (seeds.length > 0) {
    const expanded = await expandSeeds(seeds, 6).catch(() => [] as string[]);
    for (const kw of expanded) addScore(scores, kw, 6);
  }

  return [...scores.entries()].filter(
    ([keyword]) => isUsableKeyword(keyword) && !isJunkKeyword(keyword)
  );
}

// 월간 검색량 → 가중치. 검색량은 로그 스케일로 퍼져 있어(월 100 ~ 월 50만) 원값을
// 그대로 쓰면 헤드 키워드 하나가 풀 전체를 먹는다. 구간으로 눌러 상한을 20으로 둔다.
export function searchAdWeight(monthlyTotal: number): number {
  if (monthlyTotal >= 100_000) return 20;
  if (monthlyTotal >= 10_000) return 14;
  if (monthlyTotal >= 1_000) return 9;
  return 5;
}

// 언급 기사 수 → 가중치. 여러 기사가 같은 구절을 쓰면 그게 오늘의 의제고, 한 기사에만
// 나온 구절은 그 기자의 표현일 뿐이다. 상한을 검색광고와 같은 20에 두어 두 소스가
// 최상단에서 대등하게 경쟁하게 한다(월 10만 검색어 ≈ 기사 5건 이상 의제).
//
// 하한 8은 종전 고정값 10보다 낮다 — 뉴스 구절이 120개로 검색광고 60개의 두 배라
// 같은 값을 주면 뉴스가 풀을 지배한다. 대신 상위 의제는 20까지 올라간다.
export function newsWeight(mentions: number): number {
  if (mentions >= 5) return 20;
  if (mentions >= 3) return 14;
  if (mentions >= 2) return 11;
  return 8;
}

// ---------------------------------------------------------------------
// 내 블로그 주제 풀 (보조 — 관련성 유지용)
// ---------------------------------------------------------------------
function buildTopicPool(): [string, number][] {
  const rows = db()
    .prepare(
      `SELECT title, keyword, category, status
       FROM topics
       WHERE status IN ('review', 'review_done', 'scheduled', 'published')
       ORDER BY id DESC
       LIMIT 250`
    )
    .all() as TopicKeywordRow[];

  const scores = new Map<string, number>();
  for (const row of rows) {
    if (row.keyword) addScore(scores, normalizeKeyword(row.keyword), 8);
    for (const phrase of titlePhrases(row.title)) addScore(scores, phrase, 4);
    // 제목 토큰 2개를 붙여 "파킹통장 금리"류 실제 검색되는 2어절 키워드를 만든다.
    // (기존 `${token} 정보` 단일 합성은 "마음 정보"·"여름철 정보" 같은 비문을 양산해 제거함.)
    for (const phrase of tokenBigrams(row.title)) addScore(scores, phrase, 3);
    const category = row.category.split("::").at(-1)?.trim();
    if (category) addScore(scores, category, 1);
  }

  return [...scores.entries()]
    .filter(([keyword]) => isUsableKeyword(keyword) && !isJunkKeyword(keyword))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ko"))
    .slice(0, 80);
}

// ---------------------------------------------------------------------
// 혼합: 내 블로그 주제 주력 + 트렌드 보조. total 12 기준 주제 ~7 / 트렌드 ~5.
// 주제를 주력으로 두는 건 이웃 대상이 내 블로그와 결이 같도록 관련성을 높이기 위함이고,
// 트렌드는 실시간 인기 신호를 보조로 섞는다. 한쪽이 부족하면 다른 쪽으로 채운다.
// ---------------------------------------------------------------------
function mixKeywords(
  trendPool: [string, number][],
  topicPool: [string, number][],
  exclude: Set<string>,
  total: number
): string[] {
  // exclude 적용. 단, 빼고 났더니 풀이 부족하면 exclude를 무시한다(후보 고갈 대비).
  const freshTrend = trendPool.filter(([k]) => !exclude.has(k));
  const freshTopic = topicPool.filter(([k]) => !exclude.has(k));
  const trend = freshTrend.length + freshTopic.length >= total ? freshTrend : trendPool;
  const topic = freshTrend.length + freshTopic.length >= total ? freshTopic : topicPool;

  // 주제 주력: 전체의 60%가량을 주제 풀에서, 나머지를 트렌드에서 채운다.
  const topicTarget = Math.min(topic.length, Math.ceil(total * 0.6));
  const picked = new Set(weightedSample(topic, topicTarget));
  const trendCandidates = trend.filter(([k]) => !picked.has(k));
  for (const kw of weightedSample(trendCandidates, total - picked.size)) picked.add(kw);
  // 트렌드가 모자랐으면 주제 풀에서 남은 후보로 마저 채운다.
  if (picked.size < total) {
    for (const kw of weightedSample(topic.filter(([k]) => !picked.has(k)), total - picked.size)) picked.add(kw);
  }

  return sampleRandom([...picked], picked.size);
}

// 점수를 가중치로 쓰는 비복원 랜덤 추출(weighted reservoir, Efraimidis–Spirakis).
// 각 항목에 key = random^(1/weight)를 부여하고 key 내림차순 상위 count개를 고른다.
// weight에 점수 원값 대신 sqrt(점수)를 써서 고득점 키워드가 매번 뽑히는 쏠림을 완화한다.
function weightedSample(entries: [string, number][], count: number): string[] {
  return entries
    .map(([keyword, score]) => {
      const weight = Math.sqrt(Math.max(score, 0.0001));
      return { keyword, key: Math.pow(Math.random(), 1 / weight) };
    })
    .sort((a, b) => b.key - a.key)
    .slice(0, count)
    .map((item) => item.keyword);
}

export function isUsableKeyword(keyword: string): boolean {
  return keyword.length >= 2 && keyword.length <= 18 && !SENTENCE_ENDING.test(keyword);
}

function titlePhrases(title: string): string[] {
  return title
    .replace(/[!?]/g, "")
    .split(/[,，]/)
    .map((part) => normalizeKeyword(part))
    .filter((part) => part.length >= 2)
    .slice(0, 2);
}

// 제목에서 인접한 순수 한글 명사형 토큰 2개를 이어 "파킹통장 금리"류 2어절 키워드를 만든다.
// 조사/어미로 끝나는 토큰·비한글 토큰은 붙이지 않아 비문 합성을 피한다.
//
// 패턴어(PATTERN_WORDS)를 토큰 단계에서 걷어내지 않는 게 핵심이다 — 금융에서 가장 잘
// 걸리는 검색어가 `소재어 + 패턴어`("청약 조건", "연말정산 서류")이기 때문이다.
// 대신 **양쪽이 다 패턴어인 조합만** 버려서 "조건 신청방법" 같은 무의미어를 막는다.
function tokenBigrams(title: string): string[] {
  const tokens = title
    .replace(/[!?·,，]/g, " ")
    .split(/\s+/)
    .map(normalizeKeyword)
    .filter((token) => PURE_HANGUL.test(token) && !JOSA_ENDING.test(token));
  const out: string[] = [];
  for (let i = 0; i + 1 < tokens.length; i++) {
    if (PATTERN_WORDS.has(tokens[i]) && PATTERN_WORDS.has(tokens[i + 1])) continue;
    out.push(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return out.slice(0, 3);
}

function normalizeKeyword(value: string): string {
  return value
    .trim()
    .replace(/["'“”‘’()[\]{}]/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s+(과|와|및|부터|까지)$/g, "")
    .trim();
}

function addScore(scores: Map<string, number>, keyword: string, score: number) {
  const normalized = normalizeKeyword(keyword);
  if (!normalized) return;
  scores.set(normalized, (scores.get(normalized) ?? 0) + score);
}
