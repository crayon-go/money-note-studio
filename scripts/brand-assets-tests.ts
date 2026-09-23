import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import Database from "better-sqlite3";
import sharp from "sharp";
import { buildBrandIntroduction, renderBrandAssets, type BrandAssetName } from "../src/lib/brand-assets";
import { BrandExportError, exportBrandAssets } from "../src/lib/brand-export";
import { OVERCLAIM_RE } from "../src/lib/content-quality";
import { assertTitleOverlayReady } from "../src/lib/thumbnail-overlay";
import { createProjectBackup, verifyProjectBackup } from "./backup-utils";

const identity = { name: "테스트용 가상 편집실 Q7", tagline: "조건과 시점을 읽는 합성 문구 Z9" };
const names: BrandAssetName[] = ["profile.png", "title-pc.png", "cover-mobile.png", "profile-intro.txt"];
const dimensions = [[1024, 1024], [966, 300], [1080, 608]];
const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const normalize = (value: string) => value.replace(/\s+/gu, " ").trim();

function snapshot(root: string): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  if (!fs.existsSync(root)) return files;
  function walk(directory: string) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else files[path.relative(root, file)] = fs.readFileSync(file);
    }
  }
  walk(root);
  return files;
}

// 실제 글꼴 측정과 합성을 실행하고, 최종 선택된 잉크의 원문·경계만 추적한다.
async function tracedRender(input: Parameters<typeof renderBrandAssets>[0], backgrounds?: Parameters<typeof renderBrandAssets>[1]) {
  await assertTitleOverlayReady();
  const prototype = Object.getPrototypeOf(sharp()) as sharp.Sharp;
  const originalToBuffer = prototype.toBuffer;
  const originalComposite = prototype.composite;
  type Raster = { text: string; data: Buffer; info: sharp.OutputInfo };
  const rasters = new Map<Buffer, Raster>();
  const selected: (Raster & { left: number; top: number })[][] = [];
  const pending: Promise<unknown>[] = [];
  const toBuffer = mock.method(prototype, "toBuffer", function (this: sharp.Sharp, ...args: unknown[]) {
    const options = (this as sharp.Sharp & { options: { input: {
      textValue?: string; textFont?: string; textFontfile?: string;
      textHeight?: number; textDpi?: number;
    } } }).options.input;
    if (options.textValue === undefined) return Reflect.apply(originalToBuffer, this, args);
    const markup = options.textValue.match(/^<span foreground="#[A-Fa-f0-9]{6}">([\s\S]*)<\/span>$/);
    const font = options.textFont?.match(/^Pretendard (Bold|SemiBold) (\d+)$/);
    assert.ok(markup && font);
    assert.doesNotMatch(markup[1], /[<>]/, "사용자 마크업은 글자로 렌더링한다.");
    assert.equal(options.textFontfile, path.resolve(`assets/fonts/Pretendard-${font[1]}.otf`));
    assert.equal(options.textDpi, 72);
    assert.equal(options.textHeight ?? 0, 0, "Pango 높이 제한으로 뒷부분을 말줄임하지 않는다.");
    const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">" };
    const text = markup[1].replace(/&(amp|lt|gt);/g, (_, entity: string) => entities[entity]);
    const rendered: Promise<{ data: Buffer; info: sharp.OutputInfo }> = Reflect.apply(originalToBuffer, this, args);
    const recorded = rendered.then((raster) => {
      rasters.set(raster.data, { text, ...raster });
      return raster;
    });
    pending.push(recorded);
    return recorded;
  });
  const composite = mock.method(prototype, "composite", function (this: sharp.Sharp, layers: sharp.OverlayOptions[]) {
    const textLayers = layers.flatMap((layer) => {
      const raster = Buffer.isBuffer(layer.input) ? rasters.get(layer.input) : undefined;
      if (!raster) return [];
      assert.equal(typeof layer.left, "number");
      assert.equal(typeof layer.top, "number");
      return [{ ...raster, left: layer.left!, top: layer.top! }];
    });
    selected.push(textLayers);
    return originalComposite.call(this, layers);
  });
  try {
    const output = await renderBrandAssets(input, backgrounds);
    assert.equal(selected.length, backgrounds ? 2 : 3);
    const banners = backgrounds ? selected : selected.slice(1);
    for (const [index, layers] of banners.entries()) {
      const [width, height] = dimensions[index + 1];
      assert.deepEqual(layers.map((layer) => layer.text), [normalize(input.name), ...(normalize(input.tagline) ? [normalize(input.tagline)] : [])]);
      for (const layer of layers) {
        assert.ok(layer.info.width > 0 && layer.info.height > 0);
        assert.ok(layer.left >= width * 0.06 && layer.left + layer.info.width <= width * 0.69);
        assert.ok(layer.top >= 24 && layer.top + layer.info.height <= height - 24, "전체 잉크가 잘리지 않고 안전 영역에 들어간다.");
      }
      if (layers.length === 2) assert.ok(layers[0].top + layers[0].info.height < layers[1].top);
    }
    return { output, selected };
  } finally {
    await Promise.allSettled(pending);
    composite.mock.restore();
    toBuffer.mock.restore();
  }
}

export async function runBrandAssetsTests(): Promise<void> {
  let fetchCalls = 0;
  const fetch = mock.method(globalThis, "fetch", async () => {
    fetchCalls++;
    throw new Error("브랜드 테스트의 네트워크 호출 금지");
  });
  try {
    const first = await tracedRender(identity);
    assert.deepEqual(Object.keys(first.output).sort(), [...names].sort());
    for (const [index, name] of names.slice(0, 3).entries()) {
      const metadata = await sharp(first.output[name]).metadata();
      assert.deepEqual([metadata.width, metadata.height, metadata.format], [...dimensions[index], "png"]);
    }
    assert.deepEqual(await renderBrandAssets(identity), first.output, "같은 입력은 실제 PNG와 소개문 바이트까지 같다.");
    const intro = buildBrandIntroduction();
    assert.ok(intro.short.length > 0 && intro.full.length > intro.short.length);
    for (const text of [intro.short, intro.full]) {
      assert.match(text, /출처|공식 자료/);
      assert.match(text, /조건/);
      assert.match(text, /시점/);
      assert.match(text, /정보.*해설/);
      assert.doesNotMatch(text, OVERCLAIM_RE);
      assert.doesNotMatch(text, /자격증|공인|전문가입니다|애널리스트|\d+년.*경력|투자자문사|수익률.*보장|검증된 수익/);
    }
    assert.match(intro.full, /투자 권유가 아닙니다/);
    assert.match(intro.full, /전문 상담을 대신하지 않습니다/);
    assert.equal(first.output["profile-intro.txt"].toString("utf8"), `[짧은 소개]\n${intro.short}\n\n[전체 소개]\n${intro.full}\n`);

    for (const name of ["금e\u0301 합성 이름", "👨‍👩‍👧‍👦가 합성 이름", "가"]) {
      const { selected } = await tracedRender({ name, tagline: "" });
      const [monogram] = selected[0];
      const expected = Array.from(new Intl.Segmenter("ko", { granularity: "grapheme" }).segment(name), (part) => part.segment).slice(0, 2).join("");
      assert.equal(monogram.text, expected, "첫 글리프의 결합 문자·자모·ZWJ를 자르지 않는다.");
      const { data, info } = await sharp(monogram.data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      let ink = 0;
      for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
        if (data[(y * info.width + x) * 4 + 3] === 0) continue;
        ink++;
        assert.ok(Math.hypot(monogram.left + x - 512, monogram.top + y - 512) < 362, "글리프 잉크는 중앙 원 안에 있어 원형 프로필 크롭에도 남는다.");
      }
      assert.ok(ink > 100);
    }
    await tracedRender({
      name: '  <b>가상 & "이름"</b>  부정은 아니다? '.repeat(12),
      tagline: "\t금리 -0.25%p · 1,000만 원 <조건> & 적용시점은 다르다!\n".repeat(10),
    });

    const profile = await sharp({ create: { width: 1400, height: 700, channels: 3, background: "#ad3254" } })
      .composite([{ input: { create: { width: 300, height: 700, channels: 3, background: "#246ba1" } }, left: 550, top: 0 }]).png().toBuffer();
    const white = await sharp({ create: { width: 1200, height: 800, channels: 3, background: "white" } }).png().toBuffer();
    const cached = await tracedRender(identity, { profile, banner: white });
    const expectedCrop = await sharp(profile).rotate().resize(1024, 1024, { fit: "cover", position: "centre" }).png().toBuffer();
    assert.deepEqual(cached.output["profile.png"], expectedCrop, "기존 사진은 중앙 크롭만 하며 모노그램을 덮지 않는다.");
    assert.notDeepEqual(cached.output["profile.png"], first.output["profile.png"]);
    const luminance = (pixels: Buffer, offset: number) => {
      const rgb = [0, 1, 2].map((channel) => {
        const value = pixels[offset + channel] / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
    };
    for (const [index, layers] of cached.selected.entries()) {
      const [width] = dimensions[index + 1];
      const image = await sharp(cached.output[names[index + 1]]).removeAlpha().raw().toBuffer();
      for (const layer of layers) {
        const { data, info } = await sharp(layer.data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        let core = 0;
        for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
          const alpha = data[(y * info.width + x) * 4 + 3];
          const offset = ((layer.top + y) * width + layer.left + x) * 3;
          if (alpha === 0) assert.ok(1.05 / (luminance(image, offset) + 0.05) >= 4.5);
          if (alpha >= 250) {
            core++;
            assert.ok(Math.min(image[offset], image[offset + 1], image[offset + 2]) >= 240);
            const background = ((layer.top - 1) * width + layer.left + x) * 3;
            assert.ok((luminance(image, offset) + 0.05) / (luminance(image, background) + 0.05) >= 4.5);
          }
        }
        assert.ok(core > 100, "흰 배경에서도 이름과 태그라인의 실제 획이 남는다.");
      }
    }

    const invalid = [
      { ...identity, name: " \n\t " },
      ...["\u0000", "\uD800", "\uDC00", "\uFFFE", "\uFFFF"].flatMap((bad) => [
        { ...identity, name: `가${bad}나` }, { ...identity, tagline: `조건${bad}` },
      ]),
      ...["원금 보장", "확실한 수익", "무조건 승인"].flatMap((bad) => [
        { ...identity, name: bad }, { ...identity, tagline: bad },
      ]),
    ];
    for (const input of invalid) await assert.rejects(renderBrandAssets(input), /비어|유니코드|확정/);
    await assert.rejects(renderBrandAssets(identity, { profile: Buffer.alloc(0), banner: white }), /버퍼/);
    await assert.rejects(renderBrandAssets(identity, { profile, banner: Buffer.from("broken banner") }));
    const originalAccess = fsp.access;
    for (const target of [path.resolve("assets/fonts/Pretendard-Bold.otf"), path.resolve("assets/fonts/Pretendard-SemiBold.otf"), process.env.FONTCONFIG_FILE!]) {
      let denied = 0;
      const access = mock.method(fsp, "access", async (...args: Parameters<typeof fsp.access>) => {
        if (String(args[0]) === target) { denied++; throw new Error("synthetic missing font"); }
        return originalAccess(...args);
      });
      const prototype = Object.getPrototypeOf(sharp()) as sharp.Sharp;
      const composite = mock.method(prototype, "composite");
      try {
        await assert.rejects(renderBrandAssets(identity), /대표 이미지 자막 폰트 준비 실패: synthetic missing font/);
        assert.ok(denied > 0);
        assert.equal(composite.mock.callCount(), 0, "폰트 실패 시 일부 이미지조차 합성하지 않는다.");
      } finally { composite.mock.restore(); access.mock.restore(); }
    }
    assert.deepEqual(await renderBrandAssets(identity), first.output, "실패를 해제한 뒤 같은 결과로 복구한다.");
    assert.equal(fetchCalls, 0);
  } finally { fetch.mock.restore(); }
}

const renderError = "브랜드 자산을 완성하지 못했습니다. 이름·태그라인의 문자와 길이, 배경 파일을 확인하세요. 기존 내보내기는 유지했습니다.";
const storageError = "브랜드 자산 저장에 실패했습니다. 저장 공간·쓰기 권한을 확인한 뒤 다시 실행하세요. 기존 파일과 최신 포인터는 유지했습니다.";
const rawError = "재사용 배경이 손상됐거나 지원하지 않는 형식입니다. 정상 PNG/JPEG/WebP 배경 두 개를 확인하세요. 새 이미지 요청은 하지 않았습니다.";
const missingRawError = "배경 재사용에 필요한 raw/profile.png와 raw/banner.png를 읽을 수 없습니다. 두 파일을 확인하거나 --skip-generate 없이 기본 디자인을 내보내세요.";

export async function runBrandExportTests(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brand-export-test-"));
  const oldDataRoot = process.env.NAVER_BLOG_DATA_DIR;
  let fetchCalls = 0;
  const fetch = mock.method(globalThis, "fetch", async () => { fetchCalls++; throw new Error("브랜드 내보내기 네트워크 호출 금지"); });
  const safeError = (message: string) => (error: unknown) => {
    assert.ok(error instanceof BrandExportError);
    assert.equal(error.message, message);
    assert.ok(!String(error).includes(identity.name) && !String(error).includes(identity.tagline));
    return true;
  };
  try {
    // 모듈은 이미 import된 상태다. 실행 때마다 다른 데이터 경로를 따라야 한다.
    const firstRoot = path.join(root, "first");
    process.env.NAVER_BLOG_DATA_DIR = firstRoot;
    const first = await exportBrandAssets(identity);
    assert.equal(first.directory, path.join(firstRoot, "brand", "exports", first.id));
    const firstSnapshot = snapshot(firstRoot);
    const dataRoot = path.join(root, "second");
    process.env.NAVER_BLOG_DATA_DIR = dataRoot;
    const brand = path.join(dataRoot, "brand");
    const raw = path.join(brand, "raw");
    fs.mkdirSync(raw, { recursive: true });
    fs.mkdirSync(path.join(brand, "exports", "custom"), { recursive: true });
    const png = await sharp({ create: { width: 48, height: 32, channels: 3, background: "#be7249" } }).png().toBuffer();
    for (const name of names) fs.writeFileSync(path.join(brand, name), Buffer.from(`legacy ${name}`));
    fs.writeFileSync(path.join(brand, "custom.txt"), "custom root file");
    fs.writeFileSync(path.join(brand, "exports", "custom", "note.txt"), "custom export file");
    fs.writeFileSync(path.join(brand, "latest.json"), '{ "id": "legacy", "custom": true }\n');
    fs.writeFileSync(path.join(raw, "profile.png"), png);
    fs.writeFileSync(path.join(raw, "banner.png"), png);
    const before = snapshot(brand);
    const rendered = Object.fromEntries(names.map((name) => [name, fs.readFileSync(path.join(first.directory, name))])) as Record<BrandAssetName, Buffer>;
    const render = async () => rendered;
    function assertOldPreserved() {
      for (const [name, bytes] of Object.entries(before)) assert.deepEqual(fs.readFileSync(path.join(brand, name)), bytes, name);
      assert.deepEqual(snapshot(firstRoot), firstSnapshot);
      assert.ok(!fs.readdirSync(brand).some((name) => name.startsWith(".export-")));
    }
    for (const [cause, message] of [
      [new Error(`${identity.name} ${identity.tagline} synthetic-private-key`), renderError],
      [new Error("대표 이미지 자막 폰트 준비 실패: synthetic-private-key"), "브랜드 글꼴을 준비하지 못했습니다. 두 Pretendard 폰트와 thumbnail-fonts.conf를 확인하고 프로세스를 다시 시작하세요."],
    ] as const) {
      await assert.rejects(exportBrandAssets(identity, { render: async () => { throw cause; } }), safeError(message));
      assert.deepEqual(snapshot(brand), before);
    }
    await assert.rejects(exportBrandAssets(identity, { render: async () => ({ ...rendered, "profile.png": Buffer.alloc(0) }) }),
      safeError("브랜드 렌더링 결과가 완전하지 않습니다. 기존 내보내기를 유지했습니다."));
    assert.deepEqual(snapshot(brand), before);

    const originalWrite = fs.writeFileSync;
    for (const mode of ["throw", "corrupt"] as const) {
      let injected = 0;
      const write = mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
        if (String(args[0]).endsWith(`${path.sep}title-pc.png`)) {
          injected++;
          if (mode === "throw") throw new Error(`${identity.name} synthetic-private-key`);
          const corrupted = Buffer.from(rendered["title-pc.png"]);
          corrupted[corrupted.length - 1] ^= 1;
          return originalWrite(args[0], corrupted, args[2]);
        }
        return originalWrite(...args);
      });
      try { await assert.rejects(exportBrandAssets(identity, { render }), safeError(storageError)); }
      finally { write.mock.restore(); }
      assert.equal(injected, 1);
      assert.deepEqual(snapshot(brand), before, "쓰기가 같은 길이로 성공해도 디스크 바이트 해시 불일치를 차단한다.");
    }
    const originalRename = fs.renameSync;
    let blocked = 0;
    const rename = mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
      if (String(args[1]) === path.join(brand, "latest.json")) { blocked++; throw new Error("synthetic-private-key"); }
      return originalRename(...args);
    });
    try { await assert.rejects(exportBrandAssets(identity, { render }), safeError(storageError)); }
    finally { rename.mock.restore(); }
    assert.equal(blocked, 1);
    assertOldPreserved();
    const orphan = fs.readdirSync(path.join(brand, "exports")).filter((name) => name !== "custom");
    assert.equal(orphan.length, 1, "포인터 실패 뒤에도 완성된 불변 묶음은 남긴다.");

    function verifyBundle(directory: string, mode: string) {
      assert.deepEqual(fs.readdirSync(directory).sort(), [...names, "manifest.json"].sort());
      const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
      assert.equal(manifest.schemaVersion, 1);
      assert.equal(manifest.id, path.basename(directory));
      assert.match(manifest.id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
      assert.deepEqual(manifest.identity, identity);
      assert.equal(manifest.mode, mode);
      assert.equal(manifest.appliedToNaver, false);
      assert.ok(Number.isFinite(Date.parse(manifest.createdAt)));
      assert.deepEqual(Object.keys(manifest.files).sort(), [...names].sort());
      for (const name of names) {
        const bytes = fs.readFileSync(path.join(directory, name));
        assert.deepEqual(manifest.files[name], { size: bytes.length, sha256: hash(bytes) });
      }
      return manifest;
    }
    verifyBundle(first.directory, "signature");
    verifyBundle(path.join(brand, "exports", orphan[0]), "signature");
    const second = await exportBrandAssets(identity, { render });
    const saved = snapshot(second.directory);
    const third = await exportBrandAssets(identity, { render });
    assert.notEqual(second.id, third.id);
    assert.deepEqual(snapshot(second.directory), saved);
    for (const result of [second, third]) {
      assert.equal(result.directory, path.join(brand, "exports", result.id));
      assert.deepEqual(result.files, [...names, "manifest.json"]);
      assert.deepEqual(verifyBundle(result.directory, "signature"), result.manifest);
    }
    const pointer = JSON.parse(fs.readFileSync(path.join(brand, "latest.json"), "utf8"));
    assert.deepEqual(pointer, { schemaVersion: 1, id: third.id, directory: `exports/${third.id}`, createdAt: third.manifest.createdAt, appliedToNaver: false });
    for (const [name, bytes] of Object.entries(before)) if (name !== "latest.json") assert.deepEqual(fs.readFileSync(path.join(brand, name)), bytes);

    let renderCalls = 0;
    const reuseRender: typeof renderBrandAssets = async (input, backgrounds) => {
      renderCalls++;
      assert.deepEqual(input, identity);
      assert.ok(backgrounds);
      assert.deepEqual(backgrounds.profile, fs.readFileSync(path.join(raw, "profile.png")));
      assert.deepEqual(backgrounds.banner, fs.readFileSync(path.join(raw, "banner.png")));
      return rendered;
    };
    for (const target of ["profile.png", "banner.png"]) {
      for (const bad of [null, Buffer.from("broken image"), png.subarray(0, 24), png.subarray(0, -12), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>')]) {
        const filename = path.join(raw, target);
        if (bad === null) fs.unlinkSync(filename); else fs.writeFileSync(filename, bad);
        const unchanged = snapshot(brand);
        await assert.rejects(exportBrandAssets(identity, { reuseBackgrounds: true, render: reuseRender }), safeError(bad === null ? missingRawError : rawError));
        assert.equal(renderCalls, 0, "두 배경의 전체 디코딩을 마치기 전에는 렌더러를 부르지 않는다.");
        assert.deepEqual(snapshot(brand), unchanged);
        fs.writeFileSync(filename, png);
      }
    }
    for (const format of ["jpeg", "webp"] as const) {
      const raster = await sharp(png)[format]().toBuffer();
      fs.writeFileSync(path.join(raw, "profile.png"), raster);
      fs.writeFileSync(path.join(raw, "banner.png"), raster);
      const reused = await exportBrandAssets(identity, { reuseBackgrounds: true, render: reuseRender });
      verifyBundle(reused.directory, "cached-backgrounds");
    }
    assert.equal(renderCalls, 2, "확장자가 PNG인 옛 JPEG/WebP 캐시는 허용한다.");

    // DB를 쓰지 않은 브랜드 경로의 결과를 먼저 확인한 뒤, 별도 백업용 DB만 만든다.
    assert.deepEqual(fs.readdirSync(dataRoot), ["brand"]);
    const database = new Database(path.join(dataRoot, "studio.db"));
    try { database.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('synthetic backup');"); }
    finally { database.close(); }
    const backupDir = path.join(root, "backup");
    const bundleSnapshot = snapshot(brand);
    const backup = await createProjectBackup({ root: path.join(root, "empty-project"), dataDir: dataRoot, backupDir });
    await verifyProjectBackup(backupDir);
    assert.ok(!backup.skipped.includes("data/brand"));
    assert.deepEqual(snapshot(path.join(backupDir, "data", "brand")), bundleSnapshot, "실제 백업은 raw·루트·불변 묶음의 manifest·최신 포인터까지 포함한다.");
    assert.ok(!backup.files.some((file) => file.path === "manifest.json"));
    for (const [relative, bytes] of Object.entries(bundleSnapshot)) {
      assert.deepEqual(backup.files.find((file) => file.path === path.join("data", "brand", relative)), {
        path: path.join("data", "brand", relative), size: bytes.length, sha256: hash(bytes),
      });
    }

    const backupBrand = path.join(backupDir, "data", "brand");
    const latestBytes = fs.readFileSync(path.join(backupBrand, "latest.json"));
    const latest = JSON.parse(latestBytes.toString("utf8"));
    const latestDirectory = path.join(backupBrand, latest.directory);
    // 최신 묶음뿐 아니라 과거 묶음의 중첩 manifest 삭제·동일 길이 변조도 외부 체크섬이 잡는다.
    for (const file of [path.join(backupBrand, "exports", second.id, "manifest.json"),
      ...[...names, "manifest.json"].map((name) => path.join(latestDirectory, name))]) {
      const bytes = fs.readFileSync(file);
      fs.unlinkSync(file);
      await assert.rejects(verifyProjectBackup(backupDir), /백업 파일이 없습니다/);
      const changed = Buffer.from(bytes);
      changed[0] ^= 1;
      fs.writeFileSync(file, changed);
      await assert.rejects(verifyProjectBackup(backupDir), /checksum/);
      fs.writeFileSync(file, bytes);
    }

    // 외부 목록이 브랜드 누락을 인증해도 포인터와 불변 묶음 자체를 별도로 검사한다.
    const outerPath = path.join(backupDir, "manifest.json");
    const outerBytes = fs.readFileSync(outerPath);
    fs.writeFileSync(outerPath, JSON.stringify({ ...backup, files: backup.files.filter((file) => !file.path.startsWith("data/brand/")) }));
    const absentId = "00000000-0000-4000-8000-000000000000";
    for (const pointer of [
      { ...latest, id: absentId, directory: `exports/${absentId}` },
      ...[latestDirectory, `../${latest.directory}`, `${latest.directory}/..`, `exports/custom`, `exports/${second.id}`]
        .map((directory) => ({ ...latest, directory })),
      { ...latest, id: "custom", directory: "exports/custom" },
      { ...latest, id: `${latest.id}\n`, directory: `${latest.directory}\n` },
    ]) {
      fs.writeFileSync(path.join(backupBrand, "latest.json"), JSON.stringify(pointer));
      await assert.rejects(verifyProjectBackup(backupDir), /ENOENT|브랜드 최신 포인터/);
    }
    fs.writeFileSync(path.join(backupBrand, "latest.json"), latestBytes);
    const innerPath = path.join(latestDirectory, "manifest.json");
    const innerBytes = fs.readFileSync(innerPath);
    const inner = JSON.parse(innerBytes.toString("utf8"));
    for (const manifest of [{ ...inner, id: second.id }, { ...inner, schemaVersion: 0 }, { ...inner, files: {} }]) {
      fs.writeFileSync(innerPath, JSON.stringify(manifest));
      await assert.rejects(verifyProjectBackup(backupDir), /브랜드/);
    }
    fs.writeFileSync(innerPath, innerBytes);
    fs.unlinkSync(innerPath);
    await assert.rejects(verifyProjectBackup(backupDir), /ENOENT/);
    fs.writeFileSync(innerPath, innerBytes);
    for (const name of names) {
      const file = path.join(latestDirectory, name);
      const bytes = fs.readFileSync(file);
      fs.unlinkSync(file);
      await assert.rejects(verifyProjectBackup(backupDir), /브랜드 내보내기 파일/);
      const changed = Buffer.from(bytes);
      changed[0] ^= 1;
      fs.writeFileSync(file, changed);
      await assert.rejects(verifyProjectBackup(backupDir), /브랜드 내보내기 파일/);
      fs.writeFileSync(file, bytes);
      const files = { ...inner.files };
      delete files[name];
      fs.writeFileSync(innerPath, JSON.stringify({ ...inner, files }));
      await assert.rejects(verifyProjectBackup(backupDir), /브랜드 내보내기 파일/);
      fs.writeFileSync(innerPath, innerBytes);
    }
    await verifyProjectBackup(backupDir);
    fs.writeFileSync(outerPath, outerBytes);
    await verifyProjectBackup(backupDir);

    const originalCp = fsp.cp;
    for (const capture of ["latest", "no-pointer", "missed-target"] as const) {
      const captured = fs.readFileSync(path.join(brand, "latest.json"));
      if (capture === "no-pointer") fs.unlinkSync(path.join(brand, "latest.json"));
      const capturedSnapshot = snapshot(brand);
      const transient = path.join(brand, ".export-test-transient");
      fs.mkdirSync(transient);
      fs.writeFileSync(path.join(transient, "partial.png"), "unfinished export");
      const raceDir = path.join(root, `backup-race-${capture}`);
      let raced = 0;
      const copy = mock.method(fsp, "cp", async (...args: Parameters<typeof fsp.cp>) => {
        if (String(args[0]) !== brand) return originalCp(...args);
        raced++;
        const destination = String(args[1]);
        await fsp.mkdir(destination, { recursive: true });
        await originalCp(path.join(brand, "exports"), path.join(destination, "exports"), args[2]);
        if (capture === "missed-target") {
          await fsp.rm(path.join(destination, JSON.parse(captured.toString("utf8")).directory), { recursive: true });
        }
        // exports를 읽은 뒤 새 묶음과 포인터가 생기는 순서를 고정한다.
        const concurrent = await exportBrandAssets(identity, { render });
        assert.ok(!fs.existsSync(path.join(destination, "exports", concurrent.id)));
        for (const name of fs.readdirSync(brand).filter((name) => name !== "exports")) {
          await originalCp(path.join(brand, name), path.join(destination, name), args[2]);
        }
      });
      try {
        await createProjectBackup({ root: path.join(root, "empty-project"), dataDir: dataRoot, backupDir: raceDir });
      } finally { copy.mock.restore(); fs.rmSync(transient, { recursive: true }); }
      assert.equal(raced, 1);
      await verifyProjectBackup(raceDir);
      const raceBrand = path.join(raceDir, "data", "brand");
      assert.deepEqual(snapshot(raceBrand), capturedSnapshot, "포인터 유무와 무관하게 기존 루트·raw·내보내기 이력을 보존한다.");
      assert.ok(!fs.existsSync(path.join(raceBrand, path.basename(transient))));
      assert.deepEqual(fs.readFileSync(path.join(raceBrand, "custom.txt")), bundleSnapshot["custom.txt"]);
      if (capture === "no-pointer") {
        assert.ok(!fs.existsSync(path.join(raceBrand, "latest.json")), "캡처 뒤 처음 생긴 포인터를 백업에 끼워 넣지 않는다.");
      } else {
        assert.deepEqual(fs.readFileSync(path.join(raceBrand, "latest.json")), captured);
        const capturedPointer = JSON.parse(captured.toString("utf8"));
        assert.deepEqual(snapshot(path.join(raceBrand, capturedPointer.directory)), snapshot(path.join(brand, capturedPointer.directory)));
      }
    }

    const currentPointer = fs.readFileSync(path.join(brand, "latest.json"));
    const failedBackup = path.join(root, "backup-missing-target");
    fs.writeFileSync(path.join(brand, "latest.json"), JSON.stringify({ ...latest, id: absentId, directory: `exports/${absentId}` }));
    await assert.rejects(createProjectBackup({ root, dataDir: dataRoot, backupDir: failedBackup }), /ENOENT/);
    assert.ok(!fs.existsSync(failedBackup), "불완전한 묶음은 백업 성공으로 남기지 않는다.");
    fs.writeFileSync(path.join(brand, "latest.json"), currentPointer);

    await testBrandCli(root, png);
    assert.equal(fetchCalls, 0);
    assert.deepEqual(snapshot(firstRoot), firstSnapshot);
  } finally {
    fetch.mock.restore();
    if (oldDataRoot === undefined) delete process.env.NAVER_BLOG_DATA_DIR;
    else process.env.NAVER_BLOG_DATA_DIR = oldDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testBrandCli(root: string, png: Buffer): Promise<void> {
  const cli = path.resolve("scripts/brand-assets.ts");
  const tsx = require.resolve("tsx/cli");
  const dataRoot = path.join(root, "cli-data");
  const guard = path.join(root, "offline-guard.cjs");
  const fontCache = path.join(root, "font-cache");
  // 호스트 캐시 권한이나 이전 실행 흔적에 기대지 않는 자식 프로세스용 글꼴 캐시다.
  fs.mkdirSync(path.join(fontCache, "fontconfig"), { recursive: true });
  // 자식 프로세스에도 네트워크·모델·DB·실제 환경 파일 접근 금지를 적용한다.
  fs.writeFileSync(guard, `
    const fs = require('node:fs');
    const Module = require('node:module');
    let violations = 0;
    const deny = () => { violations++; throw new Error('offline branding boundary violated'); };
    globalThis.fetch = deny;
    for (const name of ['node:http', 'node:https']) {
      const api = require(name); api.request = deny; api.get = deny;
    }
    const net = require('node:net');
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
      if (args.some(arg => typeof arg === 'number' || (arg && typeof arg === 'object' && 'port' in arg))) return deny();
      return connect.apply(this, args);
    };
    const load = Module._load;
    Module._load = function (id, ...args) {
      if (/better-sqlite3|@anthropic-ai|@aws-sdk|openai|playwright|(?:^|\\/)db(?:\\.[cm]?ts|\\.[cm]?js)?$/.test(id)) return deny();
      return load.call(this, id, ...args);
    };
    for (const [api, keys] of [[fs, ['readFileSync', 'readFile', 'openSync', 'open', 'createReadStream']], [fs.promises, ['readFile', 'open']]]) {
      for (const key of keys) {
        const original = api[key];
        api[key] = function (file, ...args) {
          if (String(file).endsWith('.env.local')) return deny();
          return original.call(this, file, ...args);
        };
      }
    }
    process.on('exit', () => { if (violations) process.exitCode = 86; });
  `);
  const env: NodeJS.ProcessEnv = {
    PATH: path.dirname(process.execPath), HOME: root, TMPDIR: root, XDG_CACHE_HOME: fontCache, NODE_ENV: "test",
    NODE_OPTIONS: `--require=${guard}`, NAVER_BLOG_DATA_DIR: dataRoot,
    PANGOCAIRO_BACKEND: "fontconfig", FONTCONFIG_FILE: path.resolve("assets/fonts/thumbnail-fonts.conf"),
    NEXT_PUBLIC_BLOG_NAME: identity.name, NEXT_PUBLIC_BLOG_TAGLINE: identity.tagline,
    NAVER_CLIENT_SECRET: "synthetic-private-key", AZURE_OPENAI_API_KEY: "synthetic-private-key",
  };
  function run(args: string[], configured = true, evaluate = false, overrides: Partial<NodeJS.ProcessEnv> = {}) {
    const result = spawnSync(process.execPath, [tsx, ...(evaluate ? ["-e", ...args] : [cli, ...args])], {
      cwd: process.cwd(), env: { ...env, ...(!configured ? { NEXT_PUBLIC_BLOG_NAME: "", NEXT_PUBLIC_BLOG_TAGLINE: "" } : {}), ...overrides },
      encoding: "utf8", timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 86, "CLI가 오프라인 경계를 위반했다.");
    for (const value of [identity.name, identity.tagline, "synthetic-private-key"]) {
      assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value), "출력에 합성 정체성·자격증명도 노출하지 않는다.");
    }
    return result;
  }
  const imported = run([`require(${JSON.stringify(cli)})`], false, true);
  assert.equal(imported.status, 0);
  assert.equal(imported.stdout + imported.stderr, "", "import만으로 main을 실행하지 않는다.");
  const help = run(["--help"], false);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--skip-generate/);
  assert.equal(help.stderr, "");
  for (const args of [["--unknown"], ["--help", "--unknown"], ["--skip-generate=true"], []]) {
    const result = run(args, false);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, args.length ? /^지원하지 않는 인자입니다\./ : /^블로그 이름\/태그라인이 설정되지 않았습니다\./);
  }
  for (const overrides of [{ NEXT_PUBLIC_BLOG_NAME: " \t " }, { NEXT_PUBLIC_BLOG_TAGLINE: "" }]) {
    const result = run([], true, false, overrides);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^블로그 이름\/태그라인이 설정되지 않았습니다\./);
  }
  assert.ok(!fs.existsSync(dataRoot), "help·잘못된 인자·미설정·import는 데이터 경로를 만들지 않는다.");
  const missing = run(["--skip-generate"]);
  assert.equal(missing.status, 1);
  assert.equal(missing.stderr.trim(), missingRawError);
  assert.ok(!fs.existsSync(dataRoot));
  const raw = path.join(dataRoot, "brand", "raw");
  fs.mkdirSync(raw, { recursive: true });
  fs.writeFileSync(path.join(raw, "profile.png"), png);
  fs.writeFileSync(path.join(raw, "banner.png"), png.subarray(0, -12));
  const broken = snapshot(dataRoot);
  const corrupt = run(["--skip-generate"]);
  assert.equal(corrupt.status, 1);
  assert.equal(corrupt.stderr.trim(), rawError);
  assert.deepEqual(snapshot(dataRoot), broken);
  fs.writeFileSync(path.join(raw, "banner.png"), await sharp(png).webp().toBuffer());
  for (const args of [[], ["--skip-generate"]]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const lines = result.stdout.trim().split("\n");
    assert.equal(lines.length, 6);
    assert.equal(path.dirname(lines[0]), path.join(dataRoot, "brand", "exports"));
    assert.deepEqual(lines.slice(1), [...names, "manifest.json"]);
    for (const name of lines.slice(1)) assert.ok(fs.statSync(path.join(lines[0], name)).isFile());
    assert.equal(JSON.parse(fs.readFileSync(path.join(lines[0], "manifest.json"), "utf8")).appliedToNaver, false);
  }
  const beforeFailure = snapshot(dataRoot);
  const badName = run([], true, false, { NEXT_PUBLIC_BLOG_NAME: "확실한 수익 synthetic-private-key" });
  assert.equal(badName.status, 1);
  assert.equal(badName.stdout, "");
  assert.equal(badName.stderr.trim(), renderError);
  const missingFont = run([], true, false, { FONTCONFIG_FILE: path.join(root, "missing-fonts.conf") });
  assert.equal(missingFont.status, 1);
  assert.equal(missingFont.stdout, "");
  assert.equal(missingFont.stderr.trim(), "브랜드 글꼴을 준비하지 못했습니다. 두 Pretendard 폰트와 thumbnail-fonts.conf를 확인하고 프로세스를 다시 시작하세요.");
  const blockedData = path.join(root, "blocked-data");
  fs.writeFileSync(blockedData, "synthetic-private-key");
  const blocked = run([], true, false, { NAVER_BLOG_DATA_DIR: blockedData });
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, "");
  assert.equal(blocked.stderr.trim(), storageError);
  assert.equal(fs.readFileSync(blockedData, "utf8"), "synthetic-private-key");
  assert.deepEqual(snapshot(dataRoot), beforeFailure, "CLI의 렌더·폰트·저장 실패도 기존 내보내기를 변경하지 않는다.");
  assert.deepEqual(fs.readdirSync(dataRoot), ["brand"]);
}
