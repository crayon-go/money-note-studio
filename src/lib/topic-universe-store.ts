import type Database from "better-sqlite3";
import {
  extractBodyIntro,
  normalizeIntroForCompare,
  type RecentTitleIntroSnapshot,
} from "./content-studio";
import { CHARS_PER_PARAGRAPH } from "./section-structure";
import {
  NARRATIVE_ARCHETYPES,
  INTRO_ARCHETYPES,
  STRUCTURE_ARCHETYPES,
  TITLE_ARCHETYPES,
  type EntityCandidate,
  type TopicBlueprintShadow,
} from "./topic-universe";

interface StoredEntitySource {
  sources: string[];
  evidence: string[];
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ko"));
}

function sourceValues(value: EntityCandidate["source"]): string[] {
  return typeof value === "string" ? [value] : value;
}

function parseArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseStoredSource(value: string | null): StoredEntitySource {
  if (!value) return { sources: [], evidence: [] };
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const object = parsed as Partial<StoredEntitySource>;
      return {
        sources: Array.isArray(object.sources) ? object.sources.filter((item): item is string => typeof item === "string") : [],
        evidence: Array.isArray(object.evidence) ? object.evidence.filter((item): item is string => typeof item === "string") : [],
      };
    }
  } catch {
    // Existing rows may contain a single source rather than the merged JSON envelope.
  }
  return { sources: [value], evidence: [] };
}

export function loadRecentArchetypes(conn: Database.Database, limit = 30): string[] {
  // DB 컬럼은 여전히 `experience_archetype`이다 — v2 마이그레이션이 NOT NULL + CHECK로
  // 고정하고 세 validator가 이름으로 참조해 개명에 v4가 필요하다. 담기는 값의 의미만
  // "겪은 경험 유형" → "서술 각도"로 바뀌었다(narrative-archetypes.ts).
  const rows = conn.prepare(
    `SELECT experience_archetype AS narrative, title_archetype AS title,
            intro_archetype AS intro, structure_archetype AS structure
     FROM topic_blueprints
     ORDER BY topic_id DESC, created_at DESC
     LIMIT ?`
  ).all(Math.max(0, Math.floor(limit))) as {
    narrative: string | null;
    title: string | null;
    intro: string | null;
    structure: string | null;
  }[];

  return rows.flatMap((row) => {
    let structure = row.structure?.trim() ?? "";
    if (structure) {
      try {
        const parsed: unknown = JSON.parse(structure);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const value = parsed as { id?: unknown; label?: unknown };
          structure = typeof value.id === "string" ? value.id.trim()
            : typeof value.label === "string" ? value.label.trim()
            : "";
        }
      } catch {
        // Legacy rows may store the structure archetype directly as a string.
      }
    }
    return [row.narrative, row.title, row.intro, structure]
      .map((value) => value?.trim() ?? "")
      .filter(Boolean);
  });
}

export function loadTopicBlueprint(conn: Database.Database, topicId: number): TopicBlueprintShadow | null {
  const row = conn.prepare(
    `SELECT tb.schema_version AS schemaVersion, tb.primary_query AS primaryQuery,
            tb.intent, tb.angle, tb.situation, tb.seasonal_context AS seasonalContext,
            tb.experience_archetype AS narrativeArchetype, tb.title_archetype AS titleArchetype,
            tb.intro_archetype AS introArchetype, tb.structure_archetype AS structureArchetype,
            tb.fingerprint, tb.visual_plan AS visualPlan,
            ce.entity_type AS entityType, ce.canonical_name AS canonicalName,
            ce.normalized_name AS normalizedName, ce.aliases, ce.source
     FROM topic_blueprints tb
     JOIN content_entities ce ON ce.id = tb.entity_id
     WHERE tb.topic_id = ?`
  ).get(topicId) as Record<string, unknown> | undefined;
  if (!row) return null;

  try {
    const parseJson = (value: unknown): unknown => {
      if (typeof value !== "string") throw new Error("invalid JSON column");
      return JSON.parse(value);
    };
    const isNullableStringRecord = (value: unknown): value is Record<string, string | null> =>
      Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
      Object.values(value as Record<string, unknown>).every((item) => item === null || typeof item === "string");
    const aliases = parseJson(row.aliases);
    const storedSource = parseJson(row.source);
    const situation = parseJson(row.situation);
    const seasonalContext = parseJson(row.seasonalContext);
    if (!Array.isArray(aliases) || !aliases.every((value) => typeof value === "string")) return null;
    if (!storedSource || typeof storedSource !== "object" || Array.isArray(storedSource)) return null;
    if (!isNullableStringRecord(situation) || !isNullableStringRecord(seasonalContext)) return null;
    const source = storedSource as Partial<StoredEntitySource>;
    if (!Array.isArray(source.sources) || !source.sources.every((value) => typeof value === "string") ||
        !Array.isArray(source.evidence) || !source.evidence.every((value) => typeof value === "string")) return null;
    const blueprint = {
      schemaVersion: row.schemaVersion,
      primaryQuery: row.primaryQuery,
      entity: {
        entityType: row.entityType,
        canonicalName: row.canonicalName,
        normalizedName: row.normalizedName,
        aliases,
        source: source.sources,
        evidence: source.evidence,
      },
      intent: row.intent,
      angle: row.angle,
      situation,
      seasonalContext,
      narrativeArchetype: row.narrativeArchetype,
      titleArchetype: row.titleArchetype,
      introArchetype: row.introArchetype,
      structureArchetype: parseJson(row.structureArchetype),
      fingerprint: row.fingerprint,
      visualPlan: parseJson(row.visualPlan),
    } as TopicBlueprintShadow;
    assertTopicBlueprint(blueprint);
    assertEntityCandidate(blueprint.entity);
    return blueprint;
  } catch {
    return null;
  }
}

export function loadRecentDraftNarrativeArchetypes(
  conn: Database.Database,
  limit = 30,
  excludeTopicId?: number
): string[] {
  const boundedLimit = Math.max(0, Math.floor(limit));
  const rows = conn.prepare(
    `SELECT tb.experience_archetype AS narrative
     FROM drafts d
     JOIN topic_blueprints tb ON tb.topic_id = d.topic_id
     WHERE (? IS NULL OR d.topic_id <> ?)
       AND trim(tb.experience_archetype) <> ''
     ORDER BY d.generated_at DESC, d.id DESC
     LIMIT ?`
  ).all(excludeTopicId ?? null, excludeTopicId ?? null, boundedLimit) as { narrative: string }[];
  return rows.map((row) => row.narrative.trim()).filter(Boolean);
}

export function loadRecentDraftTitleIntroSnapshots(
  conn: Database.Database,
  limit = 30,
  excludeTopicId?: number
): RecentTitleIntroSnapshot[] {
  const rows = conn.prepare(
    `SELECT d.title, d.body_md AS bodyMd,
            tb.title_archetype AS titleArchetype, tb.intro_archetype AS introArchetype
     FROM drafts d
     LEFT JOIN topic_blueprints tb ON tb.topic_id = d.topic_id
     WHERE d.generated_at IS NOT NULL
       AND d.title IS NOT NULL
       AND d.body_md IS NOT NULL
       AND (? IS NULL OR d.topic_id <> ?)
     ORDER BY d.generated_at DESC, d.updated_at DESC, d.id DESC
     LIMIT ?`
  ).all(
    excludeTopicId ?? null,
    excludeTopicId ?? null,
    Math.max(0, Math.floor(limit)) * 4
  ) as {
    title: string;
    bodyMd: string;
    titleArchetype: string | null;
    introArchetype: string | null;
  }[];

  return rows.flatMap((row) => {
    // `extractBodyIntro()`는 본문이 빈 문자열일 때만 null을 돌려준다(문단 기준으로 잡으므로).
    // 그때는 스냅샷으로 쓸 값이 없어 행을 버리는 게 맞다.
    const intro = extractBodyIntro(row.bodyMd);
    if (intro == null) return [];
    return [{
      title: row.title.trim(),
      intro: normalizeIntroForCompare(intro),
      titleArchetype: row.titleArchetype?.trim() || null,
      introArchetype: row.introArchetype?.trim() || null,
    }];
  }).slice(0, Math.max(0, Math.floor(limit)));
}

export function upsertContentEntity(conn: Database.Database, candidate: EntityCandidate): number {
  assertEntityCandidate(candidate);
  const existing = conn.prepare(
    `SELECT id, aliases, source
     FROM content_entities
     WHERE entity_type = ? AND normalized_name = ?`
  ).get(candidate.entityType, candidate.normalizedName) as { id: number; aliases: string; source: string | null } | undefined;
  const stored = parseStoredSource(existing?.source ?? null);
  const aliases = unique([...(existing ? parseArray(existing.aliases) : []), ...candidate.aliases, candidate.canonicalName]);
  const source = JSON.stringify({
    sources: unique([...stored.sources, ...sourceValues(candidate.source)]),
    evidence: unique([...stored.evidence, ...candidate.evidence]),
  } satisfies StoredEntitySource);

  if (existing) {
    conn.prepare(
      `UPDATE content_entities
       SET canonical_name = ?, aliases = ?, source = ?, last_seen_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(candidate.canonicalName, JSON.stringify(aliases), source, existing.id);
    return existing.id;
  }

  return Number(conn.prepare(
    `INSERT INTO content_entities
       (entity_type, canonical_name, normalized_name, aliases, source)
     VALUES (?, ?, ?, ?, ?)`
  ).run(candidate.entityType, candidate.canonicalName, candidate.normalizedName, JSON.stringify(aliases), source).lastInsertRowid);
}

export function insertTopicBlueprint(
  conn: Database.Database,
  topicId: number,
  blueprint: TopicBlueprintShadow
): void {
  assertTopicBlueprint(blueprint);
  const entityId = upsertContentEntity(conn, blueprint.entity);
  conn.prepare(
    `INSERT INTO topic_blueprints (
       topic_id, entity_id, schema_version, primary_query, intent, angle, situation, seasonal_context,
       experience_archetype, title_archetype, intro_archetype, structure_archetype, fingerprint, visual_plan
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(topic_id) DO UPDATE SET
       entity_id = excluded.entity_id,
       schema_version = excluded.schema_version,
       primary_query = excluded.primary_query,
       intent = excluded.intent,
       angle = excluded.angle,
       situation = excluded.situation,
       seasonal_context = excluded.seasonal_context,
       experience_archetype = excluded.experience_archetype,
       title_archetype = excluded.title_archetype,
       intro_archetype = excluded.intro_archetype,
       structure_archetype = excluded.structure_archetype,
       fingerprint = excluded.fingerprint,
       visual_plan = excluded.visual_plan,
       updated_at = CURRENT_TIMESTAMP`
  ).run(
    topicId,
    entityId,
    blueprint.schemaVersion,
    blueprint.primaryQuery,
    blueprint.intent,
    blueprint.angle,
    JSON.stringify(blueprint.situation),
    JSON.stringify(blueprint.seasonalContext),
    // `experience_archetype` 컬럼(9번째 파라미터)에 서술 각도가 들어간다. 컬럼 이름과 값의
    // 의미가 다른 이유는 위 loadRecentArchetypes 주석 참고.
    blueprint.narrativeArchetype,
    blueprint.titleArchetype,
    blueprint.introArchetype,
    JSON.stringify(blueprint.structureArchetype),
    blueprint.fingerprint,
    JSON.stringify(blueprint.visualPlan)
  );
}

function assertEntityCandidate(candidate: EntityCandidate): void {
  if (!candidate.entityType.trim() || !candidate.canonicalName.trim() || !candidate.normalizedName.trim()) {
    throw new Error("콘텐츠 엔터티의 유형과 이름은 비어 있을 수 없습니다.");
  }
  if (!candidate.aliases.every((alias) => typeof alias === "string" && alias.trim())) {
    throw new Error("콘텐츠 엔터티 aliases는 비어 있지 않은 문자열 배열이어야 합니다.");
  }
}

// Blueprint 무결성 게이트. **여기서 던지면 초안 생성이 통째로 실패한다**(insertTopicBlueprint
// 경로) 또는 blueprint가 null로 떨어진다(loadTopicBlueprint의 catch). 그래서 여기 조건은
// 생성기(topic-universe.ts)가 실제로 만드는 값과 정확히 같아야 한다.
//
// 이전 버전은 H2 4~7개 · 인용구 3~5개 · 마무리 앞 체크리스트 · `## 마무리` · 비마무리 H2마다
// 이미지를 강제했다. 새 골격은 소제목을 쓰지 않아 그 조건 전부가 영구히 거짓이 된다
// (docs/benchmark-finance-blog.md §3-1). 분량·문단·인용 예산 계약으로 교체했다.
function assertTopicBlueprint(blueprint: TopicBlueprintShadow): void {
  const requiredStrings = [
    blueprint.primaryQuery,
    blueprint.intent,
    blueprint.angle,
    blueprint.narrativeArchetype,
    blueprint.titleArchetype,
    blueprint.introArchetype,
    blueprint.structureArchetype.id,
    blueprint.structureArchetype.label,
    blueprint.fingerprint,
  ];
  if (blueprint.schemaVersion !== 1 || requiredStrings.some((value) => !value.trim())) {
    throw new Error("토픽 Blueprint 필수 metadata가 비어 있거나 지원하지 않는 schema version입니다.");
  }
  const structure = blueprint.structureArchetype;
  if (
    !Number.isInteger(structure.stageCount) ||
    !Number.isInteger(structure.targetChars) ||
    !Number.isInteger(structure.quoteBudget) ||
    structure.stageCount < 3 || structure.stageCount > 6 ||
    structure.targetChars < 2400 || structure.targetChars > 3200 ||
    structure.quoteBudget < 0 || structure.quoteBudget > 2
  ) {
    throw new Error("토픽 Blueprint가 전개 단계·분량·인용 예산 계약을 충족하지 않습니다.");
  }
  const sectionPlan = structure.sectionPlan;
  if (sectionPlan) {
    const sections = sectionPlan.sections;
    // 문단 총합이 목표 분량과 맞는지 본다. 계수는 `section-structure.ts`에서 가져온다 —
    // 숫자를 여기 다시 적으면 계수를 올릴 때 이 게이트만 옛 값에 남아, 정상적으로 만든
    // 계획이 계약 위반으로 던져진다. 반올림 오차와 단계 수 하한 보정이 있으므로 ±20% 폭을 준다.
    const totalParagraphs = sections.reduce((sum, section) => sum + section.paragraphCount, 0);
    const expectedParagraphs = Math.round(structure.targetChars / CHARS_PER_PARAGRAPH);
    if (
      sectionPlan.schemaVersion !== 1 ||
      sectionPlan.archetypeId !== structure.id ||
      sectionPlan.narrativeArchetype !== blueprint.narrativeArchetype ||
      !sectionPlan.subject.trim() ||
      !sectionPlan.sourceKey.trim() ||
      sections.length !== structure.stageCount ||
      sections.some((section, index) =>
        section.index !== index ||
        !section.stage.trim() ||
        !section.focus.trim() ||
        !Number.isInteger(section.paragraphCount) || section.paragraphCount < 1 ||
        !Number.isInteger(section.quoteBudget) || section.quoteBudget < 0) ||
      sections.reduce((sum, section) => sum + section.quoteBudget, 0) !== structure.quoteBudget ||
      totalParagraphs < Math.floor(expectedParagraphs * 0.8) ||
      totalParagraphs > Math.ceil(expectedParagraphs * 1.2)
    ) {
      throw new Error("토픽 Blueprint의 전개 단계 계획이 구조 계약과 일치하지 않습니다.");
    }
  }
  const canonicalStructure = STRUCTURE_ARCHETYPES.find((candidate) => candidate.id === structure.id);
  if (
    !NARRATIVE_ARCHETYPES.includes(blueprint.narrativeArchetype as typeof NARRATIVE_ARCHETYPES[number]) ||
    !TITLE_ARCHETYPES.includes(blueprint.titleArchetype as typeof TITLE_ARCHETYPES[number]) ||
    !INTRO_ARCHETYPES.includes(blueprint.introArchetype as typeof INTRO_ARCHETYPES[number]) ||
    !canonicalStructure ||
    canonicalStructure.label !== structure.label ||
    canonicalStructure.stageCount !== structure.stageCount ||
    canonicalStructure.targetChars !== structure.targetChars ||
    canonicalStructure.quoteBudget !== structure.quoteBudget
  ) {
    throw new Error("토픽 Blueprint archetype이 지원 목록에 없습니다.");
  }
  const visual = blueprint.visualPlan;
  const scenes = [visual.representative, ...visual.sceneRolePool];
  const uniqueRoles = new Set(scenes.map((scene) => scene.role)).size;
  const uniqueShotTypes = new Set(scenes.map((scene) => scene.shotType)).size;
  const uniqueSubjects = new Set(scenes.map((scene) => scene.subject)).size;
  const uniqueActions = new Set(scenes.map((scene) => scene.action)).size;
  if (
    !Number.isInteger(visual.expectedBodyImages) ||
    !Number.isInteger(visual.expectedTotalImages) ||
    visual.expectedBodyImages < 3 ||
    visual.expectedTotalImages !== visual.expectedBodyImages + 1 ||
    visual.sceneRolePool.length < visual.expectedBodyImages ||
    !Number.isInteger(visual.diversity.minSceneRoles) ||
    visual.diversity.variedShotTypes !== true ||
    visual.diversity.variedSubjects !== true ||
    visual.diversity.variedActions !== true ||
    uniqueRoles < visual.diversity.minSceneRoles ||
    uniqueShotTypes < Math.min(4, visual.expectedTotalImages) ||
    uniqueSubjects < visual.diversity.minSceneRoles ||
    uniqueActions < visual.diversity.minSceneRoles ||
    scenes.some((scene) => !scene.role.trim() || !scene.shotType.trim() || !scene.subject.trim() || !scene.action.trim())
  ) {
    throw new Error("토픽 Blueprint visual plan이 이미지 수·역할 다양성 계약을 충족하지 않습니다.");
  }
}
