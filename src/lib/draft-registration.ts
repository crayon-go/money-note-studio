import type Database from "better-sqlite3";

// 보관 상태나 최신 초안만으로 등록 여부를 판단하지 않는다. 이전 초안의 등록 이력도 보호한다.
export function hasProtectedTopicRegistration(conn: Database.Database, topicId: number): boolean {
  return !!conn.prepare(`SELECT 1 FROM publish_schedules ps
    JOIN drafts d ON d.id = ps.draft_id
    WHERE d.topic_id = ? AND ps.status IN ('processing', 'submitted', 'submitted_unverified')
    LIMIT 1`).get(topicId);
}
