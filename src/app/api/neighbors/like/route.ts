import { runNeighborFeedLikes, type NeighborLikeInput } from "@/lib/naver-neighbor-like";
import { emitProgress, neighborRouteHandlers } from "../_lib/route-factory";
import { intSetting } from "@/lib/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<NeighborLikeInput, "signal" | "onEvent">>(
  "neighbor-feed-like",
  (body) => {
    // 개수의 기본값·경계는 설정 레지스트리에 있다. 여기 있던 `?? 20`은 UI·루틴의
    // 기본값과 따로 살아 있어서 수동 실행과 예약 실행의 수치가 달랐다.
    const targetCount = intSetting("like_feed_per_run");
    return {
      input: { targetCount, headed: Boolean(body.headed) },
      detail: { targetCount },
    };
  },
  (input, job, signal) => {
    emitProgress(job, "start", { targetCount: input.targetCount });
    return runNeighborFeedLikes({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
