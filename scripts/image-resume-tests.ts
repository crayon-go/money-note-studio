import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import type { BodyImage, BodyImagesPayload } from "../src/lib/db";
import type { ImageContext, ImageSection } from "../src/lib/thumbnails";

type TestGenerate = (context: ImageContext, sections: ImageSection[]) => AsyncGenerator<BodyImage>;

// 메인 러너의 임시 DB와 savepoint만 사용한다. 이미지 공급자는 전부 오프라인 대역이다.
export async function runImageResumeTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  const dataDir = process.env.NAVER_BLOG_DATA_DIR;
  assert.ok(dataDir && path.isAbsolute(dataDir));
  const temporary = await fs.realpath(os.tmpdir());
  const parent = await fs.realpath(path.dirname(dataDir));
  assert.ok(parent === temporary || parent.startsWith(`${temporary}${path.sep}`));
  await fs.mkdir(dataDir, { recursive: true });
  const root = await fs.realpath(dataDir);
  assert.ok(root.startsWith(`${temporary}${path.sep}`));
  assert.notEqual(root, path.resolve("data"));
  const { db } = await import("../src/lib/db");
  const conn = db();
  assert.equal(await fs.realpath(conn.name), path.join(root, "studio.db"));
  const { SQL_NOW } = await import("../src/lib/kst");
  const { startImageGeneration, targetSections, mergePartialImages, imageGenerationSourceKey } = await import("../src/lib/image-generation");
  const { recoveryImageSourceKey } = await import("../src/lib/recovery-model");
  const { currentDraftImageOperation, tryAcquireDraftImageLock } = await import("../src/lib/draft-image-lock");
  const { removeJob, jobKey } = await import("../src/lib/job-registry");
  const { loadSceneRoleResolver } = await import("../src/lib/image-scene-roles");
  const { planBodyScenes } = await import("../src/lib/body-shot-plan");
  const { setSetting } = await import("../src/lib/settings-store");
  const title = "예금 적용 조건 비교";
  const body = Array.from({ length: 8 }, (_, index) =>
    `${index}번째 자료는 ${"금융회사별 예금 조건을 비교하고 해지 때의 불이익과 신청 절차를 확인한다. ".repeat(10)}`.trim()).join("\n\n");
  const slots = targetSections(body);
  assert.ok(slots.length >= 4);
  assert.deepEqual(slots.slice(1).map((slot) => slot.sceneRole), [...planBodyScenes(body).values()]);
  assert.ok(targetSections(body, () => undefined).every((slot) => slot.sceneRole === undefined), "명시적 해석기에 기본 계획을 덮어쓰지 않는다.");
  const injected = { ...planBodyScenes(body).values().next().value!, subject: "주입한 피사체" };
  assert.ok(targetSections(body, () => injected).slice(1).every((slot) => slot.sceneRole === injected));
  const key = recoveryImageSourceKey(title, body);
  const ids: number[] = [];
  const directories: string[] = [];
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toBuffer();
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  const snapshot = () => ["topics", "drafts", "draft_body_images", "publish_schedules", "operation_logs", "settings", "sqlite_sequence"]
    .map((table) => conn.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  const thumbnailRoot = path.join(root, "thumbnails");
  const hadThumbnailRoot = await fs.stat(thumbnailRoot).then(() => true, () => false);

  const raw = (id: number) => (conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(id) as { payload: string } | undefined)?.payload;
  const payload = (id: number) => JSON.parse(raw(id)!) as BodyImagesPayload;
  const filePath = (image: BodyImage) => path.join(root, "thumbnails", image.imageUrl!.split("/")[3], image.imageUrl!.split("/").at(-1)!);
  const store = (id: number, value: BodyImagesPayload) => conn.prepare(
    `INSERT INTO draft_body_images(draft_id,payload,generated_at) VALUES (?,?,${SQL_NOW})
     ON CONFLICT(draft_id) DO UPDATE SET payload=excluded.payload`
  ).run(id, JSON.stringify(value));
  async function fixture(existingTopicId?: number) {
    const topicId = existingTopicId ?? Number(conn.prepare(`INSERT INTO topics(title,keyword,category,status,created_at)
      VALUES (?,'예금','금융·재테크::예적금·파킹통장','thumbnailing',${SQL_NOW})`).run(title).lastInsertRowid);
    const id = Number(conn.prepare(`INSERT INTO drafts(topic_id,title,body_md,generated_at,updated_at)
      VALUES (?,?,?,${SQL_NOW},${SQL_NOW})`).run(topicId, title, body).lastInsertRowid);
    ids.push(id);
    const directory = path.join(thumbnailRoot, String(id));
    assert.equal(await fs.stat(directory).then(() => true, () => false), false);
    directories.push(directory);
    await fs.mkdir(directory, { recursive: true });
    return { id, topicId };
  }
  async function ready(id: number, slot: ImageSection): Promise<BodyImage> {
    const filename = `resume-${randomUUID()}.png`;
    await fs.writeFile(path.join(thumbnailRoot, String(id), filename), png, { flag: "wx" });
    return { sectionIndex: slot.sectionIndex, heading: slot.heading, status: "done",
      imageUrl: `/api/drafts/${id}/thumbnails/images/${filename}` };
  }
  const failed = (slot: ImageSection): BodyImage => ({ sectionIndex: slot.sectionIndex, heading: slot.heading,
    imageUrl: null, status: "failed", error: "offline failed" });
  async function run(id: number, generate: TestGenerate) {
    const result = startImageGeneration(id, { generate: async function* (context, sections) {
      for await (const image of generate(context, sections)) yield { ...image, imageUrl: image.imageUrl ?? undefined };
    } });
    assert.ok(result.ok);
    assert.equal(result.created, true);
    await result.job.meta.completion;
    assert.equal(currentDraftImageOperation(id), undefined);
    return result.job;
  }
  function successful(calls: number[]): TestGenerate {
    return async function* (context, pending) {
      for (const slot of pending) {
        calls.push(slot.sectionIndex);
        yield await ready(context.draftId, slot);
      }
    };
  }
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  }
  async function bounded(promise: Promise<unknown>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("오프라인 이미지 테스트 대기 초과")), 10_000);
      })]);
    } finally { clearTimeout(timer); }
  }

  conn.exec("SAVEPOINT image_resume_tests");
  try {
    globalThis.fetch = async () => { networkCalls++; throw new Error("이미지 재개 테스트 외부 호출 금지"); };

    // 이전 초안만 등록돼도 검증·생성 대기·준비 묶음 설치·상태 마감 경계에서 다시 보호한다.
    for (const status of ["processing", "submitted", "submitted_unverified"]) {
      for (const phase of ["before-provider", "generated", "preparation", "final-install", "final-state"]) {
        const older = await fixture();
        const item = await fixture(older.topicId);
        const oldImage = await ready(older.id, slots[0]);
        store(older.id, { sourceKey: key, generatedAt: "older", images: [oldImage] });
        conn.prepare(`INSERT INTO publish_schedules(draft_id,scheduled_at,slot_kind,status,created_at)
          VALUES (?, '2099-01-01 09:00:00', 'morning', 'pending', ${SQL_NOW})`).run(older.id);
        conn.prepare("UPDATE topics SET status=? WHERE id=?").run(phase === "final-state" ? "thumbnailing" : "review_done", item.topicId);
        const originals = await Promise.all(slots.map((slot) => ready(item.id, slot)));
        const staged = phase === "preparation" || phase === "final-install";
        const prepared = staged ? await ready(item.id, slots[0]) : originals[0];
        const partial = [prepared, ...slots.slice(1).map(failed)];
        store(item.id, staged ? { sourceKey: "legacy-key", generatedAt: "original", images: originals,
          preparation: { sourceKey: key, generatedAt: "prepared", images: partial } }
          : { sourceKey: key, generatedAt: "original", images: partial });
        const contentRows = () => ["topics", "drafts", "draft_body_images", "publish_schedules"]
          .map((table) => conn.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
        const directory = path.join(thumbnailRoot, String(item.id));
        const originalFiles = (await fs.readdir(directory)).sort();
        let protectedRows: ReturnType<typeof contentRows> | undefined;
        let retainedFiles = originalFiles;
        const protect = async () => {
          conn.prepare("UPDATE publish_schedules SET status=? WHERE draft_id=?").run(status, older.id);
          protectedRows = contentRows();
          retainedFiles = (await fs.readdir(directory)).sort();
        };
        const entered = deferred(), release = deferred();
        let providerCalls = 0;
        let rejected: BodyImage | undefined;
        let completed: Promise<unknown> | undefined;
        try {
          const started = startImageGeneration(item.id, { generate: async function* (_context, pending, options) {
            providerCalls++;
            entered.resolve();
            await release.promise;
            if (phase === "final-install" || phase === "final-state") {
              for (const slot of pending) {
                const image = await ready(item.id, slot);
                yield { ...image, imageUrl: image.imageUrl! };
              }
              // 마지막 슬롯은 이미 체크포인트에 있다. 등록 후 최종 설치·상태 변경은 금지한다.
              await protect();
              rejected = await ready(item.id, pending[0]);
              return;
            }
            rejected = await ready(item.id, pending[0]);
            try {
              yield { ...rejected, imageUrl: rejected.imageUrl! };
              assert.fail("등록 상태 변경 뒤 다음 슬롯을 요청하면 안 된다.");
            } finally { assert.equal(options?.signal?.aborted, true); }
          } });
          assert.ok(started.ok);
          completed = started.job.meta.completion as Promise<unknown>;
          if (phase === "before-provider") {
            // 기존 사진의 비동기 검증이 끝나기 전에 등록 이력만 바꾼다.
            await protect();
          } else {
            await bounded(entered.promise);
            if (phase === "generated" || phase === "preparation") {
              await protect();
              const duplicate = startImageGeneration(item.id);
              assert.equal(duplicate.ok, false, "진행 중 작업 합류도 등록 보호를 우회하지 않는다.");
              if (!duplicate.ok) assert.equal(duplicate.status, 409);
            }
          }
          release.resolve();
          await bounded(completed);
          assert.equal(started.job.status, "error", `${status}/${phase}`);
          assert.match((started.job.finalEvent?.data as { message: string }).message, /변경/);
          assert.equal(providerCalls, phase === "before-provider" ? 0 : 1);
          assert.deepEqual(contentRows(), protectedRows, "등록된 순간의 기록·검토 상태를 더는 바꾸지 않는다.");
          assert.deepEqual((await fs.readdir(directory)).sort(), retainedFiles);
          for (const image of [...originals, prepared, oldImage]) assert.deepEqual(await fs.readFile(filePath(image)), png);
          if (rejected) await assert.rejects(fs.access(filePath(rejected)), { code: "ENOENT" });
          if (staged) {
            assert.equal(payload(item.id).sourceKey, "legacy-key");
            assert.deepEqual(payload(item.id).images, originals);
            assert.equal(payload(item.id).preparation!.sourceKey, key);
          }
          assert.equal(currentDraftImageOperation(item.id), undefined);
        } finally {
          release.resolve();
          if (completed) await bounded(completed);
        }
      }
    }

    // 뒤쪽 슬롯이 먼저 끝난 뒤 중단되어도 저장되고, 미반환 슬롯은 실패로 명시한다.
    const first = await fixture();
    let durable: BodyImage | undefined;
    const interrupted = await run(first.id, async function* (_context, pending) {
      assert.deepEqual(pending, targetSections(body, loadSceneRoleResolver(conn, first.topicId, body)));
      assert.equal(payload(first.id).images.length, slots.length);
      assert.ok(payload(first.id).images.every((image) => image.status === "failed"));
      durable = await ready(first.id, pending.at(-1)!);
      yield durable;
      assert.deepEqual(payload(first.id).images.at(-1), durable, "다음 슬롯 전에 DB에 저장한다.");
      yield failed(pending[0]);
      assert.deepEqual(payload(first.id).images.at(-1), durable);
      throw new Error("offline interrupted");
    });
    assert.equal(interrupted.status, "error");
    assert.equal(payload(first.id).sourceKey, key);
    assert.equal(payload(first.id).images.filter((image) => image.status === "failed").length, slots.length - 1);
    assert.ok(durable);
    await fs.access(filePath(durable));
    const resumeCalls: number[] = [];
    const resumed = await run(first.id, async function* (context, pending) {
      const full = targetSections(body, loadSceneRoleResolver(conn, first.topicId, body));
      assert.deepEqual(pending, full.filter((slot) => slot.sectionIndex !== durable!.sectionIndex));
      yield* successful(resumeCalls)(context, pending);
    });
    assert.equal(resumed.status, "done");
    assert.deepEqual(resumeCalls, slots.slice(0, -1).map((slot) => slot.sectionIndex));
    assert.deepEqual(payload(first.id).images.at(-1), durable);
    const readyRaw = raw(first.id);
    conn.prepare("UPDATE topics SET status='review_done' WHERE id=?").run(first.topicId);
    conn.prepare("UPDATE draft_body_images SET generated_at=? WHERE draft_id=?").run("2001-01-01 00:00:00", first.id);
    const noOpSnapshot = () => [conn.prepare("SELECT * FROM topics WHERE id=?").get(first.topicId),
      conn.prepare("SELECT * FROM drafts WHERE id=?").get(first.id),
      conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(first.id)];
    const readySnapshot = noOpSnapshot();
    let allReadyCalls = 0;
    await run(first.id, async function* () { allReadyCalls++; throw new Error("이미 준비된 묶음"); });
    assert.equal(allReadyCalls, 0);
    assert.equal(raw(first.id), readyRaw);
    assert.deepEqual(noOpSnapshot(), readySnapshot, "정상 묶음 재요청은 검토 완료와 저장 시각을 바꾸지 않는다.");

    // GET에서 거절되는 중복 슬롯은 파일 검증 후 정규화하고, 필드 손상은 성공으로 숨기지 않는다.
    store(first.id, { ...payload(first.id), images: [...payload(first.id).images, payload(first.id).images[0]] });
    let normalizationCalls = 0;
    const normalized = await run(first.id, async function* () { normalizationCalls++; throw new Error("중복 제거는 생성 불필요"); });
    assert.equal(normalized.status, "done");
    assert.equal(normalizationCalls, 0);
    assert.equal(payload(first.id).images.length, slots.length);
    assert.equal(new Set(payload(first.id).images.map((image) => image.sectionIndex)).size, slots.length);
    assert.equal((conn.prepare("SELECT status FROM topics WHERE id=?").get(first.topicId) as { status: string }).status, "review");
    const validRaw = raw(first.id);
    const malformed = { ...payload(first.id), images: payload(first.id).images.map((image, index) => index ? image : { ...image, heading: 123 }) };
    conn.prepare("UPDATE draft_body_images SET payload=? WHERE draft_id=?").run(JSON.stringify(malformed), first.id);
    const malformedRaw = raw(first.id);
    const invalidJob = await run(first.id, async function* () { throw new Error("손상 기록은 공급자 호출 금지"); });
    assert.equal(invalidJob.status, "error");
    assert.match((invalidJob.finalEvent?.data as { message: string }).message, /필드 형식/);
    assert.equal(raw(first.id), malformedRaw);
    conn.prepare("UPDATE draft_body_images SET payload=? WHERE draft_id=?").run(validRaw, first.id);

    // 대표 실패는 본문 성공을 버리지 않는다. 다음 실행은 대표만 호출한다.
    const coverFailure = await fixture();
    const coverJob = await run(coverFailure.id, async function* (context, pending) {
      yield failed(pending[0]);
      for (const slot of pending.slice(1)) yield await ready(context.draftId, slot);
    });
    assert.equal(coverJob.status, "error");
    assert.ok(payload(coverFailure.id).images.slice(1).every((image) => image.status === "done"));
    const coverCalls: number[] = [];
    await run(coverFailure.id, successful(coverCalls));
    assert.deepEqual(coverCalls, [-1]);

    // 같은 키여도 누락·손상·다른 초안 파일·심볼릭 링크는 성공으로 재사용하지 않는다.
    const unusable = await fixture();
    const prior = await Promise.all(slots.map((slot) => ready(unusable.id, slot)));
    await fs.rm(filePath(prior[1]));
    await fs.writeFile(filePath(prior[2]), "not an image");
    const foreign = await ready(first.id, slots[3]);
    const originalOwn = prior[3];
    prior[3] = { ...prior[3], imageUrl: foreign.imageUrl };
    if (slots.length > 4) {
      await fs.rm(filePath(prior[4]));
      await fs.symlink(filePath(foreign), filePath(prior[4]));
    }
    store(unusable.id, { images: prior, sourceKey: key, generatedAt: "offline" });
    const missingCalls: number[] = [];
    await run(unusable.id, successful(missingCalls));
    assert.deepEqual(missingCalls, slots.slice(1, slots.length > 4 ? 5 : 4).map((slot) => slot.sectionIndex));
    assert.deepEqual(payload(unusable.id).images[0], prior[0]);
    await fs.access(filePath(foreign));
    await fs.access(filePath(originalOwn));

    // 미기록·명시적 불일치(빈 키 포함)는 원본 필드를 보존하고 준비 묶음에서만 이어받는다.
    for (const sourceKey of [undefined, "", recoveryImageSourceKey(`${title} 수정`, body), recoveryImageSourceKey(title, `${body}\n수정`)]) {
      const item = await fixture();
      const originals = await Promise.all(slots.map((slot) => ready(item.id, slot)));
      const original: BodyImagesPayload = { images: originals, generatedAt: "original", ...(sourceKey === undefined ? {} : { sourceKey }) };
      store(item.id, original);
      const originalTop = () => {
        const value = { ...payload(item.id) };
        delete value.preparation;
        return value;
      };
      let prepared: BodyImage | undefined;
      const job = await run(item.id, async function* (_context, pending) {
        assert.deepEqual(pending.map((slot) => slot.sectionIndex), slots.map((slot) => slot.sectionIndex));
        assert.ok(payload(item.id).preparation!.images.every((image) => image.status === "failed"));
        prepared = await ready(item.id, pending[0]);
        yield prepared;
        assert.deepEqual(originalTop(), original);
        assert.deepEqual(payload(item.id).preparation!.images[0], prepared);
        yield failed(pending[1]);
      });
      assert.equal(job.status, "done");
      assert.equal((job.finalEvent?.data as { outcome: string }).outcome, "partial");
      assert.deepEqual(originalTop(), original);
      assert.equal(payload(item.id).preparation!.sourceKey, key);
      for (const image of originals) await fs.access(filePath(image));
      assert.ok(prepared);
      await fs.access(filePath(prepared));
      assert.equal(imageGenerationSourceKey(title, body, [failed(slots[0])], original), sourceKey);
      assert.equal(imageGenerationSourceKey(title, body, mergePartialImages([failed(slots[0])], originals), original), sourceKey,
        "합쳐진 배열로 다시 호출해도 옛 URL을 새 사진으로 인증하지 않는다.");
      const replacementCalls: number[] = [];
      await run(item.id, successful(replacementCalls));
      assert.deepEqual(replacementCalls, slots.slice(1).map((slot) => slot.sectionIndex));
      assert.equal(payload(item.id).sourceKey, key);
      assert.equal(payload(item.id).preparation, undefined);
      assert.deepEqual(payload(item.id).images[0], prepared);
      assert.equal(imageGenerationSourceKey(title, body, payload(item.id).images, original), key);
      assert.ok(payload(item.id).images.every((image) => !originals.some((old) => old.imageUrl === image.imageUrl)));
    }

    // 준비 기록도 정확한 원문 키와 실제 파일이 있어야 재사용한다.
    for (const stale of [false, true]) {
      const item = await fixture();
      const originals = await Promise.all(slots.map((slot) => ready(item.id, slot)));
      const preparation = await Promise.all(slots.map((slot) => ready(item.id, slot)));
      await fs.rm(filePath(preparation[1]));
      store(item.id, { images: originals, sourceKey: "original-key", generatedAt: "original",
        preparation: { images: preparation, sourceKey: stale ? "stale-preparation" : key, generatedAt: "preparation" } });
      const calls: number[] = [];
      await run(item.id, successful(calls));
      assert.deepEqual(calls, (stale ? slots : [slots[1]]).map((slot) => slot.sectionIndex));
      assert.equal(payload(item.id).preparation, undefined);
      assert.equal(payload(item.id).sourceKey, key);
      if (!stale) assert.deepEqual(payload(item.id).images[0], preparation[0]);
    }

    const allPrepared = await fixture();
    store(allPrepared.id, { images: [await ready(allPrepared.id, slots[0])], generatedAt: "legacy" });
    const interruptedInstall = await run(allPrepared.id, async function* (context, pending) {
      yield* successful([])(context, pending);
      throw new Error("offline interruption before installation");
    });
    assert.equal(interruptedInstall.status, "error");
    assert.equal(payload(allPrepared.id).sourceKey, undefined);
    assert.ok(payload(allPrepared.id).preparation!.images.every((image) => image.status === "done"));
    let installCalls = 0;
    const installed = await run(allPrepared.id, async function* () { installCalls++; throw new Error("준비 완료 후보는 재호출 금지"); });
    assert.equal(installed.status, "done");
    assert.equal(installCalls, 0);
    assert.equal(payload(allPrepared.id).sourceKey, key);
    assert.equal(payload(allPrepared.id).preparation, undefined);

    // 개별 수정이 준비 기록을 없애면 옛 후보를 다시 붙이지 않고 편집 전체를 보존한다.
    const preparationEdit = await fixture();
    const oldCover = await ready(preparationEdit.id, slots[0]);
    store(preparationEdit.id, { images: [oldCover], sourceKey: "old-key", generatedAt: "original" });
    conn.prepare("UPDATE topics SET status='review_done' WHERE id=?").run(preparationEdit.topicId);
    let editRaw: string | undefined;
    let checkpointFile: BodyImage | undefined;
    const editJob = await run(preparationEdit.id, async function* (_context, pending) {
      assert.equal((conn.prepare("SELECT status FROM topics WHERE id=?").get(preparationEdit.topicId) as { status: string }).status, "review");
      checkpointFile = await ready(preparationEdit.id, pending[0]);
      yield checkpointFile;
      assert.deepEqual(payload(preparationEdit.id).preparation!.images[0], checkpointFile);
      store(preparationEdit.id, { images: [oldCover], sourceKey: "manual-key", generatedAt: "manual-edit" });
      editRaw = raw(preparationEdit.id);
      yield await ready(preparationEdit.id, pending[1]);
      assert.fail("준비 기록이 바뀐 뒤 다음 슬롯까지 진행하면 안 된다.");
    });
    assert.equal(editJob.status, "error");
    assert.equal(raw(preparationEdit.id), editRaw);
    assert.equal(payload(preparationEdit.id).preparation, undefined);
    assert.ok(checkpointFile);
    await fs.access(filePath(checkpointFile));
    assert.equal(imageGenerationSourceKey(title, body, []), key, "신규 누락 슬롯도 원문 키를 잃지 않는다.");
    assert.equal(imageGenerationSourceKey(title, body, [failed(slots[0])], { images: [], sourceKey: undefined, generatedAt: "old" }), key);
    assert.deepEqual(mergePartialImages([failed(slots[1])], [durable]), [failed(slots[1]), durable].sort((a, b) => a.sectionIndex - b.sectionIndex));

    // 저장 직전 원고·상태·payload 중 하나라도 바뀌면 편집을 보존하고 스트림을 중단한다.
    for (const edit of ["title", "body", "status", "payload"] as const) {
      const item = await fixture();
      let saved: BodyImage | undefined;
      let rejected: BodyImage | undefined;
      let editedRaw: string | undefined;
      let reachedNextSlot = false;
      const job = await run(item.id, async function* (_context, pending) {
        saved = await ready(item.id, pending[0]);
        yield saved;
        assert.deepEqual(payload(item.id).images[0], saved);
        if (edit === "title") conn.prepare("UPDATE drafts SET title=? WHERE id=?").run("사람이 수정한 제목", item.id);
        if (edit === "body") conn.prepare("UPDATE drafts SET body_md=? WHERE id=?").run("사람이 수정한 본문", item.id);
        if (edit === "status") conn.prepare("UPDATE topics SET status='scheduled' WHERE id=?").run(item.topicId);
        if (edit === "payload") store(item.id, { ...payload(item.id), generatedAt: "server edit", sourceKey: "server-edited-key" });
        editedRaw = raw(item.id);
        rejected = await ready(item.id, pending[1]);
        yield rejected;
        reachedNextSlot = true;
      });
      assert.equal(job.status, "error");
      assert.equal(reachedNextSlot, false);
      assert.equal(raw(item.id), editedRaw);
      const row = conn.prepare("SELECT d.title,d.body_md,t.status FROM drafts d JOIN topics t ON d.topic_id=t.id WHERE d.id=?").get(item.id) as { title: string; body_md: string; status: string };
      assert.equal(row.title, edit === "title" ? "사람이 수정한 제목" : title);
      assert.equal(row.body_md, edit === "body" ? "사람이 수정한 본문" : body);
      assert.equal(row.status, edit === "status" ? "scheduled" : "thumbnailing");
      assert.ok(saved && rejected);
      await fs.access(filePath(saved));
      await assert.rejects(fs.access(filePath(rejected)), { code: "ENOENT" });
    }

    // 저장 오류는 해당 슬롯만 롤백하고 앞 체크포인트와 파일은 남긴다.
    const storageFailure = await fixture();
    let savedBeforeFailure: BodyImage | undefined;
    let failedToSave: BodyImage | undefined;
    const storageJob = await run(storageFailure.id, async function* (_context, pending) {
      savedBeforeFailure = await ready(storageFailure.id, pending[0]);
      yield savedBeforeFailure;
      conn.exec(`CREATE TEMP TRIGGER image_resume_write_failure BEFORE UPDATE ON draft_body_images
        WHEN NEW.draft_id=${storageFailure.id} BEGIN SELECT RAISE(ABORT, 'offline storage failure'); END`);
      failedToSave = await ready(storageFailure.id, pending[1]);
      yield failedToSave;
    });
    conn.exec("DROP TRIGGER image_resume_write_failure");
    assert.equal(storageJob.status, "error");
    assert.ok(savedBeforeFailure && failedToSave);
    assert.deepEqual(payload(storageFailure.id).images[0], savedBeforeFailure);
    assert.equal(payload(storageFailure.id).images[1].status, "failed");
    await fs.access(filePath(savedBeforeFailure));
    await assert.rejects(fs.access(filePath(failedToSave)), { code: "ENOENT" });

    // 뒤늦은 로깅 실패가 이미 저장된 성공 파일을 정리하지 않는다.
    const logging = await fixture();
    conn.exec(`CREATE TEMP TRIGGER image_resume_log_failure BEFORE INSERT ON operation_logs
      WHEN NEW.draft_id=${logging.id} AND NEW.status='success'
      BEGIN SELECT RAISE(ABORT, 'offline log failure'); END`);
    const warn = console.warn;
    let logWarnings = 0;
    let logJob;
    try {
      console.warn = (message, ...args) => {
        if (message === "[operation-log] write failed") logWarnings++;
        else warn(message, ...args);
      };
      logJob = await run(logging.id, successful([]));
    } finally { console.warn = warn; }
    conn.exec("DROP TRIGGER image_resume_log_failure");
    assert.equal(logWarnings, 1);
    assert.equal(logJob.status, "done", "기존 로거는 기록 실패로 완료 상태를 바꾸지 않는다.");
    assert.ok(payload(logging.id).images.every((image) => image.status === "done"));
    for (const image of payload(logging.id).images) await fs.access(filePath(image));

    const notification = await fixture();
    const notificationStart = startImageGeneration(notification.id, { generate: async function* (context, pending) {
      const image = await ready(context.draftId, pending[0]);
      yield { ...image, imageUrl: image.imageUrl! };
    } });
    assert.ok(notificationStart.ok);
    notificationStart.job.emitter.on("progress", (event) => {
      if (event.type === "image") throw new Error("offline listener failure after checkpoint");
    });
    await notificationStart.job.meta.completion;
    assert.equal(notificationStart.job.status, "error");
    const notified = payload(notification.id).images[0];
    assert.equal(notified.status, "done");
    await fs.access(filePath(notified));

    // 실제 병렬 생성기의 HTTP만 대체한다. 취소를 늦게 처리하는 요청도 끝나야 잠금이 풀린다.
    const concurrent = await fixture();
    const cover = await ready(concurrent.id, slots[0]);
    store(concurrent.id, { sourceKey: key, images: [cover], generatedAt: "original" });
    setSetting("body_image_concurrency", "2");
    const env = { AZURE_OPENAI_ENDPOINT: "https://offline.invalid/openai/v1", AZURE_OPENAI_API_KEY: "offline-test-only" };
    const previousEnv = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
    const denyFetch = globalThis.fetch;
    const second = deferred(), last = deferred(), thirdStarted = deferred(), aborted = deferred(), firstSaved = deferred();
    let httpCalls = 0;
    let completed = false;
    let completion: Promise<unknown> | undefined;
    try {
      Object.assign(process.env, env);
      globalThis.fetch = async (url, options) => {
        assert.equal(String(url), "https://offline.invalid/openai/v1/images/generations");
        assert.equal(options?.method, "POST");
        const request = ++httpCalls;
        if (request === 2) await second.promise;
        if (request === 3) {
          assert.ok(options?.signal);
          options.signal.addEventListener("abort", aborted.resolve, { once: true });
          conn.prepare("UPDATE drafts SET title=? WHERE id=?").run("병렬 작업 도중 바꾼 제목", concurrent.id);
          thirdStarted.resolve();
          await last.promise;
        }
        assert.ok(httpCalls <= 3, "충돌 뒤 대기 슬롯이나 재시도를 시작하지 않는다.");
        return Response.json({ data: [{ b64_json: png.toString("base64") }] });
      };
      const started = startImageGeneration(concurrent.id);
      assert.ok(started.ok);
      completion = (started.job.meta.completion as Promise<unknown>).then(() => { completed = true; });
      started.job.emitter.on("progress", (event) => {
        if (event.type === "image") {
          firstSaved.resolve();
        }
      });
      await bounded(Promise.all([firstSaved.promise, thirdStarted.promise]));
      second.resolve();
      await bounded(aborted.promise);
      assert.equal(completed, false);
      assert.ok(currentDraftImageOperation(concurrent.id));
      assert.equal(tryAcquireDraftImageLock(concurrent.id, "오프라인 경합 확인"), null);
      const duplicate = startImageGeneration(concurrent.id);
      assert.ok(duplicate.ok);
      assert.equal(duplicate.created, false);
      assert.equal(duplicate.job, started.job);
      assert.equal(httpCalls, 3);
      last.resolve();
      await bounded(completion);
      assert.equal(started.job.status, "error");
      assert.equal(currentDraftImageOperation(concurrent.id), undefined);
      const retained = payload(concurrent.id).images.filter((image) => image.status === "done");
      assert.equal(retained.length, 2);
      for (const image of retained) await fs.access(filePath(image));
      assert.deepEqual((await fs.readdir(path.join(thumbnailRoot, String(concurrent.id)))).sort(),
        retained.map((image) => path.basename(filePath(image))).sort(), "회수 후 뒤늦게 생긴 미참조 파일이 없다.");
      assert.equal(httpCalls, 3);
    } finally {
      second.resolve(); last.resolve();
      try { if (completion) await bounded(completion); } finally {
        globalThis.fetch = denyFetch;
        for (const [key, value] of previousEnv) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    }

    // 파일 쓰기가 이미 시작된 뒤 취소되면 URL 없이 남을 수 있다. drain 뒤 차집합으로 회수한다.
    const writing = await fixture();
    store(writing.id, { sourceKey: key, images: [await ready(writing.id, slots[0])], generatedAt: "original" });
    const writeFile = fs.writeFile;
    const writingDirectory = path.join(thumbnailRoot, String(writing.id));
    const finishWrite = deferred(), writeAborted = deferred();
    let latePath: string | undefined;
    let wroteAfterAbort = false;
    let writeCompletion: Promise<unknown> | undefined;
    let writeRequests = 0;
    try {
      Object.assign(process.env, env);
      globalThis.fetch = async (url) => {
        assert.equal(String(url), "https://offline.invalid/openai/v1/images/generations");
        writeRequests++;
        return Response.json({ data: [{ b64_json: png.toString("base64") }] });
      };
      fs.writeFile = async (file, data, options) => {
        if (!latePath && [writingDirectory, path.join(dataDir, "thumbnails", String(writing.id))].includes(path.dirname(String(file))) &&
          path.basename(String(file)).startsWith("body-")) {
          latePath = String(file);
          const signal = typeof options === "object" && options ? options.signal : undefined;
          assert.ok(signal);
          signal.addEventListener("abort", writeAborted.resolve, { once: true });
          await finishWrite.promise;
          assert.equal(signal.aborted, true);
          // 커널에서 이미 시작된 쓰기가 취소 뒤 완료되는 상황을 재현한다.
          await writeFile(file, data, { flag: "wx" });
          wroteAfterAbort = true;
          return;
        }
        await writeFile(file, data, options);
      };
      const started = startImageGeneration(writing.id);
      assert.ok(started.ok);
      writeCompletion = started.job.meta.completion as Promise<unknown>;
      started.job.emitter.on("progress", (event) => {
        if (event.type === "image") conn.prepare("UPDATE drafts SET body_md=? WHERE id=?").run("쓰기 도중 수정한 본문", writing.id);
      });
      await bounded(writeAborted.promise);
      assert.ok(currentDraftImageOperation(writing.id));
      assert.equal(writeRequests, 2, "수정 확인 후 다음 슬롯의 외부 요청은 시작하지 않는다.");
      finishWrite.resolve();
      await bounded(writeCompletion);
      assert.equal(started.job.status, "error");
      assert.equal(wroteAfterAbort, true);
      assert.ok(latePath);
      await assert.rejects(fs.access(latePath), { code: "ENOENT" });
      const retained = payload(writing.id).images.filter((image) => image.status === "done");
      assert.equal(retained.length, 2);
      assert.deepEqual((await fs.readdir(writingDirectory)).sort(), retained.map((image) => path.basename(filePath(image))).sort());
      assert.equal(currentDraftImageOperation(writing.id), undefined);
      assert.equal(writeRequests, 2);
    } finally {
      finishWrite.resolve();
      try { if (writeCompletion) await bounded(writeCompletion); } finally {
        fs.writeFile = writeFile;
        globalThis.fetch = denyFetch;
        for (const [key, value] of previousEnv) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    }
    assert.equal(networkCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    conn.exec("ROLLBACK TO image_resume_tests; RELEASE image_resume_tests");
    for (const id of ids) removeJob(jobKey("thumbnails", id));
    for (const directory of directories) await fs.rm(directory, { recursive: true, force: true });
    if (!hadThumbnailRoot) await fs.rmdir(thumbnailRoot);
  }
  assert.deepEqual(snapshot(), before, "메인 테스트 DB의 기존 행을 변경하지 않는다.");
}
