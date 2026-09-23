import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";
import type { WorkerSummary } from "../src/lib/naver-worker";

export async function runPublicationStatusTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  const directory = process.env.NAVER_BLOG_DATA_DIR;
  assert.ok(directory && path.isAbsolute(directory), "격리 데이터 경로가 필요합니다.");
  const temp = await fs.realpath(os.tmpdir());
  const parent = await fs.realpath(path.dirname(directory));
  assert.ok(parent === temp || parent.startsWith(`${temp}${path.sep}`));
  await fs.mkdir(directory, { recursive: true });
  const root = await fs.realpath(directory);
  assert.ok(root.startsWith(`${temp}${path.sep}`));
  assert.notEqual(root, path.resolve("data"));
  const database = path.join(root, "studio.db");
  const stat = await fs.lstat(database).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  assert.ok(!stat?.isSymbolicLink());

  const { db } = await import("../src/lib/db");
  const conn = db();
  assert.equal(await fs.realpath(conn.name), database);
  const { SQL_NOW } = await import("../src/lib/kst");
  const { CATEGORY_OPTIONS } = await import("../src/lib/anthropic");
  const { attachEvidenceForFixture } = await import("./evidence-fixture-store");
  const { setSetting } = await import("../src/lib/settings-store");
  const { runScheduledRegistrations } = await import("../src/lib/naver-worker");
  const { startPublishJob, cancelPublishJob, runningPublishJob, publishSseResponse } = await import("../src/lib/publish-job");
  const { waitForJobFinal, removeJob } = await import("../src/lib/job-registry");
  const { currentNaverOperation } = await import("../src/lib/naver-operation-lock");
  const { appendRunLog, finishRun, latestRun, setRunLog, startRunNow } = await import("../src/lib/auto-run-history");
  const { autoRunStatus } = await import("../src/lib/auto-run-status");
  const { AutoRunBoard, AutoRunHistory, clockLabel } = await import("../src/app/auto-run-board");
  const { PublishSummaryPanel } = await import("../src/app/home/publish-control");
  const { publishStepLabel, publishStepPercent } = await import("../src/app/home/publish-progress");
  assert.equal(currentNaverOperation(), undefined);
  assert.equal(runningPublishJob(), undefined);

  const originalFetch = globalThis.fetch;
  const unexpected: string[] = [];
  const forbidden = (name: string): never => { unexpected.push(name); throw new Error(`외부 호출 금지: ${name}`); };
  const files: string[] = [];
  const createdDirs: string[] = [];
  const scheduleIds: number[] = [];
  const tables = ["topics", "drafts", "draft_body_images", "publish_schedules", "auto_run_history", "settings", "operation_logs", "account_events"];
  const snapshot = () => tables.map((table) => conn.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  conn.exec("SAVEPOINT publication_status_tests");
  globalThis.fetch = async () => forbidden("fetch");
  try {
    conn.exec("DELETE FROM topics; DELETE FROM auto_run_history");
    for (const [key, value] of Object.entries({
      publish_register_per_run: "3", publish_register_pace_min_sec: "1", publish_register_pace_extra_sec: "0",
      recovery_per_run: "0", content_repair_max_attempts: "0", autopilot_enabled: "0",
    })) setSetting(key, value);
    const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toBuffer();
    const fileName = `publication-status-${randomUUID()}.png`;
    for (let i = 0; i < 4; i++) {
      const topicId = Number(conn.prepare(`INSERT INTO topics(title,category,status,created_at)
        VALUES ('예금 조건 확인',?,'scheduled',${SQL_NOW})`).run(CATEGORY_OPTIONS[0]).lastInsertRowid);
      const draftId = Number(conn.prepare(`INSERT INTO drafts(topic_id,title,body_md,tags,meta_description,tistory_category,generated_at,updated_at)
        VALUES (?,'예금 조건 확인','예금의 적용 금리는 가입 시점의 약관에서 확인한다.','','',?,${SQL_NOW},${SQL_NOW})`)
        .run(topicId, CATEGORY_OPTIONS[0]).lastInsertRowid);
      attachEvidenceForFixture(draftId);
      const imageDir = path.join(root, "thumbnails", String(draftId));
      for (const dir of [path.join(root, "thumbnails"), imageDir]) {
        if (!await fs.stat(dir).catch(() => null)) { await fs.mkdir(dir); createdDirs.push(dir); }
      }
      const file = path.join(imageDir, fileName);
      await fs.writeFile(file, image, { flag: "wx" });
      files.push(file);
      conn.prepare(`INSERT INTO draft_body_images(draft_id,payload,generated_at) VALUES (?,?,${SQL_NOW})`)
        .run(draftId, JSON.stringify({ images: [{ sectionIndex: -1, status: "done", imageUrl: `/api/drafts/${draftId}/thumbnails/images/${fileName}` }] }));
      scheduleIds.push(Number(conn.prepare(`INSERT INTO publish_schedules(draft_id,scheduled_at,slot_kind,status,created_at)
        VALUES (?,'2030-01-02 10:00:00','morning','pending',${SQL_NOW})`).run(draftId).lastInsertRowid));
    }

    // 실제 워커와 job/이력을 실행하되 계정·브라우저·복구 공급자는 전부 주입한다.
    for (const mode of ["before", "recovery-cancel", "after-success", "gap", "early-stop", "error", "success", "owner"] as const) {
      conn.exec("SAVEPOINT publication_status_case");
      let published = 0;
      let sessions = 0;
      let waited = false;
      let realSummary: WorkerSummary | undefined;
      const ownerMessage = "추천·생성 단계 완료";
      const ownerId = mode === "owner" ? startRunNow({ kind: "publish", trigger: "auto" }) : undefined;
      if (ownerId) appendRunLog(ownerId, ownerMessage);
      const result = startPublishJob(ownerId ? { historyId: ownerId } : undefined, {
        recover: async () => forbidden("초기 원고 복구"),
        register: async (hooks, options) => {
          realSummary = await runScheduledRegistrations({ ...hooks, onBatchStart: (batch) => {
            hooks?.onBatchStart?.(batch);
            if (mode === "before") assert.equal(cancelPublishJob(), true);
          } }, options, {
            blogId: () => "publication-status-fixture",
            ensureSession: async () => {
              sessions++;
              return { ok: mode !== "error" && !(mode === "early-stop" && sessions > 1), message: "테스트 세션 확인", reloggedIn: false };
            },
            backfill: async () => ({ pending: 0, filled: 0, unmatched: 0, ran: false }),
            resolveCategory: () => ({ categoryNo: 1, matched: true, reason: "테스트 매핑" }),
            recover: async (draftId, options) => {
              options?.onStep?.("이미지 준비 확인");
              if (mode === "recovery-cancel") { cancelPublishJob(); throw new Error("복구 취소"); }
              return { status: "ready", draftId, topicId: 0, reasons: [], wasRepaired: false, recovered: false, imagesReady: true };
            },
            wait: async () => { waited = true; if (mode === "gap") cancelPublishJob(); },
            publish: async (input) => {
              published++;
              input.onStep?.("focus-body-end");
              input.onStep?.("type-related-urls");
              if (mode === "after-success") cancelPublishJob();
              if (mode === "early-stop") return { ok: false, lastStep: "navigate", error: "로그인 만료 테스트" };
              return { ok: true, lastStep: "wait-post-url", url: `https://blog.naver.com/${input.blogId}/${published}` };
            },
          });
          return realSummary;
        },
      });
      assert.equal(result.created, true);
      assert.ok(result.job);
      // 기존 작업에 붙을 때 별도 이력을 만들거나 기존 소유자를 바꾸지 않는다.
      const historyCount = conn.prepare("SELECT COUNT(*) AS n FROM auto_run_history").get();
      const attached = startPublishJob();
      assert.equal(attached.created, false);
      assert.equal(attached.job, result.job);
      assert.deepEqual(conn.prepare("SELECT COUNT(*) AS n FROM auto_run_history").get(), historyCount);
      const event = await waitForJobFinal(result.job, { rejectOnError: false, rejectOnCancel: false });
      const cancelled = ["before", "recovery-cancel", "after-success", "gap"].includes(mode);
      const untouched = mode === "before" || mode === "recovery-cancel" || mode === "error";
      assert.equal(event.type, cancelled ? "cancelled" : mode === "error" ? "error" : "done");
      assert.equal(result.job.status, event.type);
      const summary = (event.type === "done" ? event.data : (event.data as { summary: WorkerSummary }).summary) as WorkerSummary;
      assert.equal(summary.total, 3);
      assert.equal(summary.deferred, 1);
      assert.equal(summary.remaining, untouched ? 3 : cancelled || mode === "early-stop" ? 2 : 0);
      assert.equal(summary.success, cancelled && !untouched ? 1 : mode === "success" || mode === "owner" ? 3 : 0);
      assert.equal(summary.failed, mode === "early-stop" ? 1 : 0);
      if (mode !== "error") assert.deepEqual(realSummary, summary, "실제 워커의 반환값에도 미처리 수가 있어야 합니다.");
      if (mode === "before" || mode === "recovery-cancel") assert.equal(sessions + published, 0);
      if (mode === "gap") assert.equal(waited, true);
      const states = scheduleIds.map((id) => (conn.prepare("SELECT status FROM publish_schedules WHERE id=?").get(id) as { status: string }).status);
      assert.equal(states.at(-1), "pending", "상한 초과분은 항상 보존합니다.");
      assert.equal(states.filter((status) => status === "submitted").length, summary.success);
      assert.equal(states.filter((status) => status === "pending").length, summary.remaining! + summary.deferred);
      assert.equal(currentNaverOperation(), undefined);
      let record = latestRun("publish")!;
      if (ownerId) {
        assert.equal(record.id, ownerId);
        assert.equal(record.status, "running", "자동 운전 소유 이력은 발행 job이 마감하지 않습니다.");
        assert.equal(record.finishedAt, null);
        assert.ok(record.log.some((line) => line.message === ownerMessage));
        appendRunLog(ownerId, "자동 운전 마감");
        finishRun(ownerId, { status: "success" });
        record = latestRun("publish")!;
      } else {
        assert.equal(record.status, cancelled ? "cancelled" : mode === "error" ? "failed" : mode === "early-stop" ? "warn" : "success");
        assert.ok(record.finishedAt);
      }
      assert.equal(record.done, summary.success);
      assert.ok(record.log.some((line) => /예약 등록 (종료|취소|중단):/.test(line.message)));
      assert.ok(!record.log.some((line) => /focus-body-end|type-related-urls/.test(line.message)), "SE3 세부 조작은 영구 로그에 넣지 않습니다.");
      if (waited) assert.ok(record.log.some((line) => /다음 등록까지/.test(line.message)));
      if (published) assert.ok(record.log.some((line) => /자동 복구:/.test(line.message)));
      if (cancelled) assert.ok(record.log.some((line) => /취소 요청/.test(line.message)));
      const replay = await publishSseResponse(new Request("http://localhost/test"), result.job).text();
      assert.match(replay, new RegExp(`event: ${event.type}`));
      assert.match(replay, /"remaining":/);
      const html = renderToStaticMarkup(createElement(PublishSummaryPanel, {
        summary, finalStatus: event.type as "done" | "error" | "cancelled", onClose() {},
      }));
      assert.match(html, /공개 완료가 아닙니다/);
      assert.match(html, /미처리/);
      if (cancelled) { assert.match(html, /예약 등록 취소/); assert.doesNotMatch(html, /text-ok-fg|border-ok/); }
      if (mode === "error") { assert.match(html, /예약 등록 중단: 오류/); assert.match(html, /role="alert"/); }
      removeJob(result.job.key);
      conn.exec("ROLLBACK TO publication_status_case; RELEASE publication_status_case");
    }

    // 예약이 없는 검토 완료 세 편: 준비 전·한 편 준비 후·준비 중 취소도 대상에서 사라지지 않는다.
    for (const pending of [0, 1]) {
      for (const mode of ["before-first", "after-one", "during-first", "held-first"] as const) {
        conn.exec("SAVEPOINT publication_preparation_case");
        const prepIds = scheduleIds.slice(0, 3).map((id) => (conn.prepare("SELECT draft_id FROM publish_schedules WHERE id=?").get(id) as { draft_id: number }).draft_id);
        for (const draftId of prepIds) {
          conn.prepare("DELETE FROM publish_schedules WHERE draft_id=?").run(draftId);
          conn.prepare("UPDATE topics SET status='review_done' WHERE id=(SELECT topic_id FROM drafts WHERE id=?)").run(draftId);
        }
        if (!pending) conn.prepare("DELETE FROM topics WHERE id=(SELECT topic_id FROM drafts WHERE id=(SELECT draft_id FROM publish_schedules WHERE id=?))").run(scheduleIds[3]);
        const draftsBefore = conn.prepare("SELECT * FROM drafts ORDER BY id").all();
        const schedulesBefore = conn.prepare("SELECT * FROM publish_schedules ORDER BY id").all();
        let recoveryCalls = 0;
        let workStarted = 0;
        let release = () => {};
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const result = startPublishJob(undefined, {
          recover: async (draftId, options) => {
            recoveryCalls++;
            if (mode === "before-first") await Promise.resolve();
            if (recoveryCalls === 2) cancelPublishJob();
            options?.signal?.throwIfAborted();
            workStarted++;
            if (mode === "during-first") {
              await gate;
              options?.signal?.throwIfAborted();
            }
            return { status: mode === "held-first" ? "held" : "ready", draftId, topicId: 0,
              reasons: mode === "held-first" ? ["명시적 자료 보류"] : [], wasRepaired: false, recovered: false, imagesReady: true };
          },
          register: (hooks, options) => runScheduledRegistrations(hooks, options, {
            recover: async () => forbidden("취소 뒤 워커 복구"),
            ensureSession: async () => forbidden("취소 뒤 세션 확인"),
            publish: async () => forbidden("취소 뒤 등록"),
            backfill: async () => forbidden("취소 뒤 백필"),
            blogId: () => forbidden("취소 뒤 계정 조회"),
          }),
        });
        assert.ok(result.job);
        if (mode === "before-first" || mode === "during-first") {
          assert.equal(latestRun("publish")!.target, 3, "준비 중에도 선택 대상 세 편을 기록합니다.");
          assert.equal(cancelPublishJob(), true);
          release();
        }
        const final = await waitForJobFinal(result.job, { rejectOnCancel: false, rejectOnError: false });
        assert.equal(final.type, "cancelled");
        const summary = (final.data as { summary: WorkerSummary }).summary;
        const held = mode === "held-first" ? 1 : 0;
        assert.equal(workStarted, mode === "before-first" ? 0 : 1);
        assert.equal(recoveryCalls, mode === "after-one" || mode === "held-first" ? 2 : 1);
        assert.equal(summary.total, 3 + pending);
        assert.equal(summary.preparationRemaining, 3 - held);
        assert.equal(summary.held, held);
        assert.equal(summary.remaining, pending, "워커 미처리는 이미 선택한 예약만 셉니다.");
        assert.equal(summary.deferred, 0);
        assert.equal(summary.success + summary.failed, 0);
        assert.equal(summary.total, summary.held + summary.remaining! + summary.preparationRemaining!);
        assert.deepEqual(summary.heldItems.map((item) => item.draftId), held ? [prepIds[0]] : []);
        assert.deepEqual(conn.prepare("SELECT * FROM drafts ORDER BY id").all(), draftsBefore);
        assert.deepEqual(conn.prepare("SELECT * FROM publish_schedules ORDER BY id").all(), schedulesBefore);
        const history = latestRun("publish")!;
        assert.equal(history.status, "cancelled");
        assert.equal(history.target, 3 + pending);
        assert.equal(history.done, 0);
        assert.match(history.message!, new RegExp(`예약 배정 전 대기 ${3 - held}건`));
        const html = renderToStaticMarkup(createElement(PublishSummaryPanel, { summary, finalStatus: "cancelled", onClose() {} }));
        assert.match(html, /예약 등록 취소/);
        assert.match(html, new RegExp(`예약 배정 전 대기 ${3 - held}건`));
        assert.match(html, new RegExp(`대상 ${3 + pending}건`));
        assert.doesNotMatch(html, /text-ok-fg|border-ok/);
        const board = renderToStaticMarkup(createElement(AutoRunBoard, { status: autoRunStatus(), error: null }));
        assert.match(board, new RegExp(`등록 0/${3 + pending}개`));
        assert.match(board, new RegExp(`예약 배정 전 대기 ${3 - held}건`));
        assert.equal(currentNaverOperation(), undefined);
        removeJob(result.job.key);
        conn.exec("ROLLBACK TO publication_preparation_case; RELEASE publication_preparation_case");
      }
    }

    // 자동 운전의 실제 note/finish 경로도 발행 로그 뒤에 새 안내 한 줄만 추가한다.
    const { runAutopilotOnce } = await import("../src/lib/autopilot");
    const childMessages = Array.from({ length: 65 }, (_, index) => `발행 자식 로그 ${index}`);
    const ownerFinal = "자동 운전 마지막 안내";
    await runAutopilotOnce({}, {
      suggest: async () => [], generate: async () => 0,
      recover: async () => forbidden("자동 운전 실제 복구"),
      promote: async () => ({ promoted: 0, held: 0, repaired: 0 }),
      publish: async (historyId) => {
        for (let i = 0; i < 60; i++) appendRunLog(historyId, `소유자 앞 단계 ${i}`);
        for (const message of childMessages) appendRunLog(historyId, message);
        return { status: "cancelled", summary: null, reason: ownerFinal };
      },
    });
    assert.deepEqual(latestRun("publish")!.log.map((line) => line.message), [...childMessages.slice(-59), ownerFinal]);
    assert.equal(latestRun("publish")!.status, "cancelled");

    // 로그 생략은 보존, 명시적인 null은 삭제. set은 교체이고 append는 같은 문구도 새 사건이다.
    const id = startRunNow({ kind: "publish", trigger: "manual" });
    appendRunLog(id, "복구 후 등록 대기");
    const log = latestRun("publish")!.log;
    finishRun(id, { status: "cancelled" });
    assert.deepEqual(latestRun("publish")!.log, log);
    finishRun(id, { status: "failed", log: null });
    assert.deepEqual(latestRun("publish")!.log, []);
    appendRunLog(id, "동일한 새 안내");
    appendRunLog(id, "동일한 새 안내");
    assert.equal(latestRun("publish")!.log.length, 2);
    const replacement = [{ at: "09:00:00", message: "명시적 교체" }];
    setRunLog(id, replacement);
    assert.deepEqual(latestRun("publish")!.log, replacement);
    setRunLog(id, []);
    assert.deepEqual(latestRun("publish")!.log, []);
    for (let i = 0; i < 80; i++) appendRunLog(id, `${i}: ${"x".repeat(2000)}`);
    assert.equal(latestRun("publish")!.log.length, 60);
    assert.ok(latestRun("publish")!.log.every((line) => line.message.length <= 1000));

    // 과거 실행·자정 경계·실패·보류는 같은 현황 응답과 실제 React 출력으로 확인한다.
    for (const status of ["failed", "warn", "cancelled", "success"] as const) {
      finishRun(id, { status, message: status === "warn" ? "자료 확인 보류 1건, 등록 2건" : "종료 사유", counts: { target: 3, visited: null, done: 2 } });
      conn.prepare("UPDATE auto_run_history SET run_date='2026-09-19', started_at='2026-09-19 23:59:00', finished_at='2026-09-20 00:01:00' WHERE id=?").run(id);
      const payload = autoRunStatus();
      const publish = payload.runs.find((run) => run.kind === "publish")!;
      assert.equal(publish.last!.runDate, "2026-09-19");
      assert.equal(publish.countNoun, "등록");
      const html = renderToStaticMarkup(createElement(AutoRunBoard, { status: { ...payload, today: "2026-09-20" }, error: null }));
      assert.match(html, /오늘 종료한 자동화 1개/);
      assert.match(html, /2026-09-19 23:59/);
      assert.match(html, /00:01/);
      assert.match(html, /등록 2\/3개/);
      if (status === "warn") { assert.match(html, /확인 필요/); assert.match(html, /자료 확인 보류 1건/); assert.doesNotMatch(html, /일부 실패/); }
      const old = renderToStaticMarkup(createElement(AutoRunBoard, { status: { ...payload, today: "2026-09-21" }, error: null }));
      assert.match(old, /오늘 종료한 자동화 0개/);
      assert.match(old, /2026-09-20 00:01/);
      assert.match(renderToStaticMarkup(createElement(AutoRunHistory, { run: publish })), /실행일 2026-09-19/);
    }
    assert.equal(clockLabel("2026-09-19 23:59:00", "2026-09-20"), "2026-09-19 23:59");
    assert.equal(publishStepLabel("focus-body-end"), "관련글을 넣을 본문 끝으로 이동");
    assert.equal(publishStepLabel("type-related-urls"), "관련글 링크 입력");
    for (const step of ["자동 복구: 이미지 준비 확인", "다음 등록까지 30초 대기", "unknown-step"]) {
      assert.equal(publishStepPercent(step, 0.65), 0.65);
      assert.equal(publishStepPercent(step), 0);
    }
    assert.ok(publishStepPercent("type-related-urls") > publishStepPercent("focus-body-end"));

    // 늦게 시작된 작업은 기존 폴링의 성공 이벤트로 GET attach만 한다. 별도 폴링·POST는 금지한다.
    const boardSource = await fs.readFile("src/app/auto-run-board.tsx", "utf8");
    const controlSource = await fs.readFile("src/app/home/publish-control.tsx", "utf8");
    assert.match(boardSource, /new CustomEvent\("studio:auto-run-status", \{ detail: data \}\)/);
    const attachSource = controlSource.slice(controlSource.indexOf("const attach = async"), controlSource.indexOf("async function publish()"));
    assert.match(attachSource, /requestRef\.current \|\| consumingRef\.current/);
    assert.match(attachSource, /method: "GET"/);
    assert.match(attachSource, /run\.kind === "publish" && run\.state === "running"/);
    assert.match(attachSource, /addEventListener\("studio:auto-run-status"/);
    assert.match(attachSource, /removeEventListener\("studio:auto-run-status"/);
    assert.doesNotMatch(attachSource, /POST|preflight|setInterval/);
    assert.doesNotMatch(controlSource, /setInterval|useAutoRunStatus\(/);
    assert.match(controlSource, /setFinalStatus\(type\)/);
    assert.match(controlSource, /import type \{ WorkerSummary \}/);
    assert.deepEqual(unexpected, []);
  } finally {
    globalThis.fetch = originalFetch;
    assert.equal(runningPublishJob(), undefined, "종료 확인 전에는 격리 DB를 되돌릴 수 없습니다.");
    conn.exec("ROLLBACK TO publication_status_tests; RELEASE publication_status_tests");
    for (const file of files) await fs.rm(file);
    for (const dir of createdDirs.reverse()) await fs.rmdir(dir);
    assert.deepEqual(snapshot(), before);
  }
}
