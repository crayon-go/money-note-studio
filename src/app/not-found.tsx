import Link from "next/link";
import { buttonClass } from "@/components/ui/button";

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-screen max-w-xl items-center p-6">
      <div className="w-full rounded-2xl border border-line bg-surface p-6 shadow-sm">
        {/* `404`는 12px에 자간을 넓힌 라벨이라 실선 폭이 얇다. `ink-mid`(surface에서
            7.58:1)로 여유를 두고, `ink-dim`(5.51:1)으로 낮추지 않는다 — 기준은 넘지만
            이 크기에서는 여유가 필요하고, dim은 플레이스홀더 전용이다(card.tsx 주석). */}
        <p className="tabular font-mono text-xs font-bold tracking-widest text-ink-mid">404</p>
        <h1 className="mt-2 text-2xl font-black tracking-tight text-ink">
          요청한 화면을 찾을 수 없습니다
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-ink-mid">
          주소가 변경됐거나 삭제된 항목일 수 있습니다.
        </p>
        <Link href="/" className={buttonClass("default", "md", "mt-6")}>
          홈으로 이동
        </Link>
      </div>
    </main>
  );
}
