/**
 * Role: Snapshot-anchored, multi-layer cached usage query facade for the Lite TUI
 * (`breakdown`, `diagnostics`, single-dimension `rollup`, `matrix`, `calendar`, and `trace`).
 * Excludes session/project browser indexing (model.ts) and ANSI rendering (stats-render.ts).
 */

import type {
  ModelCostMultipliers,
  PricingRule,
  SessionExecutionRole,
  SessionTraceReport,
  UsageBreakdownSnapshot,
  UsageCalendarColorBy,
  UsageCalendarFillMode,
  UsageCalendarMetric,
  UsageCalendarSnapshot,
  UsageDiagnosticsReport,
  UsageMatrixResult,
  UsageMatrixSort,
  UsagePricingConfig,
  UsageStatsDimension,
  UsageStatsOverview,
  UsageStatsRollup,
  UsageTimeBucket,
  UsageTimePreset,
  UsageWeekMode,
} from "@cchistory/domain";
import type { LiveHistorySnapshot, MergedUsageDataset, UsageFilters } from "@cchistory/live-runtime";
import {
  BoundedCache,
  mergeUsagePricingConfigs,
  resolveEffectiveQuotaLimitUsd,
  resolveTimeWindowBounds,
  resolveUsageTimezone,
  sortUsageMatrix,
} from "@cchistory/live-runtime";

export interface LiteUsageFilterOptions {
  timePreset?: UsageTimePreset;
  timeBucket?: UsageTimeBucket;
  weekMode?: UsageWeekMode;
  timezone?: string;
  nowMs?: number;
  startDate?: string;
  endDate?: string;
  projectIds?: readonly string[];
  models?: readonly string[];
  sourceIds?: readonly string[];
  hostIds?: readonly string[];
  roles?: readonly SessionExecutionRole[];
  timeKeys?: readonly string[];
  useBuiltinRulesOverride?: boolean;
  ruleOverrides?: readonly PricingRule[];
  customAliases?: Readonly<Record<string, string>>;
  multiplierOverrides?: Readonly<Record<string, ModelCostMultipliers>>;
  quotaUsdOverride?: number;
}

export interface LiteUsageBreakdownOptions extends LiteUsageFilterOptions {
  matrixDimensions?: readonly UsageStatsDimension[];
  sortBy?: UsageMatrixSort;
  includeSessions?: boolean;
  includeDiagnostics?: boolean;
}

export interface LiteUsageCalendarOptions extends Omit<LiteUsageFilterOptions, "timeBucket" | "timeKeys"> {
  metric?: UsageCalendarMetric;
  colorBy?: UsageCalendarColorBy;
  fillMode?: UsageCalendarFillMode;
}

export interface LiteSessionTraceOptions {
  sessionId: string;
  includeSubagents?: boolean;
  onlyAnomalies?: boolean;
  timezone?: string;
  weekMode?: UsageWeekMode;
  useBuiltinRulesOverride?: boolean;
  ruleOverrides?: readonly PricingRule[];
  customAliases?: Readonly<Record<string, string>>;
  multiplierOverrides?: Readonly<Record<string, ModelCostMultipliers>>;
  quotaUsdOverride?: number;
}

export interface LiteUsageQueryEngineDeps {
  snapshot: LiveHistorySnapshot;
  mergedUsage?: MergedUsageDataset;
  pricingConfig?: UsagePricingConfig;
  quotaLimitUsd?: number;
  defaultTimezone: string;
  statsNowMs: number;
  directoryScope?: string;
}

interface CachedUsageMatrix {
  base: UsageMatrixResult;
  sorted: Partial<Record<UsageMatrixSort, UsageMatrixResult>>;
}

export class LiteUsageQueryEngine {
  private readonly usageBreakdownCache = new BoundedCache<string, UsageBreakdownSnapshot>(24, 24, () => 1);
  private readonly usageDiagnosticsCache = new BoundedCache<string, UsageDiagnosticsReport>(24, 24, () => 1);
  private readonly usageDimensionRollupCache = new BoundedCache<string, UsageStatsRollup>(64, 64, () => 1);
  private readonly usageMatrixCache = new BoundedCache<string, CachedUsageMatrix>(24, 24, () => 1);
  private readonly usageCalendarCache = new BoundedCache<string, UsageCalendarSnapshot>(16, 16, () => 1);
  private readonly sessionTraceCache = new BoundedCache<string, { report: SessionTraceReport | undefined }>(16, 16, () => 1);

  constructor(private readonly deps: LiteUsageQueryEngineDeps) {}

  getUsageOverview(): UsageStatsOverview {
    const filters = { now_ms: this.deps.statsNowMs };
    return this.deps.mergedUsage
      ? this.deps.mergedUsage.getUsageBreakdown({ filters }).overview
      : this.deps.snapshot.getUsageOverview(filters);
  }

  getUsageRollup(dimension: UsageStatsDimension): UsageStatsRollup {
    return (this.deps.mergedUsage ?? this.deps.snapshot).getUsageRollup(dimension, { now_ms: this.deps.statsNowMs });
  }

  private buildPricingConfig(
    timeZone: string,
    weekMode: UsageWeekMode,
    options: Pick<
      LiteUsageFilterOptions,
      "useBuiltinRulesOverride" | "ruleOverrides" | "customAliases" | "multiplierOverrides" | "quotaUsdOverride"
    >,
  ): { effectiveQuotaUsd?: number; effectivePricing: UsagePricingConfig } {
    const effectiveQuotaUsd = options.quotaUsdOverride ?? this.deps.quotaLimitUsd;
    const effectivePricing = mergeUsagePricingConfigs(this.deps.pricingConfig, {
      schema: "cchistory-lite-pricing/v2",
      timezone: timeZone,
      ...(options.useBuiltinRulesOverride !== undefined
        ? { use_builtin_rules: options.useBuiltinRulesOverride }
        : {}),
      ...(options.ruleOverrides?.length ? { rules: [...options.ruleOverrides] } : {}),
      aliases: options.customAliases ? { ...options.customAliases } : undefined,
      multipliers: options.multiplierOverrides ? { ...options.multiplierOverrides } : undefined,
      quota: {
        week_mode: weekMode,
        ...(effectiveQuotaUsd !== undefined ? { custom_usd: effectiveQuotaUsd } : {}),
      },
    });
    return { effectiveQuotaUsd, effectivePricing };
  }

  private buildQueryContext(options: LiteUsageFilterOptions) {
    const timeZone = resolveUsageTimezone(options.timezone ?? this.deps.defaultTimezone);
    const weekMode = options.weekMode ?? this.deps.pricingConfig?.quota?.week_mode ?? "rolling_7d";
    const timePreset = options.timePreset ?? "all";
    const timeBucket = options.timeBucket ?? "day";
    const nowMs = options.nowMs ?? this.deps.statsNowMs;
    const bounds =
      options.startDate || options.endDate
        ? { after_date: options.startDate, before_date: options.endDate, after_ts: undefined, before_ts: undefined }
        : resolveTimeWindowBounds(timePreset, {
            timezone: timeZone,
            week_mode: weekMode,
            week_start_day: this.deps.pricingConfig?.quota?.week_start_day,
            week_reset_hour: this.deps.pricingConfig?.quota?.week_reset_hour,
            now_ms: nowMs,
          });
    const { effectiveQuotaUsd, effectivePricing } = this.buildPricingConfig(timeZone, weekMode, options);
    const filters: UsageFilters = {
      project_ids: options.projectIds?.length ? [...options.projectIds] : undefined,
      models: options.models?.length ? [...options.models] : undefined,
      source_ids: options.sourceIds?.length ? [...options.sourceIds] : undefined,
      host_ids: options.hostIds?.length ? [...options.hostIds] : undefined,
      roles: options.roles?.length ? [...options.roles] : undefined,
      time_keys: options.timeKeys?.length ? [...options.timeKeys] : undefined,
      directory_scope: this.deps.mergedUsage ? undefined : this.deps.directoryScope,
      time_dimension: timeBucket,
      time_preset: timePreset,
      timezone: timeZone,
      week_mode: weekMode,
      now_ms: nowMs,
      after_ts: bounds.after_ts,
      before_ts: bounds.before_ts,
      after_date: bounds.after_date,
      before_date: bounds.before_date,
      pricing: effectivePricing,
      quota_limit_usd: resolveEffectiveQuotaLimitUsd(effectivePricing, timePreset, effectiveQuotaUsd),
    };
    return { timeZone, weekMode, timePreset, timeBucket, nowMs, bounds, filters };
  }

  private sharedFilterKeyParts(options: LiteUsageFilterOptions) {
    const nonEmpty = <T>(arr: readonly T[] | undefined) => (arr && arr.length > 0 ? arr : null);
    const nonEmptyRecord = <T>(rec: Readonly<Record<string, T>> | undefined) =>
      rec && Object.keys(rec).length > 0 ? rec : null;
    return [
      options.startDate ?? null,
      options.endDate ?? null,
      nonEmpty(options.projectIds),
      nonEmpty(options.models),
      nonEmpty(options.sourceIds),
      nonEmpty(options.hostIds),
      nonEmpty(options.roles),
      nonEmpty(options.timeKeys),
      options.useBuiltinRulesOverride ?? null,
      nonEmpty(options.ruleOverrides),
      nonEmptyRecord(options.customAliases),
      nonEmptyRecord(options.multiplierOverrides),
    ];
  }

  getUsageDiagnostics(options: Omit<LiteUsageFilterOptions, "quotaUsdOverride"> = {}): UsageDiagnosticsReport {
    const timeZone = resolveUsageTimezone(options.timezone ?? this.deps.defaultTimezone);
    const weekMode = options.weekMode ?? this.deps.pricingConfig?.quota?.week_mode ?? "rolling_7d";
    const timePreset = options.timePreset ?? "all";
    const timeBucket = options.timeBucket ?? "day";
    const nowMs = options.nowMs ?? this.deps.statsNowMs;
    const hasTimeKeys = Boolean(options.timeKeys?.length);
    const nowCachePart =
      timePreset === "all" && !(hasTimeKeys && timeBucket === "week" && weekMode === "rolling_7d") && !options.startDate && !options.endDate
        ? ""
        : String(nowMs);
    const cacheKey = JSON.stringify([
      timePreset,
      hasTimeKeys ? timeBucket : null,
      hasTimeKeys || timePreset === "week" ? weekMode : null,
      timeZone,
      nowCachePart,
      ...this.sharedFilterKeyParts(options),
    ]);
    const cached = this.usageDiagnosticsCache.get(cacheKey);
    if (cached) return cached;

    const { filters } = this.buildQueryContext(options);
    const report = this.deps.mergedUsage
      ? this.deps.mergedUsage.getUsageDiagnostics(filters)
      : this.deps.snapshot.getUsageDiagnostics(filters);
    this.usageDiagnosticsCache.set(cacheKey, report);
    return report;
  }

  getUsageDimensionRollup(dimension: UsageStatsDimension, options: LiteUsageFilterOptions = {}): UsageStatsRollup {
    const timeZone = resolveUsageTimezone(options.timezone ?? this.deps.defaultTimezone);
    const weekMode = options.weekMode ?? this.deps.pricingConfig?.quota?.week_mode ?? "rolling_7d";
    const timePreset = options.timePreset ?? "all";
    const timeBucket = options.timeBucket ?? "day";
    const nowMs = options.nowMs ?? this.deps.statsNowMs;
    const hasTimeKeys = Boolean(options.timeKeys?.length);
    const needsRollingNow =
      timePreset !== "all" ||
      (weekMode === "rolling_7d" && (dimension === "week" || (hasTimeKeys && timeBucket === "week")));
    const nowCachePart = !needsRollingNow && !options.startDate && !options.endDate ? "" : String(nowMs);
    const cacheKey = JSON.stringify([
      dimension,
      timePreset,
      hasTimeKeys ? timeBucket : null,
      weekMode,
      timeZone,
      nowCachePart,
      ...this.sharedFilterKeyParts(options),
      options.quotaUsdOverride ?? null,
    ]);
    const cached = this.usageDimensionRollupCache.get(cacheKey);
    if (cached) return cached;

    const { filters } = this.buildQueryContext(options);
    const cachedDiagnostics = dimension === "session" ? this.getUsageDiagnostics(options) : undefined;
    const rollup = this.deps.mergedUsage
      ? this.deps.mergedUsage.getUsageRollup(dimension, filters, { cached_diagnostics: cachedDiagnostics })
      : this.deps.snapshot.getUsageRollup(dimension, filters, { cached_diagnostics: cachedDiagnostics });
    this.usageDimensionRollupCache.set(cacheKey, rollup);
    return rollup;
  }

  getUsageMatrix(
    dimensions: readonly UsageStatsDimension[],
    options: LiteUsageFilterOptions = {},
    sortBy: UsageMatrixSort = "adjusted_cost",
  ): UsageMatrixResult {
    const timeZone = resolveUsageTimezone(options.timezone ?? this.deps.defaultTimezone);
    const weekMode = options.weekMode ?? this.deps.pricingConfig?.quota?.week_mode ?? "rolling_7d";
    const timePreset = options.timePreset ?? "all";
    const timeBucket = options.timeBucket ?? "day";
    const nowMs = options.nowMs ?? this.deps.statsNowMs;
    const hasTimeKeys = Boolean(options.timeKeys?.length);
    const needsRollingNow =
      timePreset !== "all" ||
      (weekMode === "rolling_7d" && (dimensions.includes("week") || (hasTimeKeys && timeBucket === "week")));
    const nowCachePart = !needsRollingNow && !options.startDate && !options.endDate ? "" : String(nowMs);
    const cacheKey = JSON.stringify([
      dimensions,
      timePreset,
      hasTimeKeys ? timeBucket : null,
      weekMode,
      timeZone,
      nowCachePart,
      ...this.sharedFilterKeyParts(options),
      options.quotaUsdOverride ?? null,
    ]);
    let cached = this.usageMatrixCache.get(cacheKey);
    if (!cached) {
      const { filters } = this.buildQueryContext(options);
      const base = (this.deps.mergedUsage ?? this.deps.snapshot).getUsageMatrix(dimensions, filters, "adjusted_cost");
      cached = { base, sorted: { adjusted_cost: base } };
      this.usageMatrixCache.set(cacheKey, cached);
    }
    // Each order shares row objects and is evicted with the aggregation it came from.
    return cached.sorted[sortBy] ??= sortUsageMatrix(cached.base, sortBy);
  }

  getUsageBreakdown(options: LiteUsageBreakdownOptions = {}): UsageBreakdownSnapshot {
    const timeZone = resolveUsageTimezone(options.timezone ?? this.deps.defaultTimezone);
    const weekMode = options.weekMode ?? this.deps.pricingConfig?.quota?.week_mode ?? "rolling_7d";
    const timePreset = options.timePreset ?? "all";
    const timeBucket = options.timeBucket ?? "day";
    const nowMs = options.nowMs ?? this.deps.statsNowMs;
    const matrixDimensions = options.matrixDimensions ?? ["project", "model", "source", timeBucket];
    const sortBy = options.sortBy ?? "adjusted_cost";
    const includeSessions = options.includeSessions ?? true;
    const includeDiagnostics = options.includeDiagnostics ?? true;
    const nowCachePart =
      timePreset === "all" && weekMode !== "rolling_7d" && timeBucket !== "week" && !options.startDate && !options.endDate
        ? ""
        : String(nowMs);
    const cacheKey = JSON.stringify([
      timePreset,
      timeBucket,
      weekMode,
      timeZone,
      nowCachePart,
      ...this.sharedFilterKeyParts(options),
      matrixDimensions,
      matrixDimensions.length > 0 ? sortBy : null,
      includeSessions,
      includeDiagnostics,
      options.quotaUsdOverride ?? null,
    ]);
    const cached = this.usageBreakdownCache.get(cacheKey);
    if (cached) return cached;

    const { filters } = this.buildQueryContext(options);
    const cachedDiagnostics = includeDiagnostics ? this.getUsageDiagnostics(options) : undefined;
    const payload = {
      filters,
      time_dimension: timeBucket,
      matrix_dimensions: matrixDimensions,
      sort_by: sortBy,
      cached_diagnostics: cachedDiagnostics,
      include_diagnostics: includeDiagnostics,
      include_sessions: includeSessions,
    };
    const result = this.deps.mergedUsage
      ? this.deps.mergedUsage.getUsageBreakdown(payload)
      : this.deps.snapshot.getUsageBreakdown(payload);
    this.usageBreakdownCache.set(cacheKey, result);
    return result;
  }

  getUsageCalendar(options: LiteUsageCalendarOptions = {}): UsageCalendarSnapshot {
    const timeZone = resolveUsageTimezone(options.timezone ?? this.deps.defaultTimezone);
    const weekMode = options.weekMode ?? this.deps.pricingConfig?.quota?.week_mode ?? "rolling_7d";
    const timePreset = options.timePreset ?? "all";
    const nowMs = options.nowMs ?? this.deps.statsNowMs;
    const metric = options.metric ?? "adjusted_cost";
    const colorBy = options.colorBy ?? "source";
    const fillMode = options.fillMode ?? "scaled";
    const nowCachePart = timePreset === "all" && !options.startDate && !options.endDate ? "" : String(nowMs);
    const calendarBase: LiteUsageFilterOptions = {
      ...options,
      timeBucket: undefined,
      timeKeys: undefined,
    };
    const cacheKey = JSON.stringify([
      timePreset,
      weekMode,
      timeZone,
      nowCachePart,
      ...this.sharedFilterKeyParts(calendarBase),
      metric,
      colorBy,
      fillMode,
      options.quotaUsdOverride ?? null,
    ]);
    const cached = this.usageCalendarCache.get(cacheKey);
    if (cached) return cached;

    const { bounds, filters } = this.buildQueryContext(calendarBase);
    const payload = {
      filters,
      metric,
      colorBy,
      fillMode,
      startDate: bounds.after_date,
      endDate: bounds.before_date,
      nowMs,
    };
    const calendar = this.deps.mergedUsage
      ? this.deps.mergedUsage.getUsageCalendar(payload)
      : this.deps.snapshot.getUsageCalendar(payload);
    this.usageCalendarCache.set(cacheKey, calendar);
    return calendar;
  }

  getSessionTrace(options: LiteSessionTraceOptions): SessionTraceReport | undefined {
    const timeZone = resolveUsageTimezone(options.timezone ?? this.deps.defaultTimezone);
    const weekMode = options.weekMode ?? this.deps.pricingConfig?.quota?.week_mode ?? "rolling_7d";
    const includeSubagents = options.includeSubagents ?? true;
    const onlyAnomalies = options.onlyAnomalies ?? false;
    const { effectiveQuotaUsd, effectivePricing } = this.buildPricingConfig(timeZone, weekMode, options);
    const cacheKey = JSON.stringify([
      options.sessionId,
      includeSubagents,
      onlyAnomalies,
      timeZone,
      weekMode,
      options.useBuiltinRulesOverride ?? null,
      options.ruleOverrides ?? null,
      options.customAliases ?? null,
      options.multiplierOverrides ?? null,
      effectiveQuotaUsd ?? null,
    ]);
    const cached = this.sessionTraceCache.get(cacheKey);
    if (cached) return cached.report;

    const report = this.deps.snapshot.getSessionTrace({
      sessionId: options.sessionId,
      includeSubagents,
      onlyAnomalies,
      limit: 1000,
      offset: 0,
      filters: { timezone: timeZone, week_mode: weekMode, pricing: effectivePricing, now_ms: this.deps.statsNowMs },
    });
    this.sessionTraceCache.set(cacheKey, { report });
    return report;
  }
}
