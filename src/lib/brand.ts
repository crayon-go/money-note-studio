// 블로그 정체성 문구의 단일 출처.
//
// 이 파일이 존재하는 이유: 인사말 3줄이 프롬프트·품질검사·발행기 4곳에 복붙돼 있었고,
// 실제로 한 곳(anthropic.ts)의 2행 앞에 공백이 하나 더 붙어 있었다. 비교가 trim()
// 기반이라 우연히 작동했을 뿐이다. 인사말은 naver-worker의 splitIntroAfterGreeting()이
// 대표 이미지 삽입 위치를 정하는 기준이므로 기능적으로 하중을 받는다.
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
// 폴백 문구가 그대로 발행되면 모든 글의 인사말이 "블로그입니다."가 되는데, 이건
// 크래시가 아니라 조용히 이상한 글이 나가는 실패다.

/** env 미설정 시 쓰는 중립 폴백. 실제 발행에는 쓰이면 안 된다(assertBrandConfigured 참고). */
const FALLBACK_BLOG_NAME = "블로그";
const FALLBACK_TAGLINE = "기록을 남기는";

export const BLOG_NAME = process.env.NEXT_PUBLIC_BLOG_NAME?.trim() || FALLBACK_BLOG_NAME;

/** 인사말 2행. 블로그 이름 앞에 붙는 한 줄 소개("○○을 기록하는"). */
export const BLOG_TAGLINE = process.env.NEXT_PUBLIC_BLOG_TAGLINE?.trim() || FALLBACK_TAGLINE;

/** 인사말 마지막 줄과 댓글·품질검사에서 필자를 식별하는 데 쓰는 이름. */
export const PERSONA = BLOG_NAME;

export const GREETING_FIRST_LINE = "안녕하세요.";
export const GREETING_MIDDLE_LINE = BLOG_TAGLINE;
export const GREETING_LAST_LINE = `${PERSONA}입니다.`;

/** 모든 글 도입부에 고정으로 들어가는 3줄 인사말. */
export const GREETING = `${GREETING_FIRST_LINE}\n${GREETING_MIDDLE_LINE}\n${GREETING_LAST_LINE}`;

export const GREETING_LINES = [
  GREETING_FIRST_LINE,
  GREETING_MIDDLE_LINE,
  GREETING_LAST_LINE,
] as const;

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
