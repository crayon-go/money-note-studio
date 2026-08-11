// 카테고리별 색상 — 대분류(첫 segment)마다 하나의 색 계열을 주고, 하위 카테고리는
// 같은 계열의 명도로만 구분한다. 목적은 하위 12개를 색으로 구별하는 게 아니라
// "이 카드가 어느 대분류인지"를 한눈에 묶어 보이게 하는 것이다(구별은 라벨이 한다).
//
// **색 선택 제약 (금융 도메인)**: 빨강·초록은 카테고리 색으로 쓰지 않는다.
//   - 빨강은 시장 상승(한국 관례)과 작업 실패를 동시에 뜻한다.
//   - 초록은 시스템 상태(세션 정상·작업 성공) 전용이다.
// 카테고리에 그 두 색을 쓰면 같은 화면에서 의미가 겹친다. 그래서 amber/violet/sky/fuchsia로 짠다.
//
// **라이트 전용이라 `dark:` 변형이 없다.** `:root`가 라이트로 고정돼 있어 다크 값은 절대
// 렌더되지 않는다(globals.css `color-scheme: light`). 두 벌을 유지하면 안 보이는 절반이
// 조용히 낡는다 — 이 파일이 실제로 그랬다.
//
// 배경은 `bg-<계열>/6~16`처럼 **투명도**로 얹는다. 불투명 색을 쓰면 `surface`/`raised`
// 위에 놓일 때 카드가 캔버스에서 떠 보이고, 명도 3단계를 유지하기도 어렵다.
export interface CategoryStyle {
  label: string; // 짧은 하위 카테고리 라벨
  bar: string; // 좌측 강조 띠 색
  badge: string; // 헤더 우측 카운트 뱃지
  bg: string; // 헤더 배경
  text: string; // 헤더 텍스트
  cardBorder: string; // 카드 좌측 테두리 색
}

// 계열 하나를 명도 3단계로 펼쳐 대분류 안의 하위 카테고리에 배분한다.
// Tailwind는 클래스명을 정적으로 스캔하므로 문자열을 조립하지 않고 전개된 리터럴을 쓴다.
function style(label: string, palette: Omit<CategoryStyle, "label">): CategoryStyle {
  return { label, ...palette };
}

// 텍스트는 계열의 800~900단만 쓴다. **700단은 계열마다 갈려서 쓸 수 없다** —
// 그룹 헤더 배경(`bg-<계열>-400/16`을 canvas #E7ECF3에 합성) 위에서 실측하면
// violet-700 5.40 / sky-700 4.38 / fuchsia-700 4.62 / **amber-700 3.95**로 amber만
// 미달이고, 여기에 `hover:bg-ink/5`가 얹히면 amber 3.59 · sky 3.99로 둘이 떨어진다.
// 계열마다 다른 단을 쓰면 같은 화면에서 글자 무게가 어긋나 보이므로 800으로 통일한다
// (최저 amber 5.06, 호버 포함). 3단계 중 가장 진한 단만 900으로 한 칸 더 내린다.
//
// 다크였을 때와 방향이 정확히 반대다(그때는 200~300단만 썼다). **단순 반전이 아니라
// 다시 실측한 값이다** — 다크의 임계는 fuchsia였고 라이트의 임계는 amber다. 노란색은
// 흰 배경에서 유독 대비를 못 얻는다.
//
// 띠·테두리는 3:1(UI 컴포넌트 기준)만 넘기면 되므로 700부터 쓴다. 여기서도 amber가
// 임계다 — amber-600은 헤더 배경 위 2.51로 탈락해서 600단을 아예 안 쓴다.
const AMBER_1 = {
  bar: "bg-amber-700",
  badge: "bg-amber-500/18 text-amber-800",
  bg: "bg-amber-400/6",
  text: "text-amber-800",
  cardBorder: "border-l-amber-700",
};
const AMBER_2 = {
  bar: "bg-amber-800",
  badge: "bg-amber-500/18 text-amber-800",
  bg: "bg-amber-400/10",
  text: "text-amber-800",
  cardBorder: "border-l-amber-800",
};
const AMBER_3 = {
  bar: "bg-amber-900",
  badge: "bg-amber-500/22 text-amber-900",
  bg: "bg-amber-400/16",
  text: "text-amber-900",
  cardBorder: "border-l-amber-900",
};

const VIOLET_1 = {
  bar: "bg-violet-700",
  badge: "bg-violet-500/18 text-violet-800",
  bg: "bg-violet-400/6",
  text: "text-violet-800",
  cardBorder: "border-l-violet-700",
};
const VIOLET_2 = {
  bar: "bg-violet-800",
  badge: "bg-violet-500/18 text-violet-800",
  bg: "bg-violet-400/10",
  text: "text-violet-800",
  cardBorder: "border-l-violet-800",
};
const VIOLET_3 = {
  bar: "bg-violet-900",
  badge: "bg-violet-500/22 text-violet-900",
  bg: "bg-violet-400/16",
  text: "text-violet-900",
  cardBorder: "border-l-violet-900",
};

const SKY_1 = {
  bar: "bg-sky-700",
  badge: "bg-sky-500/18 text-sky-800",
  bg: "bg-sky-400/6",
  text: "text-sky-800",
  cardBorder: "border-l-sky-700",
};
const SKY_2 = {
  bar: "bg-sky-800",
  badge: "bg-sky-500/18 text-sky-800",
  bg: "bg-sky-400/10",
  text: "text-sky-800",
  cardBorder: "border-l-sky-800",
};
const SKY_3 = {
  bar: "bg-sky-900",
  badge: "bg-sky-500/22 text-sky-900",
  bg: "bg-sky-400/16",
  text: "text-sky-900",
  cardBorder: "border-l-sky-900",
};

const FUCHSIA_1 = {
  bar: "bg-fuchsia-700",
  badge: "bg-fuchsia-500/18 text-fuchsia-800",
  bg: "bg-fuchsia-400/6",
  text: "text-fuchsia-800",
  cardBorder: "border-l-fuchsia-700",
};
const FUCHSIA_2 = {
  bar: "bg-fuchsia-800",
  badge: "bg-fuchsia-500/18 text-fuchsia-800",
  bg: "bg-fuchsia-400/10",
  text: "text-fuchsia-800",
  cardBorder: "border-l-fuchsia-800",
};
const FUCHSIA_3 = {
  bar: "bg-fuchsia-900",
  badge: "bg-fuchsia-500/22 text-fuchsia-900",
  bg: "bg-fuchsia-400/16",
  text: "text-fuchsia-900",
  cardBorder: "border-l-fuchsia-900",
};

// 하위 12개를 먼저 놓고 대분류 폴백을 뒤에 놓는다 — 순서가 뒤집히면 폴백이 먼저 잡혀
// 모든 하위 카테고리가 대분류 라벨로 표시된다(색은 맞고 라벨만 뭉개지는 조용한 열화).
export const CATEGORY_STYLES: { match: (c: string) => boolean; style: CategoryStyle }[] = [
  { match: (c) => c.startsWith("경제이슈::경제뉴스 해설"), style: style("경제뉴스 해설", AMBER_1) },
  { match: (c) => c.startsWith("경제이슈::금리·환율"), style: style("금리·환율", AMBER_2) },
  { match: (c) => c.startsWith("경제이슈::정책·제도"), style: style("정책·제도", AMBER_3) },

  { match: (c) => c.startsWith("주식·투자::국내주식"), style: style("국내주식", VIOLET_1) },
  { match: (c) => c.startsWith("주식·투자::해외주식·ETF"), style: style("해외주식·ETF", VIOLET_2) },
  { match: (c) => c.startsWith("주식·투자::배당·연금"), style: style("배당·연금", VIOLET_3) },

  { match: (c) => c.startsWith("부동산::시장동향"), style: style("시장동향", SKY_1) },
  { match: (c) => c.startsWith("부동산::청약·분양"), style: style("청약·분양", SKY_2) },
  { match: (c) => c.startsWith("부동산::부동산 세금·정책"), style: style("부동산 세금·정책", SKY_3) },

  { match: (c) => c.startsWith("금융·재테크::예적금·파킹통장"), style: style("예적금·파킹통장", FUCHSIA_1) },
  { match: (c) => c.startsWith("금융·재테크::대출·신용관리"), style: style("대출·신용관리", FUCHSIA_2) },
  { match: (c) => c.startsWith("금융·재테크::절세·연말정산"), style: style("절세·연말정산", FUCHSIA_3) },

  // 대분류 폴백 — 하위 이름이 바뀌어도 대분류 색은 유지된다.
  { match: (c) => c.startsWith("경제이슈"), style: style("경제이슈", AMBER_2) },
  { match: (c) => c.startsWith("주식·투자"), style: style("주식·투자", VIOLET_2) },
  { match: (c) => c.startsWith("부동산"), style: style("부동산", SKY_2) },
  { match: (c) => c.startsWith("금융·재테크"), style: style("금융·재테크", FUCHSIA_2) },
];

export const DEFAULT_STYLE: CategoryStyle = {
  label: "기타",
  bar: "bg-line-strong",
  badge: "bg-raised text-ink-mid",
  bg: "bg-raised",
  text: "text-ink-mid",
  cardBorder: "border-l-line-strong",
};

export function categoryStyle(category: string): CategoryStyle {
  return CATEGORY_STYLES.find((s) => s.match(category))?.style ?? DEFAULT_STYLE;
}
