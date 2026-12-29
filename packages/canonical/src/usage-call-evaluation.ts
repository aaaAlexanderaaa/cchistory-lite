/**
 * Role: Pure canonical per-call usage evaluation (pricing, cache-hit classification,
 * thread-isolated continuity deltas), cache-hit distribution, Main vs Subagent role split,
 * and session family rollups. Excludes anomaly synthesis and CLI/TUI rendering.
 */

import { hasSession, observedCalls } from "./usage-precision.js";
import type {
  CacheHitBucketSummary,
  CacheHitDistribution,
  CacheMissCause,
  CallCacheStatus,
  FamilyUsageRow,
  SessionFamilyProjection,
  SessionProjection,
  SessionRelatedWorkProjection,
  UsageAnomalyKind,
  UsageRoleSplit,
  UsageRoleStats,
} from "@cchistory/domain";
import type { UsageAggregationRow, UsageFilters, UsageSourceData } from "./usage.js";
import {
  createPricingResolverSession,
  evaluateRowCost,
  selectHighestContextTier,
  type EvaluatedRowCost,
  type PricingResolverSession,
  type ResolvedModelPricing,
} from "./usage-pricing.js";

/** Per-call warm cache hit ratio buckets. */
export const CALL_CACHE_HIT_HEALTHY_RATIO = 0.9;
export const CALL_CACHE_HIT_DEGRADED_RATIO = 0.5;
/** Context drop heuristic when a native compaction event is absent. */
export const COMPACTION_DROP_MIN_CONTEXT_TOKENS = 20_000;
export const COMPACTION_DROP_MAX_RETAINED_RATIO = 0.65;
/**
 * Default idle gap threshold for attributing an observed cache miss to TTL expiry.
 * Matches Anthropic's 5-minute default ephemeral TTL and the start of OpenAI's
 * documented 5–10 minute inactivity eviction window.
 */
export const DEFAULT_IDLE_TTL_GAP_MS = 5 * 60 * 1_000;
/**
 * DeepSeek uses disk-backed cluster KV caching that persists hours to days under
 * LRU eviction rather than expiring after 5 minutes of inactivity.
 */
export const DEEPSEEK_DISK_CACHE_IDLE_GAP_MS = 60 * 60 * 1_000;

export function resolveProviderIdleTtlGapMs(provider: string | undefined, model: string): number {
  const normProvider = provider?.trim().toLowerCase() ?? "";
  const normModel = model.trim().toLowerCase();
  if (normProvider === "deepseek" || normModel.includes("deepseek")) {
    return DEEPSEEK_DISK_CACHE_IDLE_GAP_MS;
  }
  return DEFAULT_IDLE_TTL_GAP_MS;
}

export interface EvaluatedUsageRow {
  rowIndex: number;
  row: UsageAggregationRow;
  provider?: string;
  listCostUsd: number;
  adjustedCostUsd: number;
  highContextTier: boolean;
  cacheAdjustedSavingsUsd: number;
  totalInputTokens: number;
  contextInputTokens: number;
  cacheHitRatio: number | null;
  threadKey: string;
  parentSessionId?: string;
  isSubagent: boolean;
  agentKey?: string;
  gapMs: number | null;
  contextDeltaTokens: number | null;
  cacheStatus: CallCacheStatus;
  missCause?: CacheMissCause;
  missExtraCostUsd: number;
  anomalyKinds: UsageAnomalyKind[];
}

export interface DelegationIndex {
  parentByChild: Map<string, string>;
  agentKeyByChild: Map<string, string>;
  childrenByParent: Map<string, Set<string>>;
  sidecarKeysByParent: Map<string, Set<string>>;
}

export function buildDelegationIndex(
  sessions: readonly SessionProjection[],
  families: readonly SessionFamilyProjection[] = [],
  relatedWork: readonly SessionRelatedWorkProjection[] = [],
): DelegationIndex {
  const sessionIds = new Set(sessions.map((s) => s.id));
  const parentByChild = new Map<string, string>();
  const agentKeyByChild = new Map<string, string>();
  const childrenByParent = new Map<string, Set<string>>();
  const sidecarKeysByParent = new Map<string, Set<string>>();

  const link = (parentId: string, childId: string, agentKey?: string) => {
    if (!parentId || !childId || parentId === childId) return;
    if (!sessionIds.has(parentId) || !sessionIds.has(childId)) return;
    if (!parentByChild.has(childId)) parentByChild.set(childId, parentId);
    if (agentKey && !agentKeyByChild.has(childId)) agentKeyByChild.set(childId, agentKey);
    const children = childrenByParent.get(parentId) ?? new Set<string>();
    children.add(childId);
    childrenByParent.set(parentId, children);
  };

  for (const family of families) {
    for (const child of family.children) {
      if (child.identity_kind === "session" && child.child_session_ref) {
        link(family.parent_session_ref, child.child_session_ref, child.agent_key);
      } else if (child.identity_kind === "sidecar" && child.agent_key) {
        const set = sidecarKeysByParent.get(family.parent_session_ref) ?? new Set<string>();
        set.add(child.agent_key);
        sidecarKeysByParent.set(family.parent_session_ref, set);
      }
    }
  }

  for (const rel of relatedWork) {
    if (rel.relation_kind !== "delegated_session") continue;
    if (rel.parent_session_ref && rel.child_session_ref) {
      link(rel.parent_session_ref, rel.child_session_ref, rel.child_agent_key);
    }
  }

  return { parentByChild, agentKeyByChild, childrenByParent, sidecarKeysByParent };
}

export function compareEvaluatedRows(left: EvaluatedUsageRow, right: EvaluatedUsageRow): number {
  const lt = left.row.timestamp_ms;
  const rt = right.row.timestamp_ms;
  if (Number.isFinite(lt) && Number.isFinite(rt) && lt !== rt) return lt - rt;
  const ls = left.row.seq ?? left.rowIndex;
  const rs = right.row.seq ?? right.rowIndex;
  return ls - rs;
}

export function evaluateUsageRowsForDiagnostics(
  rows: readonly UsageAggregationRow[],
  filters: UsageFilters,
  delegation: DelegationIndex,
  options: { pricingSession?: PricingResolverSession; precomputedCosts?: readonly EvaluatedRowCost[] } = {},
): EvaluatedUsageRow[] {
  return evaluateUsageRowsForDiagnosticsWithThreads(rows, filters, delegation, options).evaluated;
}

export function evaluateUsageRowsForDiagnosticsWithThreads(
  rows: readonly UsageAggregationRow[],
  filters: UsageFilters,
  delegation: DelegationIndex,
  options: { pricingSession?: PricingResolverSession; precomputedCosts?: readonly EvaluatedRowCost[] } = {},
): { evaluated: EvaluatedUsageRow[]; sortedThreads: Map<string, EvaluatedUsageRow[]> } {
  const session = options.pricingSession ?? createPricingResolverSession(filters.pricing);
  const precomputed = options.precomputedCosts;
  const resolvedByIndex: ResolvedModelPricing[] = new Array(rows.length);
  const evaluated: EvaluatedUsageRow[] = new Array(rows.length);

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    const parentSessionId = delegation.parentByChild.get(row.session_id);
    const isSubagent = row.execution_role === "subagent" || Boolean(row.subagent_key || parentSessionId);
    const effectiveRole = isSubagent ? "subagent" : row.execution_role;
    const effectiveAgent = row.agent_name ?? row.subagent_key ?? delegation.agentKeyByChild.get(row.session_id);
    const cost =
      precomputed && effectiveRole === row.execution_role && effectiveAgent === row.agent_name
        ? precomputed[rowIndex]!
        : evaluateRowCost(
            session.resolve(row.model, {
              source_platform: row.source_platform,
              execution_role: effectiveRole,
              agent_name: effectiveAgent,
            }),
            row,
          );
    resolvedByIndex[rowIndex] = cost.resolved;

    const totalInput = row.input_tokens + row.cache_read_input_tokens + row.cache_creation_input_tokens;
    const contextInput = row.context_input_tokens ?? totalInput;
    const cacheHitRatio = totalInput > 0 ? row.cache_read_input_tokens / totalInput : null;
    evaluated[rowIndex] = {
      rowIndex,
      row,
      provider: cost.resolved.provider,
      listCostUsd: cost.listCost,
      adjustedCostUsd: cost.adjCost,
      highContextTier: cost.highContextTier,
      cacheAdjustedSavingsUsd: cost.cacheAdjSavings,
      totalInputTokens: totalInput,
      contextInputTokens: contextInput,
      cacheHitRatio,
      threadKey: `${row.session_id}::${row.subagent_key ?? "__main__"}`,
      parentSessionId: row.subagent_key ? row.session_id : parentSessionId,
      isSubagent,
      agentKey: effectiveAgent,
      gapMs: null,
      contextDeltaTokens: null,
      cacheStatus: totalInput > 0 ? "hit" : "no_input",
      missExtraCostUsd: 0,
      anomalyKinds: [],
    };
  }

  // Group and sort all execution threads once so downstream tool-pattern and anomaly passes reuse them.
  const sortedThreads = new Map<string, EvaluatedUsageRow[]>();
  for (let i = 0; i < evaluated.length; i += 1) {
    const item = evaluated[i]!;
    let list = sortedThreads.get(item.threadKey);
    if (!list) {
      list = [];
      sortedThreads.set(item.threadKey, list);
    }
    list.push(item);
  }

  // Session-aggregate rows (e.g. Hermes per-model session totals) are excluded from per-call continuity.
  for (const thread of sortedThreads.values()) {
    if (thread.length > 1) thread.sort(compareEvaluatedRows);
    let prev: EvaluatedUsageRow | undefined;
    for (let idx = 0; idx < thread.length; idx += 1) {
      const cur = thread[idx]!;
      if (!observedCalls(cur.row)) continue;
      if (prev) {
        if (Number.isFinite(cur.row.timestamp_ms) && Number.isFinite(prev.row.timestamp_ms)) {
          cur.gapMs = Math.max(0, cur.row.timestamp_ms - prev.row.timestamp_ms);
        }
        if (cur.totalInputTokens > 0 && prev.totalInputTokens > 0) {
          cur.contextDeltaTokens = cur.contextInputTokens - prev.contextInputTokens;
        }
      }

      if (cur.totalInputTokens === 0) {
        cur.cacheStatus = "no_input";
      } else if (!prev) {
        cur.cacheStatus = cur.cacheHitRatio !== null && cur.cacheHitRatio >= CALL_CACHE_HIT_DEGRADED_RATIO ? "hit" : "cold_start";
        if (cur.cacheStatus === "cold_start") cur.missCause = "cold_start";
      } else if (cur.cacheHitRatio !== null && cur.cacheHitRatio >= CALL_CACHE_HIT_HEALTHY_RATIO) {
        cur.cacheStatus = "hit";
      } else if (cur.cacheHitRatio !== null && cur.cacheHitRatio >= CALL_CACHE_HIT_DEGRADED_RATIO) {
        cur.cacheStatus = "degraded";
      } else {
        cur.cacheStatus = "miss";
        cur.missCause = classifyCacheMissCause(prev, cur);
        cur.missExtraCostUsd = estimateMissExtraCostUsd(cur, resolvedByIndex[cur.rowIndex]!);
      }
      prev = cur;
    }
  }

  return { evaluated, sortedThreads };
}

function classifyCacheMissCause(prev: EvaluatedUsageRow, cur: EvaluatedUsageRow): CacheMissCause {
  if (cur.row.compaction_before) return "compaction";
  if (
    prev.contextInputTokens >= COMPACTION_DROP_MIN_CONTEXT_TOKENS &&
    cur.contextInputTokens <= prev.contextInputTokens * COMPACTION_DROP_MAX_RETAINED_RATIO
  ) {
    return "compaction";
  }
  if (prev.row.model !== "unknown" && cur.row.model !== "unknown" && prev.row.model !== cur.row.model) {
    return "model_switch";
  }
  if (cur.gapMs !== null && cur.gapMs >= resolveProviderIdleTtlGapMs(cur.provider, cur.row.model)) {
    return "idle_ttl_gap";
  }
  return "prefix_invalidation";
}

function estimateMissExtraCostUsd(item: EvaluatedUsageRow, resolved: ResolvedModelPricing): number {
  let prices = resolved.unit_prices;
  if (!prices) return 0;
  const activeTier = selectHighestContextTier(prices.context_tiers, item.row.context_input_tokens);
  if (activeTier) {
    prices = { ...prices, ...activeTier };
  }
  const mult = resolved.multipliers;
  const cacheReadRate = (prices.cache_read ?? prices.input) * mult.model * mult.cache_read;
  const inputRate = prices.input * mult.model * mult.input;
  const cacheWriteRate = (prices.cache_write ?? prices.input) * mult.model * mult.cache_write;
  const baseHourWriteRate =
    activeTier?.cache_write_1h ??
    (activeTier?.input !== undefined ? 2 * prices.input : (prices.cache_write_1h ?? 2 * prices.input));
  const hourWriteRate = baseHourWriteRate * mult.model * mult.cache_write;
  const hourWrites = Math.min(item.row.cache_creation_input_tokens, item.row.cache_creation_1h_input_tokens ?? 0);
  const shortWrites = item.row.cache_creation_input_tokens - hourWrites;
  const extraFromUncached = Math.max(0, inputRate - cacheReadRate) * (item.row.input_tokens / 1_000_000);
  const extraFromWrite =
    Math.max(0, cacheWriteRate - cacheReadRate) * (shortWrites / 1_000_000) +
    Math.max(0, hourWriteRate - cacheReadRate) * (hourWrites / 1_000_000);
  return extraFromUncached + extraFromWrite;
}

export function computeCacheHitDistribution(evaluated: readonly EvaluatedUsageRow[]): CacheHitDistribution {
  const buckets = {
    healthy: { count: 0, zeroCount: 0, tokens: 0, cost: 0 },
    degraded: { count: 0, zeroCount: 0, tokens: 0, cost: 0 },
    cold_or_miss: { count: 0, zeroCount: 0, tokens: 0, cost: 0 },
  };
  let evaluatedCount = 0;
  let totalCost = 0;

  for (const item of evaluated) {
    if (!observedCalls(item.row) || item.cacheHitRatio === null) continue;
    evaluatedCount += 1;
    totalCost += item.adjustedCostUsd;
    const key =
      item.cacheHitRatio >= CALL_CACHE_HIT_HEALTHY_RATIO
        ? "healthy"
        : item.cacheHitRatio >= CALL_CACHE_HIT_DEGRADED_RATIO
          ? "degraded"
          : "cold_or_miss";
    const bucket = buckets[key];
    bucket.count += 1;
    if (item.row.cache_read_input_tokens === 0) bucket.zeroCount += 1;
    bucket.tokens += item.row.total_tokens;
    bucket.cost += item.adjustedCostUsd;
  }

  const make = (bucket: "healthy" | "degraded" | "cold_or_miss", label: string): CacheHitBucketSummary => {
    const b = buckets[bucket];
    return {
      bucket,
      label,
      call_count: b.count,
      ...(bucket === "cold_or_miss" ? { zero_hit_call_count: b.zeroCount } : {}),
      call_share: evaluatedCount > 0 ? b.count / evaluatedCount : 0,
      total_tokens: b.tokens,
      adjusted_cost_usd: b.cost,
      cost_share: totalCost > 0 ? b.cost / totalCost : 0,
    };
  };

  return {
    evaluated_call_count: evaluatedCount,
    buckets: [make("healthy", "≥90%"), make("degraded", "50–90%"), make("cold_or_miss", "<50%")],
  };
}

export function computeUsageRoleSplit(evaluated: readonly EvaluatedUsageRow[]): UsageRoleSplit {
  const init = () => ({
    sessions: new Set<string>(),
    calls: 0,
    tokens: 0,
    cost: 0,
    inputTotal: 0,
    cacheRead: 0,
  });
  const main = init();
  const sub = init();

  for (const item of evaluated) {
    const target = item.isSubagent ? sub : main;
    if (hasSession(item.row)) {
      target.sessions.add(item.row.subagent_key ? `${item.row.session_id}#${item.row.subagent_key}` : item.row.session_id);
    }
    target.calls += observedCalls(item.row);
    target.tokens += item.row.total_tokens;
    target.cost += item.adjustedCostUsd;
    target.inputTotal += item.totalInputTokens;
    target.cacheRead += item.row.cache_read_input_tokens;
  }

  const totalCost = main.cost + sub.cost;
  const toStats = (s: ReturnType<typeof init>): UsageRoleStats => ({
    session_count: s.sessions.size,
    call_count: s.calls,
    total_tokens: s.tokens,
    adjusted_cost_usd: s.cost,
    cost_share: totalCost > 0 ? s.cost / totalCost : 0,
    cache_hit_ratio: s.inputTotal > 0 ? s.cacheRead / s.inputTotal : null,
  });

  return { main: toStats(main), subagents: toStats(sub) };
}

export function computeFamilyUsageRows(
  evaluated: readonly EvaluatedUsageRow[],
  sourceData: UsageSourceData,
  delegation: DelegationIndex,
): FamilyUsageRow[] {
  const sessionsById = new Map(sourceData.listResolvedSessions().map((s) => [s.id, s]));
  const projectsById = new Map(sourceData.listProjects().map((p) => [p.project_id, p]));
  const seenSessionIds = new Set<string>();
  interface FamilyAcc {
    parentId: string;
    title: string;
    projectLabel: string;
    sourceLabel: string;
    subagents: Set<string>;
    selfCalls: number;
    selfTokens: number;
    selfCost: number;
    selfInput: number;
    selfCR: number;
    subCalls: number;
    subTokens: number;
    subCost: number;
    subInput: number;
    subCR: number;
    missCount: number;
    highCtxCount: number;
    latestTs: number;
  }

  const map = new Map<string, FamilyAcc>();
  for (const item of evaluated) {
    seenSessionIds.add(item.row.session_id);
    const parentId = item.parentSessionId ?? item.row.session_id;
    let acc = map.get(parentId);
    if (!acc) {
      const parentSession = sessionsById.get(parentId);
      const parentProjectLabel = parentSession?.primary_project_id
        ? projectsById.get(parentSession.primary_project_id)?.display_name
        : undefined;
      acc = {
        parentId,
        title: parentSession?.canonical_title ?? parentSession?.title ?? item.row.session_label,
        projectLabel: parentProjectLabel ?? item.row.project_label,
        sourceLabel: item.row.source_label,
        subagents: new Set<string>(),
        selfCalls: 0,
        selfTokens: 0,
        selfCost: 0,
        selfInput: 0,
        selfCR: 0,
        subCalls: 0,
        subTokens: 0,
        subCost: 0,
        subInput: 0,
        subCR: 0,
        missCount: 0,
        highCtxCount: 0,
        latestTs: Number.NEGATIVE_INFINITY,
      };
      map.set(parentId, acc);
    }
    if (item.isSubagent) {
      acc.subagents.add(item.row.subagent_key ? `sidecar:${item.row.subagent_key}` : item.row.session_id);
      acc.subCalls += 1;
      acc.subTokens += item.row.total_tokens;
      acc.subCost += item.adjustedCostUsd;
      acc.subInput += item.totalInputTokens;
      acc.subCR += item.row.cache_read_input_tokens;
    } else {
      acc.selfCalls += 1;
      acc.selfTokens += item.row.total_tokens;
      acc.selfCost += item.adjustedCostUsd;
      acc.selfInput += item.totalInputTokens;
      acc.selfCR += item.row.cache_read_input_tokens;
    }
    if (item.cacheStatus === "miss") acc.missCount += 1;
    if (item.highContextTier) acc.highCtxCount += 1;
    if (Number.isFinite(item.row.timestamp_ms) && item.row.timestamp_ms > acc.latestTs) {
      acc.latestTs = item.row.timestamp_ms;
    }
  }

  for (const [parentId, acc] of map.entries()) {
    for (const childId of delegation.childrenByParent.get(parentId) ?? []) {
      if (seenSessionIds.has(childId)) acc.subagents.add(childId);
    }
  }

  return [...map.values()]
    .map((acc): FamilyUsageRow => {
      const totalInput = acc.selfInput + acc.subInput;
      const signals: string[] = [];
      if (acc.subagents.size > 0) signals.push(`${acc.subagents.size}sub`);
      if (acc.missCount > 0) signals.push(`${acc.missCount}miss`);
      if (acc.highCtxCount > 0) signals.push(`>200K×${acc.highCtxCount}`);
      return {
        parent_session_id: acc.parentId,
        title: acc.title,
        project_label: acc.projectLabel,
        source_label: acc.sourceLabel,
        subagent_count: acc.subagents.size,
        self_calls: acc.selfCalls,
        self_tokens: acc.selfTokens,
        self_cost_usd: acc.selfCost,
        self_cache_hit_ratio: acc.selfInput > 0 ? acc.selfCR / acc.selfInput : null,
        subagent_calls: acc.subCalls,
        subagent_tokens: acc.subTokens,
        subagent_cost_usd: acc.subCost,
        subagent_cache_hit_ratio: acc.subInput > 0 ? acc.subCR / acc.subInput : null,
        total_calls: acc.selfCalls + acc.subCalls,
        total_tokens: acc.selfTokens + acc.subTokens,
        total_cost_usd: acc.selfCost + acc.subCost,
        combined_cache_hit_ratio: totalInput > 0 ? (acc.selfCR + acc.subCR) / totalInput : null,
        signals,
        anomaly_count: acc.missCount + acc.highCtxCount,
        last_activity_at: Number.isFinite(acc.latestTs) ? new Date(acc.latestTs).toISOString() : undefined,
      };
    })
    .sort((a, b) => b.total_cost_usd - a.total_cost_usd || b.total_tokens - a.total_tokens);
}
