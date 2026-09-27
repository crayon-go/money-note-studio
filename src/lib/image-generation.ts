import fs from "node:fs/promises";
import path from "node:path";
import { imageFileIsUsable } from "./draft-image-integrity";
import { dataPath } from "./data-path";
import { db, type BodyImage, type BodyImagesPayload } from "./db";
import { hasProtectedTopicRegistration } from "./draft-registration";
import {
  currentDraftImageOperation,
  releaseDraftImageLock,
  tryAcquireDraftImageLock,
} from "./draft-image-lock";
import { classifyImageJobResult } from "./image-job-result";
import {
  emitFinal,
  emitProgress,
  getJob,
  getOrCreateJob,
  jobKey,
  removeJob,
  type Job,
} from "./job-registry";
import { loadSceneRoleResolver, type SceneRoleResolver } from "./image-scene-roles";
import { planBodyScenes } from "./body-shot-plan";
import { splitBodyForImages } from "./markdown";
import { logOperation } from "./operation-log";
import { generateImagesStreaming, type ImageContext, type ImageSection } from "./thumbnails";
import { SQL_NOW } from "./kst";
import { isSummaryCardRecord } from "./summary-card";
import { recoveryImageSourceKey } from "./recovery-model";

interface DraftRow {
  title: string;
  body_md: string;
  topic_id: number;
  topic_category: string;
  topic_status: string;
}

interface ExistingImagesPayload {
  raw: string;
  parsed: BodyImagesPayload | null;
}

export type StartImageGenerationResult =
  | { ok: true; job: Job; created: boolean }
  | { ok: false; status: 404 | 409; error: string };

export function startImageGeneration(
  draftId: number,
  deps: { generate?: typeof generateImagesStreaming } = {}
): StartImageGenerationResult {
  const draft = loadDraft(draftId);
  if (draft && (draft.topic_status === "scheduled" || draft.topic_status === "published" ||
    hasProtectedTopicRegistration(db(), draft.topic_id))) {
    return { ok: false, status: 409, error: "예약 또는 발행 상태이거나 등록 중·등록 완료·확인 대기 이력이 있는 글은 이미지를 변경할 수 없습니다." };
  }
  const existing = getImageGenerationJob(draftId);
  if (existing?.status === "running") return { ok: true, job: existing, created: false };
  if (!draft) return { ok: false, status: 404, error: "draft not found" };

  const lease = tryAcquireDraftImageLock(draftId, "전체 이미지 생성");
  if (!lease) {
    return {
      ok: false,
      status: 409,
      error: `이미지 작업(${currentDraftImageOperation(draftId) ?? "진행 중"})이 실행 중입니다.`,
    };
  }

  const key = jobKey("thumbnails", draftId);
  let job: Job;
  let existingPayload: ExistingImagesPayload | undefined;
  try {
    existingPayload = loadExistingPayload(draftId);
    removeJob(key);
    job = getOrCreateJob(key, "thumbnails").job;
  } catch (error) {
    releaseDraftImageLock(lease);
    throw error;
  }
  const completion = (async () => {
    logOperation({
      kind: "images",
      status: "started",
      message: `이미지 생성 시작: ${draft.title}`,
      draftId,
      detail: { sections: targetSections(draft.body_md).length },
    });
    await runImageJob(job, draftId, draft, existingPayload, deps.generate ?? generateImagesStreaming);
  })().catch((error) => {
    if (job.status === "running") {
      const message = error instanceof Error ? error.message : String(error);
      try {
        logOperation({
          kind: "images",
          status: "failed",
          message: `이미지 생성 실패: ${draft.title}`,
          draftId,
          detail: { error: message },
        });
      } catch {
        // 로깅 실패가 job 종료 이벤트를 막지 않게 한다.
      }
      emitFinal(job, "error", "error", { message });
    }
  }).finally(() => releaseDraftImageLock(lease));
  job.meta.completion = completion;

  return { ok: true, job, created: true };
}

export function getImageGenerationJob(draftId: number): Job | undefined {
  return getJob(jobKey("thumbnails", draftId));
}

function loadDraft(draftId: number): DraftRow | undefined {
  return db()
    .prepare(
      `SELECT d.title, d.body_md, t.id as topic_id, t.category as topic_category, t.status as topic_status
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(draftId) as DraftRow | undefined;
}

function loadExistingPayload(draftId: number): ExistingImagesPayload | undefined {
  const row = db()
    .prepare("SELECT payload FROM draft_body_images WHERE draft_id = ?")
    .get(draftId) as { payload: string } | undefined;
  if (!row) return undefined;

  try {
    const parsed = JSON.parse(row.payload) as BodyImagesPayload;
    return { raw: row.payload, parsed: Array.isArray(parsed.images) ? parsed : null };
  } catch {
    return { raw: row.payload, parsed: null };
  }
}

// 재생성 라우트도 같은 요약을 써야 한다 — 전체 생성과 재생성이 다른 프롬프트를 만들면
// 한 장만 다시 뽑았을 때 그 사진만 결이 어긋난다.
export function summarizeMarkdownForImage(md: string, maxLength = 360): string {
  return md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/:::quote|:::tip|:::warn|:::info|:::/g, " ")
    .replace(/^#+\s+/gm, " ")
    .replace(/[>*_`\[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

// 기본 계획은 현재 본문 전체에서 만든다. 명시적으로 주입한 해석기는 그대로 사용한다.
// 진행률 표시(`emitProgress(job, "init", { slots })`)도 이 배열을 쓰므로
// 슬롯 개수·순서는 그대로 유지한다.
export function targetSections(
  bodyMd: string,
  resolveSceneRole?: SceneRoleResolver
): ImageSection[] {
  const planned = resolveSceneRole ? undefined : planBodyScenes(bodyMd ?? "");
  const segments = splitBodyForImages(bodyMd ?? "").filter(
    (segment) => !segment.isClosing && segment.sectionIndex >= 0
  );
  return [
    { sectionIndex: -1, heading: "" },
    ...segments.map((segment, index) => ({
      sectionIndex: segment.sectionIndex,
      // 예전에는 소제목 문자열이 들어갔다. 소제목이 없어진 뒤로는 그 조각의 첫 문장을 쓴다 —
      // 이미지 프롬프트가 "이 부분이 무슨 이야기인지"를 알아야 장면이 본문과 붙는다.
      heading: segment.label,
      sectionSummary: summarizeMarkdownForImage(segment.md, 320),
      sceneRole: resolveSceneRole ? resolveSceneRole(segment.sectionIndex, segment.label) : planned?.get(segment.sectionIndex),
      // 대표 이미지 다음, 본문 첫 사진 자리가 요약 카드다. 전체 생성·개별 재생성·복구가 이 표시를 같이 읽는다.
      ...(index === 0 ? { summaryCard: true } : {}),
    })),
  ];
}

async function runImageJob(
  job: Job,
  draftId: number,
  draft: DraftRow,
  existingPayload: ExistingImagesPayload | undefined,
  generate: typeof generateImagesStreaming
): Promise<void> {
  const conn = db();
  const context: ImageContext = {
    draftId,
    title: draft.title,
    category: draft.topic_category,
    bodySummary: summarizeMarkdownForImage(draft.body_md ?? "", 600),
    bodyMd: draft.body_md,
  };
  const sections = targetSections(draft.body_md, loadSceneRoleResolver(conn, draft.topic_id, draft.body_md ?? ""));
  job.meta.slots = sections;
  const sourceKey = recoveryImageSourceKey(draft.title, draft.body_md);
  // 구버전·다른 원고는 최상위 묶음에 섞지 않는다. 새 후보만 preparation에서 이어받는다.
  const incremental = !existingPayload || existingPayload.parsed?.sourceKey === sourceKey;
  const previousBundle = incremental ? existingPayload?.parsed :
    existingPayload?.parsed?.preparation?.sourceKey === sourceKey ? existingPayload.parsed.preparation : undefined;
  let expectedRaw = existingPayload?.raw;
  let expectedStatus = draft.topic_status;
  let images: BodyImage[] = [];
  const generatedImages: BodyImage[] = [];
  const checkpointed: BodyImage[] = [];
  const controller = new AbortController();
  let iterator: ReturnType<typeof generate> | undefined;
  let filesBefore: Set<string> | undefined;
  let fatalMessage: string | undefined;

  const checkpoint = (write: boolean, finish = false, install = incremental) => {
    let raw = expectedRaw;
    if (write) {
      const bundle = { images, sourceKey, generatedAt: new Date().toISOString() };
      const payload: BodyImagesPayload = install ? { ...existingPayload?.parsed, ...bundle } :
        { ...existingPayload!.parsed!, preparation: bundle };
      if (install) delete payload.preparation;
      raw = JSON.stringify(payload);
    }
    const nextStatus = (write && expectedStatus === "review_done") || (finish && expectedStatus === "thumbnailing")
      ? "review" : expectedStatus;
    conn.transaction(() => {
      const current = loadDraft(draftId);
      if (!current || current.title !== draft.title || current.body_md !== draft.body_md ||
        current.topic_id !== draft.topic_id || current.topic_status !== expectedStatus ||
        hasProtectedTopicRegistration(conn, current.topic_id) ||
        loadExistingPayload(draftId)?.raw !== expectedRaw) {
        throw new Error("이미지 생성 중 원고, 상태 또는 이미지가 변경되어 결과를 저장하지 않았습니다.");
      }
      if (write) conn.prepare(
        `INSERT INTO draft_body_images (draft_id, payload, generated_at)
         VALUES (?, ?, ${SQL_NOW})
         ON CONFLICT(draft_id) DO UPDATE SET payload = excluded.payload, generated_at = ${SQL_NOW}`
      ).run(draftId, raw);
      if (nextStatus !== expectedStatus) {
        conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(nextStatus, draft.topic_id);
      }
    }).immediate();
    expectedRaw = raw;
    if (write) checkpointed.push(...images);
    expectedStatus = nextStatus;
  };

  try {
    if (existingPayload && (!existingPayload.parsed || typeof existingPayload.parsed.generatedAt !== "string" ||
      (existingPayload.parsed.sourceKey !== undefined && typeof existingPayload.parsed.sourceKey !== "string") ||
      !existingPayload.parsed.images.every(validStoredImage))) {
      throw new Error("저장된 이미지 기록의 필드 형식이 잘못되어 생성을 중단했습니다.");
    }
    const preparation = existingPayload?.parsed?.preparation;
    if (preparation !== undefined && (!preparation || typeof preparation.sourceKey !== "string" ||
      !Array.isArray(preparation.images) || typeof preparation.generatedAt !== "string" ||
      !preparation.images.every(validStoredImage))) {
      throw new Error("준비 중인 이미지 기록의 필드 형식이 잘못되어 생성을 중단했습니다.");
    }
    for (const section of sections) {
      let previous: BodyImage | undefined;
      for (const image of previousBundle?.images ?? []) {
        if (image.sectionIndex === section.sectionIndex && await usableImage(image, draftId)) { previous = image; break; }
      }
      images.push(previous ?? {
        sectionIndex: section.sectionIndex, heading: section.heading, imageUrl: null,
        status: "failed", error: "이미지가 없거나 파일을 사용할 수 없어 생성이 필요합니다.",
      });
    }
    job.meta.images = images;
    // 역할은 전체 본문으로 먼저 확정한다. 재개 시 남은 슬롯만으로 다시 배정하지 않는다.
    const pending = sections.filter((section) => images.find((image) => image.sectionIndex === section.sectionIndex)?.status !== "done");
    job.meta.pendingSections = pending.map((section) => section.sectionIndex);
    emitProgress(job, "init", { slots: sections });
    const normalized = JSON.stringify(images) !== JSON.stringify(previousBundle?.images);
    checkpoint(pending.length > 0 || normalized);

    try {
      if (pending.length > 0) {
        // 저장 중 취소되면 공급자가 URL을 반환하지 못할 수도 있다. 잠금 안에서 새 파일 차집합도 회수한다.
        filesBefore = new Set(await ownImageUrls(draftId));
        checkpoint(false);
        iterator = generate(context, pending, { signal: controller.signal,
          onGenerated: (image) => generatedImages.push({ ...image, imageUrl: image.imageUrl ?? null }),
        });
      }
      while (iterator) {
        checkpoint(false);
        const next = await iterator.next();
        if (next.done) break;
        const generated = next.value;
        let image: BodyImage = { ...generated, imageUrl: generated.imageUrl ?? null };
        generatedImages.push(image);
        if (!pending.some((section) => section.sectionIndex === image.sectionIndex)) {
          throw new Error("요청하지 않은 이미지 슬롯이 반환되어 생성을 중단했습니다.");
        }
        if (!await usableImage(image, draftId)) image = {
          ...image, imageUrl: null, status: "failed", error: image.error ?? "생성된 이미지 파일을 사용할 수 없습니다.",
        };
        images = mergePartialImages([image], images);
        job.meta.images = images;
        checkpoint(true);
        job.meta.pendingSections = (job.meta.pendingSections as number[]).filter((index) => index !== image.sectionIndex);
        emitProgress(job, "image", image);
      }
    } catch (error) {
      // for-await의 자동 return보다 먼저 취소해야, generator의 drain이 신호를 기다리며 막히지 않는다.
      controller.abort(error);
      fatalMessage = error instanceof Error ? error.message : String(error);
    } finally {
      controller.abort();
      await iterator?.return(undefined);
    }

    const result = classifyImageJobResult(images, fatalMessage);
    checkpoint(!incremental && result.outcome === "success", true, true);
    logOperation({
      kind: "images",
      status: result.outcome === "error" ? "failed" : result.outcome === "partial" ? "warn" : "success",
      message: result.outcome === "error"
        ? `이미지 생성 실패: ${draft.title}`
        : result.outcome === "partial"
          ? `이미지 일부 생성 실패(${result.failed}개): ${draft.title}`
          : `이미지 생성 완료: ${draft.title}`,
      topicId: draft.topic_id,
      draftId,
      detail: result,
    });
    if (result.outcome === "error") {
      emitFinal(job, "error", "error", result);
    } else {
      if (result.outcome === "partial") emitProgress(job, "partial", result);
      emitFinal(job, "done", "done", result);
    }
  } finally {
    // 저장 뒤 로그·이벤트가 실패해도 체크포인트 파일을 지우지 않는다. 다른 편집의 참조도 보존한다.
    // DB를 읽지 못하면 참조 여부를 모르므로 정리를 생략하는 편이 안전하다.
    let current: ExistingImagesPayload | undefined;
    let readable = true;
    try { current = loadExistingPayload(draftId); } catch { readable = false; }
    if (readable && (!current || (current.parsed && current.parsed.images.every(validStoredImage) &&
      (!current.parsed.preparation || (Array.isArray(current.parsed.preparation.images) && current.parsed.preparation.images.every(validStoredImage))))) &&
      (filesBefore || generatedImages.length > 0)) {
      const lateUrls = filesBefore ? (await ownImageUrls(draftId)).filter((url) => !filesBefore?.has(url)) : [];
      await removeUnreferencedImageFiles(draftId,
        [...generatedImages.flatMap((image) => image.imageUrl ? [image.imageUrl] : []), ...lateUrls],
        [...(existingPayload?.parsed?.images ?? []), ...(existingPayload?.parsed?.preparation?.images ?? []),
          ...checkpointed, ...(current?.parsed?.images ?? []), ...(current?.parsed?.preparation?.images ?? [])]);
    }
  }
}

export function mergePartialImages(generated: BodyImage[], previous: BodyImage[]): BodyImage[] {
  // 출처·파일의 적격성은 호출부에서 확인한다. 미반환 슬롯도 합집합에 남겨 중단 후 이어받는다.
  const bySection = new Map(previous.map((image) => [image.sectionIndex, image]));
  for (const image of generated) {
    const existing = bySection.get(image.sectionIndex);
    if (image.status === "done" && image.imageUrl || existing?.status !== "done" || !existing.imageUrl) {
      bySection.set(image.sectionIndex, image);
    }
  }
  return [...bySection.values()].sort((a, b) => a.sectionIndex - b.sectionIndex);
}

// 미기록 옛 사진을 부분 성공과 섞었다고 현재 원고의 사진으로 인증하지 않는다.
export function imageGenerationSourceKey(
  title: string, bodyMd: string, generated: BodyImage[], previous?: BodyImagesPayload | null
): string | undefined {
  const key = recoveryImageSourceKey(title, bodyMd);
  const sections = targetSections(bodyMd);
  const reused = previous?.images.some((image) => image.status === "done" && image.imageUrl &&
    sections.some((section) => section.sectionIndex === image.sectionIndex) &&
    (!generated.some((item) => item.sectionIndex === image.sectionIndex && item.status === "done" && item.imageUrl) ||
      generated.some((item) => item.sectionIndex === image.sectionIndex && item.status === "done" && item.imageUrl === image.imageUrl)));
  // 명시된 키는 빈 문자열이라도 지우지 않는다. 미기록 옛 사진을 실제 재사용할 때만 undefined다.
  return reused ? previous?.sourceKey : key;
}

async function removeUnreferencedImageFiles(
  draftId: number,
  candidates: string[],
  retained: BodyImage[]
): Promise<void> {
  const retainedUrls = new Set(retained.map((image) => image.imageUrl).filter(Boolean));
  const paths = new Set<string>();
  for (const url of candidates) {
    if (retainedUrls.has(url)) continue;
    const filePath = await localImagePath(url, draftId);
    if (filePath) paths.add(filePath);
  }
  await Promise.all([...paths].map((filePath) => fs.rm(filePath, { force: true }).catch(() => {})));
}

async function ownImageUrls(draftId: number): Promise<string[]> {
  const root = await fs.realpath(dataPath());
  const directory = path.join(root, "thumbnails", String(draftId));
  try {
    if (await fs.realpath(directory) !== directory) throw new Error("이미지 폴더의 실제 경로가 초안 경로와 다릅니다.");
    return (await fs.readdir(directory)).filter((name) => /^[a-zA-Z0-9._-]+$/.test(name))
      .map((name) => `/api/drafts/${draftId}/thumbnails/images/${name}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function validStoredImage(value: unknown): value is BodyImage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const image = value as BodyImage;
  const scene = image.scenePlan;
  const validCard = image.summaryCard === undefined || isSummaryCardRecord(image.summaryCard);
  return validCard &&Number.isSafeInteger(image.sectionIndex) && image.sectionIndex >= -1 && typeof image.heading === "string" &&
    (image.imageUrl === null || typeof image.imageUrl === "string") && (image.status === "done" || image.status === "failed") &&
    [image.error, image.modelUsed, image.fallbackFrom].every((field) => field === undefined || typeof field === "string") &&
    (scene === undefined || (!!scene && typeof scene === "object" && !Array.isArray(scene) &&
      [scene.role, scene.shotType, scene.subject, scene.action, scene.support, scene.sceneKey].every((field) => typeof field === "string") &&
      (scene.fallbackReason === null || typeof scene.fallbackReason === "string")));
}

async function localImagePath(url: string, draftId: number): Promise<string | null> {
  const match = url.match(/^\/api\/drafts\/(\d+)\/thumbnails\/images\/([a-zA-Z0-9._-]+)$/);
  if (!match || match[1] !== String(draftId)) return null;

  try {
    const root = await fs.realpath(dataPath());
    // 재사용할 운영 파일은 빌드 자산이 아니다. 아래 실제 경로·파일 검사는 유지한다.
    const candidate = path.join(/* turbopackIgnore: true */ root, "thumbnails", String(draftId), match[2]);
    if (path.dirname(candidate) !== path.join(root, "thumbnails", String(draftId))) return null;
    if (await fs.realpath(candidate) !== candidate || !(await fs.lstat(candidate)).isFile()) return null;
    return candidate;
  } catch {
    // 파일이 없거나 안전하게 읽을 수 없으면 재생성 대상이지 재사용 가능한 성공이 아니다.
    return null;
  }
}

async function usableImage(image: BodyImage, draftId: number): Promise<boolean> {
  if (image.status !== "done" || !image.imageUrl) return false;
  return imageFileIsUsable(image.imageUrl, draftId);
}
