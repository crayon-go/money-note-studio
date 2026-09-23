import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { TopicSuggestion } from "../src/lib/topic-editorial";

// 메인 러너의 격리 DB에서 직렬 실행한다. 앱 서버·실제 제공자·브라우저는 사용하지 않는다.
export async function runTopicSuggestRouteTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test", "테스트 환경에서만 실행합니다.");
  const dataDir = process.env.NAVER_BLOG_DATA_DIR;
  assert.ok(dataDir && path.isAbsolute(dataDir), "러너가 임시 데이터 경로를 먼저 지정해야 합니다.");
  const tempRoot = await fs.realpath(os.tmpdir());
  const parent = await fs.realpath(path.dirname(dataDir));
  const parentRelative = path.relative(tempRoot, parent);
  assert.ok(parent === tempRoot || (parentRelative && parentRelative !== ".." && !parentRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(parentRelative)),
    "격리된 러너 디렉터리에만 테스트 데이터를 만듭니다.");
  await fs.mkdir(dataDir, { recursive: true });
  const realDataDir = await fs.realpath(dataDir);
  const relative = path.relative(await fs.realpath(os.tmpdir()), realDataDir);
  assert.ok(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
    "운영 DB 대신 임시 디렉터리의 테스트 DB만 사용합니다.");
  assert.notEqual(realDataDir, path.resolve("data"));
  const databasePath = path.join(realDataDir, "studio.db");
  const stat = await fs.lstat(databasePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  assert.ok(!stat?.isSymbolicLink(), "DB 파일을 운영 경로로 연결할 수 없습니다.");

  // DB를 여는 import와 호출은 환경·실제 경로 검사 뒤에만 허용한다.
  const { db } = await import("../src/lib/db");
  const conn = db();
  assert.equal(await fs.realpath(conn.name), databasePath, "캐시된 DB도 러너의 격리 DB여야 합니다.");
  const { SQL_NOW } = await import("../src/lib/kst");
  const { anthropic, SUGGEST_CATEGORIES, categoryTheme } = await import("../src/lib/anthropic");
  const { parseRecommendationContext } = await import("../src/lib/topic-editorial");
  const { financeCalendarSeeds } = await import("../src/lib/finance-calendar");
  const { setSetting } = await import("../src/lib/settings-store");

  const category = "부동산::청약·분양";
  assert.ok(SUGGEST_CATEGORIES.includes(category));
  const title = "청약 준비에서 먼저 확인할 자격의 기준";
  const suggestions: TopicSuggestion[] = [
    { title, keyword: "청약통장", category, difficulty: 1, brief: {
      kind: "search", reader: "청약통장 해지를 고민하는 가입자",
      question: "청약통장을 해지하면 납입 이력은 어떻게 되는가?",
      answerScope: ["해지 후 납입 이력 처리", "재가입 시 인정 범위"], exclude: ["주택 가격 전망"],
      evidenceNeeded: ["청약홈의 통장 해지 및 재가입 납입 인정 안내"],
    } },
    { title, keyword: "신생아특별공급", category, difficulty: 2, brief: {
      kind: "search", reader: "출산 후 공공분양을 검토하는 무주택 가구",
      question: "신생아특별공급의 출산 요건과 소득 심사는 어떻게 구분되는가?",
      answerScope: ["모집공고일 기준 출생 자녀 요건", "가구 소득과 자산 심사 기준"], exclude: ["통장 해지 절차"],
      evidenceNeeded: ["국토교통부 공공주택 특별법 시행규칙 신생아 공급 자격"],
    } },
  ];
  const compoundDocument = { ...suggestions[1], title: "여러 문서를 한 항목에 묶은 후보", keyword: "신생아공급자격",
    brief: { ...suggestions[1].brief,
      question: "신생아공급자격은 어떤 문서에서 확인하는가?",
      evidenceNeeded: ["국토교통부 공공주택 특별법 시행규칙과 해당 모집공고의 신생아 공급 자격"],
    } };
  const xml = (item: TopicSuggestion, brief: unknown = item.brief) =>
    `<topic><title>${item.title}</title><keyword>${item.keyword}</keyword><category>${item.category}</category><difficulty>${item.difficulty}</difficulty><brief>${JSON.stringify(brief)}</brief></topic>`;
  const malformedTitle = "답변 범위가 빠진 청약 계획";
  const missingScope = { ...suggestions[0].brief } as Partial<TopicSuggestion["brief"]>;
  delete missingScope.answerScope;
  const wrongCategory = { ...suggestions[1], title: "요청하지 않은 카테고리의 후보", category: "경제이슈::정책·제도" };
  const responseXml = [
    xml(suggestions[0]), xml({ ...suggestions[0], title: malformedTitle }, missingScope),
    xml(suggestions[1]), xml(compoundDocument), xml(wrongCategory),
  ].join("\n");
  const titlesByQuery = new Map(suggestions.map((item) => [item.keyword,
    ["자격 심사", "공식 공고 읽기", "서류 준비", "적용 시점"].map((suffix) => `${item.keyword} ${suffix}`),
  ]));
  const calendarSeeds = financeCalendarSeeds(category, new Date().getMonth() + 1);
  const allowedSeeds = new Set([
    ...categoryTheme(category)!.themes.flatMap((group) => group.exemplars), ...calendarSeeds,
    ...suggestions.map((item) => item.keyword),
  ]);
  const envOverrides = {
    AWS_BEARER_TOKEN_BEDROCK: "offline-test-only-not-a-credential",
    BEDROCK_REGION: "us-east-1", AWS_REGION: "us-east-1",
    ANTHROPIC_BEDROCK_BASE_URL: "https://bedrock.invalid",
    NAVER_SEARCHAD_ACCESS_LICENSE: undefined,
    NAVER_SEARCHAD_SECRET_KEY: undefined,
    NAVER_SEARCHAD_CUSTOMER_ID: undefined,
  };
  const previousEnv = new Map(Object.keys(envOverrides).map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  let restoreClient = () => {};
  let unexpectedNetwork = 0;
  let streamCalls = 0;
  let finalMessageCalls = 0;
  let searchQueries: string[] = [];
  let autocompleteQueries: string[] = [];
  const snapshot = () => ["topics", "drafts", "publish_schedules", "topic_blueprints", "content_entities",
    "trend_cache", "keyword_volume_cache", "settings"].map((table) => conn.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  conn.exec("SAVEPOINT topic_suggest_route_tests");
  try {
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // 생성자는 전송하지 않는다. 임시 fetch를 SDK 싱글턴에 남기지 않도록 교체 전에 생성한다.
    const client = anthropic();
    const streamDescriptor = Object.getOwnPropertyDescriptor(client.messages, "stream");
    const postDescriptor = Object.getOwnPropertyDescriptor(client, "post");
    restoreClient = () => {
      if (streamDescriptor) Object.defineProperty(client.messages, "stream", streamDescriptor);
      else Reflect.deleteProperty(client.messages, "stream");
      if (postDescriptor) Object.defineProperty(client, "post", postDescriptor);
      else Reflect.deleteProperty(client, "post");
    };
    // 실수로 SDK의 create 등을 호출해도 원래 전송 경로에는 도달하지 못한다.
    client.post = () => {
      unexpectedNetwork++;
      throw new Error("오프라인 테스트에서 SDK 전송은 금지됩니다.");
    };
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method === "GET" && url.origin === "https://ac.search.naver.com" && url.pathname === "/nx/ac" &&
          allowedSeeds.has(url.searchParams.get("q") ?? "")) {
        autocompleteQueries.push(url.searchParams.get("q")!);
        return Response.json({ items: [[]] });
      }
      const query = url.searchParams.get("query") ?? "";
      if (method === "GET" && url.origin === "https://search.naver.com" && url.pathname === "/search.naver" &&
          url.searchParams.get("where") === "blog" && titlesByQuery.has(query)) {
        searchQueries.push(query);
        return new Response(titlesByQuery.get(query)!.map((text) => `<a class="title_link">${text}</a>`).join("\n"),
          { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      // 제공자가 예외를 삼켜도 요청 뒤 카운터 검사로 실패한다. URL·인증 값은 출력하지 않는다.
      unexpectedNetwork++;
      throw new Error("허용하지 않은 오프라인 테스트 네트워크 요청");
    };
    const fakeStream = ((params: Parameters<typeof client.messages.stream>[0]) => {
      streamCalls++;
      assert.equal(params.messages.length, 1);
      assert.equal(params.messages[0].role, "user");
      assert.equal(typeof params.messages[0].content, "string");
      assert.ok((params.messages[0].content as string).includes(`## 카테고리: ${category}`));
      return { finalMessage: async () => {
        finalMessageCalls++;
        return { content: [{ type: "text", text: responseXml }] };
      } };
    }) as typeof client.messages.stream;
    Object.defineProperty(client.messages, "stream", { configurable: true, writable: true, value: fakeStream });

    conn.exec("DELETE FROM topics; DELETE FROM keyword_volume_cache");
    setSetting("trend_cache_ttl_min", "60");
    const bundle = JSON.stringify({ fetchedAt: new Date().toISOString(), items: [], errors: [] });
    conn.prepare(`INSERT INTO trend_cache (cache_key, payload, fetched_at) VALUES (?, ?, ${SQL_NOW})
      ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = ${SQL_NOW}`)
      .run("trends:bundle:finance:v2", bundle);
    const { POST } = await import("../src/app/api/topics/suggest/route");
    const request = async (totalLimit: number, expectedSearches: string[]) => {
      searchQueries = [];
      autocompleteQueries = [];
      const previousStreams = streamCalls;
      const previousMessages = finalMessageCalls;
      const response = await POST(new Request("http://localhost/api/topics/suggest", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ category, count: 2, totalLimit }),
      }));
      assert.equal(unexpectedNetwork, 0, "예외를 삼킨 외부 요청도 없어야 합니다.");
      assert.equal(response.status, 200, "실제 추천 POST가 저장까지 성공해야 합니다.");
      assert.equal(streamCalls - previousStreams, 1, "LLM 재시도 없이 한 번만 호출합니다.");
      assert.equal(finalMessageCalls - previousMessages, 1);
      assert.deepEqual(searchQueries.sort(), [...expectedSearches].sort(), "후보별 검색을 한 번씩만 수행합니다.");
      assert.ok(autocompleteQueries.length >= 6, "탐험 시드도 실제 수집 경로를 실행합니다.");
      assert.equal(new Set(autocompleteQueries).size, autocompleteQueries.length, "자동완성을 재시도하지 않습니다.");
      assert.ok(calendarSeeds.every((seed) => autocompleteQueries.includes(seed)));
      assert.deepEqual(conn.prepare("SELECT payload FROM trend_cache WHERE cache_key = ?").get("trends:bundle:finance:v2"),
        { payload: bundle }, "트렌드는 캐시만 사용하고 갱신하지 않습니다.");
      const result = await response.json() as {
        added: number; ids: number[]; warnings: string[];
        dedupeRejected: { title: string; against: string; reason: string }[]; skipped?: string;
      };
      assert.ok(result.warnings.some((warning) => /읽을 수 없는 후보 1개/.test(warning)));
      assert.ok(result.dedupeRejected.some((item) => item.title === malformedTitle && /브리프 필드 누락/.test(item.reason)),
        "답변 범위는 필수이며 누락 후보만 거절합니다.");
      assert.ok(result.dedupeRejected.some((item) => item.title === compoundDocument.title && item.against === "(확인 자료)" &&
        /여러 문서|이름 없는/.test(item.reason)), "여러 문서나 이름 없는 문서를 묶은 신규 후보를 저장 전에 거절합니다.");
      assert.ok(result.dedupeRejected.some((item) => item.title === wrongCategory.title && item.against === "(카테고리)"));
      assert.doesNotMatch(JSON.stringify(result), /기회\s*50/);
      return result;
    };
    const rows = () => conn.prepare("SELECT * FROM topics ORDER BY id").all() as {
      id: number; title: string; keyword: string; category: string; status: string;
      recommendation_context: string; competition_score: number | null; suggestion_reason: string;
    }[];
    const assertStored = (ids: number[]) => {
      const stored = rows();
      assert.deepEqual(stored.map((row) => row.id).sort(), [...ids].sort());
      for (const row of stored) {
        const expected = suggestions.find((item) => item.keyword === row.keyword);
        assert.ok(expected, "불완전하거나 요청 범위 밖인 후보를 부분 저장하지 않습니다.");
        assert.equal(row.title, title);
        assert.equal(row.category, category);
        assert.equal(row.status, "queued");
        const context = parseRecommendationContext(row.recommendation_context);
        assert.ok(context, "추천 맥락이 NULL인 부분 저장도 금지합니다.");
        const oldContext = { ...context, brief: { ...context.brief,
          evidenceNeeded: ["국토교통부 공공주택 특별법 시행규칙과 해당 모집공고의 신생아 공급 자격"] } };
        assert.deepEqual(parseRecommendationContext(JSON.stringify(oldContext)), oldContext,
          "새 추천 정적 검사는 이미 저장된 복합 문서 브리프의 파싱을 막지 않습니다.");
        assert.deepEqual(context.topic, { title, keyword: expected.keyword, category });
        assert.deepEqual(context.brief, expected.brief);
        assert.equal(context.volume.query, expected.keyword);
        assert.equal(context.volume.status, "unavailable");
        assert.equal(context.volume.reason, "not_configured");
        assert.equal(context.volume.monthlyTotal, null, "검색량 미확인은 0회가 아닙니다.");
        assert.equal(context.volume.pc, null);
        assert.equal(context.volume.mobile, null);
        assert.equal(context.blogTitles.query, expected.keyword, "동일 제목이어도 후보별 검색 근거를 보존합니다.");
        assert.deepEqual(context.blogTitles.titles, titlesByQuery.get(expected.keyword));
        assert.equal(context.blogTitles.status, "assessed");
        assert.equal(context.blogTitles.sampleCount, 4);
        assert.equal(row.competition_score, context.blogTitles.opportunityScore);
        assert.notEqual(row.competition_score, 50);
        assert.doesNotMatch(JSON.stringify(row), /기회\s*50/);
      }
    };

    conn.exec("SAVEPOINT topic_suggest_route_fixture");
    const first = await request(2, suggestions.map((item) => item.keyword));
    assert.equal(first.added, 2);
    assert.equal(first.ids.length, 2);
    assert.equal(first.dedupeRejected.length, 3);
    assert.ok(first.warnings.some((warning) => /후보 2개.*검색량이 미확인/.test(warning)));
    assertStored(first.ids);
    const firstRows = rows();
    const duplicate = await request(2, []);
    assert.equal(duplicate.added, 0);
    assert.deepEqual(duplicate.ids, []);
    assert.equal(duplicate.dedupeRejected.filter((item) => /질문·답변 범위 중복/.test(item.reason)).length, 2);
    assert.match(duplicate.skipped ?? "", /자동 재시도하지 않습니다/);
    assert.deepEqual(rows(), firstRows);

    // 앞 요청의 주제·Blueprint를 지워서가 아니라 롤백해서 동일한 빈 fixture에서 상한을 검증한다.
    conn.exec("ROLLBACK TO topic_suggest_route_fixture; RELEASE topic_suggest_route_fixture");
    const limited = await request(1, suggestions.map((item) => item.keyword));
    assert.equal(limited.added, 1);
    assert.equal(limited.ids.length, 1);
    assert.equal(rows().length, 1, "탐색 후보가 둘이어도 실제 저장은 전체 상한을 넘지 않습니다.");
    assertStored(limited.ids);
    assert.equal(streamCalls, 3);
    assert.equal(finalMessageCalls, 3);
  } finally {
    try {
      restoreClient();
    } finally {
      globalThis.fetch = originalFetch;
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      conn.exec("ROLLBACK TO topic_suggest_route_tests; RELEASE topic_suggest_route_tests");
    }
  }
  assert.ok(isDeepStrictEqual(snapshot(), before), "러너의 주제·캐시·설정과 연관 행을 모두 복원합니다.");
}
