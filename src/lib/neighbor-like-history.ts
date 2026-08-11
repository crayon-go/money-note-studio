import { db } from "./db";

export type LikeHistorySource = "feed" | "search";
export type LikeHistoryStatus = "liked" | "already-liked" | "skipped" | "failed";

export interface LikeHistoryInput {
  source: LikeHistorySource;
  blogId: string;
  logNo: string;
  postUrl: string;
  keyword?: string | null;
  status: LikeHistoryStatus;
  message?: string | null;
}

export function normalizePostIdentity(rawUrl: string): { blogId: string; logNo: string; postUrl: string } | null {
  const blogId =
    rawUrl.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)\/\d{6,}/)?.[1] ??
    rawUrl.match(/m\.blog\.naver\.com\/([A-Za-z0-9_-]+)\/\d{6,}/)?.[1] ??
    rawUrl.match(/[?&]blogId=([A-Za-z0-9_-]+)/)?.[1];
  const logNo =
    rawUrl.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d{6,})/)?.[1] ??
    rawUrl.match(/m\.blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d{6,})/)?.[1] ??
    rawUrl.match(/[?&]logNo=(\d{6,})/)?.[1];
  if (!blogId || !logNo) return null;
  return {
    blogId: decodeURIComponent(blogId),
    logNo,
    postUrl: `https://blog.naver.com/${decodeURIComponent(blogId)}/${logNo}`,
  };
}

// 이 파일에 "최근 N일 안에 하트한 글인지" 판정이 **없는 것은 의도다.**
//
// 2026-08-11 제거했다. 그 판정은 방문 전 필터였고, 존재 이유는 "같은 글에 하트를 두 번
// 누르면 취소된다"였다. 그런데 그건 여기서 막을 문제가 아니다 — `naver-like-button.ts`가
// 누르기 **전에** 버튼 상태를 읽어 이미 눌려 있으면 `already-liked`로 반환하고 손을 대지
// 않는다(face·레이어 양쪽의 `aria-pressed`/`on` class를 보고, reaction.js 바인딩까지
// 기다린다). 그게 유일하게 믿을 수 있는 기준이다. DB 이력은 다른 기기·수동 하트·취소를
// 모르기 때문에 "이력이 없다"가 "안 눌려 있다"를 뜻하지 않는다.
//
// 반대 방향의 손해는 실재했다. 이력만 보고 건너뛰면 **아직 안 누른 글도 건너뛴다**(실패로
// 기록된 시도, 이력이 남은 뒤 취소한 글). 그래서 판정을 버튼 상태 한 곳으로 모았다.
// 아래 기록 함수는 남긴다 — 활동 요약·중복 방문 분석에 쓰인다.

export function recordLikeHistory(input: LikeHistoryInput): void {
  db()
    .prepare(
      `INSERT INTO neighbor_like_history
         (source, blog_id, log_no, post_url, keyword, status, message, liked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
       ON CONFLICT(source, blog_id, log_no) DO UPDATE SET
         post_url = excluded.post_url,
         keyword = excluded.keyword,
         status = excluded.status,
         message = excluded.message,
         liked_at = datetime('now', 'localtime')`
    )
    .run(input.source, input.blogId, input.logNo, input.postUrl, input.keyword ?? null, input.status, input.message ?? null);
}
