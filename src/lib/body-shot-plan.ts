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

interface IllustrativeScene {
  key: string;
  subject: string;
  action: string;
  shots: readonly string[];
}

// 구체적 현장을 뒷받침하지 못할 때 쓰는 설명용 예시. 폴백이 "독자의 어깨와 손" 하나뿐이던
// 동안 경제 해설 글은 조각 대부분이 단서를 못 찾아(최근 77장 중 69장) 같은 사람·같은 종이·같은
// 창가가 구도 이름만 바꿔 연달아 올라갔다. 그래서 어느 것도 실제 장소·기관·사건을 주장하지 않는
// 장면 여럿을 두고, 한 글 안에서는 겹치지 않게 돌린다. 단서가 없는 조각에는 관련성으로 가를
// 근거가 없으므로 이 안에서 순환하는 것이 "관련 후보 안에서만 반복을 줄인다"와 어긋나지 않는다.
const ILLUSTRATIVE_SCENES: readonly IllustrativeScene[] = [
  { key: "reader", subject: "설명용 예시: 창가에서 생각에 잠긴 익명 인물의 뒷모습과 어깨",
    action: "논점을 숙고하는 순간. 손에는 아무것도 들지 않고, 배경의 장소·기관은 식별할 수 없게 한다",
    shots: ["over-shoulder", "medium", "low-key"] },
  { key: "facade", subject: "설명용 예시: 특정 건물을 식별할 수 없는 업무지구 고층 건물의 유리·금속 외벽",
    action: "반복되는 창과 외벽에 비친 하늘을 관찰한다. 간판·로고·기관 표식은 넣지 않는다",
    shots: ["low-angle", "reflection", "environment-wide"] },
  { key: "street", subject: "설명용 예시: 도심 보행로를 지나는 초점 밖 통행인들의 흐름",
    action: "평범한 일상의 이동을 관찰한다. 얼굴은 알아볼 수 없게 흐리고 특정 장소·상점 간판을 넣지 않는다",
    shots: ["environment-wide", "medium", "low-angle"] },
  { key: "room", subject: "설명용 예시: 사람이 떠난 빈 회의실의 테이블과 의자",
    action: "창으로 드는 측광이 테이블 위에 긴 그림자를 만든다. 서류·기기·화면은 올려 두지 않는다",
    shots: ["medium", "low-key", "environment-wide"] },
  { key: "texture", subject: "설명용 예시: 석재·금속 면 위에 떨어진 창틀 그림자와 빛의 경계",
    action: "빛과 그림자의 형태만으로 화면을 구성한다. 물건을 추가하지 않는다",
    shots: ["macro-texture", "low-key", "close-up"] },
  { key: "city", subject: "설명용 예시: 해 질 무렵 높은 곳에서 내려다본 도시 교차로와 차량 흐름",
    action: "도시의 규모와 움직임을 멀리서 관찰한다. 특정 도시·건물을 알아볼 수 있는 랜드마크는 넣지 않는다",
    shots: ["environment-wide", "low-key", "reflection"] },
];

// 글마다 폴백의 시작 장면을 달리해 여러 글의 첫 사진이 모두 같은 장면이 되지 않게 한다.
// 스케줄과 같은 이유로 무작위가 아니라 본문 해시다 — 한 장만 다시 뽑아도 전체 계획이 같아야 한다.
function textHash(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash;
}

// 실제 장소나 사건을 지어내지 않고 원문 발췌와 폴백 사유를 남기므로, 임의의 복도·야경보다
// 안전한 폴백이다. 계획 없이 직접 호출하면 첫 장면을 쓴다.
export function illustrativeBodyScene(
  excerpt: string,
  fallbackReason = "no-positive-concrete-cue",
  scene: IllustrativeScene = ILLUSTRATIVE_SCENES[0],
  shotType: string = scene.shots[0],
): BodyScenePlan {
  const sentence = evidenceSentences(excerpt)[0];
  return {
    role: "illustrative",
    shotType,
    subject: scene.subject,
    action: scene.action,
    support: sentence?.support ?? "",
    fallbackReason: sentence ? fallbackReason : "no-usable-excerpt",
    sceneKey: `illustrative:${scene.key}:${shotType}`,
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
  const plannable = (segment: (typeof ordered)[number]) => Number.isInteger(segment.sectionIndex)
    && segment.sectionIndex >= 0 && !segment.isClosing
    && !CLOSING_COMMENT_RE.test(segment.md.trim()) && !/^출처:/.test(segment.md.trim());
  // 호출부마다 맺음·출처 조각을 넘기거나 빼므로, 사진이 붙는 조각만으로 시작 장면을 정한다.
  const start = textHash(ordered.filter(plannable).map((segment) => segment.md).join("\n\n")) % ILLUSTRATIVE_SCENES.length;
  const illustrativeOrder = ILLUSTRATIVE_SCENES.map((_, i) => ILLUSTRATIVE_SCENES[(start + i) % ILLUSTRATIVE_SCENES.length]);
  let offset = 0;
  for (const segment of ordered) {
    const segmentMask = masked.slice(offset, offset + segment.md.length);
    offset += segment.md.length + 2;
    if (!plannable(segment)) continue;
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
      // 정렬은 안정적이므로 사용 횟수가 같으면 이 글의 시작 순서를 따른다.
      const scene = [...illustrativeOrder].sort((a, b) =>
        (used.get(`illustrative:${a.key}`) ?? 0) - (used.get(`illustrative:${b.key}`) ?? 0))[0];
      const shotType = [...scene.shots].sort((a, b) =>
        (used.get(`illustrative:${scene.key}:${a}`) ?? 0) - (used.get(`illustrative:${scene.key}:${b}`) ?? 0))[0];
      const fallback = illustrativeBodyScene(sentences[0]?.support ?? "", undefined, scene, shotType);
      used.set(`illustrative:${scene.key}`, (used.get(`illustrative:${scene.key}`) ?? 0) + 1);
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
