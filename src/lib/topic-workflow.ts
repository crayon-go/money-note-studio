// 현재 검사·실행 정보만 투영한다. 과거 복구 결과는 현재 준비 상태의 근거가 아니다.
export interface TopicWorkflow {
  state: "queued" | "drafting" | "images" | "recovering" | "held" | "review" | "ready"
    | "pending" | "processing" | "submitted" | "submitted_unverified" | "failed"
    | "published" | "archived" | "unknown";
  label: string;
  tone: "neutral" | "info" | "ok" | "warn" | "fail";
  reasons: string[];
  nextAction?: { label: string; href: string };
  active: boolean;
  canDelete: boolean;
  canRevert: boolean;
}

export interface TopicWorkflowInput {
  status: string;
  draftId: number | null;
  scheduleStatus: string | null;
  registrationStatuses?: readonly string[];
  // null/미전달은 검사하지 않았다는 뜻이다. 빈 배열만 검사 통과다.
  issues?: readonly string[] | null;
  activity?: "draft" | "images" | "recovery" | null;
  cancelRequested?: boolean;
}

export function projectTopicWorkflow(input: TopicWorkflowInput): TopicWorkflow {
  const statuses = [...new Set([...(input.registrationStatuses ?? []), ...(input.scheduleStatus ? [input.scheduleStatus] : [])])];
  const protectedRegistration = statuses.some((status) =>
    status === "processing" || status === "submitted" || status === "submitted_unverified");
  const unknownRegistration = statuses.some((status) =>
    !["pending", "failed", "processing", "submitted", "submitted_unverified"].includes(status));
  const active = !!input.activity || statuses.includes("processing");
  const base = {
    active,
    canDelete: !active && !protectedRegistration && !unknownRegistration && !(input.status === "scheduled" && !input.scheduleStatus) &&
      ["queued", "review", "review_done", "scheduled"].includes(input.status),
    canRevert: !active && !protectedRegistration && !unknownRegistration && input.status === "scheduled" &&
      statuses.length > 0 && statuses.every((status) => status === "pending" || status === "failed"),
  };
  const result = (state: TopicWorkflow["state"], label: string, tone: TopicWorkflow["tone"],
    reasons: readonly string[] = [], action = "초안 보기"): TopicWorkflow => ({
    ...base, state, label, tone, reasons: [...new Set(reasons)],
    ...(input.draftId ? { nextAction: { label: action, href: `/edit/${input.draftId}` } } : {}),
  });
  if (input.status === "archived") return result("archived", "보관됨", "neutral");
  if (input.status === "published") return result("published", "발행 완료", "neutral");
  if (statuses.includes("processing")) return result("processing", "네이버 등록 중", "info", ["등록 작업이 끝날 때까지 기다려 주세요."]);
  if (statuses.includes("submitted_unverified")) return result("submitted_unverified", "등록 결과 확인 필요", "warn",
    ["등록 여부를 확인하기 전에는 삭제하거나 다시 등록하지 않습니다."], "등록 결과 확인");
  if (statuses.includes("submitted")) return result("submitted", "네이버 예약 등록됨", "ok",
    ["네이버에 등록된 예약이 있어 삭제·되돌리기를 할 수 없습니다."]);
  if (input.activity === "recovery") return result("recovering", "자동 복구 실행 중", "info", ["현재 복구 작업이 끝난 뒤 다시 확인합니다."]);
  if (input.activity === "images") return result("images", "이미지 준비 중", "info", ["완료된 사진을 보존하며 이미지 작업을 진행하고 있습니다."]);
  if (input.activity === "draft") return result("drafting", input.cancelRequested ? "취소 요청 중" : "초안 작성 중", "info");
  if (unknownRegistration || (input.status === "scheduled" && !input.scheduleStatus)) {
    return result("unknown", "예약 상태 확인 필요", "warn", ["예약 기록을 확인할 수 없어 등록 완료로 판단하지 않습니다."], "예약 기록 확인");
  }
  if (input.status === "queued") return result("queued", "작성 대기", "neutral");
  if (input.status === "drafting" || input.status === "thumbnailing") return result("held", "작업 상태 확인 필요", "warn",
    ["실행 중인 작업이 확인되지 않습니다. 초안과 이미지 상태를 확인해 주세요."], "중단 상태 확인");
  if (!["review", "review_done", "scheduled"].includes(input.status)) {
    return { ...result("unknown", "현재 상태 확인 필요", "warn", ["알 수 없는 상태를 준비 완료로 판단하지 않습니다."]), canDelete: false, canRevert: false };
  }
  const issues = input.draftId === null ? ["초안이 없습니다."] : input.issues ?? ["현재 원고의 검토 검사를 완료하지 못했습니다."];
  if (input.status === "scheduled") {
    if (input.scheduleStatus === "failed") return result("failed", "예약 등록 실패", "fail",
      [...issues, "등록 실패 원인을 확인한 뒤 다시 진행해 주세요."], "등록 실패 확인");
    if (input.scheduleStatus === "pending") return result("pending", "네이버 등록 대기", issues.length ? "warn" : "neutral",
      issues.length ? issues : ["시각만 배정됐으며 네이버에는 아직 등록되지 않았습니다."], issues.length ? "보류 이유 확인" : "초안 확인");
  }
  if (issues.length) return result("held", "확인 보류", "warn", issues, "보류 이유 확인·수정");
  if (input.status === "review_done") return result("ready", "예약 준비됨", "ok", [], "검토 내용 확인");
  return result("review", "검토 대기", "info", [], "검토하기");
}
