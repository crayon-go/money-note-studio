import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import {
  getAutopilotConfig, getAutopilotPreview, runAutopilotOnce, runPublishJobAndWait,
  setAutopilotConfig, startAutopilotRunInBackground, type PublishJobOutcome,
} from "../src/lib/autopilot";
import { GET, PATCH, POST } from "../src/app/api/autopilot/route";
import { db } from "../src/lib/db";
import { dataPath } from "../src/lib/data-path";
import { createRecoveryBudget } from "../src/lib/draft-recovery";
import { latestRun, startRunNow, updateRunProgress } from "../src/lib/auto-run-history";
import { emitFinal, waitForJobFinal, type Job } from "../src/lib/job-registry";
import { SQL_NOW } from "../src/lib/kst";
import { setSetting } from "../src/lib/settings-store";
import { nextPublishDayOpening } from "../src/lib/scheduler";

// 메인 러너의 임시 DB에서만 실행한다. 모델·발행·복구 단계는 모두 주입하며 네트워크도 막는다.
export async function runAutopilotStatusTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR);
  const root = path.resolve(dataPath());
  assert.notEqual(root, path.resolve(process.cwd(), "data"));
  const temporaryRoot = await fs.realpath(os.tmpdir());
  const parent = await fs.realpath(path.dirname(root));
  assert.ok(parent.startsWith(`${temporaryRoot}${path.sep}`));
  const conn = db();
  assert.equal(await fs.realpath(conn.name), await fs.realpath(dataPath("studio.db")));
  assert.ok((await fs.realpath(root)).startsWith(`${temporaryRoot}${path.sep}`));
  const previousRunning = globalThis.__autopilotRunning__;
  const forbidden = () => { throw new Error("자동 운전 현황 테스트의 외부 작업 호출 금지"); };
  const network = mock.method(globalThis, "fetch", forbidden);
  const changes = () => (conn.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  const settings = () => conn.prepare("SELECT * FROM settings ORDER BY key").all();
  const budget = createRecoveryBudget(2);
  function job(): Job {
    return { key: "autopilot-status-fixture", kind: "publish-run", status: "running", startedAt: 0,
      emitter: new EventEmitter(), meta: {} };
  }
  function topic(status: string): number {
    return Number(conn.prepare(`INSERT INTO topics (title, category, status, created_at)
      VALUES ('자동 운전 현황 테스트', '경제뉴스 해설', ?, ${SQL_NOW})`).run(status).lastInsertRowid);
  }
  function schedule(status: string, day: string): number {
    const topicId = topic("scheduled");
    const draftId = Number(conn.prepare(`INSERT INTO drafts
      (topic_id, title, body_md, tags, meta_description, tistory_category, generated_at, updated_at)
      VALUES (?, '자동 운전 예약 테스트', '테스트 원고', '', '', '경제뉴스 해설', ${SQL_NOW}, ${SQL_NOW})`)
      .run(topicId).lastInsertRowid);
    return Number(conn.prepare(`INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status, created_at)
      VALUES (?, ?, 'morning', ?, ${SQL_NOW})`).run(draftId, `${day} 10:00:00`, status).lastInsertRowid);
  }
  function clear() { conn.prepare("DELETE FROM topics").run(); }
  const step = (preview: ReturnType<typeof getAutopilotPreview>, type: string) => {
    const result = preview.plan.find((item) => item.type === type);
    assert.ok(result);
    return result;
  };
  async function readonlyPreview() {
    const before = changes();
    const preview = getAutopilotPreview();
    assert.deepEqual(getAutopilotPreview(), preview);
    const response = await GET();
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).preview, preview);
    assert.equal(changes(), before, "현황 조회는 설정·예약·원고·이력을 저장하지 않습니다.");
    return preview;
  }

  conn.exec("SAVEPOINT autopilot_status_tests");
  try {
    globalThis.__autopilotRunning__ = false;
    clear();
    setSetting("daily_publish_count", "3");
    setSetting("publish_rest_day_enabled", "false");
    setSetting("recovery_per_run", "2");

    let preview = await readonlyPreview();
    assert.equal(preview.newRecommendationUpperBound, 3);
    assert.deepEqual(preview.selectedQueuedIds, []);
    assert.equal(preview.pipelineReserved, 0);
    assert.equal(preview.recoveryLimit, 2);
    assert.equal(step(preview, "promote-review").count, 3);
    assert.equal(preview.registerPerRun, 3, "한 실행 등록 상한은 하루 발행 개수를 따릅니다.");
    assert.equal(step(preview, "publish").count, 3);

    const queued = Array.from({ length: 35 }, () => topic("queued"));
    preview = await readonlyPreview();
    assert.deepEqual(preview.selectedQueuedIds, queued.slice(0, 3));
    assert.equal(preview.newRecommendationUpperBound, 0);
    assert.equal(step(preview, "draft-images").count, 3);
    assert.equal(step(preview, "promote-review").enabled, true, "대기 주제만 있어도 생성 후 검사합니다.");
    assert.equal(step(preview, "publish").enabled, true, "대기 주제의 생성·검사 통과분도 등록할 수 있습니다.");
    assert.equal(step(preview, "publish").count, 3);

    topic("review");
    preview = await readonlyPreview();
    assert.equal(preview.pipelineReserved, 1);
    assert.deepEqual(preview.selectedQueuedIds, queued.slice(0, 2));
    topic("review_done");
    preview = await readonlyPreview();
    assert.equal(preview.pipelineReserved, 2);
    assert.deepEqual(preview.selectedQueuedIds, queued.slice(0, 1));
    topic("drafting");
    topic("thumbnailing");
    preview = await readonlyPreview();
    assert.equal(preview.pipelineReserved, 4);
    assert.deepEqual(preview.selectedQueuedIds, []);
    assert.equal(preview.newRecommendationUpperBound, 0);
    assert.equal(step(preview, "draft-images").enabled, false);

    clear();
    const day = nextPublishDayOpening().day!;
    schedule("pending", day);
    const partialQueued = Array.from({ length: 3 }, () => topic("queued"));
    preview = await readonlyPreview();
    assert.equal(preview.nextDayTaken, 1);
    assert.equal(preview.nextDayOpen, 2);
    assert.deepEqual(preview.selectedQueuedIds, partialQueued.slice(0, 2));
    assert.equal(preview.pendingRegistrations, 1);
    schedule("processing", day);
    schedule("submitted", day);
    schedule("submitted_unverified", day);
    schedule("failed", day);
    topic("queued");
    preview = await readonlyPreview();
    assert.equal(preview.nextDayOpen, 0);
    assert.equal(preview.pendingRegistrations, 1, "등록 중·완료·확인 대기·실패는 pending이 아닙니다.");
    assert.equal(preview.pipelineReserved, 0, "예약은 빈자리에서 이미 차감했습니다.");
    assert.equal(step(preview, "publish").count, 1);
    assert.deepEqual(preview.selectedQueuedIds, []);

    clear();
    topic("queued");
    preview = await readonlyPreview();
    assert.equal(preview.selectedQueuedIds.length, 1);
    assert.equal(preview.newRecommendationUpperBound, 2);
    setSetting("daily_publish_count", "0");
    preview = await readonlyPreview();
    assert.equal(step(preview, "publish").enabled, false);
    for (let i = 0; i < 4; i++) schedule("pending", day);
    preview = await readonlyPreview();
    assert.equal(preview.pendingRegistrations, 4);
    assert.equal(preview.registerPerRun, 1, "하루 0건이어도 이미 잡힌 예약은 한 건씩 올립니다.");
    assert.equal(step(preview, "publish").count, 1, "하루 제작 0건이어도 기존 예약은 등록 상한까지 처리합니다.");
    assert.equal(step(preview, "draft-images").enabled, false);
    setSetting("recovery_per_run", "0");
    preview = await readonlyPreview();
    assert.equal(step(preview, "publish").count, 1);
    assert.equal(preview.recoveryLimit, 0);

    // PATCH는 변환·버림·부분 저장 없이 원시 타입을 검증한다.
    const invalid = [null, [], 1, "settings", { enabled: "true" }, { enabled: 1 }, { enabled: null },
      ...["3", true, null, -1, 24, 1.5, {}, []].map((hour) => ({ hour })),
      { enabled: true, hour: 1.9 }, { enabled: false, unexpected: 1 }];
    for (const input of invalid) {
      const before = settings();
      const response = await PATCH(new Request("http://localhost/api/autopilot", { method: "PATCH", body: JSON.stringify(input) }));
      assert.equal(response.status, 400);
      const payload = await response.json();
      assert.equal(payload.ok, false);
      assert.equal(payload.code, "INVALID_CONFIG");
      assert.equal(typeof payload.error, "string");
      assert.deepEqual(settings(), before);
    }
    for (const body of ["", "{", '{"enabled":true,"hour":']) {
      const before = settings();
      const response = await PATCH(new Request("http://localhost/api/autopilot", { method: "PATCH", body }));
      assert.equal(response.status, 400);
      assert.equal((await response.json()).code, "INVALID_JSON");
      assert.deepEqual(settings(), before);
    }
    for (const hour of [NaN, Infinity, -Infinity, undefined]) assert.throws(() => setAutopilotConfig({ hour }));
    assert.throws(() => setAutopilotConfig({ enabled: undefined }));
    for (const input of [{ enabled: true, hour: 0 }, { hour: 23 }, { enabled: false }, {}]) {
      const response = await PATCH(new Request("http://localhost/api/autopilot", { method: "PATCH", body: JSON.stringify(input) }));
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.deepEqual({ enabled: payload.enabled, hour: payload.hour }, getAutopilotConfig());
    }
    assert.deepEqual(getAutopilotConfig(), { enabled: false, hour: 23 });
    globalThis.__autopilotRunning__ = true;
    assert.equal((await readonlyPreview()).running, true);
    assert.equal((await POST()).status, 409);
    assert.equal(startAutopilotRunInBackground().started, false);
    globalThis.__autopilotRunning__ = false;

    // 이미 종료된 job과 기다리는 job 모두 같은 {summary} 계약을 소비한다.
    const summary = { total: 5, success: 2, failed: 1, held: 1, repaired: 1, deferred: 8, remaining: 1 };
    const direct = job();
    emitFinal(direct, "done", "done", summary);
    assert.deepEqual((await runPublishJobAndWait(71, budget, { start: () => ({ created: true, job: direct }) })).summary, summary);
    for (const terminal of ["done", "error", "cancelled"] as const) {
      for (const alreadyFinal of [true, false]) {
        const owned = job();
        if (alreadyFinal) emitFinal(owned, terminal, terminal, { summary, message: "테스트 종료" });
        let waits = 0;
        const result = runPublishJobAndWait(71, budget, {
          start: (options) => {
            assert.equal(options?.historyId, 71);
            assert.equal(options?.recoveryBudget, budget);
            return { created: true, job: owned };
          },
          wait: (current, options) => {
            waits++;
            assert.deepEqual(options, { rejectOnCancel: false, rejectOnError: false });
            return waitForJobFinal(current, options);
          },
        });
        if (!alreadyFinal) emitFinal(owned, terminal, terminal, { summary, message: "테스트 종료" });
        assert.deepEqual(await result, { status: terminal, summary, reason: "테스트 종료" });
        assert.equal(waits, 1);
        assert.equal(owned.emitter.listenerCount("final"), 0);
      }
    }
    for (const terminal of ["done", "error", "cancelled"] as const) {
      const owned = job();
      emitFinal(owned, terminal, terminal, { message: "요약 없음" });
      const result = await runPublishJobAndWait(71, budget, { start: () => ({ created: true, job: owned }) });
      assert.equal(result.status, terminal === "done" ? "error" : terminal);
      assert.equal(result.summary, null, "요약 부재를 성공 0건으로 꾸미지 않습니다.");
    }
    const manual = job();
    emitFinal(manual, "done", "done", { summary });
    for (const result of [{ created: false, job: manual }, { created: false, conflict: "이웃 작업" }]) {
      const outcome = await runPublishJobAndWait(71, budget, { start: () => result, wait: forbidden });
      assert.equal(outcome.status, "deferred");
      assert.equal(outcome.summary, null);
      assert.ok(outcome.reason);
      assert.equal(manual.emitter.listenerCount("final"), 0);
    }

    // 실행 엔진도 실제 DB 이력에 종료 상태·부분 성공을 남기되 외부 단계는 절대 호출하지 않는다.
    const outcomes: { outcome: PublishJobOutcome; expected: string }[] = [
      { outcome: { status: "done", summary: { total: 0, success: 0, failed: 0 } }, expected: "success" },
      { outcome: { status: "done", summary: { total: 2, success: 2, failed: 0, deferred: 2 } }, expected: "success" },
      { outcome: { status: "done", summary }, expected: "warn" },
      { outcome: { status: "cancelled", summary }, expected: "cancelled" },
      { outcome: { status: "error", summary }, expected: "warn" },
      { outcome: { status: "error", summary: { ...summary, success: 0 } }, expected: "failed" },
      { outcome: { status: "error", summary: null }, expected: "failed" },
      { outcome: { status: "cancelled", summary: null }, expected: "cancelled" },
      { outcome: { status: "deferred", summary: null, reason: "다른 실행에 양보" }, expected: "warn" },
    ];
    for (const { outcome, expected } of outcomes) {
      let starts = 0;
      const manualId = startRunNow({ kind: "publish", trigger: "manual" });
      updateRunProgress(manualId, { target: 99, done: 88 });
      await runAutopilotOnce({}, {
        suggest: forbidden,
        generate: async (ids) => { assert.deepEqual(ids, []); return 0; },
        recover: forbidden,
        promote: async () => ({ promoted: 0, held: 0, repaired: 0 }),
        publish: async (historyId, recoveryBudget) => {
          starts++;
          assert.notEqual(historyId, manualId);
          if (outcome.summary === null && outcome.status !== "deferred") updateRunProgress(historyId, { target: 7, done: 2 });
          if (outcome.status === "deferred") return runPublishJobAndWait(historyId, recoveryBudget, {
            start: () => ({ created: false, job: manual }), wait: forbidden,
          });
          const owned = job();
          emitFinal(owned, outcome.status, outcome.status, { summary: outcome.summary });
          return runPublishJobAndWait(historyId, recoveryBudget, { start: () => ({ created: true, job: owned }) });
        },
      });
      assert.equal(starts, 1, "하루 제작 0건이어도 등록 단계는 건너뛰지 않습니다.");
      const history = latestRun("publish")!;
      assert.equal(history.status, expected);
      assert.equal(history.done, outcome.summary?.success ?? (outcome.status === "deferred" ? 0 : 2));
      assert.equal(history.target, outcome.summary?.total ?? (outcome.status === "deferred" ? 0 : 7));
      assert.ok(history.log.length > 0);
      if (outcome.summary?.remaining) assert.ok(history.log.some((line) => line.message.includes("선택 후 미처리 1건")));
      if (outcome.status === "deferred") assert.match(history.message!, /이월/);
      assert.deepEqual(conn.prepare("SELECT target_count, done_count, status FROM auto_run_history WHERE id = ?").get(manualId),
        { target_count: 99, done_count: 88, status: "running" });
    }
    assert.equal(network.mock.callCount(), 0);

    const ui = await fs.readFile("src/app/autopilot-control.tsx", "utf8");
    assert.match(ui, /if \(!open\) void loadConfig\(\)/);
    assert.match(ui, /async function prepareConfirm\(\)[\s\S]*?await loadConfig\(\)[\s\S]*?fresh\.preview\.running[\s\S]*?setConfirmOpen\(true\)/);
    assert.match(ui, /async function runNow\(\)[\s\S]*?actionInFlight\.current[\s\S]*?await loadConfig\(\)[\s\S]*?fresh\.preview\.running[\s\S]*?method: "POST"/);
    assert.match(ui, /role="alert"/);
    assert.doesNotMatch(ui, /건 채웁니다|생성된 글은 검토 없이 바로 예약됩니다/);
  } finally {
    conn.exec("ROLLBACK TO autopilot_status_tests");
    conn.exec("RELEASE autopilot_status_tests");
    network.mock.restore();
    globalThis.__autopilotRunning__ = previousRunning;
  }
}
