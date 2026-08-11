import { EXPERIENCE_ARCHETYPES, type StructureArchetype } from "./topic-universe";
import type { TopicIntent } from "./topic-strategy";

export type ExperienceArchetypeId = typeof EXPERIENCE_ARCHETYPES[number];
export type ExperienceOutcomeTone =
  | "positive"
  | "mixed"
  | "no-change"
  | "stopped"
  | "conditional"
  | "comparison"
  | "undecided";

export interface ExperienceProfile {
  id: ExperienceArchetypeId;
  label: string;
  introDirection: string;
  bodyMoments: readonly [string, string, ...string[]];
  closingDirection: string;
  outcomeTone: ExperienceOutcomeTone;
  detailAxes: readonly [string, string, string, string, ...string[]];
  avoidPhrases: readonly [string, string, ...string[]];
  signals: readonly [string, string, ...string[]];
}

export interface ExperiencePlan {
  archetype: ExperienceArchetypeId;
  profile: ExperienceProfile;
  outcomeTone: ExperienceOutcomeTone;
}

// intent 값을 `TopicIntent`로 못박는다. `readonly string[]`이던 동안에는 오타가 컴파일에
// 걸리지 않고 "그 아키타입이 어떤 intent에도 안 맞는다"로만 조용히 나타났다.
export const EXPERIENCE_INTENT_COMPATIBILITY: Partial<Record<ExperienceArchetypeId, readonly TopicIntent[]>> = {
  조건비교: ["comparison", "eligibility", "how_to", "review"],
  신청실수: ["how_to", "eligibility", "review"],
  창구상담: ["cause", "risk", "eligibility", "general"],
  금액조절: ["benefit", "risk", "how_to", "review"],
  모바일신청: ["how_to", "eligibility", "review", "general"],
  상품이동: ["comparison", "review", "how_to", "benefit"],
  재가입판단: ["comparison", "review", "benefit", "general"],
};

export interface ExperienceMetadata {
  archetype: ExperienceArchetypeId;
  label: string;
  outcomeTone: ExperienceOutcomeTone;
  introDirection: string;
  bodyMoments: string[];
  closingDirection: string;
  detailAxes: string[];
  avoidPhrases: string[];
  structure: {
    id: string;
    label: string;
    h2Count: number;
    quoteCount: number;
    preClosingChecklist: boolean;
    closingRequired: boolean;
      imageForEveryNonClosingH2: boolean;
      sectionPlan?: StructureArchetype["sectionPlan"];
  };
}

const profile = (
  id: ExperienceArchetypeId,
  label: string,
  introDirection: string,
  bodyMoments: ExperienceProfile["bodyMoments"],
  closingDirection: string,
  outcomeTone: ExperienceOutcomeTone,
  detailAxes: ExperienceProfile["detailAxes"],
  avoidPhrases: ExperienceProfile["avoidPhrases"],
  signals: ExperienceProfile["signals"]
): ExperienceProfile => ({ id, label, introDirection, bodyMoments, closingDirection, outcomeTone, detailAxes, avoidPhrases, signals });

export const EXPERIENCE_PROFILES: Readonly<Record<ExperienceArchetypeId, ExperienceProfile>> = {
  첫시도: profile("첫시도", "처음 직접 해본 경험", "시작 전 기대와 망설임이 함께 드러나는 첫 장면으로 연다.", ["처음 준비하면서 기준을 몰라 조건을 확인한 과정", "직접 신청·가입한 직후 예상과 달랐던 절차나 결과"], "첫 경험만으로 단정하지 않고 다음에 확인할 점을 남긴다.", "undecided", ["시작 계기", "준비 서류", "첫 실행 시점", "직후 결과"], ["처음인데 완벽했다", "누구나 무조건 통과한다"], ["처음", "직접", "막상"]),
  실패후조정: profile("실패후조정", "실패 뒤 방법을 바꾼 경험", "첫 실패가 드러난 구체적인 순간과 당시 판단을 먼저 보여준다.", ["실패 원인을 되짚으며 한 조건씩 바꾼 과정", "조정 전후를 같은 기준으로 다시 계산한 장면"], "효과가 있었던 조정과 여전히 남은 한계를 구분한다.", "mixed", ["실패 지점", "원인 추정", "바꾼 조건", "재시도 결과"], ["한 번에 해결됐다", "실패는 성공의 어머니였다"], ["실패", "바꿔", "다시"]),
  시간대비교: profile("시간대비교", "시점을 달리해 비교한 경험", "같은 판단을 다른 시점에 해보게 된 현실적인 이유로 시작한다.", ["첫 시점의 조건과 수치 속에서 실행한 장면", "다른 시점에 같은 기준으로 반복하고 차이를 기록한 장면"], "어느 시점이 유리했다는 결론을 적용 조건과 함께 제시한다.", "comparison", ["실행 시점", "당시 조건", "적용 기간", "시점별 차이"], ["지금이 무조건 최적기다", "시점만 바꾸면 된다"], ["시점", "그때", "다시"]),
  조건비교: profile("조건비교", "같은 상품을 조건별로 비교한 경험", "같은 상품인데 조건에 따라 결과가 달라 헷갈렸던 실제 계기로 연다.", ["첫 번째 조건으로 직접 계산하거나 조회해 본 장면", "조건 하나만 바꿔 같은 기준으로 다시 확인한 장면"], "내 조건에서 유리했던 쪽을 밝히고 반대가 되는 조건도 함께 정리한다.", "comparison", ["비교한 조건", "적용 기간", "실제 계산 결과", "조건별 차이"], ["이 조건이 무조건 유리하다", "따질 필요 없이 하나가 정답이다"], ["조건", "비교", "계산"]),
  중단: profile("중단", "도중에 그만둔 경험", "계속하기 어렵다고 느낀 첫 신호를 숨기지 않고 제시한다.", ["중단 전까지 반복해서 걸린 부담과 대응", "중단을 결정한 기준과 그 뒤 상황을 확인한 과정"], "중단 이유와 재개하지 않거나 상담할 조건을 명확히 남긴다.", "stopped", ["유지 기간", "부담 신호", "중단 기준", "중단 후 변화"], ["버티면 결국 오른다", "끝까지 유지해야 이득이다"], ["중단", "그만", "부담"]),
  상품이동: profile("상품이동", "다른 상품으로 갈아탄 경험", "기존 상품에서 옮기려 한 구체적인 불만이나 필요로 시작한다.", ["기존 상품을 유지하며 확인한 장점과 이동 이유", "새 상품을 같은 기준으로 조회하고 달라진 점을 확인한 장면"], "이동이 유리했던 조건과 기존 상품이 나은 조건을 나눠 판단한다.", "comparison", ["이동 이유", "조건 차이", "이동 비용", "적응 기간"], ["새 상품이 무조건 낫다", "갈아타면 무조건 이득이다"], ["기존", "바꾼", "차이"]),
  신청실수: profile("신청실수", "신청 과정에서 실수한 경험", "서류나 기한을 놓친 걸 뒤늦게 알아챈 순간으로 연다.", ["무엇을 어떤 순서로 준비했고 어디서 어긋났는지", "다시 접수하거나 정정한 뒤 절차를 점검한 장면"], "손실을 과장하지 않고 다시 막기 위한 확인 기준을 남긴다.", "mixed", ["신청 경로", "필요 서류", "기한", "누락 지점"], ["온라인이면 다 자동이다", "아깝지만 좋은 경험이었다"], ["신청", "서류", "기한"]),
  비용고민: profile("비용고민", "비용을 따져 본 경험", "실행 직전 수수료나 이자 때문에 멈춰 비교하게 된 장면으로 시작한다.", ["표면 금리 외에 수수료와 세금까지 계산한 과정", "적은 금액과 큰 금액의 실제 차이를 확인한 장면"], "최저 비용이 아니라 내 상황에 맞는 비용 기준으로 결론낸다.", "conditional", ["표면 조건", "실질 부담", "유지 기간", "숨은 비용"], ["가성비가 압도적이다", "비싸면 무조건 좋다"], ["비용", "수수료", "계산"]),
  지인질문: profile("지인질문", "지인의 질문에서 시작된 경험", "지인이 실제로 던진 질문과 바로 답하지 못한 상황을 제시한다.", ["내 경험을 떠올리며 질문의 조건을 다시 확인한 대화", "함께 조회하거나 직접 다시 계산한 뒤 답이 달라진 과정"], "지인에게 최종적으로 전한 답과 예외 조건을 자연스럽게 정리한다.", "conditional", ["질문 맥락", "상대 조건", "확인 방법", "답의 변화"], ["친구도 인정했다", "주변에서 다 물어본다"], ["물어", "질문", "답"]),
  일주일기록: profile("일주일기록", "일주일 동안 기록한 경험", "기록을 시작한 날과 확인하려던 한 가지 변화를 밝힌다.", ["초반 며칠의 수치 편차와 빠뜨린 날까지 기록한 장면", "후반에 반복된 흐름과 우연처럼 보인 변화를 나눠 본 장면"], "7일 관찰의 한계를 인정하며 유지·중단·연장 판단을 제시한다.", "mixed", ["날짜", "매일 조건", "누락 여부", "주간 변화"], ["딱 일주일 만에 달라졌다", "일주일 흐름이면 방향이 정해진다"], ["일주일", "기록", "며칠"]),
  한달관찰: profile("한달관찰", "한 달 동안 관찰한 경험", "한 달을 지켜보기로 정한 이유와 시작 시점의 수치로 연다.", ["초·중반에 나타난 변화와 정체 구간을 나눠 기록한 과정", "말미에 시작점과 같은 기준으로 다시 확인한 장면"], "한 달 뒤 유지된 변화와 확신하기 어려운 부분을 함께 평가한다.", "mixed", ["시작일", "주차별 변화", "빠진 날", "종료 시점 비교"], ["한 달이면 충분하다", "30일이면 추세가 확정된다"], ["한 달", "주차", "관찰"]),
  가족반응: profile("가족반응", "가족과 함께 판단한 경험", "가족이 먼저 문제를 꺼내거나 의견이 갈린 생활 장면으로 시작한다.", ["내 판단과 가족의 첫 반응이 같거나 달랐던 장면", "며칠 뒤 같은 조건에서 의견이 유지되는지 확인한 과정"], "가족 의견을 객관적 사실처럼 단정하지 않고 내 판단과 분리한다.", "mixed", ["가족 관계", "논의 시점", "쟁점", "내 판단과 차이"], ["온 가족이 만족했다", "가족도 이득을 인정했다"], ["가족", "말했", "반응"]),
  창구상담: profile("창구상담", "은행·세무 창구에서 상담한 경험", "혼자 판단하기 어려워 창구를 찾거나 상담을 예약한 계기로 연다.", ["상담 전에 조건·거래 내역·질문을 정리한 과정", "담당자가 확인해 준 조건과 조언을 내 상황에 적용해 본 장면"], "개별 상담 내용임을 밝히고 독자가 별도 상담해야 할 기준을 남긴다.", "conditional", ["상담 이유", "전달한 정보", "받은 답변", "적용 후 확인"], ["창구에서 무조건 추천했다", "직원도 수익을 보장했다"], ["상담", "질문", "창구"]),
  대체재시도: profile("대체재시도", "대안을 찾아 본 경험", "원래 선택이 막혀 대안을 찾게 된 제약으로 시작한다.", ["대안을 고를 때 포기한 조건과 유지한 기준", "실제 같은 목적으로 써 보며 조건 차이를 확인한 장면"], "완전한 대체인지 임시 대안인지 조건에 따라 구분한다.", "comparison", ["대안 이유", "선택 기준", "조건 차이", "대체 가능 범위"], ["완벽한 대안이다", "원래 선택보다 모든 면에서 낫다"], ["대신", "대체", "차이"]),
  금액조절: profile("금액조절", "납입·투입 금액을 조절해 본 경험", "처음 정한 금액이 과하거나 부족하다고 느낀 신호로 연다.", ["첫 금액과 그때 느낀 부담·아쉬움을 확인한 장면", "한 번에 한 단계만 바꾸고 같은 기준에서 다시 본 장면"], "내게 맞았던 범위와 더 늘리지 않기로 한 기준을 제시한다.", "conditional", ["첫 금액", "조절 단위", "유지 기간", "상한·하한 기준"], ["많이 넣을수록 무조건 이득이다", "한도만 채우면 다 같다"], ["금액", "줄였", "늘렸"]),
  계절변화: profile("계절변화", "시기가 바뀌며 달라진 경험", "연말정산·만기·납부월처럼 일정이 생활에 들어온 구체적인 날로 시작한다.", ["이전 시기와 같은 방식으로 했을 때 달라진 결과", "시기 조건에 맞춰 순서·금액·신청 시점을 바꾼 뒤의 장면"], "시기 자체와 함께 달라진 내 조건을 분리해 판단한다.", "conditional", ["해당 시기", "일정", "이전 방식", "조정 후 변화"], ["시기라 어쩔 수 없다", "때만 맞추면 해결된다"], ["시기", "일정", "그달"]),
  모바일신청: profile("모바일신청", "앱으로 직접 처리한 경험", "창구에 갈 수 없어 앱으로 처리하게 된 상황으로 연다.", ["앱에서 인증·조회 단계를 거치며 막혔던 지점", "실제 신청을 끝내고 창구와 달랐던 점을 확인한 장면"], "앱으로 끝난 범위와 결국 창구가 필요했던 부분을 구분한다.", "mixed", ["사용한 경로", "인증 방법", "막힌 단계", "처리 시간"], ["앱이면 다 된다", "비대면이 언제나 빠르다"], ["앱", "화면", "인증"]),
  재가입판단: profile("재가입판단", "만기 후 다시 할지 판단한 경험", "만기 알림이나 재가입 화면 앞에서 망설인 순간으로 시작한다.", ["처음 기대와 실제 받은 결과를 대조한 과정", "조건·대안·부담을 놓고 재가입 기준을 정한 장면"], "재가입 여부를 분명히 말하되 조건이 바뀌면 달라질 지점도 남긴다.", "conditional", ["유지 기간", "실제 결과", "새 조건", "대안 유무"], ["무조건 재가입한다", "평생 유지할 상품이다"], ["만기", "재가입", "다시"]),
  습관화과정: profile("습관화과정", "생활 습관으로 만든 경험", "자꾸 빼먹던 실제 패턴과 습관을 만들기로 한 계기로 연다.", ["기존 일정에 붙이거나 자동이체를 두며 시행착오를 겪은 과정", "알림 없이도 한 달과 다시 놓친 달을 비교한 장면"], "완전히 굳었다고 과장하지 않고 유지 장치와 깨지는 조건을 정리한다.", "positive", ["기존 루틴", "실행 신호", "누락 횟수", "유지 장치"], ["21일이면 습관이 된다", "이제 절대 빼먹지 않는다"], ["습관", "루틴", "빼먹"]),
  예상밖결과: profile("예상밖결과", "예상과 다른 결과를 겪은 경험", "기대한 결과와 실제로 먼저 나타난 결과의 간극으로 시작한다.", ["예상한 항목에는 변화가 없거나 반대였던 장면", "뜻밖의 결과를 우연인지 보려고 조건을 다시 확인한 과정"], "놀라운 결과를 인과로 단정하지 않고 관찰 범위 안에서 평가한다.", "mixed", ["사전 기대", "실제 결과", "확인 시점", "다른 변수"], ["뜻밖의 대박이었다", "전혀 상상도 못 했다"], ["예상", "뜻밖", "오히려"]),
  초보자실수: profile("초보자실수", "처음이라 저지른 실수", "몰라서 잘못 선택하거나 순서를 놓친 순간을 솔직하게 제시한다.", ["실수로 생긴 손실이나 번거로움과 뒤늦게 원인을 알아챈 과정", "순서·서류·금액을 바로잡고 같은 절차를 다시 한 장면"], "처음 하는 사람이 바로 확인할 한 가지 기준과 멈출 시점을 남긴다.", "positive", ["몰랐던 규칙", "실수한 순서", "발견 계기", "교정 결과"], ["초보라면 다 하는 실수다", "이것만 알면 실패가 없다"], ["처음", "실수", "몰랐"]),
  장단점재평가: profile("장단점재평가", "장단점을 다시 평가한 경험", "처음 평가와 시간이 지난 뒤의 판단이 달라진 지점으로 연다.", ["처음에는 장점이었지만 유지하면서 부담이 된 요소", "처음에는 단점이었지만 특정 조건에서 유리해진 요소"], "장단점의 우선순위를 현재 내 조건에 맞춰 다시 매긴다.", "comparison", ["첫인상", "유지 기간", "조건별 장점", "새로 드러난 단점"], ["장점이 단점을 압도한다", "솔직한 장단점 총정리"], ["장점", "단점", "다시"]),
};

const profileIds = Object.keys(EXPERIENCE_PROFILES);
if (profileIds.length !== EXPERIENCE_ARCHETYPES.length || EXPERIENCE_ARCHETYPES.some((id) => !EXPERIENCE_PROFILES[id])) {
  throw new Error("모든 경험 archetype에 ExperienceProfile이 필요합니다.");
}

export function getExperienceProfile(id: string): ExperienceProfile | null {
  return EXPERIENCE_ARCHETYPES.includes(id as ExperienceArchetypeId)
    ? EXPERIENCE_PROFILES[id as ExperienceArchetypeId]
    : null;
}

export function isExperienceArchetypeCompatible(id: ExperienceArchetypeId, intent?: string | null): boolean {
  const compatible = EXPERIENCE_INTENT_COMPATIBILITY[id];
  // 호출부의 intent는 DB에서 온 `string`이다(`topics.topic_intent`은 무제약 TEXT).
  // `readonly TopicIntent[]`에 넣기 위해 여기서 한 번만 넓힌다 — 목록에 없는 값은
  // 어차피 false가 되어 그 아키타입이 후보에서 빠지는 정상 동작이다.
  return !compatible || !intent || (compatible as readonly string[]).includes(intent);
}

function stableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function resolveExperiencePlan(input: {
  requestedArchetype?: string | null;
  title: string;
  keyword?: string | null;
  recentArchetypes: readonly string[];
  intent?: string | null;
}): ExperiencePlan {
  const requested = input.requestedArchetype ? getExperienceProfile(input.requestedArchetype) : null;
  const compatibleRequested = requested && isExperienceArchetypeCompatible(requested.id, input.intent) ? requested : null;
  let selected = compatibleRequested?.id;
  if (!selected) {
    const compatible = EXPERIENCE_ARCHETYPES.filter((id) => isExperienceArchetypeCompatible(id, input.intent));
    const available = compatible.filter((id) => !input.recentArchetypes.includes(id));
    let pool: readonly ExperienceArchetypeId[] = available;
    if (pool.length === 0) {
      const oldestIndex = Math.max(...compatible.map((id) => input.recentArchetypes.indexOf(id)));
      pool = compatible.filter((id) => input.recentArchetypes.indexOf(id) === oldestIndex);
    }
    const seed = `${input.title.trim()}\u0000${input.keyword?.trim() ?? ""}`;
    selected = pool[stableHash(seed) % pool.length];
  }
  const selectedProfile = EXPERIENCE_PROFILES[selected];
  return { archetype: selected, profile: selectedProfile, outcomeTone: selectedProfile.outcomeTone };
}

export function buildExperiencePrompt(plan: ExperiencePlan, counts: { h2Count: number; quoteCount: number }): string {
  return [
    "[경험 구성 필수 계약]",
    `경험 유형: ${plan.profile.label} (${plan.archetype})`,
    `도입: ${plan.profile.introDirection} 반드시 화자의 직접 경험 장면을 포함한다.`,
    `본문 장면 1: ${plan.profile.bodyMoments[0]}`,
    `본문 장면 2: ${plan.profile.bodyMoments[1]}`,
    // 여기 나열한 표지는 EXPERIENCE_MARKER 정규식이 실제로 인정하는 어휘여야 한다.
    // 프롬프트와 채점기가 어긋나면 지시대로 쓴 초안이 검사에서 탈락한다.
    "본문 경험 배치(필수): 위 두 장면을 서로 다른 두 개 이상의 소제목 섹션에 나눠 배치하고, 각 섹션에 '저는/제가/직접' 같은 1인칭과 '해보니/계산해보니/비교했다/조회했다/신청했다/가입했다/확인했다/기록했다/따져봤다/며칠/한 달' 같은 실제 경험 표지를 최소 한 문장씩 넣는다. 경험을 한 섹션에만 몰지 않는다.",
    `마무리: ${plan.profile.closingDirection}`,
    "마무리 경험·판단(필수): 마무리에는 (1) 내가 직접 겪은 결과를 1인칭 경험 표지로 한 문장 이상 남기고, (2) 그로부터 내린 판단을 '유지/중단/재가입/갈아타기/다음에는/앞으로/이런 조건이면' 중 실제 상황에 맞는 표현으로 분명히 밝힌다. 두 가지가 모두 드러나야 한다. 단, 독자에게 특정 상품 가입이나 종목 매수를 권하는 표현은 쓰지 않는다.",
    `결과 톤: ${plan.outcomeTone}. 실제 경험 범위를 넘어 성공이나 효과를 단정하지 않는다.`,
    `구체성 축: ${plan.profile.detailAxes.join(", ")}`,
    `피할 최근 표현: ${plan.profile.avoidPhrases.join(" / ")}`,
    `구조 계약: H2는 정확히 ${counts.h2Count}개(4~7개), 인용구는 정확히 ${counts.quoteCount}개(3~5개)로 작성한다.`,
    "마지막 H2 바로 앞에는 체크리스트를 두고, 마지막 H2는 경험에서 얻은 판단과 다음 행동을 담은 closing으로 쓴다.",
    `이미지 계약: 발행 단계에서 closing을 제외한 모든 H2마다 이미지 1개, 총 ${Math.max(0, counts.h2Count - 1)}개가 자동으로 붙는다. 본문에는 이미지 문법이나 이미지 설명을 추가하지 않는다.`,
  ].join("\n");
}

export function buildExperienceMetadata(plan: ExperiencePlan, structure: StructureArchetype): ExperienceMetadata {
  return {
    archetype: plan.archetype,
    label: plan.profile.label,
    outcomeTone: plan.outcomeTone,
    introDirection: plan.profile.introDirection,
    bodyMoments: [...plan.profile.bodyMoments],
    closingDirection: plan.profile.closingDirection,
    detailAxes: [...plan.profile.detailAxes],
    avoidPhrases: [...plan.profile.avoidPhrases],
    structure: {
      id: structure.id,
      label: structure.label,
      h2Count: structure.h2Count,
      quoteCount: structure.quoteCount,
      preClosingChecklist: structure.preClosingChecklist,
      closingRequired: structure.closing.required,
      imageForEveryNonClosingH2: structure.imageForEveryNonClosingH2,
      ...(structure.sectionPlan ? { sectionPlan: structure.sectionPlan } : {}),
    },
  };
}

const FIRST_PERSON_MARKER = /(나는|나도|내가|저는|저도|제가|내게|제게|직접|우리 집|우리 가족)/;
// 경험 표지: "~해봤/보니"류 + 실제로 겪은 행동을 나타내는 흔한 과거형 동사 어간.
// 1인칭 주어와 AND로 결합되므로(정보성 서술이 아닌 경험 회상만 통과) 폭넓게 인정한다.
//
// ⚠️ **금융 동사가 빠지면 품질 게이트 전체가 죽는다.** 금융 글은 "먹어봤/마셨"이 아니라
// "가입했다·비교했다·계산했다"로 쓴다. 여기 어휘가 도메인과 어긋나면 모든 초안이
// inspectExperienceComposition에서 status: "bad"를 받아 검수가 전부 실패한다.
const EXPERIENCE_MARKER = /(해봤|해보니|써봤|써보니|사용했|시도했|느꼈|느껴|겪었|그랬|기록했|확인했|바꿨|바꿔봤|바꿔|줄였|늘렸|중단했|그만뒀|비교했|관찰했|지켜봤|결정했|골랐|찾아봤|알아봤|봤|보니|받았|다녀|지냈|돌이켜|당시|그날|며칠|일주일|한 달|투자했|매수했|매도했|가입했|해지했|계산했|조회했|신청했|접수했|납입했|모았|갈아탔|옮겼|상담했|따져봤|따져|계약했|대출받았|환전했|송금했)/;
const IMPLICIT_FIRST_PERSON_EXPERIENCE = /(해보니|써보니|계산해보니|비교해보니|조회해보니|직접 해봤|직접 계산했|직접 비교했|직접 신청했|저도 그랬)/;
// 마무리에 "판단"이 드러났는지 보는 표지. `추천|권하|권합`은 **의도적으로 뺐다** —
// 금융 글에서 권유형 마무리는 프롬프트가 금지하는 표현이므로, 그걸 만족 신호로 인정하면
// 채점기가 프롬프트와 반대 방향으로 초안을 유도한다.
const JUDGMENT_MARKER = /(판단|결론|선택|다음에는|다음엔|앞으로|유지|중단|재가입|갈아타|조건이면|조건이라면|알게 됐|알게 되|정리하면|나을 거|낫다)/;

function hasExperience(text: string): boolean {
  return IMPLICIT_FIRST_PERSON_EXPERIENCE.test(text) || (FIRST_PERSON_MARKER.test(text) && EXPERIENCE_MARKER.test(text));
}

export function inspectExperienceComposition(bodyMd: string, profile: ExperienceProfile): {
  status: "good" | "warn" | "bad";
  metrics: {
    introExperience: boolean;
    bodySectionCount: number;
    experiencedBodySections: number;
    closingExperience: boolean;
    closingJudgment: boolean;
    signalMatches: string[];
    signalSectionCount: number;
    experienceMarkerCount: number;
  };
  message: string;
} {
  const headings = [...bodyMd.matchAll(/^##\s+.+$/gm)];
  const intro = headings.length > 0 ? bodyMd.slice(0, headings[0].index) : bodyMd;
  const sections = headings.map((heading, index) =>
    bodyMd.slice(heading.index, headings[index + 1]?.index ?? bodyMd.length)
  );
  const bodySections = sections.slice(0, -1);
  const closing = sections.at(-1) ?? "";
  const introExperience = hasExperience(intro);
  const experiencedBodySections = bodySections.filter(hasExperience).length;
  const closingExperience = hasExperience(closing) || /(제 판단|저는[\s\S]*(?:유지|중단|선택|재가입|갈아타|다음에는))/.test(closing);
  const closingJudgment = JUDGMENT_MARKER.test(closing);
  const signalMatches = profile.signals.filter((signal) => bodyMd.includes(signal));
  const signalSectionCount = [intro, ...bodySections, closing]
    .filter((section) => profile.signals.some((signal) => section.includes(signal)))
    .length;
  const experienceMarkerCount = [intro, ...bodySections, closing].filter(hasExperience).length;
  const metrics = {
    introExperience,
    bodySectionCount: bodySections.length,
    experiencedBodySections,
    closingExperience,
    closingJudgment,
    signalMatches: [...signalMatches],
    signalSectionCount,
    experienceMarkerCount,
  };
  if (experienceMarkerCount === 0) {
    return { status: "bad", metrics, message: "직접 경험을 나타내는 1인칭 또는 경험 표지가 없습니다." };
  }
  if (
    introExperience && experiencedBodySections >= 2 && closingExperience && closingJudgment &&
    signalMatches.length >= 2 && signalSectionCount >= 2
  ) {
    return { status: "good", metrics, message: "도입, 두 개 이상의 본문 장면, 마무리 판단이 경험 유형에 맞게 연결됩니다." };
  }
  if (
    !introExperience || experiencedBodySections < 2 || !closingExperience || !closingJudgment ||
    signalMatches.length < 2 || signalSectionCount < 2
  ) {
    return { status: "bad", metrics, message: "경험은 도입, 서로 다른 본문 두 장면, 마무리 판단에 모두 연결되어야 합니다." };
  }
  return { status: "warn", metrics, message: "경험 구성 계약을 부분적으로만 확인했습니다." };
}
