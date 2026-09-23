import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { runInNewContext } from "node:vm";
import React, { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { RefreshCw } from "lucide-react";
import { Button } from "../src/components/ui/button";
import { TopicCard, RECOVERY_ACTION_LABELS, recoveryStatusLabel } from "../src/app/home/topic-card";
import type { TopicRow } from "../src/app/home/types";
import { RECOVERY_CAUSE_LABELS, type RecoverySummary } from "../src/lib/recovery-model";
import { db } from "../src/lib/db";
import { dataPath } from "../src/lib/data-path";
import { draftContentRevision, type DraftRevisionFields } from "../src/lib/content-repair";
import { SQL_NOW, kstStamp } from "../src/lib/kst";
import { getSetting, setSetting } from "../src/lib/settings-store";
import { getOrCreateJob, jobKey, removeJob } from "../src/lib/job-registry";
import { GET as getDraft } from "../src/app/api/drafts/[id]/route";
import { POST as recover } from "../src/app/api/drafts/[id]/recovery/route";
import { listTopics } from "../src/lib/topics-query";

// Next 페이지에는 테스트용 named export를 추가하지 않고 실제 함수 선언을 메모리에서 컴파일한다.
function editorFunctions(source: string, bindings: Record<string, unknown> = {}) {
  const ast = ts.createSourceFile("editor.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = ["RecoveryPanel", "editableDraftKey", "runRecovery"];
  const declarations: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)) declarations.push(node.getText(ast));
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.equal(declarations.length, names.length);
  const code = ts.transpileModule(`${declarations.join("\n")}\n;({${names.join(",")}})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS },
  }).outputText;
  return runInNewContext(code, { React, Button, RefreshCw, RECOVERY_ACTION_LABELS, RECOVERY_CAUSE_LABELS, recoveryStatusLabel, ...bindings }) as {
    RecoveryPanel: ComponentType<{
      summary?: RecoverySummary; dirty: boolean; busy: boolean; disabled: boolean; locked: boolean;
      onRecover: () => void; message: string | null; error: string | null;
    }>;
    runRecovery: () => Promise<void>;
    editableDraftKey: (draft: Record<string, unknown>) => string;
  };
}

export async function runRecoveryUiTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR);
  assert.notEqual(path.resolve(dataPath()), path.resolve("data"));
  const source = await readFile("src/app/edit/[id]/page.tsx", "utf8");
  const { RecoveryPanel, editableDraftKey } = editorFunctions(source);
  const summary: RecoverySummary = {
    inputKey: "a".repeat(64), archivePath: `content-recoveries/${"a".repeat(64)}`,
    status: "held", disabled: false, exhausted: true, remaining: { collect: 0, write: 1, images: 2 },
    reasons: ["공식 자료를 확보하지 못했습니다."],
    attempts: [{ phase: "collect", action: "collect", cause: "source_gap", outcome: "failed", attempt: 1,
      startedAt: "2026-09-20 09:00:00", finishedAt: "2026-09-20 09:00:01", reasons: ["자료 응답 없음"] }],
  };
  const props = { summary, dirty: false, busy: false, disabled: false, locked: false, onRecover() {}, message: null, error: null };
  const html = renderToStaticMarkup(createElement(RecoveryPanel, props));
  for (const text of ["복구 시도 소진", "원문 수집", "1회 사용 / 0회 남음", "필수 원문 부족", "자료 응답 없음",
    summary.reasons[0], summary.archivePath, "자동 복구 실행", "횟수를 초기화하지 않습니다", "예약 등록이나 발행을 실행하지 않습니다"]) {
    assert.ok(html.includes(text), `복구 패널 표시 누락: ${text}`);
  }
  for (const patch of [{ dirty: true }, { busy: true }, { disabled: true }, { locked: true },
    { summary: { ...summary, disabled: true } }, { summary: { ...summary, status: "running" as const, active: true } }]) {
    assert.match(renderToStaticMarkup(createElement(RecoveryPanel, { ...props, ...patch })), /<button[^>]*disabled=""/);
  }
  assert.match(renderToStaticMarkup(createElement(RecoveryPanel, { ...props, summary: undefined })), /실행 기록 없음/);
  assert.match(renderToStaticMarkup(createElement(RecoveryPanel, { ...props, error: "복구 오류" })), /role="alert">복구 오류/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(RecoveryPanel, { ...props,
    summary: { ...summary, archivePath: "/private/secret" } })), /\/private\/secret/);
  for (const [value, label] of [[{ ...summary, status: "ready" as const }, "이전 복구 완료 기록"],
    [{ ...summary, status: "running" as const, active: true }, "복구 실행 중"], [{ ...summary, disabled: true }, "자동 복구 꺼짐"],
    [{ ...summary, exhausted: false }, "복구 보류"]] as const) {
    assert.match(renderToStaticMarkup(createElement(RecoveryPanel, { ...props, summary: value })), new RegExp(label));
  }
  for (const active of [undefined, false]) {
    const inactive = renderToStaticMarkup(createElement(RecoveryPanel, { ...props, summary: { ...summary, status: "running", active } }));
    assert.match(inactive, /현재 실행 아님/);
    assert.doesNotMatch(inactive, /<button[^>]*disabled=""/);
  }
  const topic: TopicRow = {
    id: 1, title: "예금 적용 조건", keyword: "예금", category: "금융", difficulty: 1, status: "review", draft_id: 1,
    scheduled_at: null, schedule_status: null, naver_post_url: null, topic_source: null, topic_intent: null,
    topic_cluster: null, topic_strategy: null, suggestion_score: null, suggestion_reason: null,
    competition_score: null, competition_summary: null,
  };
  const renderCard = (recoverySummary?: RecoverySummary) => renderToStaticMarkup(createElement(TopicCard, {
    topic: { ...topic, recoverySummary }, creating: null, now: 0, isNew: false, selected: false, publishProgress: null,
    onGenerate() {}, onCancel() {}, onRevertScheduled() {},
  }));
  assert.match(renderCard(summary), /필수 원문 부족 · 마지막 조치: 원문 수집/);
  assert.match(renderCard(summary), /추천 근거 미기록/);
  assert.match(renderCard(summary), /1회 사용 \/ 0회 남음/);
  assert.doesNotMatch(renderCard(), /복구 보류|복구 시도 소진|마지막 조치/);
  const historicalReady = renderCard({ ...summary, status: "ready", exhausted: false });
  assert.match(historicalReady, /최근 복구 결과 · 복구 완료/);
  assert.match(historicalReady, /이전 실행 기록입니다\. 현재 준비 여부는 카드의 현재 상태/);
  assert.doesNotMatch(historicalReady, /복구 완료 · 준비됨/, "과거 복구 성공을 현재 원고의 준비 완료로 표시하지 않습니다.");

  // 실제 핸들러를 모의 fetch로 실행해 재조회와 대기 중 편집 보존을 함께 확인한다.
  for (const changed of [false, true]) {
    const captured = { id: 1, title: "이전 제목", body_md: "이전 본문", tags: "", meta_description: "",
      tistory_category: "금융", revision: "before", topic_status: "review", evidence_locked: 0 };
    const latest = { ...captured, title: "복구 제목", body_md: "복구 본문", revision: "after", recoverySummary: summary };
    let current = { ...captured };
    let savedContent = editableDraftKey(captured);
    let images: unknown;
    let busy = false;
    let error: unknown = null;
    const calls: string[] = [];
    const functions = editorFunctions(source, {
      id: "1", draft: captured, savedContent, recovering: false, saving: false, completing: false,
      recheckingEvidence: false, imgGenerating: false, imgRegen: new Set(),
      setRecovering: (value: boolean) => { busy = value; }, setRecoveryMessage() {},
      setRecoveryError: (value: unknown) => { error = value; }, setImageError() {}, setImageQuality() {},
      setImages: (value: unknown) => { images = value; },
      setImageBinding() {}, setPreparation() {}, setPreparationError() {},
      setSavedContent: (value: string) => { savedContent = value; },
      setDraft: (update: (value: typeof current) => typeof current) => { current = update(current); },
      fetch: async (url: string, init?: RequestInit) => {
        calls.push(url);
        if (url.endsWith("/recovery")) {
          assert.deepEqual(JSON.parse(String(init?.body)), { expectedRevision: "before" });
          if (changed) current = { ...current, body_md: "응답 대기 중 편집" };
          return Response.json({ status: "ready", ready: true, reasons: [] });
        }
        if (url.endsWith("/body-images")) return Response.json({ sections: [{ sectionIndex: -1, status: "done", imageUrl: "/new-image" }] });
        return Response.json(latest);
      },
    });
    await functions.runRecovery();
    assert.equal(error, null);
    assert.equal(busy, false);
    assert.deepEqual(calls, ["/api/drafts/1/recovery", "/api/drafts/1", "/api/drafts/1/body-images"]);
    assert.equal(current.body_md, changed ? "응답 대기 중 편집" : latest.body_md);
    assert.equal(current.revision, changed ? captured.revision : latest.revision);
    assert.equal(savedContent, editableDraftKey(latest));
    assert.ok(Array.isArray(images));
  }

  // 메인 테스트 러너가 만든 임시 DB만 사용한다. 실행 상한 0으로 실제 공급자 진입을 차단한다.
  const conn = db();
  assert.equal(path.resolve(conn.name), path.resolve(dataPath("studio.db")));
  const oldLimit = getSetting("recovery_per_run");
  const originalFetch = globalThis.fetch;
  let externalCalls = 0;
  globalThis.fetch = async () => { externalCalls++; throw new Error("복구 UI 테스트 외부 호출 금지"); };
  let topicId: number | undefined;
  let draftId: number | undefined;
  try {
    setSetting("recovery_per_run", "0");
    topicId = Number(conn.prepare(`INSERT INTO topics (title,category,status,created_at) VALUES ('복구 UI 테스트','금융','review',${SQL_NOW})`).run().lastInsertRowid);
    draftId = Number(conn.prepare(`INSERT INTO drafts (topic_id,title,body_md,generation_choices,generated_at,updated_at)
      VALUES (?,'복구 UI 테스트','예금 조건을 확인한다.','{}',${SQL_NOW},${SQL_NOW})`).run(topicId).lastInsertRowid);
    const row = conn.prepare("SELECT * FROM drafts WHERE id=?").get(draftId) as DraftRevisionFields;
    const revision = draftContentRevision(row);
    const request = (body: unknown, id = String(draftId)) => recover(new Request("http://localhost/api/drafts/recovery", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }), { params: Promise.resolve({ id }) });
    for (const invalid of [null, [], {}, { expectedRevision: 1 }, { expectedRevision: "" },
      { expectedRevision: revision, force: {} }, { expectedRevision: revision, budget: { remaining: 99 } },
      { expectedRevision: revision, at: "2030-01-01" }]) assert.equal((await request(invalid)).status, 400);
    for (const id of ["NaN", "0", "-1", "1.5"]) assert.equal((await request({ expectedRevision: revision }, id)).status, 400);
    assert.equal((await recover(new Request("http://localhost/api/drafts/recovery", { method: "POST", body: "{" }),
      { params: Promise.resolve({ id: String(draftId) }) })).status, 400);
    assert.equal((await request({ expectedRevision: revision }, String(draftId + 1))).status, 404);
    assert.equal((await request({ expectedRevision: "stale" })).status, 409);
    const job = getOrCreateJob(jobKey("draft", topicId), "draft").job;
    assert.equal((await request({ expectedRevision: revision })).status, 409);
    job.status = "done"; removeJob(job.key);
    const controller = new AbortController();
    controller.abort();
    const cancelled = await recover(new Request("http://localhost/api/drafts/recovery", {
      method: "POST", body: JSON.stringify({ expectedRevision: revision }), signal: controller.signal,
    }), { params: Promise.resolve({ id: String(draftId) }) });
    assert.equal(cancelled.status, 409);
    assert.equal((await cancelled.json()).status, "deferred");
    const disabled = await request({ expectedRevision: revision });
    assert.equal(disabled.status, 200);
    const result = await disabled.json();
    assert.equal(result.ready, false);
    assert.equal(result.status, "held");
    assert.match(result.reasons.join(" "), /꺼져/);
    for (const status of ["processing", "submitted", "submitted_unverified"]) {
      conn.prepare(`INSERT INTO publish_schedules (draft_id,scheduled_at,slot_kind,status,created_at) VALUES (?,?,'morning',?,${SQL_NOW})`)
        .run(draftId, kstStamp(), status);
      const blocked = await request({ expectedRevision: revision });
      assert.equal(blocked.status, 409);
      assert.equal((await blocked.json()).ready, false);
      conn.prepare("DELETE FROM publish_schedules WHERE draft_id=?").run(draftId);
    }
    assert.deepEqual(conn.prepare("SELECT * FROM drafts WHERE id=?").get(draftId), row);
    assert.equal(conn.prepare("SELECT 1 FROM recovery_sessions WHERE draft_id=?").get(draftId), undefined);
    const get = () => getDraft(new Request("http://localhost/api/drafts"), { params: Promise.resolve({ id: String(draftId) }) });
    assert.equal((await (await get()).json()).recoverySummary, undefined);
    conn.prepare(`INSERT INTO recovery_sessions (input_key,draft_id,topic_id,draft_ids,original_json,attempts_json,cache_json,status,reasons_json,created_at,updated_at)
      VALUES (?,?,?,?,'{}',?,'{}','held',?,${SQL_NOW},${SQL_NOW})`).run(summary.inputKey, draftId, topicId, JSON.stringify([draftId]), JSON.stringify(summary.attempts), JSON.stringify(summary.reasons));
    const sessionBefore = conn.prepare("SELECT * FROM recovery_sessions WHERE input_key=?").get(summary.inputKey);
    assert.deepEqual((await (await get()).json()).recoverySummary.attempts, summary.attempts);
    assert.deepEqual(listTopics().find((item) => item.id === topicId)?.recoverySummary?.attempts, summary.attempts);
    assert.deepEqual(conn.prepare("SELECT * FROM recovery_sessions WHERE input_key=?").get(summary.inputKey), sessionBefore);
    assert.equal(externalCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldLimit === null) conn.prepare("DELETE FROM settings WHERE key='recovery_per_run'").run();
    else setSetting("recovery_per_run", oldLimit);
    if (topicId !== undefined) {
      const key = jobKey("draft", topicId);
      const job = globalThis.__naverJobRegistry__?.get(key);
      if (job) { job.status = "done"; removeJob(key); }
      conn.prepare("DELETE FROM recovery_sessions WHERE topic_id=?").run(topicId);
      if (draftId !== undefined) conn.prepare("DELETE FROM publish_schedules WHERE draft_id=?").run(draftId);
      conn.prepare("DELETE FROM drafts WHERE topic_id=?").run(topicId);
      conn.prepare("DELETE FROM topics WHERE id=?").run(topicId);
    }
  }
}
