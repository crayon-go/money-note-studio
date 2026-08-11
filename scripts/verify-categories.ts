// 네이버 카테고리 매핑 검증 — `CATEGORY_OPTIONS` 12개가 실제 블로그의 categoryNo로
// 전부 해석되는지 확인한다.
//
// 왜 별도 스크립트인가: `scripts/test.ts`의 `testNaverCategoryResolution`은 **픽스처 맵**을
// 임시 디렉터리에 만들어 검사한다(정규화 로직이 맞는지 확인). 이건 `data/`의 **실제 맵**을
// 검사한다 — 사용자가 네이버 관리 화면에서 카테고리를 만들 때 생기는 오타·누락·표기 차이는
// 픽스처로는 절대 잡히지 않는다.
//
// 이게 없으면 무슨 일이 벌어지나: 이름이 어긋나면 예외가 아니라 **기본 카테고리로 조용히
// 발행된다**(`resolveNaverCategoryNo()`가 `matched: false`를 반환하고 발행은 계속된다).
// 12개 글이 전부 한 카테고리에 쌓이고 로그에는 아무 경고도 안 남는다.
//
// 실행: npm run naver:verify-categories   (읽기 전용. 네이버 접속도 하지 않는다)
// 선행 조건: `npm run naver:categories`로 data/naver-category-map.json이 있어야 한다.
//
// 종료 코드: 12/12 매칭이면 0, 하나라도 어긋나면 1.

import { CATEGORY_OPTIONS } from "../src/lib/anthropic";
import { blogId } from "../src/lib/blog-id";
import { loadNaverCategoryMap, resolveNaverCategoryNo } from "../src/lib/naver-categories";

function main() {
  let map;
  try {
    map = loadNaverCategoryMap();
  } catch (err) {
    console.error(`[verify-categories] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  console.log(`[verify-categories] 맵: blogId=${map.blogId} · 수집=${map.fetchedAt}`);
  console.log(`[verify-categories] 네이버 카테고리 ${map.categories.length}개 · 기본=${map.defaultCategoryNo}`);

  // 맵이 다른 블로그에서 수집된 것이면 categoryNo가 전부 남의 것이다. 발행은 성공하는데
  // 카테고리만 엉뚱해지는 실패라, 설정된 ID와 다르면 여기서 경고한다.
  const configured = blogId();
  if (configured && map.blogId && configured.toLowerCase() !== map.blogId.toLowerCase()) {
    console.warn(
      `[verify-categories] ⚠️ 맵의 blogId(${map.blogId})와 설정된 블로그 ID(${configured})가 다릅니다.\n` +
        `  다른 블로그에서 수집한 맵일 수 있습니다. \`npm run naver:categories\`를 다시 실행하세요.`
    );
  }

  const rows: { category: string; categoryNo: number | string; matched: string; reason: string }[] = [];
  const failed: string[] = [];
  const byNo = new Map<number, string[]>();

  for (const category of CATEGORY_OPTIONS) {
    const result = resolveNaverCategoryNo(category);
    rows.push({
      category,
      categoryNo: result.matched ? result.categoryNo : `${result.categoryNo} (기본)`,
      matched: result.matched ? "✅" : "❌",
      reason: result.reason,
    });
    if (!result.matched) failed.push(category);
    else byNo.set(result.categoryNo, [...(byNo.get(result.categoryNo) ?? []), category]);
  }

  console.table(rows);

  // 서로 다른 12개 카테고리가 같은 categoryNo로 가면 매칭은 성공인데 글은 뭉친다.
  // `matched: true`만 보고 넘어가면 놓치는 실패라 따로 검사한다.
  const collided = [...byNo.entries()].filter(([, cats]) => cats.length > 1);

  const matched = CATEGORY_OPTIONS.length - failed.length;
  console.log(`\n[verify-categories] ${matched}/${CATEGORY_OPTIONS.length} 매칭`);

  if (failed.length > 0) {
    console.error(`\n[verify-categories] ❌ 매칭 실패 ${failed.length}개 — 이 카테고리 글은 기본 카테고리로 발행됩니다:`);
    for (const category of failed) {
      const child = category.split("::")[1] ?? category;
      console.error(`  · ${category}   → 네이버에 '${child}' 하위 카테고리를 만들었는지 확인`);
    }
    // 이름을 눈으로 대조할 수 있게 실제 하위 카테고리 목록을 함께 출력한다.
    const children = map.categories.filter((c) => c.parentCategoryNo !== -1).map((c) => c.name);
    console.error(`\n[verify-categories] 네이버의 하위 카테고리 실제 이름: ${children.join(" / ") || "(없음)"}`);
  }

  if (collided.length > 0) {
    console.error(`\n[verify-categories] ❌ 같은 categoryNo로 뭉친 카테고리:`);
    for (const [no, cats] of collided) console.error(`  · ${no} ← ${cats.join(", ")}`);
  }

  if (failed.length > 0 || collided.length > 0) process.exit(1);
  console.log("[verify-categories] ✅ 12개 카테고리가 모두 서로 다른 네이버 카테고리로 해석됩니다.");
}

main();
