import type { BodyImagesPayload } from "./db";
import { stableTextId } from "./content-hash";

// 원인 코드는 닫힌 집합이다. 저장된 자유 문구를 생성 지시나 코드로 승격하지 않는다.
// 예전 원문 수집 원인(evidence_missing·source_gap…)이 저장돼 있어도 isRecoveryCause가 걸러 낸다.
export const RecoveryCause = {
  write_failed: "write_failed", prohibited_content: "prohibited_content", images_missing: "images_missing",
  input_changed: "input_changed", record_invalid: "record_invalid",
} as const;
export type RecoveryCause = typeof RecoveryCause[keyof typeof RecoveryCause];
export const RECOVERY_CAUSE_LABELS: Record<RecoveryCause, string> = {
  write_failed: "원고 작성 실패", prohibited_content: "금지 표현 발견", images_missing: "이미지 보완 필요",
  input_changed: "작업 중 원고 변경", record_invalid: "기록 형식 손상",
};
export function isRecoveryCause(value: unknown): value is RecoveryCause {
  return typeof value === "string" && Object.hasOwn(RECOVERY_CAUSE_LABELS, value);
}
const PREVENTION: Record<RecoveryCause, string> = {
  write_failed: "지정된 태그 형식을 끝까지 완성하고 제목과 본문을 비워 두지 않는다.",
  prohibited_content: "수익 보장, 지어낸 경험, 없는 이미지 지시를 쓰지 않는다. 주어 삭제로 금지를 우회하지 않는다.",
  images_missing: "본문과 제목을 확정한 뒤 해당 원고에 대응하는 이미지만 사용한다.",
  input_changed: "작업 중 바뀐 원고에는 이전 검증 결과를 적용하지 않는다.",
  record_invalid: "손상된 기록을 추정해서 복구하거나 승인하지 않는다.",
};
export function buildRecoveryPreventionPrompt(causes: readonly RecoveryCause[]): string {
  return Object.keys(PREVENTION).filter((key) => causes.includes(key as RecoveryCause))
    .map((key) => PREVENTION[key as RecoveryCause]).join("\n");
}

export interface RecoveryBudget { remaining: number; used: Set<string> }
export function createRecoveryBudget(limit: number): RecoveryBudget {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("복구 실행 상한이 유효하지 않습니다.");
  return { remaining: limit, used: new Set() };
}
export type RecoveryAction = "write" | "images";
export interface RecoveryAttempt {
  phase: RecoveryAction;
  action: RecoveryAction;
  cause: RecoveryCause;
  outcome: "running" | "success" | "failed" | "interrupted";
  attempt: number;
  startedAt: string;
  finishedAt?: string;
  reasons: string[];
}
export interface RecoverySummary {
  inputKey: string;
  attempts: RecoveryAttempt[];
  remaining: Record<RecoveryAction, number>;
  exhausted: boolean;
  disabled: boolean;
  status: "running" | "held" | "ready";
  // 조회 시점에 소유 토큰과 만료 전 임대가 모두 있는지다. 진행 상태나 준비 완료 판정은 아니다.
  active?: boolean;
  reasons: string[];
  archivePath: string;
}
export interface RecoveryResult {
  status: "ready" | "held" | "deferred" | "skipped";
  draftId: number;
  topicId: number;
  reasons: string[];
  wasRepaired: boolean;
  recovered: boolean;
  imagesReady: boolean;
  summary?: RecoverySummary;
}
export interface RecoveryWriteInput {
  topic: {
    id: number; title: string; keyword: string | null; category: string; difficulty: number;
    topic_intent: string | null; topic_cluster: string | null; suggestion_reason: string | null;
    recommendation_context: string | null;
  };
  previous: { title: string; bodyMd: string };
  feedback: { cause: RecoveryCause; reasons: string[] };
  signal: AbortSignal;
}
export interface RecoveryCandidate {
  title: string; bodyMd: string; tags: string; metaDescription: string;
  topic: { title: string; keyword: string | null; category: string; recommendation_context?: string | null };
  choices: string;
}
export interface RecoveryImageInput {
  draftId: number; topicId: number; candidate: RecoveryCandidate;
  previous?: BodyImagesPayload;
  signal: AbortSignal;
  checkpoint?: (payload: BodyImagesPayload) => void | Promise<void>;
}
// 독자 안내 교정도 실제 글이 바뀌므로 이미지 재사용 키는 원문 전체를 그대로 해시한다.
export function recoveryImageSourceKey(title: string, bodyMd: string): string {
  return stableTextId("excerpt", JSON.stringify([title, bodyMd]));
}
