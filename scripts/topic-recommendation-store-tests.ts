import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { migrateDatabase } from "../src/lib/migrations";
import { SQL_NOW } from "../src/lib/kst";
import { findNearDuplicate, type DedupeCandidate } from "../src/lib/topic-dedupe";
import { parseRecommendationContext, parseTopicSuggestions, type EditorialBrief, type RecommendationContext, type TopicSuggestion } from "../src/lib/topic-editorial";
import { isKeywordVolumeEvidence } from "../src/lib/recommendation-signals";
import { insertTopicRecommendation } from "../src/lib/topic-recommendation-store";
import { inferTopicCluster, limitTopicPortfolio, scoreTopicSuggestion } from "../src/lib/topic-strategy";

export async function runTopicRecommendationStoreTests(): Promise<void> {
  // PATCH·목록 조회만 러너 DB를 쓴다. 환경 검사는 DB 모듈을 불러오기 전에 끝낸다.
  assert.equal(process.env.NODE_ENV, "test", "테스트 환경에서만 실행합니다.");
  const dataDir = process.env.NAVER_BLOG_DATA_DIR;
  assert.ok(dataDir && path.isAbsolute(dataDir), "러너가 격리 데이터 경로를 먼저 지정해야 합니다.");
  const relative = path.relative(os.tmpdir(), dataDir);
  assert.ok(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
    "운영 DB 대신 임시 디렉터리의 테스트 DB만 사용합니다.");
  assert.notEqual(path.resolve(dataDir), path.resolve("data"));

  const source = await fs.readFile(path.resolve("src/app/api/topics/suggest/route.ts"), "utf8");
  // 추천 POST는 호출하지 않는다. 실제 라우트의 선별·저장 순서와 비브라우저 경계만 검사한다.
  const fallback = source.indexOf("picked = baselinePicked;", source.indexOf("} catch {", source.indexOf("diversitySelection.selected")));
  const cap = source.indexOf("picked = limitTopicPortfolio(picked, totalLimit, weeklyCounts)");
  const transaction = source.indexOf("const tx = conn.transaction(");
  const insert = source.indexOf("insertTopicRecommendation(conn,");
  assert.ok(fallback > 0 && cap > fallback && transaction > cap && insert > transaction,
    "다양성 폴백 뒤 전체 상한을 적용하고 같은 트랜잭션에서 저장해야 합니다.");
  assert.match(source.slice(cap, transaction), /const enriched = picked\.map/);
  assert.match(source.slice(transaction, insert), /of enriched\.entries\(\)/);
  assert.match(source.slice(insert), /\btx\(\);/);
  assert.doesNotMatch(source, /backfillPostUrls|(?:from\s*|import\s*\()["'][^"']*(?:playwright|naver-browser|naver-worker|publish-job|neighbor-job|backfill-post-urls)/);
  assert.match(source, /volume\?\.status === "measured" && volume\.monthlyTotal !== null && volume\.monthlyTotal < 10/);
  assert.doesNotMatch(source, /(?:monthlyTotal|opportunityScore|competition_score)\s*(?:\?\?|\|\|)\s*\d/);

  const brief: EditorialBrief = {
    kind: "search", reader: "청약통장 가입을 검토하는 독자", question: "청약통장 가입 자격은 무엇인가?",
    answerScope: ["가입 연령 제한", "가입 가능한 소득 요건"], exclude: ["주택 가격 전망"],
    evidenceNeeded: ["공식 청약통장 가입 안내의 대상과 적용 시점"],
  };
  const suggestion: TopicSuggestion = {
    title: "청약통장 가입 자격 확인", keyword: "청약통장", category: "부동산::청약·분양", difficulty: 1, brief,
  };
  const contextFor = (item: TopicSuggestion): RecommendationContext => ({
    version: 1, createdAt: "2026-09-19T03:00:00.000Z",
    topic: { title: item.title, keyword: item.keyword, category: item.category }, brief: item.brief,
    volume: {
      status: "unavailable", query: item.keyword, matchedKeyword: null, pc: null, mobile: null,
      monthlyTotal: null, adCompetition: null, fetchedAt: null, reason: "not_configured",
    },
    blogTitles: {
      status: "unavailable", query: item.keyword, titles: [], sampleCount: 0, opportunityScore: null,
      summary: "제목 표본 미확인", fetchedAt: null,
    },
    sources: [{ source: "fixture", text: item.keyword, detail: "검증된 사실이 아닌 테스트 계획" }],
  });
  const scoreInput = { ...suggestion, trends: [], longtails: [], existing: [] };
  const strategyResult = scoreTopicSuggestion(scoreInput);
  const context = contextFor(suggestion);
  const input = { suggestion, category: suggestion.category, strategyResult, context };
  const raw = JSON.stringify(context);
  const xml = (item: TopicSuggestion) => `<topic><title>${item.title}</title><keyword>${item.keyword}</keyword><category>${item.category}</category><difficulty>${item.difficulty}</difficulty><brief>${JSON.stringify(item.brief)}</brief></topic>`;
  const distinct: TopicSuggestion = {
    ...suggestion, title: "청약통장 해지 전 납입 이력", brief: {
      ...brief, question: "청약통장 해지 절차는 무엇인가?", answerScope: ["해지 서류", "해지 후 납입 이력 처리"],
    },
  };
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    assert.deepEqual(conn.prepare("SELECT version, name FROM schema_migrations WHERE version = 9").get(),
      { version: 9, name: "recommendation-context" });
    const parsed = parseTopicSuggestions([
      xml(suggestion), xml({ ...suggestion, title: "다른 제목으로 반복한 질문" }), xml(distinct),
      xml({ ...suggestion, brief: { ...brief, answerScope: [] } }),
    ].join("\n"));
    assert.equal(parsed.suggestions.length, 3);
    assert.equal(parsed.rejected.length, 1);
    const pool: DedupeCandidate[] = [];
    const filtered = parsed.suggestions.filter((item) => {
      if (findNearDuplicate(item, pool)) return false;
      pool.push(item);
      return true;
    });
    assert.deepEqual(filtered, [suggestion, distinct], "같은 질문만 제거하고 같은 키워드의 다른 답변은 남깁니다.");
    const picked = limitTopicPortfolio(filtered, 1);
    assert.deepEqual(picked, [suggestion]);
    const ids = conn.transaction(() => picked.map((item, sort) => insertTopicRecommendation(conn, {
      suggestion: item, category: item.category, strategyResult, context: contextFor(item),
    }, sort + 7)))();
    assert.equal(ids.length, 1);
    const saved = conn.prepare("SELECT * FROM topics WHERE id = ?").get(ids[0]) as {
      recommendation_context: string; competition_score: number | null; sort_order: number; status: string;
    };
    assert.deepEqual(parseRecommendationContext(saved.recommendation_context), context);
    assert.deepEqual(parseRecommendationContext(saved.recommendation_context)?.brief, brief);
    assert.equal(saved.competition_score, null, "미확인 경쟁을 기본 점수로 저장하지 않습니다.");
    assert.equal(saved.sort_order, 7);
    assert.equal(saved.status, "queued");
    assert.equal((conn.prepare("SELECT COUNT(*) AS n FROM topics").get() as { n: number }).n, 1);

    const before = conn.prepare("SELECT * FROM topics ORDER BY id").all();
    // 두 번째 INSERT에서 실패한다. 첫 행의 질문 JSON까지 실제 저장된 뒤 전량 롤백되는지 본다.
    conn.exec(`CREATE TEMP TRIGGER fail_recommendation_batch BEFORE INSERT ON topics
      WHEN NEW.sort_order = 901 BEGIN SELECT RAISE(ABORT, 'injected recommendation failure'); END`);
    try {
      assert.throws(() => conn.transaction(() => {
        const firstId = insertTopicRecommendation(conn, input, 900);
        assert.deepEqual(conn.prepare("SELECT recommendation_context FROM topics WHERE id = ?").get(firstId),
          { recommendation_context: raw });
        insertTopicRecommendation(conn, { ...input, suggestion: distinct, context: contextFor(distinct) }, 901);
      })(), /injected recommendation failure/);
      assert.deepEqual(conn.prepare("SELECT * FROM topics ORDER BY id").all(), before);
    } finally {
      conn.exec("DROP TRIGGER fail_recommendation_batch");
    }

    const invalidInputs: unknown[] = [
      { ...input, context: {} }, { ...input, context: null },
      { ...input, context: { ...context, version: 2 } },
      { ...input, context: { ...context, brief: { ...brief, answerScope: [] } } },
      { ...input, suggestion: { ...suggestion, brief: { ...brief, evidenceNeeded: [] } } },
      { ...input, context: { ...context, brief: { ...brief, reader: "다른 독자" } } },
      { ...input, context: { ...context, volume: { ...context.volume, query: "ISA" } } },
      { ...input, context: { ...context, blogTitles: { ...context.blogTitles, query: "ISA" } } },
      { ...input, context: { ...context, volume: { ...context.volume, monthlyTotal: 0 } } },
      { ...input, context: { ...context, blogTitles: { ...context.blogTitles, opportunityScore: 50 } } },
      { ...input, category: "경제이슈::정책·제도" },
    ];
    for (const field of ["title", "keyword", "category"] as const) {
      invalidInputs.push({ ...input, suggestion: { ...suggestion, [field]: "불일치" } });
      invalidInputs.push({ ...input, context: { ...context, topic: { ...context.topic, [field]: "불일치" } } });
    }
    for (const invalid of invalidInputs) {
      assert.throws(() => insertTopicRecommendation(conn, invalid as typeof input, 99));
      assert.deepEqual(conn.prepare("SELECT * FROM topics ORDER BY id").all(), before,
        "유효하지 않은 계획은 부분 저장도 허용하지 않습니다.");
    }

    // 비공개 함수의 SQL을 그대로 추출해 메모리 fixture에 실행한다. 라우트를 실행한 검사는 아니다.
    const collector = source.slice(source.indexOf("function collectExistingTopics("), source.indexOf("const SUGGESTION_SYSTEM"));
    const query = /\.prepare\(\s*`([\s\S]*?)`\s*\)/.exec(collector)?.[1];
    assert.ok(query, "기존 주제 수집 SQL을 찾을 수 없습니다.");
    const fixtureQuery = query.replace(/\$\{SQL_NOW\}/g, SQL_NOW);
    assert.doesNotMatch(fixtureQuery, /\$\{/);
    const expected = new Map<number, number>();
    const excluded: number[] = [];
    for (const [status, scheduleStatus, at, included, published] of [
      ["archived", "submitted", "2000-01-01 12:00:00", true, 1],
      ["archived", "submitted", "2999-01-01 12:00:00", true, 0],
      ["archived", "submitted_unverified", "2000-01-01 12:00:00", true, 0],
      ["archived", "pending", "2000-01-01 12:00:00", false, 0],
      ["archived", "failed", "2000-01-01 12:00:00", false, 0],
      ["archived", null, null, false, 0],
      ["published", null, null, true, 1],
      ["queued", null, null, true, 0],
    ] as const) {
      const id = insertTopicRecommendation(conn, input, 100);
      conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(status, id);
      if (scheduleStatus) {
        const draft = conn.prepare(`INSERT INTO drafts (topic_id, title, updated_at) VALUES (?, ?, ${SQL_NOW})`).run(id, suggestion.title);
        conn.prepare(`INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status, created_at)
          VALUES (?, ?, 'morning', ?, ${SQL_NOW})`).run(draft.lastInsertRowid, at, scheduleStatus);
        // 최신 초안에 등록이 없어도 이전 초안의 실제 등록 기록을 놓치면 안 된다.
        conn.prepare(`INSERT INTO drafts (topic_id, title, updated_at) VALUES (?, ?, ${SQL_NOW})`).run(id, "새 초안");
      }
      if (included) expected.set(id, published);
      else excluded.push(id);
    }
    const rows = conn.prepare(fixtureQuery).all() as {
      id: number; title: string; keyword: string; recommendation_context: string | null; published: number;
    }[];
    for (const [id, published] of expected) {
      const row = rows.find((item) => item.id === id);
      assert.ok(row, "보관한 등록 글도 중복 비교 대상에 남아야 합니다.");
      assert.equal(row.published, published);
      assert.match(findNearDuplicate(suggestion, [{ ...row, published: Boolean(row.published),
        brief: parseRecommendationContext(row.recommendation_context)?.brief }])?.reason ?? "", /질문·답변 범위 중복/);
    }
    assert.ok(excluded.every((id) => !rows.some((row) => row.id === id)));
  } finally {
    conn.close();
  }

  assert.ok(isKeywordVolumeEvidence(context.volume));
  assert.equal(context.volume.monthlyTotal, null);
  const measured = { ...context.volume, status: "measured", matchedKeyword: suggestion.keyword,
    pc: { kind: "exact", value: 0 }, mobile: { kind: "exact", value: 0 }, monthlyTotal: 0 };
  assert.ok(isKeywordVolumeEvidence(measured), "측정된 0회는 미확인과 구별합니다.");
  for (const status of ["unavailable", "insufficient"] as const) {
    assert.equal(scoreTopicSuggestion({ ...scoreInput, competition: { status, opportunityScore: null, summary: "미확인" } }).score,
      strategyResult.score);
  }
  assert.equal(scoreTopicSuggestion({ ...scoreInput, competition: { opportunityScore: 90, summary: "옛 점수" } }).score,
    strategyResult.score, "평가 상태 없는 옛 점수도 확인된 표본으로 취급하지 않습니다.");
  assert.ok(scoreTopicSuggestion({ ...scoreInput, competition: { status: "assessed", opportunityScore: 90, summary: "표본 평가" } }).score > strategyResult.score);
  assert.ok(scoreTopicSuggestion({ ...scoreInput, competition: { status: "assessed", opportunityScore: 10, summary: "표본 평가" } }).score < strategyResult.score);
  for (const signal of [
    { source: "searchad", text: suggestion.keyword, meta: "월간 집계 100000회" },
    { source: "datalab-trend", text: suggestion.keyword, meta: "검색 추이 급하락" },
  ]) {
    const scored = scoreTopicSuggestion({ ...scoreInput, trends: [signal] });
    assert.equal(scored.score, strategyResult.score, "발견 출처나 하락 추이를 상승 가점으로 바꾸지 않습니다.");
    assert.notEqual(scored.strategy, "trend");
    assert.equal(scored.source, signal.source);
  }
  assert.ok(scoreTopicSuggestion({ ...scoreInput, trends: [{ source: "datalab-trend", text: suggestion.keyword, meta: "급상승 +30%" }] }).score > strategyResult.score);
  assert.equal(inferTopicCluster("기준금리 결정", "기준금리 조건"), "기준금리");
  assert.equal(inferTopicCluster("인적공제 요건", "인적공제 조건"), "인적공제");

  const { db } = await import("../src/lib/db");
  const shared = db();
  assert.equal(path.resolve(shared.name), path.join(path.resolve(dataDir), "studio.db"), "캐시된 DB도 격리 경로와 같아야 합니다.");
  const { PATCH } = await import("../src/app/api/topics/[id]/route");
  const { listTopics } = await import("../src/lib/topics-query");
  const { loadDraftEditorialBrief } = await import("../src/lib/draft-generation");
  const beforeShared = shared.prepare("SELECT * FROM topics ORDER BY id").all();
  shared.exec("SAVEPOINT topic_recommendation_store_tests");
  try {
    const read = (id: number) => shared.prepare("SELECT title, keyword, category, recommendation_context FROM topics WHERE id = ?").get(id) as {
      title: string; keyword: string | null; category: string; recommendation_context: string | null;
    };
    for (const patch of [
      { status: "archived" }, { sort_order: 31 },
      { title: suggestion.title }, { keyword: suggestion.keyword }, { category: suggestion.category },
      { title: "청약통장 새 제목" }, { keyword: "청약통장 해지" }, { category: "경제이슈::정책·제도" },
    ]) {
      const id = insertTopicRecommendation(shared, input, 10);
      const response = await PATCH(new Request(`http://localhost/api/topics/${id}`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
      }), { params: Promise.resolve({ id: String(id) }) });
      assert.equal(response.status, 200);
      const changed = Object.entries(patch).some(([key, value]) =>
        ["title", "keyword", "category"].includes(key) && value !== suggestion[key as keyof TopicSuggestion]);
      const row = read(id);
      assert.equal(row.recommendation_context, changed ? null : raw);
      assert.deepEqual(loadDraftEditorialBrief(row), changed ? null : brief);
      const listed = listTopics().find((item) => item.id === id);
      assert.ok(listed);
      assert.equal(listed.recommendation_context, row.recommendation_context);
      assert.equal(listed.competition_score, null);
      for (const [key, value] of Object.entries(patch)) assert.equal(listed[key as keyof typeof listed], value);
    }
    const legacy = Number(shared.prepare(`INSERT INTO topics (title, keyword, category, created_at)
      VALUES (?, ?, ?, ${SQL_NOW})`).run(suggestion.title, suggestion.keyword, suggestion.category).lastInsertRowid);
    assert.equal(read(legacy).recommendation_context, null);
    assert.equal(parseRecommendationContext(read(legacy).recommendation_context), null);
    assert.equal(loadDraftEditorialBrief(read(legacy)), null, "옛 주제에 편집 계획을 지어내지 않습니다.");
    assert.equal(listTopics().find((item) => item.id === legacy)?.recommendation_context, null);

    const corrupt = insertTopicRecommendation(shared, input, 12);
    for (const invalid of ["{}", JSON.stringify({ ...context, brief: { ...brief, evidenceNeeded: [] } }),
      JSON.stringify({ ...context, volume: { ...context.volume, monthlyTotal: 0 } })]) {
      shared.prepare("UPDATE topics SET recommendation_context = ? WHERE id = ?").run(invalid, corrupt);
      assert.throws(() => loadDraftEditorialBrief(read(corrupt)), /추천 맥락/);
    }
    for (const invalid of ["", "{", "null", "[]"]) {
      assert.throws(() => loadDraftEditorialBrief({ ...read(corrupt), recommendation_context: invalid }), /추천 맥락/);
    }
    for (const field of ["title", "keyword", "category"] as const) {
      shared.prepare("UPDATE topics SET title = ?, keyword = ?, category = ?, recommendation_context = ? WHERE id = ?")
        .run(suggestion.title, suggestion.keyword, suggestion.category, raw, corrupt);
      shared.prepare(`UPDATE topics SET ${field} = ? WHERE id = ?`).run(`${suggestion[field]} 변경`, corrupt);
      assert.deepEqual(parseRecommendationContext(read(corrupt).recommendation_context), context);
      assert.throws(() => loadDraftEditorialBrief(read(corrupt)), /추천 당시 주제/);
    }
  } finally {
    // listTopics의 발행 상태 동기화까지 되돌린다. 러너의 다른 fixture는 남겨 둔다.
    shared.exec("ROLLBACK TO topic_recommendation_store_tests; RELEASE topic_recommendation_store_tests");
  }
  assert.deepEqual(shared.prepare("SELECT * FROM topics ORDER BY id").all(), beforeShared);
}
