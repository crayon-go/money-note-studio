import Link from "next/link";
import { ExternalLink, Pencil, Search, Sparkles, Square, Timer, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClass } from "@/components/ui/button";
import { cn, DIFFICULTY_LABELS } from "@/lib/utils";
// 의도 라벨은 topic-strategy.ts가 유일한 출처다(TopicIntent와 같은 키 집합을 타입으로 강제).
import { intentLabel } from "@/lib/topic-strategy";
import { parseRecommendationContext } from "@/lib/topic-editorial";
import type { KeywordVolumeEvidence, SearchCount } from "@/lib/recommendation-signals";
import { volumeEvidenceReasonLabel } from "@/lib/recommendation-signals";
import { RECOVERY_CAUSE_LABELS, type RecoveryAction, type RecoverySummary } from "@/lib/recovery-model";
import { categoryStyle } from "./category-style";
import { publishStepLabel } from "./publish-progress";
import { formatScheduledAt, workflowOf } from "./topic-utils";
import type { CreatingState, PublishCardProgress, TopicRow } from "./types";

const STRATEGY_LABELS: Record<string, string> = {
  trend: "트렌드형",
  longtail: "롱테일형",
  evergreen: "상시검색형",
  experiment: "실험형",
};

export const RECOVERY_ACTION_LABELS: Record<RecoveryAction, string> = {
  collect: "원문 수집", write: "원고 재작성", images: "이미지 보완",
};

export function recoveryStatusLabel(summary: RecoverySummary): string {
  if (summary.status === "running") return "복구 실행 중";
  if (summary.status === "ready") return "복구 완료 · 준비됨";
  if (summary.disabled) return "자동 복구 꺼짐";
  if (summary.exhausted) return "복구 시도 소진";
  return "복구 보류";
}

function TopicRecovery({ summary }: { summary?: RecoverySummary }) {
  if (!summary) return null;
  const last = summary.attempts.at(-1);
  return <details className="mt-3 space-y-1 border-t border-line-soft pt-2 text-[11px] text-ink-mid">
    <summary className="cursor-pointer rounded py-1 font-semibold hover:bg-ink/5 focus-visible:outline-2 focus-visible:outline-accent">최근 복구 결과 · {summary.status === "ready" ? "복구 완료" : recoveryStatusLabel(summary)}</summary>
    {last && <p>{RECOVERY_CAUSE_LABELS[last.cause]} · 마지막 조치: {RECOVERY_ACTION_LABELS[last.action]}</p>}
    <p>{(Object.keys(RECOVERY_ACTION_LABELS) as RecoveryAction[]).map((phase) =>
      `${RECOVERY_ACTION_LABELS[phase]} ${summary.attempts.filter((attempt) => attempt.phase === phase).length}회 사용 / ${summary.remaining[phase]}회 남음`).join(" · ")}</p>
    {summary.reasons.length > 0 && <p className="break-words text-warn-fg">{summary.reasons.join(" / ")}</p>}
    <p>이전 실행 기록입니다. 현재 준비 여부는 카드의 현재 상태를 확인해 주세요.</p>
  </details>;
}

function sourceLabel(source: string | null): string {
  if (!source) return "출처 미기록";
  if (source.includes("autocomplete")) return "네이버 자동완성";
  if (source.includes("naver-news")) return "네이버 뉴스";
  if (source.includes("searchad")) return "네이버 검색광고";
  if (source.includes("datalab")) return "네이버 데이터랩";
  if (source.includes("google")) return "구글 트렌드";
  if (source === "suggestion") return "추천 후보";
  // 새 출처도 원래 식별자를 남겨 알 수 없는 자료를 검증된 출처처럼 숨기지 않는다.
  return source;
}

/**
 * 전략 배지 색.
 *
 * **시장 색(빨강 상승·파랑 하락)과 시스템 색(초록 성공)을 쓰지 않는다.** 전략은
 * 주제를 어떻게 고른 방식이라 좋고 나쁨도, 방향도 없다. 전에는 `trend`가 장미색이었는데,
 * 이 팔레트에서 그러면 "트렌드형 = 상승"으로 읽힌다. 그래서 의미가 비어 있는 차트 계열
 * 색(chart-1~4)만 돌려 쓴다. 옛 주제에 남은 `performance`(성과확장형, 2026-09-06 폐지)는
 * default로 떨어져 중립색이 된다.
 */
function strategyBadgeClass(strategy: string | null): string {
  switch (strategy) {
    case "trend":
      return "bg-chart-3/15 text-chart-3";
    case "longtail":
      return "bg-chart-1/15 text-chart-1";
    case "experiment":
      return "bg-chart-2/15 text-chart-2";
    default:
      return "bg-raised text-ink-mid";
  }
}

function searchCountLabel(count: SearchCount | null): string {
  if (!count) return "확인 불가";
  return `${count.kind === "less-than" ? "<" : ""}${count.value.toLocaleString("ko-KR")}회`;
}

function volumeLabel(volume: KeywordVolumeEvidence): string {
  switch (volume.status) {
    case "measured": return `월간 검색량 ${volume.monthlyTotal!.toLocaleString("ko-KR")}회`;
    case "bounded": return `월간 검색량 PC ${searchCountLabel(volume.pc)} · 모바일 ${searchCountLabel(volume.mobile)} (합계 미산출)`;
    case "not_returned": return "월간 검색량: 일치 키워드 집계 없음";
    case "unavailable": return "월간 검색량: 확인 불가";
    case "legacy": return "월간 검색량: 과거 집계 정확도 미확인";
  }
}

function EvidenceTime({ value }: { value: string | null }) {
  return value ? (
    <time dateTime={value}>{new Date(value).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", hour12: false })} (한국시간)</time>
  ) : <>조회 시각 미기록</>;
}

function TopicRecommendation({ topic }: { topic: TopicRow }) {
  let context;
  try {
    context = parseRecommendationContext(topic.recommendation_context);
  } catch {
    // 손상된 근거만 숨기고 카드의 기존 편집·생성 조작은 유지한다. 구버전과는 구분한다.
    return <p className="mt-2 text-[11px] text-warn-fg">추천 근거 확인 불가</p>;
  }
  if (!context) return <p className="mt-2 text-[11px] text-ink-mid">추천 근거 미기록</p>;
  const { brief, volume, blogTitles, sources } = context;
  return (
    <div className="mt-2 space-y-2 text-xs leading-relaxed">
      <p className="font-medium text-ink"><span className="mr-1 text-ink-mid">독자 질문</span>{brief.question}</p>
      <div className="text-ink-mid">
        <span className="font-medium">답변 범위</span>
        <ul className="list-disc space-y-0.5 pl-4">
          {brief.answerScope.map((scope, i) => <li key={i}>{scope}</li>)}
        </ul>
      </div>
      <details className="border-t border-line-soft pt-1 text-[11px] text-ink-mid">
        <summary className="cursor-pointer rounded py-1 font-medium hover:bg-ink/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">추천 근거 상세</summary>
        <div className="mt-1 space-y-2 break-words">
          <p>{brief.kind === "search" ? "검색 질문형" : "뉴스 해설형"} · 독자: {brief.reader}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            {topic.topic_strategy && <span className={cn("rounded px-1.5 py-0.5", strategyBadgeClass(topic.topic_strategy))}>{STRATEGY_LABELS[topic.topic_strategy] ?? topic.topic_strategy}</span>}
            {topic.topic_intent && <span>{intentLabel(topic.topic_intent)}</span>}
            {topic.topic_cluster && <span>{topic.topic_cluster}</span>}
          </div>
          <div>
            <p className="font-medium text-ink">{volumeLabel(volume)}</p>
            {volume.status === "measured" && <p>PC {searchCountLabel(volume.pc)} · 모바일 {searchCountLabel(volume.mobile)}</p>}
            <p>광고 경쟁: {volume.adCompetition ?? "확인 불가"} (블로그 경쟁 아님)</p>
            <p>출처: 네이버 검색광고 · 조회어: {volume.query || "미기록"}</p>
            {volume.matchedKeyword && <p>일치 키워드: {volume.matchedKeyword}</p>}
            <p>조회 시각: <EvidenceTime value={volume.fetchedAt} /></p>
            {volume.reason && <p>{volumeEvidenceReasonLabel(volume.reason)}</p>}
          </div>
          <div>
            <p className="font-medium text-ink">{blogTitles.status === "assessed"
              ? `표본 ${blogTitles.sampleCount}개 제목 중복 참고`
              : blogTitles.status === "insufficient"
                ? `제목 표본 부족 (${blogTitles.sampleCount}개): 중복 판단 보류`
                : "블로그 제목 표본 확인 불가"}</p>
            <p>{blogTitles.summary}</p>
            <p>자연검색 경쟁이나 노출 가능성을 뜻하지 않습니다.</p>
            <p>출처: 네이버 블로그 검색 · 조회어: {blogTitles.query || "미기록"}</p>
            <p>조회 시각: <EvidenceTime value={blogTitles.fetchedAt} /></p>
            {blogTitles.titles.length > 0 && <ul className="list-disc pl-4">{blogTitles.titles.map((title, i) => <li key={i}>{title}</li>)}</ul>}
          </div>
          <div>
            <p className="font-medium text-ink">소재 발견 단서</p>
            <p>소재를 찾은 단서이며 사실 확인을 마친 자료가 아닙니다.</p>
            {sources.length > 0 ? <ul className="list-disc pl-4">{sources.map((source, i) => (
              <li key={i}>{sourceLabel(source.source)}: {source.text}{source.detail && ` · ${source.detail}`}</li>
            ))}</ul> : <p>기록된 단서 없음</p>}
          </div>
          <div>
            <p className="font-medium text-ink">작성 전 확인할 자료</p>
            <ul className="list-disc pl-4">{brief.evidenceNeeded.map((item, i) => <li key={i}>{item}</li>)}</ul>
          </div>
          {brief.exclude.length > 0 && <p>다루지 않을 범위: {brief.exclude.join(" · ")}</p>}
          {brief.followUp && <div>
            <p>후속 글 대상: 주제 #{brief.followUp.previousTopicId}</p>
            <p>달라진 답변 (확인 전 주장): {brief.followUp.changedAnswer}</p>
            {brief.followUp.sourceUrl && <p>확인할 원문: {brief.followUp.sourceUrl}</p>}
          </div>}
        </div>
      </details>
    </div>
  );
}

function difficultyTooltip(d: number): string {
  if (d === 1) return "입문 — 비전공자도 쉽게 따라올 수 있는 글";
  if (d === 2) return "중급 — 어느 정도 익숙한 독자 대상";
  if (d === 3) return "심화 — 깊이 있는 분석·비교가 필요한 글";
  return "";
}

function DifficultyBadge({ difficulty }: { difficulty: number }) {
  const tip = difficultyTooltip(difficulty);
  return (
    // `title`을 함께 준다 — 호버 툴팁은 **마우스 전용**이라 키보드·터치 사용자에게
    // 도달하지 않는다. 네이티브 `title`은 포커스에서도 읽히므로 폴백이 된다.
    <span className="group/diff relative inline-flex shrink-0 cursor-help" title={tip}>
      <Badge tone="neutral">{DIFFICULTY_LABELS[difficulty]}</Badge>
      <span
        role="tooltip"
        // 툴팁은 `overlay`. 카드가 `surface`라 같은 톤을 쓰면 경계가 사라진다.
        className="pointer-events-none absolute top-full right-0 z-20 mt-1.5 w-max max-w-[220px] rounded-md border border-line bg-overlay px-2.5 py-1.5 text-[11px] leading-snug font-normal text-ink opacity-0 shadow-lg transition-opacity duration-150 group-hover/diff:opacity-100"
      >
        {tip}
      </span>
    </span>
  );
}

export function TopicCard({
  topic,
  creating,
  now,
  isNew,
  selected,
  selectLabel = "일괄 생성 대상 선택",
  publishProgress,
  onToggleSelected,
  onGenerate,
  onCancel,
  onRevertScheduled,
  onDelete,
}: {
  topic: TopicRow;
  creating: CreatingState | null;
  now: number;
  isNew: boolean;
  selected: boolean;
  /**
   * 체크박스가 무엇을 고르는 것인지. 섹션마다 다르다 — 발행 후보에서는 일괄 초안 생성
   * 대상이고, 예약 등록됨에서는 예약 대기로 되돌릴 대상이다. 체크박스 모양이 같으므로
   * 이 문구가 유일한 구분이고, 그래서 `aria-label`과 `title` 둘 다에 들어간다.
   */
  selectLabel?: string;
  publishProgress: PublishCardProgress | null;
  onToggleSelected?: () => void;
  onGenerate: () => void;
  onCancel: () => void;
  onRevertScheduled: () => void;
  onDelete?: () => void;
}) {
  const style = categoryStyle(topic.category);
  const workflow = workflowOf(topic);
  const selectable = !!onToggleSelected && !creating && !workflow.active &&
    (topic.status === "scheduled" ? workflow.canRevert : workflow.state === "queued");
  const currentLabel = creating ? creating.cancelRequested ? "취소 요청 중"
    : creating.phase === "thumbnailing" ? "이미지 준비 중" : creating.phase === "title" ? "제목 선정 중"
       : creating.phase === "recovery" ? "자동 복구 중" : creating.phase === "evidence" ? "원문 확인 중" : "초안 작성 중" : workflow.label;
  return (
    <div
      className={cn(
        "group relative rounded-lg border border-l-4 border-line bg-surface p-3 shadow-sm transition-colors duration-200 ease-out-expo hover:bg-raised",
        style.cardBorder
      )}
    >
      {onDelete && !creating && workflow.canDelete && (
        // 호버로만 나타나지만 `focus:opacity-100`이 함께 있어야 **키보드로도 닿는다** —
        // 이게 없으면 Tab으로 포커스는 가는데 화면에 안 보이는 버튼이 된다.
        <Button
          variant="ghost"
          onClick={onDelete}
          aria-label={`${topic.title} 카드 삭제`}
          className="absolute top-1 right-1 h-auto px-1 py-1 opacity-0 transition-opacity focus:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
          title="카드 삭제"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      )}
      {selectable && (
        <label
          className="absolute top-1 left-1 cursor-pointer rounded-md p-1 hover:bg-raised"
          title={selectLabel}
        >
          <input
            aria-label={`${topic.title} ${selectLabel}`}
            type="checkbox"
            checked={selected}
            onChange={onToggleSelected}
            className="h-3.5 w-3.5 cursor-pointer accent-accent"
          />
        </label>
      )}
      <div className={cn("flex items-start justify-between gap-2 pr-5", selectable && "pl-5")}>
        <h3 className="text-[15px] leading-snug font-semibold text-ink">
          {isNew && (
            // NEW는 `accent`를 칠한다 — 9px 글씨는 대비 기준이 큰 글씨로 완화되지 않으므로
            // `uppercase tracking-wider font-bold`를 유지해 판독성을 확보한다.
            <span className="mr-1.5 inline-flex items-center rounded-md bg-accent px-1.5 py-0.5 align-middle text-[9px] font-bold tracking-wider text-on-accent uppercase">
              NEW
            </span>
          )}
          {topic.title}
        </h3>
        <DifficultyBadge difficulty={topic.difficulty} />
      </div>
      <div className="mt-2 space-y-1 text-xs" aria-label="현재 상태">
        <Badge tone={creating ? "info" : workflow.tone}>{currentLabel}</Badge>
        {!creating && workflow.reasons[0] && <p className="break-words text-ink-mid">{workflow.reasons[0]}</p>}
      </div>
      <TopicRecommendation topic={topic} />
      <TopicRecovery summary={topic.recoverySummary} />
      {topic.keyword && (
        <div className="mt-2 flex items-center gap-1 text-[11px] text-ink-mid">
          {/* 이모지 🔍 대신 lucide 아이콘. `aria-hidden`으로 스크린리더에서 뺀다 —
              옆 텍스트가 이미 키워드를 읽어준다. */}
          <Search className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{topic.keyword}</span>
        </div>
      )}
      {topic.scheduled_at && (
        <div
          className={cn(
            "mt-2 flex items-center gap-1 text-[11px]",
            // 예약 실패만 `fail`이다. 대기 중 예약을 `warn`으로 두는 이유는 아직 네이버에
            // 등록됐는지 확인되지 않은 상태라서다 — 확인되면 `submitted`로 문구가 바뀐다.
            topic.schedule_status === "failed" ? "text-fail-fg" : "text-warn-fg"
          )}
        >
          <Timer className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="tabular truncate">
            {formatScheduledAt(topic.scheduled_at)}
            {/* `pending`에 문구가 없으면 "예약 등록됨" 섹션에서 **네이버에 올라간 글과 구분이
                안 된다.** 슬롯 배정이 토픽을 곧바로 `scheduled`로 올리기 때문에 이 칸에는
                시각만 잡힌 글이 섞이고, 실제로 2026-09-12에 35편이 그 상태로 남아 있었다
                (네이버 예약 목록에는 없었다). 시각 옆 한 마디가 그 구분의 전부다. */}
            {topic.schedule_status === "pending" && " · 네이버 등록 대기"}
            {topic.schedule_status === "processing" && " · 등록 중"}
            {topic.schedule_status === "submitted" && " · 등록됨"}
            {topic.schedule_status === "submitted_unverified" && " · 확인 필요"}
            {topic.schedule_status === "failed" && " · 실패"}
          </span>
        </div>
      )}
      {creating && <DraftProgressBar creating={creating} now={now} />}
      {publishProgress && <PublishCardProgressBar progress={publishProgress} />}
      <div className="mt-3 flex items-center justify-end">
        <CardAction
          topic={topic}
          creating={creating}
          onGenerate={onGenerate}
          onCancel={onCancel}
          onRevertScheduled={onRevertScheduled}
        />
      </div>
    </div>
  );
}

/**
 * 초안·썸네일 생성 진행 바.
 *
 * 공용 `ProgressBar`(components/ui/progress-bar.tsx)를 쓰지 않는다 — 그건 "값/목표"를
 * 아는 불릿 차트인데, 여기는 목표가 **추정치**(estimatedTotal)라 분모를 숫자로 보여주면
 * 거짓말이 된다. 대신 퍼센트만 쓰고 아래에 실측(경과 초·토큰·tps)을 병기한다.
 */
function DraftProgressBar({ creating, now }: { creating: CreatingState; now: number }) {
  const elapsed = Math.max(0, (now - creating.startedAt) / 1000);
  const sinceLastToken = Math.max(0, (now - creating.lastTokenAt) / 1000);

  if (creating.phase === "evidence" || creating.phase === "title" || creating.phase === "recovery") {
    return <p className="mt-3 text-[11px] text-info-fg" role="status">{creating.statusText ?? (creating.phase === "title" ? "본문에 맞는 제목 선정 중" : creating.phase === "recovery" ? "자동 복구 중" : "공식 원문 확인·작성 준비 중")} · {elapsed.toFixed(0)}초</p>;
  }

  if (creating.phase === "thumbnailing") {
    const total = creating.thumbsTotal > 0 ? creating.thumbsTotal : undefined;
    const done = creating.thumbsDone;
    const failed = creating.thumbsFailed ?? 0;
    const ratio = total === undefined ? undefined : Math.min(1, (done + failed) / total);
    return (
      <div className="mt-3 space-y-1">
        <div className="tabular flex items-center justify-between gap-2 font-mono text-[10px] text-ink-mid">
          <span>
            이미지 준비 {done}장 · 실패 {failed}장 · {total === undefined ? "전체 장수 확인 중" : `전체 ${total}장`} · {elapsed.toFixed(0)}초
          </span>
          {ratio !== undefined && <span>처리 {Math.floor(ratio * 100)}%</span>}
        </div>
        <div
          className="h-1 w-full overflow-hidden rounded-full bg-line-strong"
          role="progressbar"
          aria-label="이미지 처리 진행률"
          aria-valuenow={total === undefined ? undefined : done + failed}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuetext={`준비 ${done}장 · 실패 ${failed}장 · ${total === undefined ? "전체 장수 확인 중" : `전체 ${total}장`}`}
        >
          {/* 이미지 생성은 시장·상태와 무관한 작업이라 차트 계열 색을 쓴다. */}
          <div
            className="h-full bg-chart-1 transition-[width] duration-300 ease-out-expo motion-reduce:transition-none"
            style={{ width: ratio === undefined ? "0%" : `${ratio * 100}%` }}
          />
        </div>
        <p className="text-[10px] text-ink-mid">처리 개수와 준비된 사진은 다릅니다. 실패한 사진은 완료로 세지 않습니다.</p>
      </div>
    );
  }

  // 작성 분량을 알 수 없으므로 토큰 목표나 경과 시간으로 완료율을 만들지 않는다.
  return (
    <div className="mt-3 space-y-1">
      <p className="text-[11px] text-info-fg" role="status">작성 중 · 받은 본문 {creating.outputChars.toLocaleString()}자 · {elapsed.toFixed(0)}초 경과</p>
      <p className="text-[10px] text-ink-mid">최근 진행 정보 {Math.max(0, sinceLastToken).toFixed(0)}초 전 · 완료 응답을 기다립니다.</p>
    </div>
  );
}

function PublishCardProgressBar({ progress }: { progress: PublishCardProgress }) {
  const percent = Math.floor(progress.percent * 100);
  return (
    <div className="mt-3 space-y-1">
      <div className="flex items-center justify-between gap-2 text-[10px] text-ink-mid">
        <span className="truncate">예약 등록 · {publishStepLabel(progress.step)}</span>
        <span className="tabular font-mono">{percent}%</span>
      </div>
      <div
        className="h-1 w-full overflow-hidden rounded-full bg-line-soft"
        role="progressbar"
        aria-label="예약 등록 진행률"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={`${percent}% · ${publishStepLabel(progress.step)}`}
      >
        {/* 예약 등록은 성공을 향해 가는 시스템 작업이라 `accent`(초록)가 맞다. */}
        <div
          className="h-full bg-accent transition-[width] duration-300 ease-out-expo"
          style={{ width: `${Math.max(4, progress.percent * 100)}%` }}
        />
      </div>
    </div>
  );
}

// 같은 위치에서 status에 따라 버튼만 변하도록 분리.
function CardAction({
  topic,
  creating,
  onGenerate,
  onCancel,
  onRevertScheduled,
}: {
  topic: TopicRow;
  creating: CreatingState | null;
  onGenerate: () => void;
  onCancel: () => void;
  onRevertScheduled: () => void;
}) {
  const workflow = workflowOf(topic);
  // 생성 중 상태 — 같은 자리에서 [취소] 버튼으로 변신
  const isWorking =
    creating !== null || workflow.active;
  if (isWorking) {
    const phase: CreatingState["phase"] =
      creating?.phase ?? (topic.status === "thumbnailing" ? "thumbnailing" : "drafting");
    const label = phase === "thumbnailing" ? "이미지 준비 중" : phase === "title" ? "제목 선정 중" : phase === "recovery" ? "자동 복구 중" : phase === "evidence" ? "원문 확인 중" : workflow.label;
    if (creating?.canCancel === false || phase === "thumbnailing" || workflow.state === "images" || workflow.state === "recovering" || workflow.state === "processing") {
      return <span className="text-xs text-info-fg" role="status">{workflow.active ? workflow.label : label}</span>;
    }
    if (!creating) return <span className="text-xs text-info-fg" role="status">{workflow.label}</span>;
    return (
      // 진행 중 버튼은 `secondary`로 두고 **호버에서만 fail 색으로 바꾼다.** 평상시에도
      // 빨강이면 "이미 실패한 작업"으로 읽힌다(같은 함정을 neighbors/RunButton에서
      // 고쳤다 — Tailwind는 hover 변형을 base 뒤에 출력하므로 무조건 덮인다).
      <Button
        variant="secondary"
        onClick={onCancel}
        disabled={creating.cancelRequested}
        className="group/cancel hover:bg-fail/15 hover:text-fail-fg"
        title={creating.cancelRequested ? "서버의 취소 완료를 기다립니다." : "초안 작업 취소 요청"}
      >
        <Sparkles className="h-3 w-3 animate-pulse group-hover/cancel:hidden" aria-hidden="true" />
        <Square className="hidden h-3 w-3 group-hover/cancel:block" aria-hidden="true" />
        <span>{creating.cancelRequested ? "취소 요청 중" : `${label} · 취소 요청`}</span>
      </Button>
    );
  }

  if (workflow.state === "queued") {
    return (
      <Button onClick={onGenerate}>
        <Sparkles className="h-3 w-3" aria-hidden="true" /> 초안 생성
      </Button>
    );
  }

  if (topic.status === "review" && topic.draft_id) {
    return (
      // `<Link>`를 버튼처럼 보이게 한다 — `buttonClass()`를 쓰는 이유는 button.tsx 주석
      // 참고(Cmd+클릭·새 탭·prefetch가 그대로 살아 있어야 한다).
      <Link href={workflow.nextAction?.href ?? `/edit/${topic.draft_id}`} className={buttonClass()}>
        <Pencil className="h-3 w-3" aria-hidden="true" /> {workflow.nextAction?.label ?? "검토하기"}
      </Link>
    );
  }

  if (topic.status === "review_done" && topic.draft_id) {
    return (
      <div className="flex items-center gap-1.5">
        {topic.schedule_status === "failed" && (
          <Badge tone="fail">예약 등록 재시도 필요</Badge>
        )}
        <Link href={workflow.nextAction?.href ?? `/edit/${topic.draft_id}`} className={buttonClass("secondary")}>
          <Pencil className="h-3 w-3" aria-hidden="true" /> {workflow.nextAction?.label ?? "다시 검토"}
        </Link>
      </div>
    );
  }

  if (topic.status === "scheduled" && topic.draft_id) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {/* 되돌리기는 예약을 취소하는 되돌리기 어려운 동작이지만 `danger`를 쓰지 않는다
            — 이 카드에서 빨강은 이미 "예약 실패"를 뜻한다(위 배지). `outline`으로 두고
            문구가 동작을 설명하게 한다. */}
        {workflow.canRevert && <Button variant="outline" onClick={onRevertScheduled}>
          예약 되돌리기
        </Button>}
        <Link href={workflow.nextAction?.href ?? `/edit/${topic.draft_id}`} className={buttonClass("ghost")}>
          <ExternalLink className="h-3 w-3" aria-hidden="true" /> {workflow.nextAction?.label ?? "초안 보기"}
        </Link>
      </div>
    );
  }

  if (topic.status === "published" && topic.draft_id) {
    return (
      <div className="flex items-center gap-1.5">
        {topic.naver_post_url && (
          <a
            href={topic.naver_post_url}
            target="_blank"
            rel="noreferrer"
            className={buttonClass("secondary")}
          >
            <ExternalLink className="h-3 w-3" aria-hidden="true" /> 네이버
          </a>
        )}
        <Link href={`/edit/${topic.draft_id}`} className={buttonClass("ghost")}>
          <Pencil className="h-3 w-3" aria-hidden="true" /> 초안 보기
        </Link>
      </div>
    );
  }

  return workflow.nextAction ? <Link href={workflow.nextAction.href} className={buttonClass("ghost")}>
    <Pencil className="h-3 w-3" aria-hidden="true" /> {workflow.nextAction.label}
  </Link> : null;
}
