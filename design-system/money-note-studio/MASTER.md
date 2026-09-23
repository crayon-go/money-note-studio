# Design System Master File

> **LOGIC:** When building a specific page, first check `design-system/pages/[page-name].md`.
> If that file exists, its rules **override** this Master file.
> If not, strictly follow the rules below.

---

**Project:** Money Note Studio
**Generated:** 2026-08-07 21:37:31
**Category:** Financial Dashboard
**Design Dials:** Variance 7/10 (Balanced / Modern) | Motion 5/10 (Standard) | Density 9/10 (Dense / Dashboard)

---

## ⚠️ 2026-08-10 — 라이트 테마로 전환됨 (사용자 요청)

**최초 생성물은 다크였다.** 사용자가 "어둡다"고 판단해 라이트 전용으로 뒤집었다. 아래 문서에서 **색·표면·다크 전제 항목은 무효**다. 유효한 것은 밀도 9/10, 간격 스케일, 모션 규칙, 접근성 체크리스트다.

**색의 유일한 출처는 `src/app/globals.css`의 `@theme` 블록이다.** 이 문서의 hex를 컴포넌트에 옮겨 쓰지 않는다.

현재 팔레트(실측 대비값은 `globals.css` 주석에 있다):

| 역할 | 값 | 토큰 |
|---|---|---|
| 페이지 배경 | `#E7ECF3` | `--color-canvas` |
| 카드 | `#FFFFFF` | `--color-surface` |
| 한 단 낮은 면(입력창·스킵 상태) | `#F1F5F9` | `--color-raised` |
| 팝오버·툴팁 | `#FFFFFF` + shadow | `--color-overlay` |
| 테두리 | `#E2E8F0` / `#CBD5E1` / `#64748B` | `--color-line-soft` / `-line` / `-line-strong` |
| 전경 | `#0F172A` / `#475569` / `#5A6A80` | `--color-ink` / `-ink-mid` / `-ink-dim` |
| CTA | `#15803D` (글자 `#FFFFFF`, 5.02:1) | `--color-accent` / `--color-on-accent` |
| 상태 | `ok #15803D` · `warn #B45309` · `fail #DC2626` · `info #0284C7` | (+ `-fg` 900단 · `-soft`) |
| 시장 | 상승 `#A81E17`(빨강) · 하락 `#1E40AF`(파랑) · 보합 `#556274` | `--color-market-up/-down/-flat` |

**다크→라이트는 대칭이 아니다.** 값만 뒤집으면 깨지는 자리가 세 종류 있었다:

1. **`-fg` 분리의 방향과 근거가 둘 다 반대다.** 다크에서는 원색이 어두운 배경에서 안 보여 `-fg`를 **밝게** 뽑았다. 라이트에서 원색은 흰 배경을 통과하지만(fail 4.83) 글자가 실제로 놓이는 면은 `bg-<x>/15`, 즉 같은 색의 알파 칠이라 3.4~4.1로 무너진다 — 그래서 `-fg`를 **어둡게**(900단) 뽑는다.
2. **위로 올릴 헤드룸이 없다.** `surface`와 `overlay`가 둘 다 흰색이고 `raised`는 surface 대비 1.10:1이다. 강조를 위해 면을 밝게 올리던 것(스켈레톤·호버·진행 바 트랙)은 전부 **아래로** 내리거나 테두리 토큰(`line-soft` 1.23 · `line` 1.48)으로 옮겼다. 알파를 낮추는 방식(`bg-surface/60`)은 곧바로 배경색으로 수렴해 쓸 수 없다.
3. **임계 색 계열이 바뀌었다.** 카테고리 팔레트에서 다크의 임계는 fuchsia였고 라이트는 amber다(노란색은 흰 배경에서 대비를 못 얻는다). 그래서 텍스트를 700단이 아니라 800/900단으로 잡았다 — 근거는 `category-style.ts` 주석의 실측값.

---

## Global Rules

### Color Palette

> ⛔ **아래 표는 최초 다크 생성물이다. 위의 라이트 팔레트를 쓴다.** 기록으로만 남긴다.

| Role | Hex | CSS Variable |
|------|-----|--------------|
| Primary | `#0F172A` | `--color-primary` |
| On Primary | `#FFFFFF` | `--color-on-primary` |
| Secondary | `#1E293B` | `--color-secondary` |
| Accent/CTA | `#16A34A` | `--color-accent` |
| Background | `#020617` | `--color-background` |
| Foreground | `#F8FAFC` | `--color-foreground` |
| Muted | `#1A1E2F` | `--color-muted` |
| Border | `#334155` | `--color-border` |
| Destructive | `#DC2626` | `--color-destructive` |
| Ring | `#0F172A` | `--color-ring` |

**Color Notes:** Dark terminal + running green + failed red + queued amber

### Typography

> ⛔ **구현은 Fira를 쓰지 않는다.** UI가 한국어인데 Fira Sans에는 한글 글리프가 없다. 무드(dashboard/data/precise)만 채택했다.

실제 구현(`src/app/layout.tsx`):

- **본문·라벨:** Pretendard Variable (`next/font/local`, `public/fonts/PretendardVariable.woff2`)
- **숫자·로그·시각:** JetBrains Mono (`next/font/google`) — KPI 수치·SSE 로그·예약 시각. 자릿수 정렬이 맞아야 상한을 눈으로 비교할 수 있다
- `assets/fonts/Pretendard-Bold.otf`·`Pretendard-SemiBold.otf`와 `thumbnail-fonts.conf`는 **UI와 별개**다. Sharp/Pango가 대표 이미지와 브랜드 자산의 문구를 실측·합성한다. 배포 시 함께 포함한다.

원래 권고(기록용): Fira Code + Fira Sans, mood = dashboard, data, analytics, code, technical, precise

### Spacing Variables

*Density: 9/10 — Dense / Dashboard*

> ⛔ **이 표를 CSS 토큰으로 옮기지 않았다.** Tailwind v4에서 `--spacing-md` 같은 이름 붙은 키는 **네임스페이스**라 `p-md`만 만드는 게 아니라 `max-w-md`·`max-w-xl`·`max-w-xs`까지 같은 값으로 덮는다. 실제로 그렇게 정의해 둔 동안 `max-w-md`가 28rem이 아니라 8px이 되어 `EmptyState` 설명문이 한 글자씩 세로로 흘렀다(오류 화면 `max-w-xl`은 16px). 예외 없이 폭만 붕괴하므로 빌드·타입·테스트에 걸리지 않는다. 아래 스케일은 **기본 `--spacing`(0.25rem) 위에서 `p-2`(8) `p-3`(12) `p-4`(16)만 골라 쓰는 규칙**으로 지킨다. `scripts/test.ts`가 이름 붙은 키의 재등장을 막는다.

| Token | Value | Usage |
|-------|-------|-------|
| `--space-xs` | `2px` / `0.125rem` | Tight gaps |
| `--space-sm` | `4px` / `0.25rem` | Icon gaps, inline spacing |
| `--space-md` | `8px` / `0.5rem` | Standard padding |
| `--space-lg` | `12px` / `0.75rem` | Section padding |
| `--space-xl` | `16px` / `1rem` | Large gaps |
| `--space-2xl` | `24px` / `1.5rem` | Section margins |
| `--space-3xl` | `32px` / `2rem` | Hero padding |

### Shadow Depths

> ⛔ **구현값이 다르다.** `globals.css`가 기준이다. 중성 검정 대신 **네이비(`15 23 42`) 2겹**을 쓴다 — 라이트에서 회색 그림자는 흰 카드 아래에서 탁하게 번지고, 페이지 배경(`canvas #E7ECF3`)이 이미 파랑 기운이라 그림자도 같은 색조여야 맞는다. `xl`은 만들지 않았다 — 이 대시보드에 hero가 없다.

| Level | 구현값 (`globals.css`) | Usage |
|-------|------|-------|
| `--shadow-sm` | `0 1px 2px rgb(15 23 42 / 0.06)` | 배지·칩 |
| `--shadow-md` | `0 2px 4px rgb(15 23 42 / 0.05), 0 4px 12px rgb(15 23 42 / 0.08)` | 카드·버튼 |
| `--shadow-lg` | `0 4px 8px rgb(15 23 42 / 0.06), 0 12px 32px rgb(15 23 42 / 0.12)` | 모달·팝오버 |

**라이트에서 그림자는 장식이 아니라 위계다.** `surface`와 `overlay`가 둘 다 흰색이라 팝오버를 카드에서 떼어내는 건 그림자밖에 없다(다크에서는 표면 밝기 차로 됐다).

**이징:** `--ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1)` — 전환 150–300ms.

---

## Component Specs

> ⛔ **아래 CSS는 참고 형태일 뿐이다.** 실제 구현은 `src/components/ui/`의 Tailwind 유틸리티 클래스이고 색은 전부 토큰이다. 여기 hex를 옮겨 쓰면 테마 단일 출처가 깨진다. 각 컴포넌트 파일의 주석에 실측 대비값과 왜 그 토큰인지가 적혀 있다.

패딩 12/24px은 밀도 9/10과 맞지 않아 채택하지 않았다(구현은 8–16px). 라운드는 6/8/12px.

### Buttons — `src/components/ui/button.tsx`

- **Primary**: `bg-accent text-on-accent` — `#15803D` 위 흰 글자 5.02:1. 최초 권고 `#16A34A`는 흰 글자에서 3.4로 미달이라 한 단 어둡게 내렸다
- **Secondary**: `border-line-strong bg-surface text-ink` — 2px 테두리는 밀도에 맞지 않아 1px. 테두리는 `line`(1.48)이 아니라 `line-strong`(4.34) — UI 컴포넌트 경계 3:1 대상
- 호버는 `translateY`를 쓰지 않는다(레이아웃 이동 금지 규칙). 색·그림자만 바꾼다

### Cards — `src/components/ui/card.tsx`

- `bg-surface border border-line-soft shadow-sm` — 카드는 흰색, **배경(`canvas`)이 회색**이라야 "카드가 배경보다 밝다"가 성립한다. 다크에서는 값이 반대였고 관계는 같다
- 카드 묶음 테두리(`line-soft` 1.23)는 장식이므로 3:1 면제 대상이다 — 입력창 테두리와 구분한다
- `cursor-pointer`와 호버는 **클릭 가능한 카드에만** 붙인다. 정보 카드에 붙이면 거짓 어포던스다

### Inputs — `src/components/ui/field.tsx`

- `bg-raised border-line-strong` — 흰 카드 위 입력창을 흰색으로 두면 얇은 테두리만으로 영역을 나눠야 해 위계가 약하다. 배경을 `#F1F5F9`로 한 단 **내려** "눌러 들어간 자리"로 읽힌다
- 포커스는 `outline` 2px + offset 2px(전역 `:focus-visible`). 테두리 색 1px 변화만으로는 부족하다

### Modals — `src/components/ui/dialog.tsx`

- 패널 `bg-surface`, 스크림 `bg-black/50 backdrop-blur-sm`
- 스크림의 검정은 코드베이스에 남은 **유일한 하드코딩 색**이다 — 스크림은 테마 색이 아니라 "빛을 덮는 층"이라 토큰화 대상이 아니다
- 패널 배경이 결과적으로 흰색인 건 맞지만 `white`가 아니라 `bg-surface`로 쓴다

---

## Style Guidelines

**Style:** 라이트 핀테크 터미널 (Light Data Console)

**Keywords:** light, data-dense, terminal, tabular numerals, semantic tokens, flat surfaces, navy shadow, 1px hairline, monospace metrics, no glow

**Best For:** 운영 대시보드, 발행 큐, 지표 패널, 로그 콘솔

**Key Effects (채택):** `cubic-bezier(0.16, 1, 0.3, 1)` 이징 · 150–300ms 색 전환 · 네이비 2겹 그림자로 층 구분 · 숫자에 `tabular` + mono

**Key Effects (폐기):** 앰비언트 라이트 블롭 · glassmorphism BlurView · 글로우 · OLED 관련 주의 — 전부 다크 전제이거나 라이트에서 원리적으로 작동하지 않는다. 흰 배경에서 발광 효과는 대비를 **낮추기만** 한다. glassmorphism도 `surface`/`overlay`가 둘 다 흰색이라 뒤에 비칠 명도 차가 없다. 남은 반투명은 sticky 바의 `backdrop-blur` 하나뿐이고 그건 스크롤 아래 내용을 가리는 목적이다.

**햅틱·spring 모달**은 원 권고가 React Native 기준이라 해당 없다(웹).

### 원래 생성물(기록용)

**Style:** Modern Dark (Cinema Mobile) — dark mode, cinematic, ambient light, glassmorphism, deep black, indigo, glow, blur, atmospheric, reanimated, haptic, premium, layered, frosted glass, linear gradient

### Page Pattern

**Pattern Name:** Real-Time / Operations Landing

- **Conversion Strategy:** For ops/security/iot products. Demo or sandbox link. Trust signals.
- **CTA Placement:** Primary CTA in nav + After metrics
- **Section Order:** 1. Hero (product + live preview or status), 2. Key metrics/indicators, 3. How it works, 4. CTA (Start trial / Contact)

---

## Motion

> ⛔ **GSAP을 넣지 않았다.** 아래 스니펫 자신의 Don't가 이 대시보드 전체를 가리킨다 — "밀도 높은 데이터 테이블에 `back.out` 오버슈트를 쓰지 말 것". 이 화면은 처음부터 끝까지 데이터 테이블·큐·로그다. 애니메이션 라이브러리를 하나 더 얹을 근거가 없다.

채택한 것:

- 상태 전환은 CSS `transition` 150–300ms + `--ease-out-expo`. 색·투명도·`transform: translateX`(토글 노브)만 움직인다
- **`width`/`height`를 애니메이션하지 않는다** — 진행 바도 `transform`이 아니라 너비를 쓰지만 전환을 걸지 않는다(값이 튀는 걸 그대로 보여주는 편이 정확하다)
- `prefers-reduced-motion: reduce`에서 전환을 끈다(`globals.css`)
- 실시간 갱신 영역(SSE 로그·수집 진행)에 진입 애니메이션을 붙이지 않는다. 초당 여러 줄이 들어오는 자리에서 stagger는 읽기를 방해한다

### 원래 생성물(기록용)

**Stagger List** (Standard) — Trigger: load or scroll | Duration: 300-450ms | Easing: `back.out(1.4)`

```js
gsap.from('.grid-item', { opacity: 0, scale: 0.92, y: 16, duration: 0.4, stagger: { each: 0.06, from: 'start', grid: 'auto' }, ease: 'back.out(1.4)' });
```

- ✅ Combine with from: 'center' for a bento-grid layout to draw the eye inward first
- ❌ Don't use back.out on dense data tables; the overshoot reads as sloppy on informational UI
- ⚡ Group DOM writes; avoid interleaving layout reads (getBoundingClientRect) between staggered tweens

---

## Anti-Patterns (Do NOT Use)

- ❌ ~~Light mode default~~ → **라이트가 유일한 모드다.** 최초 생성물의 이 항목은 지금 우리가 출시하는 테마를 금지한다. 무효
- ❌ **`dark:` 변형** — `:root`가 라이트로 고정돼 있어 렌더되지 않는다. 안 보이는 절반은 조용히 낡는다
- ❌ **컴포넌트에 직접 색 쓰기** — 전부 `@theme` 토큰을 지난다
- ❌ **알파를 낮춰 면 만들기** (`bg-surface/60` 류) — 라이트에서는 곧바로 배경색으로 수렴한다. 층이 필요하면 테두리 토큰
- ❌ **호버로 면을 밝게 올리기** — 흰색 위에는 헤드룸이 없다. 호버는 아래로 간다
- ❌ **알파 칠 위에 상태 원색 텍스트** — `bg-<x>/15` 위에서 3.4~4.1로 떨어진다. `-fg`(900단)를 쓴다
- ❌ **시장 수치를 색만으로 표시** — 빨강이 "실패"와 "상승" 두 뜻을 가지므로 `▲`/`▼`를 반드시 병기
- ❌ **시장 데이터에 초록** — 초록은 시스템 상태 전용. 한국 관례는 상승 빨강·하락 파랑
- ❌ Slow rendering

### Additional Forbidden Patterns

- ❌ **Emojis as icons** — Use SVG icons (Heroicons, Lucide, Simple Icons)
- ❌ **Missing cursor:pointer** — All clickable elements must have cursor:pointer
- ❌ **Layout-shifting hovers** — Avoid scale transforms that shift layout
- ❌ **Low contrast text** — Maintain 4.5:1 minimum contrast ratio
- ❌ **Instant state changes** — Always use transitions (150-300ms)
- ❌ **Invisible focus states** — Focus states must be visible for a11y

---

## Pre-Delivery Checklist

Before delivering any UI code, verify:

- [ ] No emojis used as icons (use SVG instead)
- [ ] All icons from consistent icon set (Heroicons/Lucide)
- [ ] `cursor-pointer` on all clickable elements
- [ ] Hover states with smooth transitions (150-300ms) — **아래로** 내려가는지
- [ ] 텍스트 대비 4.5:1 — **글자가 실제로 놓이는 면**을 기준으로 잰다. 알파 칠 위라면 합성 후 값으로
- [ ] UI 컴포넌트 경계 3:1 — 입력창·토글·진행 바 트랙·셀렉트 테두리·포커스 링. 카드 장식 테두리는 면제
- [ ] 색은 전부 `@theme` 토큰. `dark:` 변형 없음
- [ ] 시장 수치에 `▲`/`▼` 병기
- [ ] Focus states visible for keyboard navigation
- [ ] `prefers-reduced-motion` respected
- [ ] Responsive: 375px, 768px, 1024px, 1440px
- [ ] No content hidden behind fixed navbars
- [ ] No horizontal scroll on mobile
