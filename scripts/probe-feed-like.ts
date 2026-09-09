// 이웃새글 피드(BlogHome) 공감 위젯 구조 확인 (읽기 전용 — 클릭 안 함).
// 실행: npx tsx scripts/probe-feed-like.ts
import { openNaverBrowser } from "../src/lib/naver-browser";
import { storedNaverSessionExists } from "../src/lib/naver-session";


async function main() {
  if (!storedNaverSessionExists()) throw new Error("네이버 세션 없음 — `npm run naver:login` 실행 필요");
  const browser = await openNaverBrowser({
    viewport: { width: 1440, height: 1100 },
  });
  const context = browser.context;
  const page = await context.newPage();
  await page.goto("https://section.blog.naver.com/BlogHome.naver?directoryNo=0&currentPage=1&groupId=0", {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  await page.waitForTimeout(2500);
  for (let s = 0; s < 6; s++) {
    await page.evaluate(() => window.scrollBy(0, window.innerHeight * 0.7));
    await page.waitForTimeout(500);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(800);

  const dump = await page.evaluate(() => {
    const faces = Array.from(document.querySelectorAll<HTMLElement>("div.item a.u_likeit_button"));
    return faces.slice(0, 4).map((face) => {
      const module_ = face.closest<HTMLElement>(".u_likeit_list_module, [class*='_reactionModule']");
      const layerBtn = module_?.querySelector<HTMLElement>("li.like a.u_likeit_list_button, a.u_likeit_list_button[data-type='like']");
      const faceRect = face.getBoundingClientRect();
      return {
        moduleCls: module_?.className.toString().slice(0, 90) ?? "(모듈 없음)",
        faceCls: face.className.toString().slice(0, 60),
        faceAria: face.getAttribute("aria-pressed"),
        faceRect: `${Math.round(faceRect.width)}x${Math.round(faceRect.height)}`,
        layerBtnCls: layerBtn?.className.toString().slice(0, 60) ?? "(없음)",
        layerBtnAria: layerBtn?.getAttribute("aria-pressed") ?? null,
        layerBtnDataType: layerBtn?.getAttribute("data-type") ?? null,
      };
    });
  });
  console.log("피드 공감 위젯 구조 (4개):");
  console.log(JSON.stringify(dump, null, 1));
  const counts = await page.evaluate(() => ({
    items: document.querySelectorAll("div.item").length,
    faces: document.querySelectorAll("div.item a.u_likeit_button").length,
    layerLikes: document.querySelectorAll("div.item .u_likeit_layer li.like a.u_likeit_list_button").length,
  }));
  console.log("개수:", JSON.stringify(counts));
  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
