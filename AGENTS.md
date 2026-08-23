<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# 작업 규칙

네이버 경제·금융 블로그(경제이슈·주식·투자·부동산·금융·재테크) 자동 운영 스튜디오. 전체 개요·실행 명령·데이터 모델은 `README.md`를 먼저 읽는다.

## 이 프로젝트의 출처

같은 구조의 생활건강 블로그 스튜디오(`../naver_blog`, 로컬 참고용)를 복제해 만들었다. 네이버 자동화 내부 구현은 실전 검증된 코드이므로 **동작을 바꾸지 않는다**. 바꾸는 것은 콘텐츠 도메인(프롬프트·카테고리·품질 규칙·트렌드 소스)과 대시보드다.

`../naver_blog`는 참고 자료로만 본다. 그쪽 파일을 수정하지 않는다.

## 절대 하지 않을 것

- **`src/lib/naver-publisher.ts`의 셀렉터·조작 순서를 바꾸지 않는다.** SmartEditor(SE3) 자동화는 시행착오의 결과물이다. `pasteHtmlAtCaret()`이 실제 시스템 클립보드에 `text/html`을 쓰고 진짜 Cmd/Ctrl+V를 누르는 것, `focusBodyEnd()`가 실제 마우스 클릭 후 ArrowDown을 260번 누르는 것 모두 우회로가 없어서 그렇게 된 것이다. 더 "깔끔한" 방법으로 바꾸면 조용히 깨진다.
- **자동 로그인은 있지만 "성공한 척"하게 만들지 않는다.** 세션 만료 시 저장된 자격증명으로 재로그인하는 경로가 있다(`naver-auto-login.ts` → `ensure-naver-session.ts`). 다만 자동 입력은 여전히 봇 감지 대상이므로 세 가지 가드를 지운·완화하지 않는다: ①`humanType()`의 글자당 80~180ms 지연 ②캡차·2단계 인증·신규기기 화면을 감지하면 즉시 실패로 반환(절대 통과시키지 않는다) ③연속 실패 3회면 잠금 + 지수 백오프(계정 잠금 방지). 최초 로그인·캡차 해제는 `npm run naver:login`(헤드풀 수동)으로만 한다.
- **네이버를 조작하는 새 경로에는 `ensureNaverSession()`을 먼저 넣는다.** 이걸 빼면 세션 만료가 "작업 실패"로 나타나고 원인이 로그 끝에서만 보인다. 발행·이웃·워커·preflight·CLI가 전부 이걸 지난다.
- **블로그 이름·태그라인·계정 ID를 코드에 쓰지 않는다.** 저장소를 공개할 예정이다. 브랜드 문구는 `NEXT_PUBLIC_BLOG_NAME`/`NEXT_PUBLIC_BLOG_TAGLINE`(→`brand.ts`), 계정 ID는 `NAVER_BLOG_ID` 또는 DB 설정(→`blog-id.ts`)에서만 온다. 주석·테스트·문서에도 실제 값을 남기지 않는다.
- **자격증명을 로그·커밋에 남기지 않는다.** 네이버 id/pw는 `.playwright-session/credential.enc`에 AES-256-GCM으로 암호화돼 있고 키는 `credential.key`(0600) 또는 `NAVER_CREDENTIAL_KEY`다. `.env.local`, `/data/`, `/.playwright-session/`, `/backups/`는 gitignore 대상이다. 값을 출력할 일이 있으면 마스킹한다.
- **`Math.random()`으로 발행 시각을 정하지 않는다.** 스케줄은 재계산 시 같은 결과가 나와야 이월이 안정적이다. 날짜 기반 결정적 해시를 쓴다(`isRestDay()` 패턴).
- **운영 수치를 코드에 하드코딩하지 않는다.** 사용자 요구사항이다("개수는 내가 지정할거야"). 발행량·이웃 신청수·간격·추가 대기 시간·상한·재시도 금지 기간은 전부 설정 레지스트리를 통한다. `?? 30`·`?? 20`·`>= 8`·`500` 같은 리터럴이 이웃 러너와 라우트에 남으면 안 된다.
- **설정 화면에 ms와 전문용어를 쓰지 않는다.** 시간 단위는 초·분·시·일만 노출한다(ms 변환은 `automation-pace.ts` 안에서만 한다). 라벨·도움말에 "지터"·"쿨다운"·"백오프"처럼 읽는 사람이 사전을 찾아야 하는 말을 넣지 않는다. `scripts/test.ts`의 레지스트리 계약 테스트가 둘 다 단정으로 막는다.
- **`settings` 값을 브라우저 localStorage에 저장하지 않는다.** 2026-07-31 네이버 어뷰징 경고의 실제 원인이 브라우저에 남은 `commentVisitAll=true`/`commentAi=false`가 **더 안전해진 코드 기본값보다 오래 살아남은 것**이었다. 키워드 목록·메시지 템플릿처럼 양이 많은 텍스트만 localStorage에 남긴다.

## 모듈 경계 (컴파일은 되지만 런타임에 깨지는 것들)

- **`src/lib/brand.ts`는 순수 상수만 담는다.** `edit/[id]/page.tsx`(`"use client"`) → `content-studio.ts` → `brand.ts` 경로로 import된다. DB나 `node:*`를 끌어오면 better-sqlite3가 클라이언트 번들에 들어가 빌드가 깨진다. DB를 봐야 하는 값(블로그 ID)은 `blog-id.ts`(서버 전용)에 있다.
- **`db.ts`는 `settings-store.ts`를 재수출하지 않는다.** `settings-store`가 `db()`를 import하므로 순환 import가 된다. 호출부가 `./settings-store`에서 직접 가져온다.
- **데이터 경로는 항상 `dataPath()`를 쓴다.** `path.join(process.cwd(), "data", …)`로 직접 조립하면 `NAVER_BLOG_DATA_DIR`을 무시해 테스트가 운영 DB를 건드린다. 그리고 **모듈 최상위 상수로 굳히지 않는다** — import 시점의 env로 경로가 고정되면 테스트 격리가 조용히 무력화된다. 함수로 감싼다(`mapPath()` 참고).
- **`blogId()`를 모듈 최상위에서 호출하지 않는다.** import 시점에 DB를 열고, 설정 변경을 서버 재시작 없이 반영하지 못한다.

## 조용히 실패하는 지점 (변경 시 반드시 확인)

이 코드베이스의 위험은 크래시가 아니라 **폴백**이다. 컴파일도 통과하고 테스트도 통과하는데 기능만 죽는다.

| 지점 | 실패 양상 |
|---|---|
| 네이버 카테고리 이름 불일치 | 예외 없이 **기본 카테고리로 발행**된다. `resolveNaverCategoryNo()`가 `matched: false`를 조용히 반환. 12/12 매칭을 눈으로 확인할 것 |
| `OVERCLAIM_RE`·`FABRICATED_EXPERIENCE_RE`·`IMAGE_POINTING_RE` | 세 정규식이 금융 문장을 못 알아보면 **금지가 조용히 통과된다**. 원금보장 표현·지어낸 1인칭 경험·없는 이미지 지시가 그대로 발행된다. 채점이 아니라 금지이므로 폴백 경로가 없어야 한다 |
| `STAGE_FOCUS` 키 누락 | 크래시가 아니라 일반 문구로 폴백 → 그 전개 단계의 지시가 통째로 비어 LLM이 아무 내용이나 채운다 |
| `SHOT_TYPE_GUIDE` 키 누락 | 사진은 나오고 로그도 조용한데 **그 컷만** 일반 구도로 폴백해 본문 사진이 서로 닮는다. DB에 이미 저장된 구버전 청사진이 만든 토큰(`close-up`·`overhead`…)까지 남겨 둔 이유가 이것이다 |
| `CATEGORY_THEMES` 누락 | `theme-coverage.ts`가 `[]`를 반환해 **그 카테고리만** 테마 로테이션을 잃는다 |
| `WEAK_TOKENS` 미교체 | 패턴어가 strong 토큰으로 남아 정상 주제가 중복으로 차단된다 |
| 블로그 ID 빈 문자열 | `html.includes("blog.naver.com/")`가 아무 블로그에나 매칭돼 전부 "검색 노출됨"으로 기록. 관련글 링크는 `blog.naver.com//123`이 된다. 두 곳 모두 가드가 있으니 지우지 말 것 |
| `naver-comment-ai.ts`의 SKIP 목록 | 금융 정상 주제(`분양`·`대출`)를 스팸으로 취급하면 정상 이웃 글을 스킵한다 |

키 집합 일치(`CATEGORY_OPTIONS`/`CATEGORY_GUIDES`/`CATEGORY_THEMES`, `EXPERIENCE_PROFILES`/`EXPERIENCE_ARCHETYPES`, `TopicIntent`/`INTENT_LABELS`/`ANGLES`/`INTENT_PATTERNS`)는 사람이 지키는 규칙으로 두지 않는다. `scripts/test.ts`의 단정으로 고정한다.

## 콘텐츠 방침

정보·해설형이다. 개별 종목 매수·매도 권유, 목표가·수익률 예측, "원금 보장"·"확실한 수익"·"무조건" 류 단정 표현을 금지한다(유사투자자문 소지 회피). 금리·조건은 조회 시점을, 세금·법령은 시행 시점과 개정 가능성을 밝힌다. 출처는 한국은행·금융감독원·금융위원회·국세청·통계청·기획재정부·국토교통부 등 공식 자료를 우선한다.

**인사말 3줄("안녕하세요 / ○○을 기록하는 / ○○입니다.")은 없다.** 벤치마크 20편 중 인사말로 시작한 글이 0편이고, 글은 첫 문장부터 사건이다. `brand.ts`에서 `GREETING*` 상수까지 지웠으니 되살리지 않는다 — 프롬프트·발행기·테스트가 인사말이 **다시 들어오는 것**을 막는 쪽으로 단정한다. 대표 이미지 삽입 위치는 인사말 대신 첫 문단 뒤다(`naver-worker.splitIntroAfterFirstBlock`).

블로그 이름·태그라인은 `brand.ts`가 유일한 출처고, 값 자체는 `NEXT_PUBLIC_BLOG_NAME`/`NEXT_PUBLIC_BLOG_TAGLINE`에서 온다(빌드 타임 치환이므로 바꾸면 재시작). `NEXT_PUBLIC_` 접두사를 빼면 서버에서는 정상이고 브라우저에서만 빈 문자열이 된다.

**분량·문단 수치 계약은 없다(2026-08-14).** 글자 수 목표, 문단 개수, 문단당 글자 수, 문단당 문장 수를 프롬프트에도 검사에도 두지 않는다. 네 번 고치는 동안 매번 모델이 숫자를 맞추려고 내용을 희생했다(전말: `docs/benchmark-finance-blog.md` §3-2·§4-2). 남은 계약은 형태뿐이다 — **한 문단 = 한 화제, 줄바꿈 없이 한 줄, 소제목 없음.** 분량은 소재가 정하고, 판단 기준은 "읽고 나서 남는 것이 있는가" 하나다. `scripts/test.ts`가 이 숫자들이 프롬프트에 다시 들어오면 실패한다.

**초안을 채점하지 않는다.** 점수·등급·밴드로 초안을 판정하는 코드를 전부 지웠다(`analyzeDraftQuality()`, `inspectNarrativeComposition()`, 사이드 패널의 품질 점수). 점수가 막는 것은 없었고 숫자만 목표로 읽혔다. 남은 것은 **채점이 아니라 금지** 셋이고, 세 정규식 모두 콘텐츠 안전 사안이라 완화하지 않는다: `OVERCLAIM_RE`(원금보장류 — 유사투자자문 소지), `FABRICATED_EXPERIENCE_RE`(지어낸 1인칭 경험 — 금융에서는 허위 정보), `IMAGE_POINTING_RE`(없는 이미지 지시). 출처는 감점 항목이 아니라 각 서술 각도의 `sourceAxes`로 **무엇을 확인할지 알려주는** 방향이다. `drafts.quality_report` 컬럼은 스키마 계약으로 남아 있지만 항상 NULL이다.

이미지 프롬프트는 **글자를 금지**한다(제목은 sharp 오버레이로 합성하고, AI가 만든 한글은 깨진다). 차트는 "숫자·라벨이 읽히지 않는 추상 형태"까지만 허용한다 — 실제 종목명·수치가 읽히는 차트는 허위 정보가 된다.

**이미지 결은 경제지 편집 사진이다(2026-08-23 전면 교체).** 복제 원본의 프롬프트 골격에 카테고리 문구만 갈아 끼웠더니 실제 결과가 생활정보 블로그 스톡사진이었다(초안 46 실측). 되돌아가지 않게 다음 넷을 유지한다: ①`VISUAL_IDENTITY` 여섯 줄(룩·색·빛·렌즈·질감·사람)을 대표·본문이 **함께** 받는다 ②장르를 나눈다 — 대표는 컨셉추얼 정물(정사각 1024²), 본문은 현장 다큐멘터리(와이드 3:2) ③`IMAGE_CLICHE_RULE`의 금지 목록(원목 책상·머그컵·화분·돼지 저금통…). **이 줄이 없으면 모델은 "경제·금융 블로그"라는 말만 보고 학습 분포의 중앙값으로 되돌아간다** ④대표 프롬프트의 "화면 아래 1/3은 조용하게 비워 둔다" — 자막이 불투명 박스에서 그라디언트 스크림으로 바뀌어서 사진이 그대로 비친다. 넷 다 빠져도 사진은 나오므로 `scripts/test.ts`가 문구로 고정한다.

## 대시보드

디자인 시스템은 `design-system/money-note-studio/MASTER.md`가 기준이다. **라이트 전용(다크 모드 없음)**, 밀도 9/10, Tailwind v4 CSS-first(`@theme`, `tailwind.config` 파일 없음).

**색을 컴포넌트에 직접 쓰지 않는다.** 모든 색은 `globals.css`의 `@theme` 토큰(`canvas`/`surface`/`raised`/`overlay`, `line`/`-soft`/`-strong`, `ink`/`-mid`/`-dim`, `ok`/`warn`/`fail`/`info`(+`-fg`/`-soft`), `market-up`/`-down`/`-flat`, `accent`, `chart-1~4`)을 지난다. `dark:` 변형을 쓰지 않는다 — `:root`가 라이트로 고정돼 있어 렌더되지 않고, 안 보이는 절반은 조용히 낡는다.

라이트에서 특히 조심할 것:
- **텍스트에는 상태 원색이 아니라 `-fg`를 쓴다.** 원색은 흰 배경에서는 통과하지만 실제로는 `bg-<x>/15`(같은 색 알파 칠) 위에 놓여 3.4~4.1로 떨어진다.
- **호버는 아래로 간다**(`raised` → `line-soft`, 또는 `hover:bg-ink/5`). `overlay`/흰색으로 올리면 면이 사라진다 — 흰색 위에는 헤드룸이 없다.
- **알파를 낮춰 면을 만들지 않는다.** `bg-surface/60` 류는 곧바로 배경색으로 수렴한다. 층이 필요하면 테두리 토큰(`line-soft` 1.23:1 · `line` 1.48:1)을 쓴다.
- 대비 근거를 주석에 남길 때는 **실측값을 적는다**. 다크→라이트는 산술적으로 대칭이 아니라 방향과 근거가 둘 다 뒤집히는 자리가 있다.

**한국 금융 관례: 상승 = 빨강, 하락 = 파랑.** 미국식과 반대다. 초록은 시스템 상태(세션 정상·작업 성공)에만 쓴다. 빨강이 "실패"와 "상승" 두 의미를 가지므로 시장 수치에는 항상 `▲`/`▼`를 병기해 색에만 의존하지 않는다(접근성 요구사항이기도 하다).

이모지를 아이콘으로 쓰지 않는다(lucide-react). 클릭 요소에 `cursor-pointer`, 호버 전환 150–300ms, 포커스 링 유지, `prefers-reduced-motion` 준수, 375/768/1024/1440px 반응형, 텍스트 대비 4.5:1·UI 컴포넌트 경계 3:1(입력창·토글·진행 바 트랙은 경계 기준 대상, 카드 장식 테두리는 면제), 오류는 `role="alert"`.

## 작업 습관

- 주석과 커밋 메시지는 한국어. 기존 파일의 주석 밀도·어투를 따른다.
- 폴백을 새로 넣을 때는 **왜 조용히 폴백해도 되는지** 주석으로 남긴다. 이유를 못 쓰겠으면 던지는 게 맞다.
- 네이버를 실제로 조작하는 변경은 소량(신청 3건·하트 3건·댓글 2건)으로 먼저 확인한다.
- 코드 수정 후 `npm run check`(lint + typecheck + test). DB 스키마를 건드렸으면 그 전에 `npm run backup`.
- 커밋·푸시는 별도 승인 없이 진행한다(사용자 상시 허가). 원격은 `crayon-go/money-note-studio`.
- **커밋에 사람 이름을 남기지 않는다.** 저장소가 공개로 바뀔 예정이라 작성자·커미터·트레일러 어디에도
  개인·조직·도구 이름을 쓰지 않는다. 저장소 로컬 설정(`user.name`/`user.email`)이 `crayon-go` +
  `crayon-go@users.noreply.github.com`으로 고정돼 있으니 **`--author`로 덮어쓰지 말고**,
  `Co-Authored-By` 같은 트레일러도 붙이지 않는다. 전역 git 설정과 다르므로 `git clone`을 새로 하면
  이 두 값을 먼저 다시 설정한다.
- **커밋 전에 값 유출을 기계적으로 확인한다.** 눈으로 훑는 것으로는 부족하다 — `.env.local`의 값과
  DB `settings.naver_blog_id`를 읽어 스테이징된 blob(`git show :<path>`) 전체에서 문자열 검색한다.
  모델 ID·deployment 이름·API 버전은 공개 식별자라 히트해도 정상이고, 키·토큰·계정 ID·블로그 문구가
  히트하면 커밋을 멈춘다. 검사 결과를 출력할 때도 **키 이름과 발견 여부만** 적고 값은 찍지 않는다.
