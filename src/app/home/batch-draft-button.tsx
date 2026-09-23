import { Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function BatchDraftButton({
  selectedCount,
  progress,
  onRun,
  onClear,
}: {
  selectedCount: number;
  progress: { running: boolean; total: number; done: number; failed?: number; held?: number; currentTitle?: string } | null;
  onRun: () => void;
  onClear: () => void;
}) {
  const running = progress?.running ?? false;
  const label = running
    ? `생성 중 ${progress?.done ?? 0}/${progress?.total ?? 0}` +
      ((progress?.failed ?? 0) > 0 ? ` (실패 ${progress?.failed})` : "") +
      ((progress?.held ?? 0) > 0 ? ` (확인 보류 ${progress?.held})` : "")
    : `선택 생성 (${selectedCount})`;

  return (
    <div className="relative flex items-center gap-1">
      <Button
        onClick={onRun}
        disabled={running || selectedCount === 0}
        title="선택한 대기 주제를 순차 생성"
      >
        <Sparkles className={cn("h-3.5 w-3.5", running && "animate-pulse")} aria-hidden="true" />
        {label}
      </Button>
      {!running && selectedCount > 0 && (
        <Button
          variant="ghost"
          onClick={onClear}
          aria-label="일괄 생성 선택 해제"
          title="선택 해제"
          className="w-8 px-0"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      )}
      {running && progress?.currentTitle && (
        // 진행 상황 팝오버. `overlay`를 쓰는 이유는 이게 카드 위에 뜨는 부유 레이어라서다
        // — `surface`로 두면 뒤쪽 카드와 같은 톤이라 경계가 사라진다.
        <div
          className="absolute top-full right-0 z-30 mt-1 w-72 rounded-lg border border-line bg-overlay p-2 text-[11px] shadow-lg"
          role="status"
          aria-live="polite"
        >
          <div className="truncate font-semibold text-ink">생성 중: {progress.currentTitle}</div>
          <div className="mt-0.5 text-ink-mid">원문 확인 후 작성·제목 선정·이미지 준비로 진행합니다. 해결되지 않은 문제는 해당 글만 이유와 함께 보류합니다.</div>
        </div>
      )}
    </div>
  );
}
