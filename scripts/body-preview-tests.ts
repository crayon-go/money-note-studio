import assert from "node:assert/strict";
import { TINY_PNG } from "./image-fixture";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import BodyPreview, { type BodyPreviewProps } from "../src/app/edit/[id]/body-preview";
import { GET } from "../src/app/api/drafts/[id]/body-images/route";
import { buildBodyPresentation } from "../src/lib/body-presentation";
import { dataPath } from "../src/lib/data-path";
import { db, type BodyImagesPayload } from "../src/lib/db";
import { SQL_NOW } from "../src/lib/kst";
import { countBodyChars, imageSlotsForBody, mdToHtml, normalizeGeneratedMarkdown, splitBodyForImages, splitIntoParagraphUnits } from "../src/lib/markdown";
import { buildBodyBlocks } from "../src/lib/naver-worker";
import { recoveryImageSourceKey } from "../src/lib/recovery-model";

export async function runBodyPreviewTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.NAVER_BLOG_DATA_DIR, "격리 DB에서만 미리보기를 검증합니다.");
  assert.notEqual(path.resolve(dataPath()), path.resolve("data"));
  const conn = db();
  assert.equal(path.resolve(conn.name), path.resolve(dataPath("studio.db")));
  const snapshot = () => (conn.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => [name, conn.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all()]);
  const originalDb = snapshot();
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  let fixtureDir: string | undefined;
  conn.exec("SAVEPOINT body_preview_tests");
  globalThis.fetch = async () => { fetches++; throw new Error("미리보기 테스트 외부 호출 금지"); };
  try {
    const title = "예금 적용 조건";
    const paragraphs = Object.freeze(Array.from({ length: 18 }, (_, i) => `${"가".repeat(58)}${String(i + 1).padStart(2, "0")}.`));
    const body = paragraphs.join("\n\n");
    const source = "출처: [기관 안내 원문](https://example.test/source) (발표일: 미확인 / 시행일: 미확인 / 귀속·적용기간: 미확인 / 원문 조회: 2026-09-20T00:00:00.000Z)";
    const closing = "한줄 코멘트. 적용 조건을 확인한다.\n\n기존 안내 문구를 보존한다.";
    const quote = ":::quote\n첫 원문 문장이다.\n\n둘째 원문 문장이다.\n:::";
    const longFence = "````text\n**literal-start**\n```\n\n**literal-end**\n\n````";
    const nestedFence = ":::quote\n~~~~text\n::: \n\n**literal-start**\n~~~\n\n**literal-end**\n\n~~~~\n\n인용 끝\n:::";
    const hugeFence = `~~~~text\n**literal-start**\n~~~\n\n${["x", "y", "z"].map((letter) => `**${letter.repeat(410)}**`).join("\n\n")}`;
    const atomicFixtures = [longFence, nestedFence, `${hugeFence}\n\n~~~~`, hugeFence,
      `:::quote\n${hugeFence}`, `:::quote\n${hugeFence}\n\n~~~~\n\n인용 끝\n:::`]
      .map((first, i) => ({ first, bodyMd: i === 3 || i === 4 ? first : `${first}\n\n**after**`, atomic: true }));
    const fixtures = Object.freeze([
      Object.freeze({ bodyMd: body, first: paragraphs[0] }),
      Object.freeze({ bodyMd: `${body}\n\n${closing}`, first: paragraphs[0] }),
      Object.freeze({ bodyMd: `${body}\n\n${source}`, first: paragraphs[0] }),
      Object.freeze({ bodyMd: `${body}\n\n${closing}\n\n${source}`, first: paragraphs[0] }),
      ...[quote, "```text\n첫 코드\n\n둘째 코드\n```", "~~~text\n첫 코드\n\n둘째 코드\n~~~"].map((first) =>
        Object.freeze({ bodyMd: `${first}\n\n뒤 문단이다.`, first })),
      ...atomicFixtures.map((fixture) => Object.freeze(fixture)),
    ]);
    const storedContract = () => JSON.stringify(fixtures.map(({ bodyMd }) => ({
      units: splitIntoParagraphUnits(bodyMd), segments: splitBodyForImages(bodyMd),
      slots: imageSlotsForBody(bodyMd), count: countBodyChars(bodyMd),
      normalized: normalizeGeneratedMarkdown(bodyMd), hash: recoveryImageSourceKey(title, bodyMd),
    })));
    const storedBefore = storedContract();
    // 렌더 경계 수정 전 저장 계약의 스냅샷이다. 전후 비교만으로는 분할기 변경을 잡지 못한다.
    assert.equal(createHash("sha256").update(storedBefore).digest("hex"), "0be7482368b844535259743837d0f683a07dd8ad9cf2ad767606936f71692ffb");
    const frozenInput = JSON.stringify(fixtures);
    const normal = buildBodyPresentation(body);
    // 공유 함수를 기대값으로 되부르지 않는 독립적인 문단·이미지 경계 계약이다.
    assert.deepEqual(normal, [
      { sectionIndex: -1, role: "body", html: mdToHtml(paragraphs[0]), afterImageSection: -1 },
      { sectionIndex: -1, role: "body", html: mdToHtml(paragraphs.slice(1, 7).join("\n\n")) },
      { sectionIndex: 0, role: "body", html: mdToHtml(paragraphs.slice(7, 14).join("\n\n")), afterImageSection: 0 },
      { sectionIndex: 1, role: "body", html: mdToHtml(paragraphs.slice(14).join("\n\n")), afterImageSection: 1 },
    ]);
    for (const [tail, role] of [[closing, "closing"], [source, "sources"], [`${closing}\n\n${source}`, "closing"]] as const) {
      const result = buildBodyPresentation(`${body}\n\n${tail}`);
      assert.deepEqual(result.slice(0, -1), normal);
      assert.deepEqual(result.at(-1), { sectionIndex: 2, role, html: mdToHtml(tail) });
    }
    assert.deepEqual(buildBodyPresentation(" \n\n"), []);
    const editorSource = await fs.readFile(path.join(process.cwd(), "src/app/edit/[id]/page.tsx"), "utf8");
    const generation = editorSource.slice(editorSource.indexOf("async function generateImages("), editorSource.indexOf("async function regenerateImage("));
    const regeneration = editorSource.slice(editorSource.indexOf("async function regenerateImage("), editorSource.indexOf("async function save("));
    assert.match(editorSource, /\[imageGenerationError, setImageGenerationError\] = useState<string \| null>\(null\)/);
    const hideImages = editorSource.match(/const hideImages = ([\s\S]*?);/)?.[1];
    assert.ok(hideImages);
    assert.doesNotMatch(hideImages, /imageGenerationError/);
    for (const guard of [/!currentImageKey/, /imageBinding\.contentKey !== currentImageKey/,
      /imageBinding\.sourceKey !== null && imageBinding\.sourceKey !== currentImageKey/,
      /imageError !== null/, /imgGenerating/, /imgRegen\.size > 0/, /recovering/]) assert.match(hideImages, guard);
    assert.match(editorSource, /if \(imageGenerationError\) errors\.push\(\{[^\n]*message: imageGenerationError/);
    assert.match(editorSource, /imageError=\{imageError\}/);
    assert.doesNotMatch(editorSource, /(?:imageError|updating)=\{[^}]*imageGenerationError/);
    assert.match(generation, /type === "partial"\) \{\s*setImageGenerationError\(/);
    assert.match(generation, /if \(!terminalSeen\) throw new Error/);
    assert.match(generation, /if \(terminalSeen && !observer.signal.aborted\) setImgGenerating\(false\)/);
    assert.match(generation, /method: observeOnly \? "GET" : "POST"/);
    assert.doesNotMatch(generation.slice(0, generation.indexOf("} finally {")), /setImages\(/,
      "SSE 후보는 설치된 이미지 목록을 덮지 않는다");
    for (const [operation, responseName, dataName, release] of [
      [regeneration, "imageResponse", "imageData", "setImgRegen("],
    ]) {
      const finalStart = operation.indexOf("} finally {");
      assert.ok(finalStart > 0);
      const finalRead = operation.slice(finalStart);
      assert.match(operation.slice(0, finalStart), /catch[\s\S]*setImageGenerationError/);
      assert.match(finalRead, /await fetch\(`\/api\/drafts\/\$\{id\}\/body-images`, \{ cache: "no-store" \}\)/);
      assert.ok(finalRead.includes(`if (!${responseName}.ok) throw new Error`));
      const read = finalRead.indexOf(`await ${responseName}.json()`);
      assert.ok(read >= 0);
      assert.ok(finalRead.indexOf("setImageBinding(") > read);
      assert.ok(finalRead.indexOf(`setImageError(${dataName}.readError ?? null)`) > read,
        "재조회 성공은 이전 읽기 오류를 지우되 생성 오류는 그대로 남긴다.");
      assert.doesNotMatch(finalRead, /setImageGenerationError/);
      assert.match(finalRead, /catch[\s\S]*setImageError/);
      assert.ok(finalRead.lastIndexOf(release) > finalRead.lastIndexOf("setImageError("),
        "성공·실패 모두 원고 대응 재조회가 끝난 뒤 갱신 상태를 해제한다.");
    }

    const topicId = Number(conn.prepare(`INSERT INTO topics(title,category,status,created_at)
      VALUES (?,'금융','review',${SQL_NOW})`).run(title).lastInsertRowid);
    const draftId = Number(conn.prepare(`INSERT INTO drafts(topic_id,title,body_md,generated_at,updated_at)
      VALUES (?,?,?,${SQL_NOW},${SQL_NOW})`).run(topicId, title, body).lastInsertRowid);
    const dir = dataPath("thumbnails", String(draftId));
    await assert.rejects(fs.access(dir), { code: "ENOENT" });
    await fs.mkdir(dir, { recursive: true });
    fixtureDir = dir;
    const png = TINY_PNG;
    for (const slot of [-1, 0, 1]) await fs.writeFile(path.join(dir, `slot-${slot}.png`), png);
    const images: BodyImagesPayload["images"] = [-1, 0, 1].map((sectionIndex) => ({
      sectionIndex, heading: `이미지 ${sectionIndex}`, status: "done",
      imageUrl: `/api/drafts/${draftId}/thumbnails/images/slot-${sectionIndex}.png`,
    }));
    const contentKey = recoveryImageSourceKey(title, body);
    const payload: BodyImagesPayload = { generatedAt: "2026-09-20T00:00:00.000Z", sourceKey: contentKey, images };
    const props: BodyPreviewProps = { draftId, title, bodyMd: body, images, contentKey, sourceKey: contentKey };
    const render = (patch: Partial<BodyPreviewProps> = {}) => renderToStaticMarkup(createElement(BodyPreview, { ...props, ...patch }));
    const imgUrls = (html: string) => [...html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)].map((match) => match[1]);

    const renderingFixtures = [
      ...fixtures,
      ...atomicFixtures.map((fixture) => ({ ...fixture, first: "도입 문단이다.", bodyMd: `도입 문단이다.\n\n${fixture.bodyMd}` })),
      { first: `${hugeFence}\n\n${closing}\n\n${source}`, bodyMd: `${hugeFence}\n\n${closing}\n\n${source}`, atomic: true },
    ];
    for (const fixture of renderingFixtures) {
      const shared = buildBodyPresentation(fixture.bodyMd);
      const before = JSON.stringify(shared);
      shared.forEach(Object.freeze);
      Object.freeze(shared);
      assert.deepEqual(buildBodyPresentation(fixture.bodyMd), shared, "동일 원문은 동일 블록을 만든다");
      const firstLayout = splitIntoParagraphUnits(fixture.first).join("\n\n");
      assert.equal(shared[0].html, mdToHtml(firstLayout), "기존 공백 정리는 유지하되 첫 인용·코드 안에 이미지를 끼우면 안 된다");
      assert.equal(shared[0].afterImageSection, -1);
      assert.deepEqual(shared.flatMap((block) => block.afterImageSection === undefined ? [] : [block.afterImageSection]),
        imageSlotsForBody(fixture.bodyMd).map((slot) => slot.sectionIndex), "저장된 이미지 순서·개수는 그대로다");
      assert.ok(shared.every((block) => block.html || block.afterImageSection !== undefined), "이미지도 내용도 없는 블록은 남기지 않는다");
      if ("atomic" in fixture) {
        const layout = splitBodyForImages(fixture.bodyMd).map((segment) => segment.md).join("\n\n");
        const joined = shared.filter((block) => block.html).map((block) => block.html).join("\n");
        assert.equal(joined, mdToHtml(layout), "슬롯을 가로지른 펜스도 전체 본문과 같은 HTML이다");
        const code = [...joined.matchAll(/<pre\b[^>]*><code\b[^>]*>([\s\S]*?)<\/code><\/pre>/g)];
        assert.equal(code.length, 1);
        assert.match(code[0][1], /\*\*literal-start\*\*/);
        assert.doesNotMatch(code[0][1], /<b\b|after/);
        if (fixture.bodyMd.endsWith("**after**")) {
          assert.match(joined, /<p[^>]*><b[^>]*>after<\/b><\/p>/);
          assert.ok(joined.indexOf(">after</b>") > joined.indexOf("</code></pre>"));
        }
        if (fixture.first.startsWith("~~~~") && fixture.first.includes("x".repeat(410))) {
          assert.ok(splitBodyForImages(fixture.bodyMd).length >= 3, "큰 펜스가 실제 기존 슬롯 여러 개를 가로지른다");
          assert.ok(shared.some((block) => block.html === "" && block.afterImageSection === 0), "겹친 경계의 이미지도 빈 HTML 블록으로 보존한다");
        }
      }
      const worker = buildBodyBlocks(fixture.bodyMd, JSON.stringify(payload));
      assert.deepEqual(worker, shared.map((block) => ({ html: block.html,
        ...(block.afterImageSection === undefined ? {} : { after: [{ type: "image", filePath: path.join(dir, `slot-${block.afterImageSection}.png`) }] }),
      })));
      const key = recoveryImageSourceKey(title, fixture.bodyMd);
      const html = render({ bodyMd: fixture.bodyMd, contentKey: key, sourceKey: key });
      const events = [...html.matchAll(/<(?:div|figure)\b[^>]*data-testid="preview-(body-block|image-slot)"[^>]*>/g)]
        .map(([tag, kind]) => ({ kind, section: Number(tag.match(/data-section-index="(-?\d+)"/)![1]),
          role: tag.match(/data-block-role="([^"]+)"/)?.[1] }));
      assert.deepEqual(events, shared.flatMap((block) => [
        { kind: "body-block", section: block.sectionIndex, role: block.role },
        ...(block.afterImageSection === undefined ? [] : [{ kind: "image-slot", section: block.afterImageSection, role: undefined }]),
      ]));
      const htmlBlocks = [...html.matchAll(/<div\b[^>]*data-testid="preview-body-block"[^>]*>([\s\S]*?)<\/div>(?=<figure|<div|<\/article>)/g)].map((match) => match[1]);
      assert.deepEqual(htmlBlocks, shared.map((block) => block.html));
      assert.deepEqual(imgUrls(html), shared.flatMap((block) => block.afterImageSection === undefined ? [] : [images.find((image) => image.sectionIndex === block.afterImageSection)!.imageUrl]));
      assert.equal(JSON.stringify(shared), before);
    }
    assert.equal(JSON.stringify(fixtures), frozenInput);
    assert.equal(storedContract(), storedBefore, "렌더링 전후 저장 분할·정규화·개수·해시는 바뀌지 않는다");

    const inputSnapshot = JSON.stringify(props);
    images.forEach(Object.freeze);
    Object.freeze(images);
    Object.freeze(props);
    assert.match(render(), /data-content-state="matched" data-source-state="matched"/);
    assert.deepEqual(imgUrls(render()), images.map((image) => image.imageUrl));
    const legacy = render({ sourceKey: null });
    assert.match(legacy, /data-preview-notice="legacy"/);
    assert.deepEqual(imgUrls(legacy), images.map((image) => image.imageUrl));
    for (const [patch, notice] of [
      [{ title: `${title} 수정` }, "content-mismatch"],
      [{ bodyMd: `${body}\n\n편집한 문장이다.` }, "content-mismatch"],
      [{ contentKey: "other" }, "content-mismatch"],
      [{ contentKey: null }, "content-missing"],
      [{ sourceKey: "other" }, "source-mismatch"],
      [{ imageError: "손상된 기록" }, "image-error"],
      [{ imageError: "" }, "image-error"],
      [{ updating: true }, "updating"],
    ] as const) {
      const html = render(patch);
      assert.ok(html.includes(`data-preview-notice="${notice}"`));
      assert.deepEqual(imgUrls(html), []);
      assert.match(html, /data-slot-state="blocked"/);
    }
    for (const missing of [null, []]) {
      const html = render({ images: missing });
      assert.deepEqual(imgUrls(html), []);
      assert.equal((html.match(/data-slot-state="missing"/g) ?? []).length, 3);
      assert.match(html, /data-testid="preview-image-placeholder"/);
    }
    for (const [slotImages, state] of [
      [[{ ...images[0], status: "failed", error: "실패 원인" }], "failed"],
      [[{ ...images[0], status: "pending" }], "pending"],
      [[images[0], images[0]], "duplicate"],
      ...[null, "https://example.test/remote.png", "//example.test/remote.png", "javascript:alert(1)",
        `/api/drafts/${draftId + 1}/thumbnails/images/slot--1.png`,
        `${images[0].imageUrl}?other=1`, `${images[0].imageUrl} `,
        `/api/drafts/${draftId}/thumbnails/images/../slot--1.png`,
        `/api/drafts/${draftId}/thumbnails/images/%2e%2e.png`,
        `/api/drafts/${draftId}/thumbnails/images/file.svg`]
        .map((imageUrl) => [[{ ...images[0], imageUrl }], "invalid-url"] as const),
    ] as const) {
      const html = render({ images: slotImages });
      assert.ok(html.includes(`data-section-index="-1" data-slot-state="${state}"`));
      assert.deepEqual(imgUrls(html), []);
      if (state !== "pending") assert.match(html, /data-testid="preview-image-placeholder" role="alert"/);
    }
    const raw = '<script>alert("x")</script><img src="https://example.test/pixel" onerror="alert(1)">';
    const rawKey = recoveryImageSourceKey(raw, raw);
    const escaped = render({ title: raw, bodyMd: raw, images: [], contentKey: rawKey, sourceKey: rawKey });
    assert.doesNotMatch(escaped, /<(?:script|img|iframe|svg)\b/i);
    assert.match(escaped, /&lt;script&gt;/);
    assert.match(escaped, /&lt;img/);
    assert.match(render({ bodyMd: "" }), /data-testid="preview-empty"/);
    assert.equal(JSON.stringify(props), inputSnapshot, "SSR이 원고·이미지 입력을 변경하면 안 된다");

    // 미리보기의 빈 자리는 발행 허가가 아니다. 실제 파일이 사라지면 워커는 계속 막는다.
    for (const value of [null, "{", JSON.stringify({ ...payload, images: [] })]) assert.throws(() => buildBodyBlocks(body, value));
    for (const sectionIndex of [-1, 0, 1]) {
      const file = path.join(dir, `slot-${sectionIndex}.png`);
      await fs.unlink(file);
      try {
        assert.throws(() => buildBodyBlocks(body, JSON.stringify(payload)), sectionIndex === -1 ? /대표 이미지 파일이 없습니다/ : /본문 이미지 파일이 없습니다/);
      } finally { await fs.writeFile(file, png); }
    }
    assert.ok(buildBodyBlocks(body, JSON.stringify(payload)), "파일 복원 뒤 같은 입력으로 다시 조립한다");

    const store = (value: unknown, rawJson = false) => conn.prepare(`INSERT INTO draft_body_images(draft_id,payload,generated_at)
      VALUES (?,?,${SQL_NOW}) ON CONFLICT(draft_id) DO UPDATE SET payload=excluded.payload`).run(draftId, rawJson ? String(value) : JSON.stringify(value));
    const get = async (id = String(draftId), status = 200) => {
      const before = snapshot();
      const changes = conn.prepare("SELECT total_changes() AS count").get();
      const response = await GET(new Request(`http://localhost/api/drafts/${id}/body-images`), { params: Promise.resolve({ id }) });
      assert.equal(response.status, status);
      const result = await response.json();
      assert.deepEqual(snapshot(), before, "GET은 어떤 DB 테이블도 바꾸지 않는다");
      assert.deepEqual(conn.prepare("SELECT total_changes() AS count").get(), changes, "같은 값으로 다시 쓰는 UPDATE도 금지한다");
      assert.equal(fetches, 0);
      return result;
    };
    const absent = await get();
    assert.equal(absent.contentKey, contentKey);
    assert.equal(absent.sourceKey, null);
    assert.equal(absent.readError, null);
    assert.ok(absent.sections.every((image: { status: string; imageUrl: unknown }) => image.status === "pending" && image.imageUrl === null));
    store(payload);
    const loaded = await get();
    assert.equal(loaded.contentKey, contentKey);
    assert.equal(loaded.sourceKey, contentKey);
    assert.equal(loaded.readError, null);
    assert.deepEqual(loaded.sections.map((image: { sectionIndex: number; imageUrl: string; status: string }) =>
      [image.sectionIndex, image.imageUrl, image.status]), images.map((image) => [image.sectionIndex, image.imageUrl, image.status]));
    assert.deepEqual(imgUrls(render({ images: loaded.sections, contentKey: loaded.contentKey, sourceKey: loaded.sourceKey, imageError: loaded.readError })), images.map((image) => image.imageUrl));
    // 부분 생성 실패는 목록 조회 실패가 아니다. 실패 자리만 비우고 앞뒤의 정상 사진은 표시한다.
    for (const failedSlot of [-1, 0, 1]) {
      store({ ...payload, images: images.map((image) => image.sectionIndex === failedSlot
        ? { ...image, status: "failed", imageUrl: null, error: "오프라인 부분 생성 실패" } : image) });
      const partial = await get();
      assert.equal(partial.readError, null);
      assert.equal(partial.contentKey, contentKey);
      assert.equal(partial.sourceKey, contentKey);
      const html = render({ images: partial.sections, contentKey: partial.contentKey, sourceKey: partial.sourceKey,
        imageError: partial.readError, updating: false });
      assert.deepEqual(imgUrls(html), images.filter((image) => image.sectionIndex !== failedSlot).map((image) => image.imageUrl));
      const slots = [...html.matchAll(/<figure\b[^>]*data-section-index="(-?\d+)" data-slot-state="([^"]+)"[^>]*>([\s\S]*?)<\/figure>/g)];
      assert.deepEqual(slots.map(([, section, state]) => [Number(section), state]),
        [-1, 0, 1].map((section) => [section, section === failedSlot ? "failed" : "ready"]));
      for (const [, section, , markup] of slots) {
        if (Number(section) === failedSlot) {
          assert.match(markup, /data-testid="preview-image-placeholder" role="alert"/);
          assert.match(markup, /오프라인 부분 생성 실패/);
          assert.deepEqual(imgUrls(markup), []);
        } else {
          assert.doesNotMatch(markup, /preview-image-placeholder/);
          assert.equal(imgUrls(markup).length, 1);
        }
      }
      assert.doesNotMatch(html, /data-preview-notice="(?:image-error|updating)"|data-slot-state="blocked"/);
    }
    store({ generatedAt: payload.generatedAt, images });
    const old = await get();
    assert.equal(old.sourceKey, null);
    assert.equal(old.readError, null);
    assert.match(render({ images: old.sections, contentKey: old.contentKey, sourceKey: old.sourceKey }), /data-preview-notice="legacy"/);
    store({ ...payload, sourceKey: "known-old-source" });
    const mismatch = await get();
    assert.equal(mismatch.sourceKey, "known-old-source");
    assert.equal(mismatch.readError, null, "기존 원본 불일치는 JSON 손상과 구분한다");
    assert.deepEqual(imgUrls(render({ images: mismatch.sections, contentKey: mismatch.contentKey, sourceKey: mismatch.sourceKey })), []);

    const candidateImages = [
      { ...images[0], imageUrl: `/api/drafts/${draftId}/thumbnails/images/candidate.png` },
      { ...images[1], status: "failed", imageUrl: null, error: "준비 후보 실패" },
    ];
    for (const installedKey of [undefined, "old-installed", contentKey]) {
      store({ ...payload, sourceKey: installedKey, preparation: { sourceKey: contentKey, generatedAt: payload.generatedAt, images: candidateImages } });
      const prepared = await get();
      assert.equal(prepared.sourceKey, installedKey ?? null);
      assert.equal(prepared.preparation.sourceKey, contentKey);
      assert.equal(prepared.preparationReadError, null);
      assert.deepEqual(prepared.preparation.sections.map((image: { status: string }) => image.status), ["done", "failed", "pending"]);
      assert.equal(prepared.preparation.sections[1].error, "준비 후보 실패");
      assert.equal(prepared.preparation.sections[0].imageUrl, candidateImages[0].imageUrl);
      assert.deepEqual(prepared.sections, loaded.sections, "현재 후보가 구버전·불일치 설치분을 인증하거나 교체하지 않는다");
      assert.ok(!imgUrls(render({ images: prepared.sections, contentKey, sourceKey: prepared.sourceKey })).includes(candidateImages[0].imageUrl!));
      assert.deepEqual(await get(), prepared, "새로고침에도 준비 완료·실패·대기를 그대로 조회한다");
    }
    store({ ...payload, preparation: { sourceKey: "other-candidate", generatedAt: payload.generatedAt, images: candidateImages } });
    assert.equal((await get()).preparation, null);
    for (const preparation of [null, {}, { sourceKey: contentKey, generatedAt: payload.generatedAt, images: [images[0], images[0]] }]) {
      store({ ...payload, preparation });
      const brokenCandidate = await get();
      assert.equal(brokenCandidate.preparation, null);
      assert.equal(typeof brokenCandidate.preparationReadError, "string");
      assert.equal(brokenCandidate.readError, null);
      assert.deepEqual(brokenCandidate.sections, loaded.sections, "후보 손상은 설치된 사진을 숨기지 않는다");
    }

    for (const malformed of [null, [], 1, {}, { ...payload, sourceKey: 1 }, { ...payload, sourceKey: null },
      { ...payload, sourceKey: "" }, { ...payload, sourceKey: "   " },
      { ...payload, generatedAt: null }, { ...payload, images: {} }, { ...payload, images: [images[0], images[0]] },
      ...[null, [], {}, ...[{ sectionIndex: -2 }, { sectionIndex: 0.5 }, { sectionIndex: "0" },
        { sectionIndex: Number.MAX_SAFE_INTEGER + 1 }, { heading: null }, { imageUrl: {} }, { status: "pending" },
        { error: 1 }, { modelUsed: null }, { fallbackFrom: [] }].map((patch) => ({ ...images[0], ...patch }))]
        .map((image) => ({ ...payload, images: [images[1], image] })),
    ]) {
      store(malformed);
      const result = await get();
      assert.equal(typeof result.readError, "string", `잘못된 이미지 기록: ${JSON.stringify(malformed)}`);
      assert.ok(result.readError.length > 0);
      assert.equal(result.contentKey, contentKey);
      assert.ok(result.sections.every((image: { imageUrl: unknown; status: string }) => image.imageUrl === null && image.status === "pending"), "일부 정상 기록도 함께 보류한다");
      assert.deepEqual(imgUrls(render({ images: result.sections, contentKey: result.contentKey, sourceKey: result.sourceKey, imageError: result.readError })), []);
    }
    store("{", true);
    assert.equal(typeof (await get()).readError, "string");
    store(payload);
    conn.prepare(`UPDATE drafts SET tags='새 태그',meta_description='메타만 수정',updated_at=${SQL_NOW} WHERE id=?`).run(draftId);
    const metadataOnly = await get();
    assert.equal(metadataOnly.contentKey, contentKey);
    assert.equal(metadataOnly.sourceKey, contentKey);
    assert.deepEqual(imgUrls(render({ images: metadataOnly.sections, contentKey: metadataOnly.contentKey, sourceKey: metadataOnly.sourceKey })), images.map((image) => image.imageUrl));
    for (const [editedTitle, editedBody] of [[`${title} 수정`, body], [title, `${body}\n\n새 본문이다.`]]) {
      conn.prepare("UPDATE drafts SET title=?,body_md=? WHERE id=?").run(editedTitle, editedBody, draftId);
      const edited = await get();
      assert.equal(edited.contentKey, recoveryImageSourceKey(editedTitle, editedBody));
      assert.notEqual(edited.contentKey, contentKey);
      assert.equal(edited.sourceKey, contentKey);
      const html = render({ title: editedTitle, bodyMd: editedBody, images: edited.sections, contentKey: edited.contentKey, sourceKey: edited.sourceKey });
      assert.match(html, /data-content-state="matched" data-source-state="mismatch"/);
      assert.deepEqual(imgUrls(html), []);
    }
    for (const id of ["NaN", "0", "-1", "1.5", "9007199254740992"]) await get(id, 400);
    await get(String(draftId + 1), 404);
    for (const slot of [-1, 0, 1]) assert.deepEqual(await fs.readFile(path.join(dir, `slot-${slot}.png`)), png);
    assert.deepEqual((await fs.readdir(dir)).sort(), ["slot--1.png", "slot-0.png", "slot-1.png"]);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
    try {
      conn.exec("ROLLBACK TO body_preview_tests; RELEASE body_preview_tests");
    } finally {
      if (fixtureDir) await fs.rm(fixtureDir, { recursive: true, force: true });
    }
    assert.deepEqual(snapshot(), originalDb, "합성 원고·이미지·시퀀스까지 복원한다");
    if (fixtureDir) await assert.rejects(fs.access(fixtureDir), { code: "ENOENT" });
  }
}
