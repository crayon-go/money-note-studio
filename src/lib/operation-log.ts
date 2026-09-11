import { db } from "./db";
import { SQL_NOW } from "./kst";

export type OperationKind = "draft" | "images" | "publish" | "neighbor";
export type OperationStatus = "started" | "progress" | "success" | "warn" | "failed" | "cancelled";

export interface OperationLogInput {
  kind: OperationKind;
  status: OperationStatus;
  message: string;
  topicId?: number | null;
  draftId?: number | null;
  scheduleId?: number | null;
  detail?: unknown;
}

export function logOperation(input: OperationLogInput) {
  try {
    db()
      .prepare(
        // `created_at`을 **명시한다.** 표의 DEFAULT는 여전히 `CURRENT_TIMESTAMP`(UTC)이고
        // (v7이 표를 재생성하지 않았다 — migrations.ts의 VERSION_7 주석 참고), 컬럼을 생략하면
        // 그 행만 UTC로 9시간 어긋난다. 크래시도 경고도 없다: 운영 로그 화면이 방금 한 일을
        // 아홉 시간 전으로 보여주고, 다른 표와 나란히 놓으면 사건 순서가 뒤집힌다. 실제로
        // 2026-09-12 되짚기에서 오늘 아침 작업을 전날 밤으로 읽었다.
        `INSERT INTO operation_logs
           (kind, status, message, topic_id, draft_id, schedule_id, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ${SQL_NOW})`
      )
      .run(
        input.kind,
        input.status,
        input.message,
        input.topicId ?? null,
        input.draftId ?? null,
        input.scheduleId ?? null,
        input.detail === undefined ? null : JSON.stringify(input.detail)
      );
  } catch (err) {
    console.warn("[operation-log] write failed", err);
  }
}
