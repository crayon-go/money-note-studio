import { AlertTriangle, CalendarClock, CheckCircle2, FileEdit, Send } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { StatTile } from "@/components/ui/stat-tile";
import type { TopicClusterSummary, TopicRow } from "./types";
import type { LucideIcon } from "lucide-react";
import { workflowOf } from "./topic-utils";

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
      description: "현재 원고·근거·이미지를 확인할 글",
      tone: "info",
      icon: FileEdit,
    },
    {
      label: "예약 대기",
      value: count((topic) => workflowOf(topic).state === "ready"),
      description: "검토 완료 상태이며 현재 검사를 통과한 글",
      tone: "ok",
      icon: Send,
    },
    {
      label: "예약 현황",
      value: count((topic) => topic.status === "scheduled"),
      description: `대기 ${count((t) => t.status === "scheduled" && t.schedule_status === "pending")} · 등록 중 ${count((t) => t.status === "scheduled" && t.schedule_status === "processing")} · 등록됨 ${count((t) => t.status === "scheduled" && t.schedule_status === "submitted")} · 미확인 ${count((t) => t.status === "scheduled" && t.schedule_status === "submitted_unverified")} · 실패 ${count((t) => t.status === "scheduled" && t.schedule_status === "failed")} · 상태 미확인 ${count((t) => t.status === "scheduled" && !["pending", "processing", "submitted", "submitted_unverified", "failed"].includes(t.schedule_status ?? ""))}`,
      tone: "neutral",
      icon: CalendarClock,
    },
    {
      label: "확인 필요",
      value: count(
        (topic) =>
          ["held", "unknown", "failed", "submitted_unverified"].includes(workflowOf(topic).state)
      ),
      description: "원고 보류·등록 실패·현재 상태 미확인",
      tone: "fail",
      icon: AlertTriangle,
    },
    {
      label: "발행 완료",
      value: count((topic) => topic.status === "published"),
      description: "관련글 링크 후보",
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

export function TopicClusterMap({ clusters }: { clusters: TopicClusterSummary[] }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <div>
          <CardTitle>주제 클러스터 맵</CardTitle>
          <CardDescription>소재군별로 주제가 어느 단계에 몇 개 있는지 봅니다. 몰린 곳과 빈 곳을 찾는 표입니다.</CardDescription>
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
                <div className="mb-2 min-w-0">
                  <div className="truncate text-base font-black text-ink">{cluster.cluster}</div>
                  <div className="tabular mt-1 text-[11px] text-ink-mid">
                    글 {cluster.posts} · 발행 {cluster.published} · 예약 {cluster.scheduled} · 대기{" "}
                    {cluster.queued + cluster.review}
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
