import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Job } from "../src/lib/job-registry";
import type { DraftRevisionFields } from "../src/lib/content-repair";
import type { RecommendationContext } from "../src/lib/topic-editorial";

// 메인 러너의 격리 DB에서 직렬 실행한다. 실제 수집·작성·자동 제작 경로만 연결하고 외부 전송은 막는다.
export async function runEvidenceGenerationTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test", "테스트 환경에서만 실행합니다.");
  const dataDir = process.env.NAVER_BLOG_DATA_DIR;
  assert.ok(dataDir && path.isAbsolute(dataDir), "러너의 격리 데이터 경로가 필요합니다.");
  const tempRoot = await fs.realpath(os.tmpdir());
  const parent = await fs.realpath(path.dirname(dataDir));
  const parentRelative = path.relative(tempRoot, parent);
  assert.ok(parent === tempRoot || (parentRelative && parentRelative !== ".." &&
    !parentRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(parentRelative)));
  await fs.mkdir(dataDir, { recursive: true });
  const realDataDir = await fs.realpath(dataDir);
  const relative = path.relative(tempRoot, realDataDir);
  assert.ok(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
    "운영 DB 대신 임시 디렉터리만 사용합니다.");
  assert.notEqual(realDataDir, path.resolve("data"));
  const databasePath = path.join(realDataDir, "studio.db");
  const stat = await fs.lstat(databasePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  assert.ok(!stat?.isSymbolicLink(), "DB 파일이 운영 경로를 가리키면 안 됩니다.");

  // DB를 여는 모듈은 환경과 실제 경로를 확인한 뒤에만 가져온다.
  const { db } = await import("../src/lib/db");
  const conn = db();
  assert.equal(await fs.realpath(conn.name), databasePath, "캐시된 연결도 격리 DB여야 합니다.");
  const { SQL_NOW } = await import("../src/lib/kst");
  const { anthropic, DRAFT_SYSTEM_PROMPT, SUGGEST_CATEGORIES } = await import("../src/lib/anthropic");
  const { startDraftGeneration, getDraftGenerationJob } = await import("../src/lib/draft-generation");
  const { generateQueuedDrafts } = await import("../src/lib/autopilot");
  const { planAutopilotProduction } = await import("../src/lib/autopilot-plan");
  const { evidenceId, isDraftEvidence } = await import("../src/lib/evidence-contract");
  const { parseEvidenceRecord, createEvidenceRecord, evidenceIssuesForDraft, evidenceContentHash,
    appendEvidenceCitations, evidenceTopicKey } = await import("../src/lib/draft-evidence-record");
  const { getOrCreateJob, getJob, jobKey, emitFinal, removeJob, waitForJobFinal } = await import("../src/lib/job-registry");
  const { setSetting } = await import("../src/lib/settings-store");
  const { TITLE_ARCHETYPES, INTRO_ARCHETYPES } = await import("../src/lib/topic-universe");
  const { imageGenerationSourceKey, targetSections } = await import("../src/lib/image-generation");
  const { recoveryImageSourceKey } = await import("../src/lib/recovery-model");

  const topic = { title: "예금자보호 금융회사별 계좌 합산 기준", keyword: "예금자보호", category: "금융·재테크::예적금·파킹통장" };
  assert.ok(SUGGEST_CATEGORIES.includes(topic.category));
  const sourceUrl = "https://www.kdic.or.kr/sp/dpstrprot/ProtSystProtLmts/selectScrn.do";
  const customUrl = "https://www.fsc.go.kr/no010101/evidence-generation-manual-fixture";
  const paragraph = "예금자보호 금융회사별 계좌 합산 기준은 같은 금융회사에 개설한 계좌를 함께 살피는 방식으로 적용한다. 금융회사별 예금 상품의 보호 대상 여부와 계좌 합산 기준을 확인하고, 서로 다른 금융회사의 계좌는 구분하여 확인한다.";
  const html = `<html><head><title>예금자보호 금융회사별 계좌 합산 안내</title></head><body><article><p>${paragraph}</p></article></body></html>`;
  // 브리프가 없는 기존 주제도 수집기가 만든 정확한 요구사항과 안정 ID를 사용한다.
  const requirement = `기존 주제 질문: ${topic.title} (키워드: ${topic.keyword})`;
  const uses = [{ requirementId: evidenceId("requirement", requirement), sourceId: evidenceId("source", sourceUrl),
    excerptId: evidenceId("excerpt", paragraph), claim: paragraph }];
  const envOverrides = {
    AWS_BEARER_TOKEN_BEDROCK: "offline-test-only-not-a-credential",
    BEDROCK_REGION: "us-east-1", AWS_REGION: "us-east-1",
    ANTHROPIC_BEDROCK_BASE_URL: "https://bedrock.invalid",
    NAVER_CLIENT_ID: undefined, NAVER_CLIENT_SECRET: undefined,
  };
  const previousEnv = new Map(Object.keys(envOverrides).map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  let restoreClient = () => {};
  let unexpectedNetwork = 0;
  let fetchCalls = 0;
  let studioCalls = 0;
  let writerCalls = 0;
  const writerRequests: { system: unknown; prompt: string }[] = [];
  const requests: { studio: boolean; system: unknown; prompt: string; pending: number; requirements: string[] }[] = [];
  let expectedRequirements = [requirement];
  const callOrder: string[] = [];
  const imageInputs: { id: number; title: string; bodyMd: string; sourceKey: string | undefined }[] = [];
  let finalMessageCalls = 0;
  let pendingResponses: (number | { url: string; status: number; html: string })[] = [];
  const fetchedUrls: string[] = [];
  let writerMode: "valid" | "missing" | "invalid" | "amount" | "prohibited" = "valid";
  let writerTitle = topic.title;
  let writerExplanation = "";
  let studioMode: "malformed" | "supported" | "unsupported" | "failed" = "malformed";
  const selectedTitle = "예금자보호 금융회사별 계좌 합산";
  const fabricatedHook = "내가 가입한 예금자보호 상품으로 수익을 냈다.";
  let beforeFetch: (() => void) | undefined;
  let beforeWriterFinal: (() => Promise<void>) | undefined;
  let releasePendingWriter: (() => void) | undefined;
  const callbacks = new Set<(delta: string) => void>();
  const topicIds: number[] = [];
  const imageIds: number[] = [];
  const heldIds: number[] = [];
  const failures: unknown[] = [];
  const jobs = new Set<Job>();
  const snapshot = () => ["topics", "drafts", "publish_schedules", "draft_body_images", "topic_blueprints",
    "content_entities", "operation_logs", "settings", "recovery_sessions"].map((table) => conn.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  const addTopic = () => {
    const id = Number(conn.prepare(`INSERT INTO topics(title,keyword,category,status,created_at)
      VALUES (?,?,?,'queued',${SQL_NOW})`).run(topic.title, topic.keyword, topic.category).lastInsertRowid);
    assert.equal(getDraftGenerationJob(id), undefined, "픽스처 ID에 기존 job이 없어야 합니다.");
    topicIds.push(id);
    return id;
  };
  const addDraft = (id: number, choices: string, body = "사용자가 작성한 기존 예금 본문이다.") =>
    Number(conn.prepare(`INSERT INTO drafts(topic_id,title,body_md,generation_choices,generated_at,updated_at)
      VALUES (?,?,?,?,${SQL_NOW},${SQL_NOW})`).run(id, topic.title, body, choices).lastInsertRowid);
  type DraftRow = DraftRevisionFields & { id: number; topic_id: number; title: string; body_md: string; generation_choices: string };
  const draft = (id: number) => {
    const row = conn.prepare("SELECT * FROM drafts WHERE topic_id=? ORDER BY id DESC LIMIT 1").get(id) as DraftRow | undefined;
    assert.ok(row, "보류 원고도 저장되어야 합니다.");
    assert.equal((conn.prepare("SELECT COUNT(*) AS n FROM drafts WHERE topic_id=?").get(id) as { n: number }).n, 1);
    return row;
  };
  const status = (id: number) => (conn.prepare("SELECT status FROM topics WHERE id=?").get(id) as { status: string }).status;
  const outcome = (id: number, held: boolean) => {
    const job = getDraftGenerationJob(id);
    assert.ok(job);
    jobs.add(job);
    assert.equal(job.status, "done");
    assert.equal(job.finalEvent?.type, "done");
    const data = job.finalEvent?.data as { draft_id: number; held: boolean; reasons: string[] };
    assert.equal(data.held, held);
    assert.equal(data.draft_id, draft(id).id);
    assert.equal(data.reasons.length > 0, held);
    return data;
  };
  const batchOptions: NonNullable<Parameters<typeof generateQueuedDrafts>[1]> = {
    startImageGeneration: (id) => {
      const row = conn.prepare("SELECT * FROM drafts WHERE id=?").get(id) as DraftRow;
      assert.equal(status(row.topic_id), "thumbnailing");
      const evidence = parseEvidenceRecord(row.generation_choices)!;
      const quotedBody = [...new Set(evidence.uses.map((use) => use.claim))].join("\n\n");
      assert.ok(row.body_md.startsWith(quotedBody));
      assert.match(row.body_md, /\n\n출처:/, "이미지 시작 전에 출처를 본문에 저장합니다.");
      for (const use of evidence.uses) {
        assert.ok(row.body_md.includes(evidence.collection.sources.find((source) => source.id === use.sourceId)!.url));
      }
      const currentTopic = conn.prepare("SELECT title,keyword,category,recommendation_context FROM topics WHERE id=?").get(row.topic_id) as typeof topic;
      assert.deepEqual(evidenceIssuesForDraft({ title: row.title, bodyMd: row.body_md, topic: currentTopic,
        generationChoices: row.generation_choices }), []);
      const images = targetSections(row.body_md).map((section) => ({ sectionIndex: section.sectionIndex,
        heading: section.heading, status: "done" as const, imageUrl: `/offline-${section.sectionIndex}.png` }));
      imageInputs.push({ id, title: row.title, bodyMd: row.body_md,
        sourceKey: imageGenerationSourceKey(row.title, row.body_md, images) });
      imageIds.push(id);
      const key = jobKey("thumbnails", id);
      assert.equal(getJob(key), undefined);
      const { job } = getOrCreateJob(key, "thumbnails");
      jobs.add(job);
      emitFinal(job, "done", "done", { draft_id: id });
      return { ok: true, job, created: true };
    },
    onHeld: (id, reasons) => { assert.ok(reasons.length); heldIds.push(id); },
    reportFailure: (_stage, error) => { failures.push(error); },
  };

  conn.exec("SAVEPOINT evidence_generation_tests");
  try {
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setSetting("evidence_fetch_attempts", "1");
    // 기존 수집·작성 보류를 검사한다. 자동 복구는 별도 주입 테스트가 맡고 설정은 SAVEPOINT로 복원한다.
    setSetting("recovery_per_run", "0");
    // SDK가 임시 fetch를 캡처하지 않도록 먼저 생성하고 공개 전송 진입점도 차단한다.
    const client = anthropic();
    const streamDescriptor = Object.getOwnPropertyDescriptor(client.messages, "stream");
    const postDescriptor = Object.getOwnPropertyDescriptor(client, "post");
    restoreClient = () => {
      if (streamDescriptor) Object.defineProperty(client.messages, "stream", streamDescriptor);
      else Reflect.deleteProperty(client.messages, "stream");
      if (postDescriptor) Object.defineProperty(client, "post", postDescriptor);
      else Reflect.deleteProperty(client, "post");
    };
    client.post = () => {
      unexpectedNetwork++;
      throw new Error("오프라인 생성 테스트에서 SDK 전송은 금지됩니다.");
    };
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const next = pendingResponses[0];
      const expectedUrl = typeof next === "object" ? next.url : sourceUrl;
      if (![sourceUrl, customUrl].includes(url) || url !== expectedUrl || method !== "GET" || next === undefined) {
        unexpectedNetwork++;
        throw new Error("허용하지 않은 오프라인 생성 테스트 요청");
      }
      const action = beforeFetch;
      beforeFetch = undefined;
      action?.();
      fetchCalls++;
      fetchedUrls.push(url);
      pendingResponses.shift();
      const responseStatus = typeof next === "number" ? next : next.status;
      return new Response(responseStatus === 200 ? typeof next === "number" ? html : next.html : "접근 거부", {
        status: responseStatus, headers: { "content-type": "text/html; charset=utf-8" },
      });
    };
    const fakeStream = ((params: Parameters<typeof client.messages.stream>[0]) => {
      const prompt = params.messages[0]?.content as string;
      const studio = typeof params.system === "string";
      requests.push({ studio, system: params.system, prompt, pending: pendingResponses.length, requirements: [...expectedRequirements] });
      callOrder.push(studio ? "studio" : "writer");
      const evidencePrompt = studio ? JSON.parse(prompt.match(/<context_data>([\s\S]*?)<\/context_data>/)![1]).evidence as string : prompt;
      const packet = evidencePrompt.match(/<retrieved_evidence_data>\s*([\s\S]*?)\s*<\/retrieved_evidence_data>/)!;
      const collection = JSON.parse(packet[1]) as import("../src/lib/evidence-contract").DraftEvidence;
      // 응답의 ID와 인용문은 프롬프트에서 읽는다. 재확인한 사용자 URL도 시드 ID로 바꿔치기하지 않는다.
      const collectedUses = collection.sources.flatMap((source) => source.excerpts.flatMap((excerpt) =>
        excerpt.requirementIds.map((requirementId) => ({ requirementId, sourceId: source.id, excerptId: excerpt.id, claim: excerpt.text }))));
      const body = [...new Set(collectedUses.map((use) => use.claim))].join("\n\n");
      const writerBody = writerMode === "amount" ? body.replace(/10(?:만원|萬元)/g, "110만원") :
        writerMode === "prohibited" ? `${body}\n\n이 상품은 확실한 수익을 보장한다.` : body + writerExplanation;
      if (studio) studioCalls++;
      else {
        writerCalls++;
        writerRequests.push({ system: params.system, prompt: prompt as string });
      }
      const sourceUses = writerMode === "missing" ? "" : `<source_uses>${JSON.stringify(collectedUses.map((use) =>
        writerMode === "invalid" ? { ...use, excerptId: evidenceId("excerpt", "원문에 없는 구절") } :
          writerMode === "amount" ? { ...use, claim: use.claim.replace(/10(?:만원|萬元)/g, "110만원") } : use))}</source_uses>`;
      const candidateXml = `<candidates version="1"><title id="post-body" archetype="${TITLE_ARCHETYPES[0]}" support="${body}">${studioMode === "unsupported" ? "예금자보호 지원금 500만원 지급" : selectedTitle}</title><intro id="fabricated" archetype="${INTRO_ARCHETYPES[0]}"><hook>${fabricatedHook}</hook><lead>예금자보호 상품을 직접 이용한 경험이다.</lead></intro></candidates>`;
      const text = studio ? studioMode === "malformed" ? "invalid-studio-response" : candidateXml :
        `<title>${writerTitle}</title><meta>계좌 합산 기준 안내</meta><tags>예금자보호,계좌</tags><body>${writerBody}</body>${sourceUses}`;
      let onText: ((delta: string) => void) | undefined;
      const stream = {
        on: (_event: string, callback: (delta: string) => void) => {
          onText = callback;
          callbacks.add(callback);
          return stream;
        },
        finalMessage: async () => {
          finalMessageCalls++;
          try {
            if (!studio) await beforeWriterFinal?.();
            if (studio && studioMode === "failed") throw new Error("offline studio provider failed");
            onText?.(text);
            callOrder.push(studio ? "studio-finished" : "writer-finished");
            return { content: [{ type: "text", text }], stop_reason: "end_turn",
              usage: { input_tokens: 100, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
          } finally {
            if (onText) callbacks.delete(onText);
            onText = undefined;
          }
        },
      };
      return stream;
    }) as typeof client.messages.stream;
    Object.defineProperty(client.messages, "stream", { configurable: true, writable: true, value: fakeStream });

    // 선택한 두 ID만 실행한다. 첫 조회 실패가 다음 정상 글이나 대기열 선택 범위를 바꾸지 않는다.
    const bad = addTopic(), good = addTopic(), notSelected = addTopic();
    const untouched = conn.prepare("SELECT * FROM topics WHERE id=?").get(notSelected);
    pendingResponses = [403, 200];
    beforeFetch = () => {
      beforeFetch = () => {
        outcome(bad, true);
        assert.equal(studioCalls + writerCalls, 0, "원문 부족이면 두 모델 모두 건너뜁니다.");
      };
    };
    assert.equal(await generateQueuedDrafts([bad, good], batchOptions), 0);
    outcome(bad, true);
    outcome(good, false);
    assert.equal(status(bad), "review");
    assert.equal(draft(bad).body_md, "");
    const held = parseEvidenceRecord(draft(bad).generation_choices)!;
    assert.equal(held.collection.status, "insufficient");
    assert.equal(held.collection.schemaVersion, 2);
    assert.ok(held.collection.failures.some((failure) => failure.message === "HTTP 403"));
    assert.equal(held.collection.sources[0].status, "unavailable");
    assert.deepEqual(imageIds, [draft(good).id]);
    assert.deepEqual(heldIds, [bad]);
    assert.deepEqual([fetchCalls, studioCalls, writerCalls, finalMessageCalls], [2, 1, 1, 2]);
    assert.deepEqual(callOrder, ["writer", "writer-finished", "studio", "studio-finished"]);
    assert.deepEqual(conn.prepare("SELECT * FROM topics WHERE id=?").get(notSelected), untouched);
    assert.equal(conn.prepare("SELECT id FROM drafts WHERE topic_id=?").get(notSelected), undefined);
    assert.equal(getDraftGenerationJob(notSelected), undefined);
    const normal = draft(good);
    const choices = JSON.parse(normal.generation_choices);
    const record = parseEvidenceRecord(normal.generation_choices)!;
    assert.equal(choices.schemaVersion, 1, "스튜디오 네임스페이스를 근거 스키마로 덮지 않습니다.");
    assert.equal(choices.fallback, true);
    assert.equal(choices.selectedTitle, null);
    assert.equal(choices.selectedIntro, null);
    assert.equal(record.schemaVersion, 1);
    assert.ok(isDraftEvidence(record.collection));
    assert.equal(record.collection.status, "ready");
    assert.match(writerRequests[0].prompt, /requirements\[\]\.facets가 있으면 모든 facet/);
    assert.match(writerRequests[0].prompt, /같은 requirementId로 source_uses를 여러 개/);
    assert.deepEqual(record.collection.request.requirements, [requirement]);
    assert.deepEqual(record.collection.requirements[0], { id: uses[0].requirementId, text: requirement,
      status: "available", sourceIds: [uses[0].sourceId], excerptIds: [uses[0].excerptId] });
    assert.deepEqual(record.collection.sources[0].excerpts, [{ id: uses[0].excerptId, text: paragraph,
      requirementIds: [uses[0].requirementId] }]);
    assert.deepEqual(record.uses, uses);
    assert.deepEqual(record.gaps, []);
    assert.equal(record.binding.contentHash, evidenceContentHash(normal.title, normal.body_md));
    assert.equal(normal.body_md, appendEvidenceCitations(paragraph, record.collection, record.uses));
    assert.doesNotMatch(normal.body_md, /한줄 코멘트/);

    // 원문이 있어도 연결이 없거나 틀린 작가 응답은 본문을 보존한 보류이며 이미지로 넘어가지 않는다.
    for (const mode of ["missing", "invalid", "prohibited"] as const) {
      writerMode = mode;
      const id = addTopic();
      const studiosBefore = studioCalls;
      const imagesBefore = [...imageIds];
      pendingResponses = [200];
      assert.equal(await generateQueuedDrafts([id], batchOptions), 0);
      outcome(id, true);
      assert.equal(status(id), "review");
      assert.equal(draft(id).body_md, mode === "prohibited" ? `${paragraph}\n\n이 상품은 확실한 수익을 보장한다.` : paragraph);
      const invalid = parseEvidenceRecord(draft(id).generation_choices)!;
      assert.equal(invalid.collection.status, "ready");
      assert.equal(invalid.gaps.length > 0, mode !== "prohibited");
      assert.equal(JSON.parse(draft(id).generation_choices).recoveryPending.cause,
        mode === "prohibited" ? "prohibited_content" : "binding_failed");
      assert.equal(studioCalls, studiosBefore, "작가 본문이 검사를 통과하지 않으면 제목 모델을 부르지 않습니다.");
      assert.deepEqual(imageIds, imagesBefore);
      assert.deepEqual(imageIds, [normal.id]);
      assert.equal(heldIds.at(-1), id);
    }
    writerMode = "valid";

    // 기존 본문은 빈 보류 원고로 교체하지 않고 같은 행에 새 수집 실패만 기록한다.
    const prior = addTopic();
    const oldBody = "사용자가 작성한 기존 예금 본문이다.";
    const otherChoices = { model: "offline-fixture", contentRepair: { schemaVersion: 1, records: [] }, extra: true };
    const initialChoices = JSON.stringify({ ...otherChoices,
      evidence: createEvidenceRecord(record.collection, topic.title, oldBody, topic, [], 7) });
    const priorDraftId = addDraft(prior, initialChoices, oldBody);
    const callsBeforeHold = studioCalls + writerCalls;
    pendingResponses = [403];
    assert.equal(await generateQueuedDrafts([prior], batchOptions), 0);
    outcome(prior, true);
    assert.equal(draft(prior).id, priorDraftId);
    assert.equal(draft(prior).body_md, oldBody);
    assert.equal(status(prior), "review");
    assert.equal(studioCalls + writerCalls, callsBeforeHold);
    const preservedChoices = JSON.parse(draft(prior).generation_choices);
    assert.deepEqual(parseEvidenceRecord(draft(prior).generation_choices), JSON.parse(initialChoices).evidence);
    assert.equal(preservedChoices.recoveryPending.collection.status, "insufficient");
    delete preservedChoices.recoveryPending;
    delete preservedChoices.evidence;
    assert.deepEqual(preservedChoices, otherChoices);
    const nextPlan = planAutopilotProduction(1, conn.prepare("SELECT id,status FROM topics WHERE id IN (?,?) ORDER BY id")
      .all(notSelected, prior) as { id: number; status: string }[]);
    assert.equal(nextPlan.pipelineReserved, 1);
    assert.deepEqual(nextPlan.selectedIds, []);
    assert.equal(nextPlan.productionNeed, 0);
    const callsBeforeRetry = fetchCalls;
    assert.equal(await generateQueuedDrafts(nextPlan.selectedIds, batchOptions), 0);
    assert.equal(await generateQueuedDrafts([prior], batchOptions), 0, "보류 ID를 다시 넘겨도 queued가 아니므로 재시도하지 않습니다.");
    assert.equal(fetchCalls, callsBeforeRetry);

    // 손상된 기존 기록과 저장 오류 모두 원고를 부분 교체하지 않는다.
    // JSON 자체의 손상은 DB CHECK가 차단하므로, 저장 가능한 객체 안의 잘못된 근거를 검사한다.
    for (const corrupt of ['{"evidence":null}', '{"evidence":{}}']) {
      const id = addTopic();
      addDraft(id, corrupt);
      const old = draft(id);
      pendingResponses = [];
      const fetchesBefore = fetchCalls;
      const started = startDraftGeneration(id);
      assert.ok(started.ok);
      jobs.add(started.job);
      const event = await waitForJobFinal(started.job, { rejectOnError: false });
      assert.equal(event.type, "error");
      assert.equal(started.job.status, "error");
      assert.deepEqual(draft(id), old);
      assert.equal(status(id), "queued");
      assert.equal(studioCalls + writerCalls, callsBeforeHold);
      assert.equal(fetchCalls, fetchesBefore, "손상된 이전 근거는 외부 조회 전에 거절합니다.");
    }
    for (const write of ["INSERT", "UPDATE"] as const) {
      const id = addTopic();
      addDraft(id, initialChoices);
      const old = draft(id);
      conn.exec(`CREATE TEMP TRIGGER evidence_generation_write_failure BEFORE ${write} ON drafts
        WHEN NEW.topic_id = ${id} BEGIN SELECT RAISE(ABORT, 'evidence generation test write failure'); END`);
      try {
        pendingResponses = [write === "INSERT" ? 200 : 403];
        const errorsBefore = failures.length;
        assert.equal(await generateQueuedDrafts([id], batchOptions), 1);
        assert.equal(failures.length, errorsBefore + 1);
        assert.match(String(failures.at(-1)), /evidence generation test write failure/);
        assert.equal(getDraftGenerationJob(id)?.status, "error");
        assert.deepEqual(draft(id), old, "삭제 뒤 INSERT 실패도 기존 본문·근거·ID를 전부 롤백합니다.");
        assert.equal(status(id), "queued");
        assert.deepEqual(imageIds, [normal.id]);
      } finally { conn.exec("DROP TRIGGER evidence_generation_write_failure"); }
    }

    // 등록 영수증이 있으면 queued 상태여도 원문 조회·모델·job 생성 전에 거절한다.
    const registered = addTopic();
    const registeredDraft = addDraft(registered, initialChoices);
    conn.prepare(`INSERT INTO publish_schedules(draft_id,scheduled_at,slot_kind,status,created_at)
      VALUES (?,'2030-01-01 10:00:00','morning','submitted',${SQL_NOW})`).run(registeredDraft);
    const receipt = conn.prepare("SELECT * FROM publish_schedules WHERE draft_id=?").get(registeredDraft);
    const registeredBefore = draft(registered);
    const countsBefore = [fetchCalls, studioCalls, writerCalls];
    const blocked = startDraftGeneration(registered);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) { assert.equal(blocked.status, 409); assert.match(blocked.error, /예약·등록/); }
    assert.equal(getDraftGenerationJob(registered), undefined);
    assert.deepEqual([fetchCalls, studioCalls, writerCalls], countsBefore);
    assert.deepEqual(draft(registered), registeredBefore);
    assert.deepEqual(conn.prepare("SELECT * FROM publish_schedules WHERE draft_id=?").get(registeredDraft), receipt);
    assert.equal(status(registered), "queued");

    // 작가 응답이 대기 중일 때 본문뿐 아니라 태그·이미지만 바뀌어도 기존 원고를 덮지 않는다.
    for (const edit of ["body", "tags", "image"] as const) {
      const id = addTopic();
      const draftId = addDraft(id, initialChoices);
      const imagePayload = JSON.stringify({ images: [{ sectionIndex: -1, status: "done", imageUrl: "/offline-original.png" }] });
      conn.prepare(`INSERT INTO draft_body_images(draft_id,payload,generated_at) VALUES (?,?,${SQL_NOW})`).run(draftId, imagePayload);
      const images = () => conn.prepare("SELECT * FROM draft_body_images WHERE draft_id=?").get(draftId);
      let editedDraft = draft(id);
      let editedImages = images();
      const errorsBefore = failures.length;
      const heldBefore = heldIds.length;
      const writersBefore = writerCalls;
      let notifyWriter = () => {};
      const writerReached = new Promise<void>((resolve) => { notifyWriter = resolve; });
      beforeWriterFinal = () => new Promise<void>((resolve) => {
        releasePendingWriter = resolve;
        notifyWriter();
      });
      pendingResponses = [200];
      const running = generateQueuedDrafts([id], batchOptions);
      try {
        await Promise.race([writerReached, running.then(() => { throw new Error("작가 응답 대기 전에 생성이 끝났습니다."); })]);
        assert.equal(writerCalls, writersBefore + 1);
        assert.equal(getDraftGenerationJob(id)?.status, "running");
        assert.equal(status(id), "drafting");
        assert.equal(callbacks.size, 1);
        if (edit === "body") conn.prepare("UPDATE drafts SET body_md=? WHERE id=?").run("사용자가 응답 대기 중 수정한 예금 본문이다.", draftId);
        else if (edit === "tags") conn.prepare("UPDATE drafts SET tags=? WHERE id=?").run("사용자수정태그", draftId);
        else conn.prepare("UPDATE draft_body_images SET payload=? WHERE draft_id=?")
          .run(JSON.stringify({ images: [{ sectionIndex: -1, status: "done", imageUrl: "/offline-user-edited.png" }] }), draftId);
        editedDraft = draft(id);
        editedImages = images();
      } finally {
        releasePendingWriter?.();
        releasePendingWriter = undefined;
        beforeWriterFinal = undefined;
      }
      assert.equal(await running, 1);
      assert.equal(failures.length, errorsBefore + 1);
      assert.match(String(failures.at(-1)), /변경되어 덮어쓰지 않았습니다/);
      const job = getDraftGenerationJob(id)!;
      assert.equal(job.status, "error");
      assert.equal(job.finalEvent?.type, "error");
      assert.match((job.finalEvent?.data as { message: string }).message, /변경되어 덮어쓰지 않았습니다/);
      assert.deepEqual(draft(id), editedDraft, "편집한 원고의 ID·본문·태그·근거를 그대로 보존합니다.");
      assert.deepEqual(images(), editedImages, "이미지 payload만 수정해도 교체·삭제하지 않습니다.");
      assert.equal(status(id), "review", "동시 편집은 자동 재작성 대기로 되돌리지 않습니다.");
      assert.deepEqual(imageIds, [normal.id]);
      assert.equal(heldIds.length, heldBefore, "동시 편집은 새 원고 보류가 아니라 기존 원고 보존 오류입니다.");
      const plan = planAutopilotProduction(1, [{ id, status: status(id) }, { id: notSelected, status: status(notSelected) }]);
      assert.equal(plan.pipelineReserved, 1);
      assert.deepEqual(plan.selectedIds, []);
      const fetchesBeforeRetry = fetchCalls;
      assert.equal(await generateQueuedDrafts([id], batchOptions), 0);
      assert.equal(fetchCalls, fetchesBeforeRetry);
      assert.equal(getDraftGenerationJob(id), job);
    }

    // 빈 보류 원고를 실제 수동 재확인 API로 살린 뒤, 사용자 출처를 새로 조회해서 작성한다.
    const { POST: recheckEvidence } = await import("../src/app/api/drafts/[id]/evidence/route");
    const { draftContentRevision } = await import("../src/lib/content-repair");
    const emptyHeld = draft(bad);
    assert.equal(emptyHeld.body_md, "");
    assert.equal(status(bad), "review");
    setSetting("evidence_source_limit", "1");
    const sdkBeforeRecheck = studioCalls + writerCalls;
    const fetchesBeforeRecheck = fetchedUrls.length;
    pendingResponses = [{ url: customUrl, status: 200, html }];
    const rechecked = await recheckEvidence(new Request(`http://localhost/api/drafts/${emptyHeld.id}/evidence`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: draftContentRevision(emptyHeld), sourceUrls: [customUrl] }),
    }), { params: Promise.resolve({ id: String(emptyHeld.id) }) });
    assert.equal(rechecked.status, 200);
    const recheckedResult = await rechecked.json() as { queuedForGeneration: boolean; topic_status: string };
    assert.equal(recheckedResult.queuedForGeneration, true);
    assert.equal(recheckedResult.topic_status, "queued");
    assert.equal(status(bad), "queued");
    assert.equal(draft(bad).id, emptyHeld.id);
    assert.equal(draft(bad).body_md, "");
    assert.equal(studioCalls + writerCalls, sdkBeforeRecheck, "수동 근거 확인은 모델을 호출하지 않습니다.");
    const manualRecord = parseEvidenceRecord(draft(bad).generation_choices)!;
    assert.equal(manualRecord.collection.status, "ready");
    assert.deepEqual(manualRecord.collection.sources.map((source) => source.url), [customUrl]);
    assert.equal(manualRecord.collection.sources[0].excerpts[0].text, paragraph);
    assert.deepEqual(fetchedUrls.slice(fetchesBeforeRecheck), [customUrl]);
    const refreshedParagraph = `${paragraph} 다시 조회한 안내문에는 금융회사별 계좌 합산 확인 절차가 추가되어 있다.`;
    pendingResponses = [{ url: customUrl, status: 200, html: html.replace(paragraph, refreshedParagraph) }];
    // 삭제를 붙잡아 완료 이벤트가 파일 정리보다 앞서지 않는지 확인한다. 롤백 뒤 ID 재사용도 보호한다.
    const oldImageDir = path.join(dataDir, "thumbnails", String(emptyHeld.id));
    await fs.mkdir(oldImageDir, { recursive: true });
    await fs.writeFile(path.join(oldImageDir, "obsolete.jpg"), "old image fixture");
    const originalRm = fs.rm;
    let releaseCleanup!: () => void;
    let cleanupStarted!: () => void;
    let cleanupTask: Promise<void> | undefined;
    const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const cleanupEntered = new Promise<void>((resolve) => { cleanupStarted = resolve; });
    fs.rm = (target, options) => {
      if (String(target) !== oldImageDir) return originalRm(target, options);
      cleanupTask = (async () => {
        cleanupStarted();
        await cleanupGate;
        await originalRm(target, options);
      })();
      return cleanupTask;
    };
    const regeneration = generateQueuedDrafts([bad], batchOptions);
    try {
      await Promise.race([cleanupEntered, regeneration.then(() => {
        throw new Error("이전 이미지 정리 전에 생성이 종료됐습니다.");
      })]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(getDraftGenerationJob(bad)?.status, "running");
      assert.equal(getDraftGenerationJob(bad)?.finalEvent, undefined);
      assert.deepEqual(imageIds, [normal.id], "정리가 끝나기 전에 새 이미지 생성을 시작하지 않습니다.");
      releaseCleanup();
      assert.equal(await regeneration, 0);
      await assert.rejects(fs.access(oldImageDir), { code: "ENOENT" });
    } finally {
      releaseCleanup();
      try { await regeneration; await cleanupTask; } finally { fs.rm = originalRm; }
    }
    outcome(bad, false);
    const customDraft = draft(bad);
    const customRecord = parseEvidenceRecord(customDraft.generation_choices)!;
    assert.deepEqual(fetchedUrls.slice(fetchesBeforeRecheck), [customUrl, customUrl],
      "ready 패킷이 있어도 다시 조회하며, 일반 시드보다 사용자 원문을 먼저 읽습니다.");
    assert.equal(studioCalls + writerCalls, sdkBeforeRecheck + 2);
    assert.equal(customRecord.collection.schemaVersion, 2);
    assert.equal(customRecord.collection.status, "ready");
    assert.deepEqual(customRecord.collection.sources.map((source) => source.url), [customUrl]);
    assert.deepEqual(customRecord.uses, [{ requirementId: uses[0].requirementId, sourceId: evidenceId("source", customUrl),
      excerptId: evidenceId("excerpt", refreshedParagraph), claim: refreshedParagraph }]);
    assert.equal(customRecord.collection.sources[0].excerpts[0].text, refreshedParagraph);
    assert.notDeepEqual(customRecord.collection, manualRecord.collection);
    assert.ok(customDraft.body_md.startsWith(`${refreshedParagraph}\n\n출처:`));
    assert.ok(customDraft.body_md.includes(customUrl));
    assert.ok(!customDraft.body_md.includes(sourceUrl));
    assert.deepEqual(evidenceIssuesForDraft({ title: customDraft.title, bodyMd: customDraft.body_md, topic,
      generationChoices: customDraft.generation_choices }), []);
    assert.deepEqual(imageIds, [normal.id, customDraft.id]);

    // 올바른 ID를 붙여도 원문의 금액을 바꾼 인용은 통과하지 않는다. 한자 단위도 그대로 대조한다.
    for (const amount of ["10만원", "10萬元"]) {
      writerMode = "amount";
      const id = addTopic();
      const sourceParagraph = `${paragraph} 금융회사별 계좌 합산 예시 금액은 ${amount}이다.`;
      pendingResponses = [{ url: sourceUrl, status: 200, html: html.replace(paragraph, sourceParagraph) }];
      assert.equal(await generateQueuedDrafts([id], batchOptions), 0);
      outcome(id, true);
      const amountDraft = draft(id);
      const amountRecord = parseEvidenceRecord(amountDraft.generation_choices)!;
      assert.equal(status(id), "review");
      assert.equal(amountRecord.collection.status, "ready");
      assert.equal(amountRecord.collection.sources[0].excerpts[0].text, sourceParagraph);
      assert.ok(amountDraft.body_md.startsWith(sourceParagraph.replace(amount, "110만원")));
      assert.deepEqual(amountRecord.uses, [{ ...uses[0], excerptId: evidenceId("excerpt", sourceParagraph),
        claim: sourceParagraph.replace(amount, "110만원") }]);
      assert.match(amountRecord.gaps.join(" "), /원문과 일치하는 온전한 핵심 문장/);
      assert.deepEqual(imageIds, [normal.id, customDraft.id]);
      assert.equal(heldIds.at(-1), id);
    }
    writerMode = "valid";
    // 원문 인용 외에 작가의 설명까지 담은 짧은 완성 원고다. 수집 원문이나 앞부분만 넘기면 실패한다.
    writerTitle = "예금자보호 금융회사별 계좌 합산 기준 안내";
    writerExplanation = "\n\n계좌 수와 금융회사 수를 구분해 읽어야 한다.";
    const finishedBody = paragraph + writerExplanation;
    for (const mode of ["supported", "failed", "malformed", "unsupported"] as const) {
      studioMode = mode;
      const id = addTopic();
      const recommendation: RecommendationContext = {
        version: 1, createdAt: "2026-09-19T03:00:00.000Z", topic,
        brief: { kind: "search", reader: "계좌 합산 기준을 확인하는 독자", question: `${topic.title}은 무엇인가?`,
          answerScope: ["같은 금융회사 계좌의 합산 기준"], exclude: ["개별 상품 추천"], evidenceNeeded: [requirement] },
        volume: { status: "unavailable", query: topic.keyword, matchedKeyword: null, pc: null, mobile: null,
          monthlyTotal: null, adCompetition: null, fetchedAt: null, reason: "오프라인 테스트" },
        blogTitles: { status: "unavailable", query: topic.keyword, titles: [], opportunityScore: null,
          summary: "오프라인 테스트", sampleCount: 0, fetchedAt: null }, sources: [],
      };
      conn.prepare("UPDATE topics SET recommendation_context=? WHERE id=?").run(JSON.stringify(recommendation), id);
      expectedRequirements = recommendation.brief.answerScope;
      const requestStart = requests.length;
      const orderStart = callOrder.length;
      const imagesBefore = imageIds.length;
      pendingResponses = [200];
      assert.equal(await generateQueuedDrafts([id], batchOptions), 0);
      outcome(id, false);
      const saved = draft(id);
      const savedChoices = JSON.parse(saved.generation_choices);
      const savedEvidence = parseEvidenceRecord(saved.generation_choices)!;
      const expectedTitle = mode === "supported" ? selectedTitle : writerTitle;
      const expectedBody = appendEvidenceCitations(finishedBody, savedEvidence.collection, savedEvidence.uses);
      assert.equal(saved.title, expectedTitle);
      assert.equal(saved.body_md, expectedBody, "도입 후보를 끼워 넣거나 짧은 완성 본문을 잘라내지 않습니다.");
      assert.ok(!saved.body_md.includes(fabricatedHook));
      assert.equal(savedChoices.fallback, mode !== "supported");
      assert.equal(savedChoices.selectedTitle, mode === "supported" ? selectedTitle : null);
      assert.equal(savedChoices.selectedTitleId, mode === "supported" ? "post-body" : null);
      assert.equal(savedChoices.selectedTitleArchetype, mode === "supported" ? TITLE_ARCHETYPES[0] : null);
      for (const field of ["selectedIntro", "selectedIntroId", "selectedIntroArchetype"]) assert.equal(savedChoices[field], null);
      if (mode === "supported" || mode === "unsupported") {
        assert.equal(savedChoices.titles.length, 1);
        assert.equal(savedChoices.titles[0].rejected, mode === "unsupported");
        assert.equal(savedChoices.titles[0].support, paragraph);
        assert.equal(savedChoices.intros.length, 1);
        assert.equal(savedChoices.intros[0].hook, fabricatedHook, "탈락한 도입은 진단으로만 남습니다.");
        assert.equal(savedChoices.intros[0].rejected, true);
        if (mode === "unsupported") assert.match(savedChoices.fallbackReason, /본문 근거에 없는 제목 어휘|수치·단위/);
        else assert.equal(savedChoices.fallbackReason, null);
      } else {
        assert.deepEqual(savedChoices.titles, []);
        assert.deepEqual(savedChoices.intros, []);
        assert.match(savedChoices.fallbackReason, mode === "failed" ? /offline studio provider failed/ : /root/);
      }
      const savedTopic = conn.prepare("SELECT title,keyword,category,recommendation_context FROM topics WHERE id=?").get(id) as typeof topic & { recommendation_context: string };
      assert.equal(savedTopic.title, expectedTitle);
      assert.deepEqual(JSON.parse(savedTopic.recommendation_context), { ...recommendation, topic: { ...topic, title: expectedTitle } });
      assert.equal(savedEvidence.binding.topicKey, evidenceTopicKey(savedTopic));
      assert.equal(savedEvidence.binding.contentHash, evidenceContentHash(expectedTitle, expectedBody));
      assert.equal(savedChoices.appliedContentHash, savedEvidence.binding.contentHash);
      assert.deepEqual(evidenceIssuesForDraft({ title: saved.title, bodyMd: saved.body_md, topic: savedTopic, generationChoices: saved.generation_choices }), []);
      assert.equal(imageIds.length, imagesBefore + 1);
      assert.equal(imageIds.at(-1), saved.id);
      assert.deepEqual(imageInputs.at(-1), { id: saved.id, title: expectedTitle, bodyMd: expectedBody,
        sourceKey: recoveryImageSourceKey(expectedTitle, expectedBody) });
      assert.equal(status(id), "thumbnailing", "검증된 원고만 이미지 단계로 넘깁니다.");
      assert.equal(requests.length, requestStart + 2);
      const [writerRequest, studioRequest] = requests.slice(requestStart);
      const studioContext = JSON.parse(studioRequest.prompt.match(/<context_data>([\s\S]*?)<\/context_data>/)![1]);
      const studioDraft = JSON.parse(studioRequest.prompt.match(/<draft_data>([\s\S]*?)<\/draft_data>/)![1]);
      assert.deepEqual(studioDraft, { title: writerTitle, bodyMd: finishedBody }, "제목 모델은 출처 꼬리나 요약이 아닌 완성 본문 전체를 받습니다.");
      assert.ok(writerRequest.prompt.includes(studioContext.evidence), "작가와 제목 모델이 같은 근거 블록을 받습니다.");
      assert.deepEqual(callOrder.slice(orderStart), mode === "failed"
        ? ["writer", "writer-finished", "studio"] : ["writer", "writer-finished", "studio", "studio-finished"]);
    }
    assert.deepEqual(pendingResponses, []);
    assert.equal(unexpectedNetwork, 0, "수집기나 폴백이 삼킨 외부 전송 시도도 없어야 합니다.");
    assert.equal(finalMessageCalls, studioCalls + writerCalls);
    assert.equal(callbacks.size, 0);
    assert.equal(failures.length, 5, "저장 오류 두 건과 동시 편집 세 건 외에는 생성 오류가 없어야 합니다.");
    // 공급자 내부 단정은 작업 오류로 삼켜질 수 있어, 실제 전송된 작성 지시는 종료 후 확인한다.
    assert.equal(writerRequests.length, writerCalls);
    assert.equal(requests.length, writerCalls + studioCalls);
    for (const request of requests) {
      assert.equal(request.pending, 0, "원문 수집 완료 후에만 모델을 부릅니다.");
      const evidencePrompt = request.studio ? JSON.parse(request.prompt.match(/<context_data>([\s\S]*?)<\/context_data>/)![1]).evidence : request.prompt;
      const packet = evidencePrompt.match(/<retrieved_evidence_data>\s*([\s\S]*?)\s*<\/retrieved_evidence_data>/);
      assert.ok(packet);
      const collection: unknown = JSON.parse(packet[1]);
      assert.ok(isDraftEvidence(collection));
      assert.equal(collection.status, "ready");
      assert.deepEqual(collection.request.requirements, request.requirements);
      assert.ok(collection.sources.some((source) => source.excerpts.length > 0));
      if (request.studio) assert.match(String(request.system), /제목 후보만/);
    }
    assert.ok(writerRequests.length > 0);
    for (const request of writerRequests) {
      assert.ok(Array.isArray(request.system));
      assert.equal(request.system[0].text, DRAFT_SYSTEM_PROMPT);
      assert.match(request.prompt, /답과 적용 조건을 먼저 전달/);
      assert.match(request.prompt, /<retrieved_evidence_data>/);
      assert.match(request.prompt, /모든 필수 요구사항에 대응하는 본문 근거/);
      assert.doesNotMatch(request.prompt, /\[Blueprint 현재 글 계약\]|\[전개 순서 계약\]|서술 각도 필수 계약|근거 축\(필수\)/);
    }
  } finally {
    // 실패한 단정 뒤에도 비동기 작업이 DB 롤백 이후에 쓰지 못하게 종료부터 기다린다.
    try {
      releasePendingWriter?.();
      releasePendingWriter = undefined;
      beforeWriterFinal = undefined;
      for (const id of topicIds) {
        const job = getDraftGenerationJob(id);
        if (job) jobs.add(job);
      }
      for (const job of jobs) {
        if (job.status === "running") {
          (job.meta.abort as AbortController | undefined)?.abort();
          await waitForJobFinal(job, { rejectOnError: false, rejectOnCancel: false });
        }
        removeJob(job.key);
        assert.equal(job.emitter.listenerCount("final"), 0);
      }
    } finally {
      try { restoreClient(); } finally {
        callbacks.clear();
        beforeFetch = undefined;
        globalThis.fetch = originalFetch;
        for (const [key, value] of previousEnv) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        conn.exec("ROLLBACK TO evidence_generation_tests; RELEASE evidence_generation_tests");
      }
    }
  }
  assert.deepEqual(snapshot(), before, "러너의 기존 데이터와 설정을 모두 복원합니다.");
  for (const job of jobs) assert.equal(getJob(job.key), undefined);
}
