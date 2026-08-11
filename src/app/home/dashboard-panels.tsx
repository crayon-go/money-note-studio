import { AlertTriangle, CalendarClock, CheckCircle2, FileEdit, Send } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { StatTile } from "@/components/ui/stat-tile";
import { cn } from "@/lib/utils";
import type { InflowKeywordOpportunity, TopicClusterSummary, TopicRow } from "./types";
import type { LucideIcon } from "lucide-react";

// 톤 이름이 색이 아니라 **의미**다(`emerald`가 아니라 `ok`). 한국 금융 관례에서 빨강이
// "실패"와 "상승" 두 뜻을 갖게 되면서 색 이름이 호출부에서 거짓말을 하기 시작했다
// (globals.css 시장 색 주석 · badge.tsx 톤 주석).
interface DashboardStat {
  label: string;
  value: number;
  description: string;
  tone: "ok" | "info" | "warn" | "fail" | "neutral";
  icon: LucideIcon;
}

export function buildDashboardStats(topics: TopicRow[]): DashboardStat[] {
  const count = (predicate: (topic: TopicRow) => boolean) => topics.filter(predicate).length;
  return [
    {
      label: "검토 필요",
      value: count((topic) => topic.status === "review"),
      description: "품질 확인 후 예약 대기로 넘길 글",
      tone: "info",
      icon: FileEdit,
    },
    {
      label: "예약 대기",
      value: count((topic) => topic.status === "review_done"),
      description: "예약 등록 버튼의 대상",
      tone: "ok",
      icon: Send,
    },
    {
      label: "예약됨",
      value: count((topic) => topic.status === "scheduled"),
      description: "네이버 예약 등록 완료",
      tone: "warn",
      icon: CalendarClock,
    },
    {
      label: "확인 필요",
      value: count(
        (topic) =>
          topic.schedule_status === "failed" || topic.schedule_status === "submitted_unverified"
      ),
      description: "실패 또는 URL 확인이 필요한 글",
      tone: "fail",
      icon: AlertTriangle,
    },
    {
      label: "발행 완료",
      value: count((topic) => topic.status === "published"),
      description: "성과 수집과 내부 링크 후보",
      tone: "neutral",
      icon: CheckCircle2,
    },
  ];
}

export function DashboardSummary({ stats }: { stats: DashboardStat[] }) {
  return (
    <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
      {stats.map((stat) => (
        <StatTile
          key={stat.label}
          label={stat.label}
          value={stat.value}
          unit="건"
          description={stat.description}
          tone={stat.tone}
          icon={stat.icon}
        />
      ))}
    </section>
  );
}

function clusterBadgeTone(recommendation: TopicClusterSummary["recommendation"]): "ok" | "warn" | "neutral" {
  if (recommendation === "expand") return "ok";
  if (recommendation === "watch") return "warn";
  return "neutral";
}

function clusterRecommendationLabel(recommendation: TopicClusterSummary["recommendation"]): string {
  if (recommendation === "expand") return "확장 추천";
  if (recommendation === "watch") return "관찰 필요";
  return "유지";
}

export function TopicClusterMap({ clusters }: { clusters: TopicClusterSummary[] }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <div>
          <CardTitle>주제 클러스터 맵</CardTitle>
          <CardDescription>소재군별 글 수와 반응을 보고 다음 확장 방향을 판단합니다.</CardDescription>
        </div>
        <Badge tone="neutral">{clusters.length}개</Badge>
      </CardHeader>
      <CardContent>
        {clusters.length === 0 ? (
          <EmptyState
            title="아직 클러스터 데이터가 없습니다"
            description="주제가 쌓이면 소재군이 자동으로 묶입니다. 먼저 새 주제를 추천받고 초안을 만들어보세요."
          />
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {clusters.slice(0, 12).map((cluster) => (
              <div key={cluster.cluster} className="rounded-xl border border-line bg-raised p-3">
                <div className="mb-2 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-base font-black text-ink">{cluster.cluster}</div>
                    <div className="tabular mt-1 text-[11px] text-ink-mid">
                      글 {cluster.posts} · 발행 {cluster.published} · 예약 {cluster.scheduled} · 대기{" "}
                      {cluster.queued + cluster.review}
                    </div>
                  </div>
                  <Badge tone={clusterBadgeTone(cluster.recommendation)}>
                    {clusterRecommendationLabel(cluster.recommendation)}
                  </Badge>
                </div>
                <div className="mb-2 grid grid-cols-2 gap-2 text-[11px]">
                  {/* 공감·댓글은 **시장 수치가 아니다.** 그래서 up/down 색(빨강·파랑)을 쓰지
                      않고 차트 계열 색을 쓴다 — 여기 빨강을 쓰면 "상승"으로 읽힌다. */}
                  <div className="rounded-lg bg-surface px-2 py-1.5">
                    <div className="text-ink-mid">평균 공감</div>
                    <div className="tabular font-mono font-bold text-chart-2">{cluster.avgSympathy}</div>
                  </div>
                  <div className="rounded-lg bg-surface px-2 py-1.5">
                    <div className="text-ink-mid">평균 댓글</div>
                    <div className="tabular font-mono font-bold text-chart-1">{cluster.avgComment}</div>
                  </div>
                </div>
                <div className="space-y-1">
                  {cluster.sampleTitles.map((title) => (
                    <div key={title} className="truncate rounded bg-surface px-2 py-1 text-[11px] text-ink-mid">
                      {title}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function rankChangeLabel(value: number | null): string {
  if (value == null) return "신규";
  if (value > 0) return `+${value}`;
  return String(value);
}

export function InflowOpportunityPanel({ opportunities }: { opportunities: InflowKeywordOpportunity[] }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <div>
          <CardTitle>유입검색어 기회</CardTitle>
          <CardDescription>Creator Advisor 유입검색어 중 지금 주제로 확장하기 좋은 검색어입니다.</CardDescription>
        </div>
        <Badge tone={opportunities.length > 0 ? "info" : "neutral"}>{opportunities.length}개</Badge>
      </CardHeader>
      <CardContent>
        {opportunities.length === 0 ? (
          <EmptyState
            title="저장된 유입검색어가 없습니다"
            // 이 패널은 **내 블로그로 들어온 검색어**라 글이 쌓인 뒤에야 값이 나온다.
            // 초기에 비어 있는 게 정상이므로 오류처럼 보이지 않게 이유를 적는다.
            description="내 블로그에 들어온 검색어를 모으는 패널이라, 발행 글이 쌓인 뒤부터 값이 생깁니다. 아래 성과 패널에서 통계 조회를 먼저 실행하세요."
          />
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {opportunities.slice(0, 8).map((item) => (
              <div key={item.query} className="rounded-xl border border-info/30 bg-info/5 p-3">
                <div className="mb-2 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-base font-black text-ink">{item.query}</div>
                    <div className="mt-1 text-[11px] leading-relaxed text-ink-mid">{item.reason}</div>
                  </div>
                  <Badge tone="info" className="tabular font-mono">
                    {item.score}
                  </Badge>
                </div>
                <div className="mb-2 flex flex-wrap gap-1.5">
                  <Badge tone="neutral" className="tabular">
                    {item.rank ?? "-"}위
                  </Badge>
                  <Badge tone={item.rankChange == null || item.rankChange > 0 ? "ok" : "neutral"}>
                    {rankChangeLabel(item.rankChange)}
                  </Badge>
                  <Badge tone={item.existingTopics === 0 ? "ok" : "warn"}>
                    {item.existingTopics === 0 ? "미작성" : `관련 ${item.existingTopics}`}
                  </Badge>
                </div>
                {item.suggestedAngles.length > 0 && (
                  <div className="space-y-1 text-[11px] leading-relaxed text-ink-mid">
                    {item.suggestedAngles.slice(0, 2).map((angle) => (
                      <div key={angle} className={cn("truncate")}>
                        · {angle}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
