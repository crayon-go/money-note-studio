import type Database from "better-sqlite3";
import { inferTopicIntent } from "./topic-strategy";
import { buildTopicBlueprint } from "./topic-universe";
import { insertTopicBlueprint, loadRecentArchetypes } from "./topic-universe-store";

interface TopicBackfillRow {
  id: number;
  title: string;
  keyword: string | null;
  category: string;
  topic_intent: string | null;
  topic_cluster: string | null;
  suggestion_reason: string | null;
}

export interface TopicUniverseBackfillResult {
  candidates: number;
  inserted: number;
  failed: number;
  droppedStalePlans: number;
}

export function backfillTopicUniverse(conn: Database.Database): TopicUniverseBackfillResult {
  // 낡은 골격의 Blueprint를 지운다. 아래 LEFT JOIN 루프가 같은 호출 안에서 현재 계약으로
  // 다시 만든다.
  //
  // 이전 버전은 `json_set`으로 `$.h2Count`에서 이미지 장수를 파생시켜 **덧칠**했다. 그건
  // 필드 두 개만 빠진 상황을 전제한 코드다. 지금은 계약 자체가 바뀌어서
  // (`h2Count`·`quoteCount` → `stageCount`·`targetChars`·`quoteBudget`,
  // `expectedNonClosingH2Images` → `expectedBodyImages`) 덧칠로는 유효한 행이 나오지 않는다.
  //
  // 지우는 게 손실이 아닌 이유: `assertTopicBlueprint()`가 낡은 행을 거부하므로
  // `loadTopicBlueprint()`는 이미 null을 돌려준다 — 읽히지 않는 행은 이력이 아니라 사문이다.
  // 남겨두면 `topic_blueprints`에 행이 있다는 이유로 아래 루프가 건너뛰어 **그 주제만
  // 영구히 Blueprint 없이** 초안을 만든다(카테고리 가이드만 남아 이미지·전개가 열화된다).
  const droppedStalePlans = conn
    .prepare(
      `DELETE FROM topic_blueprints
       WHERE NOT json_valid(structure_archetype)
          OR NOT json_valid(visual_plan)
          OR json_extract(structure_archetype, '$.targetChars') IS NULL
          OR json_extract(structure_archetype, '$.stageCount') IS NULL
          OR json_extract(visual_plan, '$.expectedBodyImages') IS NULL`
    )
    .run().changes;
  const rows = conn
    .prepare(
      `SELECT t.id, t.title, t.keyword, t.category, t.topic_intent, t.topic_cluster, t.suggestion_reason
       FROM topics t
       LEFT JOIN topic_blueprints tb ON tb.topic_id = t.id
       WHERE tb.topic_id IS NULL
       ORDER BY t.id ASC`
    )
    .all() as TopicBackfillRow[];
  const recentArchetypes = loadRecentArchetypes(conn);
  let inserted = 0;
  let failed = 0;

  const run = conn.transaction(() => {
    for (const topic of rows) {
      try {
        const blueprint = buildTopicBlueprint({
          title: topic.title,
          keyword: topic.keyword,
          category: topic.category,
          intent: topic.topic_intent || inferTopicIntent(topic.title, topic.keyword),
          cluster: topic.topic_cluster,
          rationale: topic.suggestion_reason,
          recentArchetypes,
        });
        blueprint.entity.source = ["topic-backfill"];
        blueprint.entity.evidence = [topic.keyword || topic.title];
        insertTopicBlueprint(conn, topic.id, blueprint);
        recentArchetypes.unshift(
          blueprint.narrativeArchetype,
          blueprint.titleArchetype,
          blueprint.introArchetype,
          blueprint.structureArchetype.id
        );
        inserted++;
      } catch {
        failed++;
      }
    }
  });
  run.immediate();
  return { candidates: rows.length, inserted, failed, droppedStalePlans };
}
