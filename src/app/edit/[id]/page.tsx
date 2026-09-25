"use client";

import { use, useDeferredValue, useEffect, useEffectEvent, useRef, useState } from "react";
import Link from "next/link";
import BodyPreview from "./body-preview";
import type { BodyScenePlan } from "@/lib/body-shot-plan";
import { consumeSseResponse } from "@/lib/sse-client";
import { extractBodyIntro, type ContentStudioSelection } from "@/lib/content-studio";
import { parseContentRepairHistory } from "@/lib/content-repair-rules";
import { RECOVERY_CAUSE_LABELS, recoveryImageSourceKey, type RecoveryAction, type RecoveryResult, type RecoverySummary } from "@/lib/recovery-model";
import { RECOVERY_ACTION_LABELS, recoveryStatusLabel } from "@/app/home/topic-card";
import { evidenceContentHash, evidenceIssuesForDraft, parseEvidenceRecord, type EvidenceRecord } from "@/lib/draft-evidence-record";
import type { SectionStructurePlan } from "@/lib/topic-universe";
import { cn } from "@/lib/utils";
import { parseKstStamp } from "@/lib/kst";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClass } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import {
  ArrowLeft,
  Save,
  CheckCircle2,
  ImageIcon,
  RefreshCw,
} from "lucide-react";

interface DraftFull {
  id: number;
  topic_id: number;
  title: string;
  body_md: string;
  tags: string;
  meta_description: string;
  tistory_category: string;
  topic_title: string;
  keyword: string | null;
  topic_category: string;
  topic_status: string;
  title_candidates: string | null;
  generation_choices: string | null;
  topic_recommendation_context: string | null;
  evidenceIssues: string[];
  evidence_locked: number;
  evidence_scheduled_at?: string | null;
  revision: string;
  recoverySummary?: RecoverySummary;
  narrative_metadata: NarrativeMetadata | null;
}

// `/api/drafts/[id]`가 돌려주는 `narrative_metadata`의 모양. 서버의
// `NarrativeMetadata`(narrative-archetypes.ts)와 필드가 같아야 한다 — 이 파일은
// `"use client"`라서 서버 모듈을 import하면 better-sqlite3가 클라이언트 번들에 들어간다.
interface NarrativeMetadata {
  archetype: string;
  label: string;
  stance: string;
  introDirection: string;
  bodyAngles: string[];
  commentDirection: string;
  sourceAxes: string[];
  avoidPhrases: string[];
  structure: {
    id: string;
    label: string;
    stageCount: number;
    targetChars: number;
    quoteBudget: number;
    sectionPlan?: SectionStructurePlan;
  };
}

interface TitleCandidate {
  title: string;
  score: number;
  reason: string;
}

type CheckStatus = "good" | "warn" | "bad";

// 이미지 슬롯: 대표(sectionIndex=-1) + 본문 조각별(0..).
interface BodyImageSection {
  sectionIndex: number;
  heading: string;
  imageUrl: string | null;
  status: "pending" | "done" | "failed";
  error?: string | null;
  modelUsed?: string | null;
  fallbackFrom?: string | null;
  quality?: { score: number; status: CheckStatus; reasons: string[] } | null;
  scenePlan?: BodyScenePlan;
}

interface ImageQualityReport {
  overallScore: number;
  status: CheckStatus;
  items: { sectionIndex: number; score: number; status: CheckStatus; reasons: string[] }[];
  recommendations: string[];
}

interface ImageResponse {
  sections: BodyImageSection[];
  quality?: ImageQualityReport;
  contentKey: string;
  sourceKey: string | null;
  readError: string | null;
  preparation: { sourceKey: string; generatedAt: string; sections: BodyImageSection[]; quality: ImageQualityReport } | null;
  preparationReadError: string | null;
}

function editableDraftKey(draft: DraftFull): string {
  return JSON.stringify([draft.title, draft.body_md, draft.tags, draft.meta_description, draft.tistory_category]);
}

export default function EditPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [draft, setDraft] = useState<DraftFull | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [savedContent, setSavedContent] = useState<string | null>(null);
  const [recheckingEvidence, setRecheckingEvidence] = useState(false);
  const [evidenceMessage, setEvidenceMessage] = useState<string | null>(null);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [recoveryMessage, setRecoveryMessage] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [completing, setCompleting] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);
  const [zoomUrl, setZoomUrl] = useState<string | null>(null);
  const [images, setImages] = useState<BodyImageSection[] | null>(null);
  const [imageQuality, setImageQuality] = useState<ImageQualityReport | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [imageGenerationError, setImageGenerationError] = useState<string | null>(null);
  const [imageBinding, setImageBinding] = useState<{ contentKey: string | null; sourceKey: string | null }>({ contentKey: null, sourceKey: null });
  const [imgGenerating, setImgGenerating] = useState(true);
  const [imageObservationLost, setImageObservationLost] = useState(false);
  const [imageProgress, setImageProgress] = useState<BodyImageSection[]>([]);
  const [preparation, setPreparation] = useState<ImageResponse["preparation"]>(null);
  const [preparationError, setPreparationError] = useState<string | null>(null);
  const imageObserver = useRef<AbortController | null>(null);
  const imageObservation = useRef({ inFlight: false, uncertain: false, needsObservation: false });
  const [imgRegen, setImgRegen] = useState<Set<number>>(new Set());
  const deferredBody = useDeferredValue(draft?.body_md ?? "");
  const titleCandidates = parseTitleCandidates(draft?.title_candidates);
  const generationChoices = parseGenerationChoices(draft?.generation_choices);
  const currentImageKey = draft ? recoveryImageSourceKey(draft.title, draft.body_md) : null;
  const hideImages = !currentImageKey || imageBinding.contentKey !== currentImageKey ||
    (imageBinding.sourceKey !== null && imageBinding.sourceKey !== currentImageKey) ||
    imageError !== null || imgGenerating || imgRegen.size > 0 || recovering;
  const visibleImages = images?.map((image) => {
    const ownUrl = image.imageUrl?.startsWith(`/api/drafts/${draft?.id}/thumbnails/images/`) &&
      /^[-a-zA-Z0-9._]+\.(png|jpg)$/.test(image.imageUrl.split("/").at(-1) ?? "");
    return hideImages || !ownUrl ? { ...image, imageUrl: null, scenePlan: undefined } : image;
  }) ?? null;

  useEffect(() => {
    let active = true;
    fetch(`/api/drafts/${id}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(`초안 조회 실패: HTTP ${r.status}`);
        return r.json();
      })
      .then((d: DraftFull) => { if (active) { setDraft(d); setSavedContent(editableDraftKey(d)); } })
      .catch((err) => { if (active) setLoadError(err instanceof Error ? err.message : String(err)); });
    // 이미지와 그 목록이 대응하는 저장 원고를 함께 조회한다.
    fetch(`/api/drafts/${id}/body-images`, { method: "GET" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`이미지 조회 실패: HTTP ${r.status}`);
        return r.json();
      })
      .then((data: ImageResponse) => {
        if (!active) return;
        if (Array.isArray(data.sections)) setImages(data.sections);
        if (data.quality) setImageQuality(data.quality);
        setImageBinding({ contentKey: data.contentKey ?? null, sourceKey: data.sourceKey ?? null });
        setImageError(data.readError ?? null);
        setPreparation(data.preparation ?? null);
        setPreparationError(data.preparationReadError ?? null);
      })
      .catch((err) => { if (active) setImageError(err instanceof Error ? err.message : String(err)); });
    return () => { active = false; };
  }, [id]);

  const observeImages = useEffectEvent(() => { void generateImages(true); });
  useEffect(() => {
    const controller = new AbortController();
    imageObserver.current = controller;
    imageObservation.current = { inFlight: false, uncertain: false, needsObservation: false };
    const observe = () => observeImages();
    const initial = window.setTimeout(observe, 0);
    const timer = window.setInterval(() => { if (imageObservation.current.needsObservation) observe(); }, 15_000);
    window.addEventListener("focus", observe);
    return () => {
      controller.abort();
      window.clearTimeout(initial);
      window.clearInterval(timer);
      window.removeEventListener("focus", observe);
    };
  }, [id]);

  // 대표 + 본문 조각 이미지 전체 생성 (SSE)
  async function generateImages(observeOnly = false) {
    const observer = imageObserver.current;
    const observation = imageObservation.current;
    if (!observer || observer.signal.aborted || observation.inFlight ||
      (!observeOnly && (recovering || completing || draft?.recoverySummary?.active || imgGenerating || imgRegen.size > 0))) return;
    observation.inFlight = true;
    setImgGenerating(true);
    if (!observeOnly) { setImageGenerationError(null); setImageProgress([]); }
    let terminalSeen = false;
    let noJob = false;
    try {
      const res = await fetch(`/api/drafts/${id}/thumbnails`, {
        method: observeOnly ? "GET" : "POST", headers: { Accept: "text/event-stream" },
        cache: "no-store", signal: observer.signal,
      });
      if (observeOnly && res.status === 204) {
        // 현재 작업 부재는 잠금 해제 근거지만, 유실된 이전 결과를 성공으로 바꾸지는 않는다.
        noJob = true;
        return;
      }
      if (!res.ok) {
        terminalSeen = !observeOnly && res.status >= 400 && res.status < 500 && res.status !== 409;
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `이미지 생성 실패: HTTP ${res.status}`);
      }
      await consumeSseResponse(res, ({ type, data }) => {
        if (observer.signal.aborted) return false;
        if (type === "init") {
          const progress = data as { slots: { sectionIndex: number; heading?: string }[]; images?: BodyImageSection[] };
          setImageProgress(progress.slots.map((slot) => ({ sectionIndex: slot.sectionIndex,
            heading: slot.heading ?? "이미지", status: "pending", imageUrl: null,
            ...progress.images?.find((image) => image.sectionIndex === slot.sectionIndex) })));
        } else if (type === "image") {
          const image = data as BodyImageSection;
          setImageProgress((prev) => {
            const list = prev ? [...prev] : [];
            const index = list.findIndex((section) => section.sectionIndex === image.sectionIndex);
            if (index >= 0) list[index] = { ...list[index], ...image };
            else list.push(image);
            return list.sort((a, b) => a.sectionIndex - b.sectionIndex);
          });
        } else if (type === "partial") {
          setImageGenerationError((data as { message?: string }).message ?? "일부 본문 이미지 생성에 실패했습니다.");
        } else if (type === "error") {
          terminalSeen = true;
          throw new Error((data as { message?: string }).message ?? "이미지 생성에 실패했습니다.");
        } else if (type === "done" || type === "cancelled") {
          terminalSeen = true;
          const result = data as { outcome?: string; message?: string };
          if (type === "cancelled" || result.outcome === "partial" || result.outcome === "error") {
            setImageGenerationError(result.message ?? (type === "cancelled" ? "이미지 작업이 취소되었습니다." : "일부 이미지 준비에 실패했습니다."));
          }
          return false;
        }
      });
      if (!terminalSeen) throw new Error("이미지 종료 응답을 받지 못했습니다.");
    } catch (err) {
      if (!observer.signal.aborted && terminalSeen) setImageGenerationError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!observer.signal.aborted) {
        observation.uncertain = terminalSeen ? false : noJob ? observation.uncertain : true;
        observation.needsObservation = !terminalSeen && !noJob;
        setImageObservationLost(observation.uncertain);
        // 목록과 원고 대응을 모두 받은 뒤 갱신 상태를 해제한다.
        try {
          const response = await fetch(`/api/drafts/${id}/body-images`, { cache: "no-store", signal: observer.signal });
          if (!response.ok) throw new Error(`이미지 상태 동기화 실패: HTTP ${response.status}`);
          const data = await response.json() as ImageResponse;
          if (observer.signal.aborted) return;
          if (Array.isArray(data.sections)) setImages(data.sections);
          if (data.quality) setImageQuality(data.quality);
          setImageBinding({ contentKey: data.contentKey ?? null, sourceKey: data.sourceKey ?? null });
          setImageError(data.readError ?? null);
          setPreparation(data.preparation ?? null);
          setPreparationError(data.preparationReadError ?? null);
        } catch (err) {
          if (!observer.signal.aborted) setImageError(err instanceof Error ? err.message : String(err));
        } finally {
          if (terminalSeen && !observer.signal.aborted) setImgGenerating(false);
          // 종료 결과가 없어도 현재 작업 부재와 목록 재조회를 확인하면 편집을 다시 허용한다.
          else if (noJob && !observer.signal.aborted) setImgGenerating(false);
        }
      }
      observation.inFlight = false;
    }
  }

  async function regenerateImage(sectionIndex: number) {
    if (recovering || completing || imgGenerating || draft?.recoverySummary?.active) return;
    setImgRegen((prev) => new Set(prev).add(sectionIndex));
    setImageError(null);
    setImageGenerationError(null);
    try {
      const res = await fetch(
        `/api/drafts/${id}/body-images/regenerate?section=${sectionIndex}`,
        { method: "POST" }
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `이미지 재생성 실패: HTTP ${res.status}`);
      }
      const updated = (await res.json()) as BodyImageSection;
      setImages((prev) =>
        (prev ?? []).map((s) =>
          s.sectionIndex === sectionIndex ? { ...s, ...updated } : s
        )
      );
    } catch (err) {
      setImageGenerationError(err instanceof Error ? err.message : String(err));
    } finally {
      // 실패해도 기존 정상 사진을 다시 확인한다. 생성 실패와 원고·이미지 조회 실패를 분리한다.
      try {
        const imageResponse = await fetch(`/api/drafts/${id}/body-images`, { cache: "no-store" });
        if (!imageResponse.ok) throw new Error("재생성 후 이미지와 원고의 대응을 확인하지 못했습니다.");
        const imageData = await imageResponse.json() as ImageResponse;
        setImages(imageData.sections);
        setImageQuality(imageData.quality ?? null);
        setImageBinding({ contentKey: imageData.contentKey ?? null, sourceKey: imageData.sourceKey ?? null });
        setImageError(imageData.readError ?? null);
        setPreparation(imageData.preparation ?? null);
        setPreparationError(imageData.preparationReadError ?? null);
      } catch (err) {
        setImageError(err instanceof Error ? err.message : String(err));
      } finally {
        setImgRegen((prev) => {
          const next = new Set(prev);
          next.delete(sectionIndex);
          return next;
        });
      }
    }
  }

  async function save(silent = false): Promise<boolean> {
    if (!draft || recovering || imgGenerating || imgRegen.size > 0 || draft.recoverySummary?.active || (!silent && completing)) return false;
    if (!silent) setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch(`/api/drafts/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: draft.revision,
          title: draft.title,
          body_md: draft.body_md,
          tags: draft.tags,
          meta_description: draft.meta_description,
          tistory_category: draft.tistory_category,
        }),
      });
      if (!res.ok) {
        const failure = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(failure.error ?? `저장 실패: HTTP ${res.status}`);
      }
      const data = (await res.json().catch(() => ({}))) as Partial<DraftFull>;
      if (data.title_candidates || "narrative_metadata" in data) {
        setDraft((prev) => prev ? {
          ...prev,
          revision: data.revision ?? prev.revision,
          title_candidates: data.title_candidates ?? prev.title_candidates,
          narrative_metadata: data.narrative_metadata === undefined ? prev.narrative_metadata : data.narrative_metadata,
          generation_choices: data.generation_choices === undefined ? prev.generation_choices : data.generation_choices,
          evidenceIssues: data.evidenceIssues ?? prev.evidenceIssues,
          topic_status: data.topic_status ?? prev.topic_status,
        } : prev);
      }
      setSavedContent(editableDraftKey(draft));
      const imageRes = await fetch(`/api/drafts/${id}/body-images`, { method: "GET" });
      if (imageRes.ok) {
        const imageData = (await imageRes.json()) as ImageResponse;
        if (Array.isArray(imageData.sections)) setImages(imageData.sections);
        if (imageData.quality) setImageQuality(imageData.quality);
        setImageBinding({ contentKey: imageData.contentKey ?? null, sourceKey: imageData.sourceKey ?? null });
        setImageError(imageData.readError ?? null);
        setPreparation(imageData.preparation ?? null);
        setPreparationError(imageData.preparationReadError ?? null);
      } else {
        setImageError(`이미지 목록을 다시 확인하지 못했습니다: HTTP ${imageRes.status}`);
      }
      setSavedAt(new Date());
      return true;
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      if (!silent) setSaving(false);
    }
  }

  async function recheckEvidence(retryGeneration = false) {
    if (!draft || recheckingEvidence || recovering || completing || imgGenerating || imgRegen.size > 0 || draft.recoverySummary?.active || editableDraftKey(draft) !== savedContent) return;
    const captured = draft;
    const content = editableDraftKey(captured);
    setRecheckingEvidence(true);
    setEvidenceMessage(null);
    setEvidenceError(null);
    try {
      const response = await fetch(`/api/drafts/${id}/evidence`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: captured.revision, ...(retryGeneration ? { retryGeneration: true } : {}) }),
      });
      const result = await response.json() as { error?: string; queuedForGeneration?: boolean; sourceRevalidated?: boolean; message?: string };
      if (!response.ok) throw new Error(result.error ?? "원문 재확인에 실패했습니다.");
      const refreshed = await fetch(`/api/drafts/${id}`, { cache: "no-store" });
      if (!refreshed.ok) throw new Error("원문 확인 결과를 다시 불러오지 못했습니다.");
      const latest = await refreshed.json() as DraftFull;
      // 조회를 기다리는 동안 쓴 내용은 보존하고 서버의 근거 기록만 함께 보여준다.
      setDraft((current) => {
        if (!current || current.id !== captured.id) return current;
        if (editableDraftKey(current) !== content || current.revision !== captured.revision) {
          return { ...current, generation_choices: latest.generation_choices, evidenceIssues: latest.evidenceIssues,
            evidence_locked: latest.evidence_locked, evidence_scheduled_at: latest.evidence_scheduled_at, topic_status: latest.topic_status };
        }
        return latest;
      });
      setSavedContent(editableDraftKey(latest));
      setEvidenceMessage(result.message ?? (result.sourceRevalidated
        ? "원문을 재확인했습니다. 자동 복구를 실행하면 같은 초안에서 남은 횟수와 설정 안의 작성·이미지 단계를 이어갑니다. 사용한 복구 횟수는 유지됩니다."
        : result.queuedForGeneration
        ? "원문을 확보했습니다. 홈에서 생성하거나 다음 자동실행을 기다려주세요."
        : "원문 조회 결과를 저장했습니다. 본문과 이미지는 변경하지 않았으며, 핵심 문장 연결과 확인 필요 항목을 검토해주세요."));
    } catch (error) {
      setEvidenceError(error instanceof Error ? error.message : "원문 재확인에 실패했습니다.");
    } finally { setRecheckingEvidence(false); }
  }

  async function runRecovery() {
    if (!draft || recovering || saving || completing || recheckingEvidence || imgGenerating || imgRegen.size > 0 || draft.recoverySummary?.active ||
        editableDraftKey(draft) !== savedContent || draft.evidence_locked ||
        !["review", "review_done", "scheduled"].includes(draft.topic_status)) return;
    const captured = draft;
    const content = editableDraftKey(captured);
    setRecovering(true);
    setRecoveryMessage(null);
    setRecoveryError(null);
    try {
      const response = await fetch(`/api/drafts/${id}/recovery`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: captured.revision }),
      });
      const result = await response.json() as Partial<RecoveryResult> & { ready?: boolean; error?: string };
      const refreshed = await fetch(`/api/drafts/${id}`, { cache: "no-store" });
      if (!refreshed.ok) throw new Error("복구 결과를 다시 불러오지 못했습니다. 입력 내용을 유지합니다.");
      const latest = await refreshed.json() as DraftFull;
      // 복구는 본문도 바꾼다. 대기 중 편집한 원고에는 새 리비전을 주지 않아 후속 저장의 덮어쓰기도 막는다.
      setDraft((current) => {
        if (!current || current.id !== captured.id) return current;
        if (editableDraftKey(current) !== content || current.revision !== captured.revision) {
          return { ...current, recoverySummary: latest.recoverySummary,
            evidence_locked: latest.evidence_locked, topic_status: latest.topic_status };
        }
        return latest;
      });
      setSavedContent(editableDraftKey(latest));
      try {
        const imageResponse = await fetch(`/api/drafts/${id}/body-images`, { cache: "no-store" });
        if (!imageResponse.ok) throw new Error("복구 후 이미지를 다시 불러오지 못했습니다.");
        const imageData = await imageResponse.json() as ImageResponse;
        setImages(imageData.sections);
        setImageQuality(imageData.quality ?? null);
        setImageBinding({ contentKey: imageData.contentKey ?? null, sourceKey: imageData.sourceKey ?? null });
        setImageError(imageData.readError ?? null);
        setPreparation(imageData.preparation ?? null);
        setPreparationError(imageData.preparationReadError ?? null);
      } catch (error) { setImageError(error instanceof Error ? error.message : "복구 후 이미지 조회에 실패했습니다."); }
      if (!response.ok) throw new Error(result.error ?? result.reasons?.join(" / ") ?? "자동 복구를 진행할 수 없습니다.");
      setRecoveryMessage(`${result.ready
        ? "발행 준비 검사를 통과했습니다. 발행한 것은 아닙니다."
        : result.reasons?.join(" / ") || "복구가 보류되었습니다. 이력을 확인해주세요."} 실행 중 편집한 입력은 유지됩니다. 서버 원고가 바뀌었다면 별도 탭에서 최신 원고와 비교해주세요.`);
    } catch (error) {
      setRecoveryError(error instanceof Error ? error.message : "자동 복구에 실패했습니다.");
    } finally { setRecovering(false); }
  }

  async function markReviewDone() {
    if (!draft) return;
    if (reviewBlocked) return;

    // 대표 이미지 미생성 가드: 발행 시 첫 문단 뒤에 배치한다.
    const rep = (images ?? []).find((s) => s.sectionIndex === -1);
    if (!rep || rep.status !== "done" || !rep.imageUrl) {
      setCompleteError("대표 이미지를 먼저 생성해주세요. (이미지 생성 버튼)");
      return;
    }

    const missingBodyImages = (images ?? []).filter(
      (s) => s.sectionIndex >= 0 && (s.status !== "done" || !s.imageUrl)
    );
    if (missingBodyImages.length > 0) {
      setCompleteError(`본문 이미지 ${missingBodyImages.length}개가 실패했거나 누락되었습니다. 먼저 이미지를 생성해주세요.`);
      return;
    }

    setCompleting(true);
    setCompleteError(null);
    try {
      const saved = await save(true);
      if (!saved) throw new Error("저장 실패로 검토 완료를 중단했습니다.");
      const res = await fetch(`/api/topics/${draft.topic_id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "review_done" }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string; reasons?: string[] };
        throw new Error(data.reasons?.join(" ") ?? data.error ?? `상태 전환 실패: HTTP ${res.status}`);
      }
      window.location.href = "/";
    } catch (err) {
      setCompleteError(err instanceof Error ? err.message : String(err));
      setCompleting(false);
    }
  }


  if (loadError) {
    return (
      <div className="min-h-screen bg-canvas p-8">
        <p className="text-sm font-semibold text-fail-fg" role="alert">
          {loadError}
        </p>
        <Link href="/" className={buttonClass("outline", "md", "mt-4")}>
          <ArrowLeft className="h-4 w-4" aria-hidden="true" /> 대시보드로
        </Link>
      </div>
    );
  }

  if (!draft) {
    // 조회 중은 스스로 끝나는 상태라 `status`. `alert`로 두면 로딩마다 스크린리더를 끊는다.
    return (
      <div className="min-h-screen bg-canvas p-8 text-sm text-ink-mid" role="status" aria-live="polite">
        불러오는 중...
      </div>
    );
  }

  const editingLocked = Boolean(draft.evidence_locked) || draft.topic_status === "scheduled" || draft.topic_status === "published";
  // 이미지 관찰 유실도 종료는 아니다. 승인 응답과 이미지 작업 종료 확인까지 원고를 유지한다.
  const contentLocked = editingLocked || completing || imgGenerating || imgRegen.size > 0 || draft.recoverySummary?.active === true;
  const reviewBlocked = contentLocked || recovering || saving || recheckingEvidence || imgGenerating || imgRegen.size > 0;

  // 세 오류를 **모두** 보여준다. 복제 원본은 `completeError ?? saveError ?? imageError`로
  // 하나만 띄웠는데 실제로 함께 발생한다 — 이미지가 실패한 상태에서 검토 완료를 누르면
  // 검토 완료 오류가 이미지 오류를 덮어 원인이 사라진다.
  const errors: { key: string; label: string; message: string }[] = [];
  if (completeError) errors.push({ key: "complete", label: "검토 완료", message: completeError });
  if (saveError) errors.push({ key: "save", label: "저장", message: saveError });
  if (imageError) errors.push({ key: "image", label: "이미지", message: imageError });
  if (imageGenerationError) errors.push({ key: "image-generation", label: "이미지 생성", message: imageGenerationError });

  return (
    // **`min-h-screen`과 sticky 헤더를 유지한다** — 이 경로는 앱 셸을 씌우지 않는다
    // (`app-shell.tsx`의 `BARE_PREFIXES = ["/edit"]`). 사이드바도 상태 바도 없으므로
    // 화면 높이와 헤더 고정을 이 페이지가 직접 책임진다. 대시보드에서 `min-h-screen`과
    // `sticky`를 걷어낸 것과 정반대 판단이고, 그 근거가 셸 유무다.
    <div className="flex min-h-screen flex-col bg-canvas pb-24 text-ink sm:pb-0">
      <header className="sticky top-0 z-30 border-b border-line bg-surface/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1600px] items-center justify-between gap-3 px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            {/* `<Link>`를 버튼 모양으로만 만든다 — 실제 링크로 남겨야 Cmd+클릭·새 탭이
                동작한다(button.tsx `buttonClass` 주석). */}
            <Link href="/" className={buttonClass("ghost", "sm")}>
              <ArrowLeft className="h-4 w-4" aria-hidden="true" /> 뒤로
            </Link>
            {/* 장식용 구분선. `line`(#CBD5E1)은 캔버스에서 1.25:1로 사라지므로 `line-strong`. */}
            <span className="h-6 w-px shrink-0 bg-line-strong" aria-hidden="true" />
            <div className="min-w-0">
              <div className="truncate text-sm font-bold text-ink">{draft.topic_category}</div>
              <div className="hidden truncate text-[11px] text-ink-mid sm:block">
                초안 <span className="tabular font-mono">{draft.id}</span> ·{" "}
                {draft.keyword ?? "키워드 없음"}
              </div>
            </div>
          </div>
          <div className="hidden shrink-0 items-center gap-2 sm:flex">
            {savedAt && (
              <span className="tabular font-mono text-[11px] text-ink-mid" role="status" aria-live="polite">
                저장됨 {savedAt.toLocaleTimeString()}
              </span>
            )}
            <Button variant="outline" size="md" onClick={() => save()} disabled={contentLocked || saving || recovering}>
              <Save className="h-3.5 w-3.5" aria-hidden="true" /> {saving ? "저장 중..." : "저장"}
            </Button>
            {/* 이 화면의 마지막 단계라 `default`(accent 채움). 저장은 그 앞 단계이므로
                `outline`으로 무게를 낮춘다 — 둘 다 칠하면 위계가 사라진다. */}
            <Button
              size="md"
              onClick={markReviewDone}
              disabled={reviewBlocked}
              title="검토 완료로 표시 — 대시보드 '예약 등록' 버튼이 이 글을 네이버에 자동 예약등록합니다."
            >
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              {completing ? "처리 중..." : "검토 완료"}
            </Button>
          </div>
        </div>
        {errors.length > 0 && (
          <div className="mx-auto max-w-[1600px] px-4 pb-3">
            <div
              className="space-y-0.5 rounded-md border border-fail/40 bg-fail/10 px-3 py-2 text-xs leading-relaxed text-fail-fg"
              role="alert"
            >
              {errors.map((e) => (
                <div key={e.key}>
                  <span className="font-bold">{e.label}</span> — {e.message}
                </div>
              ))}
            </div>
          </div>
        )}
      </header>

      {editingLocked && <p role="status" className="mx-auto w-full max-w-[1600px] px-4 pt-4 text-sm text-info-fg">
        예약·발행 기록이 있는 원고는 직접 편집하거나 이미지를 다시 만들지 않습니다. 이 미리보기는 현재 배치 기준이며 실제 네이버에 올린 당시의 사진 수·서식과 다를 수 있습니다. 미등록 예약은 되돌린 뒤 편집하거나 지원되는 자동 복구를 이용해주세요.
      </p>}
      {completing && <p role="status" className="mx-auto w-full max-w-[1600px] px-4 pt-4 text-sm text-info-fg">
        검토 완료 처리 중에는 원고와 이미지를 변경할 수 없습니다. 실패하면 입력 내용을 유지한 채 다시 편집할 수 있습니다.
      </p>}

      <div className="border-b border-line">
        <div className="mx-auto grid max-w-[1600px] gap-4 px-4 py-4 xl:grid-cols-[minmax(0,1fr)_460px]">
          <div className="space-y-4">
            <fieldset disabled={contentLocked} className="min-w-0"><SeoPanel draft={draft} onChange={(patch) => setDraft({ ...draft, ...patch })} /></fieldset>
            <ImagePanel
              sections={visibleImages}
              quality={hideImages ? null : imageQuality}
              generating={imgGenerating}
              disabled={contentLocked || recovering || editableDraftKey(draft) !== savedContent}
              regenerating={imgRegen}
              onGenerate={() => generateImages()}
              onRegenerate={regenerateImage}
              onZoom={(url) => setZoomUrl(url)}
            />
            {imageObservationLost && <div role="alert" className="text-xs text-warn-fg">
              이전 이미지 작업의 결과를 알 수 없습니다. 연결 유실이나 기록 만료는 성공 또는 취소 확인이 아닙니다.
              {imgGenerating ? " 현재 작업의 종료 또는 부재를 확인할 때까지 변경을 잠급니다." : " 현재 실행 중인 작업은 없습니다. 편집할 수 있지만 이전 작업의 결과는 미확인입니다."}
              <Button variant="outline" size="sm" onClick={() => generateImages(true)}>이미지 작업 다시 확인</Button>
            </div>}
            {imgGenerating && imageProgress.length > 0 && <p role="status" className="text-xs text-info-fg">
              관찰한 이미지: 완료 {imageProgress.filter((image) => image.status === "done" && image.imageUrl).length} / {imageProgress.length}개 · 실패 {imageProgress.filter((image) => image.status === "failed").length}개. 종료 확인 전에는 설치 완료가 아닙니다.
            </p>}
            {preparationError && <p role="alert" className="text-xs text-warn-fg">{preparationError}</p>}
            {preparation?.sourceKey === currentImageKey && <section aria-label="준비 중인 이미지 후보" className={PANEL}>
              <h2 className="text-sm font-bold">준비 중인 이미지 후보 · 아직 미설치</h2>
              <p className="mt-2 text-xs text-ink-mid">같은 원고의 준비 기록입니다. 모두 준비되어 설치되기 전에는 발행 미리보기나 검토 완료에 사용하지 않습니다.</p>
              <ul className="mt-2 grid gap-2 sm:grid-cols-2">
                {preparation.sections.map((image) => <li key={image.sectionIndex} className="text-xs text-ink-mid">
                  {image.heading} · {image.status === "done" ? "후보 준비됨" : image.status === "failed" ? "준비 실패" : "준비 대기"}
                  {image.error && <p className="text-warn-fg">{image.error}</p>}
                  {image.status === "done" && image.imageUrl?.startsWith(`/api/drafts/${draft.id}/thumbnails/images/`) &&
                    /^[-a-zA-Z0-9._]+\.(png|jpg)$/.test(image.imageUrl.split("/").at(-1) ?? "") &&
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={image.imageUrl} alt={`${image.heading} 미설치 후보`} className="mt-1 h-auto w-full rounded-lg" />}
                </li>)}
              </ul>
            </section>}
            {hideImages && images?.some((image) => image.status === "done") && (
              <p role="status" className="text-xs text-warn-fg">원고와 이미지의 대응을 확인 중이거나 일치하지 않아 사진과 확대 보기를 표시하지 않습니다.</p>
            )}
          </div>
          {/* 제목 후보를 맨 위에 둔다 — 오른쪽 열에서 유일하게 **누를 수 있는** 패널이고,
              나머지 셋은 읽기 전용 기록이다. (전에는 이 자리가 품질 체크 패널이었다.) */}
          <div className="space-y-4">
            <fieldset disabled={contentLocked} className="min-w-0"><TitleCandidatePanel
              candidates={titleCandidates}
              onUseTitle={(title) => setDraft({ ...draft, title })}
            /></fieldset>
            <NarrativePlanPanel metadata={draft.narrative_metadata} />
            <StructurePlanPanel plan={draft.narrative_metadata?.structure.sectionPlan} />
            <GenerationChoicesPanel choices={generationChoices} draft={draft} />
            <EvidencePanel draft={draft} dirty={editableDraftKey(draft) !== savedContent}
              busy={recheckingEvidence} disabled={recovering || saving || completing || imgGenerating || imgRegen.size > 0 || draft.recoverySummary?.active === true}
              onRecheck={() => recheckEvidence()} onRetryGeneration={() => recheckEvidence(true)} message={evidenceMessage} error={evidenceError} />
            <RecoveryPanel summary={draft.recoverySummary} dirty={editableDraftKey(draft) !== savedContent}
              busy={recovering} disabled={saving || completing || recheckingEvidence || imgGenerating || imgRegen.size > 0}
              locked={Boolean(draft.evidence_locked) || !["review", "review_done", "scheduled"].includes(draft.topic_status)}
              onRecover={runRecovery} message={recoveryMessage} error={recoveryError} />
            <ContentRepairPanel raw={draft.generation_choices} />
          </div>
          <ImageLightbox url={hideImages ? null : zoomUrl} onClose={() => setZoomUrl(null)} />
        </div>
      </div>

      <main className="mx-auto grid w-full max-w-[1600px] flex-1 grid-cols-1 gap-4 px-4 py-4 lg:grid-cols-2">
        <section className="min-h-[55vh] overflow-y-auto rounded-2xl border border-line bg-surface p-5 shadow-sm lg:max-h-[calc(100vh-420px)]">
          <div className="mb-4 flex items-center justify-between gap-3 border-b border-line pb-3">
            <h2 className="text-sm font-bold text-ink">발행 미리보기</h2>
            <span className="text-[11px] text-ink-mid">저장 전 편집 내용 반영</span>
          </div>
          <BodyPreview draftId={draft.id} title={draft.title} bodyMd={deferredBody} images={images}
            contentKey={imageBinding.contentKey} sourceKey={imageBinding.sourceKey} imageError={imageError}
            updating={deferredBody !== draft.body_md || imgGenerating || imgRegen.size > 0 || recovering} />
        </section>

        <section className="flex min-h-[55vh] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-sm lg:max-h-[calc(100vh-420px)]">
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-3">
            <h2 className="text-sm font-bold text-ink">{editingLocked ? "원고 확인(편집 잠김)" : "마크다운 편집"}</h2>
            <span className="text-[11px] text-ink-mid">저장 시 근거·이미지 대응 재확인</span>
          </div>
          {/* `outline-none focus-visible:ring-*`을 뺐다 — globals.css의 전역
              `:focus-visible`이 아우트라인을 그린다. 링을 또 얹으면 두 겹으로 보이고,
              `outline-none`은 그 아우트라인을 지워 포커스 위치를 잃게 만든다. */}
          <textarea
            aria-label="마크다운 본문"
            value={draft.body_md}
            readOnly={contentLocked}
            onChange={(e) => setDraft({ ...draft, body_md: e.target.value })}
            className="min-h-[55vh] w-full flex-1 resize-none bg-transparent p-5 font-mono text-sm leading-relaxed text-ink lg:min-h-0"
            spellCheck={false}
          />
        </section>
      </main>
      <MobileActionBar
        saving={saving}
        completing={completing}
        disabled={contentLocked || recovering}
        completeDisabled={reviewBlocked}
        savedAt={savedAt}
        onSave={() => save()}
        onComplete={markReviewDone}
      />
    </div>
  );
}

// 패널 공통 면. 공용 `Card`를 쓰지 않는 이유는 시맨틱이다 — 이 패널들은 각각 독립적으로
// 읽히는 영역이라 `<section>`/`<aside>`로 남겨야 하고, `Card`는 `<div>`를 그린다.
const PANEL = "rounded-2xl border border-line bg-surface p-4 shadow-sm";
// 입력창 테두리는 `line-strong`이다 — "여기가 입력 영역"이라는 정보를 선만으로 전달하므로
// WCAG 3:1 대상이고 `line`(surface에서 1.48:1)은 미달이다(field.tsx 주석과 같은 판단).
const INPUT = "rounded-xl border border-line-strong bg-raised text-ink placeholder:text-ink-dim focus:border-info";

function SeoPanel({ draft, onChange }: { draft: DraftFull; onChange: (patch: Partial<DraftFull>) => void }) {
  const metaLength = draft.meta_description?.length ?? 0;
  const tagCount = draft.tags ? draft.tags.split(",").map((tag) => tag.trim()).filter(Boolean).length : 0;
  // 메타 설명 권장 140~160자. 벗어나면 검색 결과에서 잘리거나 빈약해 보인다.
  const metaTone = metaLength >= 140 && metaLength <= 160 ? "ok" : metaLength > 0 ? "warn" : "neutral";
  return (
    <section className={PANEL}>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-bold text-ink">SEO와 발행 정보</h2>
          <p className="mt-1 text-xs text-ink-mid">제목, 설명, 태그를 한 번에 확인합니다.</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Badge tone={metaTone}>
            메타 <span className="tabular font-mono">{metaLength}</span>자
          </Badge>
          <Badge tone={tagCount > 0 ? "neutral" : "warn"}>
            태그 <span className="tabular font-mono">{tagCount}</span>개
          </Badge>
        </div>
      </div>
      <div className="grid gap-3">
        <label className="grid gap-1.5">
          <span className="text-xs font-semibold text-ink-mid">제목</span>
          <input
            value={draft.title}
            onChange={(e) => onChange({ title: e.target.value })}
            placeholder="제목"
            className={cn(INPUT, "px-3 py-3 text-xl font-black tracking-tight")}
          />
        </label>
        <label className="grid gap-1.5">
          <span className="text-xs font-semibold text-ink-mid">메타 설명</span>
          <textarea
            value={draft.meta_description}
            onChange={(e) => onChange({ meta_description: e.target.value })}
            placeholder="검색 결과에 보일 설명 (140~160자 권장)"
            rows={2}
            className={cn(INPUT, "resize-none px-3 py-2 text-sm leading-relaxed")}
          />
        </label>
        <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_260px]">
          <label className="grid gap-1.5">
            <span className="text-xs font-semibold text-ink-mid">태그</span>
            <input
              value={draft.tags}
              onChange={(e) => onChange({ tags: e.target.value })}
              placeholder="태그1,태그2,태그3"
              className={cn(INPUT, "px-3 py-2 text-sm")}
            />
          </label>
          <label className="grid gap-1.5">
            <span className="text-xs font-semibold text-ink-mid">카테고리</span>
            {/* 이 값이 네이버 카테고리 이름과 한 글자라도 다르면 **예외 없이 기본
                카테고리로 발행된다**(`resolveNaverCategoryNo()`가 `matched: false`를
                조용히 반환). 그래서 도움말을 화면에 남긴다 — 조용한 폴백을 사람이 눈으로
                막는 자리다. */}
            <input
              value={draft.tistory_category}
              onChange={(e) => onChange({ tistory_category: e.target.value })}
              placeholder="카테고리"
              aria-describedby="category-help"
              className={cn(INPUT, "px-3 py-2 text-sm")}
            />
          </label>
        </div>
        <p id="category-help" className="text-[11px] leading-relaxed text-ink-mid">
          카테고리 이름이 네이버 블로그에 만든 이름과 다르면 경고 없이 기본 카테고리로 발행됩니다.
        </p>
      </div>
    </section>
  );
}

function parseTitleCandidates(raw: string | null | undefined): TitleCandidate[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is TitleCandidate =>
        Boolean(item) && typeof (item as TitleCandidate).title === "string" && (item as TitleCandidate).title.length > 0
    );
  } catch {
    return [];
  }
}

function EvidencePanel({ draft, dirty, busy, disabled, onRecheck, onRetryGeneration, message, error }: {
  draft: DraftFull; dirty: boolean; busy: boolean; disabled: boolean;
  onRecheck: () => void; onRetryGeneration: () => void; message: string | null; error: string | null;
}) {
  const [confirmRetry, setConfirmRetry] = useState(false);
  let record: EvidenceRecord | null = null;
  let parseError: string | null = null;
  try { record = parseEvidenceRecord(draft.generation_choices); }
  catch (error) { parseError = error instanceof Error ? error.message : "원문 근거 기록을 읽을 수 없습니다."; }
  const issues = evidenceIssuesForDraft({ title: draft.title, bodyMd: draft.body_md, generationChoices: draft.generation_choices,
    topic: { title: draft.topic_title, keyword: draft.keyword, category: draft.topic_category,
      recommendation_context: draft.topic_recommendation_context },
    at: draft.evidence_scheduled_at ? parseKstStamp(draft.evidence_scheduled_at) : undefined });
  const locked = Boolean(draft.evidence_locked) || !["review", "review_done", "scheduled"].includes(draft.topic_status);
  const canRetry = issues.length > 0 && !locked && !dirty && !busy && !disabled && ["review", "review_done"].includes(draft.topic_status);
  return (
    <details className="rounded-xl border border-line bg-surface p-3 text-xs text-ink">
      <summary className="cursor-pointer rounded-sm font-semibold focus-visible:outline-2 focus-visible:outline-accent">
        원문 근거 · {issues.length ? `확인 필요 ${issues.length}건` : "원문 확보 · 핵심 문장 연결 기록"}
      </summary>
      <p className="mt-3 text-ink-mid">원문 확보와 문장 연결은 글 전체의 사실검증이나 현행 규정 인증이 아닙니다. 발표일·시행일·귀속기간을 따로 확인해주세요.</p>
      {draft.evidence_scheduled_at && <p className="mt-2 text-ink-mid">예정 공개 시각 기준: {draft.evidence_scheduled_at}</p>}
      {dirty && <p className="mt-2 text-warn-fg">저장하지 않은 편집 내용이 있습니다. 아래 확인 항목은 현재 편집 내용과 비교한 결과입니다.</p>}
      {(parseError || error) && <p className="mt-2 text-fail-fg" role="alert">{parseError || error}</p>}
      {issues.length > 0 && <ul className="mt-2 space-y-1 text-warn-fg">{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>}
      {record && <>
        <p className="mt-3 text-ink-mid">수집 시각: {record.collection.collectedAt}<br />재확인 기한: {record.expiresAt ?? "시점 의존 자료로 분류되지 않음"}</p>
        <p className="mt-2 font-semibold">원문 확보 {record.collection.sources.filter((s) => s.status === "retrieved").length}건 · 핵심 문장 연결 기록 {record.uses.length}건</p>
        {record.collection.sources.map((source) => (
          <details key={source.id} className="mt-3 border-t border-line-soft pt-2">
            <summary className="cursor-pointer rounded-sm font-semibold">{source.publisher} · {source.title || "원문"} · {source.status === "retrieved" ? "원문 확보" : "확인 필요"}</summary>
            <a href={source.url} target="_blank" rel="noreferrer" className="mt-2 block cursor-pointer break-all text-info-fg underline">{source.url}</a>
            <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-ink-mid">
              <dt>발표일</dt><dd>{source.publishedOn.raw ?? "미확인"}</dd>
              <dt>시행일</dt><dd>{source.effectiveOn.raw ?? "미확인"}</dd>
              <dt>귀속·적용기간</dt><dd>{source.applicablePeriod.raw ?? "미확인"}</dd>
              <dt>문서 구분</dt><dd>{source.documentStatus === "proposal" ? "제안·개정안" : source.documentStatus === "final" ? "확정 표현이 있는 자료" : "미확인"}</dd>
              <dt>원문 조회</dt><dd className="break-all">{source.retrievedAt}</dd>
            </dl>
            {source.excerpts.map((excerpt) => <div key={excerpt.id} className="mt-3">
              <p className="font-semibold">확보한 원문 구절</p>
              <blockquote className="mt-1 whitespace-pre-wrap break-words border-l-2 border-line pl-2 text-ink-mid">{excerpt.text}</blockquote>
              {record.uses.filter((item) => item.sourceId === source.id && item.excerptId === excerpt.id).map((item, index) =>
                <p key={`${item.requirementId}-${index}`} className="mt-2 break-words">연결된 핵심 문장: {item.claim}</p>)}
            </div>)}
          </details>
        ))}
        {record.collection.failures.length > 0 && <details className="mt-3">
          <summary className="cursor-pointer">조회 중 확인 필요 항목</summary>
          {record.collection.failures.map((failure, index) => <p key={index} className="mt-1 text-warn-fg">{failure.message}</p>)}
        </details>}
      </>}
      <Button type="button" variant="secondary" className="mt-3" disabled={dirty || busy || disabled || locked || Boolean(parseError)} onClick={onRecheck}>
        <RefreshCw size={13} aria-hidden="true" />{busy ? "원문 확인 중…" : "공식 원문 다시 확인"}
      </Button>
      {canRetry && <div className="mt-3">
        {!confirmRetry ? <Button type="button" variant="outline" onClick={() => setConfirmRetry(true)}>
          자료부터 확인해 재작성 대기
        </Button> : <div className="rounded-lg border border-line bg-raised p-3">
          <p className="font-semibold">자료부터 다시 확인하고 재작성 대기로 보낼까요?</p>
          <p className="mt-2 text-ink-mid">새 원고 생성이 성공할 때까지 기존 본문·근거·이미지는 유지됩니다. 홈에서 생성하거나 다음 자동실행에서 자료부터 다시 확인합니다. 지금 글을 생성하거나 발행하지는 않습니다. 미등록 예약은 먼저 되돌려야 합니다.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button type="button" onClick={() => { setConfirmRetry(false); onRetryGeneration(); }}>확인하고 재작성 대기</Button>
            <Button type="button" variant="ghost" onClick={() => setConfirmRetry(false)}>취소</Button>
          </div>
        </div>}
      </div>}
      {locked && <p className="mt-2 text-ink-mid">검토 중 또는 미등록 예약 원고만 원문을 다시 확인할 수 있습니다.</p>}
      {message && <p className="mt-2 text-ink-mid" role="status">{message}</p>}
    </details>
  );
}

function RecoveryPanel({ summary, dirty, busy, disabled, locked, onRecover, message, error }: {
  summary?: RecoverySummary; dirty: boolean; busy: boolean; disabled: boolean; locked: boolean;
  onRecover: () => void; message: string | null; error: string | null;
}) {
  const running = busy || summary?.active === true;
  const label = summary?.status === "ready" ? "이전 복구 완료 기록"
    : summary?.status === "running" ? "이전 실행 기록 · 현재 실행 아님"
    : summary ? recoveryStatusLabel(summary) : "실행 기록 없음";
  return <section className="rounded-xl border border-line bg-surface p-3 text-xs text-ink" aria-label="자동 복구">
    <h2 className="font-semibold">자동 복구 · {running ? "복구 실행 중" : label}</h2>
    <p className="mt-2 text-ink-mid">공식 원문 수집, 원고 재작성, 이미지 보완 중 필요한 단계를 실행합니다. 원문만 다시 확인하는 기능과 다르며 제목·본문·이미지가 바뀔 수 있습니다.</p>
    <p className="mt-2 text-ink-mid">이전 실행 기록은 현재 원고의 준비 완료가 아닙니다. 현재 원고·근거·이미지는 다시 검사하며, 이 버튼은 예약 등록이나 발행을 실행하지 않습니다.</p>
    {summary && <>
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {(Object.keys(RECOVERY_ACTION_LABELS) as RecoveryAction[]).map((phase) => <div key={phase} className="contents">
          <dt className="text-ink-mid">{RECOVERY_ACTION_LABELS[phase]}</dt>
          <dd>{summary.attempts.filter((attempt) => attempt.phase === phase).length}회 사용 / {summary.remaining[phase]}회 남음</dd>
        </div>)}
      </dl>
      {summary.reasons.length > 0 && <div className="mt-3 text-warn-fg">
        <p className="font-semibold">중단·보류 사유</p>
        <ul className="mt-1 space-y-1 break-words">{summary.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
      </div>}
      <details className="mt-3 border-t border-line-soft pt-2">
        <summary className="cursor-pointer rounded-sm font-semibold focus-visible:outline-2 focus-visible:outline-accent">원인·조치 이력 {summary.attempts.length}건</summary>
        {summary.attempts.map((attempt, index) => <div key={index} className="mt-2 border-t border-line-soft pt-2">
          <p>{RECOVERY_CAUSE_LABELS[attempt.cause]} · {RECOVERY_ACTION_LABELS[attempt.action]} {attempt.attempt}회차</p>
          <p className="mt-1 text-ink-mid">{attempt.startedAt} · {{ running: "실행 중", success: "완료", failed: "실패", interrupted: "중단" }[attempt.outcome]}{attempt.finishedAt && ` · 종료 ${attempt.finishedAt}`}</p>
          {attempt.reasons.length > 0 && <p className="mt-1 break-words text-warn-fg">{attempt.reasons.join(" / ")}</p>}
        </div>)}
        {/^(content-recoveries\/[a-f0-9]{64})$/.test(summary.archivePath) && <p className="mt-2 break-all text-ink-mid">원문 보관 상대 경로: {summary.archivePath}</p>}
      </details>
    </>}
    <Button type="button" variant="secondary" className="mt-3" onClick={onRecover}
      disabled={dirty || running || disabled || locked || summary?.disabled}>
      <RefreshCw size={13} aria-hidden="true" />자동 복구 실행
    </Button>
    <p className="mt-2 text-ink-mid">설정된 상한과 같은 원고의 누적 시도 횟수를 사용합니다. 다시 눌러도 횟수를 초기화하지 않습니다.</p>
    {dirty && <p className="mt-2 text-warn-fg">저장하지 않은 입력이 있습니다. 최신 서버 원고와 비교하고 저장한 뒤 실행해주세요.</p>}
    {locked && <p className="mt-2 text-ink-mid">검토 중 또는 미등록 예약 원고만 복구할 수 있습니다. 등록 중·등록 완료·확인 대기 원고는 변경하지 않습니다.</p>}
    {error && <p className="mt-2 text-fail-fg" role="alert">{error}</p>}
    {message && <p className="mt-2 text-ink-mid" role="status">{message}</p>}
  </section>;
}

function ContentRepairPanel({ raw }: { raw: string | null }) {
  let history;
  try { history = parseContentRepairHistory(raw); }
  catch { return <p className="text-xs text-fail-fg" role="alert">자동 교정 원문 이력을 읽을 수 없습니다.</p>; }
  if (!history?.records.length) return null;
  return (
    <details className="rounded-xl border border-line bg-surface p-3 text-xs text-ink">
      <summary className="cursor-pointer rounded-sm font-semibold focus-visible:outline-2 focus-visible:outline-accent">자동 문구 교정 원문 · {history.records.length}건</summary>
      <p className="mt-2 text-ink-mid">독자 안내 표현만 교정합니다. 제목·사실·수치는 자동으로 고치지 않습니다.</p>
      {history.records.map((record) => (
        <details key={record.id} className="mt-3 border-t border-line-soft pt-2">
          <summary className="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-accent">{record.at} · {record.outcome === "repaired" ? "교정됨" : "보류"}</summary>
          {record.reasons.length > 0 && <p className="mt-2 text-warn-fg">{record.reasons.join(" / ")}</p>}
          <p className="mt-2 font-semibold">원문: {record.before.title}</p>
          <pre className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-sans text-ink-mid">{record.before.body_md}</pre>
          {record.outcome === "repaired" && <>
            <p className="mt-2 font-semibold">교정 후</p>
            <pre className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-sans text-ink-mid">{record.after.body_md}</pre>
          </>}
        </details>
      ))}
    </details>
  );
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function parseGenerationChoices(raw: string | null | undefined): ContentStudioSelection | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ContentStudioSelection> | null;
    if (
      !parsed || parsed.schemaVersion !== 1 || typeof parsed.model !== "string" ||
      typeof parsed.fallback !== "boolean" || !Array.isArray(parsed.titles) || !Array.isArray(parsed.intros) ||
      !parsed.titles.every((candidate) => candidate && typeof candidate.id === "string" && typeof candidate.text === "string" && typeof candidate.archetype === "string" && typeof candidate.score === "number" && Array.isArray(candidate.reasons)) ||
      !parsed.intros.every((candidate) => candidate && typeof candidate.id === "string" && typeof candidate.assembled === "string" && typeof candidate.archetype === "string" && typeof candidate.score === "number" && Array.isArray(candidate.reasons)) ||
      // 선택 필드는 폴백이면 null이다(2026-09-09). 구버전 기록은 항상 문자열이라 둘 다 받는다.
      !isNullableString(parsed.selectedTitleId) || !isNullableString(parsed.selectedTitle) ||
      !isNullableString(parsed.selectedTitleArchetype) || !isNullableString(parsed.selectedIntroId) ||
      !isNullableString(parsed.selectedIntro) || !isNullableString(parsed.selectedIntroArchetype) ||
      (parsed.fallbackReason !== null && typeof parsed.fallbackReason !== "string")
    ) return null;
    return parsed as ContentStudioSelection;
  } catch {
    return null;
  }
}

function NarrativePlanPanel({ metadata }: { metadata: NarrativeMetadata | null }) {
  if (!metadata) return null;
  const structure = metadata.structure;
  return (
    <aside className={PANEL}>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-ink">서술 각도</h2>
          <p className="mt-1 text-xs text-ink-mid">저장된 편집 참고입니다. 도입·결말을 강제하지 않으며 독자 질문과 원문 근거가 우선합니다.</p>
        </div>
        <Badge tone="ok">
          {metadata.label} · {metadata.stance}
        </Badge>
      </div>
      <dl className="grid gap-3 text-xs sm:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
        <div className="rounded-xl bg-raised p-3">
          <dt className="mb-1 font-bold text-ink-mid">도입 방향</dt>
          <dd className="leading-relaxed text-ink">{metadata.introDirection}</dd>
        </div>
        <div className="rounded-xl bg-raised p-3">
          <dt className="mb-1 font-bold text-ink-mid">본문 각도</dt>
          <dd className="space-y-1 leading-relaxed text-ink">
            {metadata.bodyAngles.map((angle, index) => (
              <div key={angle}>
                <span className="tabular font-mono">{index + 1}.</span> {angle}
              </div>
            ))}
          </dd>
        </div>
        <div className="rounded-xl bg-raised p-3">
          <dt className="mb-1 font-bold text-ink-mid">해석 관점 참고</dt>
          <dd className="leading-relaxed text-ink">{metadata.commentDirection}</dd>
        </div>
        {/* 근거 축은 금융 글 검수에서 가장 자주 보는 항목이라 피할 표현보다 위에 둔다 —
            "이 각도가 무엇으로 뒷받침돼야 하는가"가 곧 출처 확인 목록이다. */}
        <div className="rounded-xl bg-raised p-3">
          <dt className="mb-1 font-bold text-ink-mid">확인 관점 참고</dt>
          <dd className="leading-relaxed text-ink">{metadata.sourceAxes.join(" · ")}</dd>
        </div>
        <div className="rounded-xl bg-raised p-3">
          <dt className="mb-1 font-bold text-ink-mid">피할 표현</dt>
          <dd className="leading-relaxed text-ink">{metadata.avoidPhrases.join(" / ")}</dd>
        </div>
      </dl>
      <div className="mt-3 flex flex-wrap gap-1.5">
        <Badge>{structure.label}</Badge>
        <Badge>
          참고 관점 <span className="tabular font-mono">{structure.stageCount}</span>개
        </Badge>
        {/* `목표 N자` 배지를 지웠다(2026-08-14). `targetChars`는 이제 분량 계약이 아니라
            본문 이미지 장수를 정하는 기준값이라(`topic-universe.ts` 위쪽 주석) 검수자에게
            "이만큼 써야 한다"로 읽히면 없어진 제약을 되살린다. */}
        <Badge>소제목 없음</Badge>
      </div>
    </aside>
  );
}

// 문단 수 대조를 지웠다(2026-08-14). `plannedParagraphs` 대 `actualParagraphs`를 비교해
// ±20% 밖이면 "문단 수 이탈" 배지를 띄웠는데, 계획에서 문단 수가 사라졌다
// (`section-structure.ts` 위쪽 주석). 남은 것은 **단계별로 무엇을 확정할지**이고 그건
// 세어서 판정할 대상이 아니라 읽고 확인할 목록이다. `bodyMd`를 더 받지 않는다.
function StructurePlanPanel({ plan }: { plan: SectionStructurePlan | undefined }) {
  if (!plan) return null;
  return (
    <aside className={PANEL}>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-ink">전개 단계 계획</h2>
          <p className="mt-1 text-xs text-ink-mid">
            저장된 관점 후보입니다. 순서·전체 사용·인용 횟수를 강제하지 않으며 필요한 설명만 선택합니다.
          </p>
        </div>
        <Badge className="shrink-0 font-mono">{plan.archetypeId}</Badge>
      </div>
      <ol className="space-y-2">
        {plan.sections.map((section) => (
          <li key={`${section.index}:${section.stage}`} className="rounded-xl border border-line bg-raised p-3 text-xs">
            <div className="flex items-start gap-2">
              <span className="tabular flex size-5 shrink-0 items-center justify-center rounded-full bg-raised font-mono text-[10px] font-black text-ink">
                {section.index + 1}
              </span>
              <div className="min-w-0 flex-1">
                <div className="font-bold text-ink">{section.stage}</div>
                <p className="mt-1 leading-relaxed text-ink-mid">{section.focus}</p>
              </div>
            </div>
          </li>
        ))}
      </ol>
    </aside>
  );
}

function GenerationChoicesPanel({ choices, draft }: { choices: ContentStudioSelection | null; draft: DraftFull }) {
  if (!choices) return null;
  const selectedTitle = choices.titles.find((candidate) => candidate.id === choices.selectedTitleId);
  const selectedIntro = choices.intros.find((candidate) => candidate.id === choices.selectedIntroId);
  const currentIntro = extractBodyIntro(draft.body_md);
  // 새 기록은 전체 제목·본문에 묶는다. 구버전 선정 기록은 당시 제목·도입 비교로만 표시한다.
  const editedAfterGeneration = choices.appliedContentHash
    ? choices.appliedContentHash !== evidenceContentHash(draft.title, draft.body_md)
    : (choices.selectedTitle != null && draft.title !== choices.selectedTitle) ||
      (choices.selectedIntro != null && currentIntro?.trim() !== choices.selectedIntro.trim());

  return (
    <aside className={PANEL}>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-ink">제목 선택 기록</h2>
          <p className="mt-1 text-xs text-ink-mid">완성 본문의 문장과 연결한 제목 후보입니다. 새 글의 도입·본문은 교체하지 않습니다.</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Badge className="font-mono">{choices.model}</Badge>
          {choices.fallback && <Badge tone="warn">작가 원문 사용</Badge>}
          {editedAfterGeneration && <Badge tone="info">생성 후 편집됨</Badge>}
        </div>
      </div>
      {/* 폴백은 **무슨 뜻인지**까지 적는다. 예전에는 폴백이면 조립 템플릿이 제목과 도입을
          대신했고 여기서 "직접 고쳐라"고 안내했다. 지금은 템플릿이 없다(2026-09-09) — 폴백이면
          작가가 쓴 제목·도입이 그대로 초안이고, 후보 기록은 진단용으로만 남는다. */}
      {choices.fallback && (
        <p role="alert" className="mb-3 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[11px] leading-relaxed text-warn-fg">
          <span className="font-bold">후보 중 채택된 것이 없습니다.</span> 제목과 도입은 작가가 쓴
          원문 그대로입니다. 아래 후보 기록은 왜 전부 탈락했는지 보는 진단용입니다.
          {choices.fallbackReason && <span className="mt-1 block font-mono opacity-80">{choices.fallbackReason}</span>}
        </p>
      )}
      {choices.selectedTitle != null && (
        <div className="grid gap-3 text-xs">
          {/* 실제로 쓰인 후보는 accent 면으로 구분한다 — 아래 전체 후보 목록과 같은 색이면
              "어느 것이 채택됐나"를 다시 세어봐야 한다. */}
          <div className="rounded-xl border border-accent/40 bg-accent/10 p-3">
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="font-bold text-ink">{editedAfterGeneration ? "이전 선택 제목" : "선택 제목"}</span>
            </div>
            <p className="leading-relaxed font-semibold text-ink">{choices.selectedTitle}</p>
            {selectedTitle?.support && (
              <p className="mt-1.5 text-[11px] leading-relaxed text-ink-mid">뒷받침 문장: {selectedTitle.support}</p>
            )}
          </div>
          {choices.selectedIntro != null && (
          <div className="rounded-xl border border-accent/40 bg-accent/10 p-3">
            <div className="mb-1 font-bold text-ink">이전 방식의 선택 도입 · {choices.selectedIntroArchetype}</div>
            <p className="line-clamp-4 leading-relaxed whitespace-pre-line text-ink-mid">
              {selectedIntro?.assembled ?? choices.selectedIntro}
            </p>
          </div>
          )}
        </div>
      )}
      <div className="mt-3 space-y-2">
        <details className="rounded-xl border border-line bg-raised">
          <summary className="cursor-pointer px-3 py-2 text-xs font-bold text-ink">
            전체 제목 후보 <span className="tabular font-mono">{choices.titles.length}</span>개
          </summary>
          <div className="space-y-1.5 border-t border-line p-2">
            {choices.titles.map((candidate) => {
              const selected = candidate.id === choices.selectedTitleId;
              return (
                <div
                  key={candidate.id}
                  className={cn(
                    "rounded-lg border px-2.5 py-2 text-[11px]",
                    selected ? "border-accent/50 bg-accent/10 text-ink" : "border-line bg-surface text-ink-mid"
                  )}
                >
                  <div className="flex justify-between gap-2">
                    <span className="font-semibold">{candidate.text}</span>
                    <span className="shrink-0 font-bold">{!choices.appliedContentHash ? "이전 기록" : candidate.rejected ? "미채택" : "본문 연결"}</span>
                  </div>
                  <div className="mt-1 text-ink-mid">
                    {selected ? "선택됨" : "후보 기록"}
                    {candidate.support && <p className="mt-1">뒷받침 문장: {candidate.support}</p>}
                    {candidate.rejectionReasons.length > 0 && <p className="mt-1 text-warn-fg">{candidate.rejectionReasons.join(" / ")}</p>}
                  </div>
                </div>
              );
            })}
          </div>
        </details>
        <details className="rounded-xl border border-line bg-raised">
          <summary className="cursor-pointer px-3 py-2 text-xs font-bold text-ink">
            이전 방식의 도입 후보 <span className="tabular font-mono">{choices.intros.length}</span>개
          </summary>
          <div className="space-y-1.5 border-t border-line p-2">
            {choices.intros.map((candidate) => {
              const selected = candidate.id === choices.selectedIntroId;
              return (
                <div
                  key={candidate.id}
                  className={cn(
                    "rounded-lg border px-2.5 py-2 text-[11px]",
                    selected ? "border-accent/50 bg-accent/10 text-ink" : "border-line bg-surface text-ink-mid"
                  )}
                >
                  <div className="mb-1 flex justify-between gap-2">
                    <span className="font-bold">
                      {candidate.archetype}
                      {selected ? " · 선택됨" : ""}
                    </span>
                    <span className="tabular font-mono font-bold">{candidate.score}</span>
                  </div>
                  <p className="leading-relaxed whitespace-pre-line">{candidate.assembled}</p>
                </div>
              );
            })}
          </div>
        </details>
      </div>
    </aside>
  );
}

/**
 * 제목 후보 패널.
 *
 * 여기 있던 **품질 체크 패널을 지웠다(2026-08-14).** 종합 점수 + 4개 하위 점수 +
 * 13개 체크 칩 + 개선 제안이 이 자리에 있었고, `근거/안전`·`과장 표현` 두 항목은
 * 전용 행으로 끌어올려 있었다. 채점 자체가 없어졌으므로(`content-quality.ts` 위쪽
 * 주석) 표시할 것이 없다.
 *
 * **제목 후보만 남긴다.** 이건 판정이 아니라 목록이다 — 눌러서 바꿀 수 있는 대안이고,
 * 어떤 후보도 무언가를 막지 않는다. 그래서 점수 숫자도 함께 지웠다. 남겨두면 "27점
 * 제목보다 31점 제목이 낫다"로 읽히는데 그 비교는 근거가 없다.
 *
 * 현재 원고의 금지 표현·원문 근거 문제는 별도 검사와 안내에서 다룬다.
 * 프롬프트 지시만으로 통과시키지 않으며, 이 후보 목록은 검사나 발행 승인을 대신하지 않는다.
 */
function TitleCandidatePanel({
  candidates,
  onUseTitle,
}: {
  candidates: TitleCandidate[];
  onUseTitle: (title: string) => void;
}) {
  if (candidates.length === 0) return null;
  return (
    <aside className={PANEL}>
      <div className="mb-2">
        <h2 className="text-sm font-bold text-ink">제목 후보</h2>
        <p className="mt-1 text-xs text-ink-mid">누르면 편집 중인 제목에 적용됩니다. 저장 후 근거·이미지 재확인이 필요하며 바로 발행 승인되는 것은 아닙니다.</p>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {candidates.slice(0, 5).map((candidate) => (
          <button
            key={candidate.title}
            type="button"
            onClick={() => onUseTitle(candidate.title)}
            className="cursor-pointer rounded-md border border-line-strong bg-raised px-2 py-1 text-left text-[11px] text-ink transition-colors duration-200 ease-out-expo hover:border-accent hover:bg-accent/15"
            title={candidate.reason}
          >
            {candidate.title}
          </button>
        ))}
      </div>
    </aside>
  );
}

// 이미지 패널: 대표(sectionIndex=-1) + 본문 조각별 이미지 나열 + 전체 생성/개별 재생성.
function ImagePanel({
  sections,
  quality,
  generating,
  disabled,
  regenerating,
  onGenerate,
  onRegenerate,
  onZoom,
}: {
  sections: BodyImageSection[] | null;
  quality: ImageQualityReport | null;
  generating: boolean;
  disabled: boolean;
  regenerating: Set<number>;
  onGenerate: () => void;
  onRegenerate: (sectionIndex: number) => void;
  onZoom: (url: string) => void;
}) {
  const list = sections ?? [];
  const doneCount = list.filter((s) => s.status === "done" && s.imageUrl).length;
  const failedCount = list.filter((s) => s.status === "failed").length;
  const missingCount = list.filter((s) => s.status !== "done" || !s.imageUrl).length;
  const hasExistingImages = doneCount > 0;
  const qualityByIndex = new Map((quality?.items ?? []).map((item) => [item.sectionIndex, item]));

  return (
    <section className={PANEL}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="rounded-lg bg-raised p-2 text-ink-mid">
          <ImageIcon className="h-4 w-4" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-bold text-ink">이미지</div>
          <div className="text-xs text-ink-mid">
            대표 1장 + 본문 조각별 이미지 ·{" "}
            <span className="tabular font-mono">
              {doneCount}/{list.length}
            </span>
            장 준비됨
            {failedCount > 0 && <> · 실패 <span className="tabular font-mono">{failedCount}</span></>}
            {missingCount > 0 && <> · 누락 <span className="tabular font-mono">{missingCount}</span></>}
            {quality && <> · 품질 <span className="tabular font-mono">{quality.overallScore}</span></>}
          </div>
        </div>
        {/* 이미지가 하나도 없으면 **검토 완료가 막히는 상태**라 이 버튼이 다음 단계다
            → `default`(accent). 이미 있으면 재생성은 선택 사항이라 `secondary`로 낮춘다. */}
        <Button
          variant={hasExistingImages ? "secondary" : "default"}
          onClick={onGenerate}
          disabled={generating || disabled}
        >
          <RefreshCw className={cn("h-3 w-3", generating && "animate-spin")} aria-hidden="true" />
          {generating ? "준비 중" : "이미지 준비"}
        </Button>
      </div>
      <p className="mb-3 text-[11px] leading-relaxed text-ink-mid">같은 원고의 정상 사진은 보존하고 부족한 사진만 채웁니다. 원본 기록이 없거나 다르면 전체 성공 후 교체합니다. 특정 사진을 바꾸려면 아래의 다시 생성을 사용하세요. 원고 수정은 먼저 저장해주세요.</p>
      {list.length === 0 ? (
        <EmptyState
          icon={ImageIcon}
          title="아직 이미지가 없습니다"
          description="대표 이미지와 본문 조각에 필요한 이미지를 준비합니다. 필수 이미지가 없으면 검토 완료로 넘어갈 수 없습니다."
        />
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {list.map((s) => {
            const busy = regenerating.has(s.sectionIndex) || (generating && s.status !== "done");
            const isRep = s.sectionIndex === -1;
            const q = qualityByIndex.get(s.sectionIndex);
            return (
              <div key={s.sectionIndex} className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-line bg-raised p-2">
                <div
                  className={cn(
                    "relative overflow-hidden rounded-md border bg-raised",
                    // 첫 문단 뒤에 배치되는 대표 이미지를 테두리로 구분한다. 본문 필수 이미지도 별도로 검사한다.
                    // 비율도 실제 파일과 맞춘다 — 대표는 정사각(네이버 썸네일 크롭),
                    // 본문은 와이드 3:2다(thumbnails.ts의 IMAGE_SIZE 주석). 여기를 전부
                    // 정사각으로 두면 `object-cover`가 본문 사진의 좌우를 잘라내 **실제
                    // 발행되는 구도와 다른 것을 보고 검토하게 된다**.
                    isRep ? "aspect-square border-accent" : "aspect-[3/2] border-line"
                  )}
                >
                  {s.imageUrl && s.status === "done" ? (
                    <button
                      type="button"
                      onClick={() => onZoom(s.imageUrl!)}
                      className="group h-full w-full cursor-pointer"
                      // `title="확대"`만 있으면 스크린리더에 "버튼"으로만 읽힌다.
                      aria-label={`${isRep ? "대표 이미지" : s.heading} 확대`}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={s.imageUrl}
                        alt={s.heading}
                        className="h-full w-full object-cover transition duration-200 ease-out-expo group-hover:brightness-90"
                      />
                    </button>
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-center text-[11px] text-ink-mid">
                      {busy ? "생성 중…" : s.status === "failed" ? "생성 실패" : "이미지 없음"}
                    </div>
                  )}
                  {busy && (
                    // 알파가 `/70`이 아니라 `/90`이다. **아래에 깔린 이미지가 어두울 수 있다** —
                    // 라이트 캔버스를 70%만 얹으면 검은 사진 위에서 실제 배경이 회색으로
                    // 내려앉아 `ink-mid` 스피너가 3.07:1까지 떨어진다. `/90`이면 검정 위
                    // 5.10 · 흰색 위 6.50으로 양쪽 극단에서 모두 통과한다.
                    <div className="absolute inset-0 flex items-center justify-center bg-canvas/90">
                      <RefreshCw className="h-5 w-5 animate-spin text-ink-mid" aria-hidden="true" />
                    </div>
                  )}
                  {/* 이미지 위 배지는 **아래에 무엇이 깔릴지 모른다.** 그래서 `-fg`(900단, 어두운
                      값)를 배경으로 깔고 글자를 `canvas`(거의 흰색)로 둔다 — 사진이 밝든 어둡든
                      배지 자신이 불투명한 면을 만들어 6.37~7.89:1을 확보한다. 원색 배경 + 흰
                      글씨도 흰 카드에서는 통과하지만(#FFF on #15803D = 5.02) 10px 배지가
                      밝은 사진 위에 놓이면 배지 경계가 사라져 숫자가 이미지에 섞인다. */}
                  {isRep && (
                    <span className="absolute top-1 left-1 rounded bg-ok-fg px-1.5 py-0.5 text-[10px] font-bold text-canvas">
                      대표
                    </span>
                  )}
                  {q && (
                    <span
                      className={cn(
                        "tabular absolute top-1 right-1 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold text-canvas",
                        q.status === "good" ? "bg-ok-fg" : q.status === "warn" ? "bg-warn-fg" : "bg-fail-fg"
                      )}
                    >
                      {q.score}
                    </span>
                  )}
                  {s.status === "done" && s.modelUsed && (
                    <span
                      className={cn(
                        "absolute right-1 bottom-1 rounded px-1.5 py-0.5 text-[10px] font-bold text-canvas",
                        s.fallbackFrom ? "bg-warn-fg" : "bg-info-fg"
                      )}
                      title={
                        s.fallbackFrom
                          ? `${s.fallbackFrom} 실패 후 ${s.modelUsed}로 생성됨`
                          : `${s.modelUsed}로 생성됨`
                      }
                    >
                      {modelLabel(s.modelUsed)}{s.fallbackFrom ? " fallback" : ""}
                    </span>
                  )}
                </div>
                <div
                  className="truncate text-[11px] font-semibold text-ink-mid"
                  title={isRep ? "대표 이미지 (제목 자막 포함)" : s.heading}
                >
                  {isRep ? "대표 이미지" : s.heading}
                </div>
                {/* 품질 사유를 호버에만 두지 않는다 — 미달 이미지는 다시 생성할지 판단해야
                    하고, 그 근거가 `title` 속성에만 있으면 터치에서는 볼 수 없다. */}
                {q && q.status !== "good" && q.reasons.length > 0 && (
                  <p className={cn("text-[10px] leading-snug", q.status === "warn" ? "text-warn-fg" : "text-fail-fg")}>
                    {q.reasons.join(" / ")}
                  </p>
                )}
                {s.status === "failed" && s.error && (
                  <p className="text-[10px] leading-snug text-fail-fg">{s.error}</p>
                )}
                {!isRep && s.scenePlan && (
                  <details className="text-[10px] leading-relaxed text-ink-mid">
                    <summary className="cursor-pointer font-semibold">장면 생성 지시</summary>
                    <p className="mt-1">{s.scenePlan.subject}</p>
                    <p className="mt-1">본문 단서: {s.scenePlan.support || "확인할 구체적 장면 단서 없음"}</p>
                    {s.scenePlan.fallbackReason && <p className="mt-1 text-warn-fg">구체적 현장을 뒷받침하지 못해 설명용 예시로 지시했습니다.</p>}
                    <p className="mt-1">생성 지시 기록이며 실제 사진 내용의 검증 결과는 아닙니다.</p>
                  </details>
                )}
                <Button
                  variant="outline"
                  onClick={() => onRegenerate(s.sectionIndex)}
                  disabled={busy || disabled}
                  className="w-full"
                >
                  <RefreshCw className={cn("h-3 w-3", busy && "animate-spin")} aria-hidden="true" />
                  {busy ? "생성 중" : "다시 생성"}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function MobileActionBar({
  saving,
  completing,
  disabled,
  completeDisabled,
  savedAt,
  onSave,
  onComplete,
}: {
  saving: boolean;
  completing: boolean;
  disabled: boolean;
  completeDisabled: boolean;
  savedAt: Date | null;
  onSave: () => void;
  onComplete: () => void;
}) {
  return (
    // 부유 레이어라 `overlay`. `env(safe-area-inset-bottom)`으로 홈 인디케이터를 피한다 —
    // 안 하면 iOS에서 버튼 아래쪽이 시스템 제스처 영역에 먹힌다.
    <div className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-overlay/95 px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] shadow-lg backdrop-blur sm:hidden">
      <div className="tabular mb-2 min-h-4 text-center font-mono text-[11px] text-ink-mid" role="status" aria-live="polite">
        {savedAt ? `저장됨 ${savedAt.toLocaleTimeString()}` : "저장 후 검토 완료할 수 있습니다."}
      </div>
      <div className="grid grid-cols-2 gap-2">
        {/* 모바일은 터치라 `md`(40px)를 쓴다 — 데스크톱 밀도용 `sm`(32px)은 WCAG 2.5.5의
            44×44에서 더 멀어진다(button.tsx 크기 주석). */}
        <Button variant="outline" size="md" onClick={onSave} disabled={saving || disabled}>
          <Save className="h-4 w-4" aria-hidden="true" /> {saving ? "저장 중" : "저장"}
        </Button>
        <Button size="md" onClick={onComplete} disabled={completeDisabled}>
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> {completing ? "처리 중" : "검토 완료"}
        </Button>
      </div>
    </div>
  );
}

function modelLabel(model: string): string {
  if (model === "gpt-image-2.5-sunburst") return "image-2.5-sunburst";
  if (model === "gpt-image-2") return "image-2";
  if (model === "gpt-image-1.5") return "image-1.5";
  return model;
}

/**
 * 이미지 확대 보기.
 *
 * 손으로 만든 `role="dialog"` 오버레이를 공용 `Dialog`(네이티브 `<dialog>` + `showModal()`)로
 * 바꿨다. 이전 구현은 포커스 이동·Esc·포커스 복원을 직접 했는데 배경 콘텐츠 `inert`가
 * 빠져 있어 **키보드로 모달 밖 버튼에 닿을 수 있었다.** `showModal()`은 포커스 트랩·Esc·
 * 스크롤 잠금·배경 inert·닫을 때 포커스 복원을 브라우저가 처리한다(dialog.tsx 주석).
 *
 * 기본 폭(32rem)은 이미지에 좁아 `className`으로 넓힌다.
 */
function ImageLightbox({ url, onClose }: { url: string | null; onClose: () => void }) {
  return (
    <Dialog
      open={url !== null}
      onClose={onClose}
      title="생성 이미지 확대 보기"
      className="w-[min(52rem,calc(100vw-2rem))]"
    >
      {url && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="확대된 생성 이미지" className="mx-auto max-h-[70vh] rounded-lg object-contain" />
      )}
    </Dialog>
  );
}
