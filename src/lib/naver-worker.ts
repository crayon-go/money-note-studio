// publish_schedules의 pending 항목을 직렬로 네이버에 예약등록.
//
// 책임:
//   - status='pending' 항목 조회 (scheduled_at 오름차순)
//   - 각 항목을 processing으로 선점해 중복 실행 방지
//   - 각 항목에 대해 publishToNaver({ mode: 'reserve' }) 호출
//   - 성공 → publish_schedules.status='submitted', naver_post_url 저장
//   - 실패 → publish_schedules.status='failed', error_message 저장
//   - 호출자는 onItemStart/onItemDone 콜백으로 진행 상황을 받을 수 있음

import { requireBlogId } from "./blog-id";
import { db } from "./db";
import { mdToHtml, splitBodyForImages } from "./markdown";
import { resolveNaverCategoryNo } from "./naver-categories";
import { publishToNaver, type BodyBlockInput } from "./naver-publisher";
import type { BodyImagesPayload } from "./db";
import { selectRelatedPosts, recordRelatedLinkUsage } from "./related-posts";
import { backfillPostUrls } from "./post-url-backfill";
import { logOperation } from "./operation-log";
import { ensureNaverSession } from "./ensure-naver-session";
import { parseNaverTags } from "./tags";
import { dataPath } from "./data-path";
import { intSetting } from "./settings";
import { nextPaceMs, publishRegisterPace } from "./automation-pace";
import fs from "node:fs";
import path from "node:path";
import { parseKstStamp, SQL_NOW } from "./kst";

interface PendingItem {
  schedule_id: number;
  draft_id: number;
  scheduled_at: string;
  draft_title: string;
  draft_body_md: string;
  draft_tags: string;
  topic_id: number;
  topic_category: string;
  body_images_payload: string | null;
}

export interface ItemStartEvent {
  schedule_id: number;
  draft_id: number;
  title: string;
  scheduled_at: string;
}

export interface ItemDoneEvent {
  schedule_id: number;
  draft_id: number;
  ok: boolean;
  naver_post_url?: string;
  error?: string;
}

export interface ItemStepEvent {
  schedule_id: number;
  draft_id: number;
  step: string;
}

export interface WorkerSummary {
  total: number;
  success: number;
  failed: number;
  /** 한 실행 상한에 걸려 다음 실행으로 넘긴 예약 수. 0이면 남은 게 없다. */
  deferred: number;
}

export interface WorkerHooks {
  onItemStart?: (it: ItemStartEvent) => void;
  onItemStep?: (it: ItemStepEvent) => void;
  onItemDone?: (it: ItemDoneEvent) => void;
}

export interface WorkerOptions {
  headed?: boolean;
  // 취소 신호. 다음 항목을 시작하기 전 검사 — 진행 중 1건은 끝까지 처리 후 멈춘다.
  signal?: AbortSignal;
}

export async function runScheduledRegistrations(
  hooks: WorkerHooks = {},
  options: WorkerOptions = {}
): Promise<WorkerSummary> {
  const conn = db();

  // 한 실행에서 올릴 개수 상한과 항목 사이 간격(2026-09-05).
  //
  // 이전에는 `pending` 전부를 한 번에 등록했다. 초안이 쌓여 있으면 한 실행이 수십 건이 되고,
  // 실측으로 35편이 30분 안에 등록된 날이 두 번 있었다(8/22·8/31). 넘긴 예약은 사라지지
  // 않는다 — `pending`으로 남아 다음 발행 실행이 같은 순서로 이어받는다.
  const perRun = intSetting("publish_register_per_run");
  const pace = publishRegisterPace();

  const pendingTotal = (conn
    .prepare(`SELECT COUNT(*) as n FROM publish_schedules WHERE status = 'pending'`)
    .get() as { n: number }).n;

  const items = conn
    .prepare(
      `SELECT ps.id as schedule_id, ps.draft_id, ps.scheduled_at,
              d.title as draft_title, d.body_md as draft_body_md, d.tags as draft_tags,
              t.id as topic_id, t.category as topic_category,
              dbi.payload as body_images_payload
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       JOIN topics t ON t.id = d.topic_id
       LEFT JOIN draft_body_images dbi ON dbi.draft_id = d.id
       WHERE ps.status = 'pending'
       ORDER BY ps.scheduled_at ASC, ps.id ASC
       LIMIT ?`
    )
    .all(perRun) as PendingItem[];

  const updateOk = conn.prepare(
    `UPDATE publish_schedules
     SET status='submitted', naver_post_url=?, error_message=NULL, submitted_at=${SQL_NOW}
     WHERE id=?`
  );
  const updateFail = conn.prepare(
    `UPDATE publish_schedules
     SET status='failed', error_message=?
     WHERE id=?`
  );
  const claim = conn.prepare(
    `UPDATE publish_schedules
     SET status='processing', error_message=NULL
     WHERE id=? AND status='pending'`
  );
  const restoreTopicForRetry = conn.prepare(
    `UPDATE topics SET status='review_done' WHERE id=?`
  );

  const summary: WorkerSummary = {
    total: items.length,
    success: 0,
    failed: 0,
    deferred: Math.max(0, pendingTotal - items.length),
  };
  if (summary.deferred > 0) {
    logOperation({
      kind: "publish",
      status: "progress",
      message: `대기 중인 예약 ${pendingTotal}건 중 ${items.length}건만 이번에 등록합니다(나머지 ${summary.deferred}건은 다음 실행).`,
      detail: { perRun },
    });
  }

  // 발행할 게 있으면 블로그 ID를 먼저 확정한다. 항목 루프 안에서 던지면
  // claim된 예약이 'processing'으로 남아 다음 run에서도 집히지 않는다.
  const blogId = items.length > 0 ? requireBlogId() : "";

  // 세션성 오류 패턴 — 배치 중간에 세션이 풀리면 나오는 에러들.
  // 2026-06-02 사고: 세션 만료 상태로 같은 글이 16연속 실패(브라우저 강제종료 에러).
  // 이런 오류가 나오면 다음 항목 전에 ensureNaverSession으로 자동 재로그인을 시도하고,
  // 복구 불가면 배치를 중단한다(남은 pending은 다음 발행 run이 처리).
  const SESSION_ERROR_RE = /(nidlogin|로그인 만료|세션|Target page, context or browser has been closed|browser has been closed)/i;
  let consecutiveFailures = 0;

  // 관련글 링크를 붙이기 전에, 이미 발행된 예약글들의 URL을 먼저 채운다.
  // (예약 발행은 URL이 비어 저장되므로, 백필해야 관련글 후보로 잡힌다.)
  // 대상이 0개면 브라우저를 안 띄우므로 비용이 없다. 실패해도 발행은 계속 진행.
  if (items.length > 0) {
    await backfillPostUrls().catch(() => {});
  }

  let itemIndex = 0;
  for (const it of items) {
    // 취소 요청을 받았으면 다음 항목을 시작하지 않는다(진행 중 1건은 이미 끝난 상태).
    if (options.signal?.aborted) break;
    // 두 번째 항목부터는 앞 건과 간격을 둔다. 취소 중에는 기다리지 않는다.
    if (itemIndex > 0) {
      const waitMs = nextPaceMs(pace);
      if (waitMs > 0) {
        hooks.onItemStep?.({
          schedule_id: it.schedule_id,
          draft_id: it.draft_id,
          step: `다음 등록까지 ${Math.round(waitMs / 1000)}초 대기`,
        });
        await sleep(waitMs, options.signal);
        if (options.signal?.aborted) break;
      }
    }
    itemIndex++;
    const claimed = claim.run(it.schedule_id);
    if (claimed.changes === 0) continue;
    logOperation({
      kind: "publish",
      status: "started",
      message: `네이버 예약 등록 시작: ${it.draft_title}`,
      topicId: it.topic_id,
      draftId: it.draft_id,
      scheduleId: it.schedule_id,
      detail: { scheduledAt: it.scheduled_at, category: it.topic_category },
    });

    hooks.onItemStart?.({
      schedule_id: it.schedule_id,
      draft_id: it.draft_id,
      title: it.draft_title,
      scheduled_at: it.scheduled_at,
    });

    try {
      const { categoryNo, matched } = resolveNaverCategoryNo(it.topic_category);
      // 매핑 실패 시 기본 카테고리로 조용히 발행되면 잘못된 카테고리에 글이 쌓인다.
      // (신규 카테고리를 코드에만 추가하고 네이버에 안 만든 경우) → 발행을 중단하고 원인을 남긴다.
      if (!matched) {
        throw new Error(
          `카테고리 매핑 실패: '${it.topic_category}'. 네이버 블로그에 카테고리를 만든 뒤 \`npm run naver:categories\`를 실행하세요.`
        );
      }
      // 글 끝에 같은 카테고리 발행글 링크 주소만 최대 3개 추가(골고루 분배 선택).
      // 마크다운 블록(제목·하이퍼링크 목록) ❌ — URL 주소만 넣어 네이버가 썸네일 카드로 변환.
      // 사용 횟수 카운트는 발행 성공 후 recordRelatedLinkUsage로 반영한다.
      const relatedPicks = selectRelatedPosts(it.topic_category, it.draft_id);
      const relatedUrls = relatedPicks.map((p) => p.url);
      const usedDraftIds = relatedPicks.map((p) => p.draftId);
      const bodyMd = it.draft_body_md ?? "";
      const html = mdToHtml(bodyMd);
      const tags = parseNaverTags(it.draft_tags);
      // 블록 분할 발행: 인사말 뒤 대표이미지, 본문 조각마다 본문 이미지(텍스트↔이미지 교대).
      const bodyBlocks = buildBodyBlocks(bodyMd, it.body_images_payload);
      // 통짜 paste 폴백(블록 없음)일 때만 대표이미지를 맨 앞에 삽입.
      const thumbPath = bodyBlocks ? undefined : resolveRepresentativePath(it.body_images_payload);

      const result = await publishToNaver({
        blogId,
        title: it.draft_title,
        bodyHtml: html,
        bodyBlocks: bodyBlocks ?? undefined,
        tags,
        categoryNo,
        thumbnailFilePath: thumbPath,
        relatedUrls,
        visibility: "전체공개",
        mode: "reserve",
        scheduledAt: parseKstStamp(it.scheduled_at),
        headed: options.headed ?? false,
        onStep: (step) => hooks.onItemStep?.({
          schedule_id: it.schedule_id,
          draft_id: it.draft_id,
          step,
        }),
      });

      if (result.ok) {
        updateOk.run(result.url ?? null, it.schedule_id);
        // 관련글로 노출된 글들의 분배 카운트 +1 (다음 발행 때 적게 쓰인 글이 우선됨).
        recordRelatedLinkUsage(usedDraftIds);
        logOperation({
          kind: "publish",
          status: "success",
          message: `네이버 예약 등록 완료: ${it.draft_title}`,
          topicId: it.topic_id,
          draftId: it.draft_id,
          scheduleId: it.schedule_id,
          detail: { url: result.url, lastStep: result.lastStep },
        });
        summary.success++;
        consecutiveFailures = 0;
        hooks.onItemDone?.({
          schedule_id: it.schedule_id,
          draft_id: it.draft_id,
          ok: true,
          naver_post_url: result.url,
        });
      } else {
        updateFail.run(result.error ?? "unknown", it.schedule_id);
        restoreTopicForRetry.run(it.topic_id);
        logOperation({
          kind: "publish",
          status: "failed",
          message: `네이버 예약 등록 실패: ${it.draft_title}`,
          topicId: it.topic_id,
          draftId: it.draft_id,
          scheduleId: it.schedule_id,
          detail: { error: result.error, lastStep: result.lastStep },
        });
        summary.failed++;
        consecutiveFailures++;
        hooks.onItemDone?.({
          schedule_id: it.schedule_id,
          draft_id: it.draft_id,
          ok: false,
          error: result.error,
        });
        if (await shouldStopBatch(result.error ?? "", consecutiveFailures)) break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      updateFail.run(msg, it.schedule_id);
      restoreTopicForRetry.run(it.topic_id);
      logOperation({
        kind: "publish",
        status: "failed",
        message: `네이버 예약 등록 실패: ${it.draft_title}`,
        topicId: it.topic_id,
        draftId: it.draft_id,
        scheduleId: it.schedule_id,
        detail: { error: msg },
      });
      summary.failed++;
      consecutiveFailures++;
      hooks.onItemDone?.({
        schedule_id: it.schedule_id,
        draft_id: it.draft_id,
        ok: false,
        error: msg,
      });
      if (await shouldStopBatch(msg, consecutiveFailures)) break;
    }
  }

  return summary;

  // 간격 대기. 취소 신호가 오면 즉시 깨어난다 — 몇 분짜리 대기를 붙이면서 취소가 그만큼
  // 늦게 먹히면 사용자는 "중지 버튼이 안 듣는다"로 읽는다.
  function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const timer = setTimeout(finish, ms);
      function finish() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      }
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  // 실패 후 배치를 계속할지 판단. 세션성 오류면 재로그인을 시도해 복구되면 계속,
  // 복구 불가면 중단. 원인 불명이라도 3연속 실패면 중단(서킷브레이커) — 같은 원인으로
  // 남은 항목을 전부 태우는 것을 막는다. 중단해도 pending은 남아 다음 run이 재시도한다.
  async function shouldStopBatch(errorMsg: string, consecutive: number): Promise<boolean> {
    if (SESSION_ERROR_RE.test(errorMsg)) {
      logOperation({
        kind: "publish",
        status: "warn",
        message: "세션성 오류 감지 — 자동 재로그인 후 배치 계속을 시도합니다.",
        detail: { error: errorMsg.slice(0, 200) },
      });
      const sess = await ensureNaverSession().catch(() => ({ ok: false as const, message: "세션 확인 실패", reloggedIn: false }));
      if (sess.ok) {
        consecutiveFailures = 0; // 복구됨 — 카운터 리셋하고 다음 항목 진행
        logOperation({ kind: "publish", status: "progress", message: `세션 복구 완료(${sess.reloggedIn ? "재로그인" : "세션 유효"}) — 발행을 계속합니다.` });
        return false;
      }
      logOperation({ kind: "publish", status: "failed", message: `세션 복구 실패 — 발행 배치 중단: ${sess.message}` });
      return true;
    }
    if (consecutive >= 3) {
      logOperation({
        kind: "publish",
        status: "failed",
        message: `연속 실패 ${consecutive}회 — 발행 배치를 중단합니다(남은 예약은 다음 실행에서 재시도).`,
      });
      return true;
    }
    return false;
  }
}

// 본문 이미지 URL(/api/drafts/{id}/thumbnails/images/{file})을 로컬 파일 경로로 변환.
function imageUrlToLocalPath(url: string | null): string | null {
  if (!url) return null;
  const m = url.match(/\/api\/drafts\/(\d+)\/thumbnails\/images\/(.+)$/);
  if (!m) return null;
  if (m[2].includes("/")) return null;
  const base = path.resolve(dataPath("thumbnails", m[1]));
  const candidate = path.resolve(base, m[2]);
  if (!candidate.startsWith(`${base}${path.sep}`)) return null;
  return fs.existsSync(candidate) ? candidate : null;
}

// body_md를 이미지 슬롯 블록으로 나누고, 각 블록 뒤에 삽입할 요소(스티커/이미지)를 구성한다.
// 슬롯 경계는 `splitBodyForImages()`가 정한다 — **소제목이 아니라 분량**(550자)이다.
// 이미지 생성기와 같은 함수를 쓰므로 슬롯 개수·순서가 어긋날 수 없다.
//
// 배치 규칙:
//   - 인사말 뒤 → 대표이미지
//   - 각 본문 조각 뒤 → 그 조각의 본문 이미지 (텍스트↔이미지 교대)
//   - 맺음(한줄 코멘트~면책) → 아무것도 붙이지 않는다
// 본문 이미지/대표이미지가 하나도 없으면 null(통짜 paste).
//
// **스티커를 넣지 않는다.** 예전에는 세 곳(인사말 뒤·중간 조각·맺음)에 스티커를 붙였는데
// 생활건강 블로그에서 온 서식이었고, 벤치마크 20편(2.5MB)에 스티커는 0개다 — 쓰는 컴포넌트가
// `se-text`·`se-image`·`se-oglink` 셋뿐이다(docs/benchmark-finance-blog.md §3-1). 금리·세제
// 해설 글 중간에 캐릭터 스티커가 끼면 해설의 신뢰도를 깎는다.
//
// 발행기(`naver-publisher.ts`)의 스티커 삽입 경로는 **지우지 않고 그대로 뒀다.** 그쪽
// 셀렉터는 시행착오로 검증된 자산이고, 여기서 스티커 삽입물을 만들지 않으면 그 경로는
// 돌지 않는다. 스티커가 다시 붙는 사고는 이 함수에서만 시작될 수 있으므로,
// `scripts/test.ts`가 이 파일 소스에 스티커 삽입물 리터럴이 없는지 단정해 막는다.
export function buildBodyBlocks(
  bodyMd: string,
  bodyImagesPayload: string | null
): BodyBlockInput[] | null {
  if (!bodyImagesPayload) throw new Error("발행 필수 이미지 정보가 없습니다.");

  let images: BodyImagesPayload["images"];
  try {
    images = (JSON.parse(bodyImagesPayload) as BodyImagesPayload).images ?? [];
  } catch {
    throw new Error("발행 이미지 정보가 손상됐습니다.");
  }

  const segments = splitBodyForImages(bodyMd);
  const requiredSections = [
    -1,
    ...segments.filter((s) => !s.isClosing && s.sectionIndex >= 0).map((s) => s.sectionIndex),
  ];
  for (const sectionIndex of requiredSections) {
    const image = images.find((item) => item.sectionIndex === sectionIndex && item.status === "done" && item.imageUrl);
    if (!image || !imageUrlToLocalPath(image.imageUrl)) {
      throw new Error(sectionIndex === -1 ? "대표 이미지 파일이 없습니다." : `본문 이미지 파일이 없습니다: section ${sectionIndex}`);
    }
  }
  const bySection = new Map<number, string>();
  for (const img of images) {
    if (img.status !== "done") continue;
    const local = imageUrlToLocalPath(img.imageUrl);
    if (local) bySection.set(img.sectionIndex, local);
  }
  const repPath = bySection.get(-1);

  const out: BodyBlockInput[] = [];
  for (const seg of segments) {
    if (seg.sectionIndex === -1 && !seg.isClosing) {
      // 첫 문단과 그 뒤 도입부를 갈라서, 그 경계에 대표 이미지를 넣는다.
      // 이래야 대표 이미지가 첫 화면에 올라온다.
      const intro = splitIntroAfterFirstBlock(seg.md);
      out.push({
        html: mdToHtml(intro.before),
        after: repPath ? [{ type: "image", filePath: repPath }] : undefined,
      });
      if (intro.after.trim()) out.push({ html: mdToHtml(intro.after) });
      continue;
    }
    if (seg.isClosing) {
      // 맺음(한줄 코멘트~면책)은 한 덩이로 나간다. 예전에는 마지막 문장 앞에서 잘라
      // 그 자리에 스티커를 넣으려고 쪼갰는데, 스티커를 안 붙이므로 자를 이유가 없다.
      out.push({ html: mdToHtml(seg.md) });
      continue;
    }
    const img = bySection.get(seg.sectionIndex);
    out.push({
      html: mdToHtml(seg.md),
      after: img ? [{ type: "image", filePath: img }] : undefined,
    });
  }
  return out;
}

// 첫 문단 뒤에서 본문을 자른다 — 그 경계가 대표 이미지 삽입 위치다.
//
// **기준점이 인사말에서 첫 문단으로 바뀌었다(2026-08-13).** 인사말 3줄을 지웠으므로
// (brand.ts 참고) 문구로 찾을 자리가 없어졌다. 새 골격의 첫 문단은 "사건 제시"이고
// (DRAFT_SYSTEM_PROMPT §4-2) 날짜·주체·무슨 일이 들어가므로, 그 뒤가 대표 이미지 자리로
// 맞다 — 독자가 무슨 글인지 알고 나서 이미지를 본다.
//
// 첫 문단만 있고 뒤가 없으면 `after`가 빈 문자열이 되고 호출부가 그 블록을 건너뛴다.
function splitIntroAfterFirstBlock(md: string): { before: string; after: string } {
  const lines = md.split("\n");
  let cursor = 0;
  while (cursor < lines.length && !lines[cursor].trim()) cursor++;
  let end = cursor;
  while (end < lines.length && lines[end].trim()) end++;
  return {
    before: lines.slice(0, end).join("\n").trim(),
    after: lines.slice(end).join("\n").trim(),
  };
}

// draft_body_images에서 대표 이미지(sectionIndex=-1)의 로컬 파일 경로를 얻는다.
export function resolveRepresentativePath(bodyImagesPayload: string | null): string | undefined {
  if (!bodyImagesPayload) return undefined;
  try {
    const images = (JSON.parse(bodyImagesPayload) as BodyImagesPayload).images ?? [];
    const rep = images.find((i) => i.sectionIndex === -1 && i.status === "done");
    return imageUrlToLocalPath(rep?.imageUrl ?? null) ?? undefined;
  } catch {
    return undefined;
  }
}
