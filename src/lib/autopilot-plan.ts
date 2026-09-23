export interface AutopilotProductionPlan {
  pipelineReserved: number;
  productionNeed: number;
  selectedIds: number[];
  suggestNeed: number;
  deferred: number;
}

// 입력은 sort_order, id 순서다. 생성 중·검토 중 글은 완성 여부와 무관하게 자리를 남겨 둔다.
// 예약된 글은 opening에서 이미 차감했고, 남은 queued는 이번 실행 뒤에도 그대로 대기한다.
export function planAutopilotProduction(
  open: number,
  topics: readonly { id: number; status: string }[]
): AutopilotProductionPlan {
  const pipelineReserved = topics.filter((topic) =>
    ["drafting", "thumbnailing", "review", "review_done"].includes(topic.status)
  ).length;
  const productionNeed = Math.max(0, open - pipelineReserved);
  const queuedIds = [...new Set(topics.filter((topic) => topic.status === "queued").map((topic) => topic.id))];
  const selectedIds = queuedIds.slice(0, productionNeed);
  return {
    pipelineReserved,
    productionNeed,
    selectedIds,
    suggestNeed: productionNeed - selectedIds.length,
    deferred: queuedIds.length - selectedIds.length,
  };
}

// 새 추천의 반환 ID만 빈자리에 추가한다. 중복·초과 응답도 기존 대기열을 더 꺼내는 근거가 아니다.
export function fillAutopilotSelection(plan: AutopilotProductionPlan, suggestedIds: readonly number[]): number[] {
  return [...new Set([...plan.selectedIds, ...suggestedIds])].slice(0, plan.productionNeed);
}
