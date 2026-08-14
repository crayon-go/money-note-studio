import { inferTopicIntent } from "./topic-strategy";

// ── 이 파일에서 사라진 것 (2026-08-14) ─────────────────────────────────────────
//
// `analyzeDraftQuality()`와 그 아래의 채점 체계 전부를 지웠다. `overallScore`·`titleScore`·
// `hookScore`·`safetyScore`·`readabilityScore`, 13개 `checks`, `recommendations`, 문단 밀도
// 하한(`PARAGRAPH_CHARS_FLOOR`), 분량 밴드(2,400~3,200), 소제목·인용 개수 상한이 여기 있었다.
//
// 지운 이유는 두 가지다.
//
// 1. **수치의 출처가 복제 원본(생활건강 블로그)이었다.** 문단당 하한, 소제목 개수, 인용 개수,
//    분량 밴드는 전부 그쪽에서 온 형태를 금융 어휘로 갈아 끼운 것이고, 실측 근거라고 적어 둔
//    것마저 단위가 어긋난 측정이었다(docs/benchmark-finance-blog.md §3-2의 2026-08-14 주석).
//    콘텐츠 전략 리셋의 대상이었는데 채점기에만 남아 있었다.
// 2. **점수가 초안을 밀었다.** 채점기가 요구하는 모양이 곧 프롬프트가 요구하는 모양이 되면서,
//    글이 좋아지는 방향이 아니라 **항목을 통과하는 방향**으로 수렴했다. 문단 수를 맞추려고
//    문단을 쪼개고, 근거 표현 점수를 얻으려고 기관명을 끼워 넣는 식이다.
//
// 초안의 방향은 프롬프트(`anthropic.ts`의 `DRAFT_SYSTEM_PROMPT`)와 사람의 검수로만 잡는다.
// 1인칭 금지·이미지 지칭 금지·단정 표현 금지처럼 **콘텐츠 방침**에 해당하는 것들은 프롬프트에
// 남아 있고, 그건 채점이 아니라 금지다.
//
// `drafts.quality_report` 컬럼은 스키마 계약(`migrations.ts`의 컬럼 목록)에 묶여 있어 지우지
// 않았다. 이제 아무도 쓰지 않고 새 초안에는 NULL이 들어간다.

export interface TitleCandidate {
  title: string;
  score: number;
  reason: string;
}

// 유사투자자문·원금보장 소지가 있는 단정 표현.
//
// **채점용이 아니라 금지용이다.** 초안 채점은 없어졌지만 이 정규식은 남는다 —
// `content-studio.ts`가 제목·인트로 후보를 심사할 때 이 표현이 든 후보를 걸러내고,
// `DRAFT_SYSTEM_PROMPT`가 같은 표현을 금지 목록으로 제시한다. 콘텐츠 방침(정보·해설형,
// 유사투자자문 소지 회피)에서 온 규칙이라 분량·문단 규칙과 성격이 다르다.
export const OVERCLAIM_RE = /(원금\s*보장|확실한\s*수익|무조건\s*(오른|수익|이득)|급등\s*확정|손실\s*없[는이]|반드시\s*수익|100%\s*(수익|성공|당첨)|무조건\s*(대출|승인|통과))/;

// 제목 후보를 서로 비교해 정렬하기 위한 가점 어휘. 초안을 채점하지 않으므로 이 점수는
// **후보 목록의 순서만** 정한다 — 낮은 점수가 무언가를 막지 않는다.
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

// 제목 길이 선호 구간. **`content-studio.ts`의 `TITLE_PREFERRED_MIN/MAX`와 같은 값이어야
// 한다** — 스튜디오가 25~32자로 고른 제목이 여기서 뒤로 밀리면 두 곳이 서로 다른 제목을
// 앞세운다. 상수를 import하지 않는 이유는 `content-studio.ts`가 이 파일의 `OVERCLAIM_RE`를
// import하고 있어 순환 import가 되기 때문이다. 대신 `scripts/test.ts`가 일치를 단정한다.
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
  // 후보 문구는 "확인·비교·정리" 방향으로만 만든다 — 특정 상품 권유나 수익 단정이 섞이면
  // `OVERCLAIM_RE`에 걸려 뒤로 밀리고, 프롬프트가 금지한 어휘를 후보로 올리게 된다.
  //
  // 문구 축은 벤치마크 240편 제목 실측을 따른다(docs/benchmark-finance-blog.md §4-5):
  // 물음표 32.1% · 숫자 25.8% · `이유/속사정` 18.3% · 후속 `A/S` 8.3%.
  // **`총정리`·`알아보기`·`추천`은 240편에서 0.0%다** — 이전 버전이 무조건 끼워 넣던
  // `${base} 총정리, 처음이면 여기부터`를 지웠다. 그 문구는 스튜디오 프롬프트가 명시적으로
  // 금지한 어휘라, 두 곳이 어긋나 있었다.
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
