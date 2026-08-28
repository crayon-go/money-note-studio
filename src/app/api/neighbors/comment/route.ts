import { runNeighborComments, type NeighborCommentInput } from "@/lib/naver-neighbor-comment";
import { emitProgress, neighborRouteHandlers } from "../_lib/route-factory";
import { boolSetting, intSetting, stringSetting } from "@/lib/settings";
import { DEFAULT_COMMENT_TEMPLATES, parseTemplateList } from "@/lib/neighbor-templates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<NeighborCommentInput, "signal" | "onEvent">>(
  "neighbor-comment",
  (body) => {
    // 문구·정렬·AI 여부·전체 방문은 body를 보지 않고 설정에서 읽는다. 이들은 발송량과
    // 문구 다양성을 직접 정하는 값이라, 브라우저가 보낸 값을 그대로 믿으면 자동실행과
    // 다르게 돈다. 2026-07-31 어뷰징 경고가 정확히 그 경로였다.
    const commentTemplates = parseTemplateList(
      stringSetting("neighbor_comment_templates"),
      DEFAULT_COMMENT_TEMPLATES
    );
    const aiComment = boolSetting("comment_ai_enabled");
    const visitAll = boolSetting("comment_visit_all_enabled");
    if (commentTemplates.length === 0 && !aiComment) {
      return { error: "댓글 문구가 없습니다. 문구를 추가하거나 설정에서 AI 맞춤 댓글을 켜주세요." };
    }
    const sortType = stringSetting("neighbor_comment_sort") === "added" ? "added" as const : "updated" as const;
    return {
      input: {
        sortType,
        visitCount: intSetting("comment_neighbor_per_run"),
        visitAll,
        commentTemplates,
        aiComment,
        headed: Boolean(body.headed),
      },
      detail: { sortType, visitAll, aiComment },
    };
  },
  (input, job, signal) => {
    emitProgress(job, "start", { sortType: input.sortType });
    return runNeighborComments({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
