import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 개발 서버는 localhost 외 주소의 개발용 JS 요청을 403으로 막는다. 막히면 화면은 그려지지만
  // 하이드레이션이 안 돼 상태 바가 "상태 확인 중…"에 멈추고 버튼이 전부 먹통이 된다.
  allowedDevOrigins: ["127.0.0.1"],
  // 런타임 폰트 검사는 호스트 설정도 읽으므로 배포할 정적 파일만 명시한다.
  outputFileTracingIncludes: {
    "/*": [
      "./assets/fonts/Pretendard-Bold.otf",
      "./assets/fonts/Pretendard-SemiBold.otf",
      "./assets/fonts/thumbnail-fonts.conf",
    ],
  },
  // 운영 파일은 배포물이 아니라 실행 호스트에서 관리한다. 의존성 추적은 그대로 둔다.
  outputFileTracingExcludes: {
    "/*": ["./.env*", "./data/**/*", "./backups/**/*", "./.playwright-session/**/*"],
  },
};

export default nextConfig;
