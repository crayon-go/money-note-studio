// 전체 생성·재생성이 재시도 필터 전에 같은 본문 계획을 받는 연결 지점.
import type Database from "better-sqlite3";
import type { VisualSceneRole } from "./topic-universe";
import { planBodyScenes, planBodySceneSegments, type BodyScenePlan } from "./body-shot-plan";

export type SceneRoleResolver = (sectionIndex: number, label?: string) => BodyScenePlan | undefined;

// 기존 공개 호출 형식은 유지하되 구버전 청사진의 피사체 풀은 사용하지 않는다.
// segments에는 재시도 필터 전의 전체 조각을 넘긴다. -1·맺음·출처는 계획에서 제외한다.
export function assignSceneRoles(
  _pool: readonly VisualSceneRole[],
  segments: readonly { sectionIndex: number; md: string; isClosing?: boolean }[]
): Map<number, BodyScenePlan> {
  return planBodySceneSegments(segments);
}

// DB·청사진 유무와 무관하게 현재 본문 하나가 계획을 정한다. 연결 인자는 호출 계약만 유지한다.
export function loadSceneRoleResolver(
  _conn: Database.Database,
  _topicId: number,
  bodyMd: string
): SceneRoleResolver {
  const assigned = planBodyScenes(bodyMd);
  return (sectionIndex) => Number.isInteger(sectionIndex) && sectionIndex >= 0
    ? assigned.get(sectionIndex)
    : undefined;
}
