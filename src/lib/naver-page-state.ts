// 네이버 화면이 "사람을 붙잡는 화면"인지 판정한다 — 로그인·발행·이웃 모든 경로가 같은 눈으로 본다.
//
// 왜 따로 뽑았나(2026-09-05):
//   자동 재로그인이 보호조치 화면을 **아이디/비밀번호 불일치로 오분류**했다. 실제로는 계정에
//   보호조치가 걸려 로그인 폼 대신 안내 화면이 떴는데, `classifyPostLogin()`이 그 문구
//   ("비밀번호를 변경해 주세요")를 로그인 실패 문구로 읽었다. 그 결과 사용자에게 안내된 조치가
//   "자격증명을 다시 저장하세요"였고, 자격증명을 다시 저장하면 잠금이 풀려 **이미 보호조치가
//   걸린 계정에 자동 로그인을 또 밀어넣는** 고리가 됐다.
//
//   그래서 판정은 한 곳에서만 한다. 로그인 화면·내 블로그 검증·이웃 러너가 각자 정규식을 갖고
//   있으면 한 곳만 고치고 나머지를 놓친다(그게 위 사고의 형태다).
//
// ⚠️ 이 판정에는 **폴백이 없다.** 못 알아보면 자동화가 보호조치 화면을 정상으로 보고 계속
//    두드리므로, 애매하면 사람을 부르는 쪽(protection)으로 떨어뜨린다. 반대 방향의 오판
//    (정상 화면을 보호조치로 보는 것)은 자동화가 멈추고 로그가 남는 것으로 끝난다.

/** 네이버 화면 상태. `ok`가 아니면 자동화는 진행하지 않는다. */
export type NaverPageState =
  | "ok"
  /** 계정에 제재·보호조치가 걸렸다. 사람이 네이버에서 직접 풀어야 한다. */
  | "protection"
  /** 자동입력 방지(캡차). 봇은 못 푼다. */
  | "captcha"
  /** 2단계 인증·신규기기 등록. 사람의 기기 인증이 필요하다. */
  | "two-factor"
  /** 아이디·비밀번호가 틀렸다는 안내. */
  | "login-error"
  /** 로그인 화면으로 돌아왔다(세션 만료). */
  | "login-required";

export const NAVER_PAGE_STATE_LABELS: Record<NaverPageState, string> = {
  ok: "정상",
  protection: "계정 보호조치",
  captcha: "자동입력 방지 화면",
  "two-factor": "추가 인증·기기 등록",
  "login-error": "아이디·비밀번호 불일치 안내",
  "login-required": "로그인 필요",
};

// 보호조치·이용제한 화면의 문구. 실측 문구와 네이버 고객센터 안내 문구를 함께 넣는다.
//
// "비밀번호를 변경해 주세요"를 여기 두는 이유: 정기 변경 권유 화면도 로그인 흐름을 가로막고
// 사람이 눌러야 지나간다 — 자동화 입장에서 보호조치와 구분할 필요가 없다. 오히려 이 문구를
// 로그인 실패로 읽은 것이 위 사고의 직접 원인이었다.
//
// 2026-09-09에 목록을 넓혔다. 그날 보호조치가 걸렸는데 `protection-hold.json`이 세워지지
// 않았다 — 우리 코드는 그 화면을 **한 번도 본 적이 없고** 사용자가 자기 브라우저에서
// 발견했다. 어느 문구를 못 알아봤는지는 화면을 못 봤으므로 특정할 수 없다. 그래서 실측
// 문구만 두는 대신 네이버가 계정을 붙잡을 때 쓰는 어휘 계열(도용·차단·자동화·매크로·
// 운영정책·재설정·반복 시도)까지 함께 넣었다. 여기서 넓게 잡는 대가는 자동화가 멈추고
// 로그가 남는 것뿐이고, 못 알아보는 대가는 걸린 계정에 로그인을 더 밀어넣는 것이다.
const PROTECTION_PHRASES: readonly RegExp[] = [
  /보호조치/,
  /(아이디|계정)\s*보호/,
  /회원님의?\s*(아이디|계정)[를을]?\s*보호하기\s*위해/,
  /(아이디|계정|비밀번호)[이가]?\s*(도용|유출|탈취)/,
  /도용[이]?\s*(우려|의심|가능성|된)/,
  /비정상적(인|으로)\s*(로그인|접근|이용|활동|사용)/,
  /비밀번호[를을]?\s*변경(해|하신|하여)?\s*(주세요|주시기|후)/,
  /비밀번호[를을]?\s*(재설정|변경)해야/,
  /(로그인|접속|접근|이용|사용)[이]?\s*(일시적으로\s*)?(제한|차단|중지|정지)/,
  /이용[이]?\s*(일시적으로\s*)?제한/,
  /일시적으로\s*(이용|사용)할\s*수\s*없/,
  /제한된\s*계정|사용이\s*정지/,
  /계정[이]?\s*(잠겼|잠금|일시\s*정지)/,
  /어뷰징|스팸\s*(활동|행위)/,
  /자동화된?\s*(프로그램|접근|도구|이용|수단)/,
  /기계적(인)?\s*(방법|수단)/,
  /매크로|로봇이\s*아닙/,
  /(운영정책|이용약관)[을에]?\s*(위반|따라)/,
  /많은\s*로그인\s*시도|로그인\s*시도가\s*(너무\s*)?(많|반복)/,
  /본인\s*확인(이\s*필요|\s*절차)/,
];

// 보호조치·잠금 화면의 URL. 문구를 못 읽는 경우(iframe·스크립트 지연)도 잡는다.
//   nid.naver.com/user2/help/...     — 아이디 보호/잠금 해제 안내(실측: idSafetyRelease)
//   nid.naver.com/user2/v2/...Change — 비밀번호 변경 강제
//   nid.naver.com/user2/eV...        — 본인 확인(휴대전화·아이핀) 절차
//   nid.naver.com/login/privacy...   — 보호 안내 인터스티셜
//   nid.naver.com/nidlock...         — 계정 잠금
// `mobile/` 접두는 같은 화면의 모바일 경로다 — 데스크톱 경로만 적어 두면 UA에 따라 못 잡는다.
const PROTECTION_URL_RE =
  /nid\.naver\.com\/(mobile\/)?(user2\/(help|eV|v2\/([a-z]*change|protect|security))|login\/(privacy|noti)|nidlock)/i;

// 자동입력 방지(캡차). 요소가 없어도 문구로 잡는다.
const CAPTCHA_PHRASES = /자동입력\s*방지|보안\s*문자|캡차|captcha/i;

// 2단계 인증·신규기기 등록.
const TWO_FACTOR_PHRASES = /2단계\s*인증|일회용\s*인증번호|새로운\s*기기|기기\s*등록|등록되지\s*않은\s*기기|인증번호[를을]?\s*입력/;
const TWO_FACTOR_URL_RE = /nid\.naver\.com\/(login\/ext|user2\/v2\/otp|nidlogin\.login\?mode=number)/i;

// 로그인 실패 안내. **보호조치 문구를 먼저 본 뒤에만** 의미가 있다(위 주석 참고).
const LOGIN_ERROR_PHRASES = /아이디\s*또는\s*비밀번호|로그인에\s*실패|일치하지\s*않습니다/;

export interface NaverPageProbe {
  url: string;
  title?: string;
  bodyText: string;
  /** 캡차 이미지·입력칸이 DOM에 있는지(브라우저에서만 알 수 있다). */
  hasCaptchaElement?: boolean;
}

/**
 * 화면 상태 판정. 순서가 계약이다 — 보호조치 → 캡차 → 추가 인증 → 로그인 실패 → 로그인 필요.
 *
 * 보호조치를 맨 앞에 두는 이유는 이 화면이 다른 문구를 **함께** 갖고 있기 때문이다. 보호조치
 * 안내에는 "본인 확인", "비밀번호를 변경"이 같이 적혀 있어 뒤 절이 먼저 잡히면 원인이 바뀐다.
 */
export function classifyNaverPage(probe: NaverPageProbe): NaverPageState {
  const text = `${probe.title ?? ""}\n${probe.bodyText}`;
  if (PROTECTION_URL_RE.test(probe.url)) return "protection";
  if (PROTECTION_PHRASES.some((re) => re.test(text))) return "protection";
  if (probe.hasCaptchaElement || CAPTCHA_PHRASES.test(text)) return "captcha";
  if (TWO_FACTOR_URL_RE.test(probe.url) || TWO_FACTOR_PHRASES.test(text)) return "two-factor";
  if (LOGIN_ERROR_PHRASES.test(text)) return "login-error";
  if (/nid\.naver\.com\/nidlogin/.test(probe.url)) return "login-required";
  return "ok";
}

/** 사람이 다음에 무엇을 해야 하는지. 로그·화면이 같은 문구를 쓴다. */
export function naverPageStateAdvice(state: NaverPageState): string {
  switch (state) {
    case "protection":
      return "네이버가 계정에 보호조치를 걸었습니다. 브라우저에서 직접 로그인해 본인 확인·비밀번호 변경을 마친 뒤, 자동화를 다시 켜세요. 자동 로그인은 잠갔습니다.";
    case "captcha":
      return "자동입력 방지 화면입니다. `npm run naver:login`으로 한 번 직접 풀어주세요.";
    case "two-factor":
      return "추가 인증·기기 등록 화면입니다. `npm run naver:login`으로 이 기기를 등록해주세요.";
    case "login-error":
      return "아이디·비밀번호를 확인해 다시 저장하세요.";
    case "login-required":
      return "세션이 만료됐습니다. 자동 재로그인 또는 `npm run naver:login`이 필요합니다.";
    case "ok":
      return "";
  }
}

/**
 * 브라우저 페이지에서 판정에 필요한 값만 읽어 온다. Playwright 타입을 인자로 받되
 * import는 하지 않는다 — 이 모듈이 순수하게 남아야 테스트가 브라우저 없이 돈다.
 */
export async function probeNaverPage(page: {
  url(): string;
  title(): Promise<string>;
  evaluate(expression: string): Promise<unknown>;
}): Promise<NaverPageProbe> {
  const url = page.url();
  const title = await page.title().catch(() => "");
  const info = (await page
    .evaluate(`(function () {
      var body = (document.body && document.body.innerText) ? document.body.innerText : "";
      return {
        bodyText: body.slice(0, 4000),
        hasCaptchaElement: Boolean(document.querySelector("#captcha, .captcha, #chptcha_img, img[src*='captcha']")),
      };
    })()`)
    .catch(() => ({ bodyText: "", hasCaptchaElement: false }))) as {
    bodyText: string;
    hasCaptchaElement: boolean;
  };
  return { url, title, bodyText: info.bodyText, hasCaptchaElement: info.hasCaptchaElement };
}
