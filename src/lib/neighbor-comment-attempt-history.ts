import { db } from "./db";
import { intSetting } from "./settings";
import { SQL_NOW, SQL_SINCE } from "./kst";

export type CommentAttemptSource = "neighbor" | "search";
export type CommentAttemptStatus = "commented" | "no-new-post" | "skipped" | "failed";

export interface CommentAttemptInput {
  source: CommentAttemptSource;
  blogId: string;
  logNo?: string | null;
  postUrl?: string | null;
  keyword?: string | null;
  status: CommentAttemptStatus;
  message?: string | null;
  commentText?: string | null;
}

/** 같은 블로그 검색 댓글 쿨다운(일). 설정값(comment_blog_cooldown_days)을 읽는다. */
export function searchCommentBlogCooldownDays(): number {
  return intSetting("comment_blog_cooldown_days");
}

export function hasRecentSearchCommentForBlog(blogId: string, days?: number): boolean {
  const window = days ?? searchCommentBlogCooldownDays();
  const row = db()
    .prepare(
      `SELECT 1 FROM neighbor_comment_attempt_history
       WHERE source = 'search'
         AND blog_id = ?
         AND status = 'commented'
         AND attempted_at >= ${SQL_SINCE}
       LIMIT 1`
    )
    .get(blogId, `-${window} days`);
  return Boolean(row);
}

export function recordCommentAttempt(input: CommentAttemptInput): void {
  db()
    .prepare(
      `INSERT INTO neighbor_comment_attempt_history
         (source, blog_id, log_no, post_url, keyword, status, message, comment_text, attempted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${SQL_NOW})`
    )
    .run(
      input.source,
      input.blogId,
      input.logNo ?? null,
      input.postUrl ?? null,
      input.keyword ?? null,
      input.status,
      input.message ?? null,
      input.commentText ?? null
    );
}
