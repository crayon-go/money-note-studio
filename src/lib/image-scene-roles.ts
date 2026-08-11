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

/**
 * 이미지 슬롯 하나의 촬영 지시를 돌려준다. 청사진이 없으면 undefined.
 *
 * 두 번째 인자는 그 조각의 첫 문장(`BodySegment.label`)이다. 지금은 쓰지 않지만 호출부
 * 두 곳이 이미 넘기고 있고, 장면 배정을 본문 내용으로 보정할 여지를 남겨 둔다.
 */
export type SceneRoleResolver = (sectionIndex: number, label: string) => VisualSceneRole | undefined;

/**
 * 초안의 topic 청사진에서 이미지 슬롯→촬영 지시 해석기를 만든다.
 *
 * **순서로 맞춘다.** 이전 버전은 소제목 문자열로 먼저 맞추고 순서를 폴백으로 썼는데, 새
 * 골격에는 소제목이 없다(docs/benchmark-finance-blog.md §3-1). 호출부가 넘기는 값은
 * 이제 그 조각의 첫 문장(`BodySegment.label`)이라 청사진의 어떤 문자열과도 맞지 않는다 —
 * 문자열 경로를 남겨두면 항상 빗나가 폴백만 타는 죽은 코드가 된다.
 *
 * 순서로만 맞춰도 되는 이유: 슬롯 자체가 이제 분량으로 잘리므로(550자마다 1장) 청사진의
 * 전개 단계와 1:1이 아니다. 애초에 "이 단계의 역할"이 아니라 "n번째 사진의 역할"이고,
 * 목적은 본문 사진 다섯 장이 서로 다른 장면이 되게 하는 것이다.
 *
 * 슬롯이 준비된 역할보다 많으면 앞에서부터 돌려 쓴다. 청사진은 `expectedBodyImages` 이상의
 * 역할을 담지만(`assertTopicBlueprint`), 완성 본문이 목표 분량을 넘기면 슬롯이 더 나올 수
 * 있다. 그때 undefined로 떨어뜨리면 **뒤쪽 사진만** 역할을 잃어 앞뒤가 따로 노는데,
 * 돌려 쓰면 최소한 장면이 반복되는 선에서 그친다.
 *
 * 조회 실패 시 던지지 않는 이유: 청사진 없는 초안(수동 작성·구버전)도 이미지가 필요하고,
 * 그 경우 카테고리 가이드만으로 사진 자체는 나온다. 다양성만 잃는다. 반대로 던지면
 * 이미지 생성 전체가 실패해 손실이 더 크다.
 */
export function loadSceneRoleResolver(conn: Database.Database, topicId: number): SceneRoleResolver {
  const blueprint = loadTopicBlueprint(conn, topicId);
  const pool = blueprint?.visualPlan.sceneRolePool ?? [];
  if (pool.length === 0) return () => undefined;

  return (sectionIndex) => {
    // 대표 이미지(-1)는 `visualPlan.representative`가 따로 담당한다.
    if (!Number.isInteger(sectionIndex) || sectionIndex < 0) return undefined;
    return pool[sectionIndex % pool.length];
  };
}
