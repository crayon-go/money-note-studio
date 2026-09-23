import { NextResponse } from "next/server";
import { db, type BodyImagesPayload } from "@/lib/db";
import { imageSlotsForBody } from "@/lib/markdown";
import { previewSchedules } from "@/lib/scheduler";
import { resolveNaverCategoryNo } from "@/lib/naver-categories";
import { inspectDraftForPublicationAsync } from "@/lib/content-repair";
import { currentNaverOperation } from "@/lib/naver-operation-lock";
import { imageFileIsUsable } from "@/lib/draft-image-integrity";

type CheckStatus = "ok" | "warn" | "down";

interface CheckItem {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

interface DraftCheckRow {
  draft_id: number;
  topic_id: number;
  title: string;
  body_md: string | null;
  category: string;
  body_images_payload: string | null;
  pending: number;
}

export async function GET() {
  const operation = currentNaverOperation();
  if (operation) {
    return NextResponse.json(
      { error: `다른 네이버 작업(${operation.label})이 실행 중입니다.` },
      { status: 409 }
    );
  }
  const conn = db();
  const drafts = conn
    .prepare(
      `SELECT d.id as draft_id, d.topic_id, d.title, d.body_md,
              t.category,
               dbi.payload as body_images_payload,
               CASE WHEN ps.status = 'pending' THEN 1 ELSE 0 END AS pending
       FROM drafts d
       JOIN topics t ON t.id = d.topic_id
        LEFT JOIN draft_body_images dbi ON dbi.draft_id = d.id
        LEFT JOIN publish_schedules ps ON ps.draft_id = d.id
        WHERE NOT EXISTS (
          SELECT 1 FROM publish_schedules registered
          JOIN drafts registered_draft ON registered_draft.id = registered.draft_id
          WHERE registered_draft.topic_id = t.id
            AND registered.status IN ('processing', 'submitted', 'submitted_unverified')
        ) AND (
          ps.status = 'pending' OR (
            t.status = 'review_done'
            AND d.id = (SELECT MAX(latest.id) FROM drafts latest WHERE latest.topic_id = t.id)
            AND NOT EXISTS (
              SELECT 1 FROM publish_schedules queued
              JOIN drafts queued_draft ON queued_draft.id = queued.draft_id
              WHERE queued_draft.topic_id = t.id AND queued.status = 'pending'
            )
          )
        )
       ORDER BY d.id ASC`
    )
    .all() as DraftCheckRow[];
  const pendingCount = drafts.filter((draft) => draft.pending).length;
  const unscheduledCount = drafts.length - pendingCount;
  const checks: CheckItem[] = [];
  // GET은 검사만 한다. 로그인·교정·보류 저장은 실제 실행 경로가 맡는다.
  checks.push({
    id: "naver-session",
    label: "네이버 로그인",
    status: "warn",
    detail: "사전 점검에서는 로그인하지 않습니다. 실제 등록할 글이 있을 때 로그인 상태를 확인합니다.",
  });

  checks.push({
    id: "drafts",
    label: "발행 대상",
    status: drafts.length > 0 ? "ok" : "down",
    detail: unscheduledCount > 0
      ? `검토 완료 ${unscheduledCount}개${pendingCount > 0 ? `, 미처리 예약 ${pendingCount}개` : ""}`
      : pendingCount > 0
        ? `미처리 예약 ${pendingCount}개 재개 가능`
        : "검토 완료 상태 초안이나 미처리 예약이 없습니다.",
  });

  let categoryMapOk = true;
  const items = await Promise.all(drafts.map(async (draft) => {
    let category: { categoryNo: number | null; matched: boolean; reason: string };
    try {
      const resolved = resolveNaverCategoryNo(draft.category);
      category = {
        categoryNo: resolved.categoryNo,
        matched: resolved.matched,
        reason: resolved.reason,
      };
    } catch (err) {
      categoryMapOk = false;
      category = {
        categoryNo: null,
        matched: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    let preparation;
    try { preparation = await inspectDraftForPublicationAsync(draft.draft_id); }
    catch (error) {
      preparation = { status: "held", wasRepaired: false, reasons: [error instanceof Error ? error.message : String(error)] };
    }
    const image = await inspectImages(draft.draft_id, draft.body_md ?? "", draft.body_images_payload);
    return {
      draft_id: draft.draft_id,
      topic_id: draft.topic_id,
      title: draft.title,
      category: draft.category,
      categoryNo: category.categoryNo,
      categoryMatched: category.matched,
      categoryReason: category.reason,
      images: image,
      pending: Boolean(draft.pending),
      preparation: preparation.status,
      reasons: preparation.reasons,
      wasRepaired: preparation.wasRepaired,
    };
  }));

  const reviewIssues = items.flatMap((item) => item.reasons.map((reason) => `초안 #${item.draft_id} ${item.title}: ${reason}`));
  checks.push({
    id: "review-quality",
    label: "검토 완료 조건",
    status: items.some((item) => item.preparation !== "ready") ? "warn" : "ok",
    detail: reviewIssues.length > 0
      ? `정상 글은 계속 등록합니다. 교정 가능한 글만 자동수정하고, 해결되지 않는 글은 보류합니다.\n${reviewIssues.join("\n")}`
      : items.length > 0 ? "모든 대상이 검토 완료 조건을 충족합니다." : "신규 검토 대상 없음",
  });

  // 개별 초안 문제는 다른 글의 실행을 막지 않는다. 실제 등록 경로에서도 매핑을 검사한다.
  const unmatched = items.filter((item) => !item.categoryMatched);
  checks.push({
    id: "category-map",
    label: "카테고리 매핑",
    status: !categoryMapOk || unmatched.length > 0 ? "warn" : "ok",
    detail: !categoryMapOk
      ? "카테고리 매핑 파일을 읽을 수 없습니다. npm run naver:categories 실행 필요"
      : unmatched.length > 0
        ? `매핑 없는 카테고리 ${unmatched.length}개(${[...new Set(unmatched.map((i) => i.category))].join(", ")}) — 네이버에 카테고리 생성 후 npm run naver:categories 실행 필요`
        : "모든 대상 카테고리 매핑 확인됨",
  });

  const missingRepresentative = items.filter((item) => !item.images.representativeReady).length;
  const missingBody = items.reduce((sum, item) => sum + item.images.missingBody, 0);
  const failedImages = items.reduce((sum, item) => sum + item.images.failed, 0);
  checks.push({
    id: "images",
    label: "이미지 준비",
    status: missingRepresentative > 0 || missingBody > 0 || failedImages > 0 ? "warn" : "ok",
    detail: missingRepresentative > 0
      ? `대표 이미지 누락 ${missingRepresentative}개`
      : missingBody > 0 || failedImages > 0
        ? `본문 누락 ${missingBody}개, 실패 ${failedImages}개`
        : "대표/본문 이미지 준비됨",
  });

  const actionable = items.filter((item) => !item.pending && item.categoryMatched &&
    (item.preparation === "ready" || item.preparation === "repairable"));
  const preview = previewSchedules(new Date(), actionable.map((item) => item.draft_id));
  // 보류 기록이 필요한 실행까지 슬롯 부족으로 막지 않는다. 개별 경고가 없는 신규 대상만 차단한다.
  const noSlots = preview.scheduled.length === 0 && actionable.length > 0 && pendingCount === 0 &&
    items.every((item) => item.preparation === "ready" && item.categoryMatched);
  checks.push({
    id: "schedule-slots",
    label: "예약 슬롯",
    status: noSlots ? "down" : preview.scheduled.length > 0 || pendingCount > 0 ? "ok" : "warn",
    detail: preview.scheduled.length > 0
      ? `${preview.scheduled.length}개 예약 가능${preview.remaining > 0 ? `, ${preview.remaining}개 미배정` : ""}`
      : noSlots
        ? "설정된 조회 기간 안에 배정 가능한 슬롯이 없습니다."
        : pendingCount > 0
          ? `기존 예약 ${pendingCount}개 등록 재개`
          : items.length > 0 ? "실행 시 글별 교정·보류 여부를 처리합니다. 예약 배정은 준비 상태를 다시 확인한 뒤 결정합니다." : "발행 대상 없음",
  });

  const canPublish = checks.every((check) => check.status !== "down");
  return NextResponse.json({
    canPublish,
    checks,
    items,
    preview,
    pendingCount,
  });
}

async function inspectImages(draftId: number, bodyMd: string, payload: string | null) {
  const bodySlots = imageSlotsForBody(bodyMd).filter((slot) => slot.sectionIndex >= 0);
  const expectedBody = bodySlots.length;
  let images: BodyImagesPayload["images"] = [];
  if (payload) {
    try {
      const parsed = JSON.parse(payload) as BodyImagesPayload | null;
      images = Array.isArray(parsed?.images) ? parsed.images.filter((image) => image && typeof image === "object") : [];
    } catch {
      // 손상된 정보는 준비된 이미지로 세지 않고 해당 초안의 누락 경고로 보여준다.
      images = [];
    }
  }
  const ready = async (image: BodyImagesPayload["images"][number] | undefined) => {
    if (image?.status !== "done" || typeof image.imageUrl !== "string") return false;
    return imageFileIsUsable(image.imageUrl, draftId);
  };
  const representativeReady = await ready(images.find((img) => img.sectionIndex === -1));
  let doneBody = 0;
  let failed = 0;
  for (const slot of bodySlots) {
    const img = images.find((item) => item.sectionIndex === slot.sectionIndex);
    if (await ready(img)) doneBody++;
    if (img?.status === "failed") failed++;
  }
  return {
    representativeReady,
    expectedBody,
    doneBody,
    missingBody: Math.max(0, expectedBody - doneBody),
    failed,
  };
}
