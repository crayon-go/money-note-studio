// 외부 트렌드/검색 데이터 통합 fetcher (경제·금융 블로그용).
// 각 소스는 실패해도 전체가 죽지 않도록 독립 처리.
//
// 소스:
//   1) 네이버 데이터랩 검색어트렌드 API — 금융 키워드 그룹의 검색량 추이(주 단위)
//   2) 네이버 뉴스 검색 API — 최근 3일 기사 제목에서 소재 구절 추출(최신성)
//   3) 네이버 검색광고 키워드 도구 — 카테고리 대표어의 월간 검색량(실수요)
//   4) Google Trends relatedQueries — 금융 seed의 급상승 연관어
//   ※ 자동완성(롱테일 확장)은 카테고리/소재별로 호출하므로 naver-autocomplete.ts로 분리.
//
// **이 모듈은 Playwright를 쓰지 않는다.** 복제 원본에는 쇼핑인사이트 인기검색어 소스가
// 있었고 그것만 `chromium.launch()`를 했다(캐시 미스마다 10~20초 + 네이버 단일 동시성
// 락과 경쟁). 쇼핑 카테고리에는 금융·경제 분류가 아예 없어 cid 교체로 옮길 수 없었고,
// 그래서 소스를 제거하면서 이 모듈이 순수 fetch가 됐다. `/api/neighbors/keywords`가 매
// 새로고침마다 getTrends(false)를 부르므로 체감 차이가 크다 — Playwright를 다시 들이지 말 것.

import { db } from "./db";
import { fetchKeywordVolumeEvidence, searchAdConfigured } from "./naver-searchad";
import { isKeywordVolumeEvidence, type KeywordVolumeEvidence } from "./recommendation-signals";
import { intSetting, stringSetting } from "./settings";
import { SQL_NOW, kstDateKey, sqlSince } from "./kst";
import {
  DEFAULT_TREND_GOOGLE_SEEDS,
  DEFAULT_TREND_NEWS_SEEDS,
  parseDatalabGroups,
  parseSeedList,
} from "./settings-registry";

const FETCH_TIMEOUT = 10_000;

export interface TrendItem {
  source:
    | "datalab-trend"
    | "google"
    | "searchad"
    | "naver-news";
  text: string; // 검색어/키워드
  meta?: string; // 부가 정보 (순위·추세 등)
}

export interface TrendsBundle {
  fetchedAt: string;
  items: TrendItem[];
  errors: { source: string; message: string }[];
}

// 이전 캐시의 추정 검색량·급상승 오표시를 새 근거로 재사용하지 않는다.
const CACHE_KEY = "trends:bundle:finance:v2";

// TTL은 설정(`trend_cache_ttl_min`)에서 읽는다. 새로고침(force) 시에만 갱신.
export async function getTrends(force: boolean): Promise<TrendsBundle> {
  if (!force) {
    const ttlMinutes = intSetting("trend_cache_ttl_min");
    const row = db()
      .prepare(
        // 기준 시각은 KST다(`kst.ts` — 저장된 fetched_at도 KST라 둘이 같아야 비교가 맞는다).
        // `sqlSince()`가 modifier 형태를 검사하므로 보간이 그대로 SQL로 새지 않는다.
        `SELECT payload FROM trend_cache
         WHERE cache_key = ? AND fetched_at > ${sqlSince(`-${ttlMinutes} minutes`)}`
      )
      .get(CACHE_KEY) as { payload: string } | undefined;
    if (row) return JSON.parse(row.payload) as TrendsBundle;
  }

  const errors: TrendsBundle["errors"] = [];
  const all: TrendItem[] = [];

  const results = await Promise.allSettled([
    fetchNaverFinanceTrend(),
    fetchNaverNews(),
    fetchSearchAdVolumes(errors),
    fetchGoogleRelated(),
  ]);
  const sources = ["datalab-trend", "naver-news", "searchad", "google-related"] as const;
  results.forEach((r, i) => {
    if (r.status === "fulfilled") all.push(...r.value);
    else
      errors.push({
        source: sources[i],
        message: r.reason instanceof Error ? r.reason.message : String(r.reason),
      });
  });

  const bundle: TrendsBundle = {
    fetchedAt: new Date().toISOString(),
    items: all,
    errors,
  };

  db()
    .prepare(
      `INSERT INTO trend_cache (cache_key, payload, fetched_at)
       VALUES (?, ?, ${SQL_NOW})
       ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = ${SQL_NOW}`
    )
    .run(CACHE_KEY, JSON.stringify(bundle));

  return bundle;
}

// 같은 소스만 골라서 반환 (suggest에서 카테고리별로 다른 신호를 쓰기 위해)
export function filterTrends(bundle: TrendsBundle | null, sources: TrendItem["source"][]): TrendItem[] {
  if (!bundle) return [];
  const set = new Set(sources);
  return bundle.items.filter((i) => set.has(i.source));
}

function naverOpenApiCredentials(): { id: string; secret: string } {
  const id = process.env.NAVER_CLIENT_ID;
  const secret = process.env.NAVER_CLIENT_SECRET;
  if (!id || !secret) throw new Error("NAVER_CLIENT_ID/SECRET 환경변수 없음");
  return { id, secret };
}

// =====================================================================
// 1) 네이버 데이터랩 검색어트렌드 API — 금융 키워드 그룹의 검색량 추이(시의성)
// =====================================================================
// 키워드 그룹은 설정(`trend_datalab_groups`)에서 읽는다. 금리 인상기/인하기처럼
// 관심축이 옮겨갈 때 배포 없이 바꿀 수 있어야 한다.
async function fetchNaverFinanceTrend(): Promise<TrendItem[]> {
  const { id, secret } = naverOpenApiCredentials();
  const groups = parseDatalabGroups(stringSetting("trend_datalab_groups"));

  const today = new Date();
  const start = new Date(today);
  start.setDate(today.getDate() - 30);

  const res = await fetch("https://openapi.naver.com/v1/datalab/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Naver-Client-Id": id,
      "X-Naver-Client-Secret": secret,
    },
    body: JSON.stringify({
      startDate: kstDateKey(start),
      endDate: kstDateKey(today),
      timeUnit: "week",
      keywordGroups: groups,
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });

  if (!res.ok) throw new Error(`네이버 데이터랩 HTTP ${res.status}`);

  const data = (await res.json()) as {
    results?: { title: string; data: { period: string; ratio: number }[] }[];
  };

  const out: TrendItem[] = [];
  for (const r of data.results ?? []) {
    if (r.data.length === 0) continue;
    const recent = r.data.slice(-2);
    const ratio = recent[recent.length - 1]?.ratio ?? 0;
    const prev = recent.length > 1 ? recent[0].ratio : ratio;
    const delta = ratio - prev;
    const arrow = delta > 5 ? "↗ 급상승" : delta > 0 ? "↑ 상승" : delta < -5 ? "↘ 급하락" : "→ 보합";
    out.push({ source: "datalab-trend", text: r.title, meta: `검색 추이 ${arrow}` });
  }
  return out;
}

// =====================================================================
// 2) 네이버 뉴스 검색 API — 최근 기사 제목에서 소재 구절 추출(최신성)
// =====================================================================
// 이 소스가 금융 도메인에 필수인 이유: 건강 주제는 "사과 효능"이 반년 뒤에도 유효하지만
// **금융은 이벤트 구동**이다(금통위·FOMC·세법 시행일·공시·청약 일정). 데이터랩
// 검색어트렌드는 주 단위 집계라 어제 있었던 금리 결정을 구조적으로 못 본다. 이게 없으면
// 블로그가 자기 주제를 항상 며칠 늦게 따라간다.
//
// 자격증명은 데이터랩과 같은 NAVER_CLIENT_ID/SECRET을 쓴다(새 키 발급 불필요).
const NEWS_RECENT_DAYS = 3;
const NEWS_PER_SEED = 20;

// 상한. 6개 시드 × 20건 × 제목당 5~9구절이면 400~500개가 나오는데, 그대로 넘기면
// **이웃 키워드 풀에서 뉴스가 다른 소스를 수적으로 압도한다**(검색광고 60개 대비 8배).
// 언급 횟수 상위만 남긴다 — 아래 정렬 근거 참고.
const NEWS_MAX_PHRASES = 120;

// 기사 제목에 상시로 붙는 형식어. 소재어가 아니므로 구절 추출에서 뺀다.
//   · 언론사 관용구(`단독`·`속보`·`시황`)
//   · 시점 지시어 — "내주 금리"처럼 붙으면 며칠 뒤 죽는 키워드가 된다
//   · 부사·수식어 — 실제 응답에서 `예금금리 다시`·`다시 내리막`이 나왔다. 검색 주체가
//     될 수 없는데 벽도 아니어서(조사·어미가 없다) 구절 안에 그대로 들어앉는다.
//   · 정치 주체어 — 실제 샘플에 `대통령 후보`가 12개 중 하나로 뽑혔다. 시드를 생활 금융어로
//     바꿔 정치면 기사 자체는 줄었지만, 경제 기사 제목에도 정책 주체는 계속 등장한다.
//     독자는 `대통령`이 아니라 `공급대책`을 검색하므로 **행위 주체는 소재가 아니다.**
//     `정부`는 일부러 뺐다 — `정부 대책`·`정부 지원금`은 실제로 검색되는 말이다.
//   · 취재 프레임어 — `지원 논란`이 실제로 상위에 올라왔다. 사건을 가리키는 말처럼
//     보이지만 **무엇에 대한 논란인지는 옆 토큰이 다 말하고 있고**, 독자는 `논란`을
//     붙여서 검색하지 않는다.
const NEWS_NOISE =
  /^(단독|속보|종합|영상|사진|인터뷰|기고|칼럼|오늘|내일|모레|이번|지난|최근|올해|작년|내년|주간|내주|금주|차주|전날|당일|연일|이달|지난달|다음달|특징주|표|일지|르포|시황|마감|개장|다시|또|더|덜|가장|결국|이미|아직|계속|여전히|잇단|연이어|나란히|일제히|각각|모두|크게|이제|당장|과연|역시|대통령|여야|국회|의원|장관|후보|당대표|대변인|청문회|국정감사|논란|의혹|파장|후폭풍|해명|반박)$/;

// 수량·기간 형식어. `24개월 최고`·`8월 2주차`·`최근 5거래일`이 실제로 상위에 올라왔다.
// 숫자와 단위만 있는 토큰이라 소재가 아니고, 다음 주에는 같은 자리에 다른 숫자가 온다.
//
// **소재가 되는 시점 표현은 넣지 않는다.** `3분기`·`2026년`·`8월`은 그 자체로 검색되는
// 말이다(`3분기 실적`·`8월 금통위`). 단위 목록을 넓힐 때 이 선을 넘지 말 것 —
// `분기`·`년`·`월`을 더하면 이 소스에서 가장 쓸 만한 구절부터 사라진다.
const NEWS_MEASURE_NOISE =
  /^[0-9][0-9.,]*(주차|개월|개월째|거래일|영업일|일째|주째|년째|년만)$/;

// 한자를 품은 토큰. 한국 기사 제목은 인물·국가를 한 글자 한자로 줄여 쓴다(`李정부`·`尹정부`,
// `美 금리`, `中 부동산`). 국가 약칭은 1자라 길이 하한에서 이미 걸러지지만 `李정부`처럼
// 한글과 붙은 합성은 통과한다 — 그리고 **아무도 한자로 검색하지 않는다.**
// 실제 샘플의 `잃은 李정부 부동산`·`李대통령 과감한`이 이 구멍이었다.
//
// ⚠️ **호환 한자 블록(U+F900–U+FAFF)을 반드시 포함해야 한다.** 처음엔 통합 한자
// (U+4E00–U+9FFF)와 확장 A만 넣었는데 전혀 작동하지 않았다. 네이버 뉴스 API가 돌려주는
// `李`는 **U+F9E1**(호환 한자)이고 통합 한자 `李`(U+674E)와 **눈으로 구별되지 않는다.**
// 그래서 정규식은 맞아 보이고 터미널에서 손으로 넣은 `李`로는 매칭까지 되는데, 실제
// 응답에서만 조용히 빗나갔다. 한자 필터를 손볼 때 코드포인트를 반드시 실측할 것.
const NEWS_HANJA = /[㐀-䶿一-鿿\u{F900}-\u{FAFF}\u{20000}-\u{2FA1F}]/u;

// 절 경계 문자. 여기서 제목을 **먼저 토막낸다** — 토막을 넘는 구절은 만들지 않는다.
//
// 이걸 단순히 "공백처럼 취급"하면 안 된다. 처음엔 구두점을 토큰 분리자로만 썼는데,
// `기대 후퇴, 코스피 하락`이 토큰 4개로 쪼개지고 그 사이에 벽이 없어서 쉼표를 뛰어넘은
// `후퇴 코스피`가 나왔다. `임박…일정` → `임박 일정`도 같은 원인이다. 구두점은 한국어
// 기사 제목에서 가장 신뢰할 수 있는 절 경계 신호다 — 벽으로 승격해야 한다.
// ⚠️ **줄임표와 화살표는 코드포인트를 실측해서 넣을 것.** `…`(U+2026)만 넣어 뒀는데 실제
// 응답에는 `⋯`(U+22EF, 수학 기호 블록)이 왔고 절 경계로 인식되지 않아 `배분 논의⋯`가
// 구절로 나왔다. 화살표(`→`)도 같다 — `아파트 5억→10억`은 두 시점을 잇는 기호라
// 구두점과 같은 성격의 경계인데 목록에 없었다.
const NEWS_CLAUSE_SPLIT =
  /[[\]()<>{}"'“”‘’,…⋯|~/\\:;!?•→←↑↓⇒]+|\.\.\.|·{2,}|―|—|–|-{2,}/;

// 토막 안에서 토큰을 자를 문자. 가운뎃점은 여기 둔다 — `금리·환율`처럼 관련어를
// 이어 붙이는 용도라 절 경계가 아니고, 쪼개서 붙인 `금리 환율`은 쓸 만한 검색어다.
const NEWS_TOKEN_SPLIT = /[\s·‧]+/;

// 뉴스 API가 제목을 일정 길이에서 자를 때 붙이는 꼬리. **잘린 자리의 마지막 토큰은
// 낱말 중간일 수 있다** — 실측 97건 중 29건이 잘려 왔고 그 마지막 토큰이
// `갈아치`·`반신반의`·`어쩌`·`몰리고`처럼 온전한 낱말이 아니었다(`사상 최고가 갈아치`가
// 구절로 나왔다). 절 경계 목록에 `...`이 이미 있어서 절은 끊기지만, **끊긴 자리의
// 마지막 토큰이 낱말이라는 보장이 없다**는 게 별개 문제다.
//
// 잘림표가 있으면 마지막 토큰을 통째로 버린다. 잃는 것은 코너명 조각(`[이주의 은행 예…`의
// `은행`)뿐이고, 실측에서 온전한 소재어가 마지막에 온 경우는 없었다 — 잘림표는
// **길이 제한에 걸린 자리**라 낱말 경계와 무관하게 떨어진다.
const NEWS_TRUNCATED_TAIL = /(\.\.\.|…|⋯)\s*$/;

// 따옴표로 감싼 개별 금융 상품명. **소음이 아니라 콘텐츠 방침 문제다** —
// AGENTS.md 콘텐츠 방침이 개별 종목·상품 권유를 금지하는데, 이 구절이 주제 후보로
// 올라오면 그 주제로 쓴 글은 특정 상품 소개가 된다. 금지 정규식들은 초안 본문만 보고
// 주제 단계는 보지 않으므로 여기서 막아야 한다.
//
// 실측 근거: 주간 상품 소개 코너가 매주 같은 형식으로 올라온다
// (`OK저축은행 'OK e-안심정기예금'`·`대백저축은행 '애플정기예금'`·`한투운용 '…달러MMF'`).
// **따옴표가 이 경로의 신호다** — 기자가 상품 고유명을 따옴표로 감싼다. 97건에 규칙을
// 돌려 오탐 0건을 확인했다(인용문·비유는 상품 어미로 끝나지 않는다).
//
// 어미로 판정하는 이유: 상품명 자체를 목록으로 못 만든다(매주 새 상품이 온다).
// **따옴표 밖의 같은 말은 남긴다** — `특판 정기예금 출시`의 `특판 정기예금`은
// 상품 종류를 가리키는 일반명사라 정상 주제다(회귀 픽스처로 고정).
const NEWS_QUOTED_SPAN = /['‘’"“”][^'‘’"“”]{2,40}['‘’"“”]/g;
const NEWS_PRODUCT_NAME_TAIL = /(예금|적금|통장|펀드|MMF|ETF|신탁|연금보험|저축보험)$/;

// 잘린 제목에서 버릴 **마지막 토큰**. 문자 집합이 `NEWS_CLAUSE_SPLIT`의 경계 문자와
// 공백의 여집합이다 — 즉 "마지막 절의 마지막 토큰"만 지운다.
//
// 제목 전체의 마지막 공백 토큰을 지우면 안 된다. `…박스권[주간외환전망...`은 공백 없이
// `박스권[주간외환전망`이 한 덩이라 통째로 지우면 소재어 `박스권`까지 잃는다.
// 절 경계까지만 되짚어 `주간외환전망`을 지우면 `박스권[`이 남고, 이어지는 절 분리에서
// `박스권`이 살아난다.
const NEWS_LAST_TOKEN = /[^\s[\]()<>{}"'“”‘’,…⋯|~/\\:;!?•→←↑↓⇒·‧]+$/;

/**
 * 구절 추출 전에 제목에서 두 가지를 걷어낸다.
 *   ① 따옴표로 감싼 개별 상품명 → 절 경계(`,`)로 치환해 **벽**으로 만든다.
 *      공백으로 지우면 앞뒤 토큰이 이어붙어 원문에 없는 조합이 생긴다.
 *   ② 잘림표로 끝나면 마지막 절의 마지막 토큰을 버린다(낱말 중간일 수 있다).
 * 순서가 중요하다 — ①이 따옴표를 지우므로 ②를 먼저 하면 잘린 따옴표 짝이 어긋난다.
 */
function stripNewsTitleNoise(title: string): string {
  const withoutProducts = title.replace(NEWS_QUOTED_SPAN, (span) =>
    NEWS_PRODUCT_NAME_TAIL.test(span.slice(1, -1).trim()) ? "," : span
  );
  if (!NEWS_TRUNCATED_TAIL.test(withoutProducts)) return withoutProducts;
  return withoutProducts.replace(NEWS_TRUNCATED_TAIL, "").replace(NEWS_LAST_TOKEN, "");
}

// 가운뎃점으로 **3개 이상**이 묶인 덩이는 나열이다(`KB국민·신한·하나·우리·NH농협은행`).
// 이건 관련어 연결이 아니라 목록이고, 목록을 토큰으로 펴면 인접 조합이 사슬로 쏟아진다 —
// 실제로 이 제목 하나가 `하나 우리`·`신한 하나`·`우리 NH농협은행 주담대`까지
// **15칸**을 먹었다(상한 120칸 중 18개 기사가 90칸을 차지한 주범).
//
// 그래서 나열 덩이는 토큰이 아니라 **벽**으로 본다. 2개까지는 지금처럼 펴는데,
// `금리·환율`·`예금·적금`은 실제로 붙여 검색하는 짝이라 `금리 환율`이 쓸 만하다.
// 3개부터는 그 성질이 사라진다 — 은행 5곳을 나란히 적은 것에서 **인접한 두 곳만 뽑은
// 구절은 원문에 없는 조합**이다.
const NEWS_ENUM_MIN_ITEMS = 3;

// 조사·어미로 끝나는 토큰은 구절의 **벽**이 된다. 하나라도 섞이면 검색어가 아니라
// 문장 조각이 되기 때문이다("고용지표에 9월" ❌).
//
// 목록에 **`가`·`이`·`도`·`과`·`만`이 단독으로 없는 게 의도다.** 형태소 분석 없이
// 접미 1자로 판정하므로 이것들을 넣으면 금융 명사가 대량으로 벽으로 오인된다:
//   `가` → 물가·분양가·전세가·공시지가·평가·원가   `도` → 한도·제도·신용도·속도
//   `이` → 나이·높이·넓이                          `과` → 성과·초과·외과
//   `만` → 대만·기만
// 그러면 "전세대출 한도"·"소비자물가 상승"처럼 **가장 쓰고 싶은 구절부터** 조용히 사라진다.
// 반대 방향의 대가는 `금리가 상승` 같은 소음 구절이 섞이는 것인데, 이쪽이 낫다 — 소음은
// 가중 풀에서 희석되고 하류 필터를 또 거치지만, 잃은 키워드는 그냥 없다.
//
// ⚠️ `과`는 실제로 **넣었다가 뺐다.** `와`와 짝이라 대칭으로 넣기 쉬운데, 둘은 대칭이 아니다:
// 3자 이상 `와` 종결 명사는 금융 도메인에 없지만 `과`는 `투자성과`·`운용성과`·`한도초과`가
// 바로 걸린다. 그래서 `와`만 남긴다 — `증가와`·`금리와`를 잡으면서 잃는 게 없다.
//
// ⚠️ `이자`도 같은 이유로 뺐다. 조사 결합형이면서(`대상이자`) 동시에
// `예금이자`·`대출이자`·`연체이자`가 죽는다. **2자 이상 결합형이라고 다 안전한 게 아니다** —
// 목록에 뭘 더하기 전에 그 어미로 끝나는 금융 명사를 먼저 세어 볼 것.
//
// 남은 대가: `도`가 없으니 `대출도`·`한도도`류는 통과한다. 알고 받는 소음이다 —
// `도`를 넣어 `한도`·`제도`·`신용도`를 잃는 것보다 낫다.
const NEWS_WALL_TAIL =
  /(다|까|나|며|면|은|는|을|를|에|의|로|에서|에게|부터|까지|에도|처럼|만큼|세요|어요|아요|해요|네요|와|랑|이나|이며|으로|로써|로서|보다|마다|조차|밖에|한테)$/;

// 서술어 연결형 어미. `줄여놓고`·`앞두고`처럼 위 목록에 안 걸리면서 문장을 이어 붙이는
// 형태들이다. 실제 응답의 `신생아 대출 줄여놓고`·`쇄신안 앞두고 대여투쟁`이 이 구멍이었다.
//
// ⚠️ **1자 어미(`게`·`자`·`듯`)를 넣으면 안 된다.** 넣어 봤다가 되돌렸다 —
// `자` → **`투자`·`이자`**, `게` → `가게`. 도메인의 핵심 명사 두 개가 벽이 되어
// "해외 투자"·"예금 이자"가 통째로 사라진다. 위 NEWS_WALL_TAIL의 경고와 같은 함정이다.
// 그래서 2자 이상 어미만 두고 3자 하한도 함께 둔다(`보고`·`하고` 단독 명사 보호).
const NEWS_WALL_CONNECTIVE = /(놓고|두고|하고|되고|지고|주고|가고|오고|서며|하며|되며|시켜|기며)$/;

// 조사·의존명사가 **토큰 전체**인 경우. 위 목록들과 별개로 필요하다 — `NEWS_WALL_TAIL`에
// `부터`·`까지`가 이미 있지만 3자 하한에 묶여서 **토큰이 그 조사 자체일 때는 한 번도
// 발동하지 않았다.** 실제 응답의 `부터 먼저`가 이 구멍이다(제목이 `…8월부터 먼저`처럼
// 조사를 띄어 쓴 경우).
//
// 완전 일치라서 하한 없이 안전하다 — `부터`로 끝나는 명사가 아니라 `부터`인 토큰만 본다.
const NEWS_WALL_EXACT =
  /^(부터|까지|에서|에게|으로|보다|처럼|만큼|대로|따라|위해|통해|대해|관해|비해|향해|없다|있다|아닌|같은|어떤|이런|저런|그런|무슨|먼저|이어|더욱|한층|다만|하지만|그러나|또한|특히)$/;

// 축약 서술어 종결. 위 두 목록이 3자 하한에 묶여 못 잡는 짧은 서술어를 받는다.
//
// **이건 2자에서도 안전하다** — 근거가 어휘 목록이 아니라 음절 구조다. `ㅘ`·`ㅝ`·`ㅕ` 계열
// 축약 음절과 `ㅆ` 종성은 한국어 **명사 종성에 나타나지 않는다.** 그래서 위 목록들과 달리
// 금융 명사와 충돌할 여지가 구조적으로 없다(2자 명사 130개로 확인: 오인 0건).
// 실제 응답의 `상품 자취 감춰`·`발에 오줌`(→`오줌 발사`류 제목)이 이 구멍이었다.
const NEWS_WALL_CONTRACTED = /(춰|쳐|켜|봐|줘|왔|졌|났|섰|쳤|켰|혔|뎠|눴|췄|퉜|웠|해야|돼야)$/;

// 조건·양보 어미. **여기는 3자 하한이 필요하다** — 2자로 내리면 `분야`·`참여`가 걸린다.
// 실제 응답의 `패널티 없어야`·`금리 올려도`가 이 구멍이었다.
const NEWS_WALL_CONDITIONAL = /(어야|아야|여야|어도|아도|여도|려도|겨도|해도|봐도)$/;

// 관형형 `~는`. **2자에서도 안전하다** — 한국어 명사 종성에 `는`이 오는 2자 낱말이 없다
// (`는`은 주제 조사이거나 관형형 어미다). `NEWS_WALL_TAIL`에 이미 `는`이 있지만 3자
// 하한에 묶여서 실제 응답의 `25%만 먼저 사는`에서 `사는`을 못 잡았다.
const NEWS_WALL_ADNOMINAL = /는$/;

// 인용·연결 서술어 종결. 3자 하한을 지킨다 — `다고`·`지만`·`보니`로 끝나는 금융 명사는
// 없지만, 2자로 내리면 이 목록 자체가 다른 함정을 만들 여지가 생긴다.
// 실제 응답의 `혜택 유지된다고`·`매물 늘지만`·`하나씩 뜯어보니`·`아파트 5억 됐는데`가
// 이 구멍이었다.
const NEWS_WALL_QUOTED = /(다고|라고|냐고|지만|는데|보니|더니|길래|는지|든지|거나)$/;

// 서술어 `맞아`. `NEWS_WALL_CONTRACTED`에 `해야`·`돼야`가 있는데 `아`로 끝나는 형태는
// 없어서 실제 응답의 `광복절 맞아`가 통과했다. **낱말 단위로 못박는다** — `아$`를
// 규칙으로 넣으면 `보아`·`동아`류를 잡고, `맞아`로 끝나는 금융 명사는 없다.
//
// `줄고`·`늘고`도 여기 있다. `NEWS_WALL_CONNECTIVE`에 두면 2자라서 3자 하한에 걸려
// 발동하지 않는다(실제 응답의 `기부채납 줄고`).
const NEWS_WALL_VERB_WORDS =
  /^(맞아|맞은|맞춰|나서|나선|앞둔|앞두|줄고|늘고|뛰고|밀고|되레|돌며)$/;

// 수량 부사·조사 결합. `하나씩`·`25%만`은 **얼마나**를 말하고 무엇인지는 말하지 않는다.
// 실제 응답의 `금융지원 하나씩`·`청약 25%만`이 이 구멍이었다.
//
// `씩`·`째`는 접미사라서 완전 일치가 아니라 종결로 본다 — `하나씩`·`한번씩`·`이틀째`가
// 다 걸려야 한다. **이 어미로 끝나는 금융 명사는 없다**(`씩`은 수량 접미사 전용).
// 숫자+조사(`25%만`·`3억도`)는 `NEWS_WALL_TAIL`이 못 잡는다 — 거기에 `만`·`도`를 넣으면
// `대만`·`한도`가 죽기 때문이다(위 경고). 숫자로 시작하는 토큰에 한정하면 안전하다.
const NEWS_WALL_QUANTIFIER = /(씩|째)$|^[0-9][0-9.,%조억만천원]*(만|도|은|는|가|이|을|를)$/;

function isNewsWall(token: string): boolean {
  // 하한이 어미 종류마다 다르다. 위 각 상수의 주석에 근거가 있다 —
  // 명사와 충돌하지 않는 어미는 2자부터, 충돌하는 어미는 3자부터 본다.
  if (
    NEWS_WALL_EXACT.test(token) ||
    NEWS_WALL_VERB_WORDS.test(token) ||
    NEWS_WALL_QUANTIFIER.test(token)
  )
    return true;
  if (
    token.length >= 2 &&
    (NEWS_WALL_CONTRACTED.test(token) || NEWS_WALL_ADNOMINAL.test(token))
  )
    return true;
  return (
    token.length >= 3 &&
    (NEWS_WALL_TAIL.test(token) ||
      NEWS_WALL_CONNECTIVE.test(token) ||
      NEWS_WALL_CONDITIONAL.test(token) ||
      NEWS_WALL_QUOTED.test(token))
  );
}

// 제목에 금융 어휘가 하나라도 있어야 구절을 뽑는다.
//
// **이 필터가 왜 구절 단계가 아니라 기사 단계에 있는가.** 네이버 뉴스 검색은 제목만이 아니라
// **본문까지 매칭**한다. 그래서 `주택담보대출` 시드에 연예 기사가 걸린다 — 본문에 "대출"이
// 한 번 나오면 그걸로 충분하다. 실제 응답에서 이렇게 들어왔다:
//   `출연료 0원 고백→홍진호 사기 피해`, `프로게이머 시절 사기`, `부터 허성범 열애`
// 구절 추출을 아무리 다듬어도 못 막는다. 제목이 문법적으로 정상이고 토큰도 깨끗해서
// **모든 하류 필터를 통과한다.** 걸러야 하는 건 구절이 아니라 기사다.
//
// 어휘 목록은 `content-quality.ts`의 `FINANCE_RE`와 같은 성격이지만 **일부러 복제한다** —
// 그쪽은 초안 본문의 감점 판정용이고 이쪽은 기사 제목 게이트라, 한쪽을 넓히면 다른 쪽에서
// 오작동한다(품질 검사에 `증시`·`청약`을 더하는 건 안전하지만 감점 조건은 그대로여야 한다).
//
// 세목이 `종부세`·`재산세`뿐이어서 **`상속세 개편 논의`가 조용히 탈락하고 있었다**(2026-08-16).
// 부동산 세금·정책 카테고리의 정상 소재인데 `세금`·`세제`로도 안 걸린다 — 어휘 목록의
// 누락은 예외가 아니라 **기사 자체가 없는 것처럼** 나타나므로 눈에 띄지 않는다.
const FINANCE_HEADLINE =
  /(금리|이자|금융|은행|증권|증시|주식|주가|코스피|코스닥|투자|펀드|ETF|채권|배당|환율|달러|엔화|원화|물가|인플레|경제|경기|성장률|고용|수출|무역|재정|예산|세금|세제|절세|공제|과세|연말정산|종부세|재산세|상속세|증여세|취득세|양도세|부동산|아파트|주택|전세|월세|임대|청약|분양|대출|대주택|담보|한도|예금|적금|통장|연금|보험|카드|자산|재테크|시세|매매|거래량|공시|한국은행|금통위|FOMC|연준|기재부|국세청|금감원)/;

// 금융 어휘가 있어도 **기사 단위로 배제**할 것. 위 게이트를 통과하는 사연·연예 기사가
// 실측 97건 중 3건 있었고, 그 구절이 상위 120칸에 이미 들어와 있었다:
//   `'1600만원 성금' 관리실 직원 살린 '용산 50억 아파트' 근황` → `관리실 직원`·`직원 살린`
//   `지상렬 사는 인천 '오션뷰' 아파트는 어디[누구집]`
// `아파트`·`증여`·`생활비`가 제목에 있으니 어휘로는 못 가른다.
//
// ⚠️ **목록을 넓히면 정상 주제부터 죽는다.** `유류분`·`증여`·`상속`·`이혼`을 넣기 쉬운데,
// 이것들은 **부동산 세금·정책 카테고리의 정상 소재다**(`아파트 증여 유류분 소송`·
// `이혼 시 국민연금 분할`). 그래서 어휘가 아니라 **연재 코너명과 사연 프레임어**만 둔다 —
// `근황`·`재산분할`·`위자료`처럼 제도가 아니라 특정인의 신변을 가리키는 말이다.
//
// 코너명은 대괄호 목록으로 못 막는다. 실측에서 대괄호 코너명이 18종 나왔는데 **전부
// 1회씩**이었다(`[금상소]`·`[주末머니]`·`[셀럽稅스토리]`…). 목록으로 따라잡을 수 없는
// 분포이므로, 비금융이 확실한 둘(`누구집`·`집슐랭` — 유명인 집 소개 코너)만 이름으로 둔다.
const NON_TOPIC_HEADLINE =
  /(근황|누구집|집슐랭|재산분할|위자료|파경|이혼\s*소송|열애|결혼설|빈소|며느리|시어머니|시아버지)/;

export function isFinanceHeadline(title: string): boolean {
  const text = stripHtml(title);
  return FINANCE_HEADLINE.test(text) && !NON_TOPIC_HEADLINE.test(text);
}

async function fetchNaverNews(): Promise<TrendItem[]> {
  const { id, secret } = naverOpenApiCredentials();
  const seeds = parseSeedList(stringSetting("trend_news_seeds"), DEFAULT_TREND_NEWS_SEEDS);

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - NEWS_RECENT_DAYS);

  // 구절 → {최신 기사일, 언급 기사 수}. 같은 구절이 여러 기사·시드에 걸리면
  // 날짜는 가장 최근 것을 남기고 횟수는 누적한다.
  const phrases = new Map<string, { date: string; mentions: number }>();
  const failures: string[] = [];

  for (const seed of seeds) {
    try {
      const res = await fetch(
        `https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(seed)}&display=${NEWS_PER_SEED}&sort=date`,
        {
          headers: { "X-Naver-Client-Id": id, "X-Naver-Client-Secret": secret },
          signal: AbortSignal.timeout(FETCH_TIMEOUT),
        }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { items?: { title?: string; pubDate?: string }[] };
      for (const item of data.items ?? []) {
        if (!item.title) continue;
        if (!isFinanceHeadline(item.title)) continue;
        // pubDate는 RFC 1123. 파싱 실패하면 날짜 필터를 통과시킨다 —
        // sort=date로 받았으므로 이미 최신순이고, 파싱 실패로 최신 기사를 버리는 게 더 나쁘다.
        const pub = item.pubDate ? new Date(item.pubDate) : null;
        const valid = pub && !Number.isNaN(pub.getTime());
        if (valid && pub < cutoff) continue;
        const date = valid ? kstDateKey(pub) : kstDateKey(new Date());
        // 한 기사가 같은 구절을 두 번 내놓을 수 있다(2·3토큰 창이 겹칠 때는 아니지만
        // 시드가 달라 같은 기사를 다시 받을 때가 있다). 기사 단위로 중복을 없앤다 —
        // 안 그러면 mentions가 "기사 수"가 아니라 "구절 생성 횟수"가 된다.
        for (const phrase of new Set(newsTitlePhrases(item.title))) {
          const existing = phrases.get(phrase);
          if (!existing) phrases.set(phrase, { date, mentions: 1 });
          else {
            existing.mentions += 1;
            if (existing.date < date) existing.date = date;
          }
        }
      }
    } catch (err) {
      failures.push(`${seed}(${err instanceof Error ? err.message : String(err)})`);
    }
  }

  // 시드 전부 실패면 던져서 errors에 남긴다. 일부 실패는 무시한다 —
  // 6개 중 1개가 타임아웃났다고 최신성 신호를 통째로 버릴 이유가 없다.
  if (phrases.size === 0 && failures.length === seeds.length) {
    throw new Error(`네이버 뉴스 검색 전부 실패: ${failures.slice(0, 3).join(", ")}`);
  }

  // 언급 기사 수 내림차순 → 최신 날짜 내림차순으로 상위만 남긴다.
  //
  // 언급 횟수를 쓰는 이유: 서로 다른 기사 8곳이 `기준금리 동결`을 쓰면 그건 오늘의
  // 의제이고, 한 기사에만 나온 `문턱 낮춰`는 그 기자의 표현일 뿐이다. **이 신호는
  // 이미 손에 있었고 그냥 버려지고 있었다** — 구절 추출을 아무리 다듬어도 못 얻는 종류의
  // 정보다. 동률에서 날짜를 보는 건 3일 창 안에서도 어제보다 오늘이 낫기 때문.
  return [...phrases.entries()]
    .sort((a, b) => b[1].mentions - a[1].mentions || (a[1].date < b[1].date ? 1 : -1))
    .slice(0, NEWS_MAX_PHRASES)
    .map(([text, { date, mentions }]) => ({
      source: "naver-news" as const,
      text,
      meta: `뉴스 ${date} · 기사 ${mentions}건`,
    }));
}

/** meta 문자열에서 언급 기사 수를 되읽는다. 가중치 계산부(이웃 키워드 풀)가 쓴다. */
export function parseNewsMentions(meta: string | undefined): number {
  const digits = meta?.match(/기사 (\d+)건/)?.[1];
  return digits ? Number(digits) : 0;
}

/**
 * 기사 제목에서 2·3토큰 소재 구절을 뽑는다.
 *
 * 제목 전체를 쓰지 않는 이유: 뉴스 제목은 "…에 투자자 몰렸다" 같은 완결 문장이라
 * 검색어로도 주제 후보로도 못 쓴다.
 *
 * **앞머리 N토큰을 그냥 자르지 않는다.** 처음엔 그렇게 했는데 실제 응답에서
 * `금시세(금값 급등`, `고용지표에 9월` 같은 쓰레기가 그대로 나왔다. 언론사 제목은
 * 소재어와 서술어가 뒤섞여 있어서 위치로는 소재를 못 집는다. 그래서:
 *   ① 조사·어미로 끝나는 토큰, 형식어, 숫자 단독 토큰을 **구절의 벽**으로 삼아 제목을 쪼갠다
 *   ② 그 사이의 깨끗한 구간에서만 연속 2·3토큰 구절을 만든다
 * 결과가 적게 나오는 건 괜찮다 — 이 소스의 역할은 양이 아니라 "어제 무슨 일이 있었나"다.
 *
 * 4토큰까지 안 가는 이유: 한국어 기사 제목에서 4토큰이면 대체로 서술어가 들어와
 * 문장이 된다. 게다가 이웃 키워드 풀의 상한이 18자라(`isUsableKeyword`) 4토큰 구절은
 * 거기서 조용히 버려진다 — 만들어 놓고 소비처에서 사라지는 값은 두지 않는다.
 *
 * **남은 한계(의도적)** — 한 절 안에서 조사 없이 이어진 2자 서술성 명사는 벽으로 못 잡는다.
 * `금리인상 기대 후퇴`에서 `기대 후퇴`가 그렇다. 형태소 분석 없이 이걸 걸러내려면 2자 명사
 * blocklist가 필요한데, 그 목록은 `축소`·`동결`·`급등`처럼 **실제로 쓰고 싶은 키워드와
 * 구분이 안 된다.** 소음 몇 개를 남기는 쪽을 골랐다 — 이 소스는 가중치 10의 후보 풀이고
 * 하류에서 `isJunkKeyword`·`SENTENCE_ENDING`을 한 번 더 거친다.
 *
 * 괄호 안 별칭도 잃는다(`금시세(금값) 급등` → `금값 급등`이 안 나온다). 괄호를 절 경계로
 * 삼은 대가인데, 괄호를 뚫으면 `[속보] 한국은행`류가 통째로 되살아나므로 이쪽을 택했다.
 *
 * **잘린 제목과 따옴표 상품명은 토큰화 전에 걷어낸다**(`stripNewsTitleNoise()`). 벽 규칙으로는
 * 못 잡는 종류다 — 잘린 토큰(`갈아치`)은 조사도 어미도 아니어서 문법적으로 깨끗하고,
 * 상품명(`OK e-안심정기예금`)은 소재어처럼 보인다. 걸러야 하는 근거가 토큰의 형태가 아니라
 * **제목 안의 위치**(꼬리·따옴표 안)이므로 전처리 단계가 맞다.
 *
 * **관형형 `~한`도 남는 한계다.** `외환시장 개입한 이유`가 통과한다. `NEWS_WALL_ADNOMINAL`이
 * `~는`을 2자부터 잡는 것과 대칭으로 넣기 쉬운데, 둘은 대칭이 아니다 — `는`은 명사 종성에
 * 안 오지만 `한`은 온다: **`상환`·`분할상환`·`중도상환`·`외환`·`전환`·`교환`.** `와`/`과`가
 * 대칭이 아니었던 것과 같은 함정이다(NEWS_WALL_TAIL 주석). 소음 쪽을 택했다.
 */
export function newsTitlePhrases(rawTitle: string): string[] {
  const out: string[] = [];
  // ① 구두점으로 절을 토막낸다 → ② 토막 안에서 벽 토큰으로 다시 쪼갠다 →
  // ③ 남은 깨끗한 구간에서만 연속 2·3토큰 구절을 만든다.
  for (const clause of stripNewsTitleNoise(stripHtml(rawTitle)).split(NEWS_CLAUSE_SPLIT)) {
    const segments: string[][] = [];
    let current: string[] = [];
    // 공백으로 먼저 끊고, 가운뎃점 덩이는 항목 수를 보고 판단한다 — 2개까지는 토큰으로
    // 펴고(`금리·환율` → `금리 환율`), 3개 이상은 나열이므로 통째로 벽이 된다
    // (NEWS_ENUM_MIN_ITEMS 주석 참고).
    const tokens: string[] = [];
    for (const chunk of clause.split(/\s+/)) {
      const items = chunk.split(NEWS_TOKEN_SPLIT).filter((item) => item.length > 0);
      if (items.length >= NEWS_ENUM_MIN_ITEMS) tokens.push("");
      else tokens.push(...items);
    }
    for (const raw of tokens) {
      const token = raw.trim();
      const usable =
        token.length >= 2 &&
        /[가-힣A-Za-z]/.test(token) && // 숫자·기호 단독 토큰("9월"은 통과, "2026"은 탈락)
        !NEWS_HANJA.test(token) &&
        !NEWS_NOISE.test(token) &&
        !NEWS_MEASURE_NOISE.test(token) &&
        !isNewsWall(token);
      if (usable) {
        current.push(token);
      } else {
        if (current.length > 0) segments.push(current);
        current = [];
      }
    }
    if (current.length > 0) segments.push(current);

    for (const tokens of segments) {
      for (const size of [2, 3]) {
        for (let i = 0; i + size <= tokens.length; i++) {
          const phrase = tokens.slice(i, i + size).join(" ");
          if (phrase.length >= 4 && phrase.length <= 18) out.push(phrase);
        }
      }
    }
  }
  return out;
}

// 네이버 검색 API는 매칭 부분을 <b> 태그로 감싸고 엔티티를 인코딩해서 돌려준다.
function stripHtml(value: string): string {
  return value
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    // &amp;는 마지막에 — 먼저 풀면 "&amp;lt;"가 "<"로 이중 디코딩된다.
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

// =====================================================================
// 3) 네이버 검색광고 키워드 도구 — 카테고리 대표어의 월간 검색량(실수요)
// =====================================================================
// 쇼핑인사이트가 주던 "순위" 신호의 대체물이면서 그보다 낫다 — 상품 판매 순위가 아니라
// 일치 키워드의 측정 검색량이다. 광고 경쟁을 블로그 검색 경쟁으로 해석하지 않는다.
//
// 시드는 12개 카테고리의 테마 대표어에서 뽑는다(CATEGORY_THEMES). 카테고리를 늘리면
// 여기도 자동으로 늘어난다 — 별도 목록을 두면 카테고리 추가 시 조용히 어긋난다.
const SEARCHAD_SEEDS_PER_THEME = 2;
const SEARCHAD_MAX_SEEDS = 60; // 5개/콜 → 12콜. 300ms 간격이라 ~4초.

async function fetchSearchAdVolumes(errors: TrendsBundle["errors"]): Promise<TrendItem[]> {
  // 설정 없이도 다른 소스로 추천할 수 있지만, 검색량 확인 성공으로 보이면 안 된다.
  if (!searchAdConfigured()) {
    errors.push({ source: "searchad", message: "검색광고 미설정: 월간 검색량을 확인하지 못함" });
    return [];
  }

  // 동적 import — anthropic.ts는 프롬프트 상수 덩어리라 모듈 최상위 import로 끌어오면
  // 트렌드 경로가 쓰지 않는 코드까지 로드된다.
  const { CATEGORY_THEMES } = await import("./anthropic");
  const seeds = new Set<string>();
  for (const theme of Object.values(CATEGORY_THEMES)) {
    for (const group of theme.themes) {
      for (const exemplar of group.exemplars.slice(0, SEARCHAD_SEEDS_PER_THEME)) {
        if (seeds.size < SEARCHAD_MAX_SEEDS) seeds.add(exemplar);
      }
    }
  }

  const evidence = [...(await fetchKeywordVolumeEvidence([...seeds])).values()];
  const unavailable = evidence.filter((item) => item.status === "unavailable" || item.status === "legacy").length;
  if (unavailable) errors.push({ source: "searchad", message: `월간 검색량 확인 불가: ${unavailable}/${evidence.length}개 키워드` });
  return searchAdTrendItems(evidence);
}

export function searchAdTrendItems(evidence: KeywordVolumeEvidence[]): TrendItem[] {
  return evidence
    // 집계 경계·미반환·실패는 숫자 가중 풀에 넣지 않는다. 명시적 0도 수요 가중치는 없다.
    .filter((v): v is KeywordVolumeEvidence & { monthlyTotal: number } =>
      isKeywordVolumeEvidence(v) && v.status === "measured" && v.monthlyTotal !== null && v.monthlyTotal > 0)
    .sort((a, b) => b.monthlyTotal - a.monthlyTotal)
    .map((v) => ({
      source: "searchad" as const,
      text: v.query,
      meta: `월 검색 ${v.monthlyTotal.toLocaleString("ko-KR")}${v.adCompetition ? ` · 광고 경쟁 ${v.adCompetition}` : ""}`,
    }));
}

/** meta 문자열에서 월 검색량을 되읽는다. 가중치 계산부(이웃 키워드 풀)가 쓴다. */
export function parseSearchAdVolume(meta: string | undefined): number {
  const digits = meta?.match(/월 검색 ([\d,]+)/)?.[1];
  return digits ? Number(digits.replace(/,/g, "")) : 0;
}

// =====================================================================
// 4) Google Trends relatedQueries — 금융 seed의 급상승 연관어
// =====================================================================
async function fetchGoogleRelated(): Promise<TrendItem[]> {
  const seeds = parseSeedList(stringSetting("trend_google_seeds"), DEFAULT_TREND_GOOGLE_SEEDS);
  const lib = await import("google-trends-api");
  const relatedQueries = (lib.default as unknown as {
    relatedQueries(opts: { keyword: string; geo: string }): Promise<string>;
  }).relatedQueries;
  const out: TrendItem[] = [];
  const failures: string[] = [];
  for (const seed of seeds) {
    try {
      const raw = await relatedQueries({ keyword: seed, geo: "KR" });
      out.push(...googleRelatedItems(seed, JSON.parse(raw)));
    } catch {
      // seed 하나 실패는 무시한다(비공식 API라 개별 실패가 흔하다).
      failures.push("요청 또는 응답 처리 실패");
    }
  }

  // 시드 전부 실패면 던져서 errors에 남긴다 — 뉴스 소스와 같은 규칙이다.
  //
  // **조용히 `[]`를 돌려주면 안 되는 이유가 실제로 확인됐다.** 개발 중 반복 호출로
  // Google이 우리 IP를 스로틀하기 시작하자(JSON 대신 HTML 오류 페이지) 이 소스가 0건이
  // 됐는데 `errors: []`라서 **"오늘은 급상승 검색어가 없다"와 구별이 안 됐다.**
  // 비공식 API라 실패가 흔한 건 강등 사유이지만, 흔한 실패를 안 보이게 하는 근거는 아니다.
  if (out.length === 0 && failures.length === seeds.length) {
    throw new Error(`Google Trends 전부 실패(스로틀 의심): ${failures[0]?.slice(0, 80)}`);
  }
  return out;
}

export function googleRelatedItems(seed: string, data: unknown): TrendItem[] {
  if (!data || typeof data !== "object" || !("default" in data) || !data.default ||
      typeof data.default !== "object" || !("rankedList" in data.default) || !Array.isArray(data.default.rankedList)) {
    throw new Error("Google Trends 응답 형식 불일치");
  }
  const lists = data.default.rankedList as { rankedKeyword?: unknown }[];
  // 급상승 목록이 없을 때 인기 연관어를 대신 쓰되, 상승 관측으로 표시하지 않는다.
  const rising = lists[1]?.rankedKeyword;
  const selected = rising ?? lists[0]?.rankedKeyword ?? (lists.length === 0 ? [] : null);
  if (!Array.isArray(selected) || !selected.every((item) => item && typeof item === "object" && typeof item.query === "string" && item.query.trim())) {
    throw new Error("Google Trends 연관어 형식 불일치");
  }
  return selected.slice(0, 8).map((item) => ({
    source: "google", text: item.query, meta: `"${seed}" ${rising != null ? "연관 급상승" : "인기 연관어"}`,
  }));
}
