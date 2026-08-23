import type { Metadata, Viewport } from "next";
import { JetBrains_Mono } from "next/font/google";
import localFont from "next/font/local";
import { BLOG_NAME, BLOG_TAGLINE } from "@/lib/brand";
import { AppShell } from "./shell/app-shell";
import "./globals.css";

// 본문·라벨: Pretendard Variable.
//
// **로컬 파일로 두는 건 선택이 아니다** — Pretendard는 Google Fonts에 없다. 그리고
// MASTER.md가 권고한 Fira Sans에는 한글 글리프가 아예 없어서 UI가 전부 한국어인 이
// 프로젝트에는 쓸 수 없다(globals.css 폰트 주석 참고).
//
// `assets/fonts/Pretendard-Bold.otf`·`-SemiBold.otf`가 이미 번들에 있지만 그건 **대표
// 이미지 자막 전용**(sharp가 읽는다)이고 단일 웨이트 OTF라 본문에 못 쓴다. 서로 다른
// 용도의 파일이므로 양쪽을 따로 유지한다.
const pretendard = localFont({
  src: "../../public/fonts/PretendardVariable.woff2",
  variable: "--font-pretendard",
  // 가변 축 범위. **파일의 fvar 테이블에서 실측한 값이다** — wght min=45 max=930.
  // 처음에 920으로 적었는데 축의 실제 상한은 930이었다. 여기를 좁게 잡으면 브라우저가
  // 범위 밖 웨이트를 합성(synthetic bold)해 자획이 뭉갠다. 폰트를 교체하면 fvar을
  // 다시 읽을 것 — 눈으로는 티가 안 난다.
  // (같은 파일에서 확인: 완성형 한글 11,172자 전부 포함, `▲`·`▼`·`·`·`₩`도 있다.)
  weight: "45 930",
  display: "swap",
  // 한글 폰트에 Arial 메트릭 오버라이드를 씌우면 안 된다. Arial에는 한글이 없어서
  // 조정 대상 자체가 어긋나고, 폴백 구간에서 줄높이가 튄다. 대신 한글을 가진 시스템
  // 폰트를 폴백으로 명시한다 — Pretendard는 Apple SD Gothic Neo와 메트릭이 가깝게
  // 설계돼 있어 macOS에서 교체가 눈에 덜 띈다.
  adjustFontFallback: false,
  fallback: ["system-ui", "-apple-system", "Apple SD Gothic Neo", "sans-serif"],
});

// 숫자·로그·시각: JetBrains Mono.
//
// 대시보드 숫자가 표에서 세로로 정렬돼야 읽힌다(발행 시각, 검색량, 이웃 카운트).
// 한글 글리프는 없지만 이 폰트를 쓰는 자리는 숫자·영문·기호뿐이고, 한글이 섞이면
// `--font-sans` 폴백 체인으로 자연히 넘어간다.
const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
  display: "swap",
});

export const metadata: Metadata = {
  title: `${BLOG_NAME} 발행 스튜디오`,
  // 태그라인의 유일한 표시 자리다. 인사말이 사라진 뒤 `BLOG_TAGLINE`이 갈 곳이 없어졌는데,
  // 상수만 남기고 아무도 안 쓰면 다음 사람이 지운다 — env 경로가 그때 함께 사라진다.
  description: `${BLOG_TAGLINE} 네이버 경제·금융 블로그 발행 자동화 스튜디오`,
};

// `width`·`initialScale`은 **적지 않는다** — Next가 `createDefaultViewport()`에서
// `width=device-width, initial-scale=1`을 이미 넣는다. 여기서 다시 쓰면 나중에 값이
// 어긋났을 때 어느 쪽이 이기는지 따져야 한다.
//
// 대신 색 관련 둘은 명시해야 한다. 이 대시보드는 라이트 전용인데(globals.css가 `:root`를
// 라이트로 고정) 그걸 브라우저에 알리지 않으면 OS가 다크인 사용자에게서 (1)모바일
// 주소창·상태바가 검게 남아 화면 위쪽만 어둡게 뜨고 (2)스크롤바·기본 폼 컨트롤이 다크
// 위젯으로 그려져 흰 카드 위에 검은 셀렉트가 얹힌다.
// `userScalable: false`나 `maximumScale: 1`은 **넣지 않는다** — 확대를 막는 건 WCAG
// 1.4.4 위반이다(AGENTS.md: 375px까지 반응형 + 확대 금지 금지).
export const viewport: Viewport = {
  colorScheme: "light",
  themeColor: "#e7ecf3", // --color-canvas
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="ko"
      className={`${pretendard.variable} ${jetbrainsMono.variable} h-full antialiased`}
    >
      <body className="min-h-full">
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
