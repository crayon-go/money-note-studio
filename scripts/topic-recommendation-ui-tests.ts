import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TopicCard } from "../src/app/home/topic-card";
import type { TopicRow } from "../src/app/home/types";
import type { RecommendationContext } from "../src/lib/topic-editorial";

// 메모리 안에서 카드만 렌더한다. 앱 서버·DB·외부 조회·실제 브라우저는 시작하지 않는다.
export async function runTopicRecommendationUiTests(): Promise<void> {
  const context: RecommendationContext = {
    version: 1,
    createdAt: "2026-09-19T03:00:00.000Z",
    topic: { title: "청약통장 해지 전 확인", keyword: "청약통장", category: "부동산::청약·분양" },
    brief: {
      kind: "search", reader: "청약통장 가입자", question: "청약통장 해지 후 납입 이력은 어떻게 되는가?",
      answerScope: ["납입 이력 처리", "재가입 시 인정 범위"], exclude: ["주택 가격 예측"],
      evidenceNeeded: ["공식 청약통장 해지 안내"],
    },
    volume: {
      status: "measured", query: "청약통장", matchedKeyword: "청약통장",
      pc: { kind: "exact", value: 234 }, mobile: { kind: "exact", value: 1000 }, monthlyTotal: 1234,
      adCompetition: "높음", fetchedAt: "2026-09-19T03:00:00.000Z", reason: null,
    },
    blogTitles: {
      status: "assessed", query: "청약통장", titles: ["표본 가", "표본 나", "표본 다", "표본 라"],
      sampleCount: 4, opportunityScore: 50, summary: "추출 제목 중 키워드 일치 2개",
      fetchedAt: "2026-09-19T03:01:00.000Z",
    },
    sources: [{ source: "trend:naver-news", text: "청약통장 관련 보도", detail: "소재 후보" }],
  };
  const topic: TopicRow = {
    id: 1, ...context.topic, difficulty: 1, status: "queued", draft_id: null,
    scheduled_at: null, schedule_status: null, naver_post_url: null,
    topic_source: "trend:naver-news", topic_intent: "how_to", topic_cluster: "청약통장", topic_strategy: "longtail",
    suggestion_score: 90, suggestion_reason: "구버전 추천 사유", competition_score: 50,
    competition_summary: "기회 보통 50",
  };
  const render = (raw: string | null | undefined) => renderToStaticMarkup(createElement(TopicCard, {
    topic: { ...topic, recommendation_context: raw }, creating: null, now: 0,
    isNew: true, selected: false, publishProgress: null,
    onGenerate() {}, onCancel() {}, onRevertScheduled() {},
  }));
  const renderContext = (value: RecommendationContext) => render(JSON.stringify(value));
  const html = renderContext(context);
  for (const text of [
    context.brief.question, ...context.brief.answerScope, "월간 검색량 1,234회", "PC 234회", "모바일 1,000회",
    "광고 경쟁: 높음", "블로그 경쟁 아님", "표본 4개 제목 중복 참고", context.blogTitles.summary,
    "소재 발견 단서", "사실 확인을 마친 자료가 아닙니다", "기준 시점을 밝힐 값", "공식 청약통장 해지 안내",
    "네이버 뉴스", "청약통장 관련 보도", "조회어: 청약통장", "한국시간",
    "NEW", "초안 생성",
  ]) assert.ok(html.includes(text), `카드 표시 누락: ${text}`);
  assert.match(html, /datetime="2026-09-19T03:01:00.000Z"/i);
  assert.ok(html.indexOf(context.brief.question) < html.indexOf("<details"));
  assert.ok(html.indexOf(context.brief.answerScope[1]) < html.indexOf("<details"));
  assert.match(html, /<summary[^>]*cursor-pointer[^>]*focus-visible:[^>]*>추천 근거 상세<\/summary>/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b|기회 보통|기회 좋음|추천 90|확인 완료/);

  for (const raw of [undefined, null]) {
    const legacy = render(raw);
    assert.match(legacy, /추천 근거 미기록/);
    assert.doesNotMatch(legacy, /추천 근거 확인 불가|기회 보통|기회 좋음/);
    assert.match(legacy, /초안 생성/);
  }
  for (const raw of ["", " ", "{", "null", "{}", JSON.stringify({ ...context, version: 99 })]) {
    const corrupt = render(raw);
    assert.match(corrupt, /추천 근거 확인 불가/);
    assert.doesNotMatch(corrupt, /추천 근거 미기록|기회 보통|기회 좋음/);
    assert.match(corrupt, /초안 생성/);
  }
  assert.match(renderContext({ ...context, blogTitles: { ...context.blogTitles, query: "다른 검색어" } }), /추천 근거 확인 불가/);

  const bounded: RecommendationContext = {
    ...context, volume: {
      ...context.volume, status: "bounded", monthlyTotal: null,
      pc: { kind: "less-than", value: 10 }, mobile: { kind: "exact", value: 120 },
    },
  };
  assert.match(renderContext(bounded), /PC &lt;10회 · 모바일 120회 \(합계 미산출\)/);
  assert.doesNotMatch(renderContext(bounded), /월간 검색량 130회/);
  assert.match(renderContext({ ...bounded, volume: { ...bounded.volume, mobile: { kind: "less-than", value: 10 } } }), /PC &lt;10회 · 모바일 &lt;10회/);
  assert.match(renderContext({ ...context, volume: { ...context.volume, pc: { kind: "exact", value: 0 }, mobile: { kind: "exact", value: 0 }, monthlyTotal: 0 } }), /월간 검색량 0회/);

  for (const [status, label] of [
    ["not_returned", "일치 키워드 집계 없음"], ["unavailable", "확인 불가"], ["legacy", "과거 집계 정확도 미확인"],
  ] as const) {
    const result = renderContext({ ...context, volume: {
      ...context.volume, status, matchedKeyword: null, pc: null, mobile: null, monthlyTotal: null,
      adCompetition: null, fetchedAt: null, reason: "집계 상태 안내",
    } });
    assert.ok(result.includes(`월간 검색량: ${label}`));
    assert.match(result, /광고 경쟁: 확인 불가/);
    assert.match(result, /조회 시각 미기록/);
    assert.doesNotMatch(result, /월간 검색량 0회|기회 보통|기회 좋음/);
  }
  for (const status of ["insufficient", "unavailable"] as const) {
    const result = renderContext({ ...context, blogTitles: {
      ...context.blogTitles, status, titles: [], sampleCount: 0, opportunityScore: null,
      summary: "제목을 확인하지 못했습니다.", fetchedAt: null,
    } });
    assert.ok(result.includes(status === "insufficient" ? "제목 표본 부족 (0개): 중복 판단 보류" : "블로그 제목 표본 확인 불가"));
    assert.doesNotMatch(result, /기회 보통|기회 좋음|표본 0개 제목 중복 참고/);
  }

  const [card, home, rows] = await Promise.all([
    readFile("src/app/home/topic-card.tsx", "utf8"), readFile("src/app/home-client.tsx", "utf8"),
    readFile("src/lib/topics-query.ts", "utf8"),
  ]);
  assert.doesNotMatch(card, /topic\.competition_score|topic\.competition_summary|from ["'][^"']*(?:\/db|\/settings|naver-searchad|naver-blog-competition|topics-query)["']/);
  assert.match(rows, /recommendation_context\?: string \| null/);
  assert.match(rows, /SELECT t\.\*/);
  const suggest = home.slice(home.indexOf("async function suggestTopics("), home.indexOf("async function deleteTopic("));
  // 응답 계약은 추가 건수와 강조 ID를 구분하고 경고를 재시도 오류로 올리지 않는다.
  assert.match(suggest, /if \(ids\?\.length\) markIdsAsNew\(ids\)/);
  assert.match(suggest, /추천 주제 \$\{added\}건 추가/);
  assert.match(suggest, /warnings\.map/);
  assert.match(suggest, /dedupeRejected\.map/);
  assert.match(suggest, /added === 0 && !skipped/);
  assert.match(suggest, /이번 탐색에서 채택할 후보가 없었습니다/);
  assert.match(suggest, /polite: true/);
  assert.match(home, /role=\{notice\.polite \|\| notice\.tone === "ok" \? "status" : "alert"\}/);
  assert.equal((suggest.match(/fetch\("\/api\/topics\/suggest"/g) ?? []).length, 1);
  assert.doesNotMatch(suggest.slice(0, suggest.indexOf("} catch")), /setSuggestError\((?!null\))|setTimeout|setInterval|generateDraft/);
}
