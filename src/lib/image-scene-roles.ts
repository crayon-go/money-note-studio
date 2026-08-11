// 섹션별 촬영 지시(`VisualSceneRole`) 조회 — 청사진과 이미지 프롬프트를 잇는 유일한 경로.
//
// 왜 별도 모듈인가: 소비자가 둘이다(`image-generation.ts`의 전체 생성, 본문 이미지 재생성
// 라우트). 두 곳이 각자 조회하면 한쪽만 고쳐져 **재생성한 이미지만 역할을 잃는** 상태가
// 조용히 생긴다(사진은 나오므로 오류도 로그도 없다).
//
// 이 연결이 없을 때 실측한 결과: 본문 5장이 전부 "창가 책상 + 신문 + 안경 + 커피 + 노트 +
// 펜"으로 같은 사진이 됐다. 청사진은 섹션마다 다른 역할(comparison·result·caution…)을
// 배정해 두고 LLM 프롬프트에도 넣지만, 이미지 프롬프트가 그 값을 읽지 않았다.

import type Database from "better-sqlite3";
import type { VisualSceneRole } from "./topic-universe";
import { loadTopicBlueprint } from "./topic-universe-store";

/** 섹션 하나의 촬영 지시를 돌려준다. 청사진이 없거나 맞는 역할이 없으면 undefined. */
export type SceneRoleResolver = (sectionIndex: number, heading: string) => VisualSceneRole | undefined;

function normalizeHeading(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, "").trim();
}

/**
 * 초안의 topic 청사진에서 섹션→촬영 지시 해석기를 만든다.
 *
 * **소제목 문자열로 먼저 맞추고, 없으면 순서로 맞춘다.** 계약상 H2는 청사진 그대로
 * 나오지만 LLM이 한 섹션을 빠뜨리면 순서만으로는 그 뒤 전체가 한 칸씩 밀려 **엉뚱한
 * 역할이 배정된다** — 그래도 사진은 나오므로 눈으로만 잡을 수 있는 종류의 어긋남이다.
 *
 * 조회 실패 시 던지지 않는 이유: 청사진 없는 초안(수동 작성·구버전)도 이미지가 필요하고,
 * 그 경우 카테고리 가이드만으로 사진 자체는 나온다. 다양성만 잃는다. 반대로 던지면
 * 이미지 생성 전체가 실패해 손실이 더 크다.
 */
export function loadSceneRoleResolver(conn: Database.Database, topicId: number): SceneRoleResolver {
  const blueprint = loadTopicBlueprint(conn, topicId);
  const plan = blueprint?.structureArchetype.sectionPlan;
  if (!blueprint || !plan) return () => undefined;

  const pool = new Map<string, VisualSceneRole>();
  for (const scene of blueprint.visualPlan.sceneRolePool) pool.set(scene.role, scene);

  const rolesByHeading = new Map<string, string>();
  const rolesByIndex = new Map<number, string>();
  for (const section of plan.sections) {
    if (!section.imageRole) continue; // 마무리 섹션은 null — 이미지가 없다
    rolesByHeading.set(normalizeHeading(section.heading), section.imageRole);
    rolesByIndex.set(section.index, section.imageRole);
  }

  return (sectionIndex, heading) => {
    const role = rolesByHeading.get(normalizeHeading(heading)) ?? rolesByIndex.get(sectionIndex);
    return role ? pool.get(role) : undefined;
  };
}
