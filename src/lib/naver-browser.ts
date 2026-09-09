// 네이버를 여는 브라우저를 만드는 유일한 자리.
//
// **왜 한 곳으로 모았나(2026-09-09 보호조치).** 아홉 곳이 각자 `chromium.launch({ headless:
// !headed })`를 불렀고, 그 기본값이 Playwright의 **headless shell** 바이너리를 띄웠다. 로컬
// HTTP 서버로 실제 요청 헤더를 받아 보니 그 바이너리는 매 요청에 자기가 헤드리스라고 적어
// 보내고 있었다:
//
//   sec-ch-ua: "Chromium";v="148", "HeadlessChrome";v="148", "Not/A)Brand";v="99"
//
// `browser-ua.ts`가 UA 문자열의 HeadlessChrome 토큰을 지우고 있었지만 클라이언트 힌트 헤더는
// 그대로 나갔다 — 가림이 헤더 층에서 무효였다. 같은 바이너리에서 함께 실측한 값(괄호는 실제
// Chrome): `navigator.plugins.length` 0(5), `window.chrome` undefined(object),
// `navigator.pdfViewerEnabled` false(true), WebGL이 SwiftShader 소프트웨어(Apple M2 Pro Metal).
// 넷이 동시에 어긋난다. 사람이 창을 보며 하는 수동 로그인은 `headless: false`라 넷 다 정상값
// 이었고, 그것이 "자동 로그인은 걸리고 직접 로그인은 된다"의 실체였다.
//
// 지금은 **설치된 실제 Chrome**을 채널로 띄운다. 실측으로 headless로도 지문이 헤드풀과 같다
// (plugins 5·window.chrome object·pdfViewer true·Metal GPU·sec-ch-ua `"Google Chrome";v="152"`).
// 창은 뜨지 않으므로 무인 자동화는 그대로다 — 고친 것은 실행 방식이 아니라 바이너리다.
//
// **세션을 파일 하나에서 프로필 디렉터리로 옮겼다.** `storageState`는 쿠키만 옮겨 담으므로
// 매 실행이 "쿠키만 들고 방금 처음 켜진 브라우저"였다(캐시·로컬 저장소·기기 식별자가 매번
// 비어 있다). 프로필 디렉터리를 쓰면 그 셋이 한 기기로 남는다.
//
// 사용자 본인의 Chrome 프로필은 **쓰지 않는다.** ①같은 프로필을 두 인스턴스가 동시에 열 수
// 없어서 사용자가 브라우저를 켜 두면 자동화가 실행조차 못 한다 ②사용자의 네이버 로그인 쿠키가
// 자동화와 섞여, 자동화가 세션을 저장·삭제할 때 사람이 쓰던 로그인이 함께 움직인다.

import { chromium, type BrowserContext } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { desktopUserAgent, FALLBACK_CHROME_MAJOR } from "./browser-ua";

// 세션 스냅샷. 프로필 디렉터리가 실제 쿠키 저장소가 된 뒤로 이 파일이 하는 일은 셋이다:
// ①"세션이 있나"의 표시(상태 바가 수정 시각을 본다) ②프로필이 비었을 때 기기 쿠키를 옮겨
// 심는 씨앗(구버전에서 올라오는 경로) ③사람이 눈으로 확인할 수 있는 백업.
//
// 경로 상수가 여기 있는 이유: `naver-session.ts`에 두면 그쪽이 이 모듈을 import하고 이 모듈이
// 다시 그쪽을 import하는 순환이 된다. 기존 호출부를 위해 `naver-session.ts`가 재수출한다.
export const NAVER_SESSION_PATH = path.join(process.cwd(), ".playwright-session", "naver.json");

// 자동화 전용 Chrome 프로필. `dataPath()`와 같은 이유로 **함수**다 — 모듈 최상위 상수로
// 굳히면 import 시점의 env로 경로가 고정돼 테스트 격리가 조용히 무력화된다.
export function naverProfileDir(): string {
  return (
    process.env.NAVER_BROWSER_PROFILE?.trim() ||
    path.join(process.cwd(), ".playwright-session", "chrome-profile")
  );
}

// 기본값은 설치된 실제 Chrome. 다른 브라우저를 쓰려면 **명시해야** 한다(아래 launch 실패 주석).
export function naverBrowserChannel(): string {
  return process.env.NAVER_BROWSER_CHANNEL?.trim() || "chrome";
}

const LAUNCH_ARGS = ["--disable-blink-features=AutomationControlled"];

export interface NaverBrowserShape {
  /** 창을 띄울지. 기본은 헤드리스(창 없음) — 지문은 헤드풀과 같다. */
  headed?: boolean;
  viewport: { width: number; height: number };
  /** 모바일 네이버 화면을 쓰는 경로만 켠다. */
  isMobile?: boolean;
  /**
   * 모바일 UA를 쓰는 경로만 넘긴다. 비우면 실제 Chrome 버전에서 데스크톱 UA를 만든다.
   * 모바일 경로의 UA는 셀렉터가 그 화면에 맞춰 검증돼 있어 바꾸지 않는다.
   */
  userAgent?: string;
}

export interface NaverBrowserHandle {
  context: BrowserContext;
  close(): Promise<void>;
}

// 실제 Chrome의 메이저 버전. UA 문자열을 만드는 데만 쓴다.
//
// 왜 브라우저를 한 번 띄워서 읽나: UA는 컨텍스트를 만들 때 정해야 하는데, 프로필 컨텍스트는
// `context.browser()`가 null이라 만든 뒤에는 버전을 물어볼 곳이 없다. 프로세스당 1회만 돌고
// 결과를 캐시한다(네트워크 요청은 하지 않는다).
let versionProbe: Promise<number> | null = null;

export function chromeMajorVersion(): Promise<number> {
  if (!versionProbe) versionProbe = probeChromeMajor();
  return versionProbe;
}

async function probeChromeMajor(): Promise<number> {
  try {
    const browser = await chromium.launch({
      channel: naverBrowserChannel(),
      headless: true,
      args: LAUNCH_ARGS,
    });
    const major = Number(browser.version().split(".")[0]);
    await browser.close().catch(() => {});
    if (Number.isFinite(major) && major > 0) return major;
  } catch {
    // 여기서 실패하면 아래 실제 launch도 같은 이유로 실패하고 그쪽이 안내 문구를 낸다.
    // UA만 폴백 상수로 채운다(버전이 틀린 UA보다 launch 실패 메시지가 먼저 사용자에게 간다).
  }
  return FALLBACK_CHROME_MAJOR;
}

/**
 * 네이버용 브라우저 컨텍스트를 연다. 호출부는 `context`만 쓰고 끝나면 `close()`를 부른다.
 *
 * 프로필이 비어 있고 세션 스냅샷이 있으면 쿠키를 옮겨 심는다 — 구버전(storageState만 쓰던
 * 시절)에서 올라오는 경로이고, 여기서 기기 쿠키를 잃으면 네이버 입장에서 처음 보는 기기가 된다.
 */
export async function openNaverBrowser(shape: NaverBrowserShape): Promise<NaverBrowserHandle> {
  const channel = naverBrowserChannel();
  const profileDir = naverProfileDir();
  fs.mkdirSync(profileDir, { recursive: true });
  const userAgent = shape.userAgent ?? desktopUserAgent(await chromeMajorVersion());

  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      channel,
      headless: !shape.headed,
      args: LAUNCH_ARGS,
      viewport: shape.viewport,
      isMobile: shape.isMobile,
      locale: "ko-KR",
      timezoneId: "Asia/Seoul",
      userAgent,
    });
  } catch (err) {
    throw new Error(launchFailureMessage(err, channel, profileDir));
  }

  await seedCookiesFromSnapshot(context);
  return {
    context,
    close: async () => {
      await context.close().catch(() => {});
    },
  };
}

/**
 * 현재 프로필의 세션을 스냅샷 파일로 남긴다. 로그인에 성공한 자리에서만 부른다.
 *
 * 프로필이 실제 저장소이므로 이 파일이 없어도 로그인은 유지된다. 그래도 쓰는 이유는 위
 * `NAVER_SESSION_PATH` 주석의 셋이다.
 */
export async function saveNaverSessionSnapshot(context: BrowserContext): Promise<void> {
  fs.mkdirSync(path.dirname(NAVER_SESSION_PATH), { recursive: true });
  await context.storageState({ path: NAVER_SESSION_PATH });
}

// 프로필에 네이버 쿠키가 하나도 없을 때만 스냅샷에서 옮겨 심는다.
//
// 조용히 넘어가도 되는 이유: 스냅샷이 없거나 깨졌다면 남은 경로는 재로그인이고, 그 경로에는
// 자체 가드(홀드·잠금·대기)가 있다. 여기서 던지면 프로필 손상 하나로 복구 수단이 사라진다.
async function seedCookiesFromSnapshot(context: BrowserContext): Promise<void> {
  const existing = await context.cookies().catch(() => []);
  if (existing.some((cookie) => cookie.domain.includes("naver.com"))) return;
  if (!fs.existsSync(NAVER_SESSION_PATH)) return;
  try {
    const snapshot = JSON.parse(fs.readFileSync(NAVER_SESSION_PATH, "utf8")) as {
      cookies?: Parameters<BrowserContext["addCookies"]>[0];
    };
    if (snapshot.cookies?.length) await context.addCookies(snapshot.cookies);
  } catch {
    // 스냅샷 손상 — 재로그인 경로로 간다.
  }
}

// launch 실패를 사람이 조치할 수 있는 문구로 바꾼다.
//
// **번들 Chromium으로 조용히 내려가지 않는다.** 그렇게 하면 이 파일이 고친 신호(HeadlessChrome
// 힌트·소프트웨어 GPU·plugins 0)가 그대로 되살아나고 로그는 조용하다 — 정확히 이 사고의
// 형태다. 다른 브라우저를 쓰려면 `NAVER_BROWSER_CHANNEL`로 명시해야 한다.
function launchFailureMessage(err: unknown, channel: string, profileDir: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/ProcessSingleton|SingletonLock|profile (?:is|appears to be) in use|being used by another/i.test(raw)) {
    return (
      `브라우저 프로필(${profileDir})을 다른 프로세스가 쓰고 있어 네이버 브라우저를 열지 못했습니다. ` +
      "다른 네이버 작업이나 CLI가 끝난 뒤 다시 시도하세요."
    );
  }
  if (/not found|Failed to launch|executable doesn't exist|Chromium distribution/i.test(raw)) {
    return (
      `네이버용 브라우저(channel: ${channel})를 찾지 못했습니다. Chrome을 설치하거나 ` +
      `NAVER_BROWSER_CHANNEL로 쓸 브라우저를 지정하세요. 번들 Chromium으로 자동 대체하지 않습니다 ` +
      "— 그 바이너리는 요청마다 HeadlessChrome을 보내고, 그것이 계정 보호조치의 재료였습니다. " +
      `원본 오류: ${raw}`
    );
  }
  return `네이버용 브라우저를 열지 못했습니다(channel: ${channel}): ${raw}`;
}
