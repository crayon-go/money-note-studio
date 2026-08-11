"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

// SSE 로그 콘솔. 이웃 자동화·발행 진행 로그를 실시간으로 흘린다.
//
// 이 컴포넌트의 어려운 부분은 스타일이 아니라 **자동 스크롤**이다. 새 줄이 올 때마다
// 맨 아래로 내리면 사용자가 위로 올라가 지난 로그를 읽는 동안 계속 아래로 끌려간다.
// 그래서 "사용자가 이미 맨 아래에 있을 때만" 따라간다 — 터미널·채팅의 표준 동작이다.

export type LogConnection = "offline" | "live" | "reconnecting";

/** 맨 아래로 간주하는 여유(px). 정확히 0으로 비교하면 소수점 스크롤 위치에서 어긋난다. */
const BOTTOM_SLACK = 24;

export function LogConsole({
  title,
  lines,
  connection = "offline",
  notice,
  maxHeightClass = "max-h-64",
  className,
}: {
  title: string;
  lines: string[];
  connection?: LogConnection;
  /** 상단 안내(예: "작업은 서버에서 계속 진행됩니다"). */
  notice?: string | null;
  maxHeightClass?: string;
  className?: string;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // 기본은 따라가기. 처음 열면 최신 로그를 봐야 하고, 사용자가 위로 올리면 그때 끈다.
  const [follow, setFollow] = useState(true);

  useEffect(() => {
    if (!follow) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [lines, follow]);

  return (
    <div className={cn("rounded-xl border border-line bg-canvas p-3", className)}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-sm font-semibold text-ink">{title}</span>
        <ConnectionBadge connection={connection} />
      </div>

      {notice && (
        // `role="status" aria-live="polite"` — 진행 안내는 사용자의 현재 작업을 끊지 않는다.
        // 오류가 아니므로 `alert`이 아니다.
        <div
          className="mb-2 rounded-md bg-warn/15 px-2 py-1.5 text-[11px] leading-relaxed text-warn-fg"
          role="status"
          aria-live="polite"
        >
          {notice}
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK);
        }}
        // `tabIndex={0}`이 있어야 키보드만 쓰는 사용자가 로그를 스크롤할 수 있다.
        // 스크롤 가능한 영역에 포커스가 안 가면 마우스 없이는 지난 줄을 볼 방법이 없다.
        tabIndex={0}
        role="log"
        aria-label={title}
        // **`aria-live`를 걸지 않는다.** 자동화 로그는 초당 여러 줄이 쏟아져서
        // 라이브 리전으로 두면 스크린리더가 끝없이 읽는다. `role="log"`으로 성격만 알리고
        // 읽는 시점은 사용자에게 맡긴다(포커스해서 읽는다).
        // 스크롤 면은 `surface`(흰색)를 **불투명하게** 깐다. 컨테이너가 `canvas`(회색)라
        // 흰 면이 그 안에서 "종이"로 읽힌다(1.19:1). 다크에서 쓰던 `surface/60`은 여기서
        // canvas와 1.11:1까지 붙어 면이 사라진다 — 라이트에서는 알파를 낮추면 곧바로
        // 배경색으로 수렴한다(위로 올릴 헤드룸이 없다).
        className={cn(
          "space-y-0.5 overflow-y-auto rounded-md bg-surface p-2 font-mono text-[11px] leading-relaxed text-ink-mid",
          maxHeightClass
        )}
      >
        {lines.length === 0 ? (
          // 컨테이너가 물려주는 `ink-mid`(surface에서 7.58:1)를 그대로 쓴다. 이 문구는
          // 콘솔의 유일한 내용이라 장식이 아니므로 한 단 더 내리지 않는다.
          <div className="px-1 py-2 text-center">로그가 없습니다.</div>
        ) : (
          lines.map((line, i) => (
            // `break-all`이 필요하다 — 로그에는 긴 URL과 공백 없는 식별자가 섞여 들어와
            // 그냥 두면 콘솔이 가로로 넘친다(AGENTS.md: 가로 스크롤 금지).
            <div key={`${line}-${i}`} className="break-all">
              {line}
            </div>
          ))
        )}
      </div>

      {!follow && lines.length > 0 && (
        <button
          type="button"
          onClick={() => setFollow(true)}
          className="mt-1.5 w-full cursor-pointer rounded-md bg-raised py-1 text-[11px] font-semibold text-ink-mid transition-colors duration-150 hover:text-ink"
        >
          최신 로그로 이동
        </button>
      )}
    </div>
  );
}

/**
 * 스트림 연결 상태. "멈춘 것처럼 보이는" 오해를 막는 표시다 —
 * 재접속 중에도 **작업은 서버에서 계속 진행되므로** 그걸 문구로 명시한다.
 */
function ConnectionBadge({ connection }: { connection: LogConnection }) {
  if (connection === "offline") return null;
  const reconnecting = connection === "reconnecting";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-semibold",
        reconnecting ? "bg-warn/15 text-warn-fg" : "bg-ok/15 text-ok-fg"
      )}
    >
      {/* 점만 깜빡이게 한다. `prefers-reduced-motion`에서는 globals.css가 애니메이션을
          1ms로 줄여 사실상 정지하고, 그때도 옆의 문구가 상태를 전달한다. */}
      <span
        className={cn(
          "h-1.5 w-1.5 animate-pulse rounded-full",
          reconnecting ? "bg-warn" : "bg-ok"
        )}
        aria-hidden="true"
      />
      {reconnecting ? "재접속 중… (작업은 계속 진행)" : "실시간 연결됨"}
    </span>
  );
}
