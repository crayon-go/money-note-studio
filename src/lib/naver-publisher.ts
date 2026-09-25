// 네이버 블로그 자동 발행 모듈.
//
// 책임:
//   - 자동화 전용 Chrome 프로필로 컨텍스트 복원 → PostWriteForm 진입
//   - 제목 / 본문(HTML paste) / 대표 이미지 / 카테고리 / 태그 / 공개설정 / 예약시각 입력
//   - 임시저장 또는 최종 발행
//
// 사용 예 (CLI 테스트):
//   tsx scripts/naver-publish.ts --draft 12 --dry-run
//
// 호출자 (Next.js 라우트)는 publishToNaver()를 직접 호출해 결과 URL을 받는다.
//
// 셀렉터 anchor (probe로 검증된 것):
//   - 제목: ".se-section-documentTitle .se-text-paragraph"
//   - 본문: ".se-section-text .se-text-paragraph"
//   - 임시저장: "button.save_btn__bzc5B"
//   - 발행 패널 토글: ".publish_btn_area__KjA2i > div:nth-child(2)"
//   - 카테고리 펼치기: ".option_category___kpJc button"
//   - 공개/예약 라디오: "label.radio_label__mB6ia" (text 매칭)
//   - 태그: "input.tag_input__rvUB5"
//   - 최종 발행: "button.confirm_btn__WEaBq"

import { type BrowserContext, type Page } from "playwright";
import path from "node:path";
import fs from "node:fs/promises";
import { dataPath } from "./data-path";
import { openNaverBrowser, saveNaverSessionSnapshot } from "./naver-browser";
import { storedNaverSessionExists } from "./naver-session";
import { normalizeNaverTags } from "./tags";
import { matchNaverAccount } from "./naver-account-identity";
import { kstStamp } from "./kst";

// ── 해시가 붙은 클래스 셀렉터 ────────────────────────────────────────────────
//
// 위 anchor 목록의 `__KjA2i`·`__m9KHH` 같은 꼬리는 네이버가 CSS 모듈로 빌드할 때 붙는
// 해시다. 네이버가 번들을 다시 빌드하면 **예고 없이 바뀌고**, 그러면 이 자동화는 그 지점
// 하나에서만 멈춘다. 2026-09-10·09-12에 실제로 그 일이 일어나 `open-publish-panel`에서
// 세 번 연속 실패해 발행 배치가 중단됐다 — 제목·본문·이미지를 모두 채운 **마지막** 단계라
// 매번 한 편치 작업이 버려졌고, 원인은 로그 detail의 셀렉터 문자열에만 남아 있었다.
//
// 그래서 자리마다 **"지금까지 맞던 정확한 셀렉터 + 해시를 뺀 접두사 매칭"** 둘을 함께 둔다.
// 조작 순서와 방법은 그대로다(둘 다 같은 요소를 가리키므로 정확한 쪽이 있으면 그것이 잡힌다).
// 접두사 쪽은 해시가 또 바뀌어도 살아남는다. **정확한 쪽을 지우지 않는 이유**는 그것이
// 실측으로 검증된 값이라는 기록이고, 접두사 매칭이 형제 컴포넌트를 잘못 잡는 날
// 무엇과 비교해야 하는지가 남아 있어야 하기 때문이다.
const SEL = {
  /** 발행 패널 토글(에디터 우상단). */
  publishTrigger:
    '.publish_btn_area__KjA2i > div:nth-child(2), [class*="publish_btn_area"] > div:nth-child(2)',
  /** 같은 자리의 top-level 발행 버튼. */
  publishBtn: 'button.publish_btn__m9KHH, button[class*="publish_btn__"]',
  /** 임시저장. */
  saveBtn: 'button.save_btn__bzc5B, button[class*="save_btn__"]',
  /** 패널 안 라디오 라벨(공개설정·카테고리 항목이 모두 이 모양이다). */
  radioLabel: 'label.radio_label__mB6ia, label[class*="radio_label"]',
  /** 카테고리 영역. */
  categoryArea: '.option_category___kpJc, [class*="option_category_"]',
  /** 카테고리 드롭다운 펼치기 버튼. */
  categoryExpand:
    '.option_category___kpJc button.selectbox_button__jb1Dt, [class*="option_category_"] button[class*="selectbox_button"]',
  /** 발행 시각 영역. */
  timeArea: '.option_time__ft1tA, [class*="option_time_"]',
  /** 발행 패널 레이어. */
  publishLayer: '.layer_publish__vA9PX, [class*="layer_publish"]',
  /**
   * 발행 시각 영역 안의 입력들.
   *
   * 후보를 콤마로 잇는 자리에서는 **조합을 미리 해 둔다**. `${timeArea} input...`처럼
   * 이어붙이면 `.option_time__ft1tA, [class*=option_time_] input...`이 되어 첫 항목이
   * 컨테이너 자체를 매칭한다(하위 조건이 사라진다).
   */
  dateInput:
    '.option_time__ft1tA input.input_date__QmA0s, [class*="option_time_"] input[class*="input_date"]',
  hourSelect:
    '.option_time__ft1tA select.hour_option__J_heO, [class*="option_time_"] select[class*="hour_option"]',
  minuteSelect:
    '.option_time__ft1tA select.minute_option__Vb3xB, [class*="option_time_"] select[class*="minute_option"]',
  /** 패널 안 라디오 전체(진단용 덤프에 쓴다). */
  timeRadio: 'input.radio_item__PIBr7, input[class*="radio_item"]',
  /** 그중 '예약' 라디오. `data-testid`는 해시가 아니라 안정적이므로 클래스만 넓힌다. */
  preTimeRadio:
    'input.radio_item__PIBr7[data-testid="preTimeRadioBtn"], input[class*="radio_item"][data-testid="preTimeRadioBtn"]',
  /** 태그 입력. */
  tagInput: 'input.tag_input__rvUB5, input[class*="tag_input"]',
  /** 최종 발행 확정. */
  confirmBtn: 'button.confirm_btn__WEaBq, button[class*="confirm_btn__"]',
} as const;

const STICKER_ALLOWED_INDEXES = [0, 1, 4, 5, 6, 7, 8, 9, 10, 15, 17, 18, 23];

// 본문 블록 — 블록 HTML을 paste한 뒤, 블록 끝(caret 위치)에 부가요소를 순서대로 삽입.
// after 배열 순서대로 스티커/이미지를 넣는다. (예: 인사말 블록 뒤 → 스티커 → 대표이미지)
// 블록 분할 발행(bodyBlocks)으로 소제목·인사말 사이사이에 사진·스티커를 배치한다.
export type BlockInsert =
  | { type: "sticker" }
  | { type: "image"; filePath: string };

export interface BodyBlockInput {
  html: string;
  // 블록 paste 후 이 순서대로 삽입. (구버전 imageFilePath 대체)
  after?: BlockInsert[];
}

export interface NaverPublishInput {
  blogId: string;
  title: string;
  bodyHtml: string;       // 본문 HTML (마크다운→HTML 변환된 결과). bodyBlocks가 있으면 무시됨.
  // 본문을 블록 단위로 paste하면서 각 블록 끝에 본문 이미지를 삽입. 없으면 bodyHtml 통짜 paste.
  bodyBlocks?: BodyBlockInput[];
  tags: string[];         // 태그 (최대 10개; 본문 길이 영향 ❌)
  categoryNo: number;     // 카테고리 번호 (loadNaverCategoryMap → resolveNaverCategoryNo로 결정)
  thumbnailFilePath?: string;  // 대표이미지로 쓸 로컬 파일 경로 (jpg/png)
  visibility?: "전체공개" | "이웃공개" | "서로이웃공개" | "비공개"; // default: 전체공개
  // 'draft'  : 임시저장만 (발행 ❌)
  // 'now'    : 즉시 발행
  // 'reserve': 예약 발행 — scheduledAt 필수 (Date)
  mode: "draft" | "now" | "reserve";
  scheduledAt?: Date;
  // 본문 끝에 붙일 관련글 URL 목록. 각 URL을 타이핑+Enter → 네이버가 썸네일 카드로 변환(좌측 정렬).
  // 비어있으면 아무것도 안 붙인다. (마크다운 블록 ❌ — 링크 주소만)
  relatedUrls?: string[];
  // 디버그: headed=true면 화면 띄움
  headed?: boolean;
  // 1단계 안전장치: 최종 '발행' 버튼은 누르지 않고 패널 열린 상태에서 멈춤.
  // CLI에서 dry-run 검증할 때 true로.
  stopBeforeFinalSubmit?: boolean;
  onStep?: (step: string) => void;
}

export interface NaverPublishResult {
  ok: boolean;
  // 'draft' 모드: 임시저장 성공 시 true
  // 'now' / 'reserve': 실제 발행 성공 시 ok=true + url(post URL)
  url?: string;
  // 디버그용 — 마지막 도달 단계
  lastStep: string;
  // stopBeforeFinalSubmit 드라이런에서 남긴 검증용 스크린샷 경로.
  // 저장 실패 시 undefined (드라이런 자체는 성공으로 둔다).
  screenshotPath?: string;   // 최종 제출 직전 — 발행 패널 스크린샷(실패 시에는 실패 화면)
  bodyDumpPath?: string;     // 패널 열기 전 — 본문 구조 텍스트 덤프
  // 최종 발행 클릭 이후에 뜬 네이버 알림. 예약 발행은 글 주소를 주지 않아서, 알림 없이 끝났는지가
  // 결과를 가르는 유일한 신호다(`naver-publish-result.ts`). 클릭까지 가지 못했으면 undefined.
  alertsAfterSubmit?: string[];

  error?: string;
}

export async function publishToNaver(input: NaverPublishInput): Promise<NaverPublishResult> {
  if (!storedNaverSessionExists()) {
    return {
      ok: false,
      lastStep: "preflight",
      error: "네이버 세션이 없습니다. `npm run naver:login` 실행 필요.",
    };
  }

  // 브라우저를 만드는 것은 `naver-browser.ts` 하나다(그쪽 주석: headless shell 지문).
  // 여기서 지정하는 것은 화면 크기뿐 — 날짜 캘린더 팝오버가 하단으로 잘리지 않을 높이다.
  const browser = await openNaverBrowser({
    headed: input.headed,
    viewport: { width: 1440, height: 1100 },
  });
  const context: BrowserContext = browser.context;

  const page = await context.newPage();
  let lastStep = "navigate";
  let screenshotPath: string | undefined;
  let bodyDumpPath: string | undefined;
  const step = (value: string) => {
    lastStep = value;
    input.onStep?.(value);
  };
  // 네이버 알림창 문구를 실패 사유에 싣는다. Playwright는 리스너가 없으면 알림을 자동으로 닫는데,
  // 리스너를 달면 직접 닫아야 하므로 똑같이 dismiss한다 — 조작 결과는 이전과 같다.
  // "삭제되었거나 존재하지 않는 게시물입니다"가 소리 없이 닫힌 뒤 제목 칸 대기 시간 초과로만
  // 보였던 것이 다른 계정 로그인 사고(2026-09-25)의 유일한 흔적이었다.
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message().replace(/\s+/g, " ").trim().slice(0, 120));
    dialog.dismiss().catch(() => {});
  });

  try {
    step("navigate");
    await page.goto(
      `https://blog.naver.com/PostWriteForm.naver?blogId=${input.blogId}`,
      { waitUntil: "domcontentloaded", timeout: 60_000 }
    );
    // 에디터 로드까지 충분히 대기
    await page.waitForTimeout(8_000);

    // 세션 만료 검사 — nidlogin으로 리다이렉트됐으면 publisher가 진행할 수 없다.
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      throw new Error(
        "네이버 세션이 만료됐습니다. `npm run naver:login`으로 다시 로그인해주세요."
      );
    }
    // 다른 계정으로 로그인돼 있으면 네이버가 **로그인한 계정의 블로그 홈**으로 돌려보낸다. 제목 칸을
    // 기다려 봐야 시간 초과뿐이다. "글쓰기 주소인가"가 아니라 "다른 블로그인가"로 묻는 이유: 정상
    // 글쓰기 화면의 주소 모양(PostWriteForm·/postwrite·Redirect=Write)을 전부 단정할 수 없어서,
    // 모르는 모양은 예전처럼 진행시킨다. 주소에는 계정 ID가 들어 있으므로 실패 사유에 싣지 않는다.
    if (matchNaverAccount(page.url(), input.blogId).status === "mismatch") {
      const alert = dialogs.length ? ` 네이버 알림: "${dialogs[dialogs.length - 1]}".` : "";
      throw new Error(
        `글쓰기 화면이 열리지 않고 다른 블로그로 이동했습니다.${alert} ` +
          "다른 네이버 계정으로 로그인돼 있거나 이 블로그에 글쓰기 권한이 없는 상태입니다 — " +
          "`npm run naver:login`에서 이 블로그의 계정으로 로그인해주세요."
      );
    }

    step("dismiss-help-dim");
    await dismissHelpDim(page);

    step("fill-title");
    await fillTitle(page, input.title);

    step("set-body-align-left");
    await setEditorAlignLeft(page);

    step("fill-body");
    if (input.bodyBlocks && input.bodyBlocks.length > 0) {
      // 블록 분할 발행: 블록 paste → 각 블록 뒤에 이미지 삽입.
      // (대표이미지도 bodyBlocks.after로 들어오므로 별도 삽입 안 함)
      await fillBodyBlocks(page, input.bodyBlocks, step);
    } else {
      await fillBodyHtml(page, input.bodyHtml);
      // 통짜 paste 경로에서만 대표이미지를 맨 앞에 삽입(하위호환).
      if (input.thumbnailFilePath) {
        step("insert-cover-image");
        await insertCoverImage(page, input.thumbnailFilePath);
      }
    }

    // 모든 이미지 삽입 후, 각 이미지에 "AI 활용 설정"을 ON.
    step("enable-ai-mark");
    await enableAiMarkOnAllImages(page);

    // 본문 끝에 관련글 링크 주소만 추가(있으면). 마크다운 블록 ❌ — URL 3개 좌측 정렬.
    const relatedUrls = (input.relatedUrls ?? []).filter((u) => u && u.trim());
    if (relatedUrls.length > 0) {
      step("focus-body-end");
      const paraCount = await page
        .evaluate(() => document.querySelectorAll(".se-section-text .se-text-paragraph").length)
        .catch(() => 0);
      await focusBodyEnd(page, paraCount);
      step("type-related-urls");
      await typeRelatedUrls(page, relatedUrls);
    }

    if (input.mode === "draft") {
      step("save-draft");
      // 도움말 패널이 다시 떴을 수 있으니 한 번 더 정리하고 click
      await dismissHelpDim(page);
      await safeClick(page, SEL.saveBtn, 8_000);
      // '임시저장 완료' 토스트 또는 dialog 대기
      await page.waitForTimeout(2_500);
      await saveNaverSessionSnapshot(context); // 갱신된 세션 스냅샷
      await browser.close();
      return { ok: true, lastStep };
    }

    // 검증용 본문 구조 덤프 — **패널을 열기 전에** 뜬다(패널이 열리면 스크롤이 잠긴다).
    // 스크린샷이 아니라 텍스트인 이유: SmartEditor 본문은 내부 스크롤 컨테이너라
    // `fullPage: true`가 뷰포트 한 장에서 끝나 본문 뒷부분이 아예 안 담긴다. 스크롤을
    // 시키면 실제 발행과 다른 페이지 상태로 검증하는 셈이 되므로 건드리지 않는다.
    // 대신 확인해야 할 것(제목·소제목 순서·이미지 개수·대표 지정 위치)을 읽기 전용으로 뽑는다.
    if (input.stopBeforeFinalSubmit) {
      bodyDumpPath = await saveDryRunBodyDump(page).catch(() => undefined);
    }

    // 발행/예약 흐름 — 패널 열기
    step("open-publish-panel");
    await openPublishPanel(page);

    step("set-category");
    await setCategory(page, input.categoryNo);

    step("set-visibility");
    await setVisibility(page, input.visibility ?? "전체공개");

    // 태그를 예약시각 입력보다 먼저 처리한다.
    // 이유: jQuery UI datepicker가 외부 클릭 시 함께 발행 패널을 닫아버리는 경우가 있어,
    // 시각 입력을 마지막에 두면 패널이 닫힌 상태로 다음 단계가 실패한다.
    if (input.tags.length > 0) {
      step("set-tags");
      await setTags(page, input.tags);
    }

    if (input.mode === "reserve") {
      if (!input.scheduledAt) throw new Error("reserve 모드인데 scheduledAt 누락");
      step("set-reserve-time");
      await setReserveTime(page, input.scheduledAt);

      // 캘린더 외부 클릭 처리로 발행 패널이 닫혔는지 확인 → 닫혔으면 재오픈.
      step("ensure-panel-after-reserve");
      await ensurePublishPanelOpen(page);
    } else {
      step("set-mode-now");
      await selectRadioByText(page, "현재");
    }

    if (input.stopBeforeFinalSubmit) {
      step("stop-before-final");
      // 검증용 스크린샷. 헤드풀 5초로는 제목·본문·이미지·카테고리·태그·예약시각을
      // 전부 눈으로 확인할 수 없어서 파일로 남긴다. 읽기 전용이고 이 분기에서만 돈다
      // (실제 발행 경로는 지나가지 않는다). 실패해도 던지지 않는다 — 스크린샷은
      // 검증 보조물이고, 이것 때문에 드라이런이 실패하면 검증 자체를 못 한다.
      screenshotPath = await saveDryRunScreenshot(page, "panel").catch(() => undefined);
      // 5초 헤드 모드면 사용자 검증 대기
      if (input.headed) await page.waitForTimeout(5_000);
      // 세션 갱신 (가능한 한 오래 살리기)
      await saveNaverSessionSnapshot(context).catch(() => {});
      await browser.close();
      return { ok: true, lastStep, screenshotPath, bodyDumpPath };
    }

    const alertsBeforeSubmit = dialogs.length;
    step("click-final-publish");
    await page.click(SEL.confirmBtn, { timeout: 8000 });

    // 발행 후 URL 변경 또는 alert 대기.
    // 예약 발행은 글 URL로 이동하지 않는 경우가 많아 30초 URL 대기가 거의 순수 지연이 된다.
    step("wait-post-url");
    let resultUrl: string | undefined;
    if (input.mode === "reserve") {
      await page.waitForTimeout(4_000);
      // 읽기만 한다. 글 주소로 옮겨 간 드문 경우에만 확인 근거로 싣는다.
      if (/PostView\.naver|blog\.naver\.com\/[^/]+\/\d+/.test(page.url())) resultUrl = page.url();
    } else {
      try {
        await page.waitForURL((u) => /PostView\.naver|PostList\.naver|blog\.naver\.com\/[^/]+\/\d+/.test(u.toString()), {
          timeout: 30_000,
        });
        resultUrl = page.url();
      } catch {
        // 일부 흐름은 URL이 안 바뀌고 toast만 뜨는 경우도 있음 — 그래도 ok로 본다
        resultUrl = undefined;
      }
    }

    await saveNaverSessionSnapshot(context);
    await browser.close();
    return { ok: true, lastStep, url: resultUrl, alertsAfterSubmit: dialogs.slice(alertsBeforeSubmit) };
  } catch (err) {
    const base = err instanceof Error ? err.message : String(err);
    const msg = dialogs.length && !base.includes("네이버 알림")
      ? `${base} (네이버 알림: "${dialogs[dialogs.length - 1]}")`
      : base;
    // 실패 화면을 남긴다. 셀렉터 시간 초과만으로는 "어느 화면에 서 있었나"를 알 수 없다.
    // 스크린샷 실패는 발행 실패 사유를 가리지 않도록 삼킨다.
    const failureShot = await saveFailureScreenshot(page, lastStep).catch(() => undefined);
    try {
      await browser.close();
    } catch {
      // ignore
    }
    return { ok: false, lastStep, error: msg, screenshotPath: failureShot ?? screenshotPath };
  }
}

// ====== 내부 헬퍼 ======

async function saveFailureScreenshot(page: Page, lastStep: string): Promise<string> {
  const dir = dataPath("publish-failures");
  await fs.mkdir(dir, { recursive: true });
  const stamp = kstStamp().replace(/[: ]/g, "-");
  const filePath = path.join(dir, `failure-${stamp}-${lastStep.replace(/[^a-z0-9-]/gi, "_")}.png`);
  await page.screenshot({ path: filePath, fullPage: false });
  return filePath;
}

// 드라이런(stopBeforeFinalSubmit) 검증용 발행 패널 스크린샷 — 카테고리·공개설정·태그·
// 예약시각이 한 장에 담긴다. 파일명에 시각을 넣어 여러 번 돌려도 앞선 결과를 덮지 않는다
// (비교가 검증의 절반이다).
async function saveDryRunScreenshot(page: Page, label: "panel"): Promise<string> {
  const dir = dataPath("publish-dryrun");
  await fs.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filePath = path.join(dir, `dryrun-${stamp}-${label}.png`);
  await page.screenshot({ path: filePath, fullPage: true });
  return filePath;
}

// 드라이런 검증용 본문 구조 덤프. 에디터 컴포넌트를 문서 순서대로 한 줄씩 적는다:
// 제목 / 본문 문단(앞부분만) / 이미지(대표 지정 여부·파일명) / 스티커.
// **대표 지정 위치를 여기서 확인한다** — 대표는 제목을 합성한 커버여야 하는데, 배지가
// 다른 사진에 붙으면 네이버 목록·공유 카드에 엉뚱한 사진이 나가고 오류는 안 난다.
async function saveDryRunBodyDump(page: Page): Promise<string> {
  const lines = await page.evaluate(() => {
    const out: string[] = [];
    const title = document.querySelector(".se-section-documentTitle")?.textContent?.trim() ?? "";
    out.push(`제목: ${title}`);
    const components = document.querySelectorAll(".se-component");
    components.forEach((el, i) => {
      const cls = el.className;
      const num = String(i).padStart(2, "0");
      if (/se-image/.test(cls)) {
        const img = el.querySelector("img");
        const src = img?.getAttribute("src") ?? "";
        // 대표 지정은 `.se-set-rep-image-button`의 **`se-is-selected` 유무**로 판정한다.
        // 이 버튼은 이미지마다 항상 있고 라벨도 항상 "대표"라서, 존재 여부로 보면
        // 6장이 전부 대표로 읽힌다(실측). aria-pressed는 네이버가 쓰지 않는다.
        const badge = el.querySelector(".se-set-rep-image-button");
        const isRep = !!badge?.classList.contains("se-is-selected");
        out.push(`${num} [이미지]${isRep ? " ★대표" : ""} ${src.split("/").pop() ?? ""}`);
      } else if (/se-sticker/.test(cls)) {
        out.push(`${num} [스티커]`);
      } else {
        const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
        if (text) out.push(`${num} ${text.slice(0, 90)}`);
      }
    });
    return out;
  });

  const dir = dataPath("publish-dryrun");
  await fs.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filePath = path.join(dir, `dryrun-${stamp}-body.txt`);
  await fs.writeFile(filePath, lines.join("\n"), "utf8");
  return filePath;
}

async function dismissHelpDim(page: Page) {
  // 1) '작성 중인 글이 있습니다 — 이어쓰기 / 취소' 모달은 항상 '취소'를 누른다.
  //    같은 모달에 '이어쓰기' 버튼이 있어 클래스만으로 잡으면 잘못 누를 위험.
  //    텍스트가 정확히 '취소'인 버튼을 우선 매칭.
  await dismissResumeModal(page);

  // 2) 그 외 일반 alert/도움말 popup의 닫기/취소 버튼 시도
  for (let i = 0; i < 2; i++) {
    const generic = await page.$(
      'button.se-popup-button-cancel:not(.se-popup-button-confirm), button:has-text("닫기")'
    );
    if (!generic) break;
    await generic.click({ timeout: 1000 }).catch(() => {});
    await page.waitForTimeout(300);
  }

  // 2) 도움말 패널 (<h1 class="se-help-title">도움말</h1>) — 첫 진입 시 자동 노출.
  //    여러 패턴의 닫기 버튼을 시도.
  const helpCloseSelectors = [
    "button.se-help-panel-close-button",
    'button[aria-label*="도움말"][aria-label*="닫기"]',
    ".se-help-panel button[aria-label*=\"닫기\"]",
    ".se-help-panel .se-help-panel-close",
    // 우상단 X 버튼
    ".se-help-panel button.se-popup-button",
  ];
  for (const sel of helpCloseSelectors) {
    const btn = await page.$(sel);
    if (btn) {
      await btn.click({ timeout: 1000, force: true }).catch(() => {});
      await page.waitForTimeout(400);
    }
  }

  // 3) 그래도 도움말이 남아있으면 DOM에서 강제로 hidden 처리.
  await page
    .evaluate(() => {
      const titles = document.querySelectorAll(".se-help-title");
      titles.forEach((t) => {
        // 가장 가까운 panel/popup wrapper를 찾아 display: none
        let cur: Element | null = t;
        for (let i = 0; i < 6 && cur; i++) {
          const cls = (cur.getAttribute("class") || "").toLowerCase();
          if (
            /help-panel|help_panel|popup|layer|se-popup/.test(cls)
          ) {
            (cur as HTMLElement).style.display = "none";
            return;
          }
          cur = cur.parentElement;
        }
      });
      // dim도 강제 제거 (포인터 차단 해제)
      document
        .querySelectorAll(".se-popup-dim, .se-popup-dim-white")
        .forEach((d) => ((d as HTMLElement).style.display = "none"));
    })
    .catch(() => {});

  await page.waitForTimeout(200);
}

// '작성 중인 글이 있습니다' 모달을 끝까지 닫는다.
// 텍스트가 정확히 '취소'인 버튼만 클릭 — '이어쓰기'를 잘못 누르면 이전 임시글로 덮어써짐.
async function dismissResumeModal(page: Page) {
  // 모달이 닫힐 때까지 최대 5초 동안 polling.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    // 모달 시그니처: se-popup 안에 '작성 중', '이어쓰기' 둘 중 하나라도 보이는 popup.
    const modalVisible = await page.evaluate(() => {
      const popups = Array.from(document.querySelectorAll(".se-popup, .se-popup-alert"));
      return popups.some((p) => {
        const t = (p.textContent || "");
        const visible = (p as HTMLElement).offsetParent !== null;
        return visible && (/작성\s*중/.test(t) || /이어쓰기/.test(t));
      });
    });

    if (!modalVisible) return;

    // '취소' 텍스트 버튼만 골라 클릭.
    const clicked = await page.evaluate(() => {
      const buttons = Array.from(
        document.querySelectorAll(".se-popup button, .se-popup-alert button")
      ) as HTMLButtonElement[];
      const cancel = buttons.find((b) => (b.textContent || "").trim() === "취소");
      if (cancel) {
        cancel.click();
        return true;
      }
      return false;
    });

    if (!clicked) {
      // 마지막 수단: ESC
      await page.keyboard.press("Escape").catch(() => {});
    }
    await page.waitForTimeout(300);
  }
}

// pointer가 가려져도 작동하는 안전 클릭. 일반 click 한 번 시도 → 실패 시 DOM .click() 직접 호출.
async function safeClick(page: Page, selector: string, timeoutMs = 5000) {
  const handle = await page.waitForSelector(selector, { timeout: timeoutMs });
  if (!handle) throw new Error(`셀렉터 없음: ${selector}`);
  try {
    await handle.click({ timeout: 2000 });
    return;
  } catch {
    // pointer 차단 우회 — JS click 직접 호출
    await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (el) el.click();
    }, selector);
  }
}

async function fillTitle(page: Page, title: string) {
  const sel = ".se-section-documentTitle .se-text-paragraph";
  await safeClick(page, sel, 8000);
  // contenteditable이라 keyboard.type 사용 (paste보다 안전)
  await page.keyboard.type(title, { delay: 8 });
}

async function fillBodyHtml(page: Page, bodyHtml: string) {
  // 본문 영역 클릭 → 포커스 잡기.
  await safeClick(page, ".se-section-text .se-text-paragraph", 8000);
  await page.waitForTimeout(300);
  await pasteHtmlAtCaret(page, bodyHtml);
  // SE3가 HTML 변환을 끝낼 시간 확보
  await page.waitForTimeout(3_000);
}

// 현재 caret 위치에 HTML을 paste. (포커스/클릭은 호출자 책임)
//
// SE3는 dispatchEvent된 ClipboardEvent를 무시한다 (untrusted).
// CDP의 Input.insertText는 plain text라 서식이 깨진다.
// 가장 안정적인 방법: 시스템 클립보드에 HTML을 넣고 진짜 Cmd+V 키 입력.
async function pasteHtmlAtCaret(page: Page, bodyHtml: string) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(async (html: string) => {
    const blob = new Blob([html], { type: "text/html" });
    const textBlob = new Blob([html.replace(/<[^>]+>/g, "")], {
      type: "text/plain",
    });
    await navigator.clipboard.write([
      new ClipboardItem({ "text/html": blob, "text/plain": textBlob }),
    ]);
  }, bodyHtml);
  const isMac = process.platform === "darwin";
  await page.keyboard.press(isMac ? "Meta+V" : "Control+V");
}

async function setEditorAlignLeft(page: Page) {
  await safeClick(page, ".se-section-text .se-text-paragraph", 8000);
  await page.waitForTimeout(250);
  await applyLeftAlignAtCaret(page);
}

// 본문 맨 끝 문단으로 caret 이동.
// SE3는 JS .click()/Ctrl+End로 포커스가 안 잡힌다(probe 2026-06-20). 검증된 방법:
//   ① 첫 본문 문단의 실제 좌표를 page.mouse.click(진짜 포커스)
//   ② ArrowDown을 문단 수보다 넉넉히 연타 → 본문 맨 끝 문단 도달
async function focusBodyEnd(page: Page, paraCount: number) {
  const firstPara = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>(".se-section-text .se-text-paragraph");
    if (!p) return null;
    p.scrollIntoView({ block: "center" });
    const r = p.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (firstPara) await page.mouse.click(firstPara.x, firstPara.y);
  await page.waitForTimeout(400);
  const downPresses = Math.max(260, paraCount + 40);
  for (let i = 0; i < downPresses; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End").catch(() => {});
  await page.waitForTimeout(300);
}

// 본문 끝(현재 caret 위치)에 관련글 URL을 한 줄씩 타이핑한다. caret은 호출 전에 본문 끝에 있어야 한다.
// 동작(probe 2026-06-20): URL 타이핑 후 Enter → 그 문단이 썸네일 카드(oglink)로 변환되고
// URL 생주소 텍스트 줄은 그대로 남는다(생주소 노출 OK). 변환 후 빈 줄 1개 자동 생성 → 주소 사이 간격 1줄.
// 정렬은 **좌측**이다 — 남는 생주소 줄이 본문과 같은 시작점에 서야 한다. 타이핑 직후
// (oglink 변환 전) Cmd/Ctrl+Shift+L. 이전에는 여기서 가운데 정렬을 눌렀다.
async function typeRelatedUrls(page: Page, urls: string[]) {
  const isMac = process.platform === "darwin";
  // 본문 끝과 첫 링크가 붙어 보이지 않게 빈 줄 2개 먼저.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  for (let i = 0; i < urls.length; i++) {
    await page.keyboard.type(urls[i], { delay: 15 });
    await page.keyboard.press(isMac ? "Meta+Shift+L" : "Control+Shift+L").catch(() => {});
    await page.waitForTimeout(300);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(3_000); // oglink 변환 대기
  }
  await page.waitForTimeout(2_000);
}

// caret이 있는 문단의 정렬을 **좌측**으로 맞춘다.
//
// 이전 이름은 `applyCenterAlignAtCaret()`이었고 실제로 가운데 정렬을 눌렀다. 생활건강
// 블로그에서 넘어온 서식이었는데, 금융 해설 글은 문장 길이가 들쭉날쭉해서 가운데 정렬이면
// 왼쪽 시작점이 매 줄 흔들린다. 벤치마크 20편은 전부 좌측 정렬(`se-l-default`)이다
// (docs/benchmark-finance-blog.md §3-6).
//
// **여기가 마크다운 정렬을 이긴다.** `markdown.ts`의 `P_STYLE`을 좌측으로 바꿔도, 에디터
// UI 정렬 상태가 가운데면 paste된 문단이 다시 가운데로 간다. 실제로 그 상태로 한 편이
// 발행됐다 — HTML만 고치고 이 함수를 안 봐서 조용히 통과했다.
//
// 조작 순서(①execCommand ②단축키 ③툴바 클릭)는 그대로 둔다. 셋 다 필요해서 남은 것이고
// (SE3는 셋 중 어느 하나만으로는 툴바 상태와 문단 상태가 어긋난다) 방향만 뒤집는다.
// 단축키는 가운데가 Cmd/Ctrl+Shift+E, 좌측이 Cmd/Ctrl+Shift+L이다.
async function applyLeftAlignAtCaret(page: Page) {
  // contenteditable의 현재 paragraph 상태를 먼저 좌측으로 바꾼다.
  await page.evaluate(() => {
    document.execCommand("justifyLeft", false);
  }).catch(() => {});

  const isMac = process.platform === "darwin";
  await page.keyboard.press(isMac ? "Meta+Shift+L" : "Control+Shift+L").catch(() => {});
  await page.waitForTimeout(200);

  // 네이버 에디터 툴바에도 정렬 상태를 반영한다.
  // 정렬 메뉴를 연 뒤 좌측 버튼이 렌더링될 시간이 필요하므로 두 단계로 나눠 재시도한다.
  if (await clickVisibleButtonByKeyword(page, LEFT_ALIGN_PATTERN)) {
    await page.waitForTimeout(300);
    return;
  }

  if (await clickVisibleButtonByKeyword(page, /(정렬|align)/i)) {
    await page.waitForTimeout(500);
    if (await clickVisibleButtonByKeyword(page, LEFT_ALIGN_PATTERN)) {
      await page.waitForTimeout(300);
      return;
    }
    await page.waitForTimeout(400);
    if (await clickVisibleButtonByKeyword(page, LEFT_ALIGN_PATTERN)) {
      await page.waitForTimeout(300);
    }
  }
}

// 좌측 정렬 버튼 매칭. `왼쪽`·`좌측` 둘 다 받는다 — 네이버가 어느 쪽으로 쓰는지 버전에
// 따라 갈렸고, 못 찾으면 정렬이 **직전 상태로 남는다**(가운데였으면 가운데로 발행된다).
// `left`를 단독으로 넣지 않는 이유: `align.*left` 없이 `left`만 보면 `left margin` 같은
// 무관한 버튼이 걸린다.
const LEFT_ALIGN_PATTERN = /(왼쪽|좌측|align.*left|left.*align)/i;

async function clickVisibleButtonByKeyword(page: Page, pattern: RegExp): Promise<boolean> {
  return page.evaluate(({ source, flags }: { source: string; flags: string }) => {
    const pattern = new RegExp(source, flags);
    const isVisible = (el: HTMLElement) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const buttons = Array.from(document.querySelectorAll<HTMLElement>("button, [role='button']"));
    for (const button of buttons) {
      if (!isVisible(button)) continue;
      const text = [
        button.textContent ?? "",
        button.getAttribute("aria-label") ?? "",
        button.getAttribute("title") ?? "",
        button.className?.toString() ?? "",
      ].join(" ").toLowerCase();
      if (pattern.test(text)) {
        button.click();
        return true;
      }
    }
    return false;
  }, { source: pattern.source, flags: pattern.flags }).catch(() => false);
}

// 본문을 블록 단위로 paste하면서, imageFilePath가 있는 블록 뒤에 본문 이미지를 삽입한다.
// caret은 paste/삽입 후 항상 본문 끝에 있으므로 다음 블록은 그 뒤에 이어진다.
async function fillBodyBlocks(
  page: Page,
  blocks: BodyBlockInput[],
  onStep?: (step: string) => void
) {
  // 본문 영역 포커스.
  await safeClick(page, ".se-section-text .se-text-paragraph", 8000);
  await page.waitForTimeout(300);

  const isMac = process.platform === "darwin";
  const toEnd = async () => {
    await page.keyboard.press(isMac ? "Meta+End" : "Control+End");
    await page.waitForTimeout(150);
  };

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    onStep?.(`fill-body:block:${i + 1}/${blocks.length}`);
    await toEnd();
    if (block.html.trim()) {
      await pasteHtmlAtCaret(page, block.html);
      await page.waitForTimeout(1_200);
    }
    // 블록 뒤 부가요소(스티커/이미지)를 순서대로 caret 끝에 삽입.
    let insertedAfter = false;
    for (const ins of block.after ?? []) {
      await toEnd();
      if (block.html.trim() || i > 0 || insertedAfter) {
        await page.keyboard.press("Enter"); // 직전 요소와 붙지 않게 새 줄
        await page.waitForTimeout(150);
      }
      // 삽입 직전 caret 문단의 정렬이 삽입물에 이어진다. 본문이 좌측이므로 여기도 좌측이다 —
      // 이 호출이 가운데였을 때 문단 정렬까지 함께 가운데로 끌려갔다.
      if (ins.type === "image") {
        const imageStep = `fill-body:image:${i + 1}/${blocks.length}`;
        onStep?.(imageStep);
        await applyLeftAlignAtCaret(page);
        await triggerImageUpload(page, ins.filePath, onStep, imageStep);
      } else if (ins.type === "sticker") {
        // 콘텐츠 층(`naver-worker.ts`)이 스티커 삽입물을 더 이상 만들지 않으므로 이 분기는
        // 돌지 않는다. 검증된 삽입 경로라 지우지 않고 남긴다.
        onStep?.(`fill-body:sticker:${i + 1}/${blocks.length}`);
        await applyLeftAlignAtCaret(page);
        await insertStickerAtCaret(page).catch((e) => {
          console.warn(`[publisher] 스티커 삽입 실패(블록 ${i}):`, e);
        });
      }
      insertedAfter = true;
    }
  }
}

// 스티커 패널을 열고 기본 팩에서 랜덤 스티커 1개를 caret 위치에 삽입한다.
async function insertStickerAtCaret(page: Page) {
  const stickerSel = "button.se-sidebar-element-sticker:visible";
  // 패널이 이미 열려 스티커가 보이면 재사용, 아니면 버튼 클릭으로 연다. (최대 2회 시도)
  // 스티커 툴바 버튼 — 클래스 변경 대비 폴백 셀렉터.
  const toolbarSels = [
    "button.se-sticker-toolbar-button",
    "button.se-insert-menu-button-sticker",
    "button[aria-label*='스티커']",
  ];
  let opened = false;
  for (let attempt = 0; attempt < 2 && !opened; attempt++) {
    if ((await page.locator(stickerSel).count()) > 0) {
      opened = true;
      break;
    }
    for (const sel of toolbarSels) {
      if (await page.locator(sel).first().isVisible().catch(() => false)) {
        await page.locator(sel).first().click().catch(() => {});
        break;
      }
    }
    // 스티커 목록이 나타날 때까지 명시적으로 대기.
    opened = await page
      .waitForSelector(stickerSel, { timeout: 6000, state: "attached" })
      .then(() => true)
      .catch(() => false);
  }
  const stickers = page.locator(stickerSel);
  const count = await stickers.count();
  if (count === 0) throw new Error("스티커 목록을 찾지 못했습니다.");
  const idx = pickStickerIndex(count);
  console.log(`[publisher] 스티커 선택 index=${idx} visibleCount=${count}`);
  await stickers.nth(idx).click();
  await page.waitForTimeout(700);
  // 패널 닫기 (다음 paste/삽입에 방해되지 않게)
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(500);
}

function pickStickerIndex(count: number): number {
  const allowed = STICKER_ALLOWED_INDEXES;
  const candidates = allowed.filter((idx) => idx >= 0 && idx < count);
  if (candidates.length === 0) return Math.floor(Math.random() * Math.min(count, 24));
  return candidates[Math.floor(Math.random() * candidates.length)];
}

// 본문의 모든 이미지에 "AI 활용 설정"을 ON 한다.
// 각 이미지를 클릭(선택)해야 토글 버튼이 보이고, se-is-selected가 없으면(=OFF) 클릭해 켠다.
async function enableAiMarkOnAllImages(page: Page) {
  const images = page.locator(".se-main-container .se-image, .se-component.se-image");
  const count = await images.count();
  let turnedOn = 0;
  let already = 0;
  for (let i = 0; i < count; i++) {
    const img = images.nth(i);
    try {
      await img.scrollIntoViewIfNeeded();
      await img.click(); // 이미지 선택 → 컨트롤 표시
      await page.waitForTimeout(700);
      await setActiveImageSizeSmall(page, i);
      const toggle = img.locator("button.se-set-ai-mark-button-toggle").first();
      if (!(await toggle.isVisible().catch(() => false))) continue;
      // 이미 켜져 있으면(se-is-selected) 건너뛴다.
      const isOn = await toggle.evaluate((el) =>
        el.classList.contains("se-is-selected")
      );
      if (isOn) {
        already++;
      } else {
        await toggle.click();
        await page.waitForTimeout(300);
        turnedOn++;
      }
    } catch (e) {
      console.warn(`[publisher] AI 활용 설정 실패(이미지 ${i}):`, e instanceof Error ? e.message : e);
    }
  }
  console.log(`[publisher] AI 활용 설정: 이미지 ${count}개 중 새로 ON ${turnedOn}개, 기존 ON ${already}개`);
}

async function setActiveImageSizeSmall(page: Page, imageIndex: number) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const clicked = await clickVisibleElementByText(page, /(^|\s)작게(\s|$)/);
    if (clicked) {
      await page.waitForTimeout(300);
      return;
    }
    await page.waitForTimeout(500);
  }
  console.warn(`[publisher] 이미지 크기 '작게' 버튼을 찾지 못했습니다(이미지 ${imageIndex}).`);
}

// 본문 영역 맨 앞에 대표이미지를 삽입한다. (caret을 맨 위로 옮긴 뒤 업로드)
async function insertCoverImage(page: Page, filePath: string) {
  await safeClick(page, ".se-section-text .se-text-paragraph", 5000);
  const isMac = process.platform === "darwin";
  await page.keyboard.press(isMac ? "Meta+Home" : "Control+Home");
  await page.waitForTimeout(200);
  await triggerImageUpload(page, filePath);
}

// 툴바 '사진' 버튼을 눌러 file chooser를 띄우고, 현재 caret 위치에 이미지를 삽입한다.
// (caret 이동은 호출자 책임 — 대표이미지는 맨 앞, 본문 이미지는 블록 끝)
async function triggerImageUpload(
  page: Page,
  filePath: string,
  onStep?: (step: string) => void,
  stepPrefix = "image"
) {
  const photoBtnSelectors = [
    "button.se-image-toolbar-button",
    'button[aria-label*="사진"]',
  ];

  let chooser: import("playwright").FileChooser | null = null;
  // file chooser는 클릭 직후 발생하므로 waitForEvent를 같이 race.
  onStep?.(`${stepPrefix}:button`);
  for (const sel of photoBtnSelectors) {
    const btn = await page.$(sel);
    if (!btn) continue;
    try {
      const [c] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 5000 }),
        btn.click({ force: true }),
      ]);
      chooser = c;
      break;
    } catch {
      // 다음 셀렉터 시도
    }
  }

  if (!chooser) {
    throw new Error("사진 툴바 버튼에서 file chooser를 못 받았습니다.");
  }

  const beforeCount = await page
    .locator(".se-component.se-image, .se-section-image img")
    .count()
    .catch(() => 0);
  onStep?.(`${stepPrefix}:set-file`);
  await chooser.setFiles(filePath);

  // 업로드 + 본문 삽입 완료까지 대기. 기존 이미지가 이미 있는 경우가 많아
  // 단순 selector 존재가 아니라 이미지 개수 증가를 우선 확인한다.
  onStep?.(`${stepPrefix}:wait-insert`);
  await page.waitForFunction(
    (count) => document.querySelectorAll(".se-component.se-image, .se-section-image img").length > count,
    beforeCount,
    { timeout: 20_000 }
  );
  const afterCount = await page.locator(".se-component.se-image, .se-section-image img").count();
  if (afterCount <= beforeCount) {
    throw new Error(`이미지 삽입 확인 실패: ${filePath}`);
  }
  // 이미지 컴포넌트가 생긴 직후에는 실제 img/상단 옵션이 아직 렌더링 중인 경우가 있다.
  await page.waitForTimeout(700);
}

async function clickVisibleElementByText(page: Page, pattern: RegExp): Promise<boolean> {
  return page.evaluate(({ source, flags }: { source: string; flags: string }) => {
    const pattern = new RegExp(source, flags);
    const isVisible = (el: HTMLElement) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const elements = Array.from(
      document.querySelectorAll<HTMLElement>("button, [role='button'], label, span, a")
    );
    for (const el of elements) {
      if (!isVisible(el)) continue;
      const text = [
        el.textContent ?? "",
        el.getAttribute("aria-label") ?? "",
        el.getAttribute("title") ?? "",
      ].join(" ").replace(/\s+/g, " ").trim();
      if (pattern.test(text)) {
        el.click();
        return true;
      }
    }
    return false;
  }, { source: pattern.source, flags: pattern.flags }).catch(() => false);
}

async function openPublishPanel(page: Page) {
  await dismissHelpDim(page);
  // 사용자 셀렉터: publish_btn_area > div:nth-child(2). 우선 trigger를 클릭.
  const trigger = SEL.publishTrigger;
  const exists = await page.$(trigger);
  if (exists) {
    await safeClick(page, trigger, 5000);
  } else {
    // 폴백: top-level 발행 버튼
    const btn = await page.$(SEL.publishBtn);
    if (btn) {
      await safeClick(page, SEL.publishBtn, 5000);
    } else {
      // 마지막 폴백: 텍스트가 정확히 '발행'인 보이는 요소.
      //
      // 클래스 후보가 둘 다 빗나가는 경우가 실제로 있었다(2026-09-10·09-12 — 해시 교체).
      // 그때 남은 신호는 5초 타임아웃 하나였고, **본문·이미지를 다 채운 뒤라 그 한 편이
      // 그대로 버려졌다.** 텍스트 매칭은 클래스가 어떻게 바뀌어도 살아남는다.
      //
      // 패널이 열린 뒤에는 패널 안 확정 버튼도 '발행'이라 잘못 누를 위험이 있지만, 여기는
      // **패널을 열기 전**이라 그 버튼이 아직 보이지 않는다(clickVisibleElementByText는
      // 보이는 요소만 고른다). 순서가 안전을 만드는 자리다.
      const clicked = await clickVisibleElementByText(page, /^발행$/);
      if (!clicked) {
        // 다음 실패가 새 해시를 알려주도록 실제 클래스 이름을 함께 남긴다. 이게 없으면
        // 로그에 우리가 찾던 셀렉터만 남아 "무엇으로 바뀌었나"를 사람이 브라우저를 열어
        // 확인해야 한다.
        const seen = await page
          .evaluate(() =>
            Array.from(document.querySelectorAll<HTMLElement>('[class*="publish"], [class*="btn_area"]'))
              .slice(0, 12)
              .map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
          )
          .catch(() => [] as string[]);
        throw new Error(
          `발행 패널을 여는 버튼을 찾지 못했습니다(해시 클래스가 바뀐 것으로 보입니다). ` +
            `찾은 후보: ${seen.join(" | ") || "없음"}`
        );
      }
    }
  }
  // 패널 안 라디오가 보일 때까지 대기
  await page.waitForSelector(SEL.radioLabel, { timeout: 8000 });
}

// 발행 패널이 닫혀 있으면 다시 연다. 이미 열려있으면 noop.
async function ensurePublishPanelOpen(page: Page) {
  // 패널 안 시간 옵션 영역이 visible이면 패널 열린 것으로 간주.
  // (confirm 버튼은 fixed-position일 수 있어 부정확)
  const visible = await page
    .locator(`${SEL.timeArea}, ${SEL.publishLayer}`)
    .first()
    .isVisible()
    .catch(() => false);
  if (visible) return;
  await openPublishPanel(page);
}

async function setCategory(page: Page, categoryNo: number) {
  // 1) 카테고리 드롭다운 펼치기 — selectbox 버튼
  const expandBtn = SEL.categoryExpand;
  await safeClick(page, expandBtn, 5_000);
  await page.waitForTimeout(800);

  // 2) 항목 클릭. 가장 안정적인 anchor: span[data-testid="categoryItemText_{N}"]
  //    실제 클릭은 그 조상인 label.radio_label__mB6ia 가 받는 게 자연스럽다.
  const itemSel = `span[data-testid="categoryItemText_${categoryNo}"]`;
  const item = await page.waitForSelector(itemSel, { timeout: 5_000 }).catch(() => null);
  if (!item) {
    throw new Error(
      `카테고리 ${categoryNo} 항목 (data-testid=categoryItemText_${categoryNo})을 찾지 못했습니다.`
    );
  }

  // span 자체보다 부모 label/li를 클릭하는 게 라디오 toggle에 더 안전.
  // evaluate로 가장 가까운 label을 찾아 .click().
  const clicked = await page.evaluate(
    ({ sel, labelSel }: { sel: string; labelSel: string }) => {
      const span = document.querySelector(sel) as HTMLElement | null;
      if (!span) return false;
      const label = span.closest(labelSel) as HTMLElement | null;
      (label ?? span).click();
      return true;
    },
    { sel: itemSel, labelSel: SEL.radioLabel }
  );

  if (!clicked) {
    throw new Error(
      `카테고리 ${categoryNo} 클릭 실패 (DOM에 있으나 click 호출 실패).`
    );
  }
  await page.waitForTimeout(400);
}

async function setVisibility(
  page: Page,
  v: "전체공개" | "이웃공개" | "서로이웃공개" | "비공개"
) {
  await selectRadioByText(page, v);
}

async function selectRadioByText(page: Page, label: string) {
  // label.radio_label__mB6ia 중 카테고리 wrapper(option_category___kpJc) 외부에 있는 것만 매칭.
  // 카테고리 항목들도 같은 클래스를 쓰기 때문에 wrapper 필터 없으면 잘못된 라디오를 누를 수 있음.
  const clicked = await page.evaluate(
    ({ targetText, labelSel, categorySel }: { targetText: string; labelSel: string; categorySel: string }) => {
      const labels = Array.from(document.querySelectorAll<HTMLElement>(labelSel));
      for (const el of labels) {
        if ((el.textContent || "").trim() !== targetText) continue;
        // 카테고리 항목이면 skip
        if (el.closest(categorySel)) continue;
        el.click();
        return true;
      }
      return false;
    },
    { targetText: label, labelSel: SEL.radioLabel, categorySel: SEL.categoryArea }
  );
  if (!clicked) {
    throw new Error(`라디오 라벨 '${label}'을 찾지 못했습니다.`);
  }
  await page.waitForTimeout(200);
}

// jQuery UI datepicker로 목표 날짜를 클릭한다.
// 목표 월까지 prev/next 버튼으로 이동 → 해당 일자 button.ui-state-default 클릭.
async function pickDateViaCalendar(page: Page, target: Date) {
  const dateInput = SEL.dateInput;
  // 캘린더가 화면에 보이도록 input을 스크롤 안으로.
  await page
    .locator(dateInput)
    .scrollIntoViewIfNeeded({ timeout: 3_000 })
    .catch(() => {});

  // 캘린더가 이미 떠 있으면 먼저 닫고 다시 연다 (현재 표시 월 일관성 위해).
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(200);
  await page.click(dateInput, { force: true });
  await page.waitForSelector(".ui-datepicker", { timeout: 5_000 });
  await page.waitForTimeout(200);

  const targetYear = target.getFullYear();
  const targetMonth = target.getMonth() + 1; // 1~12
  const targetDay = target.getDate();

  // 최대 24번까지 prev/next로 이동 시도 (2년 범위면 충분).
  for (let i = 0; i < 24; i++) {
    const cur = await readDatepickerYearMonth(page);
    if (!cur) {
      throw new Error("datepicker 헤더에서 연/월을 읽지 못했습니다.");
    }
    if (cur.year === targetYear && cur.month === targetMonth) break;

    const targetTotal = targetYear * 12 + targetMonth;
    const curTotal = cur.year * 12 + cur.month;
    const navSel =
      targetTotal > curTotal
        ? "button.ui-datepicker-next"
        : "button.ui-datepicker-prev";
    const navBtn = await page.$(navSel);
    if (!navBtn) {
      throw new Error(`${navSel} 버튼이 없습니다 (현재 ${cur.year}-${cur.month}, 목표 ${targetYear}-${targetMonth}).`);
    }
    const disabled = await navBtn.evaluate((el) =>
      el.classList.contains("ui-state-disabled") ||
      el.hasAttribute("disabled")
    );
    if (disabled) {
      throw new Error(
        `${navSel} 비활성 — 더 이상 이동 불가 (현재 ${cur.year}-${cur.month}, 목표 ${targetYear}-${targetMonth}).`
      );
    }
    await navBtn.click({ force: true });
    await page.waitForTimeout(200);
  }

  // 목표 일자 클릭. ui-state-default 중 텍스트가 일치하는 첫 번째.
  // 다른 달에 노출되는 회색 날짜는 ui-state-default가 안 붙거나 disabled — 그래서 간단히 텍스트 매칭으로 충분.
  const dayClicked = await page.evaluate((day: number) => {
    const buttons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        ".ui-datepicker button.ui-state-default"
      )
    );
    for (const b of buttons) {
      if ((b.textContent || "").trim() === String(day)) {
        b.click();
        return true;
      }
    }
    return false;
  }, targetDay);

  if (!dayClicked) {
    throw new Error(`목표 일자 ${targetDay} 클릭 실패.`);
  }
  await page.waitForTimeout(400);
}

// 캘린더 헤더에서 현재 표시 중인 연/월 추출.
// jQuery UI는 보통 .ui-datepicker-month, .ui-datepicker-year 두 element가 따로 있다.
async function readDatepickerYearMonth(
  page: Page
): Promise<{ year: number; month: number } | null> {
  return await page.evaluate(() => {
    const monthEl = document.querySelector(".ui-datepicker-month");
    const yearEl = document.querySelector(".ui-datepicker-year");
    const monthText = (monthEl?.textContent || "").trim();
    const yearText = (yearEl?.textContent || "").trim();

    // year 추출
    const yearMatch = yearText.match(/(20\d\d)/);
    if (!yearMatch) return null;
    const year = Number(yearMatch[1]);

    // month — "5월" 또는 "May" 같은 텍스트.
    const koMatch = monthText.match(/(\d{1,2})\s*월/);
    if (koMatch) {
      return { year, month: Number(koMatch[1]) };
    }
    const months = [
      "January","February","March","April","May","June",
      "July","August","September","October","November","December",
    ];
    const enIdx = months.findIndex((m) => m === monthText);
    if (enIdx >= 0) return { year, month: enIdx + 1 };

    // 마지막 시도: 헤더 전체 텍스트에서 숫자 month 패턴
    const fullText = (
      document.querySelector(".ui-datepicker-header")?.textContent || ""
    ).trim();
    const numMatch = fullText.match(/(\d{1,2})\s*\/?\s*월?\s*(20\d\d)?/);
    if (numMatch) {
      return { year, month: Number(numMatch[1]) };
    }
    return null;
  });
}

async function setReserveTime(page: Page, when: Date) {
  // 발행 패널이 닫혀있으면 다시 연다.
  await ensurePublishPanelOpen(page);

  // 1) '예약' 라디오를 input.checked로 직접 클릭 (data-testid="preTimeRadioBtn").
  //    selectRadioByText는 label 텍스트 매칭인데, 일부 케이스에서 label 클릭 직후
  //    React가 패널을 reflow하며 visibility가 짧게 깨지는 듯. 직접 input click이 더 안정.
  const reserved = await page.evaluate((radioSel: string) => {
    const radio = document.querySelector(radioSel) as HTMLInputElement | null;
    if (!radio) return { ok: false, reason: "radio not found" };
    radio.click();
    return { ok: true, checked: radio.checked };
  }, SEL.preTimeRadio);
  if (!reserved.ok) {
    throw new Error(`예약 라디오 클릭 실패: ${reserved.reason}`);
  }
  await page.waitForTimeout(600);

  // 2) 시간 위젯이 보일 때까지 대기. 안 보이면 패널이 닫힌 것 → 다시 열고 라디오 다시.
  let optionVisible = await page
    .locator(SEL.timeArea)
    .first()
    .isVisible()
    .catch(() => false);

  if (!optionVisible) {
    // 패널이 닫혔거나 .option_time이 아직 mount 안 됨 → 재오픈 후 한 번 더 시도.
    await ensurePublishPanelOpen(page);
    await page.evaluate((radioSel: string) => {
      const r = document.querySelector(radioSel) as HTMLInputElement | null;
      r?.click();
    }, SEL.preTimeRadio);
    await page.waitForTimeout(800);
    optionVisible = await page
      .locator(SEL.timeArea)
      .first()
      .isVisible()
      .catch(() => false);
  }

  if (!optionVisible) {
    const radios = await page.evaluate((radioSel: string) =>
      Array.from(document.querySelectorAll<HTMLInputElement>(radioSel)).map((r) => ({
        testid: r.getAttribute("data-testid"),
        value: r.value,
        checked: r.checked,
      })),
      SEL.timeRadio
    );
    const layerVisible = await page
      .locator(SEL.publishLayer)
      .first()
      .isVisible()
      .catch(() => false);
    throw new Error(
      `발행 시각 영역(${SEL.timeArea})이 안 보임. layerVisible=${layerVisible}, radios=${JSON.stringify(radios)}`
    );
  }

  // 3) 분은 10분 단위로 내림.
  const rounded = roundDownTo10Min(when);

  // 4) 날짜 선택 — jQuery UI datepicker.
  await pickDateViaCalendar(page, rounded);

  // 4) 시 select.
  const hourStr = String(rounded.getHours()).padStart(2, "0");
  await page
    .locator(SEL.hourSelect)
    .selectOption(hourStr);

  // 5) 분 select.
  const minStr = String(rounded.getMinutes()).padStart(2, "0");
  await page
    .locator(SEL.minuteSelect)
    .selectOption(minStr);

  await page.waitForTimeout(300);
}

function roundDownTo10Min(d: Date): Date {
  const r = new Date(d.getTime());
  r.setMinutes(Math.floor(r.getMinutes() / 10) * 10);
  r.setSeconds(0);
  r.setMilliseconds(0);
  return r;
}


async function setTags(page: Page, tags: string[]) {
  const input = page.locator(SEL.tagInput).first();
  for (const t of normalizeNaverTags(tags).slice(0, 10)) {
    await input.click({ timeout: 3000 });
    await input.fill(t);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
  }
  // 입력란에서 evaluate로 안전하게 blur — DOM click을 추가로 트리거하지 않음.
  await page.evaluate((tagSel: string) => {
    const el = document.querySelector(tagSel) as HTMLInputElement | null;
    el?.blur();
  }, SEL.tagInput);
  await page.waitForTimeout(200);
}

// ====================================================================
// 기존 발행 글 수정 — 본문 끝에 관련글 URL을 덧붙인다.
// ====================================================================

export interface AppendToPostInput {
  blogId: string;
  logNo: string;
  // 본문 끝에 붙일 URL 목록. 각 URL을 타이핑+Enter하면 네이버가 썸네일 카드(oglink)로 자동 변환한다.
  // URL 사이에는 빈 줄 2개를 넣는다.
  appendUrls: string[];
  // 본문에 이 URL 중 하나라도 이미 있으면 중복으로 보고 건너뛴다.
  headed?: boolean;
  // true면 '발행(수정 완료)' 버튼을 누르기 직전에 멈춘다(검증용).
  stopBeforeFinalSubmit?: boolean;
  onStep?: (step: string) => void;
}

export interface AppendToPostResult {
  ok: boolean;
  lastStep: string;
  // 본문에 이미 블록이 있어 건너뛴 경우 true.
  skipped?: boolean;
  error?: string;
}

// PostWriteForm?logNo= 로 기존 글을 에디터에 로드 → 본문 끝으로 caret 이동 →
// URL을 한 줄씩 타이핑(네이버가 썸네일 카드로 변환) → '발행' 패널을 열어 수정 완료.
// 공개글을 건드리므로 stopBeforeFinalSubmit로 먼저 검증한 뒤 실제 적용한다.
export async function appendToExistingPost(
  input: AppendToPostInput
): Promise<AppendToPostResult> {
  if (!storedNaverSessionExists()) {
    return { ok: false, lastStep: "preflight", error: "네이버 세션이 없습니다. npm run naver:login 실행 필요." };
  }

  const browser = await openNaverBrowser({
    headed: input.headed,
    viewport: { width: 1440, height: 1100 },
  });
  const context: BrowserContext = browser.context;

  const page = await context.newPage();
  let lastStep = "navigate";
  const step = (value: string) => {
    lastStep = value;
    input.onStep?.(value);
  };

  try {
    step("navigate");
    await page.goto(
      `https://blog.naver.com/PostWriteForm.naver?blogId=${input.blogId}&logNo=${encodeURIComponent(input.logNo)}`,
      { waitUntil: "domcontentloaded", timeout: 60_000 }
    );
    await page.waitForTimeout(8_000);

    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      throw new Error("네이버 세션이 만료됐습니다. npm run naver:login으로 다시 로그인해주세요.");
    }

    step("dismiss-help-dim");
    await dismissHelpDim(page);

    // 기존 글이 제대로 로드됐는지 확인(제목·본문 문단 존재).
    step("verify-loaded");
    const loaded = await page.evaluate(() => {
      const title = document.querySelector(".se-title-text, .se-section-documentTitle");
      const paras = document.querySelectorAll(".se-section-text .se-text-paragraph");
      return { hasTitle: Boolean(title), paraCount: paras.length };
    });
    if (!loaded.hasTitle || loaded.paraCount === 0) {
      throw new Error(`수정 화면에 기존 글이 로드되지 않음(title=${loaded.hasTitle}, paras=${loaded.paraCount})`);
    }

    const urls = input.appendUrls.filter((u) => u && u.trim());
    if (urls.length === 0) {
      await browser.close();
      return { ok: true, lastStep: "no-urls", skipped: true };
    }

    // 중복 방지 — 본문에 이미 이 URL들 중 하나라도 있으면 건너뛴다(logNo 단위 비교).
    const already = await page.evaluate(
      ([needles]: [string[]]) => {
        const body = document.querySelector(".se-section-text");
        const text = body ? body.textContent || "" : "";
        // a 태그 href + oglink href도 본다.
        const hrefs = Array.from(document.querySelectorAll(".se-section-text a")).map(
          (a) => (a as HTMLAnchorElement).href
        );
        const blob = text + " " + hrefs.join(" ");
        return needles.some((n) => {
          const logNo = n.match(/\/(\d+)(?:\?|$)/)?.[1];
          return logNo ? blob.includes(logNo) : blob.includes(n);
        });
      },
      [urls] as [string[]]
    );
    if (already) {
      await browser.close();
      return { ok: true, lastStep: "skip-duplicate", skipped: true };
    }

    step("focus-body-end");
    await focusBodyEnd(page, loaded.paraCount);
    step("type-urls");
    await typeRelatedUrls(page, urls);

    // 발행(수정 완료) 패널 열기.
    step("open-publish-panel");
    await openPublishPanel(page);

    if (input.stopBeforeFinalSubmit) {
      step("stop-before-final");
      if (input.headed) await page.waitForTimeout(8_000);
      await browser.close();
      return { ok: true, lastStep };
    }

    step("click-final-publish");
    await page.click(SEL.confirmBtn, { timeout: 8000 });
    await page.waitForTimeout(4_000);

    await saveNaverSessionSnapshot(context).catch(() => {});
    await browser.close();
    return { ok: true, lastStep };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      await browser.close();
    } catch {
      // ignore
    }
    return { ok: false, lastStep, error: msg };
  }
}
