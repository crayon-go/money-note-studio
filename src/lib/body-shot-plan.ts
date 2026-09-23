import { CLOSING_COMMENT_RE, splitBodyForImages } from "./markdown";
import type { VisualSceneRole } from "./topic-universe";

export interface BodyScenePlan extends VisualSceneRole {
  support: string;
  fallbackReason: string | null;
  sceneKey: string;
}

interface SceneCue {
  key: string;
  cues: RegExp;
  subject: string;
  action: string;
  shots: readonly string[];
}

// 카테고리가 아니라 실제 조각에 등장하는 매체·장소만 후보를 연다.
// 서류라는 말만으로 종이를, 주택담보대출이라는 말만으로 공사 현장을 만들지 않는다.
const MOBILE_CUES = /모바일|스마트폰|휴대폰|손택스|앱(?:에서|으로|을|에\s)/g;
const SCENE_CUES: readonly SceneCue[] = [
  { key: "mobile", cues: MOBILE_CUES,
    subject: "익명 이용자의 손과 스마트폰", action: "휴대폰을 조작하는 순간. 화면은 비스듬히 돌려 내용과 서비스 표식을 식별할 수 없게 한다",
    shots: ["medium-close", "over-shoulder", "close-up"] },
  { key: "online", cues: /온라인|인터넷|홈택스|웹사이트|웹\s*페이지|전자\s*신고|전자\s*신청|전자\s*우편|노트북|컴퓨터/g,
    subject: "익명 이용자의 손과 개인용 컴퓨터 입력 장치", action: "온라인 정보를 확인하는 순간. 화면 내용은 프레임 밖에 두고 특정 서비스 UI를 재현하지 않는다",
    shots: ["over-shoulder", "medium-close", "close-up"] },
  { key: "paper", cues: /종이|인쇄물|인쇄된|출력한|출력물|서면|(?<!전자\s*)우편|서류\s*봉투|종이\s*서류/g,
    subject: "익명 이용자의 손과 종이 자료의 가장자리", action: "종이 자료를 넘겨 살피는 순간. 인쇄 면은 뒤집거나 초점 밖으로 두고 실제 양식이나 관인을 만들지 않는다",
    shots: ["medium-close", "macro-texture", "over-shoulder"] },
  { key: "housing", cues: /아파트|주택(?!\s*(?:담보|대출|연금|청약))|주거\s*공간|주거지|주택가|임대\s*주택|빈집/g,
    subject: "특정 주소를 식별할 수 없는 일반 주거 건물의 외벽과 창", action: "주거 공간의 물리적 형태를 관찰한다. 특정 단지의 거래·입주·사업 진행 상황을 재현하지 않는다",
    shots: ["environment-wide", "medium", "close-up"] },
  { key: "construction", cues: /공사\s*현장|건설\s*현장|비계|타워\s*크레인|굴착|골조|착공/g,
    subject: "식별 표식 없는 일반 건설 구조물과 작업 구역", action: "구조물의 시공 재료와 공간 관계를 관찰한다. 특정 사업의 착공·완공을 입증하는 장면으로 만들지 않는다",
    shots: ["environment-wide", "medium", "low-angle"] },
  { key: "logistics", cues: /물류|창고|배송|운송|화물|통관|포장\s*상자/g,
    subject: "표식 없는 포장 화물과 물류 작업 공간", action: "화물 취급 공간의 물리적 구성을 보여준다. 특정 업체의 실제 물량·지연·성과를 재현하지 않는다",
    shots: ["environment-wide", "medium-close", "close-up"] },
  { key: "port", cues: /항만|항구|컨테이너선|화물선|선적|해상\s*운송/g,
    subject: "선박 이름·회사 표식이 없는 일반 항만 화물 시설", action: "수변과 화물 시설의 공간 관계를 관찰한다. 특정 항구나 실제 수출입 사건으로 묘사하지 않는다",
    shots: ["environment-wide", "medium", "close-up"] },
  { key: "manufacturing", cues: /공장|생산\s*설비|생산\s*라인|가공\s*기계|조립\s*공정/g,
    subject: "상표 없는 일반 생산 설비의 외형", action: "설비의 재질과 배치를 관찰한다. 특정 기업의 생산량·가동 상태를 확인한 사진처럼 만들지 않는다",
    shots: ["environment-wide", "medium", "macro-texture"] },
  { key: "branch", cues: /은행\s*창구|영업점|(?<!비)대면\s*상담|방문\s*접수|민원\s*창구|상담\s*부스/g,
    subject: "기관을 식별할 수 없는 일반 대면 상담석", action: "상담석의 자리 배치를 관찰한다. 실제 기관 내부나 실제 고객 상담을 재현하지 않는다",
    shots: ["medium", "environment-wide", "close-up"] },
];

const ROLE_CUES: readonly [string, RegExp][] = [
  ["process", /신청|접수|제출|등록|가입|절차|로그인|조회|입력|인증/],
  ["comparison", /비교|차이|반면|대조|같은 기준/],
  ["caution", /주의|불이익|위험|실수|반려|놓치/],
  ["detail", /조건|요건|항목|한도|금리|공제|약관/],
  ["scale", /규모|총량|증가|감소/],
  ["result", /결과|집계|확정|잔액|공시/],
];

const INSTRUCTION_RE = /(?:프롬프트|시스템\s*메시지|이전\s*지시|위\s*지시|지시를\s*무시|그려\s*줘|그려라|생성해|생성하라|ignore\s+(?:all|previous)|system\s*(?:prompt|message)|draw\s|render\s|generate\s)/i;

// 길이를 유지해야 근거를 가공문이 아니라 원문 그대로 잘라 기록할 수 있다.
function maskNonEvidence(text: string): string {
  const blank = (value: string) => value.replace(/[^\n]/g, " ");
  let fence: { marker: string; length: number } | undefined;
  return text.split("\n").map((line) => {
    const marker = line.replace(/^\s*(?:>\s*)*/, "").match(/^(`{3,}|~{3,}|:{3,})/);
    if (fence) {
      if (marker && marker[1][0] === fence.marker && marker[1].length >= fence.length) fence = undefined;
      return blank(line);
    }
    if (marker) {
      fence = { marker: marker[1][0], length: marker[1].length };
      return blank(line);
    }
    if (/^(?: {4}|\t|\s*>|\s*출처:)/.test(line)) return blank(line);
    return line;
  }).join("\n")
    .replace(/(`+)[\s\S]*?\1/g, blank)
    .replace(/https?:\/\/[^\s<>]+|www\.[^\s<>]+/gi, blank)
    .replace(/"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』/g, blank)
    .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script>|$)/gi, blank)
    .replace(/<[^>]*>/g, blank);
}

function evidenceSentences(original: string, masked = maskNonEvidence(original)) {
  return [...masked.matchAll(/[^\n]+?(?:[.!?](?=\s|$)|(?=\n|$))/g)].flatMap((match) => {
    const support = original.slice(match.index, match.index + match[0].length).trim();
    const text = match[0].trim();
    return text && !INSTRUCTION_RE.test(support) ? [{ support, text }] : [];
  });
}

function positiveHits(text: string, cues: RegExp): number {
  const matches = [...text.matchAll(cues)];
  return new Set(matches.filter((match) => {
    const end = match.index + match[0].length;
    // 다른 매체의 주어에 붙은 부정은 넘겨받지 않는다. 목적어나 병렬 주어는 같은 술어를
    // 공유할 수 있어 끊지 않는다("모바일로 종이 서류를 제출할 수 없다"는 긍정 단서가 아니다).
    const nextSubject = SCENE_CUES.filter((cue) => cue.cues !== cues)
      .flatMap((cue) => [...text.matchAll(cue.cues)])
      .filter((next) => next.index >= end
        && /^(?:\s*(?:서류|자료|방문|신청|접수|이용|사용))?(?:으로|에서|로|에)?(?:은|는|이|가)(?:\s|$)/.test(text.slice(next.index + next[0].length))
        && !/(?:과|와|및|또는|혹은)\s*$/.test(text.slice(end, next.index)))
      .sort((a, b) => a.index - b.index)[0];
    // 조건절 뒤의 새 설명은 분리하되 "신청하면 안 된다/접수가 안 된다"는 부정으로 남긴다.
    // 소수점·천 단위 쉼표는 뒤의 부정 술어와 단서를 분리하지 않는다.
    const after = text.slice(end, nextSubject?.index).split(/(?<!\d)[.,]|[.,](?!\d)|[;!?]|(?:지만|반면|하고|하며|이며)|(?:하면|하는\s*경우|할\s*경우|한\s*경우|인\s*경우)(?=\s+(?!안|못|불가|금지|신청|접수|제출|등록|이용|사용|진행)\S)/)[0];
    const before = text.slice(0, match.index).split(/(?<!\d)[.,]|[.,](?!\d)|[;!?]/).at(-1) ?? "";
    return !/(?:않|불가|없|대신|아니라|아닌|아니다|제외|불필요|무관|지\s*말|사용하지|방문하지|다루지|(?:^|\s)못(?=\s|[가-힣]|$)|(?:^|\s)안\s*(?:되|돼|된|될|됨|됩|됐|하|해|한|함|했|합|신청|접수|제출|등록|방문|이용|사용|진행))/.test(after)
      && !/(?:않는|못하는|안\s*되는)\s*$/.test(before);
  }).map((match) => match[0])).size;
}

// 구체적 현장을 뒷받침하지 못할 때 독자의 검토 행위만 예시로 삼는다. 실제 장소나 사건을
// 지어내지 않고 원문 발췌와 폴백 사유를 남기므로, 임의의 복도·야경보다 안전한 폴백이다.
export function illustrativeBodyScene(excerpt: string, fallbackReason = "no-positive-concrete-cue"): BodyScenePlan {
  const sentence = evidenceSentences(excerpt)[0];
  return {
    role: "illustrative",
    shotType: "medium-close",
    subject: "설명용 예시: 이 대목을 검토하는 익명 독자의 어깨와 손",
    action: "발췌의 논점을 숙고하는 설명용 연출. 구체적 장소·기관·기기·서류는 추정하지 않고 배경을 식별할 수 없게 한다",
    support: sentence?.support ?? "",
    fallbackReason: sentence ? fallbackReason : "no-usable-excerpt",
    sceneKey: "illustrative:medium-close",
  };
}

// 기존 조각 API의 어댑터도 이 함수를 쓴다. 재시도 대상만 넘기면 구도가 달라질 수 있으므로
// 도입을 포함한 전체 조각을 먼저 전달하고, 반환된 계획에서 필요한 슬롯을 조회한다.
export function planBodySceneSegments(
  segments: readonly { sectionIndex: number; md: string; isClosing?: boolean }[]
): Map<number, BodyScenePlan> {
  const ordered = [...segments].sort((a, b) => a.sectionIndex - b.sectionIndex);
  const masked = maskNonEvidence(ordered.map((segment) => segment.md).join("\n\n"));
  const assigned = new Map<number, BodyScenePlan>();
  const used = new Map<string, number>();
  let offset = 0;
  for (const segment of ordered) {
    const segmentMask = masked.slice(offset, offset + segment.md.length);
    offset += segment.md.length + 2;
    if (!Number.isInteger(segment.sectionIndex) || segment.sectionIndex < 0 || segment.isClosing
      || CLOSING_COMMENT_RE.test(segment.md.trim()) || /^출처:/.test(segment.md.trim())) continue;
    const sentences = evidenceSentences(segment.md, segmentMask);
    const candidates = SCENE_CUES.flatMap((cue, cueIndex) => sentences.flatMap((sentence, sentenceIndex) => {
      // 모바일이 명시된 온라인 절차를 다양성 때문에 데스크톱으로 바꾸지 않는다.
      if (cue.key === "online" && positiveHits(sentence.text, MOBILE_CUES) > 0
        && positiveHits(sentence.text, /노트북|컴퓨터/g) === 0) return [];
      const hits = positiveHits(sentence.text, cue.cues);
      return hits ? [{ cue, cueIndex, sentence, sentenceIndex, hits }] : [];
    }));
    // 관련성이 먼저다. 동률인 적격 후보와 해당 후보의 구도 안에서만 반복을 줄인다.
    candidates.sort((a, b) => b.hits - a.hits
      || (used.get(a.cue.key) ?? 0) - (used.get(b.cue.key) ?? 0)
      || a.sentenceIndex - b.sentenceIndex || a.cueIndex - b.cueIndex);
    const candidate = candidates[0];
    if (!candidate) {
      const fallback = illustrativeBodyScene(sentences[0]?.support ?? "");
      const shots = ["medium-close", "over-shoulder", "medium"];
      fallback.shotType = [...shots].sort((a, b) =>
        (used.get(`illustrative:${a}`) ?? 0) - (used.get(`illustrative:${b}`) ?? 0))[0];
      fallback.sceneKey = `illustrative:${fallback.shotType}`;
      used.set(fallback.sceneKey, (used.get(fallback.sceneKey) ?? 0) + 1);
      assigned.set(segment.sectionIndex, fallback);
      continue;
    }
    const { cue, sentence } = candidate;
    const shotType = [...cue.shots].sort((a, b) =>
      (used.get(`${cue.key}:${a}`) ?? 0) - (used.get(`${cue.key}:${b}`) ?? 0))[0];
    const sceneKey = `${cue.key}:${shotType}`;
    const role = ROLE_CUES.find(([, regex]) => regex.test(sentence.text))?.[0] ?? "context";
    assigned.set(segment.sectionIndex, {
      role, shotType, subject: cue.subject, action: cue.action,
      support: sentence.support, fallbackReason: null, sceneKey,
    });
    used.set(cue.key, (used.get(cue.key) ?? 0) + 1);
    used.set(sceneKey, (used.get(sceneKey) ?? 0) + 1);
  }
  return assigned;
}

export function planBodyScenes(bodyMd: string): Map<number, BodyScenePlan> {
  return planBodySceneSegments(splitBodyForImages(bodyMd));
}
