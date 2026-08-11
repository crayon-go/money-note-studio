import { GREETING_FIRST_LINE, GREETING_LAST_LINE, GREETING_MIDDLE_LINE } from "./brand";
import { inferTopicIntent } from "./topic-strategy";
import { getExperienceProfile, inspectExperienceComposition } from "./experience-archetypes";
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

function titleLengthScore(title: string): number {
  const len = title.replace(/\s/g, "").length;
  if (len >= 18 && len <= 32) return 28;
  if (len >= 14 && len <= 38) return 20;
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
  const methodTitle = /(법|방법|요령|절차)$/.test(base)
    ? `${base}, 놓치기 쉬운 체크포인트`
    : `${base} 신청방법, 서류부터 순서까지`;
  // 템플릿에 특정 상품 권유나 수익 단정이 섞이면 OVERCLAIM_RE에 걸려 점수가 깎인다.
  // 후보 문구는 "확인·비교·정리" 방향으로만 만든다.
  const candidates = unique([
    cleanTitle(input.title),
    intent === "benefit" ? `${base} 조건과 금리, 신청 전 확인할 점` : "",
    intent === "cause" ? `${base}, 왜 이렇게 움직였을까` : "",
    intent === "how_to" ? methodTitle : "",
    intent === "eligibility" ? `${base} 자격 조건, 나는 해당될까` : "",
    intent === "risk" ? `${base}에서 놓치기 쉬운 주의점 정리` : "",
    intent === "outlook" ? `${base} 전망, 지금 확인할 지표는` : "",
    intent === "comparison" ? `${base} 비교, 내 조건에서는 어느 쪽일까` : "",
    `${base} 총정리, 처음이면 여기부터`,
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
    case "소제목 구조":
      return "소제목을 4~7개로 조정해 모바일에서 훑어보기 쉽게 만드세요.";
    case "H2 청사진":
      return "확정된 H2 제목·순서와 섹션별 인용구 수를 구조 계획에 맞추세요.";
    case "시각적 호흡":
      return "본문 중간의 :::quote 인용구를 계약 수량(기본 3~5개)에 맞추세요.";
    case "경험 구성":
      return "선택된 경험 유형에 맞게 도입 계기, 본문 경험 장면 2개, 마무리 판단을 연결하세요.";
    case "체크리스트 계약":
      return "마지막 H2 바로 앞 섹션에 3개 이상의 목록형 체크리스트를 넣으세요.";
    case "마무리 계약":
      return "마지막 H2 제목에 '마무리'를 넣고 경험에서 얻은 판단으로 끝내세요.";
    case "마크다운 블록":
      return ":::quote/tip/warn/info 블록의 열기와 닫기를 맞추고 중첩하지 마세요.";
    case "본문 분량":
      return "본문은 공백 제외 1,200~2,200자 안에서 핵심만 유지하세요.";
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
  blueprint?: Pick<TopicBlueprintShadow, "experienceArchetype" | "structureArchetype"> | null;
}): DraftQualityReport {
  const body = input.bodyMd ?? "";
  const bodyNoSpace = body.replace(/\s+/g, "");
  const title = cleanTitle(input.title);
  const titleResult = scoreTitle(title, input.keyword);
  const checks: QualityCheck[] = [];
  const markdownContract = inspectMarkdownContract(body);

  const h2Count = markdownContract.h2.length;
  const expectedH2 = input.blueprint?.structureArchetype.h2Count;
  const h2Difference = expectedH2 == null ? null : Math.abs(h2Count - expectedH2);
  checks.push({
    label: "소제목 구조",
    status: h2Difference == null
      ? h2Count >= 4 && h2Count <= 7 ? "good" : h2Count === 3 || h2Count === 8 ? "warn" : "bad"
      : h2Difference === 0 ? "good" : "bad",
    message: expectedH2 == null ? `소제목 ${h2Count}개` : `소제목 ${h2Count}개 / 계약 ${expectedH2}개`,
  });

  const sectionPlan = input.blueprint?.structureArchetype.sectionPlan;
  if (sectionPlan) {
    const actualHeadings = markdownContract.h2.map((heading) => heading.title);
    const expectedHeadings = sectionPlan.sections.map((section) => section.heading);
    const headingsMatch = actualHeadings.length === expectedHeadings.length &&
      actualHeadings.every((heading, index) => heading === expectedHeadings[index]);
    const sectionQuotesMatch = headingsMatch && markdownContract.h2.every((heading, index) => {
      const section = body.slice(heading.index, markdownContract.h2[index + 1]?.index ?? body.length);
      return countMatches(section, /^:::quote$/m) === sectionPlan.sections[index].quoteCount;
    });
    checks.push({
      label: "H2 청사진",
      status: headingsMatch && sectionQuotesMatch ? "good" : "bad",
      message: !headingsMatch
        ? "확정된 H2 제목 또는 순서와 다름"
        : sectionQuotesMatch ? `H2 ${expectedHeadings.length}개와 섹션별 인용구 배치 일치` : "섹션별 인용구 수와 다름",
    });
  }

  const quoteCount = markdownContract.quoteCount;
  const expectedQuotes = input.blueprint?.structureArchetype.quoteCount;
  const quoteDifference = expectedQuotes == null ? null : Math.abs(quoteCount - expectedQuotes);
  checks.push({
    label: "시각적 호흡",
    status: quoteDifference == null
      ? quoteCount >= 3 && quoteCount <= 5 ? "good" : quoteCount === 2 || quoteCount === 6 ? "warn" : "bad"
      : quoteDifference === 0 ? "good" : "bad",
    message: expectedQuotes == null ? `인용구 ${quoteCount}개` : `인용구 ${quoteCount}개 / 계약 ${expectedQuotes}개`,
  });
  checks.push({
    label: "마크다운 블록",
    status: markdownContract.validFences ? "good" : "bad",
    message: markdownContract.validFences ? "강조 블록 열기·닫기 정상" : "중첩되거나 닫히지 않은 강조 블록이 있음",
  });

  const experienceProfile = input.blueprint ? getExperienceProfile(input.blueprint.experienceArchetype) : null;
  if (experienceProfile) {
    const experience = inspectExperienceComposition(body, experienceProfile);
    checks.push({ label: "경험 구성", status: experience.status, message: experience.message });
  } else {
    const broadExperience = /(나는|내가|저는|제가|직접|해봤|겪었|느꼈|기록했|비교했|계산했|가입했|신청했|조회했)/.test(body);
    checks.push({
      label: "경험 구성",
      status: broadExperience ? "warn" : "bad",
      message: broadExperience ? "경험 표지는 있으나 선택된 경험 Profile이 없어 넓게 확인했습니다." : "직접 경험 표지가 없습니다.",
    });
  }

  if (input.blueprint) {
    const headings = markdownContract.h2;
    const preClosing = headings.length >= 2
      ? body.slice(headings.at(-2)!.index, headings.at(-1)!.index)
      : "";
    const checklistCount = countTrailingChecklistItems(preClosing);
    checks.push({
      label: "체크리스트 계약",
      status: checklistCount >= 3 && checklistCount <= 5 ? "good" : "bad",
      message: `마무리 직전 목록 ${checklistCount}개`,
    });
    const closingTitle = headings.at(-1)?.title ?? "";
    checks.push({
      label: "마무리 계약",
      status: closingTitle === "마무리" ? "good" : "bad",
      message: closingTitle === "마무리" ? `마지막 H2 '${closingTitle}'` : "마지막 H2 제목이 정확히 '마무리'가 아님",
    });
  }

  const length = bodyNoSpace.length;
  checks.push({
    label: "본문 분량",
    status: length >= 1200 && length <= 2200 ? "good" : length >= 900 && length <= 2600 ? "warn" : "bad",
    message: `${length.toLocaleString()}자`,
  });

  const intro = body.split(/^##\s+/m)[0] ?? "";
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

function countTrailingChecklistItems(section: string): number {
  const lines = section.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines[0]?.startsWith("## ")) lines.shift();
  let count = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    if (!/^(?:[-*+]\s+|\d+\.\s+)/.test(lines[index])) break;
    count++;
  }
  return count;
}
