import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import nextConfig from "../next.config";
import { dataPath } from "../src/lib/data-path";

// 빌드는 호출자가 격리해서 실행한다. 선택 인자는 그 결과의 NFT만 읽고 서버를 시작하지 않는다.
export async function runBuildBoundaryTests(buildRoot?: string): Promise<void> {
  const fonts = ["Pretendard-Bold.otf", "Pretendard-SemiBold.otf", "thumbnail-fonts.conf"];
  assert.deepEqual(nextConfig.outputFileTracingIncludes?.["/*"], fonts.map((name) => `./assets/fonts/${name}`));
  assert.deepEqual(nextConfig.outputFileTracingExcludes?.["/*"], ["./.env*", "./data/**/*", "./backups/**/*", "./.playwright-session/**/*"]);
  const overlay = await fs.readFile(path.resolve("src/lib/thumbnail-overlay.ts"), "utf8");
  const thumbnails = await fs.readFile(path.resolve("src/lib/thumbnails.ts"), "utf8");
  const markdown = await fs.readFile(path.resolve("src/lib/markdown.ts"), "utf8");
  assert.ok(!markdown.includes("new RegExp(`(?<!\\x60)"), "백틱 템플릿 이스케이프를 운영 압축기가 잘못 출력하던 형태를 되살리지 않는다");
  assert.match(overlay, /fs\.stat\(\/\* turbopackIgnore: true \*\/ file\)/);
  assert.match(thumbnails, /path\.join\(\/\* turbopackIgnore: true \*\/ dir, fileName\)/);
  for (const [file, variable] of [["draft-image-integrity.ts", "directory"], ["image-generation.ts", "root"], ["recovery-store.ts", "realBase"]]) {
    const source = await fs.readFile(path.resolve("src/lib", file), "utf8");
    assert.ok(source.includes(`path.join(/* turbopackIgnore: true */ ${variable},`), `${file}: 운영 이미지 경로를 배포 자산으로 추적하지 않는다`);
  }

  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "build-boundary-"));
  const originalRoot = process.env.NAVER_BLOG_DATA_DIR;
  try {
    const fixtureRoot = path.join(temporary, "build");
    const server = path.join(fixtureRoot, ".next/server");
    const tracePath = path.join(server, "instrumentation.js.nft.json");
    const fontDirectory = path.join(fixtureRoot, "assets/fonts");
    await fs.mkdir(server, { recursive: true });
    await fs.mkdir(fontDirectory, { recursive: true });
    for (const font of fonts) await fs.copyFile(path.resolve("assets/fonts", font), path.join(fontDirectory, font));
    const preserved = [
      "../../node_modules/sharp/package.json",
      "../../node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node",
      "../../node_modules/better-sqlite3/build/Release/better_sqlite3.node",
      "../../node_modules/next/dist/server/next-server.js",
      "../../node_modules/example/data/nested.json",
      "../../node_modules/example/.env.example",
      "../../node_modules/example/backups/default.json",
      "../../node_modules/example/.playwright-session/default.json",
      "../../node_modules/example/next.config.ts",
      "../../database/schema.json", "../shared.js", "chunks/runtime.js",
      "../../assets/fonts/./Pretendard-Bold.otf",
    ];
    // 합성 경로만 trace에 넣는다. 실제 운영 파일은 만들거나 읽지 않는다.
    const excluded = [
      "../../.env", "../../.env.local", "../../.env.production.local",
      "../../data/db.sqlite", "../../data/brand/exports/nested/manifest.json",
      "../../data/.hidden/nested.json", "../../backups/nested/data/db.sqlite",
      "../../.playwright-session/chrome-profile/Default/Network/Cookies",
      "../../.playwright-session/.hidden/nested.json", "../../next.config.ts",
      "../../assets/../data/normalized.json",
    ];
    const originalTrace = JSON.stringify({ version: 1, files: [...preserved, ...excluded], marker: "preserved" });
    await fs.writeFile(tracePath, originalTrace);
    const sibling = path.join(server, "other.js.nft.json");
    await fs.writeFile(sibling, originalTrace);
    const beforeImport = await fs.stat(tracePath);
    const { finalizeBuild } = await import("./finalize-build");
    assert.equal(await fs.readFile(tracePath, "utf8"), originalTrace);
    assert.equal((await fs.stat(tracePath)).mtimeMs, beforeImport.mtimeMs);
    // 별도 프로세스에서도 import가 main을 실행하거나 출력하지 않는지 확인한다.
    const imported = spawnSync(process.execPath, ["--import", path.resolve("node_modules/tsx/dist/loader.mjs"), "--eval",
      `require(${JSON.stringify(path.resolve("scripts/finalize-build.ts"))})`,
    ], { cwd: fixtureRoot, encoding: "utf8", timeout: 30_000 });
    assert.equal(imported.status, 0);
    assert.equal(imported.stdout, "");
    assert.equal(imported.stderr, "");
    assert.equal(await fs.readFile(tracePath, "utf8"), originalTrace);
    assert.deepEqual(await finalizeBuild(fixtureRoot), { removed: excluded.length, added: 2, total: preserved.length + 2 });
    const finalized = await fs.readFile(tracePath, "utf8");
    assert.deepEqual(JSON.parse(finalized), {
      version: 1, marker: "preserved",
      files: [...preserved, "../../assets/fonts/Pretendard-SemiBold.otf", "../../assets/fonts/thumbnail-fonts.conf"],
    });
    const beforeRepeat = await fs.stat(tracePath);
    assert.deepEqual(await finalizeBuild(fixtureRoot), { removed: 0, added: 0, total: preserved.length + 2 });
    assert.equal(await fs.readFile(tracePath, "utf8"), finalized);
    assert.equal((await fs.stat(tracePath)).mtimeMs, beforeRepeat.mtimeMs);
    assert.equal((await fs.stat(tracePath)).ino, beforeRepeat.ino);
    const runFinalizer = () => spawnSync(process.execPath, ["--import", path.resolve("node_modules/tsx/dist/loader.mjs"), path.resolve("scripts/finalize-build.ts")], {
      cwd: fixtureRoot, encoding: "utf8", timeout: 30_000,
    });
    const succeeded = runFinalizer();
    assert.equal(succeeded.status, 0);
    assert.deepEqual(JSON.parse(succeeded.stdout), { removed: 0, added: 0, total: preserved.length + 2 });
    assert.equal(succeeded.stderr, "");
    for (const malformed of ["{", "null", "{}", '{"version":2,"files":[]}', '{"version":1,"files":[null]}', '{"version":1,"files":[""]}', '{"version":1,"files":["/absolute"]}']) {
      await fs.writeFile(tracePath, malformed);
      const before = await fs.stat(tracePath);
      await assert.rejects(finalizeBuild(fixtureRoot));
      assert.equal(await fs.readFile(tracePath, "utf8"), malformed);
      assert.equal((await fs.stat(tracePath)).mtimeMs, before.mtimeMs);
      assert.equal((await fs.stat(tracePath)).ino, before.ino);
    }
    await fs.unlink(tracePath);
    await assert.rejects(finalizeBuild(fixtureRoot));
    const failed = runFinalizer();
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "");
    assert.deepEqual(JSON.parse(failed.stderr), { failed: 1 });
    assert.deepEqual((await fs.readdir(server)).sort(), ["other.js.nft.json"]);
    await fs.writeFile(tracePath, originalTrace);
    for (const font of fonts) {
      const file = path.join(fontDirectory, font);
      for (const invalid of [null, "", "invalid-font"] as const) {
        if (invalid === null) await fs.unlink(file);
        else await fs.writeFile(file, invalid);
        const before = await fs.stat(tracePath);
        await assert.rejects(finalizeBuild(fixtureRoot));
        assert.equal(await fs.readFile(tracePath, "utf8"), originalTrace);
        assert.equal((await fs.stat(tracePath)).mtimeMs, before.mtimeMs);
        assert.equal((await fs.stat(tracePath)).ino, before.ino);
      }
      await fs.copyFile(path.resolve("assets/fonts", font), file);
    }
    assert.equal(await fs.readFile(sibling, "utf8"), originalTrace);
    assert.deepEqual((await fs.readdir(server)).sort(), ["instrumentation.js.nft.json", "other.js.nft.json"]);
    const packageJson = JSON.parse(await fs.readFile(path.resolve("package.json"), "utf8"));
    assert.equal(packageJson.scripts.build, "next build");
    assert.equal(packageJson.scripts.postbuild, "tsx scripts/finalize-build.ts");

    delete process.env.NAVER_BLOG_DATA_DIR;
    assert.equal(dataPath("thumbnails", "1"), path.resolve("data/thumbnails/1"));
    for (const root of [path.join(temporary, "first"), path.relative(process.cwd(), path.join(temporary, "second")), ""]) {
      process.env.NAVER_BLOG_DATA_DIR = root;
      assert.equal(dataPath("thumbnails", "1"), path.join(root ? path.resolve(root) : path.resolve("data"), "thumbnails", "1"));
    }
    // 환경은 프로세스 시작 전에 지정한다. 실제 설정 파일과 Pango를 쓰되 모델·DB는 가져오지 않는다.
    const custom = path.join(temporary, "custom-fonts.conf");
    await fs.copyFile(path.resolve("assets/fonts/thumbnail-fonts.conf"), custom);
    for (const mode of ["default", "absolute", "relative", "missing"] as const) {
      const config = mode === "absolute" ? custom : mode === "relative" ? path.basename(custom) : mode === "missing" ? path.join(temporary, "missing.conf") : undefined;
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
        NODE_ENV: "test", PANGOCAIRO_BACKEND: "fontconfig",
        ...(config ? { FONTCONFIG_FILE: config } : {}),
        ...(mode === "relative" ? { FONTCONFIG_PATH: temporary } : {}),
      };
      const child = spawnSync(process.execPath, ["--import", "tsx", "--eval", `
        const assert = require('node:assert/strict');
        const fs = require('node:fs/promises');
        const path = require('node:path');
        globalThis.fetch = async () => { throw new Error('offline font test'); };
        const stats = [];
        const stat = fs.stat;
        fs.stat = async (...args) => { stats.push(args[0]); return stat(...args); };
        const { assertTitleOverlayReady } = require('./src/lib/thumbnail-overlay.ts');
        (async () => {
          const expected = ${JSON.stringify(config)} ?? path.resolve('assets/fonts/thumbnail-fonts.conf');
          assert.equal(process.env.FONTCONFIG_FILE, expected);
          if (${JSON.stringify(mode)} === 'missing') {
            await assert.rejects(assertTitleOverlayReady(), /ENOENT/);
          } else {
            await assertTitleOverlayReady();
            assert.deepEqual(stats.sort(), [
              path.resolve('assets/fonts/Pretendard-Bold.otf'),
              path.resolve('assets/fonts/Pretendard-SemiBold.otf'),
              ...(path.isAbsolute(expected) ? [expected] : []),
            ].sort());
            process.env.FONTCONFIG_FILE = 'changed-after-import.conf';
            await assert.rejects(assertTitleOverlayReady(), /Fontconfig/);
          }
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `], { cwd: process.cwd(), env, encoding: "utf8", timeout: 30_000 });
      assert.equal(child.status, 0, `${mode}: ${child.error?.message ?? child.stderr}`);
    }
  } finally {
    if (originalRoot === undefined) delete process.env.NAVER_BLOG_DATA_DIR;
    else process.env.NAVER_BLOG_DATA_DIR = originalRoot;
    await fs.rm(temporary, { recursive: true, force: true });
  }

  if (buildRoot) {
    const root = path.resolve(buildRoot);
    const next = path.join(root, ".next");
    const traces = (await fs.readdir(next, { recursive: true })).filter((name) => name.endsWith(".nft.json"));
    assert.ok(traces.includes("server/instrumentation.js.nft.json"));
    const regenerate = "server/app/api/drafts/[id]/body-images/regenerate/route.js.nft.json";
    assert.ok(traces.includes(regenerate));
    for (const name of traces) {
      const tracePath = path.join(next, name);
      const trace = await fs.readFile(tracePath, "utf8").then((text) => JSON.parse(text) as { files: string[] }).catch(() => {
        throw new Error(JSON.stringify({ unreadableTraces: 1 }));
      });
      assert.ok(trace && Array.isArray(trace.files) && trace.files.every((file) => typeof file === "string"), JSON.stringify({ malformedTraces: 1 }));
      const files = trace.files.map((file) => path.relative(root, path.resolve(path.dirname(tracePath), file)).split(path.sep).join("/"));
      // 실패 안내에는 운영 파일명 대신 고정 루트별 개수만 남긴다.
      const counts = Object.fromEntries(([
        [".env*", /^\.env[^/]*(?:\/|$)/],
        ["data", /^data(?:\/|$)/], ["backups", /^backups(?:\/|$)/],
        [".playwright-session", /^\.playwright-session(?:\/|$)/],
        ["next.config.ts", /^next\.config\.ts$/],
      ] satisfies [string, RegExp][]).map(([label, pattern]) => [label, files.filter((file) => pattern.test(file)).length]));
      assert.ok(Object.values(counts).every((count) => count === 0), JSON.stringify(counts));
      if (name === regenerate || name === "server/instrumentation.js.nft.json") {
        for (const font of fonts) assert.ok(files.includes(`assets/fonts/${font}`), `${name}: ${font}`);
        assert.ok(files.some((file) => file.startsWith("node_modules/sharp/")), `${name}: sharp`);
        assert.ok(files.some((file) => /node_modules\/@img\/sharp-[^/]+\/.*\.node$/.test(file)), `${name}: native sharp`);
      }
    }
  }
}
