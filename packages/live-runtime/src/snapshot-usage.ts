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

export interface SnapshotUsageContext {
  data: LiveSnapshotData;
  families: readonly SessionFamilyProjection[];
  sessionsById: ReadonlyMap<string, SessionProjection>;
  usageBaseRowsCache: BoundedCache<string, readonly UsageAggregationRow[]>;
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
    listResolvedTurns: () => ctx.data.turns,
    listResolvedSessions: () => ctx.data.sessions,
    listSources: () => ctx.data.sources,
    listProjects: () => ctx.data.projects,
  });
}

export function getSnapshotUsageRollup(
  ctx: SnapshotUsageContext,
  dimension: UsageStatsDimension,
  filters: UsageFilters = {},
): UsageStatsRollup {
  return computeUsageRollup({
    dimension,
    filters,
    ...buildUsageSourceData(ctx),
  });
}

export function getCachedUsageBaseRows(
  ctx: SnapshotUsageContext,
  filters: UsageFilters = {},
): readonly UsageAggregationRow[] {
  const timeZone = resolveUsageTimezone(filters.timezone ?? filters.pricing?.timezone);
  const weekMode = filters.week_mode ?? filters.pricing?.quota?.week_mode ?? "rolling_7d";
  const weekStartDay = filters.week_start_day ?? filters.pricing?.quota?.week_start_day;
  const weekResetHour = filters.week_reset_hour ?? filters.pricing?.quota?.week_reset_hour;
  const nowMs = filters.now_ms ?? Date.now();
  const rollingBucket = weekMode === "rolling_7d" ? String(filters.now_ms ?? Math.floor(nowMs / 60_000)) : "";
  const cacheKey = `${timeZone}|${weekMode}|${weekStartDay ?? ""}|${weekResetHour ?? ""}|${rollingBucket}`;
  const cached = ctx.usageBaseRowsCache.get(cacheKey);
  if (cached) return cached;
  const extracted = extractUnfilteredUsageRows(
    {
      listResolvedTurns: () => ctx.data.turns,
      listResolvedSessions: () => ctx.data.sessions,
      listSources: () => ctx.data.sources,
      listProjects: () => ctx.data.projects,
    },
    {
      timezone: timeZone,
      week_mode: weekMode,
      week_start_day: weekStartDay,
      week_reset_hour: weekResetHour,
      now_ms: nowMs,
      pricing: filters.pricing,
    },
  );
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
    listResolvedTurns: () => ctx.data.turns,
    listResolvedSessions: () => ctx.data.sessions,
    listSources: () => ctx.data.sources,
    listProjects: () => ctx.data.projects,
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
  } = {},
): UsageBreakdownSnapshot {
  const filters = options.filters ?? {};
  return computeUsageBreakdown({
    filters,
    time_dimension: options.time_dimension,
    matrix_dimensions: options.matrix_dimensions,
    sort_by: options.sort_by,
    cached_base_rows: getCachedUsageBaseRows(ctx, filters),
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
