import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";
import { db, type BodyImagesPayload } from "../src/lib/db";
import { dataPath } from "../src/lib/data-path";
import { SQL_NOW, kstStamp } from "../src/lib/kst";
import { migrateDatabase } from "../src/lib/migrations";
import { getSetting, setSetting } from "../src/lib/settings-store";
import { recoverDraft, createRecoveryBudget, getRecoverySummary, readKnownRecoveryCauses } from "../src/lib/draft-recovery";
import { buildRecoveryPreventionPrompt, recoveryImageSourceKey, type RecoveryCandidate, type RecoveryImageInput, type RecoveryWriteInput } from "../src/lib/recovery-model";
import { rebindRecommendationTitle } from "../src/lib/topic-editorial";
import { reviewCompletionIssues } from "../src/lib/topic-state";
import { imageSlotsForBody } from "../src/lib/markdown";
import { createProjectBackup } from "./backup-utils";
import { archiveRecovery, claimRecovery, readRecoverySession, recoveryHash } from "../src/lib/recovery-store";
import { inspectDraftForPublication, prepareDraftForPublication } from "../src/lib/content-repair";
import { generateRecoveryCandidate } from "../src/lib/recovery-candidate";
import { currentDraftImageOperation, releaseDraftImageLock, tryAcquireDraftImageLock } from "../src/lib/draft-image-lock";

// 메인 러너가 격리한 DB만 사용한다. 작성·이미지는 모두 주입하며 실제 공급자를 호출하지 않는다.
export async function runDraftRecoveryTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR);
  assert.notEqual(path.resolve(dataPath()), path.resolve(process.cwd(), "data"));
  const conn = db();
  assert.equal(path.resolve(conn.name), path.resolve(dataPath("studio.db")));
  const prefix = `recovery-${randomUUID()}`;
  const topicIds: number[] = [];
  const draftIds: number[] = [];
  const keys = ["recovery_per_run", "recovery_write_max_attempts", "recovery_images_max_attempts", "recovery_attempt_timeout_min", "content_repair_max_attempts"];
  const oldSettings = keys.map((key) => [key, getSetting(key)] as const);
  const originalFetch = globalThis.fetch;
  const originalRealpath = fs.realpath;
  let decodePathChecks = 0;
  fs.realpath = (async (...args: Parameters<typeof fs.realpath>) => {
    decodePathChecks++;
    assert.equal(conn.inTransaction, false, "이미지 파일 디코드의 await는 SQLite 트랜잭션 밖에 둔다");
    return originalRealpath(...args);
  }) as typeof fs.realpath;
  let network = 0;
  globalThis.fetch = async () => { network++; throw new Error("복구 테스트 네트워크 금지"); };
  const body = "예금의 적용 조건은 약관에서 확인한다.";
  const longBody = Array.from({ length: 40 }, () => body).join("\n\n");
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toBuffer();
  let sequence = 0;
  const read = (id: number) => conn.prepare("SELECT * FROM drafts WHERE id=?").get(id) as { title: string; body_md: string; generation_choices: string };
  const scheduleRow = (id: number) => conn.prepare("SELECT * FROM publish_schedules WHERE draft_id=?").get(id) as { id: number; status: string; scheduled_at: string } | undefined;
  // 기본은 금지 표현이 없는 건강한 본문이다. 재작성이 필요한 경로는 빈 초안(empty)이나 강제 원인으로 만든다.
  async function fixture(options: { images?: boolean; empty?: boolean; bodyMd?: string } = {}) {
    const title = `${prefix}-${++sequence}`;
    const content = options.bodyMd ?? body;
    const topicId = Number(conn.prepare(`INSERT INTO topics (title,keyword,category,status,created_at) VALUES (?, '예금', '금융', 'review', ${SQL_NOW})`).run(title).lastInsertRowid);
    topicIds.push(topicId);
    const topic = { title, keyword: "예금", category: "금융", recommendation_context: null };
    const choices = JSON.stringify({ unrelated: { keep: true } });
    const draftId = Number(conn.prepare(`INSERT INTO drafts (topic_id,title,body_md,tags,meta_description,generation_choices,generated_at,updated_at)
      VALUES (?,?,?,'old tags','old description',?,${SQL_NOW},${SQL_NOW})`).run(topicId, title, options.empty ? "" : content, choices).lastInsertRowid);
    draftIds.push(draftId);
    if (options.images) {
      const payload = await images({ draftId, topicId, candidate: { title, bodyMd: content, tags: "", metaDescription: "", topic, choices }, signal: new AbortController().signal });
      conn.prepare(`INSERT INTO draft_body_images (draft_id,payload,generated_at) VALUES (?,?,${SQL_NOW})`).run(draftId, JSON.stringify(payload));
    }
    return { draftId, topicId, title, topic };
  }
  async function images(input: RecoveryImageInput): Promise<BodyImagesPayload> {
    input.signal.throwIfAborted();
    const dir = dataPath("thumbnails", String(input.draftId));
    await fs.mkdir(dir, { recursive: true });
    const name = `${randomUUID()}.png`;
    await fs.writeFile(path.join(dir, name), png);
    return { generatedAt: new Date().toISOString(), sourceKey: recoveryImageSourceKey(input.candidate.title, input.candidate.bodyMd),
      images: imageSlotsForBody(input.candidate.bodyMd).map((slot) => ({ sectionIndex: slot.sectionIndex, heading: slot.label,
        imageUrl: `/api/drafts/${input.draftId}/thumbnails/images/${name}`, status: "done" as const })) } as BodyImagesPayload;
  }
  const writeWith = (bodyMd: string) => async (input: RecoveryWriteInput): Promise<RecoveryCandidate> => {
    input.signal.throwIfAborted();
    const title = input.topic.title;
    const topic = { title, keyword: input.topic.keyword, category: input.topic.category,
      recommendation_context: rebindRecommendationTitle(input.topic.recommendation_context, title) };
    return { title, bodyMd, tags: "new tags", metaDescription: "new description", topic, choices: JSON.stringify({}) };
  };
  const write = (input: RecoveryWriteInput) => writeWith(input.previous.bodyMd.trim() ? input.previous.bodyMd : body)(input);
  const writeLong = (input: RecoveryWriteInput) => writeWith(longBody)(input);
  let writeFailures = 0;
  const failWrite = async (): Promise<RecoveryCandidate> => { writeFailures++; throw new Error("writer unavailable"); };
  function schedule(id: number, status = "pending") {
    conn.prepare(`INSERT INTO publish_schedules (draft_id,scheduled_at,slot_kind,status,created_at)
      VALUES (?,?,'morning',?,${SQL_NOW})`).run(id, kstStamp(new Date(Date.now() + 60_000)), status);
  }
  let forbiddenCalls = 0;
  const denied = async (): Promise<never> => { forbiddenCalls++; throw new Error("호출하면 안 되는 공급자"); };
  try {
    keys.forEach((key) => setSetting(key, key === "recovery_per_run" || key === "content_repair_max_attempts" ? "1" : key === "recovery_attempt_timeout_min" ? "15" : "2"));
    assert.throws(() => createRecoveryBudget(-1));
    assert.deepEqual(createRecoveryBudget(0), { remaining: 0, used: new Set() });
    assert.equal(buildRecoveryPreventionPrompt(["write_failed"]), buildRecoveryPreventionPrompt(["write_failed", "write_failed"]));

    const memory = new Database(":memory:");
    try {
      migrateDatabase(memory);
      assert.equal((memory.prepare("SELECT MAX(version) AS n FROM schema_migrations").get() as { n: number }).n, 10);
      assert.deepEqual(memory.prepare("PRAGMA foreign_key_list(recovery_sessions)").all(), []);
      memory.exec("DROP TABLE recovery_sessions; DELETE FROM schema_migrations WHERE version=10");
      assert.throws(() => migrateDatabase(memory, { beforeRecordVersion: (version) => { if (version === 10) throw new Error("injected rollback"); } }));
      assert.equal(memory.prepare("SELECT 1 FROM sqlite_schema WHERE name='recovery_sessions'").get(), undefined);
      migrateDatabase(memory);
      migrateDatabase(memory);
    } finally { memory.close(); }

    // 실패한 작성 뒤 새 작성, 이미지가 순서대로 실행되며 원본 파일은 먼저 보관된다.
    const first = await fixture({ images: true });
    const before = read(first.draftId);
    const oldPayload = conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(first.draftId) as { payload: string };
    const events: string[] = [];
    const firstBody = `${body}\n\n조건을 비교한다.`;
    const firstResult = await recoverDraft(first.draftId, { force: { cause: "write_failed", reasons: ["재작성 요청"] } }, {
      write: async (input) => {
        events.push("write");
        const summary = getRecoverySummary(first.draftId)!;
        assert.equal(summary.attempts.at(-1)?.outcome, "running");
        assert.equal(summary.attempts.at(-1)?.attempt, events.length);
        assert.ok((await fs.readdir(dataPath(summary.archivePath))).some((name) => name.endsWith(".json")));
        assert.deepEqual(read(first.draftId), before);
        if (events.length === 1) throw new Error("first writer unavailable");
        return writeWith(firstBody)(input);
      },
      images: async (input) => { events.push("images"); assert.deepEqual(read(first.draftId), before); return images(input); },
    });
    assert.equal(firstResult.status, "ready", firstResult.reasons.join("\n"));
    assert.deepEqual(events, ["write", "write", "images"]);
    assert.equal(read(first.draftId).body_md, firstBody);
    assert.deepEqual(reviewCompletionIssues(first.topicId, first.draftId), []);
    assert.deepEqual(JSON.parse(read(first.draftId).generation_choices).unrelated, { keep: true });
    const archive = dataPath(firstResult.summary!.archivePath);
    const manifests = (await fs.readdir(archive)).filter((name) => name.endsWith(".json"));
    const archived = JSON.parse(await fs.readFile(path.join(archive, manifests[0]), "utf8"));
    assert.deepEqual(archived.snapshot.draft, before);
    assert.equal(archived.snapshot.images.payload, oldPayload.payload);
    assert.ok(archived.files.length > 0);

    // 실제 파서·금지 검사를 통과한 자유 서술형만 이미지와 원자 교체로 이어진다.
    for (const failure of ["malformed", "prohibited"] as const) {
      const f = await fixture({ images: true }); let writes = 0; let imageCalls = 0;
      const original = read(f.draftId);
      const originalImages = conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(f.draftId);
      const validBody = `${body}\n\n가입하려는 예금의 약관에서 적용 조건을 확인하는 것이 출발점이다.`;
      const expectedReason = failure === "malformed" ? /필수 태그 누락/ : /확실한 수익/;
      const expectedCause = failure === "malformed" ? "write_failed" : "prohibited_content";
      const r = await recoverDraft(f.draftId, { force: { cause: "write_failed", reasons: ["재작성 요청"] } }, {
        write: async (input) => {
          writes++;
          assert.equal(imageCalls, 0, "실패한 본문에는 이미지를 생성하지 않는다");
          assert.deepEqual(read(f.draftId), original);
          assert.deepEqual(conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(f.draftId), originalImages);
          assert.deepEqual(input.previous, { title: original.title, bodyMd: original.body_md });
          const attempts = getRecoverySummary(f.draftId)!.attempts;
          assert.equal(attempts.at(-1)!.outcome, "running");
          assert.equal(attempts.at(-1)!.attempt, writes);
          if (writes === 2) {
            assert.equal(attempts[0].outcome, "failed");
            assert.ok(attempts[0].finishedAt);
            assert.equal(attempts[0].cause, expectedCause);
            assert.equal(input.feedback.cause, expectedCause);
            assert.match(input.feedback.reasons.join("\n"), expectedReason);
            assert.deepEqual(input.feedback.reasons, attempts[0].reasons);
          }
          return generateRecoveryCandidate(input, {
            readKnownCauses: () => [],
            write: async (request) => {
              const contextLine = request.messages[0].content.split("\n").find((line) => line.startsWith('{"previous":'))!;
              assert.deepEqual(JSON.parse(contextLine).validationReasons, input.feedback.reasons);
              assert.doesNotMatch(request.messages[0].content, /source_uses|원문 근거|필수 원문/);
              const responseBody = writes === 1 && failure === "prohibited" ? `${validBody}\n\n확실한 수익을 준다.` : validBody;
              const text = writes === 1 && failure === "malformed" ? `<title>${f.title}</title>`
                : `<title>${f.title}</title><meta>예금 적용 조건 확인</meta><tags>예금,약관</tags><body>${responseBody}</body>`;
              return { stop_reason: "end_turn", content: [{ type: "text", text }] };
            },
          });
        },
        images: async (input) => {
          imageCalls++;
          assert.equal(writes, 2);
          assert.ok(input.candidate.bodyMd.startsWith(validBody));
          assert.doesNotMatch(input.candidate.bodyMd, /한줄 코멘트/);
          const payload = await images(input);
          await input.checkpoint!(payload);
          assert.deepEqual(read(f.draftId), original, "전체 후보가 통과하기 전까지 원고를 교체하지 않는다");
          assert.deepEqual(conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(f.draftId), originalImages);
          return payload;
        },
      });
      assert.equal(r.status, "ready", r.reasons.join("\n"));
      assert.equal(writes, 2); assert.equal(imageCalls, 1);
      assert.deepEqual(r.summary!.attempts.map((attempt) => [attempt.action, attempt.outcome]),
        [["write", "failed"], ["write", "success"], ["images", "success"]]);
      assert.match(r.summary!.attempts[0].reasons.join("\n"), expectedReason);
      assert.equal(r.summary!.remaining.write, 0);
      assert.deepEqual(reviewCompletionIssues(f.topicId, f.draftId), []);
      assert.ok(read(f.draftId).body_md.startsWith(validBody));
      assert.doesNotMatch(read(f.draftId).body_md, /한줄 코멘트/);
    }

    // 건강한 본문에 이미지만 없으면 작가를 부르지 않고 현재 원고로 이미지만 만든다.
    const imagesOnly = await fixture(); let imagesOnlyCalls = 0;
    const imagesOnlyResult = await recoverDraft(imagesOnly.draftId, {}, { write: denied, images: async (input) => {
      imagesOnlyCalls++;
      assert.equal(input.candidate.bodyMd, body);
      return images(input);
    } });
    assert.equal(imagesOnlyResult.status, "ready", imagesOnlyResult.reasons.join("\n"));
    assert.equal(imagesOnlyCalls, 1);
    assert.equal(read(imagesOnly.draftId).body_md, body);
    assert.deepEqual(imagesOnlyResult.summary!.attempts.map((attempt) => [attempt.action, attempt.cause]), [["images", "images_missing"]]);
    // 이미 정상인 원고는 세션을 만들지 않고 그대로 준비 완료다.
    const alreadyReady = await recoverDraft(imagesOnly.draftId, {}, { write: denied, images: denied });
    assert.equal(alreadyReady.status, "ready");

    // 예전 원문 수집 원인으로 남은 대기는 알 수 없는 원인으로 버리고 현재 원고 상태로 판정한다.
    const legacyPending = await fixture({ images: true });
    conn.prepare("UPDATE drafts SET generation_choices=? WHERE id=?")
      .run(JSON.stringify({ recoveryPending: { cause: "source_gap", reasons: ["원문 부족"] } }), legacyPending.draftId);
    let legacyWrites = 0;
    const legacyResult = await recoverDraft(legacyPending.draftId, {}, { write: async (input) => { legacyWrites++; return write(input); }, images });
    assert.equal(legacyResult.status, "ready", legacyResult.reasons.join("\n"));
    assert.equal(legacyWrites, 0, "기존 이미지가 맞는 건강한 원고는 다시 쓰지 않는다");
    assert.equal(JSON.parse(read(legacyPending.draftId).generation_choices).recoveryPending, undefined);
    // 원고별 소진 이력은 재호출·새 DB 연결·새 draft_id에서도 유지된다.
    const exhausted = await fixture({ empty: true });
    writeFailures = 0;
    assert.equal((await recoverDraft(exhausted.draftId, {}, { write: failWrite, images: denied })).status, "held");
    assert.equal(writeFailures, 2);
    const key = getRecoverySummary(exhausted.draftId)!.inputKey;
    const restarted = new Database(dataPath("studio.db"));
    assert.equal(JSON.parse((restarted.prepare("SELECT attempts_json FROM recovery_sessions WHERE input_key=?").get(key) as { attempts_json: string }).attempts_json).length, 2);
    restarted.close();
    const replacement = Number(conn.prepare(`INSERT INTO drafts (topic_id,title,body_md,generation_choices,generated_at,updated_at)
      VALUES (?,'another placeholder','','{}',${SQL_NOW},${SQL_NOW})`).run(exhausted.topicId).lastInsertRowid);
    draftIds.push(replacement);
    conn.prepare("DELETE FROM drafts WHERE id=?").run(exhausted.draftId);
    assert.equal((await recoverDraft(replacement, {}, { write: failWrite, images: denied })).status, "held");
    assert.equal(writeFailures, 2); assert.equal(getRecoverySummary(replacement)!.inputKey, key);
    assert.equal(getRecoverySummary(replacement)!.exhausted, true);
    conn.prepare("UPDATE topics SET difficulty=3, topic_cluster='진단 수정', suggestion_reason='진단 설명 수정' WHERE id=?").run(exhausted.topicId);
    await recoverDraft(replacement, {}, { write: failWrite, images: denied });
    assert.equal(writeFailures, 2, "진단 분류 변경으로 동일 입력의 소진 횟수를 초기화하지 않는다");
    assert.equal(getRecoverySummary(replacement)!.inputKey, key);
    const exhaustedBudget = createRecoveryBudget(1);
    await recoverDraft(replacement, { budget: exhaustedBudget }, { write: denied, images: denied });
    assert.equal(exhaustedBudget.remaining, 1);
    assert.ok((await fs.readdir(dataPath("content-recoveries", key))).length);

    // 반환 전 중간 이미지도 남긴다. 실제 준비 함수가 진단을 추가해도 소진된 작가를 다시 부르지 않는다.
    const resume = await fixture({ empty: true }); let written = 0; let imageCalls = 0;
    const cacheFor = (draftId: number) => JSON.parse((conn.prepare("SELECT cache_json FROM recovery_sessions WHERE draft_id=?").get(draftId) as { cache_json: string }).cache_json) as {
      revision: string; images?: BodyImagesPayload; candidate?: RecoveryCandidate;
    };
    setSetting("recovery_write_max_attempts", "1");
    setSetting("recovery_images_max_attempts", "1");
    let partial!: BodyImagesPayload;
    let lateCheckpoint!: NonNullable<RecoveryImageInput["checkpoint"]>;
    const cancel = new AbortController();
    let releaseCancelled!: () => void;
    const cancelledGate = new Promise<void>((resolve) => { releaseCancelled = resolve; });
    let enteredCancelled!: () => void;
    const cancelledEntered = new Promise<void>((resolve) => { enteredCancelled = resolve; });
    let cancelledFinished = false;
    let lateImage!: string;
    const cancelling = recoverDraft(resume.draftId, { signal: cancel.signal }, {
      write: async (input) => { written++; return writeLong(input); }, images: async (input) => {
        imageCalls++;
        assert.ok(input.checkpoint);
        lateCheckpoint = input.checkpoint;
        const full = await images(input);
        assert.ok(full.images.length > 1);
        partial = { ...full, images: full.images.slice(0, 1) };
        await input.checkpoint(partial);
        assert.deepEqual(cacheFor(resume.draftId).images, partial);
        assert.equal(getRecoverySummary(resume.draftId)!.attempts.at(-1)!.outcome, "running");
        await assert.rejects(async () => input.checkpoint!({ ...partial, sourceKey: recoveryImageSourceKey("different title", longBody) }));
        assert.deepEqual(cacheFor(resume.draftId).images, partial);
        cancel.abort();
        enteredCancelled();
        await cancelledGate;
        const late = await images({ ...input, signal: new AbortController().signal });
        lateImage = path.basename(late.images[0].imageUrl!);
        return late;
      },
    }).then((value) => { cancelledFinished = true; return value; });
    await cancelledEntered;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(cancelledFinished, false);
      assert.ok(currentDraftImageOperation(resume.draftId));
      assert.equal(tryAcquireDraftImageLock(resume.draftId, "concurrent generation"), null);
      assert.equal((await recoverDraft(resume.draftId, {}, { write: denied, images: denied })).status, "deferred");
      assert.equal(claimRecovery(getRecoverySummary(resume.draftId)!.inputKey, resume.draftId, resume.topicId, {}), null);
      assert.equal(getRecoverySummary(resume.draftId)!.status, "running");
      assert.equal(getRecoverySummary(resume.draftId)!.attempts.at(-1)!.outcome, "running");
    } finally { releaseCancelled(); }
    const stopped = await cancelling;
    assert.equal(currentDraftImageOperation(resume.draftId), undefined);
    const afterDrain = tryAcquireDraftImageLock(resume.draftId, "after drain");
    assert.ok(afterDrain); releaseDraftImageLock(afterDrain);
    await assert.rejects(fs.access(dataPath("thumbnails", String(resume.draftId), lateImage)));
    await fs.access(dataPath("thumbnails", String(resume.draftId), path.basename(partial.images[0].imageUrl!)));
    assert.equal(stopped.status, "held"); assert.equal(written, 1);
    assert.equal(stopped.summary!.status, "held");
    assert.equal(stopped.summary!.attempts.at(-1)!.outcome, "interrupted");
    assert.equal(stopped.summary!.remaining.write, 0); assert.equal(stopped.summary!.remaining.images, 0);
    assert.deepEqual(stopped.summary, getRecoverySummary(resume.draftId));
    const checkpointCache = cacheFor(resume.draftId);
    assert.equal((await recoverDraft(resume.draftId, {}, { write: denied, images: denied })).status, "held");
    assert.deepEqual(cacheFor(resume.draftId), checkpointCache, "소진한 부분 결과는 설치하거나 추가 생성하지 않는다");
    await assert.rejects(async () => lateCheckpoint({ ...partial, images: [] }));
    assert.deepEqual(cacheFor(resume.draftId), checkpointCache);
    const resumeBeforePrep = read(resume.draftId);
    assert.equal(prepareDraftForPublication(resume.draftId).status, "held");
    const repairedChoices = JSON.parse(read(resume.draftId).generation_choices);
    assert.ok(repairedChoices.contentRepair.records.length);
    conn.prepare("UPDATE drafts SET generation_choices=? WHERE id=?")
      .run(JSON.stringify({ ...repairedChoices, recovery: { status: "held", diagnostic: "images interrupted" } }), resume.draftId);
    assert.equal(read(resume.draftId).body_md, resumeBeforePrep.body_md);
    setSetting("recovery_images_max_attempts", "2");
    const resumed = await recoverDraft(resume.draftId, {}, { write: denied, images: async (input) => {
      imageCalls++;
      assert.deepEqual(input.previous, partial);
      assert.equal(cacheFor(resume.draftId).revision, checkpointCache.revision);
      await assert.rejects(async () => lateCheckpoint({ ...partial, images: [] }));
      assert.deepEqual(cacheFor(resume.draftId).images, partial);
      const full = await images(input);
      return { ...full, images: full.images.map((image) => input.previous!.images.find((old) => old.sectionIndex === image.sectionIndex) ?? image) };
    } });
    assert.equal(resumed.status, "ready", resumed.reasons.join("\n")); assert.equal(written, 1); assert.equal(imageCalls, 2);
    assert.equal(getRecoverySummary(resume.draftId)!.attempts.filter((a) => a.outcome === "interrupted").length, 1);
    assert.equal(resumed.summary!.attempts.filter((a) => a.action === "write").length, 1);
    assert.deepEqual(JSON.parse(read(resume.draftId).generation_choices).contentRepair, repairedChoices.contentRepair);
    setSetting("recovery_write_max_attempts", "2");

    // 체크포인트를 쓰지 않는 공급자의 정상 반환 부분 결과도 다음 시도에 이어 준다.
    const partialReturn = await fixture({ empty: true });
    let returnedPartial!: BodyImagesPayload;
    let partialReturns = 0;
    const partialResult = await recoverDraft(partialReturn.draftId, {}, { write: writeLong, images: async (input) => {
      const full = await images(input);
      if (++partialReturns === 1) {
        returnedPartial = { ...full, images: full.images.slice(0, 1) };
        return returnedPartial;
      }
      assert.deepEqual(input.previous, returnedPartial);
      return full;
    } });
    assert.equal(partialResult.status, "ready", partialResult.reasons.join("\n"));
    assert.equal(partialReturns, 2);

    // 이후의 중간 저장은 전체 스냅샷·소유권 변화를 거절한다.
    for (const conflict of ["diagnostic", "schedule", "owner"] as const) {
      const f = await fixture({ empty: true });
      if (conflict === "schedule") schedule(f.draftId);
      let saved!: BodyImagesPayload;
      let checkpoint!: NonNullable<RecoveryImageInput["checkpoint"]>;
      const r = await recoverDraft(f.draftId, {}, { write: writeLong, images: async (input) => {
        checkpoint = input.checkpoint!;
        const full = await images(input);
        saved = { ...full, images: full.images.slice(0, 1) };
        await checkpoint(saved);
        const beforeCache = cacheFor(f.draftId);
        const owner = (conn.prepare("SELECT owner_token FROM recovery_sessions WHERE draft_id=?").get(f.draftId) as { owner_token: string }).owner_token;
        if (conflict === "diagnostic") conn.prepare("UPDATE drafts SET generation_choices=? WHERE id=?")
          .run(JSON.stringify({ ...JSON.parse(read(f.draftId).generation_choices), recovery: { status: "held" } }), f.draftId);
        else if (conflict === "schedule") conn.prepare("UPDATE publish_schedules SET status='processing' WHERE draft_id=?").run(f.draftId);
        else conn.prepare("UPDATE recovery_sessions SET owner_token='different-owner' WHERE draft_id=?").run(f.draftId);
        try { await assert.rejects(async () => checkpoint(full)); }
        finally {
          if (conflict === "owner") conn.prepare("UPDATE recovery_sessions SET owner_token=? WHERE draft_id=?").run(owner, f.draftId);
        }
        assert.deepEqual(cacheFor(f.draftId), beforeCache);
        if (conflict === "owner") throw new Error("owner changed during checkpoint");
        return full;
      } });
      assert.equal(r.status, conflict === "owner" ? "held" : "skipped");
      assert.deepEqual(cacheFor(f.draftId).images, saved);
      const beforeLate = cacheFor(f.draftId);
      await assert.rejects(async () => checkpoint({ ...saved, images: [] }));
      assert.deepEqual(cacheFor(f.draftId), beforeLate);
      assert.equal(read(f.draftId).body_md, "");
    }

    const imageOnly = await fixture(); let imageRetries = 0;
    const imageResult = await recoverDraft(imageOnly.draftId, {}, { write: denied, images: async (input) => {
      if (++imageRetries === 1) throw new Error("image unavailable"); return images(input);
    } });
    assert.equal(imageResult.status, "ready", imageResult.reasons.join("\n")); assert.equal(imageRetries, 2);

    // 파일이 있다는 사실만으로 기존/새 후보를 승인하지 않는다. 구버전 키도 디코드를 우회하지 못한다.
    for (const legacy of [false, true]) {
      const f = await fixture({ images: true });
      const row = conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(f.draftId) as { payload: string };
      const payload = JSON.parse(row.payload) as BodyImagesPayload;
      if (legacy) {
        delete payload.sourceKey;
        conn.prepare("UPDATE draft_body_images SET payload=? WHERE draft_id=?").run(JSON.stringify(payload), f.draftId);
      }
      await fs.writeFile(dataPath("thumbnails", String(f.draftId), path.basename(payload.images[0].imageUrl!)), "not a PNG");
      let generated = 0;
      const r = await recoverDraft(f.draftId, {}, { write: denied, images: async (input) => {
        const value = await images(input);
        if (++generated === 1) await fs.writeFile(dataPath("thumbnails", String(f.draftId), path.basename(value.images[0].imageUrl!)), png.subarray(0, png.length / 2));
        return value;
      } });
      assert.equal(r.status, "ready", r.reasons.join("\n"));
      assert.equal(generated, 2);
      assert.deepEqual(r.summary!.attempts.map((attempt) => attempt.outcome), ["failed", "success"]);
    }

    // 앞 슬롯 보완 뒤 중단돼도 방문하지 않은 뒤 슬롯과 원본은 남고, 늦은 쓰기만 종료 후 정리한다.
    setSetting("recovery_images_max_attempts", "1");
    for (const stop of ["cancel", "timeout"] as const) {
      for (const settle of ["return", "reject"] as const) {
        const f = await fixture({ images: true, bodyMd: longBody });
        const original = read(f.draftId);
        const payload = JSON.parse((conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(f.draftId) as { payload: string }).payload) as BodyImagesPayload;
        assert.ok(payload.images.length > 1);
        const originalName = path.basename(payload.images[1].imageUrl!);
        payload.images[0] = { ...payload.images[0], imageUrl: null, status: "failed" };
        const originalPayload = JSON.stringify(payload);
        conn.prepare("UPDATE draft_body_images SET payload=? WHERE draft_id=?").run(originalPayload, f.draftId);
        const abort = new AbortController();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let observeAbort!: () => void;
        const aborted = new Promise<void>((resolve) => { observeAbort = resolve; });
        let completed = false;
        let durable!: BodyImagesPayload;
        let lateName!: string;
        let fireTimeout!: () => void;
        let renewDrainLease!: () => void;
        const realTimeout = globalThis.setTimeout;
        const realInterval = globalThis.setInterval;
        globalThis.setInterval = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
          if (delay === 15 * 60_000 / 2) renewDrainLease = () => callback(...args);
          return realInterval(callback, delay, ...args);
        }) as typeof setInterval;
        if (stop === "timeout") globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
          if (delay === 15 * 60_000) fireTimeout = () => callback(...args);
          return realTimeout(callback, delay, ...args);
        }) as typeof setTimeout;
        try {
          const active = recoverDraft(f.draftId, { signal: abort.signal }, { write: denied, images: async (input) => {
            input.signal.addEventListener("abort", observeAbort, { once: true });
            const full = await images(input);
            await input.checkpoint!({ ...full, images: full.images.slice(0, 1) });
            durable = cacheFor(f.draftId).images!;
            assert.deepEqual(durable.images.slice(1), payload.images.slice(1));
            if (stop === "cancel") abort.abort(); else fireTimeout();
            await gate;
            const late = await images({ ...input, signal: new AbortController().signal });
            lateName = path.basename(late.images[0].imageUrl!);
            if (settle === "reject") throw new Error("late provider failure after write");
            return late;
          } }).then((value) => { completed = true; return value; });
          await aborted;
          try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.equal(completed, false);
            const owner = (conn.prepare("SELECT owner_token FROM recovery_sessions WHERE draft_id=?").get(f.draftId) as { owner_token: string }).owner_token;
            conn.prepare("UPDATE recovery_sessions SET lease_until=? WHERE draft_id=?").run(kstStamp(new Date(Date.now() - 60_000)), f.draftId);
            renewDrainLease();
            assert.equal((conn.prepare("SELECT owner_token FROM recovery_sessions WHERE draft_id=?").get(f.draftId) as { owner_token: string }).owner_token, owner);
            assert.equal(tryAcquireDraftImageLock(f.draftId, "generation during drain"), null);
            assert.equal((await recoverDraft(f.draftId, {}, { write: denied, images: denied })).status, "deferred");
            assert.equal(claimRecovery(getRecoverySummary(f.draftId)!.inputKey, f.draftId, f.topicId, {}), null);
            assert.equal(getRecoverySummary(f.draftId)!.status, "running");
            assert.equal(getRecoverySummary(f.draftId)!.attempts[0].outcome, "running");
            assert.deepEqual(read(f.draftId), original);
          } finally { release(); }
          const r = await active;
          assert.equal(r.status, "held");
          assert.equal(r.summary!.attempts[0].outcome, "interrupted");
           assert.equal(r.summary!.remaining.images, 0);
          assert.equal(currentDraftImageOperation(f.draftId), undefined);
          assert.deepEqual(cacheFor(f.draftId).images, durable);
          assert.deepEqual(read(f.draftId), original);
          assert.equal((conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(f.draftId) as { payload: string }).payload, originalPayload);
          await assert.rejects(fs.access(dataPath("thumbnails", String(f.draftId), lateName)));
          const expected = [originalName, path.basename(durable.images[0].imageUrl!)].sort();
          assert.deepEqual((await fs.readdir(dataPath("thumbnails", String(f.draftId)))).sort(), expected);
          for (const name of expected) assert.deepEqual(await fs.readFile(dataPath("thumbnails", String(f.draftId), name)), png);
          const resumed = await recoverDraft(f.draftId, {}, { write: denied, images: denied });
          assert.equal(resumed.status, "ready", resumed.reasons.join("\n"));
          assert.equal(resumed.summary!.attempts.length, 1, "정상 체크포인트 설치에 새 시도를 쓰지 않는다");
        } finally { release(); globalThis.setTimeout = realTimeout; globalThis.setInterval = realInterval; }
      }
    }
    setSetting("recovery_images_max_attempts", "2");

    // 마지막 허용 시도에서 완성한 후보도 재검사한다. 소진한 단계 밖의 남은 횟수는 쓰지 않는다.
    for (const variant of ["complete", "expired-owner", "unsafe", "unsafe-image-only", "image-key", "corrupt-image", "revision", "disabled"] as const) {
      const f = variant === "unsafe-image-only" ? await fixture({ bodyMd: longBody }) : await fixture({ empty: true });
      const original = read(f.draftId);
      setSetting("recovery_write_max_attempts", "1");
      setSetting("recovery_images_max_attempts", "1");
      const abort = new AbortController();
      const stopped = await recoverDraft(f.draftId, { signal: abort.signal }, {
        write: writeLong, images: async (input) => {
          const complete = await images(input);
          await input.checkpoint!(complete);
          abort.abort();
          return complete;
        },
      });
      assert.equal(stopped.status, "held");
      assert.equal(stopped.summary!.exhausted, true);
      const session = readRecoverySession(stopped.summary!.inputKey)!;
      const cached = JSON.parse(session.cache_json);
      if (variant === "unsafe" || variant === "unsafe-image-only") cached.candidate.bodyMd += "\n\n확실한 수익을 준다.";
      if (variant === "image-key") cached.images.sourceKey = "wrong-source-key";
      if (variant === "corrupt-image") await fs.writeFile(dataPath("thumbnails", String(f.draftId), path.basename(cached.images.images[0].imageUrl)), "invalid image");
      if (variant === "revision") conn.prepare("UPDATE drafts SET tags='changed metadata' WHERE id=?").run(f.draftId);
      if (variant === "disabled") {
        setSetting("recovery_per_run", "0");
        const disabled = await recoverDraft(f.draftId, {}, { write: denied, images: denied });
        assert.equal(disabled.status, "held", "AI 실행 끄기는 완료 캐시 설치도 막는다");
        assert.deepEqual(readRecoverySession(session.input_key), session);
        assert.deepEqual(read(f.draftId), original);
        setSetting("recovery_per_run", "1");
        setSetting("recovery_write_max_attempts", "0");
        setSetting("recovery_images_max_attempts", "0");
      }
      conn.prepare("UPDATE recovery_sessions SET cache_json=? WHERE input_key=?").run(JSON.stringify(cached), session.input_key);
      if (variant === "expired-owner") conn.prepare("UPDATE recovery_sessions SET owner_token='expired-test-owner',lease_until=?,status='running' WHERE input_key=?")
        .run(kstStamp(new Date(Date.now() - 60_000)), session.input_key);
      const beforeRetry = readRecoverySession(session.input_key)!;
      const resumed = await recoverDraft(f.draftId, {}, { write: denied, images: denied });
      assert.equal(resumed.status, variant === "complete" || variant === "expired-owner" ? "ready" : "held", resumed.reasons.join("\n"));
      assert.deepEqual(resumed.summary!.attempts, stopped.summary!.attempts, "완료 캐시 설치는 공급자 시도를 추가하거나 복원하지 않는다");
      assert.equal(resumed.summary!.active, false);
      if (resumed.status !== "ready") {
        assert.equal(read(f.draftId).body_md, original.body_md);
        assert.equal(read(f.draftId).generation_choices, original.generation_choices);
        assert.equal(conn.prepare("SELECT 1 FROM draft_body_images WHERE draft_id=?").get(f.draftId), undefined);
        const repeated = await recoverDraft(f.draftId, {}, { write: denied, images: denied });
        assert.equal(repeated.status, "held");
        assert.deepEqual(repeated.summary!.attempts, stopped.summary!.attempts, "거절된 재개도 다른 단계의 공급자 예산을 열지 않는다");
      }
      if (variant === "disabled") {
        assert.deepEqual(readRecoverySession(session.input_key), beforeRetry, "전체 끄기는 임대·캐시·이력 갱신도 시작하지 않는다");
        assert.equal(resumed.summary!.disabled, true);
        setSetting("recovery_write_max_attempts", "1");
        setSetting("recovery_images_max_attempts", "1");
        const enabled = await recoverDraft(f.draftId, {}, { write: denied, images: denied });
        assert.equal(enabled.status, "ready", enabled.reasons.join("\n"));
        assert.deepEqual(enabled.summary!.attempts, stopped.summary!.attempts);
      }
      setSetting("recovery_write_max_attempts", "2");
      setSetting("recovery_images_max_attempts", "2");
    }

    // 강제 재작성 실패는 건강한 기존 원고와 이미지를 그대로 보존한다.
    const forced = await fixture({ images: true });
    const forcedBefore = read(forced.draftId);
    const forcedImages = conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(forced.draftId);
    let forcedWrites = 0;
    const forcedResult = await recoverDraft(forced.draftId, { force: { cause: "write_failed", reasons: ["new candidate invalid"] } }, { write: async () => { forcedWrites++; throw new Error("invalid replacement"); }, images: denied });
    assert.equal(forcedResult.status, "held"); assert.deepEqual(read(forced.draftId), forcedBefore);
    assert.equal(forcedWrites, 2);
    assert.deepEqual(conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(forced.draftId), forcedImages);

    // 이미 등록된 형제 예약까지 주제 전체를 잠그며 실행량 대기는 아무것도 변경하지 않는다.
    const registered = await fixture(); schedule(registered.draftId, "submitted_unverified");
    const registeredBefore = read(registered.draftId);
    assert.equal((await recoverDraft(registered.draftId, {}, { write: denied, images: denied })).status, "skipped");
    assert.deepEqual(read(registered.draftId), registeredBefore); assert.equal(getRecoverySummary(registered.draftId), undefined);
    const deferred = await fixture(); const deferredBefore = read(deferred.draftId);
    assert.equal((await recoverDraft(deferred.draftId, { budget: createRecoveryBudget(0) }, { write: denied, images: denied })).status, "deferred");
    assert.deepEqual(read(deferred.draftId), deferredBefore); assert.equal(getRecoverySummary(deferred.draftId), undefined);
    setSetting("recovery_per_run", "0");
    assert.equal((await recoverDraft(deferred.draftId, {}, { write: denied, images: denied })).status, "held");
    assert.deepEqual(read(deferred.draftId), deferredBefore); setSetting("recovery_per_run", "1");

    // AI 복구와 좁은 규칙 교정은 독립 설정이다. 강제 재작성은 규칙 교정으로 대신 성공시키지 않는다.
    for (const disabledAi of ["per-run", "all-stages"] as const) {
      setSetting("recovery_per_run", disabledAi === "per-run" ? "0" : "1");
      for (const key of ["recovery_write_max_attempts", "recovery_images_max_attempts"]) {
        setSetting(key, disabledAi === "all-stages" ? "0" : "2");
      }
      for (const repairLimit of [1, 0]) {
        setSetting("content_repair_max_attempts", String(repairLimit));
        const f = await fixture({ images: true, bodyMd: "내 계좌의 재원 구성을 확인해야 한다." });
        assert.equal(inspectDraftForPublication(f.draftId).status, repairLimit ? "repairable" : "held");
        const before = read(f.draftId);
        const beforeImages = conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(f.draftId);
        const forced = await recoverDraft(f.draftId, { force: { cause: "write_failed", reasons: ["재작성 요청"] } }, { write: denied, images: denied });
        assert.equal(forced.status, "held");
        assert.deepEqual(read(f.draftId), before);
        assert.deepEqual(conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(f.draftId), beforeImages);
        const result = await recoverDraft(f.draftId, {}, { write: denied, images: denied });
        assert.equal(result.status, repairLimit ? "ready" : "held", result.reasons.join("\n"));
        assert.equal(result.wasRepaired, !!repairLimit);
        assert.equal(getRecoverySummary(f.draftId), undefined, "규칙 교정은 AI 복구 세션이나 시도를 만들지 않는다");
        if (repairLimit) {
          assert.equal(read(f.draftId).body_md, "계좌의 재원 구성을 확인해야 한다.");
          assert.equal(result.imagesReady, true);
          assert.deepEqual(reviewCompletionIssues(f.topicId, f.draftId), []);
        } else {
          assert.deepEqual(read(f.draftId), before);
          assert.deepEqual(conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(f.draftId), beforeImages);
        }
      }
    }
    setSetting("content_repair_max_attempts", "1");
    setSetting("recovery_per_run", "1");
    for (const key of ["recovery_write_max_attempts", "recovery_images_max_attempts"]) setSetting(key, "2");

    const shared = createRecoveryBudget(1);
    const sharedFirst = await fixture({ empty: true }); const sharedSecond = await fixture();
    await recoverDraft(sharedFirst.draftId, { budget: shared }, { write: failWrite, images: denied });
    assert.equal(shared.remaining, 0); assert.equal(shared.used.size, 1);
    await recoverDraft(sharedFirst.draftId, { budget: shared }, { write: failWrite, images: denied });
    assert.equal(shared.remaining, 0); assert.equal(shared.used.size, 1);
    assert.equal((await recoverDraft(sharedSecond.draftId, { budget: shared }, { write: denied, images: denied })).status, "deferred");

    // 정확한 옛 pending 초안만 바꾸고 예약 ID·시각·새 형제 원고는 유지한다.
    const pending = await fixture({ empty: true }); schedule(pending.draftId);
    conn.prepare("UPDATE topics SET status='scheduled' WHERE id=?").run(pending.topicId);
    const sibling = Number(conn.prepare(`INSERT INTO drafts (topic_id,title,body_md,generated_at,updated_at) VALUES (?,'sibling','untouched',${SQL_NOW},${SQL_NOW})`).run(pending.topicId).lastInsertRowid);
    draftIds.push(sibling);
    const siblingBefore = read(sibling); const pendingBefore = scheduleRow(pending.draftId);
    const pendingResult = await recoverDraft(pending.draftId, {}, { write, images });
    assert.equal(pendingResult.status, "ready", pendingResult.reasons.join("\n"));
    assert.deepEqual(scheduleRow(pending.draftId), pendingBefore); assert.deepEqual(read(sibling), siblingBefore);

    // await 중 편집/예약 claim은 마지막 원자 교체를 막는다.
    for (const claim of [false, true]) {
      const f = await fixture({ empty: true }); if (claim) schedule(f.draftId);
      const old = read(f.draftId);
      const r = await recoverDraft(f.draftId, {}, { images, write: async (input) => {
        if (claim) conn.prepare("UPDATE publish_schedules SET status='processing' WHERE draft_id=?").run(f.draftId);
        else conn.prepare("UPDATE drafts SET tags='human edit' WHERE id=?").run(f.draftId);
        return write(input);
      } });
      assert.equal(r.status, "skipped");
      assert.equal(read(f.draftId).body_md, old.body_md);
      if (claim) assert.equal(scheduleRow(f.draftId)?.status, "processing");
      else assert.equal((conn.prepare("SELECT tags FROM drafts WHERE id=?").get(f.draftId) as { tags: string }).tags, "human edit");
    }

    // 동시 실행과 만료된 소유자 모두 추가 외부 작업/늦은 커밋을 하지 못한다.
    const concurrent = await fixture({ empty: true }); let unblock!: () => void;
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    let entered!: () => void; const enteredGate = new Promise<void>((resolve) => { entered = resolve; });
    const active = recoverDraft(concurrent.draftId, {}, { images, write: async (input) => { entered(); await gate; return write(input); } });
    await enteredGate;
    assert.equal(getRecoverySummary(concurrent.draftId)!.active, true);
    assert.equal((await recoverDraft(concurrent.draftId, {}, { write: denied, images: denied })).status, "deferred");
    assert.equal(claimRecovery(getRecoverySummary(concurrent.draftId)!.inputKey, concurrent.draftId, concurrent.topicId, {}), null);
    const otherConnection = new Database(dataPath("studio.db"));
    try {
      assert.throws(() => otherConnection.prepare(`INSERT INTO recovery_sessions
        SELECT 'another-active-root',draft_id,topic_id,draft_ids,original_json,attempts_json,cache_json,status,reasons_json,'another-owner',lease_until,created_at,updated_at
        FROM recovery_sessions WHERE draft_id=?`).run(concurrent.draftId), /UNIQUE/);
    } finally { otherConnection.close(); }
    conn.prepare("UPDATE recovery_sessions SET lease_until=? WHERE draft_id=?").run(kstStamp(new Date(Date.now() - 60_000)), concurrent.draftId);
    const beforeObservation = readRecoverySession(getRecoverySummary(concurrent.draftId)!.inputKey)!;
    assert.equal(getRecoverySummary(concurrent.draftId)!.status, "running");
    assert.equal(getRecoverySummary(concurrent.draftId)!.active, false);
    assert.deepEqual(readRecoverySession(beforeObservation.input_key), beforeObservation, "만료 조회는 이력이나 DB 시각을 갱신하지 않는다");
    unblock();
    const expired = await active;
    assert.equal(expired.status, "held");
    assert.equal(expired.summary!.status, "held");
    assert.equal(expired.summary!.attempts[0].outcome, "interrupted");
    assert.deepEqual(expired.summary, getRecoverySummary(concurrent.draftId));
    assert.equal(getRecoverySummary(concurrent.draftId)!.attempts[0].outcome, "interrupted");
    const afterExpiry = await recoverDraft(concurrent.draftId, {}, { write, images });
    assert.equal(afterExpiry.status, "ready", afterExpiry.reasons.join("\n"));
    assert.equal(getRecoverySummary(concurrent.draftId)!.attempts.filter((a) => a.action === "write").length, 2);

    // 실제 대기 시간 경로는 타이머만 단축한다. 취소를 무시하고 늦게 반환해도 원고는 바뀌지 않는다.
    const timeoutFixture = await fixture({ empty: true }); const timeoutBefore = read(timeoutFixture.draftId);
    const realTimeout = globalThis.setTimeout;
    let resolveLate!: (candidate: RecoveryCandidate) => void;
    let lateInput!: RecoveryWriteInput;
    let timeoutAborted!: () => void;
    const timeoutAbort = new Promise<void>((resolve) => { timeoutAborted = resolve; });
    let timedFinished = false;
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
      realTimeout(callback, delay === 15 * 60_000 ? 5 : delay, ...args)) as typeof setTimeout;
    try {
      const timing = recoverDraft(timeoutFixture.draftId, {}, { images: denied,
        write: async (input) => {
          lateInput = input;
          input.signal.addEventListener("abort", timeoutAborted, { once: true });
          return new Promise<RecoveryCandidate>((resolve) => { resolveLate = resolve; });
        } }).then((value) => { timedFinished = true; return value; });
      await timeoutAbort;
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(timedFinished, false);
        assert.ok(currentDraftImageOperation(timeoutFixture.draftId));
        assert.equal(tryAcquireDraftImageLock(timeoutFixture.draftId, "concurrent generation"), null);
        assert.equal((await recoverDraft(timeoutFixture.draftId, {}, { write: denied, images: denied })).status, "deferred");
        assert.equal(claimRecovery(getRecoverySummary(timeoutFixture.draftId)!.inputKey, timeoutFixture.draftId, timeoutFixture.topicId, {}), null);
        assert.equal(getRecoverySummary(timeoutFixture.draftId)!.attempts[0].outcome, "running");
        assert.deepEqual(read(timeoutFixture.draftId), timeoutBefore);
      } finally { resolveLate(await write({ ...lateInput, signal: new AbortController().signal })); }
      const timed = await timing;
      assert.equal(timed.status, "held"); assert.equal(lateInput.signal.aborted, true);
      assert.equal(timed.summary!.status, "held");
      assert.equal(timed.summary!.attempts[0].outcome, "interrupted");
      assert.equal(timed.summary!.remaining.write, 1);
      assert.deepEqual(timed.summary, getRecoverySummary(timeoutFixture.draftId));
      assert.equal(currentDraftImageOperation(timeoutFixture.draftId), undefined);
      assert.deepEqual(read(timeoutFixture.draftId), timeoutBefore);
      assert.equal(getRecoverySummary(timeoutFixture.draftId)!.attempts[0].outcome, "interrupted");
    } finally { globalThis.setTimeout = realTimeout; }

    // pending -> failed 상태 변경은 원고별 시도 키를 바꾸지 않는다.
    const failedSchedule = await fixture({ empty: true }); schedule(failedSchedule.draftId);
    writeFailures = 0;
    await recoverDraft(failedSchedule.draftId, {}, { write: failWrite, images: denied });
    const failedKey = getRecoverySummary(failedSchedule.draftId)!.inputKey;
    assert.equal(scheduleRow(failedSchedule.draftId)?.status, "failed");
    await recoverDraft(failedSchedule.draftId, {}, { write: failWrite, images: denied });
    assert.equal(writeFailures, 2); assert.equal(getRecoverySummary(failedSchedule.draftId)!.inputKey, failedKey);

    const corrupted = await fixture();
    conn.prepare("UPDATE topics SET recommendation_context=? WHERE id=?").run("{}", corrupted.topicId);
    const corruptBefore = read(corrupted.draftId);
    const corruptTopic = conn.prepare("SELECT * FROM topics WHERE id=?").get(corrupted.topicId);
    assert.equal((await recoverDraft(corrupted.draftId, {}, { write: denied, images: denied })).status, "held");
    assert.deepEqual(read(corrupted.draftId), corruptBefore); assert.equal(getRecoverySummary(corrupted.draftId), undefined);
    assert.deepEqual(conn.prepare("SELECT * FROM topics WHERE id=?").get(corrupted.topicId), corruptTopic);

    // 보관 경로 실패 시 외부 작업과 원고 수정은 모두 0이다.
    const archiveFailure = await fixture();
    const archiveRoot = dataPath("content-recoveries"); const movedArchive = dataPath(`recoveries-${prefix}`);
    await fs.rename(archiveRoot, movedArchive); await fs.writeFile(archiveRoot, "not a directory");
    try {
      const old = read(archiveFailure.draftId);
      const r = await recoverDraft(archiveFailure.draftId, {}, { write: denied, images: denied });
      assert.equal(r.status, "held"); assert.equal(getRecoverySummary(archiveFailure.draftId)!.attempts.length, 0);
      assert.deepEqual(read(archiveFailure.draftId), old);
    } finally { await fs.rm(archiveRoot); await fs.rename(movedArchive, archiveRoot); }

    // 최종 manifest는 완성된 임시 파일만 게시한다. 부분 쓰기·게시 실패 뒤 같은 원본으로 재시도한다.
    // 건강한 원고는 보관 없이 준비 완료로 끝나므로 강제 재작성으로 보관 경로를 지나게 한다.
    const rewrite = { cause: "write_failed" as const, reasons: ["보관 경로 확인"] };
    for (const failure of ["partial-write", "publish", "legacy-partial", "corrupt-complete", "changed-original"] as const) {
      const f = await fixture({ images: true });
      const original = read(f.draftId);
      const payload = JSON.parse((conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(f.draftId) as { payload: string }).payload) as BodyImagesPayload;
      const urls = payload.images.map((image) => image.imageUrl!);
      const originalFile = dataPath("thumbnails", String(f.draftId), path.basename(urls[0]));
      const writeFile = fsSync.writeFileSync;
      const link = fsSync.linkSync;
      let injected = false;
      fsSync.writeFileSync = ((file: Parameters<typeof fsSync.writeFileSync>[0], data: Parameters<typeof fsSync.writeFileSync>[1], options?: Parameters<typeof fsSync.writeFileSync>[2]) => {
        if (!injected && typeof data === "string" && data.startsWith('{"schemaVersion":1,"snapshot":')) {
          injected = true;
          if (failure === "partial-write") {
            writeFile(file, data.slice(0, Math.floor(data.length / 2)), options);
            throw new Error("injected partial manifest write");
          }
        }
        return writeFile(file, data, options);
      }) as typeof fsSync.writeFileSync;
      fsSync.linkSync = ((source, destination) => {
        if (failure === "publish" || failure === "legacy-partial" || failure === "corrupt-complete" || failure === "changed-original") {
          if (failure !== "publish") {
            const content = fsSync.readFileSync(source, "utf8");
            writeFile(destination, failure === "corrupt-complete" ? content.replace('"hash":"', '"hash":"corrupt-') : content.slice(0, -12));
          }
          throw new Error("injected manifest publication failure");
        }
        return link(source, destination);
      }) as typeof fsSync.linkSync;
      let failed: Awaited<ReturnType<typeof recoverDraft>>;
      try { failed = await recoverDraft(f.draftId, { force: rewrite }, { write: denied, images: denied }); }
      finally { fsSync.writeFileSync = writeFile; fsSync.linkSync = link; }
      assert.ok(injected);
      assert.equal(failed.status, "held");
      assert.equal(failed.summary!.attempts.length, 0);
      assert.deepEqual(read(f.draftId), original);
      assert.deepEqual(await fs.readFile(originalFile), png);
      const session = readRecoverySession(failed.summary!.inputKey)!;
      const snapshot = JSON.parse(session.original_json);
      const directory = dataPath(failed.summary!.archivePath);
      const manifest = path.join(directory, `${f.draftId}-${recoveryHash(snapshot)}.json`);
      if (failure === "partial-write" || failure === "publish") await assert.rejects(fs.access(manifest));
      if (failure === "legacy-partial") {
        const truncated = await fs.readFile(manifest);
        fsSync.linkSync = () => { throw new Error("injected publication failure after quarantine"); };
        try {
          const interrupted = await recoverDraft(f.draftId, { force: rewrite }, { write: denied, images: denied });
          assert.equal(interrupted.status, "held");
          assert.equal(interrupted.summary!.attempts.length, 0);
          await assert.rejects(fs.access(manifest));
          const quarantine = (await fs.readdir(directory)).find((name) => name.includes(".quarantine-"))!;
          assert.deepEqual(await fs.readFile(path.join(directory, quarantine)), truncated);
          assert.deepEqual(read(f.draftId), original);
        } finally { fsSync.linkSync = link; }
      }
      if (failure === "changed-original") await fs.writeFile(originalFile, Buffer.concat([png, Buffer.from("changed")]));
      if (failure === "corrupt-complete" || failure === "changed-original") {
        const broken = await fs.readFile(manifest);
        const retry = await recoverDraft(f.draftId, { force: rewrite }, { write: denied, images: denied });
        assert.equal(retry.status, "held");
        assert.equal(retry.summary!.attempts.length, 0);
        assert.deepEqual(await fs.readFile(manifest), broken);
        assert.deepEqual(read(f.draftId), original);
        continue;
      }
      let observedArchive = false;
      const retry = await recoverDraft(f.draftId, { force: rewrite }, { write: async (input) => {
        observedArchive = true;
        const saved = JSON.parse(await fs.readFile(manifest, "utf8"));
        assert.deepEqual(saved.snapshot, snapshot);
        for (const file of saved.files) assert.deepEqual(await fs.readFile(path.join(directory, file.copy)), png);
        return write(input);
      }, images });
      assert.equal(retry.status, "ready", retry.reasons.join("\n"));
      assert.ok(observedArchive);
      assert.deepEqual(await fs.readFile(originalFile), png);
      if (failure === "legacy-partial") assert.equal((await fs.readdir(directory)).filter((name) => name.includes(".quarantine-")).length, 1);
      const complete = await fs.readFile(manifest);
      archiveRecovery(session, f.draftId, snapshot, urls);
      assert.deepEqual(await fs.readFile(manifest), complete, "완성 보관은 바이트 그대로 불변이다");
    }

    const backupRoot = dataPath(`backup-${prefix}`);
    try {
      const manifest = await createProjectBackup({ root: dataPath(`empty-project-${prefix}`), backupDir: backupRoot, dataDir: dataPath() });
      assert.ok(manifest.files.some((file) => file.path.startsWith("data/content-recoveries/")));
    } finally { await fs.rm(backupRoot, { recursive: true, force: true }); }
    assert.ok(readKnownRecoveryCauses().includes("write_failed"));
    assert.equal(network, 0);
    assert.equal(forbiddenCalls, 0);
    assert.ok(decodePathChecks > 0);
  } finally {
    globalThis.fetch = originalFetch;
    fs.realpath = originalRealpath;
    for (const [key, value] of oldSettings) {
      if (value === null || value === undefined) conn.prepare("DELETE FROM settings WHERE key=?").run(key); else setSetting(key, value);
    }
    for (const topicId of topicIds) {
      const rows = conn.prepare("SELECT input_key FROM recovery_sessions WHERE topic_id=?").all(topicId) as { input_key: string }[];
      for (const row of rows) await fs.rm(dataPath("content-recoveries", row.input_key), { recursive: true, force: true });
      conn.prepare("DELETE FROM recovery_sessions WHERE topic_id=?").run(topicId);
      conn.prepare("DELETE FROM topics WHERE id=?").run(topicId);
    }
    for (const draftId of draftIds) await fs.rm(dataPath("thumbnails", String(draftId)), { recursive: true, force: true });
    const repairFiles = await fs.readdir(dataPath("content-repairs")).catch(() => [] as string[]);
    for (const file of repairFiles) if (draftIds.some((id) => file.startsWith(`${id}-`))) await fs.rm(dataPath("content-repairs", file));
  }
}
