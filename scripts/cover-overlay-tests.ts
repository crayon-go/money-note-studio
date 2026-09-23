import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { mock } from "node:test";
import sharp from "sharp";
import { applyTitleOverlay, assertTitleOverlayReady, buildThumbnailTitleLines, coverKickerLabel } from "../src/lib/thumbnail-overlay";

// Sharp/Pango는 실제로 실행하며 입출력만 추적한다. 전역 대역 때문에 직렬로 호출한다.
export async function runCoverOverlayTests(): Promise<void> {
  const originalFetch = globalThis.fetch;
  const envKeys = ["AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY"] as const;
  const originalEnv = envKeys.map((name) => [name, process.env[name]] as const);
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error("오프라인 자막 테스트에서 네트워크 호출 금지");
  };
  try {
    const normalize = (title: string) => title.replace(/\s+/g, " ").trim();
    const segmenter = new Intl.Segmenter("ko", { granularity: "grapheme" });
    const titles = [
      "금리는 안 내린다",
      "ISA·ETF의 1,250만원, 연 3.5%와 0.25%p 차이는? 세금은 줄지 않는다!",
      "<b>예금</b> & \"ETF\": 12개월·20년, 1억원의 조건은 같지 않다. " +
        "중도해지할때우대금리를받지못하는경우와가입자가확인해야할예외조건까지",
    ];
    const numericSpans = ["-0.25%p", "−0.25%p", "+0.25%p", "1,000만 원", "- 3.5 %", "− 3.5 %", "+ 0.25 %p"];
    const signedTitle = "금리는 -0.25%p·−0.25%p, 가산금리는 +0.25%p이고 한도는 1,000만 원이다";
    const hanjaTitle = "美中 금리와 日韓의 株·債·稅, ETF·₩·㎡ 조건은 같지 않다";
    const graphemeTitle = "금리 e\u0301와 ETF 👨‍👩‍👧‍👦의 3.5%는 같지 않다".repeat(3);
    const lineCases = [...titles, "", " \t\n ", "  예금의\n\t금리와   세금은 다르다  ",
      "가입자의조건과우대금리가같지않으며해지할때이자를받지못할수있다".repeat(8),
      graphemeTitle, signedTitle, hanjaTitle,
      "2026년 12개월 1,250만원 3.5% 0.25%p 25bp 84㎡ 20평 2배의 조건",
      ...numericSpans.map((span) => `금융상품한도${span}부터적용되는조건은아니다`),
    ];
    function assertPreservedLines(title: string, lines: string[]) {
      const text = normalize(title);
      assert.ok(lines.length >= 1 && lines.length <= 4);
      assert.equal(lines.join(""), text, "공백 정규화 외에는 조사·부정·문장부호·마크업까지 보존한다.");
      for (const span of numericSpans) {
        if (text.includes(span)) assert.ok(lines.some((line) => line.includes(span)), `${span}의 부호·숫자·띄어 쓴 단위를 한 줄에 보존한다.`);
      }
      const boundaries = new Set(Array.from(segmenter.segment(text), (part) => part.index));
      boundaries.add(text.length);
      let end = 0;
      for (const line of lines) {
        if (text) assert.ok(line.trim());
        end += line.length;
        assert.ok(boundaries.has(end), "줄바꿈은 결합 문자·한글 자모·ZWJ 묶음을 자르지 않는다.");
        for (const match of text.matchAll(/\d[\d,.]*(?:%p?|bp|만원|억원|개월|년|㎡|평|배)/gu)) {
          assert.ok(end <= match.index || end >= match.index + match[0].length, `${match[0]}의 숫자와 단위를 분리하지 않는다.`);
        }
      }
    }
    for (const title of lineCases) {
      const lines = buildThumbnailTitleLines(title);
      assertPreservedLines(title, lines);
      assert.deepEqual(buildThumbnailTitleLines(title), lines);
    }
    for (const count of [1, 2, 3, 4]) {
      const lines = buildThumbnailTitleLines(Array(count * 3).fill("가나다").join(" "));
      assert.equal(lines.length, count);
      const lengths = lines.map((line) => line.trim().length);
      assert.ok(Math.max(...lengths) - Math.min(...lengths) <= 1, "균등한 어절은 균형 있게 배치한다.");
    }
    assert.equal(coverKickerLabel("금융·재테크::예적금·파킹통장 (ISA/ETF)"), "예적금·파킹통장 (ISA/ETF)");
    assert.equal(coverKickerLabel(undefined), "");

    await assertTitleOverlayReady();
    const width = 1024;
    const height = 1024;
    const pad = Math.round(width * 0.065);
    const jpegOptions = { quality: 92, mozjpeg: true, chromaSubsampling: "4:4:4", progressive: true } as const;
    const black = await sharp({ create: { width, height, channels: 3, background: "black" } }).png().toBuffer();
    const white = await sharp({ create: { width, height, channels: 3, background: "white" } }).png().toBuffer();
    type TextRequest = { text: string; weight: string; size: number };
    type Raster = { data: Buffer; info: sharp.OutputInfo };
    async function tracedOverlay(title: string, kicker = "", reject?: (request: TextRequest) => unknown) {
      const prototype = Object.getPrototypeOf(sharp()) as sharp.Sharp;
      const originalToBuffer = prototype.toBuffer;
      const originalComposite = prototype.composite;
      const requests: TextRequest[] = [];
      const rasters = new Map<Buffer, TextRequest & { info: sharp.OutputInfo }>();
      const composites: sharp.OverlayOptions[][] = [];
      const pending: Promise<unknown>[] = [];
      // Sharp의 정규화된 Pango 입력만 읽는다. 실제 래스터와 composite는 대역으로 만들지 않는다.
      const toBuffer = mock.method(prototype, "toBuffer", function (this: sharp.Sharp, ...args: unknown[]) {
        const input = (this as sharp.Sharp & { options: { input: {
          textValue?: string; textFont?: string; textFontfile?: string;
          textWidth?: number; textHeight?: number; textDpi?: number; textWrap?: string;
        } } }).options.input;
        if (input.textValue === undefined) return Reflect.apply(originalToBuffer, this, args);
        const markup = input.textValue.match(/^<span foreground="#ffffff">([\s\S]*)<\/span>$/);
        const font = input.textFont?.match(/^Pretendard (Bold|SemiBold) (\d+)$/);
        assert.ok(markup && font, "실제 Pango 요청의 글자색·패밀리·굵기를 확인한다.");
        assert.doesNotMatch(markup[1], /[<>]/, "제목의 마크업을 Pango 지시로 해석하지 않는다.");
        assert.equal(input.textFontfile, path.resolve(`assets/fonts/Pretendard-${font[1]}.otf`));
        assert.equal(input.textDpi, 72);
        assert.equal(input.textWrap, "none");
        assert.equal(input.textWidth ?? 0, 0);
        assert.equal(input.textHeight ?? 0, 0);
        const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">" };
        const request = { text: markup[1].replace(/&(amp|lt|gt);/g, (_, entity: string) => entities[entity]), weight: font[1], size: Number(font[2]) };
        requests.push(request);
        assert.ok(requests.length <= 200, "단일 자막의 실측 탐색을 유한한 요청 수로 제한한다.");
        const failure = reject?.(request);
        const rendered: Promise<Raster> = failure === undefined
          ? Reflect.apply(originalToBuffer, this, args) : Promise.reject(failure);
        const recorded = rendered.then((raster) => {
          assert.ok(Buffer.isBuffer(raster.data));
          rasters.set(raster.data, { ...request, info: raster.info });
          return raster;
        });
        pending.push(recorded);
        return recorded;
      });
      const composite = mock.method(prototype, "composite", function (this: sharp.Sharp, layers: sharp.OverlayOptions[]) {
        composites.push(layers.map((layer) => ({ ...layer })));
        return originalComposite.call(this, layers);
      });
      try {
        const output = await applyTitleOverlay(white, title, kicker);
        assert.equal(composites.length, 1);
        const layers = composites[0];
        assert.ok(Buffer.isBuffer(layers[0]?.input));
        assert.match(layers[0].input.toString(), /<linearGradient/);
        const selected = layers.slice(1).map((layer) => {
          assert.ok(Buffer.isBuffer(layer.input));
          const raster = rasters.get(layer.input);
          assert.ok(raster, "최종 합성 버퍼는 기록된 실제 Pango 래스터여야 한다.");
          assert.equal(layer.left, pad);
          assert.ok(raster.info.width <= width - pad * 2);
          assert.ok(typeof layer.top === "number" && layer.top >= height - pad - Math.floor(height * 0.4));
          assert.ok(layer.top + raster.info.height <= height - pad);
          return { ...raster, top: layer.top };
        });
        if (kicker) {
          assert.equal(selected[0].text, normalize(kicker));
          assert.equal(selected[0].weight, "SemiBold");
        }
        const titleLayers = selected.slice(kicker ? 1 : 0);
        assert.ok(titleLayers.every((layer) => layer.weight === "Bold"));
        assertPreservedLines(title, titleLayers.map((layer) => layer.text));
        for (let i = 1; i < selected.length; i++) {
          assert.ok(selected[i].top >= selected[i - 1].top + selected[i - 1].info.height, "선택된 잉크 레이어가 겹치지 않는다.");
        }
        const bottom = selected.at(-1)!;
        assert.ok(bottom.top + bottom.info.height - selected[0].top <= Math.floor(height * 0.4));
        const meta = await sharp(output).metadata();
        assert.deepEqual([meta.width, meta.height, meta.format, meta.chromaSubsampling], [width, height, "jpeg", "4:4:4"]);
        return { output, requests, titleLayers };
      } finally {
        // 한 줄이 거절돼도 함께 시작한 다른 줄의 래스터를 회수한 뒤 대역을 해제한다.
        await Promise.allSettled(pending);
        composite.mock.restore();
        toBuffer.mock.restore();
      }
    }
    const stripes = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const value = (Math.floor(x / 64) + Math.floor(y / 64)) % 2 ? 240 : 24;
      stripes.fill(value, (y * width + x) * 3, (y * width + x) * 3 + 3);
    }
    const striped = await sharp(stripes, { raw: { width, height, channels: 3 } }).jpeg(jpegOptions).toBuffer();
    const backdrops = [white, await sharp(black).jpeg(jpegOptions).toBuffer(), striped];
    const luminance = (rgb: Buffer, offset: number) => {
      const linear = [0, 1, 2].map((channel) => {
        const value = rgb[offset + channel] / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
    };
    const pixels = (image: Buffer) => sharp(image).removeAlpha().raw().toBuffer();
    for (const title of titles) {
      const kicker = "예적금·파킹통장";
      const mask = await pixels(await applyTitleOverlay(black, title, kicker));
      const ink: number[] = [];
      const core: number[] = [];
      const rows = new Set<number>();
      let minY = height;
      let maxY = -1;
      // 검정 사진 위의 네이비 그라디언트는 같은 행에서 평탄하다. 좌측 여백을 빼면 글자만 남는다.
      // JPEG 링잉(미세한 경계 번짐)은 24단계 이하로 제외하고 실제 흰 획의 중심은 별도로 검사한다.
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const offset = (y * width + x) * 3;
        const edge = y * width * 3;
        if (Math.min(...[0, 1, 2].map((c) => mask[offset + c] - mask[edge + c])) <= 24) continue;
        assert.ok(x >= pad && x < width - pad && y >= pad && y < height - pad, "실제 잉크가 6.5% 안전 여백 밖으로 나오지 않는다.");
        ink.push(offset);
        rows.add(y);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
        if (Math.min(mask[offset], mask[offset + 1], mask[offset + 2]) >= 245) core.push(offset);
      }
      assert.ok(ink.length > 1000 && core.length > 100, "제목·카테고리가 빈 래스터로 조용히 사라지지 않는다.");
      assert.ok(maxY - minY + 1 <= Math.floor(height * 0.4), "자막의 실제 잉크 높이는 이미지 높이의 40% 이하다.");
      assert.ok(minY >= height - pad - Math.floor(height * 0.4), "자막은 하단 안전 여백 바로 위에 놓인다.");
      for (const [index, input] of backdrops.entries()) {
        const output = index === 0 ? (await tracedOverlay(title, kicker)).output : await applyTitleOverlay(input, title, kicker);
        const meta = await sharp(output).metadata();
        assert.deepEqual([meta.width, meta.height, meta.format, meta.chromaSubsampling], [width, height, "jpeg", "4:4:4"]);
        const actual = await pixels(output);
        const source = await pixels(input);
        let topError = 0;
        let topMaxError = 0;
        const photoBytes = Math.floor(height / 3) * width * 3;
        for (let i = 0; i < photoBytes; i++) {
          const error = Math.abs(actual[i] - source[i]);
          topError += error;
          topMaxError = Math.max(topMaxError, error);
        }
        assert.ok(topError / photoBytes <= 1.5 && topMaxError <= 10, "상단 사진은 크롭·색칠 없이 JPEG 오차 범위 안에서 유지한다.");
        for (const offset of core) {
          assert.ok(Math.min(actual[offset], actual[offset + 1], actual[offset + 2]) >= 225, "밝거나 줄무늬인 사진에서도 같은 위치의 글자가 남는다.");
        }
        if (index === 0) {
          assert.deepEqual(await applyTitleOverlay(input, title, kicker), output, "동일 입력의 실제 JPEG 바이트가 결정적이다.");
          // 흰 사진은 최악 배경이다. 글자 행의 평탄한 좌측 그라디언트를 배경으로 삼는다.
          for (const y of rows) {
            const background = luminance(actual, y * width * 3);
            assert.ok(1.05 / (background + 0.05) >= 4.5, `흰 배경의 글자 행 ${y}에서 대비 4.5:1을 유지한다.`);
          }
          for (const offset of core) {
            const edge = Math.floor(offset / (width * 3)) * width * 3;
            assert.ok((luminance(actual, offset) + 0.05) / (luminance(actual, edge) + 0.05) >= 4.5);
          }
          let rampRows = 0;
          for (let y = 1; y < height; y++) {
            const previous = actual[(y - 1) * width * 3];
            const current = actual[y * width * 3];
            assert.ok(current - previous <= 2 && previous - current <= 4, "스크림은 불투명 상자 경계 없이 연속적으로 어두워진다.");
            if (current < 250 && current > 80) rampRows++;
          }
          assert.ok(rampRows > 80, "단색 자막 상자가 아닌 충분한 길이의 연속 그라디언트다.");
          const bottom = (height - 1) * width * 3;
          assert.ok(actual[bottom] < actual[bottom + 1] && actual[bottom + 1] < actual[bottom + 2], "스크림은 중성 검정이 아닌 네이비다.");
        }
      }
    }

    for (const title of [signedTitle, hanjaTitle, graphemeTitle,
      "공시금리- 3.5 %와− 3.5 %는인하이고가산금리+ 0.25 %p는인상이다"]) {
      await tracedOverlay(title, "금리·환율");
    }
    const longTitle = "금리조건".repeat(349) + "끝은아님";
    assert.equal(longTitle.length, 1400);
    const long = await tracedOverlay(longTitle);
    assert.equal(long.requests[0].size, 1, "장문도 거대한 중간 surface 대신 1px 실측부터 시작한다.");
    assert.ok(Math.max(...long.requests.map((request) => request.size)) <= 16, "1400자 회귀 검사는 큰 surface를 만들지 않고 배치를 찾는다.");
    assert.equal(long.titleLayers.map((layer) => layer.text).join(""), longTitle);

    // 알려진 Cairo 크기 오류만 후보 부적합으로 처리한다. 비슷한 오류나 폰트 오류는 숨기지 않는다.
    const oversized = "text: invalid value (typically too big) for the size of the input (surface, pattern, etc.)";
    let oversizedCalls = 0;
    await tracedOverlay(titles[0], "", (request) => {
      if (request.size < 8) return;
      oversizedCalls++;
      return new Error(oversized);
    });
    assert.ok(oversizedCalls > 0);
    for (const error of [new Error("offline Pango font failure"), new Error(`${oversized} unrelated failure`), oversized]) {
      await assert.rejects(tracedOverlay(titles[0], "", (request) => request.size >= 2 ? error : undefined),
        (actual: unknown) => actual === error, "크기 오류로 확정되지 않은 실패는 원인 그대로 전파한다.");
    }
    await tracedOverlay(titles[0]);

    const configXml = await fs.readFile(path.resolve("assets/fonts/thumbnail-fonts.conf"), "utf8");
    assert.match(configXml, /<include ignore_missing="yes">\/etc\/fonts\/fonts\.conf<\/include>/);
    for (const directory of ["/System/Library/Fonts", "/Library/Fonts", "~/Library/Fonts"]) {
      assert.ok(configXml.includes(`<dir>${directory}</dir>`));
    }
    // 네이티브 시스템 대체 글꼴과 실제 래스터를 비교한다. 픽셀 모양으로 16진 코드 포인트 상자를 추정하지 않는다.
    // Sharp가 누락 글리프 수를 공개하지 않으므로 이 표본의 일치는 모든 유니코드 지원 인증이 아니다.
    for (const sample of ["美中", "日韓金利株債稅"]) {
      const text = { text: sample, dpi: 72, rgba: true, wrap: "none" } as const;
      const bundled = await sharp({ text: { ...text, font: "Pretendard Bold 48", fontfile: path.resolve("assets/fonts/Pretendard-Bold.otf") } }).png().toBuffer();
      const native = await sharp({ text: { ...text, font: "sans Bold 48" } }).png().toBuffer();
      assert.deepEqual(bundled, native, "Pretendard 밖의 금융 한자는 시스템 대체 글꼴 표본과 같은 래스터로 나온다.");
    }

    const blank = await applyTitleOverlay(white, " \n\t ", " ");
    assert.deepEqual(blank, await sharp(white).jpeg(jpegOptions).toBuffer(), "빈 자막은 사진만 재인코딩하며 스크림을 남기지 않는다.");
    const tiny = await sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } }).png().toBuffer();
    await assert.rejects(applyTitleOverlay(tiny, titles[1]), /안전 영역/);
    await assert.rejects(applyTitleOverlay(tiny, "", "카테고리"), /안전 영역/);
    await assert.rejects(applyTitleOverlay(Buffer.from("not an image"), titles[0]));
    await assert.rejects(applyTitleOverlay(white.subarray(0, 24), titles[0]));

    // 캐시가 이미 준비된 뒤에도 파일 접근을 검사한다. 실물 폰트·XML·환경 설정은 바꾸지 않는다.
    const { generateOneImage } = await import("../src/lib/thumbnails");
    process.env.AZURE_OPENAI_ENDPOINT = "https://offline.invalid/openai/v1";
    process.env.AZURE_OPENAI_API_KEY = "offline-test-key";
    const config = process.env.FONTCONFIG_FILE;
    assert.ok(config && path.isAbsolute(config), "테스트는 읽을 수 있는 Fontconfig XML 파일을 사용한다.");
    const targets = [path.resolve("assets/fonts/Pretendard-Bold.otf"), path.resolve("assets/fonts/Pretendard-SemiBold.otf"), config];
    const originalAccess = fs.access;
    for (const target of targets) {
      let denied = 0;
      const access = mock.method(fs, "access", async (...args: Parameters<typeof fs.access>) => {
        if (String(args[0]) === target) {
          denied++;
          throw Object.assign(new Error(`offline missing ${path.basename(target)}`), { code: "ENOENT" });
        }
        return originalAccess(...args);
      });
      try {
        await assert.rejects(assertTitleOverlayReady(), /대표 이미지 자막 폰트 준비 실패: offline missing/);
        await assert.rejects(applyTitleOverlay(white, titles[0]), /대표 이미지 자막 폰트 준비 실패: offline missing/);
        const generated = await generateOneImage({ draftId: 1, title: titles[0], category: "예적금·파킹통장", bodySummary: "", bodyMd: "예금의 조건은 다르다." }, -1, "");
        assert.equal(generated.status, "failed");
        assert.equal(generated.imageUrl, undefined);
        assert.match(generated.error!, /대표 이미지 자막 폰트 준비 실패: offline missing/);
        assert.ok(denied >= 3, "준비 검사·직접 합성·유료 생성 경로 모두 시스템 폰트 폴백 없이 실패한다.");
        assert.equal(fetchCalls, 0, "자격증명이 있어도 폰트 실패는 유료 호출 전에 막는다.");
      } finally {
        access.mock.restore();
      }
      await assertTitleOverlayReady();
    }
    assert.deepEqual(await applyTitleOverlay(white, "", ""), blank, "실패 후 대역을 해제하면 다시 정상 합성한다.");
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of originalEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
