"use client";

import { useEffect, useMemo, useRef, useState } from "react";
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
  SUGGEST_CATEGORIES,
} from "./home/topic-utils";
import { TopicSections } from "./home/topic-sections";
import type {
  CreatingState,
  PublishCardProgress,
  Status,
  TopicClusterSummary,
  TopicRow,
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
}

// 주제 카드 삭제 확인 문구. 상태에 따라 결과가 다르다 — 특히 `scheduled`는 네이버에 이미
// 예약된 글이 남으므로 **대시보드에서만 지워진다**는 걸 반드시 말해야 한다.
const DELETE_MESSAGES: Partial<Record<TopicStatus, string>> = {
  review_done: "검토를 마친 초안입니다. 아직 네이버에 등록되지 않았으므로 지금 삭제하면 초안만 사라집니다.",
  scheduled:
    "대시보드에서만 삭제되며, 네이버에 이미 예약된 글은 자동으로 지워지지 않습니다. 필요하면 네이버 블로그 관리에서 예약발행 목록을 직접 정리해주세요.",
};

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
    currentTitle?: string;
  } | null>(null);
  const [topicQuery, setTopicQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<Status | "all">("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [clusters, setClusters] = useState<TopicClusterSummary[]>([]);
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
  const [confirmBatch, setConfirmBatch] = useState<{ total: number; concurrency: number } | null>(
    null
  );
  // 예약 등록됨 → 예약 대기 되돌리기. 확인 대화상자에 개수만 담는다 — 실행 시점에 대상을
  // 다시 뽑기 때문이다(확인을 누르기까지 사이에 선택이나 필터가 바뀔 수 있다).
  const [confirmRevert, setConfirmRevert] = useState<{ total: number } | null>(null);
  const [reverting, setReverting] = useState(false);

  async function fetchTopics() {
    try {
      const res = await fetch("/api/topics", { cache: "no-store" });
      if (!res.ok) return; // API 오류 시 기존 목록 유지 (화면 깨짐 방지)
      const data = (await res.json()) as TopicRow[];
      if (Array.isArray(data)) setTopics(data);
    } catch {
      // 네트워크 오류 — 기존 목록 유지
    }
  }

  async function fetchClusters() {
    try {
      const res = await fetch("/api/topics/clusters", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { clusters?: TopicClusterSummary[] };
      setClusters(Array.isArray(data.clusters) ? data.clusters : []);
    } catch {
      // ignore
    }
  }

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

  // 새로고침 후 자동 재접속:
  // status가 drafting / thumbnailing인 토픽이 있으면 진행 중인 job에 SSE 다시 attach.
  // - drafting: generateDraft를 다시 호출 (이미 진행 중인 job에 서버가 attach시킴)
  // - thumbnailing: runThumbnailPhase를 직접 호출 (draft_id는 initialTopics에서 가져옴)
  useEffect(() => {
    let cancelled = false;
    const ranIds = new Set<number>();
    // 마운트 직후 한 번만 실행. creatingMap에 이미 있으면 스킵.
    queueMicrotask(() => {
      if (cancelled) return;
      for (const t of topics) {
        if (creatingRef.current.has(t.id)) continue;
        if (ranIds.has(t.id)) continue;
        if (t.status === "drafting") {
          ranIds.add(t.id);
          generateDraft(t.id);
        } else if (t.status === "thumbnailing" && t.draft_id != null) {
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
          runThumbnailPhase(t.id, draftId, abort)
            .catch(() => {
              // 실패해도 fetchTopics로 동기화
            })
            .finally(() => {
              setCreatingFor(t.id, null);
              fetchTopics();
            });
        }
      }
    });
    return () => {
      cancelled = true;
    };
    // 의도적으로 deps 비움 — 마운트 시 1회만. 새로고침 케이스 대응 목적.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
        if (t.status === "queued") next.add(t.id);
      }
      return next;
    });
  }

  async function completeVisibleReviews() {
    const targets = filteredTopics.filter((t) => t.status === "review");
    if (targets.length === 0) return;
    const results = await Promise.all(
      targets.map(async (t) => {
        const res = await fetch(`/api/topics/${t.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "review_done" }),
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string; reasons?: string[] };
        return { title: t.title, ok: res.ok, reason: data.reasons?.join(" ") ?? data.error };
      })
    );
    await fetchTopics();
    const failed = results.filter((result) => !result.ok);
    if (failed.length > 0) {
      // 보류 사유는 5건까지만 적는다 — 그 이상은 통지 패널이 화면을 덮고, 어차피 카드마다
      // 같은 사유가 품질 패널에 남아 있다. 잘린 건수는 숨기지 않고 마지막 줄에 적는다.
      const details = failed.slice(0, 5).map((result) => `${result.title}: ${result.reason ?? "조건 미충족"}`);
      setNotice({
        // 전체 실패가 아니라 일부 보류다 — 성공한 건이 섞여 있으므로 `fail`이 아니라 `warn`.
        tone: "warn",
        title: `검토 완료 ${results.length - failed.length}건, 보류 ${failed.length}건`,
        lines: [
          ...details,
          ...(failed.length > details.length ? [`그 외 ${failed.length - details.length}건`] : []),
        ],
      });
    }
  }

  // 확인 단계와 실행 단계를 나눈다 — `confirm()`이 동기로 값을 돌려주던 자리를 상태로
  // 바꾸면 "묻기"와 "하기"가 서로 다른 렌더에서 일어나므로 함수도 나뉘어야 한다.
  function requestGenerateSelectedDrafts() {
    if (batchProgress?.running) return;
    const total = topics.filter((t) => t.status === "queued" && selectedQueuedIds.has(t.id)).length;
    if (total === 0) return;
    setConfirmBatch({ total, concurrency: Math.min(batchDraftConcurrency, total) });
  }

  async function generateSelectedDrafts() {
    setConfirmBatch(null);
    if (batchProgress?.running) return;
    // 대상을 여기서 다시 뽑는다 — 확인을 누르기까지 사이에 선택이 바뀔 수 있고,
    // 확인 대화상자에 담아 둔 목록으로 실행하면 이미 없는 주제를 생성하려 한다.
    const targets = topics.filter((t) => t.status === "queued" && selectedQueuedIds.has(t.id));
    if (targets.length === 0) return;
    const concurrency = Math.min(batchDraftConcurrency, targets.length);

    setBatchProgress({ running: true, total: targets.length, done: 0, failed: 0 });
    try {
      let nextIndex = 0;
      let done = 0;
      let failed = 0;
      let skipped = 0;
      const workers = Array.from({ length: concurrency }, async () => {
        while (nextIndex < targets.length) {
          const target = targets[nextIndex++];
          setBatchProgress({
            running: true,
            total: targets.length,
            done,
            failed,
            currentTitle: target.title,
          });
          // 배치 중에는 실패해도 alert로 멈추지 않는다(자리 비운 사이 정지 방지).
          // silent=true가 alert를 끈다. 취소(skipped)는 실패로 세지 않는다.
          const result = await generateDraft(target.id, { silent: true });
          if (result === "done") done++;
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
            currentTitle: target.title,
          });
        }
      });
      await Promise.all(workers);
      if (failed > 0 || skipped > 0) {
        // 배치 전체가 끝난 뒤 한 번만 요약 통지 (중간 블로킹 없음).
        const parts = [`성공 ${done}`];
        if (failed > 0) parts.push(`실패 ${failed}`);
        if (skipped > 0) parts.push(`취소 ${skipped}`);
        setNotice({
          // 취소만 있으면 사용자가 스스로 멈춘 것이라 경고할 일이 아니다.
          tone: failed > 0 ? "warn" : "ok",
          title: `일괄 생성 완료 — ${parts.join(" / ")}`,
          lines: failed > 0 ? ["실패한 카드는 카드의 생성 버튼으로 다시 시도할 수 있습니다."] : undefined,
        });
      }
    } finally {
      setBatchProgress(null);
      await fetchTopics();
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
      const { ids } = (await res.json()) as { ids?: number[] };
      if (ids?.length) markIdsAsNew(ids);
      await fetchTopics();
      await fetchClusters();
    } catch (err) {
      setSuggestError(err instanceof Error ? err.message : String(err));
    } finally {
      setSuggesting(null);
    }
  }

  async function deleteTopic(topicId: number) {
    setConfirmDelete(null);
    setTopics((prev) => prev.filter((t) => t.id !== topicId));
    clearNewMark(topicId);
    await fetch(`/api/topics/${topicId}`, { method: "DELETE" });
    await fetchClusters();
  }

  /**
   * 예약 등록됨 → 예약 대기 되돌리기. 카드 한 장도 섹션 전체도 이 함수를 지난다.
   *
   * 되돌릴 수 있는지는 서버가 판단한다(`schedule-revert.ts`) — 네이버에 이미 등록된 예약은
   * 되돌리면 같은 글이 두 번 발행되므로 건너뛰고, 그 사유를 문장으로 돌려준다. 화면이
   * 사유를 자체 판단하지 않는 이유는 규칙이 두 벌이 되면 한쪽만 낡기 때문이다.
   */
  async function revertScheduled(topicIds: number[]) {
    if (topicIds.length === 0) return;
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
      };
      if (!res.ok) {
        setNotice({ tone: "fail", title: `되돌리기 실패: ${data.error ?? `HTTP ${res.status}`}` });
        return;
      }
      setSelectedScheduledIds(new Set());
      await fetchTopics();
      await fetchClusters();
      const skipped = data.skipped ?? [];
      if (skipped.length > 0) {
        // 건너뛴 사유는 5건까지만 적는다(검토 완료 통지와 같은 이유 — 그 이상은 패널이
        // 화면을 덮는다). 잘린 건수는 마지막 줄에 남긴다.
        const lines = skipped.slice(0, 5).map((item) => `${item.title}: ${item.message}`);
        setNotice({
          tone: "warn",
          title: `예약 대기로 ${data.reverted ?? 0}건 되돌림, 건너뜀 ${skipped.length}건`,
          lines: [
            ...lines,
            ...(skipped.length > lines.length ? [`그 외 ${skipped.length - lines.length}건`] : []),
          ],
        });
      } else if ((data.reverted ?? 0) > 1) {
        // 한 건은 카드가 그 자리에서 다른 섹션으로 옮겨가므로 통지가 없어도 보인다.
        // 여러 건은 화면 여러 곳이 한꺼번에 바뀌어서 무슨 일이 일어났는지 한 줄이 필요하다.
        setNotice({ tone: "ok", title: `${data.reverted}건을 예약 대기로 되돌렸습니다.` });
      }
    } finally {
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
        if (t.status === "scheduled") next.add(t.id);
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
      .filter((t) => t.status === "scheduled" && selectedScheduledIds.has(t.id))
      .map((t) => t.id);
  }

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchClusters();
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  // 진행 중인 토픽이 1개 이상 있으면 1초 ticker를 돌려 elapsed UI 갱신.
  useEffect(() => {
    if (creatingMap.size === 0) return;
    const interval = setInterval(() => setProgressNow(nowMs()), 1000);
    return () => clearInterval(interval);
  }, [creatingMap.size]);

  function setCreatingFor(topicId: number, next: CreatingState | null) {
    setCreatingMap((prev) => {
      const m = new Map(prev);
      if (next) m.set(topicId, next);
      else m.delete(topicId);
      creatingRef.current = m;
      return m;
    });
  }

  async function cancelGeneration(topicId: number) {
    const current = creatingRef.current.get(topicId);
    if (!current) return;
    // 클라이언트 fetch abort (= SSE 구독만 끊김. job은 영향 ❌)
    current.abort.abort();
    // 서버 job을 명시적으로 취소.
    // drafting 단계: DELETE /api/draft/:topicId → llmStream abort → 토픽 status='queued' 복구.
    // thumbnailing 단계: 진행 중인 generator를 중단할 깔끔한 경로가 없어 그대로 두고
    //   끝까지 가게 둠 (썸네일은 이미 비용 지불 — 결과 캐시로 진행). 사용자에겐 즉시 UI만 정리.
    if (current.phase === "drafting") {
      fetch(`/api/draft/${topicId}`, { method: "DELETE" }).catch(() => {});
      setTopics((prev) =>
        prev.map((t) => (t.id === topicId ? { ...t, status: "queued" } : t))
      );
    } else {
      setTopics((prev) =>
        prev.map((t) => (t.id === topicId ? { ...t, status: "review" } : t))
      );
    }
    setCreatingFor(topicId, null);
    setTimeout(() => {
      fetchTopics();
    }, 500);
  }

  // 반환: 'done'(초안 성공 — 썸네일만 실패해도 초안은 살아 있으므로 done) | 'failed'(초안 실패)
  //        | 'skipped'(사용자 취소). 배치가 종류별로 집계해 취소·썸네일실패를 실패로 오분류하지 않게.
  // opts.silent=true면 실패해도 alert를 띄우지 않는다(배치 중 블로킹 방지).
  async function generateDraft(topicId: number, opts?: { silent?: boolean }): Promise<"done" | "failed" | "skipped"> {
    if (creatingRef.current.has(topicId)) return "skipped";
    clearNewMark(topicId);

    const abort = new AbortController();
    const now0 = nowMs();
    const state: CreatingState = {
      topicId,
      draftId: null,
      phase: "drafting",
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
    setTopics((prev) =>
      prev.map((t) => (t.id === topicId ? { ...t, status: "drafting" } : t))
    );

    let draftIdForThumbs: number | null = null;

    try {
      const res = await fetch(`/api/draft/${topicId}`, {
        method: "POST",
        signal: abort.signal,
      });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }

      let draftCancelled = false;
      await consumeSseResponse(res, async ({ type, data }) => {
        if (type === "progress") {
          const progress = data as { outputTokens: number; outputChars?: number; estimatedTotal: number };
          const previous = creatingRef.current.get(topicId) ?? state;
          const next: CreatingState = {
            ...previous,
            outputTokens: progress.outputTokens,
            outputChars: progress.outputChars ?? 0,
            estimatedTotal: progress.estimatedTotal,
            lastTokenAt: nowMs(),
          };
          setCreatingFor(topicId, next);
          setProgressNow(next.lastTokenAt);
        } else if (type === "done") {
          draftIdForThumbs = (data as { draft_id: number }).draft_id;
          return false;
        } else if (type === "error") {
          throw new Error((data as { message: string }).message);
        } else if (type === "cancelled") {
          draftCancelled = true;
          await fetchTopics();
          return false;
        }
      });
      if (draftCancelled) return "skipped";

      // ===== 초안 완료 → 썸네일 자동 생성 단계 =====
      if (draftIdForThumbs == null) {
        await fetchTopics();
        return "failed"; // 초안 done을 못 받음 = 초안 생성 실패.
      }
      // 초안은 성공. 썸네일 단계가 실패해도 초안(review)은 살아 있으므로 'done'으로 보고,
      // 썸네일 실패만 별도 경고한다(배치에서 '실패'로 오분류하지 않게).
      try {
        await runThumbnailPhase(topicId, draftIdForThumbs, abort);
      } catch (thumbErr) {
        const te = thumbErr as Error;
        if (te.name !== "AbortError" && !opts?.silent) {
          // 초안은 살아 있다는 걸 제목에 넣는다 — "실패"만 보이면 처음부터 다시 만들려 한다.
          setNotice({
            tone: "warn",
            title: "이미지 생성 실패 — 초안은 저장되었습니다",
            lines: [te.message, "카드의 편집 화면에서 이미지만 다시 생성할 수 있습니다."],
          });
        }
      }
      await fetchTopics();
      return "done";
    } catch (err) {
      const e = err as Error;
      if (e.name === "AbortError") {
        // 사용자 취소 (이미 UI 정리됨)
        return "skipped";
      }
      if (!opts?.silent) setNotice({ tone: "fail", title: "초안 생성 실패", lines: [e.message] });
      await fetchTopics();
      return "failed";
    } finally {
      setCreatingFor(topicId, null);
    }
  }

  // 썸네일 생성 SSE 처리. 초안 done 직후 같은 카드의 phase를 'thumbnailing'으로 바꾸고
  // /api/drafts/{id}/thumbnails SSE를 끝까지 소비.
  async function runThumbnailPhase(
    topicId: number,
    draftId: number,
    abort: AbortController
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
    setTopics((prev) =>
      prev.map((t) => (t.id === topicId ? { ...t, status: "thumbnailing" } : t))
    );

    const res = await fetch(`/api/drafts/${draftId}/thumbnails`, {
      method: "POST",
      headers: { Accept: "text/event-stream" },
      signal: abort.signal,
    });
    if (!res.ok || !res.body) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `썸네일 HTTP ${res.status}`);
    }
    await consumeSseResponse(res, ({ type, data }) => {
      const current = creatingRef.current.get(topicId);
      if (!current) return false;
      if (type === "init") {
        const progress = data as { slots: { key: string }[] };
        setCreatingFor(topicId, {
          ...current,
          thumbsTotal: progress.slots.length,
          lastTokenAt: nowMs(),
        });
      } else if (type === "image") {
        setCreatingFor(topicId, {
          ...current,
          thumbsDone: current.thumbsDone + 1,
          lastTokenAt: nowMs(),
        });
        setProgressNow(nowMs());
      } else if (type === "error") {
        throw new Error((data as { message: string }).message);
      } else if (type === "partial") {
        throw new Error((data as { message?: string }).message ?? "일부 본문 이미지 생성에 실패했습니다.");
      } else if (type === "done" || type === "cancelled") {
        return false;
      }
    });
  }

  const categories = useMemo(
    () => [...new Set([...SUGGEST_CATEGORIES, ...topics.map((t) => t.category)])].sort(),
    [topics]
  );
  const filteredTopics = useMemo(
    () => filterTopics(topics, topicQuery, statusFilter, categoryFilter),
    [topics, topicQuery, statusFilter, categoryFilter]
  );
  const grouped = useMemo(() => groupBySection(filteredTopics), [filteredTopics]);
  const selectedQueuedCount = filteredTopics.filter(
    (t) => t.status === "queued" && selectedQueuedIds.has(t.id)
  ).length;
  const visibleQueuedCount = filteredTopics.filter((t) => t.status === "queued").length;
  const visibleReviewCount = filteredTopics.filter((t) => t.status === "review").length;
  const hasActiveFilters = topicQuery.trim() !== "" || statusFilter !== "all" || categoryFilter !== "all";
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
        <DashboardSummary stats={dashboardStats} />
        <AutoRunPanel />
        <TopicClusterMap clusters={clusters} />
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
            batchRunning={batchProgress?.running ?? false}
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
      // 성공은 스스로 끝난 일이라 `status`, 실패·보류는 사람이 손을 봐야 하므로 `alert`.
      role={notice.tone === "ok" ? "status" : "alert"}
      aria-live={notice.tone === "ok" ? "polite" : "assertive"}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className={cn("text-xs font-bold", tone.text)}>{notice.title}</div>
          {notice.lines && notice.lines.length > 0 && (
            // 예전 `alert`은 `\n`으로 이어 붙였는데, 목록으로 두면 스크린리더가 항목 단위로
            // 읽고 실패 사유가 긴 경우에도 어디까지가 한 건인지 눈으로 구분된다.
            <ul className="mt-1.5 space-y-1 text-[11px] leading-snug text-ink-mid">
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
