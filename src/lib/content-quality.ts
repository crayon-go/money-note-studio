import { GREETING_FIRST_LINE, GREETING_LAST_LINE, GREETING_LINES, GREETING_MIDDLE_LINE } from "./brand";
import { CLOSING_COMMENT_RE } from "./markdown";
import { inferTopicIntent } from "./topic-strategy";
import {
  FABRICATED_EXPERIENCE_RE,
  getNarrativeProfile,
  inspectNarrativeComposition,
  IMAGE_POINTING_RE,
} from "./narrative-archetypes";
import type { TopicBlueprintShadow } from "./topic-universe";

export interface TitleCandidate {
  title: string;
  score: number;
  reason: string;
}

export interface QualityCheck {
  label: string;
  status: "good" | "warn" | "bad";
  message: string;
}

export interface DraftQualityReport {
  overallScore: number;
  titleScore: number;
  hookScore: number;
  safetyScore: number;
  readabilityScore: number;
  titleCandidates: TitleCandidate[];
  checks: QualityCheck[];
  recommendations: string[];
}

// 유사투자자문·원금보장 소지가 있는 단정 표현. 걸리면 safetyScore에서 -45.
//
// content-studio.ts(제목·인트로 후보 심사)가 이 상수를 import한다 — 초안 채점과 후보 심사가
// **같은 기준으로 걸러야** 스튜디오가 통과시킨 제목이 품질 검사에서 감점되는 일이 없다.
// (건강 버전은 양쪽이 각자 정규식을 갖고 있어 이미 어긋나 있었다.)
export const OVERCLAIM_RE = /(원금\s*보장|확실한\s*수익|무조건\s*(오른|수익|이득)|급등\s*확정|손실\s*없[는이]|반드시\s*수익|100%\s*(수익|성공|당첨)|무조건\s*(대출|승인|통과))/;
// 공식 출처 표현. 금융 글은 수치를 다루므로 출처가 없으면 안전 점수를 깎는다.
const SOURCE_RE = /(한국은행|금융감독원|금융위원회|국세청|통계청|기획재정부|국토교통부|예금보험공사|한국부동산원|공시|약관|공식 자료|자료에 따르면|발표에 따르면|보고서|가이드라인)/;
// ⚠️ **이 정규식이 금융 본문에 매칭되지 않으면 품질 게이트가 조용히 죽는다.**
// `FINANCE_RE && !hasSource` 감점(-12)이 영구히 발동하지 않아 safetyScore가 100에 고정되고,
// overallScore의 25%를 모든 초안이 공짜로 얻는다. 출처를 인용한 글과 안 한 글이 같은 점수를
// 받으므로 컴파일·테스트가 통과해도 기능만 사라진다. 어휘를 좁히지 않는다.
const FINANCE_RE = /(금리|이자|수익률|수익|투자|주식|대출|세금|절세|공제|청약|분양|배당|환율|공시|한도|연금|예금|적금|펀드|ETF|시세|전세|매매|보증금|납입|과세)/;
const HOOK_WORDS = ["조건", "금리", "신청", "비교", "한도", "전망", "주의", "자격", "방법", "이유"];

function clamp(n: number): number {
  return Math.max(1, Math.min(100, Math.round(n)));
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function cleanTitle(s: string): string {
  return s.replace(/[·]/g, " ").replace(/\s+/g, " ").trim();
}

// 제목 길이 가점 구간. **`content-studio.ts`의 `TITLE_PREFERRED_MIN/MAX`와 같은 값이어야
// 한다** — 스튜디오가 25~32자로 고른 제목이 여기서 감점되면 두 채점기가 서로 다른 제목을
// 요구하게 된다. 상수를 import하지 않는 이유는 `content-studio.ts`가 이 파일의
// `OVERCLAIM_RE`를 import하고 있어서 순환 import가 되기 때문이다. 대신 `scripts/test.ts`가
// 두 값의 일치를 단정한다.
const TITLE_GOOD_MIN = 25;
const TITLE_GOOD_MAX = 32;

function titleLengthScore(title: string): number {
  const len = title.replace(/\s/g, "").length;
  if (len >= TITLE_GOOD_MIN && len <= TITLE_GOOD_MAX) return 28;
  if (len >= 16 && len <= 42) return 20;
  return 10;
}

function scoreTitle(title: string, keyword: string | null): { score: number; reason: string } {
  let score = titleLengthScore(title);
  const reasons: string[] = [];
  const normalized = title.replace(/\s+/g, "");
  const key = keyword?.replace(/\s+/g, "") ?? "";

  if (key && normalized.includes(key)) {
    score += 22;
    reasons.push("키워드 포함");
  }
  const hook = HOOK_WORDS.find((word) => title.includes(word));
  if (hook) {
    score += 18;
    reasons.push(`${hook} 의도`);
  }
  if (/\d/.test(title)) {
    score += 8;
    reasons.push("숫자 후킹");
  }
  if (/[?]/.test(title) || /(왜|이유|주의|얼마|어디)/.test(title)) {
    score += 8;
    reasons.push("궁금증 유도");
  }
  if (OVERCLAIM_RE.test(title)) {
    score -= 35;
    reasons.push("과장 위험");
  }

  return { score: clamp(score), reason: reasons.join(" · ") || "기본형" };
}

export function buildTitleCandidates(input: {
  title: string;
  keyword: string | null;
  topicTitle?: string | null;
  bodyMd: string;
}): TitleCandidate[] {
  const keyword = input.keyword?.trim() || cleanTitle(input.title).split(" ").slice(0, 2).join(" ");
  const intent = inferTopicIntent(input.title, input.keyword);
  const base = keyword.replace(/\s+/g, " ").trim();
  // 템플릿에 특정 상품 권유나 수익 단정이 섞이면 OVERCLAIM_RE에 걸려 점수가 깎인다.
  // 후보 문구는 "확인·비교·정리" 방향으로만 만든다.
  //
  // 문구 축은 벤치마크 240편 제목 실측을 따른다(docs/benchmark-finance-blog.md §4-5):
  // 물음표 32.1% · 숫자 25.8% · `이유/속사정` 18.3% · 후속 `A/S` 8.3%.
  // **`총정리`·`알아보기`·`추천`은 240편에서 0.0%다** — 이전 버전이 무조건 끼워 넣던
  // `${base} 총정리, 처음이면 여기부터`를 지웠다. 그 문구는 스튜디오 프롬프트가 명시적으로
  // 금지한 어휘라, 채점기가 금지어 제목을 후보로 올려 두 곳이 어긋나 있었다.
  const candidates = unique([
    cleanTitle(input.title),
    intent === "benefit" ? `${base}, 조건과 금리는 어디까지 확정됐나` : "",
    intent === "cause" ? `${base}, 무엇이 이 방향을 만들었나` : "",
    intent === "how_to" ? `${base}, 순서와 기한부터 정리하면` : "",
    intent === "eligibility" ? `${base}, 적용 대상과 제외 대상의 경계` : "",
    intent === "risk" ? `${base}, 놓치면 되돌릴 수 없는 지점` : "",
    intent === "outlook" ? `${base}, 지금 확인할 지표는 무엇인가` : "",
    intent === "comparison" ? `${base}, 같은 기준으로 놓고 보면` : "",
    intent === "impact" ? `${base}, 가계에 닿는 경로는 어디까지` : "",
    intent === "seasonal" ? `${base}, 확정 일정과 남은 기한` : "",
    `${base}, 관건은 무엇인가`,
    input.topicTitle ? cleanTitle(input.topicTitle) : "",
  ].filter(Boolean).map(cleanTitle));

  return candidates
    .map((title) => {
      const scored = scoreTitle(title, input.keyword);
      return { title, score: scored.score, reason: scored.reason };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

function countMatches(s: string, re: RegExp): number {
  return [...s.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))].length;
}

function inspectMarkdownContract(body: string): {
  h2: { title: string; index: number }[];
  quoteCount: number;
  validFences: boolean;
} {
  const h2: { title: string; index: number }[] = [];
  let quoteCount = 0;
  let activeFence: string | null = null;
  let validFences = true;
  let offset = 0;
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    const opening = trimmed.match(/^:::(quote|tip|warn|info)$/);
    if (opening) {
      if (activeFence) validFences = false;
      else {
        activeFence = opening[1];
        if (activeFence === "quote") quoteCount++;
      }
    } else if (trimmed === ":::") {
      if (!activeFence) validFences = false;
      activeFence = null;
    } else if (!activeFence) {
      const heading = line.match(/^##\s+(.+)$/);
      if (heading && !line.startsWith("###")) h2.push({ title: heading[1].trim(), index: offset });
    }
    offset += line.length + 1;
  }
  if (activeFence) validFences = false;
  return { h2, quoteCount, validFences };
}

// 본문 문단의 평균 글자수. 벤치마크 실측은 48자/문단(중앙값, 범위 36~57)이다(§3-2).
//
// 셈에서 빼는 것들과 이유:
//   - 인사말 3줄 — 브랜드 규약이라 길이가 고정이고, 3줄 전부 짧아서 평균을 끌어내린다.
//   - 맺음(한줄 코멘트~면책) — 성격이 다른 블록이고 길이 규약도 다르다.
//   - 소제목·펜스·구분선 — 문단이 아니다.
// 이걸 안 빼면 정상 초안이 40자대로 나와 하한을 못 넘긴다.
//
// 하한 42는 실측 범위의 아래끝(36)과 목표(48) 사이에 둔 값이다. 36까지 허용하면
// 벤치마크에서 가장 잘게 쓴 편을 정상으로 인정하는 셈이 되고, 48을 요구하면 중앙값을
// 하한으로 쓰는 것이라 정상 초안 절반이 걸린다.
const PARAGRAPH_CHARS_FLOOR = 42;

function inspectParagraphDensity(body: string): { status: QualityCheck["status"]; message: string } {
  const lines: string[] = [];
  let activeFence = false;
  let reachedClosing = false;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    // 펜스는 열기·닫기가 같은 마커로 나오므로 토글로 충분하다.
    if (/^(:::|```|~~~)/.test(line)) {
      activeFence = !activeFence;
      continue;
    }
    if (activeFence || !line) continue;
    if (CLOSING_COMMENT_RE.test(line)) reachedClosing = true;
    if (reachedClosing) continue;
    if (/^#{1,6}\s/.test(line)) continue;
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) continue;
    if (GREETING_LINES.some((greet) => line === greet)) continue;
    lines.push(line);
  }

  // 문단이 거의 없으면 밀도를 말할 수 없다 — 분량 검사가 이미 bad를 낸 상태다.
  if (lines.length < 10) return { status: "warn", message: `문단 ${lines.length}개 — 밀도를 판정할 만큼 길지 않음` };

  const chars = lines.reduce((sum, line) => sum + line.replace(/[*_`]/g, "").replace(/\s+/g, "").length, 0);
  const avg = chars / lines.length;
  const short = lines.filter((line) => line.replace(/\s+/g, "").length < PARAGRAPH_CHARS_FLOOR).length;
  const shortRatio = short / lines.length;
  const detail = `문단 ${lines.length}개 · 평균 ${avg.toFixed(1)}자 · ${PARAGRAPH_CHARS_FLOOR}자 미만 ${Math.round(shortRatio * 100)}%`;

  // 평균이 하한을 넘고 짧은 문단이 절반 미만이면 정상. 평균만 보면 긴 문단 몇 개가
  // 짧은 문단 다수를 가리므로 비율을 함께 본다.
  if (avg >= PARAGRAPH_CHARS_FLOOR && shortRatio < 0.5) return { status: "good", message: detail };
  if (avg >= PARAGRAPH_CHARS_FLOOR - 5 && shortRatio < 0.7) return { status: "warn", message: detail };
  return { status: "bad", message: detail };
}

function firstContentLines(md: string, limit: number): string[] {
  return md
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !line.startsWith("#") &&
        !line.startsWith(":::") &&
        line !== GREETING_FIRST_LINE &&
        line !== GREETING_MIDDLE_LINE &&
        !line.includes(GREETING_LAST_LINE)
    )
    .slice(0, limit);
}

function recommendationFor(check: QualityCheck): string | null {
  if (check.status === "good") return null;
  switch (check.label) {
    case "소제목 절제":
      return "소제목을 지우고 문단 흐름으로만 화제를 넘기세요. 꼭 필요하면 최대 2개까지입니다.";
    case "인용 절제":
      return "발표문·법 조항 원문이 아닌 :::quote 인용구를 본문 문단으로 풀어 쓰세요.";
    case "서술 각도":
      return "1인칭 경험 서술과 이미지를 가리키는 표현을 지우고, 근거 축을 자료 이름·기관·시점과 함께 밝히세요.";
    case "한줄 코멘트":
      return "마지막에 \"한줄 코멘트.\"으로 시작하는 한 문장을 하나만 두고 판단을 거기에만 담으세요.";
    case "면책 문구":
      return "금리·조건은 조회 시점을, 세금·법령은 시행 시점과 개정 가능성을 밝히세요.";
    case "마크다운 블록":
      return ":::quote/tip/warn/info 블록의 열기와 닫기를 맞추고 중첩하지 마세요.";
    case "본문 분량":
      return "본문은 공백 제외 2,400~3,200자 안에서 근거를 붙여 채우세요.";
    case "문단 밀도":
      return "문단 수를 늘리지 말고 한 문단에 담기는 정보를 늘리세요. 짧은 문단에는 수치·기준일·조건·출처 중 빠진 것을 채우고, 채울 게 없으면 앞 문단과 합칩니다.";
    case "첫 5줄 후킹":
      return "첫 5줄 안에 검색 키워드, 독자 상황, 이 글에서 얻을 답을 넣으세요.";
    case "근거/안전":
      return "금리·수치·제도 설명에는 한국은행·금융감독원·국세청·통계청 같은 공식 자료 근거를 자연스럽게 넣으세요.";
    case "과장 표현":
      return "원금 보장·확실한 수익·무조건 같은 단정 표현은 조건을 밝힌 표현으로 바꾸세요.";
    case "AI 티 패턴":
      return "구어 어미(~더라고요) 남발·첫째/둘째 나열·연결어미 뒤 쉼표를 정리해 사람 글 리듬으로 바꾸세요.";
    default:
      return null;
  }
}

export function analyzeDraftQuality(input: {
  title: string;
  keyword: string | null;
  topicTitle?: string | null;
  bodyMd: string;
  metaDescription?: string | null;
  blueprint?: Pick<TopicBlueprintShadow, "narrativeArchetype" | "structureArchetype"> | null;
}): DraftQualityReport {
  const body = input.bodyMd ?? "";
  const bodyNoSpace = body.replace(/\s+/g, "");
  const title = cleanTitle(input.title);
  const titleResult = scoreTitle(title, input.keyword);
  const checks: QualityCheck[] = [];
  const markdownContract = inspectMarkdownContract(body);

  // 소제목은 **기본적으로 쓰지 않는다**(docs/benchmark-finance-blog.md §3-1: 벤치마크
  // 20편의 소제목 0건). 프롬프트가 3,000자 초과 + 확실히 다른 두 덩어리일 때만 최대 2개를
  // 허용하므로 채점도 0~2를 정상으로 본다. 이전 버전은 4~7개를 요구했다 — 프롬프트를
  // 정확히 따른 초안이 그 때문에 bad를 받았다.
  const h2Count = markdownContract.h2.length;
  checks.push({
    label: "소제목 절제",
    status: h2Count === 0 ? "good" : h2Count <= 2 ? "warn" : "bad",
    message: h2Count === 0 ? "소제목 없음(기본 골격)" : `소제목 ${h2Count}개(상한 2)`,
  });

  // 인용구는 원문 인용에만 쓴다. 골격별 예산이 있으면 그걸 상한으로 본다 —
  // **초과만 감점하고 미달은 감점하지 않는다.** 인용할 원문이 없는 주제가 정상이라서다.
  const quoteCount = markdownContract.quoteCount;
  const quoteBudget = input.blueprint?.structureArchetype.quoteBudget ?? 1;
  checks.push({
    label: "인용 절제",
    status: quoteCount <= quoteBudget ? "good" : quoteCount === quoteBudget + 1 ? "warn" : "bad",
    message: `인용구 ${quoteCount}개 / 예산 ${quoteBudget}개`,
  });
  checks.push({
    label: "마크다운 블록",
    status: markdownContract.validFences ? "good" : "bad",
    message: markdownContract.validFences ? "강조 블록 열기·닫기 정상" : "중첩되거나 닫히지 않은 강조 블록이 있음",
  });

  // 서술 각도 검사. 이전 `경험 구성`은 **1인칭 경험이 있는지**를 봤고 없으면 bad였다 —
  // 그 검사가 초안을 지어낸 경험 쪽으로 밀었다. 지금은 정확히 뒤집혀서 1인칭이 없는지,
  // 각도의 근거 축이 실제로 딛렸는지를 본다(narrative-archetypes.ts).
  const narrativeProfile = input.blueprint ? getNarrativeProfile(input.blueprint.narrativeArchetype) : null;
  if (narrativeProfile) {
    const narrative = inspectNarrativeComposition(body, narrativeProfile);
    checks.push({ label: "서술 각도", status: narrative.status, message: narrative.message });
  } else {
    // Blueprint 없이 채점하는 경로(수동 초안·과거 데이터). 프로필을 모르면 각도 이행은
    // 볼 수 없지만 **1인칭 금지와 이미지 지칭 금지는 각도와 무관한 전역 규칙**이라 여기서 본다.
    //
    // 정규식을 여기서 다시 적지 않고 import한다. 예전에는 축약본을 갖고 있었는데, 축약본에는
    // 낱말 경계 가드가 없어서 `경제가`·`안내가`에 걸렸다 — 즉 **Blueprint 없는 초안만
    // 1인칭 오탐으로 bad**가 되는, 경로에 따라 판정이 갈리는 상태였다.
    const firstPerson = FABRICATED_EXPERIENCE_RE.test(body);
    const pointing = IMAGE_POINTING_RE.test(body);
    checks.push({
      label: "서술 각도",
      status: firstPerson || pointing ? "bad" : "warn",
      message: firstPerson
        ? "1인칭 경험 서술이 있습니다. 해설자 시점으로 다시 씁니다."
        : pointing ? "없는 이미지를 가리키는 표현이 있습니다." : "서술 각도 Profile이 없어 전역 규칙만 확인했습니다.",
    });
  }

  // 한줄 코멘트 — 견해가 놓이는 유일한 자리다(§4-4). 없으면 사실 나열로 끝나고,
  // 여러 개면 본문 곳곳에 견해가 흩어진 것이다.
  const commentCount = countMatches(body, /^한\s?줄\s?코멘트\s*[.:·]/m);
  checks.push({
    label: "한줄 코멘트",
    status: commentCount === 1 ? "good" : commentCount === 0 ? "bad" : "warn",
    message: commentCount === 1 ? "한줄 코멘트 1개" : `한줄 코멘트 ${commentCount}개(1개여야 함)`,
  });

  // 면책 — 금리·세법은 조회·시행 시점이 지나면 틀린 글이 된다(§4-5).
  const hasDisclaimer = /(기준\s*시점|조회\s*시점|변동될\s*수|달라질\s*수|개정될\s*수|확인이?\s*필요|상담)/.test(body);
  checks.push({
    label: "면책 문구",
    status: hasDisclaimer ? "good" : "bad",
    message: hasDisclaimer ? "기준 시점·변동 가능성 표기 있음" : "기준 시점과 변동 가능성 표기가 없음",
  });

  // 분량 — 벤치마크 실측 중앙값 2,747자를 §4-2의 2,400~3,200 구간으로 잡는다.
  // 이전 밴드(1,200~2,200)는 건강 리뷰 블로그 기준이라 정상 분량 초안이 bad를 받았다.
  const length = bodyNoSpace.length;
  checks.push({
    label: "본문 분량",
    status: length >= 2400 && length <= 3200 ? "good" : length >= 2000 && length <= 3600 ? "warn" : "bad",
    message: `${length.toLocaleString()}자`,
  });

  // 문단 밀도 — **총 분량만 보면 이 실패가 안 보인다.** 실측 초안이 2,958자로 밴드
  // 한가운데를 맞췄는데 79문단 × 37.4자였다. 벤치마크는 52문단 × 48자다(§3-2). 같은
  // 총량을 잘게 쪼개면 문단 수만 늘고 한 문단이 나르는 정보가 줄어, "한 문장 = 한 개의
  // 사실"이 "한 문장 = 잘라낸 감상"으로 바뀐다(§3-2의 대조 예시가 정확히 이것이다).
  //
  // 그래서 분량 검사와 **따로** 세운다. 총량은 통과하고 밀도만 미달하는 조합이 실제로
  // 나왔으므로, 한 항목으로 합치면 다시 가려진다.
  const density = inspectParagraphDensity(body);
  checks.push({ label: "문단 밀도", status: density.status, message: density.message });

  // 도입부. 소제목이 없으므로 H2로 자를 수 없다 — 빈 줄로 갈린 앞 네 덩이를 도입으로 본다
  // (인사말 + 사건 제시 1~2문단 + 도입 문단).
  const intro = body.split(/\n\s*\n/).slice(0, 4).join("\n\n");
  const firstLines = firstContentLines(intro, 5);
  const firstFiveText = firstLines.join(" ");
  const firstKeyword = input.keyword?.split(" ")[0] ?? "";
  checks.push({
    label: "첫 5줄 후킹",
    status: firstLines.length >= 3 && (firstKeyword ? firstFiveText.includes(firstKeyword) : true) ? "good" : "warn",
    message: firstLines.length >= 3 ? "첫 5줄에 검색 의도 확인" : "도입부가 짧음",
  });

  const hasSource = SOURCE_RE.test(body);
  const financial = FINANCE_RE.test(`${title} ${body}`);
  checks.push({
    label: "근거/안전",
    status: !financial || hasSource ? "good" : "warn",
    message: hasSource ? "근거 표현 있음" : "금리·수치에는 공식 출처 표현 권장",
  });

  const overclaim = OVERCLAIM_RE.test(`${title} ${body}`);
  checks.push({
    label: "과장 표현",
    status: overclaim ? "bad" : "good",
    message: overclaim ? "과장/단정 표현 점검 필요" : "과장 위험 낮음",
  });

  // AI 티 패턴 — DRAFT_SYSTEM_PROMPT가 금지하는 시그니처를 채점기도 검사한다
  // (프롬프트-채점기 정합. 프롬프트만으로는 새는 것이 실측 초안에서 확인됨).
  const colloquialCount = countMatches(body, /더라고요/) + countMatches(body, /거든요/);
  const ordinalListing = /\*\*첫째|첫째[,.][\s\S]*둘째[,.]/.test(body);
  const connectiveComma = countMatches(body, /(?:이고|하고|하며|지만|어서|아서|해서|거나),\s/);
  const aiTellSignals: string[] = [];
  if (colloquialCount >= 4) aiTellSignals.push(`구어 어미 ${colloquialCount}회(상한 3)`);
  if (ordinalListing) aiTellSignals.push("첫째/둘째 나열");
  if (connectiveComma >= 3) aiTellSignals.push(`연결어미+쉼표 ${connectiveComma}회`);
  checks.push({
    label: "AI 티 패턴",
    status: aiTellSignals.length === 0 ? "good" : aiTellSignals.length === 1 ? "warn" : "bad",
    message: aiTellSignals.length ? aiTellSignals.join(" · ") : "반복 패턴 없음",
  });

  const badCount = checks.filter((c) => c.status === "bad").length;
  const warnCount = checks.filter((c) => c.status === "warn").length;
  const readabilityScore = clamp(100 - badCount * 22 - warnCount * 8);
  const safetyScore = clamp(100 - (overclaim ? 45 : 0) - (financial && !hasSource ? 12 : 0));
  const hookScore = clamp(titleResult.score + (intro.length >= 120 ? 8 : 0));
  const overallScore = clamp(titleResult.score * 0.3 + hookScore * 0.25 + safetyScore * 0.25 + readabilityScore * 0.2);
  const recommendations = unique(checks.map(recommendationFor).filter((item): item is string => Boolean(item))).slice(0, 5);

  return {
    overallScore,
    titleScore: titleResult.score,
    hookScore,
    safetyScore,
    readabilityScore,
    titleCandidates: buildTitleCandidates(input),
    checks,
    recommendations,
  };
}
