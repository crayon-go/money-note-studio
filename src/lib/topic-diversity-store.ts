import type Database from "better-sqlite3";
import {
  buildRecentDiversityProfile,
  diversityWindowSizes,
  type DiversityBlueprintSnapshot,
  type RecentDiversityProfile,
} from "./topic-diversity";

interface DiversityBlueprintRow {
  category: string;
  entity: string;
  intent: string;
  angle: string;
  situation: string;
  fingerprint: string;
  narrativeArchetype: string;
  titleArchetype: string;
  introArchetype: string;
  structureArchetype: string;
}

function parseObject(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function situationKey(value: string): string {
  const parsed = parseObject(value);
  if (!parsed) return "";
  return JSON.stringify(Object.fromEntries(Object.entries(parsed).sort(([a], [b]) => a.localeCompare(b))));
}

function structureId(value: string): string {
  const parsed = parseObject(value);
  return typeof parsed?.id === "string" ? parsed.id.trim() : "";
}

export function loadRecentDiversitySnapshots(
  conn: Database.Database,
  limit: number
): DiversityBlueprintSnapshot[] {
  const rows = conn.prepare(
    `SELECT t.category,
            ce.normalized_name AS entity,
            tb.intent,
            tb.angle,
            tb.situation,
            tb.fingerprint,
            -- 컬럼 이름은 그대로 experience_archetype이고 담기는 값만 서술 각도로 바뀌었다
            -- (개명에 v4 마이그레이션이 필요하다. topic-universe-store.ts 주석 참고).
            tb.experience_archetype AS narrativeArchetype,
            tb.title_archetype AS titleArchetype,
            tb.intro_archetype AS introArchetype,
            tb.structure_archetype AS structureArchetype
     FROM topic_blueprints tb
     JOIN topics t ON t.id = tb.topic_id
     JOIN content_entities ce ON ce.id = tb.entity_id
     WHERE t.status != 'archived'
     ORDER BY tb.created_at DESC, tb.topic_id DESC
     LIMIT ?`
  ).all(Math.max(0, Math.floor(limit))) as DiversityBlueprintRow[];

  return rows.map((row) => ({
    category: row.category,
    entity: row.entity,
    intent: row.intent,
    angle: row.angle,
    situationKey: situationKey(row.situation),
    fingerprint: row.fingerprint,
    narrativeArchetype: row.narrativeArchetype,
    titleArchetype: row.titleArchetype,
    introArchetype: row.introArchetype,
    structureArchetype: structureId(row.structureArchetype),
  }));
}

export function loadRecentDiversityProfile(
  conn: Database.Database,
  daily: number
): RecentDiversityProfile {
  const records = loadRecentDiversitySnapshots(conn, diversityWindowSizes(daily).long);
  return buildRecentDiversityProfile(records, daily);
}
