import type { NaverPublishInput, NaverPublishResult } from "./naver-publisher";

export interface NaverPublishOutcome {
  // accepted: 예약 발행 요청이 알림 없이 끝났다. 네이버는 예약 글 주소를 발행 시각 전에는 주지 않아
  // confirmed(글 주소 확인)와 구분한다 — 주소는 발행 뒤 `post-url-backfill.ts`가 글목록에서 채운다.
  status: "confirmed" | "accepted" | "unverified" | "not-submitted" | "failed";
  url?: string;
  reason?: string;
}

// 이 단계들은 최종 제출보다 앞이다. 모르는 단계는 재등록 가능한 실패로 추정하지 않는다.
const BEFORE_SUBMISSION = new Set([
  "preflight", "navigate", "dismiss-help-dim", "fill-title", "set-body-align-left",
  "fill-body", "insert-cover-image", "enable-ai-mark", "focus-body-end", "type-related-urls",
  "save-draft", "open-publish-panel", "set-category", "set-visibility", "set-tags",
  "set-reserve-time", "ensure-panel-after-reserve", "set-mode-now", "stop-before-final",
]);

/** 호출 후 결과만 분류한다. confirmed도 글 URL 이동 확인이며 본문·예약 시각 검증은 아니다. */
export function classifyNaverPublishResult(
  input: Pick<NaverPublishInput, "blogId" | "mode" | "stopBeforeFinalSubmit">,
  result: NaverPublishResult,
  submissionAttempted = false,
): NaverPublishOutcome {
  const unknown: NaverPublishOutcome = {
    status: "unverified",
    reason: "네이버 등록 여부를 확인하지 못했습니다. 다시 실행하지 말고 네이버에서 글·예약 목록을 직접 확인하세요.",
  };
  if (!result || typeof result !== "object" || typeof result.ok !== "boolean" ||
      typeof result.lastStep !== "string" ||
      (result.url !== undefined && typeof result.url !== "string") ||
      (result.error !== undefined && typeof result.error !== "string") ||
      (result.alertsAfterSubmit !== undefined &&
        (!Array.isArray(result.alertsAfterSubmit) || result.alertsAfterSubmit.some((a) => typeof a !== "string")))) return unknown;

  const afterSubmission = submissionAttempted ||
    result.lastStep === "click-final-publish" || result.lastStep === "wait-post-url";
  if (!result.ok) {
    if (afterSubmission) return unknown;
    const knownBefore = BEFORE_SUBMISSION.has(result.lastStep) ||
      /^fill-body:(?:block|sticker):[1-9]\d*\/[1-9]\d*$/.test(result.lastStep) ||
      /^fill-body:image:[1-9]\d*\/[1-9]\d*(?::(?:button|set-file|wait-insert))?$/.test(result.lastStep);
    return knownBefore
      ? { status: "failed", reason: typeof result.error === "string" && result.error ? result.error : "최종 제출 전 발행 작업이 실패했습니다." }
      : unknown;
  }
  if (result.error) return unknown;

  if (input.mode === "draft" || input.stopBeforeFinalSubmit) {
    if (afterSubmission) return unknown;
    const completed = input.mode === "draft" ? result.lastStep === "save-draft" : result.lastStep === "stop-before-final";
    return completed ? { status: "not-submitted" } : unknown;
  }
  // 예약 발행은 주소 없이 끝나는 것이 정상이다(2026-09-26 실측: 주소 없이 "보류"된 3건이 전부
  // 네이버 예약 목록에 올라가 있었다). 클릭 뒤 알림이 하나라도 떴거나 알림 기록 자체가 없으면
  // 여전히 확인 대기다 — 재등록하면 중복 발행이 되므로 모르는 쪽으로 기운다.
  if (input.mode === "reserve" && result.lastStep === "wait-post-url" && result.url === undefined) {
    const alerts = result.alertsAfterSubmit;
    if (!alerts) return unknown;
    if (alerts.length) return { ...unknown, reason: `${unknown.reason} (네이버 알림: "${alerts[alerts.length - 1]}")` };
    return { status: "accepted" };
  }
  if ((input.mode !== "now" && input.mode !== "reserve") || result.lastStep !== "wait-post-url" ||
      typeof input.blogId !== "string" || !/^[A-Za-z0-9_-]+$/.test(input.blogId) ||
      typeof result.url !== "string") return unknown;

  // URL 파서의 공백·역슬래시·경로 정규화가 잘못된 주소를 확인 근거로 바꾸지 않게 한다.
  const raw = /^https:\/\/(?:blog\.naver\.com|m\.blog\.naver\.com)(?::443)?(\/[^?#]*)?(?:[?#].*)?$/i.exec(result.url);
  if (!raw || /[\s\\]/.test(result.url)) return unknown;
  try {
    const url = new URL(result.url);
    if (url.protocol !== "https:" || !["blog.naver.com", "m.blog.naver.com"].includes(url.hostname) ||
        url.username || url.password || url.port || url.pathname !== (raw[1] || "/")) return unknown;
    let logNo: string | undefined;
    if (url.pathname === "/PostView.naver") {
      if (url.searchParams.getAll("blogId").length !== 1 || url.searchParams.get("blogId") !== input.blogId ||
          url.searchParams.getAll("logNo").length !== 1) return unknown;
      logNo = url.searchParams.get("logNo") ?? undefined;
    } else {
      const post = /^\/([A-Za-z0-9_-]+)\/([1-9]\d*)\/?$/.exec(url.pathname);
      if (!post || post[1] !== input.blogId) return unknown;
      logNo = post[2];
      if (url.searchParams.getAll("blogId").some((id) => id !== input.blogId) ||
          url.searchParams.getAll("logNo").some((id) => id !== logNo)) return unknown;
    }
    if (!logNo || !/^[1-9]\d*$/.test(logNo)) return unknown;
    return { status: "confirmed", url: `https://blog.naver.com/${input.blogId}/${logNo}` };
  } catch {
    // 파싱 실패는 미등록 증거가 아니므로 이력을 보존하고 사람이 확인하게 한다.
    return unknown;
  }
}
