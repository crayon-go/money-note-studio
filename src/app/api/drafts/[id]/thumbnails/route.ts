import fs from "node:fs";
import { NextResponse } from "next/server";
import { dataPath } from "@/lib/data-path";
import { db, type BodyImage, type BodyImagesPayload } from "@/lib/db";
import { hasProtectedTopicRegistration } from "@/lib/draft-registration";
import {
  currentDraftImageOperation,
  releaseDraftImageLock,
  tryAcquireDraftImageLock,
} from "@/lib/draft-image-lock";
import { getImageGenerationJob, startImageGeneration } from "@/lib/image-generation";
import { subscribe, type Job, type JobEvent } from "@/lib/job-registry";

export const maxDuration = 660;

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (req.headers.get("accept")?.includes("text/event-stream")) {
    const job = getImageGenerationJob(Number(id));
    if (!job) return new Response(null, { status: 204 });
    return new Response(buildSseStream(req, job), { headers: sseHeaders() });
  }
  const row = db()
    .prepare("SELECT payload, generated_at FROM draft_body_images WHERE draft_id = ?")
    .get(Number(id)) as { payload: string; generated_at: string } | undefined;
  if (!row) return NextResponse.json({ images: null });
  try {
    const parsed = JSON.parse(row.payload) as BodyImagesPayload;
    return NextResponse.json({ images: parsed.images, generatedAt: row.generated_at });
  } catch {
    return NextResponse.json({ images: null });
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = Number(id);
  if (!Number.isSafeInteger(draftId) || draftId < 1) {
    return NextResponse.json({ error: "잘못된 draft ID입니다." }, { status: 400 });
  }
  const result = startImageGeneration(draftId);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return new Response(buildSseStream(req, result.job), { headers: sseHeaders() });
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = Number(id);
  if (!Number.isSafeInteger(draftId) || draftId < 1) {
    return NextResponse.json({ error: "잘못된 draft ID입니다." }, { status: 400 });
  }
  const lease = tryAcquireDraftImageLock(draftId, "이미지 삭제");
  if (!lease) {
    return NextResponse.json(
      { error: `이미지 작업(${currentDraftImageOperation(draftId) ?? "진행 중"})이 실행 중입니다.` },
      { status: 409 }
    );
  }
  try {
    const conn = db();
    const deleted = conn.transaction(() => {
      const topic = conn
        .prepare(
          `SELECT t.id, t.status FROM topics t
           JOIN drafts d ON d.topic_id = t.id WHERE d.id = ?`
        )
        .get(draftId) as { id: number; status: string } | undefined;
      if (topic && (topic.status === "scheduled" || topic.status === "published" ||
        hasProtectedTopicRegistration(conn, topic.id))) return false;
      conn.prepare("DELETE FROM draft_body_images WHERE draft_id = ?").run(draftId);
      return true;
    }).immediate();
    if (!deleted) {
      return NextResponse.json(
        { error: "예약 또는 발행 상태이거나 등록 중·등록 완료·확인 대기 이력이 있는 글은 이미지를 삭제할 수 없습니다." },
        { status: 409 }
      );
    }
    // 커밋 실패 때 파일을 잃지 않도록 SQL 성공 뒤 지운다. 단일 프로세스에서는 await 없이 이어간다.
    try { fs.rmSync(dataPath("thumbnails", String(draftId)), { recursive: true, force: true }); } catch {
      // 파일 정리 실패는 기존 동작처럼 남겨 둔다. DB 기록 삭제를 되돌려 성공 파일로 표시하지 않는다.
    }
    return NextResponse.json({ ok: true });
  } finally {
    releaseDraftImageLock(lease);
  }
}

export async function HEAD(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const job = getImageGenerationJob(Number(id));
  return new Response(null, {
    status: job?.status === "running" ? 200 : 204,
    headers: { "X-Job-Status": job?.status ?? "none" },
  });
}

function sseHeaders() {
  return {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  };
}

function buildSseStream(req: Request, job: Job): ReadableStream {
  const encoder = new TextEncoder();
  const imageSnapshot = () => {
    const pending = new Set((job.meta.pendingSections as number[] | undefined) ?? []);
    return ((job.meta.images as BodyImage[] | undefined) ?? []).map((image) =>
      pending.has(image.sectionIndex) ? { ...image, status: "pending" } : image);
  };
  let detach = () => {};
  let closeStream = () => {};
  return new ReadableStream({
    start(controller) {
      let closed = false;
      closeStream = () => {
        if (!closed) { try { controller.close(); } catch { /* already closed */ } closed = true; }
      };
      const send = (event: string, data: unknown) => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          return true;
        } catch {
          closed = true;
          return false;
        }
      };
      send("init", { slots: job.meta.slots ?? [], images: imageSnapshot(), startedAt: job.startedAt });
      for (const image of imageSnapshot()) send("image", image);
      detach = subscribe(job, (event: JobEvent) => {
        if (event.type === "done" || event.type === "error" || event.type === "cancelled") {
          // 완료 직후 복구를 요청해도 파일 정리 중인 잠금과 경합하지 않게 한다.
          void Promise.resolve(job.meta.completion).then(() => {
            send(event.type, event.data);
            if (!closed) { try { controller.close(); } catch { /* already closed */ } closed = true; }
          }, () => {
            send("error", { message: "이미지 작업의 종료를 확인하지 못했습니다." });
            if (!closed) { try { controller.close(); } catch { /* already closed */ } closed = true; }
          });
          return true;
        }
        return send(event.type, event.type === "init"
          ? { ...(event.data as object), images: imageSnapshot(), startedAt: job.startedAt }
          : event.data);
      }, { replay: false });
      req.signal.addEventListener("abort", () => {
        detach();
        if (!closed) {
          try { controller.close(); } catch { /* already closed */ }
          closed = true;
        }
      }, { once: true });
      if (req.signal.aborted) { detach(); closeStream(); }
    },
    cancel() { detach(); closeStream(); },
  });
}
