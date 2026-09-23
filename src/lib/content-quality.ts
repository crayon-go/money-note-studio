import { FABRICATED_EXPERIENCE_RE, IMAGE_POINTING_RE } from "./narrative-archetypes";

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
// 초안의 방향은 프롬프트(`anthropic.ts`의 `DRAFT_SYSTEM_PROMPT`)와 사람의 검수로 잡는다.
// 1인칭 금지·이미지 지칭 금지·단정 표현 금지처럼 **콘텐츠 방침**에 해당하는 것들은 프롬프트에
// 남아 있고, `content-prohibitions.ts`가 완성 원고에서도 검사한다. 채점이 아니라 금지다.
//
// `drafts.quality_report` 컬럼은 스키마 계약(`migrations.ts`의 컬럼 목록)에 묶여 있어 지우지
// 않았다. 이제 아무도 쓰지 않고 새 초안에는 NULL이 들어간다.

export interface TitleCandidate {
  title: string;
  // 기존 저장 데이터의 형식을 유지한다. 새 후보 목록에서는 채점·정렬에 쓰지 않는다.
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

export function buildTitleCandidates(input: {
  title: string;
  keyword: string | null;
  topicTitle?: string | null;
  bodyMd: string;
  alternatives?: readonly TitleCandidate[];
}): TitleCandidate[] {
  // 대안은 호출부가 실제 본문·근거로 검증해 채택한 후보만 전달한다. 여기서 재검증하거나
  // 주제명·키워드로 새 문구를 만들지 않는다. 대안이 없으면 현재 제목만 남긴다.
  const candidates: TitleCandidate[] = [];
  const seen = new Set<string>();
  for (const candidate of [
    { title: input.title, score: 0, reason: "현재 제목" },
    ...(input.alternatives ?? []).map((alternative) => ({ ...alternative, reason: "본문 기반 후보" })),
  ]) {
    const title = candidate.title.trim();
    if (!title || seen.has(title) || OVERCLAIM_RE.test(title)
      || FABRICATED_EXPERIENCE_RE.test(title) || IMAGE_POINTING_RE.test(title)) continue;
    seen.add(title);
    candidates.push({ title, score: candidate.score, reason: candidate.reason });
  }
  return candidates;
}
