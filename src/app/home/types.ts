import type { RecoverySummary } from "@/lib/recovery-model";
import type { TopicWorkflow } from "@/lib/topic-workflow";

export type TopicStatus =
  | "queued"
  | "drafting"
  | "thumbnailing"
  | "review"
  | "review_done"
  | "scheduled"
  | "published"
  | "archived";

export interface TopicRow {
  id: number;
  title: string;
  keyword: string | null;
  category: string;
  difficulty: number;
  status: TopicStatus;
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

export interface TopicRecommendationResponse {
  added: number;
  ids: number[];
  skipped?: string;
  warnings: string[];
  dedupeRejected: { title: string; against: string; reason: string }[];
}

export interface TopicClusterSummary {
  cluster: string;
  posts: number;
  queued: number;
  review: number;
  scheduled: number;
  published: number;
  latestCreatedAt: string | null;
  sampleTitles: string[];
}

export type Status = TopicRow["status"];

// 'candidates'  : queued + drafting + review (작업 진행 중)
// 'review_done' : 검토 완료 — 다음 '발행' 버튼 클릭 대상
// 'scheduled'   : 시각 배정부터 등록 확인까지의 예약 현황
// 'published'   : 실제 발행 완료
export type Section = "candidates" | "review_done" | "scheduled" | "published" | "archived";

export interface CreatingState {
  topicId: number;
  draftId: number | null;
  phase: "evidence" | "drafting" | "title" | "thumbnailing" | "recovery";
  canCancel?: boolean;
  statusText?: string;
  abort: AbortController;
  startedAt: number;
  outputTokens: number;
  outputChars: number;
  estimatedTotal: number;
  lastTokenAt: number; // 마지막으로 토큰을 받은 시각 (stall 감지)
  // 썸네일 단계용 — 슬롯 done 카운트
  thumbsTotal: number;
  thumbsDone: number;
  thumbsFailed?: number;
  cancelRequested?: boolean;
  thumbSlots?: Record<number, "pending" | "generating" | "done" | "failed">;
}

export interface PublishCardProgress {
  draftId: number;
  step: string;
  percent: number;
}
