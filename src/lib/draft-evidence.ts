// 초안 근거 블록 — 초안 프롬프트에 **실제 기사 문장과 검색량**을 실어 보낸다.
//
// 왜 필요한가: 초안 2편을 실측했더니 본문에 `신규 취급액 코픽스 2.72%`, `잔액 기준 3.28%`,
// `2026년 6월 기준`이 들어 있었다. 이 숫자들은 **어디서도 오지 않았다** —
// `buildDraftUserPrompt()`가 넘기는 것은 제목·키워드·카테고리·골격·문단 수뿐이고
// 외부 사실이 하나도 없었다. 그런데 시스템 프롬프트는 "숫자·기관명·날짜를 문장 안에
// 넣습니다", "수치를 쓸 때는 기준일을 함께 적습니다"를 요구한다. 근거를 주지 않고
// 구체적인 숫자를 요구하면 모델은 그럴듯한 숫자를 만든다. 금융 글에서 그건 과장이
// 아니라 **허위 정보**이고, 독자는 그 숫자를 자기 대출 이자에 대입한다.
//
// 그래서 이 모듈은 두 가지를 한다.
//   ① 주제와 관련된 최근 기사의 **제목·요약·발행일**을 원문 그대로 프롬프트에 넣는다.
//   ② 그 블록 안에 없는 시점 의존 수치는 쓰지 말라고 못 박는다.
//
// **왜 `trends.ts`를 쓰지 않고 여기서 다시 뉴스를 부르는가.** `fetchNaverNews()`는 제목에서
// 2~3토큰 구절만 뽑고 원문을 버린다(`{text: "코픽스 상승", meta: "뉴스 2026-08-10 · 기사 7건"}`).
// 그건 **주제 후보를 고르기 위한 신호**라 그 형태가 맞다. 반면 초안 근거로 필요한 것은
// 구절이 아니라 문장이다 — `description`에 `신규 취급액 코픽스가 6월 3.05%로 전월(2.90%)
// 대비 0.15%포인트 올랐다`가 그대로 들어 있고, 이게 우리가 쓰고 싶은 바로 그 정보다.
// 같은 API를 두 목적으로 부르는 셈인데, 한쪽 형태를 다른 쪽에 맞추면 둘 다 망친다.
//
// **근거가 비어도 초안 생성을 막지 않는다.** 뉴스가 없는 주제(제도 해설·개념 설명)가
// 정상적으로 존재하고, 그때는 시점 의존 수치를 아예 쓰지 않는 글이 맞다. 그래서 블록이
// 비면 "수치를 쓰지 말라"는 지시만 남긴다 — 이건 폴백이 아니라 의도된 상태다.

import { fetchKeywordVolumes, searchAdConfigured } from "./naver-searchad";
import { isFinanceHeadline } from "./trends";

/** 근거로 쓸 기사 하나. 원문을 가공하지 않는다(수치가 사라지면 존재 이유가 없다). */
export interface EvidenceArticle {
  /** 기사 제목 (HTML 태그·엔티티 제거만) */
  title: string;
  /** 기사 요약 — 수치가 실제로 들어 있는 자리다 */
  summary: string;
  /** 발행일 YYYY-MM-DD */
  date: string;
}

export interface DraftEvidence {
  /** 근거 수집 기준 시각(YYYY-MM-DD). 본문의 "기준일" 표기가 이 날짜를 쓴다. */
  collectedOn: string;
  articles: EvidenceArticle[];
  /** 주제어의 월간 검색량. 없으면 undefined(검색광고 키 미설정 또는 집계 미만). */
  searchVolume?: { keyword: string; monthlyTotal: number };
  /** 수집 실패 사유. 채우되 던지지 않는다 — 초안 생성을 막지 않기 위해. */
  failures: string[];
}

const NEWS_RECENT_DAYS = 14;
const NEWS_FETCH_COUNT = 30;
// 프롬프트에 넣는 기사 수. 늘려도 모델이 다 못 쓰고, 서로 어긋나는 수치가 섞이면
// 오히려 어느 쪽을 쓸지 모른다. 실측 응답에서 상위 6건이면 핵심 수치가 중복 확인된다.
const EVIDENCE_MAX_ARTICLES = 6;
// 요약 길이 상한. **네이버가 이미 잘라서 준다** — `코픽스` 30건을 실측하니 96~144자
// (중앙값 123자)였고 끝에 API가 붙인 `...`이 온다. 그래서 이 상한은 평소에 발동하지
// 않는 안전장치다. 낮추면 안 된다: 수치가 문장 뒤쪽에 오는 기사가 많아서
// (`…전월보다 0.15%포인트 오르면서`) 조금만 줄여도 근거의 핵심이 사라진다.
const SUMMARY_MAX_CHARS = 220;
const FETCH_TIMEOUT = 10_000;

// 수치가 담긴 문장을 우선한다. 근거 블록의 목적이 **숫자**이기 때문이다 —
// "금리 인상 우려 확산" 같은 기사는 사실이지만 본문에 옮길 수치가 없다.
const HAS_NUMBER = /\d/;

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

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * 주제어로 최근 기사를 모은다.
 *
 * 검색어를 **키워드와 제목 둘 다** 쓰는 이유: 키워드가 `코픽스`처럼 좁으면 기사가 적고,
 * 제목이 `8월 금통위 기준금리 동결 관건은 무엇인가`처럼 문장이면 네이버 뉴스 검색이
 * 거의 아무것도 못 찾는다. 둘을 각각 던져 합집합을 쓴다.
 *
 * 정렬은 **수치 포함 → 최신순**이다. 날짜만으로 자르면 수치 없는 논평 기사가 상위를
 * 채운다(실측: `코픽스` 10건 중 3건이 수치 없는 기자수첩·칼럼이었다).
 */
export async function collectDraftEvidence(input: {
  title: string;
  keyword: string | null;
  /** 근거 수집 기준 날짜. 호출부가 넘긴다(테스트 고정용). */
  today: Date;
}): Promise<DraftEvidence> {
  const failures: string[] = [];
  const queries = buildEvidenceQueries(input.title, input.keyword);
  const cutoff = new Date(input.today);
  cutoff.setDate(cutoff.getDate() - NEWS_RECENT_DAYS);

  // 제목 기준으로 중복을 없앤다. 같은 기사가 여러 검색어에 걸리고, 통신사 기사는
  // 제목이 같은 채로 매체만 다르게 여러 건 들어온다.
  const seen = new Map<string, EvidenceArticle>();
  const id = process.env.NAVER_CLIENT_ID;
  const secret = process.env.NAVER_CLIENT_SECRET;
  if (!id || !secret) {
    failures.push("NAVER_CLIENT_ID/SECRET 환경변수 없음 — 뉴스 근거 없이 진행");
  } else {
    for (const query of queries) {
      try {
        const res = await fetch(
          `https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(query)}&display=${NEWS_FETCH_COUNT}&sort=date`,
          {
            headers: { "X-Naver-Client-Id": id, "X-Naver-Client-Secret": secret },
            signal: AbortSignal.timeout(FETCH_TIMEOUT),
          }
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as {
          items?: { title?: string; description?: string; pubDate?: string }[];
        };
        for (const item of data.items ?? []) {
          const article = toEvidenceArticle(item, cutoff, input.today);
          if (!article) continue;
          const key = article.title.replace(/\s+/g, "");
          const existing = seen.get(key);
          // 같은 제목이면 요약이 긴 쪽을 남긴다 — 매체마다 잘리는 길이가 달라서
          // 수치가 살아 있는 쪽이 어느 것인지는 길이로만 구분된다.
          if (!existing || existing.summary.length < article.summary.length) seen.set(key, article);
        }
      } catch (err) {
        failures.push(`뉴스 검색 "${query}" 실패: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const articles = [...seen.values()]
    .sort((a, b) => {
      const aNum = HAS_NUMBER.test(a.summary) ? 1 : 0;
      const bNum = HAS_NUMBER.test(b.summary) ? 1 : 0;
      if (aNum !== bNum) return bNum - aNum;
      return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
    })
    .slice(0, EVIDENCE_MAX_ARTICLES);

  const evidence: DraftEvidence = {
    collectedOn: ymd(input.today),
    articles,
    failures,
  };

  // 검색량은 있으면 좋은 부가 정보다(제목·도입에 쓸 표현을 고르는 데 쓴다).
  // 키가 없으면 조용히 건너뛴다 — 검색광고 키는 발급 절차가 별개고 없이도 운영한다.
  const volumeKeyword = input.keyword?.trim();
  if (volumeKeyword && searchAdConfigured()) {
    try {
      const volumes = await fetchKeywordVolumes([volumeKeyword]);
      const hit = [...volumes.values()].find((v) => v.monthlyTotal > 0);
      // 표시는 **원래 키워드**로 한다. 검색광고 API는 공백을 지운 형태(`코픽스금리`)로
      // 돌려주는데, 그걸 그대로 실으면 "본문에서 이 표현을 유지하라"는 지시가 붙어 있어
      // 모델이 띄어쓰기 없는 말을 본문에 쓴다.
      if (hit) evidence.searchVolume = { keyword: volumeKeyword, monthlyTotal: hit.monthlyTotal };
    } catch (err) {
      failures.push(`검색량 조회 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return evidence;
}

/**
 * 뉴스 검색에 던질 질의를 만든다.
 *
 * 제목을 그대로 던지지 않는다 — 네이버 뉴스 검색은 긴 문장 질의에서 결과가 급감한다
 * (`8월 금통위 기준금리 동결 관건은 무엇인가` → 0건). 제목에서 조사·서술어가 붙지 않은
 * 앞쪽 명사 토큰 2~3개만 뽑아 짧은 질의로 만든다.
 */
export function buildEvidenceQueries(title: string, keyword: string | null): string[] {
  const out: string[] = [];
  const key = keyword?.trim();
  if (key) out.push(key);

  const tokens = title
    .normalize("NFKC")
    .replace(/[[\]()<>{}"'“”‘’,.…|~/\\:;!?·]+/g, " ")
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean)
    // 의문·서술 토큰은 검색어가 아니다. 제목 규칙이 물음표형을 권하므로 실제로 들어온다
    // (`관건은`·`무엇인가`·`왜`·`얼마나`).
    .filter((token) => !/^(무엇인가|무엇일까|왜|어디까지|얼마나|어떻게|어디서|누가|관건은|이유는|정말|과연)$/.test(token));
  const head = tokens.slice(0, 3).join(" ");
  if (head && !out.includes(head)) out.push(head);
  // 3토큰으로도 0건이면 2토큰으로 한 번 더 좁힌다. 실측에서 `기준금리 동결 관건`이
  // 0건이고 `기준금리 동결`이 40건이었다.
  const shorter = tokens.slice(0, 2).join(" ");
  if (shorter && !out.includes(shorter)) out.push(shorter);
  return out;
}

function toEvidenceArticle(
  item: { title?: string; description?: string; pubDate?: string },
  cutoff: Date,
  today: Date
): EvidenceArticle | null {
  if (!item.title) return null;
  const title = stripHtml(item.title);
  const summary = stripHtml(item.description ?? "");
  if (!title || !summary) return null;
  // 네이버 뉴스 검색은 **본문까지 매칭**하므로 `대출`이 한 번 스친 연예 기사가 걸린다
  // (trends.ts의 같은 필터 주석 참고). 제목·요약을 함께 본다 — 근거 블록에서는 요약이
  // 본문에 그대로 옮겨지므로 제목만 보는 것보다 좁혀야 한다.
  if (!isFinanceHeadline(`${title} ${summary}`)) return null;
  const pub = item.pubDate ? new Date(item.pubDate) : null;
  const valid = pub && !Number.isNaN(pub.getTime());
  // 날짜를 못 읽으면 **버린다.** trends.ts는 같은 상황에서 통과시키는데, 그쪽은 구절만
  // 쓰므로 날짜가 틀려도 손해가 없다. 여기서는 날짜가 본문의 기준일 표기로 옮겨지므로
  // 모르는 날짜를 오늘로 적으면 그게 곧 허위 정보가 된다.
  if (!valid) return null;
  if (pub < cutoff) return null;
  // 미래 날짜는 파싱 사고다(타임존 경계에서 하루 앞서는 경우가 있다). 오늘로 눌러 둔다.
  const date = pub > today ? ymd(today) : ymd(pub);
  return { title, summary: summary.slice(0, SUMMARY_MAX_CHARS), date };
}

/**
 * 근거 블록 프롬프트. `buildDraftUserPrompt()`가 이 문자열을 그대로 넣는다.
 *
 * 금지 규칙을 **근거가 있든 없든 항상** 넣는 게 핵심이다. 근거가 있을 때만 금지하면
 * 뉴스가 0건인 주제에서 규칙이 사라져 지어낸 수치가 다시 들어온다 — 그리고 뉴스가
 * 0건인 주제가 정확히 지어내기 쉬운 주제다(제도 해설·개념 설명).
 */
export function buildEvidencePrompt(evidence: DraftEvidence | null): string {
  const lines: string[] = ["[근거 자료 — 이 블록 밖의 수치를 쓰지 않습니다]"];

  if (!evidence || evidence.articles.length === 0) {
    lines.push(
      evidence
        ? `근거 자료를 찾지 못했습니다(수집 기준 ${evidence.collectedOn}).`
        : "근거 자료를 수집하지 못했습니다.",
      "**그러므로 이 글에는 시점 의존 수치를 쓰지 않습니다.** 금리·지수·환율·물가 수치, 특정 날짜의 발표 내용, 은행별 조건 수치를 적지 마세요.",
      "제도의 구조·계산 방식·용어·절차처럼 시점과 무관한 내용으로 씁니다.",
      "계산 예시는 가정을 밝힌 임의의 수를 씁니다(\"1,000만 원을 연 3%로 가정하면\"). 현재 금리라고 적지 않습니다."
    );
    return lines.join("\n");
  }

  lines.push(
    `수집 기준일 ${evidence.collectedOn}. 아래는 최근 ${NEWS_RECENT_DAYS}일 이내 기사에서 그대로 옮긴 것입니다.`,
    ""
  );
  evidence.articles.forEach((article, index) => {
    lines.push(`${index + 1}. (${article.date}) ${article.title}`, `   ${article.summary}`);
  });
  if (evidence.searchVolume) {
    lines.push(
      "",
      `참고 — "${evidence.searchVolume.keyword}" 월간 검색량 ${evidence.searchVolume.monthlyTotal.toLocaleString("ko-KR")}회. 독자가 실제로 쓰는 말이므로 본문에서 이 표현을 유지합니다.`
    );
  }
  lines.push(
    "",
    "**수치 규칙 (위반하면 초안을 폐기합니다)**",
    "- 금리·지수·환율·물가·세액·한도 같은 **시점 의존 수치는 위 블록에 있는 것만** 씁니다.",
    "- 위에 없는 수치는 **추정하지도, 반올림해서 쓰지도, \"약 ○○%\"로 뭉개지도 않습니다.** 그냥 쓰지 않습니다.",
    "- 수치를 쓸 때는 위 기사의 날짜를 기준일로 함께 적습니다. 오늘 날짜로 바꿔 적지 않습니다.",
    "- 위 블록에 있는 수치라도 **단위·기준을 바꾸지 않습니다**(신규 취급액 기준과 잔액 기준은 다른 숫자입니다).",
    "- 계산 예시는 가정을 밝힌 임의의 수로 씁니다. 그 가정 값을 실제 현재 수치라고 적지 않습니다.",
    "- 위 기사에 없는 기관 발표를 인용하지 않습니다. 근거로 쓸 자료가 없으면 그 문장을 쓰지 않습니다."
  );
  return lines.join("\n");
}
