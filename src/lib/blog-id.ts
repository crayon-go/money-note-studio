// 발행 대상 네이버 블로그 ID의 단일 출처 (서버 전용 — DB를 읽는다).
//
// 복제 전 프로젝트는 이 값을 14곳에서 각자 읽었다. 대부분은
// `process.env.NAVER_BLOG_ID ?? "<특정 계정 ID>"` 형태였지만 일부는 상수로 선언하거나
// (search-exposure.ts) URL 문자열에 직접 박아놨다(creator-advisor.ts 4곳). 그 상태로
// 블로그를 바꾸면 발행은 새 블로그로 가는데 **유입 지표만 조용히 남의 블로그를 조회한다.**
// 값이 틀렸다는 신호가 어디에도 안 뜨는 종류의 실패라 한 곳으로 모았다.
//
// 우선순위: env(NAVER_BLOG_ID) → DB 설정(settings.naver_blog_id) → 빈 문자열.
// env를 먼저 보는 이유는 스크립트를 `--env-file=.env.local`로 돌릴 때 DB 없이도
// 동작해야 하기 때문이다.
//
// 모듈 최상위에서 호출하지 말 것 — `const BLOG_ID = blogId()`처럼 쓰면 import 시점에
// DB가 열리고, 사용자가 설정 화면에서 ID를 바꿔도 서버 재시작까지 반영되지 않는다.
// 반드시 사용하는 함수 안에서 호출한다.

import { getSetting } from "./settings-store";

export const BLOG_ID_SETTING_KEY = "naver_blog_id";

/**
 * 발행 대상 블로그 ID. 아직 설정되지 않았으면 빈 문자열.
 *
 * 빈 값을 던지지 않고 반환하는 이유: 대시보드는 계정 미설정 상태에서도 떠야 한다.
 * 실제로 네이버에 요청을 보내는 경로는 `requireBlogId()`를 써서 조기에 실패시킨다.
 */
export function blogId(): string {
  const fromEnv = process.env.NAVER_BLOG_ID?.trim();
  if (fromEnv) return fromEnv;
  try {
    return (getSetting(BLOG_ID_SETTING_KEY) ?? "").trim();
  } catch {
    // DB를 열 수 없는 환경(빌드 타임 정적 분석 등)에서는 미설정으로 취급한다.
    return "";
  }
}

/** URL 비교·매칭용. 네이버 블로그 ID는 대소문자를 구분하지 않는다. */
export function blogIdLower(): string {
  return blogId().toLowerCase();
}

/** 네이버에 실제 요청을 보내기 직전에 쓴다. 미설정이면 이유를 알려주고 멈춘다. */
export function requireBlogId(): string {
  const id = blogId();
  if (!id) {
    throw new Error(
      "네이버 블로그 ID가 설정되지 않았습니다. 대시보드 설정 화면에서 입력하거나 " +
        ".env.local의 NAVER_BLOG_ID를 채워주세요."
    );
  }
  return id;
}
