/**
 * Role: Fast single-pass per-row cost calculation and shared per-invocation pricing resolver
 * session so breakdowns, rollups, diagnostics, and calendars evaluate each row's USD cost once.
 * Excludes pricing config parsing (usage-pricing-config.ts) and catalog matching (model-name-matching.ts).
 */

import type { ModelContextPriceTier, UsageCostBreakdown, UsagePricingConfig } from "@cchistory/domain";
import { observedCalls } from "./usage-precision.js";
import type { ResolvedModelPricing, UsageTokenQuantities } from "./usage-pricing.js";
import type { NormalizedPricingRule, PricingEvaluationContext } from "./usage-pricing-rules.js";

export interface EvaluatedRowCost {
  resolved: ResolvedModelPricing;
  priced: boolean;
  highContextTier: boolean;
  pricedCalls: number;
  totalTokens: number;
  inList: number;
  crList: number;
  cwList: number;
  outList: number;
  reasList: number;
  listCost: number;
  inAdj: number;
  crAdj: number;
  cwAdj: number;
  outAdj: number;
  reasAdj: number;
  adjCost: number;
  ruleAdjCost: number;
  ruleAdjTokens: number;
  cacheListSavings: number;
  cacheAdjSavings: number;
}

export interface PricingResolverSession {
  readonly config?: UsagePricingConfig;
  readonly rules: readonly NormalizedPricingRule[];
  resolve(rawModel: string, context?: PricingEvaluationContext): ResolvedModelPricing;
}

export function selectHighestContextTier(
  tiers: readonly ModelContextPriceTier[] | undefined,
  contextInputTokens: number | undefined,
): ModelContextPriceTier | undefined {
  if (contextInputTokens === undefined || !tiers || tiers.length === 0) return undefined;
  let best: ModelContextPriceTier | undefined;
  for (let i = 0; i < tiers.length; i += 1) {
    const item = tiers[i]!;
    if (contextInputTokens > item.above_input_tokens && (!best || item.above_input_tokens > best.above_input_tokens)) {
      best = item;
    }
  }
  return best;
}

/** Evaluate one call/aggregate row's list & adjusted cost components without allocating a full breakdown. */
export function evaluateRowCost(
  resolved: ResolvedModelPricing,
  tokens: UsageTokenQuantities,
): EvaluatedRowCost {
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

  let ruleAdjTokens = 0;
  if (useReportedCost || (partTokenSum === 0 && tokens.total_tokens > 0)) {
    if (Math.abs(m.model - 1) > 1e-9) ruleAdjTokens = tokens.total_tokens;
  } else {
    if (inAdjusted) ruleAdjTokens += tokens.input_tokens;
    if (crAdjusted) ruleAdjTokens += tokens.cache_read_input_tokens;
    if (cwAdjusted) ruleAdjTokens += tokens.cache_creation_input_tokens;
    if (outAdjusted) ruleAdjTokens += tokens.non_reasoning_output_tokens;
    if (reasonAdjusted) ruleAdjTokens += tokens.reasoning_for_billing_tokens;
    if (tokens.total_tokens > 0) ruleAdjTokens = Math.min(tokens.total_tokens, ruleAdjTokens);
  }

  if (useReportedCost) {
    const baseUsd = tokens.reported_cost_usd!;
    const modelFactor = m.model;
    const adjUsd = baseUsd * modelFactor;
    let inList = 0;
    let crList = 0;
    let cwList = 0;
    let outList = 0;
    let reasList = 0;
    let inAdj = 0;
    let crAdj = 0;
    let cwAdj = 0;
    let outAdj = 0;
    let reasAdj = 0;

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
        inList = baseUsd * (inW / wSum);
        crList = baseUsd * (crW / wSum);
        cwList = baseUsd * (cwW / wSum);
        outList = baseUsd * (outW / wSum);
        reasList = baseUsd * (reasW / wSum);
        inAdj = adjUsd * (inW / wSum);
        crAdj = adjUsd * (crW / wSum);
        cwAdj = adjUsd * (cwW / wSum);
        outAdj = adjUsd * (outW / wSum);
        reasAdj = adjUsd * (reasW / wSum);
      } else {
        inList = baseUsd;
        inAdj = adjUsd;
      }
    } else {
      inList = baseUsd;
      inAdj = adjUsd;
    }

    return {
      resolved,
      priced: true,
      highContextTier: false,
      pricedCalls: observedCalls(tokens),
      totalTokens: tokens.total_tokens,
      inList,
      crList,
      cwList,
      outList,
      reasList,
      listCost: baseUsd,
      inAdj,
      crAdj,
      cwAdj,
      outAdj,
      reasAdj,
      adjCost: adjUsd,
      ruleAdjCost: Math.abs(modelFactor - 1) > 1e-9 ? adjUsd : 0,
      ruleAdjTokens,
      cacheListSavings: 0,
      cacheAdjSavings: 0,
    };
  }

  if (!canPriceFromCatalog) {
    return {
      resolved,
      priced: false,
      highContextTier: false,
      pricedCalls: 0,
      totalTokens: tokens.total_tokens,
      inList: 0,
      crList: 0,
      cwList: 0,
      outList: 0,
      reasList: 0,
      listCost: 0,
      inAdj: 0,
      crAdj: 0,
      cwAdj: 0,
      outAdj: 0,
      reasAdj: 0,
      adjCost: 0,
      ruleAdjCost: 0,
      ruleAdjTokens,
      cacheListSavings: 0,
      cacheAdjSavings: 0,
    };
  }

  let prices = resolved.unit_prices!;
  let highContextTier = false;
  const activeTier = selectHighestContextTier(prices.context_tiers, tokens.context_input_tokens);
  if (activeTier) {
    prices = { ...prices, ...activeTier };
    highContextTier = true;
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
  const cwList =
    ((tokens.cache_creation_input_tokens - hourWrites) * cacheWriteRate + hourWrites * hourWriteRate) / 1_000_000;
  const outList = (tokens.non_reasoning_output_tokens / 1_000_000) * prices.output;
  const reasList = (tokens.reasoning_for_billing_tokens / 1_000_000) * reasoningRate;

  const inAdj = inList * inFactor;
  const crAdj = crList * crFactor;
  const cwAdj = cwList * cwFactor;
  const outAdj = outList * outFactor;
  const reasAdj = reasList * reasonFactor;

  const listCost = inList + crList + cwList + outList + reasList;
  const adjCost = inAdj + crAdj + cwAdj + outAdj + reasAdj;
  let ruleAdjCost = 0;
  if (inAdjusted) ruleAdjCost += inAdj;
  if (crAdjusted) ruleAdjCost += crAdj;
  if (cwAdjusted) ruleAdjCost += cwAdj;
  if (outAdjusted) ruleAdjCost += outAdj;
  if (reasonAdjusted) ruleAdjCost += reasAdj;

  const cacheReadMillions = tokens.cache_read_input_tokens / 1_000_000;
  const cacheListSavings = cacheReadMillions * Math.max(0, prices.input - cacheReadRate);
  const cacheAdjSavings = Math.max(
    0,
    cacheReadMillions * (prices.input * inFactor - cacheReadRate * crFactor),
  );

  return {
    resolved,
    priced: true,
    highContextTier,
    pricedCalls: observedCalls(tokens),
    totalTokens: tokens.total_tokens,
    inList,
    crList,
    cwList,
    outList,
    reasList,
    listCost,
    inAdj,
    crAdj,
    cwAdj,
    outAdj,
    reasAdj,
    adjCost,
    ruleAdjCost,
    ruleAdjTokens,
    cacheListSavings,
    cacheAdjSavings,
  };
}

export function addEvaluatedRowCostToBreakdown(
  target: UsageCostBreakdown,
  evaluated: EvaluatedRowCost,
  quotaLimitUsd?: number,
): void {
  target.rule_adjusted_tokens = (target.rule_adjusted_tokens ?? 0) + evaluated.ruleAdjTokens;

  if (!evaluated.priced) {
    target.unpriced_tokens += evaluated.totalTokens;
    if (!target.unpriced_models.includes(evaluated.resolved.raw_model)) {
      target.unpriced_models.push(evaluated.resolved.raw_model);
    }
    return;
  }

  target.input_list_cost_usd += evaluated.inList;
  target.cache_read_list_cost_usd += evaluated.crList;
  target.cache_write_list_cost_usd += evaluated.cwList;
  target.output_list_cost_usd += evaluated.outList;
  target.reasoning_list_cost_usd += evaluated.reasList;
  target.list_cost_usd += evaluated.listCost;

  target.input_adjusted_cost_usd += evaluated.inAdj;
  target.cache_read_adjusted_cost_usd += evaluated.crAdj;
  target.cache_write_adjusted_cost_usd += evaluated.cwAdj;
  target.output_adjusted_cost_usd += evaluated.outAdj;
  target.reasoning_adjusted_cost_usd += evaluated.reasAdj;
  target.adjusted_cost_usd += evaluated.adjCost;
  target.rule_adjusted_cost_usd = (target.rule_adjusted_cost_usd ?? 0) + evaluated.ruleAdjCost;

  target.cache_list_savings_usd = (target.cache_list_savings_usd ?? 0) + evaluated.cacheListSavings;
  target.cache_adjusted_savings_usd = (target.cache_adjusted_savings_usd ?? 0) + evaluated.cacheAdjSavings;
  target.priced_call_count = (target.priced_call_count ?? 0) + evaluated.pricedCalls;
  if (evaluated.highContextTier) {
    target.high_context_call_count = (target.high_context_call_count ?? 0) + 1;
    target.high_context_adjusted_cost_usd = (target.high_context_adjusted_cost_usd ?? 0) + evaluated.adjCost;
  }

  target.priced_tokens += evaluated.totalTokens;
  if (quotaLimitUsd && quotaLimitUsd > 0) {
    target.quota_limit_usd = quotaLimitUsd;
    target.quota_percent = (target.adjusted_cost_usd / quotaLimitUsd) * 100;
  }
}

export function finalizeBreakdownQuota(target: UsageCostBreakdown, quotaLimitUsd?: number): void {
  if (quotaLimitUsd && quotaLimitUsd > 0) {
    target.quota_limit_usd = quotaLimitUsd;
    target.quota_percent = (target.adjusted_cost_usd / quotaLimitUsd) * 100;
  }
}
