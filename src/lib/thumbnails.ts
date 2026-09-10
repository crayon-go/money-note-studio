// 글 1편당 이미지 생성:
//   - 대표 이미지 1장 (sectionIndex = -1) — 정사각 + 제목 자막 합성
//   - 본문 이미지 (sectionIndex = 0..) — 와이드 3:2, 자막 없음
//
// 생성 모델: gpt-image-2 우선, 실패/타임아웃 시 gpt-image-1.5로 폴백.
// JPEG 출력, sanitizeAiTraces 후처리(메타·비가시워터마크 제거), 가시 워터마크 없음.

import sharp from "sharp";
import fs from "node:fs/promises";
import path from "node:path";
import { applyTitleOverlay, coverKickerLabel } from "./thumbnail-overlay";
import { dataPath } from "./data-path";
import { intSetting } from "./settings";
import type { VisualSceneRole } from "./topic-universe";

const FETCH_TIMEOUT = 30_000;
// gpt-image-1.5: 보통 30~60초/장. 안전 여유 2분.
const AZURE15_TIMEOUT = 120_000;
// gpt-image-2: preview라 큐 폭주 시 5~9분. 10분.
const AZURE2_TIMEOUT = 600_000;

// 이미지 크기 — 대표와 본문이 **다르다**.
//
// 대표 1024×1024(정사각): 네이버 대표이미지·검색 썸네일이 정사각으로 센터 크롭된다.
// 와이드로 만들면 좌우가 잘려 자막의 첫 글자·끝 글자가 사라진다. 그래서 자막이 얹히는
// 이 한 장만 정사각으로 남긴다.
//
// 본문 1536×1024(3:2): 네이버 본문 폭(약 693px)에서 와이드가 기사 사진처럼 읽히고
// 스크롤도 짧다. 정사각 이미지가 다섯 장 연달아 오는 배치 자체가 생활정보 블로그의
// 표식이라, 결을 바꾸는 데 프롬프트만큼 크게 작용한다.
const REPRESENTATIVE_SIZE = "1024x1024";
const BODY_SIZE = "1536x1024";

// export하는 이유는 테스트 하나다. 런타임 소비자는 generateOneImage뿐이다.
export function imageSizeFor(sectionIndex: number): string {
  return sectionIndex < 0 ? REPRESENTATIVE_SIZE : BODY_SIZE;
}

// Azure 이미지 생성 저수준 호출 — prompt를 받아 raw 이미지 버퍼를 반환.
// 자격증명 없으면 null.
async function callAzureImageRaw(
  prompt: string,
  version: "1.5" | "2",
  size: string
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
    size,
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
//
// export하는 이유는 `scripts/brand-assets.ts`(프로필·배너 생성) 하나다. 초안 이미지 경로의
// 런타임 소비자는 여전히 generateOneImage뿐이다 — 프롬프트 규칙(글자 금지·클리셰 금지)은
// 호출부가 각자 지킨다.
export async function generateRawWithFallback(
  prompt: string,
  size: string
): Promise<{ buffer: Buffer; modelUsed: string; fallbackFrom?: string } | null> {
  const primaryModel = process.env.AZURE_OPENAI_DEPLOYMENT_2 ?? "gpt-image-2";
  try {
    const result = await callAzureImageRaw(prompt, "2", size);
    if (result) return { ...result };
  } catch (e) {
    console.warn("[thumbnails] gpt-image-2 실패, 1.5로 폴백:", e instanceof Error ? e.message : e);
  }
  // 폴백
  const fallback = await callAzureImageRaw(prompt, "1.5", size);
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
    const generated = await generateRawWithFallback(prompt, imageSizeFor(sectionIndex));
    if (!generated) {
      return { sectionIndex, heading, status: "failed", error: "Azure 자격증명 없음 또는 생성 실패" };
    }
    // 비가시 워터마크·메타 제거
    let processed = await sanitizeAiTraces(generated.buffer);
    // 대표 이미지만 제목 자막을 합성한다(카테고리는 키커 라벨로 들어간다).
    if (isRepresentative) {
      processed = await applyTitleOverlay(processed, ctx.title, coverKickerLabel(ctx.category));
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

// 모든 이미지가 공유하는 시각 정체성 — 대표와 본문이 이 여섯 줄을 함께 받는다.
//
// **2026-08-23 전면 교체.** 이전 프롬프트는 복제 원본(생활건강 블로그 스튜디오)의 골격에
// 카테고리 문구만 갈아 끼운 것이었고, 그 문구들이 전부 "원목 책상·화분·니트·커피·플랫레이"를
// 지시했다. 결과는 카테고리와 무관하게 같은 생활정보 블로그 스톡사진이었다(초안 46 실측:
// 본문 이미지가 서로 다른 촬영 지시를 받았는데도 같은 방에서 찍은 것처럼 나왔다).
//
// 장르를 고르는 것이 소재를 고르는 것보다 크게 작용한다. 그래서 룩·색·빛·렌즈·질감·사람을
// 여기서 한 번에 못 박고, 카테고리 가이드는 그 안에서 소재만 고른다.
const VISUAL_IDENTITY: readonly string[] = [
  "룩: 경제지·금융 리포트에 실리는 편집 사진(editorial finance photography). 밝고 친근한 생활정보 스톡사진 ❌.",
  "색: 차가운 중성 팔레트 — 먹색, 청회색, 오프화이트, 금속과 유리의 은색. 채도는 낮게 유지하고 한 화면에 색 계열은 둘까지.",
  "빛: 방향이 뚜렷한 자연광이나 창을 통한 측광. 그림자를 지우지 말고 남긴다. 노란 실내등의 따뜻한 홈 조명 ❌.",
  "렌즈: 35mm 또는 85mm 단렌즈 감각. 얕은 심도와 정직한 원근. 과장된 광각·어안 ❌.",
  "질감: 유리·금속·석재·인쇄물·직물의 결이 보이게. 미세한 필름 그레인 정도는 허용.",
  "사람: 손, 어깨, 실루엣, 초점 밖의 통행인까지만. 카메라를 보고 웃는 모델 ❌, 알아볼 수 있는 얼굴 ❌.",
];

// 카테고리별 소재. **대분류 startsWith로 판정한다** — 하위 이름을 한 글자 손대도
// 조용히 기본 문구로 빠지는 완전 일치 비교를 쓰지 않는다.
//
// 금융 도메인의 제약은 그대로다: 실물 소재가 없다(기준금리·연말정산을 접사로 찍을 수 없다).
// 바뀐 것은 그 빈자리를 무엇으로 채우느냐다. 이전에는 **집 안의 생활 소품**으로 채웠고,
// 지금은 **금융이 실제로 벌어지는 장소(다큐멘터리)와 형태로 압축한 정물(컨셉추얼)**로 채운다.
//
// 두 결을 나눠 두는 이유: 대표와 본문이 같은 장르면 한 글의 사진 여섯 장이 다시 한 덩어리로
// 보인다. 대표는 표지처럼(정물), 본문은 기사 사진처럼(현장) 간다.
interface CategoryVisual {
  documentary: string;
  concept: string;
}

function categoryVisual(category: string): CategoryVisual {
  if (category.startsWith("경제이슈")) {
    if (category.includes("금리") || category.includes("환율")) {
      return {
        documentary:
          "중앙은행과 금융가의 건축 — 석재 기둥과 유리 파사드, 고층 빌딩 유리에 비친 흐린 하늘, 이른 아침 딜링룸의 빈 의자와 모니터 뒷면, 전광판 앞을 지나는 사람들의 실루엣(글자는 초점 밖으로 흘린다).",
        concept:
          "무채색 배경 위 계단형 콘크리트 블록, 기울어진 면 위에서 균형을 잡는 금속 구, 한쪽으로 기운 저울추 — 방향이 바뀌는 순간을 형태와 그림자로만 보여준다.",
      };
    }
    return {
      documentary:
        "브리핑룸의 빈 연단과 마이크, 정부청사 복도의 긴 직선, 인쇄된 신문 지면의 매크로(글자는 초점 밖), 회의실 유리벽에 겹쳐 비친 사람 그림자.",
      concept:
        "오프화이트 배경 위 접힌 인쇄물과 그 그림자, 단면이 보이게 겹쳐 놓은 종이 층 — 소식이 쌓이는 구조를 형태로만.",
    };
  }
  if (category.startsWith("주식·투자")) {
    if (category.includes("배당") || category.includes("연금")) {
      return {
        documentary:
          "블라인드 그림자가 진 창가, 오래된 서류함의 금속 손잡이, 서류 봉투와 도장의 매크로, 사람 없는 은행 상담석의 의자 두 개.",
        concept:
          "짙은 회색 배경 위 일정한 간격으로 놓인 금속 원판과 반복되는 그림자 — 같은 간격으로 되돌아오는 것을 형태로만.",
      };
    }
    return {
      documentary:
        "증권사 로비의 대리석과 유리, 모니터 뒷면과 정리된 케이블, 창유리에 겹쳐 비친 도심, 어두운 사무실에서 키보드 위에 놓인 손(화면은 프레임 밖).",
      concept:
        "짙은 회색 배경 위 겹쳐 세운 유리판, 멈춰 있는 진자, 쌓다가 멈춘 금속 블록 — 판단이 갈리는 지점을 형태로만. 특정 기업 로고·종목명 ❌.",
    };
  }
  if (category.startsWith("부동산")) {
    if (category.includes("청약") || category.includes("분양")) {
      return {
        documentary:
          "아파트 단지를 올려다본 로우앵글, 공사 크레인과 비계의 선, 분양 사무소 유리문에 비친 반사(문구는 읽히지 않게), 축소 모형의 단면과 조명.",
        concept:
          "무채색 배경 위 쌓아 올린 콘크리트 큐브와 긴 그림자, 창 격자 모양으로 뚫린 금속판 — 순서를 기다리는 구조를 형태로만.",
      };
    }
    return {
      documentary:
        "주택가 위로 트인 스카이라인, 재개발 구역의 가림막과 철제 담장, 도어록과 열쇠의 매크로, 이사 나간 빈 방의 바닥과 벽에 남은 자국.",
      concept:
        "회색 면 위에 세운 건물 실루엣 블록과 겹친 유리판에 비친 격자 — 시세의 층을 형태로만.",
    };
  }
  if (category.startsWith("금융·재테크")) {
    if (category.includes("절세") || category.includes("연말정산")) {
      return {
        documentary:
          "서류 봉투와 클립·스테이플러의 매크로, 라벨 없는 파일 캐비닛 서랍, 세무서 민원 창구의 빈 대기 의자, 프린터에서 밀려 나오는 종이의 단면.",
        concept:
          "오프화이트 배경 위 정확히 겹친 종이 다발과 접힌 자리에 생긴 그림자, 클립으로 물린 서류 뭉치 — 챙길 것과 놓친 것을 형태로만.",
      };
    }
    return {
      documentary:
        "은행 창구의 번호표 발행기와 유리 파티션, ATM 코너의 금속 패널과 반사, 카드 표면 엠보싱의 매크로, 사람 없는 상담 부스.",
      concept:
        "짙은 회색 배경 위 층을 이룬 금속 원판, 굵기가 다른 두 개의 원기둥 — 조건 차이를 형태로만.",
    };
  }
  return {
    documentary:
      "도심 금융가의 건축과 공공 공간, 인쇄물·금속·유리의 질감, 사람은 실루엣이나 손까지만 들어간 현장 컷.",
    concept: "무채색 배경 위 기하 오브제 한두 개와 방향광이 만든 긴 그림자.",
  };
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
// 투기 자극 금지 — 유사투자자문 소지를 피하는 톤이 이미지에도 걸린다.
const IMAGE_SPECULATION_RULE =
  "- 돈다발·금괴·지폐 뭉치·상승 화살표·수익 인증 화면처럼 투기와 과열을 자극하는 소재는 ❌.";
// 되돌아가기 금지 목록. 이 줄이 없으면 모델은 "경제·금융 블로그"라는 말만 보고 학습 분포의
// 중앙값(따뜻한 원목 책상 위 생활 소품)으로 되돌아간다 — 실측한 실패 양상이 정확히 그것이다.
const IMAGE_CLICHE_RULE =
  "- 다음 소재는 전부 ❌: 원목 책상, 화분과 관엽식물, 니트 스웨터, 머그컵과 커피, 포스트잇, 손글씨 노트와 펜, 돼지 저금통, 동전 더미, 따뜻한 원목 위 플랫레이 정물, 파스텔 톤, 홈카페 분위기.";

function visualIdentityBlock(): string[] {
  return [`시각 정체성(모든 컷 공통):`, ...VISUAL_IDENTITY.map((line) => `- ${line}`)];
}

// 대표 이미지 프롬프트 — 표지 한 컷. **컨셉추얼 스틸라이프**로 간다.
//
// 본문(현장 다큐멘터리)과 결을 나누는 이유는 categoryVisual의 주석에 있다. 여기서 중요한
// 조항은 **하단 1/3을 조용히 비우라는 요구**다. 이전 프롬프트는 정반대를 지시했다
// ("하단에 빈 단색 영역이나 자막용 여백을 만들지 마") — 그때는 하단 절반을 불투명 검정
// 박스로 덮었으니 사진이 무엇이든 상관없었다. 새 자막은 그라디언트 스크림이라 사진이
// 그대로 비친다. 아래쪽이 복잡하면 흰 글자가 디테일에 섞여 읽히지 않는다.
export function buildRepresentativePrompt(ctx: ImageContext): string {
  const summary = compactPromptText(ctx.bodySummary, 320);
  const visual = categoryVisual(ctx.category);
  return [
    `한국어 경제·금융 블로그의 대표 이미지로 쓸 사진을 만들어줘. 경제지 표지의 한 컷처럼.`,
    `글 주제: ${ctx.title}`,
    `카테고리: ${ctx.category}`,
    summary ? `본문 요약: ${summary}` : "",
    ``,
    ...visualIdentityBlock(),
    ``,
    `이 컷의 방향(컨셉추얼 스틸라이프): ${visual.concept}`,
    ``,
    `요구사항:`,
    `- 단색이거나 아주 단순한 배경 위에 오브제 한두 개. 방향광이 만든 긴 그림자가 화면의 절반을 설명한다.`,
    `- 주제를 설명하려 들지 말고 한 형태로 압축한다. 소재가 늘어나면 그 순간 스톡사진이 된다.`,
    `- **화면 아래 1/3은 조용하게 비워 둔다** — 제목 자막이 그 위에 얹힌다. 어두운 면·그림자·단순한 바닥이면 좋고, 중요한 오브제와 복잡한 디테일은 위쪽 2/3에 둔다.`,
    `- 정사각 구도. 액자 테두리·비네팅·콜라주 ❌.`,
    IMAGE_TEXT_RULE,
    IMAGE_CHART_RULE,
    IMAGE_SPECULATION_RULE,
    IMAGE_CLICHE_RULE,
  ].filter(Boolean).join("\n");
}

// 본문 이미지 프롬프트 — 기사에 딸린 편집 사진. **현장 다큐멘터리**로 간다.
//
// `sceneRole`은 청사진(`visualPlan.sceneRolePool`)이 슬롯마다 배정한 촬영 지시다.
// **이 값이 없으면 실측한 결과가 이렇다**: 본문 5장이 전부 같은 사진이 됐다. 카테고리
// 가이드(`categoryVisual`)는 카테고리 단위라 슬롯 5개에 같은 문장을 주고, 프롬프트 안의
// "섹션마다 다르게"는 각 호출이 독립이라 서로를 볼 수 없어 무력하다. 그래서 거리감
// (shotType)·피사체(subject)·행동(action)을 **호출별로 다르게** 명시한다.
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
  const visual = categoryVisual(ctx.category);
  return [
    `한국어 경제·금융 블로그 본문에 들어갈 사진을 만들어줘. 기사에 딸린 편집 사진처럼.`,
    `글 주제: ${ctx.title}`,
    `카테고리: ${ctx.category}`,
    `이 이미지가 들어갈 대목: ${heading}`,
    section ? `섹션 내용 요약: ${section}` : "",
    summary ? `전체 글 맥락: ${summary}` : "",
    ``,
    ...visualIdentityBlock(),
    ``,
    `이 컷의 방향(현장 다큐멘터리): ${visual.documentary}`,
    ...(sceneRole ? [
      ``,
      `이 컷의 역할: ${sceneRole.role}`,
      `- 촬영 거리·구도: ${sceneRole.shotType} (${SHOT_TYPE_GUIDE[sceneRole.shotType] ?? "역할에 맞는 구도로 잡는다"})`,
      `- 중심 피사체: ${sceneRole.subject}`,
      `- 담아야 할 행동·상황: ${sceneRole.action}`,
      `**위 세 줄은 이 컷의 필수 조건이다.** 같은 글의 다른 컷과 장소·소재·거리감이 겹치면 안 된다.`,
    ] : []),
    ``,
    `요구사항:`,
    `- 가로로 넓은 3:2 프레임을 꽉 쓴다. 여백·액자 테두리·분할 콜라주 ❌.`,
    `- 실제 장소에서 찍은 한 컷. 대표 이미지의 스튜디오 정물과 같은 결이 되면 안 된다.`,
    `- **장소와 피사체는 위 "섹션 내용 요약"에서 고른다.** 그 대목이 은행 창구를 말하면 창구, 아파트 단지를 말하면 단지, 세무 서류를 말하면 서류다. 아래 카테고리 소재 목록은 후보일 뿐이고, 섹션 내용과 무관한 소재(예: 대출 규제 글에 인터폰·재개발 가림막)를 고르지 않는다.`,
    `- 이 대목이 다루는 상황이 어디에서 벌어지는지를 장소로 보여준다. 설명용 소품을 늘어놓지 않는다.`,
    IMAGE_TEXT_RULE,
    IMAGE_CHART_RULE,
    IMAGE_SPECULATION_RULE,
    IMAGE_CLICHE_RULE,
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
  // 현재 청사진이 만드는 토큰
  "environment-wide": "공간 전체가 보이는 넓은 앵글. 피사체는 화면의 일부이고 건축과 배경이 상황을 설명한다",
  "macro-texture": "재질의 결이 보일 만큼 바짝 붙은 접사. 인쇄물·금속·유리의 표면이 주인공이고 배경은 완전히 흐리다",
  "over-shoulder": "어깨 뒤에서 넘겨다본 앵글. 사람은 뒷모습이나 어깨까지만 들어가고 시선이 향하는 쪽이 화면에 보인다",
  "split-view": "화면을 좌우로 나눠 두 구조물을 나란히 놓은 대조 구도",
  reflection: "유리·금속·물에 비친 상으로 대상을 보여주는 반사 구도. 실물과 반사가 겹친다",
  "low-key": "그림자가 화면의 대부분을 차지하는 어두운 조명. 빛이 닿는 한 부분만 드러난다",
  "low-angle": "아래에서 위로 올려다본 앵글. 수직선이 위로 모여 규모가 커 보인다",
  "hero-still-life": "단색 배경 위 오브제 한두 개와 긴 그림자로 주제를 압축한 스튜디오 정물",

  // 구버전 청사진(DB에 이미 저장된 것)이 만든 토큰. **지우면 그 초안만 조용히 일반 구도로
  // 폴백한다** — 사진은 나오므로 오류도 로그도 없다. 문구는 새 시각 정체성에 맞게 다시 썼다.
  "close-up": "물건 하나로 화면을 채우는 접사. 배경은 흐리게",
  overhead: "위에서 수직으로 내려다본 구도. 원목 위 플랫레이가 아니라 금속·석재·콘크리트 면 위에서",
  medium: "사람 상반신이나 구조물 전체가 들어가는 중간 거리",
  "medium-close": "손과 서류·단말이 함께 잡히는 가까운 중간 거리",
  "top-down": "인쇄물을 정면 위에서 내려다본 구도. 화면이 지면으로 가득 찬다",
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
  // 블러 하한을 0.4→0.35, 화질을 88~91→90~93으로 조정했다(2026-08-23). 새 시각 정체성이
  // 질감("유리·금속·인쇄물의 결이 보이게")을 요구하는데 이전 값은 그 결을 눌렀다.
  // **여섯 단계는 그대로 둔다** — 줄인 것은 강도뿐이고, LSB·고주파 신호를 실제로 지우는
  // 것은 아래 2회 JPEG 라운드트립이다.
  const blurSigma = 0.35 + Math.random() * 0.15; // 0.35~0.5
  const sharpenSigma = 0.5 + Math.random() * 0.3; // 0.5~0.8
  const brightnessFactor = 0.985 + Math.random() * 0.03; // 0.985~1.015
  const saturationFactor = 0.985 + Math.random() * 0.03; // 0.985~1.015
  const quality1 = 90 + Math.floor(Math.random() * 4); // 90~93
  const quality2 = 90 + Math.floor(Math.random() * 4); // 90~93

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
