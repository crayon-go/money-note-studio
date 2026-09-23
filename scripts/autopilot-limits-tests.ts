import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { planAutopilotProduction, fillAutopilotSelection } from "../src/lib/autopilot-plan";
import { generateQueuedDrafts, GenerationTimeoutError } from "../src/lib/autopilot";
import { limitTopicPortfolio } from "../src/lib/topic-strategy";
import { POST as suggestTopics } from "../src/app/api/topics/suggest/route";
import type { Job } from "../src/lib/job-registry";

// DB·모델·네이버를 호출하지 않는다. 실제 실행 루프에는 시작·조회·대기·로그를 모두 주입한다.
export async function runAutopilotLimitTests(): Promise<void> {
  const queued = Array.from({ length: 35 }, (_, index) => ({ id: index + 1, status: "queued" }));
  const ready = [{ id: 100, status: "review" }, { id: 101, status: "review_done" }];
  const one = planAutopilotProduction(3, [...queued, ...ready]);
  assert.equal(one.pipelineReserved, 2);
  assert.equal(one.productionNeed, 1);
  assert.deepEqual(one.selectedIds, [1]);
  assert.equal(one.suggestNeed, 0);
  assert.equal(one.deferred, 34);
  const full = planAutopilotProduction(0, queued);
  assert.deepEqual(full.selectedIds, []);
  assert.equal(full.productionNeed, 0);
  assert.equal(full.suggestNeed, 0);
  assert.equal(full.deferred, 35);
  assert.equal(planAutopilotProduction(1, [...queued, ...ready]).productionNeed, 0);

  const partial = planAutopilotProduction(3, [
    ...queued,
    { id: 100, status: "drafting" },
    { id: 101, status: "thumbnailing" },
    { id: 102, status: "scheduled" },
    { id: 103, status: "published" },
    { id: 104, status: "archived" },
  ]);
  assert.equal(partial.pipelineReserved, 2);
  assert.deepEqual(partial.selectedIds, [1]);
  assert.equal(planAutopilotProduction(3, [{ id: 100, status: "scheduled" }]).suggestNeed, 3);

  const shortage = planAutopilotProduction(3, [queued[0]]);
  assert.equal(shortage.suggestNeed, 2);
  assert.deepEqual(fillAutopilotSelection(shortage, [1, 40, 40, 41, 42]), [1, 40, 41]);
  assert.deepEqual(fillAutopilotSelection(shortage, []), [1]);
  assert.deepEqual(fillAutopilotSelection(shortage, [40]), [1, 40]);
  assert.deepEqual(fillAutopilotSelection(full, [40]), []);
  assert.deepEqual(fillAutopilotSelection(one, [40]), [1]);

  const grouped = [
    { id: 1, category: "a" }, { id: 2, category: "a" }, { id: 3, category: "a" },
    { id: 4, category: "b" }, { id: 5, category: "b" },
    { id: 6, category: "c" },
  ];
  assert.deepEqual(limitTopicPortfolio(grouped), grouped);
  assert.deepEqual(limitTopicPortfolio(grouped, 0), []);
  assert.deepEqual(limitTopicPortfolio(grouped, 1, { a: 2, b: 0, c: 1 }).map((item) => item.id), [4]);
  assert.deepEqual(limitTopicPortfolio(grouped, 3).map((item) => item.id), [1, 4, 6]);
  assert.deepEqual(limitTopicPortfolio(grouped, 5).map((item) => item.id), [1, 4, 6, 2, 5]);
  assert.equal(limitTopicPortfolio(grouped, 20).length, grouped.length);
  assert.deepEqual(limitTopicPortfolio([], 1), []);
  const recent: Record<string, number> = {};
  const categories = [];
  for (let run = 0; run < 3; run++) {
    const [accepted] = limitTopicPortfolio(grouped, 1, recent);
    categories.push(accepted.category);
    recent[accepted.category] = (recent[accepted.category] ?? 0) + 1;
  }
  assert.deepEqual(categories, ["a", "b", "c"]);
  assert.deepEqual(limitTopicPortfolio([...grouped].reverse(), 1, { a: 2, b: 0, c: 1 }), [grouped[4]]);
  for (const limit of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => limitTopicPortfolio(grouped, limit));
  }

  // 거절과 0건 응답은 컨텍스트 수집 전에 끝나므로 DB와 외부 API가 필요 없다.
  for (const totalLimit of [-1, 1.5, null, "1", true, Number.MAX_SAFE_INTEGER + 1]) {
    const response = await suggestTopics(new Request("http://localhost/api/topics/suggest", {
      method: "POST",
      body: JSON.stringify({ totalLimit }),
    }));
    assert.equal(response.status, 400);
  }
  const zero = await suggestTopics(new Request("http://localhost/api/topics/suggest", {
    method: "POST",
    body: JSON.stringify({ totalLimit: 0 }),
  }));
  assert.equal(zero.status, 200);
  assert.deepEqual(await zero.json(), { added: 0, ids: [] });

  const job: Job = {
    key: "autopilot-limit-test", kind: "draft", status: "done", startedAt: 0,
    emitter: new EventEmitter(), meta: {},
  };
  const draftStarts: number[] = [];
  const imageStarts: number[] = [];
  const errors: unknown[] = [];
  const stubs: NonNullable<Parameters<typeof generateQueuedDrafts>[1]> = {
    loadQueued: (id) => ({ id }),
    loadDraft: (id) => ({ id: id + 1000 }),
    startDraftGeneration: (id) => {
      draftStarts.push(id);
      return { ok: true, job, created: true };
    },
    startImageGeneration: (id) => {
      imageStarts.push(id);
      return { ok: true, job, created: true };
    },
    wait: async () => {},
    reportFailure: (_stage, error) => { errors.push(error); },
    generationTimeout: () => 6 * 60_000,
    recover: async (draftId) => ({ status: "held", draftId, topicId: 0, reasons: ["테스트 복구 미실행"],
      wasRepaired: false, recovered: false, imagesReady: false }),
  };
  assert.equal(await generateQueuedDrafts(one.selectedIds, stubs), 0);
  assert.deepEqual(draftStarts, [1]);
  assert.deepEqual(imageStarts, [1001]);
  draftStarts.length = imageStarts.length = 0;
  assert.equal(await generateQueuedDrafts(full.selectedIds, stubs), 0);
  assert.equal(draftStarts.length, 0);
  assert.equal(imageStarts.length, 0);

  const selected = fillAutopilotSelection(shortage, [40, 41, 42]);
  assert.equal(await generateQueuedDrafts([...selected, selected[0]], stubs), 0);
  assert.deepEqual(draftStarts, [1, 40, 41]);
  assert.deepEqual(imageStarts, [1001, 1040, 1041]);

  draftStarts.length = imageStarts.length = 0;
  assert.equal(await generateQueuedDrafts(selected, {
    ...stubs,
    loadQueued: (id) => id === 40 ? undefined : { id },
    startDraftGeneration: (id) => {
      draftStarts.push(id);
      return { ok: false, status: 409, error: "테스트 생성 실패" };
    },
  }), 2);
  assert.deepEqual(draftStarts, [1, 41]);
  assert.equal(imageStarts.length, 0);

  draftStarts.length = imageStarts.length = 0;
  assert.equal(await generateQueuedDrafts(one.selectedIds, {
    ...stubs,
    startImageGeneration: (id) => {
      imageStarts.push(id);
      return { ok: false, status: 409, error: "테스트 이미지 실패" };
    },
  }), 1);
  assert.deepEqual(draftStarts, [1]);
  assert.deepEqual(imageStarts, [1001]);

  draftStarts.length = imageStarts.length = 0;
  await assert.rejects(generateQueuedDrafts(selected, {
    ...stubs,
    wait: async () => { throw new GenerationTimeoutError("테스트 시간 초과"); },
  }), GenerationTimeoutError);
  assert.deepEqual(draftStarts, [1]);
  assert.equal(imageStarts.length, 0);
  draftStarts.length = imageStarts.length = 0;
  await assert.rejects(generateQueuedDrafts(selected, {
    ...stubs,
    wait: async (_job, _timeout, label) => {
      if (label.startsWith("이미지")) throw new GenerationTimeoutError("테스트 이미지 시간 초과");
    },
  }), GenerationTimeoutError);
  assert.deepEqual(draftStarts, [1]);
  assert.deepEqual(imageStarts, [1001]);
  assert.equal(errors.length, 5);

  // 성공 라우트는 외부 호출을 동반하므로, 순수 선별 검증에 더해 저장 전 연결 위치를 고정한다.
  const source = await readFile("src/app/api/topics/suggest/route.ts", "utf8");
  const cap = source.indexOf("picked = limitTopicPortfolio(");
  assert.ok(cap >= 0);
  assert.ok(source.indexOf("picked = baselinePicked;") < cap);
  assert.ok(cap < source.indexOf("const enriched = picked.map("));
  assert.ok(cap < source.indexOf("insertTopicRecommendation(conn,"));
  assert.match(source, /summary: summarizeDiversityDistribution\(acceptedCandidates\)/);
  assert.match(source, /diagnostics: acceptedDiagnostics/);
}
