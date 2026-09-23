// 서버·편집 화면이 공유하는 순수 규칙/이력 형식. DB나 node 모듈을 가져오지 않는다.
export interface ContentRepairRecord {
  id: string;
  sourceHash: string;
  at: string;
  before: { title: string | null; body_md: string | null };
  after: { title: string | null; body_md: string | null };
  outcome: "repaired" | "held";
  reasons: string[];
  attempted: boolean;
  terminal: boolean;
}

export interface ContentRepairHistory {
  schemaVersion: 1;
  records: ContentRepairRecord[];
}

export function parseContentRepairHistory(raw: string | null | undefined): ContentRepairHistory | null {
  if (!raw) return null;
  const value = JSON.parse(raw) as { contentRepair?: ContentRepairHistory } | null;
  if (!value || !("contentRepair" in value)) return null;
  const history = value.contentRepair;
  const text = (v: unknown) => v === null || typeof v === "string";
  if (!history || history.schemaVersion !== 1 || !Array.isArray(history.records) ||
      !history.records.every((r) => r && typeof r.id === "string" && typeof r.sourceHash === "string" &&
        typeof r.at === "string" && r.before && r.after && text(r.before.title) && text(r.before.body_md) &&
        text(r.after.title) && text(r.after.body_md) && ["held", "repaired"].includes(r.outcome) &&
        Array.isArray(r.reasons) && r.reasons.every((reason) => typeof reason === "string") &&
        typeof r.attempted === "boolean" && typeof r.terminal === "boolean")) {
    throw new Error("자동 교정 원문 이력을 읽을 수 없어 변경하지 않았습니다.");
  }
  return history;
}

// 명사구 뒤에 독자에게 확인/비교를 권하는 문장이 바로 이어질 때만 바꾼다.
// '내가 든 예금은 수익이 났다' 같은 체험담에서 주어만 지워 사실처럼 만들지 않는다.
const READER_GUIDANCE = /^(?:의 (?:금리|조건|만기|가입 시점|보호 여부|보호 한도))?(?:을|를|부터) (?:먼저 )?(?:확인|비교|점검|구분)(?:해야 한다|할 필요가 있다|하자|하세요)(?:[.!?]|$)/;
const READER_PHRASES: Readonly<Record<string, string>> = {
  "내 계좌의 재원 구성": "계좌의 재원 구성",
  "내 계좌의 겉비중": "계좌의 겉비중",
  "내가 든 예금": "가입한 예금",
  "내가 물고 있는 금리": "현재 적용받는 금리",
  "내가 본 손해 전체": "해당 손해 전체",
};

export function repairReaderPerspective(body: string): string {
  // 링크·코드·인용문 안의 텍스트는 교정하지 않는다. 숫자/날짜/URL에는 규칙 자체가 없다.
  // 여러 문장에 걸친 인용/코드는 부분만 고치면 인용자의 말을 바꾸므로 통째로 보류한다.
  if (/```|~~~|["'“”‘’「」]/.test(body)) return body;
  const protectedRanges = [...body.matchAll(/\[[\s\S]*?\](?:\([^)]*\)|\[[^\]]*\])?|<[^>]*>|`[^`]*`|https?:\/\/\S+/g)]
    .map((match) => ({ start: match.index, end: match.index + match[0].length }));
  return body.replace(/[^\n.!?]+(?:[.!?]|$)/g, (sentence, offset: number) => {
    if (protectedRanges.some((range) => range.start < offset + sentence.length && range.end > offset)) return sentence;
    if (/[\[\]<>`"'“”‘’「」]/.test(sentence) || /https?:\/\//.test(sentence)) return sentence;
    return sentence.replace(/내 계좌의 재원 구성|내 계좌의 겉비중|내가 든 예금|내가 물고 있는 금리|내가 본 손해 전체/g,
      (phrase, offset: number) => {
        // 다른 단어의 일부와 조건/경험 절에 붙은 표현은 안내로 추정하지 않는다.
        const prefix = sentence.slice(0, offset);
        if (!/^(?:\s*(?:따라서 |그러므로 |먼저 |독자는 |투자자는 |가입자는 )?)$/.test(prefix)) return phrase;
        return READER_GUIDANCE.test(sentence.slice(offset + phrase.length)) ? READER_PHRASES[phrase] : phrase;
      });
  });
}
