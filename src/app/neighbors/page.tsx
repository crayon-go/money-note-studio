"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  ArrowLeft,
  Clock,
  Heart,
  MessageSquareText,
  RefreshCw,
  Search,
  UserMinus,
  UserPlus,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatTile, type StatTone } from "@/components/ui/stat-tile";
import { cn } from "@/lib/utils";
import {
  CheckboxField,
  Label,
  LogViewer,
  NumberField,
  Panel,
  PillGroup,
  ProgressBoard,
  RunButton,
  SelectablePill,
  SelectedKeywordBadge,
  TemplateListEditor,
  statusLabel,
} from "./components";
import { SettingCheckboxField, SettingNumberField, SettingsSaveNotice } from "./setting-fields";
import { AutoRunSection, AutoRunTimingNote } from "./auto-run";
import { AutoRunBoard, findAutoRun, useAutoRunStatus } from "../auto-run-board";
import { useAutomation, usePersistedState } from "./use-automation";
import { useServerSettings, type ServerSettings } from "../use-server-settings";
import { AUTO_RUN_KEYS, autoRunKeys } from "@/lib/neighbor-auto-run-keys";
import type { AutoRunStatusPayload } from "@/lib/auto-run-status";
import {
  DEFAULT_COMMENT_TEMPLATES,
  DEFAULT_NEIGHBOR_GROUP,
  DEFAULT_NEIGHBOR_MESSAGES,
  parseTemplateList,
  stringifyTemplateList,
} from "@/lib/neighbor-templates";

// 트렌드 수집 전에 보여줄 초기 키워드. 실제 운영에서는 "키워드 새로고침"이
// /api/neighbors/keywords의 실시간 신호로 교체하므로 이 목록은 첫 화면용 씨앗이다.
// 4개 대분류를 골고루 덮어 어느 쪽 이웃도 빠지지 않게 골랐다.
const DEFAULT_KEYWORDS = [
  "기준금리",
  "파킹통장",
  "연말정산",
  "청약 조건",
  "ETF 투자",
  "부동산 시장",
];

// 기본 간격 + 추가 대기 시간을 "2~5초" 형태로 읽어준다. 추가 시간이 0이면 범위가 아니라
// 고정 간격이므로 물결표를 붙이지 않는다(사람 눈에는 "2~2초"가 오류로 보인다).
function paceRangeText(minSec: number, extraSec: number): string {
  return extraSec > 0 ? `${minSec}~${minSec + extraSec}초` : `${minSec}초`;
}

interface NeighborStatus {
  todayRequested: number;
  naverHardLimit: number;
  runningKind: string | null;
  runningLabel: string | null;
  keywordStats: { keyword: string; requested: number; accepted: number }[];
  activitySummary?: {
    requests7d: number;
    accepted7d: number;
    likes7d: number;
    searchLikes7d: number;
    feedLikes7d: number;
    comments7d: number;
    searchComments7d: number;
    neighborComments7d: number;
    failedComments7d: number;
    skippedComments7d: number;
    recentSkips: { source: string; message: string; count: number }[];
  };
}

type NeighborTab = "overview" | "request" | "like" | "comment" | "roadmap";

const NEIGHBOR_TABS: { key: NeighborTab; label: string; description: string }[] = [
  { key: "overview", label: "개요", description: "키워드와 오늘 상태" },
  { key: "request", label: "신청", description: "서로이웃 신청" },
  { key: "like", label: "하트", description: "이웃/검색 하트" },
  { key: "comment", label: "댓글", description: "이웃/검색 댓글" },
  { key: "roadmap", label: "로드맵", description: "준비 중 기능" },
];

export default function NeighborsPage() {
  const [activeTab, setActiveTab] = useState<NeighborTab>("overview");
  // ── 페이지 공용 검색 키워드 — 신청·검색 하트·검색 댓글 패널이 모두 이 선택값을 참조 ──
  const [keywords, setKeywords] = usePersistedState<string[]>("moneynote.neighbors.keywords", DEFAULT_KEYWORDS);
  const [selectedKeyword, setSelectedKeyword] = usePersistedState("moneynote.neighbors.selectedKeyword", DEFAULT_KEYWORDS[0]);
  const [keywordsRefreshing, setKeywordsRefreshing] = useState(false);
  const [keywordsNotice, setKeywordsNotice] = useState<string | null>(null);

  // ── 운영 수치·안전 토글은 서버 설정이다 ──
  //
  // 개수·간격·AI 여부·전체 방문은 여기서 읽고 쓴다. 루틴 티커와 오토파일럿은 브라우저를
  // 볼 수 없으므로, 이 값들이 localStorage에 있으면 수동 실행과 예약 실행이 서로 다른
  // 숫자로 돈다(검색 댓글은 라우트 20 / UI 5 / 루틴 5로 3중 불일치였다). 더 나쁜 건 수명이다 —
  // 브라우저에 박힌 commentVisitAll=true·commentAi=false가 더 안전해진 코드 기본값보다
  // 오래 살아남은 게 2026-07-31 어뷰징 경고(1회 429개 댓글)의 실제 원인이었다.
  const settings = useServerSettings();

  // 자동실행 현황(진행 중·최근 이력·주요 로그). 다섯 패널과 홈 현황판이 같은 응답을 쓴다.
  const { status: autoRunStatus, error: autoRunError } = useAutoRunStatus();

  // ── 화면 상태 (localStorage) ──
  // 남는 건 세 종류다: 목록·문구처럼 양이 많아 설정 화면에 어울리지 않는 것, 실행마다
  // 바뀌는 디버깅 토글(headed), 아직 실행되지 않는 로드맵 값. 키 이름에서 `.v2`/`.v3`를
  // 버리고 `moneynote.` 접두를 붙인다 — 같은 브라우저에서 이전 프로젝트를 쓴 사용자가
  // 남의 블로그 상태를 물려받으면 위 수명 문제를 그대로 되풀이한다.
  // 그룹 **후보 목록**만 브라우저에 남긴다. 실제로 어느 그룹에 넣을지(`neighbor_request_group`)는
  // 서버 설정이다 — 자동실행은 브라우저를 볼 수 없으므로, 선택이 localStorage에만 있으면
  // 손으로 누른 실행과 자동실행이 서로 다른 그룹에 이웃을 넣는다.
  const [groups, setGroups] = usePersistedState<string[]>("moneynote.neighbors.groups", [DEFAULT_NEIGHBOR_GROUP]);
  const [newGroup, setNewGroup] = useState("");
  // 로드맵 값 — 서로이웃 취소 자동화는 아직 실행되지 않는다. 동작하지 않는 항목을
  // 설정 화면에 노출하지 않기 위해 레지스트리에 올리지 않는다.
  const [cancelCount, setCancelCount] = usePersistedState("moneynote.neighbors.cancelCount", 20);
  const [requestHeaded, setRequestHeaded] = usePersistedState("moneynote.neighbors.requestHeaded", false);
  const [commentHeaded, setCommentHeaded] = usePersistedState("moneynote.neighbors.commentHeaded", false);
  const [likeHeaded, setLikeHeaded] = usePersistedState("moneynote.neighbors.likeHeaded", false);
  const [searchLikeHeaded, setSearchLikeHeaded] = usePersistedState("moneynote.neighbors.searchLikeHeaded", false);
  const [searchCommentHeaded, setSearchCommentHeaded] = usePersistedState("moneynote.neighbors.searchCommentHeaded", false);

  // 서버 설정에서 파생 — 실행 요청과 화면 문구가 같은 값을 본다.
  const requestCount = settings.int("neighbor_request_per_run");
  const requestSpread = settings.int("neighbor_request_count_spread");
  const selectedGroup = settings.text("neighbor_request_group");
  // 문구 목록은 설정에 JSON 배열로 들어 있다(신청 메시지에 줄바꿈이 있어 줄 단위로는 못 쪼갠다).
  // 목록을 전부 지우면 기본 문구로 되돌아온다 — 문구 0개로 도는 경로를 만들지 않기 위한 것이고,
  // 화면에도 그렇게 적어 둔다.
  const requestMessages = parseTemplateList(settings.text("neighbor_request_messages"), DEFAULT_NEIGHBOR_MESSAGES);
  const commentTemplates = parseTemplateList(settings.text("neighbor_comment_templates"), DEFAULT_COMMENT_TEMPLATES);
  const commentStrategy = settings.text("neighbor_comment_sort") === "added" ? "added" : "updated";
  // 활동 계획 문구의 간격은 설정에서 계산한다. "2~5초"처럼 적어두면 설정을 바꿔도
  // 화면만 옛 숫자로 남아, 사용자가 보는 값과 실제로 도는 값이 갈린다.
  // 신청 간격은 기본 간격이 가운데인 ±폭이다(하트·댓글은 기본 + 추가 시간).
  const requestGapBase = settings.int("neighbor_request_interval_sec");
  const requestGapSpread = settings.int("neighbor_request_interval_spread_sec");
  const requestGapLow = Math.max(0, requestGapBase - requestGapSpread);
  const requestPaceText = paceRangeText(requestGapLow, requestGapBase + requestGapSpread - requestGapLow);
  const likePaceText = paceRangeText(settings.int("like_pace_min_sec"), settings.int("like_pace_extra_sec"));
  const commentPaceText = paceRangeText(settings.int("comment_pace_min_sec"), settings.int("comment_pace_extra_sec"));
  const likeTargetCount = settings.int("like_feed_per_run");
  const searchLikeTargetCount = settings.int("like_search_per_run");
  const commentVisitCount = settings.int("comment_neighbor_per_run");
  const searchCommentVisitCount = settings.int("comment_search_per_run");
  const commentVisitAll = settings.bool("comment_visit_all_enabled");
  const commentVisitAllCap = settings.int("comment_visit_all_cap");
  const commentAi = settings.bool("comment_ai_enabled");
  const searchCommentAi = settings.bool("comment_search_ai_enabled");

  // ── 서버 상태 (오늘 신청 누적·실행 중 자동화·수락률) ──
  const [status, setStatus] = useState<NeighborStatus | null>(null);
  const refreshStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/neighbors/status", { cache: "no-store" });
      if (res.ok) setStatus((await res.json()) as NeighborStatus);
    } catch {
      // 상태 조회 실패는 치명적이지 않음
    }
  }, []);
  useEffect(() => {
    const initial = window.setTimeout(refreshStatus, 0);
    const timer = window.setInterval(refreshStatus, 15_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [refreshStatus]);

  // ── 진행률 상태 ──
  const [requestProgress, setRequestProgress] = useState({ requested: 0, alreadyNeighbor: 0, alreadyPending: 0, skipped: 0, failed: 0 });
  const [likeProgress, setLikeProgress] = useState({ liked: 0, alreadyLiked: 0, skipped: 0, failed: 0 });
  const [searchLikeProgress, setSearchLikeProgress] = useState({ liked: 0, alreadyLiked: 0, skipped: 0, failed: 0 });
  const [commentProgress, setCommentProgress] = useState({ commented: 0, noNewPost: 0, skipped: 0, failed: 0 });
  const [searchCommentProgress, setSearchCommentProgress] = useState({ commented: 0, skipped: 0, failed: 0 });

  // ── 자동화 스트림 훅 (5종) ──
  const request = useAutomation({
    endpoint: "/api/neighbors/request",
    onReset: () => setRequestProgress({ requested: 0, alreadyNeighbor: 0, alreadyPending: 0, skipped: 0, failed: 0 }),
    onEvent: (type, data) => {
      if (type === "result") {
        const s = String(data.status);
        setRequestProgress((prev) => ({
          ...prev,
          requested: prev.requested + (s === "requested" ? 1 : 0),
          alreadyNeighbor: prev.alreadyNeighbor + (s === "already-neighbor" ? 1 : 0),
          alreadyPending: prev.alreadyPending + (s === "already-pending" ? 1 : 0),
          skipped: prev.skipped + (s === "skipped" ? 1 : 0),
          failed: prev.failed + (s === "failed" ? 1 : 0),
        }));
      }
      if (type === "done" || type === "error" || type === "cancelled") refreshStatus();
    },
    formatLog: (type, data) => {
      if (type === "step") return `단계: ${data.message}`;
      if (type === "candidate") return `후보 ${data.index}: ${data.title}`;
      if (type === "result") return `결과: ${statusLabel(String(data.status))} - ${data.message}`;
      if (type === "error") return `오류: ${data.message}`;
      if (type === "cancelled") return "진행 취소됨";
      if (type === "done") return "작업 완료";
      return null;
    },
  });

  const feedLike = useAutomation({
    endpoint: "/api/neighbors/like",
    onReset: () => setLikeProgress({ liked: 0, alreadyLiked: 0, skipped: 0, failed: 0 }),
    onEvent: (type, data) => {
      if (type === "result") {
        const s = String(data.status);
        setLikeProgress((prev) => ({
          ...prev,
          liked: prev.liked + (s === "liked" ? 1 : 0),
          alreadyLiked: prev.alreadyLiked + (s === "already-liked" ? 1 : 0),
          skipped: prev.skipped + (s === "skipped" ? 1 : 0),
          failed: prev.failed + (s === "failed" ? 1 : 0),
        }));
      }
      if (type === "done" || type === "error" || type === "cancelled") refreshStatus();
    },
    formatLog: likeLogFormatter,
  });

  const searchLike = useAutomation({
    endpoint: "/api/neighbors/search-like",
    onReset: () => setSearchLikeProgress({ liked: 0, alreadyLiked: 0, skipped: 0, failed: 0 }),
    onEvent: (type, data) => {
      if (type === "result") {
        const s = String(data.status);
        setSearchLikeProgress((prev) => ({
          ...prev,
          liked: prev.liked + (s === "liked" ? 1 : 0),
          alreadyLiked: prev.alreadyLiked + (s === "already-liked" ? 1 : 0),
          skipped: prev.skipped + (s === "skipped" ? 1 : 0),
          failed: prev.failed + (s === "failed" ? 1 : 0),
        }));
      }
      if (type === "done" || type === "error" || type === "cancelled") refreshStatus();
    },
    formatLog: likeLogFormatter,
  });

  const comment = useAutomation({
    endpoint: "/api/neighbors/comment",
    onReset: () => setCommentProgress({ commented: 0, noNewPost: 0, skipped: 0, failed: 0 }),
    onEvent: (type, data) => {
      if (type === "result") {
        const s = String(data.status);
        setCommentProgress((prev) => ({
          ...prev,
          commented: prev.commented + (s === "commented" ? 1 : 0),
          noNewPost: prev.noNewPost + (s === "no-new-post" ? 1 : 0),
          skipped: prev.skipped + (s === "skipped" ? 1 : 0),
          failed: prev.failed + (s === "failed" ? 1 : 0),
        }));
      }
      if (type === "done" || type === "error" || type === "cancelled") refreshStatus();
    },
    formatLog: commentLogFormatter,
  });

  const searchComment = useAutomation({
    endpoint: "/api/neighbors/search-comment",
    onReset: () => setSearchCommentProgress({ commented: 0, skipped: 0, failed: 0 }),
    onEvent: (type, data) => {
      if (type === "result") {
        const s = String(data.status);
        setSearchCommentProgress((prev) => ({
          ...prev,
          commented: prev.commented + (s === "commented" ? 1 : 0),
          skipped: prev.skipped + (s === "skipped" ? 1 : 0),
          failed: prev.failed + (s === "failed" ? 1 : 0),
        }));
      }
      if (type === "done" || type === "error" || type === "cancelled") refreshStatus();
    },
    formatLog: commentLogFormatter,
  });

  // 다른 자동화가 실행 중이면 시작 버튼 비활성 (서버 가드의 UI 반영).
  const anyLocalRunning =
    request.running || feedLike.running || searchLike.running || comment.running || searchComment.running;
  const serverRunning = Boolean(status?.runningKind);
  const blocked = anyLocalRunning || serverRunning;
  const blockedReason = status?.runningLabel
    ? `다른 자동화(${status.runningLabel})가 실행 중입니다.`
    : anyLocalRunning
      ? "다른 자동화가 실행 중입니다."
      : null;

  // 설정을 아직 못 읽었으면 실행을 막는다. 화면에 보이는 숫자가 레지스트리 기본값일 뿐인
  // 상태에서 시작하면, 사용자가 저장해둔 개수와 다른 값으로 도는 것처럼 보인다.
  function disabledFor(running: boolean) {
    if (!settings.loaded && !running) return { disabled: true, disabledReason: "설정을 불러오는 중입니다." };
    return { disabled: blocked && !running, disabledReason: blockedReason };
  }

  // ── 키워드 새로고침 — 트렌드 첫 수집은 수십 초 걸릴 수 있어 타임아웃 90초 ──
  async function refreshKeywords() {
    if (keywordsRefreshing) return;
    setKeywordsRefreshing(true);
    setKeywordsNotice("실시간 인기 키워드를 수집하는 중입니다… (첫 수집은 최대 1분)");
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 90_000);
    try {
      const params = new URLSearchParams({ exclude: keywords.join(",") });
      const res = await fetch(`/api/neighbors/keywords?${params}`, { cache: "no-store", signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { keywords?: string[] };
      const next = data.keywords?.filter(Boolean) ?? [];
      if (next.length > 0) {
        setKeywords(next);
        setSelectedKeyword(next[0]);
      }
      setKeywordsNotice(null);
    } catch (err) {
      const message =
        err instanceof DOMException && err.name === "AbortError"
          ? "요청 시간 초과"
          : err instanceof Error
            ? err.message
            : String(err);
      setKeywordsNotice(`키워드 새로고침 실패: ${message}`);
    } finally {
      window.clearTimeout(timer);
      setKeywordsRefreshing(false);
    }
  }

  // ── 수락 동기화 (이웃 목록 ↔ 신청 이력 대조) ──
  const [acceptSyncing, setAcceptSyncing] = useState(false);
  const [acceptSyncNotice, setAcceptSyncNotice] = useState<string | null>(null);
  async function syncAcceptance() {
    if (acceptSyncing) return;
    setAcceptSyncing(true);
    setAcceptSyncNotice(null);
    try {
      const res = await fetch("/api/neighbors/status", { method: "POST" });
      const data = (await res.json()) as { buddies?: number; newlyAccepted?: number; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setAcceptSyncNotice(`이웃 ${data.buddies}명 확인 — 새로 수락 확인 ${data.newlyAccepted}건`);
      refreshStatus();
    } catch (err) {
      setAcceptSyncNotice(`동기화 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAcceptSyncing(false);
    }
  }

  // 화면에 그릴 그룹 목록. 설정에 저장된 그룹이 목록에 없으면(다른 브라우저에서 골랐거나
  // 목록에서 지운 경우) 앞에 끼워 넣는다 — 선택된 값이 어디에도 안 보이면 무엇으로 도는지
  // 화면에서 알 수 없다.
  const groupOptions = selectedGroup && !groups.includes(selectedGroup) ? [selectedGroup, ...groups] : groups;

  function selectGroup(group: string) {
    void settings.set({ neighbor_request_group: group });
  }

  function addGroup() {
    const value = newGroup.trim();
    if (!value) return;
    if (!groups.includes(value)) setGroups((prev) => [...prev, value]);
    selectGroup(value);
    setNewGroup("");
  }

  function removeGroup(group: string) {
    const remaining = groupOptions.filter((item) => item !== group);
    setGroups(remaining);
    if (selectedGroup === group && remaining.length > 0) selectGroup(remaining[0]);
  }

  function updateRequestMessages(next: string[]) {
    void settings.set({ neighbor_request_messages: stringifyTemplateList(next) });
  }

  function updateCommentTemplates(next: string[]) {
    void settings.set({ neighbor_comment_templates: stringifyTemplateList(next) });
  }

  const requestHandled =
    requestProgress.requested + requestProgress.alreadyNeighbor + requestProgress.alreadyPending + requestProgress.skipped + requestProgress.failed;
  const likeHandled = likeProgress.liked + likeProgress.alreadyLiked + likeProgress.skipped + likeProgress.failed;
  const searchLikeHandled =
    searchLikeProgress.liked + searchLikeProgress.alreadyLiked + searchLikeProgress.skipped + searchLikeProgress.failed;
  const commentHandled =
    commentProgress.commented + commentProgress.noNewPost + commentProgress.skipped + commentProgress.failed;
  const searchCommentHandled = searchCommentProgress.commented + searchCommentProgress.skipped + searchCommentProgress.failed;

  return (
    <div className="min-h-screen bg-canvas text-ink">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-6 py-4">
          <div className="min-w-0">
            <h1 className="text-xl font-black tracking-tight text-ink">이웃 자동화</h1>
            <p className="text-sm text-ink-mid">신청, 하트, 댓글을 나눠 관리합니다. 자동실행은 각 패널에서 켭니다.</p>
          </div>
          {/* 세션 상태·오늘 신청 수·실행 중 작업은 **상단 상태 바(`shell/status-bar.tsx`)가
              이미 상주로 보여준다.** 여기에 다시 두면 같은 값이 두 줄에 나타나고, 두
              폴링 주기가 어긋나면 서로 다른 숫자를 보여줘 어느 쪽이 맞는지 알 수 없다.
              대신 이 화면에만 필요한 **잔여 한도**는 각 패널의 "현재 계획" 줄에 남긴다. */}
          <Link
            href="/"
            className="inline-flex shrink-0 items-center gap-1 text-xs text-ink-mid transition-colors duration-150 hover:text-ink"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> 발행 스튜디오
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-6 py-6">
        <section className="space-y-6">
          <NeighborTabNav active={activeTab} onChange={setActiveTab} />

          <Panel
            icon={<Search className="h-5 w-5" />}
            title="검색 키워드 관리"
            description="자동화에 사용할 검색 키워드를 선택합니다."
          >
            <div>
              <div className="flex items-center justify-between gap-2">
                <Label>키워드 선택</Label>
                <Button
                  variant="outline"
                  onClick={refreshKeywords}
                  disabled={keywordsRefreshing}
                  title="실시간 인기 검색어 + 내 블로그 주제 기반으로 키워드 후보 교체"
                >
                  <RefreshCw
                    className={cn("h-3 w-3", keywordsRefreshing && "animate-spin")}
                    aria-hidden="true"
                  />
                  새로고침
                </Button>
              </div>
              <PillGroup label="검색 키워드 선택" className="mt-2">
                {keywords.map((keyword) => (
                  <SelectablePill
                    key={keyword}
                    label={keyword}
                    selected={selectedKeyword === keyword}
                    onSelect={() => setSelectedKeyword(keyword)}
                  />
                ))}
              </PillGroup>
              {keywordsNotice && <p className="mt-2 text-[11px] text-ink-mid" role="status" aria-live="polite">{keywordsNotice}</p>}
              {status && status.keywordStats.length > 0 && (
                <div className="mt-3 rounded-md border border-line p-2">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-ink-mid">키워드별 신청 → 수락 통계</span>
                    <Button
                      variant="outline"
                      onClick={syncAcceptance}
                      disabled={acceptSyncing || blocked}
                      title="내 이웃 목록을 수집해 신청 이력과 대조합니다 (수십 초 소요)"
                    >
                      {acceptSyncing ? "동기화 중…" : "수락 동기화"}
                    </Button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {status.keywordStats.slice(0, 10).map((s) => (
                      <span
                        key={s.keyword}
                        className="tabular rounded bg-raised px-2 py-0.5 text-[11px] text-ink-mid"
                      >
                        {s.keyword} · 신청 {s.requested}
                        {s.accepted > 0 ? ` · 수락 ${s.accepted} (${Math.round((s.accepted / s.requested) * 100)}%)` : ""}
                      </span>
                    ))}
                  </div>
                  {acceptSyncNotice && <p className="mt-1.5 text-[11px] text-ink-mid" role="status" aria-live="polite">{acceptSyncNotice}</p>}
                </div>
              )}
            </div>
          </Panel>

          <div
            id={`neighbor-panel-${activeTab}`}
            role="tabpanel"
            aria-labelledby={`neighbor-tab-${activeTab}`}
            tabIndex={0}
            // `focus-visible:ring-*`을 따로 걸지 않는다 — globals.css의 전역
            // `:focus-visible`이 이미 `outline: 2px solid var(--color-info)`를 그리므로
            // 여기서 ring을 더하면 테두리가 두 겹으로 보인다. `outline-none`도 지웠다.
            className="space-y-6"
          >
          {activeTab === "overview" && (
            <NeighborOverview
              status={status}
              running={blockedReason}
              selectedKeyword={selectedKeyword}
              settings={settings}
              autoRunStatus={autoRunStatus}
              autoRunError={autoRunError}
              logs={request.logs.length + feedLike.logs.length + searchLike.logs.length + comment.logs.length + searchComment.logs.length}
            />
          )}

          {activeTab === "request" && (
          <div className="grid items-start gap-6 lg:grid-cols-2 [&>section]:min-w-0">
            <Panel
              icon={<UserPlus className="h-5 w-5" />}
              title="서로이웃 신청 자동화"
              description="활동 중인 블로그에 서로이웃 신청을 보냅니다."
            >
              <div className="grid gap-5">
                <SelectedKeywordBadge keyword={selectedKeyword} />

                <div className="grid gap-4 md:grid-cols-2">
                  <SettingNumberField settings={settings} settingKey="neighbor_request_per_run" />
                  <SettingNumberField settings={settings} settingKey="neighbor_request_count_spread" />
                  <SettingNumberField settings={settings} settingKey="neighbor_request_interval_sec" />
                  <SettingNumberField settings={settings} settingKey="neighbor_request_interval_spread_sec" />
                </div>
                <SettingsSaveNotice settings={settings} />

                <div>
                  <Label>서로이웃 추가 그룹</Label>
                  <p className="mt-1 text-[11px] text-ink-mid">
                    고른 그룹이 꽉 차면 자동으로 다음 번호의 그룹(그룹8 · 그룹9 · 그룹10 …)을 만들어 그쪽에
                    넣습니다.
                  </p>
                  <PillGroup label="서로이웃 추가 그룹 선택" className="mt-2">
                    {groupOptions.map((group) => (
                      <SelectablePill
                        key={group}
                        label={group}
                        selected={selectedGroup === group}
                        onSelect={() => selectGroup(group)}
                      />
                    ))}
                  </PillGroup>
                  <div className="mt-3 flex gap-2">
                    <input
                      aria-label="새 서로이웃 그룹 이름"
                      value={newGroup}
                      onChange={(e) => setNewGroup(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") addGroup();
                      }}
                      placeholder="새 그룹 이름"
                      // `outline-none`을 붙이지 않는다 — 전역 `:focus-visible`이 2px
                      // 아우트라인을 그린다. 1px 테두리 색 변화만으로는 포커스 표시가 약하다.
                      className="min-w-0 flex-1 rounded-md border border-line-strong bg-raised px-3 py-2 text-sm text-ink placeholder:text-ink-dim focus:border-info"
                    />
                    <Button size="md" onClick={addGroup}>
                      추가
                    </Button>
                    {/* 그룹 삭제는 되돌릴 수 없지만 `danger` 변형을 쓰지 않는다 — 실행
                        버튼(취소=빨강)과 같은 색이 되면 어느 쪽이 자동화 중단인지 헷갈린다.
                        마지막 그룹은 남겨야 하므로 1개일 때 비활성이다. */}
                    <Button
                      variant="outline"
                      size="md"
                      onClick={() => removeGroup(selectedGroup)}
                      disabled={groupOptions.length <= 1}
                      title={groupOptions.length <= 1 ? "그룹은 최소 1개 필요합니다" : `${selectedGroup} 삭제`}
                    >
                      선택 삭제
                    </Button>
                  </div>
                </div>

                <CheckboxField
                  checked={requestHeaded}
                  onChange={setRequestHeaded}
                  title="브라우저 화면 표시"
                  description="켜면 신청 과정을 직접 볼 수 있고, 끄면 백그라운드에서 진행됩니다."
                />

                <TemplateListEditor
                  templates={requestMessages}
                  onAdd={(value) => {
                    if (!requestMessages.includes(value)) updateRequestMessages([...requestMessages, value]);
                  }}
                  onRemove={(index) => updateRequestMessages(requestMessages.filter((_, i) => i !== index))}
                  placeholder="새 신청 메시지 (여러 개 등록하면 랜덤 발송)"
                  countLabel="신청 메시지 (랜덤 발송· 모두 지우면 기본 문구로 돌아옵니다)"
                  multiline
                />

                <AutoRunSection
                  settings={settings}
                  keys={autoRunKeys("neighbor-request")}
                  status={findAutoRun(autoRunStatus, "neighbor-request")}
                  summary={`그룹 ${selectedGroup || "미지정"} · 신청 ${requestCount}명${
                    requestSpread > 0 ? `±${requestSpread}명` : ""
                  } · 메시지 ${requestMessages.length}종 · 키워드는 실행 직전에 새로 뽑습니다`}
                />

                <div className="flex flex-col justify-between gap-3 rounded-lg border border-line bg-raised p-3">
                  <div className="text-sm">
                    <div className="font-semibold">현재 신청 계획</div>
                    <div className="mt-1 text-xs text-ink-mid">
                      키워드 `{selectedKeyword}` · 그룹 `{selectedGroup}` · 신청 성공{" "}
                      {requestSpread > 0
                        ? `${requestCount - requestSpread}~${requestCount + requestSpread}명 중 무작위 목표`
                        : `${requestCount}명`}{" "}
                      도달까지 반복 · 신청 사이{" "}
                      {requestPaceText} 간격 · 메시지 {requestMessages.length}종 무작위
                      {status && ` · 네이버 한도까지 ${Math.max(0, status.naverHardLimit - status.todayRequested)}명`}
                    </div>
                  </div>
                  <RunButton
                    running={request.running}
                    onStart={() => {
                      // 개수·간격·그룹·메시지는 서버가 설정에서 읽는다 — 보내지 않는다.
                      request.start({
                        keyword: selectedKeyword,
                        headed: requestHeaded,
                      });
                      refreshStatus();
                    }}
                    onCancel={request.cancel}
                    idleText="서로이웃 신청 시작"
                    runningText="서로이웃 신청 진행 중"
                    {...disabledFor(request.running)}
                  />
                </div>
                {(request.running || request.logs.length > 0) && (
                  <div>
                    <ProgressBoard
                      doneLabel="성공"
                      done={requestProgress.requested}
                      target={requestCount}
                      stats={[
                        { label: "방문", value: requestHandled },
                        { label: "성공", value: requestProgress.requested, tone: "ok" },
                        { label: "실패", value: requestProgress.failed, tone: "fail" },
                        { label: "진행중", value: requestProgress.alreadyPending, tone: "warn" },
                        { label: "이미이웃", value: requestProgress.alreadyNeighbor },
                        { label: "건너뜀", value: requestProgress.skipped },
                      ]}
                    />
                    <LogViewer title="신청 진행 로그" logs={request.logs} notice={request.notice} connection={request.connection} />
                  </div>
                )}
              </div>
            </Panel>
          </div>
          )}

          {activeTab === "roadmap" && (
            <div className="grid gap-6 lg:grid-cols-2 [&>section]:min-w-0">
              <Panel
                icon={<UserMinus className="h-5 w-5" />}
                title="서로이웃 취소 자동화"
                description="준비 중인 기능입니다. 실제 취소 자동화는 나중에 연결합니다."
              >
                <div className="grid gap-5">
                  <NumberField label="취소할 이웃 수" value={cancelCount} min={0} max={100} onChange={setCancelCount} suffix="명" />
                  <div className="flex flex-col justify-between gap-3 rounded-lg border border-dashed border-line bg-raised p-3">
                    <div className="text-sm">
                      <div className="font-semibold">로드맵에 보관됨</div>
                      <div className="mt-1 text-xs text-ink-mid">설정값만 미리 볼 수 있습니다. 현재는 실행되지 않습니다 · {cancelCount}명</div>
                    </div>
                    {/* 실행되지 않는 자리표시자다. `Button`의 `disabled` 스타일(투명도
                        40%)만으로 충분하므로 별도 회색 배경을 만들지 않는다 — 배경을
                        따로 주면 "비활성"이 아니라 "다른 종류의 버튼"으로 읽힌다. */}
                    <Button size="md" variant="outline" disabled title="향후 지원 예정">
                      준비 중
                    </Button>
                  </div>
                </div>
              </Panel>
            </div>
          )}

          {activeTab === "like" && (
          <div className="grid items-start gap-6 lg:grid-cols-2 [&>section]:min-w-0">
            <Panel
              icon={<Heart className="h-5 w-5" />}
              title="이웃새글 하트 자동화"
              description="이웃 새 글에 하트를 남깁니다."
            >
              <div className="grid gap-5">
                <div className="grid gap-4 md:grid-cols-2">
                  <SettingNumberField settings={settings} settingKey="like_feed_per_run" />
                  <CheckboxField
                    checked={likeHeaded}
                    onChange={setLikeHeaded}
                    title="브라우저 화면 표시"
                    description="이웃새글 하트 진행 과정을 직접 확인합니다."
                  />
                </div>
                <SettingsSaveNotice settings={settings} />
                <AutoRunSection
                  settings={settings}
                  keys={autoRunKeys("neighbor-feed-like")}
                  status={findAutoRun(autoRunStatus, "neighbor-feed-like")}
                  summary={`이웃 새 글 하트 ${likeTargetCount}개 (브라우저 화면 없이 진행)`}
                />
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-raised p-3">
                  <div className="text-sm">
                    <div className="font-semibold">하트 활동 계획</div>
                    <div className="mt-1 text-xs text-ink-mid">
                      목표 {likeTargetCount}개 · 이웃 새 글 페이지 순회 · 글 사이 {likePaceText} 간격
                    </div>
                  </div>
                  <RunButton
                    running={feedLike.running}
                    onStart={() => {
                      feedLike.start({ headed: likeHeaded });
                      refreshStatus();
                    }}
                    onCancel={feedLike.cancel}
                    idleText="하트 시작"
                    runningText="하트 진행 중"
                    {...disabledFor(feedLike.running)}
                  />
                </div>
                {(feedLike.running || feedLike.logs.length > 0) && (
                  <div>
                    <ProgressBoard
                      doneLabel="하트"
                      done={likeProgress.liked}
                      target={likeTargetCount}
                      stats={[
                        { label: "확인", value: likeHandled },
                        { label: "하트", value: likeProgress.liked, tone: "ok" },
                        { label: "이미하트", value: likeProgress.alreadyLiked, tone: "warn" },
                        { label: "건너뜀", value: likeProgress.skipped },
                        { label: "실패", value: likeProgress.failed, tone: "fail" },
                      ]}
                    />
                    <LogViewer title="하트 진행 로그" logs={feedLike.logs} notice={feedLike.notice} connection={feedLike.connection} />
                  </div>
                )}
              </div>
            </Panel>

            <Panel
              icon={<Search className="h-5 w-5" />}
              title="검색 하트 자동화"
              description="검색 결과 글에 하트를 남깁니다."
            >
              <div className="grid gap-5">
                <SelectedKeywordBadge keyword={selectedKeyword} />

                <div className="grid gap-4 md:grid-cols-2">
                  <SettingNumberField settings={settings} settingKey="like_search_per_run" />
                  <CheckboxField
                    checked={searchLikeHeaded}
                    onChange={setSearchLikeHeaded}
                    title="브라우저 화면 표시"
                    description="검색 하트 진행 과정을 직접 확인합니다."
                  />
                </div>
                <SettingsSaveNotice settings={settings} />
                <AutoRunSection
                  settings={settings}
                  keys={autoRunKeys("neighbor-search-like")}
                  status={findAutoRun(autoRunStatus, "neighbor-search-like")}
                  summary={`하트 ${searchLikeTargetCount}개 · 키워드는 실행 직전에 새로 뽑습니다`}
                />
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-raised p-3">
                  <div className="text-sm">
                    <div className="font-semibold">검색 하트 활동 계획</div>
                    <div className="mt-1 text-xs text-ink-mid">
                      키워드 `{selectedKeyword}` · 목표 {searchLikeTargetCount}개 · 글 사이 {likePaceText} 간격
                    </div>
                  </div>
                  <RunButton
                    running={searchLike.running}
                    onStart={() => {
                      searchLike.start({ keyword: selectedKeyword, headed: searchLikeHeaded });
                      refreshStatus();
                    }}
                    onCancel={searchLike.cancel}
                    idleText="하트 시작"
                    runningText="하트 진행 중"
                    {...disabledFor(searchLike.running)}
                  />
                </div>
                {(searchLike.running || searchLike.logs.length > 0) && (
                  <div>
                    <ProgressBoard
                      doneLabel="하트"
                      done={searchLikeProgress.liked}
                      target={searchLikeTargetCount}
                      stats={[
                        { label: "확인", value: searchLikeHandled },
                        { label: "하트", value: searchLikeProgress.liked, tone: "ok" },
                        { label: "이미하트", value: searchLikeProgress.alreadyLiked, tone: "warn" },
                        { label: "건너뜀", value: searchLikeProgress.skipped },
                        { label: "실패", value: searchLikeProgress.failed, tone: "fail" },
                      ]}
                    />
                    <LogViewer title="검색 하트 진행 로그" logs={searchLike.logs} notice={searchLike.notice} connection={searchLike.connection} />
                  </div>
                )}
              </div>
            </Panel>
          </div>
          )}

          {activeTab === "comment" && (
          <div className="grid items-start gap-6">
            {/* 서로이웃 댓글·검색 댓글이 함께 쓰는 공용 문구 리스트. 편집기는 여기 한 곳만 둔다. */}
            <Panel
              icon={<MessageSquareText className="h-5 w-5" />}
              title="댓글 문구 리스트"
              description="서로이웃 댓글과 검색 댓글이 함께 사용합니다. AI 맞춤 댓글 생성에 실패했을 때 이 문구 중 하나를 무작위로 사용합니다."
            >
              <TemplateListEditor
                templates={commentTemplates}
                onAdd={(value) => {
                  if (!commentTemplates.includes(value)) updateCommentTemplates([...commentTemplates, value]);
                }}
                onRemove={(index) => updateCommentTemplates(commentTemplates.filter((_, i) => i !== index))}
                placeholder="새 댓글 문구"
                countLabel="댓글 문구 리스트 (모두 지우면 기본 문구로 돌아옵니다)"
              />
            </Panel>

          <div className="grid items-start gap-6 lg:grid-cols-2 [&>section]:min-w-0">
            <Panel
              icon={<MessageSquareText className="h-5 w-5" />}
              title="서로이웃 글 댓글 작성 자동화"
              description="서로이웃 최근 글에 댓글을 남깁니다."
            >
              <div className="grid gap-5">
                <div className="grid gap-4 md:grid-cols-2">
                  <SettingNumberField settings={settings} settingKey="comment_neighbor_per_run" />
                  <div>
                    <Label>댓글 대상 전략</Label>
                    <select
                      aria-label="댓글 대상 전략"
                      value={commentStrategy}
                      onChange={(e) => {
                        void settings.set({ neighbor_comment_sort: e.target.value });
                      }}
                      className="mt-2 w-full cursor-pointer rounded-md border border-line-strong bg-raised px-3 py-2 text-sm text-ink focus:border-info"
                    >
                      <option value="updated">업데이트순</option>
                      <option value="added">이웃추가순</option>
                    </select>
                  </div>
                </div>

                <div className="grid gap-2 md:grid-cols-2">
                  <SettingCheckboxField
                    settings={settings}
                    settingKey="comment_visit_all_enabled"
                    title="전체 방문"
                    description={`위 '방문 수'를 무시하고 수집된 이웃 전체(최대 ${commentVisitAllCap}명)를 방문합니다. 이웃이 많으면 수백 건이 한 번에 나가 어뷰징 판정 위험이 큽니다.`}
                  />
                  <CheckboxField
                    checked={commentHeaded}
                    onChange={setCommentHeaded}
                    title="브라우저 화면 표시"
                    description="댓글 작성 과정을 직접 확인합니다."
                  />
                </div>

                <SettingCheckboxField
                  settings={settings}
                  settingKey="comment_ai_enabled"
                  title="AI 맞춤 댓글"
                  description="글 내용을 읽고 그 글에 맞는 자연스러운 댓글을 생성합니다. 생성 실패 시 공용 문구 리스트를 사용합니다."
                />
                <SettingsSaveNotice settings={settings} />
                <AutoRunSection
                  settings={settings}
                  keys={autoRunKeys("neighbor-comment")}
                  status={findAutoRun(autoRunStatus, "neighbor-comment")}
                  summary={`${commentVisitCount}명 방문 · ${
                    commentStrategy === "updated" ? "업데이트순" : "이웃추가순"
                  } · ${commentAi ? "AI 맞춤 댓글" : "저장 문구 무작위"} (전체 방문은 자동실행에서 쓰지 않습니다)`}
                />

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-raised p-3">
                  <div className="text-sm">
                    <div className="font-semibold">댓글 활동 계획</div>
                    <div className="mt-1 text-xs text-ink-mid">
                      {commentVisitAll ? "전체 방문(방문 수 무시)" : `${commentVisitCount}명 방문`} · {commentStrategy === "updated" ? "업데이트순" : "이웃추가순"} ·{" "}
                      {commentAi ? "AI 맞춤 댓글" : "저장 문구 무작위"} · 이웃 사이 {commentPaceText} 간격
                    </div>
                    {commentVisitAll && (
                      <div className="mt-1 text-xs font-semibold text-warn-fg">
                        ⚠ 전체 방문은 이웃 수만큼(최대 {commentVisitAllCap}명) 댓글이 나갑니다(2026-07-31: 429건 → 어뷰징 경고).
                      </div>
                    )}
                    {!commentAi && (
                      <div className="mt-1 text-xs font-semibold text-warn-fg">
                        ⚠ AI 맞춤 댓글이 꺼져 있어 아래 문구 {commentTemplates.length}개만 반복됩니다.
                      </div>
                    )}
                  </div>
                  <RunButton
                    running={comment.running}
                    onStart={() => {
                      // 개수·정렬·문구·AI 여부·전체 방문은 서버가 설정에서 읽는다.
                      comment.start({ headed: commentHeaded });
                      refreshStatus();
                    }}
                    onCancel={comment.cancel}
                    idleText="댓글 작성 시작"
                    runningText="댓글 작성 진행 중"
                    {...disabledFor(comment.running)}
                  />
                </div>
                {(comment.running || comment.logs.length > 0) && (
                  <div>
                    <ProgressBoard
                      doneLabel="댓글"
                      done={commentProgress.commented}
                      target={commentVisitAll ? Math.max(commentHandled, 1) : commentVisitCount}
                      stats={[
                        { label: "방문", value: commentHandled },
                        { label: "댓글", value: commentProgress.commented, tone: "ok" },
                        { label: "새글없음", value: commentProgress.noNewPost, tone: "warn" },
                        { label: "건너뜀", value: commentProgress.skipped },
                        { label: "실패", value: commentProgress.failed, tone: "fail" },
                      ]}
                    />
                    <LogViewer title="댓글 진행 로그" logs={comment.logs} notice={comment.notice} connection={comment.connection} />
                  </div>
                )}
              </div>
            </Panel>

            <Panel
              icon={<Search className="h-5 w-5" />}
              title="검색 글 댓글 작성 자동화"
              description="검색 결과 글에 댓글을 남깁니다. 중복 댓글은 제외합니다."
            >
              <div className="grid gap-5">
                <SelectedKeywordBadge keyword={selectedKeyword} />

                <div className="grid gap-4 md:grid-cols-2">
                  <SettingNumberField settings={settings} settingKey="comment_search_per_run" />
                  <CheckboxField
                    checked={searchCommentHeaded}
                    onChange={setSearchCommentHeaded}
                    title="브라우저 화면 표시"
                    description="검색 댓글 진행 과정을 직접 확인합니다."
                  />
                </div>

                <SettingCheckboxField
                  settings={settings}
                  settingKey="comment_search_ai_enabled"
                  title="AI 맞춤 댓글"
                  description="글 내용을 읽고 그 글에 맞는 자연스러운 댓글을 생성합니다. 생성 실패 시 공용 문구 리스트를 사용합니다."
                />
                <SettingsSaveNotice settings={settings} />
                <AutoRunSection
                  settings={settings}
                  keys={autoRunKeys("neighbor-search-comment")}
                  status={findAutoRun(autoRunStatus, "neighbor-search-comment")}
                  summary={`댓글 ${searchCommentVisitCount}개 · ${
                    searchCommentAi ? "AI 맞춤 댓글" : "저장 문구 무작위"
                  } · 키워드는 실행 직전에 새로 뽑습니다`}
                />

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-raised p-3">
                  <div className="text-sm">
                    <div className="font-semibold">검색 댓글 활동 계획</div>
                    <div className="mt-1 text-xs text-ink-mid">
                      키워드 `{selectedKeyword}` · 댓글 {searchCommentVisitCount}개 도달까지 ·{" "}
                      {searchCommentAi ? "AI 맞춤 댓글" : "저장 문구 무작위"} · 글 사이 {commentPaceText} 간격
                    </div>
                    {!searchCommentAi && (
                      <div className="mt-1 text-xs font-semibold text-warn-fg">
                        ⚠ AI 맞춤 댓글이 꺼져 있어 공용 문구 리스트만 반복됩니다.
                      </div>
                    )}
                  </div>
                  <RunButton
                    running={searchComment.running}
                    onStart={() => {
                      searchComment.start({
                        keyword: selectedKeyword,
                        headed: searchCommentHeaded,
                      });
                      refreshStatus();
                    }}
                    onCancel={searchComment.cancel}
                    idleText="댓글 작성 시작"
                    runningText="댓글 작성 진행 중"
                    {...disabledFor(searchComment.running)}
                  />
                </div>
                {(searchComment.running || searchComment.logs.length > 0) && (
                  <div>
                    <ProgressBoard
                      doneLabel="댓글"
                      done={searchCommentProgress.commented}
                      target={searchCommentVisitCount}
                      stats={[
                        { label: "방문", value: searchCommentHandled },
                        { label: "댓글", value: searchCommentProgress.commented, tone: "ok" },
                        { label: "건너뜀", value: searchCommentProgress.skipped },
                        { label: "실패", value: searchCommentProgress.failed, tone: "fail" },
                      ]}
                    />
                    <LogViewer title="검색 댓글 진행 로그" logs={searchComment.logs} notice={searchComment.notice} connection={searchComment.connection} />
                  </div>
                )}
              </div>
            </Panel>
          </div>
          </div>
          )}
          </div>
        </section>
      </main>
    </div>
  );
}

function NeighborTabNav({ active, onChange }: { active: NeighborTab; onChange: (tab: NeighborTab) => void }) {
  function moveFocus(current: NeighborTab, key: string) {
    const index = NEIGHBOR_TABS.findIndex((tab) => tab.key === current);
    let nextIndex: number | null = null;
    if (key === "ArrowRight") nextIndex = (index + 1) % NEIGHBOR_TABS.length;
    if (key === "ArrowLeft") nextIndex = (index - 1 + NEIGHBOR_TABS.length) % NEIGHBOR_TABS.length;
    if (key === "Home") nextIndex = 0;
    if (key === "End") nextIndex = NEIGHBOR_TABS.length - 1;
    if (nextIndex === null) return;
    const next = NEIGHBOR_TABS[nextIndex];
    onChange(next.key);
    requestAnimationFrame(() => document.getElementById(`neighbor-tab-${next.key}`)?.focus());
  }

  return (
    // 공용 `Tabs`(components/ui/tabs.tsx)를 쓰지 않는 이유: 그건 밑줄형 가로 탭바라
    // **설명 줄을 넣을 자리가 없다.** 이웃 자동화는 6개 탭이 각각 실제로 네이버를
    // 조작하는 서로 다른 동작이라, 라벨만으로 "검색 하트"와 "이웃새글 하트"를 구분하기
    // 어렵다. 설명을 유지하기 위해 카드 그리드형으로 남긴다(ARIA 역할·키보드 이동은
    // `Tabs`와 동일한 WAI-ARIA 탭 패턴을 따른다).
    <div className="rounded-2xl border border-line bg-surface p-2 shadow-sm">
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5" role="tablist" aria-label="이웃 자동화 기능">
        {NEIGHBOR_TABS.map((tab) => {
          const selected = active === tab.key;
          return (
            <button
              key={tab.key}
              id={`neighbor-tab-${tab.key}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`neighbor-panel-${tab.key}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(tab.key)}
              onKeyDown={(event) => {
                if (["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) {
                  event.preventDefault();
                  moveFocus(tab.key, event.key);
                }
              }}
              // 선택 상태를 배경·테두리·글자 굵기 셋으로 표시한다(색각 이상 대응).
              className={cn(
                "cursor-pointer rounded-xl border px-3 py-3 text-left transition-colors duration-200 ease-out-expo",
                selected
                  ? "border-accent bg-accent text-on-accent shadow-sm"
                  : "border-line-soft bg-raised text-ink-mid hover:bg-line-soft hover:text-ink"
              )}
            >
              <span className={cn("block text-sm", selected ? "font-black" : "font-bold")}>{tab.label}</span>
              {/* 선택된 탭의 설명에서 **알파를 뺐다.** `on-accent/80`은 accent(#15803D) 위에서
                  3.82:1로 11px 본문 기준에 미달한다(다크의 밝은 초록 위에서는 통과했다 —
                  흰 글씨를 반투명하게 만들면 배경이 어두울수록 대비를 잃는데, 라이트
                  팔레트의 accent가 더 어둡다). 층은 크기(14→11px)와 굵기(black→normal)가
                  만들고 색은 5.02:1을 유지한다. 비선택은 `ink-mid`(raised에서 6.92:1). */}
              <span className={cn("mt-0.5 block text-[11px]", selected ? "text-on-accent" : "text-ink-mid")}>
                {tab.description}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function NeighborOverview({
  status,
  running,
  selectedKeyword,
  settings,
  autoRunStatus,
  autoRunError,
  logs,
}: {
  status: NeighborStatus | null;
  running: string | null;
  selectedKeyword: string;
  settings: ServerSettings;
  autoRunStatus: AutoRunStatusPayload | null;
  autoRunError: string | null;
  logs: number;
}) {
  // 켜짐 개수는 **설정**에서 센다. 현황 응답이 오기 전에도 타일이 비지 않아야 하고, 스위치를
  // 끄자마자 반영돼야 한다(현황은 15초마다 새로 온다).
  const autoRunOn = AUTO_RUN_KEYS.filter((keys) => settings.bool(keys.enabled)).length;
  const autoRunTotal = AUTO_RUN_KEYS.length;
  // 자체 상한은 없다. 분모는 네이버 자체 한도이고, 닿으면 네이버가 신청을 막으므로 `warn`으로 올린다.
  const requestTone: StatTone = status && status.todayRequested >= status.naverHardLimit ? "warn" : "neutral";
  const stats: { label: string; value: string; desc: string; tone: StatTone; icon: LucideIcon }[] = [
    { label: "선택 키워드", value: selectedKeyword || "-", desc: "신청·검색 하트·검색 댓글에 적용", tone: selectedKeyword ? "neutral" : "warn", icon: Search },
    { label: "오늘 신청", value: status ? `${status.todayRequested}/${status.naverHardLimit}` : "-", desc: "서로이웃 신청 성공 기준 · 분모는 네이버 한도", tone: requestTone, icon: UserPlus },
    // 실행 중은 `info`(파랑)다. `ok`(초록)를 쓰면 "성공"으로 읽히는데 아직 끝나지 않았다.
    { label: "실행 상태", value: status?.runningLabel ?? "대기", desc: running || "현재 실행 중인 이웃 자동화 없음", tone: running ? "info" : "neutral", icon: Activity },
    { label: "7일 하트", value: `${status?.activitySummary?.likes7d ?? 0}개`, desc: `이웃 ${status?.activitySummary?.feedLikes7d ?? 0} · 검색 ${status?.activitySummary?.searchLikes7d ?? 0}`, tone: "neutral", icon: Heart },
    { label: "7일 댓글", value: `${status?.activitySummary?.comments7d ?? 0}개`, desc: `이웃 ${status?.activitySummary?.neighborComments7d ?? 0} · 검색 ${status?.activitySummary?.searchComments7d ?? 0}`, tone: "neutral", icon: MessageSquareText },
    // 다섯 자동화 중 하나도 안 켜져 있으면 이 화면은 "버튼을 눌러야만 도는" 상태다 —
    // 그건 오류가 아니지만 알아야 하는 사실이라 `warn`으로 올린다.
    { label: "자동실행", value: `${autoRunOn}/${autoRunTotal}개`, desc: `최근 화면 로그 ${logs}개`, tone: autoRunOn > 0 ? "neutral" : "warn", icon: Clock },
  ];
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
        {stats.map((item) => (
          <StatTile
            key={item.label}
            label={item.label}
            value={item.value}
            description={item.desc}
            tone={item.tone}
            icon={item.icon}
          />
        ))}
      </div>
      <div className="rounded-2xl border border-line bg-surface p-4">
        <div className="flex items-center gap-1.5">
          <Clock className="h-4 w-4 text-ink-mid" aria-hidden="true" />
          <span className="text-sm font-semibold text-ink">자동실행 현황</span>
        </div>
        <div className="mt-2">
          {/* 글 발행 줄은 뺀다 — 이 화면은 이웃 활동을 다루고, 발행은 홈 현황판에서 본다. */}
          <AutoRunBoard status={autoRunStatus} error={autoRunError} exclude={["publish"]} />
        </div>
        <div className="mt-2">
          <AutoRunTimingNote settings={settings} />
        </div>
      </div>
      {status?.activitySummary && (status.activitySummary.failedComments7d > 0 || status.activitySummary.skippedComments7d > 0 || status.activitySummary.recentSkips.length > 0) && (
        // 스킵·실패 요약은 **오류가 아니다.** 대출중개 블로그를 걸러낸 것도 스킵으로 세므로
        // `fail` 톤을 쓰면 정상 동작이 사고처럼 보인다. `warn`으로 두고 `role="alert"`도
        // 붙이지 않는다 — 화면을 열 때마다 스크린리더가 끼어들 이유가 없는 정보다.
        <div className="rounded-2xl border border-warn/40 bg-warn/10 p-4 text-sm text-warn-fg">
          <div className="font-bold">최근 7일 댓글 제외/실패 요약</div>
          <div className="tabular mt-1 text-xs">
            스킵 {status.activitySummary.skippedComments7d}건 · 실패 {status.activitySummary.failedComments7d}건
          </div>
          {status.activitySummary.recentSkips.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {status.activitySummary.recentSkips.map((item) => (
                <span key={`${item.source}-${item.message}`} className="rounded bg-warn/15 px-2 py-1 text-[11px]">
                  {item.source === "search" ? "검색" : "이웃"} · {item.message} {item.count}건
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function likeLogFormatter(type: string, data: Record<string, unknown>): string | null {
  if (type === "start") {
    return data.keyword ? `'${data.keyword}' 검색 하트 시작: 목표 ${data.targetCount}개` : `하트 작업 시작: 목표 ${data.targetCount}개`;
  }
  if (type === "step") return `단계: ${data.message}`;
  if (type === "result") return `결과: ${statusLabel(String(data.status))} - ${data.message}`;
  if (type === "error") return `오류: ${data.message}`;
  if (type === "cancelled") return "진행 취소됨";
  if (type === "done") return "작업 완료";
  return null;
}

function commentLogFormatter(type: string, data: Record<string, unknown>): string | null {
  if (type === "start") return data.keyword ? `'${data.keyword}' 검색 댓글 시작` : "댓글 작업 시작";
  if (type === "step") return `단계: ${data.message}`;
  if (type === "candidate") return `후보 ${data.index}: ${data.blogId}`;
  if (type === "result") return `결과: ${statusLabel(String(data.status))} - ${data.message}`;
  if (type === "error") return `오류: ${data.message}`;
  if (type === "cancelled") return "진행 취소됨";
  if (type === "done") return "작업 완료";
  return null;
}
