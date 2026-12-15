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
  const m = resolved.multipliers;
  const inFactor = m.model * m.input;
  const crFactor = m.model * m.cache_read;
  const cwFactor = m.model * m.cache_write;
  const outFactor = m.model * m.output;
  const reasonFactor = m.model * m.reasoning;
  const inAdjusted = Math.abs(inFactor - 1) > 1e-9;
  const crAdjusted = Math.abs(crFactor - 1) > 1e-9;
  const cwAdjusted = Math.abs(cwFactor - 1) > 1e-9;
  const outAdjusted = Math.abs(outFactor - 1) > 1e-9;
  const reasonAdjusted = Math.abs(reasonFactor - 1) > 1e-9;

  const partTokenSum =
    tokens.input_tokens +
    tokens.cache_read_input_tokens +
    tokens.cache_creation_input_tokens +
    tokens.non_reasoning_output_tokens +
    tokens.reasoning_for_billing_tokens;
  const hasPositiveReportedCost =
    typeof tokens.reported_cost_usd === "number" &&
    Number.isFinite(tokens.reported_cost_usd) &&
    tokens.reported_cost_usd > 0;
  const isCostOnlyRow = partTokenSum === 0 && tokens.total_tokens === 0 && hasPositiveReportedCost;
  const hasComponentBreakdown = partTokenSum > 0 || (tokens.total_tokens === 0 && !isCostOnlyRow);
  const canPriceFromCatalog = Boolean(resolved.unit_prices) && hasComponentBreakdown;
  const hasAuthoritativeReportedCost =
    tokens.reported_cost_authoritative === true &&
    typeof tokens.reported_cost_usd === "number" &&
    Number.isFinite(tokens.reported_cost_usd) &&
    tokens.reported_cost_usd >= 0;
  const hasFallbackReportedCost = !canPriceFromCatalog && hasPositiveReportedCost;
  const useReportedCost = hasAuthoritativeReportedCost || hasFallbackReportedCost;

  let callRuleAdjTokens = 0;
  if (useReportedCost || (partTokenSum === 0 && tokens.total_tokens > 0)) {
    if (Math.abs(m.model - 1) > 1e-9) callRuleAdjTokens = tokens.total_tokens;
  } else {
    if (inAdjusted) callRuleAdjTokens += tokens.input_tokens;
    if (crAdjusted) callRuleAdjTokens += tokens.cache_read_input_tokens;
    if (cwAdjusted) callRuleAdjTokens += tokens.cache_creation_input_tokens;
    if (outAdjusted) callRuleAdjTokens += tokens.non_reasoning_output_tokens;
    if (reasonAdjusted) callRuleAdjTokens += tokens.reasoning_for_billing_tokens;
    if (tokens.total_tokens > 0) callRuleAdjTokens = Math.min(tokens.total_tokens, callRuleAdjTokens);
  }
  target.rule_adjusted_tokens = (target.rule_adjusted_tokens ?? 0) + callRuleAdjTokens;

  if (useReportedCost) {
    const baseUsd = tokens.reported_cost_usd!;
    const modelFactor = m.model;
    const adjUsd = baseUsd * modelFactor;
    if (partTokenSum > 0 && resolved.unit_prices) {
      const p = resolved.unit_prices;
      const crRate = p.cache_read ?? p.input;
      const cwRate = p.cache_write ?? p.input;
      const hw = Math.min(tokens.cache_creation_input_tokens, tokens.cache_creation_1h_input_tokens ?? 0);
      const hwRate = p.cache_write_1h ?? 2 * p.input;
      const reasRate = p.reasoning ?? p.output;
      const inW = tokens.input_tokens * p.input;
      const crW = tokens.cache_read_input_tokens * crRate;
      const cwW = (tokens.cache_creation_input_tokens - hw) * cwRate + hw * hwRate;
      const outW = tokens.non_reasoning_output_tokens * p.output;
      const reasW = tokens.reasoning_for_billing_tokens * reasRate;
      const wSum = inW + crW + cwW + outW + reasW;
      if (wSum > 0) {
        target.input_list_cost_usd += baseUsd * (inW / wSum);
        target.cache_read_list_cost_usd += baseUsd * (crW / wSum);
        target.cache_write_list_cost_usd += baseUsd * (cwW / wSum);
        target.output_list_cost_usd += baseUsd * (outW / wSum);
        target.reasoning_list_cost_usd += baseUsd * (reasW / wSum);
        target.input_adjusted_cost_usd += adjUsd * (inW / wSum);
        target.cache_read_adjusted_cost_usd += adjUsd * (crW / wSum);
        target.cache_write_adjusted_cost_usd += adjUsd * (cwW / wSum);
        target.output_adjusted_cost_usd += adjUsd * (outW / wSum);
        target.reasoning_adjusted_cost_usd += adjUsd * (reasW / wSum);
      } else {
        target.input_list_cost_usd += baseUsd;
        target.input_adjusted_cost_usd += adjUsd;
      }
    } else {
      target.input_list_cost_usd += baseUsd;
      target.input_adjusted_cost_usd += adjUsd;
    }
    target.list_cost_usd += baseUsd;
    target.adjusted_cost_usd += adjUsd;
    if (Math.abs(modelFactor - 1) > 1e-9) {
      target.rule_adjusted_cost_usd = (target.rule_adjusted_cost_usd ?? 0) + adjUsd;
    }
    target.priced_call_count = (target.priced_call_count ?? 0) + observedCalls(tokens);
    target.priced_tokens += tokens.total_tokens;
    if (quotaLimitUsd && quotaLimitUsd > 0) {
      target.quota_limit_usd = quotaLimitUsd;
      target.quota_percent = (target.adjusted_cost_usd / quotaLimitUsd) * 100;
    }
    return resolved;
  }

  if (!canPriceFromCatalog) {
    target.unpriced_tokens += tokens.total_tokens;
    if (!target.unpriced_models.includes(resolved.raw_model)) {
      target.unpriced_models.push(resolved.raw_model);
    }
    return resolved;
  }

  let prices = resolved.unit_prices!;
  let highContextTierApplied = false;
  let activeTier: import("@cchistory/domain").ModelContextPriceTier | undefined;
  if (tokens.context_input_tokens !== undefined) {
    const tier = prices.context_tiers?.filter(item => tokens.context_input_tokens! > item.above_input_tokens)
      .sort((left, right) => right.above_input_tokens - left.above_input_tokens)[0];
    if (tier) {
      activeTier = tier;
      prices = { ...prices, ...tier };
      highContextTierApplied = true;
    }
  }
  const cacheReadRate = prices.cache_read ?? prices.input;
  const cacheWriteRate = prices.cache_write ?? prices.input;
  const reasoningRate = prices.reasoning ?? prices.output;

  const inList = (tokens.input_tokens / 1_000_000) * prices.input;
  const crList = (tokens.cache_read_input_tokens / 1_000_000) * cacheReadRate;
  const hourWrites = Math.min(tokens.cache_creation_input_tokens, tokens.cache_creation_1h_input_tokens ?? 0);
  const hourWriteRate =
    activeTier?.cache_write_1h ??
    (activeTier?.input !== undefined ? 2 * prices.input : (prices.cache_write_1h ?? 2 * prices.input));
  const cwList = ((tokens.cache_creation_input_tokens - hourWrites) * cacheWriteRate + hourWrites * hourWriteRate) / 1_000_000;
  const outList = (tokens.non_reasoning_output_tokens / 1_000_000) * prices.output;
  const reasonList = (tokens.reasoning_for_billing_tokens / 1_000_000) * reasoningRate;

  const inAdj = inList * inFactor;
  const crAdj = crList * crFactor;
  const cwAdj = cwList * cwFactor;
  const outAdj = outList * outFactor;
  const reasonAdj = reasonList * reasonFactor;

  const callAdj = inAdj + crAdj + cwAdj + outAdj + reasonAdj;
  let callRuleAdjCost = 0;
  if (inAdjusted) callRuleAdjCost += inAdj;
  if (crAdjusted) callRuleAdjCost += crAdj;
  if (cwAdjusted) callRuleAdjCost += cwAdj;
  if (outAdjusted) callRuleAdjCost += outAdj;
  if (reasonAdjusted) callRuleAdjCost += reasonAdj;
  const cacheReadMillions = tokens.cache_read_input_tokens / 1_000_000;
  const cacheListSavings = cacheReadMillions * Math.max(0, prices.input - cacheReadRate);
  const cacheAdjSavings = Math.max(
    0,
    cacheReadMillions * (prices.input * inFactor - cacheReadRate * crFactor),
  );

  target.input_list_cost_usd += inList;
  target.cache_read_list_cost_usd += crList;
  target.cache_write_list_cost_usd += cwList;
  target.output_list_cost_usd += outList;
  target.reasoning_list_cost_usd += reasonList;
  target.list_cost_usd += inList + crList + cwList + outList + reasonList;

  target.input_adjusted_cost_usd += inAdj;
  target.cache_read_adjusted_cost_usd += crAdj;
  target.cache_write_adjusted_cost_usd += cwAdj;
  target.output_adjusted_cost_usd += outAdj;
  target.reasoning_adjusted_cost_usd += reasonAdj;
  target.adjusted_cost_usd += callAdj;
  target.rule_adjusted_cost_usd = (target.rule_adjusted_cost_usd ?? 0) + callRuleAdjCost;

  target.cache_list_savings_usd = (target.cache_list_savings_usd ?? 0) + cacheListSavings;
  target.cache_adjusted_savings_usd = (target.cache_adjusted_savings_usd ?? 0) + cacheAdjSavings;
  target.priced_call_count = (target.priced_call_count ?? 0) + observedCalls(tokens);
  if (highContextTierApplied) {
    target.high_context_call_count = (target.high_context_call_count ?? 0) + 1;
    target.high_context_adjusted_cost_usd = (target.high_context_adjusted_cost_usd ?? 0) + callAdj;
  }

  target.priced_tokens += tokens.total_tokens;
  if (quotaLimitUsd && quotaLimitUsd > 0) {
    target.quota_limit_usd = quotaLimitUsd;
    target.quota_percent = (target.adjusted_cost_usd / quotaLimitUsd) * 100;
  }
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
): ModelPricingResolution[] {
  const rules = resolveEffectivePricingRules(config);
  const resolvedCache = new Map<string, ResolvedModelPricing>();
  const resolveCached = (rawModel: string, context?: PricingEvaluationContext): ResolvedModelPricing => {
    const key = `${rawModel}\0${context?.source_platform ?? ""}\0${context?.execution_role ?? ""}\0${context?.agent_name ?? ""}`;
    let hit = resolvedCache.get(key);
    if (!hit) {
      hit = resolveModelPricing(rawModel, config, context, rules);
      resolvedCache.set(key, hit);
    }
    return hit;
  };

  const resolutions: ModelPricingResolution[] = [];
  for (const [rawModel, tokens] of rowsByModel.entries()) {
    const cost = createEmptyCostBreakdown(quotaLimitUsd);
    const baseResolved = resolveCached(rawModel);
    const matchedRuleSet = new Set<string>();
    const ruleStats = new Map<string, { calls: number; listCost: number }>();
    let modelCallCount = 0;
    if (callRows) {
      for (const row of callRows) {
        if (row.model !== rawModel) continue;
        modelCallCount += ruleMatches(row);
        const resolved = resolveCached(rawModel, row);
        const beforeList = cost.list_cost_usd;
        addResolvedModelUsageToCostBreakdown(cost, resolved, row, quotaLimitUsd);
        const rowList = cost.list_cost_usd - beforeList;
        for (const id of resolved.matched_rule_ids) {
          matchedRuleSet.add(id);
          const stat = ruleStats.get(id) ?? { calls: 0, listCost: 0 };
          stat.calls += ruleMatches(row);
          stat.listCost += rowList;
          ruleStats.set(id, stat);
        }
      }
    } else {
      modelCallCount = 1;
      addResolvedModelUsageToCostBreakdown(cost, baseResolved, tokens, quotaLimitUsd);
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
): EffectivePricingRuleSummary[] {
  const rules = resolveEffectivePricingRules(config);
  const summaries = new Map<string, EffectivePricingRuleSummary>();
  for (const rule of rules) {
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

  const resolvedCache = new Map<string, ResolvedModelPricing>();
  for (const row of callRows) {
    const key = `${row.model}\0${row.source_platform ?? ""}\0${row.execution_role ?? ""}\0${row.agent_name ?? ""}`;
    let resolved = resolvedCache.get(key);
    if (!resolved) {
      resolved = resolveModelPricing(row.model, config, row, rules);
      resolvedCache.set(key, resolved);
    }
    if (resolved.matched_rule_ids.length === 0) continue;
    const single = createEmptyCostBreakdown();
    addResolvedModelUsageToCostBreakdown(single, resolved, row);
    for (const id of resolved.matched_rule_ids) {
      const target = summaries.get(id);
      if (!target) continue;
      target.matched_call_count += ruleMatches(row);
      target.matched_tokens += row.total_tokens;
      target.list_cost_usd += single.list_cost_usd;
      target.adjusted_cost_usd += single.adjusted_cost_usd;
    }
  }

  return [...summaries.values()];
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
