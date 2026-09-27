import Database from "better-sqlite3";
import fs from "node:fs";
import { dataPath } from "@/lib/data-path";
import { migrateDatabase } from "@/lib/migrations";
import { backfillTopicUniverse } from "@/lib/topic-universe-backfill";
import type { BodyScenePlan } from "./body-shot-plan";
import type { SummaryCardRecord } from "./summary-card";

let _db: Database.Database | null = null;

export function db(): Database.Database {
  if (_db) return _db;
  if (process.env.NODE_ENV === "test" && !process.env.NAVER_BLOG_DATA_DIR) {
    throw new Error("테스트에서는 NAVER_BLOG_DATA_DIR로 격리된 데이터 경로를 지정해야 합니다.");
  }
  const dbPath = dataPath("studio.db");
  fs.mkdirSync(dataPath(), { recursive: true });
  const connection = new Database(dbPath);
  try {
    connection.pragma("journal_mode = WAL");
    connection.pragma("foreign_keys = ON");
    migrateDatabase(connection);
    backfillTopicUniverse(connection);
    _db = connection;
    return connection;
  } catch (error) {
    try {
      connection.close();
    } catch {
      // Preserve the initialization error that made this connection unusable.
    }
    throw error;
  }
}

export type TopicStatus =
  | "queued"
  | "drafting"
  | "thumbnailing"
  | "review"
  | "review_done"
  | "scheduled"
  | "published";

export type PublishSlotKind = "morning" | "afternoon" | "evening";

export type PublishStatus =
  | "pending"
  | "processing"
  | "submitted"
  | "submitted_unverified"
  | "failed";

// 설정은 settings.ts(레지스트리 + 타입 계층)에서 읽는다. 여기 있던 getSettings()는
// 키 2개를 각각 하드코딩한 SELECT였고 기본값·경계가 호출부마다 중복돼 있었다.
// 여기서 재수출하지 않는 이유: settings-store가 db()를 import하므로 순환 import가 된다.
// 호출부는 "./settings"에서 직접 가져온다(intSetting / boolSetting / readSettings).

// 본문 삽입용 이미지. 생성 지시는 참고 기록이며 픽셀 내용의 검증 결과가 아니다.
export interface BodyImage {
  sectionIndex: number; // 대표 -1, 본문 이미지 조각 0 이상
  heading: string; // 조각 표시 이름
  imageUrl: string | null; // /api/drafts/{id}/thumbnails/images/{file} (성공 시)
  status: "done" | "failed";
  error?: string;
  modelUsed?: string;
  fallbackFrom?: string;
  scenePlan?: BodyScenePlan;
  summaryCard?: SummaryCardRecord;
}

export interface BodyImagesPayload {
  images: BodyImage[];
  generatedAt: string;
  sourceKey?: string;
  preparation?: { sourceKey: string; images: BodyImage[]; generatedAt: string };
}
