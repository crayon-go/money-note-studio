// 블로그 프로필 사진·타이틀 배너 생성 CLI.
// 실행: npm run brand:assets            → data/brand/ 아래에 PNG 3장
//       npm run brand:assets -- --skip-generate   (배경은 그대로 두고 자막만 다시 합성)
//
// 이름·태그라인은 코드에 두지 않는다 — `NEXT_PUBLIC_BLOG_NAME`/`NEXT_PUBLIC_BLOG_TAGLINE`
// (`brand.ts`)에서만 온다. 저장소를 공개할 예정이라 여기에도 실제 문구를 적지 않는다.
//
// 결과물(네이버 관리 화면 기준 규격):
//   profile.png        1024×1024  — 프로필 사진(원형으로 잘리므로 피사체를 중앙에 둔다)
//   title-pc.png        966×300   — PC 블로그 타이틀 영역(폭 966 고정, 높이 50~600 허용)
//   cover-mobile.png   1080×608   — 모바일 커버(16:9)
//
// 사진의 결은 초안 이미지와 같은 `VISUAL_IDENTITY`(경제지 편집 사진)를 따른다. 글자는
// 사진에 넣지 않고 sharp 오버레이로 합성한다 — AI가 만든 한글은 깨진다(thumbnails.ts 참고).

import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { BLOG_NAME, BLOG_TAGLINE, assertBrandConfigured } from "../src/lib/brand";
import { generateRawWithFallback } from "../src/lib/thumbnails";
import { dataPath } from "../src/lib/data-path";

const OUT_DIR = dataPath("brand");
const RAW_DIR = path.join(OUT_DIR, "raw");

// 초안 이미지 프롬프트와 같은 금지 조항. 브랜드 자산이라고 예외를 두면 프로필만 스톡사진이 된다.
const COMMON_RULES = [
  "룩: 경제지·금융 리포트에 실리는 편집 사진(editorial finance photography). 밝고 친근한 생활정보 스톡사진 ❌.",
  "색: 차가운 중성 팔레트 — 먹색, 청회색, 오프화이트, 금속과 유리의 은색. 채도는 낮게, 색 계열은 둘까지.",
  "빛: 방향이 뚜렷한 측광. 그림자를 지우지 말고 남긴다. 노란 실내등 ❌.",
  "질감: 유리·금속·석재·인쇄물의 결이 보이게. 미세한 필름 그레인 정도는 허용.",
  "- 글자·숫자·로고·워터마크는 절대 넣지 마. (이름은 따로 합성함)",
  "- 돈다발·금괴·지폐 뭉치·상승 화살표·수익 인증 화면처럼 투기와 과열을 자극하는 소재는 ❌.",
  "- 다음 소재는 전부 ❌: 원목 책상, 화분, 니트 스웨터, 머그컵과 커피, 포스트잇, 손글씨 노트와 펜, 돼지 저금통, 동전 더미, 따뜻한 원목 위 플랫레이, 파스텔 톤, 홈카페 분위기.",
  "- 사람·얼굴·손 ❌. 액자 테두리·비네팅·콜라주 ❌.",
];

// 프로필: "돈이 보인다"를 한 형태로 압축한다 — 확대경(렌즈)이다. 원형 아바타로 잘리므로
// 렌즈 원이 화면 중앙에 오고, 가장자리 25%는 단순한 배경만 있어야 한다.
function profilePrompt(): string {
  return [
    "한국 경제·금융 블로그의 프로필 사진으로 쓸 컨셉추얼 스틸라이프 한 컷.",
    "",
    "구도: 정사각. 짙은 먹색(차콜) 매트 표면 위에 브러시드 스틸 테의 확대경(루페) 하나가 놓여 있고,",
    "렌즈 아래로 회색 종이의 인쇄된 표 격자가 굴절돼 살짝 확대되어 보인다(글자·숫자는 읽히지 않는 흐린 결만).",
    "확대경의 원이 화면 정중앙에 오고 화면 폭의 55% 정도를 차지한다. 가장자리 25%는 표면과 그림자만.",
    "왼쪽 위에서 오는 단단한 측광이 렌즈 테에 얇은 하이라이트를 남기고 오른쪽 아래로 긴 그림자를 떨어뜨린다.",
    "아이콘처럼 작게 축소해도 형태가 읽혀야 한다 — 오브제는 확대경 하나뿐, 다른 소품 ❌.",
    "",
    ...COMMON_RULES,
  ].join("\n");
}

// 배너: 와이드 정물. 왼쪽 45%는 이름 자막이 얹히므로 조용한 면이어야 하고, 오브제는 오른쪽.
function bannerPrompt(): string {
  return [
    "한국 경제·금융 블로그의 상단 타이틀 배너로 쓸 컨셉추얼 스틸라이프 한 컷. 경제지 표지 한 컷처럼.",
    "",
    "구도: 가로로 아주 넓은 화면(3:2로 생성하되 위아래가 잘려 쓰인다 — 중요한 것은 세로 중앙 45% 안에 둔다).",
    "짙은 청회색 석재 상판 위, 화면 오른쪽 절반에 오브제 셋을 나란히: 닫힌 슬레이트 그레이 하드커버 노트 한 권,",
    "그 위에 비스듬히 놓인 브러시드 스틸 확대경, 옆에 세워 둔 얇은 유리판 하나(빛을 굴절시킨다).",
    "**화면 왼쪽 45%는 상판과 긴 그림자만 있는 조용한 면으로 비워 둔다** — 블로그 이름이 그 위에 얹힌다.",
    "오른쪽에서 들어오는 낮은 측광. 그림자가 왼쪽으로 길게 뻗어 빈 면을 채운다.",
    "",
    ...COMMON_RULES,
  ].join("\n");
}

function fontDataUri(file: string): string {
  try {
    return `data:font/otf;base64,${fs.readFileSync(path.join(process.cwd(), "assets", "fonts", file)).toString("base64")}`;
  } catch {
    return "";
  }
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// 왼쪽 정렬 자막. 초안 대표 이미지의 오버레이(하단 스크림)와 달리 배너는 세로가 얕아
// 세로 중앙에 이름, 그 위에 태그라인을 놓고 왼쪽에서 오른쪽으로 옅어지는 스크림을 깐다.
async function composeBanner(raw: Buffer, width: number, height: number): Promise<Buffer> {
  const meta = await sharp(raw).metadata();
  const srcW = meta.width ?? 1536;
  const srcH = meta.height ?? 1024;
  // 세로 중앙 띠를 잘라 목표 비율로 맞춘다.
  const cropH = Math.min(srcH, Math.round((srcW * height) / width));
  const cropTop = Math.round((srcH - cropH) / 2);
  const base = await sharp(raw)
    .extract({ left: 0, top: cropTop, width: srcW, height: cropH })
    .resize(width, height)
    .png()
    .toBuffer();

  const titleUri = fontDataUri("Pretendard-Bold.otf");
  const kickerUri = fontDataUri("Pretendard-SemiBold.otf");
  // 글자 크기는 **폭** 기준이다. 높이 기준으로 하면 16:9 커버에서 글자가 두 배로 커져
  // 오른쪽 오브제(노트·확대경)와 겹친다 — 사진의 빈 면은 폭의 45%로 정해져 있다.
  const titleSize = Math.round(width * 0.062);
  const kickerSize = Math.round(width * 0.023);
  const padX = Math.round(width * 0.055);
  const titleBaseline = Math.round(height * 0.62);
  const kickerBaseline = titleBaseline - Math.round(titleSize * 1.05);
  const ruleY = titleBaseline + Math.round(height * 0.11);
  const ruleW = Math.round(width * 0.045);

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <style>
      ${titleUri ? `@font-face { font-family: 'PretendardTitle'; src: url('${titleUri}') format('opentype'); font-weight: 700; }` : ""}
      ${kickerUri ? `@font-face { font-family: 'PretendardKicker'; src: url('${kickerUri}') format('opentype'); font-weight: 600; }` : ""}
    </style>
    <linearGradient id="scrim" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#0b1118" stop-opacity="0.78"/>
      <stop offset="0.45" stop-color="#0b1118" stop-opacity="0.45"/>
      <stop offset="0.7" stop-color="#0b1118" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${width}" height="${height}" fill="url(#scrim)"/>
  <text x="${padX}" y="${kickerBaseline}" font-family="PretendardKicker, Pretendard, 'Apple SD Gothic Neo', sans-serif" font-weight="600" font-size="${kickerSize}" fill="#dbe6f2" letter-spacing="${Math.round(kickerSize * 0.08)}">${escapeXml(BLOG_TAGLINE)}</text>
  <text x="${padX}" y="${titleBaseline}" font-family="PretendardTitle, Pretendard, 'Apple SD Gothic Neo', sans-serif" font-weight="700" font-size="${titleSize}" fill="#ffffff" letter-spacing="-${Math.round(titleSize * 0.02)}">${escapeXml(BLOG_NAME)}</text>
  <rect x="${padX}" y="${ruleY}" width="${ruleW}" height="${Math.max(2, Math.round(height * 0.008))}" fill="#c9d4e0"/>
</svg>`;
  return sharp(base).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).png().toBuffer();
}

async function generateOrLoad(name: string, prompt: string, size: string, skip: boolean): Promise<Buffer> {
  const rawPath = path.join(RAW_DIR, `${name}.png`);
  if (skip && fs.existsSync(rawPath)) return fs.readFileSync(rawPath);
  console.log(`[brand] ${name} 생성 중 (${size})…`);
  const result = await generateRawWithFallback(prompt, size);
  if (!result) throw new Error("Azure OpenAI 이미지 자격증명이 없습니다(.env.local 확인).");
  console.log(`[brand] ${name} 완료 — 모델 ${result.modelUsed}${result.fallbackFrom ? ` (${result.fallbackFrom} 폴백)` : ""}`);
  fs.writeFileSync(rawPath, result.buffer);
  return result.buffer;
}

async function main() {
  assertBrandConfigured();
  const skip = process.argv.includes("--skip-generate");
  fs.mkdirSync(RAW_DIR, { recursive: true });

  const [profileRaw, bannerRaw] = await Promise.all([
    generateOrLoad("profile", profilePrompt(), "1024x1024", skip),
    generateOrLoad("banner", bannerPrompt(), "1536x1024", skip),
  ]);

  const profile = await sharp(profileRaw).resize(1024, 1024).png().toBuffer();
  fs.writeFileSync(path.join(OUT_DIR, "profile.png"), profile);
  fs.writeFileSync(path.join(OUT_DIR, "title-pc.png"), await composeBanner(bannerRaw, 966, 300));
  fs.writeFileSync(path.join(OUT_DIR, "cover-mobile.png"), await composeBanner(bannerRaw, 1080, 608));

  console.log(`[brand] 저장: ${OUT_DIR}`);
  for (const f of ["profile.png", "title-pc.png", "cover-mobile.png"]) console.log(`  - ${f}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
