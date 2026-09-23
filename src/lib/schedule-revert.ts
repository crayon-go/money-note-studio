// "예약 등록됨"(topic.status='scheduled') 글을 "예약 대기"(review_done)로 되돌린다.
//
// **왜 별도 모듈인가.** 되돌려도 되는 예약과 절대 되돌려선 안 되는 예약을 가르는 규칙이
// 계약이고, 그 판단을 화면·라우트가 각자 하면 한쪽만 틀려도 조용히 사고가 된다.
//
// 되돌리기가 필요한 이유는 두 상태가 화면에서 같은 칸에 앉기 때문이다. 슬롯 배정
// (`scheduler.planAndPersist()`)은 `publish_schedules`에 `pending` 행을 넣으면서 토픽을
// 곧바로 `scheduled`로 올린다 — 네이버에는 아직 아무것도 올라가지 않았는데 섹션 제목은
// "예약 등록됨"이다. 실제로 2026-09-12에 35편이 그 상태로 남아 있었다(네이버 예약 목록에는
// 없고 발행된 마지막 글은 그보다 이틀 전이었다). 그 35편은 다시 "예약 대기"로 내려가야
// `예약 등록` 버튼의 대상이 된다.
//
// **네이버에 이미 올라간 예약은 되돌리지 않는다.** `submitted`·`submitted_unverified`는
// 네이버 예약 목록에 글이 실제로 들어가 있다는 기록이다. 그 행을 지우고 토픽을 내리면
// 네이버는 예정대로 발행하고 스튜디오는 같은 글을 다시 등록해 **같은 글이 두 번 발행된다.**
// 행을 지우는 쪽은 조용히 성공하므로(삭제는 실패하지 않는다) 여기서 막지 않으면 발견 지점이
// 없다. `processing`도 막는다 — 지금 네이버 에디터를 열어 등록하는 중이고, 그 작업이
// 끝나면서 이미 사라진 행을 갱신하려 든다.

import { db } from "./db";
import { logOperation } from "./operation-log";
import { draftImageIntegrityIssues, reviewCompletionIssues } from "./topic-state";
import { currentDraftImageOperation } from "./draft-image-lock";
import { getJob, jobKey } from "./job-registry";
import { SQL_JULIAN_NOW } from "./kst";

/** 되돌리지 못한 이유. 화면이 그대로 보여주므로 사용자가 읽을 문장은 아래 표에 둔다. */
export type RevertSkipReason = "not-found" | "not-scheduled" | "registered" | "in-flight" | "unknown-status";

export const REVERT_SKIP_LABELS: Readonly<Record<RevertSkipReason, string>> = {
  "not-found": "주제를 찾을 수 없습니다.",
  "not-scheduled": "예약 상태가 아닙니다.",
  registered: "네이버에 등록된 예약입니다. 되돌리면 같은 글이 두 번 발행됩니다.",
  "in-flight": "현재 등록·작성·이미지·복구 작업이 실행 중입니다. 작업이 끝난 뒤 다시 확인해 주세요.",
  "unknown-status": "예약 상태를 확인할 수 없어 되돌리지 않았습니다.",
};

export interface RevertSkip {
  topicId: number;
  title: string;
  reason: RevertSkipReason;
}

export interface RevertScheduledResult {
  /** 되돌린 토픽 id. 화면은 이 길이만 세면 된다. */
  reverted: number[];
  skipped: RevertSkip[];
  restored: { id: number; title: string; status: "review" | "review_done"; reasons: string[] }[];
}

interface TopicRow {
  id: number;
  title: string;
  status: string;
  /** 이 토픽의 초안에 걸린 예약 상태들. 초안이 없으면 null. */
  schedule_statuses: string | null;
}

/**
 * 주어진 토픽들을 예약 대기로 되돌린다. 되돌린 토픽의 예약 행(`pending`/`failed`)은 삭제한다.
 *
 * 삭제하는 이유: `publish_schedules.draft_id`에 UNIQUE 제약이 있어서 다음 슬롯 배정이
 * 같은 초안에 새 행을 넣지 못한다(`api/topics/[id]` PATCH도 같은 이유로 지운다). 슬롯 시각은
 * 날짜 기반 결정적 해시라 다시 계산하면 같은 규칙으로 다시 나온다 — 버려도 되는 값이다.
 *
 * 한 건이든 서른다섯 건이든 같은 함수를 지난다. 카드의 되돌리기 버튼과 섹션 머리글의 일괄
 * 되돌리기가 규칙을 따로 갖지 않게 하려는 것이고, 그래서 트랜잭션도 한 번이다(일부만
 * 되돌아간 중간 상태가 남지 않는다).
 */
export async function revertScheduledTopics(topicIds: readonly number[]): Promise<RevertScheduledResult> {
  const conn = db();
  const ids = [...new Set(topicIds)].filter((id) => Number.isSafeInteger(id) && id > 0);
  const result: RevertScheduledResult = { reverted: [], skipped: [], restored: [] };
  if (ids.length === 0) return result;

  const imageChecks = new Map<number, { snapshot: string; reasons: string[] }>();
  const imageSnapshot = (id: number) => conn.prepare(`SELECT d.*, dbi.payload FROM drafts d
    LEFT JOIN draft_body_images dbi ON dbi.draft_id=d.id WHERE d.topic_id=? ORDER BY d.id DESC LIMIT 1`)
    .get(id) as { id: number } | undefined;
  for (const id of ids) {
    const draft = imageSnapshot(id);
    imageChecks.set(id, { snapshot: JSON.stringify(draft) ?? "",
      reasons: draft ? await draftImageIntegrityIssues(draft.id) : ["초안이 없습니다."] });
  }

  const selectTopic = conn.prepare(
    `SELECT t.id, t.title, t.status,
            (SELECT GROUP_CONCAT(ps.status)
               FROM drafts d
               JOIN publish_schedules ps ON ps.draft_id = d.id
              WHERE d.topic_id = t.id) AS schedule_statuses
       FROM topics t
      WHERE t.id = ?`
  );
  const deleteSchedules = conn.prepare(
    `DELETE FROM publish_schedules
      WHERE draft_id IN (SELECT id FROM drafts WHERE topic_id = ?)`
  );
  const updateTopic = conn.prepare(`UPDATE topics SET status = ? WHERE id = ?`);
  const contentHolds: { topicId: number; reasons: string[] }[] = [];

  const targets: number[] = [];
  for (const id of ids) {
    const row = selectTopic.get(id) as TopicRow | undefined;
    if (!row) {
      result.skipped.push({ topicId: id, title: `주제 ${id}`, reason: "not-found" });
      continue;
    }
    if (row.status !== "scheduled") {
      result.skipped.push({ topicId: id, title: row.title, reason: "not-scheduled" });
      continue;
    }
    const statuses = (row.schedule_statuses ?? "").split(",").filter(Boolean);
    if (statuses.some((s) => s === "submitted" || s === "submitted_unverified")) {
      result.skipped.push({ topicId: id, title: row.title, reason: "registered" });
      continue;
    }
    const draftIds = conn.prepare("SELECT id FROM drafts WHERE topic_id=?").all(id) as { id: number }[];
    const activeRecovery = conn.prepare(`SELECT 1 FROM recovery_sessions WHERE topic_id=? AND owner_token IS NOT NULL
      AND status='running' AND julianday(lease_until) > ${SQL_JULIAN_NOW} LIMIT 1`).get(id);
    if (statuses.includes("processing") || getJob(jobKey("draft", id))?.status === "running" || activeRecovery ||
        draftIds.some((draft) => currentDraftImageOperation(draft.id) || getJob(jobKey("thumbnails", draft.id))?.status === "running")) {
      result.skipped.push({ topicId: id, title: row.title, reason: "in-flight" });
      continue;
    }
    if (statuses.length === 0 || statuses.some((status) => status !== "pending" && status !== "failed")) {
      result.skipped.push({ topicId: id, title: row.title, reason: "unknown-status" });
      continue;
    }
    targets.push(id);
  }

  if (targets.length > 0) {
    conn.transaction((list: number[]) => {
      for (const id of list) {
        deleteSchedules.run(id);
        // 예약 시각을 걷어낸 현재 원고를 같은 검토 게이트로 확인한다. 이미지도 빠뜨리지 않는다.
        const checked = imageChecks.get(id)!;
        const reasons = [...new Set([...reviewCompletionIssues(id), ...checked.reasons,
          ...((JSON.stringify(imageSnapshot(id)) ?? "") === checked.snapshot ? [] :
            ["검사 중 원고·이미지가 바뀌었습니다. 다시 확인해 주세요."])])];
        const status = reasons.length > 0 ? "review" : "review_done";
        updateTopic.run(status, id);
        const row = selectTopic.get(id) as TopicRow;
        result.restored.push({ id, title: row.title, status, reasons });
        if (reasons.length > 0) contentHolds.push({ topicId: id, reasons });
      }
    })(targets);
    result.reverted = targets;
  }

  if (result.reverted.length > 0 || result.skipped.length > 0) {
    logOperation({
      kind: "publish",
      // 되돌리기는 사람이 예약을 취소한 것이라 실패가 아니다. 건너뛴 게 섞이면 `warn`으로
      // 남겨 나중에 "왜 그 글은 안 내려갔나"를 이 줄에서 찾을 수 있게 한다.
      status: result.skipped.length > 0 || contentHolds.length > 0 ? "warn" : "success",
      message: `예약 되돌리기: ${result.reverted.length}건${
        result.skipped.length > 0 ? `, 건너뜀 ${result.skipped.length}건` : ""
      }${contentHolds.length > 0 ? `, 확인 보류 ${contentHolds.length}건은 검토 중으로 이동` : ""}`,
      detail: {
        reverted: result.reverted,
        restored: result.restored,
        contentHolds,
        skipped: result.skipped.map((s) => ({ topicId: s.topicId, reason: s.reason })),
      },
    });
  }
  return result;
}
