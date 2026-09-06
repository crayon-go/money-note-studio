import { db } from "./db";
import { SQL_SINCE } from "./kst";

export interface NeighborActivitySummary {
  requests7d: number;
  accepted7d: number;
  likes7d: number;
  searchLikes7d: number;
  feedLikes7d: number;
  comments7d: number;
  searchComments7d: number;
  neighborComments7d: number;
  failedComments7d: number;
  skippedComments7d: number;
  recentSkips: { source: string; message: string; count: number }[];
}

function count(sql: string, params: unknown[] = []): number {
  const row = db().prepare(sql).get(...params) as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

// 기준 시각은 KST다(`SQL_SINCE`). 예전에는 `datetime('now', ?)`(UTC)로 비교했는데 이웃 이력
// 컬럼은 전부 KST여서 "최근 7일"이 실제로는 6일 15시간이었다 — 개수가 조용히 모자라게 나오고,
// 그 숫자를 보고 신청량을 올린 전례가 있다.
export function getNeighborActivitySummary(days = 7): NeighborActivitySummary {
  const since = `-${Math.max(1, Math.floor(days))} days`;
  const recentSkips = db()
    .prepare(
      `SELECT source, COALESCE(message, status) AS message, COUNT(*) AS count
       FROM neighbor_comment_attempt_history
       WHERE status IN ('skipped', 'no-new-post', 'failed')
         AND attempted_at >= ${SQL_SINCE}
       GROUP BY source, COALESCE(message, status)
       ORDER BY count DESC
       LIMIT 5`
    )
    .all(since) as { source: string; message: string; count: number }[];

  return {
    requests7d: count(`SELECT COUNT(*) AS cnt FROM neighbor_request_history WHERE requested_at >= ${SQL_SINCE}`, [since]),
    accepted7d: count(`SELECT COUNT(*) AS cnt FROM neighbor_request_history WHERE accepted_at >= ${SQL_SINCE}`, [since]),
    likes7d: count(`SELECT COUNT(*) AS cnt FROM neighbor_like_history WHERE status IN ('liked', 'already-liked') AND liked_at >= ${SQL_SINCE}`, [since]),
    searchLikes7d: count(`SELECT COUNT(*) AS cnt FROM neighbor_like_history WHERE source = 'search' AND status IN ('liked', 'already-liked') AND liked_at >= ${SQL_SINCE}`, [since]),
    feedLikes7d: count(`SELECT COUNT(*) AS cnt FROM neighbor_like_history WHERE source = 'feed' AND status IN ('liked', 'already-liked') AND liked_at >= ${SQL_SINCE}`, [since]),
    comments7d: count(`SELECT COUNT(*) AS cnt FROM neighbor_comment_attempt_history WHERE status = 'commented' AND attempted_at >= ${SQL_SINCE}`, [since]),
    searchComments7d: count(`SELECT COUNT(*) AS cnt FROM neighbor_comment_attempt_history WHERE source = 'search' AND status = 'commented' AND attempted_at >= ${SQL_SINCE}`, [since]),
    neighborComments7d: count(`SELECT COUNT(*) AS cnt FROM neighbor_comment_attempt_history WHERE source = 'neighbor' AND status = 'commented' AND attempted_at >= ${SQL_SINCE}`, [since]),
    failedComments7d: count(`SELECT COUNT(*) AS cnt FROM neighbor_comment_attempt_history WHERE status = 'failed' AND attempted_at >= ${SQL_SINCE}`, [since]),
    skippedComments7d: count(`SELECT COUNT(*) AS cnt FROM neighbor_comment_attempt_history WHERE status IN ('skipped', 'no-new-post') AND attempted_at >= ${SQL_SINCE}`, [since]),
    recentSkips,
  };
}
