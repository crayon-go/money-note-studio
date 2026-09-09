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
import { splitBodyForImages } from "./markdown";

/**
 * 이미지 슬롯 하나의 촬영 지시를 돌려준다. 청사진이 없으면 undefined.
 *
 * 두 번째 인자는 호환용이다 — 배정은 `loadSceneRoleResolver()`가 본문 전체를 받아 한 번에
 * 끝내므로 호출 시점의 문자열은 쓰지 않는다. 두 소비자(전체 생성·재생성)가 같은 본문을
 * 넘기면 같은 배정이 나온다.
 */
export type SceneRoleResolver = (sectionIndex: number, label?: string) => VisualSceneRole | undefined;

// 역할별로 그 조각 본문에서 찾는 어휘. **순서로만 배정하던 것을 내용으로 바꿨다(2026-09-09).**
//
// 순서 배정의 실측: 가계대출 규제 글의 본문 사진이 재개발 가림막(context)과 인터폰 접사
// (detail)였다. 조각 0은 무조건 context, 조각 1은 무조건 detail이라 본문이 무엇을 말하든
// 같은 장면이 나왔다. 여기서는 조각의 문장이 비교·주의·절차·규모 중 무엇을 하는지 보고
// 그 역할을 준다. 어휘가 하나도 안 걸리는 조각만 순서로 채운다.
//
// 대표(`representative`)는 여기 없다 — 그 컷은 `visualPlan.representative`가 따로 맡는다.
const ROLE_CUES: Readonly<Record<string, RegExp>> = {
  comparison: /비교|차이|반면|나란히|대조|갈린다|갈래|보다\s|양쪽|두 갈래|같은 기준/g,
  caution: /주의|놓치|불이익|손해|함정|위험|가산세|실수|제한|금지|해지|반려|소멸|페널티|사각/g,
  process: /신청|절차|서류|접수|창구|홈택스|손택스|제출|기한|순서|등록|개설|가입/g,
  scale: /조\s?원|억\s?원|만\s?가구|만\s?명|규모|총량|전체|늘었|증가|감소|급증|급감/g,
  result: /결과|집계|발표|확정|판결|잔액|기록|마감|낙찰|공시/g,
  context: /배경|경위|시장|지역|단지|은행|정부|당국|시점|국면|흐름/g,
  detail: /조항|약관|조건|요건|기준일|한도|금리|세율|공제|항목|산정/g,
};

function cueScore(role: string, text: string): number {
  const cue = ROLE_CUES[role];
  if (!cue) return 0;
  cue.lastIndex = 0;
  return (text.match(cue) ?? []).length;
}

/**
 * 본문 조각 목록에 촬영 지시를 배정한다. 순수 함수 — 테스트와 두 소비자가 같은 결과를 본다.
 *
 * 규칙: ①조각마다 역할별 어휘 점수를 매기고 ②점수가 높은 (조각, 역할) 쌍부터 확정하되
 * 한 역할은 한 번만 쓴다 ③점수가 0인 조각은 남은 역할을 순서대로 받는다 ④조각이 역할
 * 풀보다 많으면 그때부터 순서로 돌려 쓴다(undefined로 떨어뜨리면 뒤쪽 사진만 역할을 잃는다).
 *
 * 점수는 **글 안에서의 비중**이다(그 조각의 적중 수 ÷ 글 전체의 적중 수). 금융 글은 어느
 * 조각에나 `조건`·`한도`·`금리`가 있어서 원 적중 수로 고르면 모든 조각이 detail이 된다 —
 * 실측(SAMPLE_BODY_MD)에서 네 조각의 detail 적중이 8·21·4·14였다. 비중으로 보면 "이 글에서
 * 비교를 가장 많이 하는 조각"·"주의를 가장 많이 말하는 조각"이 골라진다.
 *
 * 같은 본문·같은 풀이면 항상 같은 배정이다 — 재생성 라우트가 한 장만 다시 뽑아도 전체
 * 생성 때와 같은 역할을 받아야 그 사진만 결이 어긋나지 않는다.
 */
export function assignSceneRoles(
  pool: readonly VisualSceneRole[],
  segments: readonly { sectionIndex: number; md: string }[]
): Map<number, VisualSceneRole> {
  const assigned = new Map<number, VisualSceneRole>();
  if (pool.length === 0) return assigned;
  const body = segments.filter((segment) => segment.sectionIndex >= 0);

  const used = new Set<number>();
  const pending = new Set(body.map((segment) => segment.sectionIndex));
  const hits = body.map((segment) => pool.map((role) => cueScore(role.role, segment.md)));
  const totals = pool.map((_, poolIndex) => hits.reduce((sum, row) => sum + row[poolIndex], 0));
  const scored: { sectionIndex: number; poolIndex: number; share: number; count: number }[] = [];
  body.forEach((segment, row) => {
    pool.forEach((_, poolIndex) => {
      const count = hits[row][poolIndex];
      if (count > 0) scored.push({ sectionIndex: segment.sectionIndex, poolIndex, share: count / totals[poolIndex], count });
    });
  });
  // 비중 내림차순 → 적중 수 → 앞 조각 → 앞 역할. 정렬이 안정적이어야 배정이 결정적이다.
  scored.sort((a, b) => b.share - a.share || b.count - a.count || a.sectionIndex - b.sectionIndex || a.poolIndex - b.poolIndex);
  for (const item of scored) {
    if (!pending.has(item.sectionIndex) || used.has(item.poolIndex)) continue;
    assigned.set(item.sectionIndex, pool[item.poolIndex]);
    used.add(item.poolIndex);
    pending.delete(item.sectionIndex);
  }
  // 어휘가 안 걸린 조각(또는 걸린 역할이 이미 쓰인 조각)은 남은 역할을 순서대로 받는다.
  for (const sectionIndex of [...pending].sort((a, b) => a - b)) {
    const free = pool.findIndex((_, index) => !used.has(index));
    if (free >= 0) {
      assigned.set(sectionIndex, pool[free]);
      used.add(free);
    } else {
      assigned.set(sectionIndex, pool[sectionIndex % pool.length]);
    }
  }
  return assigned;
}

/**
 * 초안의 topic 청사진과 **현재 본문**에서 이미지 슬롯→촬영 지시 해석기를 만든다.
 *
 * 본문을 여기서 받는 이유: 배정이 조각의 내용을 보므로 슬롯 하나만 알고는 결정할 수 없다.
 * 두 소비자가 같은 본문을 넘기면(둘 다 `drafts.body_md`) 같은 배정을 본다.
 *
 * 조회 실패 시 던지지 않는 이유: 청사진 없는 초안(수동 작성·구버전)도 이미지가 필요하고,
 * 그 경우 카테고리 가이드만으로 사진 자체는 나온다. 다양성만 잃는다. 반대로 던지면
 * 이미지 생성 전체가 실패해 손실이 더 크다.
 */
export function loadSceneRoleResolver(
  conn: Database.Database,
  topicId: number,
  bodyMd: string
): SceneRoleResolver {
  const blueprint = loadTopicBlueprint(conn, topicId);
  const pool = blueprint?.visualPlan.sceneRolePool ?? [];
  if (pool.length === 0) return () => undefined;

  const segments = splitBodyForImages(bodyMd ?? "").filter((segment) => !segment.isClosing);
  const assigned = assignSceneRoles(pool, segments);

  return (sectionIndex) => {
    // 대표 이미지(-1)는 `visualPlan.representative`가 따로 담당한다.
    if (!Number.isInteger(sectionIndex) || sectionIndex < 0) return undefined;
    // 본문에 없는 슬롯(본문이 짧아졌거나 호출부가 임의 인덱스를 넘긴 경우)은 순서로 돌려 쓴다.
    return assigned.get(sectionIndex) ?? pool[sectionIndex % pool.length];
  };
}
