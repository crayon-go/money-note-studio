import type Database from "better-sqlite3";
import { parseRecommendationContext, type RecommendationContext, type TopicSuggestion } from "./topic-editorial";
import type { TopicStrategyResult } from "./topic-strategy";
import { SQL_NOW } from "./kst";

// 질문과 관측 신호는 선택적인 Blueprint shadow가 아니다. 주제와 같은 INSERT로 반드시 보존한다.
export function insertTopicRecommendation(
  conn: Database.Database,
  input: { suggestion: TopicSuggestion; category: string; strategyResult: TopicStrategyResult; context: RecommendationContext },
  sortOrder: number
): number {
  const { suggestion, category, strategyResult, context } = input;
  const raw = JSON.stringify(context);
  parseRecommendationContext(raw);
  if (suggestion.category !== category || context.topic.title !== suggestion.title || context.topic.keyword !== suggestion.keyword || context.topic.category !== category ||
      JSON.stringify(context.brief) !== JSON.stringify(suggestion.brief)) {
    throw new Error("주제와 독자 질문 계획이 일치하지 않습니다.");
  }
  const result = conn.prepare(`INSERT INTO topics (
    title, keyword, category, difficulty, status, sort_order,
    topic_source, topic_intent, topic_cluster, topic_strategy, suggestion_score, suggestion_reason,
    competition_score, competition_summary, recommendation_context, created_at
  ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${SQL_NOW})`).run(
    suggestion.title, suggestion.keyword, category, suggestion.difficulty, sortOrder,
    strategyResult.source, strategyResult.intent, strategyResult.cluster, strategyResult.strategy, strategyResult.score,
    `${suggestion.brief.reader}: ${suggestion.brief.question} / ${strategyResult.reason}`,
    context.blogTitles.status === "assessed" ? context.blogTitles.opportunityScore : null,
    context.blogTitles.summary, raw
  );
  return Number(result.lastInsertRowid);
}
