/**
 * Role: Pure domain contracts for the prompt-free, share-safe static HTML and JSON
 * annual & audit report (`cchistory-lite-report/v1`).
 * Out of scope: Canonical aggregation (canonical/report.ts) and HTML/CLI rendering.
 */
import type { AgentExtensionKind, AgentInventoryClient, McpTransportKind } from "./agent-inventory.js";
import type { ReadStatus } from "./conversation-evidence.js";
import type { UsageCalendarColorBy, UsageCalendarHighlights, UsageCalendarSnapshot } from "./usage-calendar.js";
import type { UsageDigestMergeSummary } from "./usage-digest.js";
import type { UsageAnomalyKind, UsageAnomalySeverity, CacheHitDistribution, UsageRoleSplit } from "./usage-trace.js";

export const REPORT_SCHEMA = "cchistory-lite-report/v1";

export type ReportLocale = "zh" | "en";

export type ReportBreakdownDimension = "model" | "source" | "project" | "host" | "role";

export interface ReportCostMix {
  input_usd: number;
  cache_read_usd: number;
  cache_write_usd: number;
  output_usd: number;
  reasoning_usd: number;
  input_share: number;
  cache_read_share: number;
  cache_write_share: number;
  output_share: number;
  reasoning_share: number;
}

export interface ReportOverviewMetrics {
  adjusted_cost_usd: number;
  list_cost_usd: number;
  total_tokens: number;
  input_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_calls: number;
  /** Non-call rows still contribute to spend, tokens and activity. */
  aggregate_entry_count?: number;
  total_turns: number;
  total_sessions: number;
  priced_call_count: number;
  unpriced_call_count: number;
  cache_hit_ratio: number | null;
  cache_savings_usd: number;
  cost_mix: ReportCostMix;
  cache_distribution?: CacheHitDistribution;
  role_split?: UsageRoleSplit;
  highlights: UsageCalendarHighlights;
  quota_limit_usd?: number;
  quota_percent?: number;
}

export interface ReportMonthlyPoint {
  month: string;
  label: string;
  adjusted_cost_usd: number;
  list_cost_usd: number;
  total_tokens: number;
  call_count: number;
  active_days: number;
  cache_hit_ratio: number | null;
}

export interface ReportHourlyPoint {
  hour: number;
  label: string;
  adjusted_cost_usd: number;
  total_tokens: number;
  call_count: number;
}

export interface ReportBreakdownRow {
  key: string;
  label: string;
  calls: number;
  turns: number;
  total_tokens: number;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  cache_hit_ratio: number | null;
  list_cost_usd: number;
  adjusted_cost_usd: number;
  cost_share: number;
  token_share: number;
}

export interface ReportAnomalyItem {
  id: string;
  kind: UsageAnomalyKind;
  severity: UsageAnomalySeverity;
  headline: string;
  detail: string;
  project_label?: string;
  timestamp?: string;
  impact_usd?: number;
  impact_tokens?: number;
}

export interface ReportInventoryAgentEntry {
  client: AgentInventoryClient;
  display_name: string;
  installed: boolean;
  configured: boolean;
  active_in_window: boolean | null;
  session_count: number | null;
}

export interface ReportInventoryMcpEntry {
  server_id: string;
  client: AgentInventoryClient;
  scope: "user" | "project";
  transport: McpTransportKind;
  enabled: boolean;
  used_in_window: boolean | null;
  call_count: number | null;
}

export interface ReportInventoryStartupEntry {
  client: string;
  display_name: string;
  estimated_tokens: number;
  instruction_bytes: number;
  file_count: number;
}

export interface ReportInventorySection {
  window: string;
  correlated: boolean;
  installed_agent_count: number;
  active_agent_count: number | null;
  mcp_server_count: number;
  used_mcp_server_count: number | null;
  unused_mcp_server_count: number | null;
  extension_counts: Record<AgentExtensionKind, number>;
  agents: ReportInventoryAgentEntry[];
  mcp_servers: ReportInventoryMcpEntry[];
  unused_mcp_ids: Array<{ server_id: string; client: AgentInventoryClient; scope: "user" | "project" }>;
  startup_contexts: ReportInventoryStartupEntry[];
}

export interface ReportNarrativeSummary {
  headline: string;
  lead: string;
  rhythm_note: string;
  mix_note: string;
  anomaly_note: string;
  inventory_note?: string;
}

export interface ReportScopeSummary {
  host_count: number;
  host_labels: string[];
  source_count: number;
  source_labels: string[];
  directory_label?: string;
  digest_merge?: UsageDigestMergeSummary;
  builtin_rules_enabled: boolean;
  applied_rule_names: string[];
  unpriced_models: string[];
}

export interface UsageAuditReportPayload {
  schema: typeof REPORT_SCHEMA;
  lang: ReportLocale;
  generated_at: string;
  timezone: string;
  anonymized: boolean;
  period: {
    start_date: string;
    end_date: string;
    total_days: number;
    clamped_to_max_year: boolean;
    calendar_start_date?: string;
    calendar_end_date?: string;
  };
  scope: ReportScopeSummary;
  narrative: ReportNarrativeSummary;
  overview: ReportOverviewMetrics;
  calendars: Partial<Record<UsageCalendarColorBy, UsageCalendarSnapshot>>;
  monthly_trend: ReportMonthlyPoint[];
  hourly_profile: ReportHourlyPoint[];
  breakdowns: Record<ReportBreakdownDimension, ReportBreakdownRow[]>;
  anomalies: ReportAnomalyItem[];
  inventory?: ReportInventorySection;
  read_status: ReadStatus;
}
