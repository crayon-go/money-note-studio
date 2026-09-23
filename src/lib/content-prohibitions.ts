import { OVERCLAIM_RE } from "./content-quality";
import { FABRICATED_EXPERIENCE_RE, IMAGE_POINTING_RE } from "./narrative-archetypes";

// 채점이나 사실검증이 아니다. 기존 탐지식을 유지하고, 바로 이어지는 명확한 부정·안내만 구분한다.
export function contentProhibitionIssues(title: string | null, bodyMd: string | null): string[] {
  const issues: string[] = [];
  const rules = [
    { key: "claim", re: OVERCLAIM_RE, reason: "원금·수익·승인을 확정하는 표현을 수정해주세요." },
    { key: "experience", re: FABRICATED_EXPERIENCE_RE, reason: "작성자의 경험처럼 읽히는 표현을 확인하고 정보·해설형으로 수정해주세요." },
    { key: "image", re: IMAGE_POINTING_RE, reason: "표·이미지를 가리키지 않고 확인할 내용을 직접 설명해주세요." },
  ];

  for (const [field, source] of [["제목", title], ["본문", bodyMd]] as const) {
    // 강조·링크·줄바꿈 때문에 같은 문구가 검사에서 빠지지 않게 한다. 원문은 수정하지 않는다.
    const text = (source ?? "").normalize("NFKC")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[*_`\u200b-\u200d\ufeff]/g, "")
      .replace(/\s+/g, " ");

    for (const rule of rules) {
      for (const match of text.matchAll(new RegExp(rule.re.source, "g"))) {
        const start = match.index;
        const end = start + match[0].length;
        const phrase = match[0].trim();
        const before = text.slice(0, start);
        const after = text.slice(end);

        if (rule.key === "claim") {
          // 같은 문단 어딘가의 '주의'가 다른 수익 보장을 면제하지 않도록 접속어를 넘지 않는다.
          const negated = /^(?:["'”’」])?(?:이|가|은|는|을|를)?\s*(?:(?:되지|하지|(?:보장|약속)하지)\s*않(?:는다|습니다|아요)|(?:받을|할|(?:보장|약속)할)\s*수\s*없(?:다|습니다|어요)|(?:되는\s*것[이은]\s*)?(?:아니다|아닙니다)|없(?:다|습니다))(?=[.!?]|$)/.test(after);
          const warning = /^["'”’」](?:이라는|라는|이란|란)\s*(?:광고\s*)?(?:문구|말|표현|주장|약속)(?:을|를|은|는|에|에는)?\s*(?:(?:믿어서는|믿으면)\s*안\s*(?:된다|됩니다)|(?:경계|주의)(?:해야\s*(?:한다|합니다)|하세요|하십시오))(?=[.!?]|$)/.test(after);
          if (negated || warning) continue;
        }
        if (rule.key === "experience") {
          // '차이가 나는 이유'는 1인칭이 아니고, 독자에게 계산 방법을 안내하는 것도 체험담이 아니다.
          if (phrase === "나는" && /(?:[가-힣]+[이가]|차이|오차|수익|손실|이익)\s*$/.test(before)) continue;
          if (/^직접\s*(?:계산|조회|비교|신청|가입)$/.test(phrase) &&
              /^(?:(?:할\s*수\s*있(?:다|습니다|어요)|하세요|하십시오|해보세요|해야\s*(?:한다|합니다))(?=[.!?]|$)|하는\s*(?:방법|절차)|(?:한|하는|할)\s*(?:사람|고객|신청자|가입자|근로자|투자자)(?=[은는이가만도\s]))/.test(after)) continue;
        }
        if (rule.key === "image" && phrase.startsWith("표를 보") && /(?:발|목|지)$/.test(before)) continue;

        const excerpt = text.slice(Math.max(0, start - 16), Math.min(text.length, end + 32)).trim();
        const issue = `${field}: "${excerpt}" - ${rule.reason}`;
        if (!issues.includes(issue)) issues.push(issue);
      }
    }
  }
  return issues;
}
