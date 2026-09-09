"use client";

import { use, useDeferredValue, useEffect, useState } from "react";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { consumeSseResponse } from "@/lib/sse-client";
import { extractBodyIntro, type ContentStudioSelection } from "@/lib/content-studio";
import type { SectionStructurePlan } from "@/lib/topic-universe";
import { cn } from "@/lib/utils";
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
  ShieldAlert,
  ShieldCheck,
  ShieldX,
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

// 이미지 슬롯 — 대표(sectionIndex=-1) + 소제목별(0..).
interface BodyImageSection {
  sectionIndex: number;
  heading: string;
  imageUrl: string | null;
  status: "pending" | "done" | "failed";
  error?: string | null;
  modelUsed?: string | null;
  fallbackFrom?: string | null;
  quality?: { score: number; status: CheckStatus; reasons: string[] } | null;
}

interface ImageQualityReport {
  overallScore: number;
  status: CheckStatus;
  items: { sectionIndex: number; score: number; status: CheckStatus; reasons: string[] }[];
  recommendations: string[];
}

export default function EditPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [draft, setDraft] = useState<DraftFull | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [completing, setCompleting] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);
  const [zoomUrl, setZoomUrl] = useState<string | null>(null);
  const [images, setImages] = useState<BodyImageSection[] | null>(null);
  const [imageQuality, setImageQuality] = useState<ImageQualityReport | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [imgGenerating, setImgGenerating] = useState(false);
  const [imgRegen, setImgRegen] = useState<Set<number>>(new Set());
  const deferredBody = useDeferredValue(draft?.body_md ?? "");
  const titleCandidates = parseTitleCandidates(draft?.title_candidates);
  const generationChoices = parseGenerationChoices(draft?.generation_choices);

  useEffect(() => {
    fetch(`/api/drafts/${id}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(`초안 조회 실패: HTTP ${r.status}`);
        return r.json();
      })
      .then((d: DraftFull) => setDraft(d))
      .catch((err) => setLoadError(err instanceof Error ? err.message : String(err)));
    // 이미지(대표 + 소제목별) 조회
    fetch(`/api/drafts/${id}/body-images`, { method: "GET" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`이미지 조회 실패: HTTP ${r.status}`);
        return r.json();
      })
      .then((data: { sections: BodyImageSection[]; quality?: ImageQualityReport }) => {
        if (Array.isArray(data.sections)) setImages(data.sections);
        if (data.quality) setImageQuality(data.quality);
      })
      .catch((err) => setImageError(err instanceof Error ? err.message : String(err)));
  }, [id]);

  // 대표 + 소제목 이미지 전체 생성 (SSE)
  async function generateImages() {
    setImgGenerating(true);
    setImageError(null);
    try {
      const res = await fetch(`/api/drafts/${id}/thumbnails`, { method: "POST" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `이미지 생성 실패: HTTP ${res.status}`);
      }
      await consumeSseResponse(res, ({ type, data }) => {
        if (type === "image") {
          const image = data as BodyImageSection;
          setImages((prev) => {
            const list = prev ? [...prev] : [];
            const index = list.findIndex((section) => section.sectionIndex === image.sectionIndex);
            if (index >= 0) list[index] = { ...list[index], ...image };
            else list.push(image);
            return list.sort((a, b) => a.sectionIndex - b.sectionIndex);
          });
        } else if (type === "partial") {
          setImageError((data as { message?: string }).message ?? "일부 본문 이미지 생성에 실패했습니다.");
        } else if (type === "error") {
          throw new Error((data as { message?: string }).message ?? "이미지 생성에 실패했습니다.");
        }
      });
    } catch (err) {
      setImageError(err instanceof Error ? err.message : String(err));
    } finally {
      setImgGenerating(false);
      // 최종 상태 동기화
      fetch(`/api/drafts/${id}/body-images`)
        .then(async (r) => {
          if (!r.ok) throw new Error(`이미지 상태 동기화 실패: HTTP ${r.status}`);
          return r.json();
        })
        .then((data: { sections: BodyImageSection[]; quality?: ImageQualityReport }) => {
          if (Array.isArray(data.sections)) setImages(data.sections);
          if (data.quality) setImageQuality(data.quality);
        })
        .catch((err) => setImageError(err instanceof Error ? err.message : String(err)));
    }
  }

  async function regenerateImage(sectionIndex: number) {
    setImgRegen((prev) => new Set(prev).add(sectionIndex));
    setImageError(null);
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
      setImageError(err instanceof Error ? err.message : String(err));
    } finally {
      setImgRegen((prev) => {
        const next = new Set(prev);
        next.delete(sectionIndex);
        return next;
      });
    }
  }

  async function save(silent = false): Promise<boolean> {
    if (!draft) return false;
    if (!silent) setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch(`/api/drafts/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: draft.title,
          body_md: draft.body_md,
          tags: draft.tags,
          meta_description: draft.meta_description,
          tistory_category: draft.tistory_category,
        }),
      });
      if (!res.ok) throw new Error(`저장 실패: HTTP ${res.status}`);
      const data = (await res.json().catch(() => ({}))) as Partial<DraftFull>;
      if (data.title_candidates || "narrative_metadata" in data) {
        setDraft((prev) => prev ? {
          ...prev,
          title_candidates: data.title_candidates ?? prev.title_candidates,
          narrative_metadata: data.narrative_metadata === undefined ? prev.narrative_metadata : data.narrative_metadata,
        } : prev);
      }
      const imageRes = await fetch(`/api/drafts/${id}/body-images`, { method: "GET" });
      if (imageRes.ok) {
        const imageData = (await imageRes.json()) as { sections?: BodyImageSection[]; quality?: ImageQualityReport };
        if (Array.isArray(imageData.sections)) setImages(imageData.sections);
        if (imageData.quality) setImageQuality(imageData.quality);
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

  async function markReviewDone() {
    if (!draft) return;
    if (completing) return;

    // 대표 이미지 미생성 가드 — 발행 시 맨 앞 이미지로 쓰임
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

  // 세 오류를 **모두** 보여준다. 복제 원본은 `completeError ?? saveError ?? imageError`로
  // 하나만 띄웠는데 실제로 함께 발생한다 — 이미지가 실패한 상태에서 검토 완료를 누르면
  // 검토 완료 오류가 이미지 오류를 덮어 원인이 사라진다.
  const errors: { key: string; label: string; message: string }[] = [];
  if (completeError) errors.push({ key: "complete", label: "검토 완료", message: completeError });
  if (saveError) errors.push({ key: "save", label: "저장", message: saveError });
  if (imageError) errors.push({ key: "image", label: "이미지", message: imageError });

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
            <Button variant="outline" size="md" onClick={() => save()} disabled={saving}>
              <Save className="h-3.5 w-3.5" aria-hidden="true" /> {saving ? "저장 중..." : "저장"}
            </Button>
            {/* 이 화면의 마지막 단계라 `default`(accent 채움). 저장은 그 앞 단계이므로
                `outline`으로 무게를 낮춘다 — 둘 다 칠하면 위계가 사라진다. */}
            <Button
              size="md"
              onClick={markReviewDone}
              disabled={completing}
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

      <div className="border-b border-line">
        <div className="mx-auto grid max-w-[1600px] gap-4 px-4 py-4 xl:grid-cols-[minmax(0,1fr)_460px]">
          <div className="space-y-4">
            <SeoPanel draft={draft} onChange={(patch) => setDraft({ ...draft, ...patch })} />
            <ImagePanel
              sections={images}
              quality={imageQuality}
              generating={imgGenerating}
              regenerating={imgRegen}
              onGenerate={generateImages}
              onRegenerate={regenerateImage}
              onZoom={(url) => setZoomUrl(url)}
            />
          </div>
          {/* 제목 후보를 맨 위에 둔다 — 오른쪽 열에서 유일하게 **누를 수 있는** 패널이고,
              나머지 셋은 읽기 전용 기록이다. (전에는 이 자리가 품질 체크 패널이었다.) */}
          <div className="space-y-4">
            <TitleCandidatePanel
              candidates={titleCandidates}
              onUseTitle={(title) => setDraft({ ...draft, title })}
            />
            <NarrativePlanPanel metadata={draft.narrative_metadata} />
            <StructurePlanPanel plan={draft.narrative_metadata?.structure.sectionPlan} />
            <GenerationChoicesPanel choices={generationChoices} draft={draft} />
          </div>
          <ImageLightbox url={zoomUrl} onClose={() => setZoomUrl(null)} />
        </div>
      </div>

      <main className="mx-auto grid w-full max-w-[1600px] flex-1 grid-cols-1 gap-4 px-4 py-4 lg:grid-cols-2">
        <section className="min-h-[55vh] overflow-y-auto rounded-2xl border border-line bg-surface p-5 shadow-sm lg:max-h-[calc(100vh-420px)]">
          <div className="mb-4 flex items-center justify-between gap-3 border-b border-line pb-3">
            <h2 className="text-sm font-bold text-ink">미리보기</h2>
            <span className="text-[11px] text-ink-mid">네이버 발행 전 본문 흐름 확인</span>
          </div>
          {/* `prose-zinc dark:prose-invert prose-pre:bg-*`를 뺐다 — globals.css가 `.prose`의
              `--tw-prose-*`와 `pre`/`code` 규칙을 이 팔레트 토큰으로 직접 정의하므로,
              색 변형을 얹으면 그 값을 되돌린다. `dark:` 변형은 `:root`가 라이트로 고정돼
              있어 애초에 발화하지 않는다. */}
          <article className="prose max-w-none prose-headings:tracking-tight">
            <h1>{draft.title}</h1>
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{deferredBody}</ReactMarkdown>
          </article>
        </section>

        <section className="flex min-h-[55vh] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-sm lg:max-h-[calc(100vh-420px)]">
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-3">
            <h2 className="text-sm font-bold text-ink">마크다운 편집</h2>
            <span className="text-[11px] text-ink-mid">저장 시 품질 체크 갱신</span>
          </div>
          {/* `outline-none focus-visible:ring-*`을 뺐다 — globals.css의 전역
              `:focus-visible`이 아우트라인을 그린다. 링을 또 얹으면 두 겹으로 보이고,
              `outline-none`은 그 아우트라인을 지워 포커스 위치를 잃게 만든다. */}
          <textarea
            aria-label="마크다운 본문"
            value={draft.body_md}
            onChange={(e) => setDraft({ ...draft, body_md: e.target.value })}
            className="min-h-[55vh] w-full flex-1 resize-none bg-transparent p-5 font-mono text-sm leading-relaxed text-ink lg:min-h-0"
            spellCheck={false}
          />
        </section>
      </main>
      <MobileActionBar
        saving={saving}
        completing={completing}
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

// 점수 → 톤. 텍스트에는 `-fg` 토큰만 쓴다 — 칩이 `bg-<x>/15`, 즉 같은 색의 알파 칠이라
// 원색을 얹으면 배경과 같은 방향이 되어 대비가 무너진다(badge.tsx 주석에 실측값).
function scoreTone(score: number): { text: string; chip: string } {
  if (score >= 80) return { text: "text-ok-fg", chip: "bg-ok/15 text-ok-fg" };
  if (score >= 60) return { text: "text-warn-fg", chip: "bg-warn/15 text-warn-fg" };
  return { text: "text-fail-fg", chip: "bg-fail/15 text-fail-fg" };
}

// 체크 상태 → 면(테두리+배경+글자). `Badge`의 톤 이름과 의미를 맞춰 둔다.
const CHECK_TONES: Record<CheckStatus, string> = {
  good: "border-ok/40 bg-ok/10 text-ok-fg",
  warn: "border-warn/40 bg-warn/10 text-warn-fg",
  bad: "border-fail/40 bg-fail/10 text-fail-fg",
};

const CHECK_BADGE_TONES: Record<CheckStatus, "ok" | "warn" | "fail"> = {
  good: "ok",
  warn: "warn",
  bad: "fail",
};

function NarrativePlanPanel({ metadata }: { metadata: NarrativeMetadata | null }) {
  if (!metadata) return null;
  const structure = metadata.structure;
  return (
    <aside className={PANEL}>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-ink">서술 각도</h2>
          <p className="mt-1 text-xs text-ink-mid">Blueprint에서 확정된 읽기 전용 작성 계약입니다.</p>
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
          <dt className="mb-1 font-bold text-ink-mid">한줄 코멘트 방향</dt>
          <dd className="leading-relaxed text-ink">{metadata.commentDirection}</dd>
        </div>
        {/* 근거 축은 금융 글 검수에서 가장 자주 보는 항목이라 피할 표현보다 위에 둔다 —
            "이 각도가 무엇으로 뒷받침돼야 하는가"가 곧 출처 확인 목록이다. */}
        <div className="rounded-xl bg-raised p-3">
          <dt className="mb-1 font-bold text-ink-mid">근거 축</dt>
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
          전개 <span className="tabular font-mono">{structure.stageCount}</span>단계
        </Badge>
        {/* `목표 N자` 배지를 지웠다(2026-08-14). `targetChars`는 이제 분량 계약이 아니라
            본문 이미지 장수를 정하는 기준값이라(`topic-universe.ts` 위쪽 주석) 검수자에게
            "이만큼 써야 한다"로 읽히면 없어진 제약을 되살린다. */}
        <Badge>
          인용 예산 <span className="tabular font-mono">{structure.quoteBudget}</span>개
        </Badge>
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
            단계 이름은 발행되지 않습니다 — 문단 흐름 지시용 읽기 전용 계약입니다.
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
            {section.quoteBudget > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                <Badge tone="info">
                  인용 <span className="tabular font-mono">{section.quoteBudget}</span>
                </Badge>
              </div>
            )}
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
  // 폴백이면 선택 제목·도입이 없다 — 작가 원문이 그대로 초안이므로 "생성 후 편집됨"을 판정할 기준도 없다.
  const editedAfterGeneration = choices.selectedTitle != null && choices.selectedIntro != null &&
    (draft.title !== choices.selectedTitle || currentIntro?.trim() !== choices.selectedIntro.trim());

  return (
    <aside className={PANEL}>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-ink">Content Studio 선택</h2>
          <p className="mt-1 text-xs text-ink-mid">생성 시 확정된 제목과 도입 후보 기록입니다.</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Badge className="font-mono">{choices.model}</Badge>
          {choices.fallback && <Badge tone="warn">fallback</Badge>}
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
      {choices.selectedTitle != null && choices.selectedIntro != null && (
        <div className="grid gap-3 text-xs">
          {/* 실제로 쓰인 후보는 accent 면으로 구분한다 — 아래 전체 후보 목록과 같은 색이면
              "어느 것이 채택됐나"를 다시 세어봐야 한다. */}
          <div className="rounded-xl border border-accent/40 bg-accent/10 p-3">
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="font-bold text-ok-fg">선택 제목 · {choices.selectedTitleArchetype}</span>
              {selectedTitle && (
                <span className="tabular font-mono font-black text-ok-fg">{selectedTitle.score}점</span>
              )}
            </div>
            <p className="leading-relaxed font-semibold text-ink">{choices.selectedTitle}</p>
            {selectedTitle && (
              <p className="mt-1.5 text-[11px] leading-relaxed text-ink-mid">
                {selectedTitle.reasons.join(" / ") || "점수 사유 없음"}
              </p>
            )}
          </div>
          <div className="rounded-xl border border-accent/40 bg-accent/10 p-3">
            <div className="mb-1 font-bold text-ok-fg">선택 도입 · {choices.selectedIntroArchetype}</div>
            <p className="line-clamp-4 leading-relaxed whitespace-pre-line text-ink-mid">
              {selectedIntro?.assembled ?? choices.selectedIntro}
            </p>
          </div>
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
                    <span className="tabular shrink-0 font-mono font-bold">{candidate.score}</span>
                  </div>
                  <div className="mt-1 text-ink-mid">
                    {candidate.archetype}
                    {selected ? " · 선택됨" : ""} · {candidate.reasons.join(" / ") || "점수 사유 없음"}
                  </div>
                </div>
              );
            })}
          </div>
        </details>
        <details className="rounded-xl border border-line bg-raised">
          <summary className="cursor-pointer px-3 py-2 text-xs font-bold text-ink">
            전체 도입 후보 <span className="tabular font-mono">{choices.intros.length}</span>개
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
 * 출처 표기·과장 표현은 이제 화면에 경고로 나오지 않는다. 과장 표현은 프롬프트에서
 * 금지되고(`OVERCLAIM_RE`), 출처는 서술 계획 패널의 **근거 축**이 무엇을 확인해야
 * 하는지 알려준다 — 점수를 깎는 대신 무엇을 쓸지를 알려주는 방향이다.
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
        <p className="mt-1 text-xs text-ink-mid">누르면 제목에 적용됩니다. 지금 제목을 그대로 둬도 됩니다.</p>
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

// 이미지 패널 — 대표(sectionIndex=-1) + 소제목별 이미지 나열 + 전체 생성/개별 재생성.
function ImagePanel({
  sections,
  quality,
  generating,
  regenerating,
  onGenerate,
  onRegenerate,
  onZoom,
}: {
  sections: BodyImageSection[] | null;
  quality: ImageQualityReport | null;
  generating: boolean;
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
            대표 1장 + 소제목마다 1장 ·{" "}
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
          disabled={generating}
        >
          <RefreshCw className={cn("h-3 w-3", generating && "animate-spin")} aria-hidden="true" />
          {generating ? "생성 중" : hasExistingImages ? "전체 다시 생성" : "이미지 생성"}
        </Button>
      </div>
      {list.length === 0 ? (
        <EmptyState
          icon={ImageIcon}
          title="아직 이미지가 없습니다"
          description="대표 1장과 소제목마다 1장을 함께 만듭니다. 대표 이미지가 없으면 검토 완료로 넘어갈 수 없습니다."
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
                    // 대표는 발행 시 맨 앞에 들어가는 유일한 필수 이미지라 테두리로 구분한다.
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
                <Button
                  variant="outline"
                  onClick={() => onRegenerate(s.sectionIndex)}
                  disabled={busy}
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
  savedAt,
  onSave,
  onComplete,
}: {
  saving: boolean;
  completing: boolean;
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
        <Button variant="outline" size="md" onClick={onSave} disabled={saving}>
          <Save className="h-4 w-4" aria-hidden="true" /> {saving ? "저장 중" : "저장"}
        </Button>
        <Button size="md" onClick={onComplete} disabled={completing}>
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> {completing ? "처리 중" : "검토 완료"}
        </Button>
      </div>
    </div>
  );
}

function modelLabel(model: string): string {
  if (model.includes("image-2")) return "image-2";
  if (model.includes("image-1.5")) return "image-1.5";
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
