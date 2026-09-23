import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  isBlogCompetitionResult,
  isKeywordVolumeEvidence,
  isSearchCount,
  parseSearchCount,
  type KeywordVolumeEvidence,
} from "../src/lib/recommendation-signals";
import { fetchKeywordVolumeEvidence, fetchKeywordVolume, fetchKeywordVolumes, normalizeAdKeyword } from "../src/lib/naver-searchad";
import { fetchBlogCompetition, scoreBlogCompetition, extractBlogSearchTitles } from "../src/lib/naver-blog-competition";
import { expandSeeds, expandSeedsWithDiagnostics, fetchAutocomplete } from "../src/lib/naver-autocomplete";
import { googleRelatedItems, searchAdTrendItems } from "../src/lib/trends";
import { SQL_NOW } from "../src/lib/kst";

// 앱의 db()를 호출하지 않는다. 캐시는 주입한 메모리 DB만, 외부 요청은 전부 모의 응답만 쓴다.
export async function runRecommendationSignalTests(): Promise<void> {
  for (const raw of [0, "0", 123, "123", " 123 "]) {
    assert.deepEqual(parseSearchCount(raw), { kind: "exact", value: Number(raw) });
  }
  for (const raw of ["<10", "< 10", " < 10 "]) {
    assert.deepEqual(parseSearchCount(raw), { kind: "less-than", value: 10 });
  }
  for (const raw of [null, undefined, "", " ", true, {}, [], -1, 1.5, NaN, Infinity, "abc", "<0", "< -10", "10<", "1e3", "0x10", "1,000", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(parseSearchCount(raw), null, `유효하지 않은 집계: ${String(raw)}`);
  }
  assert.equal(isSearchCount({ kind: "exact", value: -1 }), false);
  assert.equal(normalizeAdKeyword("  ISA \t 한도\n"), "ISA한도");
  assert.notEqual(normalizeAdKeyword("ISA"), normalizeAdKeyword("isa"));
  assert.deepEqual(await fetchKeywordVolumeEvidence([]), new Map());
  assert.equal((await fetchKeywordVolumeEvidence([" "])).get("")?.reason, "empty_query");

  const conn = new Database(":memory:");
  conn.exec(`CREATE TABLE keyword_volume_cache (
    keyword TEXT PRIMARY KEY, monthly_pc INTEGER, monthly_mobile INTEGER, comp_idx TEXT,
    fetched_at TEXT NOT NULL, evidence_json TEXT
  )`);
  const originalFetch = globalThis.fetch;
  const envKeys = ["NAVER_SEARCHAD_ACCESS_LICENSE", "NAVER_SEARCHAD_SECRET_KEY", "NAVER_SEARCHAD_CUSTOMER_ID"];
  const originalEnv = envKeys.map((key) => process.env[key]);
  let calls = 0;
  let respond: (url: string) => Response | Promise<Response> = () => { throw new Error("예상하지 않은 모의 요청"); };
  globalThis.fetch = async (input) => {
    calls++;
    return respond(String(input));
  };
  const configure = () => envKeys.forEach((key) => { process.env[key] = "test-only-placeholder"; });
  const unconfigure = () => envKeys.forEach((key) => { delete process.env[key]; });
  const cache = (key: string, payload: unknown = null) => conn.prepare(
    `INSERT OR REPLACE INTO keyword_volume_cache (keyword, monthly_pc, monthly_mobile, fetched_at, evidence_json)
     VALUES (?, 5, 0, ${SQL_NOW}, ?)`
  ).run(key, payload === null ? null : JSON.stringify(payload));
  try {
    unconfigure();
    cache("legacy");
    cache("broken", { status: "measured", monthlyTotal: 5 });
    const initial = await fetchKeywordVolumeEvidence(["legacy", "missing", "broken"], conn);
    assert.equal(initial.get("legacy")?.status, "legacy");
    assert.equal(initial.get("broken")?.status, "legacy");
    assert.equal(initial.get("missing")?.reason, "not_configured");
    assert.equal(calls, 0);
    for (const item of initial.values()) assert.ok(isKeywordVolumeEvidence(item));
    assert.deepEqual(await fetchKeywordVolumes(["legacy", "missing"], conn), new Map());

    configure();
    respond = () => Response.json({ keywordList: [
      { relKeyword: "zero", monthlyPcQcCnt: 0, monthlyMobileQcCnt: "0", compIdx: "높음" },
      { relKeyword: "bound", monthlyPcQcCnt: "<10", monthlyMobileQcCnt: "< 10" },
      { relKeyword: "mixed", monthlyPcQcCnt: "<10", monthlyMobileQcCnt: 100 },
      { relKeyword: "ISA 한도", monthlyPcQcCnt: 10, monthlyMobileQcCnt: 20, compIdx: "낮음" },
      { relKeyword: "head", monthlyPcQcCnt: 1000, monthlyMobileQcCnt: 2000 },
    ] });
    const evidence = await fetchKeywordVolumeEvidence(["zero", "bound", "mixed", "ISA 한도", "head longtail", "ISA한도"], conn);
    assert.equal(evidence.size, 5);
    const zero = evidence.get("zero")!;
    assert.equal(zero.status, "measured");
    assert.equal(zero.monthlyTotal, 0);
    assert.equal(zero.adCompetition, "높음");
    const bound = evidence.get("bound")!;
    assert.equal(bound.status, "bounded");
    assert.deepEqual(bound.pc, { kind: "less-than", value: 10 });
    assert.equal(bound.monthlyTotal, null);
    assert.equal(evidence.get("mixed")?.monthlyTotal, null);
    assert.equal(evidence.get("headlongtail")?.status, "not_returned");
    assert.equal(evidence.get("headlongtail")?.monthlyTotal, null);
    assert.equal(evidence.get("ISA한도")?.matchedKeyword, "ISA한도");
    assert.equal(evidence.get("ISA한도")?.monthlyTotal, 30);
    for (const item of evidence.values()) assert.ok(isKeywordVolumeEvidence(item));
    assert.equal(isKeywordVolumeEvidence({ ...zero, matchedKeyword: "head" }), false);
    assert.equal(isKeywordVolumeEvidence({ ...zero, monthlyTotal: 1 }), false);
    assert.equal(isKeywordVolumeEvidence({ ...zero, pc: null }), false);
    assert.equal(isKeywordVolumeEvidence({ ...zero, fetchedAt: "not-a-date" }), false);
    assert.equal(isKeywordVolumeEvidence({ ...bound, monthlyTotal: 10 }), false);
    assert.equal(isKeywordVolumeEvidence({ ...bound, status: "measured" }), false);
    assert.equal(isKeywordVolumeEvidence({ ...zero, status: "not_returned" }), false);
    assert.equal(isKeywordVolumeEvidence({ ...initial.get("missing"), adCompetition: "높음" }), false);

    unconfigure();
    const callsBeforeCache = calls;
    assert.deepEqual(await fetchKeywordVolumeEvidence([...evidence.keys()], conn), evidence);
    const numeric = await fetchKeywordVolumes([...evidence.keys()], conn);
    assert.deepEqual([...numeric.keys()].sort(), ["zero", "ISA한도"].sort());
    assert.equal((await fetchKeywordVolume("zero", conn))?.monthlyTotal, 0);
    assert.equal(await fetchKeywordVolume("bound", conn), null);
    assert.equal(calls, callsBeforeCache);
    const stored = conn.prepare("SELECT monthly_pc, monthly_mobile, evidence_json FROM keyword_volume_cache WHERE keyword = 'bound'").get() as {
      monthly_pc: number | null; monthly_mobile: number | null; evidence_json: string;
    };
    assert.equal(stored.monthly_pc, null);
    assert.equal(stored.monthly_mobile, null);
    assert.deepEqual(JSON.parse(stored.evidence_json), bound);

    configure();
    for (const payload of [{}, { keywordList: null }, { keywordList: [null] }, { keywordList: [{}] }]) {
      respond = () => Response.json(payload);
      const item = (await fetchKeywordVolumeEvidence(["invalid"], conn)).get("invalid")!;
      assert.equal(item.status, "unavailable");
      assert.equal(item.reason, "invalid_response");
      assert.ok(isKeywordVolumeEvidence(item));
    }
    respond = () => Response.json({ keywordList: [{ relKeyword: "invalid", monthlyPcQcCnt: null, monthlyMobileQcCnt: 10 }] });
    const invalidCount = (await fetchKeywordVolumeEvidence(["invalid"], conn)).get("invalid")!;
    assert.equal(invalidCount.reason, "invalid_counts");
    assert.equal(invalidCount.monthlyTotal, null);
    assert.ok(isKeywordVolumeEvidence(invalidCount));
    respond = () => Response.json({ keywordList: [
      { relKeyword: "invalid", monthlyPcQcCnt: 10, monthlyMobileQcCnt: 10 },
      { relKeyword: "invalid", monthlyPcQcCnt: 10, monthlyMobileQcCnt: 20 },
    ] });
    assert.equal((await fetchKeywordVolumeEvidence(["invalid"], conn)).get("invalid")?.reason, "ambiguous_response");
    respond = () => Response.json({ keywordList: [{ relKeyword: "isa", monthlyPcQcCnt: 10, monthlyMobileQcCnt: 10 }] });
    assert.equal((await fetchKeywordVolumeEvidence(["ISA"], conn)).get("ISA")?.status, "not_returned");

    respond = () => new Response("private-provider-response", { status: 403 });
    const failCalls = calls;
    const failed = await fetchKeywordVolumeEvidence(["legacy", "f1", "f2", "f3", "f4", "f5"], conn);
    assert.equal(calls, failCalls + 1);
    assert.equal(failed.size, 6);
    assert.equal(failed.get("legacy")?.reason, "http_403");
    assert.equal(failed.get("f5")?.reason, "batch_not_attempted");
    assert.equal(JSON.stringify([...failed.values()]).includes("private-provider-response"), false);
    for (const item of failed.values()) assert.ok(isKeywordVolumeEvidence(item));
    respond = () => { throw new Error("private-credential-exception"); };
    assert.equal((await fetchKeywordVolumeEvidence(["failed"], conn)).get("failed")?.reason, "request_failed");
    respond = () => Response.json({ keywordList: [{ relKeyword: "legacy", monthlyPcQcCnt: 3, monthlyMobileQcCnt: 7 }] });
    const refreshed = (await fetchKeywordVolumeEvidence(["legacy"], conn)).get("legacy")!;
    assert.equal(refreshed.status, "measured");
    assert.equal(refreshed.monthlyTotal, 10);
    assert.ok(refreshed.fetchedAt);
    cache("mismatched", zero);
    unconfigure();
    assert.equal((await fetchKeywordVolumeEvidence(["mismatched"], conn)).get("mismatched")?.status, "legacy");

    configure();
    let batches = 0;
    respond = (url) => {
      if (++batches === 2) return new Response(null, { status: 503 });
      const requested = new URL(url).searchParams.get("hintKeywords")!.split(",");
      return Response.json({ keywordList: requested.map((relKeyword) => ({ relKeyword, monthlyPcQcCnt: 2, monthlyMobileQcCnt: 3 })) });
    };
    const partial = await fetchKeywordVolumeEvidence(["p1", "p2", "p3", "p4", "p5", "p6"], conn);
    assert.equal(partial.get("p1")?.monthlyTotal, 5);
    assert.equal(partial.get("p6")?.status, "unavailable");
    assert.equal(batches, 2);

    respond = (url) => {
      const seed = new URL(url).searchParams.get("q");
      if (seed === "ok") return Response.json({ items: [[["  한도   계산 "], ["금리 비교"]]] });
      if (seed === "empty") return Response.json({ items: [[]] });
      if (seed === "emptyOuter") return Response.json({ items: [] });
      if (seed === "http") return new Response(null, { status: 503 });
      if (seed === "throw") throw new Error("모의 연결 실패");
      if (seed === "invalidItem") return Response.json({ items: [[[42]]] });
      return Response.json({});
    };
    assert.deepEqual(await expandSeedsWithDiagnostics(["ok", "empty", "emptyOuter", "http", "throw", "invalidItem", "schema", "ok"]), {
      keywords: ["한도 계산", "금리 비교"], unavailableSeeds: ["http", "throw", "invalidItem", "schema"],
    });
    assert.deepEqual(await expandSeeds(["ok"], 1), ["한도 계산"]);
    assert.deepEqual(await fetchAutocomplete("schema"), []);
    assert.deepEqual(await expandSeedsWithDiagnostics([]), { keywords: [], unavailableSeeds: [] });

    const titles = ["가나다", "라마바", "사아자", "차카타", "파하가", "나다라", "마바사", "아자차", "카타파", "하가나"];
    for (let size = 0; size <= 10; size++) {
      const result = scoreBlogCompetition({ query: "신청 조건", title: "신청 조건 확인", keyword: "신청 조건", titles: titles.slice(0, size) });
      assert.equal(result.status, size < 4 ? "insufficient" : "assessed");
      assert.equal(result.opportunityScore, size < 4 ? null : 58);
      assert.equal(result.sampleCount, size);
      assert.ok(isBlogCompetitionResult(result));
      if (size >= 4) assert.match(result.summary, /의도일치 0/);
    }
    assert.equal(scoreBlogCompetition({ query: "조건", title: "조건", keyword: null, titles: ["a", "a", " ", "b"] }).status, "insufficient");
    respond = () => new Response("<html>검색 결과 형식 변경</html>");
    const unreadable = await fetchBlogCompetition("조건", "조건 확인", "조건");
    assert.equal(unreadable.status, "insufficient");
    assert.equal(unreadable.opportunityScore, null);
    assert.ok(unreadable.fetchedAt);
    assert.equal(isBlogCompetitionResult({ ...unreadable, opportunityScore: 50 }), false);
    assert.equal(isBlogCompetitionResult({ ...unreadable, status: "assessed", titles: ["a", "a", "a", "a"], sampleCount: 4, opportunityScore: 58 }), false);
    respond = () => new Response("private-provider-response", { status: 429 });
    const blogFailure = await fetchBlogCompetition("조건", "조건 확인", "조건");
    assert.equal(blogFailure.status, "unavailable");
    assert.equal(blogFailure.opportunityScore, null);
    assert.ok(isBlogCompetitionResult(blogFailure));
    assert.equal(blogFailure.summary.includes("private-provider-response"), false);
    respond = () => { throw new Error("private-credential-exception"); };
    assert.equal((await fetchBlogCompetition("조건", "조건 확인", "조건")).status, "unavailable");
    const noQueryCalls = calls;
    assert.equal((await fetchBlogCompetition(" ", "제목", null)).status, "unavailable");
    assert.equal(calls, noQueryCalls);
    const html = titles.slice(0, 4).map((title) => `<a class="title_link">${title}</a>`).join("");
    assert.deepEqual(extractBlogSearchTitles(html), titles.slice(0, 4));
    respond = () => new Response(html);
    assert.equal((await fetchBlogCompetition("조건", "조건 확인", "조건")).status, "assessed");

    const trendEvidence = evidence.get("ISA한도")!;
    const items = searchAdTrendItems([...evidence.values(), refreshed]);
    assert.deepEqual(items.map((item) => item.text), ["ISA한도", "legacy"]);
    assert.match(items[0].meta!, /광고 경쟁 낮음/);
    assert.equal(searchAdTrendItems([{ ...trendEvidence, status: "bounded", monthlyTotal: null }]).length, 0);
    const withAd = (adCompetition: KeywordVolumeEvidence["adCompetition"]) => ({ ...trendEvidence, adCompetition });
    assert.notEqual(searchAdTrendItems([withAd("높음")])[0].meta, searchAdTrendItems([withAd("낮음")])[0].meta);
    const top = googleRelatedItems("seed", { default: { rankedList: [{ rankedKeyword: [{ query: "top" }] }] } });
    assert.match(top[0].meta!, /인기 연관어/);
    assert.doesNotMatch(top[0].meta!, /급상승/);
    const rising = googleRelatedItems("seed", { default: { rankedList: [
      { rankedKeyword: [{ query: "top" }] }, { rankedKeyword: [{ query: "rising" }] },
    ] } });
    assert.equal(rising[0].text, "rising");
    assert.match(rising[0].meta!, /급상승/);
    assert.deepEqual(googleRelatedItems("seed", { default: { rankedList: [] } }), []);
    assert.throws(() => googleRelatedItems("seed", {}));
    assert.throws(() => googleRelatedItems("seed", { default: { rankedList: [{ rankedKeyword: [42] }] } }));
  } finally {
    globalThis.fetch = originalFetch;
    envKeys.forEach((key, index) => {
      if (originalEnv[index] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[index];
    });
    conn.close();
  }
}
