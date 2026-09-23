// 자동 운전(autopilot) 엔진 — 사람 개입 없이 하루 1회 발행 파이프라인을 끝까지 굴린다.
//
// 하루 한 번 도는 일:
//   ① 다음 발행일 빈자리만큼 준비분이 없으면 자동 추천(suggest)으로 queued 토픽 보충
//   ② 이번 실행에서 선택한 queued 토픽만 초안 + 썸네일 생성
//   ③ review → review_done 자동 승격(품질 게이트 통과분만)
//   ④ planAndPersistSchedules → runScheduledRegistrations 로 네이버 예약발행
//
// **몇 개를 만드는가는 하루 발행 건수(`daily_publish_count`) 하나가 정한다.** 다음 발행일의
// 빈자리 = 하루 건수 - 그날 이미 예약된 수이고(`nextPublishDayOpening()`), 거기서 아직 예약이
// 안 잡힌 준비분을 뺀 만큼만 새로 추천한다. 예: 하루 5건이고 내일 2건이 이미 예약돼 있으면
// 3건을 채운다. 자동 운전 전용 "최소 후보 수"를 따로 두던 시절에는 하루 건수와 그 값이
// 어긋나면 어느 쪽이 실제 발행량인지 알 수 없었다.
// 생성·검토 단계의 글은 미완성도 자리를 남기고, 나머지 필요량만 queued에서 선택한다.
// 선택한 ID가 실패해도 다른 후보로 대체하지 않는다. 새 추천 ID도 남은 자리까지만 추가한다.
//
// **검수 승격은 조건 없이 한다.** 자동 발행은 사람이 안 볼 때 도는 것이라 review에 쌓아 두면
// "켜 뒀는데 아무것도 안 나가는" 상태가 조용히 생긴다. 다만 품질 게이트(reviewCompletionIssues)
// 미달분은 여전히 review에 남는다 — 승격이 무검사라는 뜻은 아니다.
//
// **글 업로드 파이프라인까지만 한다.** 하트·댓글·신청은 이웃 자동화 화면의 자동실행이
// 각자 맡는다(`neighbor-auto-run.ts`). 한때 여기서 발행 후 이웃 하트를 눌렀는데, 같은
// 자동화를 두 스케줄러가 돌릴 수 있으면 하루 두 번 도는 조합이 생긴다 — 이웃 활동에서
// 그건 개수 상한을 넘기는 길이다.
//
// 실행 모델은 이웃 자동실행 ticker와 같다:
//   - instrumentation.ts register()가 startAutopilotTicker()로 1분 간격 tick 시작(프로세스당 1개).
//   - tick마다 enabled면, 설정 시각이 지났고 오늘 아직 안 돌았으면 runAutopilotOnce 1회 실행.
//   - last_run_date를 시작 시점에 기록 → 실패해도 같은 날 무한 재시도하지 않는다.
//
// 주제 추천은 아직 자기 HTTP API를 호출하지만, 초안·이미지는 공통 generation 서비스를
// 직접 시작하고 job final을 기다린다. 수동 UI와 자동 운전이 같은 생성 경로를 사용한다.

import { db } from "./db";
import { getSetting, setSetting } from "./settings-store";
import { boolSetting, intSetting, setSettingsChecked } from "./settings";
import { localServerBaseUrl } from "./local-server";
import { logOperation } from "./operation-log";
import { runningNeighborJob } from "./neighbor-job";
import { startPublishJob, runningPublishJob } from "./publish-job";
import {
  finishRun,
  appendRunLog,
  startRunNow,
  updateRunProgress,
  type AutoRunTrigger,
} from "./auto-run-history";
import { waitForJobFinal, type Job } from "./job-registry";
import { SUGGEST_CATEGORIES, categorySuggestWeight } from "./anthropic";
import { prepareDraftForPublicationAsync } from "./content-repair";
import { recoverDraft, createRecoveryBudget, type RecoveryBudget } from "./draft-recovery";
import { startDraftGeneration as defaultStartDraftGeneration } from "./draft-generation";
import { startImageGeneration as defaultStartImageGeneration } from "./image-generation";
import { nextPublishDayOpening, type NextPublishDayOpening } from "./scheduler";
import { fillAutopilotSelection, planAutopilotProduction, type AutopilotProductionPlan } from "./autopilot-plan";

// ---------------------------------------------------------------------
// 설정 (설정 레지스트리의 autopilot_* 키)
// ---------------------------------------------------------------------

export interface AutopilotConfig {
  enabled: boolean; // 자동 운전 on/off
  hour: number; // 실행 시각(시, 로컬). 분은 0 고정 — 하루 1회면 충분.
}

export interface AutopilotPreview {
  running: boolean;
  publishCandidates: number;
  queued: number;
  review: number;
  reviewDone: number;
  scheduled: number;
  // 이번 실행이 몇 개를 목표로 하는지의 근거. 하루 건수는 발행 설정에서 오고, 빈자리는
  // 다음 발행일에 이미 잡힌 예약을 뺀 수다.
  dailyPublishCount: number;
  nextPublishDay: string | null;
  nextDayTaken: number;
  nextDayOpen: number;
  selectedQueuedIds: number[];
  newRecommendationUpperBound: number;
  pipelineReserved: number;
  recoveryLimit: number;
  pendingRegistrations: number;
  registerPerRun: number;
  warnings: string[];
  nextSteps: string[];
  plan: AutopilotPlanStep[];
}

export interface AutopilotPlanStep {
  type: "suggest" | "draft-images" | "promote-review" | "publish";
  label: string;
  count: number; // 현재 입력으로 가능한 처리 상한이며 성공·승격을 보장하는 개수가 아니다.
  enabled: boolean;
  detail: string;
  warnings: string[];
}

// autopilot_* 키의 기본값·경계는 설정 레지스트리에 있다(internal: true — 설정 화면에는
// 노출하지 않고 자동 운전 패널에서 다룬다). 여기 있던 KEYS·DEFAULTS·getRaw는
// settings 테이블을 직접 SELECT하는 네 번째 사본이었다.
const LAST_RUN_DATE_KEY = "autopilot_last_run_date"; // 하루 1회 가드

export function getAutopilotConfig(): AutopilotConfig {
  return {
    enabled: boolSetting("autopilot_enabled"),
    hour: intSetting("autopilot_hour"),
  };
}

export function isAutopilotRunning(): boolean {
  return Boolean(globalThis.__autopilotRunning__);
}

// 설정을 인자로 받지 않는다 — 미리보기가 보는 값(하루 발행 건수·다음 발행일 예약 수)은
// 자동 운전 설정이 아니라 발행 설정과 예약 표에서 온다.
export function getAutopilotPreview(): AutopilotPreview {
  const conn = db();
  const counts = conn
    .prepare(
      `SELECT status, COUNT(*) AS cnt
       FROM topics
       WHERE status IN ('queued','drafting','thumbnailing','review','review_done','scheduled')
       GROUP BY status`
    )
    .all() as { status: string; cnt: number }[];
  const count = (status: string) => counts.find((row) => row.status === status)?.cnt ?? 0;
  const publishCandidates = countPublishCandidates();
  const warnings: string[] = [];
  const plan: AutopilotPlanStep[] = [];

  if (isAutopilotRunning()) warnings.push("자동 실행이 이미 진행 중입니다.");
  if (runningPublishJob()) warnings.push("예약 등록 작업이 실행 중입니다.");
  if (runningNeighborJob()) warnings.push("이웃 자동화가 실행 중입니다.");

  const opening = nextPublishDayOpening();
  const production = loadProductionPlan(opening.open);
  const { suggestNeed } = production;
  const pendingRegistrations = (conn.prepare("SELECT COUNT(*) AS cnt FROM publish_schedules WHERE status = 'pending'").get() as { cnt: number }).cnt;
  const registerPerRun = intSetting("publish_register_per_run");
  const recoveryLimit = intSetting("recovery_per_run");
  const promotionUpperBound = count("review") + production.productionNeed;
  plan.push({
    type: "suggest",
    label: "주제 추천 보충",
    count: suggestNeed,
    enabled: suggestNeed > 0,
    detail: openingDetail(opening, production),
    warnings: [],
  });
  plan.push({
    type: "draft-images",
    label: "초안·이미지 생성",
    count: production.productionNeed,
    enabled: production.productionNeed > 0,
    detail: `기존 대기 ${production.selectedIds.length}건 선택, 새 추천에서 최대 ${suggestNeed}건 추가, 대기 ${production.deferred}건은 다음 실행으로 넘김`,
    warnings: suggestNeed > 0 ? ["새 추천 채택 수에 따라 실제 생성 수는 줄어들 수 있습니다."] : [],
  });
  plan.push({
    type: "promote-review",
    label: "검토 자동 승격",
    count: promotionUpperBound,
    enabled: promotionUpperBound > 0,
    detail: `현재 검토 ${count("review")}건과 이번 생성 완료분 중 원문·금지 표현·이미지 검사를 통과한 글만 승격. 자동 복구는 생성·검토·발행 합쳐 실행당 최대 ${recoveryLimit}편`,
    warnings: [],
  });
  // 다음 날 빈자리는 제작 예산이지 등록 상한이 아니다. 기존 pending은 하루 0건이어도 처리한다.
  const newRegistrationUpperBound = opening.capacity > 0 && opening.day !== null
    ? count("review_done") + promotionUpperBound : 0;
  const publishCount = Math.min(registerPerRun, pendingRegistrations + newRegistrationUpperBound);
  plan.push({
    type: "publish",
    label: "예약 등록",
    count: publishCount,
    enabled: publishCount > 0,
    detail: `기존 미등록 예약 ${pendingRegistrations}건과 검사·슬롯 배정을 통과한 글을 합쳐 실행당 최대 ${registerPerRun}건 처리. 실제 등록 수는 검사·계정 상태에 따라 줄며, 상한 초과 예약은 다음 실행에 남음`,
    warnings: runningPublishJob() ? ["현재 예약 등록 작업이 실행 중입니다."] : [],
  });
  const nextSteps = plan.filter((step) => step.enabled).map((step) => `${step.label} 최대 ${step.count}건`);
  if (nextSteps.length === 0) nextSteps.push("현재 즉시 처리할 작업이 적습니다. 후보 보충 조건만 확인합니다.");

  return {
    running: isAutopilotRunning(),
    publishCandidates,
    queued: count("queued"),
    review: count("review"),
    reviewDone: count("review_done"),
    scheduled: count("scheduled"),
    dailyPublishCount: opening.capacity,
    nextPublishDay: opening.day,
    nextDayTaken: opening.taken,
    nextDayOpen: opening.open,
    selectedQueuedIds: production.selectedIds,
    newRecommendationUpperBound: suggestNeed,
    pipelineReserved: production.pipelineReserved,
    recoveryLimit,
    pendingRegistrations,
    registerPerRun,
    warnings,
    nextSteps,
    plan,
  };
}

export function startAutopilotRunInBackground(): { started: boolean; message?: string } {
  if (globalThis.__autopilotRunning__) return { started: false, message: "자동 실행이 이미 진행 중입니다." };
  globalThis.__autopilotRunning__ = true;
  runAutopilotOnce({ trigger: "manual" })
    .catch((e) => console.warn("[autopilot] manual run 실패", e))
    .finally(() => {
      globalThis.__autopilotRunning__ = false;
    });
  return { started: true };
}

export class AutopilotConfigError extends Error {}

export function setAutopilotConfig(partial: unknown): AutopilotConfig {
  // 경계는 레지스트리에 있다. 여기서 클램프하지 않고 잘못된 값은 거부한다 —
  // 조용히 깎으면 UI에 표시된 값과 실제 동작이 달라진다.
  const patch: Record<string, unknown> = {};
  if (!partial || typeof partial !== "object" || Array.isArray(partial)) {
    throw new AutopilotConfigError("설정은 JSON 객체여야 합니다.");
  }
  const input = partial as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "enabled" && key !== "hour")) {
    throw new AutopilotConfigError("enabled와 hour만 변경할 수 있습니다.");
  }
  if (Object.hasOwn(input, "enabled")) {
    if (typeof input.enabled !== "boolean") throw new AutopilotConfigError("enabled는 boolean이어야 합니다.");
    patch.autopilot_enabled = input.enabled;
  }
  if (Object.hasOwn(input, "hour")) {
    if (typeof input.hour !== "number" || !Number.isInteger(input.hour) || input.hour < 0 || input.hour > 23) {
      throw new AutopilotConfigError("hour는 0~23 사이의 정수여야 합니다.");
    }
    patch.autopilot_hour = input.hour;
  }
  const result = setSettingsChecked(patch);
  if (!result.ok) throw new AutopilotConfigError(result.error);
  return getAutopilotConfig();
}

// "무엇을 근거로 이 개수인가"를 한 줄로. 미리보기와 실행 로그가 같은 문장을 쓴다 —
// 나중에 "왜 3개만 만들었지?"를 로그만 보고 답할 수 있어야 한다.
function openingDetail(opening: NextPublishDayOpening, production: AutopilotProductionPlan): string {
  if (opening.day === null) return "조회 범위 안에 발행일이 없습니다(발행 설정 확인).";
  const base = `${opening.day} 하루 ${opening.capacity}건 중 ${opening.taken}건 예약됨 → 빈자리 ${opening.open}건, 생성·검토 단계 글(완료 포함) ${production.pipelineReserved}건, 대기 중 ${production.selectedIds.length}건 선택`;
  return `${base} → 최대 ${production.productionNeed}건 생성, ${production.suggestNeed}건 추천, 대기 ${production.deferred}건 이월`;
}

// ---------------------------------------------------------------------
// 실행 엔진
// ---------------------------------------------------------------------

declare global {
  // dev hot-reload에도 tick 루프/실행 중 플래그가 중복 생성되지 않도록 globalThis에 보관.
  var __autopilotTimer__: NodeJS.Timeout | undefined;
  var __autopilotRunning__: boolean | undefined;
}

export function startAutopilotTicker() {
  if (globalThis.__autopilotTimer__) return;
  // 주기는 이웃 자동실행 티커와 같은 설정값(routine_tick_sec)을 쓴다 — 둘은 같은 성격의 확인 루프고
  // 따로 두면 "왜 하나는 반응이 느린가"를 설명할 수 없다. unref로 프로세스 종료를 막지 않는다.
  const tickSec = intSetting("routine_tick_sec");
  const timer = setInterval(() => {
    tickAutopilot().catch((err) => {
      console.warn("[autopilot] tick 실패", err);
    });
  }, tickSec * 1000);
  timer.unref?.();
  globalThis.__autopilotTimer__ = timer;
  console.log(`[autopilot] 자동 운전 ticker 시작 (${tickSec}초 간격)`);
}

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function tickAutopilot() {
  const cfg = getAutopilotConfig();
  if (!cfg.enabled) return;

  const today = todayLocal();
  if (getSetting(LAST_RUN_DATE_KEY) === today) return; // 오늘 이미 돌았음.

  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  if (nowMinutes < cfg.hour * 60) return; // 설정 시각 전.

  // 한 tick에 한 번만, 그리고 같은 프로세스에서 중복 진입 방지.
  if (globalThis.__autopilotRunning__) return;

  // 완주 여부와 무관하게 시작 시점에 기록 — 실패해도 같은 날 무한 재시도하지 않는다.
  setSetting(LAST_RUN_DATE_KEY, today);
  globalThis.__autopilotRunning__ = true;
  try {
    await runAutopilotOnce({ trigger: "auto", scheduledAt: `${String(cfg.hour).padStart(2, "0")}:00` });
  } finally {
    globalThis.__autopilotRunning__ = false;
  }
}

// 발행 파이프라인을 한 번 끝까지 굴린다. 각 단계는 독립 try/catch — 한 단계가 실패해도 다음으로.
//
// 실행 1회 = `auto_run_history`의 'publish' 행 1개. 현황판이 이웃 자동화와 같은 목록에 글 발행을
// 세우려면 시작·완료 시각이 한 행에 있어야 한다(operation_logs는 시작과 완료가 별개 행이라
// 한 쌍으로 묶을 키가 없다). 단계 로그도 그 행에 그때그때 적는다 — 자동 운전은 한 시간을 넘길 수
// 있고 job 레지스트리에는 단계별 job이 따로 생기므로, 안 적으면 화면에 "진행 중"만 남는다.
export async function runAutopilotOnce(
  options: { trigger?: AutoRunTrigger; scheduledAt?: string | null } = {},
  // 격리 테스트는 외부 작업을 모두 주입하고 실제 계획·이력 경로만 검증한다.
  { suggest = runSuggest, generate = generateQueuedDrafts, recover = recoverDraft,
    promote = promoteReviewToDone, publish = runPublishJobAndWait } = {}
) {
  // 목표 개수는 실행 시작 시점에 한 번 정한다 — 단계마다 다시 세면 ②에서 만든 글이
  // ①의 근거를 바꿔 로그와 실제 동작이 어긋난다.
  const opening = nextPublishDayOpening();
  const production = loadProductionPlan(opening.open);
  const { suggestNeed } = production;
  let selectedIds = production.selectedIds;
  const recoveryBudget = createRecoveryBudget(intSetting("recovery_per_run"));
  const recoveryIds = db().prepare(`SELECT d.id FROM drafts d JOIN topics t ON t.id=d.topic_id
    WHERE t.status='review' AND d.id=(SELECT MAX(latest.id) FROM drafts latest WHERE latest.topic_id=t.id)
    ORDER BY t.sort_order,t.id`).all() as { id: number }[];
  logOperation({
    kind: "publish",
    status: "started",
    message: `자동 운전 시작 (${openingDetail(opening, production)})`,
  });
  // trigger 기본값은 "manual"이다 — 라벨일 뿐이라 가드가 걸리진 않지만, 빼먹은 호출부가
  // "자동으로 돌았다"로 보이는 것보다 "직접 실행"으로 보이는 쪽이 사실에 가깝다.
  const historyId = startRunNow({
    kind: "publish",
    trigger: options.trigger ?? "manual",
    scheduledAt: options.scheduledAt ?? null,
  });
  // 목표 개수를 시작 시점에 적어 둔다 — 추천·생성 단계가 수십 분이라, 안 적으면 현황판에
  // "발행 0개"만 뜬다. 발행 단계에서 실제 분배 수(plan.scheduled)로 덮어쓴다.
  updateRunProgress(historyId, { target: opening.open, done: 0 });
  const note = (message: string) => {
    appendRunLog(historyId, message);
  };
  let hasFailures = false;
  let publishStageFailed = false;
  let publishOutcome: PublishJobOutcome | null = null;
  let published: PublishJobSummary | null = null;

  // ① 다음 발행일 빈자리만큼 준비분 채우기 ------------------------------------
  try {
    note(openingDetail(opening, production));
    if (suggestNeed > 0) {
      logOperation({
        kind: "publish",
        status: "progress",
        message: `자동 추천 ${suggestNeed}개 목표 (${openingDetail(opening, production)})`,
      });
      selectedIds = fillAutopilotSelection(production, await suggest(suggestNeed));
    }
  } catch (err) {
    hasFailures = true;
    logFail("자동 추천", err);
    note(`자동 추천 실패: ${errText(err)}`);
  }

  // ② queued 토픽 → 초안 + 썸네일 생성 ---------------------------------------
  try {
    note(`초안·이미지 생성 대상 ${selectedIds.length}건 (토픽: ${selectedIds.join(", ") || "없음"})`);
    let evidenceHeld = 0;
    const failed = await generate(selectedIds, { recoveryBudget, onHeld: (id, reasons) => {
      evidenceHeld++;
      note(`작성·이미지 확인 보류(토픽 ${id}): ${reasons.join(" / ")}`);
    } });
    if (failed > 0 || evidenceHeld > 0) hasFailures = true;
    note(`초안·이미지 생성 종료: 실패 ${failed}건, 확인 보류 ${evidenceHeld}건`);
  } catch (err) {
    hasFailures = true;
    logFail("초안·이미지 생성", err);
    note(`초안·이미지 생성 실패: ${errText(err)}`);
    if (err instanceof GenerationTimeoutError) {
      finishRun(historyId, { status: "failed", message: "생성 작업의 종료를 확인하지 못해 승격·발행을 진행하지 않았습니다." });
      return;
    }
  }

  // ③ 자동 검수: 품질 게이트 통과분만 review → review_done 승격 ---------------
  // 조건 없이 돈다. 자동 발행은 사람이 안 볼 때 도는 것이라 승격을 끌 수 있게 두면
  // 글은 계속 쌓이는데 발행은 0건인 상태가 조용히 이어진다.
  try {
    for (const draft of recoveryIds) {
      const result = await recover(draft.id, { budget: recoveryBudget,
        onStep: (message) => note(`기존 초안 #${draft.id} 자동 복구: ${message}`) });
      if (result.recovered && result.status === "ready") note(`기존 초안 #${draft.id} 복구 완료`);
      else if (result.status !== "ready") note(`기존 초안 #${draft.id}: ${result.reasons.join(" / ")}`);
    }
    const { promoted, held, repaired } = await promote();
    if (held > 0) hasFailures = true;
    if (promoted > 0 || held > 0) {
      note(`자동 검수: 승격 ${promoted}건(문구 교정 ${repaired}건)${held > 0 ? `, 보류 ${held}건` : ""}`);
      logOperation({
        kind: "publish",
        status: held > 0 ? "warn" : "progress",
        message: `자동 검수: 승격 ${promoted}건${held > 0 ? `, 품질 게이트 보류 ${held}건(사람 검수 필요)` : ""}`,
      });
    }
  } catch (err) {
    hasFailures = true;
    logFail("검수 자동 승격", err);
    note(`검수 자동 승격 실패: ${errText(err)}`);
  }

  // ④ 예약 분배 + 네이버 예약발행 -------------------------------------------
  // 수동 발행(헤더 '발행' 버튼)과 같은 publish-job 큐를 타게 해 동시 실행을 차단한다.
  // 직접 planAndPersistSchedules/runScheduledRegistrations를 호출하면 사용자 발행과
  // 같은 슬롯을 두 Playwright가 동시에 등록해 세션 충돌·봇 판정 위험이 있다.
  try {
    note("예약 등록 시작");
    publishOutcome = await publish(historyId, recoveryBudget);
    published = publishOutcome.summary;
    publishStageFailed = publishOutcome.status === "error";
    if (publishOutcome.status !== "done") hasFailures = true;
    if (published) {
      if (published.failed > 0 || (published.held ?? 0) > 0 || (published.remaining ?? 0) > 0) hasFailures = true;
      note(`예약 등록 종료: ${published.total}건 중 ${published.success}건 등록(자동 교정 ${published.repaired ?? 0}건), 보류 ${published.held ?? 0}건, 실패 ${published.failed}건, 상한 초과 이월 ${published.deferred ?? 0}건, 선택 후 미처리 ${published.remaining ?? 0}건, 예약 배정 전 대기 ${published.preparationRemaining ?? 0}건`);
    }
    if (publishOutcome.reason) note(publishOutcome.reason);
  } catch (err) {
    hasFailures = true;
    publishStageFailed = true;
    logFail("예약발행", err);
    note(`예약발행 실패: ${errText(err)}`);
  }

  logOperation({
    kind: "publish",
    status: publishOutcome?.status === "cancelled" ? "cancelled" : hasFailures ? "warn" : "success",
    message: publishOutcome?.reason ?? (hasFailures ? "자동 운전 종료(보류·실패 있음)" : "자동 운전 종료"),
  });

  // 발행 자체가 못 돌았으면 실패, 글은 나갔는데 어느 단계가 어긋났으면 warn이다. 둘을 합쳐
  // 실패로 적으면 나간 글이 실패로 보이고, 성공으로 적으면 실패가 사라진다.
  finishRun(historyId, {
    status: publishOutcome?.status === "cancelled" ? "cancelled"
      : publishStageFailed && !published?.success ? "failed" : hasFailures ? "warn" : "success",
    counts: published
      ? { target: published.total, visited: null, done: published.success }
      : publishOutcome?.status === "deferred" ? { target: 0, visited: null, done: 0 } : undefined,
    message: publishOutcome?.reason ?? (publishStageFailed
      ? "예약발행 단계가 실패했습니다."
      : hasFailures
        ? "보류·미처리 또는 실패가 있습니다(로그 확인)."
        : null),
  });
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function logFail(stage: string, err: unknown) {
  logOperation({
    kind: "publish",
    status: "failed",
    message: `자동 운전 단계 실패(${stage}): ${errText(err)}`,
  });
}

// ---------------------------------------------------------------------
// 단계 구현
// ---------------------------------------------------------------------

// "발행 후보" = 발행 파이프라인에 이미 올라가 있어 곧 나갈 글.
// scheduler는 review_done을 슬롯에 분배하므로, 그 직전 단계들(초안 생성 중 포함)과
// queued까지 합산해 "지금 굴릴 거리가 충분한가"를 본다.
function countPublishCandidates(): number {
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS cnt FROM topics
       WHERE status IN ('queued','drafting','thumbnailing','review','review_done','scheduled')`
    )
    .get() as { cnt: number };
  return row.cnt;
}

function loadProductionPlan(open: number): AutopilotProductionPlan {
  const topics = db()
    .prepare(
      `SELECT id, status FROM topics
       WHERE status IN ('queued','drafting','thumbnailing','review','review_done')
       ORDER BY sort_order, id`
    )
    .all() as { id: number; status: string }[];
  return planAutopilotProduction(open, topics);
}

// 자기 자신의 /api/topics/suggest를 호출해 queued 토픽을 보충.
// 카테고리별 추천은 라우트가 SUGGEST_CATEGORIES를 기본 대상으로 돌리므로,
// count는 탐색량이고 totalLimit는 최종 저장 상한이다.
async function runSuggest(need: number): Promise<number[]> {
  // 라우트는 count를 "가중치 1.0 기준 카테고리당 개수"로 해석하고, 카테고리별로
  // CATEGORY_SUGGEST_WEIGHTS를 곱해 배분한다. 그래서 카테고리 수가 아니라 가중치 합으로 나눈다.
  const totalWeight = SUGGEST_CATEGORIES.reduce((sum, cat) => sum + categorySuggestWeight(cat), 0);
  const per = Math.max(1, Math.ceil(need / Math.max(1, totalWeight)));
  const res = await selfFetch("/api/topics/suggest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ count: per, totalLimit: need }),
  });
  if (!res.ok) throw new Error(`suggest 실패: HTTP ${res.status} ${await safeText(res)}`);
  const data = await res.json() as { ids?: unknown };
  if (!Array.isArray(data.ids) || !data.ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new Error("suggest 응답에 유효한 토픽 ID 목록이 없습니다.");
  }
  const ids = [...new Set(data.ids as number[])];
  logOperation({
    kind: "publish",
    status: "progress",
    message: `자동 추천 완료: ${ids.length}개 토픽 추가`,
  });
  return ids;
}

// 실행 시작 때 선택한 ID만 처리한다. 의존 함수는 테스트에서 실제 생성 없이 호출 범위를 검증한다.
export function generationWaitLimitMs(): number {
  const collection = (intSetting("evidence_query_limit") + intSetting("evidence_source_limit")) *
    intSetting("evidence_fetch_attempts") * intSetting("evidence_timeout_sec") * 1000;
  const recovery = intSetting("recovery_per_run") > 0
    ? (intSetting("recovery_collect_max_attempts") + intSetting("recovery_write_max_attempts") + intSetting("recovery_images_max_attempts")) *
      intSetting("recovery_attempt_timeout_min") * 60_000 : 0;
  // 기존 작성 대기에 원문 수집과 원인별 복구의 설정 상한을 더한다. 복구 중인데 6분만 기다리지 않는다.
  return 6 * 60_000 + collection + recovery;
}

export async function generateQueuedDrafts(
  selectedIds: readonly number[],
  {
    startDraftGeneration = defaultStartDraftGeneration,
    startImageGeneration = defaultStartImageGeneration,
    wait = waitForGenerationJob,
    loadQueued = (id: number) => db().prepare("SELECT id FROM topics WHERE id = ? AND status = 'queued'").get(id) as { id: number } | undefined,
    loadDraft = (topicId: number) => db().prepare("SELECT id FROM drafts WHERE topic_id = ? ORDER BY id DESC LIMIT 1").get(topicId) as { id: number } | undefined,
    reportFailure = logFail,
    recoveryBudget = undefined as RecoveryBudget | undefined,
    recover = recoverDraft,
    generationTimeout = generationWaitLimitMs,
    onHeld = (topicId: number, reasons: string[]) => logOperation({ kind: "draft", status: "warn", topicId,
      message: "원문 근거 확인 대기: 이미지 생성을 시작하지 않습니다.", detail: { reasons } }),
  } = {}
): Promise<number> {
  let failed = 0;
  for (const id of new Set(selectedIds)) {
    let activeJob: Job | undefined;
    try {
      // 사람이 먼저 상태를 바꿨으면 건너뛴다. 다른 대기 글로 대신 채우지 않는다.
      const t = loadQueued(id);
      if (!t) continue;
      const draftJob = startDraftGeneration(t.id, { recoveryBudget, recover });
      if (!draftJob.ok) throw new Error(draftJob.error);
      activeJob = draftJob.job;
      await wait(draftJob.job, generationTimeout(), `초안·복구(토픽 ${t.id})`);
      const outcome = draftJob.job.finalEvent?.data as { held?: boolean; reasons?: string[]; imagesReady?: boolean } | undefined;
      if (outcome?.held) {
        onHeld(t.id, outcome.reasons ?? ["원문 근거 확인이 필요합니다."]);
        continue;
      }
      if (outcome?.imagesReady) continue;
      // 초안이 끝나면 토픽은 thumbnailing 상태가 된다. 방금 만든 draft id를 찾는다.
      const draft = loadDraft(t.id);
      if (!draft) {
        reportFailure(`썸네일(토픽 ${t.id})`, new Error("초안 row 없음 — 초안 생성이 실패했을 수 있음"));
        failed++;
        continue;
      }
      let imageJob: ReturnType<typeof startImageGeneration> | undefined;
      try {
        imageJob = startImageGeneration(draft.id);
        if (!imageJob.ok) throw new Error(imageJob.error);
        activeJob = imageJob.job;
        await wait(imageJob.job, 13 * 60 * 1000, `이미지(draft ${draft.id})`);
        await imageJob.job.meta.completion;
        const result = imageJob.job.finalEvent?.data as { outcome?: string } | undefined;
        if (result?.outcome === "partial" || result?.outcome === "error") throw new Error("이미지 일부를 준비하지 못했습니다.");
      } catch (error) {
        if (error instanceof GenerationTimeoutError) throw error;
        if (imageJob?.ok) await imageJob.job.meta.completion;
        const recovery = await recover(draft.id, { budget: recoveryBudget });
        if (recovery.status !== "ready") throw error;
      }
    } catch (err) {
      // 한 토픽이 실패해도 다음 토픽으로.
      reportFailure(`초안·썸네일(토픽 ${id})`, err);
      failed++;
      // 타임아웃 작업은 서버에서 계속 실행될 수 있으므로 다음 생성과 중첩하지 않는다.
      if (err instanceof GenerationTimeoutError) {
        (activeJob?.meta.abort as AbortController | undefined)?.abort();
        activeJob?.abort?.abort();
        throw err;
      }
    }
  }
  return failed;
}

// review 상태 토픽을 품질 게이트 통과분만 review_done으로 승격(gated 자동 검수).
// 미달 글은 review에 남아 사람 검수를 기다린다 — 파이프라인은 통과분만으로 계속 돈다.
export async function promoteReviewToDone(): Promise<{ promoted: number; held: number; repaired: number }> {
  const rows = db()
    .prepare(`SELECT t.id, (SELECT MAX(d.id) FROM drafts d WHERE d.topic_id=t.id) AS draft_id
      FROM topics t WHERE t.status = 'review'`)
    .all() as { id: number; draft_id: number | null }[];

  const promote = db().prepare("UPDATE topics SET status = 'review_done' WHERE id = ? AND status = 'review'");
  let promoted = 0;
  let repaired = 0;
  for (const row of rows) {
    let result;
    try { result = await prepareDraftForPublicationAsync(row.draft_id ?? 0); }
    catch (error) { result = { status: "held", reasons: [error instanceof Error ? error.message : String(error)] }; }
    if (result.status === "ready" || result.status === "repaired") {
      promote.run(row.id);
      promoted++;
      if (result.status === "repaired") repaired++;
    } else {
      logOperation({
        kind: "publish",
        status: "warn",
        topicId: row.id,
        message: `자동 검수 보류(토픽 ${row.id}): ${result.reasons.join(" / ")}`,
        detail: { issues: result.reasons },
      });
    }
  }
  return { promoted, held: rows.length - promoted, repaired };
}

// 예약 분배 + 네이버 예약발행을 publish-job 큐로 실행 — 수동 발행과 동시 실행을 차단.
// startPublishJob 내부가 planAndPersistSchedules + runScheduledRegistrations를 백그라운드로 돌리므로
// final 이벤트로 완주를 기다린다.
interface PublishJobSummary {
  success: number;
  failed: number;
  total: number;
  held?: number;
  repaired?: number;
  deferred?: number;
  remaining?: number;
  preparationRemaining?: number;
}

function isPublishJobSummary(value: unknown): value is PublishJobSummary {
  return Boolean(
    value &&
    typeof value === "object" &&
    ["success", "failed", "total"].every((key) => {
      const count = (value as Record<string, unknown>)[key];
      return typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
    })
  );
}

export interface PublishJobOutcome {
  status: "done" | "error" | "cancelled" | "deferred";
  summary: PublishJobSummary | null;
  reason?: string;
}

export async function runPublishJobAndWait(
  historyId: number,
  recoveryBudget: RecoveryBudget,
  { start = startPublishJob, wait = waitForJobFinal } = {}
): Promise<PublishJobOutcome> {
  const result = start({ historyId, recoveryBudget });
  // 다른 실행이 소유한 job에는 구독도 하지 않는다. 그 실행의 등록 수는 우리 성과가 아니다.
  if (!result.created) return { status: "deferred", summary: null,
    reason: `예약 등록 이월: 다른 네이버 작업(${result.conflict ?? "예약 등록"})이 실행 중입니다. 이번 자동 운전에서는 등록하지 않았습니다.` };
  if (!result.job) return { status: "error", summary: null, reason: "발행 작업을 확인할 수 없습니다." };
  const event = await wait(result.job, { rejectOnCancel: false, rejectOnError: false });
  const payload = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : {};
  // 기존 done은 요약 자체, 취소·오류는 { summary }를 보낸다. 두 실제 종료 계약을 모두 읽는다.
  const summary = isPublishJobSummary(payload.summary) ? payload.summary : isPublishJobSummary(payload) ? payload : null;
  const status = result.job.status === "cancelled" || event.type === "cancelled" ? "cancelled"
    : result.job.status === "error" || event.type === "error" ? "error" : "done";
  const reason = typeof payload.message === "string" && payload.message.trim() ? payload.message : undefined;
  if (status === "done" && !summary) return { status: "error", summary: null, reason: "발행 종료 요약을 확인할 수 없습니다." };
  return { status, summary, reason: reason ?? (status === "cancelled" ? "예약 등록이 취소되었습니다."
    : status === "error" ? "예약 등록 중 오류가 발생했습니다." : undefined) };
}

// ---------------------------------------------------------------------
// 서버 자기호출 헬퍼
// ---------------------------------------------------------------------

function selfFetch(pathname: string, init?: RequestInit): Promise<Response> {
  return fetch(`${localServerBaseUrl()}${pathname}`, init);
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 200);
  } catch {
    return "";
  }
}

async function waitForGenerationJob(job: import("./job-registry").Job, timeoutMs: number, label: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      waitForJobFinal(job),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new GenerationTimeoutError(`${label} 작업 타임아웃(${timeoutMs}ms)`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class GenerationTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GenerationTimeoutError";
  }
}
