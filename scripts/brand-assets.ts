// 로컬 내보내기만 수행한다. 네이버 적용은 관리 화면에서 직접 한다.
import { BLOG_NAME, BLOG_TAGLINE, assertBrandConfigured } from "../src/lib/brand";

export async function main(args: string[] = process.argv.slice(2)): Promise<void> {
  if (args.some((arg) => arg !== "--help" && arg !== "--skip-generate")) {
    throw new Error("지원하지 않는 인자입니다. --help로 사용법을 확인하세요.");
  }
  if (args.includes("--help")) {
    console.log([
      "사용법: npm run brand:assets -- [--skip-generate] [--help]",
      "기본: AI·네트워크 없이 프로필·PC 타이틀·모바일 커버·소개문을 내보냅니다.",
      "--skip-generate: brand/raw/profile.png와 banner.png를 오프라인으로 재사용합니다.",
      "  두 배경이 모두 정상이어야 하며, 누락·손상 시 새로 생성하지 않고 실패합니다.",
      "저장: 데이터 경로의 brand/exports/<고유 ID>/ (네이버에는 적용하지 않음)",
    ].join("\n"));
    return;
  }

  assertBrandConfigured();
  const { exportBrandAssets } = await import("../src/lib/brand-export");
  const result = await exportBrandAssets(
    { name: BLOG_NAME, tagline: BLOG_TAGLINE },
    { reuseBackgrounds: args.includes("--skip-generate") },
  );
  console.log(result.directory);
  for (const file of result.files) console.log(file);
}

// package.json에 type: module이 없으므로 tsx의 CommonJS 직접 실행 여부를 확인한다.
if (typeof require !== "undefined" && require.main === module) {
  main().catch(async (error) => {
    // 렌더러·파일 시스템 오류에는 브랜드 문구가 섞일 수 있어 원문을 출력하지 않는다.
    const exports = await import("../src/lib/brand-export").catch(() => null);
    const safeInputError = error instanceof Error && (
      error.message === "지원하지 않는 인자입니다. --help로 사용법을 확인하세요." ||
      error.message.startsWith("블로그 이름/태그라인이 설정되지 않았습니다.")
    );
    console.error((exports && error instanceof exports.BrandExportError) || safeInputError ? error.message
      : "브랜드 자산 내보내기에 실패했습니다. --help와 브랜드 설정·캐시·저장 경로를 확인하세요.");
    process.exitCode = 1;
  });
}
