import { withJosa } from "./josa";
import type {
  SectionStructurePlan,
  StructureArchetype,
} from "./topic-universe";

// 전개 단계별 지시문. **topic-universe.ts의 STRUCTURE_NAMES를 "-"로 쪼갠 모든 토큰이 여기
// 키로 있어야 한다.** 없는 키는 예외가 아니라 `${stage} 단계의 핵심을 정리한다` 류 일반
// 문구로 폴백하고(아래 `assembleSectionStructure`), 그 단계의 지시가 통째로 비어 LLM이
// 아무 내용이나 채운다. 조용히 열화되는 지점이라 테스트로 고정한다.
//
// 이전 버전(PHASE_HEADINGS)은 **발행되는 H2 문자열**을 만들었다. 지금은 소제목을 쓰지
// 않으므로(docs/benchmark-finance-blog.md §3-1: 20편 중 소제목 0건) 이 문자열은 프롬프트에만
// 들어간다 — 조사 오류가 발행문에 그대로 남지는 않는다.
//
// **그래도 `withJosa()`를 쓴다.** 조사를 고정 문자로 적으면 `기준금리을 두고 나온`처럼
// 어색한 지시문이 만들어지고, 프롬프트 문구는 초안 어휘에 강하게 작용해서 LLM이 그 표현을
// 본문으로 옮긴다. 실제로 `주장`·`과거`·`구조` 세 곳이 고정 조사였고 받침 없는 주제어
// (`청약`·`ISA`)에서 전부 어긋났다.
//
// 반대로 `~에`·`~의`·`~에서`처럼 받침과 무관한 조사는 고정 문자로 둔다 — `josa()`가
// 지원하는 쌍이 아니고, 억지로 감싸면 지원 목록 밖 조사로 던진다.
//
// 문구가 전부 3인칭 해설인 것도 의도다. `직접 해보며`·`제 상황에 맞춰` 같은 1인칭 지시가
// 있으면 그것만으로 초안이 지어낸 경험을 만든다(§4-1).
export const STAGE_FOCUS: Readonly<Record<string, (subject: string) => string>> = {
  사건: (subject) => `${subject}에 무슨 일이 있었는지 날짜·주체·내용으로 먼저 확정한다.`,
  배경: () => "그 일이 나오기까지의 경위와 직전 상황을 공식 자료 기준으로 짚는다.",
  인과: () => "무엇이 무엇을 움직였는지 연결한다. 상관과 인과를 섞지 않는다.",
  파급: () => "가계·시장·제도 각각에 어디까지 번지는지 범위를 나눠 적는다.",
  발표: (subject) => `${subject} 발표의 원문 내용과 확정된 수치를 그대로 옮긴다.`,
  조건: () => "적용 대상과 제외 대상, 기준일과 한도를 하나씩 구분한다.",
  쟁점: () => "해석이 갈리는 지점과 각 해석의 근거를 대립 구도로 정리한다.",
  전망: () => "확정된 것과 아직 정해지지 않은 것을 나누고 다음 확인 시점을 남긴다.",
  수치: (subject) => `${subject}의 최신 수치를 출처와 기준 시점과 함께 제시한다.`,
  비교: () => "같은 기준으로 둘 이상을 나란히 놓고 차이가 나는 항목만 남긴다.",
  해석: () => "그 숫자가 실제로 무엇을 뜻하는지, 무엇은 뜻하지 않는지 구분한다.",
  한계: () => "이 자료로 말할 수 없는 것과 판단을 미뤄야 하는 조건을 밝힌다.",
  제도: (subject) => `${subject} 제도가 무엇을 규정하는지 조항 수준에서 설명한다.`,
  대상: () => "누구에게 적용되고 누구는 빠지는지 요건별로 나눈다.",
  절차: () => "순서와 기한, 필요한 서류를 실제 진행 순서대로 적는다.",
  주의: () => "놓치면 손해가 나는 지점과 되돌릴 수 없는 선택을 앞세운다.",
  시장: (subject) => `${subject} 관련 지표가 어떻게 움직였는지 기간을 명시해 적는다.`,
  원인: () => "그 움직임을 만든 요인을 크기 순으로 갈라 놓는다.",
  반응: () => "발표·지표 직후 시장과 당국이 각각 어떻게 반응했는지 적는다.",
  대응: () => "독자 상황별로 지금 확인할 항목을 조건과 함께 제시한다.",
  일정: (subject) => `${subject}의 확정 일정과 아직 미정인 일정을 날짜로 구분한다.`,
  준비: () => "그 날짜 전에 확인해야 하는 서류·요건·잔여 기한을 정리한다.",
  변수: () => "일정을 흔들 수 있는 요인과 그 신호를 미리 짚는다.",
  대비: () => "시나리오별로 준비 방향이 어떻게 달라지는지 갈라 놓는다.",
  주장: (subject) => `${withJosa(subject, "을")} 두고 나온 주요 주장을 발화자와 함께 정리한다.`,
  근거: () => "그 주장이 딛고 있는 자료와 전제를 확인 가능한 형태로 옮긴다.",
  반론: () => "같은 자료로 반대 결론이 가능한 지점을 대립 구도로 적는다.",
  판단: () => "어느 쪽이 더 설명력이 있는지, 무엇이 확인되면 뒤집히는지 남긴다.",
  과거: (subject) => `${withJosa(subject, "과")} 비슷한 과거 사례를 시점과 결과로 제시한다.`,
  현재: () => "지금 상황이 그 사례와 어디까지 같고 어디서부터 다른지 나눈다.",
  차이: () => "차이를 만든 조건을 구조·제도·규모로 갈라 짚는다.",
  시사: () => "그 차이가 지금 판단에 어떤 제약을 두는지 적는다.",
  구조: (subject) => `${withJosa(subject, "가")} 어떤 구조 위에서 굴러가는지 구성 요소로 분해한다.`,
  이해관계: () => "누가 이득을 보고 누가 부담을 지는지 주체별로 갈라 놓는다.",
  마찰: () => "그 이해관계가 부딪히는 지점과 지금까지의 조정 방식을 적는다.",
  귀결: () => "마찰이 어떤 방향으로 정리돼 가는지 확인된 범위까지만 적는다.",
  오해: (subject) => `${subject}에 관해 널리 퍼진 잘못된 이해를 먼저 그대로 옮긴다.`,
  사실: () => "공식 자료가 실제로 무엇을 규정하는지 대조해 보여준다.",
  정정: () => "어디서부터 잘못 퍼졌는지, 무엇만 바꿔 알면 되는지 정리한다.",
  신호: (subject) => `${subject}에서 먼저 나타나는 선행 지표를 이름과 함께 제시한다.`,
  확인: () => "그 신호를 어디서 어떤 주기로 볼 수 있는지 출처를 적는다.",
  분기: () => "신호가 갈릴 때 상황이 어느 쪽으로 나뉘는지 조건부로 적는다.",
};

function stableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function conciseSubject(value: string): string {
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  return normalized.length > 18 ? normalized.slice(0, 18) : normalized || "이 주제";
}

// ── 문단 수·문단당 글자 수 계약을 없앴다 (2026-08-14) ─────────────────────────
//
// `CHARS_PER_PARAGRAPH`(125)와 `PARAGRAPH_CHARS_MIN/MAX`(127~137), 그리고 목표 글자수를
// 문단 수로 나눠 단계에 배분하던 계산이 여기 있었다. 프롬프트가 단계마다 "문단 N개 ·
// 약 M자"를 요구하고, 전체 문단 수를 상한으로 못 박고, 문단당 하한을 강제했다.
//
// 전부 지운 이유는 이 수치들이 **글을 좋게 만든 적이 없다**는 것이다. 이력이 그대로 남아
// 있다 — 계수를 48로 뒀더니 모델이 문단 수를 맞추면서 문단당 30자대로 써서 분량이 3분의
// 2로 내려앉았고, 하한을 붙였더니 하한에 정확히 붙어서 썼고, 총량까지 못 박았더니 문단을
// 더 만들어 총량을 채웠다. 그때마다 지시를 하나 더 얹어 막았고, 마지막에는 산술 설명까지
// 프롬프트에 들어갔다. 모델이 매번 찾아낸 것은 **글을 잘 쓰는 길이 아니라 계약을 통과하는
// 길**이었고, 지시를 늘릴수록 그 길만 좁아졌다. 게다가 계수 48은 애초에 단위가 어긋난
// 측정에서 나온 값이었다(docs/benchmark-finance-blog.md §3-2).
//
// 남은 것은 **단계별 지시(`STAGE_FOCUS`)와 화제 전환**이다. 한 문단이 무엇을 담아야
// 하는지는 프롬프트 §3의 "한 문단 = 한 화제"로 충분하고, 그건 개수가 아니라 성질이다.
//
export function assembleSectionStructure(input: {
  structure: StructureArchetype;
  subject: string;
  sourceKey: string;
  narrativeArchetype: string;
}): SectionStructurePlan {
  const stages = input.structure.label.split("-").map((stage) => stage.trim()).filter(Boolean);
  const subject = conciseSubject(input.subject);
  const seed = stableHash(`${input.structure.id} ${input.subject}`);

  // 인용 예산은 한 단계에 몰아준다. 흩뿌리면 편당 인용구가 여러 개가 되고, 벤치마크는
  // 20편 전체에서 인용구 0건이었다(§3-1) — 있어도 원문 한 곳이다.
  const quoteStage = input.structure.quoteBudget > 0 ? seed % stages.length : -1;

  const sections: SectionStructurePlan["sections"] = stages.map((stage, index) => ({
    index,
    stage,
    focus: STAGE_FOCUS[stage]?.(subject) ?? `${stage} 단계의 핵심을 공식 자료 기준으로 정리한다.`,
    quoteBudget: index === quoteStage ? input.structure.quoteBudget : 0,
  }));

  return {
    schemaVersion: 1,
    archetypeId: input.structure.id,
    narrativeArchetype: input.narrativeArchetype,
    subject,
    sourceKey: input.sourceKey,
    sections,
  };
}

// 전개 순서만 준다. **개수를 주지 않는다** — 단계별 문단 수, 단계별 글자 수, 전체 문단
// 상한, 문단당 하한·상한, 평균 목표치가 여기 있었고 전부 지웠다(위쪽 주석 참고).
//
// 남긴 것은 순서·각 단계에서 확정할 내용·인용 자리·마무리 블록이다. 이건 개수가 아니라
// **무엇을 쓸지**에 대한 지시라 모델이 통과할 방법이 "그 내용을 쓰는 것"밖에 없다.
export function buildSectionStructurePrompt(plan: SectionStructurePlan): string {
  return [
    "[전개 순서 계약]",
    "아래 순서대로 씁니다. **단계 이름을 소제목으로 쓰지 않습니다** — 소제목 없이 문단의 흐름으로만 구분합니다.",
    "각 단계에서 아래 내용을 실제로 확정하고, 단계가 바뀌는 자리에서 화제를 확실히 넘깁니다.",
    // **지시문 어휘가 본문에 옮겨지는 것을 막는다(2026-09-09).** 발행 75편 중 26편에 시사
    // 단계 지시("그 차이가 지금 판단에 어떤 제약을 두는지")를 그대로 옮긴 "지금 판단에 걸리는
    // 제약은 두 가지" 류 문장이 있었다. 지시는 무엇을 확정할지이고, 표현은 소재에서 나와야 한다.
    "**아래 지시문의 어휘를 본문에 그대로 옮기지 않습니다.** 지시는 그 단계에서 무엇을 확정할지를 말하는 것이고, 문장은 이 글의 소재·수치·주체로만 씁니다. 어느 글에나 들어갈 수 있는 문장(\"확정된 것과 남은 것을 나눈다\", \"판단에 제약을 둔다\")이 나오면 그 문단은 아직 소재를 안 쓴 것입니다.",
    // 소재가 얇은 단계를 억지로 채우면 뉴스 한 줄이 판결례와 같은 무게로 나란히 놓인다.
    "**채울 사실이 없는 단계는 건너뜁니다.** 근거 자료에 그 단계에 해당하는 내용이 없으면 일반론으로 채우지 말고 다음 단계로 넘어갑니다. 순서는 지키고 개수는 소재가 정합니다.",
    ...plan.sections.map((section) => {
      const quote = section.quoteBudget > 0
        ? ` | 발표문·법 조항 원문이 있으면 이 단계에서 인용 ${section.quoteBudget}회`
        : "";
      return `${section.index + 1}. ${section.stage}\n   ${section.focus}${quote}`;
    }),
    '마지막 단계 뒤에 "한줄 코멘트."와 면책 문구를 붙입니다.',
  ].join("\n");
}
