import { NextResponse } from "next/server";
import fs from "node:fs";
import { db } from "@/lib/db";
import type { BodyImagesPayload } from "@/lib/db";
import { hasProtectedTopicRegistration } from "@/lib/draft-registration";
import { generateOneImage } from "@/lib/thumbnails";
import { loadSceneRoleResolver } from "@/lib/image-scene-roles";
import { summarizeMarkdownForImage, targetSections } from "@/lib/image-generation";
import { recoveryImageSourceKey } from "@/lib/recovery-model";
import { recoveryImagePath } from "@/lib/recovery-store";
import { logOperation } from "@/lib/operation-log";
import { SQL_NOW } from "@/lib/kst";
import {
  currentDraftImageOperation,
  releaseDraftImageLock,
  tryAcquireDraftImageLock,
} from "@/lib/draft-image-lock";

function parseCachedPayload(raw: string): BodyImagesPayload {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid payload");
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.images) || typeof record.generatedAt !== "string" ||
    (record.sourceKey !== undefined && typeof record.sourceKey !== "string")) throw new Error("invalid payload fields");
  const indexes = new Set<number>();
  for (const value of record.images) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid image");
    const image = value as Record<string, unknown>;
    if (typeof image.sectionIndex !== "number" || !Number.isSafeInteger(image.sectionIndex) ||
      image.sectionIndex < -1 || indexes.has(image.sectionIndex) || typeof image.heading !== "string" ||
      (image.imageUrl !== null && typeof image.imageUrl !== "string") ||
      (image.status !== "done" && image.status !== "failed") ||
      [image.error, image.modelUsed, image.fallbackFrom].some((field) => field !== undefined && typeof field !== "string")) {
      throw new Error("invalid image fields or duplicate sectionIndex");
    }
    indexes.add(image.sectionIndex);
  }
  if (record.preparation !== undefined) {
    const preparation = record.preparation as Record<string, unknown>;
    if (!preparation || typeof preparation !== "object" || Array.isArray(preparation) || "preparation" in preparation ||
      typeof preparation.sourceKey !== "string" || !preparation.sourceKey.trim()) throw new Error("invalid preparation");
    parseCachedPayload(JSON.stringify(preparation));
  }
  return record as unknown as BodyImagesPayload;
}

// 참조 확인부터 삭제까지 await 없이 실행한다. 읽기 실패·안전하지 않은 경로는 보존한다.
function removeUnreferencedImage(draftId: number, url: string | null | undefined, retained: BodyImagesPayload["images"]) {
  if (!url || retained.some((image) => image.imageUrl === url)) return;
  try {
    const current = db().prepare("SELECT payload FROM draft_body_images WHERE draft_id = ?")
      .get(draftId) as { payload: string } | undefined;
    if (current) {
      const payload = parseCachedPayload(current.payload);
      if ([...payload.images, ...(payload.preparation?.images ?? [])].some((image) => image.imageUrl === url)) return;
    }
    fs.rmSync(recoveryImagePath(url, draftId), { force: true });
  } catch {
    // 참조·파일 경로를 확인할 수 없으면 다른 편집의 파일을 지우는 것보다 남기는 편이 안전하다.
  }
}

// gpt-image-1.5: 보통 30~60초.
export const maxDuration = 300;

// 이미지 1개 재생성. ?section=-1 이면 대표 이미지, 그 외는 본문 슬롯.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = Number(id);
  const sectionParam = new URL(req.url).searchParams.get("section");
  const sectionIndex = Number(sectionParam);

  if (!Number.isSafeInteger(draftId) || draftId <= 0) {
    return NextResponse.json({ error: "invalid draft id" }, { status: 400 });
  }
  if (sectionParam === null || !sectionParam.trim() || !Number.isSafeInteger(sectionIndex) || sectionIndex < -1) {
    return NextResponse.json(
      { error: "section 쿼리 파라미터(-1 이상 정수) 필요" },
      { status: 400 }
    );
  }

  const conn = db();
  const loadDraft = () => conn
    .prepare(
      `SELECT d.title, d.body_md, t.id as topic_id, t.category as topic_category, t.status as topic_status
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(draftId) as
    | { title: string; body_md: string; topic_id: number; topic_category: string; topic_status: string }
    | undefined;
  const draft = loadDraft();
  if (!draft) {
    return NextResponse.json({ error: "draft not found" }, { status: 404 });
  }
  if (draft.topic_status === "scheduled" || draft.topic_status === "published" ||
    hasProtectedTopicRegistration(conn, draft.topic_id)) {
    return NextResponse.json(
      { error: "예약 또는 발행 상태이거나 등록 중·등록 완료·확인 대기 이력이 있는 글은 이미지를 변경할 수 없습니다." },
      { status: 409 }
    );
  }

  // 요청 슬롯만으로 계획을 다시 만들지 않는다. 전체 생성·복구와 동일한 계획에서 고른다.
  const section = targetSections(draft.body_md, loadSceneRoleResolver(conn, draft.topic_id, draft.body_md ?? ""))
    .find((slot) => slot.sectionIndex === sectionIndex);
  if (!section) {
    return NextResponse.json(
      { error: `sectionIndex=${sectionIndex}에 해당하는 본문 조각이 없습니다.` },
      { status: 400 }
    );
  }
  const { heading, sectionSummary, sceneRole, summaryCard } = section;
  const loadCache = () => (conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id = ?")
    .get(draftId) as { payload: string } | undefined)?.payload;
  const originalRaw = loadCache();
  const sourceKey = recoveryImageSourceKey(draft.title, draft.body_md);
  let cached: BodyImagesPayload;
  try {
    cached = originalRaw === undefined ? { images: [], sourceKey, generatedAt: "" } : parseCachedPayload(originalRaw);
  } catch {
    return NextResponse.json(
      { error: "저장된 이미지 기록의 형식이 잘못되어 개별 교체할 수 없습니다. 기존 자동 복구 실행으로 전체 이미지 묶음을 확인해 주세요." },
      { status: 409 }
    );
  }
  if (cached.sourceKey !== undefined && cached.sourceKey !== sourceKey) {
    return NextResponse.json(
      { error: "저장된 이미지의 원본 키가 현재 원고와 다릅니다. 한 장 교체로 전체 묶음을 인증할 수 없으므로 기존 자동 복구 실행으로 전체 이미지를 복구해 주세요." },
      { status: 409 }
    );
  }

  const lease = tryAcquireDraftImageLock(draftId, `이미지 재생성(${sectionIndex})`);
  if (!lease) {
    return NextResponse.json(
      { error: `이미지 작업(${currentDraftImageOperation(draftId) ?? "진행 중"})이 실행 중입니다.` },
      { status: 409 }
    );
  }

  let candidateUrl: string | undefined;
  let committed = false;
  const originalImages = cached.images;
  try {
    const result = await generateOneImage(
      {
        draftId,
        title: draft.title,
        category: draft.topic_category,
        bodySummary: summarizeMarkdownForImage(draft.body_md ?? "", 600),
        bodyMd: draft.body_md,
      },
      sectionIndex,
      heading,
      sectionSummary,
      sceneRole,
      { summaryCard }
    );
    candidateUrl = result.imageUrl;
    if (result.status !== "done" || !result.imageUrl) {
      logOperation({
        kind: "images", status: "failed", message: `이미지 재생성 실패: ${draft.title}`,
        draftId, detail: { sectionIndex, heading, error: result.error },
      });
      return NextResponse.json(
        { error: result.error ?? "이미지 재생성에 실패했습니다." },
        { status: 502 }
      );
    }

    const updated = { ...result, sectionIndex, heading, imageUrl: result.imageUrl };
    const previousUrl = originalImages.find((image) => image.sectionIndex === sectionIndex)?.imageUrl;
    // 구버전의 미기록 키는 그대로 둔다. 한 장만 새로 만들었다고 나머지를 인증하지 않는다.
    const payload: BodyImagesPayload = {
      ...cached,
      images: [...originalImages.filter((image) => image.sectionIndex !== sectionIndex), updated]
        .sort((a, b) => a.sectionIndex - b.sectionIndex),
      generatedAt: new Date().toISOString(),
    };
    // 준비 중인 같은 원고의 묶음도 명시적인 개별 교체를 이어받는다. 다른 성공 슬롯은 버리지 않는다.
    if (cached.preparation?.sourceKey === sourceKey) {
      payload.preparation = { ...cached.preparation, generatedAt: payload.generatedAt,
        images: [...cached.preparation.images.filter((image) => image.sectionIndex !== sectionIndex), updated]
          .sort((a, b) => a.sectionIndex - b.sectionIndex) };
    } else {
      delete payload.preparation;
    }
    committed = conn.transaction(() => {
      const current = loadDraft();
      if (!current || current.title !== draft.title || current.body_md !== draft.body_md ||
        current.topic_id !== draft.topic_id || current.topic_status !== draft.topic_status ||
        hasProtectedTopicRegistration(conn, current.topic_id) ||
        loadCache() !== originalRaw) return false;
      conn.prepare(
        `INSERT INTO draft_body_images (draft_id, payload, generated_at)
         VALUES (?, ?, ${SQL_NOW})
         ON CONFLICT(draft_id) DO UPDATE SET payload = excluded.payload, generated_at = ${SQL_NOW}`
      ).run(draftId, JSON.stringify(payload));
      conn.prepare("UPDATE topics SET status = 'review' WHERE id = ? AND status = 'review_done'")
        .run(draft.topic_id);
      return true;
    }).immediate();
    if (!committed) {
      return NextResponse.json(
        { error: "이미지 생성 중 원고, 상태 또는 이미지가 변경되어 결과를 저장하지 않았습니다." },
        { status: 409 }
      );
    }
    removeUnreferencedImage(draftId, previousUrl, payload.images);
    logOperation({
      kind: "images",
      status: "success",
      message: `이미지 재생성 완료: ${draft.title}`,
      draftId,
      detail: {
        sectionIndex,
        heading,
        error: result.error,
        modelUsed: result.modelUsed,
        fallbackFrom: result.fallbackFrom,
      },
    });

    return NextResponse.json(updated);
  } catch {
    return NextResponse.json({ error: "이미지 재생성 결과를 저장하지 못했습니다." }, { status: 500 });
  } finally {
    if (!committed) removeUnreferencedImage(draftId, candidateUrl, originalImages);
    releaseDraftImageLock(lease);
  }
}
