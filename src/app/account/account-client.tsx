"use client";

import { useCallback, useState } from "react";
import {
  Activity,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DataTable, type Column } from "@/components/ui/data-table";
import { EmptyState } from "@/components/ui/empty-state";
import { StatTile } from "@/components/ui/stat-tile";
import { cn } from "@/lib/utils";
import type {
  AccountActivity,
  AccountEventKind,
  AccountEventRow,
  AccountEventSummary,
} from "@/lib/account-events";
import { useNaverCredentials } from "../use-naver-credentials";

export interface AccountPayload {
  events: AccountEventRow[];
  summary: AccountEventSummary;
  activity: AccountActivity;
  hold: { detectedAt: number; state: string; message: string; operation: string | null } | null;
  latestProtection: AccountEventRow | null;
}

// 종류 라벨. **영어 키를 화면에 그대로 쓰지 않는다** — 이 화면은 사고가 난 뒤에 읽는
// 화면이라, 읽는 사람이 코드를 열어보지 않아도 무슨 사건인지 알아야 한다.
const KIND_LABEL: Record<AccountEventKind, string> = {
  login: "로그인",
  session: "세션",
  protection: "보호조치",
  operation: "작업",
  guard: "상한·가드",
};

const KIND_FILTERS: readonly { key: AccountEventKind | "all"; label: string }[] = [
  { key: "all", label: "전체" },
  { key: "protection", label: "보호조치" },
  { key: "login", label: "로그인" },
  { key: "session", label: "세션" },
  { key: "guard", label: "상한·가드" },
  { key: "operation", label: "작업" },
];

// 결과 톤. 초록은 시스템 상태에만 쓰는 색이고(globals.css), 여기 `ok`는 정확히 그 용도다.
const OUTCOME: Record<string, { label: string; tone: "ok" | "warn" | "fail" | "info" | "neutral" }> = {
  ok: { label: "성공", tone: "ok" },
  fail: { label: "실패", tone: "warn" },
  blocked: { label: "차단", tone: "info" },
  detected: { label: "감지", tone: "fail" },
  info: { label: "기록", tone: "neutral" },
};

const PAGE_STATE_LABEL: Record<string, string> = {
  protection: "보호조치 화면",
  captcha: "캡차",
  "two-factor": "2단계 인증",
  "login-error": "로그인 오류",
  "login-required": "로그인 필요",
  ok: "정상",
};

// 사건 한 줄에 붙은 그 시각 활동량. `detail.activity`에 저장해 둔 값이라 **사후에
// 재집계하지 않는다** — 지금 세면 어제 걸린 보호조치 옆에 오늘 숫자가 붙는다.
function activityOf(detail: string | null): AccountActivity | null {
  if (!detail) return null;
  try {
    const parsed = JSON.parse(detail) as { activity?: AccountActivity };
    return parsed.activity ?? null;
  } catch {
    // 상세가 깨져도 사건 줄은 보여야 한다 — 활동량은 부가정보다.
    return null;
  }
}

function detailWithoutActivity(detail: string | null): string | null {
  if (!detail) return null;
  try {
    const parsed = JSON.parse(detail) as Record<string, unknown>;
    delete parsed.activity;
    const keys = Object.keys(parsed);
    if (keys.length === 0) return null;
    return keys.map((key) => `${key}=${JSON.stringify(parsed[key])}`).join(" · ");
  } catch {
    return detail;
  }
}

function timeLabel(at: string): string {
  // 저장 형식이 `YYYY-MM-DD HH:MM:SS` 로컬 문자열이다. Date로 파싱하면 브라우저가 UTC로
  // 읽는 경우가 있어 문자열을 그대로 자른다.
  return at.replace("T", " ").slice(5, 16);
}

export default function AccountClient({ initial }: { initial: AccountPayload }) {
  const [data, setData] = useState<AccountPayload>(initial);
  const [kind, setKind] = useState<AccountEventKind | "all">("all");
  const [loading, setLoading] = useState(false);
  const ctl = useNaverCredentials();

  // 종류 필터는 **클릭 핸들러에서** 다시 읽는다. effect에 걸어 두면 첫 렌더에서
  // 서버가 준 값을 그대로 쓰는데도 fetch가 한 번 더 돌고, effect 안의 setState가
  // 연쇄 렌더를 만든다(lint가 막는 패턴이기도 하다).
  const load = useCallback(
    async (nextKind: AccountEventKind | "all") => {
      setKind(nextKind);
      setLoading(true);
      try {
        const query = nextKind === "all" ? "" : `?kind=${nextKind}`;
        const res = await fetch(`/api/account-events${query}`, { cache: "no-store" });
        if (res.ok) setData((await res.json()) as AccountPayload);
      } catch {
        // 조회 실패는 화면에 이전 값을 남긴다 — 이 화면의 값은 사고 기록이라 사라지는 것이
        // 오래된 것보다 나쁘다.
      } finally {
        setLoading(false);
      }
    },
    []
  );

  const hold = data.hold;
  const columns: Column<AccountEventRow>[] = [
    {
      header: "시각",
      className: "w-28",
      cell: (row) => <span className="font-mono text-xs tabular-nums text-ink-mid">{timeLabel(row.occurred_at)}</span>,
    },
    {
      header: "종류",
      className: "w-24",
      cell: (row) => <Badge tone="neutral">{KIND_LABEL[row.kind] ?? row.kind}</Badge>,
    },
    {
      header: "결과",
      className: "w-20",
      cell: (row) => {
        const o = OUTCOME[row.outcome] ?? { label: row.outcome, tone: "neutral" as const };
        return <Badge tone={o.tone}>{o.label}</Badge>;
      },
    },
    {
      header: "사건",
      cell: (row) => (
        <div className="min-w-0 space-y-0.5">
          <div className="font-semibold text-ink">
            {row.action}
            {row.trigger_source && (
              <span className="ml-1.5 text-[11px] font-normal text-ink-mid">
                {row.trigger_source === "manual" ? "(사람이 실행)" : "(자동)"}
              </span>
            )}
          </div>
          {row.message && <div className="text-xs leading-snug text-ink-mid">{row.message}</div>}
          {row.page_state && row.page_state !== "ok" && (
            <div className="text-[11px] text-fail-fg">화면: {PAGE_STATE_LABEL[row.page_state] ?? row.page_state}</div>
          )}
          {detailWithoutActivity(row.detail) && (
            <div className="font-mono text-[10px] break-all text-ink-dim">{detailWithoutActivity(row.detail)}</div>
          )}
        </div>
      ),
    },
    {
      header: "당시 작업",
      className: "w-32",
      cell: (row) => <span className="text-xs text-ink-mid">{row.operation ?? "—"}</span>,
    },
    {
      header: "그날 활동(신청·하트·댓글·발행·로그인)",
      align: "right",
      className: "w-56",
      headerClassName: "hidden md:table-cell",
      cell: (row) => {
        const a = activityOf(row.detail);
        if (!a) return <span className="text-ink-dim">—</span>;
        return (
          <span className="font-mono text-[11px] tabular-nums text-ink-mid">
            {a.requests} · {a.likes} · {a.comments} · {a.publishes} · {a.logins}
          </span>
        );
      },
    },
  ];

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-bold text-ink">
            <ShieldAlert className="h-5 w-5 text-ink-mid" aria-hidden="true" />
            계정 보호 기록
          </h1>
          <p className="mt-0.5 text-xs text-ink-mid">
            로그인 시도·세션 만료·보호조치 화면·상한 안내와 그 시각에 계정을 쓰고 있던 작업을 한
            시간축에 모읍니다. 보호조치가 걸린 원인을 여기서부터 찾습니다.
          </p>
        </div>
        <Button variant="outline" size="md" onClick={() => void load(kind)} disabled={loading}>
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} aria-hidden="true" />
          {loading ? "불러오는 중…" : "새로고침"}
        </Button>
      </header>

      {/* 지금 잠겨 있는가 — 화면 맨 위. 이 상태에서 사용자가 할 일이 이 카드 안에 전부 있다. */}
      {hold ? (
        <Card className="border-fail/40 bg-fail/15">
          <CardHeader className="pb-2">
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2 text-base text-fail-fg">
                <ShieldAlert className="h-4 w-4" aria-hidden="true" />
                자동 로그인이 보호조치로 잠겨 있습니다
              </CardTitle>
              <CardDescription className="text-xs text-fail-fg">
                {new Date(hold.detectedAt).toLocaleString("ko-KR")} 감지
                {hold.operation ? ` · 당시 작업: ${hold.operation}` : ""}
              </CardDescription>
            </div>
          </CardHeader>
          <CardContent className="space-y-2 text-xs leading-relaxed text-fail-fg">
            <p role="alert" className="font-semibold">
              {hold.message}
            </p>
            <p>
              브라우저에서 네이버에 직접 로그인해 본인 확인을 마친 뒤 아래 버튼을 누르세요.
              자격증명을 다시 저장해도 이 잠금은 풀리지 않습니다.
            </p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                variant="outline"
                size="md"
                onClick={() => void ctl.releaseProtection()}
                disabled={ctl.releasing}
                title="네이버에서 본인 확인을 끝낸 뒤에만 누르세요. 이 버튼은 로그인하지 않습니다."
              >
                {ctl.releasing ? "해제 중…" : "네이버에서 해제했습니다"}
              </Button>
              {ctl.notice && (
                <span className={cn("text-[11px]", ctl.notice.tone === "warn" ? "font-semibold" : "")}>
                  {ctl.notice.text}
                </span>
              )}
            </div>
          </CardContent>
        </Card>
      ) : (
        <Card className="border-ok/40 bg-ok/15">
          <CardHeader className="pb-2">
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2 text-base text-ok-fg">
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                보호조치 잠금 없음
              </CardTitle>
              <CardDescription className="text-xs text-ok-fg">
                {data.latestProtection
                  ? `마지막 감지: ${timeLabel(data.latestProtection.occurred_at)} · ${data.latestProtection.action}`
                  : "기록된 보호조치 감지가 없습니다."}
              </CardDescription>
            </div>
          </CardHeader>
        </Card>
      )}

      {/* 최근 7일 요약 — 로그인 횟수가 이번 사고의 핵심 지표라 맨 앞에 둔다. */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile
          label="로그인 성공 (7일)"
          value={data.summary.loginOk}
          unit="회"
          icon={KeyRound}
          description="세션이 오래 살면 이 숫자가 준다. 하루 여러 번이면 만료가 잦다는 뜻이다."
        />
        <StatTile
          label="로그인 실패·차단 (7일)"
          value={data.summary.loginFail}
          unit="회"
          tone={data.summary.loginFail > 0 ? "warn" : "neutral"}
          icon={KeyRound}
        />
        <StatTile
          label="보호조치 감지 (7일)"
          value={data.summary.protectionCount}
          unit="건"
          tone={data.summary.protectionCount > 0 ? "fail" : "ok"}
          icon={ShieldAlert}
        />
        <StatTile
          label="상한·가드 기록 (7일)"
          value={data.summary.guardCount}
          unit="건"
          tone={data.summary.guardCount > 0 ? "warn" : "neutral"}
          icon={Activity}
          description="네이버가 개수 상한을 알린 횟수. 0이 아니면 하루 한도에 붙어 있다는 신호다."
        />
      </div>

      <Card>
        <CardHeader className="pb-2">
          <div className="min-w-0">
            <CardTitle className="text-base">사건 기록</CardTitle>
            <CardDescription className="text-xs">
              오늘 활동량은 사건이 기록된 시점에 함께 저장한 값입니다(나중에 다시 세지 않습니다).
            </CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-1.5">
            {KIND_FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => void load(f.key)}
                aria-pressed={kind === f.key}
                className={cn(
                  "cursor-pointer rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors duration-150",
                  kind === f.key
                    ? "border-info/40 bg-info/15 text-info-fg"
                    : "border-line text-ink-mid hover:bg-ink/5"
                )}
              >
                {f.label}
              </button>
            ))}
            <span className="ml-auto self-center text-[11px] text-ink-mid">오늘 활동: 신청 {data.activity.requests} · 하트 {data.activity.likes} · 댓글 {data.activity.comments} · 발행 {data.activity.publishes} · 로그인 {data.activity.logins}</span>
          </div>

          {data.events.length === 0 ? (
            <EmptyState
              icon={ShieldCheck as LucideIcon}
              title="아직 기록이 없습니다"
              description="로그인·세션 확인·발행·이웃 작업이 한 번 돌면 여기에 쌓입니다. 기록은 이 기능을 넣은 시점 이후의 사건만 담습니다."
            />
          ) : (
            <DataTable
              columns={columns}
              rows={data.events}
              rowKey={(row) => String(row.id)}
              caption="계정 보호 사건 기록"
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
}
