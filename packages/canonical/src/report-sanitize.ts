/**
 * Role: Deterministic anonymization and privacy sanitization (stripping prompts,
 * session titles, local paths, and secrets) with bilingual (`zh`/`en`) labels
 * for `cchistory-lite-report/v1`.
 * Out of scope: Main report assembly (report.ts), narrative prose (report-narrative.ts),
 * and HTML/CLI rendering.
 */
import type {
  AgentExtensionKind,
  AgentInventoryReport,
  AgentStartupResolution,
  ReportAnomalyItem,
  ReportInventorySection,
  ReportInventoryStartupEntry,
  ReportLocale,
  UsageAnomaly,
  UsageCalendarColorBy,
  UsageCalendarSnapshot,
  UsageDigestMergeSummary,
} from "@cchistory/domain";
import { UNASSIGNED_PROJECT_KEY } from "./usage.js";

const MAX_REPORT_ANOMALIES = 12;

export class DeterministicAnonymizer {
  private readonly projectMap = new Map<string, string>();
  private readonly hostMap = new Map<string, string>();

  constructor(
    readonly enabled: boolean,
    readonly lang: ReportLocale = "zh",
  ) {}

  project(raw: string | undefined): string | undefined {
    if (!raw) return undefined;
    const trimmed = sanitizeLabel(raw);
    if (trimmed === "Unassigned" || trimmed === UNASSIGNED_PROJECT_KEY) {
      return this.lang === "zh" ? "未归属项目" : "Unassigned";
    }
    if (!this.enabled) return trimmed;
    const existing = this.projectMap.get(trimmed);
    if (existing) return existing;
    const prefix = this.lang === "zh" ? "项目" : "Project";
    const label = `${prefix} ${alphabetIndex(this.projectMap.size)}`;
    this.projectMap.set(trimmed, label);
    return label;
  }

  host(raw: string | undefined): string | undefined {
    if (!raw) return undefined;
    const trimmed = sanitizeLabel(raw);
    if (!this.enabled) return trimmed;
    const existing = this.hostMap.get(trimmed);
    if (existing) return existing;
    const prefix = this.lang === "zh" ? "主机" : "Host";
    const label = `${prefix} ${this.hostMap.size + 1}`;
    this.hostMap.set(trimmed, label);
    return label;
  }
}

export function localizeRoleLabel(rawKeyOrLabel: string, lang: ReportLocale): string {
  const sanitized = sanitizeLabel(rawKeyOrLabel);
  if (lang !== "zh") return sanitized;
  const lower = sanitized.toLowerCase();
  if (lower === "main") return "主会话";
  if (lower === "subagent") return "子代理";
  if (lower === "custom_agent" || lower === "custom agent") return "自定义代理";
  return sanitized;
}

export function localizeOtherLabel(rawLabel: string, lang: ReportLocale): string {
  if (lang !== "zh") return rawLabel;
  const match = /^other\s*(\(\d+\))?$/iu.exec(rawLabel.trim());
  if (match) return match[1] ? `其他 ${match[1]}` : "其他";
  return rawLabel;
}

export function sanitizeCalendars(
  calendars: Partial<Record<UsageCalendarColorBy, UsageCalendarSnapshot>>,
  anon: DeterministicAnonymizer,
): Partial<Record<UsageCalendarColorBy, UsageCalendarSnapshot>> {
  const result: Partial<Record<UsageCalendarColorBy, UsageCalendarSnapshot>> = {};
  for (const [colorBy, snapshot] of Object.entries(calendars) as Array<[UsageCalendarColorBy, UsageCalendarSnapshot | undefined]>) {
    if (!snapshot) continue;
    const mapEntry = (rawKey: string, rawLabel: string, isOther: boolean): { key: string; label: string } => {
      if (isOther) return { key: rawKey, label: localizeOtherLabel(rawLabel, anon.lang) };
      if (colorBy === "project") {
        const label = anon.project(rawLabel) ?? sanitizeLabel(rawLabel);
        const key = anon.enabled
          ? rawKey === UNASSIGNED_PROJECT_KEY
            ? UNASSIGNED_PROJECT_KEY
            : label
          : sanitizeLabel(rawKey);
        return { key, label };
      }
      if (colorBy === "host") {
        const label = anon.host(rawLabel) ?? sanitizeLabel(rawLabel);
        const key = anon.enabled ? label : sanitizeLabel(rawKey);
        return { key, label };
      }
      if (colorBy === "role") {
        return { key: sanitizeLabel(rawKey), label: localizeRoleLabel(rawLabel, anon.lang) };
      }
      return { key: sanitizeLabel(rawKey), label: sanitizeLabel(rawLabel) };
    };
    result[colorBy] = {
      ...snapshot,
      categories: snapshot.categories.map((cat) => {
        const mapped = mapEntry(cat.key, cat.label, cat.is_other);
        return { ...cat, key: mapped.key, label: mapped.label };
      }),
      days: snapshot.days.map((day) => ({
        ...day,
        top_categories: day.top_categories.map((slice) => {
          const isOther = slice.key === "__other__";
          const mapped = mapEntry(slice.key, slice.label, isOther);
          return { ...slice, key: mapped.key, label: mapped.label };
        }),
      })),
    };
  }
  return result;
}

/**
 * Strip session titles, raw paths, and command samples from anomalies so the
 * report carries only structured numeric diagnostics and sanitized labels.
 */
export function sanitizeAnomalies(
  anomalies: readonly UsageAnomaly[],
  anon: DeterministicAnonymizer,
): ReportAnomalyItem[] {
  return anomalies.slice(0, MAX_REPORT_ANOMALIES).map((item, idx) => {
    const rawProject = typeof item.evidence.project_label === "string" ? item.evidence.project_label : undefined;
    const projectLabel = rawProject ? anon.project(rawProject) : undefined;
    const model = typeof item.evidence.model === "string" ? sanitizeLabel(item.evidence.model) : undefined;
    const toolName = typeof item.evidence.tool_name === "string" ? sanitizeLabel(item.evidence.tool_name) : undefined;
    const kindLabel = formatAnomalyKind(item.kind, anon.lang);
    const suffix = [model, toolName, projectLabel].filter(Boolean).join(" · ");
    const headline = suffix ? `${kindLabel} · ${suffix}` : kindLabel;
    const detail = buildSafeAnomalyDetail(item, anon.lang);
    return {
      id: `anom-${idx + 1}`,
      kind: item.kind,
      severity: item.severity,
      headline,
      detail,
      ...(projectLabel ? { project_label: projectLabel } : {}),
      ...(item.timestamp ? { timestamp: item.timestamp.slice(0, 16).replace("T", " ") } : {}),
      ...(item.impact_usd !== undefined ? { impact_usd: roundUsd(item.impact_usd) } : {}),
      ...(item.impact_tokens !== undefined ? { impact_tokens: item.impact_tokens } : {}),
    };
  });
}

export function sanitizeInventory(
  report: AgentInventoryReport,
  startupResolutions?: readonly AgentStartupResolution[],
): ReportInventorySection {
  const extensionCounts: Record<AgentExtensionKind, number> = {
    skill: report.summary.skill_count,
    rule: report.summary.rule_count,
    subagent: report.summary.subagent_count,
    plugin: report.summary.plugin_count,
    hook: report.summary.hook_count,
  };
  const startupContexts: ReportInventoryStartupEntry[] = [];
  for (const res of startupResolutions ?? report.startup_contexts ?? []) {
    if ("supported" in res.native) continue;
    const { bytes, tokens } = extractStartupFootprint(res.native);
    if (bytes === 0 && tokens === 0 && res.files_read.length === 0) continue;
    startupContexts.push({
      client: res.client,
      display_name: res.display_name,
      estimated_tokens: tokens,
      instruction_bytes: bytes,
      file_count: res.files_read.length,
    });
  }
  return {
    window: report.activity.window,
    correlated: report.activity.correlated,
    installed_agent_count: report.summary.installed_agent_count,
    active_agent_count: report.summary.active_agent_count,
    mcp_server_count: report.summary.mcp_server_count,
    used_mcp_server_count: report.summary.used_mcp_server_count,
    unused_mcp_server_count: report.summary.unused_mcp_server_count,
    extension_counts: extensionCounts,
    agents: report.agents.map((entry) => ({
      client: entry.client,
      display_name: entry.display_name,
      installed: entry.installed,
      configured: entry.configured,
      active_in_window: entry.active_in_window,
      session_count: entry.session_count,
    })),
    mcp_servers: report.mcp_servers.map((entry) => ({
      server_id: sanitizeLabel(entry.server_id),
      client: entry.client,
      scope: entry.scope,
      transport: entry.transport,
      enabled: entry.enabled,
      used_in_window: entry.used_in_window,
      call_count: entry.call_count,
    })),
    unused_mcp_ids: report.unused_mcp_servers.map((entry) => ({
      server_id: sanitizeLabel(entry.server_id),
      client: entry.client,
      scope: entry.scope,
    })),
    startup_contexts: startupContexts,
  };
}

export function sanitizeDigestMerge(
  merge: UsageDigestMergeSummary,
  anon: DeterministicAnonymizer,
): UsageDigestMergeSummary {
  const replacements: Array<[string, string]> = [];
  const sourceWarningOriginals = new Set<string>();
  const registerReplacement = (raw: string | undefined, safe: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || !safe || trimmed === safe) return;
    replacements.push([trimmed, safe]);
  };

  const preparedSources = merge.sources.map((src) => {
    const { file_path: rawFilePath, ...rest } = src;
    const safeHost = anon.host(src.host_id) ?? sanitizeLabel(src.host_id);
    const safeOrigin = src.origin_label ? (anon.host(src.origin_label) ?? sanitizeLabel(src.origin_label)) : undefined;
    const isLocalLabel = src.label === `local (${src.host_id})`;
    const isHostOriginLabel = Boolean(src.origin_label && src.label === `${src.host_id} (${src.origin_label})`);
    let safeLabel: string;
    if (anon.enabled) {
      if (isLocalLabel) safeLabel = `local (${safeHost})`;
      else if (safeOrigin && safeOrigin !== safeHost) safeLabel = `${safeHost} (${safeOrigin})`;
      else safeLabel = safeHost;
    } else if (isLocalLabel) {
      safeLabel = `local (${safeHost})`;
    } else if (isHostOriginLabel && safeOrigin) {
      safeLabel = `${safeHost} (${safeOrigin})`;
    } else {
      safeLabel = sanitizeLabel(src.label);
    }

    registerReplacement(src.label, safeLabel);
    if (rawFilePath) registerReplacement(rawFilePath, basenameLabel(rawFilePath));
    if (src.origin_label && safeOrigin) registerReplacement(src.origin_label, safeOrigin);
    registerReplacement(src.host_id, safeHost);

    for (const warning of src.warnings) {
      sourceWarningOriginals.add(`${src.label}: ${warning}`);
    }
    return { rest, rawWarnings: src.warnings, safeLabel, safeHost, safeOrigin };
  });

  replacements.sort((a, b) => b[0].length - a[0].length);
  const sanitizeWarningText = (raw: string): string => {
    let text = raw.replace(/[\r\n\t]+/gu, " ").trim();
    for (const [from, to] of replacements) {
      if (text.includes(from)) text = text.split(from).join(to);
    }
    return stripInlineAbsolutePaths(text);
  };

  const sanitizedSources = preparedSources.map(({ rest, rawWarnings, safeLabel, safeHost, safeOrigin }) => ({
    ...rest,
    label: stripInlineAbsolutePaths(safeLabel),
    host_id: safeHost,
    ...(safeOrigin ? { origin_label: safeOrigin } : {}),
    warnings: rawWarnings.map((warning) => sanitizeWarningText(warning)),
  }));

  const rebuiltWarnings: string[] = [];
  for (const src of sanitizedSources) {
    for (const warning of src.warnings) {
      rebuiltWarnings.push(`${src.label}: ${warning}`);
    }
  }
  for (const rawWarning of merge.warnings) {
    if (sourceWarningOriginals.has(rawWarning)) continue;
    const cleaned = sanitizeWarningText(rawWarning);
    if (cleaned) rebuiltWarnings.push(cleaned);
  }

  return {
    ...merge,
    host_ids: merge.host_ids.map((host) => anon.host(host) ?? sanitizeLabel(host)),
    sources: sanitizedSources,
    warnings: rebuiltWarnings,
  };
}

function stripInlineAbsolutePaths(text: string): string {
  return text
    .replace(/(^|[\s(:,'"`])([A-Za-z]:[\\/][^\s):,'"`]+)/gu, (_, prefix: string, rawPath: string) => {
      return `${prefix}${basenameLabel(rawPath)}`;
    })
    .replace(
      /(^|[\s(:,'"`])(\/(?:Users|home|private|var|tmp|opt|etc|Volumes|mnt|root|srv|Library|Applications)\/[^\s):,'"`]+)/gu,
      (_, prefix: string, rawPath: string) => `${prefix}${basenameLabel(rawPath)}`,
    );
}

export function sanitizeLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "unknown";
  if (/^(?:\/|[A-Za-z]:[\\/])/u.test(trimmed)) {
    return basenameLabel(trimmed);
  }
  return trimmed.replace(/[\r\n\t]+/gu, " ").slice(0, 96);
}

export function basenameLabel(rawPath: string): string {
  const normalized = rawPath.replace(/\\/gu, "/").replace(/\/+$/u, "");
  const last = normalized.split("/").filter(Boolean).at(-1);
  return last ? last.slice(0, 96) : "workspace";
}

export function roundUsd(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 1_000_000) / 1_000_000 : 0;
}

export function formatCompactInt(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

function extractStartupFootprint(
  native: Exclude<AgentStartupResolution["native"], { supported: false }>,
): { bytes: number; tokens: number } {
  switch (native.client) {
    case "claude_code":
      return {
        bytes: native.startup_footprint.always_loaded_bytes,
        tokens: native.startup_footprint.always_loaded_estimated_tokens,
      };
    case "codex":
      return {
        bytes: native.startup_footprint.loaded_bytes,
        tokens: native.startup_footprint.estimated_tokens,
      };
    case "antigravity":
      return {
        bytes: native.startup_footprint.inlined_rules_bytes,
        tokens: native.startup_footprint.inlined_rules_estimated_tokens,
      };
    case "opencode":
    case "deepseek_harness":
      return {
        bytes: native.startup_footprint.instruction_bytes,
        tokens: native.startup_footprint.instruction_estimated_tokens,
      };
  }
}

function formatAnomalyKind(kind: UsageAnomaly["kind"], lang: ReportLocale): string {
  if (lang === "zh") {
    switch (kind) {
      case "cache_miss_cliff":
        return "缓存命中骤降";
      case "polling_loop":
        return "轮询重试循环";
      case "tool_error_loop":
        return "工具报错循环";
      case "context_bloat":
        return "上下文突增";
      case "subagent_fanout":
        return "子代理扇出开销";
      case "high_context_cliff":
        return "长上下文阶梯涨价";
      default:
        return kind;
    }
  }
  switch (kind) {
    case "cache_miss_cliff":
      return "Cache miss cliff";
    case "polling_loop":
      return "Polling retry loop";
    case "tool_error_loop":
      return "Tool error loop";
    case "context_bloat":
      return "Context jump";
    case "subagent_fanout":
      return "Subagent fanout tax";
    case "high_context_cliff":
      return "Long-context price cliff";
    default:
      return kind;
  }
}

function buildSafeAnomalyDetail(item: UsageAnomaly, lang: ReportLocale): string {
  const ev = item.evidence;
  const parts: string[] = [];
  if (lang === "zh") {
    if (typeof ev.hit_ratio === "number") parts.push(`缓存命中 ${Math.round(ev.hit_ratio * 100)}%`);
    if (typeof ev.context_tokens === "number" && ev.context_tokens > 0) parts.push(`上下文 ${formatCompactInt(ev.context_tokens)} tokens`);
    if (typeof ev.delta_tokens === "number" && ev.delta_tokens > 0) parts.push(`+${formatCompactInt(ev.delta_tokens)} tokens 突增`);
    if (typeof ev.exec_count === "number" && ev.exec_count > 0) parts.push(`重复执行 ${ev.exec_count} 次`);
    if (typeof ev.error_count === "number" && ev.error_count > 0) parts.push(`报错 ${ev.error_count} 次`);
    if (typeof ev.subagent_count === "number" && ev.subagent_count > 0) parts.push(`${ev.subagent_count} 个子代理`);
    if (typeof ev.subagent_cost_share === "number") parts.push(`子代理占会话族费用 ${Math.round(ev.subagent_cost_share * 100)}%`);
    if (item.impact_tokens && parts.length === 0) parts.push(`归因 ${formatCompactInt(item.impact_tokens)} tokens`);
    return parts.length > 0 ? parts.join(" · ") : "由用量诊断规则自动识别。";
  }
  if (typeof ev.hit_ratio === "number") parts.push(`cache hit ${Math.round(ev.hit_ratio * 100)}%`);
  if (typeof ev.context_tokens === "number" && ev.context_tokens > 0) parts.push(`context ${formatCompactInt(ev.context_tokens)} tok`);
  if (typeof ev.delta_tokens === "number" && ev.delta_tokens > 0) parts.push(`+${formatCompactInt(ev.delta_tokens)} tok jump`);
  if (typeof ev.exec_count === "number" && ev.exec_count > 0) parts.push(`${ev.exec_count} repeated runs`);
  if (typeof ev.error_count === "number" && ev.error_count > 0) parts.push(`${ev.error_count} errors`);
  if (typeof ev.subagent_count === "number" && ev.subagent_count > 0) parts.push(`${ev.subagent_count} subagents`);
  if (typeof ev.subagent_cost_share === "number") parts.push(`subagents ${Math.round(ev.subagent_cost_share * 100)}% of family spend`);
  if (item.impact_tokens && parts.length === 0) parts.push(`${formatCompactInt(item.impact_tokens)} tokens attributed`);
  return parts.length > 0 ? parts.join(" · ") : "Detected by canonical usage diagnostics.";
}

function alphabetIndex(index: number): string {
  let n = index;
  let out = "";
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}
