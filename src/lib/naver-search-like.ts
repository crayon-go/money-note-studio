import { chromium, type Browser, type BrowserContext, type Frame } from "playwright";
import { desktopUserAgent } from "./browser-ua";
import { NAVER_SESSION_PATH } from "./naver-session";
import { clickLikeButton } from "./naver-like-button";
import { createSearchFeeder, gotoMobileSearch } from "./naver-search-feeder";
import { recordLikeHistory } from "./neighbor-like-history";
import fs from "node:fs";
import { breakerMessage, failureBreakerThreshold, likePace, nextPaceMs } from "./automation-pace";
import { rollRunTarget, runTargetNotice, type RunTargetEvent } from "./neighbor-run-target";
import { intSetting } from "./settings";

// 검색 하트 자동화.
//
// 흐름:
//   1) 키워드로 모바일 블로그 검색(SectionPostSearch) → 검색 결과에서 blogId·logNo 수집
//   2) 각 글의 PC PostView(blog.naver.com)로 진입
//   3) 공감 버튼을 찾아, 아직 안 눌렀으면 누른다 (클릭 로직은 naver-like-button.ts 공용)
//
// 주의(실측): 모바일 m.blog PostView는 공감 위젯(reaction.js)이 로드되지 않아 클릭이
// 무시된다. 그래서 검색만 모바일, 좋아요는 PC PostView로 처리한다.
// 클릭 방식 상세(레이어 공감 버튼 dispatch)는 naver-like-button.ts 주석 참고.

export interface SearchLikeInput {
  keyword: string;
  targetCount: number;
  headed?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: SearchLikeEvent) => void;
}

export type SearchLikeEvent =
  | { type: "step"; message: string }
  | { type: "result"; status: "liked" | "already-liked" | "skipped" | "failed"; message: string; index: number; url?: string }
  | RunTargetEvent
  | { type: "summary"; summary: SearchLikeSummary };

export interface SearchLikeSummary {
  visited: number;
  liked: number;
  alreadyLiked: number;
  skipped: number;
  failed: number;
  /** 이번 실행의 목표(무작위 폭 적용 후). 진행률·자동실행 이력이 이 값을 쓴다. */
  target: number;
}

const ABORT_MESSAGE = "검색 하트 자동화 작업이 취소되었습니다.";

export async function runSearchLikes(input: SearchLikeInput): Promise<SearchLikeSummary> {
  if (!fs.existsSync(NAVER_SESSION_PATH)) throw new Error(`세션 없음: ${NAVER_SESSION_PATH}. npm run naver:login 실행 필요`);

  const keyword = input.keyword.trim();
  if (!keyword) throw new Error("검색 키워드가 비어 있습니다.");

  // 설정 개수를 그대로 쓰지 않고 무작위 폭 안에서 흔든다(설정: like_count_spread).
  // 이웃새글 하트와 같은 폭을 공유한다 — 둘 다 "오늘 하트 몇 개"라는 한 가지 활동량이다.
  const spread = intSetting("like_count_spread");
  const targetCount = rollRunTarget(input.targetCount, spread);
  const summary: SearchLikeSummary = { visited: 0, liked: 0, alreadyLiked: 0, skipped: 0, failed: 0, target: targetCount };
  input.onEvent?.({ type: "target", target: targetCount, configured: input.targetCount });
  const rollNotice = runTargetNotice(targetCount, input.targetCount, spread, "개");
  if (rollNotice) input.onEvent?.({ type: "step", message: rollNotice });
  const browser: Browser = await chromium.launch({
    headless: !input.headed,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const context: BrowserContext = await browser.newContext({
    storageState: NAVER_SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1440, height: 1100 },
    userAgent: desktopUserAgent(browser),
  });

  try {
    const page = await context.newPage();
    input.onEvent?.({ type: "step", message: `'${keyword}' 모바일 블로그 검색 접속` });
    await gotoMobileSearch(page, keyword);
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) throw new Error("네이버 로그인 만료. npm run naver:login 실행 필요");

    // 후보는 부족하면 검색 페이지를 추가 스크롤해 보충한다.
    // (이미하트·실패가 많아도 '하트' 수가 목표에 도달할 때까지 진행 가능)
    const feeder = createSearchFeeder(page, {
      dedupe: "post",
      onStep: (message) => input.onEvent?.({ type: "step", message }),
      signal: input.signal,
      abortMessage: ABORT_MESSAGE,
    });
    await feeder.prefetch(targetCount * 2);
    input.onEvent?.({ type: "step", message: `검색 결과 글 ${feeder.size()}개 수집 (부족하면 추가 수집)` });

    // 하트(liked) 수가 목표에 도달할 때까지 반복. 비정상 상황 대비 확인 수 안전 상한.
    const maxVisits = Math.max(targetCount * 5, targetCount + 30);
    let index = 0;
    let consecutiveFailures = 0;
    const breakerThreshold = failureBreakerThreshold();
    const pace = likePace();
    while (summary.liked < targetCount) {
      throwIfAborted(input.signal);
      if (summary.visited >= maxVisits) {
        input.onEvent?.({ type: "step", message: `확인 안전 상한(${maxVisits}개) 도달 — 작업을 종료합니다.` });
        break;
      }
      const post = await feeder.next();
      if (!post) {
        input.onEvent?.({ type: "step", message: "검색 결과에서 더 이상 새 글을 찾지 못해 종료합니다." });
        break;
      }
      index++;
      const pcUrl = `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(post.blogId)}&logNo=${post.logNo}`;
      // 여기서 하트 이력(DB)으로 미리 건너뛰지 않는다 — 이미 눌렀는지는 글을 열어 버튼
      // 상태를 읽는 `clickLikeButton()`이 판정하고, 눌려 있으면 '이미하트'로 손대지 않는다.
      // DB 이력은 다른 기기·수동 하트·취소를 모르므로 "이력 없음"이 "안 눌림"을 뜻하지 않는다.
      // 확인(visited) = 하트+이미하트+건너뜀+실패 합 (글 1개당 결과 1건 보장)
      summary.visited++;
      let result: { status: "liked" | "already-liked" | "skipped" | "failed"; message: string };
      try {
        result = await openPostAndLike(context, pcUrl, input.onEvent);
      } catch (err) {
        result = { status: "failed", message: err instanceof Error ? err.message : String(err) };
      }
      if (result.status === "liked") summary.liked++;
      else if (result.status === "already-liked") summary.alreadyLiked++;
      else if (result.status === "skipped") summary.skipped++;
      else summary.failed++;
      recordLikeHistory({
        source: "search",
        blogId: post.blogId,
        logNo: post.logNo,
        postUrl: pcUrl,
        keyword,
        status: result.status,
        message: result.message,
      });
      input.onEvent?.({ type: "result", index, url: pcUrl, ...result });

      if (result.status === "failed") {
        consecutiveFailures++;
        if (consecutiveFailures >= breakerThreshold) {
          input.onEvent?.({ type: "step", message: breakerMessage(breakerThreshold, "세션 만료나 위젯 변경") });
          break;
        }
      } else {
        consecutiveFailures = 0;
      }
      // 사람은 글 하나 보는 데 수 초 걸린다 — 매번 같은 간격이면 기계라는 게 드러나므로
      // 기본 간격에 무작위 추가 시간을 더한다.
      await page.waitForTimeout(nextPaceMs(pace));
    }

    input.onEvent?.({ type: "summary", summary });
    return summary;
  } finally {
    await browser.close().catch(() => {});
  }
}

async function openPostAndLike(
  context: BrowserContext,
  postUrl: string,
  onEvent?: (event: SearchLikeEvent) => void
): Promise<{ status: "liked" | "already-liked" | "skipped" | "failed"; message: string }> {
  const page = await context.newPage();
  try {
    onEvent?.({ type: "step", message: `글 진입: ${postUrl}` });
    await page.goto(postUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(3000);
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) throw new Error("네이버 로그인 만료");

    // 공감 버튼 위치는 스킨에 따라 다르다: 메인 문서에 직접 있거나(mainFrame 없음),
    // mainFrame iframe 안에 있다. 둘 다 확인한다.
    const frames: Frame[] = [page.mainFrame(), ...page.frames().filter((f) => f.name() === "mainFrame")];
    let button = null;
    for (const frame of frames) {
      const candidate = frame.locator("a.u_likeit_button").first();
      await candidate.waitFor({ state: "attached", timeout: 4000 }).catch(() => {});
      if ((await candidate.count().catch(() => 0)) > 0) {
        button = candidate;
        break;
      }
    }
    if (!button) return { status: "skipped", message: "공감 버튼을 찾지 못함" };

    // 클릭·상태판정은 공용 로직(레이어 공감 버튼 dispatch)으로 처리.
    return await clickLikeButton(button);
  } finally {
    await page.close().catch(() => {});
  }
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error(ABORT_MESSAGE);
}
