import { runSearchComments, type SearchCommentInput } from "@/lib/naver-search-comment";
import { emitProgress, neighborRouteHandlers } from "../_lib/route-factory";
import { boolSetting, intSetting, stringSetting } from "@/lib/settings";
import { DEFAULT_COMMENT_TEMPLATES, parseTemplateList } from "@/lib/neighbor-templates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<SearchCommentInput, "signal" | "onEvent">>(
  "neighbor-search-comment",
  (body) => {
    const keyword = String(body.keyword ?? "").trim();
    if (!keyword) return { error: "검색 키워드를 입력해주세요." };
    // 문구도 설정에서 읽는다 — 이웃 댓글과 같은 리스트를 공유한다.
    const commentTemplates = parseTemplateList(
      stringSetting("neighbor_comment_templates"),
      DEFAULT_COMMENT_TEMPLATES
    );
    // 검색 댓글의 AI 여부도 설정에서 읽는다(이웃 댓글과 같은 이유). 검색 댓글은
    // 대상이 이웃이 아니라 스팸 판정 위험이 더 커서 문구 반복이 특히 나쁘다.
    const aiComment = boolSetting("comment_search_ai_enabled");
    if (commentTemplates.length === 0 && !aiComment) {
      return { error: "댓글 문구가 없습니다. 문구를 추가하거나 설정에서 AI 맞춤 댓글을 켜주세요." };
    }
    return {
      input: {
        keyword,
        visitCount: intSetting("comment_search_per_run"),
        commentTemplates,
        aiComment,
        headed: Boolean(body.headed),
      },
      detail: { keyword, aiComment },
    };
  },
  (input, job, signal) => {
    emitProgress(job, "start", { keyword: input.keyword });
    return runSearchComments({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
