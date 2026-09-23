import type { Job } from "./job-registry";
import { createRecoveryBudget, type RecoveryBudget } from "./recovery-model";
import { intSetting } from "./settings";

const BATCH_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_BATCH_TOPICS = 100;
const MAX_BATCHES = 100;
const BATCH_TTL_MS = 6 * 60 * 60 * 1000;

interface ManualDraftBatch {
  topicIds: number[];
  recoveryBudget: RecoveryBudget;
  completed: Set<number>;
  watched: Set<number>;
  expiresAt: number;
}

export interface ManualDraftBatchInput {
  batchId: unknown;
  topicIds: unknown;
  topicId: number;
}

export type ManualDraftBatchRegistration =
  | { ok: true; batchId: string; recoveryBudget: RecoveryBudget }
  | { ok: false; status: 400 | 409 | 503; error: string };

interface ManualDraftBatchRegistryOptions {
  recoveryLimit?: () => number;
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
  scheduleExpiry?: (callback: () => void, delayMs: number) => void;
}

export interface ManualDraftBatchRegistry {
  register(input: ManualDraftBatchInput): ManualDraftBatchRegistration;
  watch(batchId: string, topicId: number, job: Job): void;
  complete(batchId: string, topicId: number): void;
  size(): number;
}

function defaultScheduleExpiry(callback: () => void, delayMs: number) {
  setTimeout(callback, delayMs).unref?.();
}

export function createManualDraftBatchRegistry(
  options: ManualDraftBatchRegistryOptions = {}
): ManualDraftBatchRegistry {
  const batches = new Map<string, ManualDraftBatch>();
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? BATCH_TTL_MS;
  const maxEntries = options.maxEntries ?? MAX_BATCHES;
  const recoveryLimit = options.recoveryLimit ?? (() => intSetting("recovery_per_run"));
  const scheduleExpiry = options.scheduleExpiry ?? defaultScheduleExpiry;

  const pruneExpired = () => {
    const current = now();
    for (const [batchId, batch] of batches) {
      if (batch.expiresAt <= current) batches.delete(batchId);
    }
  };

  const complete = (batchId: string, topicId: number) => {
    const batch = batches.get(batchId);
    if (!batch || !batch.topicIds.includes(topicId)) return;
    batch.completed.add(topicId);
    if (batch.completed.size === batch.topicIds.length) batches.delete(batchId);
  };

  return {
    register(input) {
      pruneExpired();
      if (typeof input.batchId !== "string" || !BATCH_ID_RE.test(input.batchId)) {
        return { ok: false, status: 400, error: "수동 일괄 생성 ID가 올바르지 않습니다." };
      }
      if (!Array.isArray(input.topicIds) || input.topicIds.length < 1 || input.topicIds.length > MAX_BATCH_TOPICS ||
          input.topicIds.some((id) => !Number.isSafeInteger(id) || (id as number) < 1)) {
        return { ok: false, status: 400, error: "수동 일괄 생성 대상이 올바르지 않습니다." };
      }
      const topicIds = input.topicIds as number[];
      if (topicIds.some((id, index) => index > 0 && topicIds[index - 1] >= id)) {
        return { ok: false, status: 400, error: "수동 일괄 생성 대상은 중복 없이 오름차순이어야 합니다." };
      }
      if (!topicIds.includes(input.topicId)) {
        return { ok: false, status: 400, error: "현재 주제가 수동 일괄 생성 대상에 없습니다." };
      }
      const batchId = input.batchId;

      const existing = batches.get(batchId);
      if (existing) {
        if (existing.topicIds.length !== topicIds.length || existing.topicIds.some((id, index) => id !== topicIds[index])) {
          return { ok: false, status: 409, error: "같은 수동 일괄 생성 ID의 대상 목록이 다릅니다." };
        }
        return { ok: true, batchId, recoveryBudget: existing.recoveryBudget };
      }
      if (batches.size >= maxEntries) {
        return { ok: false, status: 503, error: "진행 중인 수동 일괄 생성이 많습니다. 잠시 후 다시 시도해주세요." };
      }

      const batch: ManualDraftBatch = {
        topicIds: [...topicIds],
        recoveryBudget: createRecoveryBudget(recoveryLimit()),
        completed: new Set(),
        watched: new Set(),
        expiresAt: now() + ttlMs,
      };
      batches.set(batchId, batch);
      // 연결이 끊겨 일부 대상이 시작되지 않아도 레지스트리를 영구 보존하지 않는다.
      scheduleExpiry(() => {
        if (batches.get(batchId) === batch && batch.expiresAt <= now()) batches.delete(batchId);
      }, ttlMs);
      return { ok: true, batchId, recoveryBudget: batch.recoveryBudget };
    },
    watch(batchId, topicId, job) {
      const batch = batches.get(batchId);
      if (!batch || batch.watched.has(topicId)) return;
      batch.watched.add(topicId);
      if (job.finalEvent || job.status !== "running") {
        complete(batchId, topicId);
        return;
      }
      job.emitter.once("final", () => complete(batchId, topicId));
    },
    complete,
    size() {
      pruneExpired();
      return batches.size;
    },
  };
}

declare global {
  var __manualDraftBatchRegistry__: ManualDraftBatchRegistry | undefined;
}

const registry = globalThis.__manualDraftBatchRegistry__ ?? createManualDraftBatchRegistry();
globalThis.__manualDraftBatchRegistry__ = registry;

export const registerManualDraftBatch = registry.register;
export const watchManualDraftBatchJob = registry.watch;
export const completeManualDraftBatchTopic = registry.complete;
