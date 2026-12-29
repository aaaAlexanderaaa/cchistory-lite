/**
 * Role: Public barrel for `@cchistory/live-runtime` installing the runtime warning
 * filter and re-exporting snapshot, scanning, guard, query, inventory, and canonical APIs.
 * Out of scope: Implementing scan mechanics or history semantics directly.
 */
import { installRuntimeWarningFilter } from "@cchistory/canonical";

installRuntimeWarningFilter();

export {
  acquireScanLock,
  assessScanRisk,
  createScanWatchdog,
  defaultScanLockPath,
  formatScanGuardBytes,
  formatScanGuardWarning,
  FULL_SCAN_MEMORY_MULTIPLIER,
  isScanGuardEnabled,
  LIGHT_SCAN_CONVERSATION_RETAINED_MEMORY_MULTIPLIER,
  LIGHT_SCAN_MEMORY_MULTIPLIER,
  LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER,
  LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER,
  SCAN_GUARD_REFUSE_AVAILABLE_FRACTION,
  SCAN_GUARD_WARN_AVAILABLE_FRACTION,
  SCAN_LOCK_WAIT_MS,
  SCAN_WATCHDOG_AVAILABLE_RESERVE_FRACTION,
  SCAN_WATCHDOG_MAX_RESERVE_BYTES,
  ScanGuardAbortedError,
  ScanGuardRefusedError,
} from "./scan-guard.js";
export type {
  AssessScanRiskDeps,
  AssessScanRiskInput,
  ScanGuardEvent,
  ScanGuardProfile,
  ScanLockAcquisition,
  ScanLockDeps,
  ScanLockHandle,
  ScanLockHolder,
  ScanPeakUnitScope,
  ScanPeakUnitSource,
  ScanRiskAssessment,
  ScanRiskRoot,
  ScanWatchdog,
  ScanWatchdogDeps,
} from "./scan-guard.js";
export { SourceReadBudgetExceededError } from "@cchistory/source-adapters";
export { readAvailableMemory, readAvailableMemoryBytes } from "./system-memory.js";
export type { AvailableMemoryReading, SystemMemoryDeps } from "./system-memory.js";
export {
  AmbiguousReferenceError,
  SessionReferenceNotFoundError,
  maskCompactPreview,
} from "./types.js";
export type {
  LiteContextMode,
  LiteContextTarget,
  LiteSourceRoot,
  LiveDirectoryScopeOptions,
  LiveSearchOptions,
  LiveSnapshotData,
  ResolveLiteSourcesOptions,
  ScanGuardRequest,
  ScanGuardRuntimeDeps,
  ScanLiteHistoryOptions,
} from "./types.js";
export { LiveHistorySnapshot } from "./snapshot.js";
export { buildLiveSnapshot } from "./payload-materialization.js";
export { assertLiteSourceRoot, resolveLiteSources } from "./source-resolution.js";
export { scanLiteHistory, scanLiteQuery } from "./scan-orchestration.js";
export {
  compileSql,
  compileSqlRequest,
  parseSqlRequest,
  QueryValidationError,
  SQL_REQUEST_SCHEMA,
  SQL_RESULT_SCHEMA,
  MAX_SQL_BYTES,
  MAX_QUERY_REQUEST_BYTES,
} from "./sql-query.js";
export type { SqlRequest, SqlOperation, CompiledSqlRequest } from "./sql-query.js";
export type { LiveQueryRead, QueryReadWork } from "./selective-query.js";
export { BoundedCache } from "./bounded-cache.js";
export type { ReadDiagnostic, ReadDiagnosticSink } from "./diagnostics.js";
export { LiveHistoryReader } from "./history-reader.js";
export {
  NATIVE_STARTUP_CLIENT_IDS,
  attachProjectGitMetadata,
  scanAgentInventory,
  validateAgentStartupRefs,
  type AttachProjectGitMetadataOptions,
  type ScanAgentInventoryOptions,
} from "./inventory-and-git.js";
export {
  MAX_DIGEST_DECOMPRESSED_BYTES,
  MergedUsageDataset,
  collectLocalProjectGitRemotes,
  createMergedUsageDataset,
  loadUsageDigests,
  readUsageDigestFile,
  writeUsageDigestFile,
  type CreateMergedUsageDatasetOptions,
  type LoadUsageDigestsOptions,
} from "./usage-digest-io.js";
export {
  CALENDAR_OTHER_COLOR_SLOT,
  CALENDAR_TOP_CATEGORY_SLOTS,
  MAX_CALENDAR_DAYS,
  allocateBrickBarCells,
  allocateBrickColumnSlots,
  buildUsageCalendar,
  buildUsageDigestV1,
  computeUsageBreakdownFromRows,
  dayKeyToUtcDayNumber,
  formatExecutionRoleLabel,
  isValidDayKey,
  mergeReadStatuses,
  mergeUsageSourcesToRows,
  parseUsageDigestInput,
  shiftCalendarWindow,
  sortUsageMatrix,
  utcDayNumberToDayKey,
  utcDayNumberToIsoWeekday,
  DEFAULT_INVENTORY_WINDOW,
  buildAgentInventoryEnvelope,
  buildMergedProjectsEnvelope,
  buildProjectsEnvelope,
  correlateAgentInventory,
  matchesMcpServer,
  mergeHostProjectSnapshots,
  normalizeDirectoryFallbackKey,
  EvidenceCursorError,
  EvidenceAnchorError,
  validateEvidenceBudget,
  DEFAULT_EVIDENCE_CHARS,
  MAX_EVIDENCE_CHARS,
  UNASSIGNED_PROJECT_KEY,
  BUILTIN_MODEL_PRICING_CATALOG,
  BUILTIN_PRICING_RULES,
  DEFAULT_MODEL_ALIASES,
  MODEL_PRICING_CATALOG_SNAPSHOT_DATE,
  buildAppliedPricingRuleSummaries,
  buildPricingConfigTemplate,
  formatPricingRuleEffect,
  formatPricingRuleMatch,
  getBuiltinRuleById,
  isBuiltinRuleModified,
  mergeUsagePricingConfigs,
  normalizeRoleToken,
  normalizeSourcePlatformToken,
  parseMultiplierRuleSpec,
  parseRuleScopeToken,
  parseUsagePricingInput,
  resolveEffectivePricingRules,
  resolveEffectiveQuotaLimitUsd,
  resolveModelPricing,
  normalizeMultipliers,
  parseDateEnd,
  parseDateOrRelativeStart,
  resolveDefaultTimeBucket,
  resolveQuotaPeriodWindow,
  resolveTimeWindowBounds,
  resolveUsageTimezone,
  resolveWeekBucket,
  buildDenseTimeSeries,
  buildSessionTraceReport,
  computeUsageDiagnosticsReport,
  computeUsageEfficiency,
  computeQuotaPace,
  densifyHourOfDayRollupRows,
  densifyShortHourlyRollupRows,
  AGGREGATE_CACHE_HIT_GOOD_RATIO,
  AGGREGATE_CACHE_HIT_WARN_RATIO,
  CACHE_MISS_LOW_HIT_RATIO,
  CALL_CACHE_HIT_DEGRADED_RATIO,
  CALL_CACHE_HIT_HEALTHY_RATIO,
  CONTEXT_BLOAT_MIN_OUTPUT_BYTES,
  DEEPSEEK_DISK_CACHE_IDLE_GAP_MS,
  DEFAULT_IDLE_TTL_GAP_MS,
  TOOL_OUTPUT_NOTABLE_BYTES,
  detectSourceFormatDrift,
  resolveProviderIdleTtlGapMs,
  buildUsageAuditReport,
} from "@cchistory/canonical";
export type {
  BuildUsageAuditReportInput,
  BuildUsageCalendarOptions,
  BuildUsageDigestOptions,
  DenseTimePoint,
  DigestInputRecord,
  MergeUsageSourcesOptions,
  NormalizedPricingRule,
  PricingEvaluationContext,
  SessionTraceOptions,
  UsageAggregationRow,
  UsageFilters,
  ResolvedModelPricing,
  UsageTimeOptions,
} from "@cchistory/canonical";
