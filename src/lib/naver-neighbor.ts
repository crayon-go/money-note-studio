import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import path from "node:path";
import fs from "node:fs/promises";
import { blogIdLower, requireBlogId } from "./blog-id";
import { createSearchFeeder, fetchRecentPosts, latestPostDate, gotoMobileSearch } from "./naver-search-feeder";
import { shouldSkipNeighborTarget } from "./neighbor-target-quality";
import {
  NAVER_HARD_DAILY_LIMIT,
  recordNeighborRequest,
  requestDailyCap,
  requestedBlogIds,
  todayRequestCount,
} from "./neighbor-job";
import { isSafeCommentText } from "./neighbor-template-quality";
import { breakerMessage, failureBreakerThreshold } from "./automation-pace";
import { rollRunTarget, runTargetNotice, type RunTargetEvent } from "./neighbor-run-target";
import { intSetting } from "./settings";
import { recordAccountEvent } from "./account-events";
import { classifyNaverPage, naverPageStateAdvice } from "./naver-page-state";

const SESSION_PATH = path.join(process.cwd(), ".playwright-session", "naver.json");

export interface NeighborRequestInput {
  keyword: string;
  limit: number;
  intervalSeconds: number;
  groupName: string;
  // 신청 메시지 템플릿 — 후보마다 랜덤 선택해 같은 문구 반복 발송(스팸 신호)을 피한다.
  messages: string[];
  headed?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: NeighborEvent) => void;
}

export type NeighborEvent =
  | { type: "step"; message: string }
  | { type: "candidate"; index: number; title: string; url?: string }
  | { type: "result"; status: NeighborResultStatus; message: string; url?: string }
  | RunTargetEvent
  | { type: "summary"; summary: NeighborSummary };

export type NeighborResultStatus = "requested" | "already-neighbor" | "already-pending" | "skipped" | "failed";

export interface NeighborSummary {
  visited: number;
  requested: number;
  alreadyNeighbor: number;
  alreadyPending: number;
  skipped: number;
  failed: number;
  /** 이번 실행의 목표(무작위 폭·일일 상한 적용 후). 진행률·자동실행 이력이 이 값을 쓴다. */
  target: number;
}

// 최근 N일 내 글이 없는 블로그는 신청해도 수락 가능성이 낮다(유령 블로그 필터).
// 기간은 설정값(neighbor_ghost_blog_days).
function activeWithinMs(): number {
  return intSetting("neighbor_ghost_blog_days") * 24 * 60 * 60 * 1000;
}

// 세션 만료 등 더 진행해도 의미 없는 상황 — 루프 전체를 중단시킨다.
class NeighborFatalError extends Error {}

// 페이지 본문에서 "한도 안내" 문구가 감지된 경우. 단, 이게 진짜 일일 한도인지는
// 호출부가 오늘 신청 수(DB 카운터)와 대조해 판단한다 — false positive면 한 후보만 실패 처리하고 계속 진행.
class NeighborLimitError extends NeighborFatalError {
  constructor(public matchedText: string) {
    super("서로이웃 신청 한도 도달(하루 제한)");
  }
}

export async function runNeighborRequests(input: NeighborRequestInput): Promise<NeighborSummary> {
  const sessionExists = await fs.stat(SESSION_PATH).catch(() => null);
  if (!sessionExists) throw new Error(`세션 없음: ${SESSION_PATH}. npm run naver:login 실행 필요`);

  // 댓글과 동일한 어뷰징 문구 검열을 신청 메시지에도 적용 — 위험 문구("반사", "서이추 부탁" 류)
  // 제거 후 안전한 메시지만 사용. 전부 걸러지면 진행하지 않는 게 계정에 안전하다.
  const rawMessages = input.messages.map((m) => m.trim()).filter(Boolean);
  if (rawMessages.length === 0) throw new Error("신청 메시지가 비어 있습니다.");
  const messages = rawMessages.filter((m) => isSafeCommentText(m));
  if (messages.length === 0) throw new Error("신청 메시지가 전부 위험 문구로 걸러졌습니다. 문구를 수정해주세요.");
  if (messages.length < rawMessages.length) {
    input.onEvent?.({ type: "step", message: `위험 문구 메시지 ${rawMessages.length - messages.length}건 제외, ${messages.length}건 사용` });
  }

  const summary: NeighborSummary = {
    visited: 0,
    requested: 0,
    alreadyNeighbor: 0,
    alreadyPending: 0,
    skipped: 0,
    failed: 0,
    target: 0,
  };

  // 한도는 두 층이다.
  //   ① 사용자 일일 상한(neighbor_request_daily_cap) — 여기서 실제로 자른다.
  //   ② 네이버 하드리밋 — 넘을 것 같으면 안내만 하고, 실제 차단 판정은
  //      NeighborLimitError(네이버 원문 문구 + 카운터 교차검증)가 한다.
  const usedToday = todayRequestCount();
  const dailyCap = requestDailyCap();
  const remainingToday = Math.max(0, dailyCap - usedToday);
  if (remainingToday === 0) {
    input.onEvent?.({
      type: "step",
      message: `오늘 신청 ${usedToday}명으로 일일 상한(${dailyCap}명)에 도달했습니다 — 실행하지 않습니다. 설정에서 상한을 조정할 수 있습니다.`,
    });
    input.onEvent?.({ type: "summary", summary });
    return summary;
  }
  // 설정 개수를 그대로 쓰지 않고 무작위 폭 안에서 흔든다(설정: neighbor_request_count_spread).
  // 매일 정확히 같은 개수로 도는 것은 사람의 사용 양상이 아니다.
  const spread = intSetting("neighbor_request_count_spread");
  const planned = rollRunTarget(input.limit, spread);
  const rollNotice = runTargetNotice(planned, input.limit, spread, "명");
  if (rollNotice) input.onEvent?.({ type: "step", message: rollNotice });
  const target = Math.min(planned, remainingToday);
  input.onEvent?.({ type: "target", target, configured: input.limit });
  summary.target = target;
  if (target < planned) {
    input.onEvent?.({
      type: "step",
      message: `목표 ${planned}명 중 ${target}명만 진행합니다 — 오늘 남은 상한이 ${remainingToday}명입니다(누적 ${usedToday}/${dailyCap}).`,
    });
  }
  if (usedToday + target > NAVER_HARD_DAILY_LIMIT) {
    input.onEvent?.({
      type: "step",
      message: `오늘 이미 ${usedToday}명 신청 — 네이버 자체 한도(${NAVER_HARD_DAILY_LIMIT}/일)에 걸리면 중단될 수 있습니다.`,
    });
  }

  const browser: Browser = await chromium.launch({
    headless: !input.headed,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const context: BrowserContext = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: input.headed ? { width: 520, height: 900 } : { width: 430, height: 900 },
    isMobile: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
      "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  });

  try {
    const page = await context.newPage();
    input.onEvent?.({ type: "step", message: "모바일 네이버 블로그 검색 접속" });
    await gotoMobileSearch(page, input.keyword);
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      throw new Error("네이버 세션이 만료됐습니다. npm run naver:login으로 다시 로그인해주세요.");
    }

    // 후보는 미리 한 번에 다 모으지 않고, 부족하면 검색 페이지를 더 스크롤해 보충한다.
    // 과거 신청 이력이 있는 블로그(거절 포함)는 재신청하지 않도록 feeder 단계에서 제외.
    // 내 블로그를 후보에서 뺀다. ID 미설정이면 빈 문자열이 Set에 들어가 무해하게 아무것도
    // 걸러내지 않으므로(blogId 비교는 완전일치) 별도 가드 없이 필터링한다.
    const excludeBlogIds = new Set([blogIdLower()].filter(Boolean));
    for (const id of requestedBlogIds()) excludeBlogIds.add(id.toLowerCase());
    const feeder = createSearchFeeder(page, {
      dedupe: "blog",
      excludeBlogIds,
      onStep: (message) => input.onEvent?.({ type: "step", message }),
      signal: input.signal,
      abortMessage: "서로이웃 신청 작업이 취소되었습니다.",
    });
    await feeder.prefetch(target * 2);
    input.onEvent?.({ type: "step", message: `블로그 ID 후보 ${feeder.size()}개 수집 (부족하면 추가 수집)` });

    // 성공(requested) 수가 목표에 도달할 때까지 반복한다. 방문 수 기준이 아니다.
    // 단, 이미이웃/진행중만 계속 나오는 비정상 상황 대비 방문 수 안전 상한을 둔다.
    const maxVisits = Math.max(target * 5, target + 30);
    let consecutiveFailures = 0;
    // 실행 시작 시점에 한 번 읽는다 — 루프 도중 값이 바뀌면 로그 해석이 어려워진다.
    const breakerThreshold = failureBreakerThreshold();
    const extraWaitMs = intSetting("neighbor_request_extra_sec") * 1000;
    const ghostWithinMs = activeWithinMs();
    let index = 0;
    let capacityChecked = false;
    // 그룹 포화 자동 이월 — 선택 그룹이 꽉 차면 '그룹N' 다음 순번을 쓰거나 새로 만든다.
    let effectiveGroup = input.groupName;
    while (summary.requested < target) {
      throwIfAborted(input.signal);
      if (summary.visited >= maxVisits) {
        input.onEvent?.({ type: "step", message: `방문 안전 상한(${maxVisits}명) 도달 — 작업을 종료합니다.` });
        break;
      }
      const post = await feeder.next();
      if (!post) {
        input.onEvent?.({ type: "step", message: "검색 결과에서 더 이상 새 후보를 찾지 못해 종료합니다." });
        break;
      }
      const blogId = post.blogId;

      // 선택한 그룹이 포화면 어떤 후보에게 신청해도 100% 실패한다. 첫 후보에서 한 번만 확인해 끊는다.
      // (이 확인이 없어서 169명을 헛방문하고 전원 "건너뜀"으로 기록한 사고가 있었다, 2026-08-09)
      // 판정은 우리가 세지 않고 네이버가 내려주는 maxCount를 그대로 쓴다 — 사용자가 관리페이지에서
      // 그룹을 조정하면 즉시 반영돼야 하므로, 우리 DB 카운트로 막는 규칙은 두지 않는다.
      // 포화면 중단하는 대신 '그룹N' 다음 순번으로 자동 이월하고, 순번이 없으면 새로 만든다
      // (그룹7 포화 → 그룹8 → 그룹9 …). 자동실행 중 그룹 포화로 하루를 통째로 날리지 않기 위함.
      if (!capacityChecked) {
        capacityChecked = true;
        const capacity = await fetchGroupCapacity(page, blogId);
        if (capacity.length > 0) {
          const free = capacity.filter((g) => !g.full).map((g) => g.name);
          input.onEvent?.({
            type: "step",
            message: `네이버 그룹 상태 — 신청 가능: ${free.length > 0 ? free.join(", ") : "없음"}`,
          });
          const overflow = resolveGroupOverflow(capacity, input.groupName);
          if (overflow) {
            if (overflow.create) {
              input.onEvent?.({
                type: "step",
                message: `'${input.groupName}' 포화 — 새 그룹 '${overflow.groupName}'을 만듭니다.`,
              });
              await createBuddyGroup(context, overflow.groupName);
            }
            effectiveGroup = overflow.groupName;
            input.onEvent?.({
              type: "step",
              message: overflow.create
                ? `새 그룹 '${overflow.groupName}' 생성 완료 — 이 그룹으로 신청합니다.`
                : `'${input.groupName}' 포화 — 여유 그룹 '${overflow.groupName}'로 바꿔 신청합니다.`,
            });
          }
        }
      }

      index++;
      summary.visited++;
      input.onEvent?.({ type: "candidate", index, title: blogId, url: `https://m.blog.naver.com/${blogId}` });

      let result: NeighborResultStatus = "failed";
      let message = "처리 실패";
      let fatal: NeighborFatalError | null = null;

      // 최근 글을 한 번만 읽어 활동 필터와 광고성 판별에 함께 쓴다(요청 1회 유지).
      const recentPosts = await fetchRecentPosts(blogId);

      // 활동 필터: 설정 기간 내 글이 없으면 수락 가능성이 낮아 건너뜀.
      // 날짜 조회 실패(비공개 등)는 보수적으로 통과시킨다.
      const latestPostAt = latestPostDate(recentPosts);
      if (latestPostAt !== null && Date.now() - latestPostAt > ghostWithinMs) {
        const days = Math.floor((Date.now() - latestPostAt) / (24 * 60 * 60 * 1000));
        summary.skipped++;
        input.onEvent?.({
          type: "result",
          status: "skipped",
          message: `최근 활동 없음(마지막 글 ${days}일 전) — 건너뜀`,
          url: `https://m.blog.naver.com/${blogId}`,
        });
        continue;
      }

      // 광고성 필터: 대출중개·리딩방·상담유도 블로그를 건너뜀.
      // 금융 키워드 검색 결과에는 이런 블로그가 대량으로 섞인다(건강 도메인엔 없던 문제).
      const adRisk = shouldSkipNeighborTarget({ texts: recentPosts.map((post) => post.text) });
      if (adRisk) {
        summary.skipped++;
        input.onEvent?.({
          type: "result",
          status: "skipped",
          message: `광고성 블로그로 판단(${adRisk.reasons.join(", ")}) — 건너뜀`,
          url: `https://m.blog.naver.com/${blogId}`,
        });
        continue;
      }

      try {
        const messageText = messages[Math.floor(Math.random() * messages.length)];
        const handled = await withTimeout(
          processMobileBuddyAdd(context, blogId, effectiveGroup, messageText),
          45_000,
          "서로이웃 신청 처리 시간 초과"
        );
        result = handled.status;
        message = handled.message;
      } catch (err) {
        result = "failed";
        message = err instanceof Error ? err.message : String(err);
        if (err instanceof NeighborLimitError) {
          // "한도 안내" 문구가 잡혔다. 진짜 한도인지 우리 카운터로 검증한다.
          // 오늘 신청 수가 한도에 한참 못 미치면 false positive(또는 일시적 throttle)로 보고,
          // 이 후보만 실패 처리하고 루프는 계속한다.
          const doneToday = usedToday + summary.requested;
          input.onEvent?.({
            type: "step",
            message: `한도 안내 문구 감지(네이버 원문: "${err.matchedText}") — 오늘 신청 ${doneToday}/${NAVER_HARD_DAILY_LIMIT}.`,
          });
          // 계정 기록에도 남긴다. 한도 안내는 네이버가 속도를 문제 삼은 첫 신호이고,
          // 이력 표(neighbor_request_history)에는 "실패 1건"으로만 남아 사후에 안 보인다.
          recordAccountEvent({
            kind: "guard",
            action: "서로이웃 신청 한도 안내 감지",
            outcome: doneToday >= NAVER_HARD_DAILY_LIMIT ? "blocked" : "detected",
            message: `네이버 원문: "${err.matchedText}" — 오늘 신청 ${doneToday}/${NAVER_HARD_DAILY_LIMIT}`,
            detail: { keyword: input.keyword, doneToday, hardLimit: NAVER_HARD_DAILY_LIMIT },
          });
          if (doneToday >= NAVER_HARD_DAILY_LIMIT) {
            fatal = err; // 카운터도 한도 → 진짜 한도. 중단.
          } else {
            message = `한도 안내 문구가 떴으나 오늘 신청(${doneToday})이 한도 미만 — 오판으로 보고 계속합니다`;
          }
        } else if (err instanceof NeighborFatalError) {
          fatal = err;
        }
      }

      // 방문 수 = 성공+실패+진행중+이미이웃+건너뜀 합 (후보 1명당 결과 1건 보장)
      if (result === "requested") {
        summary.requested++;
        // 일일 한도 추적 + 수락률 통계의 원천 데이터.
        recordNeighborRequest(blogId, input.keyword);
      } else if (result === "already-neighbor") summary.alreadyNeighbor++;
      else if (result === "already-pending") summary.alreadyPending++;
      else if (result === "skipped") summary.skipped++;
      else summary.failed++;

      input.onEvent?.({ type: "result", status: result, message, url: `https://m.blog.naver.com/BuddyAddForm.naver?blogId=${blogId}` });

      if (fatal) {
        input.onEvent?.({ type: "step", message: `더 진행할 수 없어 중단합니다: ${fatal.message}` });
        break;
      }
      if (result === "failed") {
        consecutiveFailures++;
        if (consecutiveFailures >= breakerThreshold) {
          input.onEvent?.({ type: "step", message: breakerMessage(breakerThreshold, "세션 만료나 일시적 차단") });
          break;
        }
      } else {
        consecutiveFailures = 0;
      }

      if (summary.requested >= target) break;
      input.onEvent?.({ type: "step", message: `다음 후보까지 ${input.intervalSeconds}초 대기 (성공 ${summary.requested}/${target})` });
      await waitBeforeNextRequest(input.intervalSeconds, extraWaitMs, input.signal);
    }

    input.onEvent?.({ type: "summary", summary });
    return summary;
  } finally {
    await context.storageState({ path: SESSION_PATH }).catch(() => {});
    await browser.close().catch(() => {});
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface NeighborGroupCapacity {
  name: string;
  /** 네이버가 내려준 포화 여부. 우리가 계산하지 않는다. */
  full: boolean;
}

// 그룹별 포화 여부를 네이버에서 직접 읽는다.
//
// 출처: BuddyAddForm이 내부적으로 호출하는 rego/BuddyAddFormAsync.naver 응답의
//       result.buddyGroupListView.buddyGroupViewList[] — 각 항목에 maxCount(boolean)가 있다.
//       응답 본문은 XSSI 방어 접두사 ")]}'," 로 시작하므로 그것을 떼고 파싱한다.
//
// blogId는 필수이고 **타인의 것**이어야 한다. 내 블로그 ID를 넣으면 200을 주지만
// buddyGroupListView가 아예 빠진다(자신에게는 신청할 수 없으니 그룹을 고를 일도 없다).
// 그래서 실제 후보 한 명의 blogId로 물어본다(실측 확인, 2026-08-09).
//
// ⚠️ 포화 기준을 우리가 재현하려 하지 말 것. 실측에서 관리페이지 이웃수와
//    일치하지 않았다(그룹1 413명=여유, 그룹5 152명=포화). 기준은 네이버 내부 규칙이고
//    사용자가 관리페이지에서 그룹을 조정하면 즉시 바뀌므로, 매 실행마다 새로 물어본다.
//    실패하면 빈 배열 — 사전 차단을 건너뛰고 기존 제출 후 판정에 맡긴다(보수적).
async function fetchGroupCapacity(page: Page, sampleBlogId: string): Promise<NeighborGroupCapacity[]> {
  try {
    const raw = await page.evaluate(async (id) => {
      const res = await fetch(
        `https://m.blog.naver.com/rego/BuddyAddFormAsync.naver?blogId=${encodeURIComponent(id)}`,
        { credentials: "include", headers: { Accept: "application/json" } }
      );
      return res.ok ? await res.text() : "";
    }, sampleBlogId);
    if (!raw) return [];
    const json = JSON.parse(raw.replace(/^\)\]\}',?\s*/, "")) as {
      result?: { buddyGroupListView?: { buddyGroupViewList?: { groupName?: string; maxCount?: boolean }[] } };
    };
    const list = json.result?.buddyGroupListView?.buddyGroupViewList ?? [];
    return list
      .filter((g): g is { groupName: string; maxCount?: boolean } => typeof g.groupName === "string")
      .map((g) => ({ name: g.groupName, full: g.maxCount === true }));
  } catch {
    return [];
  }
}

const GROUP_NUM_RE = /^그룹(\d+)$/;

// '그룹7' → 7, 번호가 없는 이름('서로이웃' 등) → NaN.
// `?? 0`으로 적지 않는다 — 설정 폴백 리터럴을 금지하는 테스트가 문자열로 막고, 여기서
// 예외를 두면 그 금지가 헐거워진다.
function groupNumber(name: string): number {
  const matched = GROUP_NUM_RE.exec(name);
  return matched ? Number(matched[1]) : Number.NaN;
}

// 선택 그룹이 포화일 때 다음 그룹을 정한다 — '그룹N' 순번 기준.
// ① 선택 그룹보다 번호가 큰 여유 '그룹N'이 이미 있으면 그중 가장 작은 번호로 이월.
//    (어제 자동 생성한 그룹8이 아직 여유면 오늘도 그룹8을 쓴다 — 매일 새 그룹을 만들지 않는다.)
// ② 없으면 최대 번호+1 이름으로 새 그룹 생성 지시 (그룹7 포화 → 그룹8 → 그룹9 → 그룹10 …).
// 포화가 아니면 null — 이월 불필요.
export function resolveGroupOverflow(
  capacity: NeighborGroupCapacity[],
  requestedGroup: string
): { groupName: string; create: boolean } | null {
  const chosen = capacity.find((g) => g.name === requestedGroup);
  if (!chosen?.full) return null;

  // 고른 그룹 이름에 번호가 없으면 0번으로 본다 — 번호가 붙은 모든 그룹이 그 뒤로 온다.
  const parsedNum = groupNumber(requestedGroup);
  const requestedNum = Number.isFinite(parsedNum) ? parsedNum : 0;
  const numbered = capacity
    .map((g) => ({ group: g, num: groupNumber(g.name) }))
    .filter((item) => Number.isFinite(item.num));

  const nextFree = numbered
    .filter((item) => !item.group.full && item.num > requestedNum)
    .sort((a, b) => a.num - b.num)[0];
  if (nextFree) return { groupName: nextFree.group.name, create: false };

  const maxNum = Math.max(requestedNum, ...numbered.map((item) => item.num), 0);
  return { groupName: `그룹${maxNum + 1}`, create: true };
}

// probe(2026-06-12) 실측 텍스트 기준 상태 판정.
// - 이미이웃:   "이미 추가한 이웃입니다."
// - 진행중:     "서로이웃 신청 진행중입니다. 서로이웃 신청을 취소하시겠습니까?"
// 둘 다 페이지 본문(레이어)으로 뜨지만, 환경에 따라 alert/confirm 다이얼로그로 뜰 수도 있어 양쪽 모두 본다.
function classifyBuddyAddText(text: string): { status: NeighborResultStatus; message: string } | null {
  // 보호조치·이용제한 안내가 뜬 경우. **후보를 바꿔도 소용없으니 즉시 중단한다** —
  // 이 상태에서 신청을 더 보내는 것이 계정을 더 위험하게 만드는 행동이다. 여기서 잡는 것은
  // "이웃 신청을 하던 중에 걸렸다"를 계정 기록에 남기는 유일한 경로이기도 하다.
  // 로그인 홀드는 세우지 않는다 — 로그인 화면에서 확인한 것이 아니고, 자동 로그인을 잠그는
  // 판단은 로그인 경로(`naver-auto-login.ts`)가 실제 화면을 보고 한다.
  const pageState = classifyNaverPage({ url: "", bodyText: text });
  if (pageState === "protection") {
    recordAccountEvent({
      kind: "protection",
      action: "서로이웃 신청 중 이용제한 안내",
      outcome: "detected",
      pageState,
      message: text.slice(0, 300),
    });
    throw new NeighborFatalError(`네이버가 이용 제한 안내를 표시했습니다. ${naverPageStateAdvice(pageState)}`);
  }
  if (text.includes("신청 진행중입니다")) {
    return { status: "already-pending", message: "서로이웃 신청 진행중" };
  }
  if (text.includes("이미 추가한 이웃") || text.includes("이미 서로이웃") || text.includes("서로이웃입니다")) {
    return { status: "already-neighbor", message: "이미 추가한 이웃" };
  }
  // 일일 한도 안내 문구. 과거 정규식이 너무 헐거워(예: "더 이상 ... 신청" 임의 문장) false positive로
  // 루프가 통째로 죽었다(2026-06-19, 17명 성공 후 happymaking에서 오판). 실제 한도 안내 문구에 가깝게 좁힌다.
  // 게다가 호출부가 오늘 신청 수와 대조하므로, 여기서 잡혀도 카운터가 한도 미만이면 무시된다.
  const limitMatch = text.match(
    /하루에\s*(신청|추가)할\s*수\s*있는|하루\s*\d+\s*명|일\s*\d+\s*명까지|신청\s*가능한\s*횟수|신청\s*제한.*초과|초과하여\s*더\s*이상/
  );
  if (limitMatch) {
    throw new NeighborLimitError(limitMatch[0]);
  }
  if (text.includes("서로이웃 신청을 받지 않")) {
    return { status: "skipped", message: "서로이웃 신청을 받지 않는 블로그" };
  }
  // ⚠️ 아래 "이웃을 추가할 수 없" 판정보다 **먼저** 봐야 한다.
  //
  // 2026-08-09 실측(그룹 정원 초과 시 제출 후 원문):
  //   "선택 그룹의 이웃수가 초과되어 이웃을 추가할 수 없습니다 다른 그룹을 선택해주세요"
  // 이 문구가 아래 절의 "이웃을 추가할 수 없"에 걸려 전 후보가 "이웃 추가 불가 블로그"로
  // 오분류됐다. 상대 블로그는 멀쩡한데 내 그룹이 꽉 찬 것이므로 후보를 바꿔도 100% 재발한다.
  // 게다가 skipped는 연속 실패 차단에 걸리지 않아 방문 상한까지 헛돌았다.
  // 실측 피해: 방문 169명 / 성공 0명 / 건너뜀 167명.
  //
  // 실행 시작 시 `fetchGroupCapacity`로 포화를 미리 확인해 다음 순번 그룹으로 이월하지만,
  // 그 조회가 실패했거나 실행 중에 그룹이 꽉 찬 경우가 남는다. 후보를 더 방문해도 소용없으니
  // fatal로 즉시 중단한다. 포화 기준은 우리가 알 수 없다 — 관리화면 이웃수와 일치하지 않는다
  // (실측: 그룹1은 413명인데 여유, 그룹5는 152명인데 포화). 네이버의 maxCount만 신뢰한다.
  if (text.includes("이웃수가 초과") || text.includes("다른 그룹을 선택")) {
    throw new NeighborFatalError(
      "선택한 그룹이 네이버 기준 포화 상태(maxCount)입니다. 다른 그룹을 선택해 다시 실행해주세요."
    );
  }
  if (text.includes("신청이 불가") || text.includes("이웃을 추가할 수 없")) {
    return { status: "skipped", message: "이웃 추가 불가 블로그" };
  }
  return null;
}

async function processMobileBuddyAdd(
  context: BrowserContext,
  blogId: string,
  groupName: string,
  message: string
): Promise<{ status: NeighborResultStatus; message: string }> {
  const page = await context.newPage();
  // 안내("이미 추가한 이웃" 등)는 probe 실측상 본문 레이어로 뜨지만,
  // 혹시 native alert/confirm으로 뜨는 경우도 메시지를 수집해 분류에 활용한다.
  const dialogMessages: string[] = [];
  page.on("dialog", (dialog) => {
    const text = dialog.message();
    dialogMessages.push(text);
    if (dialog.type() === "alert") {
      // alert는 닫기만 하면 된다.
      dialog.accept().catch(() => {});
    } else if (text.includes("취소하시겠")) {
      // "신청을 취소하시겠습니까?" confirm에서 accept하면 기존 신청이 취소되므로 반드시 dismiss.
      dialog.dismiss().catch(() => {});
    } else if (text.includes("신청하시겠") || text.includes("추가하시겠")) {
      // 제출 확인 confirm은 진행.
      dialog.accept().catch(() => {});
    } else {
      dialog.dismiss().catch(() => {});
    }
  });

  try {
    await page.goto(`https://m.blog.naver.com/BuddyAddForm.naver?blogId=${encodeURIComponent(blogId)}`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    await page.waitForTimeout(1500);

    // 세션이 죽으면 BuddyAddForm이 nidlogin으로 튕긴다. 이때 본문엔 "서로이웃"이 없어
    // 예전엔 "폼 미노출" 건너뜀으로 잘못 보고됐다(50명 전원 skip의 실제 원인, 2026-06-17).
    // 한 후보만의 문제가 아니라 작업 전체가 무의미하므로 fatal로 즉시 중단시킨다.
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      throw new NeighborFatalError("네이버 세션이 만료됐습니다. npm run naver:login으로 다시 로그인해주세요.");
    }

    const bodyText = await page.evaluate(() => document.body.innerText).catch(() => "");
    const known = classifyBuddyAddText([bodyText, ...dialogMessages].join("\n"));
    if (known) return known;

    if (!bodyText.includes("서로이웃")) {
      return { status: "skipped", message: "서로이웃 신청 폼이 노출되지 않음(이웃추가만 가능하거나 비공개)" };
    }

    // 서로이웃 신청을 받지 않는 블로그는 라디오가 `disabled`로 렌더된다(probe 2026-08-11 실측:
    // `<input id="bothBuddyRadio" ng-disabled="true" disabled="disabled">`). 본문에는 "서로이웃을
    // 신청합니다." 문구가 그대로 남아 있어 위의 폼 노출 검사에 걸리지 않고, `selectMutualNeighbor()`의
    // 확인 로직도 **라벨 텍스트로 통과한다**. 그대로 진행하면 서로이웃이 아니라 일반 이웃추가가
    // 제출되고, 그게 "신청 완료"로 집계된다 — 조용히 다른 동작을 하는 자리라 명시적으로 건너뛴다.
    const mutualDisabled = await page
      .evaluate(() => {
        const radio = document.querySelector<HTMLInputElement>("#bothBuddyRadio");
        return radio ? radio.disabled || radio.getAttribute("ng-disabled") === "true" : false;
      })
      .catch(() => false);
    if (mutualDisabled) {
      return { status: "skipped", message: "서로이웃 신청을 받지 않는 블로그(신청 항목 비활성)" };
    }

    await selectMutualNeighbor(page);
    await selectGroup(page, groupName);
    await fillRequestMessage(page, message);
    await clickConfirmButton(page);
    await page.waitForTimeout(1800);

    const afterText = await page.evaluate(() => document.body.innerText).catch(() => "");
    const knownAfter = classifyBuddyAddText([afterText, ...dialogMessages].join("\n"));
    if (knownAfter) return knownAfter;
    if (afterText.includes("서로이웃 신청 완료") || afterText.includes("신청 완료")) {
      return { status: "requested", message: "서로이웃 신청 완료" };
    }
    // 제출 후 폼이 그대로 남아 있으면 제출이 실제로 안 된 것이다.
    const stillOnForm = afterText.includes("그룹을 선택해주세요");
    if (stillOnForm) {
      return { status: "failed", message: "신청 제출 후에도 폼이 남아 있음(제출 실패 추정)" };
    }
    return { status: "requested", message: "서로이웃 신청 제출" };
  } finally {
    await page.close().catch(() => {});
  }
}

async function selectMutualNeighbor(page: Page) {
  await page.waitForTimeout(500);

  const point = await page.evaluate(() => {
    const visible = (el: HTMLElement) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };

    // 1) 가장 안전한 대상: 텍스트가 정확히 "서로이웃"인 작은 label/span.
    const exact = Array.from(document.querySelectorAll<HTMLElement>("label, span, em, strong, div"))
      .filter(visible)
      .filter((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim() === "서로이웃")
      .sort((a, b) => {
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        return ar.width * ar.height - br.width * br.height;
      })[0];
    if (exact) {
      exact.scrollIntoView({ block: "center", inline: "center" });
      const clickable = exact.closest<HTMLElement>("label") ?? exact;
      const rect = clickable.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }

    // 2) 텍스트 노드 range로 "서로이웃" 글자 자체의 좌표를 찾는다.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const text = node.textContent ?? "";
      const idx = text.indexOf("서로이웃");
      if (idx >= 0 && !text.includes("무엇인가요")) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + "서로이웃".length);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
      }
      node = walker.nextNode();
    }

    // 3) 마지막 fallback: 두 번째 라디오의 실제 좌표.
    const radios = Array.from(document.querySelectorAll<HTMLInputElement>("input[type='radio']"));
    const second = radios[1];
    if (second) {
      const rect = second.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return null;
  }).catch(() => null);

  if (point) {
    await page.mouse.move(point.x, point.y).catch(() => {});
    await page.waitForTimeout(150);
    await page.mouse.click(point.x, point.y).catch(() => {});
  }

  // DOM check는 보조로만 수행한다. 실제 UI 클릭은 위의 텍스트/라디오 좌표 클릭이 담당한다.
  await page.locator("input[type='radio']").nth(1).check({ force: true }).catch(() => {});

  await page.waitForTimeout(500);
  const selected = await page.evaluate(() => {
    const radios = Array.from(document.querySelectorAll<HTMLInputElement>("input[type='radio']"));
    const second = radios[1];
    if (!second) return false;
    const label = second.closest("label") ?? document.querySelectorAll("label")[1];
    const text = (label?.textContent ?? "").replace(/\s+/g, " ").trim();
    return second.checked || second.getAttribute("aria-checked") === "true" || /선택|checked|on|active/.test(second.className) || text.includes("서로이웃");
  }).catch(() => false);
  if (!selected) throw new Error("서로이웃 라디오 선택 실패");
  await page.waitForTimeout(1000);
}

// 그룹 UI는 **두 분기 중 하나만** 렌더된다. AngularJS `ng-if`가 상호배타적이다(probe 2026-08-11 실측):
//
//   <!-- ngIf: bafCtrl.buddyGroupList.entityExist -->    → select#buddyGroupSelect (기존 그룹 선택)
//   <!-- ngIf: !bafCtrl.buddyGroupList.entityExist -->   → input#groupAddText  (새 그룹 이름 입력)
//
// 즉 **이웃그룹이 하나도 없는 계정**에는 select가 아예 없고 이름 입력칸이 뜬다. 예전 코드는
// select 분기만 알고 없으면 `page.locator("select").first()`로 폴백했는데, 그 자리에 있는 유일한
// select가 `#buddyGroupOpenYnSelect`(공개/비공개)라서 "그룹 '서로이웃' 선택 실패 (선택지: 공개, 비공개)"로
// 후보 전원이 실패했다(신규 계정 첫 실행에서 8/8 실패의 실제 원인).
async function selectGroup(page: Page, groupName: string) {
  const select = page.locator("select#buddyGroupSelect").first();
  const hasSelect = (await select.count().catch(() => 0)) > 0;

  // 그룹이 없는 계정: 이름을 입력하면 첫 신청 때 그룹이 만들어지고, 이후 요청부터는 select 분기로
  // 넘어간다. 공개 여부(#buddyGroupOpenYnSelect)는 네이버 기본값 '공개'를 그대로 둔다 — 이웃그룹
  // 공개 여부는 이 자동화가 정할 성질이 아니고, 기본값이 사용자가 수동으로 만들 때와 같다.
  if (!hasSelect) {
    const nameInput = page.locator("input#groupAddText").first();
    if ((await nameInput.count().catch(() => 0)) === 0) {
      // 두 분기 어디에도 해당하지 않으면 폼 구조가 바뀐 것이다. 폴백하면 엉뚱한 요소를 건드리게 되니 던진다.
      throw new Error("그룹 선택/생성 UI를 찾지 못했습니다(select#buddyGroupSelect·input#groupAddText 모두 없음).");
    }
    await nameInput.fill(groupName);
    const filled = await nameInput.inputValue().catch(() => "");
    if (filled !== groupName) throw new Error(`새 그룹 이름 입력 실패 (현재 값: '${filled}')`);
    return;
  }

  const target = select;

  await target.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});

  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await target.selectOption({ label: groupName }, { timeout: 5_000 });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await page.waitForTimeout(400);
    const selectedText = await target.evaluate(
      (el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent?.trim() ?? ""
    ).catch(() => "");
    if (selectedText === groupName) return;
    lastError = lastError || `현재 선택: '${selectedText}'`;
    await page.waitForTimeout(600);
  }

  const available = await target.evaluate(
    (el) => Array.from((el as HTMLSelectElement).options).map((o) => o.textContent?.trim()).join(", ")
  ).catch(() => "확인 불가");
  throw new Error(`그룹 '${groupName}' 선택 실패 (선택지: ${available}) ${lastError}`);
}

// 이웃 그룹을 관리자 페이지에서 새로 만든다 — 신청 폼(BuddyAddForm)에는 그룹 생성 UI가 없다
// (2026-08-28 probe: 폼의 '새그룹' option은 그 이름의 기존 그룹일 뿐, 이름 입력칸이 나타나지 않는다.
//  그룹이 하나도 없는 계정에서만 input#groupAddText 분기가 뜬다 — selectGroup 주석 참고).
// admin BuddyGroupManage 실측: button.btn_addgroup 클릭 → input[name='name'] 행 표시 → 이름 입력 후 저장.
async function createBuddyGroup(context: BrowserContext, groupName: string): Promise<void> {
  const page = await context.newPage();
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    // 생성 확인류 confirm은 진행, 그 외 alert도 닫는다.
    void dialog.accept().catch(() => {});
  });
  try {
    await page.goto(
      `https://admin.blog.naver.com/BuddyGroupManage.naver?blogId=${encodeURIComponent(requireBlogId())}`,
      { waitUntil: "domcontentloaded", timeout: 30_000 }
    );
    await page.waitForTimeout(1500);
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      throw new NeighborFatalError("네이버 세션이 만료됐습니다. 다시 로그인해주세요.");
    }

    await page.locator("button.btn_addgroup").first().click({ timeout: 10_000 });
    await page.waitForTimeout(800);

    const nameInput = page.locator("input[type='text'][name='name']").first();
    await nameInput.waitFor({ state: "visible", timeout: 5_000 });
    await nameInput.fill(groupName);

    // 추가 행의 저장은 Enter로 우선 시도하고, 안 먹으면 입력 행(tr) 안의 확인류 버튼을 누른다.
    await nameInput.press("Enter").catch(() => {});
    await page.waitForTimeout(1500);
    let created = await groupListedInBody(page, groupName);
    if (!created) {
      await page.evaluate((name) => {
        const input = document.querySelector<HTMLInputElement>("input[type='text'][name='name']");
        const row = input?.closest("tr") ?? input?.parentElement;
        const button = row
          ? Array.from(row.querySelectorAll<HTMLElement>("button, a, span")).find((el) =>
              /확인|저장|등록/.test((el.textContent ?? "").trim())
            )
          : undefined;
        if (input && input.value !== name) input.value = name;
        button?.click();
      }, groupName).catch(() => {});
      await page.waitForTimeout(1500);
      created = await groupListedInBody(page, groupName);
    }
    // 생성 확인이 안 되면 던진다 — 조용히 원래(포화) 그룹으로 돌아가면 후보 전원이 실패한다.
    if (!created) {
      throw new Error(
        `새 그룹 '${groupName}' 생성 확인 실패${dialogs.length > 0 ? ` (네이버 알림: ${dialogs.join(" / ")})` : ""}`
      );
    }
  } finally {
    await page.close().catch(() => {});
  }
}

// 그룹 목록 화면에 그룹명이 행으로 존재하는지 — 생성 검증. 새로고침해 입력칸 잔상을 배제한다.
async function groupListedInBody(page: Page, groupName: string): Promise<boolean> {
  await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
  await page.waitForTimeout(1000);
  const body = await page.evaluate(() => document.body.innerText).catch(() => "");
  return body.split("\n").some((line) => line.trim().startsWith(groupName));
}

async function fillRequestMessage(page: Page, message: string) {
  const textarea = page.locator("textarea").first();
  if (await textarea.isVisible().catch(() => false)) {
    await textarea.fill(message);
    return;
  }
  const editable = page.locator("[contenteditable='true']").first();
  if (await editable.isVisible().catch(() => false)) {
    await editable.fill(message);
  }
}

async function clickConfirmButton(page: Page) {
  const clicked = await clickButtonByText(page, ["확인", "신청"]);
  if (!clicked) throw new Error("확인 버튼을 찾지 못했습니다.");
}

async function clickButtonByText(page: Page, texts: string[]): Promise<boolean> {
  return page.evaluate((needles) => {
    const visible = (el: HTMLElement) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const isDisabled = (el: HTMLElement) => {
      return el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true" || el.className.toString().includes("disabled");
    };
    const textOf = (el: HTMLElement) => [
      el.textContent ?? "",
      el.getAttribute("value") ?? "",
      el.getAttribute("title") ?? "",
      el.getAttribute("aria-label") ?? "",
    ].join(" ").replace(/\s+/g, " ").trim();

    const direct = Array.from(document.querySelectorAll<HTMLElement>(
      "button, a, [role='button'], input[type='button'], input[type='submit'], .btn_next, .button_next, [class*='next'], [class*='Next']"
    ));
    const target = direct.find((el) => {
      if (!visible(el) || isDisabled(el)) return false;
      const text = textOf(el);
      return needles.some((needle) => text === needle || text.includes(needle));
    });
    if (target) {
      target.click();
      return true;
    }

    // 버튼 내부 span/div에만 텍스트가 있는 경우: 텍스트 요소의 클릭 가능한 조상을 누른다.
    const all = Array.from(document.querySelectorAll<HTMLElement>("body *"));
    const textNode = all.find((el) => {
      if (!visible(el)) return false;
      const text = [el.textContent ?? "", el.getAttribute("value") ?? "", el.getAttribute("title") ?? ""].join(" ").trim();
      return needles.some((needle) => text === needle);
    });
    const clickable = textNode?.closest<HTMLElement>("button, a, [role='button'], input[type='button'], input[type='submit'], .btn_next, .button_next, [class*='next'], [class*='Next']") ?? textNode;
    if (clickable && visible(clickable) && !isDisabled(clickable)) {
      clickable.click();
      return true;
    }
    return false;
  }, texts).catch(() => false);
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("서로이웃 신청 작업이 취소되었습니다.");
}

async function waitBeforeNextRequest(seconds: number, extraMs: number, signal?: AbortSignal) {
  // 무작위 추가 시간은 매번 같은 간격으로 신청하지 않기 위한 것이라 재현성이 필요 없다
  // (발행 스케줄러와 반대 — 그쪽은 재계산 때 같은 결과가 나와야 한다).
  const extra = Math.floor(Math.random() * Math.max(0, extraMs));
  const ms = Math.max(0, seconds * 1000 + extra);
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("서로이웃 신청 작업이 취소되었습니다."));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("서로이웃 신청 작업이 취소되었습니다."));
    }, { once: true });
  });
}
