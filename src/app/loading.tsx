export default function Loading() {
  return (
    <main
      className="mx-auto flex min-h-screen w-full max-w-7xl items-center justify-center p-6"
      role="status"
      aria-live="polite"
    >
      <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 shadow-sm">
        {/* 스켈레톤. `line`/`line-soft` 두 단계로 제목 자리와 본문 자리를 구분한다 —
            한 색으로 두면 무엇이 제목 자리인지 안 읽힌다.

            **표면 토큰(`raised`/`overlay`)을 쓰지 않는 게 의도다.** 라이트에서는
            `surface`와 `overlay`가 둘 다 흰색이고 `raised`도 surface 대비 1.10:1이라,
            흰 카드 위에 얹으면 스켈레톤이 사실상 안 보인다(다크에서는 `raised`가
            surface보다 밝아서 이게 통했다). 경계용 토큰이 이 자리에서 유일하게 남은
            중간 명도다 — `line` 1.49:1 · `line-soft` 1.23:1로 두 단이 구분된다. */}
        <div className="h-3 w-24 animate-pulse rounded bg-line-soft" />
        <div className="mt-4 h-8 w-3/4 animate-pulse rounded bg-line" />
        <div className="mt-3 h-3 w-full animate-pulse rounded bg-line-soft" />
        {/* 시각적으로는 스켈레톤이 상태를 전하지만 스크린리더에는 아무 내용도 없다. */}
        <span className="sr-only">화면을 불러오는 중입니다.</span>
      </div>
    </main>
  );
}
