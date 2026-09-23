import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { contentProhibitionIssues } from "../src/lib/content-prohibitions";
import { db } from "../src/lib/db";
import { dataPath } from "../src/lib/data-path";
import { SQL_NOW } from "../src/lib/kst";
import { reviewCompletionIssues } from "../src/lib/topic-state";
import { PATCH as patchTopic } from "../src/app/api/topics/[id]/route";
import { GET as preflight } from "../src/app/api/publish/preflight/route";
import { promoteReviewToDone } from "../src/lib/autopilot";
import { runScheduledRegistrations } from "../src/lib/naver-worker";
import { startPublishJob } from "../src/lib/publish-job";
import { removeJob, waitForJobFinal } from "../src/lib/job-registry";
import { revertScheduledTopics } from "../src/lib/schedule-revert";
import { currentNaverOperation } from "../src/lib/naver-operation-lock";
import { attachEvidenceForFixture } from "./evidence-fixture-store";
import { getSetting, setSetting } from "../src/lib/settings-store";
import { TINY_PNG } from "./image-fixture";

export function testContentProhibitions() {
  const blocked = [
    "원금 보장 상품이다.", "확실한 수익을 제공한다.", "무조건 승인된다.",
    "직접 가입해봤다.", "제가 직접 계산해봤다.", "아래 표에서 확인할 수 있다.",
    "**원금** **보장** 상품이다.", "[확실한 수익](https://example.com)을 준다.",
    "확실한\n수익을 준다.", "아래  표를 확인하자.",
    "“확실한 수익”을 제공한다.", "원금 보장되지 않는다. 하지만 확실한 수익을 준다.",
    "원금 보장하지 않을 이유가 없다.", "“확실한 수익”이라는 문구를 경계할 필요는 없다.",
    "확실한 수익이 없을 수 있지만 손실 없는 상품이다.",
    "지난달 직접 가입할 수 있었다. 첫 이자를 받았다.", "직접 가입해야 했다.",
    "직접 신청해봤다.", "나는 직접 신청했다.",
    "“확실한 수익”이라는 표현에 주의해야 한다. 원금 보장 상품이다.",
  ];
  for (const value of blocked) {
    assert.ok(contentProhibitionIssues(value, "안전한 설명이다.").some((issue) => issue.startsWith("제목:")), value);
    assert.ok(contentProhibitionIssues("설명", value).some((issue) => issue.startsWith("본문:")), value);
  }
  for (const value of [
    "원금 보장되지 않는다.", "확실한 수익을 보장하지 않습니다.",
    "원금 보장이 아니다.", "확실한 수익은 없다.", "“확실한 수익”이라는 표현에 주의해야 한다.",
    "“확실한 수익”이라는 광고 문구를 믿어서는 안 된다.",
    "“원금 보장”이라는 표현을 경계해야 한다.",
    "직접 계산할 수 있다.", "직접 조회하세요.", "직접 신청하는 방법을 설명한다.",
    "차이가 나는 이유를 살펴본다.", "경제가 움직였다. 안내가 붙어 있다.",
    "효과가 나는 시점은 정책마다 다르다.", "직접 신청한 사람만 지원 대상이다.",
    "2008년 위기를 겪었던 투자자들이다.", "발표를 보면 금리를 알 수 있다.",
  ]) {
    assert.deepEqual(contentProhibitionIssues(value, value), [], value);
  }
  const repeated = "원금 보장되지 않는다. 확실한 수익을 준다. 원금 보장 상품이다.";
  assert.equal(contentProhibitionIssues("설명", repeated).length, 2);
  assert.deepEqual(contentProhibitionIssues("설명", repeated), contentProhibitionIssues("설명", repeated));
  assert.deepEqual(contentProhibitionIssues(null, null), []);
}

// 운영 데이터 대신 기존 테스트 러너의 임시 DB·이미지를 사용한다. 차단 경로만 실행해 네이버에 접속하지 않는다.
export async function testContentPublicationGate() {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR, "운영 DB에서 발행 차단 테스트를 실행할 수 없습니다.");
  assert.notEqual(path.resolve(dataPath()), path.resolve(process.cwd(), "data"));
  const conn = db();
  const topicId = Number(conn.prepare(
    `INSERT INTO topics (title, category, status, created_at) VALUES ('검사 대상', '테스트', 'review', ${SQL_NOW})`
  ).run().lastInsertRowid);
  const draftId = Number(conn.prepare(
    `INSERT INTO drafts (topic_id, title, body_md, generated_at, updated_at) VALUES (?, '금융 설명', '안전한 설명이다.', ${SQL_NOW}, ${SQL_NOW})`
  ).run(topicId).lastInsertRowid);
  attachEvidenceForFixture(draftId);
  const imageDir = dataPath("thumbnails", String(draftId));
  await fs.mkdir(imageDir, { recursive: true });
  await fs.writeFile(path.join(imageDir, "gate.jpg"), TINY_PNG);
  conn.prepare(`INSERT INTO draft_body_images (draft_id, payload, generated_at) VALUES (?, ?, ${SQL_NOW})`).run(
    draftId, JSON.stringify({ images: [{ sectionIndex: -1, status: "done", imageUrl: `/api/drafts/${draftId}/thumbnails/images/gate.jpg` }] })
  );
  // 각 금지 표현을 독립적으로 검사하는 픽스처 교체이며 사용자 편집 경로가 아니다.
  const setBody = (body: string) => {
    conn.prepare("UPDATE drafts SET body_md = ? WHERE id = ?").run(body, draftId);
    attachEvidenceForFixture(draftId);
  };
  const setStatus = (status: string) => conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(status, topicId);
  const status = () => (conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string }).status;
  const oldRecoveryLimit = getSetting("recovery_per_run");
  try {
    // 금지 표현의 기본 차단 경로만 검사하며, CLI 자식 프로세스도 같은 격리 DB 설정을 읽는다.
    setSetting("recovery_per_run", "0");
    assert.deepEqual(reviewCompletionIssues(topicId, draftId), []);
    for (const body of ["확실한 수익을 제공한다.", "직접 가입해봤다.", "아래 표를 확인하자."]) {
      setBody(body);
      const response = await patchTopic(new Request(`http://localhost/api/topics/${topicId}`, {
        method: "PATCH", body: JSON.stringify({ status: "review_done" }),
      }), { params: Promise.resolve({ id: String(topicId) }) });
      assert.equal(response.status, 422);
      assert.ok((await response.json() as { reasons: string[] }).reasons.some((issue) => issue.startsWith("본문:")));
      assert.equal(status(), "review");
    }
    const promoted = await promoteReviewToDone();
    assert.ok(promoted.held >= 1);
    assert.equal(status(), "review");
    const log = conn.prepare("SELECT detail FROM operation_logs WHERE topic_id = ? AND status = 'warn' ORDER BY id DESC LIMIT 1")
      .get(topicId) as { detail: string };
    assert.match(log.detail, /표·이미지/);

    setBody("원금 보장되지 않는다.");
    await promoteReviewToDone();
    assert.equal(status(), "review_done");
    // 구버전 검토 완료 글도 이 원고만 보류하고 전체 작업은 요약으로 종료한다.
    conn.prepare("UPDATE drafts SET title = '확실한 수익을 준다.' WHERE id = ?").run(draftId);
    attachEvidenceForFixture(draftId);
    assert.ok(reviewCompletionIssues(topicId).some((reason) => reason.startsWith("제목:")));
    conn.prepare("UPDATE drafts SET title = '금융 설명' WHERE id = ?").run(draftId);
    setBody("확실한 수익을 준다.");
    const run = startPublishJob();
    assert.ok(run.job);
    const final = await waitForJobFinal(run.job);
    assert.equal((final.data as { held: number }).held, 1);
    assert.equal(status(), "review");
    assert.equal(currentNaverOperation(), undefined);

    // pending은 최신 초안이 아니라 실제 예약된 원고를 검사해야 한다.
    setStatus("scheduled");
    const newerId = Number(conn.prepare(
      `INSERT INTO drafts (topic_id, title, body_md, generated_at, updated_at) VALUES (?, '새 원고', '안전한 설명이다.', ${SQL_NOW}, ${SQL_NOW})`
    ).run(topicId).lastInsertRowid);
    attachEvidenceForFixture(newerId);
    conn.prepare(`INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status, created_at)
      VALUES (?, '2030-01-01 10:00:00', 'morning', 'pending', ${SQL_NOW})`).run(draftId);
    const response = await preflight();
    const result = await response.json() as { canPublish: boolean; checks: { id: string; detail: string }[] };
    assert.equal(result.canPublish, true);
    assert.match(result.checks.find((check) => check.id === "review-quality")!.detail, /확실한 수익/);
    assert.match(result.checks.find((check) => check.id === "naver-session")!.detail, /로그인하지 않습니다/);
    assert.equal(currentNaverOperation(), undefined);
    setBody("세션 종료 뒤 확실한 수익을 준다.");
    const errors: string[] = [];
    const summary = await runScheduledRegistrations({ onItemDone: (item) => { if (item.error) errors.push(item.error); } });
    assert.equal(summary.success, 0);
    assert.ok(errors.some((error) => error.includes("확실한 수익")));
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM operation_logs WHERE message LIKE '세션성 오류 감지%'")
      .get() as { count: number }).count, 0);
    assert.equal(status(), "review");
    assert.equal((conn.prepare("SELECT status FROM publish_schedules WHERE draft_id = ?").get(draftId) as { status: string }).status, "failed");
    conn.prepare("DELETE FROM drafts WHERE id = ?").run(newerId);
    setStatus("scheduled");
    await revertScheduledTopics([topicId]);
    assert.equal(status(), "review");

    // CLI의 임시저장·즉시·예약·점검·dry-run도 로컬 차단 사유를 먼저 출력한다.
    for (const flags of [["--mode", "draft"], ["--mode", "now"], ["--mode", "reserve", "--at", "2030-01-01 10:00"], ["--check-only"], ["--dry-run"]]) {
      await assert.rejects(promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/naver-publish.ts", "--draft", String(draftId), ...flags], {
        env: process.env, timeout: 15000,
      }), (error: unknown) => {
        const e = error as { code: number; stdout: string; stderr: string };
        assert.equal(e.code, 1);
        assert.match(e.stdout, /확실한 수익/);
        assert.doesNotMatch(e.stdout + e.stderr, /\[session\]/);
        return true;
      });
    }
  } finally {
    if (oldRecoveryLimit === null) conn.prepare("DELETE FROM settings WHERE key = 'recovery_per_run'").run();
    else setSetting("recovery_per_run", oldRecoveryLimit);
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
    await fs.rm(imageDir, { recursive: true, force: true });
    removeJob("publish:run");
  }
}
