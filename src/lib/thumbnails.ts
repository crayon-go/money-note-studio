// 글 1편당 이미지 생성:
//   - 대표 이미지 1장 (sectionIndex = -1) — 제목 텍스트 오버레이 합성
//   - 본문 H2 소제목마다 1장 (sectionIndex = 0..) — "마무리" 섹션 제외
//
// 생성 모델: gpt-image-2 우선, 실패/타임아웃 시 gpt-image-1.5로 폴백.
// 모든 이미지 1024×1024(정사각형) JPEG, sanitizeAiTraces 후처리(메타·비가시워터마크 제거), 가시 워터마크 없음.

import sharp from "sharp";
import fs from "node:fs/promises";
import path from "node:path";
import { applyTitleOverlay } from "./thumbnail-overlay";
import { dataPath } from "./data-path";
import { intSetting } from "./settings";
import type { VisualSceneRole } from "./topic-universe";

const FETCH_TIMEOUT = 30_000;
// gpt-image-1.5: 보통 30~60초/장. 안전 여유 2분.
const AZURE15_TIMEOUT = 120_000;
// gpt-image-2: preview라 큐 폭주 시 5~9분. 10분.
const AZURE2_TIMEOUT = 600_000;

// Azure 이미지 생성 저수준 호출 — prompt를 받아 raw 이미지 버퍼를 반환.
// 자격증명 없으면 null.
async function callAzureImageRaw(
  prompt: string,
  version: "1.5" | "2"
): Promise<{ buffer: Buffer; modelUsed: string } | null> {
  const endpointRaw = process.env.AZURE_OPENAI_ENDPOINT;
  const key = process.env.AZURE_OPENAI_API_KEY;
  if (!endpointRaw || !key) return null;

  const endpoint = endpointRaw.replace(/\/$/, "");
  const isV1 = /\/openai\/v1$/.test(endpoint);
  const apiVersion = process.env.AZURE_OPENAI_API_VERSION ?? "2025-04-01-preview";
  const deployment =
    version === "2"
      ? process.env.AZURE_OPENAI_DEPLOYMENT_2 ?? "gpt-image-2"
      : process.env.AZURE_OPENAI_DEPLOYMENT_15 ??
        process.env.AZURE_OPENAI_DEPLOYMENT ??
        "gpt-image-1.5";

  const timeoutMs = version === "2" ? AZURE2_TIMEOUT : AZURE15_TIMEOUT;

  const baseBody: Record<string, unknown> = {
    prompt,
    n: 1,
    size: "1024x1024",
  };
  if (isV1) baseBody.model = deployment;

  const url = isV1
    ? `${endpoint}/images/generations`
    : `${endpoint}/openai/deployments/${deployment}/images/generations?api-version=${apiVersion}`;

  const body = JSON.stringify(baseBody);

  const MAX_ATTEMPTS = version === "2" ? 1 : 2;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-key": key },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 429 && attempt < MAX_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, 8000));
      continue;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    const data = (await res.json()) as { data?: { b64_json?: string; url?: string }[] };
    const item = data.data?.[0];
    if (!item) throw new Error("응답에 이미지 데이터 없음");

    if (item.b64_json) return { buffer: Buffer.from(item.b64_json, "base64"), modelUsed: deployment };
    if (item.url) {
      const img = await fetch(item.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT) });
      return { buffer: Buffer.from(await img.arrayBuffer()), modelUsed: deployment };
    }
    throw new Error("응답에 b64_json/url 모두 없음");
  }
  return null;
}

// gpt-image-2 우선, 실패/타임아웃 시 gpt-image-1.5로 폴백해 raw 버퍼를 얻는다.
async function generateRawWithFallback(
  prompt: string
): Promise<{ buffer: Buffer; modelUsed: string; fallbackFrom?: string } | null> {
  const primaryModel = process.env.AZURE_OPENAI_DEPLOYMENT_2 ?? "gpt-image-2";
  try {
    const result = await callAzureImageRaw(prompt, "2");
    if (result) return { ...result };
  } catch (e) {
    console.warn("[thumbnails] gpt-image-2 실패, 1.5로 폴백:", e instanceof Error ? e.message : e);
  }
  // 폴백
  const fallback = await callAzureImageRaw(prompt, "1.5");
  return fallback ? { ...fallback, fallbackFrom: primaryModel } : null;
}

// =================================
// 통합 이미지 생성
// =================================
// 대표 이미지(sectionIndex=-1)와 본문 섹션 이미지(0..)를 같은 파이프라인으로 생성한다.
// 대표 이미지는 제목 텍스트 오버레이를 합성한다.

export interface ImageContext {
  draftId: number;
  title: string;
  category: string;
  bodySummary: string;
}

export interface ImageSlotResult {
  sectionIndex: number; // -1 = 대표 이미지
  heading: string; // 대표는 "" (제목은 title 사용)
  status: "done" | "failed";
  imageUrl?: string;
  error?: string;
  modelUsed?: string;
  fallbackFrom?: string;
}

export interface ImageSection {
  sectionIndex: number;
  heading: string;
  sectionSummary?: string;
  sceneRole?: VisualSceneRole;
}

// 이미지 1장 생성. sectionIndex=-1이면 대표 이미지(제목 오버레이), 그 외는 본문 사진.
export async function generateOneImage(
  ctx: ImageContext,
  sectionIndex: number,
  heading: string,
  sectionSummary?: string,
  sceneRole?: VisualSceneRole
): Promise<ImageSlotResult> {
  try {
    const isRepresentative = sectionIndex < 0;
    const prompt = isRepresentative
      ? buildRepresentativePrompt(ctx)
      : buildBodyImagePrompt(ctx, heading, sectionSummary, sceneRole);
    const generated = await generateRawWithFallback(prompt);
    if (!generated) {
      return { sectionIndex, heading, status: "failed", error: "Azure 자격증명 없음 또는 생성 실패" };
    }
    // 비가시 워터마크·메타 제거
    let processed = await sanitizeAiTraces(generated.buffer);
    // 대표 이미지는 제목 텍스트 오버레이 합성
    if (isRepresentative) {
      processed = await applyTitleOverlay(processed, ctx.title);
    }
    const prefix = isRepresentative ? "cover" : `body-${sectionIndex}`;
    const id = `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
    const imageUrl = await saveThumbnailFile(ctx.draftId, id, "jpg", processed);
    return {
      sectionIndex,
      heading,
      status: "done",
      imageUrl,
      modelUsed: generated.modelUsed,
      fallbackFrom: generated.fallbackFrom,
    };
  } catch (e) {
    return {
      sectionIndex,
      heading,
      status: "failed",
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// 대표 이미지를 먼저 생성해 편집 화면에 빠르게 보여준 뒤,
// 본문 섹션 이미지는 제한된 동시성으로 생성해 Azure 큐/타임아웃 영향을 줄인다.
// 실패한 이미지는 같은 파이프라인에서 1회 자동 재시도한다.
export async function* generateImagesStreaming(
  ctx: ImageContext,
  sections: ImageSection[]
): AsyncGenerator<ImageSlotResult> {
  const representative = sections.find((s) => s.sectionIndex === -1);
  if (representative) {
    yield await generateOneImageWithRetry(ctx, representative);
  }

  const bodySections = sections.filter((s) => s.sectionIndex !== -1);
  yield* generateConcurrentImages(ctx, bodySections, getBodyImageConcurrency());
}

async function generateOneImageWithRetry(
  ctx: ImageContext,
  section: ImageSection
): Promise<ImageSlotResult> {
  const first = await generateOneImage(ctx, section.sectionIndex, section.heading, section.sectionSummary, section.sceneRole);
  if (first.status === "done") return first;

  const second = await generateOneImage(ctx, section.sectionIndex, section.heading, section.sectionSummary, section.sceneRole);
  if (second.status === "done") return second;

  return {
    ...second,
    error: [first.error, second.error]
      .filter(Boolean)
      .join(" / 재시도 실패: "),
  };
}

async function* generateConcurrentImages(
  ctx: ImageContext,
  sections: ImageSection[],
  concurrency: number
): AsyncGenerator<ImageSlotResult> {
  let nextIndex = 0;
  const running = new Set<{ promise: Promise<ImageSlotResult> }>();

  const launch = () => {
    while (running.size < concurrency && nextIndex < sections.length) {
      const section = sections[nextIndex++];
      running.add({ promise: generateOneImageWithRetry(ctx, section) });
    }
  };

  launch();
  while (running.size > 0) {
    const settled = await Promise.race(
      [...running].map(async (task) => ({ task, value: await task.promise }))
    );
    running.delete(settled.task);
    yield settled.value;
    launch();
  }
}

// 동시 생성 장수. env(BODY_IMAGE_CONCURRENCY)에서 설정으로 옮겼다 — env는 대시보드에서
// 볼 수도 바꿀 수도 없어 "왜 느린가"를 추적할 방법이 없었다. 경계는 레지스트리(1~8)에 있다.
function getBodyImageConcurrency(): number {
  return intSetting("body_image_concurrency");
}

function compactPromptText(text: string, maxLength = 360): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/:::.*?\n/g, " ")
    .replace(/^#+\s+/gm, " ")
    .replace(/[>*_`\[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

// 카테고리별 시각 방향. **대분류 startsWith로 판정한다** — 하위 이름을 한 글자 손대도
// 조용히 기본 문구로 빠지는 완전 일치 비교를 쓰지 않는다.
// 금융 도메인의 제약: 실물 소재가 없다(기준금리·연말정산을 접사로 찍을 수 없다).
// 그래서 소재를 **서류·화면·공간·상징물**로 잡는다(topic-universe.ts의 sceneRolePool과 같은 전제).
function categoryVisualGuide(category: string): string {
  if (category.startsWith("경제이슈")) {
    if (category.includes("금리") || category.includes("환율")) {
      return "책상 위 신문과 안경, 창가의 커피와 노트, 흐릿한 도심 빌딩 전경처럼 '지표를 확인하는 아침'의 차분한 장면을 쓴다. 화면이나 지면에 숫자·글자가 읽히게 그리지 않는다.";
    }
    return "뉴스를 읽는 손, 접힌 신문, 태블릿을 든 손(화면 내용은 불명확하게), 도심 출근길처럼 경제 소식을 접하는 일상 장면을 쓴다.";
  }
  if (category.startsWith("주식·투자")) {
    return "책상 위 노트와 펜, 창밖을 보며 생각하는 사람, 흐릿한 모니터 불빛처럼 '차분히 판단하는 순간'을 쓴다. 상승 화살표·불꽃·돈다발처럼 과열을 자극하는 소재와 특정 기업 로고·종목명은 절대 넣지 않는다.";
  }
  if (category.startsWith("부동산")) {
    if (category.includes("청약") || category.includes("분양")) {
      return "아파트 단지 외관, 모델하우스 같은 정돈된 실내, 서류와 도장, 달력에 표시된 일정처럼 '준비하고 기다리는 과정'을 쓴다. 특정 단지명·현수막 문구가 읽히게 그리지 않는다.";
    }
    return "아파트 전경, 창밖으로 보이는 주택가, 이삿짐 상자, 계약 서류와 열쇠처럼 주거를 떠올리게 하는 장면을 쓴다.";
  }
  if (category.startsWith("금융·재테크")) {
    if (category.includes("절세") || category.includes("연말정산")) {
      return "서류 더미와 계산기, 형광펜으로 표시한 종이, 달력의 마감일, 노트북 앞에서 정리하는 손처럼 '서류를 챙기는 과정'을 쓴다. 실제 양식이나 숫자가 읽히게 그리지 않는다.";
    }
    return "통장과 카드가 놓인 책상, 저금통과 동전, 계산기와 메모, 스마트폰을 든 손(화면 내용은 불명확하게)처럼 돈을 모으고 관리하는 생활 장면을 쓴다.";
  }
  return "한국 블로그 독자가 익숙하게 느낄 만한, 돈과 계획을 떠올리게 하는 차분한 생활 장면으로 표현한다.";
}

// 이미지 프롬프트의 공통 금지·허용 조항.
// **글자 금지는 절대 유지한다** — 제목은 sharp 오버레이로 합성하므로 이미지 글자와 겹치고,
// AI가 만든 한글은 거의 깨진다.
// **도표는 조건부 허용**으로 완화했다. 금융 글의 자연스러운 시각 언어가 차트인데
// 전면 금지면 매 글이 밋밋해진다. 다만 숫자·라벨이 읽히면 **허위 정보가 되므로**
// (실제로 없는 시세·수익률을 그린 이미지가 된다) 분위기 요소까지만 허용한다.
const IMAGE_TEXT_RULE = "- 글자·숫자·로고·워터마크는 절대 넣지 마. (제목은 따로 합성함)";
const IMAGE_CHART_RULE =
  "- 차트·그래프는 '숫자와 라벨이 읽히지 않는 추상적인 선·막대의 실루엣'까지만 허용한다. 읽히는 수치나 특정 종목명·기업 로고가 들어간 차트는 허위 정보가 되므로 절대 ❌.";

// 대표 이미지 프롬프트 — 글 주제를 대표하는 깨끗한 사진.
// (제목 텍스트는 코드에서 오버레이로 합성하므로 이미지엔 글자 ❌)
export function buildRepresentativePrompt(ctx: ImageContext): string {
  const summary = compactPromptText(ctx.bodySummary, 320);
  return [
    `한국어 경제·금융 블로그의 대표 이미지(썸네일 배경)로 쓸 후킹 있는 사진형 이미지를 만들어줘.`,
    `글 주제: ${ctx.title}`,
    `카테고리: ${ctx.category}`,
    summary ? `본문 요약: ${summary}` : "",
    ``,
    `시각 방향: ${categoryVisualGuide(ctx.category)}`,
    ``,
    `요구사항:`,
    `- 주제를 한눈에 보여주는 선명한 사진 느낌. 일러스트보다 실제 촬영한 블로그 사진처럼.`,
    `- 너무 평범한 정물컷만 만들지 말고, 손·사람·생활 공간·행동이 들어간 장면을 적절히 활용해 시선을 끌어줘.`,
    `- 돈다발·금괴·지폐 뭉치·상승 화살표처럼 투기와 과열을 자극하는 소재는 피한다.`,
    `- 한국 네이버 블로그 독자가 호감 가질 만한 차분하고 정돈된 분위기.`,
    IMAGE_TEXT_RULE,
    IMAGE_CHART_RULE,
    `- 이미지 전체를 자연스러운 사진으로 채워줘. 하단에 빈 단색 영역이나 자막용 여백을 만들지 마.`,
  ].filter(Boolean).join("\n");
}

// 본문 섹션 이미지 프롬프트 — 글·소제목 맥락에 맞는 자연스러운 사진형 이미지.
//
// `sceneRole`은 청사진(`visualPlan.sceneRolePool`)이 섹션마다 배정한 촬영 지시다.
// **이 값이 없으면 실측한 결과가 이렇다**: 본문 5장이 전부 "창가 책상 + 신문 + 안경 +
// 커피 + 노트 + 펜"으로 같은 사진이 됐다. 카테고리 가이드(`categoryVisualGuide`)는
// 카테고리 단위라 섹션 5개에 같은 문장을 주고, 소제목만으로는 모델이 구도를 바꾸지
// 않는다("섹션마다 다르게"라는 지시는 각 호출이 독립이라 서로를 볼 수 없어 무력하다).
// 그래서 거리감(shotType)·피사체(subject)·행동(action)을 **호출별로 다르게** 명시한다.
//
// role이 없어도 던지지 않는 이유: 청사진이 없는 초안(수동 작성·구버전)도 이미지가 필요하고,
// 그 경우 카테고리 가이드만으로도 사진 자체는 나온다. 다양성만 잃는다.
export function buildBodyImagePrompt(
  ctx: ImageContext,
  heading: string,
  sectionSummary?: string,
  sceneRole?: VisualSceneRole
): string {
  const summary = compactPromptText(ctx.bodySummary, 260);
  const section = compactPromptText(sectionSummary ?? "", 260);
  return [
    `한국어 경제·금융 블로그 본문에 들어갈 사진형 이미지를 만들어줘.`,
    `글 주제: ${ctx.title}`,
    `카테고리: ${ctx.category}`,
    `이 이미지가 들어갈 소제목(섹션): ${heading}`,
    section ? `섹션 내용 요약: ${section}` : "",
    summary ? `전체 글 맥락: ${summary}` : "",
    ``,
    `시각 방향: ${categoryVisualGuide(ctx.category)}`,
    ...(sceneRole ? [
      ``,
      `이 컷의 역할: ${sceneRole.role}`,
      `- 촬영 거리·구도: ${sceneRole.shotType} (${SHOT_TYPE_GUIDE[sceneRole.shotType] ?? "역할에 맞는 구도로 잡는다"})`,
      `- 중심 피사체: ${sceneRole.subject}`,
      `- 담아야 할 행동·상황: ${sceneRole.action}`,
      `**위 세 줄은 이 컷의 필수 조건이다.** 같은 글의 다른 컷과 구도·피사체가 겹치면 안 된다.`,
    ] : []),
    ``,
    `요구사항:`,
    `- 해당 소제목의 핵심 상황을 자연스럽게 보여주는 실제 사진 느낌.`,
    `- 대표 이미지와 똑같은 구도를 반복하지 말고, 섹션마다 다른 장면/거리감/소품을 사용해줘.`,
    `- 손, 사람, 책상과 서류, 통장·카드, 계산기, 노트와 펜, 창가, 스마트폰 화면(내용은 불명확하게), 은행·창구 느낌의 공간, 아파트 외관 등을 맥락에 맞게 적절히 활용한다.`,
    `- 돈다발·금괴·상승 화살표·수익 인증 느낌의 화면처럼 투기를 자극하는 소재는 피한다.`,
    IMAGE_TEXT_RULE,
    IMAGE_CHART_RULE,
    `- 밝고 정돈된 분위기, 모바일 블로그 본문에 어울리는 톤.`,
  ].filter(Boolean).join("\n");
}

// `shotType` 토큰을 실제 촬영 지시로 풀어 준다. 영어 토큰만 던지면 모델이 무시하거나
// 제멋대로 해석해서 결국 같은 아이레벨 책상 사진으로 수렴한다(실측).
//
// 키는 `topic-universe.ts`의 `buildVisualPlan()`이 만드는 shotType과 맞춘다. 빠진 키는
// 던지지 않고 일반 문구로 폴백한다 — 구도 지시 하나가 빠져도 사진은 나오고, 여기서
// 던지면 이미지 생성 전체가 실패해 손실이 더 크다. 다만 다양성을 잃으므로 테스트로 고정한다.
// (export하는 이유는 그 테스트 하나다. 런타임 소비자는 buildBodyImagePrompt뿐이다.)
export const SHOT_TYPE_GUIDE: Readonly<Record<string, string>> = {
  "environment-wide": "공간 전체가 보이는 넓은 앵글. 피사체는 화면의 일부이고 배경이 상황을 설명한다",
  "close-up": "손이나 물건 하나로 화면을 채우는 접사. 배경은 흐리게",
  overhead: "책상 위를 위에서 수직으로 내려다본 플랫레이 구도",
  "split-view": "화면을 좌우로 나눠 두 대상을 나란히 놓은 대조 구도",
  medium: "사람 상반신이나 물건 전체가 들어가는 중간 거리",
  "medium-close": "손과 화면·서류가 함께 잡히는 가까운 중간 거리",
  "top-down": "종이·메모를 정면 위에서 내려다본 구도. 화면이 지면으로 가득 찬다",
  "hero-wide": "주제를 한 장면으로 압축한 넓고 인상적인 앵글",
};

async function saveThumbnailFile(
  draftId: number,
  id: string,
  ext: "png" | "jpg",
  buf: Buffer
): Promise<string> {
  const safeId = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const dir = dataPath("thumbnails", String(draftId));
  await fs.mkdir(dir, { recursive: true });
  const fileName = `${safeId}.${ext}`;
  await fs.writeFile(path.join(dir, fileName), buf);
  return `/api/drafts/${draftId}/thumbnails/images/${fileName}`;
}

// =================================
// AI 흔적 제거 — Azure(gpt-image-1.5/2) 결과물에만 적용
// =================================
// 목적:
//   - C2PA / EXIF 메타데이터 제거 (provider 표기 + IPTC + XMP)
//   - 비가시 워터마크(SynthID, StableSignature 등)가 의존하는 LSB·주파수 신호 깨기
//
// 네이버가 AI 생성 이미지를 어떻게 감지하는지는 비공개지만, 알려진 신호는
// (1) 메타데이터의 C2PA "Generator" 필드, (2) DCT 계수에 박힌 비가시 워터마크,
// (3) 픽셀 통계의 일관된 패턴이다. 다음 처리로 모두 흔든다:
//
//   1) raw → sharp 디코드 (default로 metadata strip)
//   2) ±1px jitter resample — 서브픽셀 정렬 깨기 (DCT 블록 정렬도 1픽셀 어긋남)
//   3) 약한 가우시안 블러 → 약한 샤프닝 — 고주파 워터마크 신호 흔들기
//   4) ±1.5% 밝기/채도 modulate — 픽셀 통계 미세 변동
//   5) mozjpeg quality 88~91 랜덤 + chromaSubsampling 4:2:0 — 1차 양자화
//   6) 다시 디코드 → mozjpeg 다시 인코드 — 2차 round-trip으로 LSB 신호 완전 손실
//
// 시각 품질 손실은 거의 없는 수준 (사람 눈으로 차이 ❌, JPEG 1회 더 거치는 정도).
async function sanitizeAiTraces(input: Buffer): Promise<Buffer> {
  const meta = await sharp(input).metadata();
  const w = meta.width ?? 1024;
  const h = meta.height ?? 1024;

  // 매 호출마다 다른 jitter 값 — 같은 시드를 두 번 만나지 않게.
  const jitterX = Math.random() < 0.5 ? -1 : 1;
  const jitterY = Math.random() < 0.5 ? -1 : 1;
  const blurSigma = 0.4 + Math.random() * 0.2; // 0.4~0.6
  const sharpenSigma = 0.5 + Math.random() * 0.3; // 0.5~0.8
  const brightnessFactor = 0.985 + Math.random() * 0.03; // 0.985~1.015
  const saturationFactor = 0.985 + Math.random() * 0.03; // 0.985~1.015
  const quality1 = 88 + Math.floor(Math.random() * 4); // 88~91
  const quality2 = 88 + Math.floor(Math.random() * 4); // 88~91

  // 1차 패스: resample + blur+sharpen + modulate + jpeg encode
  const pass1 = await sharp(input, { failOn: "none" })
    // 명시적으로 EXIF/IPTC/XMP/ICC 모두 strip — 기본도 그렇지만 안전하게 .keepIccProfile() 호출 ❌
    .resize(w + jitterX, h + jitterY, {
      fit: "fill",
      kernel: "lanczos3",
    })
    .resize(w, h, { fit: "fill", kernel: "lanczos3" })
    .blur(blurSigma)
    .sharpen({ sigma: sharpenSigma })
    .modulate({
      brightness: brightnessFactor,
      saturation: saturationFactor,
    })
    .jpeg({
      quality: quality1,
      mozjpeg: true,
      chromaSubsampling: "4:2:0",
      progressive: true,
    })
    .toBuffer();

  // 2차 패스: 다시 디코드 → 인코드. JPEG round-trip으로 LSB·고주파 잔여 신호 손실.
  const pass2 = await sharp(pass1, { failOn: "none" })
    .jpeg({
      quality: quality2,
      mozjpeg: true,
      chromaSubsampling: "4:2:0",
      progressive: true,
    })
    .toBuffer();

  return pass2;
}
