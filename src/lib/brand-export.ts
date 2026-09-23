import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import type { renderBrandAssets } from "./brand-assets";
import { dataPath } from "./data-path";

export class BrandExportError extends Error {}

export async function exportBrandAssets(
  identity: { name: string; tagline: string },
  options: { reuseBackgrounds?: boolean; render?: typeof renderBrandAssets } = {},
) {
  const brandDirectory = dataPath("brand");
  const exportIdentity = { name: identity.name, tagline: identity.tagline };
  let backgrounds: { profile: Buffer; banner: Buffer } | undefined;
  if (options.reuseBackgrounds) {
    try {
      backgrounds = {
        profile: fs.readFileSync(dataPath("brand", "raw", "profile.png")),
        banner: fs.readFileSync(dataPath("brand", "raw", "banner.png")),
      };
    } catch (cause) {
      throw new BrandExportError("배경 재사용에 필요한 raw/profile.png와 raw/banner.png를 읽을 수 없습니다. 두 파일을 확인하거나 --skip-generate 없이 기본 디자인을 내보내세요.", { cause });
    }
    // 메타데이터만 읽으면 잘린 파일도 통과할 수 있어 두 배경 전체를 먼저 디코딩한다.
    try {
      for (const buffer of [backgrounds.profile, backgrounds.banner]) {
        const metadata = await sharp(buffer, { failOn: "warning" }).metadata();
        if (!["png", "jpeg", "webp"].includes(metadata.format ?? "")) throw new Error("unsupported background format");
        // 옛 공급자는 확장자와 다른 래스터 형식을 저장할 수 있었다. SVG 등 외부 참조 형식은 읽지 않는다.
        if (metadata.format === "png" && !buffer.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))) {
          throw new Error("incomplete png");
        }
        await sharp(buffer, { failOn: "warning" }).raw().toBuffer();
      }
    } catch (cause) {
      throw new BrandExportError("재사용 배경이 손상됐거나 지원하지 않는 형식입니다. 정상 PNG/JPEG/WebP 배경 두 개를 확인하세요. 새 이미지 요청은 하지 않았습니다.", { cause });
    }
  }

  const render = options.render ?? (await import("./brand-assets")).renderBrandAssets;
  let rendered: Awaited<ReturnType<typeof renderBrandAssets>>;
  try {
    rendered = await render({ ...exportIdentity }, backgrounds);
  } catch (cause) {
    const fonts = cause instanceof Error && cause.message.startsWith("대표 이미지 자막 폰트 준비 실패:");
    throw new BrandExportError(fonts
      ? "브랜드 글꼴을 준비하지 못했습니다. 두 Pretendard 폰트와 thumbnail-fonts.conf를 확인하고 프로세스를 다시 시작하세요."
      : "브랜드 자산을 완성하지 못했습니다. 이름·태그라인의 문자와 길이, 배경 파일을 확인하세요. 기존 내보내기는 유지했습니다.", { cause });
  }
  const assetNames = ["profile.png", "title-pc.png", "cover-mobile.png", "profile-intro.txt"] as const;
  const assets = assetNames.map((name) => {
    const buffer = rendered[name];
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new BrandExportError("브랜드 렌더링 결과가 완전하지 않습니다. 기존 내보내기를 유지했습니다.");
    }
    return { name, buffer, size: buffer.length, sha256: createHash("sha256").update(buffer).digest("hex") };
  });
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const manifest = {
    schemaVersion: 1,
    id,
    identity: exportIdentity,
    createdAt,
    mode: options.reuseBackgrounds ? "cached-backgrounds" : "signature",
    appliedToNaver: false,
    note: "로컬 내보내기이며 네이버에는 적용하지 않았습니다.",
    files: Object.fromEntries(assets.map(({ name, size, sha256 }) => [name, { size, sha256 }])),
  };

  // 렌더가 모두 끝난 뒤 같은 파일 시스템의 전용 임시 디렉터리에서 묶음을 완성한다.
  const directory = path.join(brandDirectory, "exports", id);
  let staging: string | undefined;
  try {
    fs.mkdirSync(brandDirectory, { recursive: true });
    staging = fs.mkdtempSync(path.join(brandDirectory, ".export-"));
    const bundle = path.join(staging, "bundle");
    fs.mkdirSync(bundle);
    for (const { name, buffer } of assets) fs.writeFileSync(path.join(bundle, name), buffer, { flag: "wx" });
    for (const asset of assets) {
      if (createHash("sha256").update(fs.readFileSync(path.join(bundle, asset.name))).digest("hex") !== asset.sha256) {
        throw new Error("written asset checksum mismatch");
      }
    }
    fs.writeFileSync(path.join(bundle, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    const pointer = path.join(staging, "latest.json");
    fs.writeFileSync(pointer, JSON.stringify({
      schemaVersion: 1,
      id,
      directory: `exports/${id}`,
      createdAt,
      appliedToNaver: false,
    }, null, 2) + "\n", { flag: "wx" });
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    fs.renameSync(bundle, directory);
    // 최신 포인터 실패 시에도 완성 묶음은 남긴다. 기존 포인터·루트·캐시는 건드리지 않는다.
    fs.renameSync(pointer, path.join(brandDirectory, "latest.json"));
  } catch (cause) {
    throw new BrandExportError("브랜드 자산 저장에 실패했습니다. 저장 공간·쓰기 권한을 확인한 뒤 다시 실행하세요. 기존 파일과 최신 포인터는 유지했습니다.", { cause });
  } finally {
    try {
      if (staging) fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      // 정리 실패가 원래 오류나 이미 완료된 포인터 교체 결과를 덮지 않게 한다.
    }
  }
  return { directory, files: [...assetNames, "manifest.json"], id, manifest };
}
