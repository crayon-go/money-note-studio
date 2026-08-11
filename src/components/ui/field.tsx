"use client";

import * as React from "react";
import { useId, useState } from "react";
import { cn } from "@/lib/utils";

// 입력 프리미티브 — 라벨 · 숫자 입력 · 토글 · 체크박스.
//
// **테두리에 `line`이 아니라 `line-strong`을 쓴다.** WCAG는 텍스트에 4.5:1을,
// 사용자 인터페이스 컴포넌트 경계에는 3:1을 요구한다. 카드 묶음 테두리는 장식이라
// 면제되지만 입력창 테두리는 "여기가 입력 영역"이라는 정보를 그 선만으로 전달하므로
// 면제되지 않는다. `line`(#CBD5E1)은 surface에서 1.48:1로 한참 미달이다
// (globals.css 테두리 주석에 실측값이 있다).
//
// 입력창 배경은 `raised`(#F1F5F9)로 한 단 낮춘다. 흰 카드 위에서 입력창이 흰색이면
// 테두리만으로 영역을 구분하게 되는데, 라이트에서는 그 테두리가 얇고 연해서 위계가
// 약하다 — 배경을 살짝 낮추면 "눌러 들어간 자리"로 읽힌다(다크에서는 반대로 `raised`가
// 밝아서 "떠 있는 자리"로 읽혔다. 둘 다 통하지만 이유가 다르다).

export function Label({
  className,
  ...props
}: React.ComponentProps<"label">) {
  return (
    <label className={cn("text-xs font-semibold text-ink-mid", className)} {...props} />
  );
}

/**
 * 숫자 입력. `neighbors/components.tsx`에서 승격했다.
 *
 * 빈 값을 **허용해야 한다**는 게 이 컴포넌트의 존재 이유다. `value`를 그대로 묶어두면
 * "10"을 지우고 "20"을 쓰는 동안 빈 문자열이 0으로 튀어 커서가 앞으로 밀린다. 그래서
 * 입력 중에는 로컬 문자열(`text`)을 보여주고 blur/Enter에서만 경계 보정 후 커밋한다.
 */
export function NumberField({
  label,
  value,
  min,
  max,
  suffix,
  onChange,
  help,
  disabled,
  className,
}: {
  label: string;
  value: number;
  min: number;
  max?: number;
  suffix?: string;
  onChange: (value: number) => void;
  help?: string;
  disabled?: boolean;
  className?: string;
}) {
  const [text, setText] = useState<string | null>(null); // null = 외부 value 표시
  const id = useId();
  const helpId = `${id}-help`;

  function commit(raw: string) {
    const parsed = Number(raw);
    const next = Number.isFinite(parsed) && raw.trim() !== "" ? parsed : min;
    onChange(Math.max(min, max === undefined ? next : Math.min(max, next)));
    setText(null);
  }

  return (
    <div className={cn("min-w-0", className)}>
      <Label htmlFor={id}>{label}</Label>
      {/* 아우트라인을 **래퍼에** 그린다. 입력창이 `overflow-hidden` 안에 있어(접미 단위를
          붙이려면 필요하다) 전역 `:focus-visible` 아우트라인이 입력에 걸리면 잘려 보인다.
          그래서 입력에서만 `outline-none`으로 끄고 같은 두께를 밖에 다시 그린다 —
          테두리 색 변화(1px)만으로는 포커스 표시로 부족하다. */}
      <div className="mt-1.5 flex items-center overflow-hidden rounded-md border border-line-strong bg-raised focus-within:border-info focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-info">
        <input
          id={id}
          type="number"
          inputMode="numeric"
          value={text ?? value}
          min={min}
          max={max}
          disabled={disabled}
          aria-describedby={help ? helpId : undefined}
          onChange={(e) => setText(e.target.value)}
          onBlur={(e) => commit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit((e.target as HTMLInputElement).value);
          }}
          // `tabular font-mono`로 자릿수가 흔들리지 않게 한다 — 상한을 눈으로 비교하는 값들이다.
          className="tabular min-w-0 flex-1 bg-transparent px-3 py-2 font-mono text-sm text-ink outline-none disabled:cursor-not-allowed disabled:opacity-50"
        />
        {suffix && (
          <span className="border-l border-line-strong px-2 py-2 text-xs text-ink-mid">{suffix}</span>
        )}
      </div>
      {help && (
        <p id={helpId} className="mt-1 text-[11px] leading-relaxed text-ink-mid">
          {help}
        </p>
      )}
    </div>
  );
}

/**
 * 텍스트 입력. 설정 화면의 문자열 항목과 키워드 입력에 쓴다.
 */
export function TextField({
  label,
  value,
  onChange,
  placeholder,
  help,
  invalid,
  className,
  inputClassName,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  help?: string;
  /** 오류 상태. 테두리 색만 바꾸지 않고 호출부가 `role="alert"` 메시지를 함께 낸다. */
  invalid?: boolean;
  className?: string;
  inputClassName?: string;
}) {
  const id = useId();
  const helpId = `${id}-help`;
  return (
    <div className={cn("min-w-0", className)}>
      <Label htmlFor={id}>{label}</Label>
      <input
        id={id}
        type="text"
        value={value}
        placeholder={placeholder}
        aria-describedby={help ? helpId : undefined}
        aria-invalid={invalid || undefined}
        onChange={(e) => onChange(e.target.value)}
        className={cn(
          // `outline-none`을 붙이지 않는다 — globals.css의 전역 `:focus-visible`이 2px
          // 아우트라인을 그린다. 테두리 색만 바꾸면(1px) 포커스 위치가 잘 안 보인다.
          "mt-1.5 w-full rounded-md border bg-raised px-3 py-2 text-sm text-ink placeholder:text-ink-dim",
          invalid ? "border-fail" : "border-line-strong focus:border-info",
          inputClassName
        )}
      />
      {help && (
        <p id={helpId} className="mt-1 text-[11px] leading-relaxed text-ink-mid">
          {help}
        </p>
      )}
    </div>
  );
}

/**
 * 토글 스위치.
 *
 * **`<button role="switch">`가 아니라 진짜 `<input type="checkbox">`를 쓴다.** 시각적으로
 * 스위치처럼 보이게 하려고 버튼으로 만드는 구현이 흔한데, 그러면 폼 제출·라벨 클릭·
 * 브라우저 자동 채움이 전부 직접 구현 대상이 된다. 여기서는 체크박스를 `sr-only`로 숨기고
 * `peer` 변형으로 트랙을 칠한다 — 키보드 조작(Space)과 라벨 연결이 공짜로 따라온다.
 */
export function Toggle({
  checked,
  onChange,
  label,
  description,
  disabled,
  className,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-start gap-3",
        disabled && "cursor-not-allowed opacity-50",
        className
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="peer sr-only"
      />
      {/* 트랙 36×20px. 터치 대상으로는 작지만 라벨 전체가 클릭 영역이라 실제 히트 영역은
          한 행 높이(≥40px)다 — 그래서 WCAG 2.5.8(24×24)을 라벨 기준으로 넘긴다.
          `peer-focus-visible`로 링을 직접 그린다 — 입력이 sr-only라 전역 `:focus-visible`
          아우트라인이 보이지 않는 자리다. */}
      <span
        aria-hidden="true"
        // ⚠️ 노브 이동을 `peer-checked:translate-x-4`로 **노브 자신에게** 걸면 동작하지 않는다.
        // Tailwind의 peer 변형은 형제 결합자(`~`)로 컴파일되는데 노브는 입력의 형제가 아니라
        // 형제(트랙)의 자식이다. 그래서 트랙에서 `[&>span]`으로 자식을 지목한다.
        //
        // 노브 색도 같은 방식으로 **상태마다 뒤집는다.** 한 색으로는 양쪽을 못 채운다 —
        // `ink`는 꺼짐(raised 위 16.30)엔 좋지만 켜짐(accent 위 3.56)에서 초록에 묻히고,
        // 흰색은 켜짐(5.02)엔 좋지만 꺼짐(raised 위 1.10)에서 사라진다. 노브는 위치만이
        // 아니라 **면 자체가 상태를 나르는 UI 컴포넌트**라 3:1을 양쪽에서 지켜야 한다.
        className="relative mt-0.5 h-5 w-9 shrink-0 rounded-full border border-line-strong bg-raised transition-colors duration-200 ease-out-expo peer-checked:border-accent peer-checked:bg-accent peer-checked:[&>span]:translate-x-4 peer-checked:[&>span]:bg-on-accent peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-info"
      >
        <span className="absolute top-0.5 left-0.5 h-3.5 w-3.5 rounded-full bg-ink transition-[transform,background-color] duration-200 ease-out-expo" />
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-semibold text-ink">{label}</span>
        {description && (
          <span className="mt-0.5 block text-[11px] leading-relaxed text-ink-mid">{description}</span>
        )}
      </span>
    </label>
  );
}

/**
 * 체크박스 카드. 이웃 자동화 패널의 옵션 묶음에 쓴다(여러 개가 격자로 놓인다).
 * 토글과 달리 **테두리 있는 면**을 가져 그룹 안에서 선택 상태가 눈에 띈다.
 */
export function CheckboxField({
  checked,
  onChange,
  title,
  description,
  disabled,
  className,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  description?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-start gap-2 rounded-md border p-3 text-xs transition-colors duration-200 ease-out-expo",
        checked ? "border-accent/50 bg-accent/10" : "border-line hover:bg-raised",
        disabled && "cursor-not-allowed opacity-50",
        className
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        // `accent-*`는 브라우저 네이티브 체크박스의 칠 색을 바꾼다. 직접 그리는 것보다
        // 낫다 — 고대비 모드·강제 색 모드에서 OS가 알아서 처리한다.
        className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-accent"
      />
      <span className="min-w-0">
        <span className="block font-semibold text-ink">{title}</span>
        {description && (
          <span className="mt-0.5 block text-[11px] leading-snug text-ink-mid">{description}</span>
        )}
      </span>
    </label>
  );
}
