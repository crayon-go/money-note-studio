import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import { mock } from "node:test";
import sharp from "sharp";
import ts from "typescript";
import { resolveAzureImageConfig } from "../src/lib/azure-image-config";
import { TINY_PNG } from "./image-fixture";

// 실제 환경 파일·DB·유료 API 없이 요청·응답과 실제 Sharp 디코딩을 검사한다.
export async function runImageModelConfigTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  const envKeys = ["AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_API_VERSION",
    "AZURE_OPENAI_DEPLOYMENT_2", "AZURE_OPENAI_DEPLOYMENT_15", "AZURE_OPENAI_DEPLOYMENT"];
  const saved = envKeys.map((key) => process.env[key]);
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const calls: { url: string; init?: RequestInit }[] = [];
  const warnings: unknown[][] = [];
  const primary = "gpt-image-2.5-sunburst";
  const root = "https://image-config.example.test";
  const image = TINY_PNG;
  const imageResponse = (bytes: Buffer) => Response.json({ data: [{ b64_json: bytes.toString("base64") }] });
  const success = () => imageResponse(image);
  let respond: () => Response | Promise<Response> = success;
  function configure(values: Record<string, string | undefined> = {}) {
    for (const key of envKeys) delete process.env[key];
    Object.assign(process.env, { AZURE_OPENAI_ENDPOINT: `${root}/openai/v1`, AZURE_OPENAI_API_KEY: " offline-key " });
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    calls.length = 0;
    warnings.length = 0;
    respond = success;
  }
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return respond();
  };
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    const { generateRawWithFallback, generateOneImage } = await import("../src/lib/thumbnails");
    const { GET } = await import("../src/app/api/health/azure-openai/route");
    const generate = (signal?: AbortSignal) => generateRawWithFallback("offline prompt", "1024x1024", { signal, skipTransportRetries: true });

    for (const endpoint of [`${root}/openai/v1`, `${root}/openai/v1/`,
      `${root}/openai/v1/images/generations`, ` ${root}/openai/v1/images/generations/// `]) {
      configure({ AZURE_OPENAI_ENDPOINT: endpoint });
      const result = await generate();
      assert.deepEqual(result, { buffer: image, modelUsed: primary });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, `${root}/openai/v1/images/generations`);
      assert.equal(calls[0].init?.method, "POST");
      assert.equal(new Headers(calls[0].init?.headers).get("api-key"), "offline-key");
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { prompt: "offline prompt", n: 1, size: "1024x1024", model: primary });
    }

    configure({ AZURE_OPENAI_DEPLOYMENT_2: " custom-primary ", AZURE_OPENAI_DEPLOYMENT_15: " custom-fallback " });
    assert.equal((await generate())?.modelUsed, "custom-primary");
    assert.equal(JSON.parse(String(calls[0].init?.body)).model, "custom-primary");
    assert.equal(resolveAzureImageConfig()?.fallbackDeployment, "custom-fallback");
    configure({ AZURE_OPENAI_DEPLOYMENT_2: " ", AZURE_OPENAI_DEPLOYMENT_15: " ", AZURE_OPENAI_DEPLOYMENT: " ", AZURE_OPENAI_API_VERSION: " " });
    assert.equal(resolveAzureImageConfig()?.primaryDeployment, primary);
    assert.equal(resolveAzureImageConfig()?.fallbackDeployment, "gpt-image-1.5");
    assert.equal(resolveAzureImageConfig()?.apiVersion, "2025-04-01-preview");
    configure({ AZURE_OPENAI_DEPLOYMENT_15: " ", AZURE_OPENAI_DEPLOYMENT: " legacy-fallback " });
    assert.equal(resolveAzureImageConfig()?.fallbackDeployment, "legacy-fallback");
    assert.equal(resolveAzureImageConfig()?.primaryDeployment, primary);

    for (const deployment of [undefined, " legacy-primary "]) {
      configure({ AZURE_OPENAI_ENDPOINT: ` ${root}/ `, AZURE_OPENAI_DEPLOYMENT_2: deployment,
        AZURE_OPENAI_API_VERSION: " legacy-version " });
      await generate();
      assert.equal(calls[0].url, `${root}/openai/deployments/${deployment?.trim() ?? primary}/images/generations?api-version=legacy-version`);
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { prompt: "offline prompt", n: 1, size: "1024x1024" });
    }

    for (const key of ["AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY"]) {
      for (const value of [undefined, "", "   "]) {
        configure({ [key]: value });
        assert.equal(resolveAzureImageConfig(), null);
        assert.equal(await generate(), null);
        assert.equal((await (await GET()).json()).status, "off");
        assert.equal(calls.length, 0);
      }
    }

    for (const custom of [false, true]) {
      configure(custom ? { AZURE_OPENAI_DEPLOYMENT_2: " custom-primary ", AZURE_OPENAI_DEPLOYMENT_15: " custom-fallback " } : {});
      respond = () => calls.length === 1 ? new Response("offline failure", { status: 503 }) : success();
      assert.deepEqual(await generate(), { buffer: image, modelUsed: custom ? "custom-fallback" : "gpt-image-1.5", fallbackFrom: custom ? "custom-primary" : primary });
      assert.equal(calls.length, 2);
      assert.deepEqual(calls.map((call) => JSON.parse(String(call.init?.body)).model),
        custom ? ["custom-primary", "custom-fallback"] : [primary, "gpt-image-1.5"]);
      assert.ok(calls.every((call) => call.url === `${root}/openai/v1/images/generations`));
      assert.ok(String(warnings[0][0]).includes(custom ? "custom-primary" : primary));
      assert.ok(String(warnings[0][0]).includes(custom ? "custom-fallback" : "gpt-image-1.5"));
    }
    configure();
    respond = () => {
      if (calls.length === 1) throw new DOMException("offline timeout", "TimeoutError");
      return success();
    };
    assert.equal((await generate())?.fallbackFrom, primary);
    assert.equal(calls.length, 2);

    const jpeg = await sharp(image).resize(32, 32).jpeg().toBuffer();
    const webp = await sharp(image).webp().toBuffer();
    const truncatedJpeg = jpeg.subarray(0, -4);
    const corruptJpeg = Buffer.concat([truncatedJpeg, jpeg.subarray(-2)]);
    assert.equal((await sharp(truncatedJpeg).metadata()).format, "jpeg", "헤더만 읽으면 잘린 JPEG도 통과한다");
    await sharp(truncatedJpeg, { failOn: "none" }).jpeg().toBuffer();
    await assert.rejects(sharp(truncatedJpeg, { failOn: "warning" }).raw().toBuffer());
    await assert.rejects(sharp(corruptJpeg, { failOn: "warning" }).raw().toBuffer());
    const headerOnly = Buffer.concat([image.subarray(0, 33), image.subarray(-12)]);
    const corruptImages = [Buffer.from("not image bytes"), truncatedJpeg, corruptJpeg, jpeg.subarray(0, -2), headerOnly, image.subarray(0, -12),
      webp.subarray(0, -4), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>'),
      await sharp(image).gif().toBuffer()];
    for (const bytes of [image, jpeg, webp]) {
      configure();
      respond = () => imageResponse(bytes);
      assert.deepEqual(await generate(), { buffer: bytes, modelUsed: primary });
      assert.equal(calls.length, 1);
      assert.equal(warnings.length, 0);
    }
    for (const bytes of corruptImages) {
      for (const download of [false, true]) {
        configure();
        respond = () => {
          if (download && calls.length === 1) return Response.json({ data: [{ url: `${root}/image.png` }] });
          if (download && calls.length === 2) return new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png" } });
          return calls.length === 1 ? imageResponse(bytes) : success();
        };
        assert.deepEqual(await generate(), { buffer: image, modelUsed: "gpt-image-1.5", fallbackFrom: primary });
        assert.equal(calls.length, download ? 3 : 2);
        assert.deepEqual(calls.filter((call) => call.init?.method === "POST").map((call) => JSON.parse(String(call.init?.body)).model),
          [primary, "gpt-image-1.5"], "HTTP 200의 형식·손상 오류도 모델별 한 번씩만 시도한다");
        assert.equal(warnings.length, 1);
      }
      configure();
      respond = () => imageResponse(bytes);
      await assert.rejects(generate());
      assert.equal(calls.length, 2, "두 모델 모두 손상이면 성공을 반환하거나 추가 재시도하지 않는다");
    }

    // 네트워크와 저장만 대역이다. 성공 결과의 바이트·폴백 메타데이터는 실제 후처리를 지난다.
    const mkdir = mock.method(fs, "mkdir", async () => undefined);
    const writes = mock.method(fs, "writeFile", async () => undefined);
    const ctx = { draftId: 17, title: "합성 이미지", category: "금융", bodySummary: "조건을 확인한다." };
    try {
      configure();
      respond = () => calls.length === 1 ? imageResponse(truncatedJpeg) : success();
      const result = await generateOneImage(ctx, 0, "");
      assert.equal(result.status, "done");
      assert.equal(result.modelUsed, "gpt-image-1.5");
      assert.equal(result.fallbackFrom, primary);
      assert.equal(calls.length, 2);
      assert.equal(writes.mock.callCount(), 1);
      const written = writes.mock.calls[0].arguments as unknown as Parameters<typeof fs.writeFile>;
      await sharp(written[1] as Buffer, { failOn: "warning" }).raw().toBuffer();
      assert.equal((written[2] as { flag: string }).flag, "wx", "기존 성공 파일을 덮어쓰지 않는다");

      configure();
      respond = () => imageResponse(truncatedJpeg);
      const failed = await generateOneImage(ctx, 0, "");
      assert.equal(failed.status, "failed");
      assert.equal(failed.imageUrl, undefined);
      assert.equal(failed.modelUsed, undefined);
      assert.equal(calls.length, 2);
      assert.equal(writes.mock.callCount(), 1, "전체 실패는 기존 저장 결과를 변경하지 않는다");

      for (const failure of ["font", "render", "postprocess", "disk"] as const) {
        configure();
        const error = new Error(`offline ${failure} failure`);
        const fail = () => { throw error; };
        const local = failure === "font" ? mock.method(fs, "access", fail)
          : failure === "render" ? mock.method(sharp.prototype, "composite", fail)
          : failure === "postprocess" ? mock.method(sharp.prototype, "blur", fail)
          : mock.method(fs, "writeFile", fail);
        try {
          const failed = await generateOneImage(ctx, failure === "font" || failure === "render" ? -1 : 0, "");
          assert.equal(failed.status, "failed");
          assert.ok(failed.error?.includes(error.message), failed.error);
          assert.equal(calls.length, failure === "font" ? 0 : 1, "로컬 오류는 제공자 폴백을 실행하지 않는다");
          assert.equal(warnings.length, 0);
        } finally {
          local.mock.restore();
        }
      }
    } finally {
      mkdir.mock.restore();
      writes.mock.restore();
    }

    // 전체 디코딩이 끝나는 동안 취소돼도 성공·폴백·다음 요청으로 넘어가지 않는다.
    for (const [bytes, fallback] of [[image, false], [corruptJpeg, false], [image, true], [corruptJpeg, true]] as const) {
      configure();
      respond = () => imageResponse(fallback && calls.length === 1 ? image.subarray(0, -12) : bytes);
      const decoding = new AbortController();
      const toBuffer = sharp.prototype.toBuffer;
      const decode = mock.method(sharp.prototype, "toBuffer", async function (this: sharp.Sharp) {
        try { return await toBuffer.call(this); }
        finally { decoding.abort(new Error("cancelled during decode")); }
      });
      try {
        await assert.rejects(generate(decoding.signal), /cancelled during decode/);
        assert.equal(calls.length, fallback ? 2 : 1);
        assert.equal(warnings.length, fallback ? 1 : 0);
        await assert.rejects(generate(decoding.signal), /cancelled during decode/);
        assert.equal(calls.length, fallback ? 2 : 1);
      } finally {
        decode.mock.restore();
      }
    }

    configure();
    const controller = new AbortController();
    respond = () => {
      controller.abort(new Error("explicit cancellation"));
      throw controller.signal.reason;
    };
    await assert.rejects(generate(controller.signal), /explicit cancellation/);
    assert.equal(calls.length, 1);
    assert.equal(warnings.length, 0);
    calls.length = 0;
    await assert.rejects(generate(controller.signal), /explicit cancellation/);
    assert.equal(calls.length, 0);
    configure();
    respond = () => { throw new DOMException("offline abort", "AbortError"); };
    await assert.rejects(generate(), { name: "AbortError" });
    assert.equal(calls.length, 1);
    assert.equal(warnings.length, 0);

    for (const endpoint of [`${root}/openai/v1`, `${root}/openai/v1/images/generations/`, root]) {
      for (const catalogModel of ["unrelated-model", "health-primary"]) {
        configure({ AZURE_OPENAI_ENDPOINT: endpoint, AZURE_OPENAI_DEPLOYMENT_2: "health-primary" });
        respond = () => Response.json({ data: [{ id: catalogModel }] });
        const health = await (await GET()).json();
        assert.equal(health.status, "ok");
        assert.match(health.detail, /모델 목록 연결 확인/);
        assert.match(health.detail, /health-primary/);
        assert.match(health.detail, /이미지 생성·모델 지원은 미검증/);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, endpoint === root ? `${root}/openai/models?api-version=2024-10-21` : `${root}/openai/v1/models`);
        assert.equal(calls[0].init?.method ?? "GET", "GET");
        assert.equal(calls[0].init?.body, undefined);
      }
    }
    configure();
    respond = () => Response.json({ data: [] });
    assert.ok((await (await GET()).json()).detail.includes(primary));
    for (const [status, expected] of [[401, "down"], [403, "down"], [500, "warn"]] as const) {
      configure();
      respond = () => new Response(null, { status });
      assert.equal((await (await GET()).json()).status, expected);
    }

    const configSource = await fs.readFile("src/lib/azure-image-config.ts", "utf8");
    assert.doesNotMatch(configSource, /\b(?:import|require)\b/, "공용 설정은 이미지 처리·DB를 가져오지 않는다");
    const healthSource = await fs.readFile("src/app/api/health/azure-openai/route.ts", "utf8");
    assert.doesNotMatch(healthSource, /from ["'][^"']*(?:thumbnails|sharp|\/db|settings)/);
    // 페이지 전체를 실행하지 않고 실제 라벨 함수만 추출해 알려진 이름과 미지의 배포명을 검사한다.
    const source = ts.createSourceFile("page.tsx", await fs.readFile("src/app/edit/[id]/page.tsx", "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const label = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "modelLabel");
    assert.ok(label);
    const js = ts.transpileModule(label.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const modelLabel = vm.runInNewContext(`${js}\nmodelLabel`) as (model: string) => string;
    for (const [model, expected] of [[primary, "image-2.5-sunburst"], ["gpt-image-2", "image-2"], ["gpt-image-1.5", "image-1.5"],
      ["gpt-image-2.5-custom", "gpt-image-2.5-custom"], ["custom-image-2", "custom-image-2"], ["custom-image-1.5", "custom-image-1.5"], ["unknown", "unknown"]]) {
      assert.equal(modelLabel(model), expected);
    }
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    envKeys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    });
  }
}
