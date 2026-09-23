// 마크다운 → HTML 변환기. 네이버 스마트에디터 ONE에 paste 용도.
//
// SE3 paste 동작 특성에 맞춰 다음 보정을 한다:
//   - SE3는 paste된 <p> 사이의 시각적 간격을 압축한다 → 단락 사이에 <p><br></p> 삽입.
//   - SE3는 <pre> 안 \n을 무시한다 → 코드블록은 <br>로 줄바꿈.
//   - SE3는 paste된 <h2>/<h3>를 항상 자체 헤더 컴포넌트로 변환하지 않는다 →
//     inline style로 폰트/마진/볼드를 직접 박아 시각적으로 구분.
//   - GFM task list (- [ ]) 는 SE3가 그대로 텍스트 출력 → ☐/☑ 문자로 사전 변환.

// 코드블록 — 비개발자 독자 친화 라이트 박스 (검은 배경 ❌, 테크 상위 글 톤).
const PRE_STYLE =
  "background:#f8fafc;color:#0f172a;padding:16px 18px;border-radius:8px;border:1px solid #e2e8f0;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;line-height:1.6;margin:16px 0;white-space:pre-wrap;";
const PRE_CODE_STYLE =
  "color:inherit;background:transparent;padding:0;font-size:inherit;white-space:pre-wrap;";
// 인라인 코드 — 핑크 톤 너무 튀어서 어두운 톤으로.
const INLINE_CODE_STYLE =
  "background:#eef2ff;color:#0f172a;padding:2px 6px;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:0.9em;";

// 인용 블록(`>` 한 줄 인용) — **새 골격에서는 프롬프트가 이 표기를 금지한다**(글머리 요약
// 인용은 "쓰지 않는 것" 목록에 있다). 그래도 렌더 경로를 남겨 두는 이유는, 초안에 `>`가
// 섞여 들어왔을 때 원문 텍스트가 사라지는 것보다 눌린 인용으로 나가는 편이 낫기 때문이다.
//
// 그래서 색을 아래 `PULLQUOTE_STYLE`과 같은 계열로 낮춘다. 이전 값은 남색 원색
// (`#6366f1`)이었고, 실수로 `>`가 하나 들어가면 본문 중간에 밝은 띠 박스가 튀었다.
const BLOCKQUOTE_STYLE =
  "border-left:3px solid #94a3b8;background:#f8fafc;padding:14px 18px;margin:18px 0;color:#334155;line-height:1.75;";

// 인용 — 발표문·법 조항 같은 **원문**을 옮길 때만 쓴다(docs/benchmark-finance-blog.md §4-3).
// 자기 문장을 가운데 크게 키우는 강조 장식이 아니므로 좌측 띠 + 좌측 정렬로 눌러둔다.
// 벤치마크 20편의 인용구 사용은 0건이고, 이전 초안은 한 편에 5개를 넣어 글이 튀었다.
const PULLQUOTE_STYLE =
  "border-left:3px solid #94a3b8;background:#f8fafc;padding:12px 16px;margin:20px 0;color:#334155;font-size:15px;line-height:1.8;";

// 헤더 — SE3가 paste 시 inline style을 보존하므로 직접 박는다.
// 새 골격은 소제목으로 구조를 만들지 않는다(§4-2). 3,000자를 넘고 소재가 둘로 갈릴 때만
// 최대 2개까지 허용하므로, 박스·색 띠 없이 굵은 한 줄로만 둔다 — 장식이 되면 남용된다.
const H1_STYLE =
  "font-size:24px;font-weight:800;line-height:1.35;margin:36px 0 14px;color:#0f172a;";
const H2_STYLE =
  "font-size:19px;font-weight:700;line-height:1.45;margin:34px 0 14px;color:#0f172a;";
const H3_STYLE =
  "font-size:17px;font-weight:700;line-height:1.45;margin:24px 0 10px;color:#1e293b;";

// 구분선 — 면책 문구 앞 1회까지만 허용한다(§4-3). 옅게 둬서 본문 흐름을 끊지 않게.
const HR_STYLE = "border:0;border-top:1px solid #e2e8f0;margin:28px 0;";

// 단락 — 줄간격/마진. SE3에서 <p> 사이 간격이 좁아 보이는 문제를 보정.
// **좌측 정렬**이다. 벤치마크 20편은 전부 좌측 정렬(`se-l-default`)이고 정렬 변경이 1건뿐이다.
// 가운데 정렬은 생활건강 블로그에서 가져온 것이었고, 문장 길이가 들쭉날쭉한 해설 글에서는
// 왼쪽 시작점이 흔들려 읽는 눈이 매 줄 다시 시작점을 찾아야 한다.
const P_STYLE = "margin:0 0 16px;line-height:1.9;color:#1f2937;";
// 단락 **사이**에만 들어가는 시각적 공백. SE3가 paste된 `<p>`의 마진을 압축하므로 이게
// 없으면 문단 경계가 사라진다. 문장 사이에는 넣지 않는다 — 그게 "문장마다 한 줄 띄우는"
// 모양을 만들었던 원인이다.
const SPACER_HTML = '<p style="margin:0;line-height:1.6;">&nbsp;</p>';

// 표 — 헤더 강조 + 줄무늬
const TABLE_STYLE =
  "border-collapse:collapse;width:100%;margin:18px 0;font-size:14px;line-height:1.5;";
const THEAD_STYLE = "background:#f1f5f9;";
const TH_STYLE =
  "border:1px solid #e2e8f0;padding:10px 12px;text-align:left;font-weight:600;color:#0f172a;";
const TD_STYLE = "border:1px solid #e2e8f0;padding:10px 12px;color:#1e293b;vertical-align:top;";
const TR_EVEN_STYLE = "background:#fafbfc;";

// ⚠️ **문장마다 줄을 바꾸지 않는다.** 이전 구현(`splitForNaver`)은 한 단락을 문장 종결부호에서
// 잘라 `<br>`로 이어 붙였다. 벤치마크 실측이 "문단당 문장 1.0개"였기 때문인데
// (docs/benchmark-finance-blog.md §3-2), 그 모양으로 실제 발행해 보니 **문장이 하나씩
// 떨어진 메모 목록**으로 읽혔다. 문장 사이의 인과가 시각적으로 끊기고, 문단 사이 spacer까지
// 겹쳐서 화면이 빈 줄로 가득 찼다.
//
// 그래서 한 단락은 **줄바꿈 없이 한 `<p>`로** 나간다. 모바일에서 자동 줄바꿈되고, 문단 사이
// 간격만 spacer가 만든다. 프롬프트도 §3에서 "한 문단 = 한 화제, 줄바꿈 없이 한 줄"을
// 요구하므로 양쪽이 같은 모양을 본다 — 한쪽만 고치면 프롬프트가 만든 문단을 렌더러가
// 다시 쪼개서 아무 효과가 없다(실제로 그랬다).

// ── 본문 이미지 슬롯 ────────────────────────────────────────────────────────
//
// 소제목 기반 분할기(`extractBodyHeadings`·`splitBodyByHeadings`)를 여기서 지웠다.
// 소비처가 전부 아래의 분량 기반 슬롯으로 옮겨갔고(발행기·이미지 생성·검수 게이트·
// preflight), 남겨 두면 "H2가 있으면 그쪽 경로도 살아 있다"고 읽히는 죽은 API가 된다.
// 이력이 필요하면 git log를 본다.
//
// 이미지 자리를 **소제목이 아니라 분량**으로 잡는다. 이전에는 H2마다 한 장이었는데,
// 새 골격에는 소제목이 없다(docs/benchmark-finance-blog.md §3-1: 벤치마크 20편의 소제목 0건).
// 벤치마크 실측은 문단 5~10개마다 1장, 편당 중앙값 5장, 본문 2,747자다(§3-6).
//
// **550자에서 400자로 내렸다(2026-09-09).** 550자일 때 발행 75편의 실측 평균은 3.3장이었다
// (대표 1 + 본문 2~3). 산술이 어긋난 이유가 둘이다: ①첫 조각(-1)은 대표 이미지 자리라
// 본문 이미지 없이 550자를 먹고 ②마지막 조각이 275자 미만이면 앞에 붙는다. 2,100~2,600자
// 글이면 본문 사진이 2장으로 떨어졌다. 400자면 같은 글에서 본문 3~4장, 합계 4~5장이 나와
// 벤치마크 중앙값과 맞는다. 청사진의 예상 장수(`plannedImageCount`)도 같은 상수를 쓴다.
const CHARS_PER_BODY_IMAGE = 400;
// 마지막 조각이 이보다 짧으면 앞 조각에 합친다 — 100자 뒤에 이미지가 또 붙는 걸 막는다.
const MIN_TAIL_CHARS = Math.floor(CHARS_PER_BODY_IMAGE / 2);

// 맺음 블록의 시작 표지. 벤치마크 20편 중 18편이 마지막 문단을 이 말로 시작한다(§3-5).
// 이미지·스티커 위치와 품질 검사가 이 표지를 함께 쓰므로 정규식은 여기 하나만 둔다.
export const CLOSING_COMMENT_RE = /^한\s?줄\s?코멘트\s*[.:·]/;

export interface BodySegment {
  sectionIndex: number; // -1 = 도입(대표 이미지 자리), 0.. = 본문 이미지 슬롯
  label: string; // 편집 화면·이미지 프롬프트 표시용. 예전 heading 자리를 대신한다
  md: string;
  isClosing: boolean; // 기존 맺음 또는 자동 출처 목록. 이미지 없이 본문에 보존한다.
}

// 마크다운을 "문단 단위"로 끊는다. 코드블록·::: 펜스·표·연속 목록은 쪼개지 않고 한 덩이로 둔다.
export function splitIntoParagraphUnits(md: string): string[] {
  const lines = md.split("\n");
  const units: string[] = [];
  let buf: string[] = [];

  const flush = () => {
    const text = buf.join("\n").trim();
    if (text) units.push(text);
    buf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 코드블록 / ::: 펜스 — 닫힐 때까지 한 덩이.
    const fenceOpen = line.match(/^(```|~~~|:::)/);
    if (fenceOpen) {
      flush();
      const marker = fenceOpen[1];
      buf.push(line);
      for (i++; i < lines.length; i++) {
        buf.push(lines[i]);
        if (lines[i].trim() === marker || (marker !== ":::" && lines[i].startsWith(marker))) break;
      }
      flush();
      continue;
    }

    if (!line.trim()) {
      flush();
      continue;
    }

    // 표·목록은 빈 줄이 나올 때까지 이어지므로 별도 처리가 필요 없다 — 그냥 같은 덩이에 쌓인다.
    buf.push(line);
  }
  flush();
  return units;
}

// 공백·마크업을 뺀 실질 글자수. 분량 판정과 이미지 슬롯 계산이 같은 셈을 쓰게 한다.
export function countBodyChars(md: string): number {
  return md
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^:::.*$/gm, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^(-{3,}|\*{3,}|_{3,})$/gm, "")
    .replace(/[*_`>|\[\]()]/g, "")
    .replace(/\s+/g, "").length;
}

function segmentLabel(md: string, isClosing: boolean): string {
  if (isClosing) return "한줄 코멘트";
  const first = md
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith(":::") && !l.startsWith("```") && !/^#{1,6}\s/.test(l));
  const text = (first ?? md.trim()).replace(/^#{1,6}\s+/, "").replace(/[*_`]/g, "");
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

// 본문을 이미지 슬롯 단위로 나눈다. 발행(붙여넣기 블록)과 이미지 생성이 **같은 함수**를 써야
// 슬롯 개수·순서가 어긋나지 않는다. 예전에는 양쪽이 각자 extractBodyHeadings를 불렀다.
export function splitBodyForImages(md: string): BodySegment[] {
  const units = splitIntoParagraphUnits(md ?? "");
  if (units.length === 0) return [];

  const commentStart = units.findIndex((u) =>
    CLOSING_COMMENT_RE.test(u.split("\n")[0].trim())
  );
  // 자동 출처 목록은 고정 결말이 없어도 이미지에서 제외한다. 문중의 출처 설명은 그대로 본문이다.
  let citationStart = units.length;
  while (citationStart > 0 && /^출처: \[.+ 원문\]\(https:\/\/\S+\) \(발표일: .+ \/ 시행일: .+ \/ 귀속·적용기간: .+ \/ 원문 조회: .+\)$/.test(units[citationStart - 1])) {
    citationStart--;
  }
  const closingStart = commentStart >= 0 ? commentStart : citationStart < units.length ? citationStart : -1;
  const bodyUnits = closingStart >= 0 ? units.slice(0, closingStart) : units;

  const segments: BodySegment[] = [];
  let cur: string[] = [];
  let curChars = 0;
  // 첫 조각은 도입(-1)이다. 대표 이미지는 첫 문단 뒤에 들어간다.
  let nextIndex = -1;

  const push = () => {
    const text = cur.join("\n\n").trim();
    if (!text) return;
    segments.push({
      sectionIndex: nextIndex,
      label: segmentLabel(text, false),
      md: text,
      isClosing: false,
    });
    nextIndex = nextIndex < 0 ? 0 : nextIndex + 1;
    cur = [];
    curChars = 0;
  };

  for (const unit of bodyUnits) {
    cur.push(unit);
    curChars += countBodyChars(unit);
    if (curChars >= CHARS_PER_BODY_IMAGE) push();
  }
  if (cur.length > 0) {
    if (segments.length > 0 && curChars < MIN_TAIL_CHARS) {
      const last = segments[segments.length - 1];
      last.md = `${last.md}\n\n${cur.join("\n\n")}`.trim();
      cur = [];
      curChars = 0;
    } else {
      push();
    }
  }

  if (closingStart >= 0) {
    const text = units.slice(closingStart).join("\n\n").trim();
    segments.push({
      sectionIndex: nextIndex < 0 ? 0 : nextIndex,
      label: commentStart >= 0 ? segmentLabel(text, true) : "출처",
      md: text,
      isClosing: true,
    });
  }

  // 도입만 있고 본문이 없으면(아주 짧은 초안) 대표 이미지 슬롯은 남겨야 한다.
  if (segments.length > 0 && segments[0].sectionIndex !== -1) segments[0].sectionIndex = -1;
  return segments;
}

// 이미지가 필요한 슬롯 목록. 대표(-1) + 맺음이 아닌 본문 조각.
export function imageSlotsForBody(md: string): { sectionIndex: number; label: string }[] {
  const segments = splitBodyForImages(md);
  if (segments.length === 0) return [{ sectionIndex: -1, label: "" }];
  return [
    { sectionIndex: -1, label: "" },
    ...segments
      .filter((s) => !s.isClosing && s.sectionIndex >= 0)
      .map((s) => ({ sectionIndex: s.sectionIndex, label: s.label })),
  ];
}

// 청사진이 계획 단계에서 쓰는 예상 이미지 장수. 본문이 아직 없으므로 목표 분량으로 계산한다.
// 실제 장수는 splitBodyForImages가 완성된 본문에서 다시 센다 — 이 값은 촬영 지시(장면 역할)를
// 몇 개 준비할지 정하는 용도다.
export function plannedImageCount(targetChars: number): { body: number; total: number } {
  // `targetChars`는 공백을 포함한 목표치고 슬롯 계산(`countBodyChars`)은 공백을 뺀다 —
  // 한국어 본문에서 공백은 약 15%다. 그리고 첫 조각(-1)은 대표 이미지 자리라 본문 이미지가
  // 없으므로 하나를 뺀다. 이 두 보정이 없으면 예상 장수가 실제보다 두 장쯤 많이 나온다.
  const bodyChars = Math.round(targetChars * 0.85);
  const body = Math.max(3, Math.floor(bodyChars / CHARS_PER_BODY_IMAGE) - 1);
  return { body, total: body + 1 };
}

// 깨진 문자(U+FFFD) 검출 — 발견하면 조용히 지우지 않고 위치를 돌려준다.
//
// 실제로 발행 직전 초안에 `가계 상환 부담으로 곧바� 튀는`이 들어 있었다. LLM은 이 문자를
// 만들지 않는다 — 응답 바이트가 어딘가에서 UTF-8로 온전히 디코딩되지 못했다는 뜻이다.
// 호출 경로가 Bedrock(AWS 이벤트 스트림 프레임 → `toUtf8()`)이라 프레임 경계가 유력하지만,
// **원인을 단정하지 않는다.** 프레임 하나에서 3바이트가 갈렸다면 대체 문자가 2개 이상
// 나와야 하는데 실측은 1개였고, 재현 조건을 못 잡은 상태다.
//
// 그래서 원인 수정이 아니라 **게이트**로 둔다. 조용히 통과시키면 안 되는 이유는 이 문자가
// 크래시를 내지 않고 그대로 네이버에 발행되기 때문이다 — 3,000자 중 한 글자라서 눈으로도
// 놓친다. 자동으로 지우는 것도 안 된다: 지운 자리에 어떤 글자가 있었는지 알 수 없으므로
// (`곧바로`인지 `곧바롭`인지) 뜻이 바뀐 문장을 그대로 발행하게 된다.
//
// 세는 대상은 U+FFFD 하나뿐이다. 정상 한국어 금융 글에는 나올 이유가 없고, 다른 제어문자를
// 함께 막으면 정상 초안이 걸릴 수 있다(예: 전각 공백은 실제로 쓰인다).
export function findReplacementChars(md: string): { index: number; context: string }[] {
  const found: { index: number; context: string }[] = [];
  for (let i = 0; i < md.length; i++) {
    if (md[i] !== "�") continue;
    // 앞뒤 12자를 함께 담는다. 로그만 보고 어느 문장인지 찾을 수 있어야 재시도 판단이 된다.
    found.push({ index: i, context: md.slice(Math.max(0, i - 12), i + 13) });
  }
  return found;
}

export function normalizeGeneratedMarkdown(md: string): string {
  return removeDuplicatePullQuotes(
    normalizeBoldMarkers(removeLeadingSummaryBlockquote(md))
  ).trim();
}

// 글 맨 앞에 붙은 요약 인용구(`>`)를 지운다.
//
// **기준점이 인사말에서 "첫 본문 줄"로 바뀌었다.** 예전에는 인사말 첫 줄을 찾아 그 앞을
// 검사했는데 인사말이 사라져 그 경로가 조용한 no-op이 됐다. 지금은 앞에서부터 `>`와 빈
// 줄만 건너뛰고, 하나라도 건너뛴 게 있으면 그 앞을 잘라낸다.
function removeLeadingSummaryBlockquote(md: string): string {
  const lines = md.split("\n");
  let cursor = 0;
  let sawQuote = false;
  while (cursor < lines.length) {
    const t = lines[cursor].trim();
    if (t.startsWith(">")) sawQuote = true;
    else if (t) break;
    cursor++;
  }
  // 인용구가 없었으면 손대지 않는다 — 앞의 빈 줄은 `normalizeGeneratedMarkdown`의 trim이 지운다.
  return sawQuote ? lines.slice(cursor).join("\n") : md;
}

function normalizeBoldMarkers(md: string): string {
  return md.replace(/\*\*\s*([^*\n]*?\S)\s*\*\*/g, "**$1**");
}

function removeDuplicatePullQuotes(md: string): string {
  const lines = md.split("\n");
  const outside: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === ":::quote") {
      i++;
      while (i < lines.length && lines[i].trim() !== ":::") i++;
      continue;
    }
    outside.push(lines[i]);
  }
  const outsideText = normalizeSentence(outside.join(" "));

  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== ":::quote") {
      out.push(lines[i]);
      continue;
    }

    const quoteLines: string[] = [];
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== ":::") {
      quoteLines.push(lines[j]);
      j++;
    }
    const quoteText = normalizeSentence(quoteLines.join(" "));
    if (quoteText && outsideText.includes(quoteText)) {
      i = j;
      continue;
    }
    out.push(lines[i], ...quoteLines);
    if (j < lines.length) out.push(lines[j]);
    i = j;
  }
  return out.join("\n");
}

function normalizeSentence(s: string): string {
  return s
    .replace(/[\s\u00a0]+/g, "")
    .replace(/[.,!?~…"'“”‘’()\[\]{}]/g, "")
    .trim();
}

// 렌더 전용 판정이다. 저장 원문·이미지 슬롯의 분할 계약은 바꾸지 않는다.
function codeFenceOpening(line: string): string | null {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match || (match[1][0] === "`" && match[2].includes("`"))) return null;
  return match[1];
}

function codeFenceClosing(line: string, marker: string): boolean {
  const match = line.match(/^ {0,3}(`+|~+)\s*$/);
  return !!match && match[1][0] === marker[0] && match[1].length >= marker.length;
}

function presentationFenceOpening(line: string): RegExpMatchArray | null {
  return line.match(/^:::\s*([a-zA-Z]+)(?:\s+(\S+))?\s*$/);
}

// 저장 분할기와 달리 렌더러의 닫힘 규칙을 따른다. 미완성 펜스는 본문 끝까지 한 덩이다.
export function splitIntoPresentationUnits(md: string): string[] {
  const units: string[] = [];
  let buf: string[] = [];
  let codeMarker: string | null = null;
  let inFence = false;
  const flush = () => {
    const text = buf.join("\n").trim();
    if (text) units.push(text);
    buf = [];
  };
  for (const raw of md.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (codeMarker) {
      buf.push(raw);
      if (codeFenceClosing(line, codeMarker)) {
        codeMarker = null;
        if (!inFence) flush();
      }
      continue;
    }
    if (inFence) {
      buf.push(raw);
      if (line.trim() === ":::") {
        inFence = false;
        flush();
      } else {
        codeMarker = codeFenceOpening(line);
      }
      continue;
    }
    codeMarker = codeFenceOpening(line);
    if (codeMarker || presentationFenceOpening(line)) {
      flush();
      inFence = !codeMarker;
      buf.push(raw);
    } else if (!line.trim()) {
      flush();
    } else {
      buf.push(raw);
    }
  }
  flush();
  return units;
}

export function mdToHtml(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let codeMarker: string | null = null;
  let codeOpening = "";
  let codeLang = "";
  let codeBuf: string[] = [];
  // 일반 ::: 펜스. type은 "diagram"|"tip"|"warn"|"info"|"stat"|"compare"|"keypoint"
  let inFence = false;
  let fenceType: string = "";
  let fenceVariant: string = "";
  let fenceBuf: string[] = [];
  let fenceOpening = "";
  let nestedCodeMarker: string | null = null;
  let listType: "ul" | "ol" | null = null;
  let paraBuf: string[] = [];

  function flushFence() {
    out.push(renderFence(fenceType, fenceVariant, fenceBuf));
    out.push(SPACER_HTML);
    inFence = false;
    fenceType = "";
    fenceVariant = "";
    fenceBuf = [];
  }

  function flushPara() {
    if (paraBuf.length === 0) return;

    // 한 단락 = 한 `<p>`. 마크다운에서 단락 안에 개행이 있어도 공백으로 이어 붙인다
    // (문장마다 줄을 바꾸지 않는 이유는 파일 위쪽 주석 참고).
    const merged = paraBuf.join(" ").trim();
    if (merged) {
      out.push(`<p style="${P_STYLE}">${inlineFormat(merged)}</p>`);
      out.push(SPACER_HTML);
    }
    paraBuf = [];
  }

  function closeList() {
    if (listType) {
      out.push(`</${listType}>`);
      out.push(SPACER_HTML);
      listType = null;
    }
  }

  function flushCode(unclosed = false) {
    // 언어 이름은 클래스 토큰만 허용한다. info 문자열을 HTML 속성으로 직접 넣지 않는다.
    const langAttr = /^[a-zA-Z0-9_+-]+$/.test(codeLang) ? ` class="language-${codeLang}"` : "";
    const content = unclosed ? [codeOpening, ...codeBuf] : codeBuf;
    // SE3는 <pre>의 개행을 무시하므로 <br>를 유지한다.
    const codeHtml = content.map(escapeHtml).join("<br>");
    out.push(`<pre style="${PRE_STYLE}"><code${langAttr} style="${PRE_CODE_STYLE}">${codeHtml}</code></pre>`);
    out.push(SPACER_HTML);
    codeBuf = [];
    codeMarker = null;
    codeLang = "";
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\s+$/, "");

    // 코드 안에서는 :::·목록·HTML을 포함한 모든 내용을 문자 그대로 보존한다.
    if (codeMarker) {
      if (codeFenceClosing(line, codeMarker)) flushCode();
      else codeBuf.push(raw);
      continue;
    }

    if (inFence) {
      if (nestedCodeMarker) {
        if (codeFenceClosing(line, nestedCodeMarker)) nestedCodeMarker = null;
      } else if (line.trim() === ":::") {
        flushFence();
        continue;
      } else {
        nestedCodeMarker = codeFenceOpening(line);
      }
      fenceBuf.push(raw);
      continue;
    }

    const codeOpen = codeFenceOpening(line);
    if (codeOpen) {
      flushPara();
      closeList();
      codeMarker = codeOpen;
      codeOpening = raw;
      codeLang = line.trimStart().slice(codeOpen.length).trim();
      continue;
    }

    // ::: 펜스 처리 — diagram / tip / warn / info / stat / compare / keypoint
    // 시작: ":::TYPE [VARIANT]" / 끝: ":::"
    const fenceOpen = presentationFenceOpening(line);
    if (fenceOpen && !inFence) {
      flushPara();
      closeList();
      inFence = true;
      fenceType = fenceOpen[1].toLowerCase();
      fenceVariant = fenceOpen[2] ?? "";
      fenceBuf = [];
      fenceOpening = raw;
      continue;
    }

    if (!line.trim()) {
      flushPara();
      closeList();
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushPara();
      closeList();
      const level = heading[1].length;
      const text = inlineFormat(heading[2]);
      if (level === 1) {
        out.push(`<h1 style="${H1_STYLE}">${text}</h1>`);
      } else if (level === 2) {
        out.push(`<h2 style="${H2_STYLE}">${text}</h2>`);
      } else {
        out.push(`<h3 style="${H3_STYLE}">${text}</h3>`);
      }
      out.push(SPACER_HTML);
      continue;
    }

    // 구분선 — 면책 문구 앞 1회. `***`/`___`도 같은 의미로 들어올 수 있어 함께 받는다.
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      flushPara();
      closeList();
      out.push(`<hr style="${HR_STYLE}">`);
      out.push(SPACER_HTML);
      continue;
    }

    // GFM task list — '- [ ]' / '- [x]' 를 SE3가 텍스트로 흘리지 않도록 ☐/☑ 변환.
    const taskItem = line.match(/^[-*]\s+\[([ xX])\]\s+(.+)$/);
    if (taskItem) {
      flushPara();
      if (listType !== "ul") {
        closeList();
        out.push('<ul style="margin:8px 0 12px;padding-left:20px;line-height:1.8;">');
        listType = "ul";
      }
      const checked = taskItem[1].toLowerCase() === "x";
      const mark = checked ? "☑" : "☐";
      out.push(
        `<li style="list-style:none;margin:4px 0;"><span style="margin-right:6px;">${mark}</span>${inlineFormat(taskItem[2])}</li>`
      );
      continue;
    }

    const ul = line.match(/^[-*]\s+(.+)$/);
    if (ul) {
      flushPara();
      if (listType !== "ul") {
        closeList();
        out.push('<ul style="margin:8px 0 12px;padding-left:20px;line-height:1.8;">');
        listType = "ul";
      }
      out.push(`<li style="margin:4px 0;">${inlineFormat(ul[1])}</li>`);
      continue;
    }

    const ol = line.match(/^(\d+)\.\s+(.+)$/);
    // 번호 줄이 **목록**인지 **번호를 붙인 문단**인지를 가른다. 앞줄이 목록 항목이거나
    // 바로 다음 줄이 또 번호 줄이면 목록이고, 빈 줄로 홀로 떨어진 번호 줄은 문단이다.
    //
    // 홀로 떨어진 번호 줄을 `<ol>`로 만들면 안 되는 이유: 빈 줄이 리스트를 닫으므로 문단마다
    // `<ol>` 하나에 `<li>` 하나가 생기고, `start`가 없어 **모든 문단이 `1.`로 찍힌다.** 실제로
    // 발행 글 75편 중 35편이 이렇게 나갔다(2026-09-09 실측: 한 글에 `<ol>` 11개·`<li>` 11개).
    // 프롬프트는 이제 번호 문단을 금지하지만, 모델이 어겼을 때 발행문이 깨지는 것과 저자의
    // 번호가 글자로 남는 것 중 후자가 낫다 — 그래서 문단 텍스트로 흘린다(번호는 보존한다).
    if (ol && (listType === "ol" || /^\d+\.\s+\S/.test(lines[i + 1] ?? ""))) {
      flushPara();
      if (listType !== "ol") {
        closeList();
        const start = Number(ol[1]);
        const startAttr = Number.isSafeInteger(start) && start !== 1 ? ` start="${start}"` : "";
        out.push(`<ol${startAttr} style="margin:8px 0 12px;padding-left:24px;line-height:1.8;">`);
        listType = "ol";
      }
      out.push(`<li style="margin:4px 0;">${inlineFormat(ol[2])}</li>`);
      continue;
    }

    if (line.startsWith("> ")) {
      flushPara();
      closeList();
      out.push(
        `<blockquote style="${BLOCKQUOTE_STYLE}">${inlineFormat(line.slice(2))}</blockquote>`
      );
      out.push(SPACER_HTML);
      continue;
    }

    if (line.startsWith("|") && lines[i + 1]?.match(/^\|[\s\-|:]+\|$/)) {
      flushPara();
      closeList();
      const headerCells = splitTableRow(line);
      i += 2;
      out.push(`<table style="${TABLE_STYLE}"><thead style="${THEAD_STYLE}"><tr>`);
      for (const c of headerCells) out.push(`<th style="${TH_STYLE}">${inlineFormat(c)}</th>`);
      out.push("</tr></thead><tbody>");
      let rowIdx = 0;
      while (i < lines.length && lines[i].startsWith("|")) {
        const row = splitTableRow(lines[i]);
        const trStyle = rowIdx % 2 === 1 ? ` style="${TR_EVEN_STYLE}"` : "";
        out.push(`<tr${trStyle}>`);
        for (const c of row) out.push(`<td style="${TD_STYLE}">${inlineFormat(c)}</td>`);
        out.push("</tr>");
        i++;
        rowIdx++;
      }
      i--;
      out.push("</tbody></table>");
      out.push(SPACER_HTML);
      continue;
    }

    closeList();
    paraBuf.push(line);
  }

  flushPara();
  closeList();
  if (codeMarker) flushCode(true);
  // 닫히지 않은 펜스는 표지까지 본문으로 남긴다. 불완전한 입력도 조용히 버리지 않는다.
  if (inFence) {
    out.push(renderPlainParagraphs([fenceOpening, ...fenceBuf]));
    out.push(SPACER_HTML);
  }

  return out.join("\n");
}

// ::: 펜스 type별 분기 렌더.
// 새 전략에서 허용하는 것은 `quote`(원문 인용) 하나뿐이다. `tip`/`warn`/`info` 콜아웃은
// 프롬프트에서 금지했다 — 벤치마크 20편의 인용구·강조 박스 사용이 0건이고, 이전 초안은
// 한 편에 5개를 넣어 해설 글이 아니라 안내문처럼 보였다(docs/benchmark-finance-blog.md §3-1).
//
// 금지한 type이 들어오면 **문단으로 풀어서** 렌더한다. 조용한 폴백을 허용하는 이유:
// 펜스 안 내용 자체는 정상 본문 문장이라 버리면 사실이 사라지고, 박스로 렌더하면
// 금지한 서식이 발행문에 남는다. 문단으로 흘리면 둘 다 피한다.
function renderFence(type: string, _variant: string, lines: string[]): string {
  if (type === "quote") return renderPullQuote(lines);
  return renderPlainParagraphs(lines);
}

function splitTableRow(line: string): string[] {
  return line
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

// 원문 인용 — 발표문·법 조항을 그대로 옮기는 자리. 좌측 띠 + 좌측 정렬.
function renderPullQuote(rawLines: string[]): string {
  const paragraphs = renderPlainParagraphs(rawLines);
  if (!paragraphs) return "";
  return `<blockquote style="${PULLQUOTE_STYLE}">${paragraphs}</blockquote>`;
}

// 금지한 펜스(tip/warn/info 등)를 일반 문단으로 풀어 렌더한다. 빈 줄은 단락 경계로 본다.
function renderPlainParagraphs(rawLines: string[]): string {
  const paragraphs: string[] = [];
  let buf: string[] = [];
  const flush = () => {
    if (buf.length) paragraphs.push(`<p style="${P_STYLE}">${inlineFormat(buf.join(" "))}</p>`);
    buf = [];
  };
  for (let i = 0; i < rawLines.length; i++) {
    const l = rawLines[i];
    const marker = codeFenceOpening(l.replace(/\s+$/, ""));
    if (marker) {
      flush();
      const code = [l];
      for (i++; i < rawLines.length; i++) {
        code.push(rawLines[i]);
        if (codeFenceClosing(rawLines[i], marker)) break;
      }
      // 인용 안 코드도 같은 렌더러로 이스케이프한다. 단락 간격은 이 함수가 붙인다.
      paragraphs.push(mdToHtml(code.join("\n")).slice(0, -(SPACER_HTML.length + 1)));
      continue;
    }
    if (!l.trim()) {
      flush();
      continue;
    }
    buf.push(l.trim());
  }
  flush();
  return paragraphs.join(SPACER_HTML);
}

function inlineFormat(s: string, allowLinks = true): string {
  // 리터럴·링크 HTML을 먼저 격리한다. 뒤의 강조 치환이 코드·속성 안을 다시 해석하면 안 된다.
  let marker = "\u0000";
  while (s.includes(marker)) marker += "\u0000";
  const tokens: string[] = [];
  const protect = (html: string) => `${marker}${tokens.push(html) - 1}${marker}`;
  let text = "";
  for (let i = 0; i < s.length;) {
    const rest = s.slice(i);
    const escaped = rest.match(/^\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/);
    if (escaped) {
      text += protect(escapeHtml(escaped[1]));
      i += escaped[0].length;
      continue;
    }
    const ticks = rest.match(/^`+/)?.[0];
    if (ticks) {
      // 템플릿 안의 백틱 이스케이프는 압축기가 구분자로 잘못 출력할 수 있어 정규식 이스케이프로 남긴다.
      const closing = new RegExp("(?<!\\x60)\\x60{" + ticks.length + "}(?!\\x60)", "g");
      closing.lastIndex = i + ticks.length;
      const end = closing.exec(s);
      if (end) {
        text += protect(`<code style="${INLINE_CODE_STYLE}">${escapeHtml(s.slice(i + ticks.length, end.index))}</code>`);
        i = end.index + ticks.length;
        continue;
      }
      text += protect(escapeHtml(ticks));
      i += ticks.length;
      continue;
    }
    const link = allowLinks && rest.match(/^\[((?:\\.|[^\]\\])+)\]\(/);
    if (link) {
      let end = i + link[0].length;
      const start = end;
      let depth = 1;
      for (; end < s.length; end++) {
        if (s[end] === "\\") { end++; continue; }
        if (s[end] === "(") depth++;
        if (s[end] === ")") {
          depth--;
          if (depth === 0) break;
        }
      }
      if (depth === 0) {
        const url = s.slice(start, end);
        let safe = /^https?:\/\//i.test(url) && !/[\s\u0000-\u001f\u007f-\u009f<>"'\\]/.test(url)
          && !/&#|&[a-z][a-z0-9]*;/i.test(url) && !/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(url);
        if (safe) {
          try { safe = !!new URL(url).hostname; } catch { safe = false; }
        }
        // 위험한 주소도 원문 텍스트는 남긴다. 링크를 끊는 것이 내용을 지우는 것은 아니다.
        text += protect(safe
          ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" style="text-decoration:underline;">${inlineFormat(link[1], false)}</a>`
          : escapeHtml(s.slice(i, end + 1)));
        i = end + 1;
        continue;
      }
    }
    text += escapeHtml(s[i]);
    i++;
  }
  // 문단 공백 정리는 코드 리터럴·주소 검증 뒤에 한다. 탭이 섞인 URL을 정상 주소로 바꾸지 않는다.
  let r = normalizeBoldMarkers(text.replace(/\s+/g, " "));
  // 볼드/이탤릭 — SE3는 <b style="font-weight:bold">를 가장 안정적으로 bold로 인식한다.
  // (<strong style="font-weight:700">는 paste 시 무시되어 ** 가 텍스트로 남는 경우가 있음)
  r = r.replace(
    /\*\*([^*]+)\*\*/g,
    '<b style="font-weight:bold;">$1</b>'
  );
  r = r.replace(
    /(?<!\*)\*([^*]+)\*(?!\*)/g,
    '<i style="font-style:italic;">$1</i>'
  );
  // 깨진 bold 마커가 발행문에 그대로 보이는 것을 방지한다.
  r = r.replace(/\*\*/g, "");
  return r.replace(new RegExp(`${marker}(\\d+)${marker}`, "g"), (_, index: string) => tokens[Number(index)]);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
