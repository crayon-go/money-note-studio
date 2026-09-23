"use client";

import { Fragment, useState } from "react";
import { buildBodyPresentation, type BodyPresentationBlock } from "@/lib/body-presentation";
import { recoveryImageSourceKey } from "@/lib/recovery-model";

export interface BodyPreviewProps {
  draftId: number;
  title: string;
  bodyMd: string;
  images: readonly {
    sectionIndex: number;
    heading: string;
    imageUrl: string | null;
    status: string;
    error?: string | null;
  }[] | null;
  contentKey: string | null;
  sourceKey: string | null;
  imageError?: string | null;
  updating?: boolean;
}

function PreviewImage({ url, alt }: { url: string; alt: string }) {
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  return error ? (
    <div data-testid="preview-image-fetch-error" className="border border-line bg-raised p-4 text-sm text-ink-mid">
      <p role="alert" className="text-warn-fg">{alt}: {error}</p>
      <button
        type="button"
        data-testid="preview-image-retry"
        className="mt-2 cursor-pointer rounded border border-line-strong bg-surface px-3 py-1.5 text-ink hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
        onClick={() => {
          // 검증된 파일만 다시 읽는다. 이미지 생성·저장·원고 복구는 호출하지 않는다.
          setRetry((value) => value + 1);
          setError(null);
        }}
      >
        이미지 파일만 다시 불러오기
      </button>
      <p className="mt-1 text-xs">이미지를 새로 만들거나 원고를 저장하지 않습니다.</p>
    </div>
  ) : (
    // 원본 비율과 파일 조회 경로를 유지하므로 Next 이미지 최적화를 거치지 않는다.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      key={retry}
      data-testid="preview-image"
      src={retry === 0 ? url : `${url}?retry=${retry}`}
      alt={alt}
      className="block h-auto w-full"
      onError={() => setError("이미지 파일을 불러오지 못했습니다.")}
      onLoad={(event) => {
        const { naturalWidth, naturalHeight } = event.currentTarget;
        if (!Number.isFinite(naturalWidth) || !Number.isFinite(naturalHeight) || naturalWidth <= 0 || naturalHeight <= 0) {
          setError("이미지의 너비와 높이를 확인할 수 없습니다.");
        }
      }}
    />
  );
}

export default function BodyPreview({
  draftId, title, bodyMd, images, contentKey, sourceKey, imageError, updating = false,
}: BodyPreviewProps) {
  const currentKey = recoveryImageSourceKey(title, bodyMd);
  const contentState = !contentKey ? "missing" : contentKey === currentKey ? "matched" : "mismatch";
  const sourceState = sourceKey == null ? "legacy" : sourceKey === currentKey ? "matched" : "mismatch";
  const notices: { code: string; message: string; error?: boolean }[] = [];
  if (updating) notices.push({ code: "updating", message: "미리보기를 갱신 중입니다. 확인이 끝날 때까지 이미지는 자리만 표시합니다." });
  if (contentState === "missing") notices.push({ code: "content-missing", message: "저장된 제목·본문과 이미지 목록의 대응을 확인할 수 없어 이미지를 표시하지 않습니다." });
  if (contentState === "mismatch") notices.push({ code: "content-mismatch", message: "현재 제목·본문이 이미지 목록을 조회한 원고와 달라 이미지를 표시하지 않습니다." });
  if (sourceState === "mismatch") notices.push({ code: "source-mismatch", message: "이미지를 만든 원본이 현재 제목·본문과 명시적으로 다릅니다. 이전 이미지를 표시하지 않습니다.", error: true });
  if (imageError != null) notices.push({ code: "image-error", message: `이미지 정보를 확인하지 못해 이미지를 표시하지 않습니다.${imageError ? ` ${imageError}` : ""}`, error: true });
  const blocked = notices.length > 0;

  let blocks: BodyPresentationBlock[] = [];
  let renderFailed = false;
  try {
    blocks = buildBodyPresentation(bodyMd);
  } catch {
    // 변환 실패도 원문은 읽을 수 있게 남긴다. 미리보기에서 원고를 교정하거나 저장하지 않는다.
    renderFailed = true;
  }

  return (
    <section
      data-testid="body-preview"
      data-content-state={contentState}
      data-source-state={sourceState}
      aria-label="발행용 본문·이미지 순서 미리보기"
      className="min-w-0 text-ink"
    >
      <div className="mb-4 space-y-2 border-b border-line pb-3 text-xs leading-relaxed text-ink-mid">
        <p>발행용 본문·이미지 순서 미리보기입니다. 네이버의 간격·AI 활용 표시·관련글 카드는 달라질 수 있습니다. 이미지 아래 회색 설명은 위치 확인용이며 발행하지 않습니다.</p>
        {notices.map((notice) => (
          <p key={notice.code} data-preview-notice={notice.code} role={notice.error ? "alert" : "status"} className="text-warn-fg">
            {notice.message}
          </p>
        ))}
        {sourceState === "legacy" && !blocked && images?.some((image) => image.status === "done") && (
          <p data-preview-notice="legacy" className="text-warn-fg">
            이미지 생성 원본 기록이 없는 이전 자료입니다. 저장된 원고와 목록이 일치해도 이미지가 이 원고에서 만들어졌는지는 검증되지 않았습니다.
          </p>
        )}
      </div>
      <article aria-label="발행 본문" className="mx-auto w-full min-w-0 max-w-[693px] bg-surface text-[16px] leading-[1.9] [overflow-wrap:anywhere]">
        <h2 data-testid="preview-title" className="mb-6 text-2xl leading-snug font-bold tracking-tight text-ink">{title || "제목 없음"}</h2>
        {renderFailed ? (
          <div data-testid="preview-text-fallback">
            <p role="alert" className="mb-3 text-sm text-warn-fg">발행용 본문 변환에 실패해 원문을 표시합니다. 원고는 변경하지 않았습니다.</p>
            <pre className="whitespace-pre-wrap font-sans text-[16px] leading-[1.9]">{bodyMd}</pre>
          </div>
        ) : blocks.length === 0 ? (
          <p data-testid="preview-empty" className="py-6 text-sm text-ink-mid">미리 볼 본문이 없습니다.</p>
        ) : blocks.map((block, index) => {
          const slot = block.afterImageSection;
          const matches = slot === undefined ? [] : (images ?? []).filter((image) => image.sectionIndex === slot);
          const image = matches.length === 1 ? matches[0] : undefined;
          const label = slot === -1 ? "대표 이미지" : `본문 이미지 ${(slot ?? 0) + 1}`;
          const prefix = `/api/drafts/${draftId}/thumbnails/images/`;
          const url = image?.imageUrl;
          // URL 정규화로 다른 경로를 허용하지 않는다. 현재 초안의 파일 GET 규칙과 같은 허용 목록이다.
          const safeUrl = Number.isSafeInteger(draftId) && draftId > 0 && typeof url === "string" && url === url.trim() &&
            url.startsWith(prefix) && /^[a-zA-Z0-9._-]+\.(png|jpg)$/.test(url.slice(prefix.length)) ? url : null;
          let reason: string | null = null;
          let slotState = "ready";
          if (blocked) {
            slotState = "blocked";
            reason = "원고·이미지 대응 확인이 끝나지 않아 이 자리에 이미지를 표시하지 않습니다.";
          } else if (matches.length > 1) {
            slotState = "duplicate";
            reason = "같은 자리에 이미지 기록이 중복되어 표시하지 않습니다.";
          } else if (!image) {
            slotState = "missing";
            reason = "이 자리에 해당하는 이미지 기록이 없습니다.";
          } else if (image.status !== "done") {
            slotState = image.status === "failed" ? "failed" : "pending";
            reason = image.status === "failed" ? `이미지 생성이 실패했습니다.${image.error ? ` ${image.error}` : ""}` : "이 자리의 이미지가 아직 준비되지 않았습니다.";
          } else if (!safeUrl) {
            slotState = "invalid-url";
            reason = "현재 초안의 허용된 이미지 파일 주소가 없어 표시하지 않습니다.";
          }
          const caption = image?.heading && image.heading !== label ? `${label} · ${image.heading}` : label;
          return (
            <Fragment key={`${block.sectionIndex}:${block.role}:${index}`}>
              <div
                data-testid="preview-body-block"
                data-section-index={block.sectionIndex}
                data-block-role={block.role}
                className="min-w-0 overflow-x-auto"
                // 공유 변환기가 이스케이프·링크 검사를 끝낸 HTML만 렌더하며 문단 간격을 덮지 않는다.
                dangerouslySetInnerHTML={{ __html: block.html }}
              />
              {slot !== undefined && (
                <figure
                  data-testid="preview-image-slot"
                  data-section-index={slot}
                  data-slot-state={slotState}
                  className="mx-auto my-6 w-full"
                >
                  {reason || !safeUrl ? (
                    <div
                      data-testid="preview-image-placeholder"
                      role={slotState === "failed" || slotState === "duplicate" || slotState === "invalid-url" ? "alert" : undefined}
                      className="flex min-h-32 items-center justify-center border border-dashed border-line bg-raised p-4 text-sm text-ink-mid"
                    >
                      <p>{label}: {reason}</p>
                    </div>
                  ) : (
                    <PreviewImage key={`${draftId}:${slot}:${safeUrl}`} url={safeUrl} alt={caption} />
                  )}
                  <figcaption className="mt-1.5 text-xs leading-relaxed text-ink-mid">{caption}</figcaption>
                </figure>
              )}
            </Fragment>
          );
        })}
      </article>
    </section>
  );
}
