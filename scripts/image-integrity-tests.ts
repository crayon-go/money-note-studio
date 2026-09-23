import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { runInNewContext } from "node:vm";
import { db, type BodyImage, type BodyImagesPayload } from "../src/lib/db";
import { dataPath } from "../src/lib/data-path";
import { imageFileIsUsable, imagePayloadIssues } from "../src/lib/draft-image-integrity";
import { reviewCompletionIssues, reviewCompletionIssuesAsync } from "../src/lib/topic-state";
import { inspectDraftForPublicationAsync, prepareDraftForPublicationAsync } from "../src/lib/content-repair";
import { stageRecoveryImages } from "../src/lib/recovery-candidate";
import { recoveryImageSourceKey, type RecoveryCandidate } from "../src/lib/recovery-model";
import { startImageGeneration, targetSections } from "../src/lib/image-generation";
import { listTopicsAsync } from "../src/lib/topics-query";
import { promoteReviewToDone } from "../src/lib/autopilot";
import { revertScheduledTopics } from "../src/lib/schedule-revert";
import { runScheduledRegistrations } from "../src/lib/naver-worker";
import { startPublishJob } from "../src/lib/publish-job";
import { SQL_NOW, kstStamp } from "../src/lib/kst";
import { setSetting } from "../src/lib/settings-store";
import { removeJob, waitForJobFinal } from "../src/lib/job-registry";
import { PATCH as review } from "../src/app/api/topics/[id]/route";
import { GET as preflight } from "../src/app/api/publish/preflight/route";
import { attachEvidenceForFixture } from "./evidence-fixture-store";
import { TINY_PNG } from "./image-fixture";

// 실제 파일 디코딩과 운영 게이트를 실행하되 임시 DB·오프라인 공급자만 사용한다.
export async function runImageIntegrityTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR);
  const root = await fs.realpath(dataPath());
  const temporary = await fs.realpath(os.tmpdir());
  assert.ok(root.startsWith(`${temporary}${path.sep}`));
  assert.notEqual(root, path.resolve("data"));
  const conn = db();
  assert.equal(await fs.realpath(conn.name), path.join(root, "studio.db"));
  const editorSource = await fs.readFile(path.resolve("src/app/edit/[id]/page.tsx"), "utf8");
  const lockedExpression = editorSource.match(/const editingLocked = ([^;]+);/)?.[1];
  assert.ok(lockedExpression);
  for (const status of ["review", "review_done", "scheduled", "published"]) {
    assert.equal(runInNewContext(lockedExpression, { draft: { topic_status: status, evidence_locked: 0 } }),
      status === "scheduled" || status === "published");
  }
  assert.equal(runInNewContext(lockedExpression, { draft: { topic_status: "review", evidence_locked: 1 } }), true);
  const contentLockedExpression = editorSource.match(/const contentLocked = ([^;]+);/)?.[1];
  assert.ok(contentLockedExpression);
  for (const editingLocked of [false, true]) for (const completing of [false, true])
    for (const imgGenerating of [false, true]) for (const active of [false, true]) {
    const context = { editingLocked, completing, imgGenerating, imgRegen: new Set(), draft: { recoverySummary: { active } } };
    assert.equal(runInNewContext(contentLockedExpression, context), editingLocked || completing || imgGenerating || active);
  }
  assert.match(editorSource, /readOnly=\{contentLocked\}/);
  assert.match(editorSource, /disabled=\{contentLocked \|\| recovering \|\| editableDraftKey/);
  assert.match(editorSource, /실제 네이버에 올린 당시의 사진 수·서식과 다를 수 있습니다/);
  const directories: string[] = [];
  const originalFetch = globalThis.fetch;
  let externalCalls = 0;
  const denied = async (): Promise<never> => { externalCalls++; throw new Error("이미지 무결성 테스트 외부 호출 금지"); };
  const title = "예금 조건 확인";
  const body = Array.from({ length: 8 }, (_, i) => `${i}번째 안내는 ${"금융회사에서 신청 서류와 가입 조건을 확인한다. ".repeat(16)}`).join("\n\n");
  const category = "금융·재테크::예적금·파킹통장";
  const slots = targetSections(body);
  assert.ok(slots.length >= 3);
  const sourceKey = recoveryImageSourceKey(title, body);
  const url = (id: number, name: string) => `/api/drafts/${id}/thumbnails/images/${name}`;
  const file = (image: BodyImage) => dataPath("thumbnails", image.imageUrl!.split("/")[3], image.imageUrl!.split("/").at(-1)!);
  const stored = (id: number) => JSON.parse((conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(id) as { payload: string }).payload) as BodyImagesPayload;
  const store = (id: number, payload: BodyImagesPayload) => conn.prepare(`INSERT INTO draft_body_images(draft_id,payload,generated_at)
    VALUES (?,?,${SQL_NOW}) ON CONFLICT(draft_id) DO UPDATE SET payload=excluded.payload`).run(id, JSON.stringify(payload));
  async function image(id: number, sectionIndex: number, bytes: Buffer = TINY_PNG): Promise<BodyImage & { imageUrl: string }> {
    const name = `${randomUUID()}.png`;
    await fs.writeFile(dataPath("thumbnails", String(id), name), bytes, { flag: "wx" });
    return { sectionIndex, heading: "", status: "done", imageUrl: url(id, name) };
  }
  async function fixture(topicId?: number) {
    const id = topicId ?? Number(conn.prepare(`INSERT INTO topics(title,category,status,created_at)
      VALUES (?,?,'review',${SQL_NOW})`).run(title, category).lastInsertRowid);
    const draftId = Number(conn.prepare(`INSERT INTO drafts(topic_id,title,body_md,generated_at,updated_at)
      VALUES (?,?,?,${SQL_NOW},${SQL_NOW})`).run(id, title, body).lastInsertRowid);
    attachEvidenceForFixture(draftId);
    const directory = dataPath("thumbnails", String(draftId));
    assert.equal(await fs.stat(directory).then(() => true, () => false), false);
    await fs.mkdir(directory, { recursive: true });
    directories.push(directory);
    const images = [];
    for (const slot of slots) images.push(await image(draftId, slot.sectionIndex));
    store(draftId, { sourceKey, images, generatedAt: new Date().toISOString() });
    return { topicId: id, draftId, directory };
  }
  const databaseSnapshot = () => ["topics", "drafts", "draft_body_images", "publish_schedules", "recovery_sessions", "operation_logs", "account_events", "settings"]
    .map((table) => conn.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  conn.exec("SAVEPOINT image_integrity_tests");
  globalThis.fetch = denied;
  try {
    conn.prepare("DELETE FROM topics").run();
    setSetting("recovery_per_run", "0");
    setSetting("publish_register_per_run", "1");
    const item = await fixture();
    const payload = stored(item.draftId);
    for (const bytes of [TINY_PNG, await sharp(TINY_PNG).jpeg().toBuffer(), await sharp(TINY_PNG).webp().toBuffer()]) {
      const valid = await image(item.draftId, -1, bytes);
      assert.equal(await imageFileIsUsable(valid.imageUrl!, item.draftId), true);
    }
    for (const bytes of [Buffer.from("test image"), TINY_PNG.subarray(0, 24), TINY_PNG.subarray(0, -12),
      (await sharp(TINY_PNG).jpeg().toBuffer()).subarray(0, -2),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>')]) {
      const corrupt = await image(item.draftId, -1, bytes);
      assert.equal(await imageFileIsUsable(corrupt.imageUrl!, item.draftId), false);
    }
    const good = payload.images[0];
    await fs.symlink(file(good), path.join(item.directory, "linked.png"));
    await fs.mkdir(path.join(item.directory, "directory.png"));
    for (const invalid of [url(item.draftId, "linked.png"), url(item.draftId, "directory.png"), url(item.draftId, "missing.png"),
      url(item.draftId, "../outside.png"), url(item.draftId, "%2e%2e%2foutside.png"), `${good.imageUrl}?x=1`,
      `https://example.invalid${good.imageUrl}`, file(good), url(item.draftId, "..")]) {
      assert.equal(await imageFileIsUsable(invalid, item.draftId), false, invalid);
    }
    assert.equal(await imageFileIsUsable(good.imageUrl!, item.draftId + 1), false);
    assert.equal(await imageFileIsUsable(good.imageUrl!, Number.NaN), false);
    assert.deepEqual(await imagePayloadIssues(item.draftId, undefined), [], "파일 검사만 하며 필수 슬롯은 기존 게이트가 검사한다.");
    assert.deepEqual(await imagePayloadIssues(item.draftId, payload), []);
    assert.deepEqual(await reviewCompletionIssuesAsync(item.topicId), []);
    const duplicate = { ...payload, images: [...payload.images, payload.images[0]] };
    assert.match((await imagePayloadIssues(item.draftId, duplicate)).join(" "), /중복/);
    const normalized = await stageRecoveryImages({ draftId: item.draftId, topicId: item.topicId,
      candidate: { title, bodyMd: body, tags: "", metaDescription: "", choices: "{}",
        topic: { title, keyword: null, category, recommendation_context: null } },
      previous: duplicate, signal: new AbortController().signal }, { generate: denied });
    assert.deepEqual(normalized.images, payload.images, "정상 파일은 다시 만들지 않고 중복 자리만 정리한다");

    const broken = payload.images[1];
    await fs.writeFile(file(broken), TINY_PNG.subarray(0, -12));
    assert.deepEqual(reviewCompletionIssues(item.topicId), [], "동기 계약은 구조 검사로 유지한다.");
    const before = databaseSnapshot();
    const filesBefore = await fs.readdir(item.directory);
    assert.ok((await reviewCompletionIssuesAsync(item.topicId)).some((issue) => /이미지.*읽을 수/.test(issue)));
    assert.equal((await inspectDraftForPublicationAsync(item.draftId)).status, "held");
    assert.equal((await listTopicsAsync()).find((row) => row.id === item.topicId)?.workflow?.state, "held");
    conn.prepare("UPDATE topics SET status='review_done' WHERE id=?").run(item.topicId);
    assert.equal((await listTopicsAsync()).find((row) => row.id === item.topicId)?.workflow?.state, "held");
    const preflightBefore = databaseSnapshot();
    const response = await preflight();
    const report = await response.json() as { items: { draft_id: number; preparation: string; images: { missingBody: number } }[] };
    assert.equal(report.items.find((row) => row.draft_id === item.draftId)?.preparation, "held");
    assert.equal(report.items.find((row) => row.draft_id === item.draftId)?.images.missingBody, 1);
    assert.deepEqual(databaseSnapshot(), preflightBefore, "사전 점검은 이미지·복구·예약을 변경하지 않는다.");
    conn.prepare("UPDATE topics SET status='review' WHERE id=?").run(item.topicId);
    assert.deepEqual(databaseSnapshot(), before);
    assert.deepEqual(await fs.readdir(item.directory), filesBefore);
    assert.deepEqual(await fs.readFile(file(broken)), TINY_PNG.subarray(0, -12));
    const approval = await review(new Request("http://localhost/api/topics/test", { method: "PATCH", body: JSON.stringify({ status: "review_done" }) }),
      { params: Promise.resolve({ id: String(item.topicId) }) });
    assert.equal(approval.status, 422);
    assert.deepEqual(await promoteReviewToDone(), { promoted: 0, held: 1, repaired: 0 });

    conn.prepare("UPDATE topics SET status='review_done' WHERE id=?").run(item.topicId);
    const publish = startPublishJob({}, {
      recover: async (draftId) => ({ draftId, topicId: item.topicId, status: "ready", reasons: [], recovered: false, wasRepaired: false, imagesReady: true }),
      register: async () => {
        assert.equal(conn.prepare("SELECT 1 FROM publish_schedules WHERE status='pending'").get(), undefined);
        return { total: 0, success: 0, failed: 0, held: 0, repaired: 0, deferred: 0, heldItems: [] };
      },
    });
    assert.ok(publish.job);
    const publication = await waitForJobFinal(publish.job);
    assert.equal((publication.data as { held: number }).held, 1, "복구가 ready를 반환해도 발행 job이 파일을 직접 확인한다.");
    removeJob(publish.job.key);
    conn.prepare("UPDATE topics SET status='review' WHERE id=?").run(item.topicId);

    // 같은 원고의 정상 슬롯 전체를 남기고 손상 슬롯만 다시 만든다.
    const candidate: RecoveryCandidate = { title, bodyMd: body, tags: "", metaDescription: "", choices: "{}",
      topic: { title, keyword: null, category, recommendation_context: null } };
    for (const previous of [payload, { ...payload, sourceKey: "old-content", preparation: { ...payload, sourceKey } }]) {
      const calls: number[] = [];
      const checkpoints: BodyImagesPayload[] = [];
      const repaired = await stageRecoveryImages({ draftId: item.draftId, topicId: item.topicId, candidate, previous,
        signal: new AbortController().signal, checkpoint: async (value) => { checkpoints.push(value); },
      }, { resolveScenes: () => () => undefined, generate: async (_context, index) => { calls.push(index); return image(item.draftId, index); } });
      assert.deepEqual(calls, [broken.sectionIndex]);
      assert.deepEqual(await imagePayloadIssues(item.draftId, repaired), []);
      for (const checkpoint of checkpoints) assert.deepEqual(checkpoint.images.filter((entry) => entry.sectionIndex !== broken.sectionIndex),
        payload.images.filter((entry) => entry.sectionIndex !== broken.sectionIndex));
      assert.deepEqual(previous.images, payload.images);
    }
    const failed = await stageRecoveryImages({ draftId: item.draftId, topicId: item.topicId, candidate, previous: payload,
      signal: new AbortController().signal }, { resolveScenes: () => () => undefined,
      generate: async (_context, index) => image(item.draftId, index, Buffer.from("test image")) });
    assert.equal(failed.images.find((entry) => entry.sectionIndex === broken.sectionIndex)?.status, "failed");
    const calls: number[] = [];
    const generated = startImageGeneration(item.draftId, { generate: async function* (context, pending) {
      for (const slot of pending) { calls.push(slot.sectionIndex); yield await image(context.draftId, slot.sectionIndex); }
    } });
    assert.ok(generated.ok);
    await generated.job.meta.completion;
    removeJob(generated.job.key);
    assert.deepEqual(calls, [broken.sectionIndex]);
    assert.deepEqual(stored(item.draftId).images.filter((entry) => entry.sectionIndex !== broken.sectionIndex),
      payload.images.filter((entry) => entry.sectionIndex !== broken.sectionIndex));
    assert.deepEqual(await reviewCompletionIssuesAsync(item.topicId), []);
    assert.equal((await prepareDraftForPublicationAsync(item.draftId)).status, "ready");
    const approved = await review(new Request("http://localhost/api/topics/test", { method: "PATCH", body: JSON.stringify({ status: "review_done" }) }),
      { params: Promise.resolve({ id: String(item.topicId) }) });
    assert.equal(approved.status, 200);
    conn.prepare("UPDATE topics SET status='review' WHERE id=?").run(item.topicId);
    assert.deepEqual(await promoteReviewToDone(), { promoted: 1, held: 0, repaired: 0 });

    // 최신 초안이 정상이어도 예약한 이전 초안의 대표 이미지가 손상됐으면 로그인 전에 보류한다.
    await fs.writeFile(file(good), Buffer.from("test image"));
    const newer = await fixture(item.topicId);
    conn.prepare("UPDATE topics SET status='scheduled' WHERE id=?").run(item.topicId);
    conn.prepare(`INSERT INTO publish_schedules(draft_id,scheduled_at,slot_kind,status,created_at)
      VALUES (?,?,'morning','pending',${SQL_NOW})`).run(item.draftId, kstStamp(new Date(Date.now() + 3_600_000)));
    assert.deepEqual(await reviewCompletionIssuesAsync(item.topicId, newer.draftId), []);
    const scheduled = (await listTopicsAsync()).find((row) => row.id === item.topicId)!;
    assert.equal(scheduled.draft_id, item.draftId);
    assert.equal(scheduled.workflow?.tone, "warn");
    const summary = await runScheduledRegistrations({}, {}, { ensureSession: denied, publish: denied, backfill: denied,
      recover: async (draftId) => ({ draftId, topicId: item.topicId, status: "ready", reasons: [], recovered: false, wasRepaired: false, imagesReady: true }) });
    assert.equal(summary.success, 0);
    assert.equal(summary.held, 1);
    assert.equal(summary.heldItems[0].draftId, item.draftId);
    assert.equal(externalCalls, 0);

    // 예약을 취소할 때도 손상된 최신 사진을 검토 완료로 승격하지 않는다.
    await fs.writeFile(file(stored(newer.draftId).images[0]), Buffer.from("test image"));
    conn.prepare("UPDATE topics SET status='scheduled' WHERE id=?").run(item.topicId);
    const reverted = await revertScheduledTopics([item.topicId]);
    assert.equal(reverted.restored[0].status, "review");
    assert.ok(reverted.restored[0].reasons.some((reason) => /이미지.*읽을 수/.test(reason)));
  } finally {
    globalThis.fetch = originalFetch;
    conn.exec("ROLLBACK TO image_integrity_tests; RELEASE image_integrity_tests");
    for (const directory of directories) await fs.rm(directory, { recursive: true, force: true });
  }
}
