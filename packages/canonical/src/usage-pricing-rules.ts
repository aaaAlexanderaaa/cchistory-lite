/**
 * Role: Built-in platform/model quota rules, conditional rule matching/combining,
 * shorthand scope parsing (`source:role=factor`), and human-readable rule formatting.
 * Excludes raw pricing file I/O, model catalog lookup (model-name-matching.ts), and aggregation.
 */

import type {
  NormalizedModelCostMultipliers,
  PricingRule,
  PricingRuleMatch,
  PricingRuleMode,
  PricingRuleOrigin,
  SessionExecutionRole,
  SourcePlatform,
  TokenPartMultipliers,
  UsagePricingConfig,
} from "@cchistory/domain";

export interface PricingEvaluationContext {
  source_platform?: SourcePlatform | string;
  execution_role?: SessionExecutionRole;
  agent_name?: string;
}

export interface NormalizedPricingRule {
  id: string;
  name: string;
  enabled: boolean;
  origin: PricingRuleOrigin;
  match?: PricingRuleMatch;
  multiply?: number;
  parts?: TokenPartMultipliers;
  mode: PricingRuleMode;
}

export const BUILTIN_PRICING_RULES: readonly NormalizedPricingRule[] = [
  // Retired 2026-12-02: Antigravity fixed its default 4x subagent/custom-agent multiplier.
  // Historical sessions can still opt in via `--multiplier antigravity:subagent,custom_agent=4`.
  // {
  //   id: "builtin:antigravity-agent-4x",
  //   name: "Antigravity subagent / custom agent 4x",
  //   enabled: true,
  //   origin: "builtin",
  //   match: { source: "antigravity", role: ["subagent", "custom_agent"] },
  //   multiply: 4,
  //   mode: "multiply",
  // },
  {
    id: "builtin:codex-gpt-6.1-sol-cache-read",
    name: "Codex gpt-6.1-sol cache read 1.5x",
    enabled: true,
    origin: "builtin",
    match: { source: "codex", model: "gpt-6.1-sol" },
    parts: { cache_read: 1.5 },
    mode: "multiply",
  },
  {
    id: "builtin:codex-gpt-6-cache-read",
    name: "Codex gpt-6-astra / gpt-6.2-* cache read 2x",
    enabled: true,
    origin: "builtin",
    match: { source: "codex", model: ["gpt-6-astra", "gpt-6.2-*"] },
    parts: { cache_read: 2 },
    mode: "multiply",
  },
];

const BUILTIN_RULE_BY_ID = new Map(BUILTIN_PRICING_RULES.map((rule) => [rule.id, rule]));

const KNOWN_SOURCE_PLATFORMS = new Set<string>([
  "codex",
  "claude_code",
  "factory_droid",
  "amp",
  "cursor",
  "antigravity",
  "openclaw",
  "opencode",
  "chatgpt",
  "claude_web",
  "gemini",
  "lobechat",
  "codebuddy",
  "accio",
  "zcode",
  "kimi",
  "cursor_agent",
  "grok",
  "grok_bot",
  "deepseek_harness",
  "hermes",
  "pi",
  "oh_my_pi",
  "cline",
  "roo_code",
  "other",
]);

const SOURCE_ALIASES: Readonly<Record<string, SourcePlatform>> = {
  agy: "antigravity",
  "google-antigravity": "antigravity",
  google_antigravity: "antigravity",
  claude: "claude_code",
  "claude-code": "claude_code",
  "codex-cli": "codex",
  droid: "factory_droid",
  "factory-droid": "factory_droid",
  "cursor-agent": "cursor_agent",
  "grok-bot": "grok_bot",
  dsh: "deepseek_harness",
  "deepseek-harness": "deepseek_harness",
  omp: "oh_my_pi",
  "oh-my-pi": "oh_my_pi",
  roo: "roo_code",
  roocode: "roo_code",
  "roo-code": "roo_code",
  "roo-cline": "roo_code",
  "claude-web": "claude_web",
};

const ROLE_ALIASES: Readonly<Record<string, SessionExecutionRole>> = {
  main: "main",
  sub: "subagent",
  subagent: "subagent",
  subagents: "subagent",
  custom: "custom_agent",
  custom_agent: "custom_agent",
  "custom-agent": "custom_agent",
};

const PART_FIELDS = ["input", "cache_read", "cache_write", "output", "reasoning"] as const;

export function normalizeSourcePlatformToken(raw: string): SourcePlatform | undefined {
  const key = raw.trim().toLowerCase();
  if (!key) return undefined;
  if (SOURCE_ALIASES[key]) return SOURCE_ALIASES[key];
  const underscored = key.replace(/-/gu, "_");
  if (KNOWN_SOURCE_PLATFORMS.has(underscored)) return underscored as SourcePlatform;
  return undefined;
}

export function normalizeRoleToken(raw: string): SessionExecutionRole | undefined {
  const key = raw.trim().toLowerCase();
  return ROLE_ALIASES[key];
}

export function resolveEffectivePricingRules(config?: UsagePricingConfig): NormalizedPricingRule[] {
  const builtinEnabled = config?.use_builtin_rules !== false;
  const result: NormalizedPricingRule[] = BUILTIN_PRICING_RULES.map((rule) => ({
    ...rule,
    enabled: builtinEnabled,
    match: rule.match ? cloneMatch(rule.match) : undefined,
    parts: rule.parts ? { ...rule.parts } : undefined,
  }));
  const indexById = new Map<string, number>(result.map((rule, idx) => [rule.id, idx]));

  let generatedSeq = 1;
  for (const rawRule of config?.rules ?? []) {
    const id = rawRule.id?.trim();
    if (id && indexById.has(id)) {
      const idx = indexById.get(id)!;
      const base = result[idx]!;
      const mergedParts = mergeParts(base.parts, rawRule.parts);
      result[idx] = {
        ...base,
        name: rawRule.name?.trim() || base.name,
        enabled: typeof rawRule.enabled === "boolean" ? rawRule.enabled : base.enabled,
        match: rawRule.match ? cloneMatch(rawRule.match) : base.match,
        multiply: isFiniteNonNegative(rawRule.multiply) ? rawRule.multiply : base.multiply,
        ...(mergedParts ? { parts: mergedParts } : {}),
        mode: rawRule.mode === "override" || rawRule.mode === "multiply" ? rawRule.mode : base.mode,
      };
      continue;
    }

    let nextId = id || `rule:${generatedSeq++}`;
    while (indexById.has(nextId)) {
      nextId = `rule:${generatedSeq++}`;
    }
    const normalizedParts = sanitizeParts(rawRule.parts);
    const normalized: NormalizedPricingRule = {
      id: nextId,
      name: rawRule.name?.trim() || buildDefaultRuleName(rawRule.match, rawRule.multiply, normalizedParts),
      enabled: rawRule.enabled !== false,
      origin: rawRule.origin ?? "config",
      ...(rawRule.match ? { match: cloneMatch(rawRule.match) } : {}),
      ...(isFiniteNonNegative(rawRule.multiply) ? { multiply: rawRule.multiply } : {}),
      ...(normalizedParts ? { parts: normalizedParts } : {}),
      mode: rawRule.mode === "override" ? "override" : "multiply",
    };
    indexById.set(nextId, result.length);
    result.push(normalized);
  }

  return result;
}

export function applyPricingRules(options: {
  baseMultipliers: NormalizedModelCostMultipliers;
  rules: readonly NormalizedPricingRule[];
  rawModel: string;
  resolvedModel?: string;
  aliasKey?: string;
  context?: PricingEvaluationContext;
}): { multipliers: NormalizedModelCostMultipliers; matchedRuleIds: string[] } {
  const multipliers: NormalizedModelCostMultipliers = { ...options.baseMultipliers };
  const matchedOrder: string[] = [];
  const modelContributors = new Set<string>();
  const partContributors: Record<(typeof PART_FIELDS)[number], Set<string>> = {
    input: new Set<string>(),
    cache_read: new Set<string>(),
    cache_write: new Set<string>(),
    output: new Set<string>(),
    reasoning: new Set<string>(),
  };

  for (const rule of options.rules) {
    if (!rule.enabled) continue;
    if (!ruleMatches(rule.match, options.rawModel, options.resolvedModel, options.aliasKey, options.context)) {
      continue;
    }
    matchedOrder.push(rule.id);
    if (rule.mode === "override") {
      if (isFiniteNonNegative(rule.multiply)) {
        multipliers.model = rule.multiply;
        modelContributors.clear();
        modelContributors.add(rule.id);
      }
      if (rule.parts) {
        for (const field of PART_FIELDS) {
          const val = rule.parts[field];
          if (isFiniteNonNegative(val)) {
            multipliers[field] = val;
            partContributors[field].clear();
            partContributors[field].add(rule.id);
          }
        }
      }
    } else {
      if (isFiniteNonNegative(rule.multiply)) {
        multipliers.model *= rule.multiply;
        modelContributors.add(rule.id);
      }
      if (rule.parts) {
        for (const field of PART_FIELDS) {
          const val = rule.parts[field];
          if (isFiniteNonNegative(val)) {
            multipliers[field] *= val;
            partContributors[field].add(rule.id);
          }
        }
      }
    }
  }

  const activeContributors = new Set<string>(modelContributors);
  for (const field of PART_FIELDS) {
    for (const id of partContributors[field]) {
      activeContributors.add(id);
    }
  }
  const matchedRuleIds = matchedOrder.filter((id) => activeContributors.has(id));

  return { multipliers, matchedRuleIds };
}

export function ruleMatches(
  match: PricingRuleMatch | undefined,
  rawModel: string,
  resolvedModel: string | undefined,
  aliasKey: string | undefined,
  context: PricingEvaluationContext | undefined,
): boolean {
  if (!match) return true;

  if (match.source !== undefined) {
    const actualSource = context?.source_platform ? normalizeSourceForMatch(context.source_platform) : undefined;
    if (!actualSource) return false;
    const expectedSources = toStringArray(match.source).map(normalizeSourceForMatch);
    if (expectedSources.length > 0 && !expectedSources.some((pattern) => matchesWildcard(actualSource, pattern))) {
      return false;
    }
  }

  if (match.role !== undefined) {
    const actualRole = context?.execution_role;
    if (!actualRole) return false;
    const expectedRoles = toStringArray(match.role)
      .map((entry) => normalizeRoleToken(entry) ?? entry.trim().toLowerCase());
    if (expectedRoles.length > 0 && !expectedRoles.includes(actualRole)) {
      return false;
    }
  }

  if (match.agent !== undefined) {
    const actualAgent = context?.agent_name?.trim().toLowerCase();
    if (!actualAgent) return false;
    const expectedAgents = toStringArray(match.agent).map((entry) => entry.trim().toLowerCase());
    if (expectedAgents.length > 0 && !expectedAgents.some((pattern) => matchesWildcard(actualAgent, pattern))) {
      return false;
    }
  }

  if (match.model !== undefined) {
    const expectedModels = toStringArray(match.model).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
    if (expectedModels.length > 0) {
      const candidates = collectModelCandidates(rawModel, resolvedModel, aliasKey);
      if (!expectedModels.some((pattern) => matchesModelPattern(candidates, pattern))) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Parse a compact CLI or TUI multiplier rule expression:
 * - `<factor>` -> global multiplier
 * - `<model>=<factor>` -> model rule (supports `*` wildcards)
 * - `<source>:<role>=<factor>` -> e.g. `antigravity:subagent=4` or `antigravity:subagent,custom_agent=4`
 * - `<source>:<model>=<factor>` -> e.g. `codex:gpt-6.2-*=2`
 * - `<source>:<role>:<model>=<factor>` -> combined rule
 * - `<role>=<factor>` -> e.g. `subagent=4`
 */
export function parseMultiplierRuleSpec(
  raw: string,
  field: "multiply" | "cache_read" | "cache_write" = "multiply",
  origin: PricingRuleOrigin = "cli",
): PricingRule {
  const trimmed = raw.trim();
  const eqIndex = trimmed.lastIndexOf("=");
  if (eqIndex === -1) {
    const factor = Number(trimmed);
    if (!isFiniteNonNegative(factor)) {
      throw new Error(`Expected <number> or <scope>=<number> (>= 0); received ${JSON.stringify(raw)}.`);
    }
    return buildShorthandRule(undefined, field, factor, origin);
  }

  const scopeRaw = trimmed.slice(0, eqIndex).trim();
  const valueRaw = trimmed.slice(eqIndex + 1).trim();
  const factor = Number(valueRaw);
  if (!scopeRaw || !isFiniteNonNegative(factor)) {
    throw new Error(`Expected <scope>=<number> (>= 0); received ${JSON.stringify(raw)}.`);
  }

  const lower = scopeRaw.toLowerCase();
  if (lower === "default" || lower === "*" || lower === "all") {
    return buildShorthandRule(undefined, field, factor, origin);
  }

  const match = parseRuleScopeToken(scopeRaw);
  return buildShorthandRule(match, field, factor, origin);
}

export function parseRuleScopeToken(scopeRaw: string): PricingRuleMatch {
  const parts = scopeRaw.split(":").map((part) => part.trim());
  const firstSource = parts.length >= 2 ? normalizeSourcePlatformToken(parts[0]!) : undefined;

  if (firstSource) {
    if (parts.length === 2) {
      const roles = parseRoleList(parts[1]!);
      if (roles) {
        return { source: firstSource, role: roles.length === 1 ? roles[0]! : roles };
      }
      const models = parseModelList(parts[1]!);
      return { source: firstSource, model: models.length === 1 ? models[0]! : models };
    }
    if (parts.length >= 3) {
      const roles = parseRoleList(parts[1]!);
      const rest = parts.slice(2).join(":");
      if (roles && rest) {
        const models = parseModelList(rest);
        return {
          source: firstSource,
          role: roles.length === 1 ? roles[0]! : roles,
          model: models.length === 1 ? models[0]! : models,
        };
      }
      const combinedModel = parts.slice(1).join(":");
      return { source: firstSource, model: combinedModel };
    }
  }

  if (parts.length === 2) {
    const roles = parseRoleList(parts[0]!);
    if (roles && parts[1]) {
      const models = parseModelList(parts[1]);
      return {
        role: roles.length === 1 ? roles[0]! : roles,
        model: models.length === 1 ? models[0]! : models,
      };
    }
  }

  if (parts.length === 1) {
    const roles = parseRoleList(scopeRaw);
    if (roles) {
      return { role: roles.length === 1 ? roles[0]! : roles };
    }
  }

  const models = parseModelList(scopeRaw);
  return { model: models.length === 1 ? models[0]! : models };
}

export function formatPricingRuleMatch(match?: PricingRuleMatch): string {
  if (!match) return "all calls";
  const segments: string[] = [];
  if (match.source !== undefined) {
    const list = toStringArray(match.source);
    if (list.length > 0) segments.push(list.join(","));
  }
  if (match.role !== undefined) {
    const list = toStringArray(match.role).map((r) =>
      r === "subagent" ? "sub" : r === "custom_agent" ? "custom" : r,
    );
    if (list.length > 0) segments.push(list.join("/"));
  }
  if (match.agent !== undefined) {
    const list = toStringArray(match.agent);
    if (list.length > 0) segments.push(`agent:${list.join(",")}`);
  }
  if (match.model !== undefined) {
    const list = toStringArray(match.model);
    if (list.length > 0) segments.push(list.join(","));
  }
  return segments.length > 0 ? segments.join(" · ") : "all calls";
}

export function formatPricingRuleEffect(rule: Pick<PricingRule, "multiply" | "parts" | "mode">): string {
  const op = rule.mode === "override" ? "=" : "×";
  const chunks: string[] = [];
  if (isFiniteNonNegative(rule.multiply)) {
    chunks.push(`${op}${formatFactor(rule.multiply)}`);
  }
  if (rule.parts) {
    const labels: Array<[keyof TokenPartMultipliers, string]> = [
      ["input", "In"],
      ["cache_read", "CR"],
      ["cache_write", "CW"],
      ["output", "Out"],
      ["reasoning", "R"],
    ];
    for (const [key, label] of labels) {
      const val = rule.parts[key];
      if (isFiniteNonNegative(val)) {
        chunks.push(`${label}${op}${formatFactor(val)}`);
      }
    }
  }
  return chunks.length > 0 ? chunks.join(" ") : "×1";
}

export function isBuiltinRuleModified(rule: NormalizedPricingRule, builtinEnabled = true): boolean {
  const builtin = BUILTIN_RULE_BY_ID.get(rule.id);
  if (!builtin) return true;
  if (rule.enabled !== builtinEnabled) return true;
  if (rule.multiply !== builtin.multiply) return true;
  if (rule.mode !== builtin.mode) return true;
  if (JSON.stringify(rule.parts ?? {}) !== JSON.stringify(builtin.parts ?? {})) return true;
  if (JSON.stringify(rule.match ?? {}) !== JSON.stringify(builtin.match ?? {})) return true;
  return false;
}

export function getBuiltinRuleById(id: string): NormalizedPricingRule | undefined {
  return BUILTIN_RULE_BY_ID.get(id);
}

function buildShorthandRule(
  match: PricingRuleMatch | undefined,
  field: "multiply" | "cache_read" | "cache_write",
  factor: number,
  origin: PricingRuleOrigin,
): PricingRule {
  const parts = field === "multiply" ? undefined : { [field]: factor };
  const multiply = field === "multiply" ? factor : undefined;
  return {
    name: buildDefaultRuleName(match, multiply, parts),
    enabled: true,
    origin,
    ...(match ? { match } : {}),
    ...(multiply !== undefined ? { multiply } : {}),
    ...(parts ? { parts } : {}),
    mode: "multiply",
  };
}

function buildDefaultRuleName(
  match: PricingRuleMatch | undefined,
  multiply: number | undefined,
  parts: TokenPartMultipliers | undefined,
): string {
  const scope = formatPricingRuleMatch(match);
  const effect = formatPricingRuleEffect({ multiply, parts, mode: "multiply" });
  return `${scope} ${effect}`;
}

function parseRoleList(raw: string): SessionExecutionRole[] | undefined {
  const tokens = raw.split(",").map((part) => part.trim()).filter(Boolean);
  if (tokens.length === 0) return undefined;
  const resolved: SessionExecutionRole[] = [];
  for (const token of tokens) {
    const role = normalizeRoleToken(token);
    if (!role) return undefined;
    if (!resolved.includes(role)) resolved.push(role);
  }
  return resolved;
}

function parseModelList(raw: string): string[] {
  return raw.split(",").map((part) => part.trim()).filter(Boolean);
}

function normalizeSourceForMatch(raw: string): string {
  return normalizeSourcePlatformToken(raw) ?? raw.trim().toLowerCase().replace(/-/gu, "_");
}

function collectModelCandidates(rawModel: string, resolvedModel?: string, aliasKey?: string): string[] {
  const set = new Set<string>();
  const add = (value: string | undefined) => {
    const trimmed = value?.trim().toLowerCase();
    if (!trimmed) return;
    set.add(trimmed);
    const slash = trimmed.lastIndexOf("/");
    if (slash >= 0 && slash + 1 < trimmed.length) {
      set.add(trimmed.slice(slash + 1));
    }
  };
  add(rawModel);
  add(resolvedModel);
  add(aliasKey);
  return [...set];
}

function matchesModelPattern(candidates: readonly string[], pattern: string): boolean {
  const normalizedPattern = normalizeModelSpelling(pattern);
  for (const candidate of candidates) {
    if (matchesWildcard(candidate, pattern)) return true;
    if (matchesWildcard(normalizeModelSpelling(candidate), normalizedPattern)) return true;
  }
  return false;
}

function normalizeModelSpelling(value: string): string {
  return value.trim().toLowerCase().replace(/[.@_]/gu, "-");
}

function matchesWildcard(value: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return value === pattern;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*");
  return new RegExp(`^${escaped}$`, "iu").test(value);
}

function toStringArray(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  return value.map((entry) => entry.trim()).filter(Boolean);
}

function cloneMatch(match: PricingRuleMatch): PricingRuleMatch {
  const copy: PricingRuleMatch = {};
  if (match.source !== undefined) copy.source = Array.isArray(match.source) ? [...match.source] : match.source;
  if (match.role !== undefined) copy.role = Array.isArray(match.role) ? [...match.role] : match.role;
  if (match.model !== undefined) copy.model = Array.isArray(match.model) ? [...match.model] : match.model;
  if (match.agent !== undefined) copy.agent = Array.isArray(match.agent) ? [...match.agent] : match.agent;
  return copy;
}

function sanitizeParts(parts: TokenPartMultipliers | undefined): TokenPartMultipliers | undefined {
  if (!parts) return undefined;
  const cleaned: TokenPartMultipliers = {};
  for (const field of PART_FIELDS) {
    const val = parts[field];
    if (isFiniteNonNegative(val)) cleaned[field] = val;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function mergeParts(
  base: TokenPartMultipliers | undefined,
  incoming: TokenPartMultipliers | undefined,
): TokenPartMultipliers | undefined {
  if (!incoming) return base ? { ...base } : undefined;
  return sanitizeParts({ ...(base ?? {}), ...incoming });
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function formatFactor(value: number): string {
  return Number.isInteger(value) ? String(value) : Number(value.toFixed(3)).toString();
}
