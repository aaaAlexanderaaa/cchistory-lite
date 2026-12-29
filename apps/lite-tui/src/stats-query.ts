/**
 * Role: Query/cross-filter resolution and sorting helpers for the Lite TUI statistics
 * dashboard (Project × Model × Source × Host × Role × Time + Calendar micro-treemap).
 * Excludes state reducers (stats-state.ts) and ANSI rendering (stats-render.ts).
 */

import type {
  UsageCalendarSnapshot,
  UsageMatrixRow,
  UsageMatrixSort,
  UsageStatsDimension,
  UsageStatsRollupRow,
  UsageTimeBucket,
} from "@cchistory/domain";
import { densifyShortHourlyRollupRows } from "@cchistory/live-runtime";
import type { LiteBrowserModel } from "./model.js";
import type { LiteStatsMatrixGroup, LiteStatsResolvedViewData, LiteStatsState } from "./stats-state.js";

export function resolveMatrixDimensions(
  group: LiteStatsMatrixGroup,
  timeBucket: UsageTimeBucket,
): UsageStatsDimension[] {
  switch (group) {
    case "project_model":
      return ["project", "model"];
    case "model_time":
      return ["model", timeBucket];
    case "project_time":
      return ["project", timeBucket];
    case "all_4":
      return ["project", "model", "source", timeBucket];
  }
}

export function sortStatsRollupRows(
  rows: readonly UsageStatsRollupRow[],
  sortBy: UsageMatrixSort,
  isTime: boolean,
  timeBucket?: UsageTimeBucket,
): UsageStatsRollupRow[] {
  const copy = [...rows];
  if (isTime && (sortBy === "adjusted_cost" || sortBy === "label")) {
    // 00:00..23:00 hour-of-day reads top-to-bottom in clock order; calendar buckets read newest-first.
    if (timeBucket === "hour_of_day") {
      return copy.sort((a, b) => a.key.localeCompare(b.key));
    }
    return copy.sort((a, b) => b.key.localeCompare(a.key));
  }
  return copy.sort((a, b) => {
    switch (sortBy) {
      case "adjusted_cost": {
        const diff = (b.cost?.adjusted_cost_usd ?? 0) - (a.cost?.adjusted_cost_usd ?? 0);
        if (Math.abs(diff) > 1e-9) return diff;
        return b.total_tokens - a.total_tokens || a.label.localeCompare(b.label);
      }
      case "list_cost": {
        const diff = (b.cost?.list_cost_usd ?? 0) - (a.cost?.list_cost_usd ?? 0);
        if (Math.abs(diff) > 1e-9) return diff;
        return b.total_tokens - a.total_tokens || a.label.localeCompare(b.label);
      }
      case "tokens":
        return b.total_tokens - a.total_tokens || b.turn_count - a.turn_count || a.label.localeCompare(b.label);
      case "turns":
        return b.turn_count - a.turn_count || b.total_tokens - a.total_tokens || a.label.localeCompare(b.label);
      case "label":
        return isTime ? b.key.localeCompare(a.key) : a.label.localeCompare(b.label);
    }
  });
}

export function resolveStatsViewData(
  model: LiteBrowserModel,
  stats: LiteStatsState,
): LiteStatsResolvedViewData {
  const sharedPricingParams = {
    timePreset: stats.timePreset,
    weekMode: stats.weekMode,
    useBuiltinRulesOverride: stats.useBuiltinRulesOverride,
    ruleOverrides: stats.ruleOverrides,
    customAliases: stats.customAliases,
    multiplierOverrides: stats.multiplierOverrides,
    quotaUsdOverride: stats.quotaUsdOverride,
  };

  let calendar: UsageCalendarSnapshot | undefined;
  let effectiveStartDate = stats.customStartDate;
  let effectiveEndDate = stats.customEndDate;
  if (stats.view === "calendar") {
    calendar = model.getUsageCalendar({
      ...sharedPricingParams,
      startDate: stats.customStartDate,
      endDate: stats.customEndDate,
      projectIds: stats.filters.projectIds,
      models: stats.filters.models,
      sourceIds: stats.filters.sourceIds,
      hostIds: stats.filters.hostIds,
      roles: stats.filters.roles,
      metric: stats.calendarMetric,
      colorBy: stats.calendarColorBy,
      fillMode: stats.calendarFillMode,
    });
    if (calendar.clamped_to_max_year) {
      effectiveStartDate = calendar.start_date;
      effectiveEndDate = calendar.end_date;
    }
  }

  const baseParams = {
    ...sharedPricingParams,
    timeBucket: stats.timeBucket,
    startDate: effectiveStartDate,
    endDate: effectiveEndDate,
    hostIds: stats.filters.hostIds,
    roles: stats.filters.roles,
  };
  const activeFilterParams = {
    ...baseParams,
    projectIds: stats.filters.projectIds,
    models: stats.filters.models,
    sourceIds: stats.filters.sourceIds,
    timeKeys: stats.filters.timeKeys,
  };

  // Shared core breakdown: omits matrix & session enrichment so all views share one cache entry
  // and sorting (`o`) never invalidates the underlying aggregation.
  const breakdown = model.getUsageBreakdown({
    ...activeFilterParams,
    matrixDimensions: [],
    includeSessions: false,
  });

  // Only the 2x2 overview computes peer-axis rollups, and each peer axis runs a lightweight
  // single-dimension rollup instead of a full breakdown with diagnostics.
  const isQuad = stats.view === "quad";
  const projectRows =
    isQuad && stats.filters.projectIds.length > 0
      ? model.getUsageDimensionRollup("project", {
          ...baseParams,
          models: stats.filters.models,
          sourceIds: stats.filters.sourceIds,
          timeKeys: stats.filters.timeKeys,
        }).rows
      : breakdown.by_project.rows;

  const modelRows =
    isQuad && stats.filters.models.length > 0
      ? model.getUsageDimensionRollup("model", {
          ...baseParams,
          projectIds: stats.filters.projectIds,
          sourceIds: stats.filters.sourceIds,
          timeKeys: stats.filters.timeKeys,
        }).rows
      : breakdown.by_model.rows;

  const sourceRows =
    isQuad && stats.filters.sourceIds.length > 0
      ? model.getUsageDimensionRollup("source", {
          ...baseParams,
          projectIds: stats.filters.projectIds,
          models: stats.filters.models,
          timeKeys: stats.filters.timeKeys,
        }).rows
      : breakdown.by_source.rows;

  const timeRows =
    isQuad && stats.filters.timeKeys.length > 0
      ? model.getUsageDimensionRollup(stats.timeBucket, {
          ...baseParams,
          projectIds: stats.filters.projectIds,
          models: stats.filters.models,
          sourceIds: stats.filters.sourceIds,
        }).rows
      : breakdown.by_time.rows;

  const displayTimeRows =
    isQuad && stats.timeBucket === "hour"
      ? densifyShortHourlyRollupRows(timeRows, { timezone: breakdown.timezone, maxSpanHours: 48 })
      : timeRows;

  // Matrix and enriched session lists are computed lazily only for their views.
  let matrixRows: UsageMatrixRow[] = [];
  let matrixDimensions: UsageStatsDimension[] = [];
  if (stats.view === "matrix") {
    const requestedDims = resolveMatrixDimensions(stats.matrixGroup, stats.timeBucket);
    const matrix = model.getUsageMatrix(requestedDims, activeFilterParams, stats.sortBy);
    matrixDimensions = matrix.dimensions;
    matrixRows = matrix.rows;
  }

  const sessionRows =
    stats.view === "sessions"
      ? sortStatsRollupRows(
          model.getUsageDimensionRollup("session", activeFilterParams).rows,
          stats.sortBy,
          false,
        )
      : [];

  const diagnostics = breakdown.diagnostics;
  const traceReport =
    stats.view === "trace" && stats.traceSessionId
      ? model.getSessionTrace({
          sessionId: stats.traceSessionId,
          includeSubagents: stats.traceIncludeSubagents,
          onlyAnomalies: stats.traceOnlyAnomalies,
          weekMode: stats.weekMode,
          useBuiltinRulesOverride: stats.useBuiltinRulesOverride,
          ruleOverrides: stats.ruleOverrides,
          customAliases: stats.customAliases,
          multiplierOverrides: stats.multiplierOverrides,
          quotaUsdOverride: stats.quotaUsdOverride,
        })
      : undefined;

  return {
    breakdown,
    calendar,
    quadrantRows: isQuad
      ? {
          project: sortStatsRollupRows(projectRows, stats.sortBy, false),
          model: sortStatsRollupRows(modelRows, stats.sortBy, false),
          source: sortStatsRollupRows(sourceRows, stats.sortBy, false),
          day: sortStatsRollupRows(displayTimeRows, stats.sortBy, true, stats.timeBucket),
        }
      : {
          project: projectRows,
          model: modelRows,
          source: sourceRows,
          day: displayTimeRows,
        },
    matrixDimensions,
    matrixRows,
    sessionRows,
    anomalies: diagnostics?.anomalies ?? [],
    families: diagnostics?.families ?? [],
    toolPatterns: diagnostics?.tool_patterns ?? [],
    traceReport,
    appliedRules: breakdown.applied_rules ?? [],
    modelResolutions: breakdown.model_resolutions,
  };
}
