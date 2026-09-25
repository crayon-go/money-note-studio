import { repairReaderPerspective } from "./content-repair-rules";
import { splitBodyForImages } from "./markdown";

// 이미 저장된 이미지 sourceKey·appliedContentHash가 이 값에 묶여 있다. 계산식을 바꾸면 기존 사진이 전부 불일치가 된다.
export function stableTextId(kind: "source" | "excerpt" | "requirement", text: string): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ text.charCodeAt(i), 0x85ebca6b);
  }
  return `${kind}_${(a >>> 0).toString(16).padStart(8, "0")}${(b >>> 0).toString(16).padStart(8, "0")}`;
}

// 클라이언트(편집 화면)도 쓰므로 DB·node 모듈을 끌어오지 않는다.
export function draftContentHash(title: string, bodyMd: string): string {
  // URL·코드·문단 경계를 지우지 않는다. 허용된 교정이어도 이미지 조각이 옮겨지면 다른 원고다.
  return stableTextId("excerpt", JSON.stringify([title, repairReaderPerspective(bodyMd),
    splitBodyForImages(bodyMd).map((segment) => [segment.sectionIndex, segment.isClosing, repairReaderPerspective(segment.md)])]));
}
