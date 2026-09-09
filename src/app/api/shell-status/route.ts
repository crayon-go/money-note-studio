import fs from "node:fs";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { kstDateKey } from "@/lib/kst";
import { NAVER_SESSION_PATH } from "@/lib/naver-session";
import { currentNaverOperation } from "@/lib/naver-operation-lock";
import { boolSetting } from "@/lib/settings";
import { requestDailyCap, todayRequestCount } from "@/lib/neighbor-job";

// 앱 셸 상단 상태 바 전용 요약.
//
// **기존 라우트를 재사용하지 않고 새로 만든 이유가 있다.** 상태 바는 모든 화면에
// 상주하며 주기적으로 폴링하는데, 기존 상태 라우트들은 그 용도로 쓸 수 없다:
//   · `/api/publish/preflight` — `tryAcquireNaverOperation()`으로 **네이버 작업 락을 잡는다.**
//     폴링하면 실제 발행·이웃 자동화가 409로 막힌다.
//   · `/api/health/naver` — 데이터랩 API를 실제로 호출한다(외부 왕복 + 호출 쿼터).
//   · `verifyNaverLogin()` — Playwright를 띄운다(수 초, 단일 동시성 락과 경쟁).
//   · `/api/neighbors/status` — 키워드 전환율까지 집계해 상태 바에 필요 없는 일을 한다.
//
// 그래서 여기는 **락을 잡지 않고 외부 호출도 하지 않는 것만** 담는다. DB 집계와
// 세션 파일의 stat뿐이라 매분 불러도 부담이 없다.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// 세션 파일 나이의 경고 기준. 네이버 세션의 실제 만료는 서버가 정하므로 파일 나이로
// 만료를 **단정할 수 없다** — 그래서 상태는 세 단계다(없음 / 오래됨 / 있음).
// 14일은 실측 만료(수 주)보다 보수적으로 잡은 값이고, 이 값이 하는 일은 "재로그인을
// 권하는 노랑 배지"뿐이다. 실제 만료 판정은 작업 시작 시 `ensureNaverSession()`이 한다.
const SESSION_STALE_DAYS = 14;

type SessionState = "none" | "stale" | "present";

export async function GET() {
  const conn = db();
  const today = kstDateKey();

  // 오늘 발행 완료 / 오늘 예약된 전체.
  //
  // `substr(scheduled_at, 1, 10)`으로 날짜를 자르는 건 scheduled_at이 `YYYY-MM-DD HH:MM:SS`
  // **KST 문자열**이라 그렇다(`date()`를 씌우면 UTC로 해석해 자정 근처 날짜가 밀린다).
  // 오늘 날짜도 `kstDateKey()`로 만든다 — `toISOString().slice(0,10)`은 KST 00:00~09:00에
  // 어제 날짜를 주므로, 그 시간대에 이 화면이 **어제 예약을 오늘로** 세고 있었다.
  //
  // ⚠️ 완료 상태는 **`submitted`와 `submitted_unverified` 둘**이다. 처음에 `'done'`으로
  // 썼는데 이 테이블에 그런 값은 아예 없어서 **오류 없이 항상 0을 반환했다.** 실제 값은
  // `pending`·`processing`·`submitted`·`submitted_unverified`·`failed`뿐이다
  // (`naver-worker.ts`·`topics/[id]/route.ts`가 쓰는 자리로 확인). 상태 문자열을 새로
  // 다룰 땐 쓰기 지점을 먼저 grep할 것 — 없는 값과 비교해도 SQL은 조용히 통과한다.
  const publishToday = conn
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status IN ('submitted', 'submitted_unverified') THEN 1 ELSE 0 END) AS done,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM publish_schedules
       WHERE substr(scheduled_at, 1, 10) = ?`
    )
    .get(today) as { total: number; done: number | null; failed: number | null };

  const reviewDone = conn
    .prepare(`SELECT COUNT(*) AS count FROM topics WHERE status = 'review_done'`)
    .get() as { count: number };

  // 세션 신선도는 여전히 스냅샷 파일의 수정 시각으로 본다. 실제 쿠키 저장소가 Chrome
  // 프로필로 옮겨간 뒤에도 유효한 이유: 로그인·발행 성공 지점이 매번 프로필을 이 파일로
  // 스냅샷하므로(`saveNaverSessionSnapshot`) mtime이 "마지막으로 세션이 살아 있던 시각"이다.
  // 프로필 디렉터리를 stat하면 캐시 파일 쓰기까지 섞여 로그인과 무관하게 갱신된다.
  let session: SessionState = "none";
  let sessionAgeDays: number | null = null;
  try {
    const stat = fs.statSync(NAVER_SESSION_PATH);
    sessionAgeDays = Math.floor((Date.now() - stat.mtimeMs) / 86_400_000);
    session = sessionAgeDays >= SESSION_STALE_DAYS ? "stale" : "present";
  } catch {
    // 파일이 없으면 세션 없음. 다른 I/O 오류도 같은 취급인데, 어느 쪽이든 사용자가
    // 할 일은 `npm run naver:login`이라 구분해서 보여줄 이유가 없다.
    session = "none";
  }

  // 현재 네이버 작업 락 보유자. 상태 바에 띄우면 "왜 버튼이 409를 내는지"가 보인다.
  const active = currentNaverOperation();

  return NextResponse.json({
    session,
    sessionAgeDays,
    publishToday: {
      total: publishToday.total,
      done: publishToday.done ?? 0,
      failed: publishToday.failed ?? 0,
    },
    reviewDoneCount: reviewDone.count,
    neighbor: { today: todayRequestCount(), cap: requestDailyCap() },
    autopilotEnabled: boolSetting("autopilot_enabled"),
    runningOperation: active
      ? { label: active.label, owner: active.owner, elapsedMs: Date.now() - active.startedAt }
      : null,
  });
}
