"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { AutopilotControl } from "./autopilot-control";
import { NaverSessionControl } from "./naver-session-control";
import {
  buildDashboardStats,
  DashboardSummary,
  TopicClusterMap,
} from "./home/dashboard-panels";
import { BatchDraftButton } from "./home/batch-draft-button";
import { TopicFilterBar } from "./home/topic-filter-bar";
import { PublishSettingsControl } from "./home/publish-settings-control";
import { PublishButton } from "./home/publish-control";
import { ScheduleQueueControl } from "./home/schedule-queue-control";
import { HealthIndicator } from "./home/health-indicator";
import { AutoRunPanel } from "./home/auto-run-panel";
import {
  collectGroupKeys,
  filterTopics,
  groupBySection,
  workflowOf,
  SUGGEST_CATEGORIES,
} from "./home/topic-utils";
import { TopicSections } from "./home/topic-sections";
import type {
  CreatingState,
  PublishCardProgress,
  Status,
  TopicClusterSummary,
  TopicRow,
  TopicRecommendationResponse,
  TopicStatus,
} from "./home/types";
import { consumeSseResponse } from "@/lib/sse-client";
import { BLOG_NAME, blogUrl } from "@/lib/brand";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Wand2, X } from "lucide-react";

// localStorage 키에 프로젝트 접두를 붙인다. 같은 브라우저에서 이전 프로젝트를 쓴 경우
// `studio.newTopicIds`에 남은 **다른 DB의 주제 ID**가 여기 주제를 새 글로 표시한다.
const COLLAPSE_KEY = "moneynote.studio.collapsedGroups";
const NEW_IDS_KEY = "moneynote.studio.newTopicIds";

function nowMs(): number {
  return Date.now();
}

/**
 * 결과 통지. 네이티브 `alert()`를 대체한다.
 *
 * 걷어내는 이유가 두 가지다. (1)OS 대화상자는 화면 중앙을 가로막아 뒤에서 계속 흐르는
 * 진행 로그를 가린다(라이트로 바꿔도 이건 그대로다 — 색이 아니라 모달이 문제다).
 * (2)무엇보다 **메인 스레드를 막는다** — 초안·썸네일 실패 alert은 SSE를 소비하는 도중에
 * 발화하므로 사용자가 확인을 누를 때까지 뒤따르는 진행률 이벤트가 전부 밀린다
 * (publish-control.tsx의 같은 판단 주석 참고).
 *
 * `lines`는 항목별 실패 사유처럼 제목 하나로 못 담는 상세를 넣는 자리다 — 예전 `alert`이
 * `\n`으로 이어 붙이던 것을 목록으로 바꿔 스크린리더가 항목 단위로 읽게 한다.
 */
interface Notice {
  tone: "ok" | "warn" | "fail";
  title: string;
  lines?: string[];
  polite?: boolean;
}

// 등록되었거나 결과 확인 중인 글은 서버가 삭제를 거절한다. 로컬 삭제 성공을 먼저 표시하지 않는다.
const DELETE_MESSAGES: Partial<Record<TopicStatus, string>> = {
  review_done: "검토를 마친 초안입니다. 아직 네이버에 등록되지 않았으므로 지금 삭제하면 초안만 사라집니다.",
  scheduled:
    "아직 등록되지 않은 예약과 초안만 삭제할 수 있습니다. 등록 중이거나 등록 여부를 확인해야 하는 글은 삭제하지 않습니다.",
};

class ObservationError extends Error {}

function saveCollapsed(set: Set<string>) {
  try {
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...set]));
  } catch {
    // ignore
  }
}

export default function HomeClient({
  initialTopics,
  blogId,
  // 일괄 초안 생성의 동시 실행 수. 서버 설정(batch_draft_concurrency)에서 내려온다 —
  // 여기 상수로 두면 대시보드에서 조절할 수 없다.
  batchDraftConcurrency,
}: {
  initialTopics: TopicRow[];
  blogId: string;
  batchDraftConcurrency: number;
}) {
  const [topics, setTopics] = useState<TopicRow[]>(initialTopics);
  // topicId → CreatingState. 여러 토픽 초안을 동시에 생성할 수 있도록 Map으로 관리.
  const [creatingMap, setCreatingMap] = useState<Map<number, CreatingState>>(
    () => new Map()
  );
  const creatingRef = useRef<Map<number, CreatingState>>(new Map());
  // 진척도/elapsed 표시를 위한 현재 시각. 렌더 중 Date.now() 호출을 피한다.
  const [progressNow, setProgressNow] = useState(() => nowMs());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [suggesting, setSuggesting] = useState<string | null>(null); // category 또는 "*" (전체)
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const [newIds, setNewIds] = useState<Set<number>>(new Set());
  const newIdsRef = useRef<Set<number>>(new Set());
  const [selectedQueuedIds, setSelectedQueuedIds] = useState<Set<number>>(new Set());
  const [selectedScheduledIds, setSelectedScheduledIds] = useState<Set<number>>(new Set());
  const [batchProgress, setBatchProgress] = useState<{
    running: boolean;
    total: number;
    done: number;
    failed?: number;
    held?: number;
    currentTitle?: string;
  } | null>(null);
  const [topicQuery, setTopicQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<Status | "all">("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [clusters, setClusters] = useState<TopicClusterSummary[]>([]);
  const [topicsError, setTopicsError] = useState<string | null>(null);
  const [clustersError, setClustersError] = useState<string | null>(null);
  const [clustersLoaded, setClustersLoaded] = useState(false);
  const [lastReadAt, setLastReadAt] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const topicRead = useRef(0);
  const clusterRead = useRef(0);
  const refreshingRef = useRef(false);
  const deletingRef = useRef(new Set<number>());
  const completingRef = useRef(false);
  const batchRef = useRef(false);
  const observedRef = useRef(new Set<number>());
  const disposedRef = useRef(false);
  const uncertainRef = useRef(new Set<number>());
  const revertingRef = useRef(false);
  const [completingReviews, setCompletingReviews] = useState(false);
  const [publishProgressMap, setPublishProgressMap] = useState<Map<number, PublishCardProgress>>(
    () => new Map()
  );
  // 네이티브 대화상자 대체 상태 3개. `notice`는 결과 통지(전 `alert`), 나머지 둘은
  // 확인이 필요한 동작(전 `confirm`)이다 — 확인 대상을 상태에 담아 두는 이유는 사용자가
  // 확인을 누르는 시점에 대상이 무엇이었는지를 알아야 하기 때문이다.
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<{ topicId: number; status: TopicStatus } | null>(
    null
  );
  const [confirmBatch, setConfirmBatch] = useState<{ total: number; concurrency: number; topicIds: number[] } | null>(
    null
  );
  // 예약 등록됨 → 예약 대기 되돌리기. 확인 대화상자에 개수만 담는다 — 실행 시점에 대상을
  // 다시 뽑기 때문이다(확인을 누르기까지 사이에 선택이나 필터가 바뀔 수 있다).
  const [confirmRevert, setConfirmRevert] = useState<{ total: number } | null>(null);
  const [reverting, setReverting] = useState(false);

  async function fetchTopics() {
    if (disposedRef.current) return;
    const request = ++topicRead.current;
    try {
      const res = await fetch("/api/topics", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as TopicRow[];
      if (!Array.isArray(data)) throw new Error("목록 응답 형식 오류");
      if (request !== topicRead.current || disposedRef.current) return;
      setTopics(data);
      setTopicsError(null);
      setLastReadAt(nowMs());
    } catch (error) {
      if (!disposedRef.current && request === topicRead.current) setTopicsError(`목록을 다시 읽지 못해 이전 정보를 표시합니다. ${error instanceof Error ? error.message : "연결 오류"}`);
    }
  }

  async function fetchClusters() {
    if (disposedRef.current) return;
    const request = ++clusterRead.current;
    try {
      const res = await fetch("/api/topics/clusters", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { clusters?: TopicClusterSummary[] };
      if (!Array.isArray(data.clusters)) throw new Error("분포 응답 형식 오류");
      if (request !== clusterRead.current || disposedRef.current) return;
      setClusters(data.clusters);
      setClustersLoaded(true);
      setClustersError(null);
    } catch (error) {
      if (!disposedRef.current && request === clusterRead.current) setClustersError(`주제 분포를 다시 읽지 못했습니다. ${error instanceof Error ? error.message : "연결 오류"}`);
    }
  }

  async function refreshHome() {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    observedRef.current.clear();
    setRefreshing(true);
    try { await Promise.all([fetchTopics(), fetchClusters()]); }
    finally { refreshingRef.current = false; setRefreshing(false); }
  }
  const refreshFromEvent = useEffectEvent(() => { void refreshHome(); });
  useEffect(() => {
    disposedRef.current = false;
    const refresh = () => refreshFromEvent();
    const timer = window.setTimeout(refresh, 0);
    window.addEventListener("focus", refresh);
    window.addEventListener("studio:auto-run-status", refresh);
    return () => {
      disposedRef.current = true;
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("studio:auto-run-status", refresh);
      for (const state of creatingRef.current.values()) state.abort.abort();
    };
  }, []);

  useEffect(() => {
    // 접기 상태 복원
    try {
      const raw = localStorage.getItem(COLLAPSE_KEY);
      if (raw) queueMicrotask(() => setCollapsed(new Set(JSON.parse(raw) as string[])));
    } catch {
      // ignore
    }
    // NEW 카드 ID 복원 (sessionStorage — 탭 닫으면 사라짐)
    try {
      const raw = sessionStorage.getItem(NEW_IDS_KEY);
      if (raw) {
        const arr = JSON.parse(raw) as number[];
        const set = new Set(arr);
        queueMicrotask(() => setNewIds(set));
        newIdsRef.current = set;
      }
    } catch {
      // ignore
    }
  }, []);

  // 새로고침·외부 자동실행은 GET으로만 관찰한다. 작업이 없다고 새 생성이나 복구를 시작하지 않는다.
  useEffect(() => {
    let cancelled = false;
    const ranIds = new Set<number>();
    // 마운트 직후 한 번만 실행. creatingMap에 이미 있으면 스킵.
    queueMicrotask(() => {
      if (cancelled) return;
      for (const t of topics) {
        if (creatingRef.current.has(t.id) || observedRef.current.has(t.id) || t.workflow?.active === false) continue;
        if (ranIds.has(t.id)) continue;
        if (t.status === "drafting") {
          observedRef.current.add(t.id);
          ranIds.add(t.id);
          void generateDraft(t.id, { observeOnly: true, silent: true });
        } else if (t.status === "thumbnailing" && t.draft_id != null) {
          observedRef.current.add(t.id);
          ranIds.add(t.id);
          const abort = new AbortController();
          const draftId = t.draft_id;
          // creatingMap 슬롯 채우고 썸네일 SSE attach
          setCreatingFor(t.id, {
            topicId: t.id,
            draftId,
            phase: "thumbnailing",
            abort,
            startedAt: nowMs(),
            outputTokens: 0,
            outputChars: 0,
            estimatedTotal: 0,
            lastTokenAt: nowMs(),
            thumbsTotal: 0,
            thumbsDone: 0,
          });
          runThumbnailPhase(t.id, draftId, abort, true)
            .catch((error) => {
              if (!abort.signal.aborted) setNotice({ tone: "warn", title: "이미지 진행 확인 필요", lines: [String(error)] });
            })
            .finally(() => {
              if (creatingRef.current.get(t.id)?.abort === abort) setCreatingFor(t.id, null);
              if (!abort.signal.aborted) void fetchTopics();
            });
        }
      }
    });
    return () => {
      cancelled = true;
    };
    // 관찰 함수의 렌더 참조가 아니라 서버 목록 변경이 재연결 기준이다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topics]);

  function saveNewIds(set: Set<number>) {
    newIdsRef.current = set;
    try {
      sessionStorage.setItem(NEW_IDS_KEY, JSON.stringify([...set]));
    } catch {
      // ignore
    }
  }

  function markIdsAsNew(ids: number[]) {
    if (ids.length === 0) return;
    const next = new Set([...newIdsRef.current, ...ids]);
    setNewIds(next);
    saveNewIds(next);
  }

  function clearNewMark(topicId: number) {
    if (!newIdsRef.current.has(topicId)) return;
    const next = new Set(newIdsRef.current);
    next.delete(topicId);
    setNewIds(next);
    saveNewIds(next);
  }

  function toggleQueuedSelection(topicId: number) {
    setSelectedQueuedIds((prev) => {
      const next = new Set(prev);
      if (next.has(topicId)) next.delete(topicId);
      else next.add(topicId);
      return next;
    });
  }

  function clearTopicFilters() {
    setTopicQuery("");
    setStatusFilter("all");
    setCategoryFilter("all");
  }

  function selectVisibleQueued() {
    setSelectedQueuedIds((prev) => {
      const next = new Set(prev);
      for (const t of filteredTopics) {
        if (workflowOf(t).state === "queued") next.add(t.id);
      }
      return next;
    });
  }

  async function completeVisibleReviews() {
    if (completingRef.current) return;
    const targets = visibleReviewTargets;
    if (targets.length === 0) return;
    completingRef.current = true;
    setCompletingReviews(true);
    try {
    const results = await Promise.all(
      targets.map(async (t) => {
        try {
        const res = await fetch(`/api/topics/${t.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "review_done" }),
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string; reasons?: string[] };
        return { title: t.title, ok: res.ok, reason: data.reasons?.join(" ") ?? data.error };
        } catch (error) {
          return { title: t.title, ok: false, reason: error instanceof Error ? error.message : "응답을 확인하지 못했습니다." };
        }
      })
    );
    await fetchTopics();
    const failed = results.filter((result) => !result.ok);
    if (failed.length > 0) {
      const details = failed.map((result) => `${result.title}: ${result.reason ?? "조건 미충족"}`);
      setNotice({
        // 전체 실패가 아니라 일부 보류다 — 성공한 건이 섞여 있으므로 `fail`이 아니라 `warn`.
        tone: "warn",
        title: `검토 완료 ${results.length - failed.length}건, 보류 ${failed.length}건`,
        lines: details,
      });
    } else setNotice({ tone: "ok", title: `${results.length}건의 검토를 완료했습니다.` });
    } finally { completingRef.current = false; setCompletingReviews(false); }
  }

  // 확인 단계와 실행 단계를 나눈다 — `confirm()`이 동기로 값을 돌려주던 자리를 상태로
  // 바꾸면 "묻기"와 "하기"가 서로 다른 렌더에서 일어나므로 함수도 나뉘어야 한다.
  function requestGenerateSelectedDrafts() {
    if (batchRef.current) return;
    const total = selectedQueuedTargets.length;
    if (total === 0) return;
    setConfirmBatch({ total, concurrency: Math.min(batchDraftConcurrency, total), topicIds: selectedQueuedTargets.map((topic) => topic.id) });
  }

  async function generateSelectedDrafts() {
    const confirmedTopicIds = [...(confirmBatch?.topicIds ?? [])].sort((a, b) => a - b);
    const confirmedIds = new Set(confirmedTopicIds);
    setConfirmBatch(null);
    if (batchRef.current) return;
    const targets = selectedQueuedTargets.filter((topic) => confirmedIds.has(topic.id));
    if (targets.length === 0) return;
    const manualBatch = { batchId: crypto.randomUUID(), topicIds: confirmedTopicIds };
    const concurrency = Math.min(batchDraftConcurrency, targets.length);
    for (const target of targets) uncertainRef.current.delete(target.id);
    batchRef.current = true;
    setBatchProgress({ running: true, total: targets.length, done: 0, failed: 0, held: 0 });
    try {
      let nextIndex = 0;
      let done = 0;
      let failed = 0;
      let held = 0;
      let skipped = 0;
      const workers = Array.from({ length: concurrency }, async () => {
        // 연결을 잃은 서버 작업은 계속 실행될 수 있다. 그 자리에 다음 유료 작업을 넣지 않는다.
        while (!disposedRef.current && !targets.some((topic) => uncertainRef.current.has(topic.id)) && nextIndex < targets.length) {
          const target = targets[nextIndex++];
          setBatchProgress({
            running: true,
            total: targets.length,
            done,
            failed,
            held,
            currentTitle: target.title,
          });
          // 배치 중에는 실패해도 alert로 멈추지 않는다(자리 비운 사이 정지 방지).
          // silent=true가 alert를 끈다. 취소(skipped)는 실패로 세지 않는다.
          const result = await generateDraft(target.id, { silent: true, manualBatch });
          if (result === "done") done++;
          else if (result === "held") held++;
          else if (result === "skipped") skipped++;
          else failed++;
          setSelectedQueuedIds((prev) => {
            const next = new Set(prev);
            next.delete(target.id);
            return next;
          });
          setBatchProgress({
            running: true,
            total: targets.length,
            done,
            failed,
            held,
            currentTitle: target.title,
          });
        }
      });
      await Promise.all(workers);
      const unstarted = targets.length - nextIndex;
      if (!disposedRef.current && (failed > 0 || skipped > 0 || held > 0 || unstarted > 0)) {
        // 배치 전체가 끝난 뒤 한 번만 요약 통지 (중간 블로킹 없음).
        const parts = [`성공 ${done}`];
        if (failed > 0) parts.push(`실패 ${failed}`);
        if (held > 0) parts.push(`확인 보류 ${held}`);
        if (skipped > 0) parts.push(`취소·건너뜀 ${skipped}`);
        if (unstarted > 0) parts.push(`아직 시작하지 않음 ${unstarted}`);
        setNotice({
          // 취소만 있으면 사용자가 스스로 멈춘 것이라 경고할 일이 아니다.
          tone: failed > 0 || held > 0 ? "warn" : "ok",
          title: `일괄 처리 종료 · ${parts.join(" / ")}`,
          lines: [
            ...(failed > 0 ? ["실패한 카드는 카드의 생성 버튼으로 다시 시도할 수 있습니다."] : []),
             ...(held > 0 ? ["보류된 원고는 카드와 편집 화면에서 현재 원인·이미지·복구 이력을 확인해주세요."] : []),
          ],
        });
      }
    } finally {
      batchRef.current = false;
      setBatchProgress(null);
      if (!disposedRef.current) await fetchTopics();
    }
  }

  // 발행 완료 섹션은 기본 접기 — 한 번만 적용 (사용자가 명시적으로 펼치면 그 결정 존중)
  useEffect(() => {
    if (topics.length === 0) return;
    const initialized = sessionStorage.getItem("studio.collapseInit");
    if (initialized) return;
    queueMicrotask(() => {
      setCollapsed((prev) => {
        const next = new Set(prev);
        const publishedGroups = collectGroupKeys(topics, "published", "published");
        publishedGroups.forEach((k) => next.add(k));
        saveCollapsed(next);
        return next;
      });
    });
    sessionStorage.setItem("studio.collapseInit", "1");
  }, [topics]);

  function toggleGroup(key: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveCollapsed(next);
      return next;
    });
  }

  async function suggestTopics(category: string | null) {
    const key = category ?? "*";
    if (suggesting) return;
    setSuggesting(key);
    setSuggestError(null);
    try {
      const res = await fetch("/api/topics/suggest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(category ? { category } : {}),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? "추천 실패");
      }
      const { ids, added, skipped, warnings = [], dedupeRejected = [] } = (await res.json()) as TopicRecommendationResponse;
      if (ids?.length) markIdsAsNew(ids);
      setNotice({
        tone: warnings.length > 0 || added === 0 ? "warn" : "ok",
        polite: true,
        title: `추천 주제 ${added}건 추가`,
        lines: [
          ...(skipped ? [skipped] : []),
          ...warnings.map((warning) => `추천 참고: ${warning}`),
          ...(added === 0 && !skipped
            ? ["이번 탐색에서 채택할 후보가 없었습니다."] : []),
          ...dedupeRejected.map((item) => `후보 제외: ${item.title} / 비교 대상: ${item.against} / ${item.reason}`),
        ],
      });
      await fetchTopics();
      await fetchClusters();
    } catch (err) {
      setSuggestError(err instanceof Error ? err.message : String(err));
    } finally {
      setSuggesting(null);
    }
  }

  async function deleteTopic(topicId: number) {
    if (deletingRef.current.has(topicId)) return;
    deletingRef.current.add(topicId);
    setConfirmDelete(null);
    try {
      const response = await fetch(`/api/topics/${topicId}`, { method: "DELETE" });
      if (!response.ok) {
        const result = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(result.error ?? `HTTP ${response.status}`);
      }
      setTopics((prev) => prev.filter((t) => t.id !== topicId));
      clearNewMark(topicId);
      await Promise.all([fetchTopics(), fetchClusters()]);
    } catch (error) {
      setNotice({ tone: "fail", title: "삭제 결과 확인 필요", lines: [error instanceof Error ? error.message : "삭제 응답을 받지 못해 카드를 유지했습니다."] });
      await fetchTopics();
    } finally { deletingRef.current.delete(topicId); }
  }

  /**
   * 예약 등록됨 → 예약 대기 되돌리기. 카드 한 장도 섹션 전체도 이 함수를 지난다.
   *
   * 되돌릴 수 있는지는 서버가 판단한다(`schedule-revert.ts`) — 네이버에 이미 등록된 예약은
   * 되돌리면 같은 글이 두 번 발행되므로 건너뛰고, 그 사유를 문장으로 돌려준다. 화면이
   * 사유를 자체 판단하지 않는 이유는 규칙이 두 벌이 되면 한쪽만 낡기 때문이다.
   */
  async function revertScheduled(topicIds: number[]) {
    if (topicIds.length === 0 || revertingRef.current) return;
    revertingRef.current = true;
    setReverting(true);
    try {
      const res = await fetch("/api/publish/schedules/revert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topicIds }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        reverted?: number;
        skipped?: { title: string; message: string }[];
        restored?: { id: number; title: string; status: "review" | "review_done"; reasons: string[] }[];
      };
      if (!res.ok) {
        setNotice({ tone: "fail", title: `되돌리기 실패: ${data.error ?? `HTTP ${res.status}`}` });
        return;
      }
      if (!Array.isArray(data.restored) || !Array.isArray(data.skipped) || data.restored.length !== data.reverted) {
        throw new ObservationError("되돌리기 응답을 확인하지 못했습니다. 현재 서버 상태를 다시 조회합니다.");
      }
      setSelectedScheduledIds(new Set());
      await fetchTopics();
      await fetchClusters();
      const skipped = data.skipped ?? [];
      const restored = data.restored ?? [];
      const held = restored.filter((item) => item.status === "review");
      const ready = restored.filter((item) => item.status === "review_done");
      setNotice({ tone: skipped.length || held.length ? "warn" : "ok",
        title: `예약 대기 ${ready.length}건 · 검토로 이동 ${held.length}건 · 건너뜀 ${skipped.length}건`,
        lines: [...held.map((item) => `${item.title}: ${item.reasons.join(" / ")}`), ...skipped.map((item) => `${item.title}: ${item.message}`)] });
    } catch (error) {
      setNotice({ tone: "fail", title: "예약 되돌리기 결과 확인 필요", lines: [String(error)] });
      await fetchTopics();
    } finally {
      revertingRef.current = false;
      setReverting(false);
    }
  }

  function toggleScheduledSelection(topicId: number) {
    setSelectedScheduledIds((prev) => {
      const next = new Set(prev);
      if (next.has(topicId)) next.delete(topicId);
      else next.add(topicId);
      return next;
    });
  }

  function selectAllScheduled() {
    setSelectedScheduledIds((prev) => {
      const next = new Set(prev);
      for (const t of filteredTopics) {
        if (workflowOf(t).canRevert) next.add(t.id);
      }
      return next;
    });
  }

  function requestRevertSelectedScheduled() {
    if (reverting) return;
    const total = selectedScheduledTopicIds().length;
    if (total === 0) return;
    setConfirmRevert({ total });
  }

  async function revertSelectedScheduled() {
    setConfirmRevert(null);
    await revertScheduled(selectedScheduledTopicIds());
  }

  // 되돌릴 대상은 **보이는 카드 중 선택된 것**이다. 필터로 감춰 둔 카드까지 되돌리면
  // 화면에서 확인하지 않은 글이 움직인다(섹션 머리글의 개수도 같은 집합을 센다).
  function selectedScheduledTopicIds(): number[] {
    return filteredTopics
      .filter((t) => workflowOf(t).canRevert && selectedScheduledIds.has(t.id))
      .map((t) => t.id);
  }

  // 진행 중인 토픽이 1개 이상 있으면 1초 ticker를 돌려 elapsed UI 갱신.
  useEffect(() => {
    if (creatingMap.size === 0) return;
    const interval = setInterval(() => setProgressNow(nowMs()), 1000);
    return () => clearInterval(interval);
  }, [creatingMap.size]);

  function setCreatingFor(topicId: number, next: CreatingState | null) {
    const m = new Map(creatingRef.current);
    if (next) m.set(topicId, next);
    else m.delete(topicId);
    creatingRef.current = m;
    setCreatingMap(m);
  }

  async function cancelGeneration(topicId: number) {
    const current = creatingRef.current.get(topicId);
    if (!current) return;
    if (current.phase === "thumbnailing" || current.canCancel === false) {
      setNotice({ tone: "warn", title: "서버의 처리 결과를 기다리고 있습니다", lines: ["진행 표시를 닫는 것으로 작업을 취소하지 않습니다. 완료 후 저장된 결과를 확인해주세요."] });
      return;
    }
    if (current.cancelRequested) return;
    setCreatingFor(topicId, { ...current, cancelRequested: true, statusText: "취소 요청을 확인하고 있습니다." });
    try {
      const response = await fetch(`/api/draft/${topicId}`, { method: "DELETE" });
      const result = await response.json() as { alreadyDone?: boolean; error?: string };
      if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
      if (result.alreadyDone) {
        const latest = creatingRef.current.get(topicId);
        if (latest?.abort === current.abort) setCreatingFor(topicId, { ...latest, cancelRequested: false });
        setNotice({ tone: "warn", title: "취소할 작성 작업이 없습니다", lines: ["이미 끝났거나 다음 단계로 이동했습니다. 현재 서버 상태를 다시 확인합니다."] });
        await fetchTopics();
      }
      // 최종 cancelled 이벤트 전에는 토픽 상태를 되돌리거나 완료한 척하지 않는다.
    } catch (error) {
      const latest = creatingRef.current.get(topicId);
      if (latest?.abort === current.abort) setCreatingFor(topicId, { ...latest, cancelRequested: false });
      setNotice({ tone: "fail", title: "취소 요청 확인 실패", lines: [String(error)] });
    }
  }

  // 관찰 모드는 GET과 현재 상태 조회만 한다. 종료를 확인하지 못한 연결은 성공으로 세지 않는다.
  async function generateDraft(topicId: number, opts?: {
    silent?: boolean;
    observeOnly?: boolean;
    manualBatch?: { batchId: string; topicIds: number[] };
  }): Promise<"done" | "failed" | "skipped" | "held"> {
    if (creatingRef.current.has(topicId)) return "skipped";
    if (!opts?.observeOnly) { clearNewMark(topicId); uncertainRef.current.delete(topicId); }

    const abort = new AbortController();
    const now0 = nowMs();
    const state: CreatingState = {
      topicId,
      draftId: null,
      phase: "evidence",
      abort,
      startedAt: now0,
      outputTokens: 0,
      outputChars: 0,
      estimatedTotal: 5000,
      lastTokenAt: now0,
      thumbsTotal: 0,
      thumbsDone: 0,
    };
    setCreatingFor(topicId, state);
    setProgressNow(now0);
    if (!opts?.observeOnly) setTopics((prev) =>
      prev.map((t) => (t.id === topicId ? { ...t, status: "drafting", workflow: undefined } : t))
    );

    let draftIdForThumbs: number | null = null;

    try {
      const res = await fetch(`/api/draft/${topicId}`, {
        method: opts?.observeOnly ? "GET" : "POST",
        headers: {
          Accept: "text/event-stream",
          ...(opts?.manualBatch ? {
            "Content-Type": "application/json",
            "X-Manual-Draft-Batch-Id": opts.manualBatch.batchId,
          } : {}),
        },
        body: opts?.manualBatch ? JSON.stringify(opts.manualBatch) : undefined,
        signal: abort.signal,
      }).catch((error) => {
        if (abort.signal.aborted) throw error;
        throw new ObservationError("작성 요청의 응답을 받지 못했습니다. 새 작업을 추가하지 않고 현재 상태를 확인합니다.");
      });
      if (opts?.observeOnly && res.status === 204) return "skipped";
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }

      let draftCancelled = false;
      let evidenceHold: string[] | null = null;
      let imagesReady = false;
      let terminalSeen = false;
      try { await consumeSseResponse(res, async ({ type, data }) => {
        if (creatingRef.current.get(topicId)?.abort !== abort) return false;
        if (type === "progress") {
          const progress = data as { outputTokens: number; outputChars?: number; estimatedTotal: number };
          const previous = creatingRef.current.get(topicId) ?? state;
          const next: CreatingState = {
            ...previous,
            phase: "drafting",
            outputTokens: progress.outputTokens,
            outputChars: progress.outputChars ?? 0,
            estimatedTotal: progress.estimatedTotal,
            lastTokenAt: nowMs(),
          };
          setCreatingFor(topicId, next);
          setProgressNow(next.lastTokenAt);
        } else if (type === "notice") {
          const notice = data as { message?: string; recovery?: boolean; phase?: string };
          if (notice.message) {
            const previous = creatingRef.current.get(topicId) ?? state;
            setCreatingFor(topicId, { ...previous,
              phase: notice.phase === "title" ? "title" : notice.recovery ? "recovery" : previous.phase,
              statusText: notice.message, lastTokenAt: nowMs() });
          }
        } else if (type === "done") {
          terminalSeen = true;
          const outcome = data as { draft_id: number; held?: boolean; reasons?: string[]; imagesReady?: boolean };
          draftIdForThumbs = outcome.draft_id;
          imagesReady = outcome.imagesReady === true;
          if (outcome.held) evidenceHold = outcome.reasons ?? ["현재 원고의 확인이 필요합니다."];
          return false;
        } else if (type === "error") {
          terminalSeen = true;
          throw new Error((data as { message: string }).message);
        } else if (type === "cancelled") {
          terminalSeen = true;
          draftCancelled = true;
          await fetchTopics();
          return false;
        }
      }); } catch (error) {
        if (!terminalSeen && !abort.signal.aborted) throw new ObservationError("작성 진행 연결이 끊겼습니다. 서버 작업을 다시 조회합니다.");
        throw error;
      }
      if (!terminalSeen) throw new ObservationError("작성 종료 응답을 받지 못했습니다. 서버 작업을 다시 조회합니다.");
      if (draftCancelled) return "skipped";
      if (evidenceHold) {
        if (!opts?.silent) setNotice({ tone: "warn", title: "이 글은 확인 보류 상태입니다", lines: evidenceHold });
        await fetchTopics();
        return "held";
      }
      if (imagesReady) {
        await fetchTopics();
        return "done";
      }
      if (opts?.observeOnly) { await fetchTopics(); return "done"; }

      // ===== 초안 완료 → 썸네일 자동 생성 단계 =====
      if (draftIdForThumbs == null) {
        await fetchTopics();
        return "failed"; // 초안 done을 못 받음 = 초안 생성 실패.
      }
      // 이미지 실패는 원고를 보존한 채 복구한다. 연결 유실은 실제 실패로 단정해 재생성하지 않는다.
      try {
        await runThumbnailPhase(topicId, draftIdForThumbs, abort);
      } catch (thumbErr) {
        const te = thumbErr as Error;
        if (abort.signal.aborted) { uncertainRef.current.add(topicId); return "held"; }
        if (te.name === "AbortError") return "skipped";
        if (thumbErr instanceof ObservationError) {
          uncertainRef.current.add(topicId);
          if (!opts?.silent) setNotice({ tone: "warn", title: "이미지 작업 결과 확인 중", lines: [thumbErr.message] });
          await fetchTopics();
          return "held";
        }
        try {
          const current = creatingRef.current.get(topicId) ?? state;
          setCreatingFor(topicId, { ...current, phase: "recovery", canCancel: false, statusText: "이미지 오류 원인별 자동 복구 중" });
          const saved = await fetch(`/api/drafts/${draftIdForThumbs}`, { cache: "no-store", signal: abort.signal });
          if (!saved.ok) throw new Error("복구할 원고를 다시 읽지 못했습니다.");
          const snapshot = await saved.json() as { revision: string };
          const response = await fetch(`/api/drafts/${draftIdForThumbs}/recovery`, {
            method: "POST", headers: { "Content-Type": "application/json" }, signal: abort.signal,
            body: JSON.stringify({ expectedRevision: snapshot.revision }),
          }).catch(() => { throw new ObservationError("복구 요청의 응답을 받지 못했습니다. 서버 작업의 종료 여부는 확인되지 않았습니다."); });
          const recovery = await response.json().catch(() => {
            throw new ObservationError("복구 응답을 읽지 못했습니다. 서버 작업의 종료 여부는 확인되지 않았습니다.");
          }) as { ready?: boolean; reasons?: string[]; error?: string };
          if (!recovery || (typeof recovery.ready !== "boolean" && !(typeof recovery.error === "string" && !response.ok))) {
            throw new ObservationError("복구 결과 형식을 확인하지 못했습니다. 새 작업을 추가하지 않습니다.");
          }
          if (!response.ok || !recovery.ready) throw new Error(recovery.reasons?.join(" / ") || recovery.error || "자동 복구 상한 안에서 해결하지 못했습니다.");
        } catch (recoveryError) {
          if (abort.signal.aborted || recoveryError instanceof ObservationError) {
            uncertainRef.current.add(topicId);
            if (!disposedRef.current && !opts?.silent) setNotice({ tone: "warn", title: "복구 작업 결과 확인 필요", lines: [String(recoveryError)] });
            await fetchTopics();
            return "held";
          }
          if (!opts?.silent) setNotice({ tone: "warn", title: "자동 복구 후에도 확인이 필요합니다", lines: [String(recoveryError)] });
          await fetchTopics();
          return "held";
        }
      }
      await fetchTopics();
      return "done";
    } catch (err) {
      const e = err as Error;
      if (e.name === "AbortError") {
        if (abort.signal.aborted) { uncertainRef.current.add(topicId); return "held"; }
        return "skipped";
      }
      if (err instanceof ObservationError) {
        uncertainRef.current.add(topicId);
        if (!opts?.silent) setNotice({ tone: "warn", title: "작성 결과 확인 중", lines: [err.message] });
        await fetchTopics();
        return "held";
      }
      if (!opts?.silent) setNotice({ tone: "fail", title: "초안 생성 실패", lines: [e.message] });
      await fetchTopics();
      return "failed";
    } finally {
      if (creatingRef.current.get(topicId)?.abort === abort) setCreatingFor(topicId, null);
      if (opts?.observeOnly && !abort.signal.aborted) void fetchTopics();
    }
  }

  // 썸네일 생성 SSE 처리. 초안 done 직후 같은 카드의 phase를 'thumbnailing'으로 바꾸고
  // /api/drafts/{id}/thumbnails SSE를 끝까지 소비.
  async function runThumbnailPhase(
    topicId: number,
    draftId: number,
    abort: AbortController,
    observeOnly = false
  ) {
    const now0 = nowMs();
    setCreatingFor(topicId, {
      topicId,
      draftId,
      phase: "thumbnailing",
      abort,
      startedAt: now0,
      outputTokens: 0,
      outputChars: 0,
      estimatedTotal: 0,
      lastTokenAt: now0,
      thumbsTotal: 0,
      thumbsDone: 0,
    });
    if (!observeOnly) setTopics((prev) =>
      prev.map((t) => (t.id === topicId ? { ...t, status: "thumbnailing", workflow: undefined } : t))
    );

    const res = await fetch(`/api/drafts/${draftId}/thumbnails`, {
      method: observeOnly ? "GET" : "POST",
      headers: { Accept: "text/event-stream" },
      signal: abort.signal,
    }).catch((error) => {
      if (abort.signal.aborted) throw error;
      throw new ObservationError("이미지 요청의 응답을 받지 못했습니다. 현재 서버 작업을 확인합니다.");
    });
    if (observeOnly && res.status === 204) return;
    if (!res.ok || !res.body) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new ObservationError(data.error ?? `이미지 진행 HTTP ${res.status}`);
    }
    let terminalSeen = false;
    let partialMessage: string | null = null;
    try { await consumeSseResponse(res, ({ type, data }) => {
      const current = creatingRef.current.get(topicId);
      if (!current || current.abort !== abort) return false;
      if (type === "init") {
        const progress = data as { slots: { sectionIndex: number }[]; images?: { sectionIndex: number; status: string; imageUrl?: string | null }[]; startedAt?: number };
        const thumbSlots: NonNullable<CreatingState["thumbSlots"]> = {};
        for (const slot of progress.slots) thumbSlots[slot.sectionIndex] = "pending";
        for (const image of progress.images ?? []) {
          thumbSlots[image.sectionIndex] = image.status === "done" && image.imageUrl ? "done" : image.status === "failed" ? "failed" : "pending";
        }
        setCreatingFor(topicId, {
          ...current,
          thumbSlots,
          thumbsTotal: progress.slots.length,
          thumbsDone: Object.values(thumbSlots).filter((status) => status === "done").length,
          thumbsFailed: Object.values(thumbSlots).filter((status) => status === "failed").length,
          startedAt: progress.startedAt ?? current.startedAt,
          lastTokenAt: nowMs(),
        });
      } else if (type === "image") {
        const image = data as { sectionIndex: number; status: string; imageUrl?: string | null };
        if (!Number.isInteger(image.sectionIndex) || image.sectionIndex < -1) throw new ObservationError("이미지 자리 정보를 읽지 못했습니다.");
        const thumbSlots = { ...current.thumbSlots,
          [image.sectionIndex]: image.status === "done" && image.imageUrl ? "done" as const : image.status === "failed" ? "failed" as const : "pending" as const };
        setCreatingFor(topicId, {
          ...current,
          thumbSlots,
          thumbsDone: Object.values(thumbSlots).filter((status) => status === "done").length,
          thumbsFailed: Object.values(thumbSlots).filter((status) => status === "failed").length,
          lastTokenAt: nowMs(),
        });
        setProgressNow(nowMs());
      } else if (type === "error") {
        terminalSeen = true;
        throw new Error((data as { message: string }).message);
      } else if (type === "partial") {
        partialMessage = (data as { message?: string }).message ?? "일부 본문 이미지 생성에 실패했습니다.";
      } else if (type === "cancelled") {
        terminalSeen = true;
        throw new DOMException("이미지 작업이 취소되었습니다.", "AbortError");
      } else if (type === "done") {
        terminalSeen = true;
        const result = data as { outcome?: string; message?: string };
        if (result.outcome === "partial" || result.outcome === "error") partialMessage = result.message ?? "이미지 준비가 완료되지 않았습니다.";
        if (!partialMessage && (current.thumbsTotal <= 0 || current.thumbsDone !== current.thumbsTotal || current.thumbsFailed)) {
          throw new ObservationError("이미지 종료는 받았지만 전체 준비 상태를 확인하지 못했습니다.");
        }
        return false;
      }
    }); } catch (error) {
      if (!terminalSeen && !abort.signal.aborted) throw new ObservationError("이미지 진행 연결이 끊겼습니다. 서버 작업을 다시 조회합니다.");
      throw error;
    }
    if (!terminalSeen) throw new ObservationError("이미지 종료 응답을 받지 못했습니다. 서버 작업을 다시 조회합니다.");
    if (partialMessage) throw new Error(partialMessage);
  }

  const categories = useMemo(
    () => [...new Set([...SUGGEST_CATEGORIES, ...topics.map((t) => t.category)])].sort(),
    [topics]
  );
  const filteredTopics = useMemo(
    () => filterTopics(topics, topicQuery, statusFilter, categoryFilter),
    [topics, topicQuery, statusFilter, categoryFilter]
  );
  const hasActiveFilters = topicQuery.trim() !== "" || statusFilter !== "all" || categoryFilter !== "all";
  const grouped = useMemo(() => groupBySection(filteredTopics, { includeEmptyCandidates: !hasActiveFilters }), [filteredTopics, hasActiveFilters]);
  const selectedQueuedTargets = filteredTopics.filter(
    (t) => workflowOf(t).state === "queued" && selectedQueuedIds.has(t.id)
  );
  const selectedQueuedCount = selectedQueuedTargets.length;
  const visibleQueuedCount = filteredTopics.filter((t) => workflowOf(t).state === "queued").length;
  const visibleReviewTargets = filteredTopics.filter((t) => t.status === "review" && !workflowOf(t).active && ["review", "held"].includes(workflowOf(t).state));
  const visibleReviewCount = visibleReviewTargets.length;
  const dashboardStats = useMemo(() => buildDashboardStats(topics), [topics]);

  return (
    // `min-h-screen`을 두지 않는다 — 이 화면은 앱 셸의 `<main class="flex-1">` 안에 들어가고
    // 셸 자체가 `min-h-screen`이다. 여기서 또 100vh를 요구하면 상태 바 높이만큼 넘쳐서
    // 내용이 짧아도 스크롤바가 항상 생긴다. 배경·글자색은 `body`가 이미 칠하지만(globals.css)
    // 화면 루트에 명시해 두면 이 조각만 따로 쓸 때도 톤이 유지된다.
    <div className="bg-canvas text-ink">
      {/* `sticky`를 뺐다 — 셸의 상태 바가 이미 `sticky top-0`이라 둘을 함께 붙이면 겹친다.
          제목은 스크롤과 함께 밀려나도 되는 정보고, 상주해야 하는 것(세션·발행 진행·락)은
          전부 상태 바에 있다. */}
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex max-w-7xl flex-col gap-4 px-6 py-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            {/* 브랜드명은 사이드바에 이미 있다. 여기서는 "무슨 화면인가"만 말하고
                블로그 주소를 함께 둔다 — 발행 대상을 헷갈리면 남의 블로그를 조작한다. */}
            <h1 className="truncate text-xl font-black tracking-tight text-ink md:text-2xl">
              {BLOG_NAME} 운영 센터
            </h1>
            <p className="mt-0.5 truncate text-sm text-ink-mid">
              <span className="font-mono">{blogUrl(blogId)}</span> · 주제 발굴부터 예약 발행까지
            </p>
          </div>
          {/* 헤더 컨트롤을 두 그룹으로: 모니터링(구분선 왼쪽) vs 핵심 액션(오른쪽).
              이웃 자동화·설정 링크는 **뺐다** — 사이드바에 같은 항목이 있고, 밀도 9/10에서
              같은 목적지를 두 번 두면 정작 이 화면에서만 할 수 있는 동작이 묻힌다. */}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {/* 모니터링·상태 그룹 */}
            <div className="flex flex-wrap items-center gap-1.5">
              <HealthIndicator />
              <NaverSessionControl />
              <ScheduleQueueControl />
            </div>
            {/* 구분선은 컨트롤 경계가 아니라 그룹 구분이다. `line`(#CBD5E1)은 캔버스에서
                1.25:1로 사실상 안 보이므로 `line-strong`(#64748B, 4.01:1)으로 올린다
                — 장식이라 대비 기준 대상은 아니지만 보여야 의미가 있다. */}
            <span className="mx-0.5 hidden h-6 w-px bg-line-strong lg:block" aria-hidden="true" />
            {/* 핵심 액션 그룹 */}
            <div className="flex flex-wrap items-center gap-1.5">
              <PublishSettingsControl />
              <AutopilotControl />
              <BatchDraftButton
                selectedCount={selectedQueuedCount}
                progress={batchProgress}
                onRun={requestGenerateSelectedDrafts}
                onClear={() => setSelectedQueuedIds(new Set())}
              />
              <PublishButton
                reviewDoneCount={topics.filter((t) => t.status === "review_done").length}
                pendingScheduleCount={topics.filter(
                  (t) => t.schedule_status === "pending" || t.schedule_status === "processing"
                ).length}
                onPublished={fetchTopics}
                onItemProgress={(progress) => {
                  setPublishProgressMap((prev) => {
                    const next = new Map(prev);
                    if (progress.percent >= 1) next.delete(progress.draftId);
                    else next.set(progress.draftId, progress);
                    return next;
                  });
                }}
              />
              {/* `secondary`(면은 있지만 accent는 아님)를 쓴다. 이 화면의 주 동작은 예약
                  등록(`default`, accent 채움)이라 그 옆에 또 accent를 놓으면 위계가 사라진다.
                  그렇다고 `outline`으로 내리면 왼쪽 모니터링 버튼들과 구분이 안 된다. */}
              <Button
                variant="secondary"
                size="md"
                onClick={() => suggestTopics(null)}
                disabled={suggesting !== null}
                title="모든 카테고리에 신규 주제 추천 (트렌드 데이터 반영)"
              >
                <Wand2
                  className={cn("h-3.5 w-3.5", suggesting === "*" && "animate-pulse")}
                  aria-hidden="true"
                />
                {suggesting === "*" ? "추천 중..." : "새 주제 추천"}
              </Button>
              <Badge tone="neutral" className="ml-1">
                주제 <span className="tabular font-mono">{topics.length}</span>개
              </Badge>
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-8 px-6 py-7">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-mid">
          <span>{lastReadAt ? `최근 조회 ${new Date(lastReadAt).toLocaleString("ko-KR")}` : "서버에서 받은 목록 · 최신 상태 확인 중"}</span>
          <Button variant="outline" size="sm" disabled={refreshing} onClick={() => void refreshHome()}>{refreshing ? "조회 중" : "다시 조회"}</Button>
          {topicsError && <p className="w-full text-fail-fg" role="alert">{topicsError}</p>}
          {clustersError && <p className="w-full text-warn-fg" role="alert">{clustersError}</p>}
        </div>
        <DashboardSummary stats={dashboardStats} />
        <AutoRunPanel />
        {/* 사이드바의 `/#topics`가 도착하는 자리. **`scroll-mt`가 필요하다** — 상태 바가
            `sticky top-0`이라 앵커로 점프하면 섹션 머리글이 그 아래로 숨는다. */}
        <div id="topics" className="scroll-mt-16 space-y-8">
          <TopicFilterBar
            query={topicQuery}
            status={statusFilter}
            category={categoryFilter}
            categories={categories}
            totalCount={topics.length}
            filteredCount={filteredTopics.length}
            visibleQueuedCount={visibleQueuedCount}
            visibleReviewCount={visibleReviewCount}
            hasActiveFilters={hasActiveFilters}
            batchRunning={(batchProgress?.running ?? false) || completingReviews}
            onQueryChange={setTopicQuery}
            onStatusChange={setStatusFilter}
            onCategoryChange={setCategoryFilter}
            onClear={clearTopicFilters}
            onSelectQueued={selectVisibleQueued}
            onCompleteReviews={completeVisibleReviews}
          />
          {suggestError && (
            // 추천이 실패하면 주제가 늘지 않는다 — 사용자가 다시 눌러야 하므로 `alert`.
            <div
              className="rounded-md border border-fail/40 bg-fail/10 p-3 text-sm font-semibold text-fail-fg"
              role="alert"
            >
              추천 실패: {suggestError}
            </div>
          )}
          <TopicSections
            filteredTopics={filteredTopics}
            grouped={grouped}
            collapsed={collapsed}
            suggesting={suggesting}
            creatingMap={creatingMap}
            progressNow={progressNow}
            newIds={newIds}
            selectedQueuedIds={selectedQueuedIds}
            selectedScheduledIds={selectedScheduledIds}
            publishProgressMap={publishProgressMap}
            batchRunning={batchProgress?.running ?? false}
            reverting={reverting}
            onToggleGroup={toggleGroup}
            onSuggestTopics={suggestTopics}
            onToggleQueuedSelection={toggleQueuedSelection}
            onToggleScheduledSelection={toggleScheduledSelection}
            onSelectAllScheduled={selectAllScheduled}
            onClearScheduledSelection={() => setSelectedScheduledIds(new Set())}
            onRevertSelectedScheduled={requestRevertSelectedScheduled}
            onGenerate={generateDraft}
            onCancel={cancelGeneration}
            onRevertScheduled={(topicId) => void revertScheduled([topicId])}
            onDelete={(topicId, status) => setConfirmDelete({ topicId, status })}
          />
        </div>
        <details className="rounded-xl border border-line bg-surface p-4">
          <summary className="cursor-pointer text-sm font-semibold text-ink">주제별 분포</summary>
          <div className="mt-4">{clustersLoaded ? <TopicClusterMap clusters={clusters} /> : <p className="text-sm text-ink-mid">{clustersError ? "주제 분포를 조회하지 못했습니다. 다시 조회해주세요." : "주제 분포를 읽고 있습니다."}</p>}</div>
        </details>
      </main>

      {notice && <NoticePanel notice={notice} onClose={() => setNotice(null)} />}

      {/* 일괄 생성 확인. 되돌릴 수 없는 동작은 아니지만 **돈이 드는 동작**이라 묻는다
          (주제마다 LLM 본문 + 이미지 5장). 동시 실행 수를 함께 보여줘야 사용자가
          "얼마나 걸리나"를 가늠할 수 있다. */}
      <Dialog
        open={confirmBatch !== null}
        onClose={() => setConfirmBatch(null)}
        title={`선택한 주제 ${confirmBatch?.total ?? 0}개의 초안을 생성할까요?`}
        description={`${confirmBatch?.concurrency ?? 0}개씩 동시에 생성하고, 초안이 끝나면 이미지 생성까지 이어집니다. 진행 중에는 헤더의 진행률에서 상태를 볼 수 있습니다.`}
        footer={
          <>
            <Button variant="outline" size="md" onClick={() => setConfirmBatch(null)}>
              취소
            </Button>
            <Button size="md" onClick={generateSelectedDrafts}>
              생성 시작
            </Button>
          </>
        }
      />

      {/* 되돌리기 확인. 글이 사라지는 동작은 아니지만 **배정된 발행 시각이 풀린다** —
          다시 예약 등록하면 그때 계산으로 새 시각을 받으므로 그 사실을 말해 둔다. */}
      <Dialog
        open={confirmRevert !== null}
        onClose={() => setConfirmRevert(null)}
        title={`선택한 ${confirmRevert?.total ?? 0}개를 예약 대기로 되돌릴까요?`}
        description="배정된 발행 시각이 풀리고 '예약 등록' 버튼의 대상으로 돌아갑니다. 네이버에 이미 등록된 예약은 되돌리지 않고 건너뜁니다."
        footer={
          <>
            <Button variant="outline" size="md" onClick={() => setConfirmRevert(null)}>
              취소
            </Button>
            <Button size="md" onClick={revertSelectedScheduled}>
              되돌리기
            </Button>
          </>
        }
      />

      {/* 주제 삭제 확인. 문구가 상태마다 다른 게 핵심이다 — `scheduled`는 네이버에 예약된
          글이 남으므로 그 사실을 말하지 않으면 지운 줄 알고 넘어간다. */}
      <Dialog
        open={confirmDelete !== null}
        onClose={() => setConfirmDelete(null)}
        title="이 주제 카드를 삭제할까요?"
        description={
          confirmDelete ? DELETE_MESSAGES[confirmDelete.status] ?? "카드와 연결된 초안이 함께 삭제됩니다." : undefined
        }
        footer={
          <>
            <Button variant="outline" size="md" onClick={() => setConfirmDelete(null)}>
              취소
            </Button>
            <Button
              variant="danger"
              size="md"
              onClick={() => confirmDelete && deleteTopic(confirmDelete.topicId)}
            >
              삭제
            </Button>
          </>
        }
      />
    </div>
  );
}

/**
 * 결과 통지 패널.
 *
 * **화면 아래에 고정한다.** 일괄 생성·검토 완료는 오래 걸리는 작업이라 결과가 나올 때
 * 사용자가 목록 아래쪽을 보고 있을 확률이 높다 — 본문 맨 위에 끼워 넣으면 성공/실패
 * 요약을 아무도 못 본다. 대신 모달로 막지도 않는다(결과는 조치가 아니라 보고다).
 *
 * 모바일에서는 하단 탭 바(56px + safe-area)를 피해 올려야 한다. 안 그러면 통지가 탭 바를
 * 덮어 내비게이션이 눌리지 않는다.
 */
function NoticePanel({ notice, onClose }: { notice: Notice; onClose: () => void }) {
  const TONES: Record<Notice["tone"], { border: string; text: string }> = {
    ok: { border: "border-ok/40", text: "text-ok-fg" },
    warn: { border: "border-warn/40", text: "text-warn-fg" },
    fail: { border: "border-fail/40", text: "text-fail-fg" },
  };
  const tone = TONES[notice.tone];
  return (
    <div
      className={cn(
        "fixed right-4 bottom-[calc(3.5rem+env(safe-area-inset-bottom)+0.5rem)] z-40 w-[min(24rem,calc(100vw-2rem))] rounded-xl border bg-overlay p-3 shadow-lg lg:bottom-4",
        tone.border
      )}
      // 추천의 부분 경고는 재시도 오류가 아니라 결과 보고다. 기존 실패·보류만 즉시 알린다.
      role={notice.polite || notice.tone === "ok" ? "status" : "alert"}
      aria-live={notice.polite || notice.tone === "ok" ? "polite" : "assertive"}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className={cn("text-xs font-bold", tone.text)}>{notice.title}</div>
          {notice.lines && notice.lines.length > 0 && (
            // 예전 `alert`은 `\n`으로 이어 붙였는데, 목록으로 두면 스크린리더가 항목 단위로
            // 읽고 실패 사유가 긴 경우에도 어디까지가 한 건인지 눈으로 구분된다.
            <ul className="mt-1.5 max-h-64 space-y-1 overflow-y-auto text-[11px] leading-snug text-ink-mid">
              {notice.lines.map((line, i) => (
                <li key={i} className="break-words">
                  · {line}
                </li>
              ))}
            </ul>
          )}
        </div>
        <Button variant="ghost" onClick={onClose} aria-label="통지 닫기" className="w-7 shrink-0 px-0">
          <X className="h-3 w-3" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
