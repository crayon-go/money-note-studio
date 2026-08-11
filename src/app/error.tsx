"use client";

import Link from "next/link";
import { useEffect } from "react";
import { Button, buttonClass } from "@/components/ui/button";

export default function ErrorPage({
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
    <main className="mx-auto flex min-h-screen max-w-xl items-center p-6">
      {/* `role="alert"`은 유지한다 — 화면이 바뀐 이유를 스크린리더가 즉시 알려야 한다. */}
      <div className="w-full rounded-2xl border border-fail/40 bg-surface p-6 shadow-sm" role="alert">
        {/* 텍스트는 `fail-fg`(#991B1B)다. 원색 `fail`(#DC2626)은 흰 카드에서 4.83:1로
            통과하지만 여기는 11px 굵은 글씨에 자간을 넓힌 라벨이라 실선 폭이 얇다.
            테두리도 `fail/40`이라 화면 전체가 붉은 톤이고, 그 안에서 원색은 테두리와
            같은 계열로 뭉갠다. 900단으로 내려 글자만 도드라지게 한다. */}
        <p className="text-xs font-bold tracking-widest text-fail-fg">화면 오류</p>
        <h1 className="mt-2 text-2xl font-black tracking-tight text-ink">화면을 표시하지 못했습니다</h1>
        <p className="mt-3 text-sm leading-relaxed text-ink-mid">
          일시적인 오류일 수 있습니다. 다시 시도하거나 홈으로 이동해주세요.
        </p>
        {error.digest && (
          <p className="tabular mt-2 font-mono text-[11px] text-ink-mid">오류 ID: {error.digest}</p>
        )}
        <div className="mt-6 flex gap-2">
          <Button type="button" size="md" onClick={() => unstable_retry()}>
            다시 시도
          </Button>
          <Link href="/" className={buttonClass("outline", "md")}>
            홈으로
          </Link>
        </div>
      </div>
    </main>
  );
}
