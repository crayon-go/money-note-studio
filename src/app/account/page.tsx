import {
  accountEventSummary,
  latestProtectionEvent,
  listAccountEvents,
  todayAccountActivity,
} from "@/lib/account-events";
import { readProtectionHold } from "@/lib/naver-auto-login";
import AccountClient from "./account-client";

export const dynamic = "force-dynamic";

// 계정 보호 화면.
//
// 왜 별도 화면인가: 보호조치가 걸렸을 때 알아야 하는 것은 "무엇이 실패했나"가 아니라
// **"그 시각에 이 계정으로 무엇을 하고 있었나"**다. 발행 로그(`operation_logs`)에는 로그인·
// 세션·보호조치 종류가 아예 없어서, 예전에는 원인을 추적할 자리가 없었다.
//
// 첫 화면 값을 서버에서 미리 읽어 내려보낸다 — 이 화면을 여는 순간은 보통 뭔가 잘못된
// 직후라, 빈 표가 잠깐 보이면 "기록이 없다"로 읽힌다.
export default function AccountPage() {
  return (
    <AccountClient
      initial={{
        events: listAccountEvents({ limit: 200 }),
        summary: accountEventSummary(7),
        activity: todayAccountActivity(),
        hold: readProtectionHold(),
        latestProtection: latestProtectionEvent(),
      }}
    />
  );
}
