// 대표 이미지에 제목 자막을 합성한다.
//
// **2026-08-23 전면 교체.** 이전 디자인은 복제 원본인 생활건강 블로그 스튜디오
// (`../naver_blog`)의 파일과 바이트 단위로 같았다 — 형광 녹색 `#7CFF1E` 가운데 줄,
// 글자마다 두꺼운 검정 외곽선, 하단 50%를 덮는 반투명 검정 박스. 그 조합은 한국
// 생활정보 블로그의 표식이라, 경제·금융 글에 얹으면 내용과 무관하게 "정보 나열 블로그"로
// 읽힌다. 실측 대표 이미지(초안 46)에서 확인했다.
//
// 새 디자인(경제지 표지 어법):
//   - 아래에서 위로 사라지는 딥네이비 스크림(그라디언트). 경계선 있는 박스 ❌
//   - 좌하단 정렬. 얇은 규칙선 + 카테고리 키커(작게) → 제목 2~3줄
//   - 흰색 Pretendard **Bold**(Black ❌), 외곽선 ❌, 강조색 글자 ❌
//   - 글자 블록이 화면 아래 1/3만 쓴다(이전 50%)
//
// 지키는 것: 자막은 여전히 **코드가 합성한다**. 이미지 생성 프롬프트는 글자를 금지하고
// (AI가 만든 한글은 자획이 깨진다) 제목만 여기서 얹는다.

import sharp from "sharp";
import fs from "node:fs";
import path from "node:path";

// 스크림 색 — 순검정보다 딥네이비가 사진의 청회색 톤과 붙는다. 채도 낮은 편집 사진 위에
// 순검정을 깔면 사진만 탁해지고 경계가 눈에 띈다.
const SCRIM = "#0B1220";
const TITLE_COLOR = "#ffffff";
// 키커·규칙선 색 — 흰색보다 한 단 내린 강철빛. 제목과 같은 흰색으로 두면 위계가 사라지고,
// 강조 원색(이전 형광 녹색)을 쓰면 다시 생활정보 블로그 표식이 된다.
//
// 처음에 `#bfd0e3`으로 두고 렌더해 보니 키커가 밝은 사진(서류·창광) 위에서 읽히지 않았다.
// 키커는 스크림의 얕은 구간(위쪽 30% 지점)에 놓이므로 제목보다 배경이 밝다 — 한 단 올린다.
const KICKER_COLOR = "#dbe6f2";

// 폰트를 base64로 임베드해 환경(리눅스 서버 등)에 폰트가 없어도 동작하게 한다.
// Bold(제목) + SemiBold(키커) 두 벌을 쓴다 — 한 벌로 위계를 만들면 키커가 제목의 축소판이 된다.
const _fontCache = new Map<string, string>();
function fontDataUri(file: string): string {
  const cached = _fontCache.get(file);
  if (cached !== undefined) return cached;
  let uri = "";
  try {
    uri = `data:font/otf;base64,${fs
      .readFileSync(path.join(process.cwd(), "assets", "fonts", file))
      .toString("base64")}`;
  } catch {
    // 폰트가 없으면 시스템 폰트로 렌더된다(자획은 나오고 굵기만 어긋난다). 여기서 던지면
    // 이미지 생성 전체가 실패하므로 손실이 더 크다.
    uri = "";
  }
  _fontCache.set(file, uri);
  return uri;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// 글자 1개의 상대 폭 (Pretendard 근사): 한글·한자 1.0, 영대문자 0.66,
// 영소문자/숫자 0.56, 공백 0.42, 좁은 기호 0.34. → fit/줄분배 정확도 향상.
function charWidth(ch: string): number {
  if (/\s/.test(ch)) return 0.42;
  if (/[가-힣ㄱ-ㅎㅏ-ㅣ　-〿一-鿿]/.test(ch)) return 1.0;
  if (/[A-Z]/.test(ch)) return 0.66;
  if (/[a-z0-9]/.test(ch)) return 0.56;
  if (/[.,!?·\-/()]/.test(ch)) return 0.34;
  return 0.7;
}
function visualWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch);
  return w;
}

// 너무 긴 한 어절을 글자 단위로 maxUnits(시각폭)씩 끊는다.
function breakLongWord(word: string, maxUnits: number): string[] {
  if (visualWidth(word) <= maxUnits) return [word];
  const out: string[] = [];
  let cur = "";
  let curW = 0;
  for (const ch of word) {
    const cw = charWidth(ch);
    if (cur && curW + cw > maxUnits) {
      out.push(cur);
      cur = ch;
      curW = cw;
    } else {
      cur += ch;
      curW += cw;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// 2줄로 앉힐 수 있는 제목 시각폭의 상한. 이 값을 넘으면 3줄로 간다.
//
// 왜 2줄을 먼저 시도하나: 편집 사진 위의 자막은 줄이 적을수록 표지처럼 읽힌다. 이전
// 디자인은 언제나 3줄이었는데, 그건 글자를 최대한 크게 채우려던 선택의 부산물이다
// (하단 50% 박스를 꽉 채우려면 3줄이 필요했다). 스크림 방식에서는 그 압박이 없다.
const TWO_LINE_MAX_UNITS = 24;

// 썸네일 전용 제목 라인 생성.
// 원문 텍스트를 생략하지 않고, 쉼표/공백만 줄 분리 힌트로 삼는다. 짧은 제목은 2줄, 긴 제목은 3줄.
export function buildThumbnailTitleLines(title: string): string[] {
  const normalized = normalizeThumbnailTitle(title);
  const words = normalized.split(/\s+/).filter(Boolean);
  if (words.length <= 1) return words.length ? breakLongWord(words[0], 9) : [""];
  const lineCount = visualWidth(normalized) <= TWO_LINE_MAX_UNITS ? 2 : 3;
  return splitWordsIntoBalancedLines(words, Math.min(lineCount, words.length));
}

function normalizeThumbnailTitle(title: string): string {
  return title
    .trim()
    .replace(/[!?]/g, "")
    .replace(/·/g, " ")
    .replace(/\s+(까지|부터|와|과|및)\s+/g, " ")
    .replace(/\s+/g, " ");
}

function splitWordsIntoBalancedLines(words: string[], lineCount: number): string[] {
  if (lineCount <= 1) return [words.join(" ")].filter(Boolean);
  if (words.length <= lineCount) return words;
  if (lineCount !== 3) return splitWordsIntoLines(words, lineCount);

  let best: string[] | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 1; i <= words.length - 2; i++) {
    for (let j = i + 1; j <= words.length - 1; j++) {
      const lines = [words.slice(0, i).join(" "), words.slice(i, j).join(" "), words.slice(j).join(" ")];
      const widths = lines.map(visualWidth);
      const max = Math.max(...widths);
      const min = Math.min(...widths);
      const avg = widths.reduce((a, b) => a + b, 0) / widths.length;
      const singleShortPenalty = widths.some((w) => w <= 3.5) ? 12 : 0;
      const tooLongPenalty = max > 15 ? (max - 15) * 2 : 0;
      const commaEndPenalty = lines.slice(0, 2).filter((line) => /[,，]$/.test(line)).length * 0.6;
      const score = (max - min) * 2 + widths.reduce((sum, w) => sum + Math.abs(w - avg), 0) + singleShortPenalty + tooLongPenalty - commaEndPenalty;
      if (score < bestScore) {
        bestScore = score;
        best = lines;
      }
    }
  }
  return best ?? splitWordsIntoLines(words, lineCount);
}

function splitWordsIntoLines(words: string[], lineCount: number): string[] {
  if (lineCount <= 1) return [words.join(" ")].filter(Boolean);
  if (words.length <= lineCount) return words;
  if (lineCount === 2) {
    let best = 1;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let i = 1; i < words.length; i++) {
      const left = words.slice(0, i).join(" ");
      const right = words.slice(i).join(" ");
      const lw = visualWidth(left);
      const rw = visualWidth(right);
      const score = Math.abs(lw - rw) + Math.max(lw, rw) * 0.05;
      if (score < bestScore) {
        bestScore = score;
        best = i;
      }
    }
    return [words.slice(0, best).join(" "), words.slice(best).join(" ")];
  }

  const total = words.reduce((sum, word) => sum + visualWidth(word), 0);
  const target = total / lineCount;
  const out: string[] = [];
  let cur: string[] = [];
  let curW = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const wordW = visualWidth(word);
    const remainingLines = lineCount - out.length;
    const remainingWords = words.length - i;
    if (cur.length === 0) {
      cur.push(word);
      curW = wordW;
      continue;
    }
    const mustBreak = remainingWords <= remainingLines - 1;
    const shouldBreak = curW + wordW > target && remainingLines > 1;
    if (mustBreak || shouldBreak) {
      out.push(cur.join(" "));
      cur = [word];
      curW = wordW;
    } else {
      cur.push(word);
      curW += wordW;
    }
  }
  if (cur.length > 0) out.push(cur.join(" "));
  return out;
}

// 카테고리 문자열("금융·재테크::절세·연말정산")에서 키커로 쓸 라벨을 뽑는다.
// 자식 이름만 쓴다 — 부모까지 붙이면 키커가 제목만큼 길어져 위계가 무너진다.
export function coverKickerLabel(category: string | undefined | null): string {
  const raw = (category ?? "").trim();
  if (!raw) return "";
  const idx = raw.indexOf("::");
  const label = (idx >= 0 ? raw.slice(idx + 2) : raw).trim();
  return label.replace(/\s+/g, " ").slice(0, 20);
}

// 글자 시각폭(units) × fontSize × PX_PER_UNIT ≈ 실제 픽셀 폭.
// Bold는 Black보다 약간 좁다(측정 근사 0.80 vs 0.82).
const PX_PER_UNIT = 0.8;

/**
 * 대표 이미지 위에 제목 자막을 합성해 JPEG 버퍼를 돌려준다.
 *
 * 좌표는 모두 W/H 비율 기준이라 정사각형·가로형 모두 대응한다(대표 이미지는 네이버
 * 썸네일 정사각 크롭 때문에 1024×1024로 고정돼 있다 — thumbnails.ts의 IMAGE_SIZE 주석).
 *
 * `kicker`가 빈 문자열이면 규칙선·키커를 그리지 않는다. 카테고리 없는 초안(수동 작성)도
 * 대표 이미지가 필요하고, 그때 빈 라벨 자리만 남기면 레이아웃이 어긋나 보인다.
 */
export async function applyTitleOverlay(
  input: Buffer,
  title: string,
  kicker = ""
): Promise<Buffer> {
  const meta = await sharp(input).metadata();
  const W = meta.width ?? 1024;
  const H = meta.height ?? 1024;

  const lines = buildThumbnailTitleLines(title);
  const n = lines.length;

  const padX = Math.round(W * 0.062);
  const padBottom = Math.round(H * 0.075);
  const fitW = W - padX * 2;

  // 글자 크기 상한은 H의 10.5%다. 이전 디자인은 23%였고, 그 크기가 하단 절반을 검정으로
  // 덮어야 했던 이유였다. 상한을 더 내리면 네이버 피드 썸네일(약 150px 폭)에서 제목이
  // 읽히지 않는다 — 0.105면 그 크기에서 약 16px로 떨어진다.
  const capFont = Math.round(H * 0.105);
  const maxUnits = Math.max(...lines.map(visualWidth), 1);
  // 상한을 넘는 긴 제목은 폭에 맞춰 줄인다. 하한을 두지 않는 이유: 하한에 걸리면 글자가
  // 화면 밖으로 넘쳐 잘린다. 작아지는 것보다 잘리는 것이 나쁘다.
  const fontSize = Math.max(1, Math.min(capFont, Math.floor(fitW / (maxUnits * PX_PER_UNIT))));
  const lineHeight = Math.round(fontSize * 1.18);

  const kickerText = kicker.trim();
  const kickerFont = Math.max(Math.round(H * 0.028), Math.round(fontSize * 0.3));
  const ruleW = Math.round(W * 0.05);
  const ruleH = Math.max(2, Math.round(H * 0.003));

  // 아래에서 위로 쌓는다 — 제목 마지막 줄의 baseline을 바닥 여백에 고정해야 줄 수가
  // 2줄이든 3줄이든 아래 여백이 같다.
  const lastBaseline = H - padBottom;
  const baselines = lines.map((_, i) => lastBaseline - (n - 1 - i) * lineHeight);
  const titleCapTop = baselines[0] - Math.round(fontSize * 0.76);
  const kickerBaseline = titleCapTop - Math.round(fontSize * 0.44);
  const kickerTop = kickerBaseline - Math.round(kickerFont * 0.72);
  const contentTop = kickerText ? kickerTop : titleCapTop;

  // 스크림은 글자 블록보다 H의 13%만큼 위에서 시작한다. 0.30~0.62로 묶는 이유: 짧은
  // 제목에서 너무 얕게 시작하면 글자 윗줄이 사진 위에 그대로 얹혀 읽히지 않고, 긴 제목에서
  // 너무 깊게 시작하면 사진이 절반 이상 어두워져 이전 디자인으로 되돌아간다.
  const scrimTop = Math.max(
    Math.round(H * 0.3),
    Math.min(Math.round(H * 0.62), contentTop - Math.round(H * 0.13))
  );

  const titleUri = fontDataUri("Pretendard-Bold.otf");
  const kickerUri = fontDataUri("Pretendard-SemiBold.otf");
  const fontFaces = [
    titleUri
      ? `@font-face { font-family: 'PretendardTitle'; src: url('${titleUri}') format('opentype'); font-weight: 700; }`
      : "",
    kickerUri
      ? `@font-face { font-family: 'PretendardKicker'; src: url('${kickerUri}') format('opentype'); font-weight: 600; }`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  const titleFamily = "PretendardTitle, Pretendard, 'Apple SD Gothic Neo', sans-serif";
  const kickerFamily = "PretendardKicker, Pretendard, 'Apple SD Gothic Neo', sans-serif";

  const titleSpans = lines
    .map(
      (line, i) =>
        `<text x="${padX}" y="${baselines[i]}" font-family="${titleFamily}" font-weight="700" font-size="${fontSize}" letter-spacing="${-Math.round(fontSize * 0.012)}" fill="${TITLE_COLOR}">${escapeXml(line)}</text>`
    )
    .join("\n  ");

  const kickerSpans = kickerText
    ? [
        `<rect x="${padX}" y="${kickerBaseline - Math.round(kickerFont * 0.32)}" width="${ruleW}" height="${ruleH}" fill="${KICKER_COLOR}" opacity="0.85"/>`,
        `<text x="${padX + ruleW + Math.round(kickerFont * 0.55)}" y="${kickerBaseline}" font-family="${kickerFamily}" font-weight="600" font-size="${kickerFont}" letter-spacing="${Math.round(kickerFont * 0.06)}" fill="${KICKER_COLOR}">${escapeXml(kickerText)}</text>`,
      ].join("\n  ")
    : "";

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <style>${fontFaces}</style>
    <!-- 초반 기울기를 세워 둔다. 균등 그라디언트로 두면 키커가 놓이는 상단 30% 구간이
         거의 투명해서(첫 렌더에서 0.43) 밝은 사진 위 키커가 사라졌다. 대신 상단 끝은
         0으로 유지해야 경계선이 안 보인다 — 박스로 되돌아가지 않는 조건이다. -->
    <linearGradient id="scrim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${SCRIM}" stop-opacity="0"/>
      <stop offset="0.18" stop-color="${SCRIM}" stop-opacity="0.34"/>
      <stop offset="0.45" stop-color="${SCRIM}" stop-opacity="0.7"/>
      <stop offset="1" stop-color="${SCRIM}" stop-opacity="0.94"/>
    </linearGradient>
  </defs>
  <rect x="0" y="${scrimTop}" width="${W}" height="${H - scrimTop}" fill="url(#scrim)"/>
  ${kickerSpans}
  ${titleSpans}
</svg>`;

  return sharp(input)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    // 자막 글자 경계가 크로마 서브샘플링에 번지지 않게 4:4:4로 인코드한다. 사진만 있는
    // 본문 이미지와 달리 대표 이미지에는 흰 글자의 날카로운 경계가 있다.
    .jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: "4:4:4", progressive: true })
    .toBuffer();
}
