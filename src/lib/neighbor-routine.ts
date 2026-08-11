// 이웃 자동화 일일 루틴 — "매일 HH:MM에 [하트 20 → 신청 30 → 댓글 10]" 식의 자동 실행.
//
// 실행 모델:
//   - instrumentation.ts의 register()가 1분 간격 tick을 시작한다 (서버 프로세스당 1개).
//   - tick마다 enabled 루틴 중 실행 시각이 지났고 오늘 아직 안 돈 것을 찾아 순서대로 직렬 실행.
//   - 단계 실행은 startNeighborJob을 그대로 사용 — 수동 실행과 동일한 가드(동시 1개)·이력·로그를 탄다.
//   - 다른 자동화가 돌고 있으면 그 tick은 건너뛰고 다음 tick에 재시도 (last_run_date는 완주 후 기록).
//
// steps JSON 스키마: [{ kind: NeighborJobKind, params: {...} }]
//   params는 각 라우트 body와 동일한 형태. keyword가 비어 있으면 실행 시점에
//   /api/neighbors/keywords 로직(트렌드 풀)에서 자동으로 하나 뽑는다.

import { db } from "./db";
import { boolSetting, intSetting } from "./settings";
import { emitProgress, waitForJobFinal, type NeighborJobKind } from "./job-registry";
import { kindLabel, runningNeighborJob, startNeighborJob } from "./neighbor-job";
import { logOperation } from "./operation-log";
import { runNeighborRequests } from "./naver-neighbor";
import { runNeighborFeedLikes } from "./naver-neighbor-like";
import { runSearchLikes } from "./naver-search-like";
import { runNeighborComments } from "./naver-neighbor-comment";
import { runSearchComments } from "./naver-search-comment";

export interface RoutineStep {
  kind: NeighborJobKind;
  params: Record<string, unknown>;
}

export interface NeighborRoutine {
  id: number;
  run_at_hour: number;
  run_at_minute: number;
  steps: RoutineStep[];
  enabled: boolean;
  last_run_date: string | null;
}

export function listRoutines(): NeighborRoutine[] {
  const rows = db()
    .prepare("SELECT id, run_at_hour, run_at_minute, steps, enabled, last_run_date FROM neighbor_routines ORDER BY run_at_hour, run_at_minute")
    .all() as { id: number; run_at_hour: number; run_at_minute: number; steps: string; enabled: number; last_run_date: string | null }[];
  return rows.map((r) => ({
    id: r.id,
    run_at_hour: r.run_at_hour,
    run_at_minute: r.run_at_minute,
    steps: safeParseSteps(r.steps),
    enabled: Boolean(r.enabled),
    last_run_date: r.last_run_date,
  }));
}

function safeParseSteps(json: string): RoutineStep[] {
  try {
    const parsed = JSON.parse(json) as RoutineStep[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveRoutine(routine: { id?: number; run_at_hour: number; run_at_minute: number; steps: RoutineStep[]; enabled: boolean }): number {
  if (routine.id) {
    db()
      .prepare("UPDATE neighbor_routines SET run_at_hour = ?, run_at_minute = ?, steps = ?, enabled = ? WHERE id = ?")
      .run(routine.run_at_hour, routine.run_at_minute, JSON.stringify(routine.steps), routine.enabled ? 1 : 0, routine.id);
    return routine.id;
  }
  const result = db()
    .prepare("INSERT INTO neighbor_routines (run_at_hour, run_at_minute, steps, enabled) VALUES (?, ?, ?, ?)")
    .run(routine.run_at_hour, routine.run_at_minute, JSON.stringify(routine.steps), routine.enabled ? 1 : 0);
  return Number(result.lastInsertRowid);
}

export function deleteRoutine(id: number) {
  db().prepare("DELETE FROM neighbor_routines WHERE id = ?").run(id);
}

// ---------------------------------------------------------------------
// 실행 엔진
// ---------------------------------------------------------------------

declare global {
  // dev hot-reload에도 tick 루프가 중복 생성되지 않도록 globalThis에 보관.
  var __neighborRoutineTimer__: NodeJS.Timeout | undefined;
}

export function startRoutineTicker() {
  if (globalThis.__neighborRoutineTimer__) return;
  // 주기는 설정값(routine_tick_sec). 부팅 시 한 번 읽으므로 변경 후 재시작이 필요하다.
  // unref로 프로세스 종료를 막지 않는다.
  const tickSec = intSetting("routine_tick_sec");
  const timer = setInterval(() => {
    tickRoutines().catch((err) => {
      console.warn("[neighbor-routine] tick 실패", err);
    });
  }, tickSec * 1000);
  timer.unref?.();
  globalThis.__neighborRoutineTimer__ = timer;
  console.log(`[neighbor-routine] 일일 루틴 ticker 시작 (${tickSec}초 간격)`);
}

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function tickRoutines() {
  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const today = todayLocal();

  for (const routine of listRoutines()) {
    if (!routine.enabled || routine.steps.length === 0) continue;
    if (routine.last_run_date === today) continue;
    const runAt = routine.run_at_hour * 60 + routine.run_at_minute;
    if (nowMinutes < runAt) continue;
    // 다른 자동화(수동 포함)가 돌고 있으면 이번 tick은 양보.
    if (runningNeighborJob()) continue;

    // 완주 여부와 무관하게 시작 시점에 기록 — 실패해도 같은 날 무한 재시도하지 않는다.
    db().prepare("UPDATE neighbor_routines SET last_run_date = ? WHERE id = ?").run(today, routine.id);
    logOperation({ kind: "neighbor", status: "started", message: `일일 루틴 #${routine.id} 시작 (${routine.steps.length}단계)` });
    await runRoutineSteps(routine);
    logOperation({ kind: "neighbor", status: "success", message: `일일 루틴 #${routine.id} 종료` });
    break; // tick당 루틴 1개만
  }
}

async function runRoutineSteps(routine: NeighborRoutine) {
  for (const step of routine.steps) {
    try {
      await runRoutineStep(step);
    } catch (err) {
      logOperation({
        kind: "neighbor",
        status: "failed",
        message: `루틴 단계(${kindLabel(step.kind)}) 실패: ${err instanceof Error ? err.message : String(err)}`,
      });
      // 한 단계 실패해도 다음 단계는 계속.
    }
    // 단계 사이 휴식 — 쉬지 않고 몰아서 활동하지 않기 위한 것. 시간은 설정값(기본 60초 + 0~120초).
    const restMs =
      intSetting("routine_step_rest_sec") * 1000 +
      Math.floor(Math.random() * intSetting("routine_step_rest_extra_sec") * 1000);
    await new Promise((resolve) => setTimeout(resolve, restMs));
  }
  // 루틴 마지막에 수락 동기화 — 신청→수락 전환율(keywordStats) 데이터를 매일 채운다.
  try {
    const { syncAcceptedNeighbors } = await import("./neighbor-accept-sync");
    await syncAcceptedNeighbors();
  } catch (err) {
    logOperation({
      kind: "neighbor",
      status: "failed",
      message: `수락 동기화 실패: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

// 단계 하나를 startNeighborJob으로 실행하고 끝날 때까지 대기.
function runRoutineStep(step: RoutineStep): Promise<void> {
  return new Promise((resolve, reject) => {
    const params = step.params ?? {};
    const result = startNeighborJob(step.kind, async (job, signal) => {
      const onEvent = (event: { type: string }) => emitProgress(job, event.type, event);
      switch (step.kind) {
        case "neighbor-request":
          return runNeighborRequests({
            keyword: String(params.keyword ?? ""),
            // 수치는 params가 아니라 설정에서 읽는다. 루틴이 자기 기본값(`?? 30`, `?? 5`)을
            // 따로 갖고 있던 게 수동 실행과 어긋난 원인이었고, 저장된 steps JSON에서
            // 읽으면 저장 시점의 숫자가 얼어붙어 설정을 바꿔도 루틴만 옛 값으로 돈다.
            limit: intSetting("neighbor_request_per_run"),
            intervalSeconds: intSetting("neighbor_request_interval_sec"),
            groupName: String(params.groupName ?? "그룹1"),
            messages: Array.isArray(params.messages) ? (params.messages as string[]) : [],
            signal,
            onEvent,
          });
        case "neighbor-feed-like":
          return runNeighborFeedLikes({ targetCount: intSetting("like_feed_per_run"), signal, onEvent });
        case "neighbor-search-like":
          return runSearchLikes({
            keyword: String(params.keyword ?? ""),
            targetCount: intSetting("like_search_per_run"),
            signal,
            onEvent,
          });
        case "neighbor-comment":
          return runNeighborComments({
            sortType: params.sortType === "added" ? "added" : "updated",
            visitCount: intSetting("comment_neighbor_per_run"),
            // 전체 방문은 설정을 켜도 루틴에서는 쓰지 않는다. 무인 실행이라 실수를 눈으로
            // 잡을 사람이 없고, 이웃이 늘수록 발송량이 자동으로 커진다.
            visitAll: false,
            commentTemplates: Array.isArray(params.commentTemplates) ? (params.commentTemplates as string[]) : [],
            // AI 여부는 설정에서 읽는다. 루틴 JSON에 박아두면 저장 시점의 값이 얼어붙어
            // 설정을 켜도 루틴만 템플릿 반복으로 돈다 — 유니크 문구 27개로 550건이
            // 나갔던 2026-07 감사가 그 패턴이었다.
            aiComment: boolSetting("comment_ai_enabled"),
            signal,
            onEvent,
          });
        case "neighbor-search-comment":
          return runSearchComments({
            keyword: String(params.keyword ?? ""),
            visitCount: intSetting("comment_search_per_run"),
            commentTemplates: Array.isArray(params.commentTemplates) ? (params.commentTemplates as string[]) : [],
            aiComment: boolSetting("comment_search_ai_enabled"),
            signal,
            onEvent,
          });
        default:
          throw new Error(`알 수 없는 루틴 단계: ${step.kind}`);
      }
    });

    if (result.conflict) {
      reject(new Error(`다른 자동화(${result.conflict}) 실행 중`));
      return;
    }
    if (!result.created) {
      reject(new Error("같은 종류의 자동화가 이미 실행 중"));
      return;
    }
    // job 종료를 감지하되 실패/취소는 루틴 단계 실패로 기록한다.
    waitForJobFinal(result.job!).then(() => resolve()).catch(reject);
  });
}
