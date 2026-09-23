import assert from "node:assert/strict";
import path from "node:path";
import { db } from "../src/lib/db";
import { dataPath } from "../src/lib/data-path";
import type { EvidenceTopic } from "../src/lib/draft-evidence-record";
import { evidenceChoicesForFixture } from "./draft-evidence-record-tests";

// 준비된 테스트 원고만 명시적으로 연결한다. 사람 편집·동시 수정 뒤에는 호출하지 않는다.
export function attachEvidenceForFixture(draftId: number): void {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR, "합성 근거는 격리 테스트 DB에만 저장합니다.");
  assert.notEqual(path.resolve(dataPath()), path.resolve(process.cwd(), "data"));
  const conn = db();
  assert.equal(path.resolve(conn.name), path.resolve(dataPath("studio.db")));
  const row = conn.prepare(`SELECT d.title, d.body_md, d.generation_choices,
    t.title AS topic_title, t.keyword, t.category, t.recommendation_context
    FROM drafts d JOIN topics t ON t.id = d.topic_id WHERE d.id = ?`).get(draftId) as
    | (EvidenceTopic & { topic_title: string; body_md: string; generation_choices: string | null })
    | undefined;
  assert.ok(row, "합성 근거를 연결할 테스트 원고가 필요합니다.");
  const choices = evidenceChoicesForFixture(row.title, row.body_md, {
    title: row.topic_title, keyword: row.keyword, category: row.category,
    recommendation_context: row.recommendation_context,
  }, row.generation_choices);
  conn.prepare("UPDATE drafts SET generation_choices = ? WHERE id = ?").run(choices, draftId);
}
