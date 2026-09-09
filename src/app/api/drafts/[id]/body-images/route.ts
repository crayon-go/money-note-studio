import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import type { BodyImagesPayload } from "@/lib/db";
import { imageSlotsForBody } from "@/lib/markdown";
import { analyzeImageQuality } from "@/lib/image-quality";

// 본문 이미지 목록 조회.
// 저장된 본문 이미지(draft_body_images) + 현재 body_md의 이미지 슬롯을 합쳐
// "어느 조각에 어떤 이미지가 붙는지"를 검수 UI가 그릴 수 있게 돌려준다.
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = Number(id);
  const conn = db();

  const draft = conn
    .prepare("SELECT body_md FROM drafts WHERE id = ?")
    .get(draftId) as { body_md: string | null } | undefined;
  if (!draft) {
    return NextResponse.json({ error: "draft not found" }, { status: 404 });
  }

  const row = conn
    .prepare("SELECT payload, generated_at FROM draft_body_images WHERE draft_id = ?")
    .get(draftId) as { payload: string; generated_at: string } | undefined;

  let stored: BodyImagesPayload["images"] = [];
  if (row) {
    try {
      stored = (JSON.parse(row.payload) as BodyImagesPayload).images ?? [];
    } catch {
      stored = [];
    }
  }
  const bySection = new Map(stored.map((img) => [img.sectionIndex, img]));

  // 대표 이미지(-1) + 현재 body_md 기준 이미지 슬롯을 저장된 이미지와 병합.
  // 슬롯 경계는 분량(400자)이 정한다 — 소제목이 없는 골격이라 헤딩으로는 잡을 수 없다.
  const slots = imageSlotsForBody(draft.body_md ?? "").map((slot) => ({
    sectionIndex: slot.sectionIndex,
    heading: slot.sectionIndex === -1 ? "대표 이미지" : slot.label,
  }));
  const sections = slots.map((s) => {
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
    };
  });

  return NextResponse.json({
    sections,
    quality: analyzeImageQuality({ expectedSlots: slots, images: stored }),
    generatedAt: row?.generated_at ?? null,
  });
}
