import path from "node:path";
import sharp from "sharp";
import { assertTitleOverlayReady } from "./thumbnail-overlay";
import { OVERCLAIM_RE } from "./content-quality";

export interface BrandIdentity {
  name: string;
  tagline: string;
}

export type BrandAssetName = "profile.png" | "title-pc.png" | "cover-mobile.png" | "profile-intro.txt";

const PAPER = "#E7ECF3";
const SHEET = "#F1F5F9";
const INK = "#0B1220";
const WHITE = "#FFFFFF";
const graphemes = new Intl.Segmenter("ko", { granularity: "grapheme" });

export function buildBrandIntroduction(): { short: string; full: string } {
  return {
    short: "경제·금융 질문을 출처, 적용 조건, 기준 시점과 함께 살펴봅니다. 투자 권유가 아닌 정보와 해설을 전합니다.",
    full: [
      "생활 속 경제·금융 질문을 살펴보고, 공식 자료를 우선 읽으며 이해에 필요한 내용을 정리합니다.",
      "출처와 적용 조건, 기준 시점을 함께 살피고 자료의 내용과 해설, 확인되지 않은 부분을 구분해 전하고자 합니다. 제도와 조건은 달라질 수 있으므로 실제 적용 전에는 해당 기관의 최신 안내를 확인해 주세요.",
      "이 블로그의 글은 정보와 해설을 위한 것이며, 특정 상품이나 종목의 매수·매도 등 투자 권유가 아닙니다. 개인별 상황에 대한 전문 상담을 대신하지 않습니다.",
    ].join("\n\n"),
  };
}

function normalizeText(value: string): string {
  const text = value.replace(/\s+/gu, " ").trim();
  // XML 금지 제어 문자와 깨진 서로게이트는 삭제하지 않고 입력 오류로 알린다.
  if (/[\p{Cc}\uD800-\uDFFF\uFFFE\uFFFF]/u.test(text)) {
    throw new Error("브랜드 문구에 렌더링할 수 없는 제어 문자나 잘못된 유니코드가 있습니다.");
  }
  return text;
}

async function fitText(
  text: string, weight: "Bold" | "SemiBold", color: string,
  width: number, height: number, maxSize: number, wrap = true,
) {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const fontfile = path.resolve(process.cwd(), "assets", "fonts", `Pretendard-${weight}.otf`);
  let best: { data: Buffer; info: sharp.OutputInfo } | undefined;
  let low = 1;
  let high = maxSize;
  let size = low;
  let bounded = false;
  while (low <= high) {
    let raster: typeof best;
    try {
      // 높이 자동 맞춤/말줄임은 쓰지 않는다. 전체 문구의 실제 잉크 경계를 확인한다.
      raster = await sharp({ text: {
        text: `<span foreground="${color}">${escaped}</span>`,
        font: `Pretendard ${weight} ${size}`,
        fontfile,
        dpi: 72,
        rgba: true,
        ...(wrap ? { width, wrap: "word-char" as const } : { wrap: "none" as const }),
      } }).png().toBuffer({ resolveWithObject: true });
    } catch (error) {
      // 큰 시험 래스터만 부적합으로 보고 줄인다. 폰트·입력 오류는 숨기지 않는다.
      if (!(error instanceof Error) || error.message.trim() !== "text: invalid value (typically too big) for the size of the input (surface, pattern, etc.)") throw error;
    }
    if (raster && raster.info.width <= width && raster.info.height <= height) {
      best = raster;
      low = size + 1;
    } else {
      high = size - 1;
      bounded = true;
    }
    size = bounded ? Math.ceil((low + high) / 2) : Math.min(high, size * 2);
  }
  if (!best) throw new Error("브랜드 문구 전체를 이미지 안전 영역에 배치할 수 없습니다.");
  return best;
}

function svg(width: number, height: number, content: string): Buffer {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${content}</svg>`);
}

// 본문 묶음과 여백의 읽기 표시다. 도표·계산기·인증 도장 형태는 사용하지 않는다.
function documentFrame(color: string): string {
  return `<g fill="none" stroke="${color}" stroke-width="3">
    <path d="M48 20H204V224H48Z"/>
    <path d="M30 42V242H186" opacity="0.3"/>
    <path d="M72 54H152" stroke-width="6"/>
    <path d="M72 83H178M72 96H166M72 109H178" opacity="0.45"/>
    <path d="M72 144H178M72 157H166M72 170H178" opacity="0.65"/>
    <path d="M62 133H56V181H62M186 133H192V181H186"/>
    <path d="M72 199H132" opacity="0.45"/>
  </g>`;
}

async function renderProfile(name: string, background?: Buffer): Promise<Buffer> {
  if (background !== undefined) {
    // 기존 사진은 비율을 유지한 중앙 크롭만 한다. 모노그램으로 교체하지 않는다.
    return sharp(background, { failOn: "warning" }).rotate()
      .resize(1024, 1024, { fit: "cover", position: "centre" }).png().toBuffer();
  }
  const initials = Array.from(graphemes.segment(name), (part) => part.segment).slice(0, 2).join("").trim();
  const text = await fitText(initials, "Bold", WHITE, 540, 350, 310, false);
  const base = svg(1024, 1024, `
    <rect width="1024" height="1024" fill="${PAPER}"/>
    <rect x="178" y="108" width="668" height="808" fill="${SHEET}" stroke="${INK}" stroke-width="6"/>
    <path d="M224 158H348M224 178H304M676 846H800M720 866H800" fill="none" stroke="${INK}" stroke-width="8"/>
    <circle cx="512" cy="512" r="362" fill="${INK}"/>
  `);
  return sharp(base).composite([{
    input: text.data,
    left: Math.round((1024 - text.info.width) / 2),
    top: Math.round((1024 - text.info.height) / 2),
  }]).png().toBuffer();
}

async function renderBanner(identity: BrandIdentity, width: number, height: number, background?: Buffer): Promise<Buffer> {
  const photo = background !== undefined;
  const color = photo ? WHITE : INK;
  const left = Math.round(width * 0.067);
  const textWidth = Math.floor(width * 0.62);
  const mobile = height > 300;
  const title = await fitText(identity.name, "Bold", color, textWidth, mobile ? 214 : 108, mobile ? 80 : 58);
  const tagline = identity.tagline
    ? await fitText(identity.tagline, "SemiBold", color, textWidth, mobile ? 116 : 60, mobile ? 32 : 24)
    : undefined;
  const gap = tagline ? (mobile ? 30 : 20) : 0;
  const top = Math.round((height - title.info.height - gap - (tagline?.info.height ?? 0)) / 2);
  const motifSize = Math.round(width * 0.205);
  const motifLeft = Math.round(width * 0.75);
  const motifTop = Math.round((height - motifSize) / 2);
  const base = photo
    ? await sharp(background, { failOn: "warning" }).rotate()
      .resize(width, height, { fit: "cover", position: "centre" }).png().toBuffer()
    : svg(width, height, `<rect width="${width}" height="${height}" fill="${PAPER}"/>
      <rect x="24" y="24" width="${width - 48}" height="${height - 48}" fill="${SHEET}"/>`);
  // 문구 오른쪽 끝(폭의 68.7%)까지 .92 이상의 네이비 스크림을 유지한다.
  const decoration = svg(width, height, `${photo ? `
    <defs><linearGradient id="scrim" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="${INK}" stop-opacity="0.96"/>
      <stop offset="0.72" stop-color="${INK}" stop-opacity="0.92"/>
      <stop offset="1" stop-color="${INK}" stop-opacity="0.35"/>
    </linearGradient></defs>
    <rect width="${width}" height="${height}" fill="url(#scrim)"/>` : ""}
    <path d="M${left} 32H${left + 42}M${left} ${height - 32}H${left + 42}" stroke="${color}" stroke-width="3"/>
    <g transform="translate(${motifLeft} ${motifTop}) scale(${motifSize / 260})">${documentFrame(color)}</g>
  `);
  const layers: sharp.OverlayOptions[] = [
    { input: decoration, left: 0, top: 0 },
    { input: title.data, left, top },
  ];
  if (tagline) layers.push({ input: tagline.data, left, top: top + title.info.height + gap });
  return sharp(base).composite(layers).png().toBuffer();
}

/** 기존 선언 크기를 유지한다. 네이버의 현재 필수 규격을 보증하는 값은 아니다. */
export async function renderBrandAssets(
  identity: BrandIdentity,
  backgrounds?: { profile: Buffer; banner: Buffer },
): Promise<Record<BrandAssetName, Buffer>> {
  const name = normalizeText(identity.name);
  const tagline = normalizeText(identity.tagline);
  if (!name) throw new Error("브랜드 이름이 비어 있습니다.");
  if (OVERCLAIM_RE.test(name) || OVERCLAIM_RE.test(tagline)) {
    throw new Error("브랜드 문구에 원금·수익·승인을 확정하는 표현을 넣을 수 없습니다.");
  }
  if (backgrounds !== undefined && (
    !Buffer.isBuffer(backgrounds.profile) || !backgrounds.profile.length ||
    !Buffer.isBuffer(backgrounds.banner) || !backgrounds.banner.length
  )) throw new Error("기존 프로필과 배너 배경 버퍼가 모두 필요합니다.");
  await assertTitleOverlayReady();
  // 파일 저장은 호출자가 맡는다. 하나라도 실패하면 일부 결과도 반환하지 않는다.
  const profile = await renderProfile(name, backgrounds?.profile);
  const pc = await renderBanner({ name, tagline }, 966, 300, backgrounds?.banner);
  const mobile = await renderBanner({ name, tagline }, 1080, 608, backgrounds?.banner);
  const introduction = buildBrandIntroduction();
  return {
    "profile.png": profile,
    "title-pc.png": pc,
    "cover-mobile.png": mobile,
    "profile-intro.txt": Buffer.from(`[짧은 소개]\n${introduction.short}\n\n[전체 소개]\n${introduction.full}\n`, "utf8"),
  };
}
