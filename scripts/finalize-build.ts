import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import nextConfig from "../next.config";

export async function finalizeBuild(buildRoot = process.cwd()): Promise<{ removed: number; added: number; total: number }> {
  const root = path.resolve(buildRoot);
  const fonts = ["Pretendard-Bold.otf", "Pretendard-SemiBold.otf", "thumbnail-fonts.conf"];
  const includes = nextConfig.outputFileTracingIncludes?.["/*"];
  // 고정 패턴만 해석한다. 설정이 바뀌면 조용히 일부만 적용하지 않고 빌드를 멈춘다.
  assert.deepEqual(includes, fonts.map((font) => `./assets/fonts/${font}`));
  assert.deepEqual(nextConfig.outputFileTracingExcludes?.["/*"], ["./.env*", "./data/**/*", "./backups/**/*", "./.playwright-session/**/*"]);

  const tracePath = path.join(root, ".next/server/instrumentation.js.nft.json");
  const original = await fs.readFile(tracePath, "utf8");
  const trace = JSON.parse(original) as { version: number; files: string[] };
  if (!trace || trace.version !== 1 || !Array.isArray(trace.files) || trace.files.some((file) =>
    typeof file !== "string" || !file || file.includes("\0") || file.includes("\\") || path.isAbsolute(file)
  )) throw new Error("잘못된 instrumentation trace 형식입니다.");

  // 운영 경로는 문자열로만 분류한다. 해당 파일을 조회하거나 복사하지 않는다.
  const relativeToRoot = (file: string) => path.relative(root, path.resolve(path.dirname(tracePath), file)).split(path.sep).join("/");
  const files = trace.files.filter((file) => !/^(?:\.env[^/]*(?:\/|$)|(?:data|backups|\.playwright-session)(?:\/|$)|next\.config\.ts$)/.test(relativeToRoot(file)));
  const removed = trace.files.length - files.length;
  const present = new Set(files.map(relativeToRoot));
  let added = 0;
  for (const include of includes) {
    const file = path.resolve(root, include);
    const content = await fs.readFile(file);
    // OTF의 테이블 범위와 Fontconfig 외곽 형식을 확인한다. 렌더링·호스트 폰트 조회는 하지 않는다.
    if (include.endsWith(".otf")) {
      const tables = content.length >= 12 ? content.readUInt16BE(4) : 0;
      if (content.toString("ascii", 0, 4) !== "OTTO" || !tables || content.length < 12 + tables * 16) {
        throw new Error("잘못된 빌드 폰트 형식입니다.");
      }
      for (let i = 0; i < tables; i++) {
        const offset = content.readUInt32BE(12 + i * 16 + 8);
        const length = content.readUInt32BE(12 + i * 16 + 12);
        if (offset < 12 + tables * 16 || offset + length > content.length) throw new Error("손상된 빌드 폰트입니다.");
      }
    } else if (!/<fontconfig>\s*[\s\S]*<\/fontconfig>\s*$/.test(content.toString("utf8"))) {
      throw new Error("잘못된 빌드 폰트 설정입니다.");
    }
    const relative = path.relative(root, file).split(path.sep).join("/");
    if (!present.has(relative)) {
      files.push(path.relative(path.dirname(tracePath), file).split(path.sep).join("/"));
      present.add(relative);
      added++;
    }
  }

  if (removed || added) {
    // 같은 디렉터리에서 완성한 뒤 rename한다. 검사 실패와 중복 실행은 원본을 건드리지 않는다.
    const temporary = `${tracePath}.${randomUUID()}.tmp`;
    const handle = await fs.open(temporary, "wx", (await fs.stat(tracePath)).mode);
    try {
      await handle.writeFile(`${JSON.stringify({ ...trace, files })}\n`, "utf8");
      await handle.close();
      await fs.rename(temporary, tracePath);
    } finally {
      await handle.close();
      await fs.rm(temporary, { force: true });
    }
  }
  return { removed, added, total: files.length };
}

// package.json의 CommonJS 직접 실행만 허용하고 import는 파일을 변경하지 않는다.
if (typeof require !== "undefined" && require.main === module) {
  finalizeBuild().then((counts) => console.log(JSON.stringify(counts))).catch(() => {
    // 파일 시스템 오류에는 운영 파일명이 섞일 수 있어 원문 오류를 출력하지 않는다.
    console.error(JSON.stringify({ failed: 1 }));
    process.exitCode = 1;
  });
}
