"use client";

import { useEffect } from "react";
import "./globals.css";

// 전역 오류 화면. **루트 레이아웃이 실패한 경우에도 뜨므로 `<html>`/`<body>`를 직접 만든다.**
//
// 그래서 이 화면에는 `layout.tsx`의 폰트 변수(`--font-pretendard`)가 주입되지 않는다 —
// `globals.css`의 `--font-sans` 폴백 체인(system-ui → Apple SD Gothic Neo)으로 렌더된다.
// 여기서 `next/font`를 다시 로드하지 않는 이유: 이 화면이 뜨는 상황은 이미 뭔가 깨진
// 상황이라 폰트 요청을 하나 더 거는 게 위험을 늘린다. 한글이 시스템 폰트로 보이는 건 감수한다.
//
// `Button` 프리미티브도 쓰지 않는다 — 앱 코드가 깨졌을 때의 최후 화면이라 의존성을 최소로
// 둔다(import 경로가 문제였다면 같은 오류가 여기서 재발한다).
export default function GlobalError({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <html lang="ko" className="h-full">
      <body className="min-h-full bg-canvas text-ink antialiased">
        <main className="mx-auto flex min-h-screen max-w-xl items-center p-6">
          <div className="w-full rounded-2xl border border-fail/40 bg-surface p-6 shadow-sm" role="alert">
            <p className="text-xs font-bold tracking-widest text-fail-fg">애플리케이션 오류</p>
            <h1 className="mt-2 text-2xl font-black tracking-tight text-ink">
              스튜디오를 불러오지 못했습니다
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-ink-mid">
              다시 시도해도 계속되면 개발 서버를 재시작해주세요.
            </p>
            {error.digest && (
              <p className="tabular mt-2 font-mono text-[11px] text-ink-mid">오류 ID: {error.digest}</p>
            )}
            <button
              type="button"
              onClick={() => unstable_retry()}
              className="mt-6 inline-flex h-10 cursor-pointer items-center rounded-lg bg-accent px-4 text-sm font-semibold text-on-accent transition-colors duration-200 hover:bg-accent-hover"
            >
              다시 시도
            </button>
          </div>
        </main>
      </body>
    </html>
  );
}
