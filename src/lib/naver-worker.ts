// publish_schedules의 pending 항목을 직렬로 네이버에 예약등록.
//
// 책임:
//   - status='pending' 항목 조회 (scheduled_at 오름차순)
//   - 각 항목을 processing으로 선점해 중복 실행 방지
//   - 각 항목에 대해 publishToNaver({ mode: 'reserve' }) 호출
//   - 개별 글 URL 확인 → status='submitted', 확인 불가 → 'submitted_unverified'
//   - 실패 → publish_schedules.status='failed', error_message 저장
//   - 호출자는 onItemStart/onItemDone 콜백으로 진행 상황을 받을 수 있음

import { requireBlogId } from "./blog-id";
import { db } from "./db";
import { mdToHtml } from "./markdown";
import { buildBodyPresentation } from "./body-presentation";
import { resolveNaverCategoryNo } from "./naver-categories";
import { publishToNaver, type BodyBlockInput } from "./naver-publisher";
import { classifyNaverPublishResult } from "./naver-publish-result";
import type { BodyImagesPayload } from "./db";
import { selectRelatedPosts, recordRelatedLinkUsage } from "./related-posts";
import { backfillPostUrls } from "./post-url-backfill";
import { logOperation } from "./operation-log";
import { ensureNaverSession } from "./ensure-naver-session";
import { parseNaverTags } from "./tags";
import { dataPath } from "./data-path";
import { intSetting } from "./settings";
import { nextPaceMs, publishRegisterPace, publishRegisterPerRun } from "./automation-pace";
import fs from "node:fs";
import path from "node:path";
import { parseKstStamp, SQL_NOW } from "./kst";
import { prepareDraftForPublicationAsync } from "./content-repair";
import { recoverDraft, createRecoveryBudget, type RecoveryBudget } from "./draft-recovery";
import { hasLostNaverOperation, touchNaverOperation } from "./naver-operation-lock";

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
  held?: boolean;
  repaired?: boolean;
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
  held: number;
  /** 성공 건수에 포함된 자동 교정 원고 수. 진행 합계에 다시 더하지 않는다. */
  repaired: number;
  heldItems: { draftId: number; title: string; reasons: string[] }[];
  /** 한 실행 상한에 걸려 다음 실행으로 넘긴 예약 수. 0이면 남은 게 없다. */
  deferred: number;
  /** 이번에 고른 대상 중 취소·조기 중단으로 결과가 나지 않은 수. 상한 초과분과 별개다. */
  remaining?: number;
  /** 발행 job이 준비 대상으로 골랐지만 아직 예약을 배정하지 못한 초안. 보류·워커 미처리와 별개다. */
  preparationRemaining?: number;
}

export interface WorkerHooks {
  onBatchStart?: (batch: { total: number; deferred: number }) => void;
  onItemStart?: (it: ItemStartEvent) => void;
  onItemStep?: (it: ItemStepEvent) => void;
  onItemDone?: (it: ItemDoneEvent) => void;
  onNotice?: (message: string) => void;
}

export interface WorkerOptions {
  headed?: boolean;
  recoveryBudget?: RecoveryBudget;
  // 취소 신호. 다음 항목을 시작하기 전 검사 — 진행 중 1건은 끝까지 처리 후 멈춘다.
  signal?: AbortSignal;
}

export async function runScheduledRegistrations(
  hooks: WorkerHooks = {},
  options: WorkerOptions = {},
  dependencies: {
    ensureSession?: typeof ensureNaverSession;
    publish?: typeof publishToNaver;
    backfill?: typeof backfillPostUrls;
    resolveCategory?: typeof resolveNaverCategoryNo;
    blogId?: typeof requireBlogId;
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
    recover?: typeof recoverDraft;
  } = {}
): Promise<WorkerSummary> {
  const conn = db();

  // 한 실행에서 올릴 개수 상한과 항목 사이 간격(2026-09-05).
  //
  // 이전에는 `pending` 전부를 한 번에 등록했다. 초안이 쌓여 있으면 한 실행이 수십 건이 되고,
  // 실측으로 35편이 30분 안에 등록된 날이 두 번 있었다(8/22·8/31). 넘긴 예약은 사라지지
  // 않는다 — `pending`으로 남아 다음 발행 실행이 같은 순서로 이어받는다.
  // 상한은 하루 발행 개수를 따른다(`publishRegisterPerRun()`).
  const perRun = publishRegisterPerRun();
  const pace = publishRegisterPace();
  const recoveryBudget = options.recoveryBudget ?? createRecoveryBudget(intSetting("recovery_per_run"));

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
    held: 0,
    repaired: 0,
    heldItems: [],
    deferred: Math.max(0, pendingTotal - items.length),
  };
  hooks.onBatchStart?.({ total: items.length, deferred: summary.deferred });
  if (summary.deferred > 0) {
    logOperation({
      kind: "publish",
      status: "progress",
      message: `대기 중인 예약 ${pendingTotal}건 중 ${items.length}건만 이번에 등록합니다(나머지 ${summary.deferred}건은 다음 실행).`,
      detail: { perRun },
    });
  }

  let blogId = "";
  let sessionReady = false;
  const ensureSession = dependencies.ensureSession ?? ensureNaverSession;

  // 세션성 오류 패턴 — 배치 중간에 세션이 풀리면 나오는 에러들.
  // 2026-06-02 사고: 세션 만료 상태로 같은 글이 16연속 실패(브라우저 강제종료 에러).
  // 이런 오류가 나오면 다음 항목 전에 ensureNaverSession으로 자동 재로그인을 시도하고,
  // 복구 불가면 배치를 중단한다(남은 pending은 다음 발행 run이 처리).
  const SESSION_ERROR_RE = /(nidlogin|로그인 만료|세션|Target page, context or browser has been closed|browser has been closed)/i;
  let consecutiveFailures = 0;
  let ownershipLost = false;

  const stopping = () => {
    if (hasLostNaverOperation()) {
      if (!ownershipLost) {
        ownershipLost = true;
        hooks.onNotice?.("계정 작업 소유권이 바뀌어 다음 등록을 중지했습니다. 이미 진행한 결과는 보존합니다.");
        logOperation({ kind: "publish", status: "warn", message: "계정 작업 소유권 변경으로 후속 예약 등록 중지" });
      }
      return true;
    }
    return !!options.signal?.aborted;
  };

  let itemIndex = 0;
  for (let it of items) {
    // 취소 요청을 받았으면 다음 항목을 시작하지 않는다(진행 중 1건은 이미 끝난 상태).
    if (stopping()) break;
    let preparation;
    let wasRecovered = false;
    try {
      const recovered = await (dependencies.recover ?? recoverDraft)(it.draft_id, {
        signal: options.signal, budget: recoveryBudget,
        onStep: (step) => { touchNaverOperation(); hooks.onItemStep?.({ schedule_id: it.schedule_id, draft_id: it.draft_id, step: `자동 복구: ${step}` }); },
      });
      if (stopping()) break;
      if (recovered.status !== "ready") {
        // 좁은 문구 교정의 원문·보류 이력은 AI 복구 설정과 별개로 유지한다.
        const checked = recovered.status === "held"
          ? await prepareDraftForPublicationAsync(it.draft_id) : undefined;
        if (stopping()) break;
        const retryLater = recovered.status === "deferred" ||
          checked?.status === "skipped" ||
          (recovered.summary && !recovered.summary.exhausted && !recovered.summary.disabled);
        holdItem(it, recovered.reasons, !retryLater);
        continue;
      }
      wasRecovered = recovered.recovered || recovered.wasRepaired;
      preparation = await prepareDraftForPublicationAsync(it.draft_id);
    }
    catch (error) {
      if (stopping()) break;
      holdItem(it, [error instanceof Error ? error.message : String(error)]);
      continue;
    }
    if (stopping()) break;
    if (preparation.status !== "ready" && preparation.status !== "repaired") {
      holdItem(it, preparation.reasons, preparation.status !== "skipped");
      continue;
    }
    // 두 번째 항목부터는 앞 건과 간격을 둔다. 취소 중에는 기다리지 않는다.
    if (itemIndex > 0) {
      const waitMs = nextPaceMs(pace);
      if (waitMs > 0) {
        hooks.onItemStep?.({
          schedule_id: it.schedule_id,
          draft_id: it.draft_id,
          step: `다음 등록까지 ${Math.round(waitMs / 1000)}초 대기`,
        });
        await (dependencies.wait ?? sleep)(waitMs, options.signal);
        if (stopping()) break;
      }
    }
    // 올릴 원고가 있을 때만 로그인한다. 전부 보류인 실행은 브라우저·백필에 접촉하지 않는다.
    if (!sessionReady) {
      blogId = (dependencies.blogId ?? requireBlogId)();
      const session = await ensureSession();
      if (!session.ok) throw new Error(session.message);
      if (stopping()) break;
      // 관련글 URL 백필 실패는 등록을 막지 않는다. 기존에 확보된 관련글만 사용하면 된다.
      await (dependencies.backfill ?? backfillPostUrls)().catch(() => {});
      sessionReady = true;
    }
    if (stopping()) break;
    // 로그인·간격 대기 중 원고가 바뀌었을 수 있다. 같은 예약 ID를 다시 확인하고 최신 본문을 읽는다.
    try { preparation = await prepareDraftForPublicationAsync(it.draft_id); }
    catch (error) { if (stopping()) break; holdItem(it, [error instanceof Error ? error.message : String(error)]); continue; }
    if (stopping()) break;
    if (preparation.status !== "ready" && preparation.status !== "repaired") {
      holdItem(it, preparation.reasons, preparation.status !== "skipped");
      continue;
    }
    const refreshed = conn.prepare(`SELECT ps.id as schedule_id, ps.draft_id, ps.scheduled_at,
      d.title as draft_title, d.body_md as draft_body_md, d.tags as draft_tags,
      t.id as topic_id, t.category as topic_category, dbi.payload as body_images_payload
      FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id JOIN topics t ON t.id = d.topic_id
      LEFT JOIN draft_body_images dbi ON dbi.draft_id = d.id
      WHERE ps.id = ? AND ps.draft_id = ? AND ps.status = 'pending'`).get(it.schedule_id, it.draft_id) as PendingItem | undefined;
    if (!refreshed) { holdItem(it, ["예약 상태가 바뀌어 이번 실행에서 제외했습니다."]); continue; }
    it = refreshed;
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

    let submitted = false;
    let submissionAttempted = false;
    let completed = false;
    try {
      const { categoryNo, matched } = (dependencies.resolveCategory ?? resolveNaverCategoryNo)(it.topic_category);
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

      if (stopping()) {
        conn.prepare("UPDATE publish_schedules SET status='pending' WHERE id=? AND status='processing'").run(it.schedule_id);
        break;
      }
      // 호출이 결과를 반환하지 못해도 미등록으로 단정해 재전송하지 않는다.
      submitted = true;
      const result = await (dependencies.publish ?? publishToNaver)({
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
        onStep: (step) => {
          if (step === "click-final-publish" || step === "wait-post-url") submissionAttempted = true;
          touchNaverOperation(); hooks.onItemStep?.({
          schedule_id: it.schedule_id,
          draft_id: it.draft_id,
          step,
        }); },
      });

      const outcome = classifyNaverPublishResult({ blogId, mode: "reserve" }, result, submissionAttempted);
      submitted = outcome.status !== "failed";
      if (outcome.status === "confirmed" || outcome.status === "accepted") {
        submitted = true;
        // accepted는 주소 없이 'submitted'로 남고, 발행 시각 뒤 글목록 백필이 주소를 채운다.
        updateOk.run(outcome.url ?? null, it.schedule_id);
        summary.success++;
        if (preparation.wasRepaired || wasRecovered) summary.repaired++;
        completed = true;
        // 관련글로 노출된 글들의 분배 카운트 +1 (다음 발행 때 적게 쓰인 글이 우선됨).
        try { recordRelatedLinkUsage(usedDraftIds); }
        catch (error) { logOperation({ kind: "publish", status: "warn", message: "등록 완료 후 관련글 사용 이력 저장 실패", detail: { error: String(error) } }); }
        logOperation({
          kind: "publish",
          status: "success",
          message: outcome.status === "accepted"
            ? `네이버 예약 등록 완료(글 주소는 발행 뒤 확인): ${it.draft_title}`
            : `네이버 예약 등록 완료: ${it.draft_title}`,
          topicId: it.topic_id,
          draftId: it.draft_id,
          scheduleId: it.schedule_id,
          detail: { url: result.url, lastStep: result.lastStep, outcome: outcome.status },
        });
        consecutiveFailures = 0;
        notifyDone({
          schedule_id: it.schedule_id,
          draft_id: it.draft_id,
          ok: true,
          repaired: preparation.wasRepaired || wasRecovered,
          naver_post_url: outcome.url,
        });
      } else {
        if (outcome.status !== "failed") {
          submitted = true;
          conn.prepare("UPDATE publish_schedules SET status='submitted_unverified', error_message=? WHERE id=? AND status='processing'")
            .run(outcome.reason ?? "최종 등록 여부 확인 필요", it.schedule_id);
          holdItem(it, [outcome.reason ?? "중복 등록하지 말고 네이버에서 등록 여부를 직접 확인해주세요."], false);
          completed = true;
          continue;
        }
        updateFail.run(outcome.reason ?? result.error ?? "unknown", it.schedule_id);
        restoreTopicForRetry.run(it.topic_id);
        logOperation({
          kind: "publish",
          status: "failed",
          message: `네이버 예약 등록 실패: ${it.draft_title}`,
          topicId: it.topic_id,
          draftId: it.draft_id,
          scheduleId: it.schedule_id,
          detail: { error: result.error, lastStep: result.lastStep, screenshotPath: result.screenshotPath },
        });
        summary.failed++;
        consecutiveFailures++;
        notifyDone({
          schedule_id: it.schedule_id,
          draft_id: it.draft_id,
          ok: false,
          error: result.error,
        });
        if (await shouldStopBatch(result.error ?? "", consecutiveFailures)) break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (submitted) {
        // 원격 등록 이후의 로컬 오류로 재예약하면 중복 발행된다. 처리 중 기록도 재시도 금지 상태로 남긴다.
        conn.prepare("UPDATE publish_schedules SET status='submitted_unverified', error_message=? WHERE id=? AND status='processing'")
          .run(msg, it.schedule_id);
        if (!completed) holdItem(it, ["원격 등록 후 기록을 마치지 못했습니다. 중복 등록하지 말고 네이버에서 확인해주세요."]);
        logOperation({ kind: "publish", status: "warn", draftId: it.draft_id, message: "네이버 등록 이후 로컬 처리 오류: 직접 확인 필요", detail: { error: msg } });
        break;
      }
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
      notifyDone({
        schedule_id: it.schedule_id,
        draft_id: it.draft_id,
        ok: false,
        error: msg,
      });
      if (await shouldStopBatch(msg, consecutiveFailures)) break;
    }
  }

  summary.remaining = Math.max(0, summary.total - summary.success - summary.failed - summary.held);
  if (options.signal?.aborted) hooks.onNotice?.(`예약 등록 취소: 선택한 대상 중 미처리 ${summary.remaining}건`);
  return summary;

  function holdItem(it: PendingItem, reasons: string[], persistHold = true) {
    if (persistHold) {
      conn.transaction(() => {
        const changed = conn.prepare("UPDATE publish_schedules SET status='failed', error_message=? WHERE id=? AND draft_id=? AND status='pending'")
          .run(reasons.join("\n"), it.schedule_id, it.draft_id);
        // 지속적인 검토 보류가 매번 등록 상한을 차지하지 않게 한다. 등록·다른 예약은 보호한다.
        if (changed.changes) conn.prepare(`UPDATE topics SET status='review' WHERE id=? AND status IN ('review_done','scheduled')
          AND NOT EXISTS (SELECT 1 FROM publish_schedules ps JOIN drafts d ON d.id=ps.draft_id
            WHERE d.topic_id=topics.id AND ps.status IN ('pending','processing','submitted','submitted_unverified'))`).run(it.topic_id);
      }).immediate();
    }
    summary.held++;
    summary.heldItems.push({ draftId: it.draft_id, title: it.draft_title, reasons });
    logOperation({ kind: "publish", status: "warn", topicId: it.topic_id, draftId: it.draft_id,
      scheduleId: it.schedule_id, message: `이 글만 보류: ${it.draft_title}`, detail: { reasons } });
    notifyDone({ schedule_id: it.schedule_id, draft_id: it.draft_id, ok: false, held: true, error: reasons.join("\n") });
  }

  function notifyDone(event: ItemDoneEvent) {
    try { hooks.onItemDone?.(event); }
    catch (error) {
      // 화면/진행 기록 실패가 이미 끝난 등록을 재시도 상태로 바꾸면 안 된다.
      logOperation({ kind: "publish", status: "warn", draftId: event.draft_id, message: "등록 결과 알림 저장 실패", detail: { error: String(error) } });
    }
  }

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
    if (stopping()) return true;
    if (SESSION_ERROR_RE.test(errorMsg)) {
      hooks.onNotice?.("세션 오류로 등록을 멈추고 세션 복구를 확인합니다.");
      logOperation({
        kind: "publish",
        status: "warn",
        message: "세션성 오류 감지 — 자동 재로그인 후 배치 계속을 시도합니다.",
        detail: { error: errorMsg.slice(0, 200) },
      });
      const sess = await ensureSession().catch(() => ({ ok: false as const, message: "세션 확인 실패", reloggedIn: false }));
      if (sess.ok) {
        hooks.onNotice?.("세션 복구 확인 완료: 예약 등록을 계속합니다.");
        consecutiveFailures = 0; // 복구됨 — 카운터 리셋하고 다음 항목 진행
        logOperation({ kind: "publish", status: "progress", message: `세션 복구 완료(${sess.reloggedIn ? "재로그인" : "세션 유효"}) — 발행을 계속합니다.` });
        return false;
      }
      logOperation({ kind: "publish", status: "failed", message: `세션 복구 실패 — 발행 배치 중단: ${sess.message}` });
      hooks.onNotice?.(`세션 복구 실패로 예약 등록 중단: ${sess.message}`);
      return true;
    }
    if (consecutive >= 3) {
      hooks.onNotice?.(`연속 실패 ${consecutive}회로 예약 등록 중단: 남은 예약은 유지합니다.`);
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
// 슬롯 경계는 `splitBodyForImages()`가 정한다 — **소제목이 아니라 분량**(400자)이다.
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

  const presentation = buildBodyPresentation(bodyMd);
  const requiredSections = [
    -1,
    ...presentation.flatMap((block) => block.afterImageSection != null && block.afterImageSection >= 0 ? [block.afterImageSection] : []),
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
  return presentation.map((block) => {
    const image = block.afterImageSection != null ? bySection.get(block.afterImageSection) : undefined;
    return { html: block.html, ...(image ? { after: [{ type: "image" as const, filePath: image }] } : {}) };
  });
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
