import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium, type Page, type Route } from "playwright";
import { recoveryImageSourceKey } from "../src/lib/recovery-model";
import { TINY_PNG } from "./image-fixture";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function nextRoute(promise: Promise<Route>): Promise<Route> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("편집기 요청 대기 시간 초과")), 5_000);
    })]);
  } finally { clearTimeout(timer); }
}

const fields = ["제목", "마크다운 본문", "태그", "메타 설명", "카테고리"];
const original = ["검토 전 제목", "검토 전 본문이다.", "기존태그", "기존 설명", "금융"];
const edited = ["편집한 제목", "편집한 본문이다.", "편집태그", "편집한 설명", "예적금·파킹통장"];
const draft = {
  id: 1, topic_id: 2, title: original[0], body_md: original[1], tags: original[2],
  meta_description: original[3], tistory_category: original[4], topic_title: original[0],
  keyword: "예금", topic_category: "금융", topic_status: "review", revision: "before",
  title_candidates: JSON.stringify([{ title: "다른 제목 후보", score: 0, reason: "시험 후보" }]),
  generation_choices: null, topic_recommendation_context: null, evidenceIssues: [], evidence_locked: 0,
  narrative_metadata: null,
};
const images = {
  sections: [-1, 0].map((sectionIndex) => ({ sectionIndex, heading: "시험 이미지", status: "done",
    imageUrl: `/api/drafts/1/thumbnails/images/slot-${sectionIndex}.png` })),
  contentKey: "fixture", sourceKey: "fixture", readError: null,
};

function field(page: Page, name: string) {
  return name === "메타 설명" ? page.getByPlaceholder("검색 결과에 보일 설명 (140~160자 권장)")
    : page.getByLabel(name, { exact: true });
}

async function values(page: Page) {
  return Promise.all(fields.map((name) => field(page, name).inputValue()));
}

async function fill(page: Page, contents: string[]) {
  for (const [index, name] of fields.entries()) await field(page, name).fill(contents[index]);
}

async function assertLocked(page: Page, contents: string[], completing = true) {
  for (const name of fields) assert.equal(await field(page, name).isEditable(), false, name);
  for (const name of ["다른 제목 후보", "저장", "이미지 준비", "다시 생성",
    ...(completing ? ["공식 원문 다시 확인", "자동 복구 실행"] : [])]) {
    const buttons = page.getByRole("button", { name, exact: true, includeHidden: true });
    assert.ok(await buttons.count(), name);
    for (const button of await buttons.all()) {
      assert.equal(await button.isDisabled(), true, name);
      // 네이티브 click도 disabled 버튼의 후보 적용·추가 요청을 실행하지 못한다.
      await button.evaluate((element) => (element as HTMLButtonElement).click());
    }
  }
  const body = page.getByLabel("마크다운 본문", { exact: true });
  await body.focus();
  await page.keyboard.press("End");
  await page.keyboard.type("SHOULD_NOT_BE_INSERTED");
  assert.deepEqual(await values(page), contents);
}

// 실제 페이지와 React DOM을 마운트한다. Next 라우터 링크만 대체하며 앱 서버·DB·환경 파일은 읽지 않는다.
export async function runEditorReviewTests(): Promise<void> {
  assert.equal(process.env.NODE_ENV, "test");
  const bundle = await build({
    stdin: {
      contents: `import React, { Suspense } from "react";
        import { createRoot } from "react-dom/client";
        import EditPage from "./src/app/edit/[id]/page";
        import { useAutoRunStatus } from "./src/app/auto-run-board";
        const params = Promise.resolve({ id: "1" });
        const root = createRoot(document.getElementById("root"));
        function PollProbe() {
          const { status, error, refresh } = useAutoRunStatus();
          return <><button onClick={refresh}>refresh</button><button onClick={() => root.unmount()}>unmount</button>
            <output>{status?.today ?? "empty"}</output><p role="alert">{error}</p></>;
        }
        window.observedEvents = [];
        window.addEventListener("studio:auto-run-status", event => window.observedEvents.push(event.detail));
        root.render(location.pathname === "/poll" ? <PollProbe /> :
          <Suspense fallback={<p>Loading</p>}><EditPage params={params} /></Suspense>);`,
      resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"', "process.env.NEXT_PUBLIC_BLOG_NAME": '""',
      "process.env.NEXT_PUBLIC_BLOG_TAGLINE": '""' },
    plugins: [{ name: "offline-next-link", setup(builder) {
      builder.onResolve({ filter: /^next\/link$/ }, () => ({ path: "link", namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: 'import React from "react"; export default function Link(props) { return React.createElement("a", props); }',
        loader: "js", resolveDir: process.cwd(),
      }));
    } }],
  });
  // 빈 경로는 Playwright의 임시 프로필이다. 계정 브라우저 공장·사용자 프로필을 쓰지 않는다.
  const context = await chromium.launchPersistentContext("", { channel: "chrome", headless: true, serviceWorkers: "block" });
  await context.setOffline(true);
  const unexpected: string[] = [];
  const pageErrors: string[] = [];
  let cases = 0;
  try {
    for (const scenario of ["success", "save-failure", "approval-failure", "save-network", "images-network",
      "approval-network", "ordinary-save", "locked", "scheduled", "published"] as const) {
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      page.on("pageerror", (error) => pageErrors.push(error.message));
      const reached = { save: deferred<Route>(), images: deferred<Route>(), approval: deferred<Route>() };
      const calls: string[] = [];
      let saveStarted = false;
      let submitted: Record<string, unknown> | undefined;
      const locked = ["locked", "scheduled", "published"].includes(scenario);
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        const method = route.request().method();
        if (url.origin !== "https://editor.test") { unexpected.push(url.origin); await route.abort(); return; }
        if (url.pathname === "/edit/1") {
          await route.fulfill({ contentType: "text/html", body: '<!doctype html><html><meta charset="utf-8"><div id="root"></div><script src="/editor.js"></script></html>' });
        } else if (url.pathname === "/editor.js") {
          await route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
        } else if (url.pathname === "/") {
          calls.push("navigate");
          await route.fulfill({ contentType: "text/html", body: "<p>Offline dashboard</p>" });
        } else if (url.pathname === "/api/drafts/1" && method === "GET") {
          await route.fulfill({ json: { ...draft, evidence_locked: scenario === "locked" ? 1 : 0,
            topic_status: scenario === "scheduled" || scenario === "published" ? scenario : "review" } });
        } else if (url.pathname === "/api/drafts/1/body-images" && method === "GET") {
          if (saveStarted) { calls.push("images"); reached.images.resolve(route); }
          else await route.fulfill({ json: images });
        } else if (url.pathname === "/api/drafts/1/thumbnails" && method === "GET") {
          await route.fulfill({ status: 204 });
        } else if (url.pathname === "/api/drafts/1" && method === "PATCH") {
          calls.push("save"); saveStarted = true; submitted = route.request().postDataJSON(); reached.save.resolve(route);
        } else if (url.pathname === "/api/topics/2" && method === "PATCH") {
          calls.push("approval"); assert.deepEqual(route.request().postDataJSON(), { status: "review_done" }); reached.approval.resolve(route);
        } else {
          unexpected.push(`${method} ${url.pathname}`); await route.abort();
        }
      });
      try {
        await page.goto("https://editor.test/edit/1");
        await page.getByLabel("제목", { exact: true }).waitFor();
        if (locked) {
          await assertLocked(page, original, false);
          for (const button of await page.getByRole("button", { name: "검토 완료", exact: true }).all()) {
            assert.equal(await button.isDisabled(), true);
          }
          assert.deepEqual(calls, []);
          cases++; continue;
        }
        // 잠금 전에는 다섯 필드와 제목 후보가 실제로 작동한다.
        await page.getByRole("button", { name: "다른 제목 후보", exact: true }).click();
        assert.equal(await page.getByLabel("제목", { exact: true }).inputValue(), "다른 제목 후보");
        await fill(page, edited);
        const ordinary = scenario === "ordinary-save";
        const action = page.getByRole("button", { name: ordinary ? "저장" : "검토 완료", exact: true });
        // 데스크톱과 모바일 액션 양쪽에서 실행한다.
        await (scenario === "approval-failure" ? action.last() : action.first()).click();
        const saveRoute = await nextRoute(reached.save.promise);
        assert.deepEqual(submitted, { expectedRevision: "before", title: edited[0], body_md: edited[1],
          tags: edited[2], meta_description: edited[3], tistory_category: edited[4] });
        if (ordinary) {
          for (const button of await page.getByRole("button", { name: "검토 완료", exact: true }).all()) {
            assert.equal(await button.isDisabled(), true, "진행 중인 일반 저장과 검토 완료를 겹치지 않는다");
          }
          await fill(page, original);
        } else await assertLocked(page, edited);
        assert.deepEqual(calls, ["save"]);
        if (scenario === "save-failure") await saveRoute.fulfill({ status: 409, json: { error: "시험 저장 충돌" } });
        else if (scenario === "save-network") await saveRoute.abort("failed");
        else {
          await saveRoute.fulfill({ json: { revision: "after", narrative_metadata: null, title_candidates: draft.title_candidates } });
          const imageRoute = await nextRoute(reached.images.promise);
          if (!ordinary) await assertLocked(page, edited);
          assert.deepEqual(calls, ["save", "images"]);
          if (scenario === "images-network") await imageRoute.abort("failed");
          else {
            await imageRoute.fulfill({ json: images });
            if (!ordinary) {
              const approvalRoute = await nextRoute(reached.approval.promise);
              await assertLocked(page, edited);
              assert.deepEqual(calls, ["save", "images", "approval"]);
              if (scenario === "approval-failure") await approvalRoute.fulfill({ status: 409, json: { reasons: ["시험 승인 보류"] } });
              else if (scenario === "approval-network") await approvalRoute.abort("failed");
              else await approvalRoute.fulfill({ json: { ok: true } });
            }
          }
        }
        if (scenario === "success") {
          await page.waitForURL("https://editor.test/");
          assert.deepEqual(calls, ["save", "images", "approval", "navigate"]);
        } else {
          await page.waitForFunction(() => {
            const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === "저장");
            return button && !button.disabled;
          });
          assert.equal(page.url(), "https://editor.test/edit/1");
          assert.deepEqual(await values(page), ordinary ? original : edited);
          if (!ordinary) {
            const error = await page.getByRole("alert").first().innerText();
            assert.match(error, scenario === "save-failure" ? /시험 저장 충돌/ : scenario === "approval-failure" ? /시험 승인 보류/ : /Failed to fetch/);
            if (scenario.startsWith("save-") || scenario === "images-network") assert.ok(!calls.includes("approval"));
          }
          assert.ok(!calls.includes("navigate"));
          await fill(page, original);
          assert.deepEqual(await values(page), original, "실패 뒤 입력을 유지하며 모든 필드를 다시 편집할 수 있다");
          await page.getByRole("button", { name: "다른 제목 후보", exact: true }).click();
          assert.equal(await page.getByLabel("제목", { exact: true }).inputValue(), "다른 제목 후보");
        }
        cases++;
      } catch (error) { throw new Error(`검토 시나리오: ${scenario}`, { cause: error }); }
      finally { await page.close(); }
    }
    const frame = (type: string, data: unknown = {}) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    const key = recoveryImageSourceKey(draft.title, draft.body_md);
    const currentImages = { ...images, contentKey: key, sourceKey: key };
    for (const scenario of ["eof", "network", "bad-json", "partial-eof", "absent", "initial-network-absent", "status-error", "reload-running",
      "done", "error", "cancelled", "partial-done", "staged", "expired-recovery", "active-recovery", "historical-ready"] as const) {
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      page.on("pageerror", (error) => pageErrors.push(error.message));
      const calls: string[] = [];
      const resumed = deferred<Route>();
      const mapped = deferred<Route>();
      let started = false;
      let terminal = false;
      let reads = 0;
      let pauseMapping = false;
      let observationMapping = deferred<Route>();
      const missingJob = scenario === "absent" || scenario === "initial-network-absent";
      if (missingJob) await page.clock.install();
      const recovery = { inputKey: "a".repeat(64), archivePath: "", attempts: [],
        remaining: { collect: 1, write: 1, images: 1 }, exhausted: false, disabled: false, reasons: [],
        status: scenario === "historical-ready" ? "ready" : "running", active: scenario === "active-recovery" };
      const candidate = { sourceKey: key, generatedAt: "2026-09-23T00:00:00.000Z", sections: [
        { ...images.sections[0], imageUrl: "/api/drafts/1/thumbnails/images/candidate.png" },
        { sectionIndex: 0, heading: "본문 후보", status: "failed", imageUrl: null, error: "후보 생성 실패" },
      ] };
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        const method = route.request().method();
        if (url.origin !== "https://editor.test") { unexpected.push(url.origin); await route.abort(); return; }
        if (url.pathname === "/edit/1") await route.fulfill({ contentType: "text/html", body: '<!doctype html><html><meta charset="utf-8"><div id="root"></div><script src="/editor.js"></script></html>' });
        else if (url.pathname === "/editor.js") await route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
        else if (url.pathname.endsWith(".png")) await route.fulfill({ contentType: "image/png", body: TINY_PNG });
        else if (url.pathname === "/api/drafts/1" && method === "GET") await route.fulfill({ json: {
          ...draft, ...(/recovery|historical/.test(scenario) ? { recoverySummary: recovery } : {}),
        } });
        else if (url.pathname === "/api/drafts/1/body-images" && method === "GET") {
          if (pauseMapping) { pauseMapping = false; observationMapping.resolve(route); }
          else if (terminal) mapped.resolve(route);
          else await route.fulfill({ json: scenario === "staged" ? { ...currentImages, sourceKey: "old-installed", preparation: candidate } : currentImages });
        } else if (url.pathname === "/api/drafts/1/thumbnails") {
          calls.push(method);
          if (method === "GET") {
            reads++;
            if (scenario === "initial-network-absent" && reads === 1) await route.abort("failed");
            else if (missingJob && (started || scenario === "initial-network-absent")) {
              pauseMapping = true;
              await route.fulfill({ status: 204 });
            } else if (scenario === "status-error" && reads === 2) {
              pauseMapping = true;
              await route.fulfill({ status: 503, json: { error: "작업 현황 조회 실패" } });
            } else if (scenario === "reload-running" || started) resumed.resolve(route);
            else await route.fulfill({ status: 204 });
          } else if (method === "POST") {
            started = true;
            if (scenario === "network") await route.abort("failed");
            else {
              terminal = ["done", "error", "cancelled", "partial-done"].includes(scenario);
              await route.fulfill({ contentType: "text/event-stream", body: scenario === "bad-json" ? "event: init\ndata: {\n\n"
                : frame("init", { slots: [{ sectionIndex: -1 }, { sectionIndex: 0 }], images: [] }) +
                  frame("image", currentImages.sections[0]) + frame("image", currentImages.sections[0]) +
                  (scenario.startsWith("partial") ? frame("partial", { message: "시험 부분 실패" }) : "") +
                  (terminal ? frame(scenario === "partial-done" ? "done" : scenario, { message: "시험 종료", outcome: scenario === "partial-done" ? "partial" : undefined }) : "") });
            }
          } else { unexpected.push(`${method} ${url.pathname}`); await route.abort(); }
        } else { unexpected.push(`${method} ${url.pathname}`); await route.abort(); }
      });
      try {
        await page.goto("https://editor.test/edit/1");
        await field(page, "제목").waitFor();
        if (["staged", "expired-recovery", "active-recovery", "historical-ready"].includes(scenario)) {
          await page.getByRole("button", { name: "이미지 준비", exact: true }).waitFor();
          if (scenario === "staged") {
            const staged = page.getByRole("region", { name: "준비 중인 이미지 후보" });
            assert.match(await staged.innerText(), /아직 미설치[\s\S]*후보 생성 실패/);
            assert.equal(await staged.locator("img").count(), 1);
            assert.equal(await page.locator('[data-testid="preview-image-slot"] img').count(), 0);
            await page.reload();
            await page.getByRole("region", { name: "준비 중인 이미지 후보" }).waitFor();
            assert.equal(await page.getByRole("img", { name: "시험 이미지 미설치 후보" }).count(), 1);
          } else {
            const panel = page.getByRole("region", { name: "자동 복구", exact: true });
            assert.equal(await panel.getByRole("button", { name: "자동 복구 실행" }).isDisabled(), scenario === "active-recovery");
            if (scenario === "expired-recovery") assert.match(await panel.innerText(), /현재 실행 아님/);
            if (scenario === "historical-ready") {
              assert.match(await panel.innerText(), /이전 복구 완료 기록/);
              assert.doesNotMatch(await panel.innerText(), /복구 완료 · 준비됨/);
              await field(page, "제목").fill("수정으로 근거가 무효화된 제목");
              assert.match(await panel.innerText(), /이전 실행 기록은 현재 원고의 준비 완료가 아닙니다/);
            }
          }
          assert.ok(calls.every((method) => method === "GET"));
          continue;
        }
        if (scenario !== "reload-running" && scenario !== "initial-network-absent") await page.getByRole("button", { name: "이미지 준비", exact: true }).click();
        const locked = async () => {
          for (const name of fields) assert.equal(await field(page, name).isEditable(), false, `${scenario}: ${name}`);
          for (const name of ["저장", "검토 완료", "다시 생성", "자동 복구 실행"]) {
            for (const button of await page.getByRole("button", { name, exact: true, includeHidden: true }).all()) assert.equal(await button.isDisabled(), true, name);
          }
        };
        if (scenario === "eof") await page.evaluate(() => {
          const offlineFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const response = await offlineFetch(input, init);
            if (input !== "/api/drafts/1/thumbnails" || init?.method !== "GET") return response;
            const bytes = new Uint8Array(await response.arrayBuffer());
            // 가로챈 오프라인 SSE만 열린 채 유지한다. 종료 이벤트 전 잠금을 실제 스트림으로 검사한다.
            return new Response(new ReadableStream({ start(controller) {
              controller.enqueue(bytes);
              (window as unknown as { finishImageStream: () => void }).finishImageStream = () => {
                controller.enqueue(new TextEncoder().encode('event: done\ndata: {}\n\n'));
                controller.close();
              };
            } }), { headers: response.headers });
          };
        });
        if (!terminal) {
          if (scenario !== "reload-running") {
            await page.getByRole("button", { name: "이미지 작업 다시 확인" }).waitFor();
            await locked();
            if (!["network", "bad-json", "initial-network-absent"].includes(scenario)) assert.match(await page.getByText(/관찰한 이미지:/).innerText(), /완료 1 \/ 2개/);
            if (missingJob) {
              let contents = original;
              for (let repeat = 0; repeat < 3; repeat++) {
                observationMapping = deferred<Route>();
                if (repeat === 0) await page.getByRole("button", { name: "이미지 작업 다시 확인" }).click();
                else await page.evaluate(() => window.dispatchEvent(new Event("focus")));
                const mapping = await nextRoute(observationMapping.promise);
                await locked();
                assert.deepEqual(await values(page), contents, "부재 조회 중에도 입력을 덮지 않는다");
                await mapping.fulfill({ json: currentImages });
                await page.getByRole("button", { name: "이미지 준비", exact: true }).waitFor();
                for (const name of fields) assert.equal(await field(page, name).isEditable(), true, name);
                for (const name of ["저장", "검토 완료"]) {
                  for (const button of await page.getByRole("button", { name, exact: true, includeHidden: true }).all()) assert.equal(await button.isDisabled(), false, name);
                }
                const warning = page.getByRole("alert").filter({ hasText: "이전 이미지 작업의 결과를 알 수 없습니다" });
                assert.match(await warning.innerText(), /현재 실행 중인 작업은 없습니다[\s\S]*이전 작업의 결과는 미확인/);
                assert.deepEqual(await values(page), contents);
                if (repeat === 0) { await fill(page, edited); contents = edited; }
              }
              const confirmedReads = reads;
              await page.clock.runFor(30_000);
              assert.equal(reads, confirmedReads, "결과 미확인 경고만으로 종료 확인 폴링을 계속하지 않는다");
              assert.deepEqual(await values(page), edited);
              assert.equal(await field(page, "제목").isEditable(), true);
              assert.match(await page.getByRole("alert").filter({ hasText: "이전 이미지 작업의 결과" }).innerText(), /미확인/);
              assert.equal(calls.filter((method) => method === "POST").length, scenario === "absent" ? 1 : 0);
              continue;
            }
            if (scenario === "status-error") {
              await page.getByRole("button", { name: "이미지 작업 다시 확인" }).click();
              const mapping = await nextRoute(observationMapping.promise);
              await mapping.fulfill({ json: currentImages });
              await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
              await locked();
              assert.match(await page.getByRole("alert").filter({ hasText: "이전 이미지 작업의 결과" }).innerText(), /변경을 잠급니다/);
            }
            await page.getByRole("button", { name: "이미지 작업 다시 확인" }).click();
          }
          const route = await nextRoute(resumed.promise);
          await locked();
          if (scenario === "eof") {
            await route.fulfill({ contentType: "text/event-stream", body: frame("init", {
              slots: [{ sectionIndex: -1 }, { sectionIndex: 0 }], images: currentImages.sections,
            }) });
            await page.getByText(/관찰한 이미지: 완료 2 \/ 2개/).waitFor();
            await locked();
            terminal = true;
            await page.evaluate(() => (window as unknown as { finishImageStream: () => void }).finishImageStream());
          } else {
            terminal = true;
            await route.fulfill({ contentType: "text/event-stream", body: frame("done", {}) });
          }
        }
        const mapping = await nextRoute(mapped.promise);
        await locked();
        await mapping.fulfill({ json: currentImages });
        await page.getByRole("button", { name: "이미지 준비", exact: true }).waitFor();
        assert.equal(await field(page, "제목").isEditable(), true);
        assert.equal(await page.getByRole("button", { name: "이미지 작업 다시 확인" }).count(), 0);
        assert.equal(calls.filter((method) => method === "POST").length, scenario === "reload-running" ? 0 : 1);
        assert.ok(reads >= 1);
        if (scenario === "partial-done") assert.match(await page.getByRole("alert").first().innerText(), /시험 종료/);
      } catch (error) { throw new Error(`이미지 관찰 시나리오: ${scenario}, 요청: ${calls.join(",")}`, { cause: error }); }
      finally { await page.close(); }
    }

    // 실제 마운트된 훅에 응답을 역순으로 전달한다. 오래된 성공·실패와 언마운트 뒤 이벤트를 모두 막는다.
    for (const scenario of ["old-success", "old-error", "stale-error-clear", "unmount"] as const) {
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      page.on("pageerror", (error) => pageErrors.push(error.message));
      const first = deferred<Route>();
      const second = deferred<Route>();
      let requests = 0;
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== "https://editor.test") { unexpected.push(url.origin); await route.abort(); return; }
        if (url.pathname === "/poll") await route.fulfill({ contentType: "text/html", body: '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/editor.js"></script>' });
        else if (url.pathname === "/editor.js") await route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
        else if (url.pathname === "/api/neighbors/auto-run" && route.request().method() === "GET") {
          (++requests === 1 ? first : second).resolve(route);
        } else { unexpected.push(url.pathname); await route.abort(); }
      });
      try {
        await page.goto("https://editor.test/poll");
        const old = await nextRoute(first.promise);
        if (scenario === "unmount") await page.getByRole("button", { name: "unmount", exact: true }).click();
        else {
          await page.getByRole("button", { name: "refresh", exact: true }).click();
          const latest = await nextRoute(second.promise);
          if (scenario === "stale-error-clear") await latest.fulfill({ status: 503, json: {} });
          else await latest.fulfill({ json: { today: "latest", runs: [] } });
          if (scenario === "stale-error-clear") await page.getByRole("alert").filter({ hasText: "503" }).waitFor();
          else await page.locator("output").filter({ hasText: "latest" }).waitFor();
        }
        if (scenario === "old-error") await old.abort("failed");
        else await old.fulfill({ json: { today: "stale", runs: [] } });
        // 브라우저 fetch Promise와 React 커밋을 두 프레임 뒤에서 확인한다.
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const events = await page.evaluate(() => (window as unknown as { observedEvents: { today: string }[] }).observedEvents);
        assert.deepEqual(events.map((event) => event.today), scenario === "unmount" || scenario === "stale-error-clear" ? [] : ["latest"]);
        if (scenario === "stale-error-clear") assert.match(await page.getByRole("alert").innerText(), /503/);
        else if (scenario !== "unmount") {
          assert.equal(await page.locator("output").innerText(), "latest");
          assert.equal(await page.getByRole("alert").innerText(), "");
        }
      } catch (error) { throw new Error(`폴링 시나리오: ${scenario}, 요청: ${requests}, 화면 오류: ${pageErrors.join(",")}`, { cause: error }); }
      finally { await page.close(); }
    }
    assert.deepEqual(unexpected, [], "등록하지 않은 요청은 오프라인 차단한다");
    assert.deepEqual(pageErrors, []);
    assert.equal(cases, 10);
  } finally { await context.close(); }
}
