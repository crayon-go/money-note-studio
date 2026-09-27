import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import type { BodyImagesPayload } from "@/lib/db";
import { imageSlotsForBody } from "@/lib/markdown";
import { analyzeImageQuality } from "@/lib/image-quality";
import { recoveryImageSourceKey } from "@/lib/recovery-model";
import { isSummaryCardRecord } from "@/lib/summary-card";

// 본문 이미지 목록 조회.
// 저장된 본문 이미지(draft_body_images) + 현재 body_md의 이미지 슬롯을 합쳐
// "어느 조각에 어떤 이미지가 붙는지"를 검수 UI가 그릴 수 있게 돌려준다.
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = Number(id);
  if (!Number.isSafeInteger(draftId) || draftId <= 0) {
    return NextResponse.json({ error: "invalid draft id" }, { status: 400 });
  }
  const conn = db();

  const draft = conn
    .prepare("SELECT title, body_md FROM drafts WHERE id = ?")
    .get(draftId) as { title: string | null; body_md: string | null } | undefined;
  if (!draft) {
    return NextResponse.json({ error: "draft not found" }, { status: 404 });
  }

  const row = conn
    .prepare("SELECT payload, generated_at FROM draft_body_images WHERE draft_id = ?")
    .get(draftId) as { payload: string; generated_at: string } | undefined;

  let stored: BodyImagesPayload["images"] = [];
  let sourceKey: string | null = null;
  let readError: string | null = null;
  const contentKey = recoveryImageSourceKey(draft.title ?? "", draft.body_md ?? "");
  let preparation: BodyImagesPayload["preparation"] | null = null;
  let preparationReadError: string | null = null;
  function readImages(values: unknown): BodyImagesPayload["images"] {
    if (!Array.isArray(values)) throw new Error("invalid images");
    const indexes = new Set<number>();
    for (const value of values) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid image");
      const image = value as Record<string, unknown>;
      const scene = image.scenePlan as Record<string, unknown> | undefined;
      if (scene !== undefined && (!scene || typeof scene !== "object" || Array.isArray(scene) ||
        ["role", "shotType", "subject", "action", "support", "sceneKey"].some((key) => typeof scene[key] !== "string") ||
        (scene.fallbackReason !== null && typeof scene.fallbackReason !== "string"))) throw new Error("invalid scene plan");
      if (image.summaryCard !== undefined && !isSummaryCardRecord(image.summaryCard)) throw new Error("invalid summary card");
      if (typeof image.sectionIndex !== "number" || !Number.isSafeInteger(image.sectionIndex) || image.sectionIndex < -1 ||
        indexes.has(image.sectionIndex) || typeof image.heading !== "string" ||
        (image.imageUrl !== null && typeof image.imageUrl !== "string") ||
        (image.status !== "done" && image.status !== "failed") ||
        [image.error, image.modelUsed, image.fallbackFrom].some((field) => field !== undefined && typeof field !== "string")) {
        throw new Error("invalid image fields or duplicate sectionIndex");
      }
      indexes.add(image.sectionIndex);
    }
    return values as BodyImagesPayload["images"];
  }
  if (row) {
    try {
      const payload: unknown = JSON.parse(row.payload);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error("invalid payload");
      }
      const record = payload as Record<string, unknown>;
      if (record.sourceKey !== undefined && (typeof record.sourceKey !== "string" || !record.sourceKey.trim())) {
        throw new Error("invalid sourceKey");
      }
      sourceKey = typeof record.sourceKey === "string" ? record.sourceKey : null;
      if (!Array.isArray(record.images) || typeof record.generatedAt !== "string") {
        throw new Error("invalid images payload");
      }
      stored = readImages(record.images);
      if (record.preparation !== undefined) {
        try {
          const candidate = record.preparation as Record<string, unknown> | null;
          if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) ||
            typeof candidate.sourceKey !== "string" || !candidate.sourceKey.trim() || typeof candidate.generatedAt !== "string") {
            throw new Error("invalid preparation");
          }
          // 다른 원고의 후보는 설치된 사진의 대응이나 현재 진행률에 섞지 않는다.
          if (candidate.sourceKey === contentKey) preparation = {
            sourceKey: candidate.sourceKey, generatedAt: candidate.generatedAt, images: readImages(candidate.images),
          };
        } catch { preparationReadError = "준비 중인 이미지 기록을 읽지 못했습니다. 설치된 이미지와 별도로 확인해주세요."; }
      }
    } catch {
      // 손상된 기록을 미생성·구버전 기록으로 숨기지 않고, 전체 이미지 사용을 보류한다.
      stored = [];
      readError = "저장된 이미지 기록의 JSON 또는 필드 형식이 잘못되었거나 이미지 인덱스가 중복되어 전체 저장 이미지를 표시하지 않습니다.";
    }
  }

  // 대표 이미지(-1) + 현재 body_md 기준 이미지 슬롯을 저장된 이미지와 병합.
  // 슬롯 경계는 분량(400자)이 정한다 — 소제목이 없는 골격이라 헤딩으로는 잡을 수 없다.
  const slots = imageSlotsForBody(draft.body_md ?? "").map((slot) => ({
    sectionIndex: slot.sectionIndex,
    heading: slot.sectionIndex === -1 ? "대표 이미지" : slot.label,
  }));
  const sectionsFor = (images: BodyImagesPayload["images"]) => {
    const bySection = new Map(images.map((img) => [img.sectionIndex, img]));
    return slots.map((s) => {
      // sectionIndex만으로 짝을 맞춘다. 예전에는 소제목 문자열이 같아야 유효로 인정했는데,
      // 새 라벨은 그 조각의 첫 문장이라 오타 하나만 고쳐도 정상 이미지가 pending으로 떨어진다.
      // 본문이 실제로 늘거나 줄어 슬롯 개수가 달라진 경우는 analyzeImageQuality가 잡는다.
      const img = bySection.get(s.sectionIndex);
      return {
        sectionIndex: s.sectionIndex,
        heading: s.heading,
        imageUrl: img?.imageUrl ?? null,
        status: img?.status ?? "pending",
        error: img?.error ?? null,
        modelUsed: img?.modelUsed ?? null,
        fallbackFrom: img?.fallbackFrom ?? null,
        ...(img?.scenePlan ? { scenePlan: img.scenePlan } : {}),
        ...(img?.summaryCard ? { summaryCard: img.summaryCard } : {}),
      };
    });
  };

  return NextResponse.json({
    sections: sectionsFor(stored),
    quality: analyzeImageQuality({ expectedSlots: slots, images: stored }),
    generatedAt: row?.generated_at ?? null,
    contentKey,
    sourceKey,
    readError,
    preparation: preparation ? {
      sourceKey: preparation.sourceKey, generatedAt: preparation.generatedAt,
      sections: sectionsFor(preparation.images),
      quality: analyzeImageQuality({ expectedSlots: slots, images: preparation.images }),
    } : null,
    preparationReadError,
  });
}
