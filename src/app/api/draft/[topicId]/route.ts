import { NextResponse } from "next/server";
import {
  cancelDraftGeneration,
  getDraftGenerationJob,
  startDraftGeneration,
} from "@/lib/draft-generation";
import { subscribe, type Job } from "@/lib/job-registry";
import {
  completeManualDraftBatchTopic,
  registerManualDraftBatch,
  watchManualDraftBatchJob,
  type ManualDraftBatchRegistration,
} from "@/lib/manual-draft-batch";

export const maxDuration = 300;

interface DraftRouteDependencies {
  startDraft: typeof startDraftGeneration;
  registerBatch: typeof registerManualDraftBatch;
  watchBatchJob: typeof watchManualDraftBatchJob;
  completeBatchTopic: typeof completeManualDraftBatchTopic;
}

const defaultDependencies: DraftRouteDependencies = {
  startDraft: startDraftGeneration,
  registerBatch: registerManualDraftBatch,
  watchBatchJob: watchManualDraftBatchJob,
  completeBatchTopic: completeManualDraftBatchTopic,
};

export async function POST(
  req: Request,
  { params }: { params: Promise<{ topicId: string }> }
) {
  return postDraft(req, { params }, defaultDependencies);
}

export async function postDraft(
  req: Request,
  { params }: { params: Promise<{ topicId: string }> },
  dependencies: DraftRouteDependencies
) {
  const { topicId } = await params;
  const id = Number(topicId);
  if (!Number.isSafeInteger(id) || id < 1) {
    return NextResponse.json({ error: "잘못된 topic ID입니다." }, { status: 400 });
  }
  const batch = await readManualBatch(req, id, dependencies.registerBatch);
  if (batch && !batch.ok) return NextResponse.json({ error: batch.error }, { status: batch.status });

  const result = dependencies.startDraft(id, batch ? { recoveryBudget: batch.recoveryBudget } : undefined);
  if (!result.ok) {
    if (batch) dependencies.completeBatchTopic(batch.batchId, id);
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  if (batch) dependencies.watchBatchJob(batch.batchId, id, result.job);
  const headers = sseHeaders();
  if (batch) headers["X-Manual-Draft-Batch-Id"] = batch.batchId;
  return new Response(buildSseStream(req, result.job), { headers });
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ topicId: string }> }
) {
  const { topicId } = await params;
  const job = getDraftGenerationJob(Number(topicId));
  if (req.headers.get("accept")?.includes("text/event-stream")) {
    if (!job) return new Response(null, { status: 204 });
    return new Response(buildSseStream(req, job), { headers: sseHeaders() });
  }
  if (!job) return NextResponse.json({ running: false });
  return NextResponse.json({
    running: job.status === "running",
    status: job.status,
    startedAt: job.startedAt,
    lastProgress: job.lastProgress ?? null,
    finalEvent: job.finalEvent ?? null,
  });
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ topicId: string }> }
) {
  const { topicId } = await params;
  const cancelled = cancelDraftGeneration(Number(topicId));
  return NextResponse.json({ ok: true, alreadyDone: !cancelled });
}

function sseHeaders() {
  return {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  } as Record<string, string>;
}

async function readManualBatch(
  req: Request,
  topicId: number,
  register: DraftRouteDependencies["registerBatch"]
): Promise<ManualDraftBatchRegistration | null> {
  const headerBatchId = req.headers.get("x-manual-draft-batch-id");
  const text = await req.text();
  if (!headerBatchId && !text) return null;
  let body: { batchId?: unknown; topicIds?: unknown } | null = null;
  try { body = JSON.parse(text) as { batchId?: unknown; topicIds?: unknown }; }
  catch { return { ok: false, status: 400, error: "수동 일괄 생성 요청 형식이 올바르지 않습니다." }; }
  if (!body || typeof body !== "object" || typeof body.batchId !== "string" || headerBatchId !== body.batchId) {
    return { ok: false, status: 400, error: "수동 일괄 생성 ID가 헤더와 본문에서 일치해야 합니다." };
  }
  return register({ batchId: body.batchId, topicIds: body.topicIds, topicId });
}

function buildSseStream(req: Request, job: Job): ReadableStream {
  const encoder = new TextEncoder();
  let detach = () => {};
  let closeStream = () => {};
  return new ReadableStream({
    start(controller) {
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch { /* already closed */ }
      };
      closeStream = close;
      detach = subscribe(job, (event) => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`));
        } catch {
          close();
          return false;
        }
        if (event.type === "done" || event.type === "error" || event.type === "cancelled") close();
        return true;
      });
      req.signal.addEventListener("abort", () => {
        detach();
        close();
      }, { once: true });
      if (req.signal.aborted) { detach(); close(); }
    },
    cancel() { detach(); closeStream(); },
  });
}
