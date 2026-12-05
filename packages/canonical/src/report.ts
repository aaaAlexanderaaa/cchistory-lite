/**
 * Role: Pure, zero-I/O canonical builder for the prompt-free, share-safe annual
 * and audit report (`cchistory-lite-report/v1`).
 * Out of scope: Privacy/anonymization helpers (report-sanitize.ts), disk I/O,
 * CLI argument parsing, and HTML/CSS rendering.
 */
import {
  REPORT_SCHEMA,
  type AgentInventoryReport,
  type AgentStartupResolution,
  type ReadStatus,
  type ReportBreakdownDimension,
  type ReportBreakdownRow,
  type ReportCostMix,
  type ReportHourlyPoint,
  type ReportLocale,
  type ReportMonthlyPoint,
  type UsageAuditReportPayload,
  type UsageBreakdownSnapshot,
  type UsageCalendarColorBy,
  type UsageCalendarSnapshot,
  type UsageStatsRollup,
} from "@cchistory/domain";
import { UNASSIGNED_PROJECT_KEY } from "./usage.js";
import { buildReportNarrative } from "./report-narrative.js";
import {
  DeterministicAnonymizer,
  basenameLabel,
  localizeRoleLabel,
  roundUsd,
  sanitizeAnomalies,
  sanitizeCalendars,
  sanitizeDigestMerge,
  sanitizeInventory,
  sanitizeLabel,
} from "./report-sanitize.js";

const MONTH_LABELS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const MONTH_LABELS_ZH = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"] as const;

export interface BuildUsageAuditReportInput {
  breakdown: UsageBreakdownSnapshot;
  calendars: Partial<Record<UsageCalendarColorBy, UsageCalendarSnapshot>>;
  read_status: ReadStatus;
  lang?: ReportLocale;
  anonymize?: boolean;
  directory_label?: string;
  inventory?: AgentInventoryReport;
  startup_resolutions?: readonly AgentStartupResolution[];
  generated_at?: string;
}

export function buildUsageAuditReport(input: BuildUsageAuditReportInput): UsageAuditReportPayload {
  const { breakdown, read_status } = input;
  const lang: ReportLocale = input.lang ?? "zh";
  const anonymized = Boolean(input.anonymize);
  const anon = new DeterministicAnonymizer(anonymized, lang);
  const overview = breakdown.overview;
  const primaryCalendar =
    input.calendars.source ??
    input.calendars.model ??
    input.calendars.project ??
    Object.values(input.calendars)[0];

  // Seed deterministic anonymizer order from cost-ranked rows first so
  // Project A / Host 1 always belong to the highest-spend entities.
  const sortRollup = (rows: readonly UsageStatsRollup["rows"][number][]) =>
    [...rows].sort(
      (a, b) =>
        (b.cost?.adjusted_cost_usd ?? 0) - (a.cost?.adjusted_cost_usd ?? 0) ||
        b.total_tokens - a.total_tokens ||
        a.label.localeCompare(b.label),
    );
  for (const row of sortRollup(breakdown.by_project.rows)) anon.project(row.label);
  for (const row of sortRollup(breakdown.by_host?.rows ?? [])) anon.host(row.label);

  const totalCost = overview.cost?.adjusted_cost_usd ?? 0;
  const totalListCost = overview.cost?.list_cost_usd ?? 0;
  const totalTokens = overview.total_tokens;

  const byModel = projectRollupRows(breakdown.by_model, totalCost, totalTokens, false);
  const bySource = projectRollupRows(breakdown.by_source, totalCost, totalTokens, false);
  const byProject = projectRollupRows(breakdown.by_project, totalCost, totalTokens, anonymized, (label) => anon.project(label) ?? label);
  const byHost = projectRollupRows(breakdown.by_host, totalCost, totalTokens, anonymized, (label) => anon.host(label) ?? label);
  const byRole = projectRollupRows(breakdown.by_role, totalCost, totalTokens, false, (label) => localizeRoleLabel(label, lang));

  const calendars = sanitizeCalendars(input.calendars, anon);
  const sanitizedPrimary =
    calendars.source ?? calendars.model ?? calendars.project ?? Object.values(calendars)[0] ?? primaryCalendar;

  const monthlyTrend = buildMonthlyTrend(sanitizedPrimary, breakdown.by_time, lang);
  const hourlyProfile = buildHourlyProfile(breakdown);
  const anomalies = sanitizeAnomalies(breakdown.diagnostics?.anomalies ?? [], anon);
  const inventory = input.inventory ? sanitizeInventory(input.inventory, input.startup_resolutions) : undefined;

  const costMix = buildCostMix(overview.cost);
  const highlights = sanitizedPrimary?.highlights ?? {
    total_days: 0,
    active_days: 0,
    active_ratio: 0,
    longest_streak_days: 0,
    current_streak_days: 0,
    avg_per_active_day_tokens: 0,
    avg_per_active_day_cost_usd: 0,
    avg_per_calendar_day_tokens: 0,
    avg_per_calendar_day_cost_usd: 0,
  };

  const scopeHostLabels = byHost.map((row) => row.label);
  const scopeSourceLabels = bySource.map((row) => row.label);
  const directoryLabel = input.directory_label ? anon.project(basenameLabel(input.directory_label)) : undefined;
  const unpricedModels = [
    ...new Set([
      ...(overview.cost?.unpriced_models ?? []),
      ...breakdown.model_resolutions.filter((entry) => entry.match_kind === "unpriced").map((entry) => entry.raw_model),
    ]),
  ];

  const totalCalls = overview.usage_event_count ?? overview.total_turns;
  const pricedCalls = overview.cost?.priced_call_count ?? breakdown.efficiency?.priced_call_count ?? 0;
  const unpricedCalls = Math.max(0, totalCalls - pricedCalls);
  const totalSessions =
    breakdown.by_session?.rows.length ??
    (breakdown.diagnostics?.role_split
      ? breakdown.diagnostics.role_split.main.session_count + breakdown.diagnostics.role_split.subagents.session_count
      : 0);
  const cacheSavings =
    breakdown.efficiency?.cache_adjusted_savings_usd ??
    overview.cost?.cache_adjusted_savings_usd ??
    overview.cost?.cache_list_savings_usd ??
    0;

  const reportOverview = {
    adjusted_cost_usd: roundUsd(totalCost),
    list_cost_usd: roundUsd(totalListCost),
    total_tokens: totalTokens,
    input_tokens: overview.total_input_tokens,
    cache_read_input_tokens: overview.total_cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: overview.total_cache_creation_input_tokens ?? 0,
    output_tokens: overview.total_output_tokens,
    reasoning_output_tokens: overview.total_reasoning_output_tokens,
    total_calls: totalCalls,
    total_turns: overview.total_turns,
    total_sessions: totalSessions,
    priced_call_count: pricedCalls,
    unpriced_call_count: unpricedCalls,
    cache_hit_ratio: breakdown.efficiency?.cache_hit_ratio ?? overview.efficiency?.cache_hit_ratio ?? null,
    cache_savings_usd: roundUsd(cacheSavings),
    cost_mix: costMix,
    ...(breakdown.diagnostics?.cache_distribution ? { cache_distribution: breakdown.diagnostics.cache_distribution } : {}),
    ...(breakdown.diagnostics?.role_split ? { role_split: breakdown.diagnostics.role_split } : {}),
    highlights,
    ...(breakdown.quota_limit_usd !== undefined ? { quota_limit_usd: breakdown.quota_limit_usd } : {}),
    ...(breakdown.quota_percent !== undefined ? { quota_percent: breakdown.quota_percent } : {}),
  };

  const breakdowns: Record<ReportBreakdownDimension, ReportBreakdownRow[]> = {
    model: byModel,
    source: bySource,
    project: byProject,
    host: byHost,
    role: byRole,
  };

  const period = {
    start_date: sanitizedPrimary?.start_date ?? breakdown.effective_after_date ?? "",
    end_date: sanitizedPrimary?.end_date ?? breakdown.effective_before_date ?? "",
    total_days: highlights.total_days,
    clamped_to_max_year: sanitizedPrimary?.clamped_to_max_year ?? false,
  };

  const narrative = buildReportNarrative({
    lang,
    overview: reportOverview,
    period,
    breakdowns,
    hourlyProfile,
    anomalies,
    inventory,
    hostCount: Math.max(1, scopeHostLabels.length),
    sourceCount: scopeSourceLabels.length,
  });

  return {
    schema: REPORT_SCHEMA,
    lang,
    generated_at: input.generated_at ?? breakdown.generated_at,
    timezone: breakdown.timezone,
    anonymized,
    period,
    scope: {
      host_count: Math.max(scopeHostLabels.length, breakdown.digest_merge?.host_ids.length ?? 0),
      host_labels: scopeHostLabels,
      source_count: scopeSourceLabels.length,
      source_labels: scopeSourceLabels,
      ...(directoryLabel ? { directory_label: directoryLabel } : {}),
      ...(breakdown.digest_merge ? { digest_merge: sanitizeDigestMerge(breakdown.digest_merge, anon) } : {}),
      builtin_rules_enabled: breakdown.builtin_rules_enabled !== false,
      applied_rule_names: (breakdown.applied_rules ?? [])
        .filter((rule) => rule.enabled && rule.matched_call_count > 0)
        .map((rule) => rule.name),
      unpriced_models: unpricedModels,
    },
    narrative,
    overview: reportOverview,
    calendars,
    monthly_trend: monthlyTrend,
    hourly_profile: hourlyProfile,
    breakdowns,
    anomalies,
    ...(inventory ? { inventory } : {}),
    read_status,
  };
}

function projectRollupRows(
  rollup: UsageStatsRollup | undefined,
  totalCost: number,
  totalTokens: number,
  replaceKeyWithLabel: boolean,
  mapLabel?: (label: string) => string,
): ReportBreakdownRow[] {
  if (!rollup) return [];
  return rollup.rows.map((row) => {
    const label = mapLabel ? mapLabel(row.label) : sanitizeLabel(row.label);
    const key = replaceKeyWithLabel
      ? row.key === UNASSIGNED_PROJECT_KEY
        ? UNASSIGNED_PROJECT_KEY
        : label
      : sanitizeLabel(row.key);
    const cacheRead = row.total_cache_read_input_tokens ?? 0;
    const cacheWrite = row.total_cache_creation_input_tokens ?? 0;
    const totalInput = row.total_input_tokens + cacheRead + cacheWrite;
    const hit = totalInput > 0 ? cacheRead / totalInput : null;
    const adjCost = row.cost?.adjusted_cost_usd ?? 0;
    const listCost = row.cost?.list_cost_usd ?? 0;
    return {
      key,
      label,
      calls: row.usage_event_count ?? row.turn_count,
      turns: row.turn_count,
      total_tokens: row.total_tokens,
      input_tokens: row.total_input_tokens,
      cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
      output_tokens: row.total_output_tokens,
      cache_hit_ratio: hit,
      list_cost_usd: roundUsd(listCost),
      adjusted_cost_usd: roundUsd(adjCost),
      cost_share: totalCost > 0 ? adjCost / totalCost : 0,
      token_share: totalTokens > 0 ? row.total_tokens / totalTokens : 0,
    };
  }).sort(
    (a, b) =>
      b.adjusted_cost_usd - a.adjusted_cost_usd ||
      b.total_tokens - a.total_tokens ||
      a.label.localeCompare(b.label),
  );
}

function buildMonthlyTrend(
  calendar: UsageCalendarSnapshot | undefined,
  byTime: UsageStatsRollup,
  lang: ReportLocale,
): ReportMonthlyPoint[] {
  const monthNames = lang === "zh" ? MONTH_LABELS_ZH : MONTH_LABELS_EN;
  const labelForMonth = (month: string, fallback: string): string => {
    const idx = Number(month.slice(5, 7)) - 1;
    return monthNames[idx] ?? fallback;
  };
  if (calendar && calendar.months.length > 0) {
    const byMonthDays = new Map<string, { hitSum: number; hitCount: number }>();
    for (const day of calendar.days) {
      if (!day.in_range || day.call_count === 0 || day.cache_hit_ratio === null) continue;
      const month = day.date.slice(0, 7);
      const bucket = byMonthDays.get(month) ?? { hitSum: 0, hitCount: 0 };
      bucket.hitSum += day.cache_hit_ratio;
      bucket.hitCount += 1;
      byMonthDays.set(month, bucket);
    }
    return calendar.months.map((m) => {
      const hitBucket = byMonthDays.get(m.month);
      return {
        month: m.month,
        label: labelForMonth(m.month, m.label),
        adjusted_cost_usd: roundUsd(m.adjusted_cost_usd),
        list_cost_usd: roundUsd(m.list_cost_usd),
        total_tokens: m.total_tokens,
        call_count: m.call_count,
        active_days: m.active_days,
        cache_hit_ratio: hitBucket && hitBucket.hitCount > 0 ? hitBucket.hitSum / hitBucket.hitCount : null,
      };
    });
  }
  const byMonth = new Map<string, ReportMonthlyPoint>();
  for (const row of byTime.rows) {
    const month = row.key.slice(0, 7);
    if (!/^\d{4}-\d{2}$/u.test(month)) continue;
    const existing = byMonth.get(month) ?? {
      month,
      label: labelForMonth(month, month),
      adjusted_cost_usd: 0,
      list_cost_usd: 0,
      total_tokens: 0,
      call_count: 0,
      active_days: 0,
      cache_hit_ratio: null,
    };
    const calls = row.usage_event_count ?? row.turn_count;
    existing.adjusted_cost_usd = roundUsd(existing.adjusted_cost_usd + (row.cost?.adjusted_cost_usd ?? 0));
    existing.list_cost_usd = roundUsd(existing.list_cost_usd + (row.cost?.list_cost_usd ?? 0));
    existing.total_tokens += row.total_tokens;
    existing.call_count += calls;
    existing.active_days += calls > 0 ? 1 : 0;
    byMonth.set(month, existing);
  }
  return [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
}

function buildHourlyProfile(breakdown: UsageBreakdownSnapshot): ReportHourlyPoint[] {
  const byHour = new Map<number, ReportHourlyPoint>();
  for (let h = 0; h < 24; h += 1) {
    byHour.set(h, {
      hour: h,
      label: `${String(h).padStart(2, "0")}:00`,
      adjusted_cost_usd: 0,
      total_tokens: 0,
      call_count: 0,
    });
  }
  for (const cell of breakdown.hourly_profile ?? []) {
    const h = Math.max(0, Math.min(23, Math.floor(cell.hour)));
    byHour.set(h, {
      hour: h,
      label: `${String(h).padStart(2, "0")}:00`,
      adjusted_cost_usd: roundUsd(cell.adjusted_cost_usd),
      total_tokens: cell.total_tokens,
      call_count: cell.call_count,
    });
  }
  return [...byHour.values()];
}

function buildCostMix(cost: UsageBreakdownSnapshot["overview"]["cost"]): ReportCostMix {
  const inputUsd = cost?.input_adjusted_cost_usd ?? 0;
  const cacheReadUsd = cost?.cache_read_adjusted_cost_usd ?? 0;
  const cacheWriteUsd = cost?.cache_write_adjusted_cost_usd ?? 0;
  const outputUsd = cost?.output_adjusted_cost_usd ?? 0;
  const reasoningUsd = cost?.reasoning_adjusted_cost_usd ?? 0;
  const total = inputUsd + cacheReadUsd + cacheWriteUsd + outputUsd + reasoningUsd;
  const share = (part: number) => (total > 0 ? part / total : 0);
  return {
    input_usd: roundUsd(inputUsd),
    cache_read_usd: roundUsd(cacheReadUsd),
    cache_write_usd: roundUsd(cacheWriteUsd),
    output_usd: roundUsd(outputUsd),
    reasoning_usd: roundUsd(reasoningUsd),
    input_share: share(inputUsd),
    cache_read_share: share(cacheReadUsd),
    cache_write_share: share(cacheWriteUsd),
    output_share: share(outputUsd),
    reasoning_share: share(reasoningUsd),
  };
}
