import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import type { NaverPublishInput, NaverPublishResult } from "../src/lib/naver-publisher";
import { classifyNaverPublishResult } from "../src/lib/naver-publish-result";

export function runNaverPublishResultTests(): void {
  const input: Pick<NaverPublishInput, "blogId" | "mode" | "stopBeforeFinalSubmit"> = {
    blogId: "fixture_blog", mode: "now",
  };
  const canonical = "https://blog.naver.com/fixture_blog/123456";
  const result: NaverPublishResult = { ok: true, lastStep: "wait-post-url", url: canonical };
  for (const mode of ["now", "reserve"] as const) {
    for (const url of [
      canonical,
      `${canonical}/`,
      `${canonical}?from=postList#content`,
      "https://m.blog.naver.com/fixture_blog/123456",
      "https://blog.naver.com:443/fixture_blog/123456",
      "https://blog.naver.com/PostView.naver?blogId=fixture_blog&logNo=123456",
      "https://m.blog.naver.com/PostView.naver?logNo=123456&blogId=fixture_blog&redirect=Dlog",
    ]) {
      assert.deepEqual(classifyNaverPublishResult({ ...input, mode }, { ...result, url }),
        { status: "confirmed", url: canonical }, `${mode}: ${url}`);
    }
    assert.equal(classifyNaverPublishResult({ ...input, mode }, { ok: true, lastStep: "wait-post-url" }).status,
      "unverified", "클릭 뒤 알림 기록이 없는 URL 없는 반환은 확인 대기다.");
  }
  // 예약은 주소 없이 끝나는 것이 정상이다 — 알림 없이 끝났으면 등록, 알림이 떴으면 확인 대기.
  const reserve = { ...input, mode: "reserve" as const };
  assert.deepEqual(classifyNaverPublishResult(reserve, { ok: true, lastStep: "wait-post-url", alertsAfterSubmit: [] }, true),
    { status: "accepted" });
  const alerted = classifyNaverPublishResult(reserve, { ok: true, lastStep: "wait-post-url", alertsAfterSubmit: ["예약 시간을 확인해주세요"] }, true);
  assert.equal(alerted.status, "unverified");
  assert.match(alerted.reason!, /예약 시간을 확인해주세요/);
  assert.equal(classifyNaverPublishResult(input, { ok: true, lastStep: "wait-post-url", alertsAfterSubmit: [] }).status,
    "unverified", "즉시 발행은 글 주소가 있어야만 확인이다.");
  assert.equal(classifyNaverPublishResult(reserve, { ok: true, lastStep: "click-final-publish", alertsAfterSubmit: [] }, true).status,
    "unverified");
  assert.equal(classifyNaverPublishResult(reserve, { ok: false, lastStep: "wait-post-url", alertsAfterSubmit: [], error: "x" }, true).status,
    "unverified");
  for (const alertsAfterSubmit of ["", [1], {}, null]) {
    assert.equal(classifyNaverPublishResult(reserve,
      { ok: true, lastStep: "wait-post-url", alertsAfterSubmit } as unknown as NaverPublishResult, true).status, "unverified");
  }
  const publisher = readFileSync("src/lib/naver-publisher.ts", "utf8");
  assert.match(publisher, /const alertsBeforeSubmit = dialogs\.length;\s*step\("click-final-publish"\)/,
    "최종 클릭 이후의 알림만 결과 판정에 쓴다.");
  assert.match(publisher, /alertsAfterSubmit: dialogs\.slice\(alertsBeforeSubmit\)/);
  const backfill = readFileSync("src/lib/post-url-backfill.ts", "utf8");
  assert.match(backfill, /status = CASE WHEN status = 'submitted_unverified' THEN 'submitted' ELSE status END/,
    "글목록에서 찾은 확인 대기 글은 등록으로 올린다.");

  for (const url of [
    "", "not a URL", "/fixture_blog/123456", "//blog.naver.com/fixture_blog/123456",
    "http://blog.naver.com/fixture_blog/123456",
    "https://blog.naver.com/", "https://blog.naver.com/fixture_blog",
    "https://blog.naver.com/fixture_blog?logNo=123456",
    "https://blog.naver.com/PostList.naver?blogId=fixture_blog&logNo=123456",
    "https://m.blog.naver.com/PostList.naver?blogId=fixture_blog&logNo=123456",
    "https://blog.naver.com/PostWriteForm.naver?blogId=fixture_blog&logNo=123456",
    "https://blog.naver.com/other_blog/123456",
    "https://example.com/fixture_blog/123456",
    "https://blog.naver.com.example.com/fixture_blog/123456",
    "https://m.blog.naver.com.example.com/fixture_blog/123456",
    "https://notblog.naver.com/fixture_blog/123456",
    "https://blog.naver.com./fixture_blog/123456",
    "https://blog.naver.com@evil.example/fixture_blog/123456",
    "https://user:pass@blog.naver.com/fixture_blog/123456",
    "https://@blog.naver.com/fixture_blog/123456",
    "https://blog.naver.com:8443/fixture_blog/123456",
    "https://blog.naver.com:80/fixture_blog/123456",
    "https://blog.naver.com/fixture_blog/0",
    "https://blog.naver.com/fixture_blog/000",
    "https://blog.naver.com/fixture_blog/-1",
    "https://blog.naver.com/fixture_blog/1.5",
    "https://blog.naver.com/fixture_blog/1e5",
    "https://blog.naver.com/fixture_blog/123456/extra",
    "https://blog.naver.com/other_blog/../fixture_blog/123456",
    "https://blog.naver.com/fixture_blog/%31%32%33",
    "https://blog.naver.com\\fixture_blog\\123456",
    ` ${canonical}`, `${canonical}\n`,
    `${canonical}?blogId=other_blog`, `${canonical}?logNo=987654`,
    "https://blog.naver.com/PostView.naver?logNo=123456",
    "https://blog.naver.com/PostView.naver?blogId=fixture_blog",
    "https://blog.naver.com/PostView.naver?blogId=other_blog&logNo=123456",
    "https://blog.naver.com/PostView.naver?blogId=fixture_blog&logNo=0",
    "https://blog.naver.com/PostView.naver?blogId=fixture_blog&logNo=-1",
    "https://blog.naver.com/PostView.naver?blogId=fixture_blog&logNo=1.5",
    "https://blog.naver.com/PostView.naver?blogId=fixture_blog&logNo=abc",
    "https://blog.naver.com/PostView.naver?blogId=fixture_blog&logNo=123456&logNo=987654",
    "https://blog.naver.com/PostView.naver?blogId=fixture_blog&blogId=other_blog&logNo=123456",
    "https://blog.naver.com/PostView.naver/extra?blogId=fixture_blog&logNo=123456",
  ]) {
    const outcome = classifyNaverPublishResult(input, { ...result, url });
    assert.equal(outcome.status, "unverified", url);
    assert.equal(outcome.url, undefined, "검증하지 못한 URL을 저장·성공 로그로 넘기지 않는다.");
    assert.match(outcome.reason!, /다시 실행하지 말고/);
  }
  for (const blogId of ["", " ", "bad/id", "..", "bad?id", "bad#id", "bad@id", "bad%2fid"]) {
    assert.equal(classifyNaverPublishResult({ ...input, blogId }, {
      ...result, url: `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(blogId)}&logNo=123456`,
    }).status, "unverified", blogId);
  }
  for (const lastStep of ["preflight", "navigate", "set-category", "fill-body:block:1/2",
    "fill-body:image:1/2:wait-insert", "ensure-panel-after-reserve", "set-mode-now"]) {
    const failed = { ok: false, lastStep, error: "fixture failure" };
    assert.deepEqual(classifyNaverPublishResult(input, failed), { status: "failed", reason: failed.error });
    assert.equal(classifyNaverPublishResult(input, failed, true).status, "unverified",
      "관찰한 최종 제출은 반환값의 이전 단계 주장보다 우선한다.");
    assert.equal(classifyNaverPublishResult(input, { ...result, lastStep }).status, "unverified");
  }
  for (const lastStep of ["click-final-publish", "wait-post-url", "unknown", "", "new-step"]) {
    assert.equal(classifyNaverPublishResult(input, { ...result, ok: false, lastStep }).status, "unverified");
  }
  assert.equal(classifyNaverPublishResult(input, result, true).status, "confirmed");
  assert.equal(classifyNaverPublishResult(input, { ...result, lastStep: "click-final-publish" }, true).status, "unverified");

  for (const stopped of [
    { ...input, mode: "draft" as const },
    { ...input, mode: "draft" as const, stopBeforeFinalSubmit: true },
    { ...input, stopBeforeFinalSubmit: true },
    { ...input, mode: "reserve" as const, stopBeforeFinalSubmit: true },
  ]) {
    const lastStep = stopped.mode === "draft" ? "save-draft" : "stop-before-final";
    assert.deepEqual(classifyNaverPublishResult(stopped, { ok: true, lastStep }), { status: "not-submitted" });
    assert.equal(classifyNaverPublishResult(stopped, { ok: false, lastStep }).status, "failed");
    assert.equal(classifyNaverPublishResult(stopped, { ok: true, lastStep }, true).status, "unverified");
    assert.equal(classifyNaverPublishResult(stopped, result).status, "unverified");
  }
  for (const lastStep of ["save-draft", "stop-before-final"]) {
    assert.equal(classifyNaverPublishResult(input, { ok: true, lastStep }).status, "unverified");
  }
  for (const malformed of [null, undefined, {}, [], true, "ok", { ok: "true", lastStep: "wait-post-url" },
    { ok: false }, { ok: false, lastStep: null }, { ...result, url: 123 },
    { ok: false, lastStep: "navigate", error: {} }, { ...result, error: "contradictory failure" }]) {
    for (const observed of [false, true]) {
      assert.equal(classifyNaverPublishResult(input, malformed as NaverPublishResult, observed).status, "unverified");
    }
  }

  // CLI 자체를 import하지 않고 호출 경계·이력·종료 분기의 최소 계약만 확인한다.
  const cli = readFileSync("scripts/naver-publish.ts", "utf8");
  assert.match(cli, /onStep: \(step\) => \{\s*if \(step === "click-final-publish" \|\| step === "wait-post-url"\) submissionAttempted = true;\s*console\.log/);
  assert.match(cli, /try \{\s*result = await publishToNaver\(input\);\s*\} catch \(error\)/);
  assert.match(cli, /lastStep: "unknown"/);
  assert.match(cli, /classifyNaverPublishResult\(input, result, submissionAttempted\)/);
  assert.match(cli, /confirmed \? "submitted" : failed \? "failed" : "submitted_unverified"/);
  assert.match(cli, /confirmed && args\.mode === "now" \? "published"/);
  assert.match(cli, /if \(!writePublication\) \{\s*console\.log\("\[publish\] result:"[\s\S]*?process\.exit\(result\.ok \? 0 : 1\)/);
  assert.match(cli, /const confirmed = outcome\.status === "confirmed" \|\| outcome\.status === "accepted";/);
  assert.match(cli, /if \(outcome\.status === "confirmed"\) \{[\s\S]*?process\.exit\(0\);\s*\}\s*if \(outcome\.status === "accepted"\) \{[\s\S]*?process\.exit\(0\);\s*\}\s*console\.error[\s\S]*?process\.exit\(1\)/);

  // 셸의 실제 집계 SQL만 메모리 DB에서 실행한다. 세션 파일을 읽는 라우트는 호출하지 않는다.
  const shell = readFileSync("src/app/api/shell-status/route.ts", "utf8");
  const query = shell.match(/`(SELECT\s+COUNT\(\*\) AS total,[\s\S]*?WHERE substr\(scheduled_at, 1, 10\) = \?)`/)?.[1];
  assert.ok(query);
  const conn = new Database(":memory:");
  try {
    conn.exec("CREATE TABLE publish_schedules (status TEXT, scheduled_at TEXT)");
    for (const status of ["submitted", "submitted_unverified", "failed", "pending"]) {
      conn.prepare("INSERT INTO publish_schedules VALUES (?, ?)").run(status, "2030-01-01 10:00:00");
    }
    assert.deepEqual(conn.prepare(query).get("2030-01-01"), { total: 4, done: 1, unverified: 1, failed: 1 });
  } finally { conn.close(); }
}
