import { AsyncLocalStorage } from "node:async_hooks";
import { recordAccountEvent } from "./account-events";

// ⚠️ `account-events.ts`와 서로를 import한다(그쪽은 `currentNaverOperation()`을 쓴다).
// 순환이지만 **양쪽 모두 모듈 최상위에서 상대를 부르지 않는다** — 함수 안에서만 부르므로
// 로드 순서와 무관하다. db.ts ↔ settings-store.ts 사례처럼 최상위에서 부르면 깨진다.
//
// 계정 점유를 여기서 기록하는 이유: 보호조치가 걸린 시각에 **무엇이 돌고 있었는지**가
// 사후 판단의 출발점이고, 잠금을 지나지 않는 네이버 작업은 없다. 잡·라우트마다 기록하면
// 새 경로가 하나 빠져도 아무 표시가 없다.

export interface NaverOperation {
  id: symbol;
  owner: string;
  label: string;
  startedAt: number;
  lastProgressAt?: number;
}

// 락이 영구히 붙는 것을 막는 안전장치.
// 2026-07-26 실측: 자동 성과 수집이 Playwright page.evaluate에서 무한 대기에 빠지면
// runWithNaverOperation의 finally에 도달하지 못해 락이 그대로 남았고, 그 결과
// "재로그인"이 3시간 넘게 409(다른 네이버 작업 진행 중)로 막혔다. 세션 만료 →
// 수집 실패 → 락 잔류 → 재로그인 불가 → 세션 계속 만료의 교착이었다.
// 가장 긴 정상 작업(이웃/autopilot maxDuration 3600초)의 2배를 넘긴 락은 죽은 것으로 보고 회수한다.
const STALE_AFTER_MS = 2 * 60 * 60 * 1000;

export interface NaverOperationLease {
  operation: NaverOperation;
  reentrant: boolean;
}

declare global {
  var __naverOperation__: NaverOperation | undefined;
}

const context = new AsyncLocalStorage<NaverOperation>();

export class NaverOperationBusyError extends Error {
  constructor(public readonly operation: NaverOperation) {
    super(`다른 네이버 작업(${operation.label})이 실행 중입니다.`);
    this.name = "NaverOperationBusyError";
  }
}

export function currentNaverOperation(): NaverOperation | undefined {
  return globalThis.__naverOperation__;
}

// 이미 시작한 요청의 결과는 보존하되, 회수된 소유자는 새 계정 작업을 시작하지 못한다.
export function hasLostNaverOperation(): boolean {
  const active = context.getStore();
  return !!active && globalThis.__naverOperation__ !== active;
}

// 실제 단계가 진행될 때만 갱신한다. 단순 타이머로 멈춘 작업을 영원히 살려 두지 않는다.
export function touchNaverOperation(): void {
  const active = context.getStore();
  if (active && globalThis.__naverOperation__ === active) active.lastProgressAt = Date.now();
}

// 죽은 락(STALE_AFTER_MS 초과) 회수. 회수하면 회수된 작업을 돌려준다(로깅용).
function reclaimStaleOperation(nowMs: number): NaverOperation | null {
  const active = globalThis.__naverOperation__;
  if (!active || nowMs - (active.lastProgressAt ?? active.startedAt) < STALE_AFTER_MS) return null;
  globalThis.__naverOperation__ = undefined;
  console.warn(
    `[naver-lock] 멈춘 작업 락 회수: ${active.label}(${active.owner}), ` +
      `${Math.round((nowMs - active.startedAt) / 60_000)}분 경과`
  );
  return active;
}

export function tryAcquireNaverOperation(owner: string, label: string): NaverOperationLease | null {
  const activeContext = context.getStore();
  if (activeContext && globalThis.__naverOperation__ === activeContext) {
    return { operation: activeContext, reentrant: true };
  }
  const reclaimed = reclaimStaleOperation(Date.now());
  if (reclaimed) {
    recordAccountEvent({
      kind: "guard",
      action: "멈춘 작업 잠금 회수",
      outcome: "fail",
      operation: reclaimed.label,
      message: `${reclaimed.label}이 ${Math.round((Date.now() - reclaimed.startedAt) / 60_000)}분째 잠금을 쥐고 있어 회수했습니다.`,
      detail: { owner: reclaimed.owner },
    });
  }
  if (globalThis.__naverOperation__) return null;

  const operation: NaverOperation = { id: Symbol(owner), owner, label, startedAt: Date.now() };
  globalThis.__naverOperation__ = operation;
  recordAccountEvent({
    kind: "operation",
    action: `${label} 시작`,
    outcome: "info",
    operation: label,
    detail: { owner },
  });
  return { operation, reentrant: false };
}

export function releaseNaverOperation(lease: NaverOperationLease): void {
  if (!lease.reentrant && globalThis.__naverOperation__ === lease.operation) {
    globalThis.__naverOperation__ = undefined;
    recordAccountEvent({
      kind: "operation",
      action: `${lease.operation.label} 종료`,
      outcome: "info",
      operation: lease.operation.label,
      detail: {
        owner: lease.operation.owner,
        elapsedMinutes: Math.round((Date.now() - lease.operation.startedAt) / 60_000),
      },
    });
  }
}

export async function runWithNaverOperation<T>(
  lease: NaverOperationLease,
  task: () => Promise<T>
): Promise<T> {
  if (lease.reentrant) return task();
  return context.run(lease.operation, async () => {
    try {
      return await task();
    } finally {
      releaseNaverOperation(lease);
    }
  });
}

export async function runNaverOperation<T>(
  owner: string,
  label: string,
  task: () => Promise<T>
): Promise<T> {
  const lease = tryAcquireNaverOperation(owner, label);
  if (!lease) throw new NaverOperationBusyError(globalThis.__naverOperation__!);
  return runWithNaverOperation(lease, task);
}
