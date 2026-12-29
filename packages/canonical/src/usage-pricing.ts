/**
 * Role: Model pricing alias resolution and dual-layer cost calculation (list USD vs
 * multiplier-adjusted USD and period quota percentage).
 * Excludes pricing file parsing (owned by usage-pricing-config.ts) and history aggregation.
 */

import { observedCalls } from "./usage-precision.js";
import type {
  EffectivePricingRuleSummary,
  ModelCostMultipliers,
  ModelMatchedRuleSummary,
  ModelPricingMatchKind,
  ModelPricingResolution,
  ModelTokenPrices,
  NormalizedModelCostMultipliers,
  UsageCostBreakdown,
  UsagePricingConfig,
} from "@cchistory/domain";
import { BUILTIN_MODEL_PRICING_CATALOG, DEFAULT_MODEL_ALIASES } from "./model-pricing-catalog.js";
import { createModelNameMatcher } from "./model-name-matching.js";
import {
  applyPricingRules,
  resolveEffectivePricingRules,
  type NormalizedPricingRule,
  type PricingEvaluationContext,
} from "./usage-pricing-rules.js";
import {
  addEvaluatedRowCostToBreakdown,
  evaluateRowCost,
  finalizeBreakdownQuota,
  type EvaluatedRowCost,
  type PricingResolverSession,
} from "./usage-row-pricing.js";

export type { EvaluatedRowCost, PricingResolverSession } from "./usage-row-pricing.js";
export {
  addEvaluatedRowCostToBreakdown,
  evaluateRowCost,
  finalizeBreakdownQuota,
  selectHighestContextTier,
} from "./usage-row-pricing.js";

export function createPricingResolverSession(config?: UsagePricingConfig): PricingResolverSession {
  const rules = resolveEffectivePricingRules(config);
  const cache = new Map<string, ResolvedModelPricing>();
  return {
    config,
    rules,
    resolve(rawModel: string, context?: PricingEvaluationContext): ResolvedModelPricing {
      const key = `${rawModel}\0${context?.source_platform ?? ""}\0${context?.execution_role ?? ""}\0${context?.agent_name ?? ""}`;
      let hit = cache.get(key);
      if (!hit) {
        hit = resolveModelPricing(rawModel, config, context, rules);
        cache.set(key, hit);
      }
      return hit;
    },
  };
}

const matchModelName = createModelNameMatcher(BUILTIN_MODEL_PRICING_CATALOG, DEFAULT_MODEL_ALIASES);

export interface ResolvedModelPricing {
  raw_model: string;
  resolved_model?: string;
  provider?: string;
  match_kind: ModelPricingMatchKind;
  unit_prices?: ModelTokenPrices;
  multipliers: NormalizedModelCostMultipliers;
  matched_rule_ids: string[];
}

export interface UsageTokenQuantities {
  is_call_event?: boolean;
  usage_scope?: "call" | "turn" | "session" | "day";
  /** Present only for an individual native call, never a turn/model aggregate. */
  context_input_tokens?: number;
  input_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  cache_creation_1h_input_tokens?: number;
  non_reasoning_output_tokens: number;
  reasoning_for_billing_tokens: number;
  total_tokens: number;
  /** Optional USD spend reported by an external invoice or native agent log. */
  reported_cost_usd?: number;
  /** True for external billing flat entries (e.g. API invoice exports) whose USD supersedes catalog rates. */
  reported_cost_authoritative?: boolean;
}

/** Legacy native turn fallbacks have always counted as rule matches, not observed calls.
 * Explicitly scoped aggregates can carry adjusted spend without representing a matched call. */
function ruleMatches(row: PricingCallRowInput): number {
  return row.usage_scope === undefined ? 1 : observedCalls(row);
}

export function normalizeMultipliers(
  ...layers: Array<ModelCostMultipliers | undefined>
): NormalizedModelCostMultipliers {
  const result: NormalizedModelCostMultipliers = {
    model: 1,
    input: 1,
    cache_read: 1,
    cache_write: 1,
    output: 1,
    reasoning: 1,
  };
  for (const layer of layers) {
    if (!layer) continue;
    if (isFiniteNonNegative(layer.model)) result.model = layer.model;
    if (isFiniteNonNegative(layer.input)) result.input = layer.input;
    if (isFiniteNonNegative(layer.cache_read)) result.cache_read = layer.cache_read;
    if (isFiniteNonNegative(layer.cache_write)) result.cache_write = layer.cache_write;
    if (isFiniteNonNegative(layer.output)) result.output = layer.output;
    if (isFiniteNonNegative(layer.reasoning)) result.reasoning = layer.reasoning;
  }
  return result;
}

export function resolveModelPricing(
  rawModel: string,
  config?: UsagePricingConfig,
  context?: PricingEvaluationContext,
  precomputedRules?: readonly NormalizedPricingRule[],
): ResolvedModelPricing {
  const trimmed = rawModel.trim() || "unknown";
  const lower = trimmed.toLowerCase();

  const matched = matchModelName(lower, config);
  const resolvedKey = matched?.entry.id.toLowerCase();
  const baseMultipliers = normalizeMultipliers(
    config?.default_multipliers,
    resolvedKey ? config?.multipliers?.[resolvedKey] : undefined,
    matched?.aliasKey ? config?.multipliers?.[matched.aliasKey] : undefined,
    config?.multipliers?.[lower],
  );
  const rules = precomputedRules ?? resolveEffectivePricingRules(config);
  const { multipliers, matchedRuleIds } = applyPricingRules({
    baseMultipliers,
    rules,
    rawModel: trimmed,
    resolvedModel: matched?.entry.id,
    aliasKey: matched?.aliasKey,
    context,
  });

  if (!matched) {
    return {
      raw_model: trimmed,
      match_kind: "unpriced",
      multipliers,
      matched_rule_ids: matchedRuleIds,
    };
  }

  return {
    raw_model: trimmed,
    resolved_model: matched.entry.id,
    provider: matched.entry.provider,
    match_kind: matched.kind,
    unit_prices: matched.entry.prices,
    multipliers,
    matched_rule_ids: matchedRuleIds,
  };
}

export function createEmptyCostBreakdown(quotaLimitUsd?: number): UsageCostBreakdown {
  return {
    list_cost_usd: 0,
    adjusted_cost_usd: 0,
    input_list_cost_usd: 0,
    cache_read_list_cost_usd: 0,
    cache_write_list_cost_usd: 0,
    output_list_cost_usd: 0,
    reasoning_list_cost_usd: 0,
    input_adjusted_cost_usd: 0,
    cache_read_adjusted_cost_usd: 0,
    cache_write_adjusted_cost_usd: 0,
    output_adjusted_cost_usd: 0,
    reasoning_adjusted_cost_usd: 0,
    priced_tokens: 0,
    unpriced_tokens: 0,
    unpriced_models: [],
    quota_limit_usd: quotaLimitUsd,
    quota_percent: quotaLimitUsd && quotaLimitUsd > 0 ? 0 : undefined,
    cache_list_savings_usd: 0,
    cache_adjusted_savings_usd: 0,
    high_context_call_count: 0,
    priced_call_count: 0,
    high_context_adjusted_cost_usd: 0,
    rule_adjusted_cost_usd: 0,
    rule_adjusted_tokens: 0,
  };
}

export function addModelUsageToCostBreakdown(
  target: UsageCostBreakdown,
  rawModel: string,
  tokens: UsageTokenQuantities,
  config?: UsagePricingConfig,
  quotaLimitUsd?: number,
  context?: PricingEvaluationContext,
): ResolvedModelPricing {
  const resolved = resolveModelPricing(rawModel, config, context);
  return addResolvedModelUsageToCostBreakdown(target, resolved, tokens, quotaLimitUsd);
}

/** Reuses a model resolution within one synchronous aggregation; tiers remain per call. */
export function addResolvedModelUsageToCostBreakdown(
  target: UsageCostBreakdown,
  resolved: ResolvedModelPricing,
  tokens: UsageTokenQuantities,
  quotaLimitUsd?: number,
): ResolvedModelPricing {
  addEvaluatedRowCostToBreakdown(target, evaluateRowCost(resolved, tokens), quotaLimitUsd);
  return resolved;
}

export type PricingCallRowInput = UsageTokenQuantities &
  PricingEvaluationContext & {
    model: string;
  };

export function buildModelPricingResolutions(
  rowsByModel: ReadonlyMap<string, UsageTokenQuantities>,
  config?: UsagePricingConfig,
  quotaLimitUsd?: number,
  callRows?: readonly PricingCallRowInput[],
  pricingSession?: PricingResolverSession,
  precomputedCosts?: readonly EvaluatedRowCost[],
): ModelPricingResolution[] {
  const session = pricingSession ?? createPricingResolverSession(config);
  const accByModel = new Map<
    string,
    {
      cost: UsageCostBreakdown;
      matchedRuleSet: Set<string>;
      ruleStats: Map<string, { calls: number; listCost: number }>;
      modelCallCount: number;
    }
  >();

  if (callRows) {
    for (let i = 0; i < callRows.length; i += 1) {
      const row = callRows[i]!;
      if (!rowsByModel.has(row.model)) continue;
      let acc = accByModel.get(row.model);
      if (!acc) {
        acc = {
          cost: createEmptyCostBreakdown(quotaLimitUsd),
          matchedRuleSet: new Set<string>(),
          ruleStats: new Map<string, { calls: number; listCost: number }>(),
          modelCallCount: 0,
        };
        accByModel.set(row.model, acc);
      }
      const matchCount = ruleMatches(row);
      acc.modelCallCount += matchCount;
      const evaluated = precomputedCosts?.[i] ?? evaluateRowCost(session.resolve(row.model, row), row);
      addEvaluatedRowCostToBreakdown(acc.cost, evaluated);
      for (const id of evaluated.resolved.matched_rule_ids) {
        acc.matchedRuleSet.add(id);
        const stat = acc.ruleStats.get(id) ?? { calls: 0, listCost: 0 };
        stat.calls += matchCount;
        stat.listCost += evaluated.listCost;
        acc.ruleStats.set(id, stat);
      }
    }
  }

  const resolutions: ModelPricingResolution[] = [];
  for (const [rawModel, tokens] of rowsByModel.entries()) {
    const baseResolved = session.resolve(rawModel);
    let cost: UsageCostBreakdown;
    let matchedRuleSet: Set<string>;
    let ruleStats: Map<string, { calls: number; listCost: number }>;
    let modelCallCount: number;

    if (callRows) {
      const acc = accByModel.get(rawModel);
      if (acc) {
        cost = acc.cost;
        finalizeBreakdownQuota(cost, quotaLimitUsd);
        matchedRuleSet = acc.matchedRuleSet;
        ruleStats = acc.ruleStats;
        modelCallCount = acc.modelCallCount;
      } else {
        cost = createEmptyCostBreakdown(quotaLimitUsd);
        matchedRuleSet = new Set<string>();
        ruleStats = new Map();
        modelCallCount = 0;
      }
    } else {
      cost = createEmptyCostBreakdown(quotaLimitUsd);
      matchedRuleSet = new Set<string>();
      ruleStats = new Map();
      modelCallCount = 1;
      addEvaluatedRowCostToBreakdown(cost, evaluateRowCost(baseResolved, tokens), quotaLimitUsd);
      for (const id of baseResolved.matched_rule_ids) {
        matchedRuleSet.add(id);
        ruleStats.set(id, { calls: 1, listCost: cost.list_cost_usd });
      }
    }

    const effectiveMultiplier = cost.list_cost_usd > 0 ? cost.adjusted_cost_usd / cost.list_cost_usd : null;
    const matchedRules = [...matchedRuleSet];
    const matchedRuleDetails: ModelMatchedRuleSummary[] = matchedRules.map((id) => {
      const stat = ruleStats.get(id) ?? { calls: 0, listCost: 0 };
      const costShare =
        cost.list_cost_usd > 0
          ? Math.min(1, Math.max(0, stat.listCost / cost.list_cost_usd))
          : modelCallCount > 0
            ? Math.min(1, Math.max(0, stat.calls / modelCallCount))
            : 0;
      return {
        id,
        matched_call_count: stat.calls,
        cost_share: costShare,
      };
    });
    resolutions.push({
      raw_model: baseResolved.raw_model,
      resolved_model: baseResolved.resolved_model,
      provider: baseResolved.provider,
      match_kind: baseResolved.match_kind,
      unit_prices: baseResolved.unit_prices,
      multipliers: baseResolved.multipliers,
      effective_multiplier: effectiveMultiplier,
      ...(matchedRules.length > 0 ? { matched_rules: matchedRules, matched_rule_details: matchedRuleDetails } : {}),
      input_tokens: tokens.input_tokens,
      cache_read_input_tokens: tokens.cache_read_input_tokens,
      cache_creation_input_tokens: tokens.cache_creation_input_tokens,
      output_tokens: tokens.non_reasoning_output_tokens,
      reasoning_output_tokens: tokens.reasoning_for_billing_tokens,
      total_tokens: tokens.total_tokens,
      list_cost_usd: cost.list_cost_usd,
      adjusted_cost_usd: cost.adjusted_cost_usd,
      quota_percent: quotaLimitUsd && quotaLimitUsd > 0 ? (cost.adjusted_cost_usd / quotaLimitUsd) * 100 : undefined,
    });
  }
  return resolutions.sort((left, right) => {
    if (right.adjusted_cost_usd !== left.adjusted_cost_usd) {
      return right.adjusted_cost_usd - left.adjusted_cost_usd;
    }
    if (right.total_tokens !== left.total_tokens) {
      return right.total_tokens - left.total_tokens;
    }
    return left.raw_model.localeCompare(right.raw_model);
  });
}

export function buildAppliedPricingRuleSummaries(
  callRows: readonly PricingCallRowInput[],
  config?: UsagePricingConfig,
  pricingSession?: PricingResolverSession,
  precomputedCosts?: readonly EvaluatedRowCost[],
): EffectivePricingRuleSummary[] {
  const session = pricingSession ?? createPricingResolverSession(config);
  const summaries = new Map<string, EffectivePricingRuleSummary>();
  for (const rule of session.rules) {
    summaries.set(rule.id, {
      id: rule.id,
      name: rule.name,
      origin: rule.origin,
      enabled: rule.enabled,
      ...(rule.match ? { match: rule.match } : {}),
      ...(rule.multiply !== undefined ? { multiply: rule.multiply } : {}),
      ...(rule.parts ? { parts: rule.parts } : {}),
      mode: rule.mode,
      matched_call_count: 0,
      matched_tokens: 0,
      list_cost_usd: 0,
      adjusted_cost_usd: 0,
    });
  }

  for (let i = 0; i < callRows.length; i += 1) {
    const row = callRows[i]!;
    const evaluated = precomputedCosts?.[i];
    const resolved = evaluated?.resolved ?? session.resolve(row.model, row);
    if (resolved.matched_rule_ids.length === 0) continue;
    const cost = evaluated ?? evaluateRowCost(resolved, row);
    const matches = ruleMatches(row);
    for (const id of resolved.matched_rule_ids) {
      const target = summaries.get(id);
      if (!target) continue;
      target.matched_call_count += matches;
      target.matched_tokens += row.total_tokens;
      target.list_cost_usd += cost.listCost;
      target.adjusted_cost_usd += cost.adjCost;
    }
  }

  return [...summaries.values()];
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
