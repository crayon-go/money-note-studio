import { mdToHtml, splitBodyForImages, splitIntoParagraphUnits, splitIntoPresentationUnits } from "./markdown";

export interface BodyPresentationBlock {
  sectionIndex: number;
  role: "body" | "closing" | "sources";
  html: string;
  afterImageSection?: number;
}

// 미리보기와 발행 입력이 같은 순서·HTML을 쓴다. 파일 확인과 이미지 상태 판정은 각 소비자가 맡는다.
export function buildBodyPresentation(bodyMd: string): BodyPresentationBlock[] {
  const segments = splitBodyForImages(bodyMd);
  const layout = segments.map((segment) => segment.md).join("\n\n");
  // 400자 저장 슬롯을 넘어가는 펜스도 있으므로 전체 레이아웃에서 경계를 찾는다.
  let offset = 0;
  const units = splitIntoPresentationUnits(layout).map((md) => {
    const start = layout.indexOf(md, offset);
    offset = start + md.length;
    return { start, end: offset };
  });
  const blocks: BodyPresentationBlock[] = [];
  let cursor = 0;
  let unitIndex = 0;
  const append = (boundary: number, block: Omit<BodyPresentationBlock, "html">) => {
    while (unitIndex < units.length && units[unitIndex].end < boundary) unitIndex++;
    const unit = units[unitIndex];
    const end = unit && unit.start < boundary ? Math.max(boundary, unit.end) : boundary;
    const html = mdToHtml(layout.slice(cursor, end).trim());
    // 여러 기존 슬롯이 한 펜스 끝으로 모여도 이미지 참조는 각각 한 번씩 남긴다.
    if (html || block.afterImageSection !== undefined) blocks.push({ ...block, html });
    cursor = end;
  };
  offset = 0;
  for (const segment of segments) {
    const end = offset + segment.md.length;
    if (segment.isClosing) {
      append(end, { sectionIndex: segment.sectionIndex, role: segment.label === "출처" ? "sources" : "closing" });
    } else if (segment.sectionIndex === -1) {
      // 기존 대표 이미지 위치를 좌표로만 쓰고, 실제 삽입은 포함된 렌더 단위 끝으로 미룬다.
      const first = splitIntoParagraphUnits(segment.md)[0] ?? "";
      append(offset + first.length, { sectionIndex: -1, role: "body", afterImageSection: -1 });
      append(end, { sectionIndex: -1, role: "body" });
    } else {
      append(end, { sectionIndex: segment.sectionIndex, role: "body", afterImageSection: segment.sectionIndex });
    }
    offset = end + 2;
  }
  return blocks;
}
