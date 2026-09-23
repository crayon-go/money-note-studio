import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { BodyImagesPayload } from "./db";
import { dataPath } from "./data-path";

export async function imageFileIsUsable(url: string, draftId: number): Promise<boolean> {
  if (!Number.isSafeInteger(draftId) || draftId < 1 || typeof url !== "string") return false;
  const match = url.match(/^\/api\/drafts\/(\d+)\/thumbnails\/images\/([a-zA-Z0-9._-]+)$/);
  if (!match || match[1] !== String(draftId)) return false;
  try {
    const root = await fs.realpath(dataPath());
    const directory = path.join(root, "thumbnails", String(draftId));
    // 운영 이미지는 실행 시 읽는다. 빌드가 기존 파일을 배포 자산으로 수집하지 않게 한다.
    const file = path.join(/* turbopackIgnore: true */ directory, match[2]);
    if (path.dirname(file) !== directory || await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) return false;
    const buffer = await fs.readFile(file);
    const metadata = await sharp(buffer, { failOn: "warning" }).metadata();
    if (!["png", "jpeg", "webp"].includes(metadata.format ?? "")) return false;
    // libpng는 픽셀이 온전하면 IEND 누락을 허용한다. 브랜드 raw 검사와 같은 완결성 조건이다.
    if (metadata.format === "png" && !buffer.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))) return false;
    // 헤더만 읽으면 잘린 파일도 통과한다. 전체 픽셀을 디코딩하며 결과를 캐시하지 않는다.
    await sharp(buffer, { failOn: "warning" }).raw().toBuffer();
    return true;
  } catch {
    // 누락·손상·외부 경로는 승인하지 않는다. 복구 호출자가 해당 슬롯만 다시 만든다.
    return false;
  }
}

// 원본 키·필수 슬롯 검사는 기존 게이트의 책임이다. 준비 중 묶음은 현재 사진으로 승인하지 않는다.
export async function imagePayloadIssues(
  draftId: number, payload: BodyImagesPayload | null | undefined
): Promise<string[]> {
  const issues: string[] = [];
  const indexes = new Set<number>();
  for (const image of Array.isArray(payload?.images) ? payload.images : []) {
    if (!image || !Number.isSafeInteger(image.sectionIndex) || image.sectionIndex < -1 ||
      indexes.has(image.sectionIndex) || !["done", "failed"].includes(image.status)) {
      issues.push("이미지 자리 기록이 잘못되었거나 중복되어 있습니다. 다시 준비해 주세요.");
      continue;
    }
    indexes.add(image.sectionIndex);
    if (image.status !== "done") continue;
    if (!image.imageUrl || !await imageFileIsUsable(image.imageUrl, draftId)) {
      issues.push(image.sectionIndex === -1 ? "대표 이미지 파일을 읽을 수 없습니다. 다시 준비해 주세요." :
        `본문 이미지 ${image.sectionIndex + 1}번 파일을 읽을 수 없습니다. 다시 준비해 주세요.`);
    }
  }
  return [...new Set(issues)];
}
