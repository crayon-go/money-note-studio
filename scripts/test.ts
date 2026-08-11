import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { __testPickSlotsForDay } from "../src/lib/scheduler";
import { extractBodyHeadings, mdToHtml, normalizeGeneratedMarkdown, splitBodyByHeadings } from "../src/lib/markdown";
import { buildBodyBlocks } from "../src/lib/naver-worker";
import type { BodyImagesPayload } from "../src/lib/db";
import { db } from "../src/lib/db";
import { buildThumbnailTitleLines } from "../src/lib/thumbnail-overlay";
import { normalizeNaverTags } from "../src/lib/tags";
import { emitFinal, emitProgress, getOrCreateJob, jobKey, removeJob, subscribe, waitForJobFinal } from "../src/lib/job-registry";
import { PATCH as patchTopic } from "../src/app/api/topics/[id]/route";
import { GET as getDraft, PATCH as patchDraft } from "../src/app/api/drafts/[id]/route";
import {
  INTENT_LABELS,
  INTENT_PATTERNS,
  TOPIC_INTENTS,
  inferTopicIntent,
  intentLabel,
  scoreTopicSuggestion,
  selectTopicPortfolio,
} from "../src/lib/topic-strategy";
import { extractBlogSearchTitles, scoreBlogCompetition } from "../src/lib/naver-blog-competition";
import { analyzeDraftQuality, buildTitleCandidates } from "../src/lib/content-quality";
import { SHOT_TYPE_GUIDE, buildBodyImagePrompt, buildRepresentativePrompt } from "../src/lib/thumbnails";
import { loadSceneRoleResolver } from "../src/lib/image-scene-roles";
import { analyzeTemplateRisk, safeCommentTemplates, summarizeTemplateRisks } from "../src/lib/neighbor-template-quality";
import { isAccountLevelCommentBlock, pickCommentTemplate } from "../src/lib/naver-neighbor-comment";
import { normalizePostIdentity, recordLikeHistory } from "../src/lib/neighbor-like-history";
import { hasRecentSearchCommentForBlog, recordCommentAttempt } from "../src/lib/neighbor-comment-attempt-history";
import { getNeighborActivitySummary } from "../src/lib/neighbor-activity-summary";
import { getLatestCreatorAdvisorSnapshot, parseCreatorAdvisorText, saveCreatorAdvisorArticleMetrics, saveCreatorAdvisorDetailSnapshot, saveCreatorAdvisorSnapshot } from "../src/lib/creator-advisor";
import { CREATOR_ADVISOR_CATEGORY } from "../src/lib/creator-advisor-category";
import { getAutopilotConfig, getAutopilotPreview } from "../src/lib/autopilot";
import { publishedTargetOrderSql } from "../src/lib/post-metrics";
import { classifyCluster } from "../src/lib/topic-clusters";
import { scoreInflowKeyword } from "../src/lib/inflow-keyword-opportunities";
import { scoreRelatedPost } from "../src/lib/related-posts";
import { findNearDuplicate } from "../src/lib/topic-dedupe";
import { analyzeImageQuality, scoreImageQualityItem } from "../src/lib/image-quality";
import { dataPath } from "../src/lib/data-path";
import { canTransitionTopicStatus, reviewCompletionIssues } from "../src/lib/topic-state";
import { syncPublishedStatus } from "../src/lib/topics-query";
import {
  currentNaverOperation,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "../src/lib/naver-operation-lock";
import {
  currentDraftImageOperation,
  releaseDraftImageLock,
  tryAcquireDraftImageLock,
} from "../src/lib/draft-image-lock";
import { classifyImageJobResult } from "../src/lib/image-job-result";
import { startPublishJob } from "../src/lib/publish-job";
import { startNeighborJob, recordNeighborRequest, todayRequestCount } from "../src/lib/neighbor-job";
import { runNeighborRequests } from "../src/lib/naver-neighbor";
import { POST as regenerateDraftImage } from "../src/app/api/drafts/[id]/body-images/regenerate/route";
import { DELETE as deleteDraftImages } from "../src/app/api/drafts/[id]/thumbnails/route";
import Database from "better-sqlite3";
import { migrateDatabase } from "../src/lib/migrations";
import { createServer } from "node:http";
import {
  createProjectBackup,
  isLocalServerRunning,
  restoreProjectBackup,
  verifyProjectBackup,
} from "./backup-utils";
import { buildDraftUserPrompt, startDraftGeneration } from "../src/lib/draft-generation";
import {
  CATEGORY_GUIDES,
  CATEGORY_OPTIONS,
  CONTENT_STUDIO_MODEL_ID,
  DRAFT_SYSTEM_PROMPT,
  SUGGEST_CATEGORIES,
  allocateCategoryCounts,
  categoryTheme,
  categoryWeeklyCap,
} from "../src/lib/anthropic";
import { startImageGeneration } from "../src/lib/image-generation";
import { mergePartialImages } from "../src/lib/image-generation";
import { POST as suggestTopics, validCategory } from "../src/app/api/topics/suggest/route";
import { SseParser } from "../src/lib/sse-client";
import { filterTopics, groupBySection, sectionOf, SUGGEST_CATEGORIES as UI_SUGGEST_CATEGORIES } from "../src/app/home/topic-utils";
import { categoryStyle } from "../src/app/home/category-style";
import { publishStepLabel, publishStepPercent } from "../src/app/home/publish-progress";
import type { TopicRow } from "../src/app/home/types";
import {
  ANGLES,
  EXPERIENCE_ARCHETYPES,
  INTRO_ARCHETYPES,
  STRUCTURE_ARCHETYPES,
  STRUCTURE_NAMES,
  TITLE_ARCHETYPES,
  buildTopicBlueprint,
  buildTopicFingerprint,
  candidatePoolTarget,
  discoverEntities,
  normalizeEntityName,
  summarizeBlueprintDiversity,
} from "../src/lib/topic-universe";
import {
  insertTopicBlueprint,
  loadRecentArchetypes,
  loadRecentDraftExperienceArchetypes,
  loadRecentDraftTitleIntroSnapshots,
  loadTopicBlueprint,
  upsertContentEntity,
} from "../src/lib/topic-universe-store";
import {
  EXPERIENCE_INTENT_COMPATIBILITY,
  EXPERIENCE_PROFILES,
  buildExperienceMetadata,
  buildExperiencePrompt,
  getExperienceProfile,
  inspectExperienceComposition,
  isExperienceArchetypeCompatible,
  resolveExperiencePlan,
} from "../src/lib/experience-archetypes";
import { backfillTopicUniverse } from "../src/lib/topic-universe-backfill";
import {
  buildRecentDiversityProfile,
  calculateGenerationTarget,
  diversityWindowSizes,
  scoreCandidateDiversity,
  selectDiverseTopicPortfolio,
  type DiversityBlueprintSnapshot,
  type DiversityCandidate,
} from "../src/lib/topic-diversity";
import { loadRecentDiversityProfile } from "../src/lib/topic-diversity-store";
import {
  INTENT_TERMS,
  assembleCanonicalIntro,
  buildFallbackStudioCandidates,
  createContentStudioSelection,
  extractBodyIntro,
  formulaSignature,
  parseContentStudioXml,
  replaceBodyIntro,
  scoreIntroCandidates,
  scoreTitleCandidates,
  selectContentStudio,
  stripCanonicalGreeting,
  textSimilarity,
  type ContentStudioContext,
} from "../src/lib/content-studio";
// 도메인 어휘는 test-fixtures.ts가 유일한 출처다. 인사말은 거기서 brand.ts를 재수출한다 —
// 테스트가 문구를 다시 적으면 드리프트 감시를 잃는다.
import {
  BLOG_NAME,
  CAPPED_CATEGORY,
  GREETING,
  GREETING_FIRST_LINE,
  GREETING_LAST_LINE,
  GREETING_LINES,
  GREETING_MIDDLE_LINE,
  PERSONA,
  SAMPLE_ARCHETYPES,
  SAMPLE_BODY_MD,
  SAMPLE_CATEGORY,
  SAMPLE_CATEGORY_ALT,
  SAMPLE_CLUSTER,
  SAMPLE_INTENT,
  SAMPLE_KEYWORD,
  SAMPLE_NEWS_TREND_ITEM,
  SAMPLE_TITLE,
  SAMPLE_TREND_ITEM,
  SOURCELESS_BODY_MD,
} from "./test-fixtures";
import {
  buildContentStudioCandidatePrompt,
  generateContentStudioSelection,
} from "../src/lib/content-studio-generation";
import { PHASE_HEADINGS, assembleSectionStructure, buildSectionStructurePrompt } from "../src/lib/section-structure";
import { josa } from "../src/lib/josa";
import {
  isFinanceHeadline,
  newsTitlePhrases,
  parseNewsMentions,
  parseSearchAdVolume,
} from "../src/lib/trends";
import {
  DEFAULT_TREND_DATALAB_GROUPS,
  DEFAULT_TREND_GOOGLE_SEEDS,
  DEFAULT_TREND_NEWS_SEEDS,
  SETTING_DEFS,
  SETTING_GROUP_LABELS,
  SETTING_GROUP_ORDER,
  intRange,
  parseDatalabGroups,
  parseSeedList,
  settingDef,
  visibleSettingDefs,
} from "../src/lib/settings-registry";
import {
  allSettings,
  boolSetting,
  clampToSetting,
  intSetting,
  setSettingChecked,
  setSettingsChecked,
  stringSetting,
} from "../src/lib/settings";
import {
  FINANCE_CALENDAR,
  financeCalendarPromptLines,
  financeCalendarSeeds,
  financeEventsForCategory,
  financeEventsForMonth,
} from "../src/lib/finance-calendar";
import {
  isJunkKeyword,
  isUsableKeyword,
  newsWeight,
  searchAdWeight,
} from "../src/app/api/neighbors/keywords/route";
import { clearNaverCategoryMapCache, resolveNaverCategoryNo } from "../src/lib/naver-categories";
import { DIFFICULTY_LABELS } from "../src/lib/utils";

type TestFn = () => void | Promise<void>;

const tests: { name: string; fn: TestFn }[] = [
  { name: "migrations: creates v1, v2, and v3 in a new file", fn: testMigrationFreshDatabase },
  { name: "migrations: enforces v3 generation choices JSON constraints", fn: testMigrationVersion3Schema },
  { name: "migrations: creates the v2 schema and JSON constraints", fn: testMigrationVersion2Schema },
  { name: "migrations: enforces v2 entity and blueprint relationships", fn: testMigrationVersion2Relationships },
  { name: "migrations: upgrades an unversioned partial database through v3 without data loss", fn: testMigrationLegacyDatabase },
  { name: "migrations: upgrades v2 through v3 without data loss", fn: testMigrationVersion2Upgrade },
  { name: "migrations: is idempotent", fn: testMigrationIdempotence },
  { name: "migrations: rolls back all v1 changes on failure", fn: testMigrationRollback },
  { name: "migrations: rolls back v2 while preserving an existing v1", fn: testMigrationVersion2Rollback },
  { name: "migrations: rolls back v3 while preserving an existing v2", fn: testMigrationVersion3Rollback },
  { name: "migrations: rejects a future schema version", fn: testMigrationFutureVersion },
  { name: "migrations: rejects a version gap", fn: testMigrationVersionGap },
  { name: "migrations: rejects a malformed recorded schema", fn: testMigrationSchemaContract },
  { name: "migrations: validates recorded v2 CHECK and NOT NULL contracts", fn: testMigrationVersion2Contracts },
  { name: "migrations: validates the recorded v3 CHECK contract", fn: testMigrationVersion3Contract },
  { name: "scheduler: skips past slots and keeps 10-minute grid", fn: testSchedulerSlots },
  { name: "markdown: extracts headings and splits intro/body blocks", fn: testMarkdownBlocks },
  { name: "markdown: renders naver-friendly HTML", fn: testMarkdownHtml },
  { name: "markdown: normalizes generated draft markdown", fn: testMarkdownNormalize },
  { name: "thumbnail: creates stable title lines", fn: testThumbnailTitleLines },
  { name: "tags: removes spaces for naver tags", fn: testNaverTags },
  { name: "naver-worker: builds body blocks with image/sticker inserts", fn: testBodyBlocks },
  { name: "naver-publisher: treats required image insertion as blocking", fn: testPublisherImageContract },
  { name: "naver-publisher: dry-run dump detects the representative image", fn: testDryRunRepresentativeDetection },
  { name: "neighbors: daily cap actually stops execution", fn: testNeighborDailyCapStopsExecution },
  { name: "neighbors: handles both group UI branches (existing group / new group)", fn: testNeighborGroupBranches },
  { name: "topics: published patch preserves publish schedule", fn: testPublishedPatchPreservesSchedule },
  { name: "topics: enforces status transition rules", fn: testTopicStatusTransitions },
  { name: "topics: requires quality and representative image for review completion", fn: testReviewCompletionGate },
  { name: "topics: only syncs verified submissions as published", fn: testVerifiedPublishSync },
  { name: "jobs: waitForJobFinal rejects cancelled jobs", fn: testWaitForJobFinalCancelled },
  { name: "jobs: can subscribe without replaying cached progress", fn: testJobSubscribeWithoutReplay },
  { name: "jobs: serializes naver browser operations and releases after failure", fn: testNaverOperationLock },
  { name: "jobs: blocks publish while another naver operation owns the lock", fn: testPublishOperationConflict },
  { name: "images: serializes mutations per draft", fn: testDraftImageLock },
  { name: "images: rejects a regenerate request while the draft is locked", fn: testDraftImageRouteConflict },
  { name: "images: classifies success, partial, and fatal generation results", fn: testImageJobResultClassification },
  { name: "backup: creates and restores a verified sqlite snapshot", fn: testBackupRestoreRoundTrip },
  { name: "backup: uses the configured data directory", fn: testBackupCustomDataDirectory },
  { name: "backup: detects a running local server", fn: testLocalServerDetection },
  { name: "generation: reuses running draft and image jobs", fn: testGenerationJobReuse },
  { name: "generation: rejects invalid draft generation state", fn: testDraftGenerationStateGuard },
  { name: "autopilot: calls generation services without draft/image HTTP", fn: testAutopilotGenerationBoundary },
  { name: "sse-client: parses split, CRLF, and multiline events", fn: testSseClientParser },
  { name: "accessibility: keeps dialog, tabs, and route boundaries", fn: testUiAccessibilityContracts },
  { name: "theme: named spacing keys never shadow the max-w scale", fn: testThemeSpacingNamespace },
  { name: "home: preserves topic grouping and publish progress helpers", fn: testHomePureHelpers },
  { name: "home: keeps extracted modules independent from HomeClient", fn: testHomeModuleBoundaries },
  { name: "session: every naver entry point ensures the login session", fn: testNaverSessionGuardCoverage },
  { name: "brand: blog name and tagline never live in source", fn: testBrandNotHardcoded },
  { name: "topic-strategy: scores data-backed angle without hard dedupe", fn: testTopicStrategyScoring },
  { name: "topics: keeps suggestions inside requested categories", fn: testSuggestionCategoryGuard },
  { name: "topics: rejects excessive suggestion counts before external calls", fn: testSuggestionCountGuard },
  { name: "naver-blog-competition: extracts titles and scores opportunity", fn: testBlogCompetitionScoring },
  { name: "topic-strategy: selects a mixed recommendation portfolio", fn: testTopicPortfolioSelection },
  { name: "categories: allocates suggestion counts and enforces weekly caps", fn: testCategoryAllocation },
  { name: "categories: keeps options, guides, themes, and styles in sync", fn: testCategoryDefinitionsConsistent },
  { name: "content-quality: creates title candidates and quality checks", fn: testContentQuality },
  { name: "content-quality: enforces blueprint and fallback composition contracts", fn: testBlueprintContentQuality },
  { name: "thumbnail: prompt uses body and section context", fn: testImagePrompts },
  { name: "thumbnail: blueprint scene roles reach the body image prompt", fn: testSceneRoleWiring },
  { name: "thumbnail: both image generators resolve scene roles", fn: testSceneRoleConsumersWired },
  { name: "neighbor-template-quality: flags spammy templates", fn: testNeighborTemplateQuality },
  { name: "neighbor-comment: separates account-level blocks from per-blog spam settings", fn: testAccountLevelCommentBlock },
  { name: "neighbor-like-history: normalizes and records like history", fn: testNeighborLikeHistory },
  { name: "likes: already-liked posts are detected by button state, not DB history", fn: testLikeDedupeUsesButtonState },
  { name: "neighbor-comment-attempt-history: records search comment cooldown", fn: testNeighborCommentAttemptHistory },
  { name: "neighbor-activity-summary: aggregates recent activity", fn: testNeighborActivitySummary },
  { name: "creator-advisor: parses snapshot text", fn: testCreatorAdvisorParser },
  { name: "creator-advisor: stores latest snapshot", fn: testCreatorAdvisorStorage },
  { name: "creator-advisor: stores detail snapshot", fn: testCreatorAdvisorDetailStorage },
  { name: "creator-advisor: stores article metrics", fn: testCreatorAdvisorArticleMetricsStorage },
  { name: "autopilot: builds preview", fn: testAutopilotPreview },
  { name: "post-metrics: prioritizes unmeasured targets", fn: testPostMetricsTargetOrder },
  { name: "autopilot: preview exposes metrics coverage", fn: testAutopilotPreviewMetrics },
  { name: "topic-clusters: classifies cluster recommendation", fn: testTopicClusterClassification },
  { name: "inflow-keywords: scores keyword opportunity", fn: testInflowKeywordScoring },
  { name: "related-posts: scores internal link candidates", fn: testRelatedPostScoring },
  { name: "topic-dedupe: blocks near duplicates, allows adjacent topics", fn: testTopicDedupe },
  { name: "image-quality: scores image slots", fn: testImageQuality },
  { name: "topic-universe: discovers and merges open-ended entities", fn: testTopicUniverseDiscovery },
  { name: "topic-universe: fingerprints semantic dimensions", fn: testTopicUniverseFingerprint },
  { name: "topic-universe: maintains archetype and content contracts", fn: testTopicUniverseBlueprintContracts },
  { name: "topic-universe: calculates pool and diversity deterministically", fn: testTopicUniverseDeterminism },
  { name: "section-structure: assembles exact H2, experience, quote, checklist, and image slots", fn: testSectionStructureAssembler },
  { name: "experience-archetypes: covers profiles and resolves deterministic plans", fn: testExperienceArchetypeProfiles },
  { name: "experience-archetypes: builds prompt contracts without mutating input", fn: testExperiencePromptContract },
  { name: "draft-generation: injects the selected experience and blueprint into the pure prompt", fn: testDraftUserPromptContract },
  { name: "draft-generation: connects content studio selection through writer and persistence", fn: testDraftContentStudioSourceContract },
  { name: "draft UI: renders generation choices without adding them to PATCH", fn: testDraftGenerationChoicesUiContract },
  { name: "draft prompt: preserves experience, structure, quote, checklist, and image contracts", fn: testDraftSystemPromptContract },
  { name: "experience-archetypes: inspects good, partial, and absent experiences", fn: testExperienceCompositionInspection },
  { name: "topic-universe-store: merges entities and stores blueprint shadows", fn: testTopicUniverseStore },
  { name: "topic-universe-store: reads valid blueprints and draft experience history", fn: testTopicUniverseReadHelpers },
  { name: "draft route: returns blueprint metadata and keeps PATCH quality context", fn: testDraftRouteExperienceMetadata },
  { name: "topic-universe: backfills existing topics idempotently", fn: testTopicUniverseBackfill },
  { name: "topics: keeps suggestion selection before universe shadow storage", fn: testTopicSuggestionShadowContract },
  { name: "topic-diversity: calculates publication windows and generation targets", fn: testTopicDiversitySizing },
  { name: "topic-diversity: scores recent and batch repetition", fn: testTopicDiversityScoring },
  { name: "topic-diversity: protects baseline while preserving strategy quotas", fn: testTopicDiversityPortfolio },
  { name: "topic-diversity: handles null blueprints deterministically without mutation", fn: testTopicDiversityDeterminism },
  { name: "topic-diversity: diversifies a synthetic candidate pool", fn: testTopicDiversitySyntheticPool },
  { name: "topic-diversity-store: parses snapshots newest-first", fn: testTopicDiversityStore },
  { name: "content-studio: strictly parses bounded candidate XML", fn: testContentStudioParser },
  { name: "content-studio: assembles and replaces the canonical intro", fn: testContentStudioIntroReplacement },
  { name: "content-studio: scores keyword, archetype, repetition, and safety signals", fn: testContentStudioScoring },
  { name: "content-studio: selects deterministically without input mutation", fn: testContentStudioSelection },
  { name: "content-studio: builds usable deterministic fallback choices", fn: testContentStudioFallback },
  { name: "content-studio: keeps rejection diagnostics when the threshold fallback fires", fn: testContentStudioFallbackDiagnostics },
  { name: "content-studio: ranks a natural review above the generic formula", fn: testContentStudioGenericTitleRegression },
  { name: "content-studio: extracts and strips stored intros", fn: testContentStudioIntroExtraction },
  { name: "topic-universe-store: reads recent title and intro snapshots", fn: testRecentTitleIntroSnapshots },
  { name: "content-studio generation: builds the candidate-only prompt contract", fn: testContentStudioGenerationPrompt },
  { name: "content-studio generation: selects injected candidates and falls back on failures", fn: testContentStudioGenerationAdapter },
  { name: "content-studio generation: rethrows aborts", fn: testContentStudioGenerationAbort },
  { name: "trends: extracts finance phrases and walls hanja, noise, and non-finance headlines", fn: testTrendsNewsPhrases },
  { name: "trends: round-trips meta strings that the weighting layer re-reads", fn: testTrendsMetaRoundTrip },
  { name: "trends: stays a pure fetch module without playwright", fn: testTrendsNoPlaywright },
  { name: "neighbor keywords: keeps finance keywords and drops junk", fn: testNeighborKeywordFilters },
  { name: "neighbor keywords: weights search volume and news mentions by band", fn: testNeighborKeywordWeights },
  { name: "finance-calendar: covers every month, category, and carries cautions", fn: testFinanceCalendar },
  { name: "settings-registry: defines defaults, bounds, groups, and parsers", fn: testSettingsRegistryContracts },
  { name: "settings: validates, rejects, and reads every registry key", fn: testSettingsReadWrite },
  { name: "topic-strategy: keeps intent key sets identical across five maps", fn: testTopicIntentKeySets },
  { name: "section-structure: PHASE_HEADINGS covers every structure phase exactly", fn: testPhaseHeadingCoverage },
  { name: "josa: picks particles for every profile axis, heading, and fallback intro", fn: testJosaSelection },
  { name: "brand: keeps the greeting identical across prompt, studio, quality, and publisher", fn: testGreetingSingleSource },
  { name: "categories: resolves all 12 options against a naver category map", fn: testNaverCategoryResolution },
  { name: "neighbors: forbids hardcoded operational numbers in runners and routes", fn: testNeighborNumbersComeFromSettings },
  { name: "ui: difficulty labels stay text, not emoji", fn: testDifficultyLabelsWithoutEmoji },
];

async function main() {
  const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), "naver-blog-test-"));
  process.env.NAVER_BLOG_DATA_DIR = path.join(testRoot, "data");
  const selectedTests = process.env.TEST_FILTER
    ? tests.filter((test) => test.name.includes(process.env.TEST_FILTER!))
    : tests;

  try {
    let passed = 0;
    const failed: string[] = [];
    for (const test of selectedTests) {
      try {
        await test.fn();
        passed++;
        console.log(`✓ ${test.name}`);
      } catch (err) {
        console.error(`✗ ${test.name}`);
        // `TEST_CONTINUE=1`은 도메인 치환처럼 **여러 테스트가 동시에 깨지는 작업**에서
        // 전체 피해 범위를 한 번에 보기 위한 개발용 스위치다. 첫 실패에서 멈추면
        // 고치고 다시 돌리기를 수십 번 반복해야 한다.
        //
        // 다만 여기서 그냥 continue만 하면 **실패해도 종료 코드가 0이 되어** `npm run check`가
        // 초록으로 통과한다. 이 코드베이스에서 가장 위험한 실패 양상(조용한 통과)을
        // 테스트 러너 자신이 만드는 셈이므로, 실패 목록을 모아 끝에서 반드시 던진다.
        if (process.env.TEST_CONTINUE) {
          console.error(String(err).split("\n")[0].slice(0, 300));
          failed.push(test.name);
          continue;
        }
        throw err;
      }
    }
    console.log(`\n${passed}/${selectedTests.length} tests passed`);
    if (failed.length > 0) {
      throw new Error(`${failed.length}개 테스트 실패: ${failed.join(", ")}`);
    }
  } finally {
    db().close();
    await fs.rm(testRoot, { recursive: true, force: true });
  }
}

const MIGRATION_TABLES = [
  "topics",
  "drafts",
  "draft_body_images",
  "trend_cache",
  "publish_schedules",
  "settings",
  "operation_logs",
  "neighbor_comment_history",
  "search_comment_history",
  "neighbor_comment_attempt_history",
  "neighbor_request_history",
  "neighbor_like_history",
  "neighbor_routines",
  "post_metrics",
  "creator_advisor_snapshots",
  "creator_advisor_daily_metrics",
  "creator_advisor_referrer_domains",
  "creator_advisor_trend_keywords",
  "creator_advisor_article_metrics",
  "related_link_usage",
  "search_exposure_checks",
  "keyword_volume_cache",
  "content_entities",
  "topic_blueprints",
] as const;

const VERSION_2_COLUMNS: Record<string, string[]> = {
  content_entities: [
    "id", "entity_type", "canonical_name", "normalized_name", "aliases", "source", "first_seen_at", "last_seen_at",
  ],
  topic_blueprints: [
    "topic_id", "entity_id", "schema_version", "primary_query", "intent", "angle", "situation",
    "seasonal_context", "experience_archetype", "title_archetype", "intro_archetype", "structure_archetype",
    "fingerprint", "visual_plan", "created_at", "updated_at",
  ],
};

const HISTORICAL_COLUMNS: Record<string, string[]> = {
  neighbor_comment_history: ["post_log_no"],
  drafts: ["quality_report", "title_candidates"],
  topics: [
    "topic_source",
    "topic_intent",
    "topic_cluster",
    "topic_strategy",
    "suggestion_score",
    "suggestion_reason",
    "competition_score",
    "competition_summary",
  ],
  publish_schedules: ["related_added_at"],
};

async function testMigrationFreshDatabase() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naver-blog-migration-"));
  const databasePath = path.join(root, "fresh.db");
  const conn = new Database(databasePath);
  try {
    conn.pragma("foreign_keys = ON");
    const recordedVersions: number[] = [];
    migrateDatabase(conn, { beforeRecordVersion: (version) => recordedVersions.push(version) });

    const versions = conn.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all();
    assert.deepEqual(recordedVersions, [1, 2, 3]);
    assert.deepEqual(versions, [
      { version: 1, name: "baseline" },
      { version: 2, name: "content-blueprints" },
      { version: 3, name: "draft-generation-choices" },
    ]);
    const tables = conn
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    assert.equal(tables.length, MIGRATION_TABLES.length + 1);
    assert.deepEqual(
      new Set(tables.map((row) => row.name)),
      new Set([...MIGRATION_TABLES, "schema_migrations"])
    );
    assertHistoricalColumns(conn);
    assert.ok(tableColumnsForTest(conn, "drafts").includes("generation_choices"));

    const indexes = conn
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name LIKE 'idx_%'")
      .all() as { name: string }[];
    assert.equal(indexes.length, 17);
    const setting = conn.prepare("SELECT value FROM settings WHERE key = 'daily_publish_count'").get() as { value: string };
    assert.equal(setting.value, "3");
    assert.ok(tables.some((row) => row.name === "search_exposure_checks"));
    assert.ok(tables.some((row) => row.name === "keyword_volume_cache"));
  } finally {
    conn.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

function testMigrationVersion3Schema() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    const topicId = Number(conn.prepare("INSERT INTO topics (title, category) VALUES ('choices', 'test')").run().lastInsertRowid);
    const insert = conn.prepare("INSERT INTO drafts (topic_id, generation_choices) VALUES (?, ?)");

    insert.run(topicId, '{"title":"selected"}');
    insert.run(topicId, null);
    for (const invalid of ["[]", '"text"', "not-json"]) {
      assert.throws(() => insert.run(topicId, invalid), /CHECK constraint failed|malformed JSON/);
    }
  } finally {
    conn.close();
  }
}

function testMigrationVersion2Schema() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);

    for (const [table, expected] of Object.entries(VERSION_2_COLUMNS)) {
      assert.deepEqual(tableColumnsForTest(conn, table), expected);
    }
    for (const [table, name, columns] of [
      ["content_entities", "idx_content_entities_last_seen", ["last_seen_at"]],
      ["topic_blueprints", "idx_topic_blueprints_entity", ["entity_id"]],
      ["topic_blueprints", "idx_topic_blueprints_fingerprint", ["fingerprint"]],
    ] as const) {
      const index = (conn.prepare(`PRAGMA index_list("${table}")`).all() as { name: string; unique: number }[])
        .find((row) => row.name === name);
      assert.ok(index);
      assert.equal(index.unique, 0);
      assert.deepEqual(
        (conn.prepare(`PRAGMA index_info("${name}")`).all() as { name: string }[]).map((row) => row.name),
        columns
      );
    }

    assert.throws(
      () => conn.prepare("INSERT INTO content_entities (entity_type, canonical_name, normalized_name, aliases) VALUES (?, ?, ?, ?)")
        .run("food", "Apple", "apple", "{}"),
      /CHECK constraint failed/
    );
    assert.throws(
      () => conn.prepare("INSERT INTO content_entities (entity_type, canonical_name, normalized_name) VALUES ('', 'Apple', 'apple')").run(),
      /CHECK constraint failed/
    );
    const entityId = Number(conn.prepare(
      "INSERT INTO content_entities (entity_type, canonical_name, normalized_name) VALUES ('food', 'Apple', 'apple')"
    ).run().lastInsertRowid);
    const topicId = Number(conn.prepare("INSERT INTO topics (title, category) VALUES ('json checks', 'test')").run().lastInsertRowid);
    insertBlueprintFixture(conn, topicId, entityId, "json-check-fingerprint");
    for (const [column, value] of [
      ["situation", "[]"],
      ["seasonal_context", "not-json"],
      ["visual_plan", "1"],
      ["structure_archetype", "[]"],
    ] as const) {
      assert.throws(
        () => conn.prepare(`UPDATE topic_blueprints SET ${column} = ? WHERE topic_id = ?`).run(value, topicId),
        /CHECK constraint failed|malformed JSON/
      );
    }
  } finally {
    conn.close();
  }
}

function testMigrationVersion2Relationships() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    const entityId = Number(conn.prepare(
      "INSERT INTO content_entities (entity_type, canonical_name, normalized_name) VALUES ('food', 'Apple', 'apple')"
    ).run().lastInsertRowid);
    assert.throws(
      () => conn.prepare(
        "INSERT INTO content_entities (entity_type, canonical_name, normalized_name) VALUES ('food', 'Other Apple', 'apple')"
      ).run(),
      /UNIQUE constraint failed/
    );

    const insertTopic = conn.prepare("INSERT INTO topics (title, category) VALUES (?, 'test')");
    const topicIds = ["one", "two", "three", "four"].map((title) => Number(insertTopic.run(title).lastInsertRowid));
    insertBlueprintFixture(conn, topicIds[0], entityId, "same-fingerprint");
    insertBlueprintFixture(conn, topicIds[1], entityId, "same-fingerprint");
    insertBlueprintFixture(conn, topicIds[2], entityId, "other-fingerprint");
    insertBlueprintFixture(conn, topicIds[3], entityId, "fourth-fingerprint");
    assert.throws(() => insertBlueprintFixture(conn, topicIds[0], entityId, "duplicate-topic"), /UNIQUE constraint failed/);
    assert.throws(() => conn.prepare("DELETE FROM content_entities WHERE id = ?").run(entityId), /FOREIGN KEY constraint failed/);

    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicIds[0]);
    assert.equal(
      (conn.prepare("SELECT COUNT(*) AS count FROM topic_blueprints WHERE topic_id = ?").get(topicIds[0]) as { count: number }).count,
      0
    );
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicIds[1]);
    conn.prepare("DELETE FROM topics WHERE id IN (?, ?)").run(topicIds[2], topicIds[3]);
    conn.prepare("DELETE FROM content_entities WHERE id = ?").run(entityId);
  } finally {
    conn.close();
  }
}

function insertBlueprintFixture(
  conn: Database.Database,
  topicId: number,
  entityId: number,
  fingerprint: string
): void {
  conn.prepare(
    `INSERT INTO topic_blueprints (
       topic_id, entity_id, primary_query, intent, angle, situation, seasonal_context,
       experience_archetype, title_archetype, intro_archetype, structure_archetype,
       fingerprint, visual_plan
     ) VALUES (?, ?, 'test query', 'general', 'test angle', '{}', '{}',
       '첫시도', '질문해결형', '구체적장면', '{"id":"structure-1"}', ?, '{"representative":{}}')`
  ).run(topicId, entityId, fingerprint);
}

function testMigrationLegacyDatabase() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    conn.exec(`
      CREATE TABLE topics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        keyword TEXT,
        category TEXT NOT NULL,
        difficulty INTEGER DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'queued',
        sort_order INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        title TEXT,
        body_md TEXT,
        tags TEXT,
        meta_description TEXT,
        tistory_category TEXT,
        generated_at TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE publish_schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        draft_id INTEGER NOT NULL UNIQUE REFERENCES drafts(id) ON DELETE CASCADE,
        scheduled_at TEXT NOT NULL,
        slot_kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        naver_post_url TEXT,
        error_message TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        submitted_at TEXT
      );
      CREATE TABLE neighbor_comment_history (
        blog_id TEXT PRIMARY KEY,
        post_url TEXT NOT NULL,
        post_published_at TEXT NOT NULL,
        comment_text TEXT,
        commented_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO topics (title, category) VALUES ('legacy topic', 'legacy category');
      INSERT INTO drafts (topic_id, title) VALUES (1, 'legacy draft');
      INSERT INTO settings (key, value) VALUES ('daily_publish_count', '7');
    `);

    migrateDatabase(conn);

    assertHistoricalColumns(conn);
    assert.equal((conn.prepare("SELECT title FROM topics WHERE id = 1").get() as { title: string }).title, "legacy topic");
    assert.equal((conn.prepare("SELECT title FROM drafts WHERE id = 1").get() as { title: string }).title, "legacy draft");
    assert.equal((conn.prepare("SELECT value FROM settings WHERE key = 'daily_publish_count'").get() as { value: string }).value, "7");
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 1").get() as { count: number }).count, 1);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 2").get() as { count: number }).count, 1);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 3").get() as { count: number }).count, 1);
    assert.equal((conn.prepare("SELECT generation_choices FROM drafts WHERE id = 1").get() as { generation_choices: string | null }).generation_choices, null);
    assert.equal(tableExistsForTest(conn, "content_entities"), true);
    assert.equal(tableExistsForTest(conn, "topic_blueprints"), true);
  } finally {
    conn.close();
  }
}

function testMigrationVersion2Upgrade() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    downgradeTestDatabaseToVersion2(conn);
    conn.exec(`
      INSERT INTO topics (title, category) VALUES ('v2 topic', 'test');
      INSERT INTO drafts (topic_id, title) VALUES (1, 'v2 draft');
    `);

    migrateDatabase(conn);

    assert.equal((conn.prepare("SELECT title FROM topics WHERE id = 1").get() as { title: string }).title, "v2 topic");
    const draft = conn.prepare("SELECT title, generation_choices FROM drafts WHERE id = 1").get() as {
      title: string;
      generation_choices: string | null;
    };
    assert.deepEqual(draft, { title: "v2 draft", generation_choices: null });
    assert.deepEqual(
      conn.prepare("SELECT version FROM schema_migrations ORDER BY version").all(),
      [{ version: 1 }, { version: 2 }, { version: 3 }]
    );
  } finally {
    conn.close();
  }
}

function testMigrationIdempotence() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    migrateDatabase(conn);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count, 3);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM settings WHERE key = 'daily_publish_count'").get() as { count: number }).count, 1);
  } finally {
    conn.close();
  }
}

function testMigrationVersion2Rollback() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    downgradeTestDatabaseToVersion2(conn);
    conn.exec(`
      DROP TABLE topic_blueprints;
      DROP TABLE content_entities;
      DELETE FROM schema_migrations WHERE version = 2;
    `);

    assert.throws(
      () => migrateDatabase(conn, {
        beforeRecordVersion: (version) => {
          if (version === 2) throw new Error("injected v2 failure");
        },
      }),
      /injected v2 failure/
    );
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 1").get() as { count: number }).count, 1);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 2").get() as { count: number }).count, 0);
    assert.equal(tableExistsForTest(conn, "content_entities"), false);
    assert.equal(tableExistsForTest(conn, "topic_blueprints"), false);
    assert.equal(tableExistsForTest(conn, "topics"), true);
  } finally {
    conn.close();
  }
}

function testMigrationVersion3Rollback() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    downgradeTestDatabaseToVersion2(conn);

    assert.throws(
      () => migrateDatabase(conn, {
        beforeRecordVersion: (version) => {
          if (version === 3) throw new Error("injected v3 failure");
        },
      }),
      /injected v3 failure/
    );
    assert.deepEqual(
      conn.prepare("SELECT version FROM schema_migrations ORDER BY version").all(),
      [{ version: 1 }, { version: 2 }]
    );
    assert.equal(tableColumnsForTest(conn, "drafts").includes("generation_choices"), false);
  } finally {
    conn.close();
  }
}

function testMigrationRollback() {
  const conn = new Database(":memory:");
  try {
    conn.exec(`
      CREATE TABLE topics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        keyword TEXT,
        category TEXT NOT NULL,
        difficulty INTEGER DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'queued',
        sort_order INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO topics (title, category) VALUES ('keep me', 'legacy');
    `);
    assert.throws(
      () => migrateDatabase(conn, { beforeRecordVersion: () => { throw new Error("injected migration failure"); } }),
      /injected migration failure/
    );

    assert.equal(tableExistsForTest(conn, "schema_migrations"), false);
    assert.equal(tableExistsForTest(conn, "drafts"), false);
    assert.equal(tableColumnsForTest(conn, "topics").includes("topic_source"), false);
    assert.equal((conn.prepare("SELECT title FROM topics").get() as { title: string }).title, "keep me");
  } finally {
    conn.close();
  }
}

function testMigrationFutureVersion() {
  const conn = new Database(":memory:");
  try {
    conn.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO schema_migrations (version, name) VALUES (4, 'future');
    `);
    assert.throws(() => migrateDatabase(conn), /미래 데이터베이스 버전.*4/);
    assert.equal(tableExistsForTest(conn, "topics"), false);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count, 1);
  } finally {
    conn.close();
  }
}

function testMigrationVersionGap() {
  const conn = new Database(":memory:");
  try {
    conn.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO schema_migrations (version, name) VALUES (1, 'baseline');
      INSERT INTO schema_migrations (version, name) VALUES (3, 'draft-generation-choices');
    `);
    assert.throws(() => migrateDatabase(conn), /버전 간격.*version 3.*version 2/);
    assert.equal(tableExistsForTest(conn, "topics"), false);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count, 2);
  } finally {
    conn.close();
  }
}

function testMigrationSchemaContract() {
  const conn = new Database(":memory:");
  try {
    migrateDatabase(conn);
    conn.exec("DROP INDEX idx_topics_status; CREATE INDEX idx_topics_status ON topics(title)");
    assert.throws(() => migrateDatabase(conn), /idx_topics_status 인덱스 컬럼 불일치/);
    conn.exec("DROP INDEX idx_topics_status; CREATE UNIQUE INDEX idx_topics_status ON topics(status)");
    assert.throws(() => migrateDatabase(conn), /idx_topics_status UNIQUE 속성 불일치/);
    assert.equal(
      (conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 1").get() as { count: number }).count,
      1
    );
  } finally {
    conn.close();
  }
}

function testMigrationVersion2Contracts() {
  const conn = new Database(":memory:");
  try {
    migrateDatabase(conn);
    conn.pragma("foreign_keys = OFF");
    conn.exec(`
      DROP TABLE topic_blueprints;
      CREATE TABLE topic_blueprints (
        topic_id INTEGER PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
        entity_id INTEGER REFERENCES content_entities(id) ON DELETE RESTRICT,
        schema_version INTEGER,
        primary_query TEXT,
        intent TEXT,
        angle TEXT,
        situation TEXT,
        seasonal_context TEXT,
        experience_archetype TEXT,
        title_archetype TEXT,
        intro_archetype TEXT,
        structure_archetype TEXT,
        fingerprint TEXT,
        visual_plan TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE INDEX idx_topic_blueprints_entity ON topic_blueprints(entity_id);
      CREATE INDEX idx_topic_blueprints_fingerprint ON topic_blueprints(fingerprint);
    `);
    conn.pragma("foreign_keys = ON");
    assert.throws(() => migrateDatabase(conn), /topic_blueprints\.entity_id NOT NULL 계약 누락|entity_id integer not null/);
  } finally {
    conn.close();
  }
}

function testMigrationVersion3Contract() {
  const conn = new Database(":memory:");
  try {
    migrateDatabase(conn);
    downgradeTestDatabaseToVersion2(conn);
    conn.exec(`
      ALTER TABLE drafts ADD COLUMN generation_choices TEXT CHECK (
        generation_choices IS NULL OR (
          json_valid(generation_choices) AND json_type(generation_choices) = 'array'
        )
      );
      INSERT INTO schema_migrations (version, name) VALUES (3, 'draft-generation-choices');
    `);

    assert.throws(() => migrateDatabase(conn), /drafts CHECK 계약 누락.*generation_choices/);
  } finally {
    conn.close();
  }
}

function downgradeTestDatabaseToVersion2(conn: Database.Database): void {
  conn.exec(`
    ALTER TABLE drafts DROP COLUMN generation_choices;
    DELETE FROM schema_migrations WHERE version = 3;
  `);
}

function assertHistoricalColumns(conn: Database.Database): void {
  for (const [table, columns] of Object.entries(HISTORICAL_COLUMNS)) {
    const actual = tableColumnsForTest(conn, table);
    for (const column of columns) assert.ok(actual.includes(column), `${table}.${column} must exist`);
  }
}

function tableColumnsForTest(conn: Database.Database, table: string): string[] {
  return (conn.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name);
}

function tableExistsForTest(conn: Database.Database, table: string): boolean {
  return conn.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) != null;
}

function testSchedulerSlots() {
  const day = new Date(2026, 0, 1, 0, 0, 0, 0);
  const early = new Date(2026, 0, 1, 6, 0, 0, 0);
  const all = __testPickSlotsForDay(day, early, 3, 0, 3);
  assert.equal(all.length, 3);
  for (const slot of all) {
    const d = slot.scheduledAt;
    assert.equal(d.getMinutes() % 10, 0);
    assert.ok(d.getHours() >= 7 && d.getHours() < 21);
  }

  const afternoon = new Date(2026, 0, 1, 13, 0, 0, 0);
  const remaining = __testPickSlotsForDay(day, afternoon, 3, 0, 3);
  assert.equal(remaining.length, 1);
  assert.ok(remaining[0].scheduledAt.getHours() >= 16);
}

function testMarkdownBlocks() {
  const md = [
    "안녕하세요.",
    "",
    "## 첫 번째 소제목",
    "본문입니다.",
    "",
    "## 마무리",
    "정리합니다.",
  ].join("\n");

  const headings = extractBodyHeadings(md);
  assert.equal(headings.length, 2);
  assert.equal(headings[0].sectionIndex, 0);
  assert.equal(headings[1].isClosing, true);
  const closingOnlyLast = extractBodyHeadings("## 정리 전에 확인할 것\n내용\n\n## 마무리\n끝");
  assert.equal(closingOnlyLast[0].isClosing, false);
  assert.equal(closingOnlyLast[1].isClosing, true);

  const blocks = splitBodyByHeadings(md);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].sectionIndex, -1);
  assert.equal(blocks[1].sectionIndex, 0);
  assert.equal(blocks[2].sectionIndex, 1);
}

function testMarkdownHtml() {
  const html = mdToHtml([
    "> 핵심 요약입니다.",
    "",
    "## 중요한 소제목",
    "첫 문장입니다. **두 번째 문장입니다. **",
  ].join("\n"));

  assert.match(html, /blockquote/);
  assert.match(html, /border-left:5px solid #2f8f5b/);
  assert.match(html, /중요한 소제목/);
  assert.match(html, /첫 문장입니다/);
  assert.match(html, /<b style="font-weight:bold;">두 번째 문장입니다\.<\/b>/);
  assert.doesNotMatch(html, /\*\*/);
}

function testMarkdownNormalize() {
  const md = [
    "> 파킹통장은 수시입출금이 되는 예금입니다.",
    "> 금리와 한도를 정리했습니다.",
    "",
    ...GREETING_LINES,
    "",
    "## 파킹통장 금리",
    "한도 안에서는 연 3% 수준이 흔했습니다.",
    "",
    ":::quote",
    "한도 안에서는 연 3% 수준이 흔했습니다.",
    ":::",
    "",
    "**첫째, 비상금 보관에 맞습니다. **",
  ].join("\n");
  const normalized = normalizeGeneratedMarkdown(md);
  assert.ok(normalized.startsWith(GREETING_FIRST_LINE));
  assert.doesNotMatch(normalized, /^>/m);
  assert.doesNotMatch(normalized, /:::quote/);
  assert.match(normalized, /\*\*첫째, 비상금 보관에 맞습니다\.\*\*/);
}

function testThumbnailTitleLines() {
  assert.deepEqual(
    buildThumbnailTitleLines("파킹통장 금리와 이자 지급일, 세금까지 알아봐요"),
    ["파킹통장 금리와", "이자 지급일,", "세금까지 알아봐요"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("청년도약계좌 조건과 신청 방법, 소득 기준 걱정되는 분들께"),
    ["청년도약계좌 조건과", "신청 방법, 소득 기준", "걱정되는 분들께"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("전세대출 금리 고르는 법, 변동형 고정형 비교"),
    ["전세대출 금리", "고르는 법, 변동형", "고정형 비교"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("ISA 계좌 추천, 수수료 낮은 증권사 고르는 법"),
    ["ISA 계좌 추천,", "수수료 낮은", "증권사 고르는 법"]
  );
  // 가운뎃점이 든 긴 어절 — 첫 줄이 목표 길이를 넘겨도 어절을 쪼개지 않는다.
  assert.deepEqual(
    buildThumbnailTitleLines("건강보험 자격득실확인서 발급방법, 인터넷·주민센터 총정리"),
    ["건강보험 자격득실확인서", "발급방법, 인터넷", "주민센터 총정리"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("연말정산 환급금과 신청방법, 놓친 공제 챙겨도 될까"),
    ["연말정산 환급금과", "신청방법, 놓친", "공제 챙겨도 될까"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("은퇴 후 연금, 국민연금만으로 부족할 때 준비하는 법"),
    ["은퇴 후 연금,", "국민연금만으로", "부족할 때 준비하는 법"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("금리 인하기에 예금 만기가 올 때, 갈아타기 판단하는 법"),
    ["금리 인하기에", "예금 만기가 올 때,", "갈아타기 판단하는 법"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("월급 통장 잔액과 이자, 파킹통장 신호일 수 있어요"),
    ["월급 통장 잔액과", "이자, 파킹통장", "신호일 수 있어요"]
  );
  // 쉼표가 없는 짧은 제목 — 어절 단위로만 나뉜다.
  assert.deepEqual(
    buildThumbnailTitleLines("주택담보대출 중도상환 수수료 계산법"),
    ["주택담보대출", "중도상환", "수수료 계산법"]
  );
}

function testNaverTags() {
  assert.deepEqual(
    normalizeNaverTags(["기준금리 인하", "기준금리 전망", "재테크", "#파킹 통장", "재테크"]),
    ["기준금리인하", "기준금리전망", "재테크", "파킹통장"]
  );
}

async function testBodyBlocks() {
  const draftId = 999999;
  const dir = dataPath("thumbnails", String(draftId));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "cover-test.jpg"), "cover");
  await fs.writeFile(path.join(dir, "body-0-test.jpg"), "body0");
  await fs.writeFile(path.join(dir, "body-1-test.jpg"), "body1");

  try {
    const payload: BodyImagesPayload = {
      generatedAt: new Date().toISOString(),
      images: [
        {
          sectionIndex: -1,
          heading: "대표 이미지",
          imageUrl: `/api/drafts/${draftId}/thumbnails/images/cover-test.jpg`,
          status: "done",
        },
        {
          sectionIndex: 0,
          heading: "첫 번째",
          imageUrl: `/api/drafts/${draftId}/thumbnails/images/body-0-test.jpg`,
          status: "done",
        },
        {
          sectionIndex: 1,
          heading: "두 번째",
          imageUrl: `/api/drafts/${draftId}/thumbnails/images/body-1-test.jpg`,
          status: "done",
        },
      ],
    };
    const md = [
      "> 요약 문장입니다.",
      "> 핵심을 먼저 보여줍니다.",
      "",
      ...GREETING_LINES,
      "",
      "## 첫 번째",
      "본문 1입니다.",
      "",
      "## 두 번째",
      "본문 2입니다.",
      "",
      "## 마무리",
      "파킹통장은 내 자금 사정에 맞게 고르는 게 중요합니다.",
      "정리합니다.",
    ].join("\n");

    const blocks = buildBodyBlocks(md, JSON.stringify(payload));
    assert.ok(blocks);
    assert.equal(blocks.length, 5);
    assert.deepEqual(blocks[0].after?.map((x) => x.type), ["sticker", "image"]);
    assert.match(blocks[0].html, /안녕하세요/);
    // 인사말은 작성자가 의도한 3줄 그대로 나가야 한다. splitForNaver가 어절 단위로
    // 재배치하면 블로그 이름이 줄 중간에서 잘린다(이름이 두 어절 이상이면 발생).
    assert.ok(blocks[0].html.includes(GREETING_LAST_LINE));
    assert.ok(blocks[0].html.includes(GREETING_LINES.join("<br>")));
    assert.deepEqual(blocks[1].after?.map((x) => x.type), ["image"]);
    assert.deepEqual(blocks[2].after?.map((x) => x.type), ["image", "sticker"]);
    assert.deepEqual(blocks[3].after?.map((x) => x.type), ["sticker"]);
    assert.match(blocks[4].html, /정리합니다/);

    const middleSummary = buildBodyBlocks([
      ...GREETING_LINES,
      "",
      "## 정리 전에 확인할 것",
      "본문입니다.",
      "",
      "## 마무리",
      "끝입니다.",
    ].join("\n"), JSON.stringify(payload));
    assert.ok(middleSummary?.some((block) => block.after?.some((insert) => insert.type === "image" && insert.filePath.endsWith("body-0-test.jpg"))));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function testPublisherImageContract() {
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/naver-publisher.ts"), "utf8");
  assert.doesNotMatch(source, /triggerImageUpload\(page, ins\.filePath, onStep, imageStep\)\.catch/);
  assert.match(source, /afterCount <= beforeCount/);
  assert.match(source, /이미지 삽입 확인 실패/);
}

// 드라이런 덤프의 대표 이미지 판정 규칙을 고정한다.
// "대표" 버튼은 이미지마다 항상 있고 라벨도 항상 같아서, 존재 여부나 텍스트 매칭으로
// 판정하면 **6장 전부 대표로 읽힌다**(실측). 덤프는 그럴듯하게 나오므로 오류가 없다 —
// 대표 지정을 눈으로 확인하려고 만든 도구가 조용히 무의미해진다.
async function testDryRunRepresentativeDetection() {
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/naver-publisher.ts"), "utf8");
  assert.match(
    source,
    /se-set-rep-image-button[\s\S]{0,200}se-is-selected/,
    "대표 판정이 se-set-rep-image-button의 se-is-selected를 보지 않는다"
  );
  assert.doesNotMatch(
    source,
    /isRep\s*=[\s\S]{0,120}\/대표\//,
    "대표 판정이 텍스트 '대표' 매칭으로 되돌아갔다 — 모든 이미지가 대표로 읽힌다"
  );
  // 덤프·스크린샷은 드라이런 전용이다. 실제 발행 경로에서 돌면 매 발행마다 파일이 쌓이고
  // 스크린샷 실패가 발행 지연으로 번진다.
  assert.match(
    source,
    /if \(input\.stopBeforeFinalSubmit\) \{\s*\n\s*bodyDumpPath = await saveDryRunBodyDump/,
    "본문 덤프가 stopBeforeFinalSubmit 분기 밖에서 실행된다"
  );
}

async function testPublishedPatchPreservesSchedule() {
  const conn = db();
  let topicId: number | null = null;
  try {
    const topic = conn
      .prepare(
        `INSERT INTO topics (title, keyword, category, difficulty, status, sort_order)
         VALUES (?, ?, ?, 1, 'scheduled', 999999)`
      )
      .run("테스트 발행 상태 변경", "테스트키워드", SAMPLE_CATEGORY);
    topicId = Number(topic.lastInsertRowid);

    const draft = conn
      .prepare(
        `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, tistory_category, generated_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(topicId, "테스트 초안", "안녕하세요.", "테스트", "테스트 설명", SAMPLE_CATEGORY);
    const draftId = Number(draft.lastInsertRowid);
    const imageDir = dataPath("thumbnails", String(draftId));
    await fs.mkdir(imageDir, { recursive: true });
    await fs.writeFile(path.join(imageDir, "cover-test.jpg"), "cover");

    conn
      .prepare(
        `INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status, naver_post_url, submitted_at)
         VALUES (?, datetime('now'), 'morning', 'submitted_unverified', ?, datetime('now'))`
      )
      .run(draftId, "https://blog.naver.com/testblog/9999999999");

    const res = await patchTopic(
      new Request(`http://localhost/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "published" }),
      }),
      { params: Promise.resolve({ id: String(topicId) }) }
    );

    assert.equal(res.status, 200);
    const schedule = conn
      .prepare("SELECT status, naver_post_url FROM publish_schedules WHERE draft_id = ?")
      .get(draftId) as { status: string; naver_post_url: string | null } | undefined;

    assert.ok(schedule);
    assert.equal(schedule.status, "submitted");
    assert.equal(schedule.naver_post_url, "https://blog.naver.com/testblog/9999999999");
  } finally {
    if (topicId != null) conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

async function testTopicStatusTransitions() {
  assert.equal(canTransitionTopicStatus("review", "review_done"), true);
  assert.equal(canTransitionTopicStatus("scheduled", "review_done"), true);
  assert.equal(canTransitionTopicStatus("scheduled", "published"), true);
  assert.equal(canTransitionTopicStatus("queued", "published"), false);
  assert.equal(canTransitionTopicStatus("published", "queued"), false);

  const conn = db();
  const topic = conn
    .prepare(
      `INSERT INTO topics (title, keyword, category, difficulty, status)
       VALUES (?, ?, ?, 1, 'queued')`
    )
    .run("비정상 상태 전환", "상태전환", SAMPLE_CATEGORY);
  const topicId = Number(topic.lastInsertRowid);
  try {
    const response = await patchTopic(
      new Request(`http://localhost/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "published" }),
      }),
      { params: Promise.resolve({ id: String(topicId) }) }
    );
    assert.equal(response.status, 409);
    const row = conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string };
    assert.equal(row.status, "queued");
  } finally {
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

async function testReviewCompletionGate() {
  const conn = db();
  let topicId: number | null = null;
  try {
    const topic = conn
      .prepare(
        `INSERT INTO topics (title, keyword, category, difficulty, status)
         VALUES (?, ?, ?, 1, 'review')`
      )
      .run("검토 완료 조건 테스트", "검토조건", SAMPLE_CATEGORY);
    topicId = Number(topic.lastInsertRowid);
    const draft = conn
      .prepare(
        `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, tistory_category, quality_report, generated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(
        topicId,
        "검토 완료 조건 테스트 초안",
        "충분한 본문입니다.",
        "검토조건",
        "검토 조건 설명",
        SAMPLE_CATEGORY,
        JSON.stringify({ overallScore: 55, safetyScore: 70, checks: [{ status: "bad" }] })
      );
    const draftId = Number(draft.lastInsertRowid);
    const reviewImageDir = dataPath("thumbnails", String(draftId));
    await fs.mkdir(reviewImageDir, { recursive: true });
    await fs.writeFile(path.join(reviewImageDir, "cover-test.jpg"), "cover");

    const blocked = await patchTopic(
      new Request(`http://localhost/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "review_done" }),
      }),
      { params: Promise.resolve({ id: String(topicId) }) }
    );
    // 품질·안전 점수는 게이트에서 제외됐다. 낮은 품질이어도 품질 사유로는 막지 않고,
    // 발행이 깨지는 조건(여기서는 대표 이미지 없음)만 막는다.
    assert.equal(blocked.status, 422);
    const blockedBody = await blocked.json() as { reasons?: string[] };
    assert.ok(!blockedBody.reasons?.some((reason) => reason.includes("품질 점수")));
    assert.ok(!blockedBody.reasons?.some((reason) => reason.includes("안전 점수")));
    assert.ok(blockedBody.reasons?.some((reason) => reason.includes("대표 이미지")));

    const payload: BodyImagesPayload = {
      generatedAt: new Date().toISOString(),
      images: [{
        sectionIndex: -1,
        heading: "대표 이미지",
        imageUrl: `/api/drafts/${draftId}/thumbnails/images/cover-test.jpg`,
        status: "done",
      }],
    };
    conn
      .prepare("INSERT INTO draft_body_images (draft_id, payload, generated_at) VALUES (?, ?, datetime('now'))")
      .run(draftId, JSON.stringify(payload));
    assert.deepEqual(reviewCompletionIssues(topicId), []);

    const completed = await patchTopic(
      new Request(`http://localhost/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "review_done" }),
      }),
      { params: Promise.resolve({ id: String(topicId) }) }
    );
    assert.equal(completed.status, 200);
    const row = conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string };
    assert.equal(row.status, "review_done");

    // 품질·안전 점수를 낮춰도 게이트에서 제외됐으므로 review_done 유지가 막히지 않는다.
    conn.prepare("UPDATE drafts SET quality_report = ? WHERE id = ?").run(
      JSON.stringify({ overallScore: 40, safetyScore: 50, checks: [{ status: "bad" }] }),
      draftId
    );
    const sameStateAllowed = await patchTopic(
      new Request(`http://localhost/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "review_done" }),
      }),
      { params: Promise.resolve({ id: String(topicId) }) }
    );
    assert.equal(sameStateAllowed.status, 200);

    const edited = await patchDraft(
      new Request(`http://localhost/api/drafts/${draftId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body_md: "검토 완료 후 변경된 본문" }),
      }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(edited.status, 200);
    assert.equal(
      (conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string }).status,
      "review"
    );

    conn.prepare("UPDATE drafts SET body_md = ?, quality_report = ? WHERE id = ?").run(
      "## 새 본문 섹션\n내용입니다.\n\n## 마무리\n정리합니다.",
      JSON.stringify({ overallScore: 75, safetyScore: 90, checks: [{ status: "good" }] }),
      draftId
    );
    assert.ok(reviewCompletionIssues(topicId).some((reason) => reason.includes("본문 소제목 이미지")));

    conn.prepare("UPDATE topics SET status = 'scheduled' WHERE id = ?").run(topicId);
    const scheduledEdit = await patchDraft(
      new Request(`http://localhost/api/drafts/${draftId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body_md: "예약 후 변경 시도" }),
      }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(scheduledEdit.status, 409);
    const scheduledImages = startImageGeneration(draftId);
    assert.equal(scheduledImages.ok, false);
    if (!scheduledImages.ok) assert.equal(scheduledImages.status, 409);
    const scheduledImageRegeneration = await regenerateDraftImage(
      new Request(`http://localhost/api/drafts/${draftId}/body-images/regenerate?section=-1`, { method: "POST" }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(scheduledImageRegeneration.status, 409);
    const scheduledImageDelete = await deleteDraftImages(
      new Request(`http://localhost/api/drafts/${draftId}/thumbnails`, { method: "DELETE" }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(scheduledImageDelete.status, 409);
  } finally {
    if (topicId != null) conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

function testVerifiedPublishSync() {
  const conn = db();
  const topicIds: number[] = [];
  try {
    for (const scheduleStatus of ["submitted", "submitted_unverified"] as const) {
      const topic = conn
        .prepare(
          `INSERT INTO topics (title, keyword, category, difficulty, status)
           VALUES (?, ?, ?, 1, 'scheduled')`
        )
        .run(`발행 동기화 ${scheduleStatus}`, scheduleStatus, SAMPLE_CATEGORY);
      const topicId = Number(topic.lastInsertRowid);
      topicIds.push(topicId);
      const draft = conn
        .prepare(
          `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, tistory_category, generated_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
        )
        .run(topicId, scheduleStatus, "본문", "태그", "설명", SAMPLE_CATEGORY);
      conn
        .prepare(
          `INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status, submitted_at)
           VALUES (?, datetime('now', '-1 hour'), 'morning', ?, datetime('now', '-2 hour'))`
        )
        .run(Number(draft.lastInsertRowid), scheduleStatus);
    }

    assert.equal(syncPublishedStatus(), 1);
    const statuses = topicIds.map((id) =>
      (conn.prepare("SELECT status FROM topics WHERE id = ?").get(id) as { status: string }).status
    );
    assert.deepEqual(statuses, ["published", "scheduled"]);
  } finally {
    const remove = conn.prepare("DELETE FROM topics WHERE id = ?");
    for (const topicId of topicIds) remove.run(topicId);
  }
}

async function testWaitForJobFinalCancelled() {
  const key = `test:cancel:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const { job } = getOrCreateJob(key, "draft", { abortable: true });
  const waiting = waitForJobFinal(job);
  emitFinal(job, "cancelled", "cancelled", { message: "테스트 취소" });
  await assert.rejects(waiting, /테스트 취소/);
  removeJob(key);
}

function testJobSubscribeWithoutReplay() {
  const key = `test:no-replay:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const { job } = getOrCreateJob(key, "thumbnails");
  const received: string[] = [];
  try {
    emitProgress(job, "image", { sectionIndex: 0 });
    const detach = subscribe(job, (event) => {
      received.push(event.type);
    }, { replay: false });
    assert.deepEqual(received, []);
    emitProgress(job, "image", { sectionIndex: 1 });
    assert.deepEqual(received, ["image"]);
    detach();
  } finally {
    emitFinal(job, "cancelled", "cancelled", { message: "테스트 정리" });
    removeJob(key);
  }
}

async function testNaverOperationLock() {
  const lease = tryAcquireNaverOperation("test-primary", "테스트 작업");
  assert.ok(lease);
  assert.equal(currentNaverOperation()?.owner, "test-primary");
  assert.equal(tryAcquireNaverOperation("test-conflict", "충돌 작업"), null);

  await assert.rejects(
    runWithNaverOperation(lease, async () => {
      const nested = tryAcquireNaverOperation("test-nested", "중첩 작업");
      assert.ok(nested?.reentrant);
      throw new Error("의도한 실패");
    }),
    /의도한 실패/
  );
  assert.equal(currentNaverOperation(), undefined);

  const next = tryAcquireNaverOperation("test-next", "다음 작업");
  assert.ok(next);
  await runWithNaverOperation(next, async () => {});
  assert.equal(currentNaverOperation(), undefined);
}

async function testPublishOperationConflict() {
  const lease = tryAcquireNaverOperation("test-blocker", "테스트 점유 작업");
  assert.ok(lease);
  try {
    const result = startPublishJob();
    assert.equal(result.job, undefined);
    assert.equal(result.conflict, "테스트 점유 작업");
    const neighbor = startNeighborJob("neighbor-feed-like", async () => ({}));
    assert.equal(neighbor.job, undefined);
    assert.equal(neighbor.conflict, "테스트 점유 작업");
  } finally {
    await runWithNaverOperation(lease, async () => {});
  }
}

async function testDraftImageRouteConflict() {
  const conn = db();
  let topicId: number | null = null;
  let lease: ReturnType<typeof tryAcquireDraftImageLock> = null;
  try {
    const topic = conn
      .prepare(
        `INSERT INTO topics (title, keyword, category, difficulty, status)
         VALUES (?, ?, ?, 1, 'review')`
      )
      .run("이미지 잠금 테스트", "이미지잠금", SAMPLE_CATEGORY);
    topicId = Number(topic.lastInsertRowid);
    const draft = conn
      .prepare(
        `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, tistory_category, generated_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(topicId, "이미지 잠금 초안", "## 본문\n내용", "태그", "설명", SAMPLE_CATEGORY);
    const draftId = Number(draft.lastInsertRowid);
    lease = tryAcquireDraftImageLock(draftId, "전체 이미지 생성");
    assert.ok(lease);

    const response = await regenerateDraftImage(
      new Request(`http://localhost/api/drafts/${draftId}/body-images/regenerate?section=-1`, { method: "POST" }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(response.status, 409);
    const body = await response.json() as { error?: string };
    assert.match(body.error ?? "", /전체 이미지 생성/);
  } finally {
    if (lease) releaseDraftImageLock(lease);
    if (topicId != null) conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

function testDraftImageLock() {
  const first = tryAcquireDraftImageLock(1001, "전체 생성");
  const otherDraft = tryAcquireDraftImageLock(1002, "개별 재생성");
  assert.ok(first);
  assert.ok(otherDraft);
  assert.equal(currentDraftImageOperation(1001), "전체 생성");
  assert.equal(tryAcquireDraftImageLock(1001, "개별 재생성"), null);
  releaseDraftImageLock(first);
  const retry = tryAcquireDraftImageLock(1001, "개별 재생성");
  assert.ok(retry);
  releaseDraftImageLock(retry);
  releaseDraftImageLock(otherDraft);
}

function testImageJobResultClassification() {
  const cover = { sectionIndex: -1, heading: "대표", imageUrl: "/cover.jpg", status: "done" as const };
  const body = { sectionIndex: 0, heading: "본문", imageUrl: "/body.jpg", status: "done" as const };
  const failedBody = { sectionIndex: 0, heading: "본문", imageUrl: null, status: "failed" as const };

  assert.equal(classifyImageJobResult([cover, body]).outcome, "success");
  assert.equal(classifyImageJobResult([cover, failedBody]).outcome, "partial");
  assert.equal(classifyImageJobResult([failedBody]).outcome, "error");
  assert.equal(classifyImageJobResult([cover], "generator crashed").outcome, "error");
  assert.deepEqual(mergePartialImages([cover, failedBody], [body]), [cover, body]);
}

async function testBackupRestoreRoundTrip() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naver-blog-backup-test-"));
  const databasePath = path.join(root, "data", "studio.db");
  const backupDir = path.join(root, "backups", "snapshot");
  const safetyBackupDir = path.join(root, "backups", "before-restore");
  await fs.mkdir(path.dirname(databasePath), { recursive: true });
  await fs.mkdir(path.join(root, "data", "thumbnails", "1"), { recursive: true });
  await fs.mkdir(path.join(root, ".playwright-session"), { recursive: true });
  await fs.writeFile(path.join(root, "data", "thumbnails", "1", "cover.jpg"), "original-image");
  await fs.writeFile(path.join(root, "data", "naver-category-map.json"), "{\"version\":1}");
  await fs.writeFile(path.join(root, ".playwright-session", "naver.json"), "{\"session\":true}");

  const source = new Database(databasePath);
  let setupError: unknown;
  try {
    source.pragma("journal_mode = WAL");
    source.pragma("wal_autocheckpoint = 0");
    source.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
    source.prepare("INSERT INTO sample (value) VALUES (?)").run("before-backup");

    const manifest = await createProjectBackup({ root, backupDir });
    assert.equal(manifest.version, 2);
    assert.ok(manifest.files.some((file) => file.path === "data/studio.db" && file.sha256.length === 64));
    assert.equal(manifest.files.some((file) => file.path.endsWith("-wal") || file.path.endsWith("-shm")), false);
    await verifyProjectBackup(backupDir);

    source.prepare("INSERT INTO sample (value) VALUES (?)").run("after-backup");
    await fs.writeFile(path.join(root, "data", "naver-category-map.json"), "{\"version\":2}");
  } catch (error) {
    setupError = error;
  } finally {
    source.close();
  }
  if (setupError) {
    await fs.rm(root, { recursive: true, force: true });
    throw setupError;
  }

  try {
    const restored = await restoreProjectBackup({
      root,
      backupDir,
      safetyBackupDir,
      skipServerCheck: true,
    });
    assert.ok(restored.restored.includes("data/studio.db"));

    const current = new Database(databasePath, { readonly: true });
    const currentRows = current.prepare("SELECT value FROM sample ORDER BY id").all() as { value: string }[];
    current.close();
    assert.deepEqual(currentRows.map((row) => row.value), ["before-backup"]);
    assert.equal(await fs.readFile(path.join(root, "data", "naver-category-map.json"), "utf8"), "{\"version\":1}");

    const safety = new Database(path.join(safetyBackupDir, "data", "studio.db"), { readonly: true });
    const safetyRows = safety.prepare("SELECT value FROM sample ORDER BY id").all() as { value: string }[];
    safety.close();
    assert.deepEqual(safetyRows.map((row) => row.value), ["before-backup", "after-backup"]);

    const sessionPath = path.join(root, ".playwright-session", "naver.json");
    await fs.rm(sessionPath, { force: true });
    const noSessionBackup = path.join(root, "backups", "without-session");
    await createProjectBackup({ root, backupDir: noSessionBackup });
    await fs.mkdir(path.dirname(sessionPath), { recursive: true });
    await fs.writeFile(sessionPath, "{\"stale\":true}");
    await restoreProjectBackup({
      root,
      backupDir: noSessionBackup,
      safetyBackupDir: path.join(root, "backups", "before-missing-session-restore"),
      skipServerCheck: true,
    });
    await assert.rejects(fs.stat(sessionPath), /ENOENT/);

    await fs.appendFile(path.join(backupDir, "data", "studio.db"), "corrupt");
    await assert.rejects(verifyProjectBackup(backupDir), /크기가 일치하지 않습니다|checksum/);

    const legacyDir = path.join(root, "backups", "legacy");
    await fs.mkdir(path.join(legacyDir, "data"), { recursive: true });
    await fs.copyFile(databasePath, path.join(legacyDir, "data", "studio.db"));
    await fs.writeFile(
      path.join(legacyDir, "manifest.json"),
      JSON.stringify({ createdAt: new Date().toISOString(), project: "naver-blog", copied: ["data/studio.db"] })
    );
    assert.equal(await verifyProjectBackup(legacyDir), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testBackupCustomDataDirectory() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naver-blog-custom-data-test-"));
  const defaultData = path.join(root, "data");
  const customData = path.join(root, "custom-data");
  const backupDir = path.join(root, "backups", "custom-data");
  try {
    await fs.mkdir(defaultData, { recursive: true });
    await fs.mkdir(customData, { recursive: true });
    for (const [databasePath, value] of [
      [path.join(defaultData, "studio.db"), "default"],
      [path.join(customData, "studio.db"), "active-before"],
    ] as const) {
      const connection = new Database(databasePath);
      connection.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      connection.prepare("INSERT INTO sample (value) VALUES (?)").run(value);
      connection.close();
    }
    await fs.writeFile(path.join(customData, "naver-category-map.json"), "{\"active\":1}");
    await createProjectBackup({ root, backupDir, dataDir: customData });

    const active = new Database(path.join(customData, "studio.db"));
    active.prepare("UPDATE sample SET value = ?").run("active-after");
    active.close();
    await fs.writeFile(path.join(customData, "naver-category-map.json"), "{\"active\":2}");

    await restoreProjectBackup({
      root,
      backupDir,
      safetyBackupDir: path.join(root, "backups", "before-custom-restore"),
      skipServerCheck: true,
      dataDir: customData,
    });

    const restored = new Database(path.join(customData, "studio.db"), { readonly: true });
    assert.equal((restored.prepare("SELECT value FROM sample").get() as { value: string }).value, "active-before");
    restored.close();
    const untouched = new Database(path.join(defaultData, "studio.db"), { readonly: true });
    assert.equal((untouched.prepare("SELECT value FROM sample").get() as { value: string }).value, "default");
    untouched.close();
    assert.equal(await fs.readFile(path.join(customData, "naver-category-map.json"), "utf8"), "{\"active\":1}");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testLocalServerDetection() {
  const server = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    assert.equal(await isLocalServerRunning(address.port), true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function testGenerationJobReuse() {
  const topicId = 910001;
  const draftId = 910002;
  const draftKey = jobKey("draft", topicId);
  const imageKey = jobKey("thumbnails", draftId);
  const draftJob = getOrCreateJob(draftKey, "draft").job;
  const imageJob = getOrCreateJob(imageKey, "thumbnails").job;
  try {
    const draftResult = startDraftGeneration(topicId);
    assert.ok(draftResult.ok);
    assert.equal(draftResult.created, false);
    assert.equal(draftResult.job, draftJob);

    const imageResult = startImageGeneration(draftId);
    assert.ok(imageResult.ok);
    assert.equal(imageResult.created, false);
    assert.equal(imageResult.job, imageJob);
  } finally {
    emitFinal(draftJob, "cancelled", "cancelled", { message: "테스트 정리" });
    emitFinal(imageJob, "cancelled", "cancelled", { message: "테스트 정리" });
    removeJob(draftKey);
    removeJob(imageKey);
  }
}

function testDraftGenerationStateGuard() {
  const conn = db();
  const topic = conn
    .prepare(
      `INSERT INTO topics (title, keyword, category, difficulty, status)
       VALUES (?, ?, ?, 1, 'review')`
    )
    .run("생성 상태 가드", "생성가드", SAMPLE_CATEGORY);
  const topicId = Number(topic.lastInsertRowid);
  try {
    const result = startDraftGeneration(topicId);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.status, 409);
    const missingImage = startImageGeneration(99999999);
    assert.equal(missingImage.ok, false);
    if (!missingImage.ok) assert.equal(missingImage.status, 404);
  } finally {
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

async function testAutopilotGenerationBoundary() {
  const source = await fs.readFile(path.join(process.cwd(), "src", "lib", "autopilot.ts"), "utf8");
  assert.match(source, /startDraftGeneration\(t\.id\)/);
  assert.match(source, /startImageGeneration\(draft\.id\)/);
  assert.doesNotMatch(source, /selfFetch\(["'`]\/api\/draft\//);
  assert.doesNotMatch(source, /selfFetch\(["'`]\/api\/drafts\/.*thumbnails/);
  assert.doesNotMatch(source, /consumeSse/);
  assert.match(source, /err instanceof GenerationTimeoutError\) return/);
}

function testSseClientParser() {
  const parser = new SseParser();
  assert.deepEqual(parser.push('event: progress\r\ndata: {"done":'), []);
  const first = parser.push('1}\r\n\r\nevent: partial\ndata: {"message":"일부 실패"}\n\n');
  assert.equal(first.length, 2);
  assert.equal(first[0].type, "progress");
  assert.deepEqual(first[0].data, { done: 1 });
  assert.equal(first[1].type, "partial");

  const multiline = parser.push('event: done\ndata: {"total":\ndata: 2}\n\n');
  assert.equal(multiline[0].type, "done");
  assert.deepEqual(multiline[0].data, { total: 2 });

  assert.deepEqual(parser.push('event: error\ndata: {"message":"boom"}'), []);
  const final = parser.finish();
  assert.equal(final[0].type, "error");
  assert.deepEqual(final[0].data, { message: "boom" });
}

async function testUiAccessibilityContracts() {
  const root = process.cwd();
  const [editPage, dialogPrimitive, neighborsPage, sessionControl, errorPage, globalError, loadingPage, notFoundPage, topicCard, regenerateRoute] = await Promise.all([
    fs.readFile(path.join(root, "src/app/edit/[id]/page.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/components/ui/dialog.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/neighbors/page.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/naver-session-control.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/error.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/global-error.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/loading.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/not-found.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/home/topic-card.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/api/drafts/[id]/body-images/regenerate/route.ts"), "utf8"),
  ]);
  // 이미지 확대 보기는 **손으로 만든 오버레이가 아니라** 공용 `Dialog`를 쓴다.
  // 그래서 여기서 `role="dialog"`·`aria-modal`·`Escape` 키 핸들러를 찾으면 안 된다 —
  // 네이티브 `<dialog>` + `showModal()`이 모달 시맨틱·포커스 트랩·Esc·배경 `inert`를
  // 브라우저 쪽에서 준다(손으로 만든 버전엔 `inert`가 없어 키보드로 모달 밖 버튼에
  // 닿을 수 있었다). 계약을 **구현 위치로 옮긴다**: 편집기는 `Dialog`를 쓰고,
  // 모달 시맨틱은 `dialog.tsx`가 책임진다.
  assert.match(editPage, /import \{ Dialog \} from "@\/components\/ui\/dialog"/);
  assert.match(editPage, /<Dialog\s/);
  assert.match(dialogPrimitive, /el\.showModal\(\)/);
  // Esc는 브라우저가 처리하지만 `onClose`로 상태를 되돌려야 다시 열린다.
  assert.match(dialogPrimitive, /onClose=\{onClose\}/);
  assert.match(dialogPrimitive, /aria-labelledby=\{titleId\}/);
  assert.match(neighborsPage, /role="tablist"/);
  assert.match(neighborsPage, /role="tabpanel"/);
  assert.match(neighborsPage, /aria-selected=\{selected\}/);
  assert.match(sessionControl, /htmlFor="naver-credential-id"/);
  assert.match(errorPage, /unstable_retry/);
  // `>`까지 묶지 않는다 — 전역 오류 화면의 `<html>`에는 `className`이 함께 붙는다.
  // 여기서 단정하는 건 **언어 속성이 있다**는 것뿐이다(루트 레이아웃이 죽은 상황이라
  // `lang`을 물려받을 곳이 없어서 직접 붙여야 한다).
  assert.match(globalError, /<html lang="ko"/);
  assert.match(loadingPage, /role="status"/);
  assert.match(notFoundPage, /href="\/"/);
  assert.match(topicCard, /group-focus-within:opacity-100/);
  assert.match(regenerateRoute, /if \(result\.status !== "done"\)/);
  assert.ok(
    regenerateRoute.indexOf('if (result.status !== "done")') < regenerateRoute.indexOf('SELECT payload FROM draft_body_images'),
    "failed regeneration must return before overwriting cached payload"
  );
}

// Tailwind v4의 `--spacing-*`는 단순 변수가 아니라 **네임스페이스**다. `--spacing-md`를
// 정의하면 `p-md`만 생기는 게 아니라 `max-w-md`·`min-w-md`까지 그 값으로 재정의되어
// 기본 `--container-md`(28rem)를 덮는다. 실제로 `--spacing-md: 0.5rem` 때문에
// `max-w-md`가 8px이 되어 `EmptyState` 설명문이 한 글자씩 세로로 흘렀고,
// 오류 화면 3곳의 `max-w-xl`은 16px, 카테고리 셀렉트의 `max-w-xs`는 2px이었다.
// 폭이 조용히 붕괴할 뿐 예외가 없어 빌드·타입 검사에 전혀 걸리지 않는다.
async function testThemeSpacingNamespace() {
  const css = await fs.readFile(path.join(process.cwd(), "src/app/globals.css"), "utf8");
  // `--spacing` 자체(기본 단위 재정의)는 허용하고, 이름이 붙은 파생 키만 막는다.
  const named = css.match(/^\s*--spacing-[a-z0-9-]+\s*:/gim) ?? [];
  assert.deepEqual(named, [], `globals.css가 이름 붙은 --spacing-* 키를 정의한다(max-w 스케일을 덮는다): ${named.join(" ")}`);
}

function testHomePureHelpers() {
  const topic = (id: number, status: TopicRow["status"], category = UI_SUGGEST_CATEGORIES[0]): TopicRow => ({
    id,
    title: `주제 ${id}`,
    keyword: `키워드 ${id}`,
    category,
    difficulty: 1,
    status,
    draft_id: null,
    scheduled_at: null,
    schedule_status: null,
    naver_post_url: null,
    topic_source: null,
    topic_intent: null,
    topic_cluster: null,
    topic_strategy: null,
    suggestion_score: null,
    suggestion_reason: null,
    competition_score: null,
    competition_summary: null,
  });
  const topics = [topic(1, "queued"), topic(2, "review"), topic(3, "archived")];
  const grouped = groupBySection(topics);
  assert.equal(grouped.candidates.length, UI_SUGGEST_CATEGORIES.length);
  assert.deepEqual(grouped.candidates[0].items.map((item) => item.id), [2, 1]);
  assert.equal(sectionOf("archived"), null);
  assert.deepEqual(filterTopics(topics, "키워드 2", "all", "all").map((item) => item.id), [2]);
  assert.equal(publishStepLabel("fill-title"), "제목 입력");
  assert.ok(publishStepPercent("click-final-publish") > publishStepPercent("navigate"));
}

async function testHomeModuleBoundaries() {
  const root = process.cwd();
  const homeDir = path.join(root, "src", "app", "home");
  const files = (await fs.readdir(homeDir)).filter((file) => /\.(ts|tsx)$/.test(file));
  for (const file of files) {
    const source = await fs.readFile(path.join(homeDir, file), "utf8");
    assert.doesNotMatch(source, /from ["'][^"']*home-client["']/, `${file} must not import HomeClient`);
  }
  const homeClient = await fs.readFile(path.join(root, "src", "app", "home-client.tsx"), "utf8");
  assert.match(homeClient, /const creatingRef = useRef/);
  assert.match(homeClient, /const \[publishProgressMap, setPublishProgressMap\]/);
  assert.doesNotMatch(homeClient, /function PublishButton\(/);
  assert.doesNotMatch(homeClient, /function TopicCard\(/);
  const page = await fs.readFile(path.join(root, "src", "app", "page.tsx"), "utf8");
  assert.match(page, /import type \{ TopicRow \} from "\.\/home\/types"/);

  const [publishControl, preflightRoute, draftGeneration, imageGeneration, backupScript] = await Promise.all([
    fs.readFile(path.join(homeDir, "publish-control.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/api/publish/preflight/route.ts"), "utf8"),
    fs.readFile(path.join(root, "src/lib/draft-generation.ts"), "utf8"),
    fs.readFile(path.join(root, "src/lib/image-generation.ts"), "utf8"),
    fs.readFile(path.join(root, "scripts/backup.ts"), "utf8"),
  ]);
  assert.match(publishControl, /pendingScheduleCount/);
  assert.match(preflightRoute, /미처리 예약/);
  assert.ok(
    draftGeneration.indexOf("await llmStream.finalMessage()") < draftGeneration.indexOf('DELETE FROM drafts WHERE topic_id = ?'),
    "old drafts must be deleted only after generation succeeds"
  );
  assert.doesNotMatch(imageGeneration, /DELETE FROM draft_body_images/);
  assert.match(backupScript, /\^\\d\{8\}-\\d\{6\}\$/);
}

// 네이버를 조작하는 모든 진입점이 `ensureNaverSession()`을 거치는지 확인한다.
//
// 왜 소스 텍스트 검사인가: 세션 만료는 **예외로 나타나지 않는 경우가 있다.** 만료된
// 쿠키로 Creator Advisor를 긁으면 로그인 페이지가 200으로 돌아와 "유입 0건"이 되고,
// 성과 수집은 글 500개를 순회하며 전부 실패로 기록한다. 즉 보증이 빠진 경로는 크래시가
// 아니라 "지표가 0인 정상 응답"으로 보인다 — 런타임 테스트로는 잡히지 않는 종류다.
//
// 새 진입점을 추가하면서 이걸 빼먹는 걸 막는 게 목적이라, 목록을 여기 명시해 둔다.
async function testNaverSessionGuardCoverage() {
  const root = process.cwd();
  // [파일, 이유] — 브라우저를 띄우거나 세션 쿠키로 네이버를 조회하는 진입점.
  const entries: Array<[string, string]> = [
    ["src/lib/publish-job.ts", "발행 job"],
    ["src/lib/neighbor-job.ts", "이웃 자동화 job(라우트 5개가 이걸 지난다)"],
    ["src/lib/naver-worker.ts", "예약 발행 워커"],
    ["src/app/api/publish/preflight/route.ts", "발행 사전 점검"],
    ["src/app/api/metrics/collect/route.ts", "성과 수집(수동)"],
    ["src/app/api/metrics/creator-advisor/route.ts", "Creator Advisor 수집(수동)"],
    ["src/lib/metrics-collect-ticker.ts", "성과 자동 수집(만료 시 사후 재시도)"],
    ["scripts/naver-publish.ts", "발행 CLI"],
    ["scripts/naver-collect-categories.ts", "카테고리 수집 CLI"],
  ];
  for (const [rel, why] of entries) {
    const source = await fs.readFile(path.join(root, rel), "utf8");
    assert.match(
      source,
      /ensureNaverSession/,
      `${rel}(${why})에 ensureNaverSession이 없다 — 세션 만료가 조용한 0건/전건 실패로 나타난다`
    );
  }

  // 발행 CLI가 파일 존재 여부만 보고 "세션 ok"로 통과하던 회귀를 막는다.
  // 만료된 naver.json도 파일은 남아 있어서, 존재 검사는 통과시키고 30초 뒤
  // `lastStep: "navigate"`로 실패했다(실측).
  const publishCli = await fs.readFile(path.join(root, "scripts/naver-publish.ts"), "utf8");
  assert.ok(
    publishCli.indexOf("ensureNaverSession") < publishCli.indexOf("publishToNaver("),
    "발행 CLI가 publishToNaver 이전에 세션을 보증하지 않는다"
  );
  // --check-only는 브라우저를 띄우지 않는다는 계약이 있다. 그 분기에서만 파일 검사를 쓴다.
  assert.match(
    publishCli,
    /if \(args\.checkOnly\) \{[\s\S]{0,400}?existsSync/,
    "--check-only 분기가 파일 존재 검사를 쓰지 않는다(브라우저를 띄우면 계약 위반)"
  );

  // 자동 로그인의 안전 가드 3개. 하나라도 사라지면 봇 감지/계정 잠금 위험이 올라간다.
  const autoLogin = await fs.readFile(path.join(root, "src/lib/naver-auto-login.ts"), "utf8");
  assert.match(autoLogin, /MAX_CONSECUTIVE_FAILURES\s*=\s*\d+/, "연속 실패 상한이 없다 — 계정 잠금 위험");
  assert.match(autoLogin, /hasCaptcha/, "캡차 감지가 없다 — 봇이 못 푸는 화면을 성공으로 오판한다");
  assert.match(autoLogin, /waitForTimeout\(jitter\)/, "글자당 지연(humanType)이 없다 — 자동 입력 패턴이 그대로 드러난다");
  // 캡차/2FA를 감지했는데 통과시키면 가드가 무의미해진다.
  assert.match(
    autoLogin,
    /if \(info\.hasCaptcha\) \{\s*\n\s*return \{ ok: false/,
    "캡차 감지 후 실패로 반환하지 않는다"
  );
}

// `.env.local`에서 브랜드 문구 두 개만 뽑는다. 다른 키(API 키·토큰)는 읽지 않는다 —
// 테스트가 자격증명을 메모리에 올릴 이유가 없고, 실패 메시지에 실려 나갈 위험만 늘어난다.
async function readEnvLocal(): Promise<string[]> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(process.cwd(), ".env.local"), "utf8");
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of raw.split("\n")) {
    const match = /^\s*(NEXT_PUBLIC_BLOG_NAME|NEXT_PUBLIC_BLOG_TAGLINE)\s*=\s*(.*)$/.exec(line);
    if (match) out.push(match[2].trim().replace(/^["']|["']$/g, ""));
  }
  return out;
}

// 브랜드 문구(블로그 이름·태그라인)가 코드에 하드코딩되지 않았는지 확인한다.
//
// 저장소를 공개할 예정이라 계정을 특정하는 문자열을 남기지 않는다. 컴파일·테스트가
// 전부 통과하는 종류의 누출이므로(문자열은 잘 동작한다) 텍스트 검사로만 잡힌다.
async function testBrandNotHardcoded() {
  const root = process.cwd();
  const brand = await fs.readFile(path.join(root, "src/lib/brand.ts"), "utf8");
  // 값은 env에서만 온다. NEXT_PUBLIC_ 접두사가 필수 — 없으면 클라이언트 번들에서
  // 빈 문자열이 되어 **헤더의 블로그 이름만** 조용히 사라진다(서버는 정상).
  assert.match(brand, /process\.env\.NEXT_PUBLIC_BLOG_NAME/, "블로그 이름이 env에서 오지 않는다");
  assert.match(brand, /process\.env\.NEXT_PUBLIC_BLOG_TAGLINE/, "태그라인이 env에서 오지 않는다");
  assert.match(brand, /assertBrandConfigured/, "폴백 문구가 그대로 발행되는 것을 막는 가드가 없다");

  // 실제 운영 값이 소스·문서에 남아 있지 않은지. 값을 env에서 읽어 비교하므로
  // 이 테스트 자체에도 문구가 박히지 않는다(블로그 이름을 바꿔도 테스트는 계속 유효하다).
  //
  // **`.env.local`을 직접 읽는다** — `npm run test`는 `--env-file`을 붙이지 않아
  // process.env에 값이 없다. process.env만 보면 검사 대상이 0개가 되어 이 테스트가
  // 항상 통과하는데, 실패해야 할 때 통과하는 테스트는 없는 것보다 나쁘다
  // (하드코딩을 막으려고 만든 테스트가 조용히 아무것도 막지 않게 된다).
  const secrets = [...(await readEnvLocal()), process.env.NEXT_PUBLIC_BLOG_NAME, process.env.NEXT_PUBLIC_BLOG_TAGLINE]
    .map((v) => v?.trim())
    .filter((v): v is string => Boolean(v && v.length >= 4));
  // .env.local이 없는 환경(신규 클론·CI)에서는 비교할 실제 값이 없다. 위쪽 구조 단정
  // 3개는 이미 통과했으므로 여기서 끝낸다.
  if (secrets.length === 0) return;

  const scanDirs = ["src", "scripts", "docs", "design-system"];
  const scanFiles = ["README.md", "AGENTS.md", "CLAUDE.md", "package.json"];
  const targets: string[] = [...scanFiles];
  const walk = async (dir: string) => {
    for (const entry of await fs.readdir(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(rel);
      else if (/\.(ts|tsx|css|md|json)$/.test(entry.name)) targets.push(rel);
    }
  };
  for (const dir of scanDirs) await walk(dir);

  for (const rel of targets) {
    const source = await fs.readFile(path.join(root, rel), "utf8").catch(() => "");
    for (const secret of secrets) {
      assert.ok(
        !source.includes(secret),
        `${rel}에 브랜드 문구가 하드코딩돼 있다 — env(brand.ts)를 거치게 하거나 문구를 지워라`
      );
    }
  }
}

function testTopicStrategyScoring() {
  // 의도 분류는 **패턴 순서에 민감하다.** `INTENT_PATTERNS`는 첫 매칭에서 멈추므로,
  // 위험 신호가 섞인 제목은 다른 의도 낱말이 있어도 `risk`로 간다 — 금융에서는 이게
  // 맞는 우선순위다(손실 가능성을 언급한 글은 주의 성격이 앞선다).
  assert.equal(inferTopicIntent("전세 사기 피해야 할 함정과 주의사항", "전세 사기"), "risk");
  assert.equal(inferTopicIntent("청약 자격 조건과 가점 계산", "청약 자격"), "eligibility");
  assert.equal(inferTopicIntent("연금저축 신청 방법과 서류", "연금저축 신청방법"), "how_to");
  // 어느 패턴에도 안 걸리면 폴백. `benefit`이 `INTENT_PATTERNS` 맨 끝이라 여기까지 온다.
  assert.equal(inferTopicIntent("돈 이야기", null), "general");

  const result = scoreTopicSuggestion({
    title: SAMPLE_TITLE,
    keyword: SAMPLE_KEYWORD,
    category: SAMPLE_CATEGORY_ALT,
    rationale: "자동완성에서 비교 의도가 확인됨",
    trends: [SAMPLE_TREND_ITEM],
    longtails: ["파킹통장 금리", "파킹통장 한도", "파킹통장 이자"],
    // **제목과 겹치지 않는 성과 키워드를 일부러 고른다.** 겹치면 `classifyTopicStrategy()`가
    // `performance`를 먼저 반환해(그게 맨 앞 분기다) 트렌드 경로를 못 본다. 성과 확장은
    // 아래에서 따로 단정한다.
    topKeywords: [{ keyword: "청약 가점", posts: 1, avgSympathy: 5, avgComment: 1 }],
    existing: [
      { title: "파킹통장 한도 확인하고 나눠 넣은 기록", keyword: "파킹통장 한도", category: SAMPLE_CATEGORY_ALT },
    ],
    competition: { opportunityScore: 62, summary: "경쟁 보통: 상위 10개 중 키워드일치 2, 의도일치 1" },
  });

  assert.equal(result.intent, SAMPLE_INTENT);
  assert.equal(result.cluster, SAMPLE_CLUSTER);
  assert.equal(result.strategy, "trend");
  assert.match(result.source, /autocomplete/);
  assert.ok(result.score >= 70);

  // 성과 키워드가 제목과 겹치면 전략이 `performance`로 승격된다 — 이미 조회수가 확인된
  // 키워드를 확장하는 편이 새 트렌드를 쫓는 것보다 확실하다는 판단이 코드에 있다.
  const expansion = scoreTopicSuggestion({
    title: SAMPLE_TITLE,
    keyword: SAMPLE_KEYWORD,
    category: SAMPLE_CATEGORY_ALT,
    trends: [SAMPLE_TREND_ITEM],
    longtails: [],
    topKeywords: [{ keyword: SAMPLE_KEYWORD, posts: 3, avgSympathy: 6, avgComment: 2 }],
    existing: [],
    competition: null,
  });
  assert.equal(expansion.strategy, "performance");
  assert.match(expansion.source, /performance/);

  // 아무 신호도 없으면 상시검색형으로 떨어진다(폴백). `source`는 "llm"이 된다 —
  // 추천 근거가 LLM 판단뿐이라는 뜻이라 대시보드에서 구분이 필요하다.
  const bare = scoreTopicSuggestion({
    title: "돈 이야기",
    keyword: null,
    category: SAMPLE_CATEGORY,
    trends: [],
    longtails: [],
    topKeywords: [],
    existing: [],
    competition: null,
  });
  assert.equal(bare.strategy, "evergreen");
  assert.equal(bare.source, "llm");

  // 반복피로도 — 같은 카테고리·클러스터·의도가 이미 있으면 점수를 깎는다. 금융에서 이게
  // 중요한 이유: "파킹통장 금리 비교"류 제목은 조건만 바꿔 무한히 만들 수 있어서
  // 감점이 없으면 추천이 한 클러스터로 수렴한다.
  const fatigued = scoreTopicSuggestion({
    title: SAMPLE_TITLE,
    keyword: SAMPLE_KEYWORD,
    category: SAMPLE_CATEGORY_ALT,
    trends: [SAMPLE_TREND_ITEM],
    longtails: [],
    topKeywords: [],
    existing: [
      { title: "파킹통장 금리 비교해본 결과", keyword: SAMPLE_KEYWORD, category: SAMPLE_CATEGORY_ALT },
      { title: "파킹통장 어디가 나은지 비교", keyword: "파킹통장 비교", category: SAMPLE_CATEGORY_ALT },
    ],
    competition: null,
  });
  assert.ok(fatigued.score < bare.score + 20, "같은 클러스터·의도가 쌓이면 점수가 깎여야 한다");
  assert.match(fatigued.reason, /반복피로도/);
}

function testSuggestionCategoryGuard() {
  const requested = [SAMPLE_CATEGORY];
  assert.equal(validCategory(SAMPLE_CATEGORY, requested), requested[0]);
  // 요청하지 않은 카테고리는 조용히 요청 목록 안으로 끌어온다 — LLM이 옆 카테고리를
  // 골라도 추천이 버려지지 않게 하는 것이 의도다.
  assert.equal(validCategory(SAMPLE_CATEGORY_ALT, requested), requested[0]);
  assert.equal(validCategory("알 수 없는 카테고리", requested), requested[0]);
}

async function testSuggestionCountGuard() {
  const response = await suggestTopics(new Request("http://localhost/api/topics/suggest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ count: 11 }),
  }));
  assert.equal(response.status, 400);
}

function testBlogCompetitionScoring() {
  const html = [
    '<a class="title_link">파킹통장 금리 비교 정리</a>',
    '<a class="title_link">파킹통장 이자 지급일 확인하는 법</a>',
    '<a class="title_link">파킹통장 한도 넘으면 어떻게 될까</a>',
    '{"source":"네이버 블로그","title":"<mark>파킹통장</mark> 우대 조건 팁","titleHref":"https://blog.naver.com/a/1"}',
  ].join("\n");
  const titles = extractBlogSearchTitles(html);
  assert.deepEqual(titles, [
    "파킹통장 금리 비교 정리",
    "파킹통장 이자 지급일 확인하는 법",
    "파킹통장 한도 넘으면 어떻게 될까",
    "파킹통장 우대 조건 팁",
  ]);

  const result = scoreBlogCompetition({
    query: "파킹통장 이자 지급일",
    title: "파킹통장 이자 지급일 확인하는 법",
    keyword: "파킹통장 이자 지급일",
    titles,
  });
  assert.ok(result.opportunityScore < 65);
  assert.match(result.summary, /경쟁/);
}

function testTopicPortfolioSelection() {
  const items = [
    { category: "A", strategy: "trend" as const, score: 80, id: "trend" },
    { category: "A", strategy: "longtail" as const, score: 75, id: "longtail" },
    { category: "A", strategy: "evergreen" as const, score: 70, id: "evergreen" },
    { category: "A", strategy: "trend" as const, score: 95, id: "trend2" },
  ];
  const picked = selectTopicPortfolio(items, 3);
  assert.equal(picked.length, 3);
  assert.ok(picked.some((item) => item.strategy === "trend"));
  assert.ok(new Set(picked.map((item) => item.strategy)).size >= 2);

  // 카테고리별 차등 배분(Record) — 카테고리마다 다른 몫을 적용한다.
  const mixed = [
    ...items,
    { category: "B", strategy: "trend" as const, score: 90, id: "b-trend" },
    { category: "B", strategy: "longtail" as const, score: 60, id: "b-longtail" },
  ];
  const perCategory = selectTopicPortfolio(mixed, { A: 2, B: 1 });
  assert.equal(perCategory.filter((item) => item.category === "A").length, 2);
  assert.equal(perCategory.filter((item) => item.category === "B").length, 1);
  // 배분에 없는 카테고리는 0으로 취급해 아무것도 뽑지 않는다.
  assert.equal(selectTopicPortfolio(mixed, { A: 1 }).length, 1);
}

// 카테고리별 배분 — 가중치로 몫이 정해지고, 상한 카테고리는 주 N건으로 묶인다.
function testCategoryAllocation() {
  const alloc = allocateCategoryCounts([...SUGGEST_CATEGORIES], 3);
  // **12개 가중치가 전부 1.0인 게 지금 맞는 상태다.** 이 블로그는 발행 이력이 없어서
  // 성과 데이터가 없고, 앞선 건강 블로그의 실측치를 옮겨오면 다른 도메인의 조회수를
  // 근거로 이 블로그의 발행량을 정하는 것이 된다. 조회수가 쌓인 뒤 가중치를 넣으면
  // 아래 `deepEqual`이 깨지므로, 그때 근거 기간과 함께 값을 갱신한다.
  assert.deepEqual(
    alloc,
    Object.fromEntries(SUGGEST_CATEGORIES.map((cat) => [cat, 3])),
    "가중치를 조정했다면 근거 기간을 주석에 남기고 이 단정을 갱신할 것"
  );
  // 가중치가 낮아도 최소 1개는 보장한다(카테고리가 완전히 굶지 않게).
  for (const cat of SUGGEST_CATEGORIES) assert.ok(alloc[cat] >= 1, `${cat} 몫이 0`);
  // perCategory=0이면 전부 0. 최소 1 보장이 이 경우를 덮으면 발행량 0 설정이 무력화된다.
  assert.deepEqual(allocateCategoryCounts([SAMPLE_CATEGORY], 0), { [SAMPLE_CATEGORY]: 0 });

  // 주간 상한은 대출·신용관리 하나에만 걸려 있다 — 대출 중개 광고 블로그와 가장 헷갈리는
  // 영역이라 블로그 전체가 대출 글로 채워지지 않게 묶는다.
  assert.equal(categoryWeeklyCap(CAPPED_CATEGORY), 2);
  assert.equal(categoryWeeklyCap(SAMPLE_CATEGORY), null);
}

// 카테고리 정의의 단일 진실 원천 정합성 — 옵션/가이드/테마가 서로 어긋나면 발행이 조용히 깨진다.
function testCategoryDefinitionsConsistent() {
  // **세 집합이 완전히 같아야 한다.** 복제 원본에는 이미 비대칭이 있었다 —
  // `CATEGORY_GUIDES` 7개 vs `CATEGORY_THEMES` 6개로, 가이드만 있는 카테고리는
  // `theme-coverage.ts`가 `[]`를 반환해 **그 카테고리만** 소재 로테이션을 잃었다.
  // 크래시가 아니라 조용한 열화라서 눈에 안 보인다. 그래서 한쪽 방향이 아니라
  // 양방향으로 단정한다.
  const options = [...CATEGORY_OPTIONS].sort();
  assert.deepEqual(Object.keys(CATEGORY_GUIDES).sort(), options, "CATEGORY_GUIDES 키가 옵션과 다르다");
  assert.deepEqual([...SUGGEST_CATEGORIES].sort(), options, "CATEGORY_THEMES 키가 옵션과 다르다");
  for (const cat of CATEGORY_OPTIONS) {
    assert.ok(categoryTheme(cat), `테마 없는 카테고리: ${cat}`);
    // 가이드가 빈 문자열이면 프롬프트에 아무 지시도 안 붙어 톤 분기가 사라진다.
    assert.ok(CATEGORY_GUIDES[cat].trim().length > 50, `가이드가 너무 짧다: ${cat}`);
  }
  // 화면 필터용 목록은 추천 대상과 순서까지 일치해야 한다(복제본이라 어긋나기 쉽다).
  assert.deepEqual(UI_SUGGEST_CATEGORIES, [...SUGGEST_CATEGORIES]);

  // 네이버에 실제로 만들 하위 카테고리는 12개다. 여기가 늘거나 줄면 사용자가 네이버에서
  // 만들어야 하는 카테고리 수가 달라지므로 README·AGENTS.md도 같이 봐야 한다.
  assert.equal(CATEGORY_OPTIONS.length, 12);
  // 대분류 4개 — `"부모::자식"` 형식이 깨지면 `subCategory()`·`categoryStyle()`이 함께 죽는다.
  const parents = [...new Set(CATEGORY_OPTIONS.map((c) => c.split("::")[0]))];
  assert.deepEqual(parents.sort(), ["경제이슈", "금융·재테크", "부동산", "주식·투자"].sort());
  for (const cat of CATEGORY_OPTIONS) {
    assert.equal(cat.split("::").length, 2, `"부모::자식" 형식이 아니다: ${cat}`);
  }

  // 카테고리별 색상 스타일이 대분류 폴백으로 새지 않아야 한다 — 12개 전부 자기 라벨을
  // 가져야 대시보드에서 하위 카테고리가 색으로 구분된다.
  for (const cat of CATEGORY_OPTIONS) {
    assert.equal(categoryStyle(cat).label, cat.split("::")[1], `스타일이 폴백으로 샜다: ${cat}`);
  }
  // 하위 이름이 바뀌어도 대분류 색은 유지된다(폴백 항목이 살아 있는지).
  assert.equal(categoryStyle("부동산::존재하지 않는 하위").label, "부동산");
  assert.equal(categoryStyle("알 수 없는 카테고리").label, "기타");
}

function testContentQuality() {
  const body = [...GREETING_LINES, "", SAMPLE_BODY_MD].join("\n");

  const candidates = buildTitleCandidates({ title: SAMPLE_TITLE, keyword: SAMPLE_KEYWORD, bodyMd: body });
  assert.ok(candidates.length >= 3);
  assert.ok(candidates[0].score >= candidates[candidates.length - 1].score);

  const report = analyzeDraftQuality({ title: SAMPLE_TITLE, keyword: SAMPLE_KEYWORD, bodyMd: body });
  assert.ok(report.overallScore >= 60);
  assert.ok(Array.isArray(report.recommendations));
  // 출처를 인용한 금융 본문은 근거 검사를 통과한다.
  assert.equal(report.checks.find((c) => c.label === "근거/안전")?.status, "good");

  // ⚠️ **`safetyScore`가 100에 고정되지 않는지 확인하는 단정.** `FINANCE_RE`가 금융 본문에
  // 매칭되지 않으면 `financial && !hasSource` 감점(-12)이 영구히 발동하지 않아 모든 초안이
  // 100점을 받고, `overallScore`의 25%를 공짜로 얻는다. 컴파일도 테스트도 통과하는 채로
  // 품질 게이트만 죽는 실패 양상이라 이 단정 하나가 그걸 붙잡는다.
  const sourceless = analyzeDraftQuality({
    title: SAMPLE_TITLE,
    keyword: SAMPLE_KEYWORD,
    bodyMd: [...GREETING_LINES, "", SOURCELESS_BODY_MD].join("\n"),
  });
  assert.ok(
    sourceless.safetyScore < 100,
    "출처 없는 금융 초안이 100점이면 FINANCE_RE가 본문을 못 알아본 것이다"
  );
  assert.equal(sourceless.checks.find((c) => c.label === "근거/안전")?.status, "warn");
  assert.ok(report.safetyScore > sourceless.safetyScore, "출처를 인용한 글이 더 높아야 한다");

  // 유사투자자문 소지 표현은 -45로 가장 무겁게 깎는다.
  const overclaim = analyzeDraftQuality({
    title: "원금 보장되는 파킹통장 고르는 법",
    keyword: SAMPLE_KEYWORD,
    bodyMd: body,
  });
  assert.equal(overclaim.checks.find((c) => c.label === "과장 표현")?.status, "bad");
  assert.ok(overclaim.safetyScore <= 55, `과장 표현 감점이 약하다: ${overclaim.safetyScore}`);

  // AI 티 패턴 검사 — 구어 어미 남발 + 첫째/둘째 나열이 bad로 잡혀야 한다
  const aiTellBody = body + "\n\n좋더라고요.\n편하더라고요.\n낫더라고요.\n싸더라고요.\n**첫째, 금리.** 조건이 중요합니다. 둘째, 한도입니다.";
  const aiTellReport = analyzeDraftQuality({ title: SAMPLE_TITLE, keyword: SAMPLE_KEYWORD, bodyMd: aiTellBody });
  const aiTellCheck = aiTellReport.checks.find((c) => c.label === "AI 티 패턴");
  assert.ok(aiTellCheck && aiTellCheck.status === "bad", "AI tell patterns must be flagged");
  assert.equal(report.checks.find((c) => c.label === "AI 티 패턴")?.status, "good");
}

function blueprintQualityBody(): string {
  return `제가 직접 처음 시도했을 때 실패한 이유를 기록했습니다.

## 처음 실패한 장면
당시 양을 잘못 잡아 불편을 직접 확인했습니다.

:::quote
첫 실패의 조건부터 적었습니다.
:::

## 조건을 바꾼 과정
저는 원인을 살핀 뒤 한 조건만 바꿔 다시 시도했습니다.

:::quote
한 번에는 한 조건만 바꿨습니다.
:::

## 다시 확인한 차이
같은 시간에 직접 비교했고 이전보다 나았지만 한계도 느꼈습니다.

:::quote
전후를 같은 기준으로 봤습니다.
:::

## 마지막 체크리스트
직접 다시 할 때 확인할 항목입니다.

:::quote
불편하면 바로 멈추기로 했습니다.
:::

- 첫 용량 확인
- 불편 신호 기록
- 한 조건만 변경

## 마무리
제 판단은 효과가 있었던 조정만 유지하고 불편하면 중단하는 것입니다.`;
}

function testBlueprintContentQuality() {
  const structure = STRUCTURE_ARCHETYPES[1];
  const blueprint = { experienceArchetype: "실패후조정", structureArchetype: structure };
  const goodBody = blueprintQualityBody();
  const good = analyzeDraftQuality({ title: "실패 뒤 조정한 기록", keyword: "조정 기록", bodyMd: goodBody, blueprint });
  for (const label of ["소제목 구조", "시각적 호흡", "경험 구성", "체크리스트 계약", "마무리 계약"]) {
    assert.equal(good.checks.find((check) => check.label === label)?.status, "good", `${label} must be good`);
  }

  const warnBody = goodBody
    .replace(/\n## 다시 확인한 차이[\s\S]*?:::quote\n전후를 같은 기준으로 봤습니다\.\n:::\n/, "\n")
    .replace("- 한 조건만 변경\n", "");
  const warn = analyzeDraftQuality({ title: "실패 뒤 조정한 기록", keyword: "조정 기록", bodyMd: warnBody, blueprint });
  assert.equal(warn.checks.find((check) => check.label === "소제목 구조")?.status, "bad");
  assert.equal(warn.checks.find((check) => check.label === "시각적 호흡")?.status, "bad");
  assert.equal(warn.checks.find((check) => check.label === "체크리스트 계약")?.status, "bad");
  const fakeQuote = analyzeDraftQuality({
    title: "실패 뒤 조정한 기록",
    keyword: "조정 기록",
    bodyMd: goodBody.replace(":::quote\n", ":::quoteX\n"),
    blueprint,
  });
  assert.equal(fakeQuote.checks.find((check) => check.label === "시각적 호흡")?.status, "bad");
  const unclosedQuote = analyzeDraftQuality({
    title: "실패 뒤 조정한 기록",
    keyword: "조정 기록",
    bodyMd: goodBody.replace(":::quote\n한 번에는 한 조건만 바꿨습니다.\n:::", ":::quote\n한 번에는 한 조건만 바꿨습니다."),
    blueprint,
  });
  assert.equal(unclosedQuote.checks.find((check) => check.label === "마크다운 블록")?.status, "bad");
  const scatteredChecklist = analyzeDraftQuality({
    title: "실패 뒤 조정한 기록",
    keyword: "조정 기록",
    bodyMd: goodBody.replace("- 첫 용량 확인\n- 불편 신호 기록\n- 한 조건만 변경", "- 첫 용량 확인\n설명 문장\n- 불편 신호 기록\n다른 설명\n- 한 조건만 변경"),
    blueprint,
  });
  assert.equal(scatteredChecklist.checks.find((check) => check.label === "체크리스트 계약")?.status, "bad");
  const quoteAfterChecklist = analyzeDraftQuality({
    title: "실패 뒤 조정한 기록",
    keyword: "조정 기록",
    bodyMd: goodBody.replace(
      ":::quote\n불편하면 바로 멈추기로 했습니다.\n:::\n\n- 첫 용량 확인\n- 불편 신호 기록\n- 한 조건만 변경",
      "- 첫 용량 확인\n- 불편 신호 기록\n- 한 조건만 변경\n\n:::quote\n불편하면 바로 멈추기로 했습니다.\n:::"
    ),
    blueprint,
  });
  assert.equal(quoteAfterChecklist.checks.find((check) => check.label === "체크리스트 계약")?.status, "bad");

  const badBody = `일반 원리를 설명합니다.

## 정보
기준입니다.

:::quote
짧은 정보입니다.
:::

## 사용법
방법입니다.

## 결론
내용을 요약합니다.`;
  const bad = analyzeDraftQuality({ title: "일반 정보", keyword: null, bodyMd: badBody, blueprint });
  for (const label of ["소제목 구조", "시각적 호흡", "경험 구성", "체크리스트 계약", "마무리 계약"]) {
    assert.equal(bad.checks.find((check) => check.label === label)?.status, "bad", `${label} must be bad`);
  }

  const fallback = analyzeDraftQuality({ title: "기존 초안", keyword: null, bodyMd: goodBody.replace(/\n## 마지막 체크리스트[\s\S]*?(?=\n## 마무리)/, "") });
  assert.equal(fallback.checks.find((check) => check.label === "소제목 구조")?.status, "good");
  assert.equal(fallback.checks.find((check) => check.label === "시각적 호흡")?.status, "good");
  assert.equal(fallback.checks.some((check) => check.label === "체크리스트 계약"), false);
}

function testImagePrompts() {
  const ctx = {
    draftId: 1,
    title: SAMPLE_TITLE,
    category: SAMPLE_CATEGORY,
    bodySummary:
      "파킹통장 금리가 조용히 내려간 걸 늦게 알아차린 뒤, 우대 조건과 한도 구간을 다시 비교하고 갈아탈지 판단한 기록입니다.",
  };
  const cover = buildRepresentativePrompt(ctx);
  assert.match(cover, /본문 요약/);
  // 금융 도메인이라 프롬프트에 성별·연령대 조항을 두지 않는다 — 건강 블로그에선 모델의
  // 연령 편향을 눌러야 했지만, 여기 장면은 서류·화면·공간이 주인공이고 사람은 손 정도만
  // 나온다. 대신 아래 두 조항이 이 도메인의 실제 하중을 받는다.

  // ⚠️ **글자 금지는 절대 조항이다.** 제목은 sharp 오버레이로 합성하므로 이미지 글자와
  // 겹치고, AI가 만든 한글은 거의 깨진 자획으로 나온다. 문구가 바뀌면 이 단정이 잡는다.
  assert.match(cover, /글자·숫자·로고·워터마크는 절대 넣지 마/);
  // ⚠️ **차트는 조건부 허용이다.** 금융 글의 자연스러운 시각 언어가 차트라 전면 금지하면
  // 매 글이 밋밋해지는데, 숫자·라벨이 읽히면 실제로 없는 시세를 그린 **허위 정보**가 된다.
  // 완화(허용)와 제약(읽히면 ❌)이 늘 함께 있어야 하므로 둘 다 단정한다.
  assert.match(cover, /읽히지 않는 추상적인 선·막대의 실루엣/);
  assert.match(cover, /허위 정보가 되므로/);
  // 과열 자극 소재 금지 — 유사투자자문 소지를 피하는 톤이 이미지에도 걸린다.
  assert.match(cover, /돈다발·금괴/);

  // `categoryVisualGuide()`가 **대분류 폴백이 아니라 카테고리별 분기**로 들어갔는지 본다.
  // 폴백으로 새면 12개 카테고리가 전부 같은 장면 지시를 받는데, 크래시가 없어서 눈에 안 띈다.
  assert.match(cover, /시각 방향: /);
  assert.match(cover, /창가의 커피와 노트/);
  assert.doesNotMatch(cover, /돈과 계획을 떠올리게 하는/);

  const body = buildBodyImagePrompt(
    ctx,
    "갈아타면서 놓쳤던 조건",
    "우대 조건과 이자 지급 주기, 한도 구간을 하나씩 확인한 내용입니다."
  );
  assert.match(body, /섹션 내용 요약/);
  assert.match(body, /이자 지급 주기/);
  assert.match(body, /대표 이미지와 똑같은 구도/);
  // 공통 조항은 두 빌더가 같은 상수를 공유해야 한다 — 한쪽만 바뀌면 본문 이미지에만
  // 글자가 들어가는 식으로 어긋난다.
  assert.match(body, /글자·숫자·로고·워터마크는 절대 넣지 마/);
  assert.match(body, /읽히지 않는 추상적인 선·막대의 실루엣/);

  // ⚠️ **촬영 지시가 없으면 본문 사진이 전부 같아진다** — 실측했다(창가 책상 + 신문 +
  // 안경 + 커피 + 노트 + 펜 × 5장). 카테고리 가이드는 섹션 5개에 같은 문장을 주고,
  // 프롬프트 안의 "섹션마다 다르게"는 각 호출이 독립이라 무력하다.
  const roleless = buildBodyImagePrompt(ctx, "갈아타면서 놓쳤던 조건");
  assert.doesNotMatch(roleless, /이 컷의 역할/);

  const withRole = buildBodyImagePrompt(ctx, "갈아타면서 놓쳤던 조건", undefined, {
    role: "comparison",
    shotType: "split-view",
    subject: "두 선택지",
    action: "차이 비교하기",
  });
  assert.match(withRole, /이 컷의 역할: comparison/);
  assert.match(withRole, /중심 피사체: 두 선택지/);
  assert.match(withRole, /담아야 할 행동·상황: 차이 비교하기/);
  // shotType 토큰만 던지면 모델이 무시하거나 제멋대로 해석해 결국 같은 아이레벨 책상
  // 사진으로 수렴한다(실측). 한국어 구도 지시로 풀어 주는지 본다.
  assert.match(withRole, /좌우로 나눠/);
  assert.doesNotMatch(withRole, /역할에 맞는 구도로 잡는다/);

  // 청사진이 만드는 shotType 전부가 `SHOT_TYPE_GUIDE`에 있어야 한다. 없으면 던지지 않고
  // 일반 문구로 폴백하므로(구도 하나가 빠져도 사진은 나온다) 사람 눈에 안 걸린다.
  const shotTypes = new Set(
    STRUCTURE_ARCHETYPES.flatMap((structure) => {
      const plan = buildTopicBlueprint({
        title: `${SAMPLE_KEYWORD} 조건 정리`,
        keyword: SAMPLE_KEYWORD,
        category: SAMPLE_CATEGORY,
        intent: SAMPLE_INTENT,
      }).visualPlan;
      void structure;
      return [plan.representative, ...plan.sceneRolePool].map((scene) => scene.shotType);
    })
  );
  assert.ok(shotTypes.size >= 7, `shotType 표본이 너무 적다: ${[...shotTypes].join(", ")}`);
  assert.deepEqual(
    [...shotTypes].filter((shotType) => !SHOT_TYPE_GUIDE[shotType]),
    [],
    "SHOT_TYPE_GUIDE에 없는 shotType이 있다 — 그 컷만 조용히 일반 구도로 폴백한다"
  );
}

/**
 * 청사진의 촬영 지시가 이미지 프롬프트까지 실제로 도달하는지.
 *
 * 이 연결이 없던 동안 초안 1의 본문 5장이 전부 같은 사진이었다. 청사진은 섹션마다 다른
 * 역할(comparison·result·caution…)을 배정하고 LLM 프롬프트에도 넣고 편집 화면에도
 * 표시하는데, 이미지 프롬프트만 그 값을 읽지 않았다 — **끊긴 파이프**라서 생성 이벤트는
 * 6/6 성공이고 테스트도 초록이었다. 값이 틀린 게 아니라 안 흐르는 실패는 이렇게 고정한다.
 */
function testSceneRoleWiring() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    const blueprint = buildTopicBlueprint({
      title: "파킹통장 금리 조건 정리",
      keyword: SAMPLE_KEYWORD,
      category: SAMPLE_CATEGORY,
      intent: SAMPLE_INTENT,
      cluster: SAMPLE_CLUSTER,
    });
    const profile = getExperienceProfile(blueprint.experienceArchetype);
    assert.ok(profile);
    const sectionPlan = assembleSectionStructure({
      structure: blueprint.structureArchetype,
      subject: SAMPLE_CLUSTER,
      sourceKey: `${SAMPLE_KEYWORD}|${SAMPLE_CATEGORY}`,
      experienceArchetype: blueprint.experienceArchetype,
      experienceMoments: profile.bodyMoments,
      closingDirection: profile.closingDirection,
      imageRoles: blueprint.visualPlan.sceneRolePool.map((scene) => scene.role),
    });
    const topicId = Number(
      conn.prepare("INSERT INTO topics (title, category) VALUES (?, ?)")
        .run("scene role wiring", SAMPLE_CATEGORY).lastInsertRowid
    );
    insertTopicBlueprint(conn, topicId, {
      ...blueprint,
      structureArchetype: { ...blueprint.structureArchetype, sectionPlan },
    });

    const resolve = loadSceneRoleResolver(conn, topicId);
    const nonClosing = sectionPlan.sections.filter((section) => section.imageRole);
    assert.ok(nonClosing.length >= 3);

    const ctx = {
      draftId: 1,
      title: "파킹통장 금리 조건 정리",
      category: SAMPLE_CATEGORY,
      bodySummary: "우대 조건과 한도 구간을 다시 비교한 기록입니다.",
    };
    const prompts = new Set<string>();
    for (const section of nonClosing) {
      const scene = resolve(section.index, section.heading);
      assert.ok(scene, `${section.heading}(index ${section.index})의 촬영 지시를 못 찾았다`);
      assert.equal(scene.role, section.imageRole);
      prompts.add(buildBodyImagePrompt(ctx, section.heading, undefined, scene));
    }
    // 소제목이 다르면 프롬프트는 당연히 다르다. 진짜로 봐야 할 건 **구도 지시가 섹션마다
    // 다른가**다 — 같은 shotType·subject가 전부 배정되면 다시 같은 사진이 나온다.
    const shots = nonClosing.map((section) => resolve(section.index, section.heading)!.shotType);
    assert.ok(new Set(shots).size >= 3, `구도가 겹친다: ${shots.join(", ")}`);
    assert.equal(prompts.size, nonClosing.length);

    // 마무리 섹션은 이미지가 없다(imageRole === null) — 여기에 역할이 붙으면 본문에
    // 없는 사진을 만들게 된다.
    const closing = sectionPlan.sections.at(-1)!;
    assert.equal(closing.imageRole, null);
    assert.equal(resolve(closing.index, closing.heading), undefined);

    // ⚠️ 순서가 아니라 **소제목 문자열**로 먼저 맞춰야 한다. LLM이 한 섹션을 빠뜨리면
    // 순서만으로는 그 뒤 전체가 한 칸씩 밀려 엉뚱한 구도가 배정되는데, 사진은 나오므로
    // 눈으로만 잡을 수 있다.
    const shifted = resolve(nonClosing[0].index, nonClosing[1].heading);
    assert.equal(shifted?.role, nonClosing[1].imageRole);
    // 공백·정규화 차이는 흡수한다(에디터에서 손댄 소제목).
    assert.equal(
      resolve(999, ` ${nonClosing[0].heading.replace(/\s+/g, "  ")} `)?.role,
      nonClosing[0].imageRole
    );
    // 아는 소제목도 순서도 없으면 undefined — 던지지 않는다(사진 자체는 나와야 한다).
    assert.equal(resolve(999, "존재하지 않는 소제목"), undefined);

    // 청사진이 없는 초안(수동 작성·구버전)도 이미지가 필요하다. 다양성만 잃는다.
    const orphan = Number(
      conn.prepare("INSERT INTO topics (title, category) VALUES (?, ?)")
        .run("no blueprint", SAMPLE_CATEGORY).lastInsertRowid
    );
    assert.equal(loadSceneRoleResolver(conn, orphan)(0, nonClosing[0].heading), undefined);
  } finally {
    conn.close();
  }
}

/**
 * 촬영 지시를 이미지 프롬프트로 넘기는 **두 소비자**가 모두 연결돼 있는지.
 *
 * 전체 생성(`image-generation.ts`)과 개별 재생성 라우트가 각자 조회하므로, 한쪽만 고쳐지면
 * "재생성한 사진만 결이 다른" 상태가 조용히 생긴다. 소스 텍스트로 고정한다 — 실제 호출은
 * Azure를 때리므로 단위 테스트로 확인할 수 없다.
 */
async function testSceneRoleConsumersWired() {
  for (const file of [
    "src/lib/image-generation.ts",
    "src/app/api/drafts/[id]/body-images/regenerate/route.ts",
  ]) {
    const code = stripComments(await fs.readFile(path.join(process.cwd(), file), "utf8"));
    assert.match(code, /loadSceneRoleResolver\(/, `${file}이 촬영 지시를 조회하지 않는다`);
    assert.match(code, /sceneRole/, `${file}이 촬영 지시를 프롬프트로 넘기지 않는다`);
  }
  // 재생성 라우트는 섹션 요약도 같이 넘겨야 한다. 전체 생성만 넘기면 재생성한 한 장이
  // 섹션 맥락 없는 프롬프트로 만들어진다.
  const route = stripComments(
    await fs.readFile(
      path.join(process.cwd(), "src/app/api/drafts/[id]/body-images/regenerate/route.ts"),
      "utf8"
    )
  );
  assert.match(route, /summarizeMarkdownForImage\(/, "재생성 라우트가 섹션 요약을 만들지 않는다");
  assert.doesNotMatch(route, /body_md \?\? ""\)\.slice\(0, 500\)/, "재생성이 전체 생성과 다른 요약을 쓴다");
}

function testNeighborTemplateQuality() {
  const risky = analyzeTemplateRisk("잘 보고 구독하고 갑니다. 제 블로그도 놀러오세요 :) 반사 부탁드려요");
  assert.equal(risky.level, "risky");
  assert.ok(risky.reasons.includes("상호반응 요구"));
  assert.ok(risky.reasons.includes("자기 블로그 유도"));

  const warn = analyzeTemplateRisk("잘 봤어요!");
  assert.equal(warn.level, "warn");

  // 금융 도메인 오탐 방지 — `제 글`을 부분 일치로 두면 "경제 글"·"경제 블로그"가 자기 블로그 유도로
  // 걸려 신청 메시지가 전부 폐기되고 실행 자체가 중단된다(실측 2026-08-11). 이 블로그 주제어라
  // 계속 나타날 문구이므로 테스트로 고정한다.
  for (const text of [
    "경제 글 잘 읽었습니다. 서로이웃 신청드립니다.",
    "경제 블로그 운영 중인데 서로이웃 신청드립니다.",
    "국제 금융 글 잘 봤습니다. 앞으로도 참고하겠습니다.",
  ]) {
    assert.equal(analyzeTemplateRisk(text).level, "safe", `정상 금융 문구가 위험으로 걸렸다: ${text}`);
  }
  // 그렇다고 진짜 1인칭 유도를 통과시키면 안 된다(조사·문장 시작 뒤의 `제`).
  for (const text of ["제 글도 한번 봐주세요.", "제 블로그도 놀러오세요.", "그리고 제 글 보러 오세요."]) {
    assert.equal(analyzeTemplateRisk(text).level, "risky", `자기 블로그 유도를 통과시켰다: ${text}`);
  }

  const summary = summarizeTemplateRisks(["좋은 글 잘 읽었습니다. 정리해주신 내용이 도움이 됐어요.", "공감 꾹 누르고 갑니다", "반사 부탁드려요"]);
  assert.deepEqual(summary, { risky: 1, warn: 1 });
  const safe = safeCommentTemplates(["반사 부탁드려요", "제 블로그도 놀러오세요"]);
  assert.ok(safe.length > 0);
  assert.notEqual(pickCommentTemplate(["반사 부탁드려요", "제 블로그도 놀러오세요"]), "반사 부탁드려요");

  // 최근 사용 회피 — 균등 랜덤이면 직전 문구가 바로 다시 뽑힐 수 있다.
  // 2026-07-31: 429건을 문구 30개로 돌려 문구당 평균 14회가 나갔다.
  const pool = Array.from({ length: 12 }, (_, i) => `${i}번 글 정말 잘 읽었습니다. 정리해주셔서 고맙습니다.`);
  const drawn = Array.from({ length: 120 }, () => pickCommentTemplate(pool));
  for (let i = 1; i < drawn.length; i++) {
    assert.notEqual(drawn[i], drawn[i - 1], "직전에 쓴 문구가 연달아 다시 뽑혔다");
  }
  // 후보가 1개뿐이면 회피할 수 없으므로 그 문구를 계속 반환해야 한다(무한루프/빈값 금지).
  const only = "하나뿐인 문구입니다. 잘 읽었습니다.";
  assert.equal(pickCommentTemplate([only]), only);
  assert.equal(pickCommentTemplate([only]), only);
}

// 네이버 다이얼로그 문구를 '계정 차단(중단)'과 '그 블로그 개별 설정(계속)'으로 가른다.
// 2026-07-31 사고: 계정 한도 응답 후에도 15회를 더 시도해 어뷰징 경고를 받았다.
function testAccountLevelCommentBlock() {
  assert.equal(isAccountLevelCommentBlock("이미 제한된 개수의 글을 등록하여 더이상 등록할 수 없습니다."), true);
  assert.equal(isAccountLevelCommentBlock("로그인이 필요합니다."), true);
  // 이웃 한 명의 스팸 차단 설정으로 전체 작업이 멈추면 안 된다.
  assert.equal(
    isAccountLevelCommentBlock("블로그 주인이 설정한 스팸 차단에 의해 댓글이 등록되지 않습니다."),
    false
  );
  assert.equal(isAccountLevelCommentBlock("댓글을 허용하지 않는 글입니다."), false);
}

// 일일 상한이 **실제로 실행을 멈추는지** 확인한다.
// 원래 프로젝트에서는 2026-07-10에 자체 상한이 제거된 뒤 이 숫자가 UI 표시용으로만
// 남아 아무것도 막지 않았다 — 사용자가 상한을 3으로 낮춰도 조용히 무제한이었다.
// 그 상태는 크래시가 아니라 "상한을 설정했다는 착각"으로 나타나므로 테스트로만 잡힌다.
//
// runNeighborRequests는 브라우저를 띄우기 전에 상한을 검사하고 return하므로,
// 이 테스트는 네이버에 아무 요청도 보내지 않는다.
async function testNeighborDailyCapStopsExecution() {
  const conn = db();
  const originalCap = intSetting("neighbor_request_daily_cap");
  const testBlogs = ["cap_test_1", "cap_test_2", "cap_test_3"];
  const cleanup = () => {
    const stmt = conn.prepare("DELETE FROM neighbor_request_history WHERE blog_id = ?");
    for (const id of testBlogs) stmt.run(id);
    setSettingChecked("neighbor_request_daily_cap", originalCap);
  };

  try {
    for (const id of testBlogs) {
      conn.prepare("DELETE FROM neighbor_request_history WHERE blog_id = ?").run(id);
    }
    const before = todayRequestCount();
    for (const id of testBlogs) recordNeighborRequest(id, "테스트키워드");
    assert.equal(todayRequestCount(), before + 3, "오늘 신청 카운터가 누적되지 않는다");

    // 상한을 이미 쓴 만큼으로 낮추면 남은 수가 0 → 실행 자체를 하지 않아야 한다.
    setSettingChecked("neighbor_request_daily_cap", todayRequestCount());
    const steps: string[] = [];
    const summary = await runNeighborRequests({
      keyword: SAMPLE_KEYWORD,
      limit: 10,
      intervalSeconds: 60,
      groupName: "서로이웃",
      messages: ["좋은 글 잘 읽었습니다. 이웃 신청드립니다."],
      onEvent: (event) => {
        if (event.type === "step") steps.push(event.message);
      },
    });

    assert.equal(summary.requested, 0, "상한 도달인데 신청이 실행됐다");
    assert.equal(summary.visited, 0, "상한 도달인데 블로그를 방문했다");
    assert.ok(
      steps.some((s) => /일일 상한.*도달/.test(s)),
      `상한 도달을 알리지 않았다: ${JSON.stringify(steps)}`
    );

    // 남은 수보다 큰 limit을 주면 남은 수만큼으로 깎아야 한다(요청값을 그대로 쓰면 안 된다).
    setSettingChecked("neighbor_request_daily_cap", todayRequestCount() + 2);
    const source = await fs.readFile(path.join(process.cwd(), "src/lib/naver-neighbor.ts"), "utf8");
    assert.match(
      source,
      /const target = Math\.min\(input\.limit, remainingToday\)/,
      "실행 목표가 남은 상한으로 깎이지 않는다 — 상한을 넘겨 신청한다"
    );
    assert.doesNotMatch(
      source,
      /Math\.max\(1,\s*remainingToday\)/,
      "남은 상한이 0인데 최소 1건을 강제하고 있다 — 상한이 무력해진다"
    );
  } finally {
    cleanup();
  }
}

// 모바일 BuddyAddForm은 그룹 UI를 상호배타적 두 분기로 렌더한다(AngularJS `ng-if`):
//   그룹 있음 → select#buddyGroupSelect · 그룹 없음 → input#groupAddText(새 그룹 이름)
// 신규 계정은 그룹이 0개라 **두 번째 분기만** 나타난다. 예전 코드는 select 분기만 알고
// 없으면 `page.locator("select").first()`로 폴백했고, 그 자리의 유일한 select가
// 공개/비공개(#buddyGroupOpenYnSelect)라서 후보 전원이 실패했다.
// 브라우저를 띄우는 테스트는 못 하므로 소스 텍스트로 두 분기 처리를 고정한다
// (`testNeighborDailyCapStopsExecution`과 같은 기법).
async function testNeighborGroupBranches() {
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/naver-neighbor.ts"), "utf8");

  assert.match(
    source,
    /input#groupAddText/,
    "그룹이 없는 계정의 새 그룹 이름 입력칸(input#groupAddText)을 다루지 않는다 — 신규 계정에서 신청이 전부 실패한다"
  );
  // 주석에 폴백 코드를 **인용**하고 있으므로(왜 없앴는지 남긴 기록) 주석 줄을 걷어내고 본다.
  // 인용까지 금지하면 이유를 적을 수 없고, 이유 없는 금지는 다음 사람이 그대로 되살린다.
  const code = source
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  assert.doesNotMatch(
    code,
    /page\.locator\("select"\)\.first\(\)/,
    "select 폴백이 남아 있다 — 그룹 select가 없을 때 공개/비공개 select를 잡는다"
  );
  // 서로이웃을 받지 않는 블로그는 라디오가 disabled인데 본문 문구는 그대로다. 이 검사를
  // 지우면 일반 이웃추가가 제출되고 그게 "신청 완료"로 집계된다.
  assert.match(
    source,
    /#bothBuddyRadio/,
    "서로이웃 라디오 비활성(disabled) 검사가 없다 — 일반 이웃추가가 서로이웃 신청으로 집계된다"
  );
}

function testNeighborLikeHistory() {
  const parsed = normalizePostIdentity("https://blog.naver.com/PostView.naver?blogId=test_blog&logNo=123456789");
  assert.deepEqual(parsed, {
    blogId: "test_blog",
    logNo: "123456789",
    postUrl: "https://blog.naver.com/test_blog/123456789",
  });

  const conn = db();
  conn.prepare("DELETE FROM neighbor_like_history WHERE blog_id = ? AND log_no = ?").run("test_blog", "123456789");
  recordLikeHistory({
    source: "search",
    blogId: "test_blog",
    logNo: "123456789",
    postUrl: "https://blog.naver.com/test_blog/123456789",
    keyword: "테스트",
    status: "liked",
    message: "테스트 기록",
  });
  const row = conn
    .prepare("SELECT status, keyword FROM neighbor_like_history WHERE blog_id = ? AND log_no = ?")
    .get("test_blog", "123456789") as { status: string; keyword: string } | undefined;
  assert.deepEqual(row, { status: "liked", keyword: "테스트" });
  conn.prepare("DELETE FROM neighbor_like_history WHERE blog_id = ? AND log_no = ?").run("test_blog", "123456789");
}

/**
 * 하트 중복 판정은 **버튼 상태**가 유일한 기준이다.
 *
 * 같은 글에 하트를 두 번 누르면 네이버는 취소로 처리한다. 그래서 판정을 어디서 하는지가
 * 기능이다 — DB 이력으로 방문 전에 걸러내던 예전 방식은 두 방향으로 틀렸다: 다른 기기·수동
 * 하트를 몰라서 안 눌린 걸 눌렸다고 보고, 실패로 남은 이력 때문에 아직 안 누른 글을
 * 건너뛰었다. `clickLikeButton()`이 누르기 전에 face·레이어의 `aria-pressed`/`on`을 읽는
 * 것만이 실제 상태다. 이력 필터가 되살아나면 이 테스트가 막는다.
 */
async function testLikeDedupeUsesButtonState() {
  const root = process.cwd();
  const button = await fs.readFile(path.join(root, "src/lib/naver-like-button.ts"), "utf8");

  // 누르기 전 상태 판정 → 이미 눌림이면 손대지 않고 반환.
  assert.match(button, /const initial = await readState\(\)/, "누르기 전 상태를 읽지 않는다 — 기존 하트를 취소시킨다");
  assert.match(
    button,
    /if \(initial\.liked\) return \{ status: "already-liked"/,
    "이미 눌린 글을 그냥 지나치지 않는다 — 다시 누르면 하트가 취소된다"
  );
  // face·레이어 양쪽을 본다. 한쪽만 보면 미러 갱신이 늦은 렌더에서 오판한다.
  assert.match(button, /aria-pressed"\) === "true"/, "aria-pressed 판정이 없다");
  assert.match(button, /u_likeit_list_button/, "레이어 버튼 상태를 보지 않는다");
  // reaction.js 바인딩 대기 — 이게 없으면 '이미 하트'인 글도 false로 읽혀 취소된다.
  assert.match(button, /reaction\.js 바인딩 대기/, "위젯 바인딩 대기 주석·로직이 사라졌다");

  // 두 하트 러너는 이력으로 방문 전 필터를 하지 않는다.
  for (const file of ["src/lib/naver-neighbor-like.ts", "src/lib/naver-search-like.ts"]) {
    const code = stripComments(await fs.readFile(path.join(root, file), "utf8"));
    assert.doesNotMatch(code, /hasRecentLikeHistory/, `${file}가 하트 이력으로 방문 전에 건너뛴다 — 판정 기준은 버튼 상태다`);
    assert.match(code, /clickLikeButton\(/, `${file}가 공용 하트 클릭 로직을 쓰지 않는다`);
    assert.match(code, /recordLikeHistory\(/, `${file}가 하트 결과를 기록하지 않는다`);
  }

  // 설정 항목도 함께 사라져야 한다. 남아 있으면 아무 동작도 안 하는 값이 화면에 보인다.
  assert.equal(settingDef("like_dedup_days"), undefined, "재하트 금지 기간 설정이 남아 있다 — 이제 아무 곳에서도 읽지 않는다");
}

function testNeighborCommentAttemptHistory() {
  const conn = db();
  conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id = ?").run("comment_test_blog");
  assert.equal(hasRecentSearchCommentForBlog("comment_test_blog"), false);
  recordCommentAttempt({
    source: "search",
    blogId: "comment_test_blog",
    logNo: "987654321",
    postUrl: "https://blog.naver.com/comment_test_blog/987654321",
    keyword: "테스트",
    status: "commented",
    message: "댓글 등록 완료",
    commentText: "좋은 글 잘 읽었습니다.",
  });
  assert.equal(hasRecentSearchCommentForBlog("comment_test_blog"), true);
  conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id = ?").run("comment_test_blog");
}

function testNeighborActivitySummary() {
  const conn = db();
  conn.prepare("DELETE FROM neighbor_like_history WHERE blog_id = ?").run("summary_like_blog");
  conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id = ?").run("summary_comment_blog");
  recordLikeHistory({
    source: "search",
    blogId: "summary_like_blog",
    logNo: "111111111",
    postUrl: "https://blog.naver.com/summary_like_blog/111111111",
    status: "liked",
  });
  recordCommentAttempt({
    source: "search",
    blogId: "summary_comment_blog",
    logNo: "222222222",
    postUrl: "https://blog.naver.com/summary_comment_blog/222222222",
    status: "failed",
    message: "댓글 등록 거부",
  });
  const summary = getNeighborActivitySummary(7);
  assert.ok(summary.likes7d >= 1);
  assert.ok(summary.failedComments7d >= 1);
  assert.ok(summary.recentSkips.some((item) => item.message === "댓글 등록 거부"));
  conn.prepare("DELETE FROM neighbor_like_history WHERE blog_id = ?").run("summary_like_blog");
  conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id = ?").run("summary_comment_blog");
}

function testCreatorAdvisorParser() {
  const parsed = parseCreatorAdvisorText([
    "오늘의 주요 현황 실시간 2026. 06. 28. 조회수 2 검색 유입수 2",
    "실시간 조회수 순위 1위 다른 실시간 글 1",
    "어제의 주요 데이터 2026. 06. 27. 조회수 19 방문횟수 17 순방문자수 16 예상수익 0 0 원",
    "어제 급상승 콘텐츠",
    "1위 기준금리 인하와 예금 금리, 파킹통장에 미치는 영향 2026. 06. 08. 15:20 조회 3",
  ].join(" "));
  assert.equal(parsed.todayViews, 2);
  assert.equal(parsed.todaySearchInflow, 2);
  assert.equal(parsed.yesterdayViews, 19);
  assert.equal(parsed.yesterdayVisitors, 16);
  assert.equal(parsed.yesterdayEstimatedRevenue, 0);
  // 제목에 쉼표가 들어간 픽스처를 고른 이유: 제목 경계를 쉼표로 끊으면 안 된다.
  assert.equal(parsed.topContents[0].title, "기준금리 인하와 예금 금리, 파킹통장에 미치는 영향");
  assert.equal(parsed.topContents[0].views, 3);

  // 2026-07 실측 사고 케이스: 실시간 순위(날짜 없는 "N위 제목 숫자")가 급상승 섹션보다
  // 앞에 있고 라벨이 "지난 달 급상승 콘텐츠"였다. 실시간 1위부터 급상승 1위의 날짜까지가
  // 통째로 제목으로 파싱되어 UI가 깨졌다 — 섹션 분리와 제목 경계 제한을 검증한다.
  const monthly = parseCreatorAdvisorText([
    "실시간 조회수 순위 1위 전세대출 금리 비교하는 법과 서류 정리 1 2위 종합소득세 신고 대상 5가지 1",
    "어제의 주요 데이터 2026. 07. 02. 조회수 40 방문횟수 40 순방문자수 40 예상수익 - - 원",
    "지난 달 급상승 콘텐츠",
    "1위 기준금리 인하와 예금 금리, 파킹통장에 미치는 영향 2026. 06. 08. 15:20 조회 34 new",
    "2위 청년도약계좌 조건과 신청 방법 알아봐요 2026. 06. 10. 11:20 조회 17 new",
  ].join(" "));
  assert.equal(monthly.topContents[0].title, "기준금리 인하와 예금 금리, 파킹통장에 미치는 영향");
  assert.equal(monthly.topContents[0].views, 34);
  assert.equal(monthly.topContents[1].title, "청년도약계좌 조건과 신청 방법 알아봐요");
  assert.equal(monthly.yesterdayViews, 40);
}

function testCreatorAdvisorStorage() {
  const conn = db();
  const id = saveCreatorAdvisorSnapshot({
    ok: true,
    fetchedAt: new Date().toISOString(),
    finalUrl: "https://creator-advisor.naver.com/naver_blog/testblog",
    todayViews: 11,
    todaySearchInflow: 7,
    yesterdayViews: 20,
    yesterdayVisitors: 18,
    yesterdayEstimatedRevenue: 3,
    topContents: [{ rank: 1, title: "테스트 콘텐츠", views: 5 }],
  });
  assert.ok(id);
  const latest = getLatestCreatorAdvisorSnapshot();
  assert.equal(latest?.id, id);
  assert.equal(latest?.todayViews, 11);
  assert.equal(latest?.topContents[0]?.title, "테스트 콘텐츠");
  conn.prepare("DELETE FROM creator_advisor_snapshots WHERE id = ?").run(id);
}

function testCreatorAdvisorDetailStorage() {
  const conn = db();
  const day = "2099-01-01";
  conn.prepare("DELETE FROM creator_advisor_daily_metrics WHERE measured_date = ?").run(day);
  conn.prepare("DELETE FROM creator_advisor_referrer_domains WHERE measured_date = ?").run(day);
  conn.prepare("DELETE FROM creator_advisor_trend_keywords WHERE measured_date = ?").run(day);
  saveCreatorAdvisorDetailSnapshot({
    ok: true,
    fetchedAt: new Date().toISOString(),
    startDate: day,
    endDate: day,
    dailyMetrics: [{ date: day, views: 19, visits: 17, visitors: 16, avgDuration: 100 }],
    referrers: [{ measuredDate: day, referrerDomain: "Daum_모바일", isSearchEngine: false, ratio: 0.5 }],
    // 카테고리 라벨을 리터럴로 쓰지 않는다 — 수집·조회가 어긋나면 저장은 되고 조회만
    // 빈 배열이 되는 조용한 실패라, 픽스처가 `CREATOR_ADVISOR_CATEGORY`를 그대로 타야
    // 프로브로 라벨을 확정한 뒤에도 이 왕복 검사가 유효하다.
    trendKeywords: [{ measuredDate: day, category: CREATOR_ADVISOR_CATEGORY, query: "기준금리", rank: 1, rankChange: null, ratio: 0.1 }],
  });
  const daily = conn.prepare("SELECT views FROM creator_advisor_daily_metrics WHERE measured_date = ?").get(day) as { views: number };
  const ref = conn.prepare("SELECT ratio FROM creator_advisor_referrer_domains WHERE measured_date = ? AND referrer_domain = ?").get(day, "Daum_모바일") as { ratio: number };
  const trend = conn.prepare("SELECT rank FROM creator_advisor_trend_keywords WHERE measured_date = ? AND category = ? AND query = ?").get(day, CREATOR_ADVISOR_CATEGORY, "기준금리") as { rank: number };
  assert.equal(daily.views, 19);
  assert.equal(ref.ratio, 0.5);
  assert.equal(trend.rank, 1);
  conn.prepare("DELETE FROM creator_advisor_daily_metrics WHERE measured_date = ?").run(day);
  conn.prepare("DELETE FROM creator_advisor_referrer_domains WHERE measured_date = ?").run(day);
  conn.prepare("DELETE FROM creator_advisor_trend_keywords WHERE measured_date = ?").run(day);
}

function testCreatorAdvisorArticleMetricsStorage() {
  const conn = db();
  const url = "http://blog.naver.com/testblog/9999999999";
  conn.prepare("DELETE FROM creator_advisor_article_metrics WHERE post_url = ?").run(url);
  saveCreatorAdvisorArticleMetrics([
    { draftId: 999999, postUrl: url, measuredDate: "2099-01-02", views: 3, averageDuration: 42, likeCount: 1 },
  ], new Date().toISOString());
  const row = conn.prepare("SELECT views, average_duration AS averageDuration FROM creator_advisor_article_metrics WHERE post_url = ? AND measured_date = ?").get(url, "2099-01-02") as { views: number; averageDuration: number };
  assert.equal(row.views, 3);
  assert.equal(row.averageDuration, 42);
  conn.prepare("DELETE FROM creator_advisor_article_metrics WHERE post_url = ?").run(url);
}

function testAutopilotPreview() {
  const preview = getAutopilotPreview(getAutopilotConfig());
  assert.equal(typeof preview.publishCandidates, "number");
  assert.ok(Array.isArray(preview.warnings));
  assert.ok(Array.isArray(preview.nextSteps));
  assert.ok(Array.isArray(preview.plan));
  assert.ok(preview.plan.some((step) => step.type === "publish"));
  assert.ok(preview.nextSteps.length > 0);
}

function testPostMetricsTargetOrder() {
  const sql = publishedTargetOrderSql();
  assert.match(sql, /lastMeasuredAt IS NULL/);
  assert.match(sql, /julianday\(COALESCE\(lastMeasuredAt/);
}

function testAutopilotPreviewMetrics() {
  const preview = getAutopilotPreview(getAutopilotConfig());
  assert.equal(typeof preview.metricsCoverage, "number");
  assert.equal(typeof preview.measuredPosts, "number");
  assert.equal(typeof preview.publishedWithUrl, "number");
}

function testTopicClusterClassification() {
  assert.equal(classifyCluster({ published: 1, scheduled: 0, queued: 0, avgSympathy: 6, avgComment: 0 }), "expand");
  assert.equal(classifyCluster({ published: 0, scheduled: 2, queued: 1, avgSympathy: 0, avgComment: 0 }), "watch");
  assert.equal(classifyCluster({ published: 2, scheduled: 0, queued: 0, avgSympathy: 1, avgComment: 0 }), "maintain");
}

function testInflowKeywordScoring() {
  const high = scoreInflowKeyword({ rank: 2, rankChange: 10, ratio: 0.001, existingTopics: 0, publishedTopics: 0 });
  const low = scoreInflowKeyword({ rank: 18, rankChange: -5, ratio: 0.0001, existingTopics: 4, publishedTopics: 3 });
  assert.ok(high > low);
}

function testTopicDedupe() {
  const existing = [
    { title: "파킹통장 금리와 이자 지급일, 하루만 맡겨도 되는 이유", keyword: "파킹통장 금리" },
    { title: "월급이 자꾸 남지 않는 이유 5가지와 지출 관리법", keyword: "월급 남지 않는 이유" },
    { title: "ISA 계좌 혜택과 절세 활용법", keyword: "ISA 계좌" },
  ];
  // 실제 사고 케이스: 하루 간격 같은 키워드 재발행 → 차단되어야 한다
  const dup1 = findNearDuplicate({ title: "파킹통장 금리와 이자, 사회초년생에게 좋은 이유", keyword: "파킹통장 금리" }, existing);
  assert.ok(dup1, "keyword-identical duplicate must be blocked");
  // 키워드 없이도 사실상 같은 제목(소재 토큰 3개+)은 차단
  const dup2 = findNearDuplicate({ title: "월급이 자꾸 남지 않는 이유와 지출 습관 관리법", keyword: null }, existing);
  assert.ok(dup2, "near-identical title must be blocked");
  // 소재 토큰 2개 겹침(같은 소재, 다른 각도)은 허용 — 사용자 판정(2026-07-03)
  const angle = findNearDuplicate({ title: "월급이 남지 않을 때 다시 모으는 법", keyword: null }, existing);
  assert.equal(angle, null, "different-angle topic must pass");
  // 같은 카테고리의 인접(비중복) 소재는 허용. 금융 패턴어(`금리`·`고르는`·`법`)만
  // 겹치는 경우가 여기 해당한다 — WEAK_TOKENS가 이걸 세면 정상 주제가 전부 차단된다.
  const ok1 = findNearDuplicate({ title: "예금 금리와 고르는 법, 만기 자금 운용", keyword: "예금 금리" }, existing);
  assert.equal(ok1, null, "adjacent topic must pass");
  const ok2 = findNearDuplicate({ title: "비상금 파킹통장 이자 계산 시점", keyword: "파킹통장 비상금" }, existing);
  assert.equal(ok2, null, "different angle topic must pass");
}

function testRelatedPostScoring() {
  const strong = scoreRelatedPost({ sameCluster: true, usedCount: 0, sympathyCount: 10, commentCount: 2, articleViews: 4 });
  const weak = scoreRelatedPost({ sameCluster: false, usedCount: 5, sympathyCount: 0, commentCount: 0, articleViews: 0 });
  assert.ok(strong > weak);
}

function testImageQuality() {
  const good = scoreImageQualityItem({ sectionIndex: -1, expected: true, imageUrl: "/x.jpg", status: "done", modelUsed: "gpt-image-2" });
  const bad = scoreImageQualityItem({ sectionIndex: 0, expected: true, imageUrl: null, status: "failed", error: "boom" });
  assert.equal(good.status, "good");
  assert.equal(bad.status, "bad");
  const report = analyzeImageQuality({
    expectedSlots: [{ sectionIndex: -1 }, { sectionIndex: 0 }],
    images: [{ sectionIndex: -1, heading: "", imageUrl: "/x.jpg", status: "done", modelUsed: "gpt-image-2" }],
  });
  assert.equal(report.status, "bad");
  assert.ok(report.recommendations.length > 0);
}

function testTopicUniverseDiscovery() {
  // 같은 실체를 가리키는 서로 다른 검색어가 하나로 합쳐지고, 패턴어만 남은 잡음은 버려진다.
  const entities = discoverEntities([
    { text: "파킹통장 금리 비교", source: "trend", category: SAMPLE_CATEGORY_ALT },
    { text: "파킹통장 한도 사회초년생", source: "autocomplete", category: SAMPLE_CATEGORY_ALT },
    // 실체 없이 패턴어만 있는 자동완성 잡음. `GENERIC_ONLY`·`isUsefulEntity()`가 걸러야 한다.
    { text: "금리 비교 추천 후기", source: "noise", category: SAMPLE_CATEGORY_ALT },
  ]);
  assert.equal(entities.length, 1);
  assert.equal(entities[0].normalizedName, normalizeEntityName(SAMPLE_CLUSTER));
  assert.deepEqual(entities[0].source, ["autocomplete", "trend"]);
  assert.equal(entities[0].evidence.length, 2);
  // 원문을 alias로 보존해야 나중에 어떤 검색어에서 왔는지 추적된다.
  assert.ok(entities[0].aliases.some((alias) => alias.includes("한도")));

  const discovered = discoverEntities([
    { text: "기준금리 전망", source: "trend", category: SAMPLE_CATEGORY },
    // 조사만 붙은 변형. `PARTICLE_SUFFIXES`가 벗겨내 같은 실체로 합쳐져야 한다.
    { text: "기준금리 전망은", source: "autocomplete", category: SAMPLE_CATEGORY },
    { text: "인적공제 조건", source: "autocomplete", category: CAPPED_CATEGORY },
    { text: "연금저축 세금", source: "trend", category: CAPPED_CATEGORY },
    { text: "연금저축 세금에는", source: "autocomplete", category: CAPPED_CATEGORY },
    { text: "청약통장 신청방법", source: "autocomplete", category: "부동산::청약·분양" },
    { text: "ETF 수익률", source: "trend", category: "주식·투자::해외주식·ETF" },
  ]);
  const names = discovered.map((entity) => entity.canonicalName);

  // ⚠️ **금융 복합명사가 잘리지 않는지 보는 단정.** `기준금리`·`인적공제`는 뒷말이 패턴어와
  // 같은 글자인데 **복합명사의 몸통**이다. 접미어 제거를 그대로 적용하면 실체가 `기준`·`인적`
  // 으로 잘리고, 크래시 없이 클러스터·지문이 그 조각으로 뭉쳐 무관한 주제가 중복 판정된다
  // (소제목·이미지 프롬프트에도 `기준`이 주제로 들어간다). `FUSED_ENTITY_SUFFIXES`가 이걸 막는다.
  assert.ok(names.includes("기준금리"), `복합명사가 잘렸다: ${names.join(", ")}`);
  assert.ok(names.includes("인적공제"), `복합명사가 잘렸다: ${names.join(", ")}`);
  assert.ok(names.includes("ETF"));
  // 반대 방향 — 공백으로 떨어진 패턴어는 여전히 떼어내야 한다. 안 떼면 실체가
  // "연금저축 세금"·"청약통장 신청방법"으로 남아 같은 상품의 주제가 전부 다른 실체가 된다.
  assert.ok(names.includes("연금저축"), `패턴어가 안 떨어졌다: ${names.join(", ")}`);
  assert.ok(names.includes("청약통장"), `패턴어가 안 떨어졌다: ${names.join(", ")}`);
  assert.equal(discovered.filter((entity) => entity.canonicalName === "연금저축").length, 1);
  assert.equal(discovered.filter((entity) => entity.canonicalName === "기준금리").length, 1);

  // 같은 이름이라도 **카테고리(entityType)가 다르면 별개 실체다.** `청약`은 부동산에서는
  // 주택 청약이고 주식에서는 공모주 청약이라 합치면 안 된다.
  const crossCategory = discoverEntities([
    { text: "청약 일정", source: "trend", category: "부동산::청약·분양" },
    { text: "청약 일정", source: "trend", category: "주식·투자::국내주식" },
  ]);
  assert.equal(crossCategory.length, 2);
  assert.equal(new Set(crossCategory.map((entity) => entity.normalizedName)).size, 1);
}

function testTopicUniverseFingerprint() {
  const base = {
    entity: "  파킹통장! ",
    intent: "benefit",
    angle: "이자 지급일",
    situation: { audience: "직장인", timing: "월말", environment: null, constraint: null, goal: null, trigger: null },
  };
  assert.equal(buildTopicFingerprint(base), buildTopicFingerprint({ ...base, entity: "파킹통장" }));
  assert.notEqual(buildTopicFingerprint(base), buildTopicFingerprint({ ...base, angle: "한도 주의" }));
  assert.notEqual(
    buildTopicFingerprint(base),
    buildTopicFingerprint({ ...base, situation: { ...base.situation, timing: "월초" } })
  );
}

function testTopicUniverseBlueprintContracts() {
  assert.ok(EXPERIENCE_ARCHETYPES.length >= 20);
  assert.ok(TITLE_ARCHETYPES.length >= 15);
  assert.ok(INTRO_ARCHETYPES.length >= 12);
  assert.ok(STRUCTURE_ARCHETYPES.length >= 10);
  for (const structure of STRUCTURE_ARCHETYPES) {
    assert.ok(structure.h2Count >= 4 && structure.h2Count <= 7);
    assert.ok(structure.quoteCount >= 3 && structure.quoteCount <= 5);
    assert.equal(structure.preClosingChecklist, true);
    assert.equal(structure.closing.required, true);
    assert.equal(structure.imageForEveryNonClosingH2, true);
  }

  // 상황 어휘가 실제로 추출되는 제목을 쓴다 — `extractSituation()`이 금융 어휘로 교체됐고
  // (`사회초년생`·`월급날`), 여기서 null이 나오면 seed에 상황이 안 들어가 아키타입 회피가
  // 제목만으로 결정된다.
  const blueprintInput = {
    title: "월급날마다 파킹통장에 넣어 본 사회초년생의 금리 비교 기록",
    keyword: SAMPLE_KEYWORD,
    category: SAMPLE_CATEGORY_ALT,
    intent: "review",
    cluster: SAMPLE_CLUSTER,
  } as const;
  const first = buildTopicBlueprint(blueprintInput);
  const avoided = buildTopicBlueprint({
    ...blueprintInput,
    recentArchetypes: [first.experienceArchetype, first.titleArchetype, first.introArchetype, first.structureArchetype.id],
  });
  assert.notEqual(avoided.experienceArchetype, first.experienceArchetype);
  assert.notEqual(avoided.titleArchetype, first.titleArchetype);
  assert.notEqual(avoided.introArchetype, first.introArchetype);
  assert.notEqual(avoided.structureArchetype.id, first.structureArchetype.id);
  // ⚠️ `extractSituation()`의 금융 정규식이 실제로 매칭되는지 보는 단정. 안 맞으면 전부
  // null이 되는데 크래시가 없어서, 모든 주제가 상황 없는 지문을 갖게 되고 중복 판정이 뭉친다.
  assert.equal(first.situation.audience, "사회초년생");
  assert.equal(first.situation.timing, "월급날");
  // 의도별 각도(`ANGLES`)가 폴백(intent 문자열 그대로)으로 새지 않는지.
  assert.equal(first.angle, "직접 실행 경험과 재선택 판단");
  assert.equal(first.visualPlan.imageForEveryNonClosingH2, true);
  assert.equal(first.visualPlan.expectedNonClosingH2Images, first.structureArchetype.h2Count - 1);
  assert.equal(first.visualPlan.expectedTotalImages, first.structureArchetype.h2Count);
  assert.ok(first.visualPlan.sceneRolePool.length >= 6);
  const scenes = [first.visualPlan.representative, ...first.visualPlan.sceneRolePool];
  assert.ok(new Set(scenes.map((scene) => scene.role)).size >= 7);
  assert.ok(new Set(scenes.map((scene) => scene.shotType)).size >= 4);
  assert.ok(new Set(scenes.map((scene) => `${scene.subject}:${scene.action}`)).size >= 7);
  // ⚠️ **`minSceneRoles`가 `expectedTotalImages` 미만이면 저장 단계에서 던진다**
  // (`topic-universe-store.ts`의 `minSceneRoles >= expectedTotalImages` 요구). 하한을 5로
  // 낮추면서 h2Count로 올려 잡은 이유가 이것이라, 여기서 두 값의 관계를 고정한다.
  assert.ok(
    first.visualPlan.diversity.minSceneRoles >= first.visualPlan.expectedTotalImages,
    "minSceneRoles가 총 이미지 수보다 작으면 Blueprint 저장이 던진다"
  );
  for (const structure of STRUCTURE_ARCHETYPES) {
    const plan = buildTopicBlueprint({ ...blueprintInput, recentArchetypes: STRUCTURE_ARCHETYPES.filter((item) => item.id !== structure.id).map((item) => item.id) });
    assert.ok(plan.visualPlan.diversity.minSceneRoles >= plan.visualPlan.expectedTotalImages);
    assert.ok(plan.visualPlan.sceneRolePool.length >= plan.visualPlan.expectedNonClosingH2Images);
  }

  const saturatedRecent = [
    first.experienceArchetype,
    first.titleArchetype,
    first.introArchetype,
    first.structureArchetype.id,
    ...EXPERIENCE_ARCHETYPES,
    ...TITLE_ARCHETYPES,
    ...INTRO_ARCHETYPES,
    ...STRUCTURE_ARCHETYPES.map((structure) => structure.id),
  ];
  const saturated = buildTopicBlueprint({ ...blueprintInput, recentArchetypes: saturatedRecent });
  assert.notEqual(saturated.experienceArchetype, first.experienceArchetype);
  assert.notEqual(saturated.titleArchetype, first.titleArchetype);
  assert.notEqual(saturated.introArchetype, first.introArchetype);
  assert.notEqual(saturated.structureArchetype.id, first.structureArchetype.id);
}

function testTopicUniverseDeterminism() {
  assert.equal(candidatePoolTarget(4), 240);
  assert.equal(candidatePoolTarget(10), 450);
  assert.equal(candidatePoolTarget(12), 540);
  const input = {
    title: "연말정산 전에 연금저축 납입액을 조정한 기록",
    keyword: "연금저축 납입액",
    category: CAPPED_CATEGORY,
    intent: "eligibility",
    cluster: "연금저축",
    rationale: "공제 한도를 몰라서 찾음",
  };
  const one = buildTopicBlueprint(input);
  const two = buildTopicBlueprint(input);
  assert.deepEqual(one, two);
  // `rationale`은 지문에 들어가지 않는다 — 같은 주제를 트렌드에서 봤든 자동완성에서 봤든
  // 같은 글이므로, 발견 경로가 다르다는 이유로 중복 판정을 빠져나가면 안 된다.
  assert.equal(
    buildTopicBlueprint({ ...input, rationale: "사회초년생 관심도가 높은 자동완성" }).fingerprint,
    buildTopicBlueprint({ ...input, rationale: "트렌드에서 발견" }).fingerprint
  );
  // ⚠️ 금융의 "계절성"은 기온이 아니라 **일정성**이다. `extractSeasonalContext()`의 어휘가
  // 절기에서 일정으로 바뀌었으므로, 연말정산 같은 대표 일정이 실제로 잡히는지 확인한다.
  // 안 잡히면 시기 글이 상시 글과 구분되지 않고, 이월된 초안이 시기를 지나 발행된다.
  assert.equal(one.seasonalContext.occasion, "연말정산");
  assert.equal(one.seasonalContext.season, "연말");
  assert.deepEqual(summarizeBlueprintDiversity([one, two]), {
    archetypeCounts: {
      [one.experienceArchetype]: 2,
      [one.titleArchetype]: 2,
      [one.introArchetype]: 2,
      [one.structureArchetype.id]: 2,
    },
    entityCounts: { 연금저축: 2 },
    // `ANGLES["eligibility"]`. 폴백으로 새면 여기 `"eligibility"`가 그대로 들어온다.
    angleCounts: { "자격 조건과 제외 대상": 2 },
  });
}

function testSectionStructureAssembler() {
  for (const structure of STRUCTURE_ARCHETYPES) {
    const input = {
      structure,
      subject: "예금 만기 시점",
      sourceKey: "예금 만기 시점|금융·재테크",
      experienceArchetype: "시간대비교",
      experienceMoments: EXPERIENCE_PROFILES.시간대비교.bodyMoments,
      closingDirection: EXPERIENCE_PROFILES.시간대비교.closingDirection,
      imageRoles: ["context", "detail", "process", "comparison", "result", "caution"],
    } as const;
    const snapshot = JSON.stringify(input);
    const first = assembleSectionStructure(input);
    const second = assembleSectionStructure(input);
    assert.deepEqual(first, second);
    assert.equal(JSON.stringify(input), snapshot);
    assert.equal(first.sections.length, structure.h2Count);
    assert.equal(first.sections.at(-1)?.heading, "마무리");
    assert.equal(first.sections.at(-1)?.imageRole, null);
    const nonClosing = first.sections.slice(0, -1);
    assert.equal(nonClosing.reduce((sum, section) => sum + section.quoteCount, 0), structure.quoteCount);
    assert.equal(nonClosing.filter((section) => section.checklist).length, 1);
    assert.equal(nonClosing.at(-1)?.checklist, true);
    assert.ok(nonClosing.every((section) => section.imageRole));
    assert.ok(nonClosing.filter((section) => section.experienceMoment).length >= 2);
    assert.equal(new Set(first.sections.map((section) => section.heading)).size, first.sections.length);
    const prompt = buildSectionStructurePrompt(first);
    assert.match(prompt, /H2 구조 조립 필수 계약/);
    assert.ok(first.sections.every((section) => prompt.includes(`## ${section.heading}`)));
  }

  const structure = STRUCTURE_ARCHETYPES[1];
  const plan = assembleSectionStructure({
    structure,
    subject: "연말정산 서류",
    sourceKey: "연말정산 서류|금융·재테크",
    experienceArchetype: "실패후조정",
    experienceMoments: EXPERIENCE_PROFILES.실패후조정.bodyMoments,
    closingDirection: EXPERIENCE_PROFILES.실패후조정.closingDirection,
    imageRoles: ["context", "detail", "process", "comparison"],
  });
  const body = [
    "저는 연말정산 서류를 빠뜨려서 직접 다시 확인했습니다.",
    ...plan.sections.flatMap((section) => {
      const lines = [`## ${section.heading}`, section.experienceMoment ? `저는 직접 ${section.experienceMoment}` : section.purpose];
      for (let index = 0; index < section.quoteCount; index++) lines.push(":::quote", `확인한 기준 ${index + 1}입니다.`, ":::");
      if (section.checklist) lines.push("- 서류 목록 확인", "- 제출 기한 확인", "- 공제 항목 기록");
      return lines;
    }),
  ].join("\n");
  const blueprint = {
    experienceArchetype: "실패후조정",
    structureArchetype: { ...structure, sectionPlan: plan },
  };
  const good = analyzeDraftQuality({ title: "연말정산 서류 준비 경험", keyword: "연말정산 서류", bodyMd: body, blueprint });
  assert.equal(good.checks.find((check) => check.label === "H2 청사진")?.status, "good");
  const changed = analyzeDraftQuality({
    title: "연말정산 서류 준비 경험",
    keyword: "연말정산 서류",
    bodyMd: body.replace(`## ${plan.sections[0].heading}`, "## 바뀐 제목"),
    blueprint,
  });
  assert.equal(changed.checks.find((check) => check.label === "H2 청사진")?.status, "bad");
}

function testExperienceArchetypeProfiles() {
  assert.equal(Object.keys(EXPERIENCE_PROFILES).length, 22);
  assert.deepEqual(Object.keys(EXPERIENCE_PROFILES).toSorted(), [...EXPERIENCE_ARCHETYPES].toSorted());
  for (const id of EXPERIENCE_ARCHETYPES) {
    const experienceProfile = getExperienceProfile(id);
    assert.ok(experienceProfile);
    assert.equal(experienceProfile.id, id);
    assert.ok(experienceProfile.label.trim());
    assert.ok(experienceProfile.introDirection.trim());
    assert.ok(experienceProfile.bodyMoments.length >= 2);
    assert.ok(experienceProfile.closingDirection.trim());
    assert.ok(experienceProfile.detailAxes.length >= 4);
    assert.ok(experienceProfile.avoidPhrases.length >= 2);
    assert.ok(experienceProfile.signals.length >= 2);
  }
  assert.ok(new Set(Object.values(EXPERIENCE_PROFILES).map((item) => item.outcomeTone)).size >= 6);
  assert.equal(getExperienceProfile("없는유형"), null);

  const requested = resolveExperiencePlan({
    requestedArchetype: "중단",
    title: "같은 제목",
    keyword: "같은 키워드",
    recentArchetypes: ["중단"],
  });
  assert.equal(requested.archetype, "중단");
  assert.equal(requested.outcomeTone, "stopped");
  // intent 비호환 요청은 거부되고 다른 아키타입으로 대체돼야 한다.
  //
  // **존재하는 아키타입과 존재하는 intent로 써야 의미가 있다.** 복제 원본은
  // `"공복식후비교"`(Phase 2-2에서 `조건비교`로 교체)와 `intent: "psychology"`
  // (Phase 2-8에서 `outlook`으로 교체)를 넣고 있었는데, 없는 아키타입은 요청 자체가
  // null이 되므로 `notEqual`이 **항상 참**이 되어 이 경로를 전혀 검사하지 않았다.
  // 그래서 둘 다 실재하는 값인지 먼저 단정한다.
  assert.ok(EXPERIENCE_ARCHETYPES.includes("조건비교"), "픽스처 아키타입이 사라졌다");
  assert.equal(isExperienceArchetypeCompatible("조건비교", "outlook"), false, "픽스처가 비호환 조합이 아니다");
  const incompatibleRequested = resolveExperiencePlan({
    requestedArchetype: "조건비교",
    title: "기준금리 전망을 정리한 기록",
    keyword: "기준금리 전망",
    recentArchetypes: [],
    intent: "outlook",
  });
  assert.notEqual(incompatibleRequested.archetype, "조건비교");
  assert.ok(isExperienceArchetypeCompatible(incompatibleRequested.archetype, "outlook"));

  const recent = ["첫시도", "중단"];
  const input = { title: "적금 납입일을 직접 바꿔 본 기록", keyword: "적금 납입일", recentArchetypes: recent } as const;
  const snapshot = [...recent];
  const first = resolveExperiencePlan(input);
  const second = resolveExperiencePlan(input);
  assert.deepEqual(first, second);
  assert.ok(!recent.includes(first.archetype));
  assert.deepEqual(recent, snapshot);

  const saturatedRecent = [...EXPERIENCE_ARCHETYPES];
  const saturatedSnapshot = [...saturatedRecent];
  const saturated = resolveExperiencePlan({
    title: "포화 이력에서 선택",
    recentArchetypes: saturatedRecent,
  });
  assert.equal(saturated.archetype, EXPERIENCE_ARCHETYPES.at(-1));
  assert.deepEqual(saturatedRecent, saturatedSnapshot);
}

function testExperiencePromptContract() {
  const plan = resolveExperiencePlan({ requestedArchetype: "실패후조정", title: "실패 뒤 조정", recentArchetypes: [] });
  const snapshot = JSON.stringify(plan);
  const prompt = buildExperiencePrompt(plan, { h2Count: 6, quoteCount: 4 });
  const metadata = buildExperienceMetadata(plan, STRUCTURE_ARCHETYPES[2]);
  assert.match(prompt, /경험 구성 필수 계약/);
  assert.match(prompt, /본문 장면 1:/);
  assert.match(prompt, /본문 장면 2:/);
  assert.match(prompt, /H2는 정확히 6개\(4~7개\)/);
  assert.match(prompt, /인용구는 정확히 4개\(3~5개\)/);
  assert.match(prompt, /체크리스트/);
  assert.match(prompt, /closing/);
  assert.match(prompt, /closing을 제외한 모든 H2마다 이미지 1개/);
  assert.match(prompt, /총 5개가 자동으로 붙는다/);
  assert.equal(JSON.stringify(plan), snapshot);
  assert.deepEqual(JSON.parse(JSON.stringify(metadata)), metadata);
  assert.equal(metadata.archetype, "실패후조정");
  assert.equal(metadata.structure.closingRequired, true);
  assert.equal(metadata.structure.imageForEveryNonClosingH2, true);
}

function testDraftUserPromptContract() {
  // 픽스처 카테고리·intent는 **실재하는 값이어야 한다.** 복제 원본은 `"리빙::리빙 정보"`와
  // `intent: "storage"`를 넘기고 있었는데, 둘 다 Phase 2에서 사라진 이름이라
  // `CATEGORY_GUIDES` 조회와 `ANGLES` 조회가 조용히 폴백했다 — 즉 카테고리 가이드가
  // 프롬프트에 붙는지를 검사하지 않는 상태로 통과했다.
  const promptTitle = "파킹통장 금리를 놓친 뒤 조건을 다시 정리한 경험";
  const baseBlueprint = {
    ...buildTopicBlueprint({
      title: promptTitle,
      keyword: SAMPLE_KEYWORD,
      category: SAMPLE_CATEGORY_ALT,
      intent: SAMPLE_INTENT,
    }),
    experienceArchetype: "실패후조정",
  };
  const plan = resolveExperiencePlan({
    requestedArchetype: baseBlueprint.experienceArchetype,
    title: promptTitle,
    keyword: SAMPLE_KEYWORD,
    recentArchetypes: ["첫시도", "중단"],
  });
  const structure = STRUCTURE_ARCHETYPES[1];
  const sectionPlan = assembleSectionStructure({
    structure,
    subject: baseBlueprint.entity.canonicalName,
    sourceKey: `${SAMPLE_KEYWORD}|${SAMPLE_CATEGORY_ALT}`,
    experienceArchetype: plan.archetype,
    experienceMoments: plan.profile.bodyMoments,
    closingDirection: plan.profile.closingDirection,
    imageRoles: baseBlueprint.visualPlan.sceneRolePool.map((scene) => scene.role),
  });
  const blueprint = {
    ...baseBlueprint,
    structureArchetype: { ...structure, sectionPlan },
  };
  const experiencePrompt = buildExperiencePrompt(plan, {
    h2Count: blueprint.structureArchetype.h2Count,
    quoteCount: blueprint.structureArchetype.quoteCount,
  });
  const promptTopic = {
    id: 1,
    title: promptTitle,
    keyword: SAMPLE_KEYWORD,
    category: SAMPLE_CATEGORY_ALT,
    difficulty: 2,
    status: "drafting" as const,
    topic_intent: SAMPLE_INTENT,
    topic_cluster: SAMPLE_CLUSTER,
    suggestion_reason: "조건 비교 검색 의도",
  };
  const prompt = buildDraftUserPrompt(promptTopic, blueprint, experiencePrompt, ["첫시도", "중단"]);

  assert.match(prompt, /실패 뒤 방법을 바꾼 경험 \(실패후조정\)/);
  assert.match(prompt, new RegExp(plan.profile.bodyMoments[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(prompt, /최근 실제 초안 경험 유형[\s\S]*첫시도, 중단/);
  assert.match(prompt, /H2 5개, :::quote 4개/);
  assert.match(prompt, /비마무리 H2마다 이미지 4개가 자동 배치/);
  assert.match(prompt, /Blueprint 구조 계약은 아래 일반 카테고리 가이드보다 우선/);
  assert.match(prompt, /H2 구조 조립 필수 계약/);
  assert.ok(sectionPlan.sections.every((section) => prompt.includes(`## ${section.heading}`)));
  assert.match(prompt, /<title>\/<meta>\/<tags>\/<body>/);
  // 카테고리 가이드가 실제로 붙는지. 없는 카테고리를 넘기면 `categoryGuide()`가 조용히
  // null을 돌려주고 톤 분기가 사라지므로, 픽스처가 실재하는 카테고리인지를 여기서 받는다.
  assert.ok(prompt.includes(CATEGORY_GUIDES[SAMPLE_CATEGORY_ALT]), "카테고리 가이드가 프롬프트에 없다");
  // intent도 실재해야 한다 — `ANGLES`에 없으면 각도가 intent 문자열 그대로 폴백한다.
  assert.notEqual(blueprint.angle, SAMPLE_INTENT, "intent가 ANGLES 폴백으로 샜다");

  const studioSelection = createContentStudioSelection(null, contentStudioContext({
    primaryQuery: blueprint.primaryQuery,
    entity: blueprint.entity,
    intent: blueprint.intent,
    angle: blueprint.angle,
    assignedTitleArchetype: blueprint.titleArchetype,
    assignedIntroArchetype: blueprint.introArchetype,
  }), "test-studio", "candidate unavailable");
  const studioPrompt = buildDraftUserPrompt(
    promptTopic,
    blueprint,
    experiencePrompt,
    ["첫시도", "중단"],
    studioSelection
  );
  assert.match(studioPrompt, /\[확정 제목·도입 계약\]/);
  assert.ok(studioPrompt.includes(`선택 제목 archetype: ${studioSelection.selectedTitleArchetype}`));
  assert.ok(studioPrompt.includes(`선택 도입 archetype: ${studioSelection.selectedIntroArchetype}`));
  assert.ok(studioPrompt.includes(`정확한 제목: ${studioSelection.selectedTitle}`));
  assert.ok(studioPrompt.includes(studioSelection.selectedIntro));
  assert.match(studioPrompt, /<title>에는 위 정확한 제목을 글자 하나도 바꾸지 말고 출력/);
  assert.match(studioPrompt, /<body>는 위 정확한 조립 도입으로 시작/);
  assert.equal(
    buildDraftUserPrompt(promptTopic, blueprint, experiencePrompt, ["첫시도", "중단"], null),
    prompt,
    "studio null must preserve the existing writer prompt"
  );
}

async function testDraftContentStudioSourceContract() {
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/draft-generation.ts"), "utf8");
  assert.match(source, /loadRecentDraftTitleIntroSnapshots\(conn, 30, topic\.id\)/);
  assert.match(source, /generateContentStudioSelection\(\{[\s\S]*?signal: abortController\.signal/);
  assert.match(source, /messages\.stream\([\s\S]*?\{ signal: abortController\.signal \}/);
  assert.match(source, /studioSelection = null/);
  assert.match(source, /const finalTitle = studioSelection\?\.selectedTitle \?\? parsed\.title/);
  assert.match(source, /replaceBodyIntro\(normalizedBodyMd, studioSelection\.selectedIntro\)/);
  assert.ok(
    source.indexOf("replaceBodyIntro(normalizedBodyMd, studioSelection.selectedIntro)") < source.indexOf("const quality = analyzeDraftQuality"),
    "selected intro must be installed before quality analysis"
  );
  assert.match(source, /quality_report, title_candidates, generation_choices, generated_at/);
  assert.match(source, /studioSelection \? JSON\.stringify\(studioSelection\) : null/);
  assert.match(source, /studioModel:[\s\S]*studioFallback:[\s\S]*studioTitleArchetype:[\s\S]*studioIntroArchetype:[\s\S]*writerTitleOverridden:/);
  assert.match(source, /sectionSourceKey[\s\S]*sectionPlan\.sourceKey !== sectionSourceKey/);
  assert.doesNotMatch(
    source.match(/if \(experiencePlan\.archetype !== blueprint\.experienceArchetype\) \{[\s\S]*?\n  \}/)?.[0] ?? "",
    /insertTopicBlueprint/,
    "experience correction must not persist a stale section plan before rebuilding it"
  );
  assert.ok(
    source.indexOf("await llmStream.finalMessage()") < source.indexOf("const replaceDrafts = conn.transaction"),
    "draft replacement transaction must start only after writer completion"
  );
  assert.ok(
    source.indexOf('SELECT id FROM drafts WHERE topic_id = ?') < source.indexOf('DELETE FROM drafts WHERE topic_id = ?'),
    "old draft ids must remain captured inside the replacement transaction"
  );
}

async function testDraftGenerationChoicesUiContract() {
  const root = process.cwd();
  const [page, route, bodyImagesRoute] = await Promise.all([
    fs.readFile(path.join(root, "src/app/edit/[id]/page.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/api/drafts/[id]/route.ts"), "utf8"),
    fs.readFile(path.join(root, "src/app/api/drafts/[id]/body-images/route.ts"), "utf8"),
  ]);
  assert.match(page, /generation_choices: string \| null/);
  assert.match(page, /function parseGenerationChoices/);
  assert.match(page, /<GenerationChoicesPanel choices=\{generationChoices\} draft=\{draft\} \/>/);
  assert.match(page, /생성 후 편집됨/);
  assert.match(page, /전체 제목 후보/);
  assert.match(page, /전체 도입 후보/);
  assert.match(page, /<StructurePlanPanel plan=\{draft\.experience_metadata\?\.structure\.sectionPlan\}/);
  assert.match(page, /H2 구조 계획/);
  assert.match(page, /구조 편집됨/);
  assert.match(page, /fetch\(`\/api\/drafts\/\$\{id\}\/body-images`/);
  const patchPayload = page.match(/body: JSON\.stringify\(\{([\s\S]*?)\}\),/)?.[1] ?? "";
  assert.ok(patchPayload);
  assert.doesNotMatch(patchPayload, /generation_choices/);
  assert.match(route, /for \(const k of \["title", "body_md", "tags", "meta_description", "tistory_category"\]\)/);
  assert.doesNotMatch(route, /\["title", "body_md", "tags", "meta_description", "tistory_category", "generation_choices"\]/);
  assert.match(bodyImagesRoute, /storedImage\?\.heading === s\.heading/);
}

function testDraftSystemPromptContract() {
  // 구조 계약 — `content-quality.ts`의 채점기와 같은 수량을 요구해야 한다. 한쪽만 풀면
  // 지시대로 쓴 초안이 감점된다(anthropic.ts 상단 주석의 경고).
  assert.match(DRAFT_SYSTEM_PROMPT, /\[경험 구성 필수 계약\]/);
  assert.match(DRAFT_SYSTEM_PROMPT, /경험 archetype과 표현 방향을 임의로 다른 유형으로 바꾸지 마세요/);
  assert.match(DRAFT_SYSTEM_PROMPT, /소제목\(`##`\) 4~7개/);
  assert.match(DRAFT_SYSTEM_PROMPT, /\*\*3~5개 섹션을 골라/);
  assert.match(DRAFT_SYSTEM_PROMPT, /마무리" \*\*직전 섹션\*\*은 체크리스트/);
  assert.match(DRAFT_SYSTEM_PROMPT, /비마무리 H2별 이미지는 발행 단계에서 자동으로 붙으므로/);

  // 경험 동사가 금융 행동이어야 한다. 건강 어휘(`먹어보고`)가 남으면 프롬프트는 음식 경험을
  // 요구하는데 `EXPERIENCE_MARKER`는 금융 동사를 인정하는 상태가 되어 서로 어긋난다.
  assert.match(DRAFT_SYSTEM_PROMPT, /직접 가입해보고·비교해보고·계산해본 경험/);
  assert.match(DRAFT_SYSTEM_PROMPT, /가입했다·해지했다·비교했다·계산했다/);

  // ⚠️ **금융 정보 안전 규칙.** 유사투자자문 소지를 피하는 조항이고 `OVERCLAIM_RE`가 같은
  // 기준으로 채점한다. 프롬프트에서 빠지면 LLM이 단정 표현을 쓰고 품질 게이트에서 -45를
  // 맞는다 — 즉 "생성은 되는데 전부 감점"이라는 조용한 실패가 된다.
  assert.match(DRAFT_SYSTEM_PROMPT, /## 금융 정보 안전 규칙/);
  assert.match(DRAFT_SYSTEM_PROMPT, /개별 종목의 매수·매도를 권유하지 않음/);
  assert.match(DRAFT_SYSTEM_PROMPT, /목표가·수익률 예측도 ❌/);
  assert.match(DRAFT_SYSTEM_PROMPT, /원금 보장/);
  assert.match(DRAFT_SYSTEM_PROMPT, /조회 시점을 밝히고/);
  assert.match(DRAFT_SYSTEM_PROMPT, /시행 시점과 개정 가능성/);
  // 출처 목록은 `SOURCE_RE`가 인정하는 기관과 같아야 한다. 프롬프트가 다른 기관을 시키면
  // 초안에 출처가 있어도 `safetyScore`가 -12 된다.
  for (const source of ["한국은행", "금융감독원", "국세청", "통계청"]) {
    assert.ok(DRAFT_SYSTEM_PROMPT.includes(source), `출처 기관 누락: ${source}`);
  }
  // 건강 도메인의 안전 규칙이 남아 있으면 안 된다 — 금융 글에 의료 면책이 붙는다.
  assert.doesNotMatch(DRAFT_SYSTEM_PROMPT, /의료|질병|복용|영양제|효능/);

  // 인사말은 `brand.ts`가 유일한 출처다. 프롬프트가 문구를 다시 적으면 드리프트가 생기고,
  // `naver-worker.ts`의 `splitIntroAfterGreeting()`이 대표 이미지 위치를 못 찾는다.
  assert.ok(DRAFT_SYSTEM_PROMPT.includes(GREETING), "인사말 3줄이 brand.ts와 다르다");
  assert.ok(DRAFT_SYSTEM_PROMPT.includes(BLOG_NAME));
}

function testExperienceCompositionInspection() {
  const experienceProfile = EXPERIENCE_PROFILES.실패후조정;
  const good = inspectExperienceComposition(`제가 처음 직접 시도했을 때는 기대와 달리 실패했습니다.

## 처음 실패한 장면
당시 양을 잘못 잡았고, 저는 불편을 직접 확인했습니다.

## 조건을 바꾼 재시도
원인을 기록한 뒤 한 조건을 바꿔 다시 시도했습니다.

## 전후 차이
제가 같은 시간에 비교했더니 이전보다 나았지만 한계도 느꼈습니다.

## 최종 판단
저는 직접 비교한 경험을 바탕으로 다음에는 같은 조건을 유지하되 불편하면 중단하겠습니다.`, experienceProfile);
  assert.equal(good.status, "good");
  assert.equal(good.metrics.introExperience, true);
  assert.ok(good.metrics.experiencedBodySections >= 2);
  assert.equal(good.metrics.closingExperience, true);
  assert.equal(good.metrics.closingJudgment, true);
  assert.ok(good.metrics.signalMatches.length > 0);

  const warn = inspectExperienceComposition(`제가 직접 해봤습니다.

## 첫 장면
저는 같은 시간에 직접 확인했습니다.

## 두 번째 장면
제가 다른 조건에서 직접 비교했습니다.

## 마무리
제 판단은 이 조건을 선택해 유지하는 것입니다.`, experienceProfile);
  assert.equal(warn.status, "bad");
  assert.equal(warn.metrics.introExperience, true);
  assert.equal(warn.metrics.experiencedBodySections, 2);
  assert.equal(warn.metrics.signalMatches.length, 0);

  const bad = inspectExperienceComposition(`일반적인 원리와 기준을 설명합니다.

## 사용법
정해진 순서를 안내합니다.

## 정리
주의사항을 요약합니다.`, experienceProfile);
  assert.equal(bad.status, "bad");
  assert.equal(bad.metrics.experienceMarkerCount, 0);
}

function testTopicUniverseStore() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    const firstSeen = "2000-01-01 00:00:00";
    // 카테고리는 `CATEGORY_OPTIONS`에 실재하는 `"부모::자식"`을 쓴다. `discoverEntities()`가
    // 여기서 `entityType`을 파생하므로(`금융-재테크-예적금-파킹통장`), 없는 카테고리를
    // 넘기면 실제로는 만들어지지 않는 entityType을 검증하게 된다.
    const candidate = discoverEntities([{ text: "청년도약계좌 조건", source: "trend", category: "금융·재테크::예적금·파킹통장" }])[0];
    assert.equal(candidate.entityType, "금융-재테크-예적금-파킹통장");
    const entityId = upsertContentEntity(conn, candidate);
    conn.prepare("UPDATE content_entities SET first_seen_at = ? WHERE id = ?").run(firstSeen, entityId);
    upsertContentEntity(conn, {
      ...candidate,
      aliases: [...candidate.aliases, "청년도약계좌만기"],
      source: "autocomplete",
      evidence: ["청년도약계좌 만기 후기"],
    });
    const entityRow = conn.prepare("SELECT aliases, source, first_seen_at AS firstSeen FROM content_entities WHERE id = ?")
      .get(entityId) as { aliases: string; source: string; firstSeen: string };
    assert.equal(entityRow.firstSeen, firstSeen);
    assert.ok((JSON.parse(entityRow.aliases) as string[]).includes("청년도약계좌만기"));
    // sources·evidence는 병합 후 정렬된다 — 순서를 단정해 병합이 append로 바뀌는 걸 잡는다.
    assert.deepEqual(JSON.parse(entityRow.source), {
      sources: ["autocomplete", "trend"],
      evidence: ["청년도약계좌 만기 후기", "청년도약계좌 조건"],
    });

    const blueprint = buildTopicBlueprint({
      title: "청년도약계좌 조건과 신청 후기",
      keyword: "청년도약계좌 조건",
      category: "금융·재테크::예적금·파킹통장",
      intent: "eligibility",
      cluster: "청년도약계좌",
    });
    const experienceProfile = getExperienceProfile(blueprint.experienceArchetype);
    assert.ok(experienceProfile);
    const sectionPlan = assembleSectionStructure({
      structure: blueprint.structureArchetype,
      subject: blueprint.entity.canonicalName,
      sourceKey: "청년도약계좌|금융·재테크::예적금·파킹통장",
      experienceArchetype: blueprint.experienceArchetype,
      experienceMoments: experienceProfile.bodyMoments,
      closingDirection: experienceProfile.closingDirection,
      imageRoles: blueprint.visualPlan.sceneRolePool.map((scene) => scene.role),
    });
    const plannedBlueprint = {
      ...blueprint,
      structureArchetype: { ...blueprint.structureArchetype, sectionPlan },
    };
    const insertTopic = conn.prepare("INSERT INTO topics (title, category) VALUES (?, '금융·재테크::예적금·파킹통장')");
    const topicOne = Number(insertTopic.run("shadow one").lastInsertRowid);
    const topicTwo = Number(insertTopic.run("shadow two").lastInsertRowid);
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        structureArchetype: { ...blueprint.structureArchetype, h2Count: 3 },
      }),
      /H2·인용구·체크리스트/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        visualPlan: { ...blueprint.visualPlan, sceneRolePool: [] },
      }),
      /visual plan/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        visualPlan: {
          ...blueprint.visualPlan,
          sceneRolePool: blueprint.visualPlan.sceneRolePool.map(() => blueprint.visualPlan.sceneRolePool[0]),
        },
      }),
      /visual plan/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        experienceArchetype: "지원하지않는경험",
      }),
      /archetype/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...plannedBlueprint,
        structureArchetype: {
          ...plannedBlueprint.structureArchetype,
          sectionPlan: { ...sectionPlan, experienceArchetype: "다른경험" },
        },
      }),
      /H2 섹션 계획/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...plannedBlueprint,
        structureArchetype: {
          ...plannedBlueprint.structureArchetype,
          sectionPlan: {
            ...sectionPlan,
            sections: sectionPlan.sections.map((section) => section.heading === "마무리" ? { ...section, quoteCount: 1 } : section),
          },
        },
      }),
      /H2 섹션 계획/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        structureArchetype: { ...blueprint.structureArchetype, label: "다른 구조" },
      }),
      /archetype/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        visualPlan: {
          ...blueprint.visualPlan,
          diversity: { ...blueprint.visualPlan.diversity, variedActions: false as true },
        },
      }),
      /visual plan/
    );
    insertTopicBlueprint(conn, topicOne, plannedBlueprint);
    insertTopicBlueprint(conn, topicTwo, blueprint);
    insertTopicBlueprint(conn, topicOne, { ...plannedBlueprint, primaryQuery: "수정된 질의" });
    const rows = conn.prepare("SELECT topic_id AS topicId, primary_query AS primaryQuery, fingerprint, situation, seasonal_context AS season, visual_plan AS visual FROM topic_blueprints ORDER BY topic_id")
      .all() as { topicId: number; primaryQuery: string; fingerprint: string; situation: string; season: string; visual: string }[];
    assert.equal(rows.length, 2);
    assert.equal(rows[0].primaryQuery, "수정된 질의");
    assert.equal(rows[0].fingerprint, rows[1].fingerprint);
    assert.deepEqual(JSON.parse(rows[0].situation), blueprint.situation);
    assert.deepEqual(JSON.parse(rows[0].season), blueprint.seasonalContext);
    assert.deepEqual(JSON.parse(rows[0].visual), blueprint.visualPlan);
    assert.deepEqual(loadTopicBlueprint(conn, topicOne)?.structureArchetype.sectionPlan, sectionPlan);
    conn.prepare(
      `UPDATE topic_blueprints
       SET experience_archetype = ?, title_archetype = ?, intro_archetype = ?, structure_archetype = ?
       WHERE topic_id = ?`
    ).run("최근 경험", "최근 제목", "최근 도입", JSON.stringify({ ...blueprint.structureArchetype, id: "recent-structure" }), topicTwo);
    assert.deepEqual(loadRecentArchetypes(conn, 1), ["최근 경험", "최근 제목", "최근 도입", "recent-structure"]);
    assert.equal(loadRecentArchetypes(conn, 0).length, 0);
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicOne);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM topic_blueprints WHERE topic_id = ?").get(topicOne) as { count: number }).count, 0);
  } finally {
    conn.close();
  }
}

function testTopicUniverseReadHelpers() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    const insertTopic = conn.prepare("INSERT INTO topics (title, category) VALUES (?, ?)");
    const oldTopic = Number(insertTopic.run("오래된 draft", SAMPLE_CATEGORY).lastInsertRowid);
    const newTopic = Number(insertTopic.run("최신 draft", SAMPLE_CATEGORY).lastInsertRowid);
    const queuedTopic = Number(insertTopic.run("draft 없는 queued blueprint", SAMPLE_CATEGORY).lastInsertRowid);
    const oldBlueprint = buildTopicBlueprint({ title: "일주일 동안 직접 기록", category: SAMPLE_CATEGORY, intent: "review" });
    const newBlueprint = buildTopicBlueprint({ title: "중단한 직접 경험", category: SAMPLE_CATEGORY, intent: "review" });
    const queuedBlueprint = buildTopicBlueprint({ title: "아직 생성하지 않은 경험", category: SAMPLE_CATEGORY, intent: "review" });
    insertTopicBlueprint(conn, oldTopic, { ...oldBlueprint, experienceArchetype: "일주일기록" });
    insertTopicBlueprint(conn, newTopic, { ...newBlueprint, experienceArchetype: "중단" });
    insertTopicBlueprint(conn, queuedTopic, { ...queuedBlueprint, experienceArchetype: "첫시도" });

    const loaded = loadTopicBlueprint(conn, oldTopic);
    assert.ok(loaded);
    assert.deepEqual(loaded, { ...oldBlueprint, experienceArchetype: "일주일기록" });
    assert.equal(loadTopicBlueprint(conn, 999_999), null);

    const insertDraft = conn.prepare(
      "INSERT INTO drafts (topic_id, title, body_md, generated_at) VALUES (?, ?, '# body', ?)"
    );
    insertDraft.run(oldTopic, "old", "2026-07-10 10:00:00");
    insertDraft.run(newTopic, "new", "2026-07-11 10:00:00");
    assert.deepEqual(loadRecentDraftExperienceArchetypes(conn), ["중단", "일주일기록"]);
    assert.deepEqual(loadRecentDraftExperienceArchetypes(conn, 30, newTopic), ["일주일기록"]);
    assert.deepEqual(loadRecentDraftExperienceArchetypes(conn, 1), ["중단"]);
    assert.deepEqual(loadRecentDraftExperienceArchetypes(conn, 0), []);

    conn.prepare("UPDATE topic_blueprints SET situation = '{\"audience\":42}' WHERE topic_id = ?").run(oldTopic);
    assert.equal(loadTopicBlueprint(conn, oldTopic), null);
    conn.prepare("UPDATE topic_blueprints SET situation = ? WHERE topic_id = ?").run(JSON.stringify(oldBlueprint.situation), oldTopic);
    conn.prepare("UPDATE topic_blueprints SET visual_plan = '{}' WHERE topic_id = ?").run(oldTopic);
    assert.equal(loadTopicBlueprint(conn, oldTopic), null);
  } finally {
    conn.close();
  }
}

async function testDraftRouteExperienceMetadata() {
  const conn = db();
  const topic = conn.prepare(
    `INSERT INTO topics (title, keyword, category, difficulty, status)
     VALUES (?, ?, ?, 1, 'review')`
  ).run("실패 뒤 조건을 바꾼 기록", "조건 조정", SAMPLE_CATEGORY);
  const topicId = Number(topic.lastInsertRowid);
  try {
    const generatedBlueprint = Array.from({ length: 50 }, (_, index) => buildTopicBlueprint({
      title: `실패 뒤 조건을 바꾼 기록 ${index}`,
      keyword: `조건 조정 ${index}`,
      category: SAMPLE_CATEGORY,
      intent: "how_to",
    })).find((candidate) => candidate.structureArchetype.h2Count === 5 && candidate.structureArchetype.quoteCount === 4);
    assert.ok(generatedBlueprint);
    const sectionPlan = assembleSectionStructure({
      structure: generatedBlueprint.structureArchetype,
      subject: generatedBlueprint.entity.canonicalName,
      sourceKey: `${SAMPLE_KEYWORD}|${SAMPLE_CATEGORY}`,
      experienceArchetype: "실패후조정",
      experienceMoments: EXPERIENCE_PROFILES.실패후조정.bodyMoments,
      closingDirection: EXPERIENCE_PROFILES.실패후조정.closingDirection,
      imageRoles: generatedBlueprint.visualPlan.sceneRolePool.map((scene) => scene.role),
    });
    const blueprint = {
      ...generatedBlueprint,
      experienceArchetype: "실패후조정",
      structureArchetype: { ...generatedBlueprint.structureArchetype, sectionPlan },
    };
    insertTopicBlueprint(conn, topicId, blueprint);
    const draft = conn.prepare(
      `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, tistory_category, generated_at)
       VALUES (?, ?, ?, '', '', ?, datetime('now'))`
    ).run(topicId, "조건 조정 초안", blueprintQualityBody(), SAMPLE_CATEGORY);
    const draftId = Number(draft.lastInsertRowid);

    const getResponse = await getDraft(new Request(`http://localhost/api/drafts/${draftId}`), {
      params: Promise.resolve({ id: String(draftId) }),
    });
    const getPayload = await getResponse.json() as { experience_metadata: ReturnType<typeof buildExperienceMetadata> | null };
    assert.equal(getResponse.status, 200);
    assert.equal(getPayload.experience_metadata?.archetype, "실패후조정");
    assert.equal(getPayload.experience_metadata?.structure.id, STRUCTURE_ARCHETYPES[1].id);
    assert.deepEqual(getPayload.experience_metadata?.structure.sectionPlan, sectionPlan);

    const patchResponse = await patchDraft(new Request(`http://localhost/api/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body_md: blueprintQualityBody(), experience_metadata: { archetype: "중단" } }),
    }), { params: Promise.resolve({ id: String(draftId) }) });
    const patchPayload = await patchResponse.json() as {
      quality_report: string;
      experience_metadata: ReturnType<typeof buildExperienceMetadata> | null;
    };
    assert.equal(patchPayload.experience_metadata?.archetype, "실패후조정");
    const quality = JSON.parse(patchPayload.quality_report) as ReturnType<typeof analyzeDraftQuality>;
    assert.equal(quality.checks.find((check) => check.label === "소제목 구조")?.message, "소제목 5개 / 계약 5개");
    assert.equal(quality.checks.find((check) => check.label === "경험 구성")?.status, "good");

    const metadataOnlyResponse = await patchDraft(new Request(`http://localhost/api/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ experience_metadata: { archetype: "중단" } }),
    }), { params: Promise.resolve({ id: String(draftId) }) });
    const metadataOnly = await metadataOnlyResponse.json() as { experience_metadata: ReturnType<typeof buildExperienceMetadata> | null };
    assert.equal(metadataOnly.experience_metadata?.archetype, "실패후조정");
  } finally {
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

function testTopicUniverseBackfill() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    conn.prepare(
      `INSERT INTO topics (title, keyword, category, topic_intent, topic_cluster)
       VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)`
    ).run(
      "기준금리 인하 시점과 예금 만기 정리",
      "기준금리 인하 시점",
      SAMPLE_CATEGORY,
      "how_to",
      "기준금리",
      // 두 번째 행의 카테고리·intent는 **실재하는 값이어야 한다.** 복제 원본은
      // `"리빙::리빙 정보"`와 사라진 intent `"storage"`를 넣고 있었다. `topics.category`와
      // `topic_intent`은 둘 다 무제약 TEXT라 DB가 걸러주지 않아서, 백필이 폴백 경로로
      // 도는 채로 통과했다.
      "청년도약계좌 가입 자격 확인 방법",
      "청년도약계좌 자격",
      SAMPLE_CATEGORY_ALT,
      "eligibility",
      "청년도약계좌"
    );
    assert.deepEqual(backfillTopicUniverse(conn), { candidates: 2, inserted: 2, failed: 0, upgradedVisualPlans: 0 });
    assert.deepEqual(backfillTopicUniverse(conn), { candidates: 0, inserted: 0, failed: 0, upgradedVisualPlans: 0 });
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM topic_blueprints").get() as { count: number }).count, 2);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM content_entities").get() as { count: number }).count, 2);
    const sources = conn.prepare("SELECT source FROM content_entities ORDER BY id").all() as { source: string }[];
    assert.ok(sources.every((row) => (JSON.parse(row.source).sources as string[]).includes("topic-backfill")));
  } finally {
    conn.close();
  }
}

async function testTopicSuggestionShadowContract() {
  const source = await fs.readFile(path.join(process.cwd(), "src/app/api/topics/suggest/route.ts"), "utf8");
  const dedupe = source.indexOf("findNearDuplicate(");
  const portfolio = source.indexOf("selectTopicPortfolio(");
  const diversePortfolio = source.indexOf("selectDiverseTopicPortfolio(");
  const topicInsert = source.indexOf("INSERT INTO topics (");
  assert.match(source, /buildTopicBlueprint\(/);
  assert.match(source, /insertTopicBlueprint\(conn, topicId, blueprint\)/);
  assert.match(source, /ORDER BY id DESC/);
  assert.ok(dedupe >= 0 && dedupe < portfolio, "dedupe must remain before portfolio selection");
  assert.ok(portfolio < topicInsert, "portfolio selection must remain before topic insertion");
  assert.ok(portfolio < diversePortfolio && diversePortfolio < topicInsert, "diversity selection must run after baseline portfolio and before insert");
  assert.ok(source.indexOf("buildTopicBlueprint(") < topicInsert, "blueprints must be built before the transaction insert");
  assert.ok(source.indexOf("insertTopicBlueprint(conn, topicId, blueprint)") > topicInsert, "blueprints must be stored after each topic insert");
  assert.doesNotMatch(source.slice(0, portfolio), /fingerprint/);
  assert.match(source, /shadowEntityErrors\+\+/);
  assert.match(source, /shadowBlueprintErrors\+\+/);
  assert.match(source, /entityStoreErrors: shadowEntityErrors/);
  assert.match(source, /picked = baselinePicked/);
  // 성과 기반 차등 배분: 카테고리별 몫(allocation)을 만들고, 생성량은 그 중 최대치 기준.
  assert.match(source, /allocateCategoryCounts\(requestedCategories, perCategory\)/);
  assert.match(source, /calculateGenerationTarget\(maxAllocation\)/);
  assert.match(source, /selectTopicPortfolio\(preliminary, allocation\)/);
  assert.match(source, /categoryWeeklyCap\(cat\)/);
}

function diversityBlueprint(overrides: Partial<DiversityBlueprintSnapshot> = {}): DiversityBlueprintSnapshot {
  return {
    category: "health",
    entity: "magnesium",
    intent: "how_to",
    angle: "timing",
    situationKey: "{}",
    fingerprint: "magnesium|how_to|timing",
    experienceArchetype: "first",
    titleArchetype: "question",
    introArchetype: "scene",
    structureArchetype: "structure-1",
    ...overrides,
  };
}

function diversityCandidate<T>(
  item: T,
  baselineScore: number,
  originalIndex: number,
  overrides: Partial<DiversityCandidate<T>> = {}
): DiversityCandidate<T> {
  return {
    item,
    category: "health",
    strategy: "evergreen",
    baselineScore,
    blueprint: diversityBlueprint(),
    originalIndex,
    ...overrides,
  };
}

function testTopicDiversitySizing() {
  assert.deepEqual(diversityWindowSizes(4), { short: 12, medium: 56, long: 180 });
  assert.deepEqual(diversityWindowSizes(10), { short: 30, medium: 140, long: 450 });
  assert.equal(calculateGenerationTarget(5), 15);
  assert.equal(calculateGenerationTarget(5, { retentionBps: 100 }), 24);
  assert.equal(calculateGenerationTarget(5, { retentionBps: 100, max: 20 }), 20);
  assert.equal(calculateGenerationTarget(100), 24);
}

function testTopicDiversityScoring() {
  const recent = diversityBlueprint();
  const profile = buildRecentDiversityProfile([recent], 4);
  const same = diversityCandidate("same", 80, 0);
  const differentAngle = diversityCandidate("different-angle", 80, 1, {
    blueprint: diversityBlueprint({
      angle: "dosage",
      fingerprint: "magnesium|how_to|dosage",
      experienceArchetype: "adjustment",
      titleArchetype: "comparison",
      introArchetype: "question",
      structureArchetype: "structure-2",
    }),
  });
  const unseen = diversityCandidate("unseen", 80, 2, {
    blueprint: diversityBlueprint({
      entity: "vitamin-d",
      angle: "sunlight",
      fingerprint: "vitamin-d|how_to|sunlight",
      experienceArchetype: "observation",
      titleArchetype: "guide",
      introArchetype: "change",
      structureArchetype: "structure-3",
    }),
  });
  const sameScore = scoreCandidateDiversity(same, profile, []);
  const differentAngleScore = scoreCandidateDiversity(differentAngle, profile, []);
  const unseenScore = scoreCandidateDiversity(unseen, profile, []);
  assert.equal(sameScore.adjustment, -24);
  assert.ok(differentAngleScore.adjustment > sameScore.adjustment);
  assert.ok(unseenScore.adjustment > 0);
  assert.ok(unseenScore.reasons.some((reason) => reason.includes("unseen entity")));

  const withoutBatch = scoreCandidateDiversity(differentAngle, buildRecentDiversityProfile([], 4), []);
  const withBatch = scoreCandidateDiversity(differentAngle, buildRecentDiversityProfile([], 4), [same]);
  assert.ok(withBatch.adjustment < withoutBatch.adjustment);
  assert.ok(withBatch.reasons.some((reason) => reason.includes("batch entity")));
}

function testTopicDiversityPortfolio() {
  const candidates: DiversityCandidate<string>[] = [];
  const strategies = ["trend", "evergreen", "longtail", "performance", "experiment"] as const;
  let index = 0;
  for (const category of ["health", "living"]) {
    for (const strategy of strategies) {
      for (let n = 0; n < 4; n++) {
        candidates.push(diversityCandidate(`${category}-${strategy}-${n}`, 100 - n, index++, {
          category,
          strategy,
          blueprint: diversityBlueprint({
            category,
            entity: `${category}-entity-${strategy}-${n}`,
            angle: `angle-${strategy}-${n}`,
            fingerprint: `${category}-${strategy}-${n}`,
          }),
        }));
      }
    }
  }
  const result = selectDiverseTopicPortfolio(candidates, 10, buildRecentDiversityProfile([], 4));
  assert.equal(result.selected.length, 20);
  assert.deepEqual(result.summary.categories, { health: 10, living: 10 });
  assert.equal(new Set(result.selected).size, result.selected.length);
  assert.ok((result.summary.strategies.trend ?? 0) >= 2);
  assert.ok((result.summary.strategies.evergreen ?? 0) >= 6);
  assert.ok((result.summary.strategies.longtail ?? 0) >= 4);

  const profile = buildRecentDiversityProfile([diversityBlueprint()], 4);
  const highBaseline = diversityCandidate("high", 130, 0);
  const diverse = diversityCandidate("diverse", 90, 1, {
    blueprint: diversityBlueprint({ entity: "new", angle: "new", fingerprint: "new" }),
  });
  assert.deepEqual(selectDiverseTopicPortfolio([highBaseline, diverse], 1, profile).selected, ["high"]);
  const protectedHigh = diversityCandidate("protected-high", 100, 0);
  const lowerByThirteen = diversityCandidate("lower-by-thirteen", 87, 1, {
    blueprint: diversityBlueprint({ entity: "fresh", angle: "fresh", fingerprint: "fresh" }),
  });
  assert.deepEqual(
    selectDiverseTopicPortfolio([protectedHigh, lowerByThirteen], 1, profile).selected,
    ["protected-high"]
  );
}

function testTopicDiversityDeterminism() {
  const candidates = [
    diversityCandidate("first", 90, 0, { blueprint: null }),
    diversityCandidate("second", 90, 1, { blueprint: null }),
    diversityCandidate("first", 100, 2, { blueprint: null }),
  ];
  const before = structuredClone(candidates);
  const profile = buildRecentDiversityProfile([], 4);
  const first = selectDiverseTopicPortfolio(candidates, 3, profile);
  const second = selectDiverseTopicPortfolio(candidates, 3, profile);
  assert.deepEqual(first, second);
  assert.deepEqual(candidates, before);
  assert.deepEqual(first.selected, ["first", "second"]);
  assert.deepEqual(first.diagnostics.map((item) => item.adjustment), [0, 0]);
}

function testTopicDiversitySyntheticPool() {
  const strategies = ["trend", "evergreen", "longtail", "performance", "experiment"] as const;
  const candidates = Array.from({ length: 70 }, (_, index) => {
    const category = `category-${index % 5}`;
    return diversityCandidate(index, 100 - (index % 11), index, {
      category,
      strategy: strategies[index % strategies.length],
      blueprint: diversityBlueprint({
        category,
        entity: `entity-${index % 14}`,
        angle: `angle-${index % 9}`,
        fingerprint: `fingerprint-${index}`,
        experienceArchetype: `experience-${index % 8}`,
        titleArchetype: `title-${index % 7}`,
        introArchetype: `intro-${index % 6}`,
        structureArchetype: `structure-${index % 5}`,
      }),
    });
  });
  const result = selectDiverseTopicPortfolio(candidates, 6, buildRecentDiversityProfile([], 10));
  assert.equal(result.selected.length, 30);
  assert.deepEqual(Object.values(result.summary.categories), [6, 6, 6, 6, 6]);
  assert.ok(result.summary.uniqueEntities >= 10);
  assert.ok(result.summary.uniqueAngles >= 7);
  assert.ok(result.summary.uniqueArchetypes >= 15);
}

function testTopicDiversityStore() {
  const conn = new Database(":memory:");
  try {
    conn.exec(`
      CREATE TABLE topics (id INTEGER PRIMARY KEY, category TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE content_entities (id INTEGER PRIMARY KEY, normalized_name TEXT NOT NULL);
      CREATE TABLE topic_blueprints (
        topic_id INTEGER PRIMARY KEY, entity_id INTEGER NOT NULL, intent TEXT NOT NULL, angle TEXT NOT NULL,
        situation TEXT NOT NULL, fingerprint TEXT NOT NULL, experience_archetype TEXT NOT NULL,
        title_archetype TEXT NOT NULL, intro_archetype TEXT NOT NULL, structure_archetype TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO topics VALUES (1, 'health', 'published'), (2, 'living', 'queued');
      INSERT INTO content_entities VALUES (1, 'older-entity'), (2, 'newer-entity');
      INSERT INTO topic_blueprints VALUES
        (1, 1, 'how_to', 'timing', '{"timing":"morning","audience":"adult"}', 'older', 'exp-1', 'title-1', 'intro-1', '{"id":"structure-1"}', '2026-01-02'),
        (2, 2, 'review', 'cost', 'malformed', 'newer', 'exp-2', 'title-2', 'intro-2', 'malformed', '2026-01-01');
    `);
    const profile = loadRecentDiversityProfile(conn, 4);
    assert.deepEqual(profile.long.records.map((record) => record.entity), ["older-entity", "newer-entity"]);
    assert.equal(profile.long.records[0].structureArchetype, "structure-1");
    assert.equal(profile.long.records[0].situationKey, '{"audience":"adult","timing":"morning"}');
    assert.equal(profile.long.records[1].situationKey, "");
    assert.equal(profile.long.records[1].structureArchetype, "");
  } finally {
    conn.close();
  }
}

// 콘텐츠 스튜디오 픽스처는 **의도적으로 여기 지역 상수로 둔다**(test-fixtures.ts로 빼지 않는다).
// 이 문자열들은 "그냥 유효한 값"이 아니라 채점 로직과 맞물려 있다 — `formulaSignature`가
// 같아야 하고(`recent`/`formula` 쌍), `textSimilarity > 0.5`여야 하고, 길이가 선호 구간
// 18~30자에 들어가야 한다. 픽스처로 빼면 어느 단정이 어느 문자열에 의존하는지 읽을 수 없다.
function contentStudioContext(overrides: Partial<ContentStudioContext> = {}): ContentStudioContext {
  return {
    primaryQuery: "파킹통장 후기",
    entity: "파킹통장",
    // TopicIntent 멤버가 아닌 값을 의도적으로 넣는다 — `INTENT_TERMS[intent] ?? [intent]`
    // 폴백 경로를 태우려는 것이다. 등록된 키(`review`)는 아래 englishIntent 케이스가 검사한다.
    intent: "후기",
    angle: "직접 가입해본 조건과 아쉬운 점",
    assignedTitleArchetype: "경험고백형",
    assignedIntroArchetype: "구체적장면",
    experienceProfile: {
      id: "일주일기록",
      outcomeTone: "mixed",
      signals: ["기록", "며칠"],
      detailAxes: ["가입 시점", "우대 조건"],
    },
    experienceDetailAxes: ["이자 지급일", "한도 구간"],
    recentSnapshots: [],
    ...overrides,
  };
}

function contentStudioXml(titleCount = 8, introCount = 3): string {
  const titles = Array.from({ length: titleCount }, (_, index) =>
    `<title id="t${index + 1}" archetype="${index === 0 ? "경험고백형" : "질문해결형"}">파킹통장 후기 후보 ${index + 1} 직접 살펴본 이야기</title>`
  ).join("\n");
  const intros = Array.from({ length: introCount }, (_, index) =>
    `<intro id="i${index + 1}" archetype="${index === 0 ? "구체적장면" : "독자질문"}"><hook>파킹통장 후기를 확인한 장면 ${index + 1}입니다.</hook><lead>처음 기준을 기록했어요.\n가입 시점에 직접 조건을 비교했습니다.\n며칠 동안 이자 지급일을 살펴봤어요.\n아쉬운 점도 함께 남겨볼게요.</lead></intro>`
  ).join("\n");
  return `<candidates version="1">\n${titles}\n${intros}\n</candidates>`;
}

function replaceOnce(source: string, search: string, replacement: string): string {
  const index = source.indexOf(search);
  assert.notEqual(index, -1);
  return `${source.slice(0, index)}${replacement}${source.slice(index + search.length)}`;
}

function testContentStudioParser() {
  assert.deepEqual(parseContentStudioXml(contentStudioXml(8, 3)).titles.length, 8);
  const maximum = parseContentStudioXml(contentStudioXml(12, 5));
  assert.equal(maximum.titles.length, 12);
  assert.equal(maximum.intros.length, 5);

  assert.throws(() => parseContentStudioXml(contentStudioXml(7, 3)), /8~12/);
  assert.throws(() => parseContentStudioXml(contentStudioXml(8, 6)), /3~5/);
  assert.throws(() => parseContentStudioXml(contentStudioXml(8, 2)), /3~5/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), 'id="t2"', 'id="t1"')), /중복 candidate id/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), "후보 2", "후보 1")), /중복된 title/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), 'archetype="경험고백형"', 'archetype="없는유형"')), /지원하지 않는 title archetype/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), "<title ", "<unknown ")), /잘못된 tag|허용되지 않는 tag/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), "\n<title", "외부문자\n<title")), /외부 text/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), "\n<title", "\n<!-- no -->\n<title")), /주석/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), "파킹통장 후기 후보", "<![CDATA[파킹통장]]> 후기 후보")), /CDATA/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), "파킹통장 후기 후보", "## 파킹통장 후기 후보")), /markdown\/html/);
  assert.throws(() => parseContentStudioXml(`${contentStudioXml()}${" ".repeat(31 * 1024)}`), /30KB/);

  const entities = parseContentStudioXml(contentStudioXml().replace("파킹통장 후기 후보 1", "파킹통장 &amp; 후기 후보 1"));
  assert.match(entities.titles[0].text, /파킹통장 & 후기/);
  assert.equal(parseContentStudioXml(`\`\`\`xml\n${contentStudioXml()}\n\`\`\``).titles.length, 8);
  assert.equal(parseContentStudioXml(contentStudioXml().replace('version="1"', "version='1'")).titles.length, 8);
  assert.match(parseContentStudioXml(contentStudioXml().replace("파킹통장 후기 후보 1", "파킹통장 &#38; 후기 후보 1")).titles[0].text, /&/);
  assert.throws(() => parseContentStudioXml(contentStudioXml().replace("파킹통장 후기 후보 1", "파킹통장 후기\n후보 1")), /한 줄/);
  assert.throws(() => parseContentStudioXml(contentStudioXml().replace("파킹통장 후기를 확인한 장면 1입니다.", "파킹통장 후기\nhook 1")), /한 줄/);
}

function testContentStudioIntroReplacement() {
  const hook = "파킹통장을 가입 시점에 처음 비교한 날이었어요.";
  const lead = "기준을 먼저 적었습니다.\n직접 조건을 확인했어요.\n며칠 동안 살펴봤습니다.\n아쉬운 점도 기록했어요.";
  const intro = assembleCanonicalIntro(hook, lead);
  assert.equal(intro, `${hook}\n\n${GREETING}\n\n${lead}`);
  const body = "기존 인트로\r\n### H3는 본문 시작이 아님\r\n:::quote\r\n## 가짜 H2\r\n:::\r\n## 실제 H2\r\n본문";
  const replaced = replaceBodyIntro(body, intro);
  assert.equal(replaced, `${intro}\n\n## 실제 H2\n본문`);
  assert.equal(replaced.match(/안녕하세요\./g)?.length, 1);
  assert.throws(() => replaceBodyIntro("### H3만 있음\n본문", intro), /H2가 없습니다/);
  assert.throws(() => replaceBodyIntro(":::quote\n## 닫히지 않은 가짜 H2", intro), /닫히지 않았습니다/);
  const codeFence = "기존 도입\n\n```md\n## 코드 안 가짜 H2\n```\n\n## 실제 H2\n본문";
  assert.equal(replaceBodyIntro(codeFence, intro), `${intro}\n\n## 실제 H2\n본문`);
  const longFence = "기존 도입\n\n````md\n```\n## 네 개 fence 안 가짜 H2\n```\n````\n\n## 실제 H2\n본문";
  assert.equal(replaceBodyIntro(longFence, intro), `${intro}\n\n## 실제 H2\n본문`);
}

function testContentStudioScoring() {
  const context = contentStudioContext({
    primaryQuery: "파킹통장 직접 후기",
    recentSnapshots: [{
      title: "파킹통장 직접 후기, 며칠 기록하며 살펴본 차이",
      intro: assembleCanonicalIntro("파킹통장을 가입 시점에 비교한 날이었어요.", "처음 기준을 기록했어요.\n가입 시점에 확인했습니다.\n며칠 동안 살펴봤어요.\n우대 조건도 남겼습니다."),
      titleArchetype: "경험고백형",
      introArchetype: "구체적장면",
    }],
  });
  const titleInputs = [
    { id: "gap", text: "파킹통장을 며칠 기록하며 남긴 직접 경험 후기", archetype: "경험고백형" },
    { id: "other", text: "파킹통장을 며칠 기록하며 남긴 직접 경험 후기와 메모", archetype: "질문해결형" },
    { id: "recent", text: "파킹통장 직접 후기, 며칠 기록하며 살펴본 차이", archetype: "경험고백형" },
    { id: "formula", text: "파킹통장 직접 후기, 며칠 기록하며 확인한 차이", archetype: "경험고백형" },
    // `무조건`은 HYPE_WORDS에 걸린다 — 금융에서는 유사투자자문 소지가 있는 단정 표현이다.
    { id: "claim", text: "파킹통장으로 이자를 무조건 늘린 직접 후기", archetype: "경험고백형" },
  ];
  const scoredTitles = scoreTitleCandidates(titleInputs, context);
  assert.ok(scoredTitles.find((item) => item.id === "gap")!.reasons.some((reason) => reason.includes("keyword token")));
  assert.ok(scoredTitles.find((item) => item.id === "gap")!.score > scoredTitles.find((item) => item.id === "other")!.score);
  assert.ok(scoredTitles.find((item) => item.id === "recent")!.reasons.some((reason) => reason.includes("recent similarity")));
  assert.ok(scoredTitles.find((item) => item.id === "formula")!.reasons.some((reason) => reason.includes("recent formula")));
  assert.equal(scoredTitles.find((item) => item.id === "claim")!.rejected, true);
  assert.equal(formulaSignature(titleInputs[2].text), formulaSignature(titleInputs[3].text));
  assert.ok(textSimilarity(titleInputs[2].text, titleInputs[3].text) > 0.5);
  const englishIntent = scoreTitleCandidates([
    { id: "review", text: "파킹통장을 직접 가입해본 후기와 아쉬웠던 점", archetype: "경험고백형" },
  ], { ...context, intent: "review" });
  assert.ok(englishIntent[0].reasons.some((reason) => reason.includes("intent")));

  const introBase = {
    hook: "파킹통장 직접 후기를 남기려고 가입 시점을 기록했어요.",
    lead: "처음 기준을 기록했어요.\n가입 시점에 직접 비교했습니다.\n며칠 동안 이자 지급일을 살펴봤어요.\n우대 조건과 아쉬운 점도 남겼습니다.",
  };
  const intros = scoreIntroCandidates([
    { id: "assigned", ...introBase, archetype: "구체적장면" },
    { id: "other", hook: `${introBase.hook} 다른 날`, lead: introBase.lead, archetype: "독자질문" },
    { id: "recent", hook: "파킹통장을 가입 시점에 비교한 날이었어요.", lead: "처음 기준을 기록했어요.\n가입 시점에 확인했습니다.\n며칠 동안 살펴봤어요.\n우대 조건도 남겼습니다.", archetype: "구체적장면" },
  ], context);
  assert.ok(intros.find((item) => item.id === "assigned")!.score > intros.find((item) => item.id === "other")!.score);
  assert.ok(intros.find((item) => item.id === "assigned")!.reasons.some((reason) => reason.includes("experience detail")));
  assert.ok(intros.find((item) => item.id === "recent")!.reasons.some((reason) => reason.includes("recent similarity")));
}

function testContentStudioSelection() {
  const context = contentStudioContext();
  const candidates = parseContentStudioXml(contentStudioXml());
  const before = structuredClone(candidates);
  const first = selectContentStudio(candidates.titles, candidates.intros, context);
  const second = selectContentStudio(candidates.titles, candidates.intros, context);
  assert.deepEqual(first, second);
  assert.deepEqual(candidates, before);
  assert.ok(first);
  assert.ok(first.title.score >= 55);
  assert.ok(first.intro.score >= 55);
}

function testContentStudioFallback() {
  const context = contentStudioContext();
  const first = buildFallbackStudioCandidates(context);
  const second = buildFallbackStudioCandidates(context);
  assert.deepEqual(first, second);
  assert.equal(first.titles.length, 8);
  assert.equal(first.intros.length, 3);
  assert.ok(first.titles.every((item) => !/\d/.test(item.text)));

  const choices = createContentStudioSelection(null, context, "fallback", "invalid XML");
  assert.equal(choices.schemaVersion, 1);
  assert.equal(choices.fallback, true);
  assert.ok(choices.titles.some((item) => item.id === choices.selectedTitleId));
  assert.ok(choices.intros.some((item) => item.id === choices.selectedIntroId));
  assert.equal(choices.selectedTitle, choices.titles.find((item) => item.id === choices.selectedTitleId)?.text);
  assert.equal(choices.selectedIntro, choices.intros.find((item) => item.id === choices.selectedIntroId)?.assembled);
  assert.equal(choices.selectedIntro.match(/안녕하세요\./g)?.length, 1);

  // 1글자 실체. 금융 검색어에도 실제로 존재한다("금" 시세, "달러", "빚").
  const oneCharacter = createContentStudioSelection(null, contentStudioContext({
    primaryQuery: "금",
    entity: "금",
  }), "fallback", "candidate unavailable");
  assert.ok(oneCharacter.selectedTitle);
  assert.match(oneCharacter.selectedIntro, /금/);
  const longQuery = createContentStudioSelection(null, contentStudioContext({
    primaryQuery: "월급날마다 남는 돈을 어디에 넣어야 할지 고민될 때 확인하고 싶은 긴 검색 문장",
    entity: "파킹통장 금리",
  }), "fallback", "candidate unavailable");
  assert.ok([...longQuery.selectedTitle].length <= 38);
  const longEntity = createContentStudioSelection(null, contentStudioContext({
    primaryQuery: "초장문개인종합자산관리계좌중개형연간납입한도확인",
    entity: "초장문개인종합자산관리계좌중개형연간납입한도확인",
  }), "fallback", "candidate unavailable");
  assert.ok(longEntity.selectedTitle);
}

/**
 * 임계 미달 폴백은 **탈락 진단을 남겨야 한다.**
 *
 * 실제로 걸린 문제: 초안 1건의 `generation_choices`가 `fallback: true` +
 * `"candidate score threshold not met"`만 갖고 있었다. 모델 제목 8개·인트로 3개가 전부
 * 55점을 못 넘었다는 뜻인데, 폴백 분기가 `titles`/`intros`를 **폴백 후보로 덮어쓰기 때문에**
 * 그 시점의 `score`·`rejectionReasons`가 영구히 사라진다. 즉 "프롬프트를 어떻게 고쳐야
 * 하는가"에 답할 근거가 DB에 하나도 남지 않는다.
 *
 * 두 경로를 구분해 검사한다: 규칙 위반(rejectionReasons)과 순수 점수 미달. 전자는 규칙을
 * 프롬프트에 명시해야 하고 후자는 신호를 더 넣어야 하는 다른 문제다.
 */
function testContentStudioFallbackDiagnostics() {
  const context = contentStudioContext();

  // ① 규칙 위반으로 전부 탈락 — 위반 사유가 그대로 실려야 한다.
  const violated = createContentStudioSelection({
    titles: [{ id: "t1", text: "실체가 빠진 채 길이만 채워 넣은 제목 문장입니다", archetype: "질문해결형" }],
    intros: [{ id: "i1", hook: "관련 없는 훅입니다.", lead: "한 줄만 적었습니다.", archetype: "독자질문" }],
  }, context, "model-under-test");
  assert.equal(violated.fallback, true);
  assert.ok(violated.fallbackReason?.startsWith("candidate score threshold not met"));
  assert.match(violated.fallbackReason!, /title 1개 최고 \d+점/);
  assert.match(violated.fallbackReason!, /intro 1개 최고 \d+점/);
  assert.match(violated.fallbackReason!, /entity is required/);
  assert.match(violated.fallbackReason!, /lead must have 4~7 nonempty lines/);
  // 선택된 후보는 폴백 쪽이다 — 진단은 덮어쓰기 **전에** 떠 있어야 남는다.
  assert.ok(violated.selectedTitleId.startsWith("fallback-title-"));
  assert.ok(violated.selectedIntroId.startsWith("fallback-intro-"));

  // ② 위반 없이 점수만 미달 — 최근 스냅샷과 같은 제목·인트로를 넣어 유사도 감점을 태운다.
  const title = "파킹통장 이야기를 조금 길게 적어본 개인적인 짧은 메모";
  const hook = "파킹통장 장면입니다.";
  const lead = "가나다라.\n마바사아.\n자차카타.\n파하가나.";
  const shortfall = createContentStudioSelection({
    titles: [{ id: "t1", text: title, archetype: "질문해결형" }],
    intros: [{ id: "i1", hook, lead, archetype: "독자질문" }],
  }, contentStudioContext({
    recentSnapshots: [{
      title,
      intro: assembleCanonicalIntro(hook, lead),
      titleArchetype: "질문해결형",
      introArchetype: "독자질문",
    }],
  }), "model-under-test");
  assert.equal(shortfall.fallback, true);
  assert.match(shortfall.fallbackReason!, /title 1개 최고 \d+점/);
  // 위반이 없으므로 "위반:" 절이 붙지 않아야 한다 — 두 경로가 구분돼야 진단 가치가 있다.
  assert.ok(!shortfall.fallbackReason!.includes("위반:"), shortfall.fallbackReason!);

  // ③ 호출부가 이유를 직접 넘긴 경우(XML 파싱 실패 등)는 그 이유를 덮어쓰지 않는다.
  const upstream = createContentStudioSelection(null, context, "fallback", "invalid XML");
  assert.equal(upstream.fallbackReason, "invalid XML");
}

function testContentStudioGenericTitleRegression() {
  const context = contentStudioContext();
  const scored = scoreTitleCandidates([
    { id: "bad", text: "파킹통장 후기 왜 좋을까, 40대 50대가 찾는 이유", archetype: "질문해결형" },
    { id: "natural", text: "파킹통장을 직접 가입해본 뒤 달라진 점과 아쉬웠던 점", archetype: "경험고백형" },
  ], context);
  assert.ok(scored.find((item) => item.id === "bad")!.score < scored.find((item) => item.id === "natural")!.score);
}

function testContentStudioIntroExtraction() {
  const greeting = GREETING;
  const body = `후킹 문장\r\n\r\n${greeting.replace(/\n/g, "\r\n")}\r\n\r\n도입 문장\r\n\r\n\`\`\`md\r\n## fence 내부\r\n\`\`\`\r\n## 실제 본문\r\n내용`;
  const intro = extractBodyIntro(body);
  assert.equal(intro, `후킹 문장\n\n${greeting}\n\n도입 문장\n\n\`\`\`md\n## fence 내부\n\`\`\``);
  assert.equal(stripCanonicalGreeting(intro!), "후킹 문장\n\n도입 문장\n\n```md\n## fence 내부\n```");
  assert.equal(stripCanonicalGreeting(`${greeting}\n\n${greeting}`), greeting);
  assert.equal(extractBodyIntro("도입만 있고 H2 없음"), null);
  assert.equal(extractBodyIntro(":::quote\n## fence 내부"), null);
}

function testRecentTitleIntroSnapshots() {
  const conn = new Database(":memory:");
  try {
    conn.exec(`
      CREATE TABLE drafts (
        id INTEGER PRIMARY KEY, topic_id INTEGER NOT NULL, title TEXT, body_md TEXT,
        generated_at TEXT, updated_at TEXT
      );
      CREATE TABLE topic_blueprints (
        topic_id INTEGER PRIMARY KEY, title_archetype TEXT, intro_archetype TEXT
      );
      INSERT INTO topic_blueprints VALUES (1, '질문해결형', '독자질문');
      INSERT INTO drafts VALUES
        (1, 1, '  오래된 제목  ', '오래된 hook\n\n${GREETING}\n\n오래된 lead\n\n## 본문', '2026-07-10', '2026-07-10'),
        (2, 2, ' 최신 제목 ', '최신 hook\n\n${GREETING}\n\n최신 lead\n\n## 본문', '2026-07-11', '2026-07-11'),
        (3, 3, '잘못된 본문', ':::quote\n## 닫히지 않음', '2026-07-12', '2026-07-12'),
        (4, 4, 'placeholder', '도입\n\n## 본문', NULL, '2026-07-13');
    `);
    const snapshots = loadRecentDraftTitleIntroSnapshots(conn);
    assert.deepEqual(snapshots.map((snapshot) => snapshot.title), ["최신 제목", "오래된 제목"]);
    assert.equal(snapshots[0].intro, "최신 hook\n\n최신 lead");
    assert.deepEqual(
      { title: snapshots[0].titleArchetype, intro: snapshots[0].introArchetype },
      { title: null, intro: null }
    );
    assert.deepEqual(loadRecentDraftTitleIntroSnapshots(conn, 30, 2).map((snapshot) => snapshot.title), ["오래된 제목"]);
    assert.deepEqual(
      loadRecentDraftTitleIntroSnapshots(conn, 1).map((snapshot) => snapshot.title),
      ["최신 제목"],
      "malformed newest row is skipped and the next valid snapshot fills the limit"
    );
  } finally {
    conn.close();
  }
}

function testContentStudioGenerationPrompt() {
  const context = contentStudioContext({
    recentSnapshots: Array.from({ length: 13 }, (_, index) => ({
      title: `최근 제목 ${index + 1}`,
      intro: `최근 도입 ${index + 1}`,
      titleArchetype: null,
      introArchetype: null,
    })),
  });
  const prompt = buildContentStudioCandidatePrompt(context);
  assert.match(prompt, /assigned title archetype: 경험고백형/);
  assert.match(prompt, /assigned intro archetype: 구체적장면/);
  assert.match(prompt, /id: 일주일기록/);
  assert.match(prompt, /outcome: mixed/);
  assert.match(prompt, /signals: 기록, 며칠/);
  assert.match(prompt, /detailAxes: 가입 시점, 우대 조건, 이자 지급일, 한도 구간/);
  assert.match(prompt, /formula=/);
  assert.match(prompt, /introStart=최근 도입 1/);
  assert.doesNotMatch(prompt, /최근 제목 13/);
  assert.match(prompt, /8~12개/);
  assert.match(prompt, /3~5개/);
  assert.match(prompt, /<candidates version="1">/);
  assert.match(prompt, /<hook>한 줄 hook<\/hook><lead>첫 문장\./);
  assert.match(prompt, /lead는 정확히 4~6개의 문장을 각각 별도의 줄로 씁니다/);
}

async function testContentStudioGenerationAdapter() {
  const context = contentStudioContext();
  let requests = 0;
  const normal = await generateContentStudioSelection({
    context,
    generate: async (request) => {
      requests++;
      assert.equal(request.model, CONTENT_STUDIO_MODEL_ID);
      assert.ok(request.maxTokens <= 12000);
      return contentStudioXml();
    },
  });
  assert.equal(normal.fallback, false);
  assert.equal(normal.model, CONTENT_STUDIO_MODEL_ID);
  assert.equal(requests, 1);

  const thrown = await generateContentStudioSelection({
    context,
    generate: async () => { throw new Error("injected failure"); },
  });
  assert.equal(thrown.fallback, true);
  assert.equal(thrown.fallbackReason, "injected failure");

  const invalid = await generateContentStudioSelection({
    context,
    generate: async () => "not XML",
  });
  assert.equal(invalid.fallback, true);
  assert.match(invalid.fallbackReason ?? "", /root/);
}

async function testContentStudioGenerationAbort() {
  const aborted = new Error("stop");
  aborted.name = "AbortError";
  await assert.rejects(
    generateContentStudioSelection({ context: contentStudioContext(), generate: async () => { throw aborted; } }),
    (error) => error === aborted
  );

  const controller = new AbortController();
  controller.abort();
  let called = false;
  await assert.rejects(
    generateContentStudioSelection({
      context: contentStudioContext(),
      signal: controller.signal,
      generate: async () => { called = true; return contentStudioXml(); },
    }),
    (error: unknown) => error instanceof Error && error.name === "AbortError"
  );
  assert.equal(called, false);
}

// ─────────────────────────────────────────────────────────────────────────
// 금융 도메인 전환에서 새로 생긴 불변식들.
//
// 여기 모인 테스트는 전부 **크래시가 아니라 조용한 폴백**을 붙잡는다. 아래 각 함수의
// 주석은 "이 단정이 없으면 무엇이 예외 없이 죽는가"를 적는다 — 그게 이 파일에 있는
// 이유이기 때문이다.
// ─────────────────────────────────────────────────────────────────────────

/**
 * 뉴스 제목 → 소재 구절 추출.
 *
 * 이 경로가 새면 이웃 검색 키워드에 `李정부`·`美`처럼 **아무도 검색하지 않는 한자 약칭**이
 * 섞이고, 정치면 기사 구절이 금융 키워드 자리를 차지한다. 둘 다 예외가 아니라
 * "이웃이 잘 안 걸린다"로만 나타난다.
 */
function testTrendsNewsPhrases() {
  // 순수 금융 제목 — 연속 2·3토큰 구절이 모두 나온다.
  assert.deepEqual(newsTitlePhrases("한국은행 기준금리 동결 결정"), [
    "한국은행 기준금리",
    "기준금리 동결",
    "동결 결정",
    "한국은행 기준금리 동결",
    "기준금리 동결 결정",
  ]);
  // HTML 태그(<b>)는 네이버 뉴스 API가 검색어 강조로 넣는다. 남으면 키워드가 깨진다.
  const highlighted = newsTitlePhrases("<b>기준금리</b> 인하 기대에 코스피 상승");
  assert.deepEqual(highlighted, ["기준금리 인하", "코스피 상승"]);
  assert.ok(highlighted.every((phrase) => !phrase.includes("<")), "HTML 태그가 구절에 남았다");
  // 대괄호 접두(`[속보]`)는 절 분리로 떨어져 나가고 본문 구절만 남는다.
  assert.deepEqual(newsTitlePhrases("[속보] 금융위원회 대출 규제 완화"), [
    "금융위원회 대출",
    "대출 규제",
    "규제 완화",
    "금융위원회 대출 규제",
    "대출 규제 완화",
  ]);

  // ⚠️ **한자 가드 — 두 코드포인트를 모두 쓴다.**
  // 네이버 뉴스 API가 돌려주는 `李`는 호환 한자 U+F9E1이고, 통합 한자 U+674E와 화면에서
  // 구별되지 않는다. 소스에 하나만 적어두면 다른 쪽이 통과하는 걸 눈으로 못 잡으므로
  // 여기서만 이스케이프로 명시한다.
  for (const lee of ["李", "李"]) {
    const phrases = newsTitlePhrases(`${lee}정부 부동산 대책 발표`);
    assert.deepEqual(phrases, ["부동산 대책", "대책 발표", "부동산 대책 발표"]);
    assert.ok(
      phrases.every((phrase) => !phrase.includes(lee)),
      `한자 ${lee.codePointAt(0)!.toString(16)}가 구절에 남았다`
    );
    // `keywords/route.ts`의 가드도 같은 범위를 덮어야 한다 — 자동완성·Google·데이터랩은
    // 뉴스 가드를 지나지 않으므로 두 겹이 필요하다.
    assert.equal(isJunkKeyword(`${lee} 금리`), true, "keywords 라우트의 한자 가드가 새고 있다");
  }
  const american = newsTitlePhrases("美 금리 인상 전망");
  assert.deepEqual(american, ["금리 인상", "인상 전망", "금리 인상 전망"]);
  assert.ok(american.every((phrase) => !phrase.includes("美")));

  // 금융 기사 판정. 이 게이트가 뒤집히면 정치·연예 제목이 트렌드 풀로 들어온다.
  assert.equal(isFinanceHeadline("한국은행 기준금리 동결"), true);
  assert.equal(isFinanceHeadline("아이돌 신곡 발표 무대"), false);
}

/**
 * `meta` 문자열 왕복.
 *
 * 트렌드 소스가 쓰는 형식과 `keywords/route.ts`의 가중치 계층이 읽는 형식은 **같은
 * 문자열**이다. 형식이 어긋나면 파서가 0을 돌려주고, 모든 키워드가 최하 가중치로
 * 평평해진다 — 오류 없이 "키워드 순서가 랜덤처럼 보인다"로만 나타난다.
 */
function testTrendsMetaRoundTrip() {
  assert.equal(parseNewsMentions(SAMPLE_NEWS_TREND_ITEM.meta), 3);
  assert.equal(parseSearchAdVolume(SAMPLE_TREND_ITEM.meta), 33_000);
  // 쉼표 천 단위와 뒤에 붙는 부가 정보를 견딘다.
  assert.equal(parseSearchAdVolume("월 검색 12,300 · 경쟁 높음"), 12_300);
  // 파싱 실패는 던지지 않고 0이다(그 항목만 최하 가중치로 떨어진다).
  assert.equal(parseNewsMentions(undefined), 0);
  assert.equal(parseNewsMentions("뉴스 2026-08-06"), 0);
  assert.equal(parseSearchAdVolume(undefined), 0);
  // 0은 최하 구간으로 이어져야 한다 — 여기가 어긋나면 파싱 실패가 상위 가중치를 받는다.
  assert.equal(searchAdWeight(parseSearchAdVolume(undefined)), 5);
  assert.equal(newsWeight(parseNewsMentions(undefined)), 8);
}

/**
 * `trends.ts`가 순수 fetch 모듈로 남아 있는지.
 *
 * 복제 원본의 쇼핑인사이트 소스만 `chromium.launch()`를 썼고, 캐시 미스마다 10~20초를
 * 쓰면서 네이버 단일 동시성 락과 경쟁했다. `/api/neighbors/keywords`가 매 새로고침마다
 * `getTrends(false)`를 부르므로 Playwright가 다시 들어오면 체감이 즉시 나빠진다.
 * 컴파일로는 못 막으므로 소스 텍스트로 고정한다.
 */
async function testTrendsNoPlaywright() {
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/trends.ts"), "utf8");
  // 주석에는 "Playwright를 다시 들이지 말 것"이라 적혀 있으므로 코드만 본다.
  const code = stripComments(source);
  assert.doesNotMatch(code, /playwright/i, "trends.ts가 playwright를 다시 import했다");
  assert.doesNotMatch(code, /chromium/i, "trends.ts가 브라우저를 띄우고 있다");
  assert.match(code, /await fetch\(/, "순수 fetch 모듈이어야 한다");
}

/**
 * 이웃 검색 키워드 위생 필터.
 *
 * 건강 도메인의 상품 blocklist를 걷어내면서 `추천`·`가격`·`구매`를 `NON_INFO_TAIL`에서
 * 빼야 했다 — 금융에서는 "파킹통장 추천"이 정확히 원하는 키워드다. 되돌아오면 풀에서
 * **가장 좋은 키워드부터** 사라진다.
 */
function testNeighborKeywordFilters() {
  // 금융 정상 키워드는 전부 살아야 한다.
  for (const keyword of [
    "파킹통장 추천",
    "전세대출 금리 비교",
    "청약 가점",
    "연말정산 소득공제",
    "기준금리 인하",
    "1주택자 종부세",
    "ETF 투자", // 라틴 문자 토큰이지만 FINANCE_ACRONYM이 살린다
    "ISA 계좌",
  ]) {
    assert.equal(isJunkKeyword(keyword), false, `정상 금융 키워드가 버려졌다: ${keyword}`);
    assert.equal(isUsableKeyword(keyword), true, `정상 금융 키워드가 길이·어미에 걸렸다: ${keyword}`);
  }

  // 비정보성 꼬리는 어느 위치에 있어도 버린다(자동완성은 접두로도 붙여 온다).
  assert.equal(isJunkKeyword("파킹통장 최저가"), true);
  assert.equal(isJunkKeyword("디시 부동산"), true);
  // 서술어 조각·숫자 단독·금융 약어가 아닌 라틴 토큰.
  assert.equal(isJunkKeyword("전세대출 금리 비교하는"), true);
  assert.equal(isJunkKeyword("2026"), true);
  assert.equal(isJunkKeyword("abc def"), true);

  // 길이·어미는 `isUsableKeyword`가 본다(검색어가 아닌 문장형을 버린다).
  assert.equal(isUsableKeyword("금"), false, "1자 키워드");
  assert.equal(isUsableKeyword("한국은행 기준금리 동결 결정 발표 오늘"), false, "18자 초과");
  assert.equal(isUsableKeyword("파킹통장 금리 비교해요"), false, "문장 어미");
  // 두 판정은 독립이다 — 위생(isJunk)과 형태(isUsable)를 섞으면 한쪽만 고쳐도 통과한다.
  assert.equal(isJunkKeyword("한국은행 기준금리 동결 결정 발표 오늘"), false);
}

/**
 * 가중치 구간.
 *
 * 두 소스의 상한을 20으로 맞춰 최상단에서 대등하게 경쟁시킨다. 뉴스 하한이 8인 것은
 * 뉴스 구절이 검색광고 항목의 두 배로 들어오기 때문이다 — 같은 값을 주면 뉴스가 풀을
 * 지배한다. 경계에서 한 칸씩 확인한다(`>=`를 `>`로 바꾸는 실수를 잡는다).
 */
function testNeighborKeywordWeights() {
  assert.equal(searchAdWeight(100_000), 20);
  assert.equal(searchAdWeight(99_999), 14);
  assert.equal(searchAdWeight(10_000), 14);
  assert.equal(searchAdWeight(9_999), 9);
  assert.equal(searchAdWeight(1_000), 9);
  assert.equal(searchAdWeight(999), 5);
  assert.equal(searchAdWeight(0), 5);

  assert.equal(newsWeight(5), 20);
  assert.equal(newsWeight(4), 14);
  assert.equal(newsWeight(3), 14);
  assert.equal(newsWeight(2), 11);
  assert.equal(newsWeight(1), 8);
  assert.equal(newsWeight(0), 8);

  // 상한이 같아야 한 소스가 풀을 독점하지 않는다.
  assert.equal(searchAdWeight(1_000_000), newsWeight(50));
  // 단조 증가 — 구간을 손댔을 때 순서가 뒤집히는 걸 잡는다.
  const volumes = [0, 999, 1_000, 9_999, 10_000, 99_999, 100_000];
  for (let i = 1; i < volumes.length; i++) {
    assert.ok(
      searchAdWeight(volumes[i]) >= searchAdWeight(volumes[i - 1]),
      `검색량 가중치가 역전됐다: ${volumes[i - 1]} → ${volumes[i]}`
    );
  }
}

/**
 * 금융 일정 캘린더.
 *
 * 이 테이블은 **선행 소재의 유일한 공급원**이다(트렌드 4개 소스는 전부 이미 일어난 일을
 * 본다). 어느 달이 비면 그 달에는 일정 기반 주제가 아예 안 나오고, `caution`이 빠지면
 * "12월 15일까지 납부하세요" 같은 단정이 그대로 발행된다.
 */
function testFinanceCalendar() {
  const CATEGORY_PREFIXES = ["경제이슈::", "주식·투자::", "부동산::", "금융·재테크::"];

  // 모든 달에 최소 하나. 빈 달은 그 달의 일정 소재를 통째로 잃는다.
  for (let month = 1; month <= 12; month++) {
    const events = financeEventsForMonth(month);
    assert.ok(events.length > 0, `${month}월에 일정 소재가 없다`);
    assert.ok(events.every((event) => event.months.includes(month)));
  }

  // 4개 대분류 전부 소재를 받는다. 접두 일치이므로 하위 카테고리 이름이 바뀌어도 살아야 한다.
  for (const prefix of CATEGORY_PREFIXES) {
    const cat = `${prefix}아직 없는 하위 카테고리`;
    const hit = Array.from({ length: 12 }, (_, i) => financeEventsForCategory(cat, i + 1)).flat();
    assert.ok(hit.length > 0, `${prefix}에 일정 소재가 배정되지 않았다`);
  }
  // 실제 카테고리 문자열로도 확인한다(접두 목록과 CATEGORY_OPTIONS가 어긋나면 여기서 걸린다).
  for (const cat of CATEGORY_OPTIONS) {
    const yearly = Array.from({ length: 12 }, (_, i) => financeEventsForCategory(cat, i + 1)).flat();
    assert.ok(yearly.length > 0, `카테고리에 배정된 일정이 없다: ${cat}`);
  }

  // 각 이벤트의 형태. `months`는 1~12, `keywords`·`caution`은 비어 있으면 프롬프트 줄이 망가진다.
  for (const event of FINANCE_CALENDAR) {
    assert.ok(event.label.trim().length > 0);
    assert.ok(event.months.length > 0 && event.months.every((m) => m >= 1 && m <= 12), `${event.label}의 months가 범위를 벗어났다`);
    assert.equal(new Set(event.months).size, event.months.length, `${event.label}의 months에 중복이 있다`);
    assert.ok(event.keywords.length > 0, `${event.label}에 소재어가 없다`);
    assert.ok(event.caution.trim().length > 0, `${event.label}에 시점·조건 주의가 없다`);
    // 카테고리 접두는 `부모::` 형태여야 접두 일치가 작동한다.
    assert.ok(
      event.categoryPrefixes.every((prefix) => CATEGORY_PREFIXES.includes(prefix)),
      `${event.label}의 categoryPrefixes가 대분류와 어긋난다: ${event.categoryPrefixes.join(",")}`
    );
  }

  // 프롬프트 줄은 주의를 반드시 함께 싣는다.
  const lines = financeCalendarPromptLines("금융·재테크::절세·연말정산", 1);
  assert.ok(lines.length > 0);
  assert.ok(lines.every((line) => line.includes("⚠️")), "프롬프트 줄에 주의가 빠졌다");
  assert.ok(lines.some((line) => line.startsWith("- 연말정산: ")), `1월 연말정산 줄이 없다: ${lines[0]}`);

  // 시드는 중복 없이 소재어만.
  const seeds = financeCalendarSeeds("부동산::청약·분양", 1);
  assert.ok(seeds.length > 0);
  assert.equal(new Set(seeds).size, seeds.length, "시드에 중복이 있다");
  // 다른 대분류의 소재가 섞이면 프롬프트가 카테고리와 무관한 일정을 시킨다.
  assert.ok(!seeds.includes("연말정산"), "부동산 카테고리에 절세 소재가 섞였다");
}

/**
 * 설정 레지스트리의 형태 계약.
 *
 * 사용자 요구("개수는 내가 지정할거야")를 지탱하는 층이다. 기본값·경계가 빠진 정의는
 * UI에서 조작할 수 없고, 그룹이 표시 순서에서 빠지면 그 그룹 전체가 **화면에서 사라진다**
 * (예외 없이).
 */
function testSettingsRegistryContracts() {
  assert.ok(SETTING_DEFS.length > 0);
  // 키 중복은 import 시점에 던지지만(레지스트리 하단), 여기서도 확인해 의도를 남긴다.
  assert.equal(new Set(SETTING_DEFS.map((def) => def.key)).size, SETTING_DEFS.length);

  for (const def of SETTING_DEFS) {
    assert.ok(def.label.trim().length > 0, `${def.key}에 라벨이 없다`);
    assert.ok(SETTING_GROUP_LABELS[def.group], `${def.key}의 그룹 라벨이 없다: ${def.group}`);
    switch (def.type) {
      case "int":
        assert.equal(typeof def.default, "number", `${def.key} 기본값 타입`);
        // 경계가 없으면 UI가 범위를 못 그리고 클램프도 무력해진다.
        assert.equal(typeof def.min, "number", `${def.key}에 min이 없다`);
        assert.equal(typeof def.max, "number", `${def.key}에 max가 없다`);
        assert.ok(def.min! <= def.max!, `${def.key}의 min이 max보다 크다`);
        assert.ok(
          def.min! <= (def.default as number) && (def.default as number) <= def.max!,
          `${def.key}의 기본값이 경계 밖이다`
        );
        break;
      case "bool":
        assert.equal(typeof def.default, "boolean", `${def.key} 기본값 타입`);
        break;
      case "string":
        assert.equal(typeof def.default, "string", `${def.key} 기본값 타입`);
        break;
    }
  }

  // 시간 단위는 **초·분·시·일만** 쓴다. ms는 설정 화면에 노출하지 않는다 —
  // 서로이웃 신청 간격은 초인데 하트·댓글만 ms였고, 같은 화면에서 `2000`과 `60`이 나란히
  // 있으면 어느 쪽이 어느 단위인지 볼 때마다 다시 확인해야 한다(2026-08-11 사용자 지적).
  // ms 변환은 `automation-pace.ts` 안에서만 한다.
  for (const def of visibleSettingDefs()) {
    assert.notEqual(def.unit, "ms", `${def.key}의 단위가 ms다 — 설정은 초 단위로 노출한다`);
    assert.doesNotMatch(def.key, /_ms$/, `${def.key}가 ms 단위 키다 — 초 단위(_sec)로 바꾼다`);
  }

  // 사용자 화면에 전문용어를 쓰지 않는다(2026-08-11 사용자 지적: "'지터'가 뭐야?").
  // 라벨·도움말 양쪽을 본다 — 도움말은 라벨보다 길어서 용어가 숨기 쉽다.
  const JARGON = /지터|jitter|쿨다운|시그니처|폴백|클램프|브레이커|스로틀|백오프/i;
  for (const def of visibleSettingDefs()) {
    assert.doesNotMatch(def.label, JARGON, `설정 라벨에 전문용어: ${def.key} — ${def.label}`);
    if (def.help) assert.doesNotMatch(def.help, JARGON, `설정 도움말에 전문용어: ${def.key}`);
  }

  // 표시 순서가 `internal`을 제외한 모든 그룹을 덮는다. 빠진 그룹은 화면에서 사라진다.
  const visibleGroups = new Set(visibleSettingDefs().map((def) => def.group));
  for (const group of visibleGroups) {
    assert.ok(SETTING_GROUP_ORDER.includes(group), `표시 순서에 없는 그룹: ${group}`);
  }
  assert.ok(!SETTING_GROUP_ORDER.includes("internal"), "internal 그룹은 설정 화면에 노출하지 않는다");
  assert.equal(new Set(SETTING_GROUP_ORDER).size, SETTING_GROUP_ORDER.length);
  // internal 정의는 노출 목록에서 빠지고, 실제로 존재한다(오토파일럿·지표 수집 이력).
  const internal = SETTING_DEFS.filter((def) => def.internal);
  assert.ok(internal.length > 0);
  assert.equal(visibleSettingDefs().length, SETTING_DEFS.length - internal.length);
  assert.ok(internal.every((def) => def.group === "internal"));

  // 사고 이력이 있는 항목은 경고 배지를 받는다(2026-07-31 어뷰징 경고).
  const danger = SETTING_DEFS.filter((def) => def.danger).map((def) => def.key);
  for (const key of ["comment_visit_all_enabled", "comment_visit_all_cap", "neighbor_request_daily_cap"]) {
    assert.ok(danger.includes(key), `위험 표시가 빠졌다: ${key}`);
  }
  // 전체 방문 모드 상한은 500이 아니라 100 이하여야 한다(429개 댓글 사고의 원인).
  assert.equal(settingDef("comment_visit_all_cap")?.max, 100);
  assert.equal(settingDef("comment_visit_all_enabled")?.default, false);

  // 알 수 없는 키는 undefined다(호출부의 requireDef가 던지도록).
  assert.equal(settingDef("존재하지_않는_키"), undefined);

  // 트렌드 키워드 파서 — 형식이 틀린 줄만 버리고 나머지를 살린다.
  assert.deepEqual(parseDatalabGroups("A: x, y|B: z"), [
    { groupName: "A", keywords: ["x", "y"] },
    { groupName: "B", keywords: ["z"] },
  ]);
  // 전부 틀리면 기본값으로 되돌린다(빈 배열을 넘기면 API가 400을 내고 사용자는 이유를 모른다).
  assert.equal(parseDatalabGroups("쓰레기").length, parseDatalabGroups(DEFAULT_TREND_DATALAB_GROUPS).length);
  assert.ok(parseDatalabGroups("쓰레기").length > 0);
  assert.deepEqual(parseSeedList("a, b\nc", "z"), ["a", "b", "c"]);
  assert.deepEqual(parseSeedList("  ", "z, w"), ["z", "w"]);
  // 기본 시드가 파서를 통과해야 그 소스가 살아 있다.
  assert.ok(parseSeedList(DEFAULT_TREND_NEWS_SEEDS, "").length > 0);
  assert.ok(parseSeedList(DEFAULT_TREND_GOOGLE_SEEDS, "").length > 0);

  // 값 목록은 좁은 범위에만 만든다 — 넓은 범위는 숫자 입력이 맞다(던져서 알린다).
  assert.equal(intRange(settingDef("daily_publish_count")!).length, 11);
  assert.throws(
    () => intRange(settingDef("neighbor_request_interval_sec")!),
    /범위가 넓어 목록으로 만들 수 없습니다/
  );
}

/**
 * 설정 읽기·쓰기.
 *
 * 경계를 벗어난 입력은 **클램프하지 않고 거부한다** — UI에서 100을 넣었는데 서버가 조용히
 * 50으로 깎으면 사용자는 100으로 돌고 있다고 믿는다. 반대로 DB에서 읽는 경로는 던지지
 * 않고 수렴한다(설정 하나가 깨져서 대시보드가 안 뜨면 고칠 방법도 없다).
 */
function testSettingsReadWrite() {
  // 레지스트리 전체를 덮는다. 빠진 키는 그 설정만 조용히 기본값으로 굳는다.
  const all = allSettings();
  assert.equal(Object.keys(all).length, SETTING_DEFS.length);
  for (const def of SETTING_DEFS) {
    assert.ok(def.key in all, `allSettings()에 빠진 키: ${def.key}`);
  }

  // 타입별 읽기. 타입이 어긋나면 던진다(오타는 개발 중에 잡혀야 한다).
  assert.equal(typeof intSetting("like_feed_per_run"), "number");
  assert.equal(typeof boolSetting("publish_headed"), "boolean");
  assert.equal(typeof stringSetting("naver_blog_id"), "string");
  assert.throws(() => intSetting("publish_headed"), /int 설정이 아닙니다/);
  assert.throws(() => boolSetting("like_feed_per_run"), /bool 설정이 아닙니다/);
  assert.throws(() => intSetting("존재하지_않는_키"), /설정 레지스트리에 없는 키입니다/);

  // 정상 저장 → 읽기 왕복.
  assert.deepEqual(setSettingChecked("like_feed_per_run", 7), { ok: true });
  assert.equal(intSetting("like_feed_per_run"), 7);
  assert.deepEqual(setSettingChecked("publish_headed", true), { ok: true });
  assert.equal(boolSetting("publish_headed"), true);
  assert.deepEqual(setSettingChecked("naver_blog_id", "  money-note  "), { ok: true });
  assert.equal(stringSetting("naver_blog_id"), "money-note", "문자열은 저장 시 trim한다");

  // 경계 밖·타입 불일치·미등록 키는 전부 거부하고 이유를 사람 말로 돌려준다.
  const tooHigh = setSettingChecked("comment_visit_all_cap", 500);
  assert.equal(tooHigh.ok, false);
  assert.match((tooHigh as { error: string }).error, /100 이하여야 합니다/);
  const tooLow = setSettingChecked("neighbor_request_interval_sec", 0);
  assert.equal(tooLow.ok, false);
  assert.match((tooLow as { error: string }).error, /10 이상이어야 합니다/);
  const notInt = setSettingChecked("like_feed_per_run", 1.5);
  assert.equal(notInt.ok, false);
  assert.match((notInt as { error: string }).error, /정수여야 합니다/);
  const notBool = setSettingChecked("publish_headed", "true");
  assert.equal(notBool.ok, false);
  assert.match((notBool as { error: string }).error, /true\/false여야 합니다/);
  const unknown = setSettingChecked("존재하지_않는_키", 1);
  assert.equal(unknown.ok, false);
  assert.match((unknown as { error: string }).error, /알 수 없는 설정 키/);
  // 거부된 값은 저장되지 않았다.
  assert.notEqual(intSetting("comment_visit_all_cap"), 500);

  // 일괄 저장은 전부-또는-전무다. 부분 저장은 화면과 DB가 어긋난 상태를 만든다.
  const before = intSetting("like_search_per_run");
  const partial = setSettingsChecked({ like_search_per_run: 9, comment_visit_all_cap: 500 });
  assert.equal(partial.ok, false);
  assert.equal(intSetting("like_search_per_run"), before, "하나가 실패하면 아무것도 저장하지 않는다");
  const batch = setSettingsChecked({ like_search_per_run: 9, comment_neighbor_per_run: 4 });
  assert.equal(batch.ok, true);
  assert.deepEqual((batch as { keys: string[] }).keys.sort(), ["comment_neighbor_per_run", "like_search_per_run"]);
  assert.equal(intSetting("like_search_per_run"), 9);
  assert.equal(intSetting("comment_neighbor_per_run"), 4);

  // 설정 키가 아닌 값을 방어하는 경로는 던지지 않고 자른다.
  assert.equal(clampToSetting("comment_visit_all_cap", 9_999), 100);
  assert.equal(clampToSetting("neighbor_request_interval_sec", 1), 10);
  assert.equal(clampToSetting("like_feed_per_run", "말도 안 되는 값"), intSetting("like_feed_per_run"));
  assert.throws(() => clampToSetting("publish_headed", 1), /int 설정이 아닙니다/);
}

/**
 * `TopicIntent` 키 집합 일치.
 *
 * 의도 하나가 어느 맵에서 빠져도 컴파일은 통과하고 **그 의도만 조용히 폴백한다** —
 * 라벨은 영문 원문이 배지에 나가고, 각도·용어는 일반 문구가 되고, 경험 아키타입은
 * 호환 목록에서 사라진다. 2-8의 이름 변경(`storage`→`eligibility`,
 * `psychology`→`outlook`)이 절반만 반영되는 사고를 막는 테스트다.
 */
function testTopicIntentKeySets() {
  const intents = [...TOPIC_INTENTS];
  assert.equal(intents.length, 10);
  assert.equal(new Set(intents).size, intents.length);
  // 건강 도메인의 옛 이름이 남아 있으면 안 된다.
  for (const stale of ["storage", "psychology", "side_effect"]) {
    assert.ok(!intents.includes(stale as never), `옛 의도 이름이 남아 있다: ${stale}`);
  }

  // 완전 일치를 요구하는 세 맵.
  assert.deepEqual(Object.keys(INTENT_LABELS).sort(), [...intents].sort());
  assert.deepEqual(Object.keys(ANGLES).sort(), [...intents].sort());
  assert.deepEqual(Object.keys(INTENT_TERMS).sort(), [...intents].sort());
  for (const intent of intents) {
    assert.ok(INTENT_LABELS[intent].trim().length > 0, `${intent}의 라벨이 비었다`);
    assert.ok(ANGLES[intent].trim().length > 0, `${intent}의 각도가 비었다`);
    // `general`만 용어가 빈 배열이다(폴백 의도라 가점 어휘를 두지 않는다).
    if (intent === "general") assert.deepEqual(INTENT_TERMS[intent], []);
    else assert.ok(INTENT_TERMS[intent].length > 0, `${intent}의 용어가 비었다`);
  }

  // ⚠️ `INTENT_PATTERNS`만 9개다 — `general`은 `?? "general"` 폴백이므로 패턴이 없다.
  // 여기서 완전 일치를 요구하면 정상 코드가 빨간 테스트가 된다.
  const patternIntents = INTENT_PATTERNS.map((p) => p.intent);
  assert.equal(new Set(patternIntents).size, patternIntents.length, "패턴에 중복 의도가 있다");
  for (const intent of patternIntents) {
    assert.ok(intents.includes(intent), `패턴에 없는 의도가 쓰였다: ${intent}`);
  }
  assert.deepEqual(
    intents.filter((intent) => !patternIntents.includes(intent)),
    ["general"],
    "패턴이 없어도 되는 의도는 폴백인 general 하나뿐이다"
  );
  // **순서가 의미를 갖는다** — `benefit`은 `금리|수익` 같은 광범위 어휘를 담아 맨 끝이어야
  // 한다. 앞으로 옮기면 find()가 먼저 잡아 다른 의도를 전부 먹는다.
  assert.equal(patternIntents.at(-1), "benefit");
  assert.equal(inferTopicIntent("파킹통장 금리 비교", null), "comparison");
  assert.equal(inferTopicIntent("파킹통장 우대 이자 챙기기", null), "benefit");
  // 순서 계약 그 자체 — `연말정산 환급`은 seasonal·benefit 양쪽에 걸리는데 앞에 있는
  // seasonal이 이긴다. 이 값이 benefit으로 바뀌면 패턴 순서가 흔들린 것이다.
  assert.equal(inferTopicIntent("연말정산 환급 혜택", null), "seasonal");
  // 아무 패턴에도 안 걸리면 폴백.
  assert.equal(inferTopicIntent("파킹통장", null), "general");

  // 경험 아키타입 호환 목록의 값은 전부 유효한 의도여야 한다(부분 맵이므로 키는 검사하지 않는다).
  for (const [archetype, compatible] of Object.entries(EXPERIENCE_INTENT_COMPATIBILITY)) {
    assert.ok(EXPERIENCE_PROFILES[archetype as keyof typeof EXPERIENCE_PROFILES], `없는 아키타입: ${archetype}`);
    assert.ok(compatible && compatible.length > 0, `${archetype}의 호환 의도가 비었다`);
    for (const intent of compatible!) {
      assert.ok(intents.includes(intent), `${archetype}가 없는 의도를 참조한다: ${intent}`);
    }
  }

  // DB에서 온 무제약 문자열은 라벨 조회에서 원문으로 돌아온다(빈 배지보다 낫다).
  assert.equal(intentLabel("comparison"), INTENT_LABELS.comparison);
  assert.equal(intentLabel("알 수 없는 의도"), "알 수 없는 의도");
}

/**
 * `PHASE_HEADINGS` 완전성.
 *
 * 키가 빠지면 크래시가 아니라 `${slot.phase}에서 확인한 핵심` 류 일반 문구로 폴백하고,
 * **그 이상한 소제목이 그대로 발행된다.** 반대로 쓰이지 않는 키는 구조 이름을 바꿨을 때
 * 남은 잔해라 함께 잡는다.
 */
function testPhaseHeadingCoverage() {
  // 조립부는 라벨을 "-"로 쪼개 앞 3조각만 쓴다(4번째는 마무리 섹션이라 조회되지 않는다).
  const phases = new Set(STRUCTURE_NAMES.flatMap((label) => label.split("-").map((p) => p.trim()).slice(0, 3)));
  const headingKeys = Object.keys(PHASE_HEADINGS);
  assert.deepEqual(
    [...phases].filter((phase) => !PHASE_HEADINGS[phase]),
    [],
    "PHASE_HEADINGS에 없는 phase가 있다 — 일반 문구 소제목이 발행된다"
  );
  assert.deepEqual(
    headingKeys.filter((key) => !phases.has(key)),
    [],
    "STRUCTURE_NAMES가 쓰지 않는 PHASE_HEADINGS 키가 남아 있다"
  );

  // 생성기는 실제로 문구를 만들어야 한다(빈 문자열이면 `## `만 남는다).
  for (const [phase, make] of Object.entries(PHASE_HEADINGS)) {
    const heading = make("파킹통장");
    assert.ok(heading.trim().length > 0, `${phase}의 소제목이 비었다`);
    assert.ok(!heading.includes("에서 확인한 핵심"), `${phase}가 폴백 문구를 그대로 쓴다`);
  }

  // 조립 결과에도 폴백 문구가 새지 않는다. 4번째 조각은 마무리 phase로만 기록된다.
  for (const structure of STRUCTURE_ARCHETYPES) {
    const plan = assembleSectionStructure({
      structure,
      subject: SAMPLE_CLUSTER,
      sourceKey: `${SAMPLE_KEYWORD}|${SAMPLE_CATEGORY}`,
      experienceArchetype: SAMPLE_ARCHETYPES.experience,
      experienceMoments: EXPERIENCE_PROFILES[SAMPLE_ARCHETYPES.experience].bodyMoments,
      closingDirection: EXPERIENCE_PROFILES[SAMPLE_ARCHETYPES.experience].closingDirection,
      imageRoles: ["context", "detail", "process", "comparison"],
    });
    for (const section of plan.sections) {
      assert.ok(
        !section.heading.includes("에서 확인한 핵심"),
        `${structure.label}의 ${section.phase} 섹션이 폴백 소제목을 받았다: ${section.heading}`
      );
    }
    assert.equal(plan.sections.at(-1)?.heading, "마무리");
    assert.equal(plan.sections.at(-1)?.phase, structure.label.split("-")[3]);
  }
}

// 받침 유무로 갈리는 조사. 뒤에 붙은 조사가 앞말과 어긋나는지 검사할 때 이 목록만 본다
// ("에"·"에서"·","는 받침과 무관하므로 대상이 아니다). `으로`를 `로`보다 먼저 두어야
// "…으로"가 "…" + "로"로 잘못 읽히지 않는다.
const JOSA_PARTICLES = ["으로", "을", "를", "이", "가", "과", "와", "은", "는", "로"] as const;

/**
 * 생성된 문장에서 `단어 + 조사`가 어긋난 자리를 찾는다.
 *
 * 문장 전체를 형태소 분석하지 않는다 — 우리가 보간하는 **값**을 알고 있으니 그 값 뒤에
 * 조사가 붙었는지만 확인하면 된다. 그래서 오탐이 없다.
 */
function findJosaMismatches(text: string, words: readonly (string | undefined)[]): string[] {
  const found: string[] = [];
  for (const word of words) {
    if (!word || !word.trim()) continue;
    for (let index = text.indexOf(word); index >= 0; index = text.indexOf(word, index + 1)) {
      const tail = text.slice(index + word.length);
      const used = JOSA_PARTICLES.find((particle) => tail.startsWith(particle));
      if (!used) continue;
      const correct = josa(word, used);
      if (correct !== used) found.push(`"${word}${used}" → "${word}${correct}"`);
    }
  }
  return found;
}

/**
 * 조사 자동 선택.
 *
 * 폴백 문구와 소제목 생성기가 `${값}를`처럼 **조사를 고정 문자로** 붙이고 있었다. 값이
 * 상수라면 사람이 맞춰 쓸 수 있지만 여기 들어오는 값은 22개 경험 프로필의 `detailAxes`와
 * 주제 문자열이라 받침이 섞인다. 실측해 보니 31곳이 어긋났고 `실행 시점과 당시 조건를
 * 차례로 확인했어요.`가 실제 초안에 들어갔다. `PHASE_HEADINGS`는 **발행되는 H2**를
 * 만들므로 그대로 네이버에 올라간다.
 *
 * 컴파일도 테스트도 통과하고 문장만 어색해지는 실패라 사람 눈에 안 걸린다. 프로필을
 * 추가할 때마다 다시 깨지므로 전수 검사로 고정한다.
 */
function testJosaSelection() {
  // 감지기 자체가 작동하는지 먼저 확인한다 — 이게 없으면 아래 전수 검사가 통과해도
  // "검사가 아무것도 안 보는" 경우와 구분되지 않는다. 문자열은 실제로 발행 직전까지 갔던 것이다.
  assert.deepEqual(
    findJosaMismatches("실행 시점과 당시 조건를 차례로 확인했어요.", ["실행 시점", "당시 조건"]),
    ['"당시 조건를" → "당시 조건을"']
  );
  assert.deepEqual(findJosaMismatches("실행 시점과 당시 조건을 차례로 확인했어요.", ["실행 시점", "당시 조건"]), []);
  // ㄹ 받침은 "으로"가 아니라 "로"다.
  assert.equal(josa("서울", "으로"), "로");
  assert.equal(josa("파킹통장", "으로"), "으로");
  assert.equal(josa("금리", "로"), "로");

  // 받침이 섞인 주제어. `ISA`처럼 한글이 아닌 것도 넣어 예외 경로를 태운다.
  const subjects = ["파킹통장", "기준금리", "코픽스", "청약", "서울 아파트", "ISA", "연말정산", "종부세"];

  for (const [phase, make] of Object.entries(PHASE_HEADINGS)) {
    for (const subject of subjects) {
      assert.deepEqual(
        findJosaMismatches(make(subject), [subject]),
        [],
        `PHASE_HEADINGS.${phase}("${subject}")의 조사가 어긋났다 — 이 문자열이 H2로 발행된다`
      );
    }
  }

  // 조립 결과에도 새지 않는다. purpose는 프롬프트로 나가고 heading은 본문에 남는다.
  const profile = EXPERIENCE_PROFILES[SAMPLE_ARCHETYPES.experience];
  for (const structure of STRUCTURE_ARCHETYPES) {
    const phases = structure.label.split("-").map((token) => token.trim());
    for (const subject of subjects) {
      const plan = assembleSectionStructure({
        structure,
        subject,
        sourceKey: `${SAMPLE_KEYWORD}|${SAMPLE_CATEGORY}`,
        experienceArchetype: SAMPLE_ARCHETYPES.experience,
        experienceMoments: profile.bodyMoments,
        closingDirection: profile.closingDirection,
        imageRoles: ["context", "detail", "process", "comparison"],
      });
      for (const section of plan.sections) {
        const words = [subject, ...phases];
        assert.deepEqual(findJosaMismatches(section.heading, words), [], `${structure.label} heading: ${section.heading}`);
        assert.deepEqual(findJosaMismatches(section.purpose, words), [], `${structure.label} purpose: ${section.purpose}`);
      }
    }
  }

  // 22개 프로필 × 받침이 갈리는 검색어. 폴백 후보와 최종 선택 결과를 모두 본다 —
  // 선택 결과가 실제로 초안 인트로가 되는 문자열이다.
  const pairs = [
    ["파킹통장 후기", "파킹통장"],
    ["기준금리 전망", "기준금리"],
    ["청약 조건", "청약"],
    ["ISA 계좌 정리", "ISA"],
  ] as const;
  for (const experienceProfile of Object.values(EXPERIENCE_PROFILES)) {
    for (const [primaryQuery, entity] of pairs) {
      const context = contentStudioContext({
        primaryQuery,
        entity,
        experienceProfile: {
          id: experienceProfile.id,
          outcomeTone: experienceProfile.outcomeTone,
          signals: experienceProfile.signals,
          detailAxes: experienceProfile.detailAxes,
        },
        experienceDetailAxes: [],
      });
      const words = [...experienceProfile.detailAxes, ...experienceProfile.signals, primaryQuery, entity];
      const built = buildFallbackStudioCandidates(context);
      for (const candidate of built.titles) {
        assert.deepEqual(findJosaMismatches(candidate.text, words), [], `${experienceProfile.id} 제목: ${candidate.text}`);
      }
      for (const candidate of built.intros) {
        assert.deepEqual(findJosaMismatches(candidate.assembled, words), [], `${experienceProfile.id} 인트로: ${candidate.assembled}`);
      }
      const choices = createContentStudioSelection(null, context, "fallback", "josa sweep");
      assert.deepEqual(findJosaMismatches(choices.selectedTitle, words), [], `${experienceProfile.id} 선택 제목`);
      assert.deepEqual(findJosaMismatches(choices.selectedIntro, words), [], `${experienceProfile.id} 선택 인트로`);
    }
  }
}

/**
 * 인사말 단일 출처.
 *
 * 복제 원본에서는 3줄이 4곳에 복붙돼 있었고 한 곳의 2행 앞에 공백이 하나 더 붙어 있었다
 * (비교가 trim() 기반이라 우연히 작동했다). 인사말은 `naver-worker`가 **대표 이미지 삽입
 * 위치**를 정하는 기준이므로 기능적으로 하중을 받는다 — 드리프트가 생기면 이미지가
 * 엉뚱한 곳에 들어간다.
 */
async function testGreetingSingleSource() {
  // 3줄 구성이 `brand.ts` 안에서 자기모순이 없다.
  assert.deepEqual([...GREETING_LINES], [GREETING_FIRST_LINE, GREETING_MIDDLE_LINE, GREETING_LAST_LINE]);
  assert.equal(GREETING, GREETING_LINES.join("\n"));
  assert.ok(GREETING_LAST_LINE.includes(BLOG_NAME));
  assert.equal(PERSONA, BLOG_NAME);
  assert.ok(GREETING_LINES.every((line) => line === line.trim()), "인사말 줄에 여백이 붙어 있다");

  // 소비처 1 — 초안 프롬프트가 문구를 다시 적지 않는다.
  assert.ok(DRAFT_SYSTEM_PROMPT.includes(GREETING), "프롬프트의 인사말이 brand.ts와 다르다");

  // 소비처 2 — 콘텐츠 스튜디오의 조립·제거가 왕복한다.
  const assembled = assembleCanonicalIntro("훅 문장입니다.", "리드1\n리드2");
  assert.equal(assembled, `훅 문장입니다.\n\n${GREETING}\n\n리드1\n리드2`);
  assert.equal(stripCanonicalGreeting(assembled), "훅 문장입니다.\n\n리드1\n리드2");
  assert.equal(extractBodyIntro(`${assembled}\n\n## 소제목\n본문입니다.`), assembled);
  // 후보에 인사말이 들어오면 거부한다(조립 단계에서 붙이므로 중복이 된다).
  const withGreeting = scoreIntroCandidates(
    [{
      id: "greeting",
      hook: `${GREETING_FIRST_LINE} 파킹통장 후기를 남기려고 가입 시점을 기록했어요.`,
      lead: "처음 기준을 기록했어요.\n가입 시점에 직접 비교했습니다.\n며칠 동안 이자 지급일을 살펴봤어요.\n우대 조건도 남겼습니다.",
      archetype: "구체적장면",
    }],
    contentStudioContext()
  );
  assert.equal(withGreeting[0].rejected, true);
  assert.ok(
    withGreeting[0].rejectionReasons.includes("intro contains greeting, H2, fence, or image syntax"),
    `인사말 거부 사유가 없다: ${withGreeting[0].rejectionReasons.join(", ")}`
  );

  // 소비처 3 — 품질검사가 세 줄을 전부 도입부에서 걷어낸다. 한 줄이라도 남으면
  // "첫 5줄"에 인사말이 차지해 실제 도입부가 짧은 걸 못 잡는다.
  const shortIntro = analyzeDraftQuality({
    title: SAMPLE_TITLE,
    keyword: SAMPLE_KEYWORD,
    bodyMd: [...GREETING_LINES, "", "파킹통장 금리를 확인했습니다.", "조건을 비교했습니다.", "", "## 소제목", "본문입니다."].join("\n"),
  });
  assert.equal(shortIntro.checks.find((c) => c.label === "첫 5줄 후킹")?.status, "warn");
  assert.equal(shortIntro.checks.find((c) => c.label === "첫 5줄 후킹")?.message, "도입부가 짧음");

  // 소비처 4 — 발행기가 인사말 뒤에서 본문을 잘라 대표 이미지를 끼운다.
  // `splitIntroAfterGreeting()`은 비공개이므로 `buildBodyBlocks()`로 확인한다.
  // 소제목을 `## 마무리` 하나만 두는 이유: 마무리가 아닌 H2는 본문 이미지가 필수라
  // (`buildBodyBlocks`가 없으면 던진다) 인사말 검증과 무관한 픽스처가 늘어난다.
  const draftId = 999_123;
  const dir = dataPath("thumbnails", String(draftId));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "cover-greeting.jpg"), "cover");
  try {
    const payload: BodyImagesPayload = {
      generatedAt: new Date().toISOString(),
      images: [
        {
          sectionIndex: -1,
          heading: "대표 이미지",
          imageUrl: `/api/drafts/${draftId}/thumbnails/images/cover-greeting.jpg`,
          status: "done",
        },
      ],
    };
    const blocks = buildBodyBlocks(
      [...GREETING_LINES, "", "도입 문장입니다.", "", "## 마무리", "정리합니다."].join("\n"),
      JSON.stringify(payload)
    );
    assert.ok(blocks);
    // 첫 블록은 인사말 3줄만 담고, 그 뒤에 스티커+대표 이미지가 붙는다.
    assert.ok(blocks[0].html.includes(GREETING_LINES.join("<br>")), "첫 블록의 인사말 3줄이 깨졌다");
    assert.deepEqual(blocks[0].after?.map((insert) => insert.type), ["sticker", "image"]);
    // 인사말 문구를 못 찾으면 도입부가 첫 블록에 합쳐져 대표 이미지가 도입부 **뒤**로 밀린다.
    assert.doesNotMatch(blocks[0].html, /도입 문장입니다/);
    assert.match(blocks[1].html, /도입 문장입니다/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }

  // 소스 텍스트 — 인사말 리터럴을 다시 적은 파일이 없어야 한다(brand.ts만 예외).
  const src = path.join(process.cwd(), "src");
  for (const file of await collectSourceFiles(src)) {
    if (file.endsWith(path.join("lib", "brand.ts"))) continue;
    const source = await fs.readFile(file, "utf8");
    for (const line of GREETING_LINES) {
      assert.ok(
        !source.includes(`"${line}"`),
        `${path.relative(src, file)}가 인사말을 다시 적었다 — brand.ts에서 import할 것: ${line}`
      );
    }
  }
}

/**
 * 네이버 카테고리 해석 12/12.
 *
 * 이름이 한 글자라도 어긋나면 예외 없이 **기본 카테고리로 발행된다**
 * (`matched: false`를 조용히 반환). 가운뎃점 표기 차이(중점 U+00B7 · 한글 가운뎃점
 * U+318D · 불릿 U+2022)가 실제 위험이므로 세 표기 모두로 확인한다.
 */
async function testNaverCategoryResolution() {
  const parents = [...new Set(CATEGORY_OPTIONS.map((cat) => cat.split("::")[0]))];
  assert.equal(parents.length, 4);

  // 네이버에서 스크래핑한 맵을 임시 디렉터리에 만든다. `dataPath()`를 쓰므로
  // NAVER_BLOG_DATA_DIR로 격리된다(모듈 최상위 상수였다면 이 격리가 무력했다).
  const writeMap = async (rename: (name: string) => string) => {
    const categories: { categoryNo: number; name: string; parentCategoryNo: number; open: boolean }[] = [];
    parents.forEach((parent, index) => {
      categories.push({ categoryNo: 100 + index, name: rename(parent), parentCategoryNo: -1, open: true });
    });
    CATEGORY_OPTIONS.forEach((cat, index) => {
      const [parent, child] = cat.split("::");
      categories.push({
        categoryNo: 200 + index,
        name: rename(child),
        parentCategoryNo: 100 + parents.indexOf(parent),
        open: true,
      });
    });
    await fs.writeFile(
      dataPath("naver-category-map.json"),
      JSON.stringify({ blogId: "money-note", fetchedAt: "2026-08-07T00:00:00.000Z", defaultCategoryNo: 1, categories })
    );
    clearNaverCategoryMapCache();
  };

  // 네이버 입력창에서 가운뎃점을 어떻게 넣었든 매칭돼야 한다.
  const SEPARATOR_VARIANTS = ["·", "ㆍ", "•", " "];
  for (const separator of SEPARATOR_VARIANTS) {
    await writeMap((name) => name.replaceAll("·", separator));
    for (const cat of CATEGORY_OPTIONS) {
      const result = resolveNaverCategoryNo(cat);
      assert.equal(result.matched, true, `구분자 '${separator}'에서 매칭 실패: ${cat} (${result.reason})`);
      assert.notEqual(result.categoryNo, 1, `${cat}가 기본 카테고리로 폴백했다`);
    }
    // 12개가 서로 다른 categoryNo로 간다 — 하나로 뭉치면 전부 같은 곳에 발행된다.
    const nos = CATEGORY_OPTIONS.map((cat) => resolveNaverCategoryNo(cat).categoryNo);
    assert.equal(new Set(nos).size, CATEGORY_OPTIONS.length, `구분자 '${separator}'에서 카테고리가 뭉쳤다`);
  }

  // 이름이 정말 없으면 조용히 기본값으로 간다 — 그 동작 자체를 고정한다(폴백을 지우면
  // 발행이 죽고, 폴백을 모르면 엉뚱한 카테고리 발행을 계속 놓친다).
  await writeMap((name) => name);
  const missing = resolveNaverCategoryNo("없는대분류::없는소분류");
  assert.equal(missing.matched, false);
  assert.equal(missing.categoryNo, 1);
  assert.match(missing.reason, /no match for/);

  // 같은 자식 이름이 두 부모 밑에 있으면 부모까지 맞는 쪽을 고른다.
  await fs.writeFile(
    dataPath("naver-category-map.json"),
    JSON.stringify({
      blogId: "money-note",
      fetchedAt: "2026-08-07T00:00:00.000Z",
      defaultCategoryNo: 1,
      categories: [
        { categoryNo: 10, name: "경제이슈", parentCategoryNo: -1, open: true },
        { categoryNo: 11, name: "주식·투자", parentCategoryNo: -1, open: true },
        { categoryNo: 20, name: "시장동향", parentCategoryNo: 10, open: true },
        { categoryNo: 21, name: "시장동향", parentCategoryNo: 11, open: true },
      ],
    })
  );
  clearNaverCategoryMapCache();
  const byParent = resolveNaverCategoryNo("주식·투자::시장동향");
  assert.equal(byParent.categoryNo, 21);
  assert.match(byParent.reason, /child\+parent/);
}

/**
 * 운영 수치 하드코딩 금지.
 *
 * **사용자의 "개수는 내가 지정할거야" 요구를 희망이 아니라 강제로 바꾸는 테스트가
 * 이것 하나다.** 러너나 라우트에 `?? 30`이 다시 생기면 설정 화면의 값이 무시되고,
 * 그 사실은 로그에도 안 남는다(2026-07-31 어뷰징 경고의 형태가 정확히 이것이다).
 *
 * 주석을 먼저 걷어내는 이유: 이 파일들의 주석은 옛 리터럴(`?? 20`·`500`)을 **왜 없앴는지**
 * 설명하느라 그 숫자를 그대로 인용한다. 주석을 함께 보면 문서가 테스트를 깨뜨린다.
 */
async function testNeighborNumbersComeFromSettings() {
  const root = process.cwd();
  // 페이스 헬퍼를 쓰는 5개 러너. 실제로 네이버를 조작하며 간격·차단을 판단하는 곳이다.
  const PACED_RUNNERS = [
    "src/lib/naver-neighbor.ts",
    "src/lib/naver-neighbor-like.ts",
    "src/lib/naver-neighbor-comment.ts",
    "src/lib/naver-search-like.ts",
    "src/lib/naver-search-comment.ts",
  ];
  // 수치를 설정에서 읽어야 하지만 페이스 헬퍼는 쓰지 않는 곳(공급기·루틴·라우트 5개).
  const SETTING_READERS = [
    "src/lib/neighbor-routine.ts",
    "src/app/api/neighbors/request/route.ts",
    "src/app/api/neighbors/like/route.ts",
    "src/app/api/neighbors/comment/route.ts",
    "src/app/api/neighbors/search-like/route.ts",
    "src/app/api/neighbors/search-comment/route.ts",
  ];
  const files = [...PACED_RUNNERS, "src/lib/naver-search-feeder.ts", ...SETTING_READERS];
  const sources = new Map<string, string>();
  for (const file of files) {
    sources.set(file, stripComments(await fs.readFile(path.join(root, file), "utf8")));
  }

  for (const [file, code] of sources) {
    // `?? 30`·`?? 20`·`?? 5` — 설정을 못 읽었을 때의 폴백 상수. 이게 있으면 설정이
    // 비어 있는 채로 러너가 "그럴싸한" 개수로 돌아간다.
    assert.doesNotMatch(code, /\?\?\s*\d+/, `${file}에 숫자 폴백(?? N)이 남아 있다 — 설정에서 읽을 것`);
    // 무작위 대기 시간을 직접 계산하는 형태. 기본 간격·추가 시간은 설정이고
    // `nextPaceMs()`가 조립한다.
    assert.doesNotMatch(code, /Math\.random\(\)\s*\*\s*\d{3,}/, `${file}가 대기 시간을 직접 만든다`);
    // 차단 임계값. 5개 파일에 복붙돼 있던 `>= 8`이 되돌아오는 걸 막는다.
    assert.doesNotMatch(code, /consecutiveFailures\s*>=\s*\d+/, `${file}에 차단 임계값이 박혀 있다`);
    // 전체 방문 모드 상한(옛 `visitAll ? 500`). 429개 댓글 사고의 직접 원인이다.
    assert.doesNotMatch(code, /visitAll\s*\?\s*\d+/, `${file}에 전체 방문 상한이 박혀 있다`);
  }

  // 5개 러너는 공용 페이스·차단 헬퍼를 쓴다. 자체 구현으로 돌아가면 설정이 한 곳에서
  // 읽히지 않는다.
  for (const file of PACED_RUNNERS) {
    const code = sources.get(file)!;
    assert.match(code, /from "\.\/automation-pace"/, `${file}가 공용 페이스 헬퍼를 쓰지 않는다`);
    assert.match(code, /failureBreakerThreshold\(/, `${file}가 차단 임계값을 설정에서 읽지 않는다`);
  }
  // `naver-neighbor.ts`는 신청 간격을 자체 설정(`neighbor_request_interval_sec`)으로
  // 관리하므로 `nextPaceMs()`를 쓰지 않는다 — 나머지 4개만 요구한다.
  for (const file of PACED_RUNNERS.filter((f) => f !== "src/lib/naver-neighbor.ts")) {
    assert.match(sources.get(file)!, /nextPaceMs\(/, `${file}가 페이스 계산을 직접 한다`);
  }

  // 개수·상한을 판단하는 곳은 설정을 직접 읽는다. `clampToSetting()`으로 body 값을
  // 통과시키면 레지스트리 max까지 열려 예전 화면이 보낸 큰 수가 그대로 통한다.
  for (const file of ["src/lib/naver-neighbor.ts", ...SETTING_READERS]) {
    assert.match(sources.get(file)!, /intSetting\(/, `${file}가 개수를 설정에서 읽지 않는다`);
  }
  for (const file of ["src/app/api/neighbors/comment/route.ts", "src/app/api/neighbors/search-comment/route.ts"]) {
    assert.match(sources.get(file)!, /boolSetting\(/, `${file}가 전체 방문 모드를 설정에서 읽지 않는다`);
  }

  // 페이스 헬퍼 자신은 설정에서 읽어야 한다 — 여기가 박혀 있으면 위 단정이 전부 무의미하다.
  const pace = stripComments(await fs.readFile(path.join(root, "src/lib/automation-pace.ts"), "utf8"));
  assert.match(pace, /intSetting\(/);
  assert.doesNotMatch(pace, /\?\?\s*\d+/);
}

/** 난이도 배지는 이모지가 아니라 텍스트다(이모지를 아이콘으로 쓰지 않는다 — lucide만). */
function testDifficultyLabelsWithoutEmoji() {
  const EMOJI = /\p{Extended_Pictographic}/u;
  assert.deepEqual(Object.keys(DIFFICULTY_LABELS).sort(), ["1", "2", "3"]);
  for (const [level, label] of Object.entries(DIFFICULTY_LABELS)) {
    assert.ok(label.trim().length > 0, `난이도 ${level}의 라벨이 비었다`);
    assert.doesNotMatch(label, EMOJI, `난이도 ${level} 라벨에 이모지가 있다: ${label}`);
  }
  // 설정·의도 라벨도 같은 규칙을 따른다(둘 다 대시보드에 그대로 렌더된다).
  for (const def of SETTING_DEFS) {
    assert.doesNotMatch(def.label, EMOJI, `설정 라벨에 이모지: ${def.key}`);
  }
  for (const [intent, label] of Object.entries(INTENT_LABELS)) {
    assert.doesNotMatch(label, EMOJI, `의도 라벨에 이모지: ${intent}`);
  }
  for (const [group, label] of Object.entries(SETTING_GROUP_LABELS)) {
    assert.doesNotMatch(label, EMOJI, `설정 그룹 라벨에 이모지: ${group}`);
  }
}

/**
 * 소스 텍스트 단정용 주석 제거.
 *
 * 이 코드베이스의 주석은 "왜 이 숫자를 없앴는지"를 설명하느라 옛 리터럴을 그대로 인용한다.
 * 주석을 함께 검사하면 문서가 테스트를 깨뜨리므로 먼저 걷어낸다. `//` 앞의 `(?<!:)`는
 * `https://`를 살리기 위한 것이다(URL을 주석으로 오인하면 그 줄 나머지가 사라진다).
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(?<!:)\/\/.*$/gm, "");
}

/** `src` 아래 모든 ts/tsx 파일. 소스 텍스트 단정이 디렉터리 전체를 훑을 때 쓴다. */
async function collectSourceFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collectSourceFiles(full)));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
