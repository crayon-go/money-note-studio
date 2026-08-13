// 블로그 정체성 문구의 단일 출처.
//
// **인사말 3줄은 제거됐다(2026-08-13).** "안녕하세요 / ○○을 기록하는 / ○○입니다."는
// 생활건강 블로그에서 물려받은 관례였고, 벤치마크 20편 중 인사말로 시작한 글은 0편이다
// (docs/benchmark-finance-blog.md §3-4). 글은 첫 문장부터 사건이다.
// 그래서 `GREETING*` 상수도 사라졌다 — 되살리지 않는다. 대표 이미지 삽입 위치는
// 인사말 대신 **첫 문단 뒤**로 옮겼다(naver-worker.splitIntroAfterFirstBlock).
//
// **이 모듈은 순수 상수만 담는다.** DB나 node:* 를 import하면 안 된다 —
// edit/[id]/page.tsx("use client") → content-studio → brand 경로로 import되기 때문에,
// DB를 끌어오는 순간 better-sqlite3가 클라이언트 번들에 들어가 빌드가 깨진다.
// 블로그 ID처럼 DB를 봐야 하는 값은 `blog-id.ts`(서버 전용)에 있다.
//
// ── 왜 값이 env에서 오는가 ──────────────────────────────────────────────
// 저장소를 공개할 예정이라 블로그 이름·태그라인은 코드에 남기지 않는다. 이 두 값은
// 계정을 특정하는 정보이고(검색하면 바로 블로그가 나온다), 기능이 아니라 운영자마다
// 다른 설정값이다.
//
// **`NEXT_PUBLIC_` 접두사를 반드시 지킨다.** 이 모듈은 클라이언트 컴포넌트
// (layout.tsx의 metadata, sidebar, home-client)에서도 import되고, Next.js는
// `NEXT_PUBLIC_`이 없는 env를 클라이언트 번들에 주입하지 않는다. 접두사를 빼면
// 서버에서는 정상이고 브라우저에서만 빈 문자열이 되어 **헤더의 블로그 이름만 조용히
// 사라진다.** 빌드 타임 치환이므로 값을 바꾸면 재시작이 필요하다.
//
// 폴백을 던지지 않고 중립 문구로 두는 이유: env 미설정 상태에서도 대시보드는 떠야 한다
// (설치 직후·CI). 대신 실제 발행 경로는 `assertBrandConfigured()`로 조기에 막는다 —
// 폴백 문구가 그대로 나가면 프롬프트의 필자 정체성이 "블로그"가 되는데, 이건 크래시가
// 아니라 조용히 이상한 글이 나가는 실패다.

/** env 미설정 시 쓰는 중립 폴백. 실제 발행에는 쓰이면 안 된다(assertBrandConfigured 참고). */
const FALLBACK_BLOG_NAME = "블로그";
const FALLBACK_TAGLINE = "기록을 남기는";

export const BLOG_NAME = process.env.NEXT_PUBLIC_BLOG_NAME?.trim() || FALLBACK_BLOG_NAME;

/**
 * 블로그 이름 앞에 붙는 한 줄 소개("○○을 기록하는").
 *
 * 인사말이 사라진 뒤로 **본문에는 쓰이지 않는다.** 대시보드 메타데이터에서만 쓴다
 * (layout.tsx의 description). 상수를 남겨 두는 이유는 브랜드 문구가 코드에 박히지
 * 않도록 env 경로를 유지하는 것이고, `isBrandConfigured()`가 두 값을 함께 본다.
 */
export const BLOG_TAGLINE = process.env.NEXT_PUBLIC_BLOG_TAGLINE?.trim() || FALLBACK_TAGLINE;

/** 댓글·품질검사에서 필자를 식별하는 데 쓰는 이름. */
export const PERSONA = BLOG_NAME;

/** 브랜드 문구가 env에서 실제로 주입됐는지. false면 폴백 문구를 쓰고 있다. */
export function isBrandConfigured(): boolean {
  return BLOG_NAME !== FALLBACK_BLOG_NAME && BLOG_TAGLINE !== FALLBACK_TAGLINE;
}

/**
 * 글을 생성·발행하기 직전에 호출한다. 폴백 문구가 실제 글에 실려 나가는 것을 막는다.
 *
 * 대시보드 렌더링 경로에서는 부르지 않는다 — 설정이 비어 있어도 화면은 떠야 하고,
 * 그 상태를 알리는 건 UI의 몫이다.
 */
export function assertBrandConfigured(): void {
  if (isBrandConfigured()) return;
  throw new Error(
    "블로그 이름/태그라인이 설정되지 않았습니다. .env.local에 " +
      "NEXT_PUBLIC_BLOG_NAME과 NEXT_PUBLIC_BLOG_TAGLINE을 채우고 서버를 재시작해주세요."
  );
}

/** 대시보드 헤더 등에 표시하는 블로그 주소. 표시 전용이므로 ID를 인자로 받는다. */
export function blogUrl(id: string): string {
  return id ? `blog.naver.com/${id}` : "blog.naver.com/(ID 미설정)";
}
