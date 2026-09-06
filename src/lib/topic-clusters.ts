// 주제 클러스터 맵 — 소재군별로 주제가 몇 개나, 어느 단계에 있는지 센다.
//
// 반응 수치(평균 공감·댓글)와 "확장 추천" 판정은 2026-09-06에 뺐다. 성과 수집을 걷어냈기
// 때문인데, 그 전에도 판정을 바꿀 만한 값이 나온 적이 없다(공감 전부 0, 댓글 0~2). 남은 것은
// 주제 분포표다 — 어느 소재군에 글이 몰렸는지, 어디가 비었는지를 보는 용도.

import { db } from "./db";
import { inferTopicCluster } from "./topic-strategy";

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

interface ClusterRow {
  id: number;
  title: string;
  keyword: string | null;
  status: string;
  topicCluster: string | null;
  createdAt: string | null;
}

export function getTopicClusters(limit = 20): TopicClusterSummary[] {
  const rows = db()
    .prepare(
      `SELECT t.id,
              t.title,
              t.keyword,
              t.status,
              t.topic_cluster AS topicCluster,
              t.created_at AS createdAt
       FROM topics t
       WHERE t.status != 'archived'`
    )
    .all() as ClusterRow[];

  const map = new Map<string, ClusterRow[]>();
  for (const row of rows) {
    const cluster = (row.topicCluster?.trim() || inferTopicCluster(row.title, row.keyword)).trim();
    if (!cluster) continue;
    map.set(cluster, [...(map.get(cluster) ?? []), row]);
  }

  return [...map.entries()]
    .map(([cluster, items]) => ({
      cluster,
      posts: items.length,
      queued: items.filter((item) => item.status === "queued").length,
      review: items.filter((item) => item.status === "review" || item.status === "review_done").length,
      scheduled: items.filter((item) => item.status === "scheduled").length,
      published: items.filter((item) => item.status === "published").length,
      latestCreatedAt: items.map((item) => item.createdAt).filter(Boolean).sort().at(-1) ?? null,
      sampleTitles: items.slice(0, 3).map((item) => item.title),
    }))
    .sort((a, b) => b.posts - a.posts || a.cluster.localeCompare(b.cluster, "ko"))
    .slice(0, limit);
}
