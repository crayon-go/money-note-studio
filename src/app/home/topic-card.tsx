import Link from "next/link";
import { ExternalLink, Pencil, Search, Sparkles, Square, Timer, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClass } from "@/components/ui/button";
import { cn, DIFFICULTY_LABELS } from "@/lib/utils";
// 의도 라벨은 topic-strategy.ts가 유일한 출처다(TopicIntent와 같은 키 집합을 타입으로 강제).
import { intentLabel } from "@/lib/topic-strategy";
import { categoryStyle } from "./category-style";
import { publishStepLabel } from "./publish-progress";
import { formatScheduledAt } from "./topic-utils";
import type { CreatingState, PublishCardProgress, TopicRow } from "./types";

const STRATEGY_LABELS: Record<string, string> = {
  trend: "트렌드형",
  longtail: "롱테일형",
  evergreen: "상시검색형",
  experiment: "실험형",
};

function sourceLabel(source: string | null): string {
  if (!source) return "추천";
  if (source.includes("autocomplete")) return "자동완성";
  if (source.includes("trend") || source.includes("datalab") || source.includes("google")) return "트렌드";
  return "추천";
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

function competitionLabel(score: number | null): string | null {
  if (score == null) return null;
  if (score >= 65) return `기회 좋음 ${score}`;
  if (score >= 45) return `기회 보통 ${score}`;
  return `경쟁 높음 ${score}`;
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
  return (
    <div
      className={cn(
        "group relative rounded-lg border border-l-4 border-line bg-surface p-3 shadow-sm transition-colors duration-200 ease-out-expo hover:bg-raised",
        style.cardBorder
      )}
    >
      {onDelete && !creating && (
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
      {onToggleSelected && !creating && (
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
      <div className="flex items-start justify-between gap-2 pr-5">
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
      {topic.keyword && (
        <div className="mt-2 flex items-center gap-1 text-[11px] text-ink-mid">
          {/* 이모지 🔍 대신 lucide 아이콘. `aria-hidden`으로 스크린리더에서 뺀다 —
              옆 텍스트가 이미 키워드를 읽어준다. */}
          <Search className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{topic.keyword}</span>
        </div>
      )}
      {(topic.suggestion_score || topic.topic_intent || topic.topic_source || topic.topic_strategy) && (
        <div
          className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-mid"
          title={topic.suggestion_reason ?? topic.competition_summary ?? undefined}
        >
          {topic.suggestion_score != null && (
            <span className="tabular rounded bg-accent/15 px-1.5 py-0.5 font-mono font-semibold text-ok-fg">
              추천 {topic.suggestion_score}
            </span>
          )}
          {topic.topic_strategy && (
            <span className={cn("rounded px-1.5 py-0.5 font-semibold", strategyBadgeClass(topic.topic_strategy))}>
              {STRATEGY_LABELS[topic.topic_strategy] ?? topic.topic_strategy}
            </span>
          )}
          {topic.topic_intent && <span>{intentLabel(topic.topic_intent)}</span>}
          {topic.topic_source && <span>· {sourceLabel(topic.topic_source)}</span>}
          {topic.competition_score != null && <span>· {competitionLabel(topic.competition_score)}</span>}
          {topic.topic_cluster && <span className="truncate">· {topic.topic_cluster}</span>}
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
  const elapsed = (now - creating.startedAt) / 1000;
  const sinceLastToken = (now - creating.lastTokenAt) / 1000;

  if (creating.phase === "thumbnailing") {
    const total = creating.thumbsTotal || 6;
    const done = creating.thumbsDone;
    const ratio = total === 0 ? 0 : Math.min(0.99, done / total);
    return (
      <div className="mt-3 space-y-1">
        <div className="tabular flex items-center justify-between gap-2 font-mono text-[10px] text-ink-mid">
          <span>
            썸네일 {done}/{total} · {elapsed.toFixed(0)}초
          </span>
          <span>{Math.floor(ratio * 100)}%</span>
        </div>
        <div
          className="h-1 w-full overflow-hidden rounded-full bg-line-soft"
          role="progressbar"
          aria-label="썸네일 생성 진행률"
          aria-valuenow={done}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuetext={`${done} / ${total}`}
        >
          {/* 이미지 생성은 시장·상태와 무관한 작업이라 차트 계열 색을 쓴다. */}
          <div
            className="h-full bg-chart-1 transition-[width] duration-300 ease-out-expo"
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
        <p className="text-[10px] text-ink-mid">gpt-image-2는 최대 10분 걸릴 수 있어요.</p>
      </div>
    );
  }

  // 진척도 계산:
  // - 실제 토큰 기반이 가장 정확. estimatedTotal=5000 기준.
  // - 토큰이 아직 안 흘러왔을 때만 시간 기반(0~50초 → 0~30%)으로 살짝 채움.
  const tokenRatio = creating.outputTokens / creating.estimatedTotal;
  const initialTimeRatio = creating.outputTokens === 0 ? Math.min(0.3, elapsed / 50) : 0;
  // 실측 토큰 비율을 우선시. 95% 이상은 토큰이 진짜 도달했을 때만.
  const displayRatio = Math.min(0.99, Math.max(initialTimeRatio, tokenRatio));

  // 토큰/초 — 정상 30~50, 10 미만이면 stalled
  const tokensPerSecond = elapsed > 1 ? creating.outputTokens / elapsed : 0;

  // stall 감지: 마지막 토큰 이후 15초 이상 침묵 OR 30초+에 토큰 0
  const stalled =
    (creating.outputTokens > 0 && sinceLastToken > 15) ||
    (creating.outputTokens === 0 && elapsed > 30);

  // 매우 느림: tps < 10 (보통 30~50)
  const verySlow = creating.outputTokens > 100 && tokensPerSecond < 10 && elapsed > 20;

  return (
    <div className="mt-3 space-y-1">
      <div className="tabular flex items-center justify-between gap-2 font-mono text-[10px] text-ink-mid">
        <span>
          {elapsed.toFixed(0)}초
          {creating.outputTokens > 0 && (
            <>
              {" · "}
              {creating.outputTokens.toLocaleString()}토큰
              {tokensPerSecond > 0 && <span className="ml-1">({tokensPerSecond.toFixed(0)} tps)</span>}
            </>
          )}
        </span>
        <span>{Math.floor(displayRatio * 100)}%</span>
      </div>
      <div
        className="h-1 w-full overflow-hidden rounded-full bg-line-soft"
        role="progressbar"
        aria-label="초안 생성 진행률"
        aria-valuenow={Math.floor(displayRatio * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={`${Math.floor(displayRatio * 100)}% · ${elapsed.toFixed(0)}초 경과`}
      >
        {/* 막대 색이 **상태를 나른다**: 정상은 차트 계열, 느림은 warn, 멈춤은 fail.
            아래 경고 문구가 같은 정보를 글로도 주므로 색에만 의존하지 않는다. */}
        <div
          className={cn(
            "h-full transition-[width] duration-300 ease-out-expo",
            stalled ? "bg-fail" : verySlow ? "bg-warn" : "bg-chart-3"
          )}
          style={{ width: `${displayRatio * 100}%` }}
        />
      </div>
      {(stalled || verySlow) && (
        // 멈춘 건 사용자가 조치해야 하는 상황이라 `role="alert"`로 알린다. 느린 것은
        // 기다리면 끝나므로 `status`(공손한 알림)로 둔다 — alert는 진행 중 화면에서
        // 반복 발화하면 방해가 된다.
        <p
          className={cn("text-[10px]", stalled ? "text-fail-fg" : "text-warn-fg")}
          role={stalled ? "alert" : "status"}
        >
          {stalled
            ? `응답이 ${sinceLastToken.toFixed(0)}초간 멈췄어요. Bedrock 부하 가능성. 취소 후 재시도하거나 좀 더 기다려보세요.`
            : "Bedrock 응답이 평소보다 느립니다 (정상 30~50 tps). 그대로 기다려도 되고 취소 후 재시도해도 됩니다."}
        </p>
      )}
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
  // 생성 중 상태 — 같은 자리에서 [취소] 버튼으로 변신
  const isWorking =
    creating !== null || topic.status === "drafting" || topic.status === "thumbnailing";
  if (isWorking) {
    const phase: "drafting" | "thumbnailing" =
      creating?.phase ?? (topic.status === "thumbnailing" ? "thumbnailing" : "drafting");
    const label = phase === "thumbnailing" ? "썸네일 생성 중…" : "초안 작성 중…";
    return (
      // 진행 중 버튼은 `secondary`로 두고 **호버에서만 fail 색으로 바꾼다.** 평상시에도
      // 빨강이면 "이미 실패한 작업"으로 읽힌다(같은 함정을 neighbors/RunButton에서
      // 고쳤다 — Tailwind는 hover 변형을 base 뒤에 출력하므로 무조건 덮인다).
      <Button
        variant="secondary"
        onClick={onCancel}
        className="group/cancel hover:bg-fail/15 hover:text-fail-fg"
        title="클릭하면 취소"
      >
        <Sparkles className="h-3 w-3 animate-pulse group-hover/cancel:hidden" aria-hidden="true" />
        <Square className="hidden h-3 w-3 group-hover/cancel:block" aria-hidden="true" />
        <span className="group-hover/cancel:hidden">{label}</span>
        <span className="hidden group-hover/cancel:inline">취소</span>
      </Button>
    );
  }

  if (topic.status === "queued") {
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
      <Link href={`/edit/${topic.draft_id}`} className={buttonClass()}>
        <Pencil className="h-3 w-3" aria-hidden="true" /> 검토하기
      </Link>
    );
  }

  if (topic.status === "review_done" && topic.draft_id) {
    return (
      <div className="flex items-center gap-1.5">
        {topic.schedule_status === "failed" && (
          <Badge tone="fail">예약 등록 재시도 필요</Badge>
        )}
        <Link href={`/edit/${topic.draft_id}`} className={buttonClass("success")}>
          <Pencil className="h-3 w-3" aria-hidden="true" /> 다시 검토
        </Link>
      </div>
    );
  }

  if (topic.status === "scheduled" && topic.draft_id) {
    return (
      <div className="flex items-center gap-1.5">
        {/* 되돌리기는 예약을 취소하는 되돌리기 어려운 동작이지만 `danger`를 쓰지 않는다
            — 이 카드에서 빨강은 이미 "예약 실패"를 뜻한다(위 배지). `outline`으로 두고
            문구가 동작을 설명하게 한다. */}
        <Button variant="outline" onClick={onRevertScheduled}>
          검토 완료로 되돌리기
        </Button>
        <Link href={`/edit/${topic.draft_id}`} className={buttonClass("ghost")}>
          <ExternalLink className="h-3 w-3" aria-hidden="true" /> 초안 보기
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

  return null;
}
