// 트렌드 소스 4종의 건강 상태 점검 — 강제 갱신 후 소스별 수집량과 에러를 보여준다.
//
// 왜 필요한가: `getTrends()`는 소스별 실패를 `errors[]`에 모으고 나머지로 계속 간다.
// 즉 **한 소스가 죽어도 화면은 정상으로 보인다.** 주제 추천은 남은 소스로 그럭저럭
// 돌아가므로 몇 주가 지나도 눈치채기 어렵다. 이 스크립트가 그 경계를 눈으로 보게 한다.
//
// 실행: npm run probe:trends        (캐시 무시하고 강제 갱신 — 수십 초 걸릴 수 있다)
//       npm run probe:trends -- --cached   (캐시된 번들만 확인)
//
// 필요 환경변수: NAVER_CLIENT_ID/SECRET(데이터랩·뉴스), 검색광고 키 3개(없으면 강등).
// Creator Advisor 유입검색어는 이 경로가 아니다(네이버 세션이 필요한 별도 수집).
import { getTrends, type TrendItem } from "../src/lib/trends";
import { searchAdConfigured } from "../src/lib/naver-searchad";

// 이 스크립트가 확인해야 하는 소스. `creator-finance`는 여기서 수집하지 않으므로 제외한다.
const EXPECTED: TrendItem["source"][] = ["datalab-trend", "naver-news", "searchad", "google"];

const SOURCE_LABELS: Record<string, string> = {
  "datalab-trend": "데이터랩 검색어트렌드",
  "naver-news": "네이버 뉴스 검색",
  searchad: "검색광고 조회량",
  google: "Google 급상승",
};

async function main() {
  const cached = process.argv.includes("--cached");
  console.log(cached ? "캐시된 번들 확인" : "강제 갱신 (수십 초 소요)");
  if (!searchAdConfigured()) {
    console.log("※ 검색광고 키가 없어 searchad 소스는 0건으로 강등됩니다(정상 동작).");
  }

  const bundle = await getTrends(!cached);
  const counts = new Map<string, number>();
  for (const item of bundle.items) counts.set(item.source, (counts.get(item.source) ?? 0) + 1);

  console.log(`\n수집 시각 ${bundle.fetchedAt} · 총 ${bundle.items.length}건`);
  console.log("─".repeat(64));
  for (const source of EXPECTED) {
    const n = counts.get(source) ?? 0;
    const expectedEmpty = source === "searchad" && !searchAdConfigured();
    const mark = n > 0 ? "✔" : expectedEmpty ? "—" : "✗";
    console.log(`[${mark}] ${SOURCE_LABELS[source].padEnd(22)} ${String(n).padStart(3)}건`);
    for (const item of bundle.items.filter((i) => i.source === source).slice(0, 5)) {
      console.log(`      · ${item.text}${item.meta ? ` (${item.meta})` : ""}`);
    }
  }

  const unexpected = [...counts.keys()].filter((s) => !EXPECTED.includes(s as TrendItem["source"]));
  if (unexpected.length > 0) console.log(`\n예상 못 한 소스: ${unexpected.join(", ")}`);

  if (bundle.errors.length === 0) {
    console.log("\nerrors: [] — 모든 소스가 예외 없이 끝났습니다.");
  } else {
    console.log("\nerrors:");
    for (const err of bundle.errors) console.log(`  ✗ ${err.source}: ${err.message}`);
  }

  // 강제 갱신인데 ✗가 있으면 종료 코드로 알린다 — CI나 수동 점검에서 놓치지 않게.
  const broken = EXPECTED.filter(
    (s) => (counts.get(s) ?? 0) === 0 && !(s === "searchad" && !searchAdConfigured())
  );
  if (!cached && broken.length > 0) {
    console.log(`\n비어 있는 소스: ${broken.join(", ")}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
