// 네이버 자동 발행 CLI 테스트.
//
// 사용법:
//   tsx scripts/naver-publish.ts --draft 12 --mode draft           # 임시저장만
//   tsx scripts/naver-publish.ts --draft 12 --mode now --headed --stop  # 발행 패널까지 열고 멈춤
//   tsx scripts/naver-publish.ts --draft 12 --mode reserve --at "2026-05-18 08:30" --dry-run
//   tsx scripts/naver-publish.ts --draft 12 --check-only           # 브라우저 실행 없이 입력만 점검
//   tsx scripts/naver-publish.ts --draft 12 --mode reserve --at "2026-05-18 08:30"
//
// 옵션:
//   --draft N      drafts.id (필수)
//   --mode X       draft|now|reserve (기본: draft)
//   --at "..."     예약 시각 (YYYY-MM-DD HH:mm) — reserve 모드 필수
//   --headed       브라우저 화면 띄움
//   --stop         최종 발행 버튼 직전에 멈춤 (검증용)
//   --dry-run      preflight 후 최종 발행 버튼 직전에 멈춤 (--stop과 동일, 출력만 더 명확)
//   --check-only   브라우저 실행 없이 로컬 입력/파일만 점검
//   --help         도움말

import { requireBlogId } from "../src/lib/blog-id";
import { db } from "../src/lib/db";
import { ensureNaverSession } from "../src/lib/ensure-naver-session";
import { storedNaverSessionExists } from "../src/lib/naver-session";
import type { BodyImagesPayload } from "../src/lib/db";
import { mdToHtml, imageSlotsForBody } from "../src/lib/markdown";
import { resolveNaverCategoryNo } from "../src/lib/naver-categories";
import { selectRelatedPosts } from "../src/lib/related-posts";
import { publishToNaver, type NaverPublishInput, type NaverPublishResult } from "../src/lib/naver-publisher";
import { classifyNaverPublishResult } from "../src/lib/naver-publish-result";
import { buildBodyBlocks, resolveRepresentativePath } from "../src/lib/naver-worker";
import { contentProhibitionIssues } from "../src/lib/content-prohibitions";
import { prepareDraftForPublicationAsync, inspectDraftForPublication, draftContentRevision } from "../src/lib/content-repair";
import { reviewCompletionIssuesAsync } from "../src/lib/topic-state";
import { kstStamp, SQL_NOW } from "../src/lib/kst";
import { draftEvidenceIssues } from "../src/lib/topic-state";
import { recoverDraft } from "../src/lib/draft-recovery";

interface CliArgs {
  draft: number;
  mode: "draft" | "now" | "reserve";
  at?: string;
  headed: boolean;
  stop: boolean;
  dryRun: boolean;
  checkOnly: boolean;
}

interface CheckItem {
  label: string;
  status: "ok" | "warn" | "down";
  detail: string;
}

function parseArgs(): CliArgs {
  const argv = process.argv.slice(2);
  const out: Partial<CliArgs> = {
    headed: false,
    stop: false,
    dryRun: false,
    checkOnly: false,
    mode: "draft",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
      case "--draft":
        out.draft = Number(argv[++i]);
        break;
      case "--mode":
        out.mode = argv[++i] as CliArgs["mode"];
        break;
      case "--at":
        out.at = argv[++i];
        break;
      case "--headed":
        out.headed = true;
        break;
      case "--stop":
        out.stop = true;
        break;
      case "--dry-run":
        out.dryRun = true;
        out.stop = true;
        break;
      case "--check-only":
        out.checkOnly = true;
        break;
      default:
        console.error("unknown arg:", a);
        process.exit(1);
    }
  }
  if (!out.draft) {
    console.error("--draft N 필수");
    process.exit(1);
  }
  if (out.mode === "reserve" && !out.at) {
    console.error("--mode reserve 일 때 --at \"YYYY-MM-DD HH:mm\" 필수");
    process.exit(1);
  }
  return out as CliArgs;
}

function printHelp() {
  console.log(`사용법:\n` +
    `  npm run naver:publish -- --draft N --mode draft\n` +
    `  npm run naver:publish -- --draft N --mode reserve --at "YYYY-MM-DD HH:mm" --dry-run --headed\n` +
    `  npm run naver:publish -- --draft N --check-only\n\n` +
    `옵션:\n` +
    `  --draft N       drafts.id (필수)\n` +
    `  --mode X        draft|now|reserve (기본: draft)\n` +
    `  --at "..."      예약 시각. reserve 모드 필수\n` +
    `  --headed        브라우저 화면 띄움\n` +
    `  --stop          최종 발행 버튼 직전에 멈춤\n` +
    `  --dry-run       preflight 후 최종 발행 버튼 직전에 멈춤\n` +
    `  --check-only    브라우저 실행 없이 로컬 입력/파일만 점검\n` +
    `  --help          도움말`);
}

async function main() {
  const args = parseArgs();
  const conn = db();
  const checks: CheckItem[] = [];

  let draft = conn
    .prepare(
      `SELECT d.id, d.topic_id, d.title, d.body_md, d.tags, d.meta_description, d.tistory_category, t.category as topic_category
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(args.draft) as
    | { id: number; topic_id: number; title: string; body_md: string; tags: string; meta_description: string | null; tistory_category: string | null; topic_category: string }
    | undefined;
  if (!draft) {
    console.error(`drafts.id=${args.draft} 없음.`);
    process.exit(1);
  }
  const writePublication = !args.checkOnly && !args.dryRun && !args.stop && args.mode !== "draft";
  if (writePublication) {
    const existing = conn.prepare(`SELECT ps.id FROM publish_schedules ps JOIN drafts d ON d.id=ps.draft_id
      WHERE d.topic_id=? AND ps.status IN ('pending','processing','submitted','submitted_unverified')`).get(draft.topic_id);
    if (existing) {
      console.error("이미 예약됐거나 등록 중인 글입니다. CLI로 다시 등록하지 않고 대시보드에서 상태를 확인하세요.");
      process.exit(1);
    }
    const recovered = await recoverDraft(draft.id, { at: args.at ? parseScheduleAt(args.at) : undefined,
      onStep: (message) => console.log(`[recovery] ${message}`) });
    if (recovered.status !== "ready") {
      printChecks([{ label: "자동 복구 확인 필요", status: "down", detail: recovered.reasons.join("\n") }]);
      process.exit(1);
    }
    const prepared = await prepareDraftForPublicationAsync(draft.id, args.at ? parseScheduleAt(args.at) : undefined);
    if (prepared.status !== "ready" && prepared.status !== "repaired") {
      printChecks([{ label: "이 글만 보류", status: "down", detail: prepared.reasons.join("\n") }]);
      process.exit(1);
    }
    draft = conn.prepare(`SELECT d.*, t.category AS topic_category FROM drafts d JOIN topics t ON t.id=d.topic_id WHERE d.id=?`)
      .get(draft.id) as NonNullable<typeof draft>;
  }
  const expectedRevision = draftContentRevision(draft);
  checks.push({
    label: "초안",
    status: draft.title?.trim() && draft.body_md?.trim() ? "ok" : "down",
    detail: `draft=${draft.id}, title=${draft.title ? "있음" : "없음"}, body=${draft.body_md ? "있음" : "없음"}`,
  });
  const contentIssues = contentProhibitionIssues(draft.title, draft.body_md);
  checks.push({
    label: "콘텐츠 금지 표현",
    status: contentIssues.length ? "down" : "ok",
    detail: contentIssues.length ? contentIssues.join("\n") : "금지 표현 없음(사실검증 완료를 뜻하지 않음)",
  });
  const evidenceIssues = draftEvidenceIssues(draft.id, args.at ? parseScheduleAt(args.at) : undefined);
  checks.push({ label: "원문 근거", status: evidenceIssues.length ? "down" : "ok",
    detail: evidenceIssues.length ? evidenceIssues.join("\n") : "원문 확보·핵심 문장 연결 기록 있음(글 전체 사실검증 아님)" });
  const readiness = await reviewCompletionIssuesAsync(draft.topic_id, draft.id, args.at ? parseScheduleAt(args.at) : undefined);
  checks.push({ label: "원고·이미지 준비", status: readiness.length ? "down" : "ok",
    detail: readiness.length ? readiness.join("\n") : "현재 원고와 이미지 파일 검사 통과" });
  // 점검·임시저장·dry-run은 원고를 바꾸지 않는다. 차단된 글은 로그인도 시작하지 않는다.
  if (checks.some((check) => check.status === "down")) {
    printChecks(checks);
    process.exit(1);
  }

  // 세션 점검. **파일 존재 여부로 판단하지 않는다** — 만료된 naver.json도 파일은 그대로
  // 남아 있어서 "ok"로 통과한 뒤 발행 단계에서 nidlogin으로 튕긴다(실측: 여기서 걸렀어야
  // 할 실패가 30초 뒤 `lastStep: "navigate"`로 나타났다).
  // ensureNaverSession()은 실제로 확인하고, 만료면 저장된 자격증명으로 재로그인까지 한다.
  //
  // --check-only는 "브라우저를 실행하지 않는" 모드라고 문서화돼 있으므로 여기서는
  // 파일 존재만 본다. 검증이 목적인 모드에서 브라우저를 띄우면 계약이 깨진다.
  if (args.checkOnly) {
    const exists = storedNaverSessionExists();
    checks.push({
      label: "네이버 세션(파일만)",
      status: exists ? "ok" : "down",
      detail: exists
        ? "저장된 세션 있음(Chrome 프로필 또는 스냅샷) — 유효성은 실제 발행 시 확인"
        : "세션 없음. npm run naver:login 실행 필요",
    });
  } else {
    const sess = await ensureNaverSession({ onStep: (m) => console.log(`[session] ${m}`) });
    checks.push({
      label: "네이버 세션",
      status: sess.ok ? "ok" : "down",
      detail: sess.reloggedIn ? `${sess.message} (자동 재로그인)` : sess.message,
    });
  }

  // 이미지(대표 + 본문)는 draft_body_images에 통합 저장.
  const bodyImagesRow = conn
    .prepare("SELECT payload FROM draft_body_images WHERE draft_id = ?")
    .get(draft.id) as { payload: string } | undefined;
  const bodyImagesPayload = bodyImagesRow?.payload ?? null;

  let categoryNo = 0;
  let matched = false;
  let reason = "";
  try {
    const resolved = resolveNaverCategoryNo(draft.topic_category);
    categoryNo = resolved.categoryNo;
    matched = resolved.matched;
    reason = resolved.reason;
    // 매핑 실패는 warn이 아니라 down — 기본 카테고리로 조용히 발행되면 잘못된 곳에 글이 쌓인다.
    checks.push({
      label: "카테고리",
      status: matched ? "ok" : "down",
      detail: matched
        ? `"${draft.topic_category}" → ${categoryNo} (${reason})`
        : `"${draft.topic_category}" 매핑 없음 → 기본 카테고리로 갈 위험. 네이버에 카테고리를 만든 뒤 \`npm run naver:categories\` 실행 필요.`,
    });
  } catch (err) {
    checks.push({
      label: "카테고리",
      status: "down",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 글 끝에 같은 카테고리 발행글 링크 주소만 최대 3개 추가(골고루 분배 선택).
  // 마크다운 블록 ❌ — URL 주소만(publishToNaver의 relatedUrls). CLI는 사용 횟수 카운트 갱신 안 함.
  const relatedUrls = selectRelatedPosts(draft.topic_category, draft.id).map((p) => p.url);
  const bodyMd = draft.body_md ?? "";
  const html = mdToHtml(bodyMd);
  const tags = (draft.tags ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  // 블록 분할 발행(인사말 뒤 스티커+대표이미지, 소제목별 이미지/스티커). 없으면 통짜 paste.
  const bodyBlocks = buildBodyBlocks(bodyMd, bodyImagesPayload);
  // 통짜 폴백일 때만 대표이미지를 맨 앞에 삽입.
  const thumbPath = bodyBlocks ? undefined : resolveRepresentativePath(bodyImagesPayload);
  const imageCheck = inspectImages(draft.body_md ?? "", bodyImagesPayload);
  checks.push({
    label: "이미지",
    status: imageCheck.representativeReady
      ? imageCheck.missingBody > 0 || imageCheck.failed > 0
        ? "warn"
        : "ok"
      : "down",
    detail: imageCheck.representativeReady
      ? `대표 OK, 본문 ${imageCheck.doneBody}/${imageCheck.expectedBody}, 실패 ${imageCheck.failed}`
      : "대표 이미지 누락",
  });

  const scheduledAt = args.at ? parseScheduleAt(args.at) : undefined;
  if (args.mode === "reserve") {
    checks.push({
      label: "예약 시각",
      status: scheduledAt && !Number.isNaN(scheduledAt.getTime()) ? "ok" : "down",
      detail: scheduledAt && !Number.isNaN(scheduledAt.getTime())
        ? scheduledAt.toLocaleString("ko-KR")
        : `잘못된 예약 시각: ${args.at}`,
    });
  }

  const htmlLength = html.length;
  checks.push({
    label: "본문 변환",
    status: htmlLength > 0 ? "ok" : "down",
    detail: `HTML ${htmlLength.toLocaleString()}자, ${bodyBlocks?.length ?? 0}개 블록`,
  });

  printChecks(checks);
  const hasDown = checks.some((c) => c.status === "down");
  if (hasDown || args.checkOnly) {
    if (args.checkOnly && !hasDown) {
      console.log("\n[check-only] 로컬 입력 점검 완료. 브라우저는 실행하지 않았습니다.");
      return;
    }
    process.exit(hasDown ? 1 : 0);
  }

  console.log(`[publish] draft=${draft.id} title="${draft.title}"`);
  console.log(`[publish] category="${draft.topic_category}" → ${categoryNo} (${reason}) matched=${matched}`);
  console.log(`[publish] body images=${bodyBlocks ? "있음(블록 발행)" : "없음(통짜)"}`);
  if (args.dryRun) {
    console.log("[publish] dry-run: 최종 발행 버튼 직전에 멈춥니다.");
  }

  let submissionAttempted = false;
  const input: NaverPublishInput = {
    blogId: requireBlogId(),
    title: draft.title,
    bodyHtml: html,
    bodyBlocks: bodyBlocks ?? undefined,
    tags,
    categoryNo,
    thumbnailFilePath: thumbPath,
    relatedUrls,
    visibility: "전체공개",
    mode: args.mode,
    scheduledAt,
    headed: args.headed,
    stopBeforeFinalSubmit: args.stop,
    onStep: (step) => {
      if (step === "click-final-publish" || step === "wait-post-url") submissionAttempted = true;
      console.log(`[publish] ${step}`);
    },
  };

  // 실제 발행은 먼저 등록 중 기록을 남겨 다음 실행의 중복 등록을 막는다.
  let receiptId: number | null = null;
  if (writePublication) {
    const finalIssues = await reviewCompletionIssuesAsync(draft.topic_id, draft.id, scheduledAt);
    if (finalIssues.length) throw new Error(finalIssues.join("\n"));
    receiptId = conn.transaction(() => {
      if (conn.prepare(`SELECT ps.id FROM publish_schedules ps JOIN drafts d ON d.id=ps.draft_id
        WHERE d.topic_id=? AND ps.status IN ('pending','processing','submitted','submitted_unverified')`).get(draft.topic_id)) {
        throw new Error("다른 경로에서 예약을 등록했습니다. CLI 발행을 중단합니다.");
      }
      const current = conn.prepare(`SELECT d.*, t.category AS topic_category FROM drafts d JOIN topics t ON t.id=d.topic_id WHERE d.id=?`)
        .get(draft.id) as typeof draft | undefined;
      const ready = inspectDraftForPublication(draft.id, scheduledAt);
      const currentImages = conn.prepare("SELECT payload FROM draft_body_images WHERE draft_id=?").get(draft.id) as { payload: string } | undefined;
      if (!current || draftContentRevision(current) !== expectedRevision || current.topic_category !== draft.topic_category ||
          ready.status !== "ready" || (currentImages?.payload ?? null) !== bodyImagesPayload) {
        throw new Error("점검 이후 원고·이미지·상태가 바뀌었습니다. 변경된 원고로 다시 점검해주세요.");
      }
      conn.prepare("DELETE FROM publish_schedules WHERE draft_id=? AND status='failed'").run(draft.id);
      const receipt = conn.prepare(`INSERT INTO publish_schedules (draft_id,scheduled_at,slot_kind,status,created_at)
        VALUES (?,?,'manual','processing',${SQL_NOW})`).run(draft.id, kstStamp(scheduledAt ?? new Date()));
      conn.prepare("UPDATE topics SET status='scheduled' WHERE id=?").run(draft.topic_id);
      return Number(receipt.lastInsertRowid);
    }).immediate();
  }
  let result: NaverPublishResult;
  try {
    result = await publishToNaver(input);
  } catch (error) {
    if (!writePublication) throw error;
    // 호출 밖으로 나온 예외는 마지막 관찰이 이르더라도 미등록 증거가 아니다.
    result = { ok: false, lastStep: "unknown", error: error instanceof Error ? error.message : String(error) };
  }
  const outcome = classifyNaverPublishResult(input, result, submissionAttempted);
  if (receiptId !== null) {
    const confirmed = outcome.status === "confirmed";
    const failed = outcome.status === "failed";
    conn.transaction(() => {
      conn.prepare(`UPDATE publish_schedules SET status=?, naver_post_url=?, error_message=?, submitted_at=? WHERE id=?`)
        .run(confirmed ? "submitted" : failed ? "failed" : "submitted_unverified", outcome.url ?? null,
          outcome.reason ?? null, confirmed ? kstStamp() : null, receiptId);
      conn.prepare("UPDATE topics SET status=? WHERE id=?")
        .run(confirmed && args.mode === "now" ? "published" : failed ? "review_done" : "scheduled", draft.topic_id);
    })();
  }
  if (!writePublication) {
    console.log("[publish] result:", JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
  if (outcome.status === "confirmed") {
    console.log(`[publish] 완료: ${outcome.url} (글 URL 이동 확인, 본문·예약 시각 검증 아님)`);
    process.exit(0);
  }
  console.error(`[publish] ${outcome.status}: ${outcome.reason}`);
  process.exit(1);
}

function parseScheduleAt(value: string): Date {
  return new Date(value.replace(" ", "T") + (value.length === 16 ? ":00" : ""));
}

function printChecks(checks: CheckItem[]) {
  console.log("[preflight]");
  for (const check of checks) {
    const mark = check.status === "ok" ? "✓" : check.status === "warn" ? "!" : "✗";
    console.log(`  ${mark} ${check.label}: ${check.detail}`);
  }
}

function inspectImages(bodyMd: string, payload: string | null) {
  const bodySlots = imageSlotsForBody(bodyMd).filter((slot) => slot.sectionIndex >= 0);
  const expectedBody = bodySlots.length;
  let images: BodyImagesPayload["images"] = [];
  if (payload) {
    try {
      images = (JSON.parse(payload) as BodyImagesPayload).images ?? [];
    } catch {
      images = [];
    }
  }
  const representativeReady = images.some(
    (img) => img.sectionIndex === -1 && img.status === "done" && img.imageUrl
  );
  let doneBody = 0;
  let failed = 0;
  for (const slot of bodySlots) {
    const img = images.find((item) => item.sectionIndex === slot.sectionIndex);
    if (img?.status === "done" && img.imageUrl) doneBody++;
    if (img?.status === "failed") failed++;
  }
  return {
    representativeReady,
    expectedBody,
    doneBody,
    missingBody: Math.max(0, expectedBody - doneBody),
    failed,
  };
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
