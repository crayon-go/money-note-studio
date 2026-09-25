import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";
import { db } from "../src/lib/db";
import { dataPath } from "../src/lib/data-path";
import { kstStamp, SQL_NOW } from "../src/lib/kst";
import { projectTopicWorkflow } from "../src/lib/topic-workflow";
import { listTopics } from "../src/lib/topics-query";
import { reviewCompletionIssues } from "../src/lib/topic-state";
import { getOrCreateJob, jobKey, removeJob, type Job } from "../src/lib/job-registry";
import { tryAcquireDraftImageLock, releaseDraftImageLock } from "../src/lib/draft-image-lock";
import { imageSlotsForBody } from "../src/lib/markdown";
import { recoveryImageSourceKey } from "../src/lib/recovery-model";
import { revertScheduledTopics } from "../src/lib/schedule-revert";
import { POST as revertRoute } from "../src/app/api/publish/schedules/revert/route";
import { TopicCard } from "../src/app/home/topic-card";
import { TopicSections } from "../src/app/home/topic-sections";
import { BatchDraftButton } from "../src/app/home/batch-draft-button";
import { buildDashboardStats } from "../src/app/home/dashboard-panels";
import { filterTopics, groupBySection } from "../src/app/home/topic-utils";
import type { CreatingState, TopicRow } from "../src/app/home/types";
import { attachEvidenceForFixture } from "./evidence-fixture-store";

export async function runTopicWorkflowTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR, "운영 DB에서 워크플로 테스트를 실행할 수 없습니다.");
  const root = path.resolve(dataPath());
  assert.notEqual(root, path.resolve("data"));
  const temporaryRoot = await fs.realpath(os.tmpdir());
  const parent = await fs.realpath(path.dirname(root));
  assert.ok(parent.startsWith(`${temporaryRoot}${path.sep}`), "격리된 임시 디렉터리만 사용합니다.");
  const conn = db();
  assert.equal(await fs.realpath(conn.name), await fs.realpath(dataPath("studio.db")));
  assert.ok((await fs.realpath(root)).startsWith(`${temporaryRoot}${path.sep}`));
  const originalFetch = globalThis.fetch;
  const jobs: Job[] = [];
  const directories: string[] = [];
  const body = "예금의 적용 조건은 가입 시점의 약관에서 확인한다.";
  const category = "금융·재테크::예적금·파킹통장";
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toBuffer();
  const noop = () => {};
  function card(topic: TopicRow, creating: CreatingState | null = null) {
    return renderToStaticMarkup(createElement(TopicCard, { topic, creating, now: 1000, isNew: false,
      selected: false, publishProgress: null, onGenerate: noop, onCancel: noop,
      onRevertScheduled: noop, onDelete: noop }));
  }
  function row(id: number): TopicRow {
    const topic = listTopics().find((item) => item.id === id);
    assert.ok(topic);
    return topic as TopicRow;
  }
  async function fixture(status: TopicRow["status"] = "review_done", schedule?: string, topicId?: number) {
    const id = topicId ?? Number(conn.prepare(`INSERT INTO topics (title,category,status,created_at)
      VALUES ('워크플로 조건 확인',?,?,${SQL_NOW})`).run(category, status).lastInsertRowid);
    const draftId = Number(conn.prepare(`INSERT INTO drafts (topic_id,title,body_md,generated_at,updated_at)
      VALUES (?,'워크플로 조건 확인',?,${SQL_NOW},${SQL_NOW})`).run(id, body).lastInsertRowid);
    attachEvidenceForFixture(draftId);
    const directory = dataPath("thumbnails", String(draftId));
    await fs.mkdir(directory, { recursive: true });
    directories.push(directory);
    await fs.writeFile(path.join(directory, "workflow.png"), image, { flag: "wx" });
    conn.prepare(`INSERT INTO draft_body_images (draft_id,payload,generated_at) VALUES (?,?,${SQL_NOW})`)
      .run(draftId, JSON.stringify({ sourceKey: recoveryImageSourceKey("워크플로 조건 확인", body),
        images: imageSlotsForBody(body).map((slot) => ({ sectionIndex: slot.sectionIndex, heading: slot.label,
          status: "done", imageUrl: `/api/drafts/${draftId}/thumbnails/images/workflow.png` })) }));
    if (schedule) conn.prepare(`INSERT INTO publish_schedules (draft_id,scheduled_at,slot_kind,status,created_at)
      VALUES (?,?,'morning',?,${SQL_NOW})`).run(draftId, kstStamp(new Date(Date.now() + 60_000)), schedule);
    return { id, draftId };
  }
  function recovery(item: { id: number; draftId: number }, status: string, active = false) {
    conn.prepare(`INSERT INTO recovery_sessions (input_key,draft_id,topic_id,draft_ids,original_json,attempts_json,
      cache_json,status,reasons_json,owner_token,lease_until,created_at,updated_at)
      VALUES (?,?,?,?,'{}','[]','{}',?,'[]',?,?,${SQL_NOW},${SQL_NOW})`)
      .run(`workflow-${item.draftId}`, item.draftId, item.id, JSON.stringify([item.draftId]), status,
        active ? "test-owner" : null, active ? kstStamp(new Date(Date.now() + 60_000)) : null);
  }
  function startJob(kind: "draft" | "thumbnails", id: number) {
    const { job, created } = getOrCreateJob(jobKey(kind, id), kind, { abortable: true });
    assert.equal(created, true);
    jobs.push(job);
    return job;
  }
  conn.exec("SAVEPOINT topic_workflow_tests");
  globalThis.fetch = async () => { throw new Error("워크플로 조회에서 외부 호출 금지"); };
  try {
    conn.prepare("DELETE FROM topics").run();
    const input = { status: "review_done", draftId: 1, scheduleStatus: null, issues: [] };
    assert.equal(projectTopicWorkflow(input).state, "ready");
    assert.equal(projectTopicWorkflow({ ...input, issues: null }).state, "held");
    assert.equal(projectTopicWorkflow({ ...input, draftId: null }).state, "held");
    assert.equal(projectTopicWorkflow({ ...input, scheduleStatus: "submitted", registrationStatuses: [] }).canDelete, false);
    assert.equal(projectTopicWorkflow({ ...input, status: "unexpected" }).state, "unknown");
    assert.equal(projectTopicWorkflow({ ...input, status: "scheduled" }).canRevert, false);
    assert.equal(projectTopicWorkflow({ ...input, scheduleStatus: "unexpected" }).canDelete, false);

    const ready = await fixture();
    assert.deepEqual(reviewCompletionIssues(ready.id), []);
    assert.equal(row(ready.id).workflow?.state, "ready");
    assert.equal(row(ready.id).recoverySummary, undefined);
    assert.equal("body_md" in row(ready.id), false);
    assert.equal("draft_ids" in row(ready.id), false);
    assert.equal("registration_statuses" in row(ready.id), false);
    assert.equal("schedule_draft_id" in row(ready.id), false);

    // 성공 이력 이후 원고가 바뀌면 실제 목록도 현재 검사를 기준으로 보류한다.
    recovery(ready, "ready");
    conn.prepare("UPDATE drafts SET body_md=? WHERE id=?").run("확실한 수익을 준다.", ready.draftId);
    const held = row(ready.id);
    assert.equal(held.recoverySummary?.status, "ready");
    assert.equal(held.workflow?.state, "held");
    assert.deepEqual(held.workflow?.reasons, reviewCompletionIssues(ready.id));
    const heldHtml = card(held);
    assert.match(heldHtml, /최근 복구 결과/);
    assert.match(heldHtml, /확인 보류/);
    assert.match(heldHtml, new RegExp(`/edit/${ready.draftId}`));
    assert.ok(heldHtml.includes(renderToStaticMarkup(createElement("p", { className: "break-words text-ink-mid" }, held.workflow!.reasons[0]))));
    assert.doesNotMatch(heldHtml, /복구 완료 · 준비됨|예약 준비됨/);

    const scheduled: TopicRow[] = [];
    for (const schedule of ["pending", "processing", "submitted", "submitted_unverified", "failed"] as const) {
      const item = await fixture("scheduled", schedule);
      const current = row(item.id);
      scheduled.push(current);
      assert.equal(current.workflow?.state, schedule);
      assert.equal(current.workflow?.canRevert, schedule === "pending" || schedule === "failed");
      if (!["pending", "failed"].includes(schedule)) assert.doesNotMatch(card(current), /카드 삭제|>예약 되돌리기</);
    }
    const stats = buildDashboardStats(scheduled);
    const summary = stats.find((stat) => stat.label === "예약 현황")!;
    assert.equal(summary.value, 5);
    assert.equal(summary.tone, "neutral");
    assert.match(summary.description, /대기 1 · 등록 중 1 · 등록됨 1 · 미확인 1 · 실패 1/);

    // 최신 초안에 예약이 없어도 이전 등록은 보호한다. 검사는 실제 예약 초안을 사용한다.
    const old = await fixture("scheduled", "submitted_unverified");
    const newer = await fixture("scheduled", undefined, old.id);
    assert.notEqual(old.draftId, newer.draftId);
    assert.equal(row(old.id).draft_id, old.draftId);
    assert.equal(row(old.id).workflow?.state, "submitted_unverified");
    assert.equal(row(old.id).workflow?.canDelete, false);
    conn.prepare("UPDATE topics SET status='review' WHERE id=?").run(old.id);
    assert.equal(row(old.id).draft_id, newer.draftId);
    assert.equal(row(old.id).workflow?.canDelete, false);
    assert.equal(row(old.id).workflow?.nextAction?.href, `/edit/${old.draftId}`);
    assert.doesNotMatch(card(row(old.id)), /카드 삭제/);
    assert.match(card(row(old.id)), new RegExp(`/edit/${old.draftId}`));

    const working = await fixture("drafting");
    assert.equal(row(working.id).workflow?.state, "held");
    const draftJob = startJob("draft", working.id);
    assert.equal(row(working.id).workflow?.state, "drafting");
    draftJob.meta.abort = new AbortController();
    (draftJob.meta.abort as AbortController).abort();
    assert.equal(row(working.id).workflow?.label, "취소 요청 중");
    draftJob.status = "done";
    assert.equal(row(working.id).workflow?.state, "held", "종료된 작업 캐시는 실행 중이 아니다.");
    const imageJob = startJob("thumbnails", working.draftId);
    assert.equal(row(working.id).workflow?.state, "images");
    imageJob.status = "done";
    const lease = tryAcquireDraftImageLock(working.draftId, "개별 이미지 교체");
    assert.ok(lease);
    try { assert.equal(row(working.id).workflow?.state, "images"); }
    finally { releaseDraftImageLock(lease); }
    recovery(working, "running", true);
    assert.equal(row(working.id).workflow?.state, "recovering");
    conn.prepare("UPDATE recovery_sessions SET lease_until=? WHERE draft_id=?")
      .run(kstStamp(new Date(Date.now() - 60_000)), working.draftId);
    assert.equal(row(working.id).workflow?.state, "held", "만료된 실행 기록은 현재 실행을 뜻하지 않는다.");

    const creating: CreatingState = { topicId: working.id, draftId: working.draftId, phase: "thumbnailing",
      abort: new AbortController(), startedAt: 0, outputTokens: 0, outputChars: 0, estimatedTotal: 0,
      lastTokenAt: 0, thumbsTotal: 0, thumbsDone: 2, thumbsFailed: 1 };
    const unknownProgress = card(row(working.id), creating);
    assert.match(unknownProgress, /이미지 준비 2장 · 실패 1장 · 전체 장수 확인 중/);
    assert.doesNotMatch(unknownProgress, /aria-valuenow|aria-valuemax|취소 요청|전체 6장/);
    assert.match(card(row(working.id), { ...creating, thumbsTotal: 4 }), /aria-valuenow="3"/);
    assert.doesNotMatch(card(row(working.id), { ...creating, startedAt: 1001 }), /-0초|-[\d.]+초/);
    assert.match(card(row(working.id), { ...creating, phase: "title", cancelRequested: true }), /disabled=""[^>]*[\s\S]*취소 요청 중/);
    assert.doesNotMatch(card(row(working.id), { ...creating, phase: "drafting", outputChars: 42 }), /aria-valuenow|tps|95%/);
    const selectableCard = renderToStaticMarkup(createElement(TopicCard, {
      topic: { ...row(working.id), status: "queued", workflow: undefined }, creating: null, now: 1000,
      isNew: false, selected: true, publishProgress: null, onToggleSelected: noop,
      onGenerate: noop, onCancel: noop, onRevertScheduled: noop,
    }));
    assert.match(selectableCard, /type="checkbox"/);
    assert.match(selectableCard, /class="[^"]*pl-5[^"]*"><h3/, "선택 상자가 제목의 첫 글자를 덮지 않게 여백을 둔다");
    assert.match(renderToStaticMarkup(createElement(BatchDraftButton, { selectedCount: 1,
      progress: { running: true, total: 1, done: 0, held: 1 }, onRun: noop, onClear: noop })), /확인 보류 1/);

    const published = await fixture("published");
    const all = listTopics() as TopicRow[];
    const filtered = filterTopics(all, "", "published", "all");
    const groups = groupBySection(filtered, { includeEmptyCandidates: false });
    assert.ok(groups.published.flatMap((group) => group.items).some((item) => item.id === published.id));
    assert.equal(groups.candidates.length, 0);
    assert.equal(groupBySection([]).candidates.length, 12);
    assert.ok(Object.values(groupBySection(filterTopics(all, "존재하지않는검색어", "all", "all"),
      { includeEmptyCandidates: false })).every((group) => group.length === 0));
    const sectionsHtml = renderToStaticMarkup(createElement(TopicSections, { filteredTopics: filtered, grouped: groups,
      collapsed: new Set<string>(), suggesting: null, creatingMap: new Map(), progressNow: 0, newIds: new Set<number>(),
      selectedQueuedIds: new Set<number>(), selectedScheduledIds: new Set<number>(), publishProgressMap: new Map(),
      batchRunning: false, reverting: false, onToggleGroup: noop, onSuggestTopics: noop, onToggleQueuedSelection: noop,
      onToggleScheduledSelection: noop, onSelectAllScheduled: noop, onClearScheduledSelection: noop,
      onRevertSelectedScheduled: noop, onGenerate: noop, onCancel: noop, onRevertScheduled: noop, onDelete: noop }));
    assert.match(sectionsHtml, /발행 완료/);
    assert.doesNotMatch(sectionsHtml, /보관됨/, "보관 상태·섹션은 없앴다");
    assert.match(sectionsHtml, new RegExp(`/edit/${published.draftId}`));

    const restoreReady = await fixture("scheduled", "pending");
    const restoreHeld = await fixture("scheduled", "failed");
    conn.prepare("DELETE FROM draft_body_images WHERE draft_id=?").run(restoreHeld.draftId);
    const response = await revertRoute(new Request("http://localhost/api/publish/schedules/revert", {
      method: "POST", body: JSON.stringify({ topicIds: [restoreReady.id, restoreHeld.id, scheduled[2].id] }),
    }));
    const result = await response.json() as { reverted: number; skipped: unknown[];
      restored: { id: number; title: string; status: string; reasons: string[] }[] };
    assert.equal(result.reverted, 2);
    assert.equal(result.skipped.length, 1);
    assert.deepEqual(result.restored.map((item) => item.status), ["review_done", "review"]);
    assert.deepEqual(result.restored[0].reasons, []);
    assert.deepEqual(result.restored[1].reasons, reviewCompletionIssues(restoreHeld.id));
    assert.match(result.restored[1].reasons.join(" "), /대표 이미지/);
    assert.equal(row(restoreHeld.id).status, "review");
    assert.equal(row(restoreReady.id).workflow?.state, "ready");
    assert.equal(row(scheduled[2].id).schedule_status, "submitted");
    const missing = await fixture("scheduled");
    assert.equal(row(missing.id).workflow?.state, "unknown");
    assert.equal((await revertScheduledTopics([missing.id])).skipped[0].reason, "unknown-status");
    assert.deepEqual(await revertScheduledTopics([]), { reverted: [], restored: [], skipped: [] });
    const busy = await fixture("scheduled", "pending");
    startJob("thumbnails", busy.draftId);
    assert.equal((await revertScheduledTopics([busy.id])).skipped[0].reason, "in-flight");

    const source = await fs.readFile("src/lib/topics-query.ts", "utf8");
    assert.doesNotMatch(source, /from ["'][^"']*(?:draft-recovery|content-repair|image-generation|draft-generation|naver-browser|naver-publisher)["']/);
    assert.doesNotMatch(await fs.readFile("src/lib/topic-workflow.ts", "utf8"), /\bimport\b/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const job of jobs) { job.status = "done"; removeJob(job.key); }
    conn.exec("ROLLBACK TO topic_workflow_tests; RELEASE topic_workflow_tests");
    for (const directory of directories) await fs.rm(directory, { recursive: true, force: true });
  }
}
