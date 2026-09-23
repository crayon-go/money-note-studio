import HomeClient from "./home-client";
import type { TopicRow } from "./home/types";
import { listTopicsAsync } from "@/lib/topics-query";
import { blogId } from "@/lib/blog-id";
import { intSetting } from "@/lib/settings";

export const dynamic = "force-dynamic";

export default async function Home() {
  const topics = await listTopicsAsync() as TopicRow[];
  // 블로그 ID·동시 실행 수는 DB 설정을 읽으므로 서버에서만 구할 수 있다 — 프롭으로 내려보낸다.
  // 클라이언트가 /api/settings를 부르지 않는 이유: 이 화면은 better-sqlite3가 클라이언트
  // 번들에 들어가면 안 되고, 첫 렌더에 값이 필요하다.
  return (
    <HomeClient
      initialTopics={topics}
      blogId={blogId()}
      batchDraftConcurrency={intSetting("batch_draft_concurrency")}
    />
  );
}
