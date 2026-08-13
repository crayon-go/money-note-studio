// 서술 각도 프로필. 같은 소재를 매번 다른 각도로 붙잡게 만드는 로테이션 어휘다.
//
// 이 파일은 `experience-archetypes.ts`를 대체한다. 이전 버전은 **필자가 겪은 경험 유형**
// (`첫시도`·`실패후조정`·`가족반응`)을 지시하고 초안에 1인칭 경험 장면을 요구했다. 생활건강
// 리뷰 블로그의 골격이고, 금융에서는 그게 곧 **겪지 않은 일과 지어낸 수치**가 된다
// (docs/benchmark-finance-blog.md §4-1). 벤치마크 240편은 1인칭 체험담이 아니라 해설이다.
//
// 그래서 프로필의 내용이 뒤집혔다: "무엇을 겪었다고 쓸까"가 아니라 **"무엇을 근거로 무엇을
// 설명할까"**다. 1인칭을 요구하는 항목은 전부 사라졌고, 대신 `sourceAxes`(어떤 공식 자료를
// 딛는가)와 `commentDirection`(한줄 코멘트에서 어디까지 말하는가)이 들어왔다.
//
// DB 컬럼 이름은 여전히 `experience_archetype`이다 — v2 마이그레이션이 NOT NULL + CHECK로
// 고정하고 세 개의 validator가 이름으로 참조하므로 개명에 v4 마이그레이션이 필요하다.
// 컬럼은 그대로 두고 담기는 어휘만 교체했다.
import { NARRATIVE_ARCHETYPES, type StructureArchetype } from "./topic-universe";
import type { TopicIntent } from "./topic-strategy";

export type NarrativeArchetypeId = typeof NARRATIVE_ARCHETYPES[number];

// 글이 끝날 때 독자가 들고 가는 것. 한줄 코멘트의 어법을 여기가 정한다.
export type NarrativeStance =
  | "확정" // 발표·시행으로 사실이 정해진 사안
  | "해석" // 사실은 확정, 의미는 갈리는 사안
  | "유보" // 아직 정해지지 않아 판단을 미루는 사안
  | "대조" // 둘 이상을 나란히 놓는 사안
  | "경고" // 놓치면 손해가 나는 사안
  | "추적" // 이어서 지켜봐야 하는 사안
  | "정정"; // 잘못 퍼진 이해를 바로잡는 사안

export interface NarrativeProfile {
  id: NarrativeArchetypeId;
  label: string;
  /** 인사말 3줄 다음 첫 문장을 어떻게 열지. **1인칭 장면을 요구하지 않는다.** */
  introDirection: string;
  /** 본문에서 반드시 통과할 논지 두 개. 소제목이 아니라 흐름의 뼈대다. */
  bodyAngles: readonly [string, string, ...string[]];
  /** `한줄 코멘트.` 한 문장의 방향. 유보 어법을 유지한다. */
  commentDirection: string;
  stance: NarrativeStance;
  /** 이 각도가 딛어야 하는 근거 축. 프롬프트가 출처를 요구하는 근거가 된다. */
  sourceAxes: readonly [string, string, string, string, ...string[]];
  /** 이 각도에서 특히 나오기 쉬운 과장. 프롬프트가 명시적으로 금지한다. */
  avoidPhrases: readonly [string, string, ...string[]];
  /** 본문에 실제로 나타나야 하는 어휘. 채점기가 이걸로 각도 이행을 확인한다. */
  signals: readonly [string, string, ...string[]];
}

export interface NarrativePlan {
  archetype: NarrativeArchetypeId;
  profile: NarrativeProfile;
  stance: NarrativeStance;
}

// intent 값을 `TopicIntent`로 못박는다. `readonly string[]`이던 동안에는 오타가 컴파일에
// 걸리지 않고 "그 아키타입이 어떤 intent에도 안 맞는다"로만 조용히 나타났다.
export const NARRATIVE_INTENT_COMPATIBILITY: Partial<Record<NarrativeArchetypeId, readonly TopicIntent[]>> = {
  발표해설: ["cause", "seasonal", "general", "impact"],
  숫자검증: ["comparison", "cause", "outlook"],
  배경추적: ["cause", "general", "impact"],
  인과연결: ["cause", "impact", "outlook"],
  파급예측: ["impact", "outlook", "risk"],
  제도비교: ["comparison", "eligibility", "how_to"],
  국제대조: ["comparison", "outlook", "cause"],
  과거사례: ["cause", "outlook", "risk"],
  시나리오분기: ["outlook", "risk", "impact"],
  오해정정: ["cause", "eligibility", "general"],
  일정정리: ["seasonal", "how_to", "eligibility"],
  조건해부: ["eligibility", "how_to", "benefit"],
  위험점검: ["risk", "impact", "outlook"],
  대안검토: ["comparison", "benefit", "how_to"],
  용어해설: ["cause", "general", "eligibility"],
  후속점검: ["outlook", "impact", "general"],
};

export interface NarrativeMetadata {
  archetype: NarrativeArchetypeId;
  label: string;
  stance: NarrativeStance;
  introDirection: string;
  bodyAngles: string[];
  commentDirection: string;
  sourceAxes: string[];
  avoidPhrases: string[];
  structure: {
    id: string;
    label: string;
    stageCount: number;
    targetChars: number;
    quoteBudget: number;
    sectionPlan?: StructureArchetype["sectionPlan"];
  };
}

const profile = (
  id: NarrativeArchetypeId,
  label: string,
  introDirection: string,
  bodyAngles: NarrativeProfile["bodyAngles"],
  commentDirection: string,
  stance: NarrativeStance,
  sourceAxes: NarrativeProfile["sourceAxes"],
  avoidPhrases: NarrativeProfile["avoidPhrases"],
  signals: NarrativeProfile["signals"]
): NarrativeProfile => ({ id, label, introDirection, bodyAngles, commentDirection, stance, sourceAxes, avoidPhrases, signals });

export const NARRATIVE_PROFILES: Readonly<Record<NarrativeArchetypeId, NarrativeProfile>> = {
  발표해설: profile("발표해설", "공식 발표를 풀어 설명", "누가 언제 무엇을 발표했는지 한 문장으로 확정하고 시작한다.", ["발표문에 실제로 담긴 내용과 확정된 수치를 옮긴다", "발표되지 않았는데 기사로 퍼진 부분을 분리한다"], "발표된 범위까지만 정리하고 아직 정해지지 않은 것을 남긴다.", "확정", ["발표 주체", "발표일", "확정된 수치", "시행 시점"], ["사실상 확정된 것이다", "이대로 갈 수밖에 없다"], ["발표", "확정", "시행"]),
  숫자검증: profile("숫자검증", "수치를 원자료와 대조", "널리 인용되는 숫자 하나를 제시하고 그 출처를 밝히며 연다.", ["원자료의 정의와 기준 시점을 확인해 숫자의 범위를 좁힌다", "같은 숫자가 다르게 인용되는 이유를 계산 기준 차이로 설명한다"], "그 숫자가 말할 수 있는 것과 말할 수 없는 것을 나눠 마무리한다.", "해석", ["원자료 출처", "기준 시점", "집계 방식", "비교 대상"], ["숫자는 거짓말하지 않는다", "이 수치가 모든 것을 말한다"], ["기준", "집계", "출처"]),
  배경추적: profile("배경추적", "여기까지 온 경위 추적", "지금 상황이 언제부터 시작됐는지 기점을 찍고 연다.", ["기점부터 현재까지의 주요 결정과 시점을 순서대로 짚는다", "중간에 방향이 바뀐 지점과 그 계기를 표시한다"], "경위가 지금 판단에 어떤 제약을 두는지 남긴다.", "추적", ["기점", "주요 결정 시점", "방향 전환 계기", "현재 위치"], ["처음부터 정해진 결과였다", "역사는 반복된다"], ["당시", "이후", "거치며"]),
  인과연결: profile("인과연결", "무엇이 무엇을 움직였나", "결과로 나타난 변화를 먼저 제시하고 원인을 묻는 형태로 연다.", ["가장 크게 작용한 요인을 자료로 특정한다", "함께 움직였지만 원인은 아닌 요인을 따로 떼어 놓는다"], "인과가 확인된 범위와 상관에 그치는 범위를 구분해 마무리한다.", "해석", ["결과 지표", "선행 요인", "시차", "상관과 인과의 경계"], ["결국 이것 하나 때문이다", "인과관계가 명백하다"], ["요인", "작용", "시차"]),
  파급예측: profile("파급예측", "어디까지 번지는가", "이 사안이 이미 닿은 곳 한 군데를 구체적으로 들며 연다.", ["가계·기업·시장 각각에 어떻게 다르게 닿는지 갈라 놓는다", "닿지 않는 영역과 닿기까지 시간이 걸리는 영역을 표시한다"], "파급 범위를 조건부로 정리하고 확인 시점을 남긴다.", "유보", ["영향 경로", "영향 크기", "시차", "적용 제외 대상"], ["모두가 영향을 받는다", "연쇄 충격은 불가피하다"], ["파급", "경로", "범위"]),
  제도비교: profile("제도비교", "제도끼리 나란히 놓기", "비교할 두 제도를 이름과 시행 시점으로 확정하며 연다.", ["같은 기준으로 조건·대상·한도를 항목별로 대조한다", "한쪽만 있는 조항과 둘 다 없는 사각지대를 표시한다"], "어느 쪽이 어떤 조건에서 유리한지 조건부로 마무리한다.", "대조", ["제도 이름", "시행 시점", "적용 대상", "한도·요건"], ["무조건 이쪽이 유리하다", "따질 필요가 없다"], ["대상", "요건", "차이"]),
  국제대조: profile("국제대조", "다른 나라와 대조", "같은 사안을 다르게 처리한 나라 한 곳을 제시하며 연다.", ["제도와 지표를 같은 기준으로 맞춰 놓고 차이를 본다", "제도 이식이 안 되는 구조적 차이를 짚는다"], "해외 사례에서 가져올 수 있는 범위까지만 남긴다.", "대조", ["비교 국가", "해당 제도", "지표 기준", "구조적 차이"], ["선진국은 다 이렇게 한다", "우리만 뒤처져 있다"], ["해외", "기준", "차이"]),
  과거사례: profile("과거사례", "비슷했던 과거와 대조", "지금과 겹치는 과거 사례를 연도와 결과로 제시하며 연다.", ["당시 조건과 현재 조건을 같은 항목으로 대조한다", "결과를 갈랐던 조건이 지금은 어떤지 확인한다"], "과거로 지금을 예측할 수 있는 한계를 밝혀 마무리한다.", "해석", ["사례 연도", "당시 조건", "당시 결과", "달라진 조건"], ["역사는 반복된다", "그때와 똑같이 흘러갈 것이다"], ["당시", "그때", "달라진"]),
  시나리오분기: profile("시나리오분기", "갈림길을 조건으로 나누기", "아직 정해지지 않은 변수 하나를 지목하며 연다.", ["변수가 어느 쪽으로 가면 무엇이 달라지는지 조건부로 나눈다", "어느 쪽이든 달라지지 않는 부분을 따로 묶는다"], "확률을 매기지 않고 확인할 신호와 시점만 남긴다.", "유보", ["미정 변수", "분기 조건", "각 경로의 결과", "확인 시점"], ["이 시나리오가 유력하다", "어느 쪽이든 결과는 같다"], ["시나리오", "조건", "경우"]),
  쟁점정리: profile("쟁점정리", "논점을 대립 구도로", "무엇을 두고 의견이 갈리는지 한 문장으로 확정하며 연다.", ["각 입장의 근거를 발화자와 함께 대등하게 옮긴다", "사실 다툼과 가치 판단이 섞인 지점을 분리한다"], "어느 쪽에 서지 않고 무엇이 확인되면 정리되는지 남긴다.", "해석", ["쟁점", "입장별 발화자", "각 근거", "확인 필요 사항"], ["논란의 여지가 없다", "한쪽이 명백히 틀렸다"], ["쟁점", "입장", "근거"]),
  오해정정: profile("오해정정", "잘못 퍼진 이해 바로잡기", "널리 퍼진 잘못된 설명을 그대로 인용하며 연다.", ["공식 자료가 실제로 규정하는 내용을 대조해 보여준다", "오해가 퍼진 경로와 그럴듯해 보인 이유를 짚는다"], "무엇만 바꿔 알면 되는지 한 가지로 좁혀 마무리한다.", "정정", ["퍼진 설명", "공식 근거", "차이 지점", "확산 경로"], ["다들 속고 있었다", "진실은 하나다"], ["실제로", "규정", "다르다"]),
  일정정리: profile("일정정리", "날짜로 정리", "가장 먼저 오는 날짜와 그날 무엇이 정해지는지로 연다.", ["확정 일정과 미정 일정을 날짜로 갈라 놓는다", "각 날짜 전에 끝내야 하는 일과 기한을 붙인다"], "다음 확인 시점을 날짜로 남기며 마무리한다.", "추적", ["확정 일정", "미정 일정", "기한", "준비 항목"], ["이 날짜면 다 끝난다", "일정만 지키면 문제없다"], ["일정", "기한", "시점"]),
  조건해부: profile("조건해부", "요건을 항목별로 분해", "요건이 복잡해 오해가 생기는 지점 하나를 제시하며 연다.", ["적용 대상과 제외 대상을 요건별로 갈라 놓는다", "기준일과 한도 계산 방식을 실제 수치로 보여준다"], "확인해야 할 항목을 조건과 함께 남기고 개별 상담을 권한다.", "경고", ["적용 대상", "제외 대상", "기준일", "한도 계산"], ["누구나 받을 수 있다", "조건만 맞으면 자동이다"], ["대상", "기준일", "한도"]),
  구조설명: profile("구조설명", "구조를 분해해 설명", "겉으로 드러난 현상 하나를 제시하고 그 아래 구조를 묻는 형태로 연다.", ["구조를 구성 요소로 나누고 각 요소가 하는 일을 설명한다", "어느 요소가 병목이거나 취약한지 짚는다"], "구조가 바뀌지 않으면 반복될 부분을 남긴다.", "해석", ["구성 요소", "작동 순서", "병목 지점", "제도적 전제"], ["구조 자체가 잘못됐다", "판을 갈아야 한다"], ["구조", "요소", "작동"]),
  이해관계추적: profile("이해관계추적", "누가 득실을 보는가", "이 사안으로 위치가 달라지는 주체 한 곳을 지목하며 연다.", ["이득을 보는 쪽과 부담을 지는 쪽을 주체별로 갈라 놓는다", "부담이 전가되는 경로와 최종 귀착점을 짚는다"], "득실 구도를 확인된 범위까지만 정리한다.", "해석", ["주체", "이득 항목", "부담 항목", "전가 경로"], ["누군가의 배만 채운다", "결국 다 짜여진 판이다"], ["부담", "이득", "전가"]),
  통계해석: profile("통계해석", "통계를 읽는 법", "통계 하나를 제시하고 그 정의부터 확인하며 연다.", ["표본·기준·집계 주기가 결과에 어떻게 작용하는지 설명한다", "같은 통계로 반대 결론이 나오는 조건을 보여준다"], "이 통계로 답할 수 있는 질문만 남기고 마무리한다.", "해석", ["통계 이름", "작성 기관", "표본·기준", "집계 주기"], ["통계로 증명됐다", "데이터가 말해준다"], ["표본", "기준", "집계"]),
  정책의도: profile("정책의도", "왜 이렇게 설계됐나", "정책의 특정 조항을 인용하고 왜 그렇게 됐는지 묻는 형태로 연다.", ["설계 목적을 공식 문서와 회의록 수준의 근거로 짚는다", "의도와 실제 효과가 어긋난 지점을 표시한다"], "의도 추정과 확인된 사실을 구분해 마무리한다.", "해석", ["해당 조항", "공식 설명", "설계 배경", "실제 효과"], ["처음부터 노린 것이다", "숨은 의도가 뻔하다"], ["설계", "목적", "조항"]),
  시장반응: profile("시장반응", "시장이 어떻게 반응했나", "발표·지표 직후 움직인 지표 하나를 수치와 함께 제시하며 연다.", ["반응의 크기와 기간을 같은 기준으로 확인한다", "반응이 되돌아온 부분과 남은 부분을 나눈다"], "반응을 방향 확정으로 읽지 않고 관찰 범위까지만 남긴다.", "유보", ["지표", "반응 시점", "변동 폭", "되돌림 여부"], ["시장은 이미 답을 알고 있다", "반응이 곧 방향이다"], ["직후", "변동", "되돌"]),
  위험점검: profile("위험점검", "무엇이 위험인가", "실제로 손실이 발생하는 경로 하나를 제시하며 연다.", ["위험 요인을 발생 조건과 크기로 갈라 놓는다", "회복 가능한 손실과 되돌릴 수 없는 선택을 구분한다"], "지금 확인할 항목을 남기고 상담이 필요한 지점을 밝힌다.", "경고", ["위험 요인", "발생 조건", "손실 크기", "회복 가능성"], ["큰일이 날 것이다", "지금 당장 빼야 한다"], ["위험", "조건", "손실"]),
  대안검토: profile("대안검토", "다른 선택지 검토", "기본 선택이 막히는 조건 하나를 제시하며 연다.", ["대안을 같은 기준으로 놓고 포기해야 하는 조건을 표시한다", "대안이 성립하지 않는 상황을 따로 묶는다"], "완전한 대체인지 조건부 대안인지 구분해 마무리한다.", "대조", ["기본 선택", "대안 목록", "비교 기준", "성립 조건"], ["더 나은 대안이 있다", "이쪽으로 옮기면 된다"], ["대안", "기준", "조건"]),
  용어해설: profile("용어해설", "용어의 정의부터", "기사에 자주 나오지만 정의가 흐린 용어 하나를 제시하며 연다.", ["공식 정의와 일상적으로 쓰이는 뜻의 차이를 짚는다", "혼동되는 인접 용어와 경계를 그어 준다"], "이 용어를 볼 때 함께 확인할 항목을 남긴다.", "정정", ["공식 정의", "출처", "혼동 용어", "실제 용례"], ["쉽게 말하면 다 같은 것이다", "용어만 어렵게 꼬아놨다"], ["정의", "구분", "용례"]),
  후속점검: profile("후속점검", "그 뒤 어떻게 됐나", "이전에 화제였던 사안을 시점과 함께 다시 꺼내며 연다.", ["그때 예상됐던 것과 실제로 나타난 것을 대조한다", "아직 확인되지 않은 채 남은 항목을 표시한다"], "다음에 확인할 시점과 지표를 남기며 마무리한다.", "추적", ["원래 시점", "당시 예상", "실제 결과", "미확인 항목"], ["역시 예상대로였다", "이제 상황은 끝났다"], ["그 뒤", "당시", "확인"]),
};

const profileIds = Object.keys(NARRATIVE_PROFILES);
if (profileIds.length !== NARRATIVE_ARCHETYPES.length || NARRATIVE_ARCHETYPES.some((id) => !NARRATIVE_PROFILES[id])) {
  throw new Error("모든 서술 각도 archetype에 NarrativeProfile이 필요합니다.");
}

export function getNarrativeProfile(id: string): NarrativeProfile | null {
  return NARRATIVE_ARCHETYPES.includes(id as NarrativeArchetypeId)
    ? NARRATIVE_PROFILES[id as NarrativeArchetypeId]
    : null;
}

export function isNarrativeArchetypeCompatible(id: NarrativeArchetypeId, intent?: string | null): boolean {
  const compatible = NARRATIVE_INTENT_COMPATIBILITY[id];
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

export function resolveNarrativePlan(input: {
  requestedArchetype?: string | null;
  title: string;
  keyword?: string | null;
  recentArchetypes: readonly string[];
  intent?: string | null;
}): NarrativePlan {
  const requested = input.requestedArchetype ? getNarrativeProfile(input.requestedArchetype) : null;
  const compatibleRequested = requested && isNarrativeArchetypeCompatible(requested.id, input.intent) ? requested : null;
  let selected = compatibleRequested?.id;
  if (!selected) {
    const compatible = NARRATIVE_ARCHETYPES.filter((id) => isNarrativeArchetypeCompatible(id, input.intent));
    const available = compatible.filter((id) => !input.recentArchetypes.includes(id));
    let pool: readonly NarrativeArchetypeId[] = available;
    if (pool.length === 0) {
      const oldestIndex = Math.max(...compatible.map((id) => input.recentArchetypes.indexOf(id)));
      pool = compatible.filter((id) => input.recentArchetypes.indexOf(id) === oldestIndex);
    }
    const seed = `${input.title.trim()} ${input.keyword?.trim() ?? ""}`;
    selected = pool[stableHash(seed) % pool.length];
  }
  const selectedProfile = NARRATIVE_PROFILES[selected];
  return { archetype: selected, profile: selectedProfile, stance: selectedProfile.stance };
}

export function buildNarrativePrompt(plan: NarrativePlan, contract: { targetChars: number; totalImages: number }): string {
  return [
    "[서술 각도 필수 계약]",
    `서술 각도: ${plan.profile.label} (${plan.archetype})`,
    `도입: ${plan.profile.introDirection}`,
    `본문 논지 1: ${plan.profile.bodyAngles[0]}`,
    `본문 논지 2: ${plan.profile.bodyAngles[1]}`,
    // 이 문장이 이 파일에서 가장 하중을 받는다. 이전 버전은 여기서 정확히 반대로
    // ("반드시 화자의 직접 경험 장면을 포함한다") 지시했고, 그 결과가 지어낸 수치였다.
    "화자 규칙(필수): 필자는 관찰자·해설자입니다. `저는`·`제가`·`직접 해보니`·`가입해봤습니다` 같은 1인칭 경험 서술을 쓰지 않습니다. 겪지 않은 일을 겪은 것처럼 쓰면 초안을 폐기합니다.",
    `근거 축(필수): ${plan.profile.sourceAxes.join(", ")} — 각 항목을 본문에서 실제 자료 이름·기관·시점과 함께 밝힙니다.`,
    `한줄 코멘트: ${plan.profile.commentDirection}`,
    `견해 위치: 판단은 "한줄 코멘트." 한 문장에만 담습니다. 본문은 사실과 근거로만 갑니다. 태도는 "${plan.stance}"입니다.`,
    `쓰지 않을 표현: ${plan.profile.avoidPhrases.join(" / ")}`,
    `분량 계약: 본문 공백 제외 ${contract.targetChars.toLocaleString()}자 내외(2,400~3,200자).`,
    `이미지 계약: 발행 단계에서 분량에 맞춰 총 ${contract.totalImages}장(대표 1장 + 본문)이 자동으로 붙습니다. 본문에는 이미지 문법도, 이미지를 가리키는 표현도 쓰지 않습니다.`,
  ].join("\n");
}

export function buildNarrativeMetadata(plan: NarrativePlan, structure: StructureArchetype): NarrativeMetadata {
  return {
    archetype: plan.archetype,
    label: plan.profile.label,
    stance: plan.stance,
    introDirection: plan.profile.introDirection,
    bodyAngles: [...plan.profile.bodyAngles],
    commentDirection: plan.profile.commentDirection,
    sourceAxes: [...plan.profile.sourceAxes],
    avoidPhrases: [...plan.profile.avoidPhrases],
    structure: {
      id: structure.id,
      label: structure.label,
      stageCount: structure.stageCount,
      targetChars: structure.targetChars,
      quoteBudget: structure.quoteBudget,
      ...(structure.sectionPlan ? { sectionPlan: structure.sectionPlan } : {}),
    },
  };
}

// ── 채점 ─────────────────────────────────────────────────────────────────────
// 이전 버전(`inspectExperienceComposition`)은 1인칭 경험이 **있는지**를 봤다. 지금은
// 정확히 뒤집혀서, 1인칭 경험이 **없는지**와 각도가 실제로 이행됐는지를 본다.

// 지어낸 경험의 표지. `직접`만으로는 안 잡는다 — "직접 확인할 수 있다" 같은 정상 문장이
// 걸린다. 1인칭 주어나 경험 어미가 붙은 형태만 센다.
//
// ⚠️ **1인칭 주어는 낱말 경계를 반드시 붙인다.** 한글에는 `\b`가 없어서 `제가`·`나는`·`내가`를
// 그냥 나열하면 `경제가`·`실제가`·`나타나는`·`어긋나는`·`안내가`에 모두 걸린다. 실측한 결과
// 평범한 금융 문장 8개 중 8개가 걸렸다 — 즉 이 검사가 **모든 초안을 bad로 떨어뜨려** 품질
// 게이트가 반대 방향으로 죽는다(1인칭을 막으려던 검사가 1인칭 없는 글까지 막는다).
// 그래서 앞에 `(^|[^가-힣])`를, 뒤에 조사·어미가 아닌 것만 오도록 경계를 세운다.
// `겪었`·`겪어`는 어미만으로 잡지 않는다 — "2008년 위기를 겪었던 투자자들", "외환위기를
// 겪어 온 세대"는 `과거사례` 각도의 정상 문장이고 오히려 권장하는 서술이다. `겪어봤`처럼
// 경험 어미가 붙은 형태만 센다.
// export하는 이유: `content-quality.ts`가 Blueprint 없는 초안을 채점할 때 같은 규칙을 써야
// 한다. 예전에는 그쪽이 축약본을 따로 갖고 있었고, 그래서 **같은 본문이 경로에 따라 다른
// 판정**을 받았다(축약본에는 경계 가드가 없어 오탐까지 달랐다).
export const FABRICATED_EXPERIENCE_RE = new RegExp(
  [
    // 1인칭 주어·소유격: 앞이 한글이 아니어야 한다(합성어 내부 오탐 차단)
    "(?:^|[^가-힣])(?:저는|저도|저의|제가|제 경우|제 통장|제 계좌|내가|나는|내 통장|내 계좌|우리 집|우리 가족)",
    // 1인칭 경험 어미: 주어가 생략돼도 겪은 일이 된다
    "(?:직접\\s*(?:해보|가입|신청|계산|조회|비교)|해봤|해보니|해봤더|써봤|써보니|겪어\\s*봤|겪어\\s*보니|가입해\\s*(?:봤|보니)|신청해\\s*(?:봤|보니)|계산해\\s*(?:봤|보니)|비교해\\s*(?:봤|보니)|조회해\\s*(?:봤|보니))",
  ].join("|")
);

// 한줄 코멘트 블록. markdown.ts의 CLOSING_COMMENT_RE와 같은 형태를 본다 —
// 그쪽은 이미지 배치, 이쪽은 채점이라 목적이 달라 각자 둔다.
const COMMENT_BLOCK_RE = /^한\s?줄\s?코멘트\s*[.:·]/m;

// 이미지를 말로 가리키는 표현(docs/benchmark-finance-blog.md §4-4). AI 생성 이미지에는
// 읽을 수 있는 숫자가 없어서, 이 표현이 남으면 **없는 것을 가리키는 글**이 된다.
export const IMAGE_POINTING_RE =
  /(아래 (?:표|그래프|차트|그림|사진|이미지)|위 (?:표|그래프|차트|그림|사진|이미지)|다음 (?:표|그래프|차트)|상단 (?:표|그래프|차트)|하단 (?:표|그래프|차트)|밑줄 그은|이미지에서 (?:확인|보)|그래프를 보면|표를 보(?:자|면))/;

export function inspectNarrativeComposition(bodyMd: string, profile: NarrativeProfile): {
  status: "good" | "warn" | "bad";
  metrics: {
    /** 지어낸 1인칭 경험 문장 수. 0이어야 한다. */
    firstPersonSentences: number;
    /** `한줄 코멘트.` 블록 존재 여부. */
    hasComment: boolean;
    /** 근거 축이 본문에 나타난 개수. */
    sourceAxisHits: number;
    /** 각도 표지가 나타난 개수. */
    signalMatches: string[];
    /** 이미지를 말로 가리킨 문장 수. 0이어야 한다. */
    imagePointingSentences: number;
    /** 본문 경어체(`~습니다`/`~입니다`) 문장 비율. 인사말·면책 제외 후 10% 이하가 목표. */
    politeRatio: number;
  };
  message: string;
} {
  const comment = COMMENT_BLOCK_RE.exec(bodyMd);
  const hasComment = comment != null;
  // 면책은 경어체가 정상이므로 잘라낸다 — 면책은 `한줄 코멘트.` 뒤에 온다.
  //
  // **앞 3줄을 버리던 `.slice(3)`을 지웠다(2026-08-13).** 그건 인사말 3줄을 건너뛰기 위한
  // 것이었는데 인사말이 사라져(brand.ts) 이제 본문 첫 문단을 그냥 버린다. 그러면 1인칭·
  // 이미지 지시 문장이 도입에 있을 때 **검사에서 아예 빠져** good으로 통과한다.
  const bodyOnly = bodyMd.slice(
    0,
    hasComment ? Math.max(0, (comment?.index ?? bodyMd.length) - 1) : undefined
  );
  const sentences = bodyOnly.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const firstPersonSentences = sentences.filter((s) => FABRICATED_EXPERIENCE_RE.test(s)).length;
  const imagePointingSentences = sentences.filter((s) => IMAGE_POINTING_RE.test(s)).length;
  const politeSentences = sentences.filter((s) => /(습니다|입니다|십니다)[.!?"'”’)\]]*$/.test(s)).length;
  const politeRatio = sentences.length > 0 ? politeSentences / sentences.length : 0;
  const sourceAxisHits = profile.sourceAxes.filter((axis) =>
    axis.split(/[·\s]+/).some((token) => token.length >= 2 && bodyMd.includes(token))
  ).length;
  const signalMatches = profile.signals.filter((signal) => bodyMd.includes(signal));

  const metrics = {
    firstPersonSentences,
    hasComment,
    sourceAxisHits,
    signalMatches: [...signalMatches],
    imagePointingSentences,
    politeRatio: Math.round(politeRatio * 100) / 100,
  };

  // 1인칭 경험은 단독으로 bad다. 이 하나가 이번 리셋의 이유다(지어낸 수치·허위 정보).
  if (firstPersonSentences > 0) {
    return { status: "bad", metrics, message: `1인칭 경험 서술이 ${firstPersonSentences}문장 있습니다. 해설자 시점으로 다시 씁니다.` };
  }
  if (imagePointingSentences > 0) {
    return { status: "bad", metrics, message: `없는 이미지를 가리키는 표현이 ${imagePointingSentences}문장 있습니다.` };
  }
  if (!hasComment) {
    return { status: "bad", metrics, message: "`한줄 코멘트.` 블록이 없습니다." };
  }
  if (politeRatio > 0.1) {
    return { status: "warn", metrics, message: `본문 경어체 비율 ${Math.round(politeRatio * 100)}%입니다(10% 이하 목표).` };
  }
  if (sourceAxisHits >= 3 && signalMatches.length >= 2) {
    return { status: "good", metrics, message: "서술 각도의 근거 축과 표지가 본문에서 확인됩니다." };
  }
  return { status: "warn", metrics, message: `근거 축 ${sourceAxisHits}/4, 각도 표지 ${signalMatches.length}개만 확인했습니다.` };
}
