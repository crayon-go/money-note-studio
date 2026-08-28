import { runNeighborRequests, type NeighborRequestInput } from "@/lib/naver-neighbor";
import { emitProgress, neighborRouteHandlers } from "../_lib/route-factory";
import { intSetting, stringSetting } from "@/lib/settings";
import { DEFAULT_NEIGHBOR_MESSAGES, parseTemplateList } from "@/lib/neighbor-templates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// 신청 100명 × 간격 수십 초까지 고려해 넉넉히.
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<NeighborRequestInput, "signal" | "onEvent">>(
  "neighbor-request",
  (body) => {
    const keyword = String(body.keyword ?? "").trim();
    if (!keyword) return { error: "검색 키워드를 입력해주세요." };
    // body에서 받는 것은 키워드와 화면 표시 여부뿐이다. 그룹·메시지·개수·간격은 전부
    // 설정에서 읽는다 — 자동실행(`neighbor-auto-run.ts`)은 브라우저를 볼 수 없으므로,
    // 이 값들을 요청 본문에서 받으면 손으로 누른 실행과 자동실행이 다른 그룹·다른 문구로
    // 돈다. 간격에는 레지스트리 하한 10초가 걸려 있다. 이전에는 하한이 없어 0초도
    // 통과했고, 그러면 무작위 추가 시간만 남아 사실상 연속 신청이 된다.
    const limit = intSetting("neighbor_request_per_run");
    const groupName = stringSetting("neighbor_request_group");
    const messages = parseTemplateList(stringSetting("neighbor_request_messages"), DEFAULT_NEIGHBOR_MESSAGES);
    if (!groupName) return { error: "서로이웃 추가 그룹을 먼저 선택해주세요." };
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
