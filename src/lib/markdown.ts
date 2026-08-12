// 마크다운 → HTML 변환기. 네이버 스마트에디터 ONE에 paste 용도.
//
// SE3 paste 동작 특성에 맞춰 다음 보정을 한다:
//   - SE3는 paste된 <p> 사이의 시각적 간격을 압축한다 → 단락 사이에 <p><br></p> 삽입.
//   - SE3는 <pre> 안 \n을 무시한다 → 코드블록은 <br>로 줄바꿈.
//   - SE3는 paste된 <h2>/<h3>를 항상 자체 헤더 컴포넌트로 변환하지 않는다 →
//     inline style로 폰트/마진/볼드를 직접 박아 시각적으로 구분.
//   - GFM task list (- [ ]) 는 SE3가 그대로 텍스트 출력 → ☐/☑ 문자로 사전 변환.

import { GREETING_FIRST_LINE, GREETING_LINES } from "./brand";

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
// 단락 사이 시각적 공백을 강제하기 위한 spacer. 두 칸짜리(약 2배 줄높이)로 가독성 ↑.
const SPACER_HTML = '<p style="margin:0;line-height:1.6;">&nbsp;</p>';

// 표 — 헤더 강조 + 줄무늬
const TABLE_STYLE =
  "border-collapse:collapse;width:100%;margin:18px 0;font-size:14px;line-height:1.5;";
const THEAD_STYLE = "background:#f1f5f9;";
const TH_STYLE =
  "border:1px solid #e2e8f0;padding:10px 12px;text-align:left;font-weight:600;color:#0f172a;";
const TD_STYLE = "border:1px solid #e2e8f0;padding:10px 12px;color:#1e293b;vertical-align:top;";
const TR_EVEN_STYLE = "background:#fafbfc;";

// 한 단락을 **문장 단위로만** 줄바꿈한다.
//
// 이전 구현은 한 줄을 16자로 맞추려고 쉼표·가운뎃점에서 자르고 어절 단위로 다시 묶었다.
// 생활건강 블로그(문단 평균 13자)에서 온 규칙인데, 금융 해설 글에는 그대로 쓸 수 없다.
// 벤치마크 실측은 **문단당 48자·문장 1개**이고(docs/benchmark-finance-blog.md §3-2),
// 한 문장이 사실 하나를 옮긴다. 그 문장을 16자로 조각내면
// "3.0%로 예상한 4월 PPI가 / 전년대비 4.9% / 인상으로 나온 것이다."처럼
// 숫자와 서술어가 갈라져 사실 하나가 세 줄에 흩어진다.
//
// 그래서 자르는 기준을 문장 종결로만 둔다. 문단이 이미 한 문장이면 결과도 한 줄이다.
// 긴 문장(벤치마크 최장 168자)은 자르지 않고 그대로 흘린다 — 모바일에서 자동 줄바꿈되고,
// 그게 벤치마크가 실제로 보여주는 모양이다.
const NAVER_HARD_MIN = 6; // 종결부호만 남은 토막은 앞 줄에 도로 붙인다.

function splitForNaver(text: string): string[] {
  // 문장 단위 분할 — 종결부호 뒤에서 자른다. 닫는 따옴표/괄호까지 포함해서 끊는다.
  const sentences: string[] = [];
  const re = /[^.!?。…]*(?:[.!?。…]+["'”’)\]】」』]*|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const s = m[0].trim();
    if (s) sentences.push(s);
    if (re.lastIndex >= text.length) break;
  }
  if (sentences.length === 0) sentences.push(text.trim());

  // 너무 짧은 토막(닫는 괄호만 떨어진 경우 등)은 앞 줄에 합친다.
  const merged: string[] = [];
  for (const p of sentences) {
    if (merged.length > 0 && p.length < NAVER_HARD_MIN) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${p}`;
    } else {
      merged.push(p);
    }
  }
  return merged;
}

// 단락이 brand.ts의 인사말 3줄 그대로인지 판정한다.
// 정확히 일치할 때만 true — 인사말과 우연히 겹치는 문장을 잡지 않는다.
function isCanonicalGreetingBlock(lines: string[]): boolean {
  if (lines.length !== GREETING_LINES.length) return false;
  return lines.every((line, i) => line.trim() === GREETING_LINES[i]);
}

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
// 48자/문단이므로 550자마다 1장이면 그 리듬과 맞는다.
const CHARS_PER_BODY_IMAGE = 550;
// 마지막 조각이 이보다 짧으면 앞 조각에 합친다 — 100자 뒤에 이미지가 또 붙는 걸 막는다.
const MIN_TAIL_CHARS = Math.floor(CHARS_PER_BODY_IMAGE / 2);

// 맺음 블록의 시작 표지. 벤치마크 20편 중 18편이 마지막 문단을 이 말로 시작한다(§3-5).
// 이미지·스티커 위치와 품질 검사가 이 표지를 함께 쓰므로 정규식은 여기 하나만 둔다.
export const CLOSING_COMMENT_RE = /^한\s?줄\s?코멘트\s*[.:·]/;

export interface BodySegment {
  sectionIndex: number; // -1 = 도입(대표 이미지 자리), 0.. = 본문 이미지 슬롯
  label: string; // 편집 화면·이미지 프롬프트 표시용. 예전 heading 자리를 대신한다
  md: string;
  isClosing: boolean; // 한줄 코멘트~면책. 이미지를 넣지 않고 스티커만 붙인다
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

  const closingStart = units.findIndex((u) =>
    CLOSING_COMMENT_RE.test(u.split("\n")[0].trim())
  );
  const bodyUnits = closingStart >= 0 ? units.slice(0, closingStart) : units;

  const segments: BodySegment[] = [];
  let cur: string[] = [];
  let curChars = 0;
  // 첫 조각은 도입(-1)이다 — 대표 이미지가 인사말 뒤에 들어가는 블록.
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
      label: segmentLabel(text, true),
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
  const body = Math.max(3, Math.round(targetChars / CHARS_PER_BODY_IMAGE) - 1);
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

function removeLeadingSummaryBlockquote(md: string): string {
  const lines = md.split("\n");
  // 문구를 다시 적지 않는다 — `brand.ts`가 유일한 출처다. 여기서 리터럴을 쓰면 인사말을
  // 바꿨을 때 이 함수만 조용히 못 찾고, 앞에 붙은 요약 인용구가 그대로 발행된다.
  const greetingIdx = lines.findIndex((line) => line.trim() === GREETING_FIRST_LINE);
  if (greetingIdx <= 0) return md;

  const before = lines.slice(0, greetingIdx);
  const onlySummary = before.every((line) => {
    const t = line.trim();
    return !t || t.startsWith(">");
  });
  return onlySummary ? lines.slice(greetingIdx).join("\n") : md;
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

export function mdToHtml(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeLang = "";
  let codeBuf: string[] = [];
  // 일반 ::: 펜스. type은 "diagram"|"tip"|"warn"|"info"|"stat"|"compare"|"keypoint"
  let inFence = false;
  let fenceType: string = "";
  let fenceVariant: string = "";
  let fenceBuf: string[] = [];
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

    // 인사말 3줄은 작성자가 의도한 줄바꿈이므로 재배치하지 않는다.
    // 재배치하면 splitForNaver가 어절 단위로 다시 묶으면서 블로그 이름이
    // "…기록하는 돈이 / 보이는 노트입니다."처럼 어절 사이에서 잘린다.
    // 블로그 이름이 두 어절 이상일 때만 드러나는 문제라 이름을 바꾸면 다시 살아난다.
    if (isCanonicalGreetingBlock(paraBuf)) {
      const lineHtml = paraBuf.map((line) => inlineFormat(line.trim())).join("<br>");
      out.push(`<p style="${P_STYLE}">${lineHtml}</p>`);
      out.push(SPACER_HTML);
      paraBuf = [];
      return;
    }

    const merged = paraBuf.join(" ").trim();
    if (merged) {
      // 네이버 모바일 가독성: 한 단락을 문장 단위로 쪼개 <br>로 줄바꿈.
      // (벤치마크 상위 블로그는 "한 문장 = 한 줄" 구조)
      const lineHtml = splitForNaver(merged)
        .map((seg) => inlineFormat(seg))
        .join("<br>");
      out.push(`<p style="${P_STYLE}">${lineHtml}</p>`);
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

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\s+$/, "");

    // ::: 펜스 처리 — diagram / tip / warn / info / stat / compare / keypoint
    // 시작: ":::TYPE [VARIANT]" / 끝: ":::"
    const fenceOpen = line.match(/^:::\s*([a-zA-Z]+)(?:\s+(\S+))?\s*$/);
    if (fenceOpen && !inFence) {
      flushPara();
      closeList();
      inFence = true;
      fenceType = fenceOpen[1].toLowerCase();
      fenceVariant = fenceOpen[2] ?? "";
      fenceBuf = [];
      continue;
    }
    if (inFence) {
      if (line.trim() === ":::") {
        flushFence();
        continue;
      }
      fenceBuf.push(line);
      continue;
    }

    if (line.startsWith("```")) {
      flushPara();
      closeList();
      if (inCode) {
        const langAttr = codeLang ? ` class="language-${codeLang}"` : "";
        // SE3가 <pre>의 \n을 무시 → <br>로 변환해야 줄바꿈이 살아남음.
        // 코드 안 공백/탭은 escape 후 보존되도록 white-space:pre-wrap (style에 포함됨).
        const codeHtml = codeBuf
          .map((l) => escapeHtml(l))
          .join("<br>");
        out.push(
          `<pre style="${PRE_STYLE}"><code${langAttr} style="${PRE_CODE_STYLE}">${codeHtml}</code></pre>`
        );
        out.push(SPACER_HTML);
        codeBuf = [];
        codeLang = "";
        inCode = false;
      } else {
        codeLang = line.slice(3).trim();
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      codeBuf.push(raw);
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

    const ol = line.match(/^\d+\.\s+(.+)$/);
    if (ol) {
      flushPara();
      if (listType !== "ol") {
        closeList();
        out.push('<ol style="margin:8px 0 12px;padding-left:24px;line-height:1.8;">');
        listType = "ol";
      }
      out.push(`<li style="margin:4px 0;">${inlineFormat(ol[1])}</li>`);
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

    paraBuf.push(line);
  }

  flushPara();
  closeList();
  if (inCode && codeBuf.length > 0) {
    const codeHtml = codeBuf.map((l) => escapeHtml(l)).join("<br>");
    out.push(
      `<pre style="${PRE_STYLE}"><code style="${PRE_CODE_STYLE}">${codeHtml}</code></pre>`
    );
  }
  // 펜스가 닫히지 않은 채 끝났으면 안전하게 렌더 (diagram이면 vertical, 아니면 type별 기본).
  if (inFence && fenceBuf.length > 0) {
    out.push(renderFence(fenceType, fenceVariant, fenceBuf));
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
  const text = rawLines.map((l) => l.trim()).filter(Boolean).join(" ");
  if (!text) return "";
  return `<blockquote style="${PULLQUOTE_STYLE}">${inlineFormat(text)}</blockquote>`;
}

// 금지한 펜스(tip/warn/info 등)를 일반 문단으로 풀어 렌더한다. 빈 줄은 단락 경계로 본다.
function renderPlainParagraphs(rawLines: string[]): string {
  const paragraphs: string[][] = [[]];
  for (const l of rawLines) {
    if (!l.trim()) {
      if (paragraphs[paragraphs.length - 1].length > 0) paragraphs.push([]);
      continue;
    }
    paragraphs[paragraphs.length - 1].push(l.trim());
  }

  return paragraphs
    .filter((p) => p.length > 0)
    .map((p) => {
      const lineHtml = splitForNaver(p.join(" "))
        .map((seg) => inlineFormat(seg))
        .join("<br>");
      return `<p style="${P_STYLE}">${lineHtml}</p>`;
    })
    .join(SPACER_HTML);
}

function inlineFormat(s: string): string {
  let r = escapeHtml(normalizeBoldMarkers(s));
  r = r.replace(/`([^`]+)`/g, `<code style="${INLINE_CODE_STYLE}">$1</code>`);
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
  r = r.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  return r;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
