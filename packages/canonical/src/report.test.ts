import assert from "node:assert/strict";
import test from "node:test";
import { REPORT_SCHEMA, type AgentInventoryReport, type UsageBreakdownSnapshot, type UsageCostBreakdown } from "@cchistory/domain";
import { buildUsageAuditReport } from "./report.js";
import { buildUsageCalendar } from "./usage-calendar.js";
import type { UsageAggregationRow } from "./usage.js";

function sampleRow(overrides: Partial<UsageAggregationRow> = {}): UsageAggregationRow {
  return {
    timestamp_ms: Date.parse("2026-11-18T14:00:00.000Z"),
    local_hour: 14,
    hour: "2026-11-18T14:00",
    hour_of_day: "14",
    day: "2026-11-18",
    week: "2026-W47",
    week_label: "2026-11-16",
    month: "2026-11",
    created_at: "2026-11-18T14:00:00.000Z",
    is_call_event: true,
    usage_scope: "call",
    native_session_id: "sess-secret-1",
    project_repo_remote: null,
    turn_id: "turn-1",
    session_id: "sess:codex:sess-secret-1",
    session_label: "TOP SECRET USER PROMPT TITLE",
    source_id: "src-codex",
    source_platform: "codex",
    source_label: "Codex",
    execution_role: "main",
    host_id: "alex-macbook.local",
    project_id: "proj-1",
    project_label: "secret-payments",
    model: "claude-sonnet-4-5",
    has_token_usage: true,
    input_tokens: 1_000,
    cache_read_input_tokens: 4_000,
    cache_creation_input_tokens: 500,
    cached_input_tokens: 4_500,
    output_tokens: 400,
    reasoning_output_tokens: 0,
    non_reasoning_output_tokens: 400,
    reasoning_for_billing_tokens: 0,
    billable_output_tokens: 400,
    total_tokens: 5_900,
    ...overrides,
  };
}

function sampleCost(): UsageCostBreakdown {
  return {
    list_cost_usd: 0.12,
    adjusted_cost_usd: 0.10,
    input_list_cost_usd: 0.03,
    cache_read_list_cost_usd: 0.02,
    cache_write_list_cost_usd: 0.01,
    output_list_cost_usd: 0.06,
    reasoning_list_cost_usd: 0,
    input_adjusted_cost_usd: 0.03,
    cache_read_adjusted_cost_usd: 0.02,
    cache_write_adjusted_cost_usd: 0.01,
    output_adjusted_cost_usd: 0.04,
    reasoning_adjusted_cost_usd: 0,
    priced_tokens: 11_800,
    unpriced_tokens: 0,
    unpriced_models: [],
    priced_call_count: 6,
    cache_list_savings_usd: 0.08,
    cache_adjusted_savings_usd: 0.08,
  };
}

function sampleBreakdown(): UsageBreakdownSnapshot {
  const cost = sampleCost();
  return {
    generated_at: "2026-12-05T12:00:00.000Z",
    timezone: "UTC",
    week_mode: "rolling_7d",
    time_dimension: "day",
    effective_after_date: "2025-12-06",
    effective_before_date: "2026-12-05",
    overview: {
      generated_at: "2026-12-05T12:00:00.000Z",
      total_turns: 4,
      turns_with_token_usage: 4,
      turn_coverage_ratio: 1,
      turns_with_primary_model: 4,
      usage_event_count: 6,
      total_input_tokens: 2_000,
      total_cache_read_input_tokens: 8_000,
      total_cache_creation_input_tokens: 1_000,
      total_cached_input_tokens: 9_000,
      total_output_tokens: 800,
      total_reasoning_output_tokens: 0,
      total_tokens: 11_800,
      cost,
    },
    by_project: {
      generated_at: "2026-12-05T12:00:00.000Z",
      dimension: "project",
      rows: [
        {
          key: "proj-1",
          label: "secret-payments",
          dimension: "project",
          turn_count: 4,
          turns_with_token_usage: 4,
          turn_coverage_ratio: 1,
          turns_with_primary_model: 4,
          usage_event_count: 6,
          total_input_tokens: 2_000,
          total_cache_read_input_tokens: 8_000,
          total_cache_creation_input_tokens: 1_000,
          total_cached_input_tokens: 9_000,
          total_output_tokens: 800,
          total_reasoning_output_tokens: 0,
          total_tokens: 11_800,
          cost,
        },
      ],
    },
    by_model: {
      generated_at: "2026-12-05T12:00:00.000Z",
      dimension: "model",
      rows: [
        {
          key: "claude-sonnet-4-5",
          label: "claude-sonnet-4-5",
          dimension: "model",
          turn_count: 4,
          turns_with_token_usage: 4,
          turn_coverage_ratio: 1,
          turns_with_primary_model: 4,
          usage_event_count: 6,
          total_input_tokens: 2_000,
          total_cache_read_input_tokens: 8_000,
          total_cache_creation_input_tokens: 1_000,
          total_cached_input_tokens: 9_000,
          total_output_tokens: 800,
          total_reasoning_output_tokens: 0,
          total_tokens: 11_800,
          cost,
        },
      ],
    },
    by_source: {
      generated_at: "2026-12-05T12:00:00.000Z",
      dimension: "source",
      rows: [
        {
          key: "src-codex",
          label: "Codex",
          dimension: "source",
          turn_count: 4,
          turns_with_token_usage: 4,
          turn_coverage_ratio: 1,
          turns_with_primary_model: 4,
          usage_event_count: 6,
          total_input_tokens: 2_000,
          total_cache_read_input_tokens: 8_000,
          total_cache_creation_input_tokens: 1_000,
          total_cached_input_tokens: 9_000,
          total_output_tokens: 800,
          total_reasoning_output_tokens: 0,
          total_tokens: 11_800,
          cost,
        },
      ],
    },
    by_host: {
      generated_at: "2026-12-05T12:00:00.000Z",
      dimension: "host",
      rows: [
        {
          key: "alex-macbook.local",
          label: "alex-macbook.local",
          dimension: "host",
          turn_count: 4,
          turns_with_token_usage: 4,
          turn_coverage_ratio: 1,
          turns_with_primary_model: 4,
          usage_event_count: 6,
          total_input_tokens: 2_000,
          total_cache_read_input_tokens: 8_000,
          total_cache_creation_input_tokens: 1_000,
          total_cached_input_tokens: 9_000,
          total_output_tokens: 800,
          total_reasoning_output_tokens: 0,
          total_tokens: 11_800,
          cost,
        },
      ],
    },
    by_time: { generated_at: "2026-12-05T12:00:00.000Z", dimension: "day", rows: [] },
    digest_merge: {
      included_local: true,
      digest_file_count: 1,
      host_ids: ["alex-macbook.local"],
      total_input_sessions: 2,
      retained_sessions: 2,
      deduped_overlapping_sessions: 0,
      external_flat_entry_count: 0,
      sources: [
        {
          label: "/Users/private_home/digests/work.json.gz",
          file_path: "/Users/private_home/digests/work.json.gz",
          host_id: "alex-macbook.local",
          origin_label: "alex-macbook.local",
          session_count: 2,
          event_count: 6,
          deduped_session_count: 0,
          warnings: [],
        },
      ],
      warnings: [],
    },
    model_resolutions: [],
    efficiency: {
      cache_hit_ratio: 0.727,
      cache_list_savings_usd: 0.08,
      cache_adjusted_savings_usd: 0.08,
      reasoning_share_ratio: 0,
      cost_shares: { input: 0.3, cache_read: 0.2, cache_write: 0.1, output: 0.4, reasoning: 0 },
      high_context_call_count: 0,
      priced_call_count: 6,
      high_context_adjusted_cost_usd: 0,
    },
    diagnostics: {
      generated_at: "2026-12-05T12:00:00.000Z",
      cache_distribution: {
        evaluated_call_count: 6,
        buckets: [
          { bucket: "healthy", label: "Healthy (>=70%)", call_count: 4, call_share: 0.67, total_tokens: 8_000, adjusted_cost_usd: 0.05, cost_share: 0.5 },
          { bucket: "degraded", label: "Degraded (30-69%)", call_count: 1, call_share: 0.17, total_tokens: 2_000, adjusted_cost_usd: 0.02, cost_share: 0.2 },
          { bucket: "cold_or_miss", label: "Cold/Miss (<30%)", call_count: 1, zero_hit_call_count: 1, call_share: 0.16, total_tokens: 1_800, adjusted_cost_usd: 0.03, cost_share: 0.3 },
        ],
      },
      role_split: {
        main: { session_count: 2, call_count: 6, total_tokens: 11_800, adjusted_cost_usd: 0.10, cost_share: 1, cache_hit_ratio: 0.727 },
        subagents: { session_count: 0, call_count: 0, total_tokens: 0, adjusted_cost_usd: 0, cost_share: 0, cache_hit_ratio: null },
      },
      families: [],
      tool_patterns: [],
      loops: [],
      anomalies: [
        {
          id: "anom-raw-1",
          kind: "cache_miss_cliff",
          severity: "high",
          session_id: "sess:codex:sess-secret-1",
          session_title: "DO NOT LEAK THIS PROMPT TITLE",
          timestamp: "2026-11-18T14:00:00.000Z",
          impact_usd: 0.04,
          impact_tokens: 40_000,
          summary: "DO NOT LEAK /Users/private/secret/file.ts",
          evidence: {
            project_label: "secret-payments",
            model: "claude-sonnet-4-5",
            hit_ratio: 0.12,
            context_tokens: 40_000,
          },
        },
      ],
    },
  };
}

test("buildUsageAuditReport strips session titles, paths, and secrets while supporting --anonymize", () => {
  const rows = [sampleRow()];
  const calSource = buildUsageCalendar({ rows, filters: { timezone: "UTC" }, colorBy: "source", metric: "adjusted_cost" });
  const calProject = buildUsageCalendar({ rows, filters: { timezone: "UTC" }, colorBy: "project", metric: "adjusted_cost" });
  const calHost = buildUsageCalendar({ rows, filters: { timezone: "UTC" }, colorBy: "host", metric: "adjusted_cost" });
  const inventory: AgentInventoryReport = {
    schema: "cchistory-lite-inventory/v1",
    kind: "agent_inventory",
    generated_at: "2026-12-05T12:00:00.000Z",
    home_dir: "/Users/private_home",
    project_dir: "/Users/private_home/secret-payments",
    summary: {
      agent_count: 1,
      installed_agent_count: 1,
      configured_agent_count: 1,
      active_agent_count: 1,
      mcp_server_count: 1,
      used_mcp_server_count: 0,
      unused_mcp_server_count: 1,
      skill_count: 2,
      rule_count: 1,
      subagent_count: 0,
      plugin_count: 0,
      hook_count: 0,
      extension_count: 3,
      diagnostic_count: 0,
    },
    activity: {
      correlated: true,
      window: "30d",
      since_at: "2026-11-05T00:00:00.000Z",
      until_at: "2026-12-05T12:00:00.000Z",
      total_sessions: 2,
      total_tool_calls: 5,
      matched_mcp_calls: 0,
      unmatched_mcp_tool_names: [],
    },
    agents: [
      {
        client: "codex",
        display_name: "Codex",
        installed: true,
        configured: true,
        config_paths: ["/Users/private_home/.codex/config.toml"],
        active_in_window: true,
        session_count: 2,
        last_active_at: "2026-11-18T14:00:00.000Z",
      },
    ],
    mcp_servers: [
      {
        server_id: "internal-db",
        client: "codex",
        scope: "user",
        transport: "stdio",
        command: "/Users/private_home/bin/secret-mcp",
        env_keys: ["API_SECRET"],
        enabled: true,
        source_path: "/Users/private_home/.codex/config.toml",
        used_in_window: false,
        call_count: 0,
        last_used_at: null,
      },
    ],
    extensions: [],
    unused_mcp_servers: [
      { server_id: "internal-db", client: "codex", scope: "user", source_path: "/Users/private_home/.codex/config.toml" },
    ],
    diagnostics: [],
    startup_contexts: [
      {
        client: "codex",
        display_name: "Codex",
        resolution_tier: "native",
        project_dir: "/Users/private_home/secret-payments",
        git_root: "/Users/private_home/secret-payments",
        files_read: [{ path: "/Users/private_home/.codex/AGENTS.md", size_bytes: 1200, role: "instruction" }],
        mcp_servers: [],
        diagnostics: [],
        native: {
          client: "codex",
          codex_home: "/Users/private_home/.codex",
          config_cascade: {
            global_config_path: "/Users/private_home/.codex/config.toml",
            project_config_path: null,
            project_trust_level: null,
            project_config_trusted: false,
            project_doc_max_bytes: 32768,
            project_doc_fallback_filenames: [],
            profiles: [],
          },
          instruction_chain: [],
          mcp_servers: [],
          agents: [],
          skills: [],
          hooks: [],
          startup_footprint: {
            loaded_bytes: 1200,
            budget_bytes: 32768,
            budget_used_ratio: 0.04,
            estimated_tokens: 300,
            truncated_file_count: 0,
            budget_exhausted_file_count: 0,
          },
        },
      },
    ],
  };

  const normal = buildUsageAuditReport({
    breakdown: sampleBreakdown(),
    calendars: { source: calSource, project: calProject, host: calHost },
    read_status: {
      status: "no_known_gaps",
      reasons: [],
      source_error_count: 0,
      loss_warning_count: 0,
      unknown_directory_sessions: 0,
      projection_issue_count: 0,
    },
    directory_label: "/Users/private_home/secret-payments",
    inventory,
  });

  const normalJson = JSON.stringify(normal);
  assert.equal(normal.schema, REPORT_SCHEMA);
  assert.equal(normal.lang, "zh");
  assert.equal(normal.anonymized, false);
  assert.equal(normal.breakdowns.project[0]?.label, "secret-payments");
  assert.equal(normal.scope.directory_label, "secret-payments");
  assert.equal(normal.calendars.source?.categories[0]?.key, normal.breakdowns.source[0]?.key);
  assert.equal(normal.inventory?.startup_contexts[0]?.estimated_tokens, 300);
  assert.match(normal.narrative.headline, /活跃/u);
  assert.equal(normalJson.includes("DO NOT LEAK"), false);
  assert.equal(normalJson.includes("/Users/private_home"), false);
  assert.equal(normalJson.includes("secret-mcp"), false);
  assert.equal(normalJson.includes("API_SECRET"), false);
  assert.equal(normal.inventory?.unused_mcp_ids[0]?.server_id, "internal-db");

  const anonymizedZh = buildUsageAuditReport({
    breakdown: sampleBreakdown(),
    calendars: { source: calSource, project: calProject, host: calHost },
    read_status: {
      status: "no_known_gaps",
      reasons: [],
      source_error_count: 0,
      loss_warning_count: 0,
      unknown_directory_sessions: 0,
      projection_issue_count: 0,
    },
    anonymize: true,
    directory_label: "/Users/private_home/secret-payments",
    inventory,
  });

  const anonZhJson = JSON.stringify(anonymizedZh);
  assert.equal(anonymizedZh.lang, "zh");
  assert.equal(anonymizedZh.anonymized, true);
  assert.equal(anonymizedZh.breakdowns.project[0]?.label, "项目 A");
  assert.equal(anonymizedZh.breakdowns.host[0]?.label, "主机 1");
  assert.equal(anonymizedZh.anomalies[0]?.project_label, "项目 A");
  assert.equal(anonymizedZh.calendars.project?.categories[0]?.label, "项目 A");
  assert.equal(anonymizedZh.calendars.host?.categories[0]?.label, "主机 1");
  assert.equal(anonZhJson.includes("secret-payments"), false);
  assert.equal(anonZhJson.includes("alex-macbook.local"), false);
  assert.equal(anonZhJson.includes("/Users/private_home"), false);

  const anonymizedEn = buildUsageAuditReport({
    breakdown: sampleBreakdown(),
    calendars: { source: calSource, project: calProject, host: calHost },
    read_status: {
      status: "no_known_gaps",
      reasons: [],
      source_error_count: 0,
      loss_warning_count: 0,
      unknown_directory_sessions: 0,
      projection_issue_count: 0,
    },
    lang: "en",
    anonymize: true,
    directory_label: "/Users/private_home/secret-payments",
    inventory,
  });

  assert.equal(anonymizedEn.lang, "en");
  assert.equal(anonymizedEn.breakdowns.project[0]?.label, "Project A");
  assert.equal(anonymizedEn.breakdowns.host[0]?.label, "Host 1");
  assert.equal(anonymizedEn.anomalies[0]?.project_label, "Project A");
  assert.match(anonymizedEn.narrative.headline, /active day/u);
});

test("buildUsageAuditReport handles empty windows cleanly without throwing", () => {
  const emptyBreakdown: UsageBreakdownSnapshot = {
    generated_at: "2026-12-05T12:00:00.000Z",
    timezone: "UTC",
    week_mode: "rolling_7d",
    time_dimension: "day",
    effective_after_date: "2025-12-06",
    effective_before_date: "2026-12-05",
    overview: {
      generated_at: "2026-12-05T12:00:00.000Z",
      total_turns: 0,
      turns_with_token_usage: 0,
      turn_coverage_ratio: 0,
      turns_with_primary_model: 0,
      usage_event_count: 0,
      total_input_tokens: 0,
      total_cached_input_tokens: 0,
      total_output_tokens: 0,
      total_reasoning_output_tokens: 0,
      total_tokens: 0,
    },
    by_project: { generated_at: "2026-12-05T12:00:00.000Z", dimension: "project", rows: [] },
    by_model: { generated_at: "2026-12-05T12:00:00.000Z", dimension: "model", rows: [] },
    by_source: { generated_at: "2026-12-05T12:00:00.000Z", dimension: "source", rows: [] },
    by_time: { generated_at: "2026-12-05T12:00:00.000Z", dimension: "day", rows: [] },
    model_resolutions: [],
  };
  const report = buildUsageAuditReport({
    breakdown: emptyBreakdown,
    calendars: {},
    read_status: {
      status: "partial",
      reasons: ["source_error"],
      source_error_count: 1,
      loss_warning_count: 0,
      unknown_directory_sessions: 0,
      projection_issue_count: 0,
    },
  });
  assert.equal(report.overview.total_calls, 0);
  assert.equal(report.lang, "zh");
  assert.match(report.narrative.headline, /无模型调用记录/u);
  assert.equal(report.read_status.status, "partial");

  const reportEn = buildUsageAuditReport({
    breakdown: emptyBreakdown,
    calendars: {},
    lang: "en",
    read_status: {
      status: "partial",
      reasons: ["source_error"],
      source_error_count: 1,
      loss_warning_count: 0,
      unknown_directory_sessions: 0,
      projection_issue_count: 0,
    },
  });
  assert.equal(reportEn.lang, "en");
  assert.match(reportEn.narrative.headline, /No recorded model calls/u);
});

test("sanitizeDigestMerge strips paths in default mode and anonymizes host/origin in merge warnings", () => {
  const breakdown = sampleBreakdown();
  breakdown.digest_merge = {
    included_local: false,
    digest_file_count: 1,
    host_ids: ["secret-host.internal"],
    total_input_sessions: 1,
    retained_sessions: 1,
    deduped_overlapping_sessions: 0,
    external_flat_entry_count: 0,
    sources: [
      {
        label: "secret-host.internal (/Users/alice/private-backups/q4)",
        file_path: "/Users/alice/private-backups/q4/digest.json.gz",
        host_id: "secret-host.internal",
        origin_label: "/Users/alice/private-backups/q4",
        session_count: 1,
        event_count: 2,
        deduped_session_count: 0,
        warnings: ["Source scan reported read_status=partial (2 warnings/errors)."],
      },
    ],
    warnings: [
      "secret-host.internal (/Users/alice/private-backups/q4): Source scan reported read_status=partial (2 warnings/errors).",
      "Extra note for secret-host.internal from /Users/alice/private-backups/q4/digest.json.gz",
    ],
  };

  const baseStatus = {
    status: "partial" as const,
    reasons: ["source_error"],
    source_error_count: 2,
    loss_warning_count: 0,
    unknown_directory_sessions: 0,
    projection_issue_count: 0,
  };

  const normal = buildUsageAuditReport({ breakdown, calendars: {}, read_status: baseStatus });
  const normalJson = JSON.stringify(normal);
  assert.equal(normalJson.includes("/Users/alice"), false, "default report must remain path-free");
  assert.equal(normal.scope.digest_merge?.sources[0]?.label, "secret-host.internal (q4)");
  assert.equal(
    normal.scope.digest_merge?.warnings[0],
    "secret-host.internal (q4): Source scan reported read_status=partial (2 warnings/errors).",
  );
  assert.match(normal.scope.digest_merge?.warnings[1] ?? "", /digest\.json\.gz/u);

  const anon = buildUsageAuditReport({ breakdown, calendars: {}, read_status: baseStatus, anonymize: true });
  const anonJson = JSON.stringify(anon);
  assert.equal(anonJson.includes("secret-host.internal"), false, "hostname must not leak when anonymized");
  assert.equal(anonJson.includes("/Users/alice"), false, "origin path must not leak when anonymized");
  assert.equal(anonJson.includes("private-backups"), false);
  assert.match(anon.scope.digest_merge?.warnings[0] ?? "", /read_status=partial \(2 warnings\/errors\)/u);
  assert.equal(anon.scope.digest_merge?.warnings.length, 2);
});

test("buildUsageAuditReport separates full reporting period from clamped 366-day calendar window", () => {
  const breakdown = sampleBreakdown();
  breakdown.effective_after_date = undefined;
  breakdown.effective_before_date = undefined;
  breakdown.overview.total_tokens = 374;
  breakdown.overview.usage_event_count = 2;
  breakdown.overview.total_turns = 2;
  breakdown.overview.cost = {
    ...breakdown.overview.cost!,
    adjusted_cost_usd: 1.0,
    list_cost_usd: 1.2,
  };
  breakdown.by_time = {
    generated_at: "2026-12-01T12:00:00.000Z",
    dimension: "day",
    rows: [
      {
        dimension: "day",
        key: "2024-06-01",
        label: "2024-06-01",
        turn_count: 1,
        turns_with_token_usage: 1,
        turn_coverage_ratio: 1,
        turns_with_primary_model: 1,
        usage_event_count: 1,
        total_input_tokens: 100,
        total_cache_read_input_tokens: 50,
        total_cache_creation_input_tokens: 0,
        total_cached_input_tokens: 50,
        total_output_tokens: 37,
        total_reasoning_output_tokens: 0,
        total_tokens: 187,
        cost: { ...breakdown.overview.cost!, adjusted_cost_usd: 0.4, list_cost_usd: 0.5 },
      },
      {
        dimension: "day",
        key: "2026-12-01",
        label: "2026-12-01",
        turn_count: 1,
        turns_with_token_usage: 1,
        turn_coverage_ratio: 1,
        turns_with_primary_model: 1,
        usage_event_count: 1,
        total_input_tokens: 100,
        total_cache_read_input_tokens: 50,
        total_cache_creation_input_tokens: 0,
        total_cached_input_tokens: 50,
        total_output_tokens: 37,
        total_reasoning_output_tokens: 0,
        total_tokens: 187,
        cost: { ...breakdown.overview.cost!, adjusted_cost_usd: 0.6, list_cost_usd: 0.7 },
      },
    ],
  };

  const clampedCalendar = buildUsageCalendar({
    rows: [
      sampleRow({
        day: "2024-06-01",
        month: "2024-06",
        timestamp_ms: Date.parse("2024-06-01T10:00:00.000Z"),
        created_at: "2024-06-01T10:00:00.000Z",
        input_tokens: 100,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 0,
        cached_input_tokens: 50,
        output_tokens: 37,
        non_reasoning_output_tokens: 37,
        billable_output_tokens: 37,
        total_tokens: 187,
      }),
      sampleRow({
        day: "2026-12-01",
        month: "2026-12",
        timestamp_ms: Date.parse("2026-12-01T10:00:00.000Z"),
        created_at: "2026-12-01T10:00:00.000Z",
        input_tokens: 100,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 0,
        cached_input_tokens: 50,
        output_tokens: 37,
        non_reasoning_output_tokens: 37,
        billable_output_tokens: 37,
        total_tokens: 187,
      }),
    ],
    filters: { timezone: "UTC" },
    metric: "adjusted_cost",
    colorBy: "source",
    nowMs: Date.parse("2026-12-05T12:00:00.000Z"),
  });

  const report = buildUsageAuditReport({
    breakdown,
    calendars: { source: clampedCalendar },
    read_status: {
      status: "no_known_gaps",
      reasons: [],
      source_error_count: 0,
      loss_warning_count: 0,
      unknown_directory_sessions: 0,
      projection_issue_count: 0,
    },
  });

  assert.equal(report.period.start_date, "2024-06-01");
  assert.equal(report.period.end_date, "2026-12-01");
  assert.equal(report.period.total_days, 914);
  assert.equal(report.period.clamped_to_max_year, true);
  assert.equal(report.period.calendar_start_date, "2025-12-01");
  assert.equal(report.period.calendar_end_date, "2026-12-01");
  assert.equal(report.overview.highlights.active_days, 2);
  assert.equal(report.overview.highlights.total_days, 914);
  assert.equal(report.monthly_trend.length, 2);
  assert.equal(report.monthly_trend.reduce((sum, p) => sum + p.total_tokens, 0), 374);
  assert.match(report.monthly_trend[0]!.label, /24\//u);
  assert.match(report.narrative.lead, /2024-06-01 至 2026-12-01/u);
  assert.match(report.narrative.lead, /374 tokens/u);
  assert.match(report.narrative.rhythm_note, /2025-12-01 至 2026-12-01/u);

  const reportEn = buildUsageAuditReport({
    breakdown,
    calendars: { source: clampedCalendar },
    lang: "en",
    read_status: {
      status: "no_known_gaps",
      reasons: [],
      source_error_count: 0,
      loss_warning_count: 0,
      unknown_directory_sessions: 0,
      projection_issue_count: 0,
    },
  });
  assert.match(reportEn.narrative.lead, /2024-06-01 to 2026-12-01/u);
  assert.match(reportEn.narrative.rhythm_note, /2025-12-01 to 2026-12-01/u);
  assert.match(reportEn.monthly_trend[0]!.label, /'24/u);
});
