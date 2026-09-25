// 로그인된 네이버 계정이 이 블로그의 계정인지 확인한다(2026-09-25).
//
// 세션 확인은 "로그인돼 있는가"만 봤다. 수동 로그인에서 다른 계정(복제 원본 블로그의 계정)으로
// 들어가도 통과했고, 발행기는 PostWriteForm에서 "삭제되었거나 존재하지 않는 게시물입니다" 알림 뒤
// **로그인한 계정의 블로그 홈**으로 튕겨 제목 칸 대기 8초 시간 초과로만 보였다. 이웃 자동화는
// 같은 세션으로 **다른 계정의 이름으로** 하트·댓글·신청을 보냈을 것이다.
//
// `MyBlog.naver`는 로그인한 계정의 블로그로 리다이렉트하므로 그 주소가 곧 계정 식별이다.
// 순수 모듈로 둔다 — DB·Playwright를 끌어오지 않아 테스트가 URL만으로 검사한다.

const RESERVED_SEGMENTS = /\.naver$|^(prologue|connect|api|nidlogin)$/i;

// 로그인한 블로그 ID. 주소 모양을 모르면 null — 호출부는 판정 불가로 다룬다.
export function loggedInBlogIdFromUrl(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/^(m\.)?blog\.naver\.com$/i.test(url.hostname)) return null;
  const fromQuery = url.searchParams.get("blogId")?.trim();
  if (fromQuery) return fromQuery.toLowerCase();
  const first = url.pathname.split("/").filter(Boolean)[0];
  if (!first || RESERVED_SEGMENTS.test(first) || !/^[a-z0-9_-]+$/i.test(first)) return null;
  return first.toLowerCase();
}

export type NaverAccountMatch =
  | { status: "match" }
  | { status: "mismatch" }
  // 설정된 블로그 ID가 없거나 주소에서 계정을 읽지 못한 경우. 이 검사 이전의 동작(로그인 여부만
  // 확인)으로 두는 이유: 네이버가 리다이렉트 주소 모양을 바꾸면 **모든** 자동화가 멈추는데,
  // 계정이 맞는 대부분의 경우까지 막을 근거가 없다. 발행기는 글쓰기로 이동한 뒤의 주소로 한 번 더 잡는다.
  | { status: "unknown" };

export function matchNaverAccount(rawUrl: string, expectedBlogId: string): NaverAccountMatch {
  const expected = expectedBlogId.trim().toLowerCase();
  const actual = loggedInBlogIdFromUrl(rawUrl);
  if (!expected || !actual) return { status: "unknown" };
  return actual === expected ? { status: "match" } : { status: "mismatch" };
}

// 계정 값은 안내·로그에 싣지 않는다(공개 저장소 규칙·로그 마스킹).
export const NAVER_ACCOUNT_MISMATCH_MESSAGE = "이 블로그와 다른 네이버 계정으로 로그인돼 있습니다.";

// 로그인 쿠키만 지우고 다시 들어갔는데도 다른 계정이면 기계가 할 수 있는 일이 끝난 것이다.
export const NAVER_ACCOUNT_SWITCH_FAILED_MESSAGE =
  "이 프로필의 로그인 쿠키를 지웠는데도 다른 네이버 계정으로 로그인돼 있습니다 — " +
  "`npm run naver:login` 창에서 그 계정을 로그아웃하고 이 블로그의 계정으로 다시 로그인하세요.";

// 입력해서 로그인했는데 다른 계정이면 저장된 아이디가 이 블로그의 계정이 아니다.
export const NAVER_CREDENTIAL_ACCOUNT_MISMATCH_MESSAGE =
  "저장된 자격증명으로 로그인한 계정이 이 블로그의 계정이 아닙니다 — 대시보드에서 이 블로그 계정의 아이디/비밀번호를 다시 저장하세요.";

// 다른 계정 세션을 끊을 때 지우는 쿠키. 인증 쿠키 둘만 지운다 — 기기 쿠키(NNB 등)까지 지우면
// 네이버에는 처음 보는 기기의 로그인이 되고, 그 반복이 보호조치의 재료였다.
export const NAVER_AUTH_COOKIE_RE = /^NID_(AUT|SES)$/;

