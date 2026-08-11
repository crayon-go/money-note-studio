import { runNeighborRequests, type NeighborRequestInput } from "@/lib/naver-neighbor";
import { emitProgress, neighborRouteHandlers } from "../_lib/route-factory";
import { intSetting } from "@/lib/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// 신청 100명 × 간격 수십 초까지 고려해 넉넉히.
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<NeighborRequestInput, "signal" | "onEvent">>(
  "neighbor-request",
  (body) => {
    const keyword = String(body.keyword ?? "").trim();
    const groupName = String(body.groupName ?? "").trim();
    const messages = (Array.isArray(body.messages) ? body.messages : [])
      .map((m) => String(m).trim())
      .filter(Boolean);
    if (!keyword || !groupName || messages.length === 0) {
      return { error: "keyword, groupName, messages 필수" };
    }
    // 개수·간격은 body를 보지 않는다. 신원(키워드·그룹·메시지)만 요청에서 받고
    // 정책 수치는 설정에서 읽는다 — 수동 실행·루틴·오토파일럿이 같은 값으로 돌아야 한다.
    // 간격에는 레지스트리 하한 10초가 걸려 있다. 이전에는 하한이 없어 0초도 통과했고,
    // 그러면 무작위 추가 시간만 남아 사실상 연속 신청이 된다.
    const limit = intSetting("neighbor_request_per_run");
    return {
      input: {
        keyword,
        limit,
        intervalSeconds: intSetting("neighbor_request_interval_sec"),
        groupName,
        messages,
        headed: Boolean(body.headed),
      },
      detail: { keyword, limit, groupName },
    };
  },
  (input, job, signal) =>
    runNeighborRequests({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) })
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
