// 자동 운전(autopilot) 엔진 — 사람 개입 없이 하루 1회 발행 파이프라인을 끝까지 굴린다.
//
// 하루 한 번 도는 일:
//   ① 다음 발행일 빈자리만큼 준비분이 없으면 자동 추천(suggest)으로 queued 토픽 보충
//   ② queued 토픽 → 초안 + 썸네일 생성
//   ③ review → review_done 자동 승격(품질 게이트 통과분만)
//   ④ planAndPersistSchedules → runScheduledRegistrations 로 네이버 예약발행
//
// **몇 개를 만드는가는 하루 발행 건수(`daily_publish_count`) 하나가 정한다.** 다음 발행일의
// 빈자리 = 하루 건수 - 그날 이미 예약된 수이고(`nextPublishDayOpening()`), 거기서 아직 예약이
// 안 잡힌 준비분을 뺀 만큼만 새로 추천한다. 예: 하루 5건이고 내일 2건이 이미 예약돼 있으면
// 3건을 채운다. 자동 운전 전용 "최소 후보 수"를 따로 두던 시절에는 하루 건수와 그 값이
// 어긋나면 어느 쪽이 실제 발행량인지 알 수 없었다.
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
  setRunLog,
  startRunNow,
  updateRunProgress,
  type AutoRunLogLine,
  type AutoRunTrigger,
} from "./auto-run-history";
import { waitForJobFinal } from "./job-registry";
import { SUGGEST_CATEGORIES, categorySuggestWeight } from "./anthropic";
import { getMetricsSummary } from "./post-metrics";
import { reviewCompletionIssues } from "./topic-state";
import { startDraftGeneration } from "./draft-generation";
import { startImageGeneration } from "./image-generation";
import { nextPublishDayOpening, type NextPublishDayOpening } from "./scheduler";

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
  metricsCoverage: number;
  measuredPosts: number;
  publishedWithUrl: number;
  warnings: string[];
  nextSteps: string[];
  plan: AutopilotPlanStep[];
}

export interface AutopilotPlanStep {
  type: "suggest" | "draft-images" | "promote-review" | "publish" | "metrics";
  label: string;
  count: number;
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
  const metrics = getMetricsSummary();
  const publishedWithUrl = metrics.collectionStatus.publishedWithUrl;
  const measuredPosts = metrics.measuredPosts;
  const metricsCoverage = publishedWithUrl > 0 ? Math.round((measuredPosts / publishedWithUrl) * 100) : 0;
  const warnings: string[] = [];
  const plan: AutopilotPlanStep[] = [];

  if (isAutopilotRunning()) warnings.push("자동 실행이 이미 진행 중입니다.");
  if (runningPublishJob()) warnings.push("예약 등록 작업이 실행 중입니다.");
  if (runningNeighborJob()) warnings.push("이웃 자동화가 실행 중입니다.");
  if (publishedWithUrl > 0 && metricsCoverage < 30) warnings.push(`성과 수집 커버리지가 낮습니다(${metricsCoverage}%).`);

  const opening = nextPublishDayOpening();
  const ready = countUnscheduledCandidates();
  const suggestNeed = Math.max(0, opening.open - ready);
  plan.push({
    type: "metrics",
    label: "성과 상태 확인",
    count: measuredPosts,
    enabled: false,
    detail: `성과 커버리지 ${metricsCoverage}% (${measuredPosts}/${publishedWithUrl})`,
    warnings: metricsCoverage < 80 ? ["성과 수집 커버리지가 낮으면 주제 추천 정확도가 떨어집니다."] : [],
  });
  plan.push({
    type: "suggest",
    label: "주제 추천 보충",
    count: suggestNeed,
    enabled: suggestNeed > 0,
    detail: openingDetail(opening, ready, suggestNeed),
    warnings: [],
  });
  plan.push({
    type: "draft-images",
    label: "초안·이미지 생성",
    count: count("queued"),
    enabled: count("queued") > 0,
    detail: count("queued") > 0 ? "queued 주제를 순차 처리" : "대기 주제가 없습니다.",
    warnings: count("queued") > 3 ? ["여러 건 처리 시 이미지 생성 시간이 길 수 있습니다."] : [],
  });
  plan.push({
    type: "promote-review",
    label: "검토 자동 승격",
    count: count("review"),
    enabled: count("review") > 0,
    detail: "review 글을 review_done으로 승격 (품질 게이트 미달분은 보류)",
    warnings: [],
  });
  const publishCount = count("review_done") + count("review");
  plan.push({
    type: "publish",
    label: "예약 등록",
    count: publishCount,
    enabled: publishCount > 0,
    detail: "검토 완료 글을 네이버 예약 발행으로 등록",
    warnings: runningPublishJob() ? ["현재 예약 등록 작업이 실행 중입니다."] : [],
  });
  const nextSteps = plan.filter((step) => step.enabled).map((step) => `${step.label}${step.count > 0 ? ` ${step.count}건` : ""}`);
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
    metricsCoverage,
    measuredPosts,
    publishedWithUrl,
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

export function setAutopilotConfig(partial: Partial<AutopilotConfig>): AutopilotConfig {
  // 경계는 레지스트리에 있다. 여기서 클램프하지 않고 잘못된 값은 거부한다 —
  // 조용히 깎으면 UI에 표시된 값과 실제 동작이 달라진다.
  const patch: Record<string, unknown> = {};
  if (partial.enabled !== undefined) patch.autopilot_enabled = partial.enabled;
  if (partial.hour !== undefined) patch.autopilot_hour = Math.floor(partial.hour);
  const result = setSettingsChecked(patch);
  if (!result.ok) throw new Error(result.error);
  return getAutopilotConfig();
}

// "무엇을 근거로 이 개수인가"를 한 줄로. 미리보기와 실행 로그가 같은 문장을 쓴다 —
// 나중에 "왜 3개만 만들었지?"를 로그만 보고 답할 수 있어야 한다.
function openingDetail(opening: NextPublishDayOpening, ready: number, need: number): string {
  if (opening.day === null) return "조회 범위 안에 발행일이 없습니다(발행 설정 확인).";
  const base = `${opening.day} 하루 ${opening.capacity}건 중 ${opening.taken}건 예약됨 → 빈자리 ${opening.open}건, 준비된 글 ${ready}건`;
  return need > 0 ? `${base} → ${need}건 추천` : `${base} → 추천 없음`;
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
  options: { trigger?: AutoRunTrigger; scheduledAt?: string | null } = {}
) {
  // 목표 개수는 실행 시작 시점에 한 번 정한다 — 단계마다 다시 세면 ②에서 만든 글이
  // ①의 근거를 바꿔 로그와 실제 동작이 어긋난다.
  const opening = nextPublishDayOpening();
  const ready = countUnscheduledCandidates();
  const suggestNeed = Math.max(0, opening.open - ready);
  logOperation({
    kind: "publish",
    status: "started",
    message: `자동 운전 시작 (${openingDetail(opening, ready, suggestNeed)})`,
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
  const log: AutoRunLogLine[] = [];
  const note = (message: string) => {
    log.push({ at: nowClock(), message });
    setRunLog(historyId, log);
  };
  let hasFailures = false;
  let publishStageFailed = false;
  let published: PublishJobSummary | null = null;

  // ① 다음 발행일 빈자리만큼 준비분 채우기 ------------------------------------
  try {
    note(openingDetail(opening, ready, suggestNeed));
    if (suggestNeed > 0) {
      logOperation({
        kind: "publish",
        status: "progress",
        message: `자동 추천 ${suggestNeed}개 목표 (${openingDetail(opening, ready, suggestNeed)})`,
      });
      await runSuggest(suggestNeed);
    }
  } catch (err) {
    hasFailures = true;
    logFail("자동 추천", err);
    note(`자동 추천 실패: ${errText(err)}`);
  }

  // ② queued 토픽 → 초안 + 썸네일 생성 ---------------------------------------
  try {
    note("초안·썸네일 생성 시작");
    const failed = await generateQueuedDrafts();
    if (failed > 0) hasFailures = true;
    note(failed > 0 ? `초안·썸네일 생성 종료 (실패 ${failed}건)` : "초안·썸네일 생성 완료");
  } catch (err) {
    hasFailures = true;
    logFail("초안·썸네일 생성", err);
    note(`초안·썸네일 생성 실패: ${errText(err)}`);
  }

  // ③ 자동 검수: 품질 게이트 통과분만 review → review_done 승격 ---------------
  // 조건 없이 돈다. 자동 발행은 사람이 안 볼 때 도는 것이라 승격을 끌 수 있게 두면
  // 글은 계속 쌓이는데 발행은 0건인 상태가 조용히 이어진다.
  try {
    const { promoted, held } = promoteReviewToDone();
    if (promoted > 0 || held > 0) {
      note(`자동 검수: 승격 ${promoted}건${held > 0 ? `, 보류 ${held}건` : ""}`);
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
    note("예약발행 시작");
    const summary = await runPublishViaJob(historyId);
    published = summary;
    if (summary.failed > 0) hasFailures = true;
    note(`예약발행 종료: ${summary.total}건 중 ${summary.success}건 등록${summary.failed > 0 ? `, ${summary.failed}건 실패` : ""}`);
  } catch (err) {
    hasFailures = true;
    publishStageFailed = true;
    logFail("예약발행", err);
    note(`예약발행 실패: ${errText(err)}`);
  }

  logOperation({
    kind: "publish",
    status: hasFailures ? "warn" : "success",
    message: hasFailures ? "자동 운전 종료(일부 단계 실패)" : "자동 운전 종료",
  });

  // 발행 자체가 못 돌았으면 실패, 글은 나갔는데 어느 단계가 어긋났으면 warn이다. 둘을 합쳐
  // 실패로 적으면 나간 글이 실패로 보이고, 성공으로 적으면 실패가 사라진다.
  finishRun(historyId, {
    status: publishStageFailed ? "failed" : hasFailures ? "warn" : "success",
    counts: published
      ? { target: published.total, visited: null, done: published.success }
      : undefined,
    message: publishStageFailed
      ? "예약발행 단계가 실패했습니다."
      : hasFailures
        ? "일부 단계가 실패했습니다(로그 확인)."
        : null,
    log,
  });
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function nowClock(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(
    now.getSeconds()
  ).padStart(2, "0")}`;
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

// 아직 예약이 안 잡힌 준비분 — 다음 발행일의 빈자리를 채울 수 있는 글.
// `'scheduled'`를 제외한다: 그 글들은 이미 슬롯을 차지했고 빈자리 계산(하루 건수 - 예약된 수)에서
// 이미 빠져 있다. 여기서 또 세면 필요한 개수를 그만큼 적게 봐서 발행이 조용히 모자란다.
function countUnscheduledCandidates(): number {
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS cnt FROM topics
       WHERE status IN ('queued','drafting','thumbnailing','review','review_done')`
    )
    .get() as { cnt: number };
  return row.cnt;
}

// 자기 자신의 /api/topics/suggest를 호출해 queued 토픽을 보충.
// 카테고리별 추천은 라우트가 SUGGEST_CATEGORIES를 기본 대상으로 돌리므로,
// 여기서는 기준 개수(count)만 넘긴다.
async function runSuggest(need: number) {
  // 라우트는 count를 "가중치 1.0 기준 카테고리당 개수"로 해석하고, 카테고리별로
  // CATEGORY_SUGGEST_WEIGHTS를 곱해 배분한다. 그래서 카테고리 수가 아니라 가중치 합으로 나눈다.
  const totalWeight = SUGGEST_CATEGORIES.reduce((sum, cat) => sum + categorySuggestWeight(cat), 0);
  const per = Math.max(1, Math.ceil(need / Math.max(1, totalWeight)));
  const res = await selfFetch("/api/topics/suggest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ count: per }),
  });
  if (!res.ok) throw new Error(`suggest 실패: HTTP ${res.status} ${await safeText(res)}`);
  const data = (await res.json().catch(() => ({}))) as { added?: number };
  logOperation({
    kind: "publish",
    status: "progress",
    message: `자동 추천 완료: ${data.added ?? 0}개 토픽 추가`,
  });
}

// queued 토픽 각각에 대해 공통 generation service로 초안 → 이미지를 순차 생성.
async function generateQueuedDrafts(): Promise<number> {
  const topics = db()
    .prepare("SELECT id, title FROM topics WHERE status = 'queued' ORDER BY sort_order, id")
    .all() as { id: number; title: string }[];

  let failed = 0;
  for (const t of topics) {
    try {
      const draftJob = startDraftGeneration(t.id);
      if (!draftJob.ok) throw new Error(draftJob.error);
      await waitForGenerationJob(draftJob.job, 6 * 60 * 1000, `초안(토픽 ${t.id})`);
      // 초안이 끝나면 토픽은 thumbnailing 상태가 된다. 방금 만든 draft id를 찾는다.
      const draft = db()
        .prepare("SELECT id FROM drafts WHERE topic_id = ? ORDER BY id DESC LIMIT 1")
        .get(t.id) as { id: number } | undefined;
      if (!draft) {
        logFail(`썸네일(토픽 ${t.id})`, new Error("초안 row 없음 — 초안 생성이 실패했을 수 있음"));
        failed++;
        continue;
      }
      const imageJob = startImageGeneration(draft.id);
      if (!imageJob.ok) throw new Error(imageJob.error);
      await waitForGenerationJob(imageJob.job, 13 * 60 * 1000, `이미지(draft ${draft.id})`);
    } catch (err) {
      // 한 토픽이 실패해도 다음 토픽으로.
      logFail(`초안·썸네일(토픽 ${t.id})`, err);
      failed++;
      // 타임아웃 작업은 서버에서 계속 실행될 수 있으므로 다음 생성과 중첩하지 않는다.
      if (err instanceof GenerationTimeoutError) return failed;
    }
  }
  return failed;
}

// review 상태 토픽을 품질 게이트 통과분만 review_done으로 승격(gated 자동 검수).
// 과거에는 품질 무관 전건 승격이라 저품질 글이 무검수 발행됐다(2026-07 감사 P4).
// 게이트: overallScore ≥ 70, bad 체크 0건, safetyScore ≥ 80.
// 미달 글은 review에 남아 사람 검수를 기다린다 — 파이프라인은 통과분만으로 계속 돈다.
function promoteReviewToDone(): { promoted: number; held: number } {
  const rows = db()
    .prepare("SELECT id FROM topics WHERE status = 'review'")
    .all() as { id: number }[];

  const promote = db().prepare("UPDATE topics SET status = 'review_done' WHERE id = ? AND status = 'review'");
  let promoted = 0;
  for (const row of rows) {
    if (reviewCompletionIssues(row.id).length === 0) {
      promote.run(row.id);
      promoted++;
    }
  }
  return { promoted, held: rows.length - promoted };
}

// 예약 분배 + 네이버 예약발행을 publish-job 큐로 실행 — 수동 발행과 동시 실행을 차단.
// startPublishJob 내부가 planAndPersistSchedules + runScheduledRegistrations를 백그라운드로 돌리므로
// final 이벤트로 완주를 기다린다.
interface PublishJobSummary {
  success: number;
  failed: number;
  total: number;
}

function isPublishJobSummary(value: unknown): value is PublishJobSummary {
  return Boolean(
    value &&
    typeof value === "object" &&
    typeof (value as { success?: unknown }).success === "number" &&
    typeof (value as { failed?: unknown }).failed === "number" &&
    typeof (value as { total?: unknown }).total === "number"
  );
}

function runPublishViaJob(historyId: number): Promise<PublishJobSummary> {
  return new Promise((resolve, reject) => {
    // 이미 수동 발행이 돌고 있으면 그 job에 편승해 완주만 기다린다(이중 분배 방지).
    if (runningPublishJob()) {
      logOperation({ kind: "publish", status: "warn", message: "예약발행 양보 — 수동 발행이 이미 실행 중(완주 대기)" });
    }
    // historyId를 넘겨 진행 개수를 자동 운전 행에 적게 한다 — 발행 job이 자기 행을 따로 만들면
    // 현황판에 자동 운전 1회가 두 줄로 보인다.
    const result = startPublishJob({ historyId });
    if (!result.job) {
      reject(new Error(`다른 네이버 작업(${result.conflict ?? "자동화"}) 실행 중`));
      return;
    }
    logOperation({
      kind: "publish",
      status: "progress",
      message: result.created ? "자동 운전: 예약발행 시작" : "자동 운전: 진행 중 발행에 편승",
    });
    waitForJobFinal(result.job)
      .then((ev) => resolve(isPublishJobSummary(ev.data) ? ev.data : { success: 0, failed: 0, total: 0 }))
      .catch(reject);
    // job이 이미 종료 상태(이론상 드묾)면 finalEvent를 읽어 즉시 resolve.
    if (result.job.status !== "running" && result.job.finalEvent) {
      const data = result.job.finalEvent.data;
      resolve(isPublishJobSummary(data) ? data : { success: 0, failed: 0, total: 0 });
    }
  });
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

class GenerationTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GenerationTimeoutError";
  }
}
