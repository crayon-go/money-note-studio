import type { EvidencePassage, EvidenceSource } from "./evidence-contract";

const GENERAL = new Set("금융 경제 투자 주식 부동산 세금 대출 예금 적금 금리 환율 상품 정보 안내 공식 원문 자료 확인 질문 기존 주제 키워드 독자 현재 최신 올해 내년 대한 관련 무엇 무엇인 무엇인가 어떻게 가능한 여부 기준 범위 경우 위해 통해 한국은행 금융위원회 국세청 금융감독원".split(" "));
export function evidenceTerms(value: string): string[] {
  return [...new Set(value.normalize("NFKC").toLowerCase().match(/[가-힣a-z\d]+/g) ?? [])]
    .map((t) => t.length > 2 ? t.replace(/(?:에서는|으로는|에서|으로|에는|하는|되는|한다|된다|인가|은|는|이|가|을|를|의|와|과|에)$/, "") : t)
    .filter((t) => t.length >= 2 && !GENERAL.has(t) && !/^\d+(?:년|월|일)?$/.test(t));
}

// 명확한 첨부 안내 절만 검사에서 뺀다. 안내가 없으면 공백·구두점까지 원래 값을 돌려준다.
export function withoutAttachmentGuidance(text: string): string {
  let removed = false;
  const content = text.split(/(?<=[.!?;])\s+|,\s+|(?<=이며|이고|하며|하고)\s+/).filter((clause) => {
    const guidance = /(?:(?:첨부|붙임)\s*(?:파일|문서|자료|PDF|HWP)?|PDF|HWP)(?:을|를|에서|에)?\s*(?:(?:확인|참고|참조)(?:할\s*수\s*있습니다|하시기\s*바랍니다|하세요|하십시오|해\s*주세요|해\s*주시기\s*바랍니다|\s*바랍니다)|(?:수록|기재|안내)되어\s*있습니다)[.!?]?$/i.test(clause.trim());
    removed ||= guidance;
    return !guidance;
  }).join(" ");
  return removed ? content : text;
}

// 조사·접미부만 허용한다. 단어 중간의 '일부'(사망일부터)는 일치가 아니다.
function hasTerm(text: string, term: string): boolean {
  const words = text.normalize("NFKC").toLowerCase().match(/[가-힣a-z\d]+/g) ?? [];
  if (term === "일부" || term === "전부") return words.some((word) => new RegExp(`^${term}(?:는|가|를|의|와|에|만)?$`).test(word));
  return words.some((word) => word.startsWith(term) || (term.length >= 2 &&
    new RegExp(`${term}(?:은|는|이|가|을|를|의|와|과|에|에서|으로|에게)?$`).test(word)));
}

const SHARED_SUBJECT = new Set("세액공제 공제 소득 금액 한도 비율 요건 조건 이체 이전 인출 안내".split(" "));
const HEADING_LABEL = new Set("대상 대상자 혜택 내용 방법 절차 구비 서류 신청 적용 계산 예외 유의사항".split(" "));

// 표현별 근거는 눈으로 대조 가능한 관계만 인정한다. URL·질문별 통과 예외가 아니다.
function factTerm(text: string, term: string): boolean {
  if (hasTerm(text, term)) return true;
  if (term === "소정이자") return /소정(?:의)?\s*이자/.test(text);
  if (term === "초과금액" || term === "초과액") return /초과(?:하는|한)?\s*금액/.test(text);
  if (term === "비율" || term === "공제율" || term === "공제비율") return /\d+(?:\.\d+)?\s*%/.test(text);
  const cap = /\d[\d,.]*\s*(?:천|만|억)?\s*원\s*까지/.test(text);
  if (term === "한도") return cap;
  if (term === "보호한도") return /보호/.test(text) && (hasTerm(text, "한도") || cap);
  return false;
}

// 수집과 인용에 같은 대상·사실 검사를 적용한다. 제목은 범위만 좁히고 답을 대신하지 않는다.
export function matchesEvidenceRequirement(text: string, requirement: string, context: {
  subjects: string[]; scopeTerms: string[]; source: Pick<EvidenceSource, "url" | "title">; documentRequirement: boolean;
  passage?: EvidencePassage; facet?: boolean;
}): boolean {
  // 첨부를 읽으라는 절만 제외한다. 같은 문단·문장의 실질 조건이나 첨부 제출 의무는 남긴다.
  const content = withoutAttachmentGuidance(text);
  if (!content.trim()) return false;
  if (/^(?:본|이)\s*(?:안내|자료|문서).{0,80}(?:기준|따른 안내)/.test(content)) return false;
  const required = evidenceTerms(requirement);
  if (!required.length) return false;
  const strongSubjects = context.subjects.filter((t) => !SHARED_SUBJECT.has(t));
  const path = context.passage?.headings ?? [];
  const localSubject = path.findLast((heading) => {
    const tokens = evidenceTerms(heading);
    return tokens.some((t) => context.subjects.includes(t) || required.includes(t)) &&
      tokens.some((t) => !SHARED_SUBJECT.has(t) && !HEADING_LABEL.has(t));
  });
  const headings = localSubject ?? path.join(" ");
  const passageContent = [content, ...(context.passage?.requiredContext ?? [])].join(" ");
  // 지역 제목이 있는 문서에서는 다른 절을 문서 제목으로 덮지 않는다.
  const headingFitsTitle = context.passage?.headings.every((heading) => evidenceTerms(heading).every((t) => hasTerm(context.source.title, t)));
  const scope = `${headings} ${context.facet || !headings || headingFitsTitle ? context.source.title : ""} ${passageContent}`;
  const requirementSubject = required.filter((term) => !SHARED_SUBJECT.has(term) && !HEADING_LABEL.has(term));
  if ((!strongSubjects.length || !strongSubjects.some((t) => hasTerm(scope, t))) &&
      (!requirementSubject.length || !requirementSubject.some((t) => hasTerm(`${headings} ${context.source.title}`, t)))) return false;
  if (context.passage?.kind === "table" && (
    (required.some((t) => /비율|공제율/.test(t)) && !/\d+(?:\.\d+)?\s*%/.test(content)) ||
    (required.some((t) => /한도/.test(t)) && !/\d[\d,.]*\s*(?:천|만|억)?\s*원/.test(content)))) return false;
  const companyTotal = /동일한\s*금융회사/.test(content) && /종류별\s*또는\s*지점별/.test(content) &&
    /아니라/.test(content) && /예금자\s*1인/.test(content) && /총금액/.test(content);
  // 파서가 같은 실제 절의 공동 조건으로 묶은 문맥만 함께 본다. 다른 절·동명 제목의 조건은 합치지 않는다.
  const bodyMatch = (term: string) => factTerm(passageContent, term) ||
    (companyTotal && (term === "합산" || term === "계좌"));
  if (required.length === 1 && required[0].length === 2) {
    const term = required[0];
    const locallyNamed = hasTerm(`${headings} ${context.source.title}`, term);
    const factualClause = passageContent.split(/(?<=[.!?])\s+|[,;]\s*|(?<=이며|이고|하며|하고|지만)\s+/).some((clause) => hasTerm(clause, term) &&
      /\d|%|퍼센트|증가|감소|상승|하락|개선|악화|확대|축소|유지|변동|기록|전망|비교|구분|위치|수준|속도|비율|규모|고용률|물가상승률/.test(clause));
    if (!locallyNamed && !factualClause) return false;
  }
  if (context.documentRequirement) {
    // 자료 식별 요구는 그 자료의 실질 본문으로 충족한다. 다른 answerScope의 합집합은 요구하지 않는다.
    return /\d|한다|합니다|된다|됩니다|해야|가능|경우|이하|초과|통보|아니함/.test(content) &&
      required.every((t) => bodyMatch(t) || hasTerm(`${context.source.title} ${headings}`, t));
  }
  return required.every((t) => bodyMatch(t) ||
    (strongSubjects.includes(t) && hasTerm(headings || context.source.title, t)));
}
