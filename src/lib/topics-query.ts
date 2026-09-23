// topics 목록 조회 — page.tsx (SSR)와 /api/topics (CSR) 양쪽이 같은 결과를 보도록 1곳에서 관리.
//
// 부수효과: scheduled_at이 지난 확인 완료 항목은 'published'로 자동 전환.

import { db } from "./db";
import { parseKstStamp, SQL_JULIAN_NOW } from "./kst";
import { getRecoverySummary } from "./recovery-store";
import type { RecoverySummary } from "./recovery-model";
import { reviewCompletionIssues, reviewCompletionIssuesAsync } from "./topic-state";
import { getJob, jobKey } from "./job-registry";
import { currentDraftImageOperation } from "./draft-image-lock";
import { projectTopicWorkflow, type TopicWorkflow } from "./topic-workflow";

export interface TopicListRow {
  id: number;
  title: string;
  keyword: string | null;
  category: string;
  difficulty: number;
  status: string;
  sort_order: number;
  created_at: string;
  draft_id: number | null;
  scheduled_at: string | null;
  schedule_status: "pending" | "processing" | "submitted" | "submitted_unverified" | "failed" | null;
  naver_post_url: string | null;
  topic_source: string | null;
  topic_intent: string | null;
  topic_cluster: string | null;
  topic_strategy: string | null;
  suggestion_score: number | null;
  suggestion_reason: string | null;
  competition_score: number | null;
  competition_summary: string | null;
  recommendation_context?: string | null;
  recoverySummary?: RecoverySummary;
  workflow?: TopicWorkflow;
}

// 발행 시각 지난 submitted 항목 → published 자동 전환.
// 시각 비교는 julianday로 한다. scheduled_at은 이제 다른 컬럼과 같은 KST 문자열이라
// 문자열 비교도 맞지만, 예전 ISO-Z 값이 남아 있어도(백업에서 되살린 DB 등) 같은 결과가
// 나오는 편이 안전하다 — julianday는 두 형식을 모두 읽는다.
//
// listTopics()가 호출될 때(페이지 로드/topics API)뿐 아니라, 백그라운드 ticker(autopilot 등)도
// 호출할 수 있도록 분리. 페이지를 열지 않아도 상태가 최신으로 유지된다.
// 반환: 이번 호출에서 published로 전환된 행 수.
export function syncPublishedStatus(): number {
  const result = db()
    .prepare(
      `UPDATE topics SET status = 'published'
       WHERE status = 'scheduled'
         AND id IN (
           SELECT t.id FROM topics t
           JOIN drafts d ON d.topic_id = t.id
           JOIN publish_schedules ps ON ps.draft_id = d.id
            WHERE ps.status = 'submitted'
             AND julianday(ps.scheduled_at) < ${SQL_JULIAN_NOW}
         )`
    )
    .run();
  return result.changes;
}

export function listTopics(): TopicListRow[] {
  const conn = db();

  syncPublishedStatus();

  // 편집은 최신 초안을 보되 예약은 이전 초안까지 확인한다. 등록 보호 상태를 먼저 표시한다.
  const rows = conn
    .prepare(
      `WITH latest_draft AS (
         SELECT topic_id, MAX(id) as draft_id FROM drafts GROUP BY topic_id
       )
       SELECT t.*,
              CASE WHEN t.status IN ('scheduled', 'published') THEN COALESCE(ps.draft_id, ld.draft_id)
                ELSE ld.draft_id END AS draft_id,
               ps.scheduled_at,
               ps.status as schedule_status,
               ps.naver_post_url,
               ps.draft_id AS schedule_draft_id,
               (SELECT GROUP_CONCAT(s.status) FROM publish_schedules s
                 JOIN drafts d ON d.id=s.draft_id WHERE d.topic_id=t.id) AS registration_statuses,
               (SELECT GROUP_CONCAT(d.id) FROM drafts d WHERE d.topic_id=t.id) AS draft_ids
       FROM topics t
       LEFT JOIN latest_draft ld ON ld.topic_id = t.id
        LEFT JOIN publish_schedules ps ON ps.id = (
          SELECT s.id FROM publish_schedules s JOIN drafts d ON d.id=s.draft_id
          WHERE d.topic_id=t.id
          ORDER BY CASE s.status WHEN 'processing' THEN 0 WHEN 'submitted_unverified' THEN 1
            WHEN 'submitted' THEN 2 WHEN 'pending' THEN 3 WHEN 'failed' THEN 4 ELSE 5 END, s.id DESC LIMIT 1
        )
       ORDER BY
         CASE t.status
           WHEN 'review' THEN 1
           WHEN 'thumbnailing' THEN 2
           WHEN 'drafting' THEN 3
           WHEN 'queued' THEN 4
           WHEN 'review_done' THEN 5
            WHEN 'scheduled' THEN 6
            WHEN 'published' THEN 7
           WHEN 'archived' THEN 8
         END,
         ps.scheduled_at ASC,
         t.sort_order, t.id`
    )
    .all() as (TopicListRow & { registration_statuses: string | null; draft_ids: string | null; schedule_draft_id: number | null })[];
  const recovering = new Set((conn.prepare(`SELECT topic_id, lease_until FROM recovery_sessions
    WHERE owner_token IS NOT NULL AND status='running'`).all() as { topic_id: number; lease_until: string | null }[])
    .filter((row) => row.lease_until && parseKstStamp(row.lease_until).getTime() > Date.now()).map((row) => row.topic_id));
  return rows.map(({ registration_statuses, draft_ids, schedule_draft_id, ...row }) => {
    const draftJob = getJob(jobKey("draft", row.id));
    const imageActive = (draft_ids ?? "").split(",").filter(Boolean).some((id) =>
      currentDraftImageOperation(Number(id)) || getJob(jobKey("thumbnails", Number(id)))?.status === "running");
    const activity = recovering.has(row.id) ? "recovery" : imageActive ? "images" : draftJob?.status === "running" ? "draft" : null;
    let issues: string[] | null = null;
    if (!activity && ["review", "review_done", "scheduled"].includes(row.status) &&
        !["processing", "submitted", "submitted_unverified"].includes(row.schedule_status ?? "")) {
      try {
        issues = reviewCompletionIssues(row.id, row.draft_id ?? undefined,
          row.scheduled_at ? parseKstStamp(row.scheduled_at) : undefined);
      } catch {
        // 한 원고의 손상으로 목록 전체를 숨기지 않는다. 미검사는 준비 완료가 아니라 보류다.
        issues = ["현재 원고의 검토 정보를 읽지 못했습니다. 편집 화면에서 확인해 주세요."];
      }
    }
    return {
      ...row,
      ...(row.draft_id === null ? {} : { recoverySummary: getRecoverySummary(row.draft_id) }),
      workflow: projectTopicWorkflow({ status: row.status,
        draftId: ["processing", "submitted", "submitted_unverified"].includes(row.schedule_status ?? "") ? schedule_draft_id : row.draft_id,
        scheduleStatus: row.schedule_status, registrationStatuses: (registration_statuses ?? "").split(",").filter(Boolean),
        issues, activity, cancelRequested: (draftJob?.meta.abort as AbortController | undefined)?.signal.aborted }),
    };
  });
}

export async function listTopicsAsync(): Promise<TopicListRow[]> {
  const rows = listTopics();
  for (const row of rows) {
    if (!row.workflow || row.workflow.active || !["review", "review_done", "scheduled"].includes(row.status) ||
        !["held", "review", "ready", "pending", "failed"].includes(row.workflow.state)) continue;
    let issues: string[];
    try {
      issues = await reviewCompletionIssuesAsync(row.id, row.draft_id ?? undefined,
        row.scheduled_at ? parseKstStamp(row.scheduled_at) : undefined);
    } catch {
      // 파일 조회 실패도 준비 완료로 표시하지 않는다. 조회만 하며 복구는 시작하지 않는다.
      issues = ["현재 원고의 이미지 검사를 완료하지 못했습니다. 다시 확인해 주세요."];
    }
    const current = projectTopicWorkflow({ status: row.status, draftId: row.draft_id,
      scheduleStatus: row.schedule_status, issues });
    row.workflow = { ...current, canDelete: row.workflow.canDelete, canRevert: row.workflow.canRevert };
  }
  return rows;
}
