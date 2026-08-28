import { NextResponse } from "next/server";
import { suggestNeighborKeywords } from "@/lib/neighbor-keyword-pool";

// 새로고침마다 키워드를 랜덤 샘플링하므로 절대 캐시되면 안 된다.
export const dynamic = "force-dynamic";

// 이웃 자동화 화면의 검색 키워드 공급 창구. 실제 풀 구성은 `neighbor-keyword-pool.ts`에 있다
// — 검색 하트·검색 댓글 자동실행도 같은 풀에서 키워드를 뽑아야 하는데, 티커는 HTTP를
// 지나지 않고 함수를 직접 부른다.
export async function GET(request: Request) {
  // 클라이언트가 현재 표시 중인 키워드를 exclude로 보내면 풀에서 빼고 샘플링한다.
  // 새로고침할 때마다 직전 결과와 겹치지 않는 키워드가 나오도록 보장하는 장치.
  const excludeParam = new URL(request.url).searchParams.get("exclude") ?? "";
  const exclude = new Set(
    excludeParam
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  );

  const keywords = await suggestNeighborKeywords(exclude, 12);
  return NextResponse.json({ keywords });
}
