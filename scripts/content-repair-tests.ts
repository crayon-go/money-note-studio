import assert from "node:assert/strict";
import { TINY_PNG } from "./image-fixture";
import fs from "node:fs/promises";
import path from "node:path";
import { db } from "../src/lib/db";
import { dataPath } from "../src/lib/data-path";
import { SQL_NOW } from "../src/lib/kst";
import { getSetting, setSetting } from "../src/lib/settings-store";
import { settingDef } from "../src/lib/settings-registry";
import { contentProhibitionIssues } from "../src/lib/content-prohibitions";
import { imageSlotsForBody, splitBodyForImages } from "../src/lib/markdown";
import { inspectDraftForPublication, prepareDraftForPublication, repairPreservesImageSegments } from "../src/lib/content-repair";
import { parseContentRepairHistory, repairReaderPerspective } from "../src/lib/content-repair-rules";
import { tryAcquireDraftImageLock, releaseDraftImageLock } from "../src/lib/draft-image-lock";
import { GET as getDraft, PATCH as patchDraft } from "../src/app/api/drafts/[id]/route";
import { createProjectBackup, verifyProjectBackup } from "./backup-utils";
import { attachEvidenceForFixture } from "./evidence-fixture-store";

// 메인 러너가 이미 격리한 임시 DB만 사용한다. 발행/모델 모듈을 실행하지 않는다.
export async function runContentRepairTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR, "운영 DB에서 교정 테스트를 실행할 수 없습니다.");
  assert.notEqual(path.resolve(dataPath()), path.resolve(process.cwd(), "data"));
  const conn = db();
  const oldSetting = getSetting("content_repair_max_attempts");
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => { networkCalls++; throw new Error("교정 테스트에서 네트워크 호출 금지"); };
  const topicIds: number[] = [];
  const draftIds: number[] = [];
  const artifacts: string[] = [];
  const guidance = "내 계좌의 재원 구성을 확인해야 한다.";
  const corrected = "계좌의 재원 구성을 확인해야 한다.";

  async function fixture(body = guidance, title = "금융 안내", status = "review", choices: string | null = null) {
    const topicId = Number(conn.prepare(`INSERT INTO topics (title, category, status, created_at)
      VALUES ('교정 테스트', '금융::예적금·파킹통장', ?, ${SQL_NOW})`).run(status).lastInsertRowid);
    topicIds.push(topicId);
    const draftId = Number(conn.prepare(`INSERT INTO drafts
      (topic_id, title, body_md, tags, meta_description, tistory_category, generation_choices, generated_at, updated_at)
      VALUES (?, ?, ?, '', '', '금융::예적금·파킹통장', ?, ${SQL_NOW}, ${SQL_NOW})`).run(topicId, title, body, choices).lastInsertRowid);
    draftIds.push(draftId);
    attachEvidenceForFixture(draftId);
    const imageDir = dataPath("thumbnails", String(draftId));
    artifacts.push(imageDir);
    await fs.mkdir(imageDir, { recursive: true });
    await fs.writeFile(path.join(imageDir, "repair-test.jpg"), TINY_PNG);
    const images = imageSlotsForBody(body).map((slot) => ({
      sectionIndex: slot.sectionIndex, heading: slot.label, status: "done",
      imageUrl: `/api/drafts/${draftId}/thumbnails/images/repair-test.jpg`,
    }));
    conn.prepare(`INSERT INTO draft_body_images (draft_id, payload, generated_at) VALUES (?, ?, ${SQL_NOW})`)
      .run(draftId, JSON.stringify({ images }));
    return { draftId, topicId };
  }
  function row(id: number) {
    return conn.prepare("SELECT title, body_md, generation_choices FROM drafts WHERE id = ?").get(id) as {
      title: string; body_md: string; generation_choices: string | null;
    };
  }
  function records(id: number) { return parseContentRepairHistory(row(id).generation_choices)?.records ?? []; }
  function topicStatus(id: number) { return (conn.prepare("SELECT status FROM topics WHERE id = ?").get(id) as { status: string }).status; }
  function schedule(id: number, status = "pending") {
    conn.prepare(`INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status, created_at)
      VALUES (?, '2030-01-01 10:00:00', 'morning', ?, ${SQL_NOW})`).run(id, status);
  }
  function scheduleRow(id: number) { return conn.prepare("SELECT * FROM publish_schedules WHERE draft_id = ?").get(id); }
  async function patch(id: number, payload: Record<string, unknown>) {
    return patchDraft(new Request(`http://localhost/api/drafts/${id}`, {
      method: "PATCH", body: JSON.stringify(payload),
    }), { params: Promise.resolve({ id: String(id) }) });
  }
  async function revision(id: number) {
    const response = await getDraft(new Request(`http://localhost/api/drafts/${id}`), { params: Promise.resolve({ id: String(id) }) });
    assert.equal(response.status, 200);
    return (await response.json() as { revision: string }).revision;
  }

  try {
    const def = settingDef("content_repair_max_attempts")!;
    assert.equal(def.default, 1);
    assert.equal(def.min, 0);
    assert.equal(def.max, 3);
    setSetting("content_repair_max_attempts", "1");

    // 규칙은 확인을 권하는 문장의 명사구만 바꾸며 사실·수익 주장에는 손대지 않는다.
    for (const [before, after] of [
      [guidance, corrected],
      ["내 계좌의 겉비중을 비교해야 한다.", "계좌의 겉비중을 비교해야 한다."],
      ["내가 든 예금의 조건을 확인해야 한다.", "가입한 예금의 조건을 확인해야 한다."],
      ["내가 물고 있는 금리를 점검해야 한다.", "현재 적용받는 금리를 점검해야 한다."],
      ["내가 본 손해 전체를 구분해야 한다.", "해당 손해 전체를 구분해야 한다."],
    ]) {
      assert.equal(repairReaderPerspective(before), after);
      assert.deepEqual(contentProhibitionIssues("안내", after), []);
    }
    for (const unsafe of [
      "제가 직접 가입해봤다.", "내가 든 예금은 원금 보장이다.", "내가 본 손해 전체는 100만원이었다.",
      "내가 든 예금을 확인한다.", "지난달 내가 든 예금을 확인해야 한다.",
      "확실한 수익을 준다.", "원금 보장 상품이다.", "저는 직접 계산해봤다.",
      `\`\`\`\n${guidance}\n\`\`\``, `“${guidance} ${guidance}”`, `[${guidance}](https://example.com)`,
      `[안내\n${guidance}](https://example.com)`, `\`내용\n${guidance}\``,
    ]) assert.equal(repairReaderPerspective(unsafe), unsafe);
    const withNumbers = `2026-09-19 기준 금리는 3.5%다.\n\n${guidance}\n\n[출처](https://example.com/2026/09)`;
    assert.equal(repairReaderPerspective(withNumbers), withNumbers.replace(guidance, corrected));

    const clean = await fixture("원금 보장되지 않는다.");
    const cleanBefore = row(clean.draftId);
    assert.equal(inspectDraftForPublication(clean.draftId).status, "ready");
    assert.equal(prepareDraftForPublication(clean.draftId).status, "ready");
    assert.deepEqual(row(clean.draftId), cleanBefore);
    assert.equal(records(clean.draftId).length, 0);
    assert.equal(networkCalls, 0);

    const choices = { schemaVersion: 1, model: "test", fallback: true, titles: [], intros: [], extra: { untouched: true } };
    const good = await fixture(guidance, "금융 안내", "review_done", JSON.stringify(choices));
    const beforeRevision = await revision(good.draftId);
    const unchanged = row(good.draftId);
    const inspection = inspectDraftForPublication(good.draftId);
    assert.equal(inspection.status, "repairable");
    assert.deepEqual(row(good.draftId), unchanged);
    const repaired = prepareDraftForPublication(good.draftId);
    assert.equal(repaired.status, "repaired");
    assert.equal(repaired.wasRepaired, true);
    assert.equal(topicStatus(good.topicId), "review_done");
    assert.equal(row(good.draftId).title, unchanged.title);
    assert.equal(row(good.draftId).body_md, corrected);
    const stored = JSON.parse(row(good.draftId).generation_choices!);
    delete stored.contentRepair;
    assert.deepEqual(stored, JSON.parse(unchanged.generation_choices!));
    delete stored.evidence;
    assert.deepEqual(stored, choices);
    const [original] = records(good.draftId);
    assert.deepEqual(original.before, { title: "금융 안내", body_md: guidance });
    assert.deepEqual(original.after, { title: "금융 안내", body_md: corrected });
    assert.match(original.at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal(original.attempted, true);
    const archivePath = dataPath("content-repairs", `${good.draftId}-${original.id}.json`);
    assert.deepEqual(JSON.parse(await fs.readFile(archivePath, "utf8")).record, original);
    assert.equal(prepareDraftForPublication(good.draftId).status, "ready");
    assert.equal(records(good.draftId).length, 1);

    // 오래된 탭의 토큰/토큰 없는 저장은 교정된 원문을 덮지 않는다. 최신 토큰은 사람 편집을 허용한다.
    assert.equal((await patch(good.draftId, { body_md: guidance, expectedRevision: beforeRevision })).status, 409);
    assert.equal((await patch(good.draftId, { body_md: guidance })).status, 409);
    assert.equal(row(good.draftId).body_md, corrected);
    const currentRevision = await revision(good.draftId);
    const edited = await patch(good.draftId, { body_md: "사람이 새로 편집했다.", expectedRevision: currentRevision });
    assert.equal(edited.status, 200);
    assert.equal(topicStatus(good.topicId), "review");
    assert.deepEqual(records(good.draftId)[0], original);
    assert.deepEqual(JSON.parse(row(good.draftId).generation_choices!).evidence, JSON.parse(unchanged.generation_choices!).evidence);
    assert.equal((await patch(good.draftId, { tags: "새 태그", expectedRevision: currentRevision })).status, 409);
    // 근거·교정 이력이 모두 없는 구버전 저장 계약은 별도 원고로 검증한다.
    const legacy = await fixture("구버전 원고다.");
    conn.prepare("UPDATE drafts SET generation_choices = NULL WHERE id = ?").run(legacy.draftId);
    assert.equal((await patch(legacy.draftId, { body_md: "옛 호출도 이력이 없으면 저장된다." })).status, 200);
    assert.equal((await patch(legacy.draftId, { tags: "오래된 저장", expectedRevision: "stale" })).status, 409);

    // 한 문장만 고칠 수 있어도 수익 보장이 남으면 어떤 수정도 저장하지 않는다.
    const unsafe = await fixture(`${guidance}\n\n확실한 수익을 준다.`, "안내", "scheduled");
    schedule(unsafe.draftId);
    const unsafeBody = row(unsafe.draftId).body_md;
    assert.equal(prepareDraftForPublication(unsafe.draftId).status, "held");
    assert.equal(row(unsafe.draftId).body_md, unsafeBody);
    assert.equal(topicStatus(unsafe.topicId), "review");
    assert.equal((scheduleRow(unsafe.draftId) as { status: string }).status, "failed");
    assert.equal(records(unsafe.draftId)[0].after.body_md, unsafeBody);
    setSetting("content_repair_max_attempts", "3");
    for (let i = 0; i < 5; i++) assert.equal(prepareDraftForPublication(unsafe.draftId).status, "held");
    assert.equal(records(unsafe.draftId).length, 1);
    assert.equal(records(unsafe.draftId).filter((r) => r.attempted).length, 1);
    conn.prepare("UPDATE drafts SET body_md = ? WHERE id = ?").run(guidance, unsafe.draftId);
    // 다른 원문의 시도 횟수 검증용 교체다. 실제 사람 편집의 근거 갱신이 아니다.
    attachEvidenceForFixture(unsafe.draftId);
    const priorRecords = records(unsafe.draftId);
    assert.equal(prepareDraftForPublication(unsafe.draftId).status, "repaired");
    assert.equal(records(unsafe.draftId).length, 2);
    assert.deepEqual(records(unsafe.draftId).slice(0, 1), priorRecords);

    const titleHold = await fixture(guidance, "내가 든 예금");
    assert.equal(prepareDraftForPublication(titleHold.draftId).status, "held");
    assert.equal(row(titleHold.draftId).body_md, guidance);
    assert.equal(row(titleHold.draftId).title, "내가 든 예금");
    assert.match(records(titleHold.draftId)[0].reasons.join(" "), /제목/);

    setSetting("content_repair_max_attempts", "0");
    const disabled = await fixture();
    assert.equal(prepareDraftForPublication(disabled.draftId).status, "held");
    assert.equal(row(disabled.draftId).body_md, guidance);
    assert.equal(records(disabled.draftId).filter((r) => r.attempted).length, 0);
    setSetting("content_repair_max_attempts", "1");
    assert.equal(prepareDraftForPublication(disabled.draftId).status, "repaired");

    // 기존 슬롯 수가 같아도 첫 조각이 임계값 아래로 줄면 이후 그림은 다른 내용에 붙는다.
    let shifted = "";
    for (let length = 360; length <= 405; length++) {
      const candidate = `${"가".repeat(length)}\n\n${guidance}\n\n짧은 설명이다.\n\n${"나".repeat(410)}\n\n${"다".repeat(410)}`;
      const after = repairReaderPerspective(candidate);
      if (candidate !== after && splitBodyForImages(candidate).length === splitBodyForImages(after).length &&
          !repairPreservesImageSegments(candidate, after)) { shifted = candidate; break; }
    }
    assert.ok(shifted, "같은 장수의 경계 이동 픽스처가 필요합니다.");
    const shiftedDraft = await fixture(shifted);
    assert.equal(prepareDraftForPublication(shiftedDraft.draftId).status, "held");
    assert.equal(row(shiftedDraft.draftId).body_md, shifted);
    assert.match(records(shiftedDraft.draftId)[0].reasons.join(" "), /경계/);
    assert.equal(repairPreservesImageSegments(`${guidance}\n\n한줄 코멘트.\n주의가 필요하다.`, `${corrected}\n\n한줄 코멘트.\n주의가 필요하다.`), true);
    assert.equal(repairPreservesImageSegments(guidance, `${corrected} 다른 내용이다.`), false);

    const missing = await fixture();
    await fs.rm(dataPath("thumbnails", String(missing.draftId), "repair-test.jpg"));
    assert.equal(prepareDraftForPublication(missing.draftId).status, "held");
    assert.equal(row(missing.draftId).body_md, guidance);
    assert.equal(records(missing.draftId).filter((r) => r.attempted).length, 0);

    const pending = await fixture(guidance, "예약 원고", "scheduled");
    schedule(pending.draftId);
    const exactSchedule = scheduleRow(pending.draftId);
    const newerId = Number(conn.prepare(`INSERT INTO drafts (topic_id, title, body_md, generated_at, updated_at)
      VALUES (?, '더 새 원고', '안전한 설명이다.', ${SQL_NOW}, ${SQL_NOW})`).run(pending.topicId).lastInsertRowid);
    draftIds.push(newerId);
    assert.equal(prepareDraftForPublication(newerId).status, "skipped");
    assert.equal(prepareDraftForPublication(pending.draftId).status, "repaired");
    assert.equal(row(pending.draftId).body_md, corrected);
    assert.equal(row(newerId).body_md, "안전한 설명이다.");
    assert.deepEqual(scheduleRow(pending.draftId), exactSchedule);
    assert.equal(topicStatus(pending.topicId), "scheduled");

    for (const status of ["processing", "submitted", "submitted_unverified"]) {
      const immutable = await fixture(guidance, "등록 원고", "review_done");
      schedule(immutable.draftId, status);
      const immutableBefore = row(immutable.draftId);
      const scheduleBefore = scheduleRow(immutable.draftId);
      assert.equal(prepareDraftForPublication(immutable.draftId).status, "skipped");
      assert.equal(inspectDraftForPublication(immutable.draftId).status, "skipped");
      assert.deepEqual(row(immutable.draftId), immutableBefore);
      assert.deepEqual(scheduleRow(immutable.draftId), scheduleBefore);
      assert.equal((await patch(immutable.draftId, { body_md: corrected })).status, 409);
      const sibling = Number(conn.prepare(`INSERT INTO drafts (topic_id, title, body_md, generated_at, updated_at)
        VALUES (?, '다른 원고', ?, ${SQL_NOW}, ${SQL_NOW})`).run(immutable.topicId, guidance).lastInsertRowid);
      draftIds.push(sibling);
      assert.equal(prepareDraftForPublication(sibling).status, "skipped");
    }
    const old = await fixture();
    const oldBefore = row(old.draftId);
    conn.prepare(`INSERT INTO drafts (topic_id, title, body_md, generated_at, updated_at)
      VALUES (?, '현재 원고', '안내다.', ${SQL_NOW}, ${SQL_NOW})`).run(old.topicId);
    assert.equal(prepareDraftForPublication(old.draftId).status, "skipped");
    assert.deepEqual(row(old.draftId), oldBefore);
    const locked = await fixture();
    const lockedBefore = row(locked.draftId);
    const lease = tryAcquireDraftImageLock(locked.draftId, "테스트 이미지");
    assert.ok(lease);
    try {
      assert.equal(prepareDraftForPublication(locked.draftId).status, "skipped");
      assert.equal(inspectDraftForPublication(locked.draftId).status, "skipped");
      assert.equal((await patch(locked.draftId, { body_md: corrected })).status, 409);
      assert.deepEqual(row(locked.draftId), lockedBefore);
    } finally { releaseDraftImageLock(lease); }

    // 원문 보관 경로가 고장 나면 임시 적용한 본문과 교정 기록도 함께 롤백한다.
    const archiveFailure = await fixture();
    const beforeArchiveFailure = row(archiveFailure.draftId);
    const archiveDirectory = dataPath("content-repairs");
    const savedArchives = dataPath("content-repairs-test-saved");
    await fs.rename(archiveDirectory, savedArchives);
    try {
      await fs.writeFile(archiveDirectory, "보관 경로 오류 테스트", { flag: "wx" });
      assert.throws(() => prepareDraftForPublication(archiveFailure.draftId));
      assert.deepEqual(row(archiveFailure.draftId), beforeArchiveFailure);
      assert.equal(topicStatus(archiveFailure.topicId), "review");
    } finally {
      await fs.rm(archiveDirectory, { force: true });
      await fs.rename(savedArchives, archiveDirectory);
    }

    // JSON과 별도로 보관했으므로 행 삭제 후에도 원문은 남으며 백업에도 포함된다.
    conn.prepare("DELETE FROM topics WHERE id = ?").run(good.topicId);
    assert.deepEqual(JSON.parse(await fs.readFile(archivePath, "utf8")).record.before, original.before);
    const backupDir = dataPath(`repair-backup-${good.draftId}`);
    artifacts.push(backupDir);
    const manifest = await createProjectBackup({ root: dataPath(), dataDir: dataPath(), backupDir });
    assert.ok(manifest.files.some((file) => file.path === `data/content-repairs/${path.basename(archivePath)}`));
    assert.ok(await verifyProjectBackup(backupDir));
    assert.equal(networkCalls, 0);

    const source = await fs.readFile(path.join(process.cwd(), "src/lib/content-repair.ts"), "utf8");
    assert.doesNotMatch(source, /from ["'][^"']*(?:anthropic|naver-publisher|thumbnails|image-generation)["']/);
    const editor = await fs.readFile(path.join(process.cwd(), "src/app/edit/[id]/page.tsx"), "utf8");
    assert.match(editor, /expectedRevision: draft.revision/);
    assert.match(editor, /<ContentRepairPanel raw=\{draft.generation_choices\}/);
    assert.doesNotMatch(editor, /from ["']@\/lib\/content-repair["']/);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldSetting === null) conn.prepare("DELETE FROM settings WHERE key = 'content_repair_max_attempts'").run();
    else setSetting("content_repair_max_attempts", oldSetting);
    for (const topicId of topicIds) conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
    const archiveFiles = await fs.readdir(dataPath("content-repairs")).catch(() => [] as string[]);
    for (const file of archiveFiles) {
      if (draftIds.some((id) => file.startsWith(`${id}-`))) await fs.rm(dataPath("content-repairs", file), { force: true });
    }
    for (const artifact of artifacts) await fs.rm(artifact, { recursive: true, force: true });
  }
}
