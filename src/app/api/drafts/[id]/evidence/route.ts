import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { collectDraftEvidence, readEvidenceLimits } from "@/lib/draft-evidence";
import { canonicalEvidenceUrl, officialEvidencePublisher, type DraftEvidence, type EvidenceSource } from "@/lib/evidence-contract";
import { evidenceTerms } from "@/lib/evidence-matching";
import { createEvidenceRecord, evidenceContentHash, evidenceIssuesForDraft, evidenceTopicKey, parseEvidenceRecord, type EvidenceTopic } from "@/lib/draft-evidence-record";
import { draftContentRevision, type DraftRevisionFields } from "@/lib/content-repair";
import { tryAcquireDraftImageLock, releaseDraftImageLock } from "@/lib/draft-image-lock";
import { parseRecommendationContext, type EditorialBrief } from "@/lib/topic-editorial";
import { intSetting } from "@/lib/settings";
import { SQL_NOW, parseKstStamp } from "@/lib/kst";
import { createRecoveryEvidenceRecheck, isEvidenceCollectionForTopic, isEvidenceRequestFamily, recoveryCachedEvidenceCollection } from "@/lib/draft-recovery";

interface DraftRow extends DraftRevisionFields {
  id: number;
  topic_id: number;
  topic_title: string;
  keyword: string | null;
  topic_category: string;
  topic_status: string;
  recommendation_context: string | null;
  generation_choices: string | null;
}

interface RankedUrl {
  url: string;
  source?: EvidenceSource;
  index: number;
  excerpts: number;
  institution: number;
  overlap: number;
  pdf: number;
  retrieved: number;
}

function urlText(url: string): string {
  try {
    const parsed = new URL(url);
    return decodeURIComponent(parsed.pathname + parsed.search);
  }
  catch { return url; }
}

function rankRecheckUrls(input: {
  collection?: DraftEvidence;
  submittedUrls: string[];
  title: string;
  keyword: string | null;
  brief: EditorialBrief | null;
  sourceLimit: number;
}): { sourceUrls: string[]; discoveryUrls: string[] } {
  const needed = input.brief?.evidenceNeeded.join(" ") ?? "";
  const targetTerms = new Set(evidenceTerms([input.keyword ?? "", input.brief?.question ?? input.title, needed].join(" ")));
  const normalizedNeeded = needed.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  const score = (url: string, source: EvidenceSource | undefined, index: number): RankedUrl => {
    const publisher = source?.publisher || officialEvidencePublisher(new URL(url).hostname) || "";
    const textTerms = new Set(evidenceTerms(`${source?.title ?? ""} ${urlText(url)}`));
    return {
      url, source, index,
      excerpts: source?.excerpts.length ? 1 : 0,
      institution: publisher && normalizedNeeded.includes(publisher.toLowerCase().replace(/\s+/g, "")) ? 1 : 0,
      overlap: [...textTerms].filter((term) => targetTerms.has(term)).length,
      pdf: source?.status === "unsupported" && (source.format === "pdf" || /\.pdf(?:$|[?#])/i.test(source.requestedUrl)) ? 1 : 0,
      retrieved: source?.status === "retrieved" ? 1 : 0,
    };
  };
  const compare = (left: RankedUrl, right: RankedUrl) => right.excerpts - left.excerpts ||
    right.institution - left.institution || right.overlap - left.overlap || right.retrieved - left.retrieved || left.index - right.index;
  const canonical = (values: { url: string; source?: EvidenceSource }[]) => {
    const ranked = new Map<string, RankedUrl>();
    values.forEach((value, index) => {
      const url = canonicalEvidenceUrl(value.url);
      if (!url) return;
      const candidate = score(url, value.source, index);
      const current = ranked.get(url);
      if (!current || compare(candidate, current) < 0) ranked.set(url, candidate);
    });
    return [...ranked.values()];
  };
  const retrieved = canonical([
    ...(input.collection?.sources.filter((source) => source.status === "retrieved").map((source) => ({ url: source.url, source })) ?? []),
    ...input.submittedUrls.map((url) => ({ url })),
  ]).sort(compare);
  const retrievedSet = new Set(retrieved.map((candidate) => candidate.url));
  const discovery = canonical(input.collection?.sources.filter((source) => source.status !== "retrieved")
    .map((source) => ({ url: source.requestedUrl, source })) ?? [])
    .filter((candidate) => !retrievedSet.has(candidate.url))
    .sort((left, right) => {
      const leftRelevant = Number(!!(left.institution || left.overlap));
      const rightRelevant = Number(!!(right.institution || right.overlap));
      return rightRelevant - leftRelevant || right.pdf - left.pdf || right.institution - left.institution ||
        right.overlap - left.overlap || Number(right.source?.status === "unsupported") - Number(left.source?.status === "unsupported") ||
        left.index - right.index;
    });
  const relevantDiscovery = discovery.some((candidate) => candidate.institution || candidate.overlap);
  const missingRequirements = input.collection?.requirements.some((requirement) => requirement.status === "missing") ?? false;
  // 수집기는 명시 주소를 먼저 읽으므로, 누락 자료와 관련된 탐색 주소가 있으면 최소 한 자리를 남긴다.
  const sourceCap = missingRequirements && relevantDiscovery ? Math.max(1, input.sourceLimit - 1) : input.sourceLimit;
  return {
    sourceUrls: retrieved.slice(0, sourceCap).map((candidate) => candidate.url),
    discoveryUrls: discovery.map((candidate) => candidate.url),
  };
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const draftId = Number((await params).id);
  let body: unknown;
  try { body = await req.json(); } catch { return NextResponse.json({ error: "잘못된 원문 재확인 요청입니다." }, { status: 400 }); }
  if (!Number.isSafeInteger(draftId) || draftId < 1 || !body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "잘못된 원문 재확인 요청입니다." }, { status: 400 });
  }
  const payload = body as { expectedRevision?: unknown; sourceUrls?: unknown; retryGeneration?: unknown };
  if (typeof payload.expectedRevision !== "string" || Object.keys(body).some((key) => !["expectedRevision", "sourceUrls", "retryGeneration"].includes(key)) ||
      (payload.retryGeneration !== undefined && typeof payload.retryGeneration !== "boolean") ||
      (payload.retryGeneration === true && "sourceUrls" in payload) ||
      (payload.sourceUrls !== undefined && (!Array.isArray(payload.sourceUrls) ||
        !payload.sourceUrls.every((url) => typeof url === "string" && canonicalEvidenceUrl(url))))) {
    return NextResponse.json({ error: "최신 원고 토큰이 필요합니다. 재작성 대기 요청에는 원문 주소를 함께 보낼 수 없습니다." }, { status: 400 });
  }
  const lease = tryAcquireDraftImageLock(draftId, payload.retryGeneration === true ? "자료 확인 후 재작성 대기" : "공식 원문 재확인");
  if (!lease) return NextResponse.json({ error: "이미지·교정·원문 확인 작업 중입니다. 끝난 뒤 다시 시도해주세요." }, { status: 409 });
  try {
    const conn = db();
    const load = () => conn.prepare(`SELECT d.*, t.title AS topic_title, t.keyword, t.category AS topic_category,
      t.status AS topic_status, t.recommendation_context FROM drafts d JOIN topics t ON t.id=d.topic_id WHERE d.id=?`)
      .get(draftId) as DraftRow | undefined;
    const topic = (row: DraftRow): EvidenceTopic => ({ title: row.topic_title, keyword: row.keyword,
      category: row.topic_category, recommendation_context: row.recommendation_context });
    const guard = (row: DraftRow) => {
      const schedules = conn.prepare(`SELECT ps.id, ps.draft_id, ps.status, ps.scheduled_at FROM publish_schedules ps
        JOIN drafts d ON d.id=ps.draft_id WHERE d.topic_id=? ORDER BY ps.id`).all(row.topic_id) as {
        id: number; draft_id: number; status: string; scheduled_at: string;
      }[];
      if (schedules.some((s) => ["processing", "submitted", "submitted_unverified"].includes(s.status))) {
        throw new Error("등록 중이거나 네이버에 등록된 원고의 근거는 변경하지 않습니다.");
      }
      const pending = schedules.filter((s) => s.status === "pending");
      if (payload.retryGeneration === true && (pending.length || !["review", "review_done"].includes(row.topic_status))) {
        throw new Error("검토 중인 원고만 재작성 대기로 보낼 수 있습니다. 미등록 예약은 먼저 되돌려주세요.");
      }
      const latest = conn.prepare("SELECT MAX(id) AS id FROM drafts WHERE topic_id=?").get(row.topic_id) as { id: number };
      if (!["review", "review_done", "scheduled"].includes(row.topic_status) ||
          (pending.length ? !pending.some((s) => s.draft_id === draftId) : row.topic_status === "scheduled" || latest.id !== draftId)) {
        throw new Error("현재 검토 또는 미등록 예약 대상인 원고만 원문을 재확인할 수 있습니다.");
      }
      return JSON.stringify(schedules);
    };
    const before = load();
    if (!before) return NextResponse.json({ error: "초안을 찾을 수 없습니다." }, { status: 404 });
    const schedulesBefore = guard(before);
    if (payload.expectedRevision !== draftContentRevision(before)) throw new Error("원고가 변경되었습니다. 최신 원고를 확인한 뒤 다시 시도해주세요.");
    if (payload.retryGeneration === true) {
      // 명시적인 재작성 대기만 등록한다. 기존 원고·근거·이미지는 생성 성공 전까지 그대로 둔다.
      return conn.transaction(() => {
        const current = load();
        if (!current || draftContentRevision(current) !== payload.expectedRevision ||
            JSON.stringify(current) !== JSON.stringify(before) || guard(current) !== schedulesBefore) {
          throw new Error("원고·주제·예약이 변경되어 재작성 대기로 보내지 않았습니다.");
        }
        conn.prepare("UPDATE topics SET status='queued' WHERE id=?").run(current.topic_id);
        return NextResponse.json({ ok: true, queuedForGeneration: true, topic_status: "queued",
          revision: draftContentRevision(current),
          message: "자료부터 확인해 재작성하는 대기열에 넣었습니다. 새 원고 생성이 성공할 때까지 기존 본문·근거·이미지는 유지됩니다. 홈에서 생성하거나 다음 자동실행을 기다려주세요. 이 요청은 자료 조회·글 생성·발행을 실행하지 않습니다." });
      }).immediate();
    }
    const previous = parseEvidenceRecord(before.generation_choices);
    const topicBefore = topic(before);
    const topicKey = evidenceTopicKey(topicBefore);
    const brief = parseRecommendationContext(before.recommendation_context)?.brief ?? null;
    const limits = readEvidenceLimits(intSetting);
    if (Array.isArray(payload.sourceUrls) && payload.sourceUrls.length > limits.sourceLimit) {
      return NextResponse.json({ error: "원문 주소 개수가 설정된 수집 상한을 넘었습니다." }, { status: 400 });
    }
    const choicesBefore = before.generation_choices ? JSON.parse(before.generation_choices) as Record<string, unknown> : {};
    const pendingCollection = (choicesBefore.recoveryPending as { collection?: unknown } | undefined)?.collection;
    const available = [pendingCollection, previous?.collection, recoveryCachedEvidenceCollection(draftId)]
      .filter((value) => isEvidenceCollectionForTopic(value, topicBefore));
    const reference = previous && isEvidenceCollectionForTopic(previous.collection, topicBefore) ? previous.collection : null;
    const candidates = available
      .filter((value) => !reference || isEvidenceRequestFamily(value, reference, topicBefore))
      .sort((left, right) => Date.parse(right.collectedAt) - Date.parse(left.collectedAt));
    const freshest = candidates[0];
    // 파서가 바뀌었을 수 있으므로 성공 HTML은 명시 주소로 다시 읽되, 관련된 미지원·실패 문서의 탐색 자리도 보존한다.
    const { sourceUrls, discoveryUrls } = rankRecheckUrls({ collection: freshest,
      submittedUrls: payload.sourceUrls as string[] | undefined ?? [], title: before.topic_title,
      keyword: before.keyword, brief, sourceLimit: limits.sourceLimit });
    // 잠금은 유지하지만 네트워크를 기다리는 동안 DB 트랜잭션을 열어 두지 않는다.
    const collection = await collectDraftEvidence({
      title: before.topic_title, keyword: before.keyword, category: before.topic_category, brief, signal: req.signal,
      sourceUrls, discoveryUrls,
    }, { limits });
    req.signal.throwIfAborted();
    return conn.transaction(() => {
      const current = load();
      if (!current || draftContentRevision(current) !== payload.expectedRevision ||
          current.generation_choices !== before.generation_choices || current.topic_status !== before.topic_status ||
          JSON.stringify(topic(current)) !== JSON.stringify(topicBefore) || guard(current) !== schedulesBefore) {
        throw new Error("원문 조회 중 원고·주제·예약·근거 기록이 변경되어 결과를 저장하지 않았습니다.");
      }
      const evidence = createEvidenceRecord(collection, current.title ?? "", current.body_md ?? "", topicBefore,
        previous?.uses ?? [], intSetting("draft_staleness_days"));
      // 재조회는 새 문장을 검증하는 작업이 아니다. 변경 전 연결을 새 본문 승인으로 바꾸지 않는다.
      if (previous && current.body_md?.trim() && (previous.binding.contentHash !== evidenceContentHash(current.title ?? "", current.body_md) ||
          previous.binding.topicKey !== topicKey)) {
        evidence.binding = previous.binding;
        evidence.gaps.push("원고 또는 질문 변경 뒤 핵심 문장 연결이 필요합니다. 원문 재조회만으로 새 내용을 확인하지 않습니다.");
      }
      const choices = current.generation_choices ? JSON.parse(current.generation_choices) as Record<string, unknown> : {};
      const evidenceRecheck = createRecoveryEvidenceRecheck(draftId, collection);
      if (evidenceRecheck) {
        choices.evidenceRecheck = evidenceRecheck;
        const recoveryPending = choices.recoveryPending as Record<string, unknown> | undefined;
        if (recoveryPending) choices.recoveryPending = { ...recoveryPending, collection };
      }
      const generationChoices = JSON.stringify({ ...choices, evidence });
      const pending = conn.prepare("SELECT scheduled_at FROM publish_schedules WHERE draft_id=? AND status='pending'")
        .get(draftId) as { scheduled_at: string } | undefined;
      const reasons = evidenceIssuesForDraft({ title: current.title, bodyMd: current.body_md, generationChoices, topic: topicBefore,
        at: pending ? parseKstStamp(pending.scheduled_at) : undefined });
      const queuedForGeneration = !choices.evidenceRecheck && !current.body_md?.trim() && collection.status === "ready" &&
        Date.parse(collection.collectedAt) <= Date.now();
      conn.prepare(`UPDATE drafts SET generation_choices=?, updated_at=${SQL_NOW} WHERE id=?`).run(generationChoices, draftId);
      // 검토 완료로 자동 승격하지 않는다. 빈 보류 원고만 명시적 재확인 후 다음 제작 대상이 된다.
      const nextStatus = evidenceRecheck ? "review" : queuedForGeneration ? "queued" : reasons.length ? "review" : current.topic_status;
      conn.prepare("UPDATE topics SET status=? WHERE id=?").run(nextStatus, current.topic_id);
      if (reasons.length) conn.prepare("UPDATE publish_schedules SET status='failed', error_message=? WHERE draft_id=? AND status='pending'")
        .run(reasons.join("\n"), draftId);
      return NextResponse.json({ ok: true, generation_choices: generationChoices, evidenceIssues: reasons,
        revision: draftContentRevision(current), topic_status: nextStatus, queuedForGeneration,
        sourceRevalidated: !!evidenceRecheck,
        revalidatedForRecovery: evidenceRecheck ? { draftId, inputKey: evidenceRecheck.inputKey } : null });
    }).immediate();
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "원문 재확인을 완료하지 못했습니다." }, { status: 409 });
  } finally { releaseDraftImageLock(lease); }
}
