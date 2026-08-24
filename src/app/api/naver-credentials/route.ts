import { NextResponse } from "next/server";
import { setCredentials, getCredentialStatus, clearCredentials } from "@/lib/naver-credentials";
import { clearLoginBackoff } from "@/lib/naver-auto-login";

// 네이버 자동 로그인용 자격증명(아이디/비밀번호) 관리.
//   GET    — 저장 여부 + 아이디만 조회. 비밀번호는 절대 응답에 싣지 않는다.
//   PUT    — 아이디/비밀번호 저장(암호화). 누락이면 400. 백오프도 초기화한다.
//   DELETE — 자격증명 삭제. 백오프도 함께 초기화한다(잘못된 자격증명으로 쌓인 실패 카운터를
//            새 자격증명 입력 전에 리셋해 곧바로 재시도할 수 있게).
// 보안: 비밀번호는 어떤 응답·로그·에러메시지에도 노출하지 않는다(getCredentialStatus만 사용).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  // saved + id만 — 비밀번호는 여기서 절대 나가지 않는다.
  return NextResponse.json(getCredentialStatus());
}

export async function PUT(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { id?: unknown; password?: unknown };
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!id || !password) {
    // 어느 쪽이 비었는지만 알리고 값 자체는 에러메시지에 넣지 않는다.
    return NextResponse.json({ error: "아이디와 비밀번호가 모두 필요합니다." }, { status: 400 });
  }
  setCredentials({ id, password });
  // 자격증명을 새로 저장하는 것이 곧 "고치는 동작"이다. 이전 값으로 쌓인 실패 카운터를
  // 남겨 두면 방금 바로잡은 비밀번호로도 재로그인 버튼이 잠긴 채로 있고, 화면에는
  // 이유가 "연속 실패 3회"로만 보인다(DELETE에는 같은 처리가 이미 있었다 — PUT만 빠져 있었다).
  // 잠금 해제 경로를 UI에 하나 두는 것이기도 하다.
  clearLoginBackoff();
  // 응답에는 saved/id만 — 저장한 비밀번호는 되돌려주지 않는다.
  return NextResponse.json({ saved: true, id });
}

export async function DELETE() {
  clearCredentials();
  clearLoginBackoff(); // 자격증명을 지우면 실패 백오프도 초기화.
  return NextResponse.json({ saved: false });
}
