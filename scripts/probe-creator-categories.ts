// Creator Advisor 주제 분류 라벨 확정용 프로브 — `/api/v6/trend/category`가 어떤 문자열을 받는지 확인한다.
//
// 왜 필요한가: `CREATOR_ADVISOR_CATEGORY`(src/lib/creator-advisor-category.ts)가 틀리면
// **예외 없이 빈 배열이 나온다.** 수집도 200으로 성공하고 저장도 되지만 queryList가 비어
// 유입 트렌드 패널만 조용히 빈다. 로그에도 아무것도 남지 않는다. 그래서 값을 코드로 정하기
// 전에 실제 응답을 본다.
//
// 확인하는 것 3가지:
//   1) categories 파라미터를 아예 빼면 API가 무엇을 돌려주는가 (기본값·전체 목록을 echo하는지)
//   2) 후보 라벨별로 queryList가 채워지는가
//   3) 가운뎃점 표기 변형(U+00B7 · / U+318D ㆍ / U+2022 •)에 따라 매칭이 달라지는가
//
// `건강·의학`을 후보에 남겨둔 건 **대조군**이다. 복제 원본(건강 블로그)에서 실제로 값이
// 나오던 라벨이라, 이것만 채워지고 금융 후보가 전부 비면 "라벨이 틀렸다"가 아니라
// "표기 형식은 맞는데 이 블로그에 아직 데이터가 없다"를 구분할 수 있다.
//
// 실행: npx tsx scripts/probe-creator-categories.ts   (읽기 전용)
//   블로그 ID가 DB 설정에 없으면 `npx tsx --env-file=.env.local scripts/probe-creator-categories.ts`
//
// 선행 조건: `npm run naver:login`으로 세션이 있어야 한다. 없으면 안내만 하고 종료한다.
//
// ※ page.evaluate 본문에 const fn=()=>{} 같은 명명 함수를 쓰면 tsx 변환이 __name 헬퍼를
//   주입해 ReferenceError가 난다 — 본문은 인라인 표현으로만 작성.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { requireBlogId } from "../src/lib/blog-id";

const SESSION_PATH = path.join(process.cwd(), ".playwright-session", "naver.json");
const API_TIMEOUT_MS = 15_000;

// 네이버 블로그 "주제" 분류(지식·동향 계열)에서 경제 글이 들어갈 만한 후보.
// 마지막 두 개는 가운뎃점 표기 변형이고, `건강·의학`은 대조군이다.
const CANDIDATES = [
  "비즈니스·경제", // U+00B7 — 네이버 주제 목록 표기로 추정되는 1순위
  "경제·비즈니스", // 순서 반전
  "사회·정치",
  "IT·컴퓨터",
  "비즈니스ㆍ경제", // U+318D
  "비즈니스•경제", // U+2022
  "비즈니스경제", // 구분자 없음
  "건강·의학", // 대조군 — 원본 프로젝트에서 값이 나왔던 라벨
];

function yesterday(): string {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function trendPath(date: string, categories: string | null): string {
  const params = [
    categories == null ? null : `categories=${encodeURIComponent(categories)}`,
    "contentType=text",
    `date=${date}`,
    "hasRankChange=true",
    "interval=day",
    "limit=20",
    "service=naver_blog",
  ].filter(Boolean);
  return `/api/v6/trend/category?${params.join("&")}`;
}

interface ProbeResult {
  status: number;
  // API가 응답에 echo하는 파라미터. 요청한 라벨이 그대로 돌아오는지 확인용.
  echoed: string | null;
  categories: { category: string; queries: string[] }[];
  raw: string; // 앞부분만 — 예상 못 한 형태일 때 눈으로 보려고 남긴다
}

async function probe(page: import("playwright").Page, pathname: string): Promise<ProbeResult> {
  return await page.evaluate(
    async ({ url, timeoutMs }) => {
      const res = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      let echoed: string | null = null;
      let categories: { category: string; queries: string[] }[] = [];
      try {
        const json = JSON.parse(text) as {
          parameters?: Record<string, unknown>;
          data?: { category?: string; queryList?: { query?: string }[] }[];
        };
        const param = json.parameters?.categories;
        echoed = param == null ? null : String(param);
        categories = (json.data ?? []).map((row) => ({
          category: String(row.category ?? "?"),
          queries: (row.queryList ?? []).map((item) => String(item.query ?? "")).filter(Boolean),
        }));
      } catch {
        // JSON이 아니면 raw로 확인한다(로그인 페이지 HTML 등).
      }
      return { status: res.status, echoed, categories, raw: text.slice(0, 300) };
    },
    { url: pathname, timeoutMs: API_TIMEOUT_MS }
  );
}

function report(label: string, result: ProbeResult): void {
  const total = result.categories.reduce((sum, row) => sum + row.queries.length, 0);
  const mark = result.status !== 200 ? "✗" : total > 0 ? "✔" : "빈값";
  console.log(`\n[${mark}] ${label}`);
  console.log(`     HTTP ${result.status} · echoed=${result.echoed ?? "(없음)"} · 검색어 ${total}개`);
  for (const row of result.categories) {
    console.log(`     · ${row.category} → ${row.queries.slice(0, 5).join(", ") || "(비어 있음)"}`);
  }
  if (result.status !== 200 || result.categories.length === 0) {
    console.log(`     raw: ${result.raw.replace(/\s+/g, " ").slice(0, 200)}`);
  }
}

async function main() {
  if (!fs.existsSync(SESSION_PATH)) {
    console.log(`네이버 세션이 없습니다(${SESSION_PATH}).`);
    console.log("`npm run naver:login`으로 로그인한 뒤 다시 실행하세요.");
    return;
  }

  const blogId = requireBlogId();
  const date = yesterday();

  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1600, height: 1200 },
  });
  const page = await context.newPage();

  try {
    // 직접 fetch가 쿠키를 타려면 creator-advisor 오리진에 있어야 한다.
    // 화면 응답을 가로챌 필요는 없으므로 렌더 완료까지 기다리지 않는다.
    await page.goto(`https://creator-advisor.naver.com/naver_blog/${encodeURIComponent(blogId)}/integrated-analysis`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      console.log("로그인이 필요합니다 — npm run naver:login 후 다시 실행하세요.");
      return;
    }
    await page.waitForTimeout(2000);

    console.log(`블로그 ${blogId} · 기준일 ${date}`);
    console.log("─".repeat(72));

    // 1) 파라미터 없이 — API가 기본 카테고리나 전체 목록을 돌려주면 그게 정답 문자열이다.
    report("categories 파라미터 없음", await probe(page, trendPath(date, null)));

    // 2) 후보별 확인.
    for (const candidate of CANDIDATES) {
      report(candidate, await probe(page, trendPath(date, candidate)));
    }

    console.log("\n─".repeat(72));
    console.log("판정 방법:");
    console.log("  · 금융 후보가 ✔ → 그 문자열을 src/lib/creator-advisor-category.ts에 넣는다.");
    console.log("  · 금융 후보는 '빈값'인데 건강·의학이 ✔ → 표기는 맞고 이 블로그에 데이터가 없다.");
    console.log("    (유입 검색어는 글이 쌓인 뒤에 생기므로 초기에 비는 게 정상이다.)");
    console.log("  · 전부 '빈값' → 이 블로그가 아직 신규라 판정 불가. 발행 후 다시 실행한다.");
    console.log("  · echoed 값이 요청과 다르면 API가 라벨을 정규화한 것이므로 echoed를 채택한다.");
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
