/**
 * Role: Usage aggregation, calendar, breakdown, diagnostics, and trace helpers
 * backing `LiveHistorySnapshot` methods with bounded base-row caching.
 * Out of scope: Snapshot storage, session/project lookup, and disk scanning.
 */
import type {
  SessionFamilyProjection,
  SessionProjection,
  SessionTraceReport,
  UsageBreakdownSnapshot,
  UsageCalendarColorBy,
  UsageCalendarFillMode,
  UsageCalendarMetric,
  UsageCalendarSnapshot,
  UsageDiagnosticsReport,
  UsageMatrixResult,
  UsageMatrixSort,
  UsageStatsDimension,
  UsageStatsOverview,
  UsageStatsRollup,
  UsageTimeBucket,
} from "@cchistory/domain";
import {
  buildSessionTraceReport,
  buildUsageCalendar,
  computeUsageBreakdown,
  computeUsageDiagnosticsReport,
  computeUsageMatrix,
  computeUsageOverview,
  computeUsageRollup,
  extractUnfilteredUsageRows,
  filterUsageRows,
  resolveUsageTimezone,
  type SessionTraceOptions,
  type UsageAggregationRow,
  type UsageFilters,
} from "@cchistory/canonical";
import type { BoundedCache } from "./bounded-cache.js";
import type { LiveSnapshotData } from "./types.js";

export interface LastUsageBaseRowsSlot {
  current?: { key: string; rows: readonly UsageAggregationRow[] };
}

export interface SnapshotUsageContext {
  data: LiveSnapshotData;
  families: readonly SessionFamilyProjection[];
  sessionsById: ReadonlyMap<string, SessionProjection>;
  usageBaseRowsCache: BoundedCache<string, readonly UsageAggregationRow[]>;
  lastUsageBaseRows: LastUsageBaseRowsSlot;
}

function buildUsageSourceData(ctx: SnapshotUsageContext) {
  return {
    listResolvedTurns: () => ctx.data.turns,
    listResolvedSessions: () => ctx.data.sessions,
    listSources: () => ctx.data.sources,
    listProjects: () => ctx.data.projects,
    listSessionContributions: () => ctx.data.session_contributions,
    listSessionFamilies: () => [...ctx.families],
    listRelatedWork: () => ctx.data.related_work,
  };
}

export function getSnapshotUsageOverview(ctx: SnapshotUsageContext, filters: UsageFilters = {}): UsageStatsOverview {
  return computeUsageOverview({
    filters,
    cached_base_rows: getCachedUsageBaseRows(ctx, filters),
    ...buildUsageSourceData(ctx),
  });
}

export function getSnapshotUsageRollup(
  ctx: SnapshotUsageContext,
  dimension: UsageStatsDimension,
  filters: UsageFilters = {},
  options: { cached_diagnostics?: UsageDiagnosticsReport } = {},
): UsageStatsRollup {
  return computeUsageRollup({
    dimension,
    filters,
    cached_base_rows: getCachedUsageBaseRows(ctx, filters),
    cached_diagnostics: options.cached_diagnostics,
    ...buildUsageSourceData(ctx),
  });
}

/** Local rows and imported digests must use the same instant for both bucketing and cache lookup. */
export function resolveUsageBaseRowQuery(filters: UsageFilters) {
  const timeZone = resolveUsageTimezone(filters.timezone ?? filters.pricing?.timezone);
  const weekMode = filters.week_mode ?? filters.pricing?.quota?.week_mode ?? "rolling_7d";
  const weekStartDay = filters.week_start_day ?? filters.pricing?.quota?.week_start_day;
  const weekResetHour = filters.week_reset_hour ?? filters.pricing?.quota?.week_reset_hour;
  const nowMs = filters.now_ms ?? Date.now();
  const rollingNow = weekMode === "rolling_7d" ? nowMs : "";
  return {
    cacheKey: `${timeZone}|${weekMode}|${weekStartDay ?? ""}|${weekResetHour ?? ""}|${rollingNow}`,
    timeOptions: {
      timezone: timeZone,
      week_mode: weekMode,
      week_start_day: weekStartDay,
      week_reset_hour: weekResetHour,
      now_ms: nowMs,
      pricing: filters.pricing,
    },
  };
}

export function getCachedUsageBaseRows(
  ctx: SnapshotUsageContext,
  filters: UsageFilters = {},
): readonly UsageAggregationRow[] {
  const { cacheKey, timeOptions } = resolveUsageBaseRowQuery(filters);
  if (ctx.lastUsageBaseRows.current?.key === cacheKey) {
    return ctx.lastUsageBaseRows.current.rows;
  }
  const cached = ctx.usageBaseRowsCache.get(cacheKey);
  if (cached) {
    ctx.lastUsageBaseRows.current = { key: cacheKey, rows: cached };
    return cached;
  }
  const extracted = extractUnfilteredUsageRows(buildUsageSourceData(ctx), timeOptions);
  // Always keep the active base-row array in a single bounded slot so large snapshots
  // (>50,000 calls) never fall through to 0% cache hit rate on every stats interaction.
  ctx.lastUsageBaseRows.current = { key: cacheKey, rows: extracted };
  ctx.usageBaseRowsCache.set(cacheKey, extracted);
  return extracted;
}

export function getSnapshotUsageMatrix(
  ctx: SnapshotUsageContext,
  dimensions: readonly UsageStatsDimension[],
  filters: UsageFilters = {},
  sortBy: UsageMatrixSort = "adjusted_cost",
): UsageMatrixResult {
  return computeUsageMatrix({
    dimensions,
    filters,
    sortBy,
    cached_base_rows: getCachedUsageBaseRows(ctx, filters),
    ...buildUsageSourceData(ctx),
  });
}

export function getSnapshotUsageCalendar(
  ctx: SnapshotUsageContext,
  options: {
    filters?: UsageFilters;
    metric?: UsageCalendarMetric;
    colorBy?: UsageCalendarColorBy;
    fillMode?: UsageCalendarFillMode;
    startDate?: string;
    endDate?: string;
    nowMs?: number;
  } = {},
): UsageCalendarSnapshot {
  const filters = options.filters ?? {};
  const baseRows = getCachedUsageBaseRows(ctx, filters);
  const dimensionOnlyFilters: UsageFilters = {
    ...filters,
    after_date: undefined,
    before_date: undefined,
    after_ts: undefined,
    before_ts: undefined,
  };
  const filtered = filterUsageRows(baseRows, dimensionOnlyFilters, ctx.sessionsById);
  return buildUsageCalendar({
    rows: filtered,
    filters,
    metric: options.metric,
    colorBy: options.colorBy,
    fillMode: options.fillMode,
    startDate: options.startDate,
    endDate: options.endDate,
    nowMs: options.nowMs,
  });
}

export function getSnapshotUsageBreakdown(
  ctx: SnapshotUsageContext,
  options: {
    filters?: UsageFilters;
    time_dimension?: UsageTimeBucket;
    matrix_dimensions?: readonly UsageStatsDimension[];
    sort_by?: UsageMatrixSort;
    cached_diagnostics?: UsageDiagnosticsReport;
    include_diagnostics?: boolean;
    include_sessions?: boolean;
  } = {},
): UsageBreakdownSnapshot {
  const filters = options.filters ?? {};
  return computeUsageBreakdown({
    filters,
    time_dimension: options.time_dimension,
    matrix_dimensions: options.matrix_dimensions,
    sort_by: options.sort_by,
    cached_base_rows: getCachedUsageBaseRows(ctx, filters),
    cached_diagnostics: options.cached_diagnostics,
    include_diagnostics: options.include_diagnostics,
    include_sessions: options.include_sessions,
    ...buildUsageSourceData(ctx),
  });
}

export function getSnapshotUsageDiagnostics(
  ctx: SnapshotUsageContext,
  filters: UsageFilters = {},
): UsageDiagnosticsReport {
  const baseRows = getCachedUsageBaseRows(ctx, filters);
  const filteredRows = filterUsageRows(baseRows, filters, ctx.sessionsById);
  return computeUsageDiagnosticsReport({
    rows: filteredRows,
    filters,
    sourceData: buildUsageSourceData(ctx),
  }).report;
}

export function getSnapshotSessionTrace(
  ctx: SnapshotUsageContext,
  resolvedSessionId: string,
  resolvedTurnId: string | undefined,
  options: Omit<SessionTraceOptions, "sessionId">,
): SessionTraceReport | undefined {
  return buildSessionTraceReport(buildUsageSourceData(ctx), {
    sessionId: resolvedSessionId,
    turnId: resolvedTurnId,
    includeSubagents: options.includeSubagents,
    includeTurns: options.includeTurns,
    onlyAnomalies: options.onlyAnomalies,
    limit: options.limit,
    offset: options.offset,
    filters: options.filters,
  });
}
