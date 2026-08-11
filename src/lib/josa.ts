// 한국어 조사 선택 — 앞말의 받침 유무로 을/를·이/가·와/과·은/는·으로/로를 고른다.
//
// 왜 필요한가: 폴백 문구와 전개 단계 지시문이 `${값}를`처럼 **조사를 고정 문자로** 붙이고
// 있었다. 값이 상수라면 사람이 맞춰 쓸 수 있지만, 여기 들어오는 값은 서술 각도 프로필의
// `sourceAxes`(22개 프로필 × 축)와 주제 문자열이라 받침이 섞인다. 실측해 보니 31곳이
// 어긋났고 `당시 조건를`, `사전 기대과`, `신청 경로이`가 실제로 초안에 들어갔다.
//
// 소제목을 쓰지 않게 된 뒤에도 필요하다(docs/benchmark-finance-blog.md §3-1). 어긋난 조사가
// 발행문에 직접 올라가는 자리는 사라졌지만, `section-structure.ts`의 `STAGE_FOCUS`와
// `content-studio.ts`의 폴백 제목·도입은 여전히 값을 보간한다 — 전자는 프롬프트 어휘로
// 초안 문장에 옮겨지고, 후자는 `drafts.title`이 되어 그대로 발행된다.
//
// 조용히 실패하지 않는다는 점이 중요하다: 컴파일도 테스트도 통과하고 문장만 어색해진다.
// 사람이 지키는 규칙으로 두면 프로필을 추가할 때마다 다시 깨지므로 함수로 고정한다.
//
// 범위: 한글 음절만 판정한다. 숫자·영문·기호로 끝나는 말은 읽는 소리가 문맥에 따라
// 달라져(ETF는 "이티에프", 3은 "삼") 일반 규칙으로 결정할 수 없다. 그래서 **받침 있는
// 쪽**으로 보수적으로 붙인다 — 금융 어휘에서 실제로 걸리는 건 `ETF`(에프, 받침 있음),
// `IRP`(피, 없음), `%p`, 숫자 정도인데, 이 자리에 들어오는 값은 근거 축·주제어라 한글
// 명사구가 압도적이다. 예외가 문제가 되면 그때 사전을 만드는 게 맞다(지금 만들면
// 검증할 수 없는 표를 유지하게 된다).

/**
 * 마지막 글자에 받침이 있는지. 한글 음절이 아니면 null.
 *
 * 한글 음절 U+AC00~U+D7A3은 `((초성 × 21) + 중성) × 28 + 종성`으로 배열돼 있어
 * 28로 나눈 나머지가 종성 인덱스다. 0이면 받침이 없다.
 */
export function hasFinalConsonant(word: string): boolean | null {
  const trimmed = word.trim();
  if (!trimmed) return null;
  const code = trimmed.charCodeAt(trimmed.length - 1);
  if (code < 0xac00 || code > 0xd7a3) return null;
  return (code - 0xac00) % 28 !== 0;
}

// 받침 유무로 갈리는 조사 쌍. 키는 "받침 없을 때" 형태로 적는다(호출부에서 읽기 쉽다).
const PAIRS: Readonly<Record<string, readonly [withFinal: string, withoutFinal: string]>> = {
  를: ["을", "를"],
  을: ["을", "를"],
  가: ["이", "가"],
  이: ["이", "가"],
  와: ["과", "와"],
  과: ["과", "와"],
  는: ["은", "는"],
  은: ["은", "는"],
  로: ["으로", "로"],
  으로: ["으로", "로"],
};

/**
 * 앞말에 맞는 조사를 고른다. 값 없이 조사만 반환하므로 문장 조립부에서 쓴다.
 *
 * 한글이 아닌 문자로 끝나면 받침 있는 쪽을 쓴다(위 주석의 범위 설명 참고).
 * `로`만 예외 — 받침이 `ㄹ`이면 "으로"가 아니라 "로"다(`서울로`, `파일로`).
 */
export function josa(word: string, particle: keyof typeof PAIRS | string): string {
  const pair = PAIRS[particle];
  if (!pair) throw new Error(`지원하지 않는 조사입니다: ${particle}`);
  const final = hasFinalConsonant(word);
  if ((particle === "로" || particle === "으로") && final === true) {
    // ㄹ 받침은 "으로"를 취하지 않는다. 종성 인덱스 8이 ㄹ이다.
    const code = word.trim().charCodeAt(word.trim().length - 1);
    if ((code - 0xac00) % 28 === 8) return "로";
  }
  return final === false ? pair[1] : pair[0];
}

/** 앞말 + 조사를 붙여 반환한다. 대부분의 호출부가 이 형태를 쓴다. */
export function withJosa(word: string, particle: keyof typeof PAIRS | string): string {
  return `${word}${josa(word, particle)}`;
}
