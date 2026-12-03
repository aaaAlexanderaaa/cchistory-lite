/**
 * Role: Parsing, merging, and templating `cchistory-lite-pricing/v2` (plus legacy v1) and raw
 * `models.dev/api.json` pricing/rule/multiplier/quota configurations.
 * Excludes runtime cost calculation (usage-pricing.ts) and rule matching (usage-pricing-rules.ts).
 */

import type {
  ModelCatalogEntry,
  ModelContextPriceTier,
  ModelCostMultipliers,
  ModelPricingResolution,
  PricingRule,
  PricingRuleMatch,
  QuotaConfig,
  SessionExecutionRole,
  TokenPartMultipliers,
  UsagePricingConfig,
  UsageTimePreset,
} from "@cchistory/domain";
import {
  getBuiltinRuleById,
  isBuiltinRuleModified,
  normalizeRoleToken,
  resolveEffectivePricingRules,
} from "./usage-pricing-rules.js";

const MODELS_DEV_PROVIDER_PRIORITY = [
  "anthropic",
  "openai",
  "google",
  "google-vertex",
  "google-vertex-anthropic",
  "xai",
  "deepseek",
  "moonshotai",
  "zhipuai",
  "zai",
  "alibaba",
  "minimax",
  "mistral",
  "cohere",
  "opencode",
  "openrouter",
] as const;

export function mergeUsagePricingConfigs(
  ...configs: Array<UsagePricingConfig | undefined>
): UsagePricingConfig {
  const merged: UsagePricingConfig = {
    schema: "cchistory-lite-pricing/v2",
    aliases: {},
    catalog_overrides: {},
    multipliers: {},
    rules: [],
  };
  const ruleIndexById = new Map<string, number>();

  for (const config of configs) {
    if (!config) continue;
    if (config.timezone) merged.timezone = config.timezone;
    if (typeof config.use_builtin_rules === "boolean") {
      merged.use_builtin_rules = config.use_builtin_rules;
    }
    if (config.aliases) {
      for (const [raw, target] of Object.entries(config.aliases)) {
        const key = raw.trim().toLowerCase();
        const value = target.trim();
        if (key && value) merged.aliases![key] = value;
      }
    }
    if (config.catalog_overrides) {
      for (const [raw, entry] of Object.entries(config.catalog_overrides)) {
        const key = raw.trim().toLowerCase();
        if (key) merged.catalog_overrides![key] = entry;
      }
    }
    if (config.default_multipliers) {
      merged.default_multipliers = {
        ...merged.default_multipliers,
        ...config.default_multipliers,
      };
    }
    if (config.multipliers) {
      for (const [raw, mult] of Object.entries(config.multipliers)) {
        const key = raw.trim().toLowerCase();
        if (!key) continue;
        merged.multipliers![key] = { ...merged.multipliers![key], ...mult };
      }
    }
    if (config.rules) {
      for (const rule of config.rules) {
        const id = rule.id?.trim();
        if (id && ruleIndexById.has(id)) {
          const idx = ruleIndexById.get(id)!;
          const prev = merged.rules![idx]!;
          merged.rules![idx] = {
            ...prev,
            ...rule,
            ...(prev.parts || rule.parts ? { parts: { ...(prev.parts ?? {}), ...(rule.parts ?? {}) } } : {}),
            ...(rule.match ? { match: rule.match } : prev.match ? { match: prev.match } : {}),
          };
        } else {
          if (id) ruleIndexById.set(id, merged.rules!.length);
          merged.rules!.push({
            ...rule,
            ...(rule.parts ? { parts: { ...rule.parts } } : {}),
          });
        }
      }
    }
    if (config.quota) {
      merged.quota = { ...merged.quota, ...config.quota };
    }
  }
  return merged;
}

export function parseUsagePricingInput(raw: unknown): UsagePricingConfig {
  if (!isPlainObject(raw)) {
    throw new Error("Pricing config JSON must be an object.");
  }

  if (looksLikeModelsDevApi(raw)) {
    return {
      schema: "cchistory-lite-pricing/v2",
      catalog_overrides: extractCatalogOverridesFromModelsDev(raw),
    };
  }

  const schema =
    raw.schema === "cchistory-lite-pricing/v1"
      ? "cchistory-lite-pricing/v1"
      : "cchistory-lite-pricing/v2";
  const config: UsagePricingConfig = { schema };
  if (typeof raw.timezone === "string" && raw.timezone.trim()) {
    config.timezone = raw.timezone.trim();
  }
  if (typeof raw.use_builtin_rules === "boolean") {
    config.use_builtin_rules = raw.use_builtin_rules;
  }
  if (isPlainObject(raw.aliases)) {
    config.aliases = {};
    for (const [key, value] of Object.entries(raw.aliases)) {
      if (typeof value === "string" && key.trim() && value.trim()) {
        config.aliases[key.trim().toLowerCase()] = value.trim();
      }
    }
  }

  const catalogRaw = isPlainObject(raw.catalog_overrides)
    ? raw.catalog_overrides
    : isPlainObject(raw.prices)
      ? raw.prices
      : undefined;
  if (catalogRaw) {
    config.catalog_overrides = {};
    for (const [key, value] of Object.entries(catalogRaw)) {
      const parsed = parseCatalogEntry(key, value);
      if (parsed) config.catalog_overrides[key.trim().toLowerCase()] = parsed;
    }
  }

  if (isPlainObject(raw.default_multipliers)) {
    config.default_multipliers = parseMultiplierObject(raw.default_multipliers);
  }

  const multipliersRaw = isPlainObject(raw.multipliers)
    ? raw.multipliers
    : isPlainObject(raw.models)
      ? raw.models
      : undefined;
  if (multipliersRaw) {
    config.multipliers = {};
    for (const [key, value] of Object.entries(multipliersRaw)) {
      if (!key.trim()) continue;
      const lowerKey = key.trim().toLowerCase();
      if (isFiniteNonNegative(value)) {
        config.multipliers[lowerKey] = { model: value };
        continue;
      }
      if (!isPlainObject(value)) continue;
      if (typeof value.alias === "string" && value.alias.trim()) {
        config.aliases ??= {};
        config.aliases[lowerKey] = value.alias.trim();
      }
      if (isPlainObject(value.prices)) {
        const entry = parseCatalogEntry(key, { provider: "custom", prices: value.prices });
        if (entry) {
          config.catalog_overrides ??= {};
          config.catalog_overrides[lowerKey] = entry;
        }
      }
      const mult = parseMultiplierObject(value);
      if (Object.keys(mult).length > 0) {
        config.multipliers[lowerKey] = mult;
      }
    }
  }

  if (Array.isArray(raw.rules)) {
    const parsedRules: PricingRule[] = [];
    for (const entry of raw.rules) {
      const rule = parsePricingRuleObject(entry);
      if (rule) parsedRules.push(rule);
    }
    if (parsedRules.length > 0) {
      config.rules = parsedRules;
    }
  }

  if (isPlainObject(raw.quota)) {
    config.quota = parseQuotaObject(raw.quota);
  }

  return config;
}

export function resolveEffectiveQuotaLimitUsd(
  config: UsagePricingConfig | undefined,
  timePreset: UsageTimePreset = "all",
  explicitQuotaUsd?: number,
): number | undefined {
  if (typeof explicitQuotaUsd === "number" && Number.isFinite(explicitQuotaUsd) && explicitQuotaUsd > 0) {
    return explicitQuotaUsd;
  }
  const quota = config?.quota;
  if (!quota) return undefined;
  if (timePreset === "month" || timePreset === "30d") {
    return quota.monthly_usd ?? quota.custom_usd ?? quota.weekly_usd;
  }
  if (timePreset === "week" || timePreset === "7d") {
    return quota.weekly_usd ?? quota.custom_usd ?? quota.monthly_usd;
  }
  return quota.custom_usd ?? quota.weekly_usd ?? quota.monthly_usd;
}

export function buildPricingConfigTemplate(
  resolutions: readonly ModelPricingResolution[],
  config?: UsagePricingConfig,
  timezone?: string,
): UsagePricingConfig {
  const aliases: Record<string, string> = { ...(config?.aliases ?? {}) };
  for (const res of resolutions) {
    if (res.match_kind === "alias" && res.resolved_model && !aliases[res.raw_model.toLowerCase()]) {
      aliases[res.raw_model] = res.resolved_model;
    }
  }

  const builtinEnabled = config?.use_builtin_rules !== false;
  const effectiveRules = resolveEffectivePricingRules(config);
  const exportedRules: PricingRule[] = [];

  for (const rule of effectiveRules) {
    if (rule.origin === "builtin") {
      if (!isBuiltinRuleModified(rule, builtinEnabled)) continue;
      const builtin = getBuiltinRuleById(rule.id);
      const override: PricingRule = { id: rule.id };
      if (rule.enabled !== builtinEnabled) override.enabled = rule.enabled;
      if (rule.multiply !== builtin?.multiply && rule.multiply !== undefined) override.multiply = rule.multiply;
      if (JSON.stringify(rule.parts ?? {}) !== JSON.stringify(builtin?.parts ?? {}) && rule.parts) {
        override.parts = { ...rule.parts };
      }
      if (rule.mode !== builtin?.mode) override.mode = rule.mode;
      exportedRules.push(override);
      continue;
    }

    const cleanRule: PricingRule = {
      ...(rule.id ? { id: rule.id } : {}),
      ...(rule.name ? { name: rule.name } : {}),
      ...(!rule.enabled ? { enabled: false } : {}),
      ...(rule.match ? { match: rule.match } : {}),
      ...(rule.multiply !== undefined ? { multiply: rule.multiply } : {}),
      ...(rule.parts && Object.keys(rule.parts).length > 0 ? { parts: { ...rule.parts } } : {}),
      ...(rule.mode === "override" ? { mode: "override" } : {}),
    };
    exportedRules.push(cleanRule);
  }

  // Convert any non-default legacy per-model or global multipliers into clean v2 rules.
  if (config?.default_multipliers) {
    const legacyDefault = multiplierObjectToRule(undefined, config.default_multipliers);
    if (legacyDefault) exportedRules.push(legacyDefault);
  }
  if (config?.multipliers) {
    for (const [model, mult] of Object.entries(config.multipliers)) {
      const legacyModelRule = multiplierObjectToRule(model, mult);
      if (legacyModelRule) exportedRules.push(legacyModelRule);
    }
  }

  const template: UsagePricingConfig = {
    schema: "cchistory-lite-pricing/v2",
    ...(timezone ?? config?.timezone ? { timezone: timezone ?? config?.timezone } : {}),
    ...(config?.use_builtin_rules === false ? { use_builtin_rules: false } : {}),
    ...(config?.quota && Object.keys(config.quota).length > 0 ? { quota: config.quota } : {}),
    ...(Object.keys(aliases).length > 0 ? { aliases } : {}),
    ...(config?.catalog_overrides && Object.keys(config.catalog_overrides).length > 0
      ? { catalog_overrides: config.catalog_overrides }
      : {}),
    rules: exportedRules,
  };
  return template;
}

function multiplierObjectToRule(model: string | undefined, mult: ModelCostMultipliers): PricingRule | undefined {
  const multiply = isFiniteNonNegative(mult.model) && mult.model !== 1 ? mult.model : undefined;
  const parts: TokenPartMultipliers = {};
  for (const field of ["input", "cache_read", "cache_write", "output", "reasoning"] as const) {
    const val = mult[field];
    if (isFiniteNonNegative(val) && val !== 1) parts[field] = val;
  }
  const hasParts = Object.keys(parts).length > 0;
  if (multiply === undefined && !hasParts) return undefined;
  return {
    ...(model ? { match: { model } } : {}),
    ...(multiply !== undefined ? { multiply } : {}),
    ...(hasParts ? { parts } : {}),
  };
}

function parsePricingRuleObject(raw: unknown): PricingRule | undefined {
  if (!isPlainObject(raw)) return undefined;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : undefined;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined;
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : undefined;
  const mode = raw.mode === "override" ? "override" : raw.mode === "multiply" ? "multiply" : undefined;
  const multiply = asNonNeg(raw.multiply ?? raw.factor ?? raw.model);
  const parts = parsePartsObject(isPlainObject(raw.parts) ? raw.parts : undefined);
  const match = isPlainObject(raw.match) ? parseRuleMatchObject(raw.match) : undefined;

  if (!id && multiply === undefined && !parts && enabled === undefined) return undefined;
  return {
    ...(id ? { id } : {}),
    ...(name ? { name } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(match ? { match } : {}),
    ...(multiply !== undefined ? { multiply } : {}),
    ...(parts ? { parts } : {}),
    ...(mode ? { mode } : {}),
  };
}

function parseRuleMatchObject(raw: Record<string, unknown>): PricingRuleMatch | undefined {
  const match: PricingRuleMatch = {};
  const source = parseStringOrArray(raw.source ?? raw.platform);
  if (source) match.source = source;
  const rawRole = parseStringOrArray(raw.role);
  if (rawRole) {
    const normalizedRoles = (Array.isArray(rawRole) ? rawRole : [rawRole])
      .map((entry) => normalizeRoleToken(entry))
      .filter((entry): entry is SessionExecutionRole => entry !== undefined);
    if (normalizedRoles.length > 0) {
      match.role = normalizedRoles.length === 1 ? normalizedRoles[0]! : normalizedRoles;
    }
  }
  const model = parseStringOrArray(raw.model);
  if (model) match.model = model;
  const agent = parseStringOrArray(raw.agent ?? raw.agent_name);
  if (agent) match.agent = agent;
  return Object.keys(match).length > 0 ? match : undefined;
}

function parsePartsObject(raw: Record<string, unknown> | undefined): TokenPartMultipliers | undefined {
  if (!raw) return undefined;
  const parts: TokenPartMultipliers = {};
  for (const field of ["input", "cache_read", "cache_write", "output", "reasoning"] as const) {
    const val = asNonNeg(raw[field]);
    if (val !== undefined) parts[field] = val;
  }
  return Object.keys(parts).length > 0 ? parts : undefined;
}

function parseStringOrArray(raw: unknown): string | string[] | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(raw)) {
    const items = raw
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (items.length === 0) return undefined;
    return items.length === 1 ? items[0]! : items;
  }
  return undefined;
}

function looksLikeModelsDevApi(raw: Record<string, unknown>): boolean {
  for (const key of ["anthropic", "openai", "google", "openrouter"]) {
    const entry = raw[key];
    if (isPlainObject(entry) && isPlainObject(entry.models)) return true;
  }
  const values = Object.values(raw).slice(0, 5);
  return values.length > 0 && values.some((entry) => isPlainObject(entry) && isPlainObject(entry.models));
}

function extractCatalogOverridesFromModelsDev(rawApi: Record<string, unknown>): Record<string, ModelCatalogEntry> {
  const catalog: Record<string, ModelCatalogEntry> = {};
  const providers = [
    ...MODELS_DEV_PROVIDER_PRIORITY.filter((id) => Object.prototype.hasOwnProperty.call(rawApi, id)),
    ...Object.keys(rawApi).filter((id) => !MODELS_DEV_PROVIDER_PRIORITY.includes(id as never)),
  ];
  for (const providerId of providers) {
    const provider = rawApi[providerId];
    if (!isPlainObject(provider) || !isPlainObject(provider.models)) continue;
    for (const [modelKey, spec] of Object.entries(provider.models)) {
      if (!isPlainObject(spec) || !isPlainObject(spec.cost)) continue;
      const cost = spec.cost;
      if (typeof cost.input !== "number" && typeof cost.output !== "number") continue;
      const bareId = modelKey.includes("/") ? modelKey.split("/").at(-1)! : modelKey;
      const lower = bareId.toLowerCase();
      if (catalog[lower]) continue;
      catalog[lower] = {
        id: bareId,
        provider: providerId,
        prices: {
          input: asNonNeg(cost.input) ?? 0,
          output: asNonNeg(cost.output) ?? 0,
          ...(asNonNeg(cost.cache_read) !== undefined ? { cache_read: asNonNeg(cost.cache_read) } : {}),
          ...(asNonNeg(cost.cache_write_1h) !== undefined ? { cache_write_1h: asNonNeg(cost.cache_write_1h) } : {}),
          ...(asNonNeg(cost.cache_write) !== undefined ? { cache_write: asNonNeg(cost.cache_write) } : {}),
          ...(asNonNeg(cost.reasoning) !== undefined ? { reasoning: asNonNeg(cost.reasoning) } : {}),
          ...parseContextTiers(cost),
        },
      };
    }
  }
  return catalog;
}

function parseCatalogEntry(id: string, value: unknown): ModelCatalogEntry | undefined {
  if (!isPlainObject(value)) return undefined;
  const priceObj = isPlainObject(value.prices) ? value.prices : value;
  const input = asNonNeg(priceObj.input);
  const output = asNonNeg(priceObj.output);
  if (input === undefined && output === undefined) return undefined;
  return {
    id: typeof value.id === "string" && value.id.trim() ? value.id.trim() : id,
    provider: typeof value.provider === "string" && value.provider.trim() ? value.provider.trim() : "custom",
    prices: {
      input: input ?? 0,
      output: output ?? 0,
      ...(asNonNeg(priceObj.cache_read) !== undefined ? { cache_read: asNonNeg(priceObj.cache_read) } : {}),
      ...(asNonNeg(priceObj.cache_write_1h) !== undefined ? { cache_write_1h: asNonNeg(priceObj.cache_write_1h) } : {}),
      ...(asNonNeg(priceObj.cache_write) !== undefined ? { cache_write: asNonNeg(priceObj.cache_write) } : {}),
      ...(asNonNeg(priceObj.reasoning) !== undefined ? { reasoning: asNonNeg(priceObj.reasoning) } : {}),
      ...parseContextTiers(priceObj),
    },
  };
}

function parseContextTiers(raw: Record<string, unknown>): { context_tiers?: ModelContextPriceTier[] } {
  const tiers: ModelContextPriceTier[] = [];
  const entries = Array.isArray(raw.context_tiers) ? raw.context_tiers : Array.isArray(raw.tiers) ? raw.tiers : [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    const nativeTier = isPlainObject(entry.tier) && entry.tier.type === "context" ? entry.tier : undefined;
    const threshold = asNonNeg(entry.above_input_tokens ?? nativeTier?.size);
    if (threshold === undefined) continue;
    const tier: ModelContextPriceTier = { above_input_tokens: threshold };
    for (const field of ["input", "output", "cache_read", "cache_write", "cache_write_1h", "reasoning"] as const) {
      const rate = asNonNeg(entry[field]);
      if (rate !== undefined) tier[field] = rate;
    }
    if (Object.keys(tier).length > 1) tiers.push(tier);
  }
  return tiers.length ? { context_tiers: tiers.sort((a, b) => a.above_input_tokens - b.above_input_tokens) } : {};
}

function parseMultiplierObject(raw: Record<string, unknown>): ModelCostMultipliers {
  const result: ModelCostMultipliers = {};
  const model = asNonNeg(raw.model ?? raw.model_multiplier);
  const input = asNonNeg(raw.input ?? raw.input_multiplier);
  const cacheRead = asNonNeg(raw.cache_read ?? raw.cache_read_multiplier);
  const cacheWrite = asNonNeg(raw.cache_write ?? raw.cache_write_multiplier);
  const output = asNonNeg(raw.output ?? raw.output_multiplier);
  const reasoning = asNonNeg(raw.reasoning ?? raw.reasoning_multiplier);
  if (model !== undefined) result.model = model;
  if (input !== undefined) result.input = input;
  if (cacheRead !== undefined) result.cache_read = cacheRead;
  if (cacheWrite !== undefined) result.cache_write = cacheWrite;
  if (output !== undefined) result.output = output;
  if (reasoning !== undefined) result.reasoning = reasoning;
  return result;
}

function parseQuotaObject(raw: Record<string, unknown>): QuotaConfig {
  const quota: QuotaConfig = {};
  if (asNonNeg(raw.weekly_usd) !== undefined) quota.weekly_usd = asNonNeg(raw.weekly_usd);
  if (asNonNeg(raw.monthly_usd) !== undefined) quota.monthly_usd = asNonNeg(raw.monthly_usd);
  if (asNonNeg(raw.custom_usd) !== undefined) quota.custom_usd = asNonNeg(raw.custom_usd);
  if (raw.week_mode === "rolling_7d" || raw.week_mode === "iso_week" || raw.week_mode === "custom_reset") {
    quota.week_mode = raw.week_mode;
  }
  if (typeof raw.week_start_day === "number" && Number.isInteger(raw.week_start_day) && raw.week_start_day >= 0 && raw.week_start_day <= 6) {
    quota.week_start_day = raw.week_start_day;
  }
  if (typeof raw.week_reset_hour === "number" && Number.isInteger(raw.week_reset_hour) && raw.week_reset_hour >= 0 && raw.week_reset_hour <= 23) {
    quota.week_reset_hour = raw.week_reset_hour;
  }
  return quota;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function asNonNeg(value: unknown): number | undefined {
  return isFiniteNonNegative(value) ? value : undefined;
}
