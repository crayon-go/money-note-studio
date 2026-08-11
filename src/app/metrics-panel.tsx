"use client";

import { useEffect, useState } from "react";
import { BarChart3, RefreshCw, ExternalLink, Heart, MessageSquare } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { StatTile } from "@/components/ui/stat-tile";
import { TrendLineChart } from "@/components/charts/trend-line-chart";

interface TopPost {
  draftId: number;
  topicId: number | null;
  title: string | null;
  category: string | null;
  keyword: string | null;
  naverPostUrl: string | null;
  sympathyCount: number | null;
  commentCount: number | null;
  measuredDate: string;
}
interface KeywordStat {
  keyword: string;
  posts: number;
  totalSympathy: number;
  totalComment: number;
  avgSympathy: number;
  avgComment: number;
}
interface CategoryStat {
  category: string;
  posts: number;
  totalSympathy: number;
  totalComment: number;
  avgSympathy: number;
  avgComment: number;
}
interface MetricsSummary {
  topPosts: TopPost[];
  totalSympathy: number;
  totalComment: number;
  measuredPosts: number;
  lastMeasuredDate: string | null;
  lastMeasuredAt: string | null;
  collectionStatus: {
    latestStatus: string;
    latestMessage: string | null;
    latestAt: string | null;
    recentFailures: number;
    publishedWithUrl: number;
  };
  creatorAdvisorLatest: CreatorAdvisorSnapshot | null;
  creatorAdvisorDetail: {
    latestDaily: { date: string; views: number | null; visits: number | null; visitors: number | null; avgDuration: number | null } | null;
    dailyMetrics: { date: string; views: number | null; visits: number | null; visitors: number | null; avgDuration: number | null }[];
    avgViews7d: number;
    avgDuration7d: number | null;
    topReferrers: { referrerDomain: string; isSearchEngine: boolean; ratio: number | null }[];
    trendKeywords: { query: string; rank: number | null; rankChange: number | null; ratio: number | null }[];
  };
  articleMetricsCoverage: { posts: number; rows: number };
  byCategory: CategoryStat[];
  byKeyword: KeywordStat[];
}

interface CreatorAdvisorSnapshot {
  id?: number;
  ok: boolean;
  fetchedAt: string;
  todayViews: number | null;
  todaySearchInflow: number | null;
  yesterdayViews: number | null;
  yesterdayVisitors: number | null;
  yesterdayEstimatedRevenue: number | null;
  topContents: { rank: number; title: string; views: number | null }[];
  message?: string;
  savedId?: number | null;
  latest?: CreatorAdvisorSnapshot | null;
}

// 추이 차트를 그리는 최소 데이터 개수. 3개 이하를 잇는 선은 추세가 아니라 노이즈라
// StatTile로 현재값만 보여주는 게 정확하다(MASTER.md 차트 규칙).
const MIN_CHART_POINTS = 4;

function subCategory(category: string | null): string {
  if (!category) return "-";
  const idx = category.indexOf("::");
  return idx >= 0 ? category.slice(idx + 2) : category;
}

// 발행 글 성과 인사이트 패널 — 유입의 선행지표(공감·댓글)를 보여준다.
// '수집'을 누르면 발행 글을 순회하며 최신 공감·댓글을 재측정한다(Playwright, 글당 ~5초).
export function MetricsPanel() {
  const [summary, setSummary] = useState<MetricsSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [collecting, setCollecting] = useState(false);
  const [advisor, setAdvisor] = useState<CreatorAdvisorSnapshot | null>(null);
  const [advisorLoading, setAdvisorLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function loadSummary() {
    setLoading(true);
    try {
      const res = await fetch("/api/metrics/collect", { cache: "no-store" });
      if (res.ok) setSummary((await res.json()) as MetricsSummary);
    } catch {
      // 무시
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(loadSummary, 0);
    return () => window.clearTimeout(timer);
  }, []);

  async function loadAdvisor() {
    setAdvisorLoading(true);
    try {
      const res = await fetch("/api/metrics/creator-advisor", { cache: "no-store" });
      const data = (await res.json()) as CreatorAdvisorSnapshot;
      setAdvisor(data);
    } catch (err) {
      setAdvisor({
        ok: false,
        fetchedAt: new Date().toISOString(),
        todayViews: null,
        todaySearchInflow: null,
        yesterdayViews: null,
        yesterdayVisitors: null,
        yesterdayEstimatedRevenue: null,
        topContents: [],
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setAdvisorLoading(false);
    }
  }

  async function collect(limit?: number) {
    if (collecting) return;
    setCollecting(true);
    setNotice(limit ? `미측정/오래된 글 ${limit}건을 우선 수집하는 중입니다…` : "발행 글 전체의 공감·댓글을 수집하는 중입니다… (글 수에 따라 수 분 소요)");
    try {
      const res = await fetch("/api/metrics/collect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(limit ? { limit } : {}),
      });
      const data = (await res.json()) as { measured?: number; failed?: number; summary?: MetricsSummary; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.summary) setSummary(data.summary);
      setNotice(`수집 완료 — 측정 ${data.measured ?? 0}건, 실패 ${data.failed ?? 0}건`);
    } catch (err) {
      setNotice(`수집 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCollecting(false);
    }
  }

  const hasData = summary && summary.topPosts.length > 0;
  const visibleAdvisor = advisor?.ok ? advisor : summary?.creatorAdvisorLatest ?? null;
  const coverage = summary?.collectionStatus.publishedWithUrl
    ? Math.round((summary.measuredPosts / summary.collectionStatus.publishedWithUrl) * 100)
    : 0;
  const detail = summary?.creatorAdvisorDetail;
  const dailyRows = detail?.dailyMetrics ?? [];

  return (
    <Card>
      <CardHeader className="pb-4">
        <div className="flex min-w-0 items-start gap-3">
          <div className="rounded-lg bg-raised p-2 text-ink-mid">
            <BarChart3 className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <CardTitle>성과 인사이트</CardTitle>
            <CardDescription>공감·댓글·조회 흐름으로 반응 좋은 주제를 확인합니다.</CardDescription>
          </div>
        </div>
        {/* 버튼 세 개를 한 묶음으로 모은다. 전에는 `CardHeader`의 직계 자식이 세 개라
            (제목 · 수집 버튼 2개 · 통계 조회 1개) `justify-between`이 셋을 벌려 놓아
            "통계 조회"만 다른 줄로 떨어져 나갔다. */}
        <div className="flex shrink-0 flex-wrap gap-1.5">
          <Button
            onClick={() => collect(10)}
            disabled={collecting}
            variant="outline"
            title="미측정/오래된 글 10건 우선 수집"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", collecting && "animate-spin")} aria-hidden="true" />
            {collecting ? "수집 중..." : "빠른 수집"}
          </Button>
          <Button
            onClick={() => collect()}
            disabled={collecting}
            variant="outline"
            title="발행 글 전체 공감·댓글 수집"
          >
            전체 수집
          </Button>
          <Button
            onClick={loadAdvisor}
            disabled={advisorLoading}
            variant="success"
            title="Creator Advisor 주요 지표 조회"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", advisorLoading && "animate-spin")} aria-hidden="true" />
            {advisorLoading ? "조회 중..." : "통계 조회"}
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {visibleAdvisor && <CreatorAdvisorBox snapshot={visibleAdvisor} cached={!advisor?.ok} />}
        {advisor && !advisor.ok && <CreatorAdvisorBox snapshot={advisor} />}

        {summary && (
          <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {/* 커버리지가 낮으면 아래 순위·평균이 표본 부족으로 흔들린다. 그래서 절반
                미만이면 `warn`으로 올려 "숫자를 믿기 전에 수집을 더 하라"고 알린다. */}
            <StatTile
              label="측정 글"
              value={`${summary.measuredPosts}/${summary.collectionStatus.publishedWithUrl}`}
              description={`커버리지 ${coverage}%`}
              tone={summary.collectionStatus.publishedWithUrl > 0 && coverage < 50 ? "warn" : "neutral"}
            />
            {/* 공감·댓글은 **시장 수치가 아니다.** 늘어난 게 좋은 값이라 `ok`(초록)를 주고
                싶어지지만, 초록은 이 팔레트에서 시스템 상태 전용이고 빨강/파랑은 시장
                방향이다. 방향도 상태도 아닌 값이라 `neutral`로 둔다. */}
            <StatTile
              label="총 공감"
              value={summary.totalSympathy.toLocaleString()}
              description="최신 측정 기준"
              icon={Heart}
            />
            <StatTile
              label="총 댓글"
              value={summary.totalComment.toLocaleString()}
              description="최신 측정 기준"
              icon={MessageSquare}
            />
            <StatTile
              label="글별 상세"
              value={`${summary.articleMetricsCoverage.posts}글`}
              description={`${summary.articleMetricsCoverage.rows}개 일자`}
            />
          </div>
        )}

        {detail?.latestDaily && (
          <div className="mb-4 rounded-xl border border-line bg-raised p-3">
            <div className="mb-2 text-sm font-bold text-ink">저장된 상세 지표</div>
            <div className="grid gap-2 sm:grid-cols-4">
              <StatTile label="최근 조회수" value={String(detail.latestDaily.views ?? "-")} description={detail.latestDaily.date} />
              <StatTile label="7일 평균 조회" value={String(detail.avgViews7d)} description="Creator Advisor" />
              <StatTile label="평균 사용시간" value={formatDuration(detail.avgDuration7d)} description="최근 7일 평균" />
              <StatTile
                label="상위 유입"
                value={detail.topReferrers[0]?.referrerDomain ?? "-"}
                description={ratioLabel(detail.topReferrers[0]?.ratio)}
              />
            </div>
            {detail.trendKeywords.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {detail.trendKeywords.slice(0, 10).map((item) => (
                  <Badge key={item.query} tone="info" className="tabular rounded-md">
                    {item.rank ?? "-"}위 {item.query}
                  </Badge>
                ))}
              </div>
            )}
            {dailyRows.length >= MIN_CHART_POINTS ? (
              // 조회수와 사용시간을 **한 차트에 겹치지 않는다** — 단위가 건수와 초라
              // 같은 Y축에 놓으면 한쪽이 바닥에 붙는다. 두 차트로 나란히 둔다.
              <div className="mt-3 grid gap-3 lg:grid-cols-2">
                <div>
                  <div className="mb-1 text-xs font-bold text-ink-mid">조회수 추이</div>
                  <TrendLineChart
                    data={dailyRows.map((row) => ({ date: shortDate(row.date), views: row.views ?? 0 }))}
                    series={[{ key: "views", label: "조회수", color: "var(--color-chart-1)" }]}
                    xKey="date"
                    height={160}
                  />
                </div>
                <div>
                  <div className="mb-1 text-xs font-bold text-ink-mid">평균 사용시간 (초)</div>
                  <TrendLineChart
                    data={dailyRows.map((row) => ({ date: shortDate(row.date), duration: Math.round(row.avgDuration ?? 0) }))}
                    // 두 번째 계열은 파선으로 구분한다 — 차트가 나뉘어 있어도 색만으로
                    // 구분하는 습관을 남기면 한 차트에 합칠 때 그대로 새어 나간다.
                    series={[{ key: "duration", label: "평균 사용시간", color: "var(--color-chart-3)", dash: "4 3" }]}
                    xKey="date"
                    height={160}
                    unit="초"
                  />
                </div>
              </div>
            ) : (
              dailyRows.length > 0 && (
                <p className="mt-3 text-[11px] text-ink-mid">
                  추이 차트는 {MIN_CHART_POINTS}일 이상 쌓이면 표시됩니다 (현재 {dailyRows.length}일).
                </p>
              )
            )}
          </div>
        )}

        {notice && (
          // 수집 실패도 이 한 줄로 나오므로 `role="status"`를 준다. `alert`가 아닌 이유는
          // 성공 문구와 자리를 공유하기 때문이다 — 성공마다 스크린리더를 끊을 이유가 없다.
          <p className="mb-3 rounded-md bg-raised px-3 py-2 text-xs text-ink-mid" role="status" aria-live="polite">
            {notice}
          </p>
        )}

        {!hasData ? (
          <EmptyState
            icon={BarChart3}
            title={loading ? "불러오는 중…" : "수집된 성과가 없습니다"}
            description={
              loading
                ? undefined
                : "공감·댓글은 발행한 글을 직접 방문해 읽어옵니다. 위의 '빠른 수집'을 눌러 최근 글부터 측정하세요."
            }
          />
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {/* 합계 + 성과 TOP 글 */}
            <div>
              <div className="mb-2 flex gap-4 text-xs text-ink-mid">
                <span className="inline-flex items-center gap-1">
                  <Heart className="h-3.5 w-3.5 text-chart-2" aria-hidden="true" /> 총 공감{" "}
                  <span className="tabular font-mono text-ink">{summary!.totalSympathy.toLocaleString()}</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <MessageSquare className="h-3.5 w-3.5 text-chart-1" aria-hidden="true" /> 총 댓글{" "}
                  <span className="tabular font-mono text-ink">{summary!.totalComment.toLocaleString()}</span>
                </span>
              </div>
              <div className="space-y-1.5">
                {summary!.topPosts.slice(0, 8).map((p) => (
                  <div
                    key={p.draftId}
                    className="flex items-center justify-between gap-2 rounded-md bg-raised px-2.5 py-1.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-ink">{p.title ?? `초안 ${p.draftId}`}</div>
                      <div className="truncate text-[10px] text-ink-mid">
                        {subCategory(p.category)}
                        {p.keyword ? ` · ${p.keyword}` : ""}
                      </div>
                    </div>
                    <div className="tabular flex shrink-0 items-center gap-2 font-mono text-[11px]">
                      <span className="inline-flex items-center gap-0.5 text-chart-2">
                        <Heart className="h-3 w-3" aria-hidden="true" />
                        {p.sympathyCount ?? 0}
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-chart-1">
                        <MessageSquare className="h-3 w-3" aria-hidden="true" />
                        {p.commentCount ?? 0}
                      </span>
                      {p.naverPostUrl && (
                        <a
                          href={p.naverPostUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-ink-mid transition-colors duration-150 hover:text-ink"
                          aria-label={`${p.title ?? `초안 ${p.draftId}`} 네이버에서 열기`}
                        >
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* 성과 좋은 키워드 + 카테고리별 */}
            <div className="space-y-3">
              {summary!.byKeyword.length > 0 && (
                <div>
                  <div className="mb-1.5 text-[11px] font-semibold text-ink-mid">
                    성과 좋은 키워드 (평균 공감 순 — 주제 추천에 자동 반영)
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {summary!.byKeyword.slice(0, 12).map((k) => (
                      // ♥·💬 이모지를 lucide 아이콘으로 바꿨다(AGENTS.md: 이모지를 아이콘으로
                      // 쓰지 않는다). 이모지는 폰트마다 폭이 달라 뱃지 줄이 들쭉날쭉해지고
                      // 스크린리더가 "검은 하트 모양"으로 읽는다.
                      <span
                        key={k.keyword}
                        className="inline-flex items-center gap-1 rounded bg-raised px-2 py-0.5 text-[11px] text-ink"
                      >
                        {k.keyword}
                        <span className="tabular inline-flex items-center gap-0.5 font-mono text-chart-2">
                          <Heart className="h-2.5 w-2.5" aria-hidden="true" />
                          {k.avgSympathy}
                        </span>
                        <span className="tabular inline-flex items-center gap-0.5 font-mono text-chart-1">
                          <MessageSquare className="h-2.5 w-2.5" aria-hidden="true" />
                          {k.avgComment}
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {summary!.byCategory.length > 0 && (
                <div>
                  <div className="mb-1.5 text-[11px] font-semibold text-ink-mid">카테고리별 평균</div>
                  <div className="space-y-1">
                    {summary!.byCategory.map((c) => (
                      <div key={c.category} className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="min-w-0 truncate text-ink">
                          {subCategory(c.category)} <span className="tabular font-mono text-ink-mid">({c.posts})</span>
                        </span>
                        <span className="tabular flex shrink-0 items-center gap-2 font-mono text-ink-mid">
                          <span className="inline-flex items-center gap-0.5">
                            <Heart className="h-2.5 w-2.5" aria-hidden="true" />
                            {c.avgSympathy}
                          </span>
                          <span className="inline-flex items-center gap-0.5">
                            <MessageSquare className="h-2.5 w-2.5" aria-hidden="true" />
                            {c.avgComment}
                          </span>
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function CreatorAdvisorBox({ snapshot, cached = false }: { snapshot: CreatorAdvisorSnapshot; cached?: boolean }) {
  if (!snapshot.ok) {
    // 조회 실패는 `fail`이 아니라 `warn`이다 — Creator Advisor는 세션이 만료되면 실패하고
    // 그건 이 패널의 나머지 기능(공감·댓글 수집)을 막지 않는다. 다만 사용자가 조치해야
    // 하는 상황이라 `role="alert"`로 알린다(버튼을 누른 직후에만 나타난다).
    return (
      <div
        className="mb-4 rounded-xl border border-warn/40 bg-warn/10 px-3 py-3 text-sm text-warn-fg"
        role="alert"
      >
        Creator Advisor 조회 실패: {snapshot.message ?? "알 수 없는 오류"}
      </div>
    );
  }
  return (
    <div className="mb-4 rounded-xl border border-ok/40 bg-ok/10 p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-sm font-bold text-ink">
          Creator Advisor 주요 지표
          {/* "저장됨"은 **실시간이 아니라는 경고**다. 회색 소문자로 두면 그냥 장식으로
              읽혀서, 며칠 지난 값을 오늘 값으로 착각한다. */}
          {cached && <Badge tone="warn">저장된 값</Badge>}
        </div>
        <div className="tabular font-mono text-[11px] text-ink-mid">
          {new Date(snapshot.fetchedAt).toLocaleString()}
        </div>
      </div>
      <div className="grid gap-2 sm:grid-cols-4">
        <StatTile label="오늘 조회수" value={String(snapshot.todayViews ?? "-")} description="실시간" />
        <StatTile label="오늘 검색 유입" value={String(snapshot.todaySearchInflow ?? "-")} description="실시간" />
        <StatTile
          label="어제 조회수"
          value={String(snapshot.yesterdayViews ?? "-")}
          description={`순방문 ${snapshot.yesterdayVisitors ?? "-"}`}
        />
        <StatTile
          label="어제 예상수익"
          value={`${snapshot.yesterdayEstimatedRevenue ?? "-"}원`}
          description="Creator Advisor"
        />
      </div>
      {snapshot.topContents.length > 0 && (
        <div className="mt-3 grid gap-1.5">
          {snapshot.topContents.slice(0, 5).map((item) => (
            <div
              key={`${item.rank}-${item.title}`}
              className="flex items-center justify-between gap-2 rounded-lg bg-surface px-2.5 py-1.5 text-xs"
            >
              <span className="min-w-0 truncate text-ink">
                <span className="tabular font-mono text-ink-mid">{item.rank}위</span> {item.title}
              </span>
              <span className="tabular shrink-0 font-mono text-ink-mid">조회 {item.views ?? "-"}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function shortDate(date: string): string {
  const [, , m, d] = date.match(/^(\d{4})-(\d{2})-(\d{2})$/) ?? [];
  return m && d ? `${Number(m)}/${Number(d)}` : date;
}

function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null) return "-";
  const min = Math.floor(seconds / 60);
  const sec = Math.round(seconds % 60);
  return min > 0 ? `${min}m ${sec}s` : `${sec}s`;
}

function ratioLabel(ratio: number | null | undefined): string {
  if (ratio == null) return "비율 없음";
  return `${Math.round(ratio * 100)}%`;
}
