// 코드 내부 카테고리 문자열(예: "경제이슈::금리·환율")을 네이버 블로그의
// categoryNo로 변환. 매핑 데이터는 data/naver-category-map.json에서 로드한다.
//
// 매칭 전략:
//   - 코드 카테고리는 "부모::자식" 형태. 자식 부분만 사용해서 네이버 자식 카테고리와 비교.
//   - 비교 시 양쪽 모두 정규화(소문자 + 공백 제거)해서 일치 여부 판단.
//   - 다중 매칭이면 가능한 한 부모(parentCategoryNo)도 정규화해서 일치하는 쪽을 선호.
//   - 일치 없음 → defaultCategoryNo로 폴백.

import fs from "node:fs";
import { dataPath } from "./data-path";

interface NaverCategory {
  categoryNo: number;
  name: string;
  parentCategoryNo: number;
  open: boolean;
}

interface NaverCategoryMap {
  blogId: string;
  fetchedAt: string;
  defaultCategoryNo: number;
  categories: NaverCategory[];
}

// dataPath()를 쓴다 — 다른 데이터 소비자와 같은 루트(NAVER_BLOG_DATA_DIR)를 따라야
// 테스트가 임시 디렉터리로 격리할 수 있다. 모듈 최상위 상수가 아니라 함수인 이유는
// import 시점의 env로 경로가 고정되는 걸 막기 위해서다.
function mapPath(): string {
  return dataPath("naver-category-map.json");
}

let _cached: NaverCategoryMap | null = null;

export function loadNaverCategoryMap(): NaverCategoryMap {
  if (_cached) return _cached;
  const path = mapPath();
  if (!fs.existsSync(path)) {
    throw new Error(
      `네이버 카테고리 매핑이 없습니다: ${path}\n` +
        `먼저 \`npm run naver:categories\`를 실행해주세요.`
    );
  }
  const raw = fs.readFileSync(path, "utf8");
  _cached = JSON.parse(raw) as NaverCategoryMap;
  return _cached;
}

/** 테스트에서 매핑 파일을 바꿔 끼울 때 쓴다. */
export function clearNaverCategoryMapCache(): void {
  _cached = null;
}

// 구분자를 전부 제거한다. 카테고리 이름에 들어가는 가운뎃점은 네이버 입력창에서
// 중점(U+00B7 ·)·한글 가운뎃점(U+318D ㆍ)·불릿(U+2022 •) 중 무엇으로 넣었는지에 따라
// 코드 문자열과 조용히 어긋난다. 매칭에 실패하면 예외가 아니라 기본 카테고리로
// 폴백하므로 — 즉 글이 엉뚱한 카테고리에 발행되고 아무 경고도 없으므로 — 여기서 흡수한다.
const SEPARATORS = /[·ㆍ・･•‧∙/,\-_~]/g;

function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, "").replace(SEPARATORS, "").trim();
}

// 코드 카테고리 → categoryNo. 자식 이름이 정규화 후 일치하는 항목을 찾고,
// 여러 개 일치하면 부모 이름까지 일치하는 것을 우선.
export function resolveNaverCategoryNo(codeCategory: string): {
  categoryNo: number;
  matched: boolean;
  reason: string;
} {
  const map = loadNaverCategoryMap();

  const idx = codeCategory.indexOf("::");
  const parentName = idx >= 0 ? codeCategory.slice(0, idx) : "";
  const childName = idx >= 0 ? codeCategory.slice(idx + 2) : codeCategory;

  const targetChild = normalize(childName);
  const targetParent = normalize(parentName);

  const candidates = map.categories.filter(
    (c) => normalize(c.name) === targetChild
  );

  if (candidates.length === 1) {
    return {
      categoryNo: candidates[0].categoryNo,
      matched: true,
      reason: `unique-child-name '${candidates[0].name}'`,
    };
  }

  if (candidates.length > 1) {
    // 부모 일치하는 것 선호
    const byParent = candidates.find((c) => {
      if (c.parentCategoryNo === -1) return false;
      const parent = map.categories.find(
        (p) => p.categoryNo === c.parentCategoryNo
      );
      return parent && normalize(parent.name) === targetParent;
    });
    if (byParent) {
      return {
        categoryNo: byParent.categoryNo,
        matched: true,
        reason: `child+parent '${byParent.name}'`,
      };
    }
    // 그래도 못 고르면 첫 번째
    return {
      categoryNo: candidates[0].categoryNo,
      matched: true,
      reason: `multi-child-fallback '${candidates[0].name}'`,
    };
  }

  return {
    categoryNo: map.defaultCategoryNo,
    matched: false,
    reason: `no match for '${codeCategory}', using default`,
  };
}
