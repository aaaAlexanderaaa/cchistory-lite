/**
 * Role: Usage overview, single-dimension rollup, multi-dimension matrix, and full
 * four-axis breakdown builders with single-pass pre-evaluated dual-layer cost calculation.
 * Excludes raw row extraction/filtering (owned by usage.ts) and pricing lookup (usage-pricing.ts).
 */

import { observedCalls, supportsDimension } from "./usage-precision.js";
import type {
  ModelPricingResolution,
  UsageBreakdownSnapshot,
  UsageCostBreakdown,
  UsageDiagnosticsReport,
  UsageDigestMergeSummary,
  UsageMatrixResult,
  UsageMatrixRow,
  UsageMatrixSort,
  UsageStatsDimension,
  UsageStatsOverview,
  UsageStatsRollup,
  UsageStatsRollupRow,
  UsageTimeBucket,
} from "@cchistory/domain";
import { nowIso } from "@cchistory/domain";
import {
  compareUsageRollupRows,
  extractUnfilteredUsageRows,
  filterUsageRowsWithExcludedCount,
  usageDimensionKey,
  usageDimensionLabel,
  type UsageAggregationRow,
  type UsageFilters,
  type UsageSourceData,
} from "./usage.js";
import {
  addEvaluatedRowCostToBreakdown,
  buildAppliedPricingRuleSummaries,
  buildModelPricingResolutions,
  createEmptyCostBreakdown,
  createPricingResolverSession,
  evaluateRowCost,
  finalizeBreakdownQuota,
  type EvaluatedRowCost,
  type PricingResolverSession,
  type UsageTokenQuantities,
} from "./usage-pricing.js";
import { resolveEffectiveQuotaLimitUsd } from "./usage-pricing-config.js";
import { resolveDefaultTimeBucket, resolveUsageTimezone } from "./usage-time.js";
import {
  computeHourlyProfile,
  computeQuotaPace,
  computeUsageEfficiency,
  densifyHourOfDayRollupRows,
  enrichSessionRollup,
} from "./usage-diagnostics.js";
import { buildDelegationIndex, computeUsageDiagnosticsReport } from "./usage-anomalies.js";

function precomputeRowCosts(
  rows: readonly UsageAggregationRow[],
  pricingSession: PricingResolverSession,
): EvaluatedRowCost[] {
  const costs: EvaluatedRowCost[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    costs[i] = evaluateRowCost(pricingSession.resolve(row.model, row), row);
  }
  return costs;
}

export function countUsageTurns(
  rows: readonly UsageAggregationRow[],
  predicate: (row: UsageAggregationRow) => boolean = () => true,
): number {
  const ids = new Set<string>();
  for (const row of rows) if (row.turn_id !== null && predicate(row)) ids.add(row.turn_id);
  return ids.size;
}

export function countExcludedZeroTokenTurns(params: UsageSourceData & { filters: UsageFilters }): number {
  const sessionsById = new Map(params.listResolvedSessions().map((session) => [session.id, session]));
  const baseRows = extractUnfilteredUsageRows(params, params.filters);
  return filterUsageRowsWithExcludedCount(baseRows, { ...params.filters, include_known_zero_token: false }, sessionsById)
    .excludedCount;
}

export function computeUsageOverview(
  params: UsageSourceData & { filters: UsageFilters; cached_base_rows?: readonly UsageAggregationRow[] },
): UsageStatsOverview {
  const sessionsById = new Map(params.listResolvedSessions().map((session) => [session.id, session]));
  const baseRows = params.cached_base_rows ?? extractUnfilteredUsageRows(params, params.filters);
  const { rows, excludedCount } = filterUsageRowsWithExcludedCount(baseRows, params.filters, sessionsById);
  return buildOverviewFromRows(rows, excludedCount, params.filters);
}

export function computeUsageRollup(
  params: UsageSourceData & {
    dimension: UsageStatsDimension;
    filters: UsageFilters;
    cached_base_rows?: readonly UsageAggregationRow[];
    cached_diagnostics?: UsageDiagnosticsReport;
  },
): UsageStatsRollup {
  const sessionsById = new Map(params.listResolvedSessions().map((session) => [session.id, session]));
  const baseRows = params.cached_base_rows ?? extractUnfilteredUsageRows(params, params.filters);
  const { rows, excludedCount } = filterUsageRowsWithExcludedCount(baseRows, params.filters, sessionsById);
  const pricingSession = createPricingResolverSession(params.filters.pricing);
  // Only retain per-row costs when session diagnostics will consume them a second time.
  const precomputedCosts = params.dimension === "session" && !params.cached_diagnostics
    ? precomputeRowCosts(rows, pricingSession)
    : undefined;
  const rollup = buildRollupFromRows(params.dimension, rows, excludedCount, params.filters, precomputedCosts, pricingSession);
  if (params.dimension === "session") {
    const bySession = groupRowsByKey(rows, "session");
    const delegation = buildDelegationIndex(
      params.listResolvedSessions(),
      params.listSessionFamilies?.() ?? [],
      params.listRelatedWork?.() ?? [],
    );
    const report =
      params.cached_diagnostics ??
      computeUsageDiagnosticsReport({
        rows,
        filters: params.filters,
        sourceData: params,
        pricingSession,
        precomputedCosts,
        delegation,
      }).report;
    return enrichSessionRollup(rollup, bySession, params, report, delegation);
  }
  return rollup;
}

interface TurnPresenceState {
  turnIds: Set<string>;
  turnsWithUsage: Set<string>;
  turnsWithModel: Set<string>;
  lastTurnId: string | null;
  lastTurnUsageAdded: boolean;
  lastTurnModelAdded: boolean;
}

function recordTurnPresence(state: TurnPresenceState, row: UsageAggregationRow): void {
  if (row.turn_id === null) return;
  if (row.turn_id !== state.lastTurnId) {
    state.lastTurnId = row.turn_id;
    state.turnIds.add(row.turn_id);
    state.lastTurnUsageAdded = row.has_token_usage;
    if (row.has_token_usage) state.turnsWithUsage.add(row.turn_id);
    const hasModel = row.model !== "unknown";
    state.lastTurnModelAdded = hasModel;
    if (hasModel) state.turnsWithModel.add(row.turn_id);
    return;
  }
  if (row.has_token_usage && !state.lastTurnUsageAdded) {
    state.turnsWithUsage.add(row.turn_id);
    state.lastTurnUsageAdded = true;
  }
  if (row.model !== "unknown" && !state.lastTurnModelAdded) {
    state.turnsWithModel.add(row.turn_id);
    state.lastTurnModelAdded = true;
  }
}

export function buildOverviewFromRows(
  rows: readonly UsageAggregationRow[],
  excludedCount: number,
  filters: UsageFilters,
  precomputedCosts?: readonly EvaluatedRowCost[],
  pricingSession?: PricingResolverSession,
): UsageStatsOverview {
  const quotaLimitUsd = resolveEffectiveQuotaLimitUsd(
    filters.pricing,
    filters.time_preset ?? "all",
    filters.quota_limit_usd,
  );
  const session = precomputedCosts ? undefined : (pricingSession ?? createPricingResolverSession(filters.pricing));
  const cost = createEmptyCostBreakdown(quotaLimitUsd);
  const turns: TurnPresenceState = {
    turnIds: new Set<string>(),
    turnsWithUsage: new Set<string>(),
    turnsWithModel: new Set<string>(),
    lastTurnId: null,
    lastTurnUsageAdded: false,
    lastTurnModelAdded: false,
  };

  let totalInput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalBillableOutput = 0;
  let totalTokens = 0;
  let observedCallCount = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    recordTurnPresence(turns, row);
    totalInput += row.input_tokens;
    totalCacheRead += row.cache_read_input_tokens;
    totalCacheWrite += row.cache_creation_input_tokens;
    totalCached += row.cached_input_tokens;
    totalOutput += row.output_tokens;
    totalReasoning += row.reasoning_output_tokens;
    totalBillableOutput += row.billable_output_tokens;
    totalTokens += row.total_tokens;
    observedCallCount += observedCalls(row);

    const rowCost = precomputedCosts?.[i] ?? evaluateRowCost(session!.resolve(row.model, row), row);
    addEvaluatedRowCostToBreakdown(cost, rowCost);
  }
  finalizeBreakdownQuota(cost, quotaLimitUsd);

  const turnCount = turns.turnIds.size;
  const turnsWithTokenUsage = turns.turnsWithUsage.size;
  return {
    generated_at: nowIso(),
    total_turns: turnCount,
    turns_with_token_usage: turnsWithTokenUsage,
    turn_coverage_ratio: turnCount === 0 ? 0 : turnsWithTokenUsage / turnCount,
    turns_with_primary_model: turns.turnsWithModel.size,
    total_input_tokens: totalInput,
    total_cache_read_input_tokens: totalCacheRead,
    total_cache_creation_input_tokens: totalCacheWrite,
    total_cached_input_tokens: totalCached,
    total_output_tokens: totalOutput,
    total_reasoning_output_tokens: totalReasoning,
    total_billable_output_tokens: totalBillableOutput,
    total_tokens: totalTokens,
    usage_event_count: rows.length,
    observed_call_count: observedCallCount,
    excluded_zero_token_turns: excludedCount > 0 ? excludedCount : undefined,
    cost,
    efficiency: computeUsageEfficiency(
      {
        input_tokens: totalInput,
        cache_read_input_tokens: totalCacheRead,
        cache_creation_input_tokens: totalCacheWrite,
        reasoning_output_tokens: totalReasoning,
        billable_output_tokens: totalBillableOutput,
      },
      cost,
    ),
  };
}

interface RollupBucketAccumulator extends TurnPresenceState {
  row: UsageStatsRollupRow;
  cost: UsageCostBreakdown;
}

export function buildRollupFromRows(
  dimension: UsageStatsDimension,
  rows: readonly UsageAggregationRow[],
  excludedCount: number,
  filters: UsageFilters,
  precomputedCosts?: readonly EvaluatedRowCost[],
  pricingSession?: PricingResolverSession,
): UsageStatsRollup {
  const quotaLimitUsd = resolveEffectiveQuotaLimitUsd(
    filters.pricing,
    filters.time_preset ?? "all",
    filters.quota_limit_usd,
  );
  const session = precomputedCosts ? undefined : (pricingSession ?? createPricingResolverSession(filters.pricing));
  const groups = new Map<string, RollupBucketAccumulator>();

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (!supportsDimension(row, dimension)) continue;
    const key = usageDimensionKey(row, dimension);
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = {
        row: {
          key,
          label: usageDimensionLabel(row, dimension),
          dimension,
          turn_count: 0,
          turns_with_token_usage: 0,
          turn_coverage_ratio: 0,
          turns_with_primary_model: 0,
          total_input_tokens: 0,
          total_cache_read_input_tokens: 0,
          total_cache_creation_input_tokens: 0,
          total_cached_input_tokens: 0,
          total_output_tokens: 0,
          total_reasoning_output_tokens: 0,
          total_billable_output_tokens: 0,
          total_tokens: 0,
          usage_event_count: 0,
          observed_call_count: 0,
        },
        cost: createEmptyCostBreakdown(quotaLimitUsd),
        turnIds: new Set<string>(),
        turnsWithUsage: new Set<string>(),
        turnsWithModel: new Set<string>(),
        lastTurnId: null,
        lastTurnUsageAdded: false,
        lastTurnModelAdded: false,
      };
      groups.set(key, bucket);
    }

    const current = bucket.row;
    current.total_input_tokens += row.input_tokens;
    current.total_cache_read_input_tokens = (current.total_cache_read_input_tokens ?? 0) + row.cache_read_input_tokens;
    current.total_cache_creation_input_tokens =
      (current.total_cache_creation_input_tokens ?? 0) + row.cache_creation_input_tokens;
    current.total_cached_input_tokens += row.cached_input_tokens;
    current.total_output_tokens += row.output_tokens;
    current.total_reasoning_output_tokens += row.reasoning_output_tokens;
    current.total_billable_output_tokens = (current.total_billable_output_tokens ?? 0) + row.billable_output_tokens;
    current.total_tokens += row.total_tokens;
    current.usage_event_count = (current.usage_event_count ?? 0) + 1;
    current.observed_call_count = (current.observed_call_count ?? 0) + observedCalls(row);

    recordTurnPresence(bucket, row);

    const rowCost = precomputedCosts?.[i] ?? evaluateRowCost(session!.resolve(row.model, row), row);
    addEvaluatedRowCostToBreakdown(bucket.cost, rowCost);
  }

  const rollupRows: UsageStatsRollupRow[] = [];
  for (const bucket of groups.values()) {
    const turnCount = bucket.turnIds.size;
    const withUsage = bucket.turnsWithUsage.size;
    const cost = bucket.cost;
    finalizeBreakdownQuota(cost, quotaLimitUsd);
    const current = bucket.row;
    current.turn_count = turnCount;
    current.turns_with_token_usage = withUsage;
    current.turns_with_primary_model = bucket.turnsWithModel.size;
    current.turn_coverage_ratio = turnCount === 0 ? 0 : withUsage / turnCount;
    current.cost = cost;
    current.efficiency = computeUsageEfficiency(
      {
        input_tokens: current.total_input_tokens,
        cache_read_input_tokens: current.total_cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: current.total_cache_creation_input_tokens ?? 0,
        reasoning_output_tokens: current.total_reasoning_output_tokens,
        billable_output_tokens: current.total_billable_output_tokens ?? current.total_output_tokens,
      },
      cost,
    );
    rollupRows.push(current);
  }
  rollupRows.sort((left, right) => compareUsageRollupRows(dimension, left, right));

  const finalRows = dimension === "hour_of_day" ? densifyHourOfDayRollupRows(rollupRows) : rollupRows;

  return {
    generated_at: nowIso(),
    dimension,
    rows: finalRows,
    excluded_zero_token_turns: excludedCount > 0 ? excludedCount : undefined,
  };
}

export function aggregateTokensByModel(rows: readonly UsageAggregationRow[]): Map<string, UsageTokenQuantities> {
  const byModel = new Map<string, UsageTokenQuantities>();
  for (const row of rows) {
    let bucket = byModel.get(row.model);
    if (!bucket) {
      bucket = {
        input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        non_reasoning_output_tokens: 0,
        reasoning_for_billing_tokens: 0,
        total_tokens: 0,
      };
      byModel.set(row.model, bucket);
    }
    bucket.input_tokens += row.input_tokens;
    bucket.cache_read_input_tokens += row.cache_read_input_tokens;
    bucket.cache_creation_input_tokens += row.cache_creation_input_tokens;
    bucket.non_reasoning_output_tokens += row.non_reasoning_output_tokens;
    bucket.reasoning_for_billing_tokens += row.reasoning_for_billing_tokens;
    bucket.total_tokens += row.total_tokens;
  }
  return byModel;
}

export function computeCostForRows(
  rows: readonly UsageAggregationRow[],
  filters: UsageFilters,
  pricingSession?: PricingResolverSession,
): UsageCostBreakdown {
  const quotaLimitUsd = resolveEffectiveQuotaLimitUsd(
    filters.pricing,
    filters.time_preset ?? "all",
    filters.quota_limit_usd,
  );
  const cost = createEmptyCostBreakdown(quotaLimitUsd);
  const session = pricingSession ?? createPricingResolverSession(filters.pricing);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    addEvaluatedRowCostToBreakdown(cost, evaluateRowCost(session.resolve(row.model, row), row));
  }
  finalizeBreakdownQuota(cost, quotaLimitUsd);
  return cost;
}

export function computeUsageMatrix(
  params: UsageSourceData & {
    dimensions: readonly UsageStatsDimension[];
    filters: UsageFilters;
    sortBy?: UsageMatrixSort;
    cached_base_rows?: readonly UsageAggregationRow[];
  },
): UsageMatrixResult {
  const sessionsById = new Map(params.listResolvedSessions().map((session) => [session.id, session]));
  const baseRows = params.cached_base_rows ?? extractUnfilteredUsageRows(params, params.filters);
  const { rows, excludedCount } = filterUsageRowsWithExcludedCount(baseRows, params.filters, sessionsById);
  return buildMatrixFromRows(params.dimensions, rows, excludedCount, params.filters, params.sortBy);
}

export function computeUsageBreakdown(
  params: UsageSourceData & {
    filters: UsageFilters;
    time_dimension?: UsageTimeBucket;
    matrix_dimensions?: readonly UsageStatsDimension[];
    sort_by?: UsageMatrixSort;
    cached_base_rows?: readonly UsageAggregationRow[];
    cached_diagnostics?: UsageDiagnosticsReport;
    include_diagnostics?: boolean;
    include_sessions?: boolean;
    digest_merge?: UsageDigestMergeSummary;
  },
): UsageBreakdownSnapshot {
  const baseRows = params.cached_base_rows ?? extractUnfilteredUsageRows(params, params.filters);
  return computeUsageBreakdownFromRows({
    base_rows: baseRows,
    filters: params.filters,
    time_dimension: params.time_dimension,
    matrix_dimensions: params.matrix_dimensions,
    sort_by: params.sort_by,
    cached_diagnostics: params.cached_diagnostics,
    include_diagnostics: params.include_diagnostics,
    include_sessions: params.include_sessions,
    source_data: params,
    digest_merge: params.digest_merge,
  });
}

export function computeUsageBreakdownFromRows(params: {
  base_rows: readonly UsageAggregationRow[];
  filters: UsageFilters;
  time_dimension?: UsageTimeBucket;
  matrix_dimensions?: readonly UsageStatsDimension[];
  sort_by?: UsageMatrixSort;
  cached_diagnostics?: UsageDiagnosticsReport;
  include_diagnostics?: boolean;
  include_sessions?: boolean;
  source_data?: UsageSourceData;
  digest_merge?: UsageDigestMergeSummary;
}): UsageBreakdownSnapshot {
  const sessionsById = params.source_data
    ? new Map(params.source_data.listResolvedSessions().map((session) => [session.id, session]))
    : undefined;
  const { rows, excludedCount } = filterUsageRowsWithExcludedCount(params.base_rows, params.filters, sessionsById);

  const timeZone = resolveUsageTimezone(params.filters.timezone ?? params.filters.pricing?.timezone);
  const weekMode = params.filters.week_mode ?? params.filters.pricing?.quota?.week_mode ?? "rolling_7d";
  const timeDimension =
    params.time_dimension ??
    params.filters.time_dimension ??
    resolveDefaultTimeBucket({
      preset: params.filters.time_preset,
      after_ts: params.filters.after_ts,
      before_ts: params.filters.before_ts,
      now_ms: params.filters.now_ms,
    });
  const quotaLimitUsd = resolveEffectiveQuotaLimitUsd(
    params.filters.pricing,
    params.filters.time_preset ?? "all",
    params.filters.quota_limit_usd,
  );

  const pricingSession = createPricingResolverSession(params.filters.pricing);
  const precomputedCosts = precomputeRowCosts(rows, pricingSession);

  const includeSessions = params.include_sessions !== false;
  const needDiagnosticsCompute = params.cached_diagnostics === undefined && params.include_diagnostics !== false;
  const delegation =
    params.source_data && (needDiagnosticsCompute || includeSessions)
      ? buildDelegationIndex(
          params.source_data.listResolvedSessions(),
          params.source_data.listSessionFamilies?.() ?? [],
          params.source_data.listRelatedWork?.() ?? [],
        )
      : undefined;

  const diagnostics =
    params.cached_diagnostics !== undefined
      ? params.cached_diagnostics
      : params.include_diagnostics === false
        ? undefined
        : computeUsageDiagnosticsReport({
            rows,
            filters: params.filters,
            pricingSession,
            precomputedCosts,
            delegation,
            sourceData: params.source_data ?? {
              listResolvedTurns: () => [],
              listResolvedSessions: () => [],
              listSources: () => [],
              listProjects: () => [],
            },
          }).report;

  const overview = buildOverviewFromRows(rows, excludedCount, params.filters, precomputedCosts, pricingSession);
  const by_project = buildRollupFromRows("project", rows, excludedCount, params.filters, precomputedCosts, pricingSession);
  const by_model = buildRollupFromRows("model", rows, excludedCount, params.filters, precomputedCosts, pricingSession);
  const by_source = buildRollupFromRows("source", rows, excludedCount, params.filters, precomputedCosts, pricingSession);
  const by_host = buildRollupFromRows("host", rows, excludedCount, params.filters, precomputedCosts, pricingSession);
  const by_role = buildRollupFromRows("role", rows, excludedCount, params.filters, precomputedCosts, pricingSession);
  const by_time = buildRollupFromRows(timeDimension, rows, excludedCount, params.filters, precomputedCosts, pricingSession);

  let by_session: UsageStatsRollup | undefined;
  if (includeSessions) {
    const rawBySession = buildRollupFromRows("session", rows, excludedCount, params.filters, precomputedCosts, pricingSession);
    by_session = params.source_data
      ? enrichSessionRollup(rawBySession, groupRowsByKey(rows, "session"), params.source_data, diagnostics, delegation)
      : rawBySession;
  }

  const matrix = params.matrix_dimensions?.length
    ? buildMatrixFromRows(params.matrix_dimensions, rows, excludedCount, params.filters, params.sort_by, precomputedCosts, pricingSession)
    : undefined;
  const model_resolutions: ModelPricingResolution[] = buildModelPricingResolutions(
    aggregateTokensByModel(rows),
    params.filters.pricing,
    quotaLimitUsd,
    rows,
    pricingSession,
    precomputedCosts,
  );
  const applied_rules = buildAppliedPricingRuleSummaries(rows, params.filters.pricing, pricingSession, precomputedCosts);
  const builtin_rules_enabled = params.filters.pricing?.use_builtin_rules !== false;

  const hourly_profile = computeHourlyProfile(rows, (_row, idx) => precomputedCosts[idx]!.adjCost);
  const quota_pace = computeQuotaPace({
    spentUsd: overview.cost?.adjusted_cost_usd ?? 0,
    quotaLimitUsd,
    filters: params.filters,
  });

  return {
    generated_at: nowIso(),
    timezone: timeZone,
    week_mode: weekMode,
    time_dimension: timeDimension,
    effective_after_date: params.filters.after_date,
    effective_before_date: params.filters.before_date,
    overview,
    by_project,
    by_model,
    by_source,
    by_host,
    by_role,
    by_time,
    ...(by_session ? { by_session } : {}),
    ...(params.digest_merge ? { digest_merge: params.digest_merge } : {}),
    matrix,
    model_resolutions,
    applied_rules,
    builtin_rules_enabled,
    quota_limit_usd: quotaLimitUsd,
    quota_percent: overview.cost?.quota_percent,
    efficiency: overview.efficiency,
    quota_pace,
    hourly_profile,
    ...(diagnostics ? { diagnostics } : {}),
  };
}

function groupRowsByKey(
  rows: readonly UsageAggregationRow[],
  dimension: UsageStatsDimension,
): Map<string, UsageAggregationRow[]> {
  const map = new Map<string, UsageAggregationRow[]>();
  for (const row of rows) {
    const key = usageDimensionKey(row, dimension);
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

interface MatrixBucketAccumulator {
  keys: string[];
  labels: string[];
  turnIds: Set<string>;
  lastTurnId: string | null;
  usageEventCount: number;
  observedCallCount: number;
  totalInput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  totalCached: number;
  totalOutput: number;
  totalReasoning: number;
  totalBillableOutput: number;
  totalTokens: number;
  cost: UsageCostBreakdown;
}

export function buildMatrixFromRows(
  dimensions: readonly UsageStatsDimension[],
  rows: readonly UsageAggregationRow[],
  excludedCount: number,
  filters: UsageFilters,
  sortBy: UsageMatrixSort = "adjusted_cost",
  precomputedCosts?: readonly EvaluatedRowCost[],
  pricingSession?: PricingResolverSession,
): UsageMatrixResult {
  const dims = dimensions.length > 0 ? [...dimensions] : (["project", "model", "source", "day"] as UsageStatsDimension[]);
  const quotaLimitUsd = resolveEffectiveQuotaLimitUsd(
    filters.pricing,
    filters.time_preset ?? "all",
    filters.quota_limit_usd,
  );
  const session = precomputedCosts ? undefined : (pricingSession ?? createPricingResolverSession(filters.pricing));
  const groups = new Map<string, MatrixBucketAccumulator>();

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    let supported = true;
    for (let d = 0; d < dims.length; d += 1) {
      if (!supportsDimension(row, dims[d]!)) {
        supported = false;
        break;
      }
    }
    if (!supported) continue;

    const keys = dims.map(dimension => usageDimensionKey(row, dimension));
    const compositeKey = JSON.stringify(keys);

    let bucket = groups.get(compositeKey);
    if (!bucket) {
      const labels: string[] = new Array(dims.length);
      for (let d = 0; d < dims.length; d += 1) {
        labels[d] = usageDimensionLabel(row, dims[d]!);
      }
      bucket = {
        keys,
        labels,
        turnIds: new Set<string>(),
        lastTurnId: null,
        usageEventCount: 0,
        observedCallCount: 0,
        totalInput: 0,
        totalCacheRead: 0,
        totalCacheWrite: 0,
        totalCached: 0,
        totalOutput: 0,
        totalReasoning: 0,
        totalBillableOutput: 0,
        totalTokens: 0,
        cost: createEmptyCostBreakdown(quotaLimitUsd),
      };
      groups.set(compositeKey, bucket);
    }

    if (row.turn_id !== null && row.turn_id !== bucket.lastTurnId) {
      bucket.lastTurnId = row.turn_id;
      bucket.turnIds.add(row.turn_id);
    }
    bucket.usageEventCount += 1;
    bucket.observedCallCount += observedCalls(row);
    bucket.totalInput += row.input_tokens;
    bucket.totalCacheRead += row.cache_read_input_tokens;
    bucket.totalCacheWrite += row.cache_creation_input_tokens;
    bucket.totalCached += row.cached_input_tokens;
    bucket.totalOutput += row.output_tokens;
    bucket.totalReasoning += row.reasoning_output_tokens;
    bucket.totalBillableOutput += row.billable_output_tokens;
    bucket.totalTokens += row.total_tokens;

    const rowCost = precomputedCosts?.[i] ?? evaluateRowCost(session!.resolve(row.model, row), row);
    addEvaluatedRowCostToBreakdown(bucket.cost, rowCost);
  }

  const matrixRows: UsageMatrixRow[] = [];
  for (const bucket of groups.values()) {
    const cost = bucket.cost;
    finalizeBreakdownQuota(cost, quotaLimitUsd);
    matrixRows.push({
      keys: bucket.keys,
      labels: bucket.labels,
      dimensions: dims,
      turn_count: bucket.turnIds.size,
      usage_event_count: bucket.usageEventCount,
      observed_call_count: bucket.observedCallCount,
      total_input_tokens: bucket.totalInput,
      total_cache_read_input_tokens: bucket.totalCacheRead,
      total_cache_creation_input_tokens: bucket.totalCacheWrite,
      total_cached_input_tokens: bucket.totalCached,
      total_output_tokens: bucket.totalOutput,
      total_reasoning_output_tokens: bucket.totalReasoning,
      total_billable_output_tokens: bucket.totalBillableOutput,
      total_tokens: bucket.totalTokens,
      cost,
      efficiency: computeUsageEfficiency(
        {
          input_tokens: bucket.totalInput,
          cache_read_input_tokens: bucket.totalCacheRead,
          cache_creation_input_tokens: bucket.totalCacheWrite,
          reasoning_output_tokens: bucket.totalReasoning,
          billable_output_tokens: bucket.totalBillableOutput,
        },
        cost,
      ),
    });
  }

  matrixRows.sort((left, right) => compareMatrixRows(left, right, sortBy));

  return {
    generated_at: nowIso(),
    dimensions: dims,
    rows: matrixRows,
    excluded_zero_token_turns: excludedCount > 0 ? excludedCount : undefined,
  };
}

/** Reorder an existing aggregation without disturbing its original row order. */
export function sortUsageMatrix(matrix: UsageMatrixResult, sortBy: UsageMatrixSort): UsageMatrixResult {
  return { ...matrix, rows: [...matrix.rows].sort((left, right) => compareMatrixRows(left, right, sortBy)) };
}

function compareMatrixRows(left: UsageMatrixRow, right: UsageMatrixRow, sortBy: UsageMatrixSort): number {
  if (sortBy === "adjusted_cost" && left.cost.adjusted_cost_usd !== right.cost.adjusted_cost_usd) {
    return right.cost.adjusted_cost_usd - left.cost.adjusted_cost_usd;
  }
  if (sortBy === "list_cost" && left.cost.list_cost_usd !== right.cost.list_cost_usd) {
    return right.cost.list_cost_usd - left.cost.list_cost_usd;
  }
  if (sortBy === "turns" && left.turn_count !== right.turn_count) {
    return right.turn_count - left.turn_count;
  }
  if (sortBy === "label") {
    return left.labels.join(" | ").localeCompare(right.labels.join(" | "));
  }
  if (left.total_tokens !== right.total_tokens) {
    return right.total_tokens - left.total_tokens;
  }
  if (left.turn_count !== right.turn_count) {
    return right.turn_count - left.turn_count;
  }
  return left.labels.join(" | ").localeCompare(right.labels.join(" | "));
}
