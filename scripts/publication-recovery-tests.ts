import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { CATEGORY_OPTIONS } from "../src/lib/anthropic";
import { db, type PublishStatus } from "../src/lib/db";
import { dataPath } from "../src/lib/data-path";
import { kstStamp, SQL_NOW } from "../src/lib/kst";
import { imageSlotsForBody, mdToHtml } from "../src/lib/markdown";
import { parseContentRepairHistory } from "../src/lib/content-repair-rules";
import { clearNaverCategoryMapCache } from "../src/lib/naver-categories";
import { runScheduledRegistrations } from "../src/lib/naver-worker";
import type { NaverPublishInput, NaverPublishResult } from "../src/lib/naver-publisher";
import { planAndPersistSchedules, previewSchedules, type SchedulePreviewResult } from "../src/lib/scheduler";
import { setSetting } from "../src/lib/settings-store";
import { recoverStaleStateOnBoot } from "../src/lib/stale-recovery";
import { GET as preflight } from "../src/app/api/publish/preflight/route";
import { PATCH as patchTopic, DELETE as deleteTopic } from "../src/app/api/topics/[id]/route";
import { attachEvidenceForFixture } from "./evidence-fixture-store";

export async function runPublicationRecoveryTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR, "운영 DB에서 발행 복구 테스트를 실행할 수 없습니다.");
  const root = path.resolve(dataPath());
  assert.notEqual(root, path.resolve(process.cwd(), "data"));
  const temporaryRoot = await fs.realpath(os.tmpdir());
  const parent = await fs.realpath(path.dirname(root));
  assert.ok(parent.startsWith(`${temporaryRoot}${path.sep}`), "메인 러너가 만든 임시 디렉터리만 사용합니다.");
  const existingRoot = await fs.realpath(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (existingRoot !== null) assert.ok(existingRoot.startsWith(`${temporaryRoot}${path.sep}`));
  const conn = db();
  assert.equal(await fs.realpath(conn.name), await fs.realpath(dataPath("studio.db")), "캐시된 DB도 격리 경로여야 합니다.");
  assert.ok((await fs.realpath(root)).startsWith(`${temporaryRoot}${path.sep}`));

  type Dependencies = Required<Omit<NonNullable<Parameters<typeof runScheduledRegistrations>[2]>, "recover">>;
  type Fixture = { topicId: number; draftId: number; scheduleId: number | null; title: string };
  const now = new Date(2030, 0, 1, 9);
  const category = CATEGORY_OPTIONS[0];
  const guidance = "내 계좌의 재원 구성을 확인해야 한다.";
  const corrected = "계좌의 재원 구성을 확인해야 한다.";
  const unsafe = "확실한 수익을 준다.";
  const clean = "예금의 적용 금리는 가입 시점의 약관에서 확인한다.";
  const topicIds: number[] = [];
  const draftIds: number[] = [];
  const imageDirs: string[] = [];
  const unexpectedCalls: string[] = [];
  const originalFetch = globalThis.fetch;
  const mapPath = dataPath("naver-category-map.json");
  const originalMap = await optionalRead(mapPath);
  const archiveDir = dataPath("content-repairs");
  const archiveExisted = await fs.stat(archiveDir).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toBuffer();

  async function optionalRead(file: string): Promise<Buffer | null> {
    try { return await fs.readFile(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
  }
  function forbidden(name: string): never {
    unexpectedCalls.push(name);
    throw new Error(`발행 복구 테스트에서 허용하지 않은 외부 호출: ${name}`);
  }
  function dependencies(overrides: Partial<Dependencies> = {}): Dependencies {
    return {
      ensureSession: () => forbidden("ensureSession"),
      publish: () => forbidden("publish"),
      backfill: () => forbidden("backfill"),
      resolveCategory: () => forbidden("resolveCategory"),
      blogId: () => forbidden("blogId"),
      wait: () => forbidden("wait"),
      ...overrides,
    };
  }
  function fakeWorker(result?: NaverPublishResult) {
    const calls = { ensureSession: 0, backfill: 0, blogId: 0, categories: [] as string[], waits: [] as number[], published: [] as NaverPublishInput[] };
    const injected = dependencies({
      ensureSession: async () => { calls.ensureSession++; return { ok: true, message: "테스트 세션", reloggedIn: false }; },
      backfill: async () => { calls.backfill++; return { pending: 0, filled: 0, unmatched: 0, ran: false }; },
      blogId: () => { calls.blogId++; return "publication-recovery-fixture"; },
      resolveCategory: (value) => { calls.categories.push(value); return { categoryNo: 1, matched: true, reason: "테스트 매핑" }; },
      wait: async (ms) => { calls.waits.push(ms); },
      publish: async (input) => {
        calls.published.push(input);
        // 성공 픽스처는 HTTP 응답이 아니라 발행 후 자기 글 주소로 이동한 관찰을 나타낸다.
        return result ?? { ok: true, lastStep: "wait-post-url", url: `https://blog.naver.com/${input.blogId}/${calls.published.length}` };
      },
    });
    return { calls, injected };
  }
  async function fixture(body = clean, status: PublishStatus | null = "pending", topicId?: number): Promise<Fixture> {
    if (topicId === undefined) {
      topicId = Number(conn.prepare(`INSERT INTO topics (title, category, status, created_at)
        VALUES ('발행 복구 테스트', ?, ?, ${SQL_NOW})`).run(category, status === null ? "review_done" : "scheduled").lastInsertRowid);
      topicIds.push(topicId);
    }
    const title = `발행 복구 원고 ${draftIds.length + 1}`;
    const draftId = Number(conn.prepare(`INSERT INTO drafts
      (topic_id, title, body_md, tags, meta_description, tistory_category, generated_at, updated_at)
      VALUES (?, ?, ?, '', '', ?, ${SQL_NOW}, ${SQL_NOW})`).run(topicId, title, body, category).lastInsertRowid);
    draftIds.push(draftId);
    attachEvidenceForFixture(draftId);
    const directory = dataPath("thumbnails", String(draftId));
    await fs.mkdir(dataPath("thumbnails"), { recursive: true });
    await fs.mkdir(directory);
    imageDirs.push(directory);
    await fs.writeFile(path.join(directory, "publication-recovery.png"), image, { flag: "wx" });
    const images = imageSlotsForBody(body).map((slot) => ({
      sectionIndex: slot.sectionIndex, heading: slot.label, status: "done",
      imageUrl: `/api/drafts/${draftId}/thumbnails/images/publication-recovery.png`,
    }));
    conn.prepare(`INSERT INTO draft_body_images (draft_id, payload, generated_at) VALUES (?, ?, ${SQL_NOW})`)
      .run(draftId, JSON.stringify({ images, generatedAt: kstStamp(now) }));
    const scheduleId = status === null ? null : Number(conn.prepare(`INSERT INTO publish_schedules
      (draft_id, scheduled_at, slot_kind, status, created_at) VALUES (?, ?, 'morning', ?, ${SQL_NOW})`)
      .run(draftId, kstStamp(new Date(2030, 0, 2, 10)), status).lastInsertRowid);
    return { topicId, draftId, scheduleId, title };
  }
  function draft(id: number) {
    return conn.prepare("SELECT * FROM drafts WHERE id = ?").get(id) as {
      id: number; topic_id: number; title: string; body_md: string; generation_choices: string | null;
    };
  }
  function schedule(item: Fixture) {
    return conn.prepare("SELECT * FROM publish_schedules WHERE draft_id = ?").get(item.draftId) as {
      id: number; draft_id: number; status: PublishStatus; error_message: string | null; naver_post_url: string | null;
    };
  }
  function topicStatus(item: Fixture) {
    return (conn.prepare("SELECT status FROM topics WHERE id = ?").get(item.topicId) as { status: string }).status;
  }
  function records(item: Fixture) { return parseContentRepairHistory(draft(item.draftId).generation_choices)?.records ?? []; }
  function clearFixtures() {
    for (const id of topicIds) conn.prepare("DELETE FROM topics WHERE id = ?").run(id);
  }
  async function archives() {
    let files: string[];
    try { files = await fs.readdir(archiveDir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      files = [];
    }
    return Promise.all(files.sort().map(async (file) => [file, await fs.readFile(path.join(archiveDir, file), "utf8")]));
  }
  async function snapshot() {
    return {
      topics: conn.prepare("SELECT * FROM topics ORDER BY id").all(),
      drafts: conn.prepare("SELECT * FROM drafts ORDER BY id").all(),
      images: conn.prepare("SELECT * FROM draft_body_images ORDER BY draft_id").all(),
      schedules: conn.prepare("SELECT * FROM publish_schedules ORDER BY id").all(),
      logs: conn.prepare("SELECT * FROM operation_logs ORDER BY id").all(),
      relatedUsage: conn.prepare("SELECT * FROM related_link_usage ORDER BY draft_id").all(),
      settings: conn.prepare("SELECT * FROM settings ORDER BY key").all(),
      recovery: conn.prepare("SELECT * FROM recovery_sessions ORDER BY input_key").all(),
      repairs: await archives(),
    };
  }
  async function checkPreflight(items: Fixture[], expected: string[]) {
    const before = await snapshot();
    const response = await preflight();
    assert.equal(response.status, 200);
    const payload = await response.json() as {
      canPublish: boolean; pendingCount: number;
      items: { draft_id: number; preparation: string; categoryMatched: boolean; images: { representativeReady: boolean; missingBody: number } }[];
    };
    assert.equal(payload.canPublish, true);
    assert.equal(payload.pendingCount, items.length);
    assert.deepEqual(payload.items.map((item) => item.draft_id), items.map((item) => item.draftId));
    assert.deepEqual(payload.items.map((item) => item.preparation), expected);
    assert.ok(payload.items.every((item) => item.categoryMatched && item.images.representativeReady && item.images.missingBody === 0));
    assert.deepEqual(await snapshot(), before, "GET은 원고·예약·교정 기록을 변경하지 않습니다.");
    assert.deepEqual(unexpectedCalls, []);
  }

  // 메인 러너의 앞선 픽스처는 잠시 숨기고, 설정·로그·연관 행까지 원래 값으로 되돌린다.
  const originalState = await snapshot();
  const originalArchives = new Set(originalState.repairs.map(([file]) => file));
  conn.exec("SAVEPOINT publication_recovery_tests");
  globalThis.fetch = async () => forbidden("fetch/model");
  try {
    conn.prepare("DELETE FROM topics").run();
    // 규칙 기반 교정·보류만 검사한다. 자동 복구는 끄되 발행 안전 검사는 그대로 통과한다.
    for (const [key, value] of Object.entries({
      recovery_per_run: "0", content_repair_max_attempts: "1", publish_register_per_run: "3",
      publish_register_pace_min_sec: "1", publish_register_pace_extra_sec: "0",
      daily_publish_count: "3", publish_day_start_hour: "7", publish_day_end_hour: "21",
      publish_rest_day_enabled: "0", publish_lookahead_days: "30",
    })) setSetting(key, value);
    await fs.writeFile(mapPath, JSON.stringify({
      blogId: "publication-recovery-fixture", fetchedAt: kstStamp(now), defaultCategoryNo: 1,
      categories: [{ categoryNo: 1, name: category.split("::").at(-1), parentCategoryNo: -1, open: true }],
    }));
    clearNaverCategoryMapCache();

    // 정상 반환이어도 자기 개별 글 주소가 없으면 성공이나 재시도 가능한 실패가 아니다.
    for (const url of [undefined, "https://blog.naver.com/PostList.naver?blogId=publication-recovery-fixture",
      "https://blog.naver.com/foreign-publication-fixture/123", "https://example.invalid/publication/123"]) {
      const item = await fixture();
      const fake = fakeWorker({ ok: true, lastStep: "wait-post-url", ...(url === undefined ? {} : { url }) });
      const notifications: { ok: boolean; held?: boolean }[] = [];
      const result = await runScheduledRegistrations({ onItemDone: (event) => notifications.push(event) }, {}, fake.injected);
      assert.deepEqual({ ...result, heldItems: [] }, { total: 1, success: 0, failed: 0, held: 1, repaired: 0, deferred: 0, remaining: 0, heldItems: [] });
      assert.deepEqual(result.heldItems.map((held) => held.draftId), [item.draftId]);
      assert.equal(fake.calls.published.length, 1);
      assert.deepEqual(notifications.map(({ ok, held }) => ({ ok, held })), [{ ok: false, held: true }]);
      assert.equal(schedule(item).status, "submitted_unverified");
      assert.equal(schedule(item).naver_post_url, null);
      assert.match(schedule(item).error_message!, /직접 확인/);
      const receipt = schedule(item);
      conn.prepare("UPDATE topics SET status = 'review_done' WHERE id = ?").run(item.topicId);
      assert.equal(planAndPersistSchedules(now, [item.draftId]).scheduled, 0);
      const beforeRetry = await snapshot();
      assert.equal((await runScheduledRegistrations({}, {}, dependencies())).total, 0);
      assert.deepEqual(await snapshot(), beforeRetry);
      assert.deepEqual(schedule(item), receipt);
      clearFixtures();
    }

    // 두 번째 전송의 반환 오류·탈출 예외가 앞서 확정한 영수증과 성공 수를 지우지 않는다.
    for (const escaped of [false, true]) {
      const confirmed = await fixture(), next = await fixture();
      const fake = fakeWorker();
      const providerError = escaped ? "테스트 최종 클릭 후 발행기 예외" : "테스트 본문 입력 실패";
      const invoked: string[] = [];
      const notifications: { draft_id: number; ok: boolean; held?: boolean }[] = [];
      const result = await runScheduledRegistrations({ onItemDone: (event) => notifications.push(event) }, {}, {
        ...fake.injected,
        publish: async (input) => {
          invoked.push(input.title);
          if (input.title === confirmed.title) return fake.injected.publish(input);
          if (escaped) {
            input.onStep!("click-final-publish");
            throw new Error(providerError);
          }
          return { ok: false, lastStep: "fill-body", error: providerError };
        },
      });
      assert.deepEqual({ ...result, heldItems: [] }, { total: 2, success: 1, failed: escaped ? 0 : 1, held: escaped ? 1 : 0,
        repaired: 0, deferred: 0, remaining: 0, heldItems: [] });
      assert.deepEqual(invoked, [confirmed.title, next.title]);
      assert.equal(schedule(confirmed).status, "submitted");
      assert.equal(schedule(confirmed).naver_post_url, "https://blog.naver.com/publication-recovery-fixture/1");
      assert.equal(schedule(confirmed).error_message, null);
      assert.equal(schedule(next).status, escaped ? "submitted_unverified" : "failed");
      assert.equal(schedule(next).error_message, providerError);
      assert.deepEqual(notifications.map(({ draft_id, ok, held }) => ({ draft_id, ok, held })), [
        { draft_id: confirmed.draftId, ok: true, held: undefined },
        { draft_id: next.draftId, ok: false, held: escaped ? true : undefined },
      ]);
      if (escaped) {
        assert.deepEqual(result.heldItems.map((held) => held.draftId), [next.draftId]);
        conn.prepare("UPDATE topics SET status = 'review_done' WHERE id = ?").run(next.topicId);
        assert.equal(planAndPersistSchedules(now, [next.draftId]).scheduled, 0);
      }
      const beforeRetry = await snapshot();
      assert.equal((await runScheduledRegistrations({}, {}, dependencies())).total, 0);
      assert.deepEqual(await snapshot(), beforeRetry);
      clearFixtures();
    }

    // 복구가 꺼진 손상 원고는 상한 한 자리를 반복 점유하지 않고 다음 실행에 정상 원고를 넘긴다.
    setSetting("publish_register_per_run", "1");
    const corrupt = await fixture(), healthyNext = await fixture();
    conn.prepare("UPDATE draft_body_images SET payload = ? WHERE draft_id = ?")
      .run(JSON.stringify({ images: [null] }), corrupt.draftId);
    const healthyBefore = { draft: draft(healthyNext.draftId), schedule: schedule(healthyNext), topic: topicStatus(healthyNext) };
    const heldFirst = await runScheduledRegistrations({}, {}, dependencies());
    assert.deepEqual({ ...heldFirst, heldItems: [] }, { total: 1, success: 0, failed: 0, held: 1, repaired: 0, deferred: 1, remaining: 0, heldItems: [] });
    assert.deepEqual(heldFirst.heldItems.map((held) => held.draftId), [corrupt.draftId]);
    assert.equal(schedule(corrupt).status, "failed");
    assert.equal(topicStatus(corrupt), "review");
    assert.ok(schedule(corrupt).error_message);
    assert.deepEqual({ draft: draft(healthyNext.draftId), schedule: schedule(healthyNext), topic: topicStatus(healthyNext) }, healthyBefore);
    assert.deepEqual(unexpectedCalls, [], "보류 자리에 같은 실행의 다른 예약을 끌어오지 않습니다.");
    const nextWorker = fakeWorker();
    const healthyResult = await runScheduledRegistrations({}, {}, nextWorker.injected);
    assert.deepEqual(healthyResult, { total: 1, success: 1, failed: 0, held: 0, repaired: 0, deferred: 0, remaining: 0, heldItems: [] });
    assert.deepEqual(nextWorker.calls.published.map((input) => input.title), [healthyNext.title]);
    assert.equal(schedule(healthyNext).status, "submitted");
    assert.equal(schedule(corrupt).status, "failed");
    clearFixtures();
    setSetting("publish_register_per_run", "3");

    // 정상·교정·보류를 섞어도 같은 예약/초안 ID 두 건만 발행기로 전달한다.
    const mixed = [await fixture(), await fixture(guidance), await fixture(unsafe)];
    await checkPreflight(mixed, ["ready", "repairable", "held"]);
    const mixedIds = conn.prepare("SELECT id, draft_id, scheduled_at FROM publish_schedules ORDER BY id").all();
    const worker = fakeWorker();
    const done: number[] = [];
    const summary = await runScheduledRegistrations({ onItemDone: (item) => done.push(item.draft_id) }, {}, worker.injected);
    assert.deepEqual({ ...summary, heldItems: [] }, { total: 3, success: 2, held: 1, repaired: 1, failed: 0, deferred: 0, remaining: 0, heldItems: [] });
    assert.deepEqual(summary.heldItems.map((item) => item.draftId), [mixed[2].draftId]);
    assert.ok(summary.heldItems[0].reasons.length > 0);
    assert.deepEqual(done, mixed.map((item) => item.draftId));
    assert.deepEqual(worker.calls.published.map((input) => input.title), mixed.slice(0, 2).map((item) => item.title));
    assert.equal(worker.calls.ensureSession, 1);
    assert.equal(worker.calls.backfill, 1);
    assert.equal(worker.calls.blogId, 1);
    assert.deepEqual(worker.calls.categories, [category, category]);
    assert.equal(worker.calls.waits.length, 1);
    assert.ok(worker.calls.waits[0] > 0);
    assert.ok(worker.calls.published.every((input) => input.mode === "reserve" && input.categoryNo === 1 && input.bodyBlocks?.length));
    const repairedInput = worker.calls.published[1];
    assert.equal(repairedInput.bodyHtml, mdToHtml(corrected));
    assert.ok(repairedInput.bodyBlocks!.some((block) => block.html.includes(corrected)));
    assert.ok(repairedInput.bodyBlocks!.every((block) => !block.html.includes(guidance)));
    assert.equal(draft(mixed[1].draftId).body_md, corrected);
    assert.equal(draft(mixed[2].draftId).body_md, unsafe);
    assert.deepEqual(mixed.map((item) => schedule(item).status), ["submitted", "submitted", "failed"]);
    assert.equal(topicStatus(mixed[2]), "review");
    assert.ok(schedule(mixed[2]).error_message);
    assert.deepEqual(conn.prepare("SELECT id, draft_id, scheduled_at FROM publish_schedules ORDER BY id").all(), mixedIds);
    assert.deepEqual(conn.prepare("SELECT id FROM drafts ORDER BY id").all(), mixed.map((item) => ({ id: item.draftId })));
    assert.deepEqual(conn.prepare("SELECT id FROM topics ORDER BY id").all(), mixed.map((item) => ({ id: item.topicId })));
    for (const [item, original, after, outcome] of [
      [mixed[1], guidance, corrected, "repaired"], [mixed[2], unsafe, unsafe, "held"],
    ] as const) {
      const history = records(item);
      assert.equal(history.length, 1);
      assert.deepEqual(history[0].before, { title: item.title, body_md: original });
      assert.deepEqual(history[0].after, { title: item.title, body_md: after });
      assert.equal(history[0].outcome, outcome);
      const archived = JSON.parse(await fs.readFile(dataPath("content-repairs", `${item.draftId}-${history[0].id}.json`), "utf8"));
      assert.deepEqual(archived.record, history[0]);
    }
    const afterMixed = await snapshot();
    assert.equal((await runScheduledRegistrations({}, {}, dependencies())).total, 0);
    assert.deepEqual(await snapshot(), afterMixed);
    clearFixtures();

    const held = [await fixture(unsafe), await fixture(unsafe)];
    await checkPreflight(held, ["held", "held"]);
    const allHeld = await runScheduledRegistrations({}, {}, dependencies());
    assert.deepEqual({ ...allHeld, heldItems: [] }, { total: 2, success: 0, failed: 0, held: 2, repaired: 0, deferred: 0, remaining: 0, heldItems: [] });
    assert.ok(held.every((item) => schedule(item).status === "failed" && topicStatus(item) === "review"));
    assert.deepEqual(unexpectedCalls, []);
    clearFixtures();

    // 상한은 성공 건수가 아니라 처음 고른 예약 수다. 보류 자리에 세 번째 글을 끌어오지 않는다.
    setSetting("publish_register_per_run", "2");
    for (const firstBody of [clean, unsafe]) {
      const capped = [await fixture(firstBody), await fixture(), await fixture(guidance)];
      const deferredBefore = { draft: draft(capped[2].draftId), schedule: schedule(capped[2]) };
      const fake = fakeWorker();
      const result = await runScheduledRegistrations({}, {}, fake.injected);
      assert.equal(result.total, 2);
      assert.equal(result.deferred, 1);
      assert.equal(result.remaining, 0, "상한 초과 이월은 선택 후 미처리 수가 아닙니다.");
      assert.equal(result.success, firstBody === clean ? 2 : 1);
      assert.equal(result.held, firstBody === clean ? 0 : 1);
      assert.equal(result.failed, 0);
      assert.deepEqual(fake.calls.published.map((input) => input.title), capped.slice(firstBody === clean ? 0 : 1, 2).map((item) => item.title));
      assert.deepEqual({ draft: draft(capped[2].draftId), schedule: schedule(capped[2]) }, deferredBefore);
      assert.equal(schedule(capped[2]).status, "pending");
      clearFixtures();
    }
    setSetting("publish_register_per_run", "3");

    // 서비스의 구버전 검증에 더해 워커도 최신 형제 원고가 아닌 실제 pending 원고를 쓴다.
    for (const [oldBody, newBody] of [[guidance, unsafe], [unsafe, clean]]) {
      const older = await fixture(oldBody);
      const newer = await fixture(newBody, null, older.topicId);
      const newBefore = draft(newer.draftId);
      const fake = oldBody === guidance ? fakeWorker() : null;
      const result = await runScheduledRegistrations({}, {}, fake?.injected ?? dependencies());
      assert.equal(result.total, 1);
      assert.equal(result.success, oldBody === guidance ? 1 : 0);
      assert.equal(result.held, oldBody === unsafe ? 1 : 0);
      assert.equal(schedule(older).id, older.scheduleId);
      assert.equal(schedule(older).draft_id, older.draftId);
      assert.deepEqual(draft(newer.draftId), newBefore);
      assert.equal(schedule(newer), undefined);
      if (fake) assert.deepEqual(fake.calls.published.map((input) => [input.title, input.bodyHtml]), [[older.title, mdToHtml(corrected)]]);
      clearFixtures();
    }

    const cancelled = [await fixture(guidance), await fixture(unsafe), await fixture()];
    const beforeCancel = await snapshot();
    const controller = new AbortController();
    controller.abort();
    const cancelResult = await runScheduledRegistrations({}, { signal: controller.signal }, dependencies());
    assert.equal(cancelResult.total, cancelled.length);
    assert.equal(cancelResult.success + cancelResult.failed + cancelResult.held + cancelResult.repaired, 0);
    assert.equal(cancelResult.remaining, cancelled.length);
    assert.equal(cancelResult.deferred, 0);
    assert.deepEqual(await snapshot(), beforeCancel, "시작 전 취소는 교정·보류도 저장하지 않습니다.");
    assert.deepEqual(unexpectedCalls, []);
    clearFixtures();

    const sessionPending = [await fixture(), await fixture(guidance)];
    const beforeSession = await snapshot();
    let sessionCalls = 0;
    await assert.rejects(runScheduledRegistrations({}, {}, dependencies({
      blogId: () => "publication-recovery-fixture",
      ensureSession: async () => { sessionCalls++; return { ok: false, message: "테스트 세션 확인 실패", reloggedIn: false }; },
    })), /테스트 세션 확인 실패/);
    assert.equal(sessionCalls, 1);
    assert.ok(sessionPending.every((item) => schedule(item).status === "pending"));
    assert.deepEqual(await snapshot(), beforeSession);
    assert.deepEqual(unexpectedCalls, []);
    clearFixtures();

    // 세션 확인과 등록 간격의 await 뒤에는 앞서 읽은 안전한 본문을 재사용하면 안 된다.
    const changedDuringSession = await fixture();
    const lateSession = fakeWorker();
    const lateSessionResult = await runScheduledRegistrations({}, {}, dependencies({
      blogId: lateSession.injected.blogId,
      backfill: lateSession.injected.backfill,
      ensureSession: async () => {
        conn.prepare(`UPDATE drafts SET body_md = ?, updated_at = ${SQL_NOW} WHERE id = ?`)
          .run(unsafe, changedDuringSession.draftId);
        return lateSession.injected.ensureSession();
      },
    }));
    assert.deepEqual({ ...lateSessionResult, heldItems: [] }, { total: 1, success: 0, failed: 0, held: 1, repaired: 0, deferred: 0, remaining: 0, heldItems: [] });
    assert.equal(lateSession.calls.ensureSession, 1);
    assert.equal(lateSession.calls.published.length, 0);
    assert.equal(schedule(changedDuringSession).status, "failed");
    assert.equal(topicStatus(changedDuringSession), "review");
    assert.equal(draft(changedDuringSession.draftId).body_md, unsafe);
    assert.equal(records(changedDuringSession)[0].before.body_md, unsafe);
    assert.deepEqual(unexpectedCalls, []);
    clearFixtures();

    const beforeWait = await fixture();
    const changedDuringWait = await fixture("가입 전 상품 설명서의 조건을 비교한다.");
    const lateWait = fakeWorker();
    const lateWaitResult = await runScheduledRegistrations({}, {}, {
      ...lateWait.injected,
      wait: async (ms, signal) => {
        await lateWait.injected.wait(ms, signal);
        conn.prepare(`UPDATE drafts SET body_md = ?, updated_at = ${SQL_NOW} WHERE id = ?`)
          .run(unsafe, changedDuringWait.draftId);
      },
    });
    assert.deepEqual({ ...lateWaitResult, heldItems: [] }, { total: 2, success: 1, failed: 0, held: 1, repaired: 0, deferred: 0, remaining: 0, heldItems: [] });
    assert.equal(lateWait.calls.waits.length, 1);
    assert.deepEqual(lateWait.calls.published.map((input) => [input.title, input.bodyHtml]), [[beforeWait.title, mdToHtml(clean)]]);
    assert.equal(schedule(beforeWait).status, "submitted");
    assert.equal(schedule(changedDuringWait).status, "failed");
    assert.equal(topicStatus(changedDuringWait), "review");
    assert.equal(draft(changedDuringWait.draftId).body_md, unsafe);
    assert.deepEqual(lateWaitResult.heldItems.map((item) => item.draftId), [changedDuringWait.draftId]);
    clearFixtures();

    const uncertain = await fixture();
    const uncertainWorker = fakeWorker({ ok: false, lastStep: "wait-post-url", error: "테스트 URL 확인 실패" });
    const uncertainResult = await runScheduledRegistrations({}, {}, uncertainWorker.injected);
    assert.equal(uncertainResult.held, 1);
    assert.equal(uncertainResult.success, 0);
    assert.equal(uncertainResult.failed, 0);
    assert.equal(uncertainWorker.calls.published.length, 1);
    assert.equal(schedule(uncertain).status, "submitted_unverified");
    assert.match(schedule(uncertain).error_message!, /직접 확인/);
    const unverifiedSchedule = schedule(uncertain);
    conn.prepare("UPDATE topics SET status = 'review_done' WHERE id = ?").run(uncertain.topicId);
    assert.equal(planAndPersistSchedules(now, [uncertain.draftId]).scheduled, 0);
    assert.equal((await runScheduledRegistrations({}, {}, dependencies())).total, 0);
    assert.deepEqual(schedule(uncertain), unverifiedSchedule);
    assert.equal((conn.prepare("SELECT COUNT(*) AS n FROM publish_schedules").get() as { n: number }).n, 1);
    clearFixtures();

    // 알림 콜백 예외는 이미 기록한 성공/확인 필요 상태와 집계를 뒤집지 않는다.
    for (const ok of [false, true]) {
      const item = await fixture();
      const fake = fakeWorker(ok ? undefined : { ok: false, lastStep: "wait-post-url", error: "테스트 URL 확인 실패" });
      let notifications = 0;
      const result = await runScheduledRegistrations({ onItemDone: () => {
        notifications++;
        throw new Error("테스트 결과 알림 실패");
      } }, {}, fake.injected);
      assert.equal(notifications, 1);
      assert.deepEqual({ ...result, heldItems: [] }, {
        total: 1, success: ok ? 1 : 0, failed: 0, held: ok ? 0 : 1, repaired: 0, deferred: 0, remaining: 0, heldItems: [],
      });
      assert.equal(result.success + result.held + result.failed, result.total);
      assert.equal(fake.calls.published.length, 1);
      assert.equal(schedule(item).status, ok ? "submitted" : "submitted_unverified");
      assert.equal(result.heldItems.length, ok ? 0 : 1);
      const receipt = schedule(item);
      conn.prepare("UPDATE topics SET status = 'review_done' WHERE id = ?").run(item.topicId);
      assert.equal(planAndPersistSchedules(now, [item.draftId]).scheduled, 0);
      const beforeRetry = await snapshot();
      assert.equal((await runScheduledRegistrations({}, {}, dependencies())).total, 0);
      assert.deepEqual(await snapshot(), beforeRetry);
      assert.deepEqual(schedule(item), receipt);
      clearFixtures();
    }

    // 원격 성공 뒤 updateOk만 실패시켜, 실패 재시도가 아닌 확인 필요 영수증을 남기는지 본다.
    const failedReceipt = await fixture();
    conn.exec(`CREATE TEMP TRIGGER publication_recovery_reject_submitted
      BEFORE UPDATE ON publish_schedules
      WHEN NEW.status = 'submitted' AND OLD.status = 'processing'
      BEGIN SELECT RAISE(ABORT, 'publication recovery updateOk failure'); END`);
    try {
      const fake = fakeWorker();
      const result = await runScheduledRegistrations({}, {}, fake.injected);
      assert.deepEqual({ ...result, heldItems: [] }, { total: 1, success: 0, failed: 0, held: 1, repaired: 0, deferred: 0, remaining: 0, heldItems: [] });
      assert.equal(result.success + result.held + result.failed, result.total);
      assert.deepEqual(result.heldItems.map((item) => item.draftId), [failedReceipt.draftId]);
      assert.equal(fake.calls.published.length, 1);
      assert.equal(schedule(failedReceipt).status, "submitted_unverified");
      assert.match(schedule(failedReceipt).error_message!, /publication recovery updateOk failure/);
      assert.equal(schedule(failedReceipt).id, failedReceipt.scheduleId);
      conn.prepare("UPDATE topics SET status = 'review_done' WHERE id = ?").run(failedReceipt.topicId);
      assert.equal(planAndPersistSchedules(now, [failedReceipt.draftId]).scheduled, 0);
      const beforeRetry = await snapshot();
      assert.equal((await runScheduledRegistrations({}, {}, dependencies())).total, 0);
      assert.deepEqual(await snapshot(), beforeRetry);
    } finally {
      conn.exec("DROP TRIGGER publication_recovery_reject_submitted");
    }
    clearFixtures();

    const interrupted = await fixture(clean, "processing");
    const interruptedSibling = await fixture(clean, null, interrupted.topicId);
    conn.prepare("UPDATE topics SET status = 'review_done' WHERE id = ?").run(interrupted.topicId);
    const interruptedDraft = draft(interrupted.draftId);
    assert.deepEqual(recoverStaleStateOnBoot(), { recoveredTopics: 0, recoveredSchedules: 1 });
    assert.equal(schedule(interrupted).status, "submitted_unverified");
    assert.equal(schedule(interrupted).id, interrupted.scheduleId);
    assert.equal(topicStatus(interrupted), "review_done");
    assert.deepEqual(draft(interrupted.draftId), interruptedDraft);
    assert.equal(planAndPersistSchedules(now, [interrupted.draftId, interruptedSibling.draftId]).scheduled, 0);
    assert.equal(schedule(interruptedSibling), undefined);
    const afterRecovery = await snapshot();
    assert.deepEqual(recoverStaleStateOnBoot(), { recoveredTopics: 0, recoveredSchedules: 0 });
    assert.equal((await runScheduledRegistrations({}, {}, dependencies())).total, 0);
    assert.deepEqual(await snapshot(), afterRecovery);
    clearFixtures();

    for (const status of ["submitted", "submitted_unverified", "processing"] as const) {
      const registered = await fixture(clean, status);
      conn.prepare(`UPDATE publish_schedules SET naver_post_url = ?, submitted_at = ${SQL_NOW} WHERE id = ?`)
        .run(`https://example.invalid/publication/${registered.draftId}`, registered.scheduleId);
      const receipt = schedule(registered);
      const beforeMutation = await snapshot();
      const url = `http://localhost/api/topics/${registered.topicId}`;
      const params = { params: Promise.resolve({ id: String(registered.topicId) }) };
      const rejectedPatch = await patchTopic(new Request(url, {
        method: "PATCH", body: JSON.stringify({ status: "review_done" }),
      }), params);
      assert.equal(rejectedPatch.status, 409);
      assert.deepEqual(await snapshot(), beforeMutation);
      assert.equal((await deleteTopic(new Request(url, { method: "DELETE" }), params)).status, 409);
      assert.deepEqual(await snapshot(), beforeMutation);
      if (status !== "processing") {
        const archived = await patchTopic(new Request(url, {
          method: "PATCH", body: JSON.stringify({ status: "archived" }),
        }), params);
        assert.equal(archived.status, 200);
        assert.equal(topicStatus(registered), "archived");
        assert.deepEqual(schedule(registered), receipt);
        assert.deepEqual(draft(registered.draftId), beforeMutation.drafts[0]);
        assert.equal((await deleteTopic(new Request(url, { method: "DELETE" }), params)).status, 409);
        assert.deepEqual(schedule(registered), receipt);
      }
      clearFixtures();
    }

    const malformed = await fixture();
    const safeAlongside = await fixture();
    conn.prepare(`UPDATE draft_body_images SET payload = ?, generated_at = ${SQL_NOW} WHERE draft_id = ?`)
      .run(JSON.stringify({ images: [null] }), malformed.draftId);
    const beforeMalformed = await snapshot();
    const malformedResponse = await preflight();
    assert.equal(malformedResponse.status, 200);
    const malformedPayload = await malformedResponse.json() as {
      canPublish: boolean; checks: { id: string; status: string }[];
      items: { draft_id: number; preparation: string; reasons: string[] }[];
    };
    assert.equal(malformedPayload.canPublish, true);
    assert.deepEqual(malformedPayload.items.map((item) => [item.draft_id, item.preparation]), [
      [malformed.draftId, "held"], [safeAlongside.draftId, "ready"],
    ]);
    assert.ok(malformedPayload.items[0].reasons.length > 0);
    assert.equal(malformedPayload.checks.find((check) => check.id === "images")?.status, "warn");
    assert.equal(malformedPayload.checks.find((check) => check.id === "review-quality")?.status, "warn");
    assert.deepEqual(await snapshot(), beforeMalformed);
    assert.deepEqual(unexpectedCalls, []);
    clearFixtures();

    // 주제 상태가 잘못 돌아와도 등록 이력은 우선한다. 허용 ID에도 최신 초안만 예약한다.
    const protectedItems: Fixture[] = [];
    const protectedIds: number[] = [];
    for (const status of ["submitted", "submitted_unverified", "processing", "pending"] as const) {
      const registered = await fixture(clean, status);
      const sibling = await fixture(clean, null, registered.topicId);
      conn.prepare("UPDATE topics SET status = 'review_done' WHERE id = ?").run(registered.topicId);
      protectedItems.push(registered);
      protectedIds.push(registered.draftId, sibling.draftId);
    }
    const protectedSchedules = protectedItems.map(schedule);
    const old = await fixture(clean, null);
    const latest = await fixture(clean, null, old.topicId);
    const omitted = await fixture(clean, null);
    assert.equal(planAndPersistSchedules(now, [...protectedIds, old.draftId]).scheduled, 0);
    const planned = planAndPersistSchedules(now, [...protectedIds, old.draftId, latest.draftId]);
    assert.equal(planned.scheduled, 1);
    assert.equal(planned.remaining, 0);
    assert.deepEqual(protectedItems.map(schedule), protectedSchedules);
    assert.equal(schedule(old), undefined);
    assert.equal(schedule(omitted), undefined);
    assert.equal(schedule(latest).status, "pending");
    assert.equal(topicStatus(latest), "scheduled");
    assert.equal(topicStatus(omitted), "review_done");
    assert.equal(planAndPersistSchedules(now, [latest.draftId]).scheduled, 0);
    clearFixtures();

    // 슬롯이 하나뿐이어도 앞선 보류 글이 차지하지 않는다. GET 시각과 고정 시각은 섞지 않는다.
    setSetting("daily_publish_count", "1");
    setSetting("publish_lookahead_days", "1");
    const heldOld = await fixture(unsafe, null);
    const readyNew = await fixture(clean, null);
    const beforePreview = await snapshot();
    const unfiltered = previewSchedules(now);
    assert.deepEqual(unfiltered.scheduled.map((item) => item.draft_id), [heldOld.draftId]);
    const filtered = previewSchedules(now, [readyNew.draftId]);
    assert.deepEqual(filtered.scheduled.map((item) => item.draft_id), [readyNew.draftId]);
    assert.equal(filtered.remaining, 0);
    assert.equal(filtered.scheduled[0].scheduled_at, unfiltered.scheduled[0].scheduled_at);
    assert.deepEqual(previewSchedules(now, []).scheduled, []);
    const actionableResponse = await preflight();
    assert.equal(actionableResponse.status, 200);
    const actionablePayload = await actionableResponse.json() as { canPublish: boolean; preview: SchedulePreviewResult };
    assert.equal(actionablePayload.canPublish, true);
    assert.deepEqual(actionablePayload.preview.scheduled.map((item) => item.draft_id), [readyNew.draftId]);
    assert.equal(actionablePayload.preview.remaining, 0);
    assert.deepEqual(await snapshot(), beforePreview);
    assert.equal(planAndPersistSchedules(now, [readyNew.draftId]).scheduled, 1);
    assert.deepEqual(conn.prepare("SELECT draft_id, scheduled_at, slot_kind FROM publish_schedules").all(),
      filtered.scheduled.map(({ draft_id, scheduled_at, slot_kind }) => ({ draft_id, scheduled_at, slot_kind })));
    assert.equal(schedule(heldOld), undefined);
    clearFixtures();

    // CLI를 실행하지 않고, 비동기 세션 뒤 즉시 트랜잭션 안에서 재검사한 후 영수증을 쓰는 계약을 고정한다.
    const cli = await fs.readFile(path.join(process.cwd(), "scripts/naver-publish.ts"), "utf8");
    const revisionAt = cli.indexOf("const expectedRevision = draftContentRevision(draft)");
    const sessionAt = cli.indexOf("await ensureNaverSession(");
    const transactionAt = cli.indexOf("receiptId = conn.transaction(() => {");
    const inspectAt = cli.indexOf("inspectDraftForPublication(draft.id, scheduledAt)", transactionAt);
    const revisionCheckAt = cli.indexOf("draftContentRevision(current) !== expectedRevision", transactionAt);
    const receiptAt = cli.indexOf("INSERT INTO publish_schedules", transactionAt);
    const commitAt = cli.indexOf("}).immediate()", transactionAt);
    const publishAt = cli.indexOf("await publishToNaver(input)");
    const boundaries = [revisionAt, sessionAt, transactionAt, inspectAt, revisionCheckAt, receiptAt, commitAt, publishAt];
    assert.ok(boundaries.every((position) => position >= 0), "CLI 재검사의 각 경계가 필요합니다.");
    assert.deepEqual(boundaries, [...boundaries].sort((a, b) => a - b));
    const receiptTransaction = cli.slice(transactionAt, commitAt);
    assert.doesNotMatch(receiptTransaction, /\bawait\b/);
    assert.match(receiptTransaction, /SELECT d\.\*, t\.category AS topic_category/);
    assert.match(receiptTransaction, /ready\.status !== "ready"/);
    assert.match(receiptTransaction, /current\.topic_category !== draft\.topic_category/);
    assert.match(receiptTransaction, /\(currentImages\?\.payload \?\? null\) !== bodyImagesPayload/);
    assert.match(cli.slice(revisionCheckAt, receiptAt), /throw new Error\(/);
    assert.match(receiptTransaction, /'pending','processing','submitted','submitted_unverified'/);
    assert.match(receiptTransaction, /VALUES \(\?,\?,'manual','processing'/);
    assert.deepEqual(unexpectedCalls, [], "폴백에서 삼킨 외부 호출도 실패로 처리합니다.");
  } finally {
    globalThis.fetch = originalFetch;
    conn.exec("ROLLBACK TO publication_recovery_tests; RELEASE publication_recovery_tests");
    try {
      for (const [file] of await archives()) {
        if (!originalArchives.has(file) && draftIds.some((id) => file.startsWith(`${id}-`))) await fs.rm(path.join(archiveDir, file));
      }
      if (!archiveExisted) await fs.rmdir(archiveDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
      });
      for (const directory of imageDirs) await fs.rm(directory, { recursive: true, force: true });
    } finally {
      if (originalMap === null) await fs.rm(mapPath, { force: true });
      else await fs.writeFile(mapPath, originalMap);
      clearNaverCategoryMapCache();
    }
    assert.deepEqual(await snapshot(), originalState, "픽스처·설정·로그·교정 보관 파일을 원래 상태로 복원합니다.");
  }
}
