// 네이버 블로그 카테고리(이름 ↔ categoryNo) 매핑을 수집해 JSON으로 저장.
//
// 사용법: `npm run naver:categories`
//   - 사전 조건: `npm run naver:login`으로 .playwright-session/naver.json 필요.
//   - 블로그 ID는 NAVER_BLOG_ID 환경변수 또는 대시보드 설정(DB)에서 읽는다.
//
// 데이터 출처: PostWriteFormManagerOptions.naver
//   - 글쓰기 화면이 호출하는 내부 API. 본인 블로그 한정으로 categoryFormViewList를 반환.
//   - 응답 구조:
//       { result: { formView: { categoryListFormView: {
//           defaultCategoryId, categoryFormViewList: [{ categoryNo, categoryName, parentCategoryNo, ... }]
//       } } } }
//   - parentCategoryNo === -1 이면 1차 분류, 그 외는 자식.
//
// 출력: data/naver-category-map.json
//   {
//     blogId, fetchedAt,
//     defaultCategoryNo,
//     categories: [ { categoryNo, name, parentCategoryNo, open } ]
//   }

import { chromium } from "playwright";
import path from "node:path";
import fs from "node:fs/promises";
import { requireBlogId } from "../src/lib/blog-id";
import { dataPath } from "../src/lib/data-path";
import { ensureNaverSession } from "../src/lib/ensure-naver-session";

const SESSION_PATH = path.join(process.cwd(), ".playwright-session", "naver.json");
const OUTPUT_PATH = dataPath("naver-category-map.json");

interface CategoryFormView {
  categoryNo: number;
  categoryName: string;
  parentCategoryNo: number;
  directorySeq: number;
  open: boolean;
  blockYn: boolean;
}

interface ManagerOptionsResponse {
  isSuccess: boolean;
  result: {
    formView: {
      categoryListFormView: {
        defaultCategoryId: number;
        categoryFormViewList: CategoryFormView[];
      };
    };
  };
}

interface OutputCategory {
  categoryNo: number;
  name: string;
  parentCategoryNo: number; // -1이면 1차 분류
  open: boolean;
}

async function main() {
  const blogId = requireBlogId();
  // 세션 유효성을 실제로 확인하고, 만료면 저장된 자격증명으로 자동 재로그인한다.
  // 파일 존재만 보면 만료된 세션으로 진입해 아래 fetch가 로그인 HTML을 JSON으로 파싱하려다
  // 실패하고, 원인이 "카테고리 수집 실패"로만 보인다.
  const sess = await ensureNaverSession({ onStep: (m) => console.log(`[session] ${m}`) });
  if (!sess.ok) {
    console.error(`[naver-categories] ${sess.message}`);
    process.exit(1);
  }
  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
  });

  const url = `https://blog.naver.com/PostWriteFormManagerOptions.naver?blogId=${encodeURIComponent(blogId)}`;
  // PostWriteForm에서 호출하는 API라 Referer를 맞춰주는 편이 안전.
  const resp = await context.request.get(url, {
    headers: {
      Referer: `https://blog.naver.com/PostWriteForm.naver?blogId=${encodeURIComponent(blogId)}`,
      Accept: "application/json, text/plain, */*",
    },
    timeout: 30_000,
  });

  if (!resp.ok()) {
    console.error(
      `[naver-categories] HTTP ${resp.status()} - ${url}\n` +
        `세션이 만료됐을 수 있습니다. \`npm run naver:login\` 다시 실행해주세요.`
    );
    await browser.close();
    process.exit(1);
  }

  const data = (await resp.json()) as ManagerOptionsResponse;
  if (!data.isSuccess) {
    console.error("[naver-categories] 응답 isSuccess=false:", JSON.stringify(data).slice(0, 300));
    await browser.close();
    process.exit(1);
  }

  const list = data.result.formView.categoryListFormView.categoryFormViewList;
  const defaultCategoryNo =
    data.result.formView.categoryListFormView.defaultCategoryId;

  const categories: OutputCategory[] = list.map((c) => ({
    categoryNo: c.categoryNo,
    name: c.categoryName,
    parentCategoryNo: c.parentCategoryNo, // -1 = 최상위
    open: c.open,
  }));

  // 정렬: 1차 분류(부모=-1) → 자식 묶음. directorySeq를 존중하기 위해 원래 순서를
  // 보존하지만 출력 가독성을 위해 부모 → 자식 묶음으로 재배치.
  const ordered: OutputCategory[] = [];
  const tops = categories.filter((c) => c.parentCategoryNo === -1);
  for (const top of tops) {
    ordered.push(top);
    const children = categories.filter((c) => c.parentCategoryNo === top.categoryNo);
    ordered.push(...children);
  }
  // 부모가 -1도 아니고 위 어디에도 없는 고아는 마지막에
  for (const c of categories) {
    if (!ordered.includes(c)) ordered.push(c);
  }

  const payload = {
    blogId,
    fetchedAt: new Date().toISOString(),
    defaultCategoryNo,
    categories: ordered,
  };

  await fs.writeFile(OUTPUT_PATH, JSON.stringify(payload, null, 2), "utf8");
  console.log(`[naver-categories] ✅ 저장: ${OUTPUT_PATH}`);
  console.log(
    `[naver-categories] 총 ${ordered.length}개 (default=${defaultCategoryNo})`
  );
  console.table(
    ordered.map((c) => ({
      no: c.categoryNo,
      parent: c.parentCategoryNo,
      name: c.name,
      open: c.open,
    }))
  );

  await browser.close();
}

main().catch((err) => {
  console.error("[naver-categories] 실패:", err);
  process.exit(1);
});
