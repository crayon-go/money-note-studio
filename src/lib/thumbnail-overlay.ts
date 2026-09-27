// 대표 사진의 좌하단에 실제 폰트로 잰 제목과 연속 네이비 스크림을 합성한다.
import sharp from "sharp";
import fs from "node:fs/promises";
import path from "node:path";

// 첫 Pango 사용 전에 기본값을 정한다. 호스트가 명시한 설정은 덮어쓰지 않는다.
process.env.PANGOCAIRO_BACKEND ??= "fontconfig";
const fontConfigFile = (process.env.FONTCONFIG_FILE ??= path.resolve(process.cwd(), "assets", "fonts", "thumbnail-fonts.conf"));
const fontConfigPath = process.env.FONTCONFIG_PATH ?? "";

const SCRIM = "#0B1220";
const graphemes = new Intl.Segmenter("ko", { granularity: "grapheme" });
const readyFonts = new Map<string, Promise<void>>();

function normalizeThumbnailTitle(title: string): string {
  return title.replace(/\s+/g, " ").trim();
}

// 공백도 원문의 일부다. 줄 끝 공백을 남겨 lines.join("")이 정규화 원문과 같게 한다.
// 이 분배는 동기식 제안일 뿐, 실제 크기 판정은 아래 Pango 래스터로만 한다.
// 요약 카드(`summary-card.ts`)도 같은 줄 나눔·실측 배치를 쓴다. 숫자와 단위를 줄 사이로 떼지 않는 규칙이 한 곳에 있어야 한다.
export function balancedLines(text: string, count: number): string[] {
  if (count === 1 || !text) return [text];
  const chars = Array.from(graphemes.segment(text), (part) => part.segment);
  const target = chars.length / count;
  const longWord = Math.max(12, Math.ceil(target));
  const offsets = [0];
  for (const char of chars) offsets.push(offsets[offsets.length - 1] + char.length);
  const numbers = Array.from(text.matchAll(/(?:[+\-\u2212] ?)?\d[\d,.]*(?: ?(?:%p?|bp|(?:조|억|만|천) ?원|원|달러|개월|년|월|일|배|명|건|주|㎡|평))?/gu));
  let numberIndex = 0;
  const insideNumber = (index: number) => {
    while (numberIndex < numbers.length && numbers[numberIndex].index + numbers[numberIndex][0].length <= offsets[index]) numberIndex++;
    const match = numbers[numberIndex];
    return !!match && match[0].length <= longWord && offsets[index] > match.index;
  };
  let breaks = [0];
  let wordStart = 0;
  for (let end = 1; end <= chars.length; end++) {
    if (end !== chars.length && chars[end - 1] !== " ") continue;
    if (end - wordStart > longWord) {
      for (let i = wordStart + 1; i < end; i++) {
        // 숫자와 단위는 함께 두되, 그 묶음 자체가 한 줄보다 길면 자소 경계로 나눈다.
        if (!insideNumber(i) && chars[i] !== " " && chars[i - 1] !== " ") breaks.push(i);
      }
    }
    if (!insideNumber(end)) breaks.push(end);
    wordStart = end;
  }
  // 긴 입력은 안전한 경계만 균등 추려 DP 비용을 묶는다. 원문 길이나 내용은 줄이지 않는다.
  if (breaks.length > 128) {
    const step = Math.ceil((breaks.length - 1) / 127);
    breaks = breaks.filter((_, index) => index % step === 0 || index === breaks.length - 1);
  }
  count = Math.min(count, breaks.length - 1);
  const cost = Array.from({ length: count + 1 }, () => Array(breaks.length).fill(Infinity) as number[]);
  const previous = cost.map((row) => row.map(() => -1));
  cost[0][0] = 0;
  for (let line = 1; line <= count; line++) {
    for (let end = line; end < breaks.length; end++) {
      for (let start = line - 1; start < end; start++) {
        const length = breaks[end] - breaks[start];
        const insideWord = breaks[end] < chars.length && chars[breaks[end] - 1] !== " ";
        const score = cost[line - 1][start] + (length - target) ** 2 + (insideWord ? target ** 2 * 0.2 : 0);
        if (score < cost[line][end]) {
          cost[line][end] = score;
          previous[line][end] = start;
        }
      }
    }
  }
  const lines: string[] = [];
  let end = breaks.length - 1;
  for (let line = count; line > 0; line--) {
    const start = previous[line][end];
    lines.unshift(chars.slice(breaks[start], breaks[end]).join(""));
    end = start;
  }
  return lines;
}

export function buildThumbnailTitleLines(title: string): string[] {
  const text = normalizeThumbnailTitle(title);
  const length = Array.from(graphemes.segment(text)).length;
  return balancedLines(text, Math.max(1, Math.min(4, Math.ceil(length / 12))));
}

// 자식 라벨만 선택하되 길이를 이유로 이름이나 문장부호를 지우지 않는다.
export function coverKickerLabel(category: string | undefined | null): string {
  const raw = category ?? "";
  const index = raw.indexOf("::");
  return normalizeThumbnailTitle(index < 0 ? raw : raw.slice(index + 2));
}

export function renderText(text: string, size: number, weight: "Bold" | "SemiBold", fontDir: string, color = "#ffffff") {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // fontfile은 파일 등록, font는 등록된 패밀리/굵기 선택이다. 둘 다 필요하다.
  // width/height 자동 줄바꿈 없이 잉크 경계 전체를 PNG로 받아 그대로 합성한다.
  return sharp({ text: {
    text: `<span foreground="${color}">${escaped}</span>`,
    font: `Pretendard ${weight} ${size}`,
    fontfile: path.join(fontDir, `Pretendard-${weight}.otf`),
    dpi: 72,
    rgba: true,
    wrap: "none",
  } }).png().toBuffer({ resolveWithObject: true });
}

/**
 * 유료 대표 이미지 생성 전에 폰트 준비를 확인한다. 실패한 검사는 캐시하지 않는다.
 * Sharp는 누락 글리프 수를 공개하지 않으므로 모든 제목 문자의 지원 여부를 인증하지 않는다.
 */
export async function assertTitleOverlayReady(): Promise<void> {
  const fontDir = path.resolve(process.cwd(), "assets", "fonts");
  try {
    // macOS 기본 CoreText는 fontfile을 무시할 수 있다. 다른 백엔드로 조용히 대체하지 않는다.
    if (process.env.PANGOCAIRO_BACKEND !== "fontconfig") {
      throw new Error("PANGOCAIRO_BACKEND=fontconfig가 필요합니다.");
    }
    if (process.env.FONTCONFIG_FILE !== fontConfigFile || (process.env.FONTCONFIG_PATH ?? "") !== fontConfigPath) {
      throw new Error("Fontconfig 설정은 모듈 로드 전에 지정하고 프로세스를 다시 시작하세요.");
    }
    const files = ["Bold", "SemiBold"].map((weight) => path.join(fontDir, `Pretendard-${weight}.otf`));
    // 상대 설정 이름의 탐색은 호스트 Fontconfig에 맡긴다. 번들 설정은 항상 절대 경로다.
    if (path.isAbsolute(fontConfigFile)) files.push(fontConfigFile);
    const stamps = await Promise.all(files.map(async (file) => {
      await fs.access(file, fs.constants.R_OK);
      // 호스트의 FONTCONFIG_FILE까지 빌드에 수집하지 않는다. 번들 3개는 next.config.ts에서 명시한다.
      const stat = await fs.stat(/* turbopackIgnore: true */ file);
      if (!stat.isFile()) throw new Error(`${path.basename(file)}이 읽을 수 있는 파일이 아닙니다.`);
      return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    }));
    const key = JSON.stringify([fontDir, fontConfigFile, fontConfigPath, stamps]);
    let ready = readyFonts.get(key);
    if (!ready) {
      ready = (async () => {
        // 신뢰하는 번들 파일의 사용 가능성만 확인한다. 모든 바이트 손상 검사는 아니다.
        const bold = await renderText("금리 Ag 3.5%", 48, "Bold", fontDir);
        const semi = await renderText("금리 Ag 3.5%", 48, "SemiBold", fontDir);
        if (bold.data.equals(semi.data)) throw new Error("Pango가 Pretendard 두 굵기를 구분하지 못합니다. Fontconfig 백엔드로 프로세스를 다시 시작하세요.");
      })();
      readyFonts.set(key, ready);
      ready.catch(() => readyFonts.delete(key));
    }
    await ready;
  } catch (cause) {
    throw new Error(`대표 이미지 자막 폰트 준비 실패: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

export async function fitText(
  lines: string[], weight: "Bold" | "SemiBold", fontDir: string,
  width: number, height: number, maxSize: number, minSize = 1, color = "#ffffff",
) {
  type Raster = Awaited<ReturnType<typeof renderText>>;
  let best: { rasters: Raster[]; size: number; gap: number; height: number } | undefined;
  let low = minSize;
  let high = maxSize;
  let size = low;
  let bounded = false;
  while (low <= high) {
    let rasters: Raster[] | undefined;
    try {
      rasters = await Promise.all(lines.map((line) => renderText(line, size, weight, fontDir, color)));
    } catch (error) {
      // Cairo가 명시한 크기 초과만 부적합 후보로 본다. 폰트·원문 오류는 그대로 전달한다.
      if (!(error instanceof Error) || error.message.trim() !== "text: invalid value (typically too big) for the size of the input (surface, pattern, etc.)") throw error;
    }
    const gap = weight === "Bold" ? Math.round(size * 0.18) : 0;
    const inkHeight = rasters?.reduce((sum, raster) => sum + raster.info.height, 0) ?? Infinity;
    const totalHeight = inkHeight + gap * (lines.length - 1);
    if (rasters && totalHeight <= height && rasters.every((raster) => raster.info.width <= width)) {
      best = { rasters, size, gap, height: totalHeight };
      low = size + 1;
    } else {
      high = size - 1;
      bounded = true;
    }
    // 작은 실측부터 늘려 거대한 중간 surface를 피하고, 넘친 뒤에는 이분 탐색한다.
    size = bounded ? Math.ceil((low + high) / 2) : Math.min(high, size * 2);
  }
  return best;
}

/** 입력 크기를 유지하며 제목 전체를 합성한다. 대표 이미지 입력은 1024 x 1024다. */
export async function applyTitleOverlay(input: Buffer, title: string, kicker = ""): Promise<Buffer> {
  await assertTitleOverlayReady();
  const fontDir = path.resolve(process.cwd(), "assets", "fonts");
  const meta = await sharp(input).metadata();
  const W = meta.width;
  const H = meta.height;
  if (!W || !H) throw new Error("대표 이미지 크기를 읽을 수 없습니다.");
  const text = normalizeThumbnailTitle(title);
  const label = normalizeThumbnailTitle(kicker);
  const padX = Math.round(W * 0.065);
  const padBottom = Math.round(H * 0.065);
  const fitW = W - padX * 2;
  const captionH = Math.floor(H * 0.4);
  const capFont = Math.max(1, Math.floor(H * 0.095));
  let kickerRaster: Awaited<ReturnType<typeof renderText>> | undefined;
  if (label) {
    const fitted = await fitText([label], "SemiBold", fontDir, fitW, captionH, Math.max(1, Math.round(H * 0.035)));
    kickerRaster = fitted?.rasters[0];
    if (!kickerRaster) throw new Error("카테고리 전체를 대표 이미지 안전 영역에 배치할 수 없습니다.");
  }
  const kickerGap = label && text ? Math.round(H * 0.022) : 0;
  const titleH = captionH - (kickerRaster?.info.height ?? 0) - kickerGap;
  let best: Awaited<ReturnType<typeof fitText>>;
  if (text) {
    const seen = new Set<string>();
    for (let count = 1; count <= 4; count++) {
      const lines = balancedLines(text, count);
      const key = lines.join("\n");
      if (seen.has(key)) continue;
      seen.add(key);
      const fitted = await fitText(lines, "Bold", fontDir, fitW, titleH, capFont, (best?.size ?? 0) + 1);
      if (fitted) best = fitted;
      // 상한 크기에 들어가는 최소 줄 수를 택해 짧은 제목을 억지로 나누지 않는다.
      if (best?.size === capFont) break;
    }
    if (!best) throw new Error("제목 전체를 대표 이미지 안전 영역에 배치할 수 없습니다.");
  }
  const contentH = (best?.height ?? 0) + (kickerRaster?.info.height ?? 0) + kickerGap;
  const contentTop = H - padBottom - contentH;
  const layers: sharp.OverlayOptions[] = [];
  if (contentH) {
    // 흰 사진에서도 첫 글자보다 앞에서 불투명도 .82에 도달한다.
    const darkTop = Math.max(0, contentTop - Math.round(H * 0.012));
    const scrimTop = Math.max(0, darkTop - Math.round(H * 0.18));
    const ramp = (darkTop - scrimTop) / (H - scrimTop);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
      <defs><linearGradient id="scrim" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${SCRIM}" stop-opacity="0"/>
        <stop offset="${ramp * 0.2}" stop-color="${SCRIM}" stop-opacity="0.08"/>
        <stop offset="${ramp * 0.5}" stop-color="${SCRIM}" stop-opacity="0.4"/>
        <stop offset="${ramp * 0.8}" stop-color="${SCRIM}" stop-opacity="0.74"/>
        <stop offset="${ramp}" stop-color="${SCRIM}" stop-opacity="0.82"/>
        <stop offset="1" stop-color="${SCRIM}" stop-opacity="0.94"/>
      </linearGradient></defs>
      <rect x="0" y="${scrimTop}" width="${W}" height="${H - scrimTop}" fill="url(#scrim)"/>
    </svg>`;
    layers.push({ input: Buffer.from(svg), top: 0, left: 0 });
    let top = contentTop;
    if (kickerRaster) {
      layers.push({ input: kickerRaster.data, top, left: padX });
      top += kickerRaster.info.height + kickerGap;
    }
    for (const raster of best?.rasters ?? []) {
      layers.push({ input: raster.data, top, left: padX });
      top += raster.info.height + (best?.gap ?? 0);
    }
  }
  return sharp(input).composite(layers)
    // 흰 글자 경계가 색차 서브샘플링으로 번지지 않게 한다.
    .jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: "4:4:4", progressive: true }).toBuffer();
}
