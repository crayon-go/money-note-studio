import assert from "node:assert/strict";
import fs from "node:fs/promises";
import syncFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import sharp from "sharp";
import type { BodyImage, BodyImagesPayload } from "../src/lib/db";

// 메인 러너의 임시 DB 안에서만 실행한다. HTTP는 실제 PNG를 반환하는 오프라인 대역이다.
export async function runImageRegenerationTests(): Promise<void> {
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
  const route = await import("../src/app/api/drafts/[id]/body-images/regenerate/route");
  const thumbnailsRoute = await import("../src/app/api/drafts/[id]/thumbnails/route");
  assert.deepEqual(Object.keys(route).sort(), ["POST", "maxDuration"]);
  const { SQL_NOW } = await import("../src/lib/kst");
  const { targetSections, summarizeMarkdownForImage, startImageGeneration, getImageGenerationJob } = await import("../src/lib/image-generation");
  const { removeJob, jobKey } = await import("../src/lib/job-registry");
  const { loadSceneRoleResolver } = await import("../src/lib/image-scene-roles");
  const { buildBodyImagePrompt, buildRepresentativePrompt } = await import("../src/lib/thumbnails");
  const { recoveryImageSourceKey } = await import("../src/lib/recovery-model");
  const { recoveryImagePath } = await import("../src/lib/recovery-store");
  const { currentDraftImageOperation } = await import("../src/lib/draft-image-lock");
  const { assertTitleOverlayReady } = await import("../src/lib/thumbnail-overlay");
  const title = "예금 조건 비교와 해지 전 확인할 사항";
  const category = "금융·재테크::예적금·파킹통장";
  const body = [
    "예금은 가입 조건과 중도해지 조건을 나누어 비교한다.",
    "은행 창구에서 신청서를 작성하고 서류를 접수하는 절차를 확인한다. ".repeat(30),
    "금융회사별 예금 조건과 한도를 비교한다. ".repeat(30),
    "만기 전에 해지하면 우대금리를 받지 못할 수 있어 적용 조건을 확인한다. ".repeat(30),
    "가입자는 모바일 화면에서 계좌를 조회하고 증빙 자료를 제출한다. ".repeat(30),
  ].join("\n\n");
  const key = recoveryImageSourceKey(title, body);
  const slots = targetSections(body);
  assert.ok(slots.length >= 4);
  const png = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: "white" } }).png().toBuffer();
  const bodyPng = await sharp({ create: { width: 1536, height: 1024, channels: 3, background: "white" } }).png().toBuffer();
  const originalFetch = globalThis.fetch;
  const envKeys = ["AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY"] as const;
  const originalEnv = envKeys.map((name) => [name, process.env[name]] as const);
  const calls: { prompt: string; size: string }[] = [];
  let onFetch: (() => void) | undefined;
  let fail = false;
  const directories: string[] = [];
  const thumbnailRoot = path.join(root, "thumbnails");
  const exists = (file: string) => fs.lstat(file).then(() => true, () => false);
  const hadThumbnailRoot = await exists(thumbnailRoot);
  const snapshot = () => ["topics", "drafts", "draft_body_images", "publish_schedules", "operation_logs", "sqlite_sequence"]
    .map((table) => conn.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  const raw = (id: number) => (conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(id) as { payload: string } | undefined)?.payload;
  const payload = (id: number) => JSON.parse(raw(id)!) as BodyImagesPayload;
  const storeRaw = (id: number, value: string) => conn.prepare(
    `INSERT INTO draft_body_images(draft_id,payload,generated_at) VALUES (?,?,${SQL_NOW})
     ON CONFLICT(draft_id) DO UPDATE SET payload=excluded.payload`
  ).run(id, value);
  const store = (id: number, value: BodyImagesPayload) => storeRaw(id, JSON.stringify(value));
  const state = (id: number) => conn.prepare(
    "SELECT d.title,d.body_md,d.topic_id,t.status FROM drafts d JOIN topics t ON d.topic_id=t.id WHERE d.id=?"
  ).get(id);
  const files = (id: number) => fs.readdir(path.join(thumbnailRoot, String(id))).then((names) => names.sort());
  async function request(id: number | string, section: string | number | null = 0) {
    const query = section === null ? "" : `?section=${encodeURIComponent(section)}`;
    const response = await route.POST(new Request(`http://localhost/api/drafts/${id}/body-images/regenerate${query}`, { method: "POST" }),
      { params: Promise.resolve({ id: String(id) }) });
    assert.equal(currentDraftImageOperation(Number(id)), undefined);
    return response;
  }
  async function fixture(sourceKey: string | undefined = key, cache = true, existingTopicId?: number) {
    const topicId = existingTopicId ?? Number(conn.prepare(`INSERT INTO topics(title,keyword,category,status,created_at)
      VALUES (?,'예금',?,'review_done',${SQL_NOW})`).run(title, category).lastInsertRowid);
    const id = Number(conn.prepare(`INSERT INTO drafts(topic_id,title,body_md,generated_at,updated_at)
      VALUES (?,?,?,${SQL_NOW},${SQL_NOW})`).run(topicId, title, body).lastInsertRowid);
    const directory = path.join(thumbnailRoot, String(id));
    assert.equal(await exists(directory), false);
    directories.push(directory);
    await fs.mkdir(directory, { recursive: true });
    const images: BodyImage[] = [];
    if (cache) for (const slot of slots) {
      const filename = `original-${randomUUID()}.png`;
      await fs.writeFile(path.join(directory, filename), slot.sectionIndex === -1 ? png : bodyPng, { flag: "wx" });
      images.push({ sectionIndex: slot.sectionIndex, heading: slot.heading, imageUrl: `/api/drafts/${id}/thumbnails/images/${filename}`, status: "done" });
    }
    if (cache) store(id, { images, generatedAt: "original", ...(sourceKey === undefined ? {} : { sourceKey }) });
    return { id, topicId, images, directory };
  }
  const schedule = (id: number, status: string) => conn.prepare(
    `INSERT INTO publish_schedules(draft_id,scheduled_at,slot_kind,status,created_at)
     VALUES (?, '2099-01-01 09:00:00', 'morning', ?, ${SQL_NOW})`
  ).run(id, status);
  const contentRows = () => ["topics", "drafts", "draft_body_images", "publish_schedules"]
    .map((table) => conn.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const fileBytes = async (id: number) => Promise.all((await files(id)).map(async (name) =>
    [name, await fs.readFile(path.join(thumbnailRoot, String(id), name))]));
  const thumbnailRequest = (method: "POST" | "DELETE", id: number) => thumbnailsRoute[method](
    new Request(`http://localhost/api/drafts/${id}/thumbnails`, { method }), { params: Promise.resolve({ id: String(id) }) });

  conn.exec("SAVEPOINT image_regeneration_tests");
  try {
    process.env.AZURE_OPENAI_ENDPOINT = "https://offline.invalid/openai/v1";
    process.env.AZURE_OPENAI_API_KEY = "offline-test-key";
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), "https://offline.invalid/openai/v1/images/generations");
      assert.equal(init?.method, "POST");
      const call = JSON.parse(String(init?.body)) as { prompt: string; size: string };
      assert.ok(call.size === "1024x1024" || call.size === "1536x1024");
      calls.push(call);
      onFetch?.();
      return fail ? new Response("offline generation failure", { status: 400 })
        // 대표 요청에도 가로 응답을 반환해 사진 크롭 뒤 정사각 자막 합성이 되는지 확인한다.
        : Response.json({ data: [{ b64_json: bodyPng.toString("base64") }] });
    };

    // 보관 여부·최신 초안과 무관하게 이전 초안의 세 등록 상태가 모든 이미지 변경을 막는다.
    for (const status of ["processing", "submitted", "submitted_unverified"]) {
      for (const topicStatus of ["archived", "review_done"]) {
        const older = await fixture();
        const latest = await fixture(key, true, older.topicId);
        schedule(older.id, status);
        schedule(latest.id, "pending");
        conn.prepare("UPDATE topics SET status=? WHERE id=?").run(topicStatus, older.topicId);
        store(latest.id, { ...payload(latest.id), preparation: {
          sourceKey: key, generatedAt: "prepared", images: latest.images,
        } });
        const previous = snapshot();
        const count = calls.length;
        let providerCalls = 0;
        for (const item of [older, latest]) {
          const bytes = await fileBytes(item.id);
          for (const section of [-1, 0]) assert.equal((await request(item.id, section)).status, 409);
          assert.equal((await thumbnailRequest("POST", item.id)).status, 409);
          assert.equal((await thumbnailRequest("DELETE", item.id)).status, 409);
          const started = startImageGeneration(item.id, { generate: async function* () { providerCalls++; } });
          assert.equal(started.ok, false);
          if (!started.ok) assert.equal(started.status, 409);
          assert.equal(getImageGenerationJob(item.id), undefined);
          assert.equal(currentDraftImageOperation(item.id), undefined);
          assert.deepEqual(await fileBytes(item.id), bytes);
        }
        assert.deepEqual(snapshot(), previous, "등록 이력·원고·준비 기록·검토 상태를 모두 보존한다.");
        assert.equal(calls.length, count);
        assert.equal(providerCalls, 0);
      }
    }

    // 미등록 보관 글은 막지 않는다. pending/failed 이력은 등록 완료로 해석하지 않는다.
    for (const status of [undefined, "pending", "failed"]) {
      const item = await fixture();
      if (status) schedule(item.id, status);
      conn.prepare("UPDATE topics SET status='archived' WHERE id=?").run(item.topicId);
      assert.equal((await request(item.id)).status, 200);
      const response = await thumbnailRequest("POST", item.id);
      assert.equal(response.status, 200);
      await getImageGenerationJob(item.id)!.meta.completion;
      await response.text();
      assert.equal(getImageGenerationJob(item.id)!.status, "done");
      assert.equal((state(item.id) as { status: string }).status, "archived");
      assert.equal((await thumbnailRequest("DELETE", item.id)).status, 200);
      assert.equal(raw(item.id), undefined);
      assert.equal(await exists(item.directory), false);
      if (status) assert.equal((conn.prepare("SELECT status FROM publish_schedules WHERE draft_id=?").get(item.id) as { status: string }).status, status);
    }

    // SQL 삭제와 트랜잭션 종료 실패는 파일을 건드리지 않는다. 파일 정리 실패만 기존처럼 허용한다.
    for (const phase of ["statement", "transaction-end", "cleanup"]) {
      const item = await fixture();
      const previous = snapshot();
      const bytes = await fileBytes(item.id);
      const count = calls.length;
      const transaction = conn.transaction.bind(conn);
      const transactionMock = mock.method(conn, "transaction", (fn: () => unknown) => transaction(() => {
        const result = fn();
        if (phase === "transaction-end") {
          assert.equal(raw(item.id), undefined, "SQL 삭제는 끝났지만 트랜잭션은 아직 성공하지 않았다.");
          throw new Error("offline transaction completion failure");
        }
        return result;
      }));
      const remove = mock.method(syncFs, "rmSync", () => { throw new Error("offline cleanup failure"); });
      if (phase === "statement") conn.exec(`CREATE TEMP TRIGGER image_delete_failure AFTER DELETE ON draft_body_images
        WHEN OLD.draft_id=${item.id} BEGIN SELECT RAISE(ABORT, 'offline delete failure'); END`);
      try {
        if (phase === "cleanup") {
          assert.equal((await thumbnailRequest("DELETE", item.id)).status, 200);
          assert.equal(raw(item.id), undefined);
          assert.equal(remove.mock.callCount(), 1);
        } else {
          await assert.rejects(thumbnailRequest("DELETE", item.id), /offline (delete|transaction completion) failure/);
          assert.deepEqual(snapshot(), previous);
          assert.equal(remove.mock.callCount(), 0, "실패한 트랜잭션에서는 물리 삭제를 시도하지 않는다.");
        }
        assert.deepEqual(await fileBytes(item.id), bytes);
        assert.equal(currentDraftImageOperation(item.id), undefined);
        assert.equal(calls.length, count);
      } finally {
        if (phase === "statement") conn.exec("DROP TRIGGER image_delete_failure");
        remove.mock.restore();
        transactionMock.mock.restore();
      }
    }

    // 공급자 대기 중 이전 초안의 pending만 등록 상태로 바뀌어도 새 파일 설치를 거부한다.
    for (const status of ["processing", "submitted", "submitted_unverified"]) {
      for (const section of [-1, 0]) {
        const older = await fixture();
        const item = await fixture(key, true, older.topicId);
        schedule(older.id, "pending");
        const bytes = await fileBytes(item.id);
        const olderBytes = await fileBytes(older.id);
        let registeredRows: unknown;
        const count = calls.length;
        onFetch = () => {
          conn.prepare("UPDATE publish_schedules SET status=? WHERE draft_id=?").run(status, older.id);
          registeredRows = contentRows();
        };
        try { assert.equal((await request(item.id, section)).status, 409); }
        finally { onFetch = undefined; }
        assert.equal(calls.length, count + 1);
        assert.deepEqual(contentRows(), registeredRows);
        assert.deepEqual(await fileBytes(item.id), bytes, "새 고아 파일만 지우고 기존 사진의 바이트는 보존한다.");
        assert.deepEqual(await fileBytes(older.id), olderBytes);
      }
    }

    // 전체 생성·복구가 받는 전체 본문 계획과 모든 슬롯의 실제 공급자 프롬프트를 비교한다.
    const parity = await fixture();
    const planned = targetSections(body, loadSceneRoleResolver(conn, parity.topicId, body));
    assert.deepEqual(planned, slots);
    for (const slot of planned) {
      const previous = payload(parity.id);
      const context = { draftId: parity.id, title, category, bodySummary: summarizeMarkdownForImage(body, 600), bodyMd: body };
      assert.equal(context.bodySummary.length, 600);
      const expected = slot.sectionIndex === -1 ? buildRepresentativePrompt(context)
        : buildBodyImagePrompt(context, slot.heading, slot.sectionSummary, slot.sceneRole);
      assert.ok(slot.sectionIndex === -1 || slot.sceneRole, "본문 슬롯에는 본문 기반 장면 계획이 있다.");
      const count = calls.length;
      const response = await request(parity.id, slot.sectionIndex);
      assert.equal(response.status, 200);
      assert.equal(calls.length, count + 1);
      assert.equal(calls.at(-1)?.prompt, expected);
      assert.equal(calls.at(-1)?.size, slot.sectionIndex === -1 ? "1024x1024" : "1536x1024");
      const result = await response.json() as BodyImage;
      assert.equal(result.sectionIndex, slot.sectionIndex);
      assert.equal(result.heading, slot.heading);
      const metadata = await sharp(recoveryImagePath(result.imageUrl!, parity.id)).metadata();
      assert.deepEqual([metadata.width, metadata.height, metadata.format], [slot.sectionIndex === -1 ? 1024 : 1536, 1024, "jpeg"]);
      if (slot.sectionIndex === -1) assert.equal(metadata.chromaSubsampling, "4:4:4");
      const saved = payload(parity.id);
      assert.equal(saved.sourceKey, key);
      assert.match(saved.generatedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
      assert.notEqual(saved.generatedAt, previous.generatedAt);
      assert.deepEqual(saved.images.filter((image) => image.sectionIndex !== slot.sectionIndex),
        previous.images.filter((image) => image.sectionIndex !== slot.sectionIndex));
      assert.equal(await exists(recoveryImagePath(previous.images.find((image) => image.sectionIndex === slot.sectionIndex)!.imageUrl!, parity.id)), false);
    }
    assert.equal((state(parity.id) as { status: string }).status, "review");

    const fresh = await fixture(key, false);
    assert.equal((await request(fresh.id)).status, 200);
    assert.equal(payload(fresh.id).sourceKey, key);
    const legacy = await fixture();
    const legacyPayload = payload(legacy.id);
    delete legacyPayload.sourceKey;
    store(legacy.id, legacyPayload);
    assert.equal((await request(legacy.id)).status, 200);
    assert.equal(Object.hasOwn(payload(legacy.id), "sourceKey"), false);
    assert.deepEqual(payload(legacy.id).images.filter((image) => image.sectionIndex !== 0), legacy.images.filter((image) => image.sectionIndex !== 0));

    // 개별 선택은 같은 원고의 준비 슬롯에도 반영하고, 다른 준비 성공·파일 참조는 유지한다.
    for (const topKey of [key, undefined]) {
      const item = await fixture();
      const previous = payload(item.id);
      if (topKey === undefined) delete previous.sourceKey;
      const preparedImages: BodyImage[] = [];
      for (const image of item.images) {
        const filename = `prepared-${randomUUID()}.png`;
        await fs.writeFile(path.join(item.directory, filename), image.sectionIndex === -1 ? png : bodyPng, { flag: "wx" });
        preparedImages.push({ ...image, imageUrl: `/api/drafts/${item.id}/thumbnails/images/${filename}` });
      }
      const oldUrl = item.images.find((image) => image.sectionIndex === 0)!.imageUrl!;
      preparedImages.find((image) => image.sectionIndex === 1)!.imageUrl = oldUrl;
      previous.preparation = { sourceKey: key, generatedAt: "prepared", images: preparedImages };
      store(item.id, previous);
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = payload(item.id);
        const count = calls.length;
        const response = await request(item.id, 0);
        assert.equal(response.status, 200);
        assert.equal(calls.length, count + 1);
        const chosen = await response.json() as BodyImage;
        const saved = payload(item.id);
        assert.equal(saved.sourceKey, topKey);
        assert.equal(Object.hasOwn(saved, "sourceKey"), topKey !== undefined);
        assert.notEqual(chosen.imageUrl, before.images.find((image) => image.sectionIndex === 0)!.imageUrl);
        assert.deepEqual(saved.images.find((image) => image.sectionIndex === 0), chosen);
        assert.deepEqual(saved.images.filter((image) => image.sectionIndex !== 0), previous.images.filter((image) => image.sectionIndex !== 0));
        assert.deepEqual(saved.preparation, { sourceKey: key, generatedAt: saved.generatedAt,
          images: preparedImages.map((image) => image.sectionIndex === 0 ? chosen : image) });
        for (const image of saved.preparation!.images) assert.equal(await exists(recoveryImagePath(image.imageUrl!, item.id)), true);
        assert.equal(await exists(recoveryImagePath(oldUrl, item.id)), true, "최상위에서 교체돼도 준비 묶음에 남은 참조는 지우지 않는다.");
      }
    }
    const stalePreparation = await fixture();
    store(stalePreparation.id, { ...payload(stalePreparation.id), preparation: {
      sourceKey: "different-preparation", generatedAt: "prepared", images: stalePreparation.images,
    } });
    assert.equal((await request(stalePreparation.id)).status, 200);
    assert.equal(Object.hasOwn(payload(stalePreparation.id), "preparation"), false);
    assert.equal(payload(stalePreparation.id).sourceKey, key);
    assert.deepEqual(payload(stalePreparation.id).images.filter((image) => image.sectionIndex !== 0),
      stalePreparation.images.filter((image) => image.sectionIndex !== 0));

    // 실패 응답은 기존 URL·payload·파일·검토 완료 상태를 그대로 남긴다.
    const failed = await fixture();
    const originalRaw = raw(failed.id);
    const originalFiles = await files(failed.id);
    const originalState = state(failed.id);
    const oldCover = recoveryImagePath(failed.images.find((image) => image.sectionIndex === -1)!.imageUrl!, failed.id);
    const oldCoverBytes = await fs.readFile(oldCover);
    for (const section of [0, -1]) {
      fail = true;
      const failedResponse = await request(failed.id, section);
      fail = false;
      assert.equal(failedResponse.status, 502);
      assert.match((await failedResponse.json()).error, /offline generation failure/);
      assert.equal(raw(failed.id), originalRaw);
      assert.deepEqual(await files(failed.id), originalFiles);
      assert.deepEqual(state(failed.id), originalState);
      assert.deepEqual(await fs.readFile(oldCover), oldCoverBytes);
    }

    // 생성 전 폰트 실패는 호출 0회, 생성 중 사라진 폰트는 합성 실패다. 어느 쪽도 옛 대표를 교체하지 않는다.
    for (const phase of ["before-generation", "after-generation"] as const) {
      const item = await fixture();
      const previous = raw(item.id);
      const previousState = state(item.id);
      const previousFiles = await files(item.id);
      const coverUrl = item.images.find((image) => image.sectionIndex === -1)!.imageUrl!;
      const coverPath = recoveryImagePath(coverUrl, item.id);
      const coverBytes = await fs.readFile(coverPath);
      const count = calls.length;
      let missing = phase === "before-generation";
      let denied = 0;
      const originalAccess = fs.access;
      const access = mock.method(fs, "access", async (...args: Parameters<typeof fs.access>) => {
        if (missing && String(args[0]) === path.resolve("assets/fonts/Pretendard-Bold.otf")) {
          denied++;
          throw Object.assign(new Error("offline missing cover font"), { code: "ENOENT" });
        }
        return originalAccess(...args);
      });
      onFetch = () => { missing = true; };
      try {
        const response = await request(item.id, -1);
        assert.equal(response.status, 502);
        assert.match((await response.json()).error, /대표 이미지 자막 폰트 준비 실패: offline missing cover font/);
        assert.ok(denied > 0);
        assert.equal(calls.length, count + (phase === "before-generation" ? 0 : 1), "폰트 실패를 모델 재시도로 감추지 않는다.");
        assert.equal(raw(item.id), previous);
        assert.deepEqual(state(item.id), previousState);
        assert.deepEqual(await files(item.id), previousFiles);
        assert.equal(payload(item.id).images.find((image) => image.sectionIndex === -1)!.imageUrl, coverUrl);
        assert.deepEqual(await fs.readFile(coverPath), coverBytes);
        if (phase === "before-generation") {
          const bodyCount = calls.length;
          const bodyResponse = await request(item.id, 0);
          assert.equal(bodyResponse.status, 200, "대표 폰트가 없어도 자막 없는 본문 사진 생성은 동작한다.");
          assert.equal(calls.length, bodyCount + 1);
          const result = await bodyResponse.json() as BodyImage;
          const meta = await sharp(recoveryImagePath(result.imageUrl!, item.id)).metadata();
          assert.deepEqual([meta.width, meta.height, meta.format], [1536, 1024, "jpeg"]);
          assert.equal(payload(item.id).images.find((image) => image.sectionIndex === -1)!.imageUrl, coverUrl);
          assert.deepEqual(await fs.readFile(coverPath), coverBytes);
        }
      } finally {
        onFetch = undefined;
        access.mock.restore();
      }
      await assertTitleOverlayReady();
      assert.equal((await request(item.id, -1)).status, 200, "폰트 대역 해제 후 같은 초안의 대표 재생성을 재개한다.");
      assert.notEqual(payload(item.id).images.find((image) => image.sectionIndex === -1)!.imageUrl, coverUrl);
      assert.equal(await exists(coverPath), false);
    }

    // 잘못된 요청·손상된 캐시·빈 키를 포함한 불일치는 외부 호출 전에 막는다.
    const noCalls = calls.length;
    for (const id of ["", " ", "NaN", "Infinity", "1.5", "0", "-1", "9007199254740992"]) {
      assert.equal((await request(id)).status, 400);
    }
    for (const section of [null, "", " ", "NaN", "Infinity", "1.5", "-2", "9007199254740992", "9999"]) {
      assert.equal((await request(failed.id, section)).status, 400);
    }
    assert.equal((await request(Number.MAX_SAFE_INTEGER)).status, 404);
    for (const sourceKey of ["", " ", "different-source"]) {
      const mismatch = await fixture(sourceKey);
      const previous = raw(mismatch.id);
      const response = await request(mismatch.id);
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, /자동 복구 실행/);
      assert.equal(raw(mismatch.id), previous);
      assert.deepEqual(await files(mismatch.id), mismatch.images.map((image) => path.basename(image.imageUrl!)).sort());
    }
    const malformed = await fixture();
    for (const invalid of ["{", "null", "[]", "{}", JSON.stringify({ images: [], generatedAt: 1 }),
      JSON.stringify({ images: [], generatedAt: "old", sourceKey: null }),
      ...[null, [], {}, { ...malformed.images[0], sectionIndex: 0.5 }, { ...malformed.images[0], imageUrl: 42 },
        { ...malformed.images[0], heading: null }, { ...malformed.images[0], status: "pending" },
        { ...malformed.images[0], error: 42 }].map((image) => JSON.stringify({ images: [image], generatedAt: "old" })),
      JSON.stringify({ images: [malformed.images[0], malformed.images[0]], generatedAt: "old" })]) {
      storeRaw(malformed.id, invalid);
      const response = await request(malformed.id);
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, /자동 복구 실행/);
      assert.equal(raw(malformed.id), invalid);
    }
    const validPreparation = { sourceKey: key, generatedAt: "prepared", images: malformed.images };
    const malformedFiles = await files(malformed.id);
    const malformedState = state(malformed.id);
    for (const preparation of [null, [], {},
      ...[{ sourceKey: undefined }, { sourceKey: null }, { sourceKey: 1 }, { sourceKey: "" }, { sourceKey: " " },
        { generatedAt: null }, { images: {} }, { images: [malformed.images[0], malformed.images[0]] },
        { preparation: validPreparation },
        ...[null, { ...malformed.images[0], imageUrl: 42 }, { ...malformed.images[0], status: "pending" },
          { ...malformed.images[0], sectionIndex: 0.5 }, { ...malformed.images[0], error: 42 }]
          .map((image) => ({ images: [image] })),
      ].map((patch) => ({ ...validPreparation, ...patch })),
    ]) {
      const invalid = JSON.stringify({ sourceKey: key, generatedAt: "old", images: malformed.images, preparation });
      storeRaw(malformed.id, invalid);
      const response = await request(malformed.id);
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, /자동 복구 실행/);
      assert.equal(raw(malformed.id), invalid);
      assert.deepEqual(await files(malformed.id), malformedFiles);
      assert.deepEqual(state(malformed.id), malformedState);
      assert.equal(calls.length, noCalls, "손상된 준비 묶음은 외부 생성 전에 거부한다.");
    }
    for (const status of ["scheduled", "published"]) {
      conn.prepare("UPDATE topics SET status=? WHERE id=?").run(status, failed.topicId);
      assert.equal((await request(failed.id)).status, 409);
      assert.equal((await thumbnailRequest("POST", failed.id)).status, 409);
      assert.equal((await thumbnailRequest("DELETE", failed.id)).status, 409);
    }
    assert.equal(calls.length, noCalls);

    // 공급자를 기다리는 동안의 모든 편집은 CAS에서 거부하고 새 파일만 정리한다.
    for (const edit of ["title", "body", "topicId", "payload", "deletePayload", "status", "scheduled", "published"]) {
      const item = await fixture();
      const previousFiles = await files(item.id);
      let editedState: unknown;
      let editedRaw: string | undefined;
      onFetch = () => {
        if (edit === "title") conn.prepare("UPDATE drafts SET title='수정된 제목' WHERE id=?").run(item.id);
        if (edit === "body") conn.prepare("UPDATE drafts SET body_md='수정된 본문' WHERE id=?").run(item.id);
        if (edit === "topicId") conn.prepare("UPDATE drafts SET topic_id=? WHERE id=?").run(fresh.topicId, item.id);
        if (edit === "payload") store(item.id, { ...payload(item.id), generatedAt: "concurrent edit" });
        if (edit === "deletePayload") conn.prepare("DELETE FROM draft_body_images WHERE draft_id=?").run(item.id);
        if (["status", "scheduled", "published"].includes(edit)) {
          conn.prepare("UPDATE topics SET status=? WHERE id=?").run(edit === "status" ? "review" : edit, item.topicId);
        }
        editedState = state(item.id);
        editedRaw = raw(item.id);
      };
      const response = await request(item.id);
      onFetch = undefined;
      assert.equal(response.status, 409, edit);
      assert.match((await response.json()).error, /변경/);
      assert.deepEqual(state(item.id), editedState, edit);
      assert.equal(raw(item.id), editedRaw, edit);
      assert.deepEqual(await files(item.id), previousFiles, edit);
    }
    const inserted = await fixture(key, false);
    onFetch = () => store(inserted.id, { images: [], generatedAt: "concurrent insertion" });
    assert.equal((await request(inserted.id)).status, 409);
    onFetch = undefined;
    assert.equal(payload(inserted.id).generatedAt, "concurrent insertion");
    assert.deepEqual(await files(inserted.id), []);

    // 이미지 INSERT/UPDATE와 상태 갱신이 같은 트랜잭션이라 뒤쪽 실패도 원본으로 롤백된다.
    for (const [target, section] of [["images", 0], ["status", 0], ["insert", 0], ["status", -1]] as const) {
      const item = await fixture(key, target !== "insert");
      const previous = raw(item.id);
      const previousState = state(item.id);
      const previousFiles = await files(item.id);
      conn.exec(`CREATE TEMP TRIGGER image_regeneration_write_failure BEFORE ${target === "insert" ? "INSERT" : "UPDATE"}
        ON ${target === "status" ? "topics" : "draft_body_images"}
        WHEN NEW.${target === "status" ? "id" : "draft_id"}=${target === "status" ? item.topicId : item.id}
        BEGIN SELECT RAISE(ABORT, 'offline storage failure'); END`);
      try { assert.equal((await request(item.id, section)).status, 500); }
      finally { conn.exec("DROP TRIGGER image_regeneration_write_failure"); }
      assert.equal(raw(item.id), previous);
      assert.deepEqual(state(item.id), previousState);
      assert.deepEqual(await files(item.id), previousFiles);
    }

    // 다른 초안·경로 탈출·심볼릭 링크를 기존 URL에 넣어도 정리는 소유 파일만 만진다.
    const foreign = await fixture();
    const foreignImage = foreign.images[0];
    const foreignPath = recoveryImagePath(foreignImage.imageUrl!, foreign.id);
    for (const kind of ["foreign", "traversal", "absolute", "symlink", "shared"]) {
      const item = await fixture();
      const old = payload(item.id);
      let protectedPath = foreignPath;
      let url = foreignImage.imageUrl!;
      if (kind === "traversal") url = `/api/drafts/${item.id}/thumbnails/images/../${foreign.id}/${path.basename(foreignPath)}`;
      if (kind === "absolute") url = `https://offline.invalid${url}`;
      if (kind === "symlink") {
        protectedPath = path.join(item.directory, "linked.png");
        await fs.symlink(foreignPath, protectedPath);
        url = `/api/drafts/${item.id}/thumbnails/images/linked.png`;
      }
      if (kind === "shared") {
        url = old.images[0].imageUrl!;
        protectedPath = recoveryImagePath(url, item.id);
      }
      old.images = old.images.map((image) => image.sectionIndex === 0 ? { ...image, imageUrl: url } : image);
      store(item.id, old);
      assert.equal((await request(item.id)).status, 200);
      assert.equal(await exists(protectedPath), true, kind);
      assert.deepEqual(await fs.readFile(foreignPath), png);
    }
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of originalEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    conn.exec("ROLLBACK TO image_regeneration_tests; RELEASE image_regeneration_tests");
    for (const directory of directories) {
      removeJob(jobKey("thumbnails", Number(path.basename(directory))));
      await fs.rm(directory, { recursive: true, force: true });
    }
    if (!hadThumbnailRoot) await fs.rmdir(thumbnailRoot);
  }
  assert.deepEqual(snapshot(), before, "메인 러너의 기존 DB 행은 변경하지 않는다.");
}
