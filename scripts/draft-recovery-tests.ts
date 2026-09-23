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
import { recoverDraft, createRecoveryBudget, createRecoveryEvidenceRecheck, getRecoverySummary, readKnownRecoveryCauses } from "../src/lib/draft-recovery";
import { buildRecoveryPreventionPrompt, recoveryImageSourceKey, type RecoveryCandidate, type RecoveryImageInput, type RecoveryWriteInput } from "../src/lib/recovery-model";
import { createEvidenceRecord, parseEvidenceRecord } from "../src/lib/draft-evidence-record";
import { evidenceId, isDraftEvidence, type DraftEvidence } from "../src/lib/evidence-contract";
import { rebindRecommendationTitle, type RecommendationContext } from "../src/lib/topic-editorial";
import { reviewCompletionIssues } from "../src/lib/topic-state";
import { imageSlotsForBody } from "../src/lib/markdown";
import { createDraftEvidenceFixture } from "./draft-evidence-record-tests";
import { createProjectBackup } from "./backup-utils";
import { archiveRecovery, claimRecovery, readRecoverySession, recoveryHash } from "../src/lib/recovery-store";
import { inspectDraftForPublication, prepareDraftForPublication } from "../src/lib/content-repair";
import { generateRecoveryCandidate } from "../src/lib/recovery-candidate";
import { currentDraftImageOperation, releaseDraftImageLock, tryAcquireDraftImageLock } from "../src/lib/draft-image-lock";
import { collectDraftEvidence } from "../src/lib/draft-evidence";
import { GET as getDraft } from "../src/app/api/drafts/[id]/route";
import { POST as recheckEvidence } from "../src/app/api/drafts/[id]/evidence/route";
import { spawnSync } from "node:child_process";

// 새 프로세스에서 실제 복구 API·작가 파서·이미지 후처리를 실행한다. 외부 전송만 모의 응답이다.
export async function runEvidenceRecheckRestartTest(draftId: number): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR);
  assert.notEqual(path.resolve(dataPath()), path.resolve("data"));
  Object.assign(process.env, { AWS_BEARER_TOKEN_BEDROCK: "offline-recheck", AWS_REGION: "us-east-1",
    AZURE_OPENAI_ENDPOINT: "https://recheck-image.invalid/openai/v1", AZURE_OPENAI_API_KEY: "offline-recheck" });
  const { anthropic } = await import("../src/lib/anthropic");
  const { POST } = await import("../src/app/api/drafts/[id]/recovery/route");
  const { TINY_PNG } = await import("./image-fixture");
  const client = anthropic();
  const before = getRecoverySummary(draftId)!;
  assert.equal(before.exhausted, true);
  const choices = (db().prepare("SELECT generation_choices FROM drafts WHERE id=?").get(draftId) as { generation_choices: string }).generation_choices;
  const collection = parseEvidenceRecord(choices)!.collection;
  const uses = collection.requirements.map((requirement) => {
    const source = collection.sources.find((s) => requirement.sourceIds.includes(s.id))!;
    const excerpt = source.excerpts.find((e) => requirement.excerptIds.includes(e.id))!;
    return { requirementId: requirement.id, sourceId: source.id, excerptId: excerpt.id, claim: excerpt.text };
  });
  let writes = 0; let imageRequests = 0; let unexpected = 0;
  const oldFetch = globalThis.fetch;
  client.post = () => { unexpected++; throw new Error("실제 SDK 전송 금지"); };
  Object.defineProperty(client.messages, "stream", { configurable: true, value: () => {
    writes++;
    assert.equal(writes, 1);
    const text = `<title>${collection.request.title}</title><meta>납입 이력 안내</meta><tags>청약통장</tags><body>${uses.map((u) => u.claim).join("\n\n")}</body><source_uses>${JSON.stringify(uses)}</source_uses>`;
    return { finalMessage: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text }] }) };
  } });
  globalThis.fetch = async (url) => {
    if (String(url) !== "https://recheck-image.invalid/openai/v1/images/generations") {
      unexpected++; throw new Error("재개 중 원문 수집·실제 네트워크 금지");
    }
    imageRequests++;
    return Response.json({ data: [{ b64_json: TINY_PNG.toString("base64") }] });
  };
  try {
    const params = { params: Promise.resolve({ id: String(draftId) }) };
    const url = `http://localhost/api/drafts/${draftId}`;
    const { revision } = await (await getDraft(new Request(url), params)).json();
    const response = await POST(new Request(`${url}/recovery`, { method: "POST", body: JSON.stringify({ expectedRevision: revision }) }), params);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.status, "ready", result.reasons.join(" "));
    assert.equal(result.draftId, draftId);
    assert.equal(result.summary.inputKey, before.inputKey);
    assert.deepEqual(result.summary.attempts.slice(0, before.attempts.length), before.attempts);
    assert.deepEqual(result.summary.remaining, { collect: 0, write: 1, images: 1 });
    assert.equal(writes, 1);
    const saved = db().prepare("SELECT body_md,generation_choices FROM drafts WHERE id=?").get(draftId) as { body_md: string; generation_choices: string };
    assert.equal(imageRequests, imageSlotsForBody(saved.body_md).length);
    assert.equal(JSON.parse(saved.generation_choices).evidenceRecheck, undefined);
    assert.equal(unexpected, 0);
  } finally { globalThis.fetch = oldFetch; }
}

// 메인 러너가 격리한 DB만 사용한다. 수집·작성·이미지는 모두 주입하며 실제 공급자를 호출하지 않는다.
export async function runDraftRecoveryTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR);
  assert.notEqual(path.resolve(dataPath()), path.resolve(process.cwd(), "data"));
  const conn = db();
  assert.equal(path.resolve(conn.name), path.resolve(dataPath("studio.db")));
  const prefix = `recovery-${randomUUID()}`;
  const topicIds: number[] = [];
  const draftIds: number[] = [];
  const keys = ["recovery_per_run", "recovery_collect_max_attempts", "recovery_write_max_attempts", "recovery_images_max_attempts", "recovery_attempt_timeout_min", "content_repair_max_attempts"];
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
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toBuffer();
  let sequence = 0;
  const read = (id: number) => conn.prepare("SELECT * FROM drafts WHERE id=?").get(id) as { title: string; body_md: string; generation_choices: string };
  const scheduleRow = (id: number) => conn.prepare("SELECT * FROM publish_schedules WHERE draft_id=?").get(id) as { id: number; status: string; scheduled_at: string } | undefined;
  async function fixture(options: { healthy?: boolean; images?: boolean; empty?: boolean; bodyMd?: string } = {}) {
    const title = `${prefix}-${++sequence}`;
    const content = options.bodyMd ?? body;
    const topicId = Number(conn.prepare(`INSERT INTO topics (title,keyword,category,status,created_at) VALUES (?, '예금', '금융', 'review', ${SQL_NOW})`).run(title).lastInsertRowid);
    topicIds.push(topicId);
    const topic = { title, keyword: "예금", category: "금융", recommendation_context: null };
    const evidence = createDraftEvidenceFixture(title, content, topic);
    const choices = JSON.stringify({ unrelated: { keep: true }, ...(options.healthy ? { evidence: evidence.record } : {}) });
    const draftId = Number(conn.prepare(`INSERT INTO drafts (topic_id,title,body_md,tags,meta_description,generation_choices,generated_at,updated_at)
      VALUES (?,?,?,'old tags','old description',?,${SQL_NOW},${SQL_NOW})`).run(topicId, title, options.empty ? "" : content, choices).lastInsertRowid);
    draftIds.push(draftId);
    if (options.images) {
      const payload = await images({ draftId, topicId, candidate: { title, bodyMd: content, tags: "", metaDescription: "", topic, choices }, signal: new AbortController().signal });
      conn.prepare(`INSERT INTO draft_body_images (draft_id,payload,generated_at) VALUES (?,?,${SQL_NOW})`).run(draftId, JSON.stringify(payload));
    }
    return { draftId, topicId, title, topic, collection: evidence.collection };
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
  async function write(input: RecoveryWriteInput): Promise<RecoveryCandidate> {
    input.signal.throwIfAborted();
    const uses = input.evidence.requirements.map((requirement) => {
      const source = input.evidence.sources.find((source) => requirement.sourceIds.includes(source.id))!;
      const excerpt = source.excerpts.find((excerpt) => requirement.excerptIds.includes(excerpt.id))!;
      return { requirementId: requirement.id, sourceId: source.id, excerptId: excerpt.id, claim: excerpt.text };
    });
    const bodyMd = uses.map((use) => use.claim).join("\n\n");
    const title = input.topic.title;
    const topic = { title, keyword: input.topic.keyword, category: input.topic.category,
      recommendation_context: rebindRecommendationTitle(input.topic.recommendation_context, title) };
    return { title, bodyMd, tags: "new tags", metaDescription: "new description", topic,
      choices: JSON.stringify({ evidence: createEvidenceRecord(input.evidence, title, bodyMd, topic, uses, 7) }) };
  }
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
    assert.equal(buildRecoveryPreventionPrompt(["binding_failed"]), buildRecoveryPreventionPrompt(["binding_failed", "binding_failed"]));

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

    // 실패한 수집 뒤 새 원문, 새 작성, 이미지가 순서대로 실행되며 원본 파일은 먼저 보관된다.
    const first = await fixture({ images: true });
    const before = read(first.draftId);
    const oldPayload = conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(first.draftId) as { payload: string };
    const events: string[] = [];
    const firstResult = await recoverDraft(first.draftId, {}, {
      collect: async (input) => {
        events.push("collect");
        const summary = getRecoverySummary(first.draftId)!;
        assert.equal(summary.attempts.at(-1)?.outcome, "running");
        assert.ok((await fs.readdir(dataPath(summary.archivePath))).some((name) => name.endsWith(".json")));
        assert.deepEqual(read(first.draftId), before);
        if (events.length === 1) throw new Error("first source unavailable");
        assert.equal((input as typeof input & { recovery: { attempt: number } }).recovery.attempt, 2);
        return first.collection;
      },
      write: async (input) => { events.push("write"); return { ...await write(input), bodyMd: `${body}\n\n조건을 비교한다.`, choices: JSON.stringify({ evidence: createEvidenceRecord(input.evidence, input.topic.title, `${body}\n\n조건을 비교한다.`, first.topic, parseEvidenceRecord((await write(input)).choices)!.uses, 7) }) }; },
      images: async (input) => { events.push("images"); assert.deepEqual(read(first.draftId), before); return images(input); },
    });
    assert.equal(firstResult.status, "ready", firstResult.reasons.join("\n"));
    assert.deepEqual(events, ["collect", "collect", "write", "images"]);
    assert.deepEqual(reviewCompletionIssues(first.topicId, first.draftId), []);
    assert.deepEqual(JSON.parse(read(first.draftId).generation_choices).unrelated, { keep: true });
    const archive = dataPath(firstResult.summary!.archivePath);
    const manifests = (await fs.readdir(archive)).filter((name) => name.endsWith(".json"));
    const archived = JSON.parse(await fs.readFile(path.join(archive, manifests[0]), "utf8"));
    assert.deepEqual(archived.snapshot.draft, before);
    assert.equal(archived.snapshot.images.payload, oldPayload.payload);
    assert.ok(archived.files.length > 0);

    // 실제 파서·근거·금지 검사를 통과한 자유 서술형만 이미지와 원자 교체로 이어진다.
    for (const failure of ["malformed", "citation", "prohibited"] as const) {
      const f = await fixture({ images: true }); let writes = 0; let imageCalls = 0;
      const original = read(f.draftId);
      const originalImages = conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(f.draftId);
      const validBody = `${body}\n\n가입하려는 예금의 약관에서 적용 조건을 확인하는 것이 출발점이다.`;
      const expectedReason = failure === "malformed" ? /필수 태그 누락/ : failure === "citation" ? /핵심 문장 연결/ : /확실한 수익/;
      const expectedCause = failure === "malformed" ? "evidence_missing" : failure === "citation" ? "binding_failed" : "prohibited_content";
      const r = await recoverDraft(f.draftId, { collection: f.collection }, {
        collect: denied,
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
            assert.doesNotMatch(input.feedback.reasons.join("\n"), /원고가 근거 기록 이후 변경/);
          }
          return generateRecoveryCandidate(input, {
            readKnownCauses: () => [], maxAgeDays: () => 7,
            write: async (request) => {
              const contextLine = request.messages[0].content.split("\n").find((line) => line.startsWith('{"previous":'))!;
              assert.deepEqual(JSON.parse(contextLine).validationReasons, input.feedback.reasons);
              const responseBody = writes === 1
                ? failure === "prohibited" ? `${validBody}\n\n확실한 수익을 준다.` : "예금 조건은 무관하다."
                : validBody;
              const uses = parseEvidenceRecord((await write(input)).choices)!.uses;
              const text = writes === 1 && failure === "malformed" ? `<title>${f.title}</title>`
                : `<title>${f.title}</title><meta>예금 적용 조건 확인</meta><tags>예금,약관</tags><body>${responseBody}</body><source_uses>${JSON.stringify(uses)}</source_uses>`;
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

    // 원문별 소진 이력은 재호출·새 DB 연결·새 draft_id에서도 유지된다.
    const exhausted = await fixture({ empty: true }); let calls = 0;
    const failCollect = async (): Promise<DraftEvidence> => { calls++; throw new Error("unavailable"); };
    assert.equal((await recoverDraft(exhausted.draftId, {}, { collect: failCollect, write: denied, images: denied })).status, "held");
    assert.equal(calls, 2);
    const key = getRecoverySummary(exhausted.draftId)!.inputKey;
    const restarted = new Database(dataPath("studio.db"));
    assert.equal(JSON.parse((restarted.prepare("SELECT attempts_json FROM recovery_sessions WHERE input_key=?").get(key) as { attempts_json: string }).attempts_json).length, 2);
    restarted.close();
    const replacement = Number(conn.prepare(`INSERT INTO drafts (topic_id,title,body_md,generation_choices,generated_at,updated_at)
      VALUES (?,'another placeholder','','{}',${SQL_NOW},${SQL_NOW})`).run(exhausted.topicId).lastInsertRowid);
    draftIds.push(replacement);
    conn.prepare("DELETE FROM drafts WHERE id=?").run(exhausted.draftId);
    assert.equal((await recoverDraft(replacement, {}, { collect: failCollect, write: denied, images: denied })).status, "held");
    assert.equal(calls, 2); assert.equal(getRecoverySummary(replacement)!.inputKey, key);
    assert.equal(getRecoverySummary(replacement)!.exhausted, true);
    conn.prepare("UPDATE topics SET difficulty=3, topic_cluster='진단 수정', suggestion_reason='진단 설명 수정' WHERE id=?").run(exhausted.topicId);
    await recoverDraft(replacement, {}, { collect: failCollect, write: denied, images: denied });
    assert.equal(calls, 2, "진단 분류 변경으로 동일 입력의 소진 횟수를 초기화하지 않는다");
    assert.equal(getRecoverySummary(replacement)!.inputKey, key);
    const exhaustedBudget = createRecoveryBudget(1);
    await recoverDraft(replacement, { budget: exhaustedBudget }, { collect: denied, write: denied, images: denied });
    assert.equal(exhaustedBudget.remaining, 1);
    assert.ok((await fs.readdir(dataPath("content-recoveries", key))).length);

    // 실제 원문 POST만 수집 소진을 해소한다. 빈 초안 ID·원본·이력은 새 작성 뒤에도 같다.
    for (const variant of ["ready", "restart", "write-failed", "images-failed", "disabled", "write-disabled", "images-disabled",
      "hash", "stale", "body", "topic", "question", "requirements", "kind", "period", "draft-id", "input-key", "no-marker", "force", "options", "pending"] as const) {
      const f = await fixture({ empty: true });
      const topic = { title: "청약통장 해지 납입 이력", keyword: "청약통장", category: "금융" };
      conn.prepare("UPDATE topics SET title=?,keyword=? WHERE id=?").run(topic.title, topic.keyword, f.topicId);
      conn.prepare("UPDATE drafts SET title=? WHERE id=?").run(topic.title, f.draftId);
      const sourceUrl = "https://www.fsc.go.kr/no010101/recheck-fixture";
      const html = "<article><h1>청약통장 해지 납입 이력 안내</h1><p>청약통장 해지 뒤에는 기존 납입 이력을 그대로 인정하지 않으며, 다시 가입한 통장의 납입 이력은 새로 산정한다.</p></article>";
      const old = await collectDraftEvidence({ ...topic, sourceUrls: [sourceUrl] }, { credentials: null,
        fetch: async () => new Response("<article>자료 없음</article>", { headers: { "content-type": "text/html" } }) });
      assert.equal(old.status, "insufficient");
      conn.prepare("UPDATE drafts SET generation_choices=? WHERE id=?").run(JSON.stringify({ unrelated: { keep: true },
        evidence: createEvidenceRecord(old, topic.title, "", topic, [], 7),
        recoveryPending: { cause: "source_gap", reasons: ["원문 부족"], collection: old } }), f.draftId);
      let collectCalls = 0;
      const stopped = await recoverDraft(f.draftId, {}, { collect: async () => { collectCalls++; return old; }, write: denied, images: denied });
      assert.equal(stopped.status, "held");
      assert.equal(collectCalls, 2);
      const prior = readRecoverySession(stopped.summary!.inputKey)!;
      assert.equal(JSON.parse(prior.cache_json).blockedAction, "collect");
      const params = { params: Promise.resolve({ id: String(f.draftId) }) };
      const url = `http://localhost/api/drafts/${f.draftId}`;
      const post = async () => {
        const loaded = await (await getDraft(new Request(url), params)).json();
        return recheckEvidence(new Request(`${url}/evidence`, { method: "POST",
          body: JSON.stringify({ expectedRevision: loaded.revision, sourceUrls: [sourceUrl] }) }), params);
      };
      let manualRequests = 0;
      const forbiddenFetch = globalThis.fetch;
      globalThis.fetch = async () => { manualRequests++; return new Response(html, { headers: { "content-type": "text/html" } }); };
      try {
        const response = await post();
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.sourceRevalidated, true, variant);
        assert.equal(result.queuedForGeneration, false);
        assert.equal(result.topic_status, "review");
        assert.deepEqual(result.revalidatedForRecovery, { draftId: f.draftId, inputKey: prior.input_key });
      } finally { globalThis.fetch = forbiddenFetch; }
      assert.ok(manualRequests > 0);
      assert.deepEqual(readRecoverySession(prior.input_key), prior, "수동 조회는 자동 수집 횟수·캐시·원본을 바꾸지 않는다");
      const choices = JSON.parse(read(f.draftId).generation_choices);
      const fresh = choices.evidence.collection as DraftEvidence;
      assert.equal(fresh.status, "ready");
      assert.deepEqual(choices.recoveryPending.collection, fresh, "오래된 pending 수집이 새 근거보다 우선하지 않는다");
      assert.equal(choices.evidenceRecheck.collectionHash, recoveryHash(fresh));
      assert.equal(choices.evidenceRecheck.collectedAt, fresh.collectedAt);
      assert.deepEqual(choices.unrelated, { keep: true });
      if (variant === "restart") {
        const child = spawnSync(process.execPath, ["--import", "tsx", "--eval",
          `require('./scripts/draft-recovery-tests.ts').runEvidenceRecheckRestartTest(${f.draftId}).catch(e => { console.error(e); process.exitCode = 1; })`],
        { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "test" }, encoding: "utf8", timeout: 120_000 });
        assert.equal(child.status, 0, child.stderr + child.stdout);
      } else {
        if (variant === "hash") choices.evidenceRecheck.collectionHash = "wrong";
        if (variant === "draft-id") choices.evidenceRecheck.draftId++;
        if (variant === "input-key") choices.evidenceRecheck.inputKey = "wrong";
        if (variant === "no-marker") delete choices.evidenceRecheck;
        if (variant === "pending") choices.recoveryPending.collection = old;
        if (variant === "body") conn.prepare("UPDATE drafts SET body_md='사람이 쓴 원고다.' WHERE id=?").run(f.draftId);
        if (variant === "topic") conn.prepare("UPDATE topics SET title='다른 독자 질문' WHERE id=?").run(f.topicId);
        if (variant === "stale") {
          fresh.collectedAt = new Date(Date.now() - 30 * 86_400_000).toISOString();
          choices.evidenceRecheck.collectedAt = fresh.collectedAt;
        }
        if (variant === "question") fresh.request.question = "같은 키워드의 다른 질문";
        if (variant === "requirements") {
          fresh.request.requirements = ["다른 답변 범위"];
          const id = evidenceId("requirement", fresh.request.requirements[0]);
          fresh.requirements[0] = { ...fresh.requirements[0], id, text: fresh.request.requirements[0] };
          for (const source of fresh.sources) for (const excerpt of source.excerpts) excerpt.requirementIds = [id];
        }
        if (variant === "kind") fresh.request.kind = "news";
        if (variant === "period") fresh.request.requestedPeriod = "2025";
        if (["stale", "question", "requirements", "kind", "period"].includes(variant)) {
          assert.equal(isDraftEvidence(fresh), true, "형식이 유효하고 해시를 맞춰도 이전 전체 요청과 달라지면 거절한다");
          choices.evidenceRecheck.collectionHash = recoveryHash(fresh);
          choices.recoveryPending.collection = fresh;
        }
        if (variant === "disabled") setSetting("recovery_per_run", "0");
        if (variant === "write-disabled") setSetting("recovery_write_max_attempts", "0");
        if (variant === "images-disabled") setSetting("recovery_images_max_attempts", "0");
        conn.prepare("UPDATE drafts SET generation_choices=? WHERE id=?").run(JSON.stringify(choices), f.draftId);
        let writes = 0; let imageCalls = 0;
        const result = await recoverDraft(f.draftId, variant === "options" || variant === "no-marker" ? { collection: fresh }
          : variant === "force" ? { force: { cause: "source_gap", reasons: ["강제 재개 금지"] } } : {}, {
          collect: denied,
          write: async (input) => {
            writes++;
            assert.deepEqual(input.evidence, fresh);
            if (variant === "write-failed") throw new Error("작성 실패");
            return write(input);
          },
          images: async (input) => { imageCalls++; if (variant === "images-failed") throw new Error("이미지 실패"); return images(input); },
        });
        assert.equal(result.status, variant === "ready" ? "ready" : "held", `${variant}: ${result.reasons.join(" ")}`);
        assert.equal(writes, variant === "write-failed" ? 2 : ["ready", "images-failed"].includes(variant) ? 1 : 0, variant);
        assert.equal(imageCalls, variant === "images-failed" ? 2 : variant === "ready" ? 1 : 0, variant);
        if (variant === "write-failed" || variant === "images-failed") {
          const after = getRecoverySummary(f.draftId)!;
          assert.equal(after.exhausted, true);
          assert.equal((await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied })).status, "held");
          assert.deepEqual(getRecoverySummary(f.draftId)!.attempts, after.attempts, "같은 표식으로 후속 단계 소진을 열지 않는다");
          globalThis.fetch = async () => new Response(html, { headers: { "content-type": "text/html" } });
          try {
            const response = await post();
            assert.equal(response.status, 200);
            const rechecked = await response.json();
            assert.equal(rechecked.sourceRevalidated, false, "사용한 표식은 후속 단계 소진을 다시 열지 않는다");
            assert.equal(rechecked.queuedForGeneration, false);
          } finally { globalThis.fetch = forbiddenFetch; }
          assert.equal((await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied })).status, "held");
          assert.deepEqual(getRecoverySummary(f.draftId)!.attempts, after.attempts);
        }
        setSetting("recovery_per_run", "1");
        setSetting("recovery_write_max_attempts", "2");
        setSetting("recovery_images_max_attempts", "2");
      }
      const after = readRecoverySession(prior.input_key)!;
      assert.equal(after.original_json, prior.original_json);
      assert.deepEqual(JSON.parse(after.attempts_json).filter((attempt: { action: string }) => attempt.action === "collect"), JSON.parse(prior.attempts_json));
      assert.equal((conn.prepare("SELECT COUNT(*) AS n FROM recovery_sessions WHERE topic_id=?").get(f.topicId) as { n: number }).n, 1);
      assert.deepEqual(conn.prepare("SELECT id FROM drafts WHERE topic_id=?").all(f.topicId), [{ id: f.draftId }]);
      assert.equal((conn.prepare("SELECT status FROM topics WHERE id=?").get(f.topicId) as { status: string }).status, "review");
    }

    // 수집기 변경 전 5개 요구사항은 같은 브리프의 answerScope 3개만 남긴 재수집에 한해 재개한다.
    const legacy = await fixture({ empty: true });
    const legacyTopic = { title: "청약통장 가입 조건", keyword: "청약통장", category: "금융" };
    const recommendation: RecommendationContext = {
      version: 1, createdAt: new Date(Date.now() - 60_000).toISOString(), topic: legacyTopic,
      brief: { kind: "search", reader: "가입 조건을 확인하는 독자", question: "청약통장 가입 조건은 무엇인가?",
        answerScope: ["가입 대상", "소득 조건", "가입 절차"], exclude: [], evidenceNeeded: ["공식 가입 안내", "공식 소득 기준"] },
      volume: { status: "unavailable", query: legacyTopic.keyword, matchedKeyword: null, pc: null, mobile: null,
        monthlyTotal: null, adCompetition: null, fetchedAt: null, reason: "격리 테스트" },
      blogTitles: { status: "unavailable", query: legacyTopic.keyword, titles: [], opportunityScore: null,
        summary: "격리 테스트", sampleCount: 0, fetchedAt: null }, sources: [],
    };
    conn.prepare("UPDATE topics SET title=?,keyword=?,category=?,recommendation_context=? WHERE id=?")
      .run(legacyTopic.title, legacyTopic.keyword, legacyTopic.category, JSON.stringify(recommendation), legacy.topicId);
    conn.prepare("UPDATE drafts SET title=? WHERE id=?").run(legacyTopic.title, legacy.draftId);
    const legacyCollection = await collectDraftEvidence({ ...legacyTopic, brief: recommendation.brief,
      sourceUrls: ["https://www.fsc.go.kr/no010101/legacy-request"] }, { credentials: null,
      fetch: async () => new Response("<article>자료 없음</article>", { headers: { "content-type": "text/html" } }) });
    for (const text of recommendation.brief.evidenceNeeded) legacyCollection.requirements.push({ id: evidenceId("requirement", text), text,
      status: "missing", sourceIds: [], excerptIds: [] });
    legacyCollection.request.requirements = legacyCollection.requirements.map((item) => item.text);
    assert.equal(legacyCollection.request.requirements.length, 5);
    assert.equal(isDraftEvidence(legacyCollection), true);
    conn.prepare("UPDATE drafts SET generation_choices=? WHERE id=?").run(JSON.stringify({
      evidence: createEvidenceRecord(legacyCollection, legacyTopic.title, "", { ...legacyTopic, recommendation_context: JSON.stringify(recommendation) }, [], 7),
      recoveryPending: { cause: "source_gap", reasons: ["원문 부족"], collection: legacyCollection },
    }), legacy.draftId);
    await recoverDraft(legacy.draftId, {}, { collect: async () => legacyCollection, write: denied, images: denied });
    const legacySummary = getRecoverySummary(legacy.draftId)!;
    const legacySession = readRecoverySession(legacySummary.inputKey)!;
    const currentCollection = structuredClone(createDraftEvidenceFixture(legacyTopic.title, "가입 대상과 소득 조건, 가입 절차를 확인한다.",
      { ...legacyTopic, recommendation_context: JSON.stringify(recommendation) }).collection);
    const currentRequirements = recommendation.brief.answerScope;
    currentCollection.request = { ...legacyCollection.request, requirements: currentRequirements };
    currentCollection.requirements = currentRequirements.map((text) => ({ id: evidenceId("requirement", text), text,
      status: "available" as const, sourceIds: [currentCollection.sources[0].id], excerptIds: [currentCollection.sources[0].excerpts[0].id] }));
    currentCollection.sources[0].excerpts[0].requirementIds = currentCollection.requirements.map((item) => item.id);
    currentCollection.collectedAt = new Date().toISOString();
    currentCollection.collectedOn = currentCollection.collectedAt.slice(0, 10);
    assert.equal(isDraftEvidence(currentCollection), true);
    const marker = createRecoveryEvidenceRecheck(legacy.draftId, currentCollection);
    assert.equal(marker?.inputKey, legacySummary.inputKey);
    assert.deepEqual(readRecoverySession(legacySummary.inputKey), legacySession, "재확인은 원래 입력 키와 수집 시도 횟수를 바꾸지 않는다");
    const alteredRecommendation = structuredClone(recommendation);
    alteredRecommendation.brief.answerScope[0] = "바뀐 가입 대상";
    conn.prepare("UPDATE topics SET recommendation_context=? WHERE id=?").run(JSON.stringify(alteredRecommendation), legacy.topicId);
    assert.equal(createRecoveryEvidenceRecheck(legacy.draftId, currentCollection), null, "저장된 브리프가 바뀌면 구버전 이력을 재개하지 않는다");
    conn.prepare("UPDATE topics SET recommendation_context=? WHERE id=?").run(JSON.stringify(recommendation), legacy.topicId);
    const altered = structuredClone(currentCollection);
    altered.request.requirements[1] = "바뀐 소득 조건";
    altered.requirements[1] = { ...altered.requirements[1], id: evidenceId("requirement", altered.request.requirements[1]), text: altered.request.requirements[1] };
    altered.sources[0].excerpts[0].requirementIds = altered.requirements.map((item) => item.id);
    assert.equal(isDraftEvidence(altered), true);
    assert.equal(createRecoveryEvidenceRecheck(legacy.draftId, altered), null, "같은 개수의 임의 변경은 허용하지 않는다");
    const omittedFact = structuredClone(currentCollection);
    omittedFact.request.requirements.splice(1, 1);
    omittedFact.requirements.splice(1, 1);
    omittedFact.sources[0].excerpts[0].requirementIds = omittedFact.requirements.map((item) => item.id);
    assert.equal(isDraftEvidence(omittedFact), true);
    assert.equal(createRecoveryEvidenceRecheck(legacy.draftId, omittedFact), null, "answerScope 사실 누락은 허용하지 않는다");

    // 반환 전 중간 이미지도 남긴다. 실제 준비 함수가 진단을 추가해도 소진된 작가를 다시 부르지 않는다.
    const longBody = Array.from({ length: 40 }, () => body).join("\n\n");
    const resume = await fixture({ bodyMd: longBody }); let written = 0; let imageCalls = 0;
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
    const cancelling = recoverDraft(resume.draftId, { collection: resume.collection, signal: cancel.signal }, {
      collect: denied, write: async (input) => { written++; return write(input); }, images: async (input) => {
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
      assert.equal((await recoverDraft(resume.draftId, {}, { collect: denied, write: denied, images: denied })).status, "deferred");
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
    assert.equal((await recoverDraft(resume.draftId, {}, { collect: denied, write: denied, images: denied })).status, "held");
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
    const resumed = await recoverDraft(resume.draftId, {}, { collect: denied, write: denied, images: async (input) => {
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
    const partialReturn = await fixture({ bodyMd: longBody });
    let returnedPartial!: BodyImagesPayload;
    let partialReturns = 0;
    const partialResult = await recoverDraft(partialReturn.draftId, { collection: partialReturn.collection }, { collect: denied, write, images: async (input) => {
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
      const f = await fixture({ bodyMd: longBody });
      if (conflict === "schedule") schedule(f.draftId);
      let saved!: BodyImagesPayload;
      let checkpoint!: NonNullable<RecoveryImageInput["checkpoint"]>;
      const r = await recoverDraft(f.draftId, { collection: f.collection }, { collect: denied, write, images: async (input) => {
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
      assert.equal(read(f.draftId).body_md, longBody);
    }

    const imageOnly = await fixture({ healthy: true }); let imageRetries = 0;
    const imageResult = await recoverDraft(imageOnly.draftId, {}, { collect: denied, write: denied, images: async (input) => {
      if (++imageRetries === 1) throw new Error("image unavailable"); return images(input);
    } });
    assert.equal(imageResult.status, "ready", imageResult.reasons.join("\n")); assert.equal(imageRetries, 2);

    // 파일이 있다는 사실만으로 기존/새 후보를 승인하지 않는다. 구버전 키도 디코드를 우회하지 못한다.
    for (const legacy of [false, true]) {
      const f = await fixture({ healthy: true, images: true });
      const row = conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(f.draftId) as { payload: string };
      const payload = JSON.parse(row.payload) as BodyImagesPayload;
      if (legacy) {
        delete payload.sourceKey;
        conn.prepare("UPDATE draft_body_images SET payload=? WHERE draft_id=?").run(JSON.stringify(payload), f.draftId);
      }
      await fs.writeFile(dataPath("thumbnails", String(f.draftId), path.basename(payload.images[0].imageUrl!)), "not a PNG");
      let generated = 0;
      const r = await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: async (input) => {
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
        const f = await fixture({ healthy: true, images: true, bodyMd: longBody });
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
          const active = recoverDraft(f.draftId, { signal: abort.signal }, { collect: denied, write: denied, images: async (input) => {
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
            assert.equal((await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied })).status, "deferred");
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
          const resumed = await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied });
          assert.equal(resumed.status, "ready", resumed.reasons.join("\n"));
          assert.equal(resumed.summary!.attempts.length, 1, "정상 체크포인트 설치에 새 시도를 쓰지 않는다");
        } finally { release(); globalThis.setTimeout = realTimeout; globalThis.setInterval = realInterval; }
      }
    }
    setSetting("recovery_images_max_attempts", "2");

    // 마지막 허용 시도에서 완성한 후보도 재검사한다. 소진한 단계 밖의 남은 횟수는 쓰지 않는다.
    for (const variant of ["complete", "expired-owner", "unsafe", "unsafe-image-only", "stale", "image-key", "corrupt-image", "revision", "disabled"] as const) {
      const f = await fixture({ bodyMd: longBody, healthy: variant === "unsafe-image-only" });
      const original = read(f.draftId);
      setSetting("recovery_write_max_attempts", "1");
      setSetting("recovery_images_max_attempts", "1");
      const abort = new AbortController();
      const stopped = await recoverDraft(f.draftId, { collection: f.collection, signal: abort.signal }, {
        collect: denied, write, images: async (input) => {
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
      if (variant === "stale") {
        const old = createDraftEvidenceFixture(f.title, longBody, f.topic, new Date(Date.now() - 10 * 86_400_000));
        old.collection.timeSensitive = true;
        cached.collection = old.collection;
        cached.candidate.choices = JSON.stringify({ evidence: createEvidenceRecord(old.collection, f.title, longBody, f.topic, old.uses, 7) });
      }
      if (variant === "image-key") cached.images.sourceKey = "wrong-source-key";
      if (variant === "corrupt-image") await fs.writeFile(dataPath("thumbnails", String(f.draftId), path.basename(cached.images.images[0].imageUrl)), "invalid image");
      if (variant === "revision") conn.prepare("UPDATE drafts SET tags='changed metadata' WHERE id=?").run(f.draftId);
      if (variant === "disabled") {
        setSetting("recovery_per_run", "0");
        const disabled = await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied });
        assert.equal(disabled.status, "held", "AI 실행 끄기는 완료 캐시 설치도 막는다");
        assert.deepEqual(readRecoverySession(session.input_key), session);
        assert.deepEqual(read(f.draftId), original);
        setSetting("recovery_per_run", "1");
        setSetting("recovery_collect_max_attempts", "0");
        setSetting("recovery_write_max_attempts", "0");
        setSetting("recovery_images_max_attempts", "0");
      }
      conn.prepare("UPDATE recovery_sessions SET cache_json=? WHERE input_key=?").run(JSON.stringify(cached), session.input_key);
      if (variant === "expired-owner") conn.prepare("UPDATE recovery_sessions SET owner_token='expired-test-owner',lease_until=?,status='running' WHERE input_key=?")
        .run(kstStamp(new Date(Date.now() - 60_000)), session.input_key);
      const beforeRetry = readRecoverySession(session.input_key)!;
      const resumed = await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied });
      assert.equal(resumed.status, variant === "complete" || variant === "expired-owner" ? "ready" : "held", resumed.reasons.join("\n"));
      assert.deepEqual(resumed.summary!.attempts, stopped.summary!.attempts, "완료 캐시 설치는 공급자 시도를 추가하거나 복원하지 않는다");
      assert.equal(resumed.summary!.active, false);
      if (resumed.status !== "ready") {
        assert.equal(read(f.draftId).body_md, original.body_md);
        assert.equal(read(f.draftId).generation_choices, original.generation_choices);
        assert.equal(conn.prepare("SELECT 1 FROM draft_body_images WHERE draft_id=?").get(f.draftId), undefined);
        const repeated = await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied });
        assert.equal(repeated.status, "held");
        assert.deepEqual(repeated.summary!.attempts, stopped.summary!.attempts, "거절된 재개도 다른 단계의 공급자 예산을 열지 않는다");
      }
      if (variant === "disabled") {
        assert.deepEqual(readRecoverySession(session.input_key), beforeRetry, "전체 끄기는 임대·캐시·이력 갱신도 시작하지 않는다");
        assert.equal(resumed.summary!.disabled, true);
        setSetting("recovery_collect_max_attempts", "2");
        setSetting("recovery_write_max_attempts", "1");
        setSetting("recovery_images_max_attempts", "1");
        const enabled = await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied });
        assert.equal(enabled.status, "ready", enabled.reasons.join("\n"));
        assert.deepEqual(enabled.summary!.attempts, stopped.summary!.attempts);
      }
      setSetting("recovery_write_max_attempts", "2");
      setSetting("recovery_images_max_attempts", "2");
    }

    // 강제 재작성 실패는 건강한 기존 원고와 이미지를 그대로 보존한다.
    const forced = await fixture({ healthy: true, images: true });
    const forcedBefore = read(forced.draftId);
    const forcedImages = conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(forced.draftId);
    let forcedWrites = 0;
    const forcedResult = await recoverDraft(forced.draftId, { force: { cause: "binding_failed", reasons: ["new candidate invalid"] } }, { collect: denied, write: async () => { forcedWrites++; throw new Error("invalid replacement"); }, images: denied });
    assert.equal(forcedResult.status, "held"); assert.deepEqual(read(forced.draftId), forcedBefore);
    assert.equal(forcedWrites, 2);
    assert.deepEqual(conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(forced.draftId), forcedImages);

    // 이미 등록된 형제 예약까지 주제 전체를 잠그며 실행량 대기는 아무것도 변경하지 않는다.
    const registered = await fixture(); schedule(registered.draftId, "submitted_unverified");
    const registeredBefore = read(registered.draftId);
    assert.equal((await recoverDraft(registered.draftId, {}, { collect: denied, write: denied, images: denied })).status, "skipped");
    assert.deepEqual(read(registered.draftId), registeredBefore); assert.equal(getRecoverySummary(registered.draftId), undefined);
    const deferred = await fixture(); const deferredBefore = read(deferred.draftId);
    assert.equal((await recoverDraft(deferred.draftId, { budget: createRecoveryBudget(0) }, { collect: denied, write: denied, images: denied })).status, "deferred");
    assert.deepEqual(read(deferred.draftId), deferredBefore); assert.equal(getRecoverySummary(deferred.draftId), undefined);
    setSetting("recovery_per_run", "0");
    assert.equal((await recoverDraft(deferred.draftId, {}, { collect: denied, write: denied, images: denied })).status, "held");
    assert.deepEqual(read(deferred.draftId), deferredBefore); setSetting("recovery_per_run", "1");

    // AI 복구와 좁은 규칙 교정은 독립 설정이다. 강제 재작성은 규칙 교정으로 대신 성공시키지 않는다.
    for (const disabledAi of ["per-run", "all-stages"] as const) {
      setSetting("recovery_per_run", disabledAi === "per-run" ? "0" : "1");
      for (const key of ["recovery_collect_max_attempts", "recovery_write_max_attempts", "recovery_images_max_attempts"]) {
        setSetting(key, disabledAi === "all-stages" ? "0" : "2");
      }
      for (const repairLimit of [1, 0]) {
        setSetting("content_repair_max_attempts", String(repairLimit));
        const f = await fixture({ healthy: true, images: true, bodyMd: "내 계좌의 재원 구성을 확인해야 한다." });
        assert.equal(inspectDraftForPublication(f.draftId).status, repairLimit ? "repairable" : "held");
        const before = read(f.draftId);
        const beforeImages = conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(f.draftId);
        const forced = await recoverDraft(f.draftId, { force: { cause: "binding_failed", reasons: ["재작성 요청"] } }, { collect: denied, write: denied, images: denied });
        assert.equal(forced.status, "held");
        assert.deepEqual(read(f.draftId), before);
        assert.deepEqual(conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(f.draftId), beforeImages);
        const result = await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied });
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
    for (const key of ["recovery_collect_max_attempts", "recovery_write_max_attempts", "recovery_images_max_attempts"]) setSetting(key, "2");

    const shared = createRecoveryBudget(1);
    const sharedFirst = await fixture(); const sharedSecond = await fixture();
    await recoverDraft(sharedFirst.draftId, { budget: shared }, { collect: failCollect, write: denied, images: denied });
    assert.equal(shared.remaining, 0); assert.equal(shared.used.size, 1);
    await recoverDraft(sharedFirst.draftId, { budget: shared }, { collect: failCollect, write: denied, images: denied });
    assert.equal(shared.remaining, 0); assert.equal(shared.used.size, 1);
    assert.equal((await recoverDraft(sharedSecond.draftId, { budget: shared }, { collect: denied, write: denied, images: denied })).status, "deferred");

    // 정확한 옛 pending 초안만 바꾸고 예약 ID·시각·새 형제 원고는 유지한다.
    const pending = await fixture(); schedule(pending.draftId);
    conn.prepare("UPDATE topics SET status='scheduled' WHERE id=?").run(pending.topicId);
    const sibling = Number(conn.prepare(`INSERT INTO drafts (topic_id,title,body_md,generated_at,updated_at) VALUES (?,'sibling','untouched',${SQL_NOW},${SQL_NOW})`).run(pending.topicId).lastInsertRowid);
    draftIds.push(sibling);
    const siblingBefore = read(sibling); const pendingBefore = scheduleRow(pending.draftId);
    const pendingResult = await recoverDraft(pending.draftId, { collection: pending.collection }, { collect: denied, write, images });
    assert.equal(pendingResult.status, "ready", pendingResult.reasons.join("\n"));
    assert.deepEqual(scheduleRow(pending.draftId), pendingBefore); assert.deepEqual(read(sibling), siblingBefore);

    // await 중 편집/예약 claim은 마지막 원자 교체를 막는다.
    for (const claim of [false, true]) {
      const f = await fixture(); if (claim) schedule(f.draftId);
      const old = read(f.draftId);
      const r = await recoverDraft(f.draftId, { collection: f.collection }, { collect: denied, images, write: async (input) => {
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
    const concurrent = await fixture(); let unblock!: () => void;
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    let entered!: () => void; const enteredGate = new Promise<void>((resolve) => { entered = resolve; });
    const active = recoverDraft(concurrent.draftId, { collection: concurrent.collection }, { collect: denied, images, write: async (input) => { entered(); await gate; return write(input); } });
    await enteredGate;
    assert.equal(getRecoverySummary(concurrent.draftId)!.active, true);
    assert.equal((await recoverDraft(concurrent.draftId, {}, { collect: denied, write: denied, images: denied })).status, "deferred");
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
    const afterExpiry = await recoverDraft(concurrent.draftId, { collection: concurrent.collection }, { collect: denied, write, images });
    assert.equal(afterExpiry.status, "ready", afterExpiry.reasons.join("\n"));
    assert.equal(getRecoverySummary(concurrent.draftId)!.attempts.filter((a) => a.action === "write").length, 2);

    // 실제 대기 시간 경로는 타이머만 단축한다. 취소를 무시하고 늦게 반환해도 원고는 바뀌지 않는다.
    const timeoutFixture = await fixture(); const timeoutBefore = read(timeoutFixture.draftId);
    const realTimeout = globalThis.setTimeout;
    let resolveLate!: (candidate: RecoveryCandidate) => void;
    let lateInput!: RecoveryWriteInput;
    let timeoutAborted!: () => void;
    const timeoutAbort = new Promise<void>((resolve) => { timeoutAborted = resolve; });
    let timedFinished = false;
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
      realTimeout(callback, delay === 15 * 60_000 ? 5 : delay, ...args)) as typeof setTimeout;
    try {
      const timing = recoverDraft(timeoutFixture.draftId, { collection: timeoutFixture.collection }, { collect: denied, images: denied,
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
        assert.equal((await recoverDraft(timeoutFixture.draftId, {}, { collect: denied, write: denied, images: denied })).status, "deferred");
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
    const failedSchedule = await fixture(); schedule(failedSchedule.draftId);
    let scheduledCalls = 0;
    const failScheduled = async (): Promise<DraftEvidence> => { scheduledCalls++; throw new Error("unavailable"); };
    await recoverDraft(failedSchedule.draftId, {}, { collect: failScheduled, write: denied, images: denied });
    const failedKey = getRecoverySummary(failedSchedule.draftId)!.inputKey;
    assert.equal(scheduleRow(failedSchedule.draftId)?.status, "failed");
    await recoverDraft(failedSchedule.draftId, {}, { collect: failScheduled, write: denied, images: denied });
    assert.equal(scheduledCalls, 2); assert.equal(getRecoverySummary(failedSchedule.draftId)!.inputKey, failedKey);

    // 만료된 기존 연결만 다시 읽어 갱신한다. 부족한 새 자료는 옛 근거를 덮어쓰지 않는다.
    const stale = await fixture({ healthy: true, images: true });
    const oldEvidence = createDraftEvidenceFixture(stale.title, body, stale.topic, new Date(Date.now() - 10 * 86_400_000));
    oldEvidence.collection.timeSensitive = true;
    const staleChoices = JSON.stringify({ evidence: createEvidenceRecord(oldEvidence.collection, stale.title, body, stale.topic, oldEvidence.uses, 7) });
    conn.prepare("UPDATE drafts SET generation_choices=? WHERE id=?").run(staleChoices, stale.draftId);
    let staleReads = 0;
    const freshResult = await recoverDraft(stale.draftId, {}, { collect: async () => { staleReads++; return stale.collection; }, write: denied, images: denied });
    assert.equal(freshResult.status, "ready", freshResult.reasons.join("\n")); assert.equal(staleReads, 1);
    assert.equal(read(stale.draftId).body_md, body);

    const corrupted = await fixture();
    conn.prepare("UPDATE drafts SET generation_choices=? WHERE id=?").run('{"evidence":{}}', corrupted.draftId);
    const corruptBefore = read(corrupted.draftId);
    assert.equal((await recoverDraft(corrupted.draftId, {}, { collect: denied, write: denied, images: denied })).status, "held");
    assert.deepEqual(read(corrupted.draftId), corruptBefore); assert.equal(getRecoverySummary(corrupted.draftId), undefined);

    // 보관 경로 실패 시 외부 작업과 원고 수정은 모두 0이다.
    const archiveFailure = await fixture();
    const archiveRoot = dataPath("content-recoveries"); const movedArchive = dataPath(`recoveries-${prefix}`);
    await fs.rename(archiveRoot, movedArchive); await fs.writeFile(archiveRoot, "not a directory");
    try {
      const old = read(archiveFailure.draftId);
      const r = await recoverDraft(archiveFailure.draftId, {}, { collect: denied, write: denied, images: denied });
      assert.equal(r.status, "held"); assert.equal(getRecoverySummary(archiveFailure.draftId)!.attempts.length, 0);
      assert.deepEqual(read(archiveFailure.draftId), old);
    } finally { await fs.rm(archiveRoot); await fs.rename(movedArchive, archiveRoot); }

    // 최종 manifest는 완성된 임시 파일만 게시한다. 부분 쓰기·게시 실패 뒤 같은 원본으로 재시도한다.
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
      try { failed = await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied }); }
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
          const interrupted = await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied });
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
        const retry = await recoverDraft(f.draftId, {}, { collect: denied, write: denied, images: denied });
        assert.equal(retry.status, "held");
        assert.equal(retry.summary!.attempts.length, 0);
        assert.deepEqual(await fs.readFile(manifest), broken);
        assert.deepEqual(read(f.draftId), original);
        continue;
      }
      let observedArchive = false;
      const retry = await recoverDraft(f.draftId, {}, { collect: async () => {
        observedArchive = true;
        const saved = JSON.parse(await fs.readFile(manifest, "utf8"));
        assert.deepEqual(saved.snapshot, snapshot);
        for (const file of saved.files) assert.deepEqual(await fs.readFile(path.join(directory, file.copy)), png);
        return f.collection;
      }, write, images });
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
    assert.ok(readKnownRecoveryCauses().includes("evidence_missing"));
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
