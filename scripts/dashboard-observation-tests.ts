import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { workflowOf } from "../src/app/home/topic-utils";
import ts from "typescript";
import type { CreatingState, TopicRow } from "../src/app/home/types";
import { consumeSseResponse, type SseEvent } from "../src/lib/sse-client";
import { emitFinal, emitProgress, subscribe, type Job } from "../src/lib/job-registry";
import { createManualDraftBatchRegistry } from "../src/lib/manual-draft-batch";
import { postDraft } from "../src/app/api/draft/[topicId]/route";

type Notice = { tone: string; title: string; lines?: string[] };
type RequestLog = { url: string; method: string; init?: RequestInit };
type Outcome = "done" | "failed" | "skipped" | "held";
type HomeFunctions = {
  fetchTopics(): Promise<void>;
  fetchClusters(): Promise<void>;
  refreshHome(): Promise<void>;
  deleteTopic(id: number): Promise<void>;
  completeVisibleReviews(): Promise<void>;
  requestGenerateSelectedDrafts(): void;
  generateSelectedDrafts(): Promise<void>;
  revertScheduled(ids: number[]): Promise<void>;
  cancelGeneration(id: number): Promise<void>;
  generateDraft(id: number, opts?: { observeOnly?: boolean; silent?: boolean; manualBatch?: { batchId: string; topicIds: number[] } }): Promise<Outcome>;
  runThumbnailPhase(id: number, draftId: number, abort: AbortController, observeOnly?: boolean): Promise<void>;
  selectedQueuedTargets: TopicRow[];
  selectedQueuedCount: number;
  visibleReviewTargets: TopicRow[];
  mountObservation(): () => void;
  ObservationError: new (message: string) => Error;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// 지연 시간을 추측하지 않고 스트림 소비와 Promise 후속 처리가 끝날 차례를 기다린다.
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function streamResponse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const encoder = new TextEncoder();
  const response = new Response(new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    cancel() { cancelled = true; },
  }), { headers: { "Content-Type": "text/event-stream" } });
  return {
    response,
    send(type: string, data: unknown) {
      const bytes = encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      // 실제 파서에 프레임 경계와 UTF-8 경계가 일치하지 않는 청크도 전달한다.
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
    },
    close() { controller.close(); },
    fail(error: unknown = new Error("transport disconnected")) { controller.error(error); },
    get cancelled() { return cancelled; },
  };
}

function topic(id: number, status: TopicRow["status"] = "queued"): TopicRow {
  return {
    id, title: `관찰 테스트 ${id}`, keyword: "예금", category: "금융", difficulty: 1, status,
    draft_id: null, scheduled_at: null, schedule_status: null, naver_post_url: null,
    topic_source: null, topic_intent: null, topic_cluster: null, topic_strategy: null,
    suggestion_score: null, suggestion_reason: null, competition_score: null, competition_summary: null,
  };
}

// 함수 본문을 복제하지 않는다. 각 렌더의 값은 스냅샷, setter와 ref는 렌더 간 공유한다.
function homeHarness(source: string, batchDraftConcurrency = 2) {
  const ast = ts.createSourceFile("home-client.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = ["nowMs", "ObservationError", "fetchTopics", "fetchClusters", "refreshHome", "deleteTopic",
    "completeVisibleReviews", "requestGenerateSelectedDrafts", "generateSelectedDrafts", "revertScheduled",
    "setCreatingFor", "cancelGeneration", "generateDraft", "runThumbnailPhase", "selectedQueuedTargets", "selectedQueuedCount", "visibleReviewTargets", "mountObservation"];
  const declarations = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name && names.includes(node.name.text)) {
      declarations.set(node.name.text, node.getText(ast));
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && names.includes(node.name.text)) {
      declarations.set(node.name.text, `const ${node.getText(ast)};`);
    } else if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" &&
      node.arguments[0]?.getText(ast).includes("disposedRef.current = false")) {
      declarations.set("mountObservation", `const mountObservation = ${node.arguments[0].getText(ast)};`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.deepEqual([...declarations.keys()].sort(), [...names].sort(), "실제 홈 선언 추출 누락");
  const code = ts.transpileModule(`${names.map((name) => declarations.get(name)).join("\n")}\n;({${names.join(",")}})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const state = {
    topics: [topic(1), topic(2)], filteredTopics: [topic(1), topic(2)],
    clusters: [{ key: "saved" }], topicsError: null as string | null, clustersError: null as string | null,
    clustersLoaded: true, lastReadAt: 1 as number | null, refreshing: false,
    selectedQueuedIds: new Set([1, 2]), selectedScheduledIds: new Set([1, 2]),
    confirmBatch: null as { total: number; concurrency: number; topicIds: number[] } | null,
    confirmDelete: null as unknown, batchProgress: null as unknown,
    completingReviews: false, reverting: false, notice: null as Notice | null,
    creatingMap: new Map<number, CreatingState>(), progressNow: 0,
  };
  const refs = {
    topicRead: { current: 0 }, clusterRead: { current: 0 }, refreshingRef: { current: false },
    deletingRef: { current: new Set<number>() }, completingRef: { current: false }, batchRef: { current: false },
    revertingRef: { current: false }, observedRef: { current: new Set<number>([1]) },
    disposedRef: { current: false }, uncertainRef: { current: new Set<number>() },
    creatingRef: { current: new Map<number, CreatingState>() },
  };
  const calls: RequestLog[] = [];
  let batchSequence = 0;
  const updates: CreatingState[] = [];
  const topicWrites: TopicRow[][] = [];
  const cleared: number[] = [];
  const setters: Record<string, unknown> = {};
  const setter = <K extends keyof typeof state>(key: K) => (update: typeof state[K] | ((previous: typeof state[K]) => typeof state[K])) => {
    state[key] = typeof update === "function" ? (update as (previous: typeof state[K]) => typeof state[K])(state[key]) : update;
    if (key === "creatingMap") updates.push(...state.creatingMap.values());
    if (key === "topics") topicWrites.push(state.topics);
  };
  for (const key of Object.keys(state) as (keyof typeof state)[]) setters[`set${key[0].toUpperCase()}${key.slice(1)}`] = setter(key);
  const h = {
    state, refs, calls, updates, topicWrites, cleared,
    respond: async (call: RequestLog): Promise<Response> => {
      if (call.url === "/api/topics") return Response.json(state.topics);
      if (call.url === "/api/topics/clusters") return Response.json({ clusters: state.clusters });
      throw new Error(`예상하지 않은 요청: ${call.method} ${call.url}`);
    },
    render(): HomeFunctions {
      return runInNewContext(code, {
        Error, DOMException, AbortController, Map, Set, Response, consumeSseResponse, workflowOf,
        crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(++batchSequence).padStart(12, "0")}` },
        ...state, ...refs, ...setters, batchDraftConcurrency,
        window: { setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, removeEventListener() {} },
        refreshFromEvent() { throw new Error("마운트 타이머는 이 하네스에서 실행하지 않는다"); },
        clearNewMark: (id: number) => { cleared.push(id); },
        fetch: async (url: string, init?: RequestInit) => {
          const call = { url, method: init?.method ?? "GET", init };
          calls.push(call);
          return h.respond(call);
        },
      }) as HomeFunctions;
    },
  };
  return h;
}

function assertReadOnly(calls: RequestLog[]) {
  assert.ok(calls.length > 0);
  assert.deepEqual(calls.filter((call) => call.method !== "GET"), [], "catch 이후에도 생성·복구 요청이 없어야 한다");
  assert.ok(calls.every((call) => !call.url.endsWith("/recovery")));
}

async function testActions(source: string) {
  for (const result of ["ok", "rejected", "network"] as const) {
    const h = homeHarness(source);
    const pending = deferred<Response>();
    const read = h.respond;
    h.respond = (call) => call.method === "DELETE" ? pending.promise : read(call);
    const f = h.render();
    const before = h.state.topics;
    const running = f.deleteTopic(1);
    await f.deleteTopic(1);
    assert.equal(h.state.topics, before, "삭제 응답 전에는 카드를 유지한다");
    assert.deepEqual(h.cleared, []);
    assert.equal(h.calls.length, 1, "삭제 ref가 같은 렌더의 중복 요청도 막는다");
    if (result === "network") pending.reject(new Error("delete disconnected"));
    else pending.resolve(Response.json(result === "ok" ? {} : { error: "registered" }, { status: result === "ok" ? 200 : 409 }));
    await running;
    assert.deepEqual(h.state.topics.map((item) => item.id), result === "ok" ? [2] : [1, 2]);
    assert.deepEqual(h.cleared, result === "ok" ? [1] : []);
    assert.equal(h.refs.deletingRef.current.size, 0);
    if (result !== "ok") assert.equal(h.state.notice?.tone, "fail");
    assert.deepEqual(h.calls.map((call) => `${call.method} ${call.url}`), [
      "DELETE /api/topics/1", "GET /api/topics", ...(result === "ok" ? ["GET /api/topics/clusters"] : []),
    ]);
  }

  const batch = homeHarness(source);
  batch.state.filteredTopics = [topic(1), topic(2, "review"), topic(3), topic(4)];
  batch.state.selectedQueuedIds = new Set([1, 2, 3, 99]);
  const first = batch.render();
  assert.deepEqual(first.selectedQueuedTargets.map((item) => item.id), [1, 3]);
  assert.equal(first.selectedQueuedCount, 2);
  first.requestGenerateSelectedDrafts();
  assert.deepEqual(plain(batch.state.confirmBatch), { total: 2, concurrency: 2, topicIds: [1, 3] });
  batch.state.filteredTopics = [topic(1, "drafting"), topic(3), topic(4)];
  batch.state.selectedQueuedIds = new Set([1, 3, 4, 99]);
  assert.deepEqual(plain(batch.state.confirmBatch?.topicIds), [1, 3], "확인 창의 ID는 다음 렌더까지 고정한다");
  const generated: number[] = [];
  const executing = batch.render();
  const stream = streamResponse();
  const read = batch.respond;
  batch.respond = async (call) => {
    if (call.url === "/api/draft/3") { generated.push(3); return stream.response; }
    return read(call);
  };
  const run = executing.generateSelectedDrafts();
  await executing.generateSelectedDrafts();
  await turn();
  assert.deepEqual(generated, [3]);
  assert.equal(batch.refs.batchRef.current, true);
  stream.send("done", { draft_id: 30, imagesReady: true });
  await run;
  assert.equal(batch.refs.batchRef.current, false);
  assert.deepEqual([...batch.state.selectedQueuedIds], [1, 4, 99]);
  assert.deepEqual(batch.calls.filter((call) => call.method === "POST").map((call) => call.url), ["/api/draft/3"]);
  const batchRequest = batch.calls.find((call) => call.method === "POST")!;
  const batchBody = JSON.parse(String(batchRequest.init?.body)) as { batchId: string; topicIds: number[] };
  assert.deepEqual(batchBody.topicIds, [1, 3], "확인한 대상 집합은 실행 중 상태 변화로 바뀌지 않는다");
  assert.equal(new Headers(batchRequest.init?.headers).get("X-Manual-Draft-Batch-Id"), batchBody.batchId);

  const reviews = homeHarness(source);
  reviews.state.filteredTopics = [topic(1, "review"), topic(2, "review"), topic(3, "review"), topic(4)];
  const approval = deferred<Response>();
  const readReviews = reviews.respond;
  reviews.respond = async (call) => {
    if (call.method !== "PATCH") return readReviews(call);
    assert.deepEqual(JSON.parse(String(call.init?.body)), { status: "review_done" });
    if (call.url.endsWith("/1")) return approval.promise;
    if (call.url.endsWith("/2")) throw new Error("review disconnected");
    return Response.json({ reasons: ["근거 부족"] }, { status: 409 });
  };
  const reviewFunctions = reviews.render();
  const completing = reviewFunctions.completeVisibleReviews();
  await reviewFunctions.completeVisibleReviews();
  assert.equal(reviews.calls.filter((call) => call.method === "PATCH").length, 3);
  approval.resolve(Response.json({}));
  await completing;
  assert.equal(reviews.refs.completingRef.current, false);
  assert.equal(reviews.state.completingReviews, false);
  assert.match(reviews.state.notice!.title, /완료 1건, 보류 2건/);
  assert.match(reviews.state.notice!.lines!.join(" "), /review disconnected/);
  assert.match(reviews.state.notice!.lines!.join(" "), /근거 부족/);
  assert.equal(reviews.calls.at(-1)?.url, "/api/topics");

  const revert = homeHarness(source);
  const readRevert = revert.respond;
  revert.respond = async (call) => call.method === "POST" ? Response.json({
    reverted: 2, restored: [
      { id: 1, title: "준비 글", status: "review_done", reasons: [] },
      { id: 2, title: "보류 글", status: "review", reasons: ["이미지 확인 필요"] },
    ], skipped: [{ title: "등록 글", message: "등록 확인 중" }],
  }) : readRevert(call);
  await revert.render().revertScheduled([1, 2, 3]);
  assert.deepEqual(JSON.parse(String(revert.calls[0].init?.body)), { topicIds: [1, 2, 3] });
  assert.match(revert.state.notice!.title, /예약 대기 1건.*검토로 이동 1건.*건너뜀 1건/);
  assert.match(revert.state.notice!.lines!.join(" "), /보류 글: 이미지 확인 필요.*등록 글: 등록 확인 중/);
  assert.equal(revert.state.notice!.tone, "warn");
  assert.equal(revert.refs.revertingRef.current, false);
  assert.equal(revert.state.selectedScheduledIds.size, 0);
}

async function testRefresh(source: string) {
  for (const kind of ["topics", "clusters"] as const) {
    for (const failure of ["http", "network", "shape"] as const) {
      const h = homeHarness(source);
      const before = h.state[kind];
      h.respond = async () => {
        if (failure === "network") throw new Error("read disconnected");
        return Response.json(failure === "shape" ? {} : { error: "unavailable" }, { status: failure === "http" ? 503 : 200 });
      };
      const f = h.render();
      await (kind === "topics" ? f.fetchTopics() : f.fetchClusters());
      assert.equal(h.state[kind], before, "실패한 재조회는 기존 배열을 비우지 않는다");
      assert.match(h.state[kind === "topics" ? "topicsError" : "clustersError"]!, kind === "topics" ? /이전 정보/ : /다시 읽지 못/);
      assert.equal(h.state.lastReadAt, 1);
      assert.equal(h.state.clustersLoaded, true);
      assertReadOnly(h.calls);
    }
    for (const oldFails of [false, true]) {
      const h = homeHarness(source);
      const old = deferred<Response>();
      const latest = kind === "topics" ? [topic(7)] : [{ key: "latest" }];
      h.respond = async () => h.calls.length === 1 ? old.promise : Response.json(kind === "topics" ? latest : { clusters: latest });
      const f = h.render();
      const refresh = kind === "topics" ? f.fetchTopics : f.fetchClusters;
      const stale = refresh();
      await refresh();
      const current = h.state[kind];
      if (oldFails) old.reject(new Error("stale failure"));
      else old.resolve(Response.json(kind === "topics" ? [topic(8)] : { clusters: [{ key: "stale" }] }));
      await stale;
      assert.equal(h.state[kind], current, "역순 도착 결과를 무시한다");
      assert.deepEqual(current, latest);
      assert.equal(h.state[kind === "topics" ? "topicsError" : "clustersError"], null);
      assertReadOnly(h.calls);
    }
    const h = homeHarness(source);
    const old = deferred<Response>();
    h.respond = async () => h.calls.length === 1 ? old.promise : Response.json({}, { status: 503 });
    const f = h.render();
    const refresh = kind === "topics" ? f.fetchTopics : f.fetchClusters;
    const before = h.state[kind];
    const stale = refresh();
    await refresh();
    const staleError = h.state[kind === "topics" ? "topicsError" : "clustersError"];
    assert.ok(staleError);
    old.resolve(Response.json(kind === "topics" ? [topic(8)] : { clusters: [{ key: "stale" }] }));
    await stale;
    assert.equal(h.state[kind], before);
    assert.equal(h.state[kind === "topics" ? "topicsError" : "clustersError"], staleError, "오래된 성공으로 최신 조회 실패를 지우지 않는다");
    h.respond = async () => Response.json(kind === "topics" ? [] : { clusters: [] });
    await refresh();
    assert.deepEqual(h.state[kind], []);
    assert.equal(h.state[kind === "topics" ? "topicsError" : "clustersError"], null);
    assertReadOnly(h.calls);
  }
  const h = homeHarness(source);
  const waiting = deferred<Response>();
  const read = h.respond;
  h.respond = (call) => call.url === "/api/topics" ? waiting.promise : read(call);
  const f = h.render();
  const refreshing = f.refreshHome();
  await f.refreshHome();
  assert.equal(h.state.refreshing, true);
  assert.equal(h.refs.observedRef.current.size, 0);
  assert.deepEqual(h.calls.map((call) => call.url), ["/api/topics", "/api/topics/clusters"]);
  waiting.resolve(Response.json([]));
  await refreshing;
  assert.equal(h.state.refreshing, false);
  assert.equal(h.refs.refreshingRef.current, false);
  assertReadOnly(h.calls);
  assert.ok(h.calls.every((call) => call.init?.cache === "no-store"));

  assert.match(source, /selectedCount=\{selectedQueuedCount\}/);
  assert.match(source, /const refreshFromEvent = useEffectEvent\(\(\) => \{ void refreshHome\(\); \}\)/);
  for (const event of ["focus", "studio:auto-run-status"]) {
    assert.ok(source.includes(`window.addEventListener("${event}", refresh)`));
    assert.ok(source.includes(`window.removeEventListener("${event}", refresh)`));
  }
  const ast = ts.createSourceFile("home.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const effects: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect") effects.push(node.getText(ast));
    ts.forEachChild(node, visit);
  };
  visit(ast);
  const observing = effects.find((effect) => effect.includes("observeOnly"));
  assert.ok(observing);
  assert.match(observing, /generateDraft\(t.id, \{ observeOnly: true, silent: true \}\)/);
  assert.match(observing, /runThumbnailPhase\(t.id, draftId, abort, true\)/);
  assert.doesNotMatch(effects.join("\n"), /method:\s*["']POST|\/recovery|startDraftGeneration|startImageGeneration/);
}

async function testBatchObservationLoss(source: string) {
  for (const scenario of ["unmount", "abort", "eof", "transport", "network", "unmountDone"] as const) {
    const h = homeHarness(source, 1);
    h.state.topics = [topic(1), topic(2), topic(3)].map((item) => ({ ...item, workflow: workflowOf(item) }));
    h.state.filteredTopics = h.state.topics;
    h.state.selectedQueuedIds = new Set([1, 2, 3]);
    const remaining = plain(h.state.topics.slice(1));
    h.refs.uncertainRef.current = new Set([1, 2, 3, 99]);
    h.render().requestGenerateSelectedDrafts();
    assert.deepEqual(plain(h.state.confirmBatch), { total: 3, concurrency: 1, topicIds: [1, 2, 3] });

    // 서버 작업은 관찰용 fetch 신호와 독립적이다. 연결 해제로 서버 수를 줄이지 않는다.
    const server = { started: 0, active: 0, cancelled: 0, abort: new AbortController() };
    const response = deferred<Response>();
    const stream = streamResponse();
    const read = h.respond;
    let detachObservation: (() => void) | undefined;
    h.respond = async (call) => {
      if (call.method === "POST" && /^\/api\/draft\/\d+$/.test(call.url)) {
        server.started++;
        server.active++;
        if (call.url !== "/api/draft/1") throw new Error("불확실한 작업 뒤에 새 생성을 요청했다");
        const signal = call.init!.signal!;
        const disconnect = () => stream.fail(signal.reason);
        signal.addEventListener("abort", disconnect, { once: true });
        detachObservation = () => signal.removeEventListener("abort", disconnect);
        return response.promise;
      }
      if (call.method === "DELETE") { server.cancelled++; throw new Error("관찰 해제 중 서버 취소 금지"); }
      return read(call);
    };
    const f = h.render();
    h.refs.disposedRef.current = true;
    const cleanup = f.mountObservation();
    assert.equal(h.refs.disposedRef.current, false);
    let settled = false;
    const running = f.generateSelectedDrafts().then(() => { settled = true; });
    await turn();
    assert.equal(server.started, 1);
    assert.equal(settled, false);
    assert.deepEqual([...h.refs.uncertainRef.current], [99], "새 배치는 확인한 대상의 불확실성만 초기화한다");
    assert.equal(h.state.topics[0].status, "drafting");
    assert.equal(h.state.topics[0].workflow, undefined, "로컬 작성 시작은 이전 queued 워크플로를 버린다");
    assert.notEqual(workflowOf(h.state.topics[0]).state, "queued");
    const observer = h.refs.creatingRef.current.get(1)!.abort;
    if (scenario === "network") {
      response.reject(new Error("server accepted, response lost"));
    } else {
      response.resolve(stream.response);
      stream.send("progress", { outputTokens: 1, estimatedTotal: 100 });
      await turn();
      assert.equal(h.refs.creatingRef.current.get(1)?.outputTokens, 1);
      assert.equal(settled, false);
      if (scenario === "unmount") cleanup();
      else if (scenario === "abort") observer.abort();
      else if (scenario === "eof") stream.close();
      else if (scenario === "transport") stream.fail();
      else {
        // 서버가 이미 확정한 종료가 도착해도 언마운트한 배치의 다음 작업은 시작하지 않는다.
        stream.send("done", { draft_id: 10, imagesReady: true });
        detachObservation?.();
        cleanup();
        server.active--;
      }
    }
    await running;
    await turn();
    detachObservation?.();
    assert.equal(server.started, 1, scenario);
    assert.equal(server.active, scenario === "unmountDone" ? 0 : 1, "관찰 종료는 서버 작업 종료가 아니다");
    assert.equal(server.cancelled, 0);
    assert.equal(server.abort.signal.aborted, false);
    assert.equal(h.refs.uncertainRef.current.has(1), scenario !== "unmountDone");
    assert.equal(h.refs.batchRef.current, false);
    assert.equal(h.refs.creatingRef.current.size, 0);
    assert.deepEqual(plain(h.state.topics.slice(1)), remaining);
    assert.ok(h.topicWrites.every((items) => items[0]?.status === "drafting" && items.slice(1).every((item) => item.status === "queued")));
    assert.deepEqual([...h.state.selectedQueuedIds], [2, 3]);
    assert.deepEqual(h.calls.filter((call) => call.method !== "GET").map((call) => `${call.method} ${call.url}`), ["POST /api/draft/1"]);
    assert.ok(h.calls.every((call) => call.url === "/api/draft/1" || call.url === "/api/topics"));
    if (scenario === "unmount" || scenario === "unmountDone") {
      assert.equal(h.refs.disposedRef.current, true);
      assert.equal(h.state.notice, null);
    } else {
      assert.match(h.state.notice!.title, /확인 보류 1.*아직 시작하지 않음 2/);
      assert.doesNotMatch(h.state.notice!.title, /취소/);
    }
  }
}

async function testDraftObservation(source: string) {
  for (const scenario of ["done", "ready", "held", "cancelled", "abort", "error", "eof", "transport", "fetch", "absent"] as const) {
    const h = homeHarness(source);
    h.state.topics = [topic(1, "drafting")];
    const stream = streamResponse();
    const read = h.respond;
    h.respond = async (call) => {
      if (call.url !== "/api/draft/1") return read(call);
      assert.equal(call.init?.headers && new Headers(call.init.headers).get("Accept"), "text/event-stream");
      if (scenario === "fetch") throw new Error("request disconnected");
      if (scenario === "abort") call.init!.signal!.addEventListener("abort", () => stream.fail(call.init!.signal!.reason), { once: true });
      return scenario === "absent" ? new Response(null, { status: 204 }) : stream.response;
    };
    const running = h.render().generateDraft(1, { observeOnly: true });
    await turn();
    if (!["fetch", "absent"].includes(scenario)) {
      stream.send("progress", { outputTokens: 12, outputChars: 30, estimatedTotal: 100 });
      if (scenario === "eof") stream.close();
      else if (scenario === "transport") stream.fail();
      else if (scenario === "abort") h.refs.creatingRef.current.get(1)!.abort.abort();
      else if (scenario === "error") stream.send("error", { message: "작성 실패" });
      else if (scenario === "cancelled") stream.send("cancelled", {});
      else stream.send("done", { draft_id: 10, held: scenario === "held", reasons: ["근거 확인"], imagesReady: scenario === "ready" });
    }
    const outcome = await running;
    await turn();
    assert.equal(outcome, scenario === "done" || scenario === "ready" ? "done"
      : scenario === "cancelled" || scenario === "absent" ? "skipped" : scenario === "error" ? "failed" : "held", scenario);
    assert.equal(h.refs.creatingRef.current.size, 0);
    assert.equal(h.refs.uncertainRef.current.has(1), ["abort", "eof", "transport", "fetch"].includes(scenario));
    assert.deepEqual(h.cleared, []);
    assert.ok(h.topicWrites.every((rows) => rows[0]?.status === "drafting"));
    assertReadOnly(h.calls);
    assert.ok(h.calls.every((call) => call.url === "/api/draft/1" || call.url === "/api/topics"));
  }

  for (const scenario of ["accepted", "denied", "alreadyDone", "network", "image", "guard"] as const) {
    const h = homeHarness(source);
    h.state.topics = [topic(1, "drafting")];
    const stream = streamResponse();
    const deletion = deferred<Response>();
    const read = h.respond;
    h.respond = async (call) => {
      if (call.method === "DELETE") return deletion.promise;
      if (call.url === "/api/draft/1") return stream.response;
      return read(call);
    };
    const f = h.render();
    let finished = false;
    const running = f.generateDraft(1, { observeOnly: true }).then((value) => { finished = true; return value; });
    await turn();
    const current = h.refs.creatingRef.current.get(1)!;
    if (scenario === "image") current.phase = "thumbnailing";
    if (scenario === "guard") current.canCancel = false;
    const cancelling = f.cancelGeneration(1);
    await f.cancelGeneration(1);
    if (scenario !== "image" && scenario !== "guard") {
      assert.equal(h.refs.creatingRef.current.get(1)?.cancelRequested, true);
      if (scenario === "network") deletion.reject(new Error("cancel disconnected"));
      else deletion.resolve(Response.json({ alreadyDone: scenario === "alreadyDone", error: "cancel denied" }, { status: scenario === "denied" ? 409 : 200 }));
    }
    await cancelling;
    assert.equal(finished, false, "DELETE만으로 관찰 스트림을 완료하지 않는다");
    assert.equal(current.abort.signal.aborted, false);
    assert.equal(h.refs.creatingRef.current.has(1), true);
    assert.ok(h.topicWrites.every((rows) => rows[0]?.status !== "queued"));
    assert.equal(h.calls.filter((call) => call.method === "DELETE").length, scenario === "image" || scenario === "guard" ? 0 : 1);
    if (scenario === "accepted") assert.equal(h.refs.creatingRef.current.get(1)?.cancelRequested, true);
    if (["denied", "alreadyDone", "network"].includes(scenario)) assert.equal(h.refs.creatingRef.current.get(1)?.cancelRequested, false);
    stream.send(scenario === "accepted" ? "cancelled" : "done", { draft_id: 10, imagesReady: true });
    assert.equal(await running, scenario === "accepted" ? "skipped" : "done");
    assert.ok(h.topicWrites.every((rows) => rows[0]?.status !== "queued"));
    assert.ok(h.calls.every((call) => call.method === "GET" || call.method === "DELETE"));
  }
}

async function testImageObservation(source: string) {
  const slots = [-1, 0, 1].map((sectionIndex) => ({ sectionIndex }));
  const cover = { sectionIndex: -1, status: "done", imageUrl: "/saved-cover" };
  const failed = { sectionIndex: 0, status: "failed", imageUrl: null };
  const h = homeHarness(source);
  const stream = streamResponse();
  h.respond = async () => stream.response;
  const running = h.render().runThumbnailPhase(1, 10, new AbortController(), true);
  stream.send("init", { slots, images: [cover, failed], startedAt: 123 });
  await turn();
  let progress = h.refs.creatingRef.current.get(1)!;
  assert.equal(progress.thumbsTotal, 3);
  assert.equal(progress.thumbsDone, 1, "재사용 성공 슬롯도 초기 완료 수에 포함한다");
  assert.equal(progress.thumbsFailed, 1);
  assert.equal(progress.startedAt, 123);
  stream.send("image", cover);
  stream.send("image", cover);
  stream.send("image", failed);
  await turn();
  progress = h.refs.creatingRef.current.get(1)!;
  assert.equal(progress.thumbsDone, 1);
  assert.equal(progress.thumbsFailed, 1);
  stream.send("image", { sectionIndex: 0, status: "done", imageUrl: "/body-0" });
  stream.send("image", { sectionIndex: 1, status: "done", imageUrl: null });
  await turn();
  assert.equal(h.refs.creatingRef.current.get(1)?.thumbsDone, 2);
  assert.equal(h.refs.creatingRef.current.get(1)?.thumbsFailed, 0);
  stream.send("image", { sectionIndex: 1, status: "done", imageUrl: "/body-1" });
  stream.send("done", {});
  await running;
  assert.equal(h.refs.creatingRef.current.get(1)?.thumbsDone, 3);
  assert.equal(stream.cancelled, true);
  assertReadOnly(h.calls);
  assert.equal(new Headers(h.calls[0].init?.headers).get("Accept"), "text/event-stream");

  for (const scenario of ["eof", "transport", "fetch", "http", "incomplete", "cancelled", "partial", "error", "absent"] as const) {
    const observation = homeHarness(source);
    const stream = streamResponse();
    observation.respond = async () => {
      if (scenario === "fetch") throw new Error("image request disconnected");
      if (scenario === "absent") return new Response(null, { status: 204 });
      if (scenario === "http") return Response.json({ error: "unavailable" }, { status: 503 });
      return stream.response;
    };
    const f = observation.render();
    const result = f.runThumbnailPhase(1, 10, new AbortController(), true).then(() => null, (error: unknown) => error);
    if (!["fetch", "http", "absent"].includes(scenario)) {
      stream.send("init", { slots, images: [cover] });
      if (scenario === "eof") stream.close();
      else if (scenario === "transport") stream.fail();
      else if (scenario === "cancelled") stream.send("cancelled", {});
      else if (scenario === "partial") { stream.send("partial", { message: "일부 실패" }); stream.send("done", { outcome: "partial" }); }
      else if (scenario === "error") stream.send("error", { message: "생성 실패" });
      else stream.send("done", {});
    }
    const error = await result;
    if (scenario === "absent") assert.equal(error, null);
    else if (scenario === "cancelled") assert.equal((error as Error).name, "AbortError");
    else if (scenario === "partial" || scenario === "error") { assert.ok(error instanceof Error); assert.ok(!(error instanceof f.ObservationError)); }
    else assert.ok(error instanceof f.ObservationError, scenario);
    assertReadOnly(observation.calls);
    assert.equal(observation.calls.length, 1);
  }

  // 수동 생성도 관찰 연결 유실을 이미지 실패로 오인해 복구 POST로 바꾸면 안 된다.
  for (const scenario of ["partial", "eof", "transport", "fetch", "cancelled", "abort"] as const) {
    const manual = homeHarness(source);
    const draft = streamResponse();
    const images = streamResponse();
    const read = manual.respond;
    manual.respond = async (call) => {
      if (call.url === "/api/draft/1") return draft.response;
      if (call.url === "/api/drafts/10/thumbnails") {
        if (scenario === "fetch") throw new Error("image request disconnected");
        if (scenario === "abort") call.init!.signal!.addEventListener("abort", () => images.fail(call.init!.signal!.reason), { once: true });
        return images.response;
      }
      if (call.url === "/api/drafts/10") return Response.json({ revision: "saved-revision" });
      if (call.url === "/api/drafts/10/recovery") return Response.json({ ready: true });
      return read(call);
    };
    let settled = false;
    const run = manual.render().generateDraft(1).then((outcome) => { settled = true; return outcome; });
    await turn();
    manual.state.topics = manual.state.topics.map((item) => item.id === 1 ? { ...item, workflow: workflowOf(topic(1, "review")) } : item);
    draft.send("done", { draft_id: 10 });
    await turn();
    assert.equal(manual.state.topics[0].status, "thumbnailing");
    assert.equal(manual.state.topics[0].workflow, undefined, "이미지 단계도 오래된 워크플로 스냅샷을 비운다");
    if (scenario !== "fetch") {
      images.send("init", { slots, images: [cover, failed] });
      images.send("partial", { message: "부분 생성 실패" });
      await turn();
      assert.equal(settled, false);
      assert.ok(!manual.calls.some((call) => call.url.endsWith("/recovery")), "partial만으로는 복구하지 않는다");
      if (scenario === "eof") images.close();
      else if (scenario === "transport") images.fail();
      else if (scenario === "abort") manual.refs.creatingRef.current.get(1)!.abort.abort();
      else images.send(scenario === "cancelled" ? "cancelled" : "done", { outcome: "partial" });
    }
    assert.equal(await run, scenario === "partial" ? "done" : scenario === "cancelled" ? "skipped" : "held");
    assert.equal(manual.refs.uncertainRef.current.has(1), !["partial", "cancelled"].includes(scenario));
    const posts = manual.calls.filter((call) => call.method === "POST");
    assert.deepEqual(posts.map((call) => call.url), ["/api/draft/1", "/api/drafts/10/thumbnails", ...(scenario === "partial" ? ["/api/drafts/10/recovery"] : [])]);
    if (scenario === "partial") {
      assert.deepEqual(JSON.parse(String(posts[2].init?.body)), { expectedRevision: "saved-revision" });
      assert.equal(manual.calls[manual.calls.indexOf(posts[2]) - 1].url, "/api/drafts/10");
      assert.ok(manual.updates.some((state) => state.phase === "recovery" && state.canCancel === false));
    }
  }
}

async function testRecoveryObservationLoss(source: string) {
  for (const failure of ["network", "json", "shape", "held", "ready"] as const) {
    const h = homeHarness(source, 1);
    h.render().requestGenerateSelectedDrafts();
    const read = h.respond;
    h.respond = async (call) => {
      if (call.url.startsWith("/api/draft/")) return new Response(`event: done\ndata: {"draft_id":10}\n\n`);
      if (call.url.endsWith("/thumbnails")) return new Response(`event: error\ndata: {"message":"이미지 실패"}\n\n`);
      if (call.url === "/api/drafts/10") return Response.json({ revision: "fixture" });
      if (call.url.endsWith("/recovery")) {
        assert.equal(call.init?.signal?.aborted, false, "일반 연결 유실도 중단 신호와 무관하게 불확실하다");
        if (failure === "network") throw new Error("복구 요청 수락 뒤 연결 유실");
        if (failure === "json") return new Response("{", { headers: { "Content-Type": "application/json" } });
        return Response.json(failure === "shape" ? {} : { ready: failure === "ready", reasons: ["확인 보류"] });
      }
      return read(call);
    };
    await h.render().generateSelectedDrafts();
    const uncertain = ["network", "json", "shape"].includes(failure);
    assert.equal(h.refs.uncertainRef.current.has(1), uncertain);
    assert.equal(h.calls.filter((call) => call.method === "POST" && call.url.startsWith("/api/draft/")).length, uncertain ? 1 : 2);
    if (uncertain) {
      assert.match(h.state.notice!.title, /확인 보류 1.*아직 시작하지 않음 1/);
      assert.ok(h.calls.slice(h.calls.findIndex((call) => call.url.endsWith("/recovery")) + 1).every((call) => call.method === "GET"));
    }
  }
}

async function testObservationRoutes(homeSource: string) {
  // 라우트 모듈 전체를 컴파일한다. 생성·DB 모듈은 로드하지 않고 레지스트리 조회만 허용한다.
  for (const kind of ["draft", "thumbnails"] as const) {
    const file = kind === "draft" ? "src/app/api/draft/[topicId]/route.ts" : "src/app/api/drafts/[id]/thumbnails/route.ts";
    const source = await readFile(file, "utf8");
    const registry = new Map<number, Job>();
    const forbidden: string[] = [];
    const deny = (name: string) => () => { forbidden.push(name); throw new Error(`관찰 중 호출 금지: ${name}`); };
    const exports: Record<string, unknown> = {};
    const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    runInNewContext(code, {
      exports, Response, Request, ReadableStream, TextEncoder, Error,
      fetch: deny("fetch"),
      require: (name: string) => {
        if (name === "next/server") return { NextResponse: Response };
        if (name === "@/lib/job-registry") return { subscribe };
        if (name === "@/lib/draft-generation") return { getDraftGenerationJob: (id: number) => registry.get(id), startDraftGeneration: deny("startDraftGeneration"), cancelDraftGeneration: deny("cancelDraftGeneration") };
        if (name === "@/lib/manual-draft-batch") return {
          registerManualDraftBatch: deny("registerManualDraftBatch"),
          watchManualDraftBatchJob: deny("watchManualDraftBatchJob"),
          completeManualDraftBatchTopic: deny("completeManualDraftBatchTopic"),
        };
        if (name === "@/lib/image-generation") return { getImageGenerationJob: (id: number) => registry.get(id), startImageGeneration: deny("startImageGeneration") };
        if (name === "@/lib/db") return { db: deny("db") };
        if (name === "@/lib/draft-registration") return { hasProtectedTopicRegistration: deny("registration lookup") };
        if (name === "@/lib/data-path") return { dataPath: deny("dataPath") };
        if (name === "@/lib/draft-image-lock") return { tryAcquireDraftImageLock: deny("image lock"), currentDraftImageOperation: deny("image operation"), releaseDraftImageLock: deny("image release") };
        if (name === "node:fs/promises") return { default: { rm: deny("fs.rm") } };
        if (name === "node:fs") return { default: { rmSync: deny("fs.rmSync") } };
        throw new Error(`검토하지 않은 라우트 의존성: ${name}`);
      },
    });
    const get = exports.GET as (req: Request, context: { params: Promise<{ topicId?: string; id?: string }> }) => Promise<Response>;
    assert.equal(typeof get, "function");
    const request = (signal?: AbortSignal) => get(new Request(`http://localhost/api/${kind === "draft" ? "draft/1" : "drafts/1/thumbnails"}`, {
      headers: { Accept: "text/event-stream" }, signal,
    }), { params: Promise.resolve(kind === "draft" ? { topicId: "1" } : { id: "1" }) });
    const absent = await request();
    assert.equal(absent.status, 204);
    assert.equal(absent.body, null);
    assert.equal(registry.size, 0);
    assert.deepEqual(forbidden, []);

    const makeJob = (): Job => ({
      key: `dashboard-observation:${kind}`, kind, status: "running", startedAt: 123,
      emitter: new EventEmitter(), abort: new AbortController(), meta: {
        slots: [{ sectionIndex: -1 }, { sectionIndex: 0 }],
        images: [{ sectionIndex: -1, status: "done", imageUrl: "/reused" }],
      },
    });
    for (const detach of ["reader", "abort"] as const) {
      const job = makeJob();
      registry.set(1, job);
      const abort = new AbortController();
      const response = await request(abort.signal);
      assert.match(response.headers.get("Content-Type")!, /text\/event-stream/);
      const reader = response.body!.getReader();
      assert.equal(job.emitter.listenerCount("progress"), 1);
      assert.equal(job.emitter.listenerCount("final"), 1);
      if (detach === "reader") await reader.cancel();
      else abort.abort();
      assert.equal(job.emitter.listenerCount("progress"), 0);
      assert.equal(job.emitter.listenerCount("final"), 0);
      assert.equal(job.status, "running");
      assert.equal(job.abort!.signal.aborted, false, "관찰 해제는 서버 작업 취소가 아니다");
      reader.releaseLock();
    }

    if (kind === "draft") {
      const serverJob = makeJob();
      registry.set(1, serverJob);
      const home = homeHarness(homeSource);
      home.state.topics = [topic(1, "drafting")];
      const read = home.respond;
      home.respond = (call) => call.url === "/api/draft/1" ? request(call.init?.signal ?? undefined) : read(call);
      const f = home.render();
      const cleanup = f.mountObservation();
      let settled = false;
      const observing = f.generateDraft(1, { observeOnly: true }).then((outcome) => { settled = true; return outcome; });
      await turn();
      emitProgress(serverJob, "progress", { outputTokens: 3, estimatedTotal: 100 });
      await turn();
      assert.equal(settled, false);
      assert.equal(home.refs.creatingRef.current.get(1)?.outputTokens, 3);
      const observer = home.refs.creatingRef.current.get(1)!.abort;
      cleanup();
      assert.equal(await observing, "held", "관찰 GET의 자체 중단은 서버 cancelled 이벤트가 아니다");
      assert.equal(observer.signal.aborted, true);
      assert.equal(serverJob.abort!.signal.aborted, false);
      assert.equal(serverJob.finalEvent, undefined);
      assert.equal([...registry.values()].filter((job) => job.status === "running").length, 1);
      assert.equal(home.refs.uncertainRef.current.has(1), true);
      assert.equal(serverJob.emitter.listenerCount("progress"), 0);
      assert.equal(serverJob.emitter.listenerCount("final"), 0);
      assertReadOnly(home.calls);
      assert.ok(home.topicWrites.every((items) => items[0]?.status === "drafting"));
    }

    for (const cached of [false, true]) for (const terminal of ["done", "error", "cancelled"] as const) {
      const job = makeJob();
      registry.set(1, job);
      const completion = deferred<void>();
      job.meta.completion = completion.promise;
      emitProgress(job, "progress", { outputTokens: 25, estimatedTotal: 100 });
      if (cached) emitFinal(job, terminal, terminal, { draft_id: 10, outcome: "partial" });
      const response = await request();
      const events: SseEvent[] = [];
      let ended = false;
      const consuming = consumeSseResponse(response, (event) => { events.push(event); }).then(() => { ended = true; });
      await turn();
      if (!cached) emitFinal(job, terminal, terminal, { draft_id: 10, outcome: "partial" });
      await turn();
      if (kind === "thumbnails") {
        const init = events.find((event) => event.type === "init")!.data as { slots: unknown[]; images: unknown[]; startedAt: number };
        assert.equal(init.slots.length, 2);
        assert.deepEqual(init.images, job.meta.images);
        assert.equal(init.startedAt, 123);
        assert.deepEqual(events.filter((event) => event.type === "image").map((event) => event.data), job.meta.images);
        assert.ok(!events.some((event) => event.type === terminal), "정리 Promise 완료 전 final 전달 금지");
        assert.equal(ended, false);
      } else {
        assert.deepEqual(events[0].data, { outputTokens: 25, estimatedTotal: 100 });
      }
      completion.resolve();
      await consuming;
      assert.equal(events.filter((event) => event.type === terminal).length, 1);
      assert.deepEqual(events.at(-1)?.data, { draft_id: 10, outcome: "partial" });
      assert.equal(job.emitter.listenerCount("progress"), 0);
      assert.equal(job.emitter.listenerCount("final"), 0);
    }
    if (kind === "thumbnails") {
      // 저장용 실패 자리는 재시도가 끝나기 전까지 실제 실패 이벤트가 아니다.
      const pendingJob = makeJob();
      registry.set(1, pendingJob);
      pendingJob.meta.slots = [-1, 0, 1].map((sectionIndex) => ({ sectionIndex }));
      const stored = [
        { sectionIndex: -1, status: "done", imageUrl: "/reused" },
        { sectionIndex: 0, status: "failed", imageUrl: null, error: "아직 생성 전" },
        { sectionIndex: 1, status: "failed", imageUrl: null, error: "아직 생성 전" },
      ];
      pendingJob.meta.images = stored;
      pendingJob.meta.pendingSections = [0, 1];
      const home = homeHarness(homeSource);
      home.respond = async (call) => {
        assert.equal(call.url, "/api/drafts/1/thumbnails");
        assert.equal(call.method, "GET");
        return request(call.init?.signal ?? undefined);
      };
      const f = home.render();
      const result = f.runThumbnailPhase(1, 1, new AbortController(), true).then(() => null, (error: unknown) => error);
      await turn();
      const initial = home.refs.creatingRef.current.get(1)!;
      assert.equal(initial.thumbsTotal, 3);
      assert.equal(initial.thumbsDone, 1);
      assert.equal(initial.thumbsFailed, 0);
      assert.deepEqual(plain(initial.thumbSlots), { "-1": "done", "0": "pending", "1": "pending" });
      assert.ok(initial.thumbsDone + (initial.thumbsFailed ?? 0) < initial.thumbsTotal, "재시도 대기를 처리 100%로 표시하지 않는다");
      assert.deepEqual(stored.map((image) => image.status), ["done", "failed", "failed"], "GET은 저장 스냅샷 자체를 수정하지 않는다");

      pendingJob.meta.pendingSections = [1];
      const actualFailure = { ...stored[1], error: "실제 생성 실패" };
      pendingJob.meta.images = [stored[0], actualFailure, stored[2]];
      emitProgress(pendingJob, "image", actualFailure);
      emitProgress(pendingJob, "image", actualFailure);
      await turn();
      assert.equal(home.refs.creatingRef.current.get(1)?.thumbsDone, 1);
      assert.equal(home.refs.creatingRef.current.get(1)?.thumbsFailed, 1);
      emitProgress(pendingJob, "init", { slots: pendingJob.meta.slots });
      await turn();
      const updated = home.refs.creatingRef.current.get(1)!;
      assert.deepEqual(plain(updated.thumbSlots), { "-1": "done", "0": "failed", "1": "pending" });
      assert.equal(updated.thumbsFailed, 1, "진행 중 init도 최신 pending 스냅샷을 반영한다");
      assert.ok(updated.thumbsDone + (updated.thumbsFailed ?? 0) < updated.thumbsTotal);
      emitFinal(pendingJob, "done", "done", { outcome: "partial", message: "일부 생성 실패" });
      const partialError = await result;
      assert.ok(partialError instanceof Error);
      assert.match(partialError.message, /일부 생성 실패/);
      assert.ok(!(partialError instanceof f.ObservationError));
      assertReadOnly(home.calls);
      assert.equal(home.calls.length, 1);
      assert.equal(pendingJob.emitter.listenerCount("progress"), 0);
      assert.equal(pendingJob.emitter.listenerCount("final"), 0);

      const job = makeJob();
      registry.set(1, job);
      const completion = deferred<void>();
      job.meta.completion = completion.promise;
      const response = await request();
      const events: SseEvent[] = [];
      const consuming = consumeSseResponse(response, (event) => { events.push(event); });
      emitFinal(job, "done", "done", {});
      completion.reject(new Error("cleanup failed"));
      await consuming;
      assert.equal(events.at(-1)?.type, "error");
      assert.ok(!events.some((event) => event.type === "done"));
      assert.equal(job.emitter.listenerCount("progress"), 0);
      assert.equal(job.emitter.listenerCount("final"), 0);
    }
    assert.deepEqual(forbidden, [], "catch로 숨겨진 DB·생성 호출까지 확인한다");
    registry.clear();
  }
  const producer = await readFile("src/lib/image-generation.ts", "utf8");
  assert.match(producer, /const pending = sections\.filter\(\(section\) => images\.find\(\(image\) => image\.sectionIndex === section\.sectionIndex\)\?\.status !== "done"\)/);
  assert.match(producer, /job\.meta\.pendingSections = pending\.map\(\(section\) => section\.sectionIndex\);\s*emitProgress\(job, "init", \{ slots: sections \}\)/);
  assert.match(producer, /checkpoint\(true\);\s*job\.meta\.pendingSections = \(job\.meta\.pendingSections as number\[\]\)\.filter\(\(index\) => index !== image\.sectionIndex\);\s*emitProgress\(job, "image", image\)/);
}

async function testManualDraftBatchRoute() {
  const registry = createManualDraftBatchRegistry({
    recoveryLimit: () => 1,
    scheduleExpiry: () => {},
  });
  const jobs = new Map<number, Job>();
  const budgets: { remaining: number; used: Set<string> }[] = [];
  const dependencies = {
    registerBatch: registry.register,
    watchBatchJob: registry.watch,
    completeBatchTopic: registry.complete,
    startDraft: (topicId: number, options?: { recoveryBudget?: { remaining: number; used: Set<string> } }) => {
      const budget = options?.recoveryBudget;
      assert.ok(budget, "배치 POST는 공유 복구 예산을 전달해야 한다");
      budgets.push(budget);
      const recoveryKey = `topic:${topicId}`;
      if (budget.remaining > 0) {
        budget.remaining--;
        budget.used.add(recoveryKey);
      }
      const existing = jobs.get(topicId);
      if (existing) return { ok: true as const, job: existing, created: false };
      const job: Job = {
        key: `manual-batch:${topicId}`, kind: "draft", status: "running", startedAt: Date.now(),
        emitter: new EventEmitter(), meta: {},
      };
      jobs.set(topicId, job);
      return { ok: true as const, job, created: true };
    },
  };
  const batchId = "00000000-0000-4000-8000-000000000001";
  const topicIds = [1, 2, 3];
  const request = (topicId: number, body: unknown = { batchId, topicIds }, header = batchId) => postDraft(
    new Request(`http://localhost/api/draft/${topicId}`, {
      method: "POST",
      headers: { Accept: "text/event-stream", "Content-Type": "application/json", ...(header ? { "X-Manual-Draft-Batch-Id": header } : {}) },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ topicId: String(topicId) }) },
    dependencies
  );

  const responses = await Promise.all(topicIds.map((id) => request(id)));
  assert.ok(responses.every((response) => response.status === 200));
  assert.ok(responses.every((response) => response.headers.get("X-Manual-Draft-Batch-Id") === batchId));
  assert.ok(budgets.every((budget) => budget === budgets[0]), "서로 다른 POST가 같은 예산 객체를 써야 한다");
  assert.equal(budgets[0].remaining, 0);
  assert.equal(budgets[0].used.size, 1, "복구 상한 1회는 세 라우트에 합산 적용한다");
  assert.equal(registry.size(), 1);

  for (const id of topicIds.slice(0, 2)) emitFinal(jobs.get(id)!, "done", "done", { draft_id: id });
  assert.equal(registry.size(), 1, "일부 작업 종료만으로 배치를 해제하지 않는다");
  emitFinal(jobs.get(3)!, "done", "done", { draft_id: 3 });
  assert.equal(registry.size(), 0);
  await Promise.all(responses.map((response) => response.body?.cancel()));

  const malformed = await request(1, { batchId, topicIds: [2, 1] });
  assert.equal(malformed.status, 400);
  const missingHeader = await request(1, { batchId, topicIds }, "");
  assert.equal(missingHeader.status, 400);
  jobs.clear();
  const registered = await request(1);
  assert.equal(registered.status, 200);
  const mismatch = await request(2, { batchId, topicIds: [1, 2] });
  assert.equal(mismatch.status, 409);
  emitFinal(jobs.get(1)!, "done", "done", {});
  await registered.body?.cancel();

  const reconnectRegistry = createManualDraftBatchRegistry({ recoveryLimit: () => 1, scheduleExpiry: () => {} });
  const registeredBatch = reconnectRegistry.register({ batchId, topicIds: [1], topicId: 1 });
  assert.equal(registeredBatch.ok, true);
  const reconnectJob: Job = { key: "reconnect", kind: "draft", status: "running", startedAt: 1, emitter: new EventEmitter(), meta: {} };
  reconnectRegistry.watch(batchId, 1, reconnectJob);
  reconnectRegistry.watch(batchId, 1, reconnectJob);
  assert.equal(reconnectJob.emitter.listenerCount("final"), 1, "중복 POST 재연결은 완료 감시자를 중복 등록하지 않는다");
  emitFinal(reconnectJob, "done", "done", {});
  assert.equal(reconnectRegistry.size(), 0);

  let now = 10;
  const bounded = createManualDraftBatchRegistry({
    recoveryLimit: () => 1,
    now: () => now,
    ttlMs: 10,
    maxEntries: 1,
    scheduleExpiry: () => {},
  });
  assert.equal(bounded.register({ batchId, topicIds: [1], topicId: 1 }).ok, true);
  const full = bounded.register({ batchId: "00000000-0000-4000-8000-000000000002", topicIds: [2], topicId: 2 });
  assert.deepEqual(full, { ok: false, status: 503, error: "진행 중인 수동 일괄 생성이 많습니다. 잠시 후 다시 시도해주세요." });
  now = 20;
  assert.equal(bounded.size(), 0, "연결이 사라진 미완료 배치는 TTL 뒤 제거한다");
}

export async function runDashboardObservationTests(): Promise<void> {
  const source = await readFile("src/app/home-client.tsx", "utf8");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        await testActions(source);
        await testRefresh(source);
        await testBatchObservationLoss(source);
        await testDraftObservation(source);
        await testImageObservation(source);
        await testRecoveryObservationLoss(source);
        await testObservationRoutes(source);
        await testManualDraftBatchRoute();
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("대시보드 관찰 테스트의 종료 응답 대기 초과")), 30_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
