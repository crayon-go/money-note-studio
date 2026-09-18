# 네이버 경제·금융 블로그 발행 자동화 스튜디오

네이버 경제·금융 블로그(경제이슈·주식·투자·부동산·금융·재테크)의 주제 발굴 → 글 작성 → 이미지 생성 → 예약 발행 → 이웃 자동화를 한 화면에서 운영하는 Next.js 스튜디오.

> 이 프로젝트는 같은 구조의 생활건강 블로그 스튜디오를 복제해 콘텐츠 도메인을 금융으로 치환하고 운영 수치를 대시보드로 외부화한 것이다. 네이버 자동화 내부 구현(SmartEditor 발행기·세션·이웃 러너)은 실전 검증된 코드를 그대로 승계했다.

## 무엇을 하나

1. **주제 발굴** — 카테고리별 테마 + 네이버 자동완성 + 데이터랩 검색어트렌드 + 검색광고 월간 조회량 + 네이버 뉴스 + 구글 연관어를 종합해 추천 (`/api/topics/suggest`)
2. **글 생성** — Claude(Bedrock)로 경제·금융 해설 글 작성. 인사말 없이 첫 문장부터 사건, 한 문단 = 한 화제(줄바꿈 없이 한 줄), 소제목 없음, 문체는 서술형(`~다.`) 하나(번호 문단 없음), 카테고리별 전개 분기 (`/api/draft/[topicId]`). **글자 수·문단 수 목표는 주지 않는다** — 분량은 소재가 정한다
3. **제목 후보** — 본문에서 제목 후보 여러 개를 뽑아 편집 화면에서 고를 수 있게 한다. 제목·도입 스튜디오가 후보를 채택하지 못하면 **작가가 쓴 제목·도입을 그대로 쓴다**(조립 템플릿은 없다). 초안을 점수로 채점하지 않는다(금지 규칙만 프롬프트가 강제한다 — 콘텐츠 방침 참고)
4. **이미지 생성** — 대표 이미지 1장 + 본문 400자마다 1장(2,300자 안팎 글에서 대표 포함 5장). 본문 사진의 장면 역할(비교·주의·절차·규모…)은 그 조각의 문장이 정한다. gpt-image-2 우선, 실패 시 gpt-image-1.5 폴백. 결은 경제지 편집 사진이다 — **대표는 정사각(1024×1024) 컨셉추얼 정물 + 제목 자막 오버레이**, **본문은 와이드 3:2(1536×1024) 현장 다큐멘터리**로 장르를 나눈다(대표만 정사각인 이유는 네이버 썸네일이 정사각으로 센터 크롭되기 때문). 자막은 딥네이비 그라디언트 스크림 위 좌하단 정렬 + 카테고리 키커
5. **검토** — 편집 화면에서 제목 후보·서술 계획·전개 단계·이미지·본문을 확인하고 개별 이미지 재생성 (`/edit/[id]`)
6. **예약 등록/발행** — Playwright로 네이버 SE3 에디터 자동화: 본문 paste + 이미지 삽입 + AI 활용 설정 ON + 예약/즉시 발행. 글 끝 같은 카테고리 관련글 링크 자동 추가. **스티커는 넣지 않는다**(벤치마크 20편에 0개 — `naver-worker.ts` 위쪽 주석)
7. **이웃 자동화** — 서로이웃 신청, 하트, 댓글을 탭으로 분리. 다섯 자동화가 각자 자동실행(매일 HH:MM) 스위치를 갖는다. 위험 문구/하트 이력/댓글 이력/최근 활동 요약 제공

## 카테고리

```
📊 경제이슈          📈 주식·투자         🏠 부동산            💰 금융·재테크
 ├ 경제뉴스 해설      ├ 국내주식           ├ 시장동향           ├ 예적금·파킹통장
 ├ 금리·환율          ├ 해외주식·ETF       ├ 청약·분양          ├ 대출·신용관리
 └ 정책·제도          └ 배당·연금          └ 부동산 세금·정책    └ 절세·연말정산
```

**네이버 블로그 관리 화면에서 위 12개 하위 카테고리를 정확히 이 이름으로 직접 만들어야 한다.** 자동화는 `npm run naver:categories`로 이를 스크래핑해 `data/naver-category-map.json`(카테고리명 ↔ `categoryNo`)을 만들고, 발행 시 이 맵으로 카테고리를 지정한다. **이름이 매칭되지 않으면 예외가 아니라 조용히 기본 카테고리로 폴백**한다.

가운뎃점(`·`)은 `resolveNaverCategoryNo()`의 `normalize()`가 구분자로 정규화하므로 중점(U+00B7)/가운뎃점(U+318D)/불릿(U+2022) 중 무엇으로 입력해도 매칭된다.

## 콘텐츠 방침 — 정보·해설형

투자 권유가 아니라 정보 해설을 쓴다. **초안을 점수로 채점하지 않는다** — 아래 항목은 감점 사유가 아니라 프롬프트가 금지하는 것이고, 그중 원금보장류·지어낸 1인칭 경험·없는 이미지 지시 세 가지는 정규식으로 고정돼 있다.

- 개별 종목 매수·매도 권유, 목표가·수익률 예측 **금지**
- "원금 보장", "확실한 수익", "무조건" 류 단정 표현 금지
- 세금·법령은 시행 시점과 개정 가능성을 명시, 개별 상황은 전문가 상담 권유
- 금리·조건은 **조회 시점**을 밝히고 변동 가능성 명시
- 출처는 한국은행·금융감독원·금융위원회·국세청·통계청·기획재정부·국토교통부 등 공식 자료 우선

금융 글은 시간이 지나면 틀린 글이 된다(금통위 전에 쓴 기준금리 글). 그래서 최신성 소스(네이버 뉴스)를 트렌드에 넣고, 프롬프트가 본문 기준일 표기를 요구하며, 검토 완료 상태로 오래 대기한 초안은 큐에서 경고로 표시한다.

## 설정

`.env.local`에 필요한 값 (구조는 `.env.local.example` 참고):

```
NAVER_BLOG_ID                          # 발행 대상 블로그 ID. 비우면 대시보드 설정 화면의 값(DB)을 사용
NAVER_CLIENT_ID / NAVER_CLIENT_SECRET  # 데이터랩 검색어트렌드 + 뉴스 검색 (공용)
NAVER_SEARCHAD_ACCESS_LICENSE / NAVER_SEARCHAD_SECRET_KEY / NAVER_SEARCHAD_CUSTOMER_ID
                                       # 검색광고 키워드 도구(월간 조회량). 비우면 해당 소스만 비활성화
AWS_REGION / AWS_BEARER_TOKEN_BEDROCK  # Bedrock(Claude) API key 인증
BEDROCK_MODEL_ID                       # 예: global.anthropic.claude-opus-5
                                       # SCP가 foundation-model 직접 호출을 막은 계정이면
                                       # application inference profile ARN을 넣는다(403 방지).
                                       # 셸의 ANTHROPIC_DEFAULT_OPUS_MODEL/…_SONNET_MODEL이
                                       # 그 ARN이면 비워 둬도 된다
BEDROCK_COMMENT_MODEL_ID               # 댓글 자동화용 (Sonnet 5)
BEDROCK_CONTENT_STUDIO_MODEL_ID        # 선택: 제목·도입 후보용. 없으면 댓글 모델 사용
AZURE_OPENAI_ENDPOINT / AZURE_OPENAI_API_KEY  # 이미지 생성(gpt-image)
AZURE_OPENAI_DEPLOYMENT_15 / AZURE_OPENAI_DEPLOYMENT_2
```

**운영 수치(발행량·이웃 신청수·간격·추가 대기 시간·상한)는 env가 아니라 대시보드 설정 화면에서 조절한다.** 시간 단위는 전부 초·분·시·일로 노출한다 — ms는 쓰지 않는다. 값은 `settings` 테이블에 저장되고 수동 실행·자동실행 티커·오토파일럿이 같은 값을 읽는다. 브라우저 localStorage에는 수치를 두지 않는다 — 더 안전해진 코드 기본값보다 오래 살아남아 사고를 낸 전례가 있다.

제목 자막 오버레이용 폰트(`assets/fonts/Pretendard-Bold.otf` 제목 · `Pretendard-SemiBold.otf` 카테고리 키커) 두 개가 포함되어 있어야 한다(배포 시 함께 배포). UI 본문 폰트와는 별개로, sharp가 이미지 합성에 쓴다. 없으면 던지지 않고 시스템 폰트로 렌더돼 굵기만 어긋난다 — `scripts/test.ts`가 두 파일의 존재를 단정한다.

## 실행

```bash
npm run dev                 # 발행 스튜디오 (http://localhost:3300)
npm run naver:login         # 네이버 로그인(설치된 Chrome 창) → .playwright-session/chrome-profile + naver.json
npm run naver:categories    # 네이버 카테고리 ↔ categoryNo 매핑 수집 → data/naver-category-map.json
npm run naver:verify-categories  # 수집한 맵으로 CATEGORY_OPTIONS 12개가 전부 해석되는지 확인(읽기 전용)
npm run naver:publish -- --draft N --mode draft --headed   # 단일 draft 수동 발행(테스트)
npm run naver:publish -- --draft N --check-only             # 브라우저 실행 없이 발행 입력 점검
npm run naver:publish -- --draft N --mode reserve --at "2026-09-01 08:30" --dry-run --headed
npm run backup              # DB/이미지/네이버 세션/카테고리 매핑 백업
npm run restore -- --list   # 백업 목록 확인
```

포트는 **3300**이다(같은 구조의 다른 블로그 스튜디오와 동시 실행할 수 있게 3200과 분리했다). 두 프로젝트가 각자 `npm run dev`를 써도 포트가 달라 충돌하지 않는다.

**단, 네이버를 실제로 조작하는 작업은 한 프로젝트에서만 돌린다.** `naver-operation-lock.ts`의 단일 작업 mutex는 프로세스 범위(`globalThis`)라 다른 프로젝트의 실행을 모른다. 세션 파일은 `process.cwd()` 기준이라 프로젝트끼리 계정이 섞이지는 않지만, 두 계정이 같은 IP에서 동시에 이웃 자동화를 돌리면 네이버 쪽에서 한 묶음으로 보인다.

로그인은 **헤드풀 수동 로그인**(`npm run naver:login`)이 기본이고, 자격증명을 저장해 두면 세션 만료 시 자동 재로그인을 시도한다(`ensure-naver-session.ts`). 캡차·2단계 인증 화면이 뜨면 자동 로그인은 성공한 척하지 않고 즉시 실패하며 수동 로그인을 안내한다. 연속 실패가 3회 쌓이면 잠긴다(계정 잠금 방지) — 자격증명을 다시 저장하면 풀린다. 실패 사이의 지수 백오프 대기는 **자동 경로에만** 걸리고, 대시보드의 "지금 재로그인"은 대기 없이 바로 시도한다.

**네이버를 여는 브라우저는 `src/lib/naver-browser.ts` 하나가 만든다.** 발행·이웃·하트·댓글·URL 백필·로그인·probe가 전부 이 공장을 지나고, 여기서 띄우는 것은 **설치된 실제 Chrome**(`channel: "chrome"`)이다. 예전에는 각 경로가 `chromium.launch()`를 직접 불러 Playwright의 headless shell 바이너리가 떴고, 그 바이너리는 요청마다 `sec-ch-ua`에 `HeadlessChrome`을 실어 보냈다(UA 문자열만 고쳐 놓아서 가림이 헤더 층에서 무효였다). 세션은 파일 하나가 아니라 **자동화 전용 Chrome 프로필**(`.playwright-session/chrome-profile`)에 남는다 — 쿠키만 옮겨 담으면 캐시·로컬 저장소·기기 식별자가 매번 비어 "처음 보는 기기"가 반복된다. `naver.json`은 그 프로필의 스냅샷으로 계속 저장되며, 프로필이 비었을 때 기기 쿠키를 옮겨 심는 씨앗이자 백업이다.

사용자 본인의 Chrome 프로필은 쓰지 않으므로 **사람이 Chrome을 켜 둔 채로도 자동화가 돈다.** Chrome이 설치돼 있지 않으면 번들 Chromium으로 조용히 내려가지 않고 실패한다(`NAVER_BROWSER_CHANNEL`로 쓸 브라우저를 명시할 수 있다). 프로필 경로는 `NAVER_BROWSER_PROFILE`로 바꾼다.

발행 모드: `--mode draft`(임시저장) / `now`(즉시) / `reserve --at "YYYY-MM-DD HH:mm"`(예약). `--check-only`는 네이버 세션·카테고리·본문 변환·이미지 파일을 로컬에서만 점검하고 브라우저를 열지 않는다. `--dry-run`은 같은 점검 후 네이버 에디터에 진입해 최종 발행 버튼 직전에 멈춘다.

## 운영 순서

1. 처음 한 번: 설정 화면에서 `naver_blog_id`를 입력하고, 네이버에서 카테고리 12개를 만든 뒤 `npm run naver:categories` → `npm run naver:verify-categories`로 **12/12 매칭**을 확인한다. 매칭이 안 되면 그 카테고리 글은 조용히 기본 카테고리로 발행된다.
2. 홈에서 `새 주제 추천`으로 후보를 만든다. 추천 카드에는 전략 유형, 출처, 경쟁도, 추천 점수가 표시된다.
3. `초안 생성`을 실행하면 글 생성 → 제목 후보 → 이미지 생성 단계로 이어진다.
4. 편집 화면에서 제목 후보, 서술 계획(근거 축 포함), 전개 단계, 이미지 그리드, 본문 미리보기/마크다운을 확인한다.
5. 검토가 끝나면 `검토 완료`로 넘긴다.
6. 홈의 `예약 등록`으로 네이버 예약 발행을 등록한다. 발행 시각은 **07:00~21:00을 하루 발행 개수만큼 균등 분할하고 각 구간 안에서 결정적 해시로 고른 시각**(10분 그리드)이다. 한 번에 네이버에 올리는 예약 개수는 상한(`publish_register_per_run`, 기본 3건)이 있고 등록 사이에 간격을 둔다 — 넘긴 예약은 `pending`으로 남아 다음 실행이 이어받는다.
7. 자동 실행은 실행 전 미리보기와 경고를 확인한 뒤 켠다. **자동 실행은 글 업로드 파이프라인만 다룬다** — 하트·댓글·신청은 이웃 자동화 화면에서 자동화별로 켠다.
8. 이웃 자동화는 다섯 종(신청·이웃새글 하트·검색 하트·서로이웃 댓글·검색 글 댓글)이 각자 자동실행 시각을 갖는다. 티커는 한 번에 하나만 돌리고, 자동화별로 그날 실행 여부를 기록해 하루 두 번 돌지 않는다. 검색으로 대상을 찾는 세 종(신청·검색 하트·검색 글 댓글)은 실행 직전에 키워드를 새로 뽑고 화면에 남긴다.

## 성과 수집은 없다

공감·댓글·Creator Advisor 지표를 매일 아침 모으는 기능이 있었지만 2026-09-06에 표·티커·화면·API를 전부 걷어냈다(migration v8). 한 달 돌린 결과가 공감 0·댓글 0~2 수준이라 추천이나 관련글 순위를 바꾼 적이 없고, 대신 매일 같은 시각에 로그인 세션으로 발행 글 전부를 열어 보는 접촉만 남았기 때문이다. 주제 추천은 외부 신호(데이터랩·검색광고·뉴스·구글·자동완성)만 쓰고, 관련글은 소재군 일치와 노출 횟수만으로 고른다.

## 이웃 자동화 데이터

- `neighbor_request_history`: 서로이웃 신청/수락 이력
- `neighbor_like_history`: 이웃 새 글/검색 하트 이력. 최근 N일 같은 글은 스킵(설정)
- `neighbor_comment_history`: 서로이웃 최신글 댓글 이력
- `search_comment_history`: 검색 댓글 글 단위 중복 방지
- `neighbor_comment_attempt_history`: 댓글 성공/스킵/실패 시도 이력. 검색 댓글은 최근 N일 같은 블로그 성공 이력이 있으면 스킵(설정)
- 서로이웃 신청 실행이 끝나면 수락 동기화가 1회 돌아 `neighbor_request_history`의 수락 여부를 채운다. **수락률은 신청 수를 늘려도 되는지 판단하는 유일한 근거다**
- 자동실행 상태(켜짐·시각·마지막 실행일·뽑은 키워드)와 그룹·신청 메시지·댓글 문구·정렬은 `settings` 테이블에 있다. 브라우저에 두면 자동실행이 그 값을 볼 수 없어 손으로 누른 실행과 다르게 돈다

금융 키워드로 검색하면 대출중개·리딩방·유사투자자문 광고 블로그가 대량으로 걸린다. 이웃 대상 판별에서 이런 블로그를 스킵한다.

## 계정 보호 기록

`/account`(사이드바 "계정 보호")는 **로그인 시도·세션 만료·보호조치 화면·상한 안내와 그 시각에 계정을 쓰고 있던 작업**을 한 시간축에 모은다(`account_events`). 발행 로그(`operation_logs`)에는 로그인·세션 종류가 없어서, 예전에는 보호조치가 걸린 뒤 원인을 되짚을 자리가 없었다.

각 사건에는 **기록 시점의 그날 활동량**(신청·하트·댓글·발행·로그인 횟수)이 함께 저장된다. 사후에 다시 세지 않는다 — 그러면 어제 걸린 보호조치 옆에 오늘 숫자가 붙는다. 아이디는 저장 전에 마스킹되고 비밀번호는 애초에 이 경로로 오지 않는다.

네이버가 계정을 붙잡은 화면(아이디 보호조치·이용 제한)을 만나면 자동 로그인이 잠긴다(`.playwright-session/protection-hold.json`). **자격증명을 다시 저장해도 풀리지 않는다.** 브라우저에서 네이버에 직접 로그인해 본인 확인을 마친 뒤 화면의 "네이버에서 해제했습니다"를 누르거나, `npm run naver:login`으로 헤드풀 로그인에 성공하면 풀린다.

## 시각 기준 — 전부 한국시간(KST)

DB에 저장하는 모든 시각 컬럼은 **KST 문자열**(`YYYY-MM-DD HH:MM:SS`)이고, 그 값을 만드는 자리는 `src/lib/kst.ts` 하나다(`SQL_NOW`·`SQL_TODAY`·`SQL_SINCE`·`sqlSince()`·`kstStamp()`·`kstDateKey()`). API가 내려보내는 JSON은 그대로 ISO-8601(`Z`)을 쓴다 — 경계는 DB이지 화면이 아니다.

예전에는 기준이 세 가지였다. 테이블 DEFAULT와 대부분의 INSERT는 `CURRENT_TIMESTAMP`(**UTC**), 이웃·계정 이력 일부는 `datetime('now','localtime')`(**KST**), 예약 시각은 `toISOString()`(**ISO-Z**)이었다. 같은 댓글 사건이 `search_comment_history`에는 `05:38`, `neighbor_comment_attempt_history`에는 `14:38`로 남아 **화면끼리 9시간 어긋났고**, 사고를 되짚을 때 순서를 잘못 읽게 만들었다. 날짜로 자르는 자리(`substr(scheduled_at,1,10)`, `toISOString().slice(0,10)`)는 KST 00:00~09:00에 하루를 앞당겨 세기까지 했다.

기존 데이터는 migration v7(`kst-timestamps`)이 옮긴다. 이미 KST로 저장돼 있던 컬럼과 날짜만 든 값은 손대지 않으며, **v7은 멱등이 아니다**(두 번 적용하면 18시간이 밀린다). `CURRENT_TIMESTAMP`·`datetime('now')`·`date('now')`·`julianday('now')`가 `kst.ts`·`migrations.ts` 밖에 등장하면 `npm test`가 실패한다.

## 백업/복구

로컬 운영 데이터는 `backups/<timestamp>/` 아래로 백업된다.

```bash
npm run backup
npm run backup -- --keep 30
npm run restore -- --list
npm run restore -- --from backups/20260901-123000
```

백업 대상:

- `data/studio.db` (SQLite 온라인 스냅샷, WAL 내용 포함)
- `data/thumbnails`
- `data/naver-category-map.json`
- `.playwright-session/naver.json` (Chrome 프로필의 세션 스냅샷 — 프로필 디렉터리 자체는 캐시까지 들어 백업하지 않는다. 프로필을 잃어도 이 스냅샷의 쿠키가 기기 식별자까지 되심는다)

각 백업의 `manifest.json`에는 파일 크기와 SHA-256 checksum이 기록되며 DB 무결성 검사를 통과해야 백업이 완료된다. 복구 전에는 개발 서버를 종료해야 하며, 현재 상태는 `backups/before-restore-<timestamp>/`에 자동 safety backup 된다. 서버 실행 중에도 DB 백업은 일관된 스냅샷으로 생성되지만 이미지까지 같은 시점으로 맞추려면 이미지 작업이 없을 때 백업하는 편이 안전하다.

## DB 마이그레이션

DB 연결 시 `schema_migrations`를 확인해 필요한 migration을 순서대로 적용한다. migration은 버전별 transaction으로 실행되며, 실패하면 해당 버전의 테이블·컬럼·인덱스·seed 변경이 모두 rollback되고 서버 초기화도 중단된다.

코드 업데이트 후 처음 서버를 실행하기 전에는 `npm run backup`으로 운영 DB 스냅샷을 남긴다. 테스트는 `NAVER_BLOG_DATA_DIR` 아래의 임시 DB만 사용하므로 운영 `data/studio.db`를 변경하지 않는다.

```bash
npm run lint
npm run typecheck
npm test
npm run check
npm run content:backfill       # 기존 topics의 entity·Blueprint shadow를 멱등 보완
```

테스트 러너 환경변수:

| 변수                         | 용도                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `TEST_FILTER=<부분문자열>` | 이름에 해당 문자열이 든 테스트만 실행                                                                                                       |
| `TEST_CONTINUE=1`          | 첫 실패에서 멈추지 않고 끝까지 돌려 전체 피해 범위를 한 번에 확인. 실패가 하나라도 있으면**끝에서 던지므로 종료 코드는 여전히 1이다** |

## 구조

- `src/app/` — Next.js 앱 (대시보드, 편집 화면, 이웃 자동화, 설정, API 라우트)
  - `home-client.tsx` 홈 상태와 생성 orchestration
  - `home/` 주제 카드·필터·발행·예약 큐·서비스 상태 UI와 공통 타입/helper
- `src/lib/` — 핵심 로직
  - `brand.ts` 블로그 이름·태그라인의 단일 출처 (인사말은 없다). **순수 상수만. DB·node:\* import 금지 — 클라이언트 번들에 들어간다**
  - `blog-id.ts` 블로그 ID 해석(env → DB 설정). 서버 전용
  - `settings-store.ts` `settings` 테이블 읽기·쓰기 저수준 레이어
  - `kst.ts` 저장하는 시각의 단일 출처(KST). SQL 조각·`kstStamp()`·`kstDateKey()`·`parseKstStamp()`. **순수 문자열/Date만 — DB를 열지 않는다**
  - `anthropic.ts` 글 생성 프롬프트·카테고리 가이드/테마·금융 안전 규칙
  - `draft-generation.ts` · `image-generation.ts` 초안·이미지 background job 서비스
  - `trends.ts` 주제 발굴 데이터 소스 통합(데이터랩·검색광고·뉴스·구글)
  - `naver-searchad.ts` 검색광고 키워드 도구 월간 조회량
  - `naver-autocomplete.ts` 자동완성 확장
  - `thumbnails.ts` · `thumbnail-overlay.ts` 이미지 생성·제목 자막
  - `markdown.ts` 마크다운 → 네이버 SE3 HTML 변환과 이미지 슬롯(400자/장). 홀로 떨어진 번호 줄은 목록이 아니라 문단으로 렌더한다
  - `image-scene-roles.ts` 본문 조각의 어휘로 촬영 역할을 배정(글 안에서 역할이 겹치지 않게)
  - `migrations.ts` SQLite schema migration과 검증
  - `topic-universe.ts` open-ended 소재·상황·경험·구조·이미지 역할 Blueprint
  - `topic-universe-store.ts` entity registry와 topic Blueprint shadow 저장
  - `topic-diversity.ts` 최근 Blueprint와 현재 배치를 함께 보는 전략 quota 보존형 다양성 선택
  - `narrative-archetypes.ts` 서술 각도 22종의 도입 방향·본문 논지·근거 축·한줄 코멘트 어법 로테이션
  - `section-structure.ts` 전개 단계별 지시(`STAGE_FOCUS`)와 인용 예산 조립 (소제목·문단 수 없음)
  - `content-studio.ts` 제목·도입 후보의 파싱·점수·선택. 채택 실패 시 아무것도 고르지 않는다(작가 원문 유지)
  - `content-quality.ts` 제목 후보 생성 + `OVERCLAIM_RE` 금지 (**초안 채점기는 없다** — AGENTS.md 콘텐츠 방침)
  - `naver-operation-lock.ts` 로컬 단일 계정 브라우저 작업 mutex
  - `naver-page-state.ts` 네이버가 띄운 화면 판정(정상·로그인 필요·로그인 오류·캡차·2단계 인증·보호조치)의 단일 출처. **보호조치를 캡차보다 먼저 본다**
  - `account-events.ts` 계정 사건 기록(`account_events`)과 그날 활동량 스냅샷. 아이디·비밀번호는 저장 전에 마스킹한다
  - `naver-publisher.ts` Playwright 발행 자동화 (**손대지 않는다 — 셀렉터가 시행착오의 결과물**)
  - `naver-worker.ts` 예약 발행 워커
  - `scheduler.ts` 발행 슬롯 분배 (07~21시 균등 분할 + 결정적 해시 오프셋)
  - `related-posts.ts` 글 끝 관련글 링크
  - `neighbor-auto-run.ts` 이웃 자동화 다섯 종의 자동실행 스케줄러(하루 한 번, 한 번에 하나)
  - `neighbor-auto-run-keys.ts` 자동실행 설정 키 표. **순수 상수만 — 서버 티커와 클라이언트 UI가 같은 표를 본다**
  - `neighbor-keyword-pool.ts` 검색 키워드 공급기. 라우트와 자동실행 티커가 같은 함수를 호출한다(티커는 자기 서버로 HTTP를 되쏠 수 없다)
  - `neighbor-templates.ts` 신청 메시지·댓글 문구 기본값과 저장 형식(JSON 배열)
- `design-system/money-note-studio/MASTER.md` — 라이트 핀테크 터미널 디자인 시스템(라이트 전용, 다크 모드 없음)
- `scripts/backup-utils.ts` — SQLite 온라인 백업, checksum, 무결성 검증, 안전 복구
- `data/studio.db` — SQLite 운영 데이터와 `schema_migrations`
- `docs/benchmark-finance-blog.md` — 금융 블로그 벤치마크 분석 + 적용 전략

데이터 흐름: `topics`(주제) → `drafts`(본문) → `draft_body_images`(이미지) → `publish_schedules`(예약/발행).
