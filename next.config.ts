import type { NextConfig } from "next";

const nextConfig: NextConfig = {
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
