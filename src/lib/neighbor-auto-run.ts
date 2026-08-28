// 이웃 자동화 자동실행 — 다섯 종이 각자 "매일 HH:MM에 켜짐"을 갖는다.
//
// 예전에는 `neighbor_routines` 테이블에 [하트 → 신청 → 댓글] 단계를 묶어 저장하는 '루틴'
// 기능이었다. 자동화 하나를 켜고 끄려면 루틴을 편집해야 했고, 루틴과 오토파일럿이 각각
// 이웃 작업을 돌릴 수 있어서 같은 자동화가 하루에 두 번 도는 조합이 존재했다. 지금은
// 스케줄러가 이 파일 하나이고, 자동화마다 `_last_run_date`가 있어 하루 두 번이 구조적으로
// 불가능하다.
//
// 실행 모델:
//   - instrumentation.ts의 register()가 tick을 시작한다(서버 프로세스당 1개).
//   - tick마다 "켜져 있고, 예정 시각이 지났고, 오늘 아직 안 돈" 자동화를 모아 **예정 시각이
//     이른 것 하나만** 실행한다. 남은 것은 다음 tick으로 밀린다.
//   - 실행은 `startNeighborJob`을 그대로 쓴다 — 손으로 누른 실행과 같은 가드(동시 1개)·
//     이력·로그·세션 확인(`ensureNaverSession`)을 지난다.
//   - 실행 수치·문구·그룹은 전부 `settings`에서 읽는다. 화면에서 고른 값이 그대로 쓰인다.
//
// 시각을 지나쳐 서버가 켜진 경우는 `auto_run_catch_up_min`까지만 따라잡는다. 자정에 켠
// 서버가 하루치 활동을 한꺼번에 쏟아내지 않게 하는 가드다.

import { boolSetting, intSetting, setSettingChecked, stringSetting } from "./settings";
import { emitProgress, waitForJobFinal, type NeighborJobKind } from "./job-registry";
import { kindLabel, runningNeighborJob, startNeighborJob } from "./neighbor-job";
import { logOperation } from "./operation-log";
import { runNeighborRequests } from "./naver-neighbor";
import { runNeighborFeedLikes } from "./naver-neighbor-like";
import { runSearchLikes } from "./naver-search-like";
import { runNeighborComments } from "./naver-neighbor-comment";
import { runSearchComments } from "./naver-search-comment";
import { AUTO_RUN_KEYS, type AutoRunKeys } from "./neighbor-auto-run-keys";
import {
  DEFAULT_COMMENT_TEMPLATES,
  DEFAULT_NEIGHBOR_MESSAGES,
  parseTemplateList,
} from "./neighbor-templates";
import { suggestNeighborKeywords } from "./neighbor-keyword-pool";

declare global {
  // dev hot-reload에도 tick 루프가 중복 생성되지 않도록 globalThis에 보관.
  var __neighborAutoRunTimer__: NodeJS.Timeout | undefined;
}

// setInterval은 콜백을 기다리지 않는다. 자동화 한 건이 수십 분 돌고 그 뒤 휴식까지 자는
// 동안 tick이 계속 들어오므로, "지금 tick 처리 중"을 따로 들고 있어야 한다.
// `runningNeighborJob()`만으로는 부족하다 — 휴식 중에는 도는 job이 없다.
let ticking = false;

export function startAutoRunTicker() {
  if (globalThis.__neighborAutoRunTimer__) return;
  // 주기는 설정값(routine_tick_sec). 부팅 시 한 번 읽으므로 변경 후 재시작이 필요하다
  // (레지스트리에 restartRequired로 표시돼 있다). unref로 프로세스 종료를 막지 않는다.
  const tickSec = intSetting("routine_tick_sec");
  const timer = setInterval(() => {
    tickAutoRuns().catch((err) => {
      console.warn("[neighbor-auto-run] tick 실패", err);
    });
  }, tickSec * 1000);
  timer.unref?.();
  globalThis.__neighborAutoRunTimer__ = timer;
  console.log(`[neighbor-auto-run] 이웃 자동실행 ticker 시작 (${tickSec}초 간격)`);
}

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function tickAutoRuns() {
  if (ticking) return;

  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const today = todayLocal();
  const catchUpMin = intSetting("auto_run_catch_up_min");

  const due = AUTO_RUN_KEYS.filter((keys) => {
    if (!boolSetting(keys.enabled)) return false;
    if (stringSetting(keys.lastRun) === today) return false;
    const runAt = intSetting(keys.hour) * 60 + intSetting(keys.minute);
    if (nowMinutes < runAt) return false;
    return nowMinutes - runAt <= catchUpMin;
  }).sort(
    (a, b) =>
      intSetting(a.hour) * 60 + intSetting(a.minute) - (intSetting(b.hour) * 60 + intSetting(b.minute))
  );

  const next = due[0];
  if (!next) return;
  // 다른 자동화(손으로 누른 것 포함)가 돌고 있으면 이번 tick은 양보한다.
  if (runningNeighborJob()) return;

  ticking = true;
  try {
    // 완주 여부와 무관하게 시작 시점에 기록 — 실패해도 같은 날 무한 재시도하지 않는다.
    setStringSetting(next.lastRun, today);
    logOperation({ kind: "neighbor", status: "started", message: `${next.label} 자동실행 시작` });
    try {
      await runAutoRun(next);
      logOperation({ kind: "neighbor", status: "success", message: `${next.label} 자동실행 종료` });
    } catch (err) {
      logOperation({
        kind: "neighbor",
        status: "failed",
        message: `${next.label} 자동실행 실패: ${describe(err)}`,
      });
    }
    // 신청→수락 전환율(keywordStats) 데이터를 채우는 동기화. 자동화 종류와 무관하게
    // 하루 한 번이면 충분하므로 자체 날짜 가드를 둔다.
    await syncAcceptanceOncePerDay(today);
    // 자동화 하나를 마치면 쉰다. 여러 자동화의 시각이 붙어 있어도 연달아 활동하지 않게
    // 하는 장치이고, tick 처리 중 표시(ticking)를 들고 자므로 다음 tick이 끼어들지 않는다.
    await sleep(
      intSetting("routine_step_rest_sec") * 1000 +
        Math.floor(Math.random() * intSetting("routine_step_rest_extra_sec") * 1000)
    );
  } finally {
    ticking = false;
  }
}

async function syncAcceptanceOncePerDay(today: string) {
  if (stringSetting("neighbor_accept_sync_last_run_date") === today) return;
  setStringSetting("neighbor_accept_sync_last_run_date", today);
  try {
    const { syncAcceptedNeighbors } = await import("./neighbor-accept-sync");
    await syncAcceptedNeighbors();
  } catch (err) {
    logOperation({ kind: "neighbor", status: "failed", message: `수락 동기화 실패: ${describe(err)}` });
  }
}

// 자동화 하나를 startNeighborJob으로 실행하고 끝날 때까지 대기.
async function runAutoRun(keys: AutoRunKeys): Promise<void> {
  // 두 유니온이 어긋나면 여기서 컴파일이 깨진다(neighbor-auto-run-keys.ts 머리 주석).
  const kind: NeighborJobKind = keys.kind;
  const keyword = keys.keyword ? await pickKeyword(keys) : "";

  return new Promise<void>((resolve, reject) => {
    const result = startNeighborJob(kind, async (job, signal) => {
      const onEvent = (event: { type: string }) => emitProgress(job, event.type, event);
      switch (kind) {
        case "neighbor-request":
          return runNeighborRequests({
            keyword,
            // 수치·그룹·문구는 전부 설정에서 읽는다. 손으로 누른 실행이 라우트에서 읽는 것과
            // 같은 값이다 — 자동실행이 자기 기본값을 따로 갖고 있으면 화면의 숫자를 바꿔도
            // 자동실행만 옛 값으로 돈다.
            limit: intSetting("neighbor_request_per_run"),
            intervalSeconds: intSetting("neighbor_request_interval_sec"),
            groupName: stringSetting("neighbor_request_group"),
            messages: parseTemplateList(
              stringSetting("neighbor_request_messages"),
              DEFAULT_NEIGHBOR_MESSAGES
            ),
            signal,
            onEvent,
          });
        case "neighbor-feed-like":
          return runNeighborFeedLikes({ targetCount: intSetting("like_feed_per_run"), signal, onEvent });
        case "neighbor-search-like":
          return runSearchLikes({
            keyword,
            targetCount: intSetting("like_search_per_run"),
            signal,
            onEvent,
          });
        case "neighbor-comment":
          return runNeighborComments({
            sortType: stringSetting("neighbor_comment_sort") === "added" ? "added" : "updated",
            visitCount: intSetting("comment_neighbor_per_run"),
            // 전체 방문은 설정을 켜도 자동실행에서는 쓰지 않는다. 무인 실행이라 실수를 눈으로
            // 잡을 사람이 없고, 이웃이 늘수록 발송량이 자동으로 커진다.
            visitAll: false,
            commentTemplates: parseTemplateList(
              stringSetting("neighbor_comment_templates"),
              DEFAULT_COMMENT_TEMPLATES
            ),
            aiComment: boolSetting("comment_ai_enabled"),
            signal,
            onEvent,
          });
        case "neighbor-search-comment":
          return runSearchComments({
            keyword,
            visitCount: intSetting("comment_search_per_run"),
            commentTemplates: parseTemplateList(
              stringSetting("neighbor_comment_templates"),
              DEFAULT_COMMENT_TEMPLATES
            ),
            aiComment: boolSetting("comment_search_ai_enabled"),
            signal,
            onEvent,
          });
      }
    });

    if (result.conflict) {
      reject(new Error(`다른 자동화(${result.conflict}) 실행 중`));
      return;
    }
    if (!result.created) {
      reject(new Error(`${kindLabel(kind)}이 이미 실행 중`));
      return;
    }
    waitForJobFinal(result.job!).then(() => resolve()).catch(reject);
  });
}

/**
 * 검색형 자동화가 쓸 키워드를 실행 직전에 새로 뽑는다.
 *
 * 뽑은 키워드는 설정에 남긴다 — 화면이 "오늘 무엇으로 돌았는지"를 보여줄 유일한 근거이고,
 * 다음 실행에서 그 키워드를 제외해 이틀 연속 같은 검색을 하지 않게 하는 근거이기도 하다.
 *
 * 하나도 못 뽑으면 **던진다.** 키워드 없이 도는 경로를 만들면 검색 결과가 비거나 엉뚱한
 * 대상에 하트·댓글을 남긴다.
 */
async function pickKeyword(keys: AutoRunKeys): Promise<string> {
  const previous = stringSetting(keys.keyword);
  const exclude = new Set(previous ? [previous] : []);
  const picked = (await suggestNeighborKeywords(exclude, 1))[0] ?? "";
  if (!picked) {
    throw new Error("검색 키워드를 뽑지 못했습니다(트렌드 수집·주제 풀이 모두 비었습니다).");
  }
  setStringSetting(keys.keyword, picked);
  logOperation({ kind: "neighbor", status: "started", message: `${keys.label} 자동실행 키워드 선정: ${picked}` });
  return picked;
}

// 자동실행의 내부 상태 쓰기. 검증 실패는 키 오타나 레지스트리 불일치뿐이므로 조용히
// 넘기지 않고 로그를 남긴다 — 날짜 기록이 실패하면 하루 1회 가드가 풀린다.
function setStringSetting(key: string, value: string) {
  const result = setSettingChecked(key, value);
  if (!result.ok) console.warn(`[neighbor-auto-run] ${key} 저장 실패: ${result.error}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
