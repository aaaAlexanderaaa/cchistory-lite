import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { ProjectIdentity, SessionProjection, SourceStatus, UserTurnProjection } from "@cchistory/domain";
import {
  addModelUsageToCostBreakdown,
  auditProjectionConsistency,
  buildPricingConfigTemplate,
  buildUsageRows,
  computeUsageBreakdown,
  computeUsageDiagnosticsReport,
  computeUsageMatrix,
  computeUsageOverview,
  computeUsageRollup,
  createEmptyCostBreakdown,
  parseDateOrRelativeStart,
  parseUsagePricingInput,
  resolveModelPricing,
  resolveTimeWindowBounds,
  resolveWeekBucket,
} from "./index.js";

function createSource(overrides: Partial<SourceStatus> = {}): SourceStatus {
  const slotId = overrides.slot_id ?? "antigravity";
  return {
    id: overrides.id ?? `src-${slotId}`,
    slot_id: slotId,
    family: "local_runtime_sessions",
    platform: overrides.platform ?? "antigravity",
    display_name: overrides.display_name ?? "Antigravity",
    base_dir: overrides.base_dir ?? "/workspace/.gemini/antigravity",
    host_id: overrides.host_id ?? "host-test",
    last_sync: "2026-11-17T00:00:00.000Z",
    sync_status: "healthy",
    total_blobs: 1,
    total_records: 1,
    total_fragments: 1,
    total_atoms: 1,
    total_sessions: 1,
    total_turns: 1,
    ...overrides,
  };
}

function createProject(id: string, name: string): ProjectIdentity {
  return {
    project_id: id,
    project_revision_id: `${id}:r1`,
    display_name: name,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/gu, "-"),
    linkage_state: "committed",
    confidence: 1,
    link_reason: "repo_root_match",
    manual_override_status: "none",
    primary_workspace_path: `/workspace/${name.toLowerCase()}`,
    source_platforms: ["antigravity"],
    host_ids: ["host-test"],
    committed_turn_count: 1,
    candidate_turn_count: 0,
    session_count: 1,
    created_at: "2026-11-10T00:00:00.000Z",
    updated_at: "2026-11-17T00:00:00.000Z",
    project_last_activity_at: "2026-11-17T00:00:00.000Z",
  };
}

function createSession(source: SourceStatus, overrides: Partial<SessionProjection> = {}): SessionProjection {
  return {
    id: overrides.id ?? `session-${source.slot_id}`,
    source_id: source.id,
    source_platform: source.platform,
    host_id: source.host_id,
    title: overrides.title ?? "Usage test session",
    created_at: "2026-11-10T00:00:00.000Z",
    updated_at: "2026-11-17T00:00:00.000Z",
    turn_count: 1,
    model: overrides.model ?? "gemini-4-carbon",
    working_directory: overrides.working_directory ?? "/workspace/alpha",
    sync_axis: "current",
    ...overrides,
  };
}

function createTurn(
  source: SourceStatus,
  session: SessionProjection,
  overrides: Partial<UserTurnProjection> = {},
): UserTurnProjection {
  const id = overrides.id ?? "turn-1";
  const startedAt = overrides.submission_started_at ?? "2026-11-16T10:00:00.000Z";
  return {
    id,
    revision_id: `${id}:r1`,
    turn_id: id,
    turn_revision_id: `${id}:r1`,
    user_messages: [
      {
        id: `msg-${id}`,
        raw_text: "Prompt",
        canonical_text: "Prompt",
        display_segments: [{ type: "text", content: "Prompt" }],
        sequence: 0,
        is_injected: false,
        created_at: startedAt,
        atom_refs: [`atom-${id}`],
      },
    ],
    raw_text: "Prompt",
    canonical_text: "Prompt",
    display_segments: [{ type: "text", content: "Prompt" }],
    created_at: startedAt,
    submission_started_at: startedAt,
    last_context_activity_at: startedAt,
    session_id: session.id,
    source_id: source.id,
    project_id: overrides.project_id,
    link_state: overrides.project_id ? "committed" : "unlinked",
    sync_axis: "current",
    value_axis: "active",
    retention_axis: "keep_raw_and_derived",
    context_ref: `ctx-${id}`,
    context_summary: {
      assistant_reply_count: 1,
      tool_call_count: 0,
      token_usage: { input_tokens: 1_000_000, output_tokens: 100_000, total_tokens: 1_100_000 },
      total_tokens: 1_100_000,
      primary_model: session.model ?? "gemini-4-carbon",
      has_errors: false,
    },
    lineage: {
      atom_refs: [`atom-${id}`],
      candidate_refs: [],
      fragment_refs: [],
      record_refs: [],
      blob_refs: [],
    },
    ...overrides,
  };
}

test("resolveModelPricing maps user gemini aliases, normalized suffixes, and unpriced models", () => {
  const pro = resolveModelPricing("gemini-pro-orchestrator");
  assert.equal(pro.resolved_model, "gemini-4-carbon");
  assert.equal(pro.match_kind, "alias");
  assert.equal(pro.unit_prices?.input, 2);
  assert.equal(pro.unit_prices?.cache_read, 0.1);
  assert.equal(pro.unit_prices?.output, 10);

  const flash = resolveModelPricing("gemini-flash-worker-agy");
  assert.equal(flash.resolved_model, "gemini-4-hydrogen");
  assert.equal(flash.match_kind, "alias");
  assert.equal(flash.unit_prices?.input, 1.5);
  assert.equal(flash.unit_prices?.cache_read, 0.075);
  assert.equal(flash.unit_prices?.output, 7.5);

  const opus = resolveModelPricing("claude-opus-5-5-high");
  assert.equal(opus.resolved_model, "claude-opus-5-5");
  assert.equal(opus.match_kind, "normalized");
  assert.equal(opus.unit_prices?.input, 4);
  assert.equal(opus.unit_prices?.cache_write, 5);
  assert.equal(opus.unit_prices?.output, 20);

  const tiered = resolveModelPricing("gemini-3.8-flash-tiered");
  assert.equal(tiered.resolved_model, "gemini-3.8-flash");
  assert.equal(tiered.match_kind, "normalized");
  assert.equal(tiered.unit_prices?.input, 0.75);

  const unknown = resolveModelPricing("private-local-llm-v9");
  assert.equal(unknown.match_kind, "unpriced");
  assert.equal(unknown.unit_prices, undefined);

  const autoReview = resolveModelPricing("codex-auto-review");
  assert.equal(autoReview.match_kind, "unpriced");
  assert.equal(autoReview.unit_prices, undefined);
});

test("cost computation separates cache read/write, avoids reasoning double-count, and applies dual-layer multipliers", () => {
  const source = createSource();
  const project = createProject("proj-a", "Alpha");
  // Case 1 (Antigravity/Codex style): reasoning_output_tokens included inside output_tokens -> total = input + cache_read + cache_write + output
  // 1M input ($2) + 10M cache_read ($1) + 1M cache_write (default none -> input fallback or cache_write price) + 1M output ($10)
  // Using claude-opus-5-5-high (in:$4, cache_read:$0.2, cache_write:$5, out:$20)
  const sessionA = createSession(source, { id: "s-a", model: "claude-opus-5-5-high" });
  const turnIncludedReasoning = createTurn(source, sessionA, {
    id: "turn-a",
    project_id: project.project_id,
    context_summary: {
      assistant_reply_count: 1,
      tool_call_count: 0,
      primary_model: "claude-opus-5-5-high",
      has_errors: false,
      total_tokens: 13_000_000,
      token_usage: {
        input_tokens: 1_000_000,
        cache_read_input_tokens: 10_000_000,
        cache_creation_input_tokens: 1_000_000,
        cached_input_tokens: 11_000_000,
        output_tokens: 1_000_000,
        reasoning_output_tokens: 400_000, // already inside output_tokens (1+10+1+1 = 13M)
        total_tokens: 13_000_000,
      },
    },
  });

  // Case 2 (OpenCode style): output_tokens excludes reasoning, total = input + output + reasoning
  const sessionB = createSession(source, { id: "s-b", model: "gemini-4-hydrogen" });
  const turnAddedReasoning = createTurn(source, sessionB, {
    id: "turn-b",
    project_id: project.project_id,
    context_summary: {
      assistant_reply_count: 1,
      tool_call_count: 0,
      primary_model: "gemini-4-hydrogen", // in:$1.5, out:$7.5
      has_errors: false,
      total_tokens: 1_500_000,
      token_usage: {
        input_tokens: 1_000_000,
        output_tokens: 300_000,
        reasoning_output_tokens: 200_000, // 1M + 300k + 200k = 1.5M
        total_tokens: 1_500_000,
      },
    },
  });

  const pricing = parseUsagePricingInput({
    schema: "cchistory-lite-pricing/v1",
    multipliers: {
      "claude-opus-5-5": {
        model: 2,
        cache_read: 1.5,
      },
    },
    quota: {
      weekly_usd: 100,
    },
  });

  const overview = computeUsageOverview({
    filters: { pricing, time_preset: "week" },
    listResolvedTurns: () => [turnIncludedReasoning, turnAddedReasoning],
    listResolvedSessions: () => [sessionA, sessionB],
    listSources: () => [source],
    listProjects: () => [project],
  });

  // turnA list cost: in=4, cache_read=10*0.2=2, cache_write=5, out=20 => 31
  // turnA adj cost (model=2, cache_read=1.5): in=8, cache_read=2*2*1.5=6, cache_write=10, out=40 => 64
  // turnB list cost: in=1.5, non_reasoning_out=0.3*7.5=2.25, reasoning=0.2*7.5=1.5 => 5.25 (adj=5.25)
  assert.ok(Math.abs((overview.cost?.list_cost_usd ?? 0) - 36.25) < 1e-6);
  assert.ok(Math.abs((overview.cost?.adjusted_cost_usd ?? 0) - 69.25) < 1e-6);
  assert.ok(Math.abs((overview.cost?.quota_percent ?? 0) - 69.25) < 1e-6);
  assert.equal(overview.total_cache_read_input_tokens, 10_000_000);
  assert.equal(overview.total_cache_creation_input_tokens, 1_000_000);
  assert.equal(overview.total_billable_output_tokens, 1_500_000);
});

test("independent turn_id=null usage events contribute to cost and rollup without inventing user turns", () => {
  const source = createSource();
  const project = createProject("proj-null", "OrphanCheck");
  const session = createSession(source, {
    id: "s-orphan",
    primary_project_id: project.project_id,
    model: "gemini-3.8-flash-tiered",
    usage_events: [
      {
        id: "evt-background-1",
        turn_id: null,
        created_at: "2026-11-16T08:00:00.000Z",
        model: "gemini-3.8-flash-tiered",
        token_usage: {
          input_tokens: 2_000_000,
          output_tokens: 1_000_000,
          total_tokens: 3_000_000,
        },
      },
    ],
  });
  const zeroTurn = createTurn(source, session, {
    id: "turn-zero",
    project_id: project.project_id,
    submission_started_at: "2026-11-16T07:59:00.000Z",
    context_summary: {
      assistant_reply_count: 0,
      tool_call_count: 0,
      zero_token_reason: "no_assistant_reply",
      has_errors: false,
    },
  });

  const modelRollup = computeUsageRollup({
    dimension: "model",
    filters: { pricing: { quota: { weekly_usd: 10.5 } }, time_preset: "week" },
    listResolvedTurns: () => [zeroTurn],
    listResolvedSessions: () => [session],
    listSources: () => [source],
    listProjects: () => [project],
  });

  assert.equal(modelRollup.rows.length, 1);
  assert.equal(modelRollup.rows[0]?.key, "gemini-3.8-flash-tiered");
  assert.equal(modelRollup.rows[0]?.turn_count, 0);
  assert.equal(modelRollup.rows[0]?.usage_event_count, 1);
  assert.equal(modelRollup.rows[0]?.total_tokens, 3_000_000);
  // gemini-3.8-flash: in 0.75/1M * 2M = 1.50, out 3.75/1M * 1M = 3.75 => 5.25 USD -> 50% of 10.50
  assert.ok(Math.abs((modelRollup.rows[0]?.cost?.list_cost_usd ?? 0) - 5.25) < 1e-6);
  assert.ok(Math.abs((modelRollup.rows[0]?.cost?.quota_percent ?? 0) - 50) < 1e-6);
});

test("multi-dimension matrix and cross-filtered breakdown filter across Project × Model × Source × Time", () => {
  const srcAgy = createSource({ id: "src-agy", slot_id: "antigravity", platform: "antigravity", display_name: "Antigravity" });
  const srcClaude = createSource({ id: "src-cc", slot_id: "claude_code", platform: "claude_code", display_name: "Claude Code" });
  const projA = createProject("proj-a", "Alpha");
  const projB = createProject("proj-b", "Beta");

  const s1 = createSession(srcAgy, { id: "s1", model: "gemini-pro-orchestrator" });
  const s2 = createSession(srcClaude, { id: "s2", model: "claude-opus-5-5-high" });

  const t1 = createTurn(srcAgy, s1, {
    id: "t1",
    project_id: projA.project_id,
    submission_started_at: "2026-11-16T10:00:00.000Z", // 2026-11-16
    context_summary: {
      assistant_reply_count: 1,
      tool_call_count: 0,
      primary_model: "gemini-pro-orchestrator",
      has_errors: false,
      token_usage: { input_tokens: 1_000_000, output_tokens: 100_000, total_tokens: 1_100_000 },
      total_tokens: 1_100_000,
    },
  });
  const t2 = createTurn(srcClaude, s2, {
    id: "t2",
    project_id: projB.project_id,
    submission_started_at: "2026-11-17T01:00:00.000Z",
    context_summary: {
      assistant_reply_count: 1,
      tool_call_count: 0,
      primary_model: "claude-opus-5-5-high",
      has_errors: false,
      token_usage: { input_tokens: 500_000, output_tokens: 50_000, total_tokens: 550_000 },
      total_tokens: 550_000,
    },
  });

  const data = {
    listResolvedTurns: () => [t1, t2],
    listResolvedSessions: () => [s1, s2],
    listSources: () => [srcAgy, srcClaude],
    listProjects: () => [projA, projB],
  };

  const matrix = computeUsageMatrix({
    ...data,
    dimensions: ["project", "model", "source", "day"],
    filters: { timezone: "UTC" },
    sortBy: "tokens",
  });
  assert.equal(matrix.rows.length, 2);
  assert.deepEqual(matrix.rows[0]?.keys, ["proj-a", "gemini-pro-orchestrator", "src-agy", "2026-11-16"]);
  assert.equal(matrix.rows[0]?.labels[0], "Alpha");
  assert.equal(matrix.rows[0]?.total_tokens, 1_100_000);

  const breakdown = computeUsageBreakdown({
    ...data,
    filters: {
      timezone: "UTC",
      project_ids: ["proj-a"],
      source_ids: ["src-agy"],
      time_keys: ["2026-11-16"],
    },
    time_dimension: "day",
    matrix_dimensions: ["project", "model", "source", "day"],
  });
  assert.equal(breakdown.overview.total_tokens, 1_100_000);
  assert.equal(breakdown.by_model.rows.length, 1);
  assert.equal(breakdown.by_model.rows[0]?.key, "gemini-pro-orchestrator");
  assert.equal(breakdown.model_resolutions[0]?.resolved_model, "gemini-4-carbon");
});

test("parseUsagePricingInput handles raw models.dev/api.json dumps and timezone week modes", () => {
  const parsed = parseUsagePricingInput({
    anthropic: {
      id: "anthropic",
      models: {
        "claude-test-1": {
          id: "claude-test-1",
          cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
        },
      },
    },
  });
  const hit = resolveModelPricing("claude-test-1", parsed);
  assert.equal(hit.match_kind, "custom");
  assert.equal(hit.unit_prices?.input, 3);
  assert.equal(hit.unit_prices?.cache_write, 3.75);

  // Verify Asia/Shanghai timezone shifts 2026-11-16T20:00:00Z to 2026-11-17 04:00 local time
  const nowMs = Date.parse("2026-11-17T12:00:00+08:00");
  const isoWeek = resolveWeekBucket(Date.parse("2026-11-16T20:00:00Z"), {
    timeZone: "Asia/Shanghai",
    weekMode: "iso_week",
    nowMs,
  });
  assert.equal(isoWeek.key, "2026-W47");

  const rollingBounds = resolveTimeWindowBounds("week", {
    timezone: "Asia/Shanghai",
    week_mode: "rolling_7d",
    now_ms: nowMs,
  });
  assert.equal(rollingBounds.after_date, "2026-11-10");
  assert.equal(rollingBounds.before_date, "2026-11-17");

  const relative7d = parseDateOrRelativeStart("7d", { timezone: "UTC", now_ms: nowMs });
  assert.equal(relative7d.preset, "7d");
  assert.ok((relative7d.after_ts ?? 0) < nowMs);
});

test("Grok Build names use generic matching and the current xAI catalog with long-context rates", () => {
  for (const name of ["grok-4.6-build", "xai/grok-4.6-build", "x-ai/grok-4.6-build", "grok-4.7-build", "xai/grok-4.7-build", "x-ai/grok-4.7-build"]) {
    const pricing = resolveModelPricing(name);
    assert.equal(pricing.resolved_model, name.includes("4.7") ? "grok-4.7" : "grok-4.6");
    assert.equal(pricing.unit_prices!.input, 2);
    assert.equal(pricing.unit_prices!.output, 6);
    assert.equal(pricing.unit_prices!.cache_read, 0.5);
    assert.deepEqual(pricing.unit_prices!.context_tiers, [{ above_input_tokens: 200000, input: 4, output: 12, cache_read: 1 }]);
  }
  const custom = resolveModelPricing("grok-4.6-build", parseUsagePricingInput({
    prices: { "grok-4.6-build": { input: 3, output: 9 } },
  }));
  assert.equal(custom.match_kind, "custom");
  assert.equal(custom.unit_prices!.input, 3);
});

test("context pricing is selected per call and costs agree across grouped statistics", () => {
  const source = createSource({ slot_id: "codex", platform: "codex" });
  const session = createSession(source, { model: "grok-4.6-build" });
  const small = { input_tokens: 100000, cache_read_input_tokens: 100000, output_tokens: 10, total_tokens: 200010 };
  const large = { input_tokens: 100001, cache_read_input_tokens: 100000, output_tokens: 10, total_tokens: 200011 };
  const turn = createTurn(source, session);
  turn.context_summary.token_usage = { input_tokens: 300001, cache_read_input_tokens: 300000, output_tokens: 30, total_tokens: 600031 };
  session.usage_events = [small, small, large].map((token_usage, i) => ({ id: `call-${i}`, turn_id: turn.id,
    model: session.model, created_at: turn.created_at, token_usage }));
  const result = computeUsageBreakdown({ filters: { timezone: "UTC" },
    listResolvedSessions: () => [session], listResolvedTurns: () => [turn],
    listSources: () => [source], listProjects: () => [], matrix_dimensions: ["model", "day"] });
  // Two calls at exactly 200K use base rates; only the 200001-input call uses the tier.
  const expected = 2 * 0.25006 + 0.500124;
  assert.ok(Math.abs(result.overview.cost!.list_cost_usd - expected) < 1e-12);
  assert.equal(result.overview.total_turns, 1);
  assert.equal(result.overview.usage_event_count, 3);
  assert.ok(Math.abs(result.model_resolutions[0]!.list_cost_usd - expected) < 1e-12);
  assert.ok(Math.abs(result.matrix!.rows[0]!.cost.list_cost_usd - expected) < 1e-12);
});

test("models.dev and local pricing configs preserve validated context tiers", () => {
  const prices = { input: 1, output: 2, tiers: [
    { tier: { type: "context", size: 1000 }, input: 3, cache_read: 0.3, output: 4 },
    { tier: { type: "context", size: -1 }, input: 999 },
    { tier: { type: "output", size: 2000 }, output: 999 },
  ] };
  const config = parseUsagePricingInput({ xai: { models: { "fixture-model": { cost: prices } } } });
  const entry = config.catalog_overrides!["fixture-model"]!;
  assert.deepEqual(entry.prices.context_tiers, [{ above_input_tokens: 1000, input: 3, output: 4, cache_read: 0.3 }]);
  const roundTrip = parseUsagePricingInput({ catalog_overrides: { "fixture-model": entry } });
  assert.deepEqual(roundTrip.catalog_overrides, config.catalog_overrides);
});

test("Grok Build Fast keeps its own whole-request rates across aliases and context tiers", () => {
  for (const name of ["grok-4.7-build-fast", "xai/grok-4.7-build-fast", "x-ai/grok-4.7-build-fast", "grok-4.7-fast"]) {
    const resolved = resolveModelPricing(name);
    assert.equal(resolved.resolved_model, "grok-4.7-build-fast");
    assert.deepEqual(resolved.unit_prices, { input: 4, output: 12, cache_read: 1,
      context_tiers: [{ above_input_tokens: 200000, input: 6, output: 18, cache_read: 1.5 }] });
  }
  const source = createSource({ slot_id: "grok", platform: "grok" });
  const session = createSession(source, { model: "grok-4.7-build-fast" });
  const turn = createTurn(source, session);
  turn.context_summary.token_usage = { input_tokens: 200001, cache_read_input_tokens: 200000, output_tokens: 20, total_tokens: 400021 };
  session.usage_events = [
    { input_tokens: 100000, cache_read_input_tokens: 100000, output_tokens: 10, total_tokens: 200010 },
    { input_tokens: 100001, cache_read_input_tokens: 100000, output_tokens: 10, total_tokens: 200011 },
  ].map((token_usage, index) => ({ id: `fast-${index}`, turn_id: turn.id, model: session.model, created_at: turn.created_at, token_usage }));
  const result = computeUsageBreakdown({ filters: { timezone: "UTC" }, listResolvedSessions: () => [session],
    listResolvedTurns: () => [turn], listSources: () => [source], listProjects: () => [], matrix_dimensions: ["model"] });
  const expected = 0.50012 + 0.750186;
  assert.ok(Math.abs(result.overview.cost!.list_cost_usd - expected) < 1e-12);
  assert.ok(Math.abs(result.model_resolutions[0]!.list_cost_usd - expected) < 1e-12);
  const custom = resolveModelPricing("grok-4.7-build-fast", parseUsagePricingInput({
    prices: { "grok-4.7-build-fast": { input: 8, output: 24 } },
  }));
  assert.equal(custom.match_kind, "custom");
  assert.equal(custom.unit_prices!.input, 8);
});

test("decorated standard and Fast calls reconcile across statistics while unknown variants retain tokens", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../mock_data/fixtures/pricing-catalog/model-names.json", import.meta.url), "utf8"));
  const source = createSource({ slot_id: "codex", platform: "codex" });
  const session = createSession(source);
  const turn = createTurn(source, session);
  session.usage_events = fixture.usage_calls.map(({ model, ...token_usage }: { model: string }) => ({
    id: `fixture-${model}`, turn_id: turn.id, model, token_usage, created_at: turn.created_at,
  }));
  const pricing = { aliases: { "private-xai": "grok-4.7" } };
  const data = { filters: { timezone: "UTC", pricing }, listResolvedSessions: () => [session],
    listResolvedTurns: () => [turn], listSources: () => [source], listProjects: () => [] };
  const result = computeUsageBreakdown({ ...data, matrix_dimensions: ["model", "day"] });
  const expected = 0.25006 + 0.50012 + 0.750186;
  assert.equal(result.overview.total_tokens, 603031);
  assert.equal(result.overview.total_turns, 1);
  assert.equal(result.overview.usage_event_count, 4);
  assert.equal(result.overview.cost!.unpriced_tokens, 3000);
  assert.ok(Math.abs(result.overview.cost!.list_cost_usd - expected) < 1e-12);
  assert.ok(Math.abs(result.model_resolutions.reduce((sum, item) => sum + item.list_cost_usd, 0) - expected) < 1e-12);
  assert.ok(Math.abs(result.matrix!.rows.reduce((sum, item) => sum + item.cost.list_cost_usd, 0) - expected) < 1e-12);
  // In-memory calibration mutates this same object; aggregation must use its current value.
  pricing.aliases["private-xai"] = "grok-4.6";
  const calibrated = computeUsageOverview(data);
  assert.equal(calibrated.total_tokens, 603031);
  assert.equal(calibrated.cost!.unpriced_tokens, 203011);
  assert.ok(Math.abs(calibrated.cost!.list_cost_usd - 0.75018) < 1e-12);
});

test("gemini-4-neon resolves official Google pricing across variants and bills reasoning at output rate", () => {
  for (const name of ["gemini-4-neon", "google/gemini-4-neon", "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-thinking"]) {
    const resolved = resolveModelPricing(name);
    assert.equal(resolved.resolved_model, "gemini-4-neon");
    assert.equal(resolved.provider, "google");
    assert.deepEqual(resolved.unit_prices, { input: 3, output: 15, cache_read: 0.15 });
  }
  const source = createSource({ slot_id: "antigravity", platform: "antigravity" });
  const session = createSession(source, { model: "gemini-4-neon" });
  const turn = createTurn(source, session, {
    context_summary: {
      assistant_reply_count: 1,
      tool_call_count: 0,
      primary_model: "gemini-4-neon",
      has_errors: false,
      token_usage: {
        input_tokens: 1_000_000,
        cache_read_input_tokens: 1_000_000,
        output_tokens: 2_000_000,
        reasoning_output_tokens: 1_000_000,
        total_tokens: 4_000_000,
      },
    },
  });
  const overview = computeUsageOverview({
    filters: { timezone: "UTC" },
    listResolvedSessions: () => [session],
    listResolvedTurns: () => [turn],
    listSources: () => [source],
    listProjects: () => [],
  });
  // $3.00 input + $0.15 cache_read + $15.00 non-reasoning output + $15.00 reasoning = $33.15
  assert.ok(Math.abs(overview.cost!.list_cost_usd - 33.15) < 1e-12);
  // Cache savings: 1M * ($3.00 - $0.15) = $2.85
  assert.ok(Math.abs((overview.cost!.cache_list_savings_usd ?? 0) - 2.85) < 1e-12);
});

test("gpt-6.2-sol and gpt-6.2-astra resolve official OpenAI pricing with Astra at 4x Sol", () => {
  for (const name of ["gpt-6.2-sol", "openai/gpt-6.2-sol", "gpt-6.2-sol-high"]) {
    const resolved = resolveModelPricing(name);
    assert.equal(resolved.resolved_model, "gpt-6.2-sol");
    assert.equal(resolved.provider, "openai");
    assert.deepEqual(resolved.unit_prices, { input: 2, output: 10, cache_read: 0.1 });
  }
  for (const name of ["gpt-6.2-astra", "openai/gpt-6.2-astra", "gpt-6.2-astra-high"]) {
    const resolved = resolveModelPricing(name);
    assert.equal(resolved.resolved_model, "gpt-6.2-astra");
    assert.equal(resolved.provider, "openai");
    assert.deepEqual(resolved.unit_prices, { input: 8, output: 40, cache_read: 0.4 });
  }
  const sol = resolveModelPricing("gpt-6.1-sol");
  const six = resolveModelPricing("gpt-6-sol");
  const astra6 = resolveModelPricing("gpt-6-astra");
  assert.equal(sol.resolved_model, "gpt-6.1-sol");
  assert.equal(six.resolved_model, "gpt-6-sol");
  assert.equal(astra6.resolved_model, "gpt-6-astra");
  assert.equal(six.unit_prices?.cache_read, 0.2);
  assert.equal(astra6.unit_prices?.input, 10);

  const source = createSource({ slot_id: "codex", platform: "codex" });
  const session = createSession(source, { model: "gpt-6.2-sol" });
  const turn = createTurn(source, session, {
    context_summary: {
      assistant_reply_count: 1,
      tool_call_count: 0,
      primary_model: "gpt-6.2-sol",
      has_errors: false,
      token_usage: {
        input_tokens: 1_000_000,
        cache_read_input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        reasoning_output_tokens: 0,
        total_tokens: 3_000_000,
      },
    },
  });
  const overview = computeUsageOverview({
    filters: { timezone: "UTC" },
    listResolvedSessions: () => [session],
    listResolvedTurns: () => [turn],
    listSources: () => [source],
    listProjects: () => [],
  });
  // $2.00 input + $0.10 cache_read + $10.00 output = $12.10
  assert.ok(Math.abs(overview.cost!.list_cost_usd - 12.1) < 1e-12);
  const astraSession = createSession(source, { id: "session-astra", model: "gpt-6.2-astra" });
  const astraTurn = createTurn(source, astraSession, {
    context_summary: {
      assistant_reply_count: 1,
      tool_call_count: 0,
      primary_model: "gpt-6.2-astra",
      has_errors: false,
      token_usage: {
        input_tokens: 1_000_000,
        cache_read_input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        reasoning_output_tokens: 0,
        total_tokens: 3_000_000,
      },
    },
  });
  const astraOverview = computeUsageOverview({
    filters: { timezone: "UTC" },
    listResolvedSessions: () => [astraSession],
    listResolvedTurns: () => [astraTurn],
    listSources: () => [source],
    listProjects: () => [],
  });
  // $8.00 input + $0.40 cache_read + $40.00 output = $48.40 (4x Sol)
  assert.ok(Math.abs(astraOverview.cost!.list_cost_usd - 48.4) < 1e-12);
  // Built-in Codex cache-read 2x rule adjusts cache_read from $0.10 -> $0.20 (Sol) and $0.40 -> $0.80 (Astra)
  assert.ok(Math.abs(overview.cost!.adjusted_cost_usd - 12.2) < 1e-12);
  assert.ok(Math.abs(astraOverview.cost!.adjusted_cost_usd - 48.8) < 1e-12);
});

test("built-in pricing rules apply Codex cache_read 1.5x/2x (while Antigravity subagent stays 1x) and support scoped custom rules", () => {
  const agySource = createSource({ id: "src-agy", slot_id: "antigravity", platform: "antigravity" });
  const codexSource = createSource({ id: "src-codex", slot_id: "codex", platform: "codex" });
  const claudeSource = createSource({ id: "src-claude", slot_id: "claude_code", platform: "claude_code" });

  const agyMain = createSession(agySource, { id: "sess-agy-main", model: "gemini-4-neon" });
  const agySub = createSession(agySource, {
    id: "sess-agy-sub",
    model: "gemini-4-neon",
    execution_role: "subagent",
    agent_name: "research",
  });
  const agyCustom = createSession(agySource, {
    id: "sess-agy-custom",
    model: "gemini-4-neon",
    execution_role: "custom_agent",
    agent_name: "my-reviewer",
  });
  const claudeSub = createSession(claudeSource, {
    id: "sess-claude-sub",
    model: "gemini-4-neon",
    execution_role: "subagent",
  });
  const codexSol61 = createSession(codexSource, { id: "sess-codex-61", model: "gpt-6.1-sol-high" });
  const codexAstra6 = createSession(codexSource, { id: "sess-codex-6a", model: "gpt-6-astra" });
  const codexSol62 = createSession(codexSource, { id: "sess-codex-62", model: "gpt-6.2-sol" });
  const nonCodexSol61 = createSession(claudeSource, { id: "sess-other-61", model: "gpt-6.1-sol" });

  const make1MTurn = (source: SourceStatus, session: SessionProjection, id: string, model: string) =>
    createTurn(source, session, {
      id,
      context_summary: {
        assistant_reply_count: 1,
        tool_call_count: 0,
        primary_model: model,
        has_errors: false,
        token_usage: {
          input_tokens: 1_000_000,
          cache_read_input_tokens: 1_000_000,
          output_tokens: 1_000_000,
          reasoning_output_tokens: 0,
          total_tokens: 3_000_000,
        },
      },
    });

  const sessions = [agyMain, agySub, agyCustom, claudeSub, codexSol61, codexAstra6, codexSol62, nonCodexSol61];
  const turns = [
    make1MTurn(agySource, agyMain, "t-agy-main", "gemini-4-neon"),
    make1MTurn(agySource, agySub, "t-agy-sub", "gemini-4-neon"),
    make1MTurn(agySource, agyCustom, "t-agy-custom", "gemini-4-neon"),
    make1MTurn(claudeSource, claudeSub, "t-claude-sub", "gemini-4-neon"),
    make1MTurn(codexSource, codexSol61, "t-codex-61", "gpt-6.1-sol-high"),
    make1MTurn(codexSource, codexAstra6, "t-codex-6a", "gpt-6-astra"),
    make1MTurn(codexSource, codexSol62, "t-codex-62", "gpt-6.2-sol"),
    make1MTurn(claudeSource, nonCodexSol61, "t-other-61", "gpt-6.1-sol"),
  ];
  const sources = [agySource, codexSource, claudeSource];

  const breakdown = computeUsageBreakdown({
    filters: { timezone: "UTC" },
    listResolvedSessions: () => sessions,
    listResolvedTurns: () => turns,
    listSources: () => sources,
    listProjects: () => [],
  });
  const bySess = new Map((breakdown.by_session?.rows ?? []).map((row) => [row.key, row]));

  // gemini-4-neon 1M in ($3) + 1M CR ($0.15) + 1M out ($15) = $18.15 list
  // Antigravity subagent/custom_agent 4x built-in rule is retired; all Antigravity roles stay 1x by default
  assert.ok(Math.abs(bySess.get("sess-agy-main")!.cost!.list_cost_usd - 18.15) < 1e-12);
  assert.ok(Math.abs(bySess.get("sess-agy-main")!.cost!.adjusted_cost_usd - 18.15) < 1e-12);
  assert.ok(Math.abs(bySess.get("sess-agy-sub")!.cost!.list_cost_usd - 18.15) < 1e-12);
  assert.ok(Math.abs(bySess.get("sess-agy-sub")!.cost!.adjusted_cost_usd - 18.15) < 1e-12);
  assert.ok(Math.abs(bySess.get("sess-agy-custom")!.cost!.adjusted_cost_usd - 18.15) < 1e-12);
  assert.equal(bySess.get("sess-agy-custom")!.session_meta?.role, "custom_agent");
  // Non-Antigravity subagent stays 1x
  assert.ok(Math.abs(bySess.get("sess-claude-sub")!.cost!.adjusted_cost_usd - 18.15) < 1e-12);

  // Codex gpt-6.1-sol: $2 + $0.10*1.5 + $10 = $12.15 (list $12.10); non-Codex stays $12.10
  assert.ok(Math.abs(bySess.get("sess-codex-61")!.cost!.list_cost_usd - 12.1) < 1e-12);
  assert.ok(Math.abs(bySess.get("sess-codex-61")!.cost!.adjusted_cost_usd - 12.15) < 1e-12);
  assert.ok(Math.abs(bySess.get("sess-other-61")!.cost!.adjusted_cost_usd - 12.1) < 1e-12);

  // Codex gpt-6-astra: $10 + $1*2 + $50 = $62.00 (list $61.00); Codex gpt-6.2-sol: $2 + $0.10*2 + $10 = $12.20
  assert.ok(Math.abs(bySess.get("sess-codex-6a")!.cost!.list_cost_usd - 61) < 1e-12);
  assert.ok(Math.abs(bySess.get("sess-codex-6a")!.cost!.adjusted_cost_usd - 62) < 1e-12);
  assert.ok(Math.abs(bySess.get("sess-codex-62")!.cost!.adjusted_cost_usd - 12.2) < 1e-12);

  // Applied rule summaries track hits accurately (Antigravity 4x built-in is retired)
  const appliedById = new Map((breakdown.applied_rules ?? []).map((rule) => [rule.id, rule]));
  assert.equal(appliedById.get("builtin:antigravity-agent-4x"), undefined);
  assert.equal(appliedById.get("builtin:codex-gpt-6.1-sol-cache-read")?.matched_call_count, 1);
  assert.equal(appliedById.get("builtin:codex-gpt-6-cache-read")?.matched_call_count, 2);

  // Per-component rule_adjusted_cost_usd and rule_adjusted_tokens split 1x vs adjusted portions accurately
  const byModelRow = new Map(breakdown.by_model.rows.map((row) => [row.key, row]));
  const neonRow = byModelRow.get("gemini-4-neon")!;
  assert.ok(Math.abs((neonRow.cost?.adjusted_cost_usd ?? 0) - 72.6) < 1e-12);
  assert.equal(neonRow.cost?.rule_adjusted_cost_usd, 0);
  assert.equal(neonRow.cost?.rule_adjusted_tokens, 0);
  // Codex gpt-6.1-sol-high only adjusts cache_read (1M tokens, $0.10 * 1.5 = $0.15); input ($2) & output ($10) stay 1x
  const sol61Row = byModelRow.get("gpt-6.1-sol-high")!;
  assert.ok(Math.abs((sol61Row.cost?.adjusted_cost_usd ?? 0) - 12.15) < 1e-12);
  assert.ok(Math.abs((sol61Row.cost?.rule_adjusted_cost_usd ?? 0) - 0.15) < 1e-12);
  assert.equal(sol61Row.cost?.rule_adjusted_tokens, 1_000_000);
  // Non-Codex gpt-6.1-sol has zero rule-adjusted portion
  const other61Row = byModelRow.get("gpt-6.1-sol")!;
  assert.equal(other61Row.cost?.rule_adjusted_cost_usd, 0);
  assert.equal(other61Row.cost?.rule_adjusted_tokens, 0);

  // Unpriced model matched by an explicit scoped role rule still reports rule_adjusted_tokens for Token bar visualization
  const unpricedSub = createSession(agySource, { id: "sess-agy-unpriced-sub", model: "unpriced-custom", execution_role: "subagent" });
  const unpricedTurn = make1MTurn(agySource, unpricedSub, "t-unpriced-sub", "unpriced-custom");
  const unpricedBreakdown = computeUsageBreakdown({
    filters: {
      timezone: "UTC",
      pricing: {
        schema: "cchistory-lite-pricing/v2",
        rules: [{ id: "custom-agy-sub", match: { source: "antigravity", role: "subagent" }, multiply: 4 }],
      },
    },
    listResolvedSessions: () => [unpricedSub],
    listResolvedTurns: () => [unpricedTurn],
    listSources: () => [agySource],
    listProjects: () => [],
  });
  assert.equal(unpricedBreakdown.overview.cost?.adjusted_cost_usd, 0);
  assert.equal(unpricedBreakdown.overview.cost?.rule_adjusted_cost_usd, 0);
  assert.equal(unpricedBreakdown.overview.cost?.rule_adjusted_tokens, 3_000_000);

  // Per-model matched_rule_details report exact call count and list-cost share (0..1)
  const resolutionByModel = new Map(breakdown.model_resolutions.map((r) => [r.raw_model, r]));
  const neonRes = resolutionByModel.get("gemini-4-neon")!;
  assert.equal(neonRes.multipliers.model, 1);
  assert.equal(neonRes.effective_multiplier, 1);
  assert.equal(neonRes.matched_rule_details, undefined);
  const sol61Res = resolutionByModel.get("gpt-6.1-sol-high")!;
  assert.deepEqual(sol61Res.matched_rule_details, [
    { id: "builtin:codex-gpt-6.1-sol-cache-read", matched_call_count: 1, cost_share: 1 },
  ]);
  // Non-Codex gpt-6.1-sol matches no built-in rules
  assert.equal(resolutionByModel.get("gpt-6.1-sol")?.matched_rule_details, undefined);

  // Overridden context-free rules do not leak zero-hit entries into matched_rule_details
  const overrideBreakdown = computeUsageBreakdown({
    filters: {
      timezone: "UTC",
      pricing: {
        schema: "cchistory-lite-pricing/v2",
        use_builtin_rules: false,
        rules: [
          { id: "global-neon", match: { model: "gemini-4-neon" }, multiply: 2 },
          { id: "agy-override", match: { source: "antigravity", model: "gemini-4-neon" }, multiply: 1, mode: "override" },
        ],
      },
    },
    listResolvedSessions: () => [agyMain],
    listResolvedTurns: () => [turns[0]!],
    listSources: () => [agySource],
    listProjects: () => [],
  });
  assert.deepEqual(overrideBreakdown.model_resolutions[0]?.matched_rule_details, [
    { id: "agy-override", matched_call_count: 1, cost_share: 1 },
  ]);

  // Disabling all built-in rules returns pure list pricing
  const noBuiltin = computeUsageBreakdown({
    filters: { timezone: "UTC", pricing: { use_builtin_rules: false } },
    listResolvedSessions: () => sessions,
    listResolvedTurns: () => turns,
    listSources: () => sources,
    listProjects: () => [],
  });
  assert.equal(noBuiltin.builtin_rules_enabled, false);
  assert.ok(Math.abs(noBuiltin.overview.cost!.adjusted_cost_usd - noBuiltin.overview.cost!.list_cost_usd) < 1e-12);

  // Orthogonal rules multiply, override mode replaces, and built-in IDs can be disabled/overridden in v2 JSON
  const parsedV2 = parseUsagePricingInput({
    schema: "cchistory-lite-pricing/v2",
    rules: [
      { id: "builtin:codex-gpt-6.1-sol-cache-read", enabled: false },
      { id: "builtin:codex-gpt-6-cache-read", parts: { cache_read: 3 } },
      { id: "custom:agy-sub-2x", match: { source: "antigravity", role: ["subagent", "custom_agent"] }, multiply: 2 },
      { name: "Neon 1.5x", match: { model: "gemini-4-neon" }, multiply: 1.5 },
    ],
  });
  const customBreakdown = computeUsageBreakdown({
    filters: { timezone: "UTC", pricing: parsedV2 },
    listResolvedSessions: () => [agySub, codexSol61, codexSol62],
    listResolvedTurns: () => [turns[1]!, turns[4]!, turns[6]!],
    listSources: () => [agySource, codexSource],
    listProjects: () => [],
  });
  const customBySess = new Map((customBreakdown.by_session?.rows ?? []).map((row) => [row.key, row]));
  // Custom Antigravity subagent 2x * Neon 1.5x = 3x ($18.15 * 3 = $54.45)
  assert.ok(Math.abs(customBySess.get("sess-agy-sub")!.cost!.adjusted_cost_usd - 54.45) < 1e-12);
  // Codex gpt-6.1-sol rule disabled -> list price $12.10
  assert.ok(Math.abs(customBySess.get("sess-codex-61")!.cost!.adjusted_cost_usd - 12.1) < 1e-12);
  // Codex gpt-6.2-sol overridden cache_read 3x -> $2 + $0.10*3 + $10 = $12.30
  assert.ok(Math.abs(customBySess.get("sess-codex-62")!.cost!.adjusted_cost_usd - 12.3) < 1e-12);

  // Clean v2 template export emits only modified/custom rules (no boilerplate 1x rows)
  const exported = buildPricingConfigTemplate(customBreakdown.model_resolutions, parsedV2, "UTC");
  assert.equal(exported.schema, "cchistory-lite-pricing/v2");
  assert.equal(exported.multipliers, undefined);
  assert.equal(exported.rules?.length, 4);
  assert.deepEqual(exported.rules?.[0], { id: "builtin:codex-gpt-6.1-sol-cache-read", enabled: false });
  assert.deepEqual(exported.rules?.[1], { id: "builtin:codex-gpt-6-cache-read", parts: { cache_read: 3 } });
});

test("ordinary cache writes do not inherit hour-long writes from another call on the same turn", () => {
  const source = createSource({ slot_id: "claude_code", platform: "claude_code" });
  const session = createSession(source, { model: "claude-sonnet-4-6" });
  const turn = createTurn(source, session);
  turn.context_summary.token_usage = { cache_creation_input_tokens: 2000, cache_creation_1h_input_tokens: 1000, total_tokens: 2000 };
  session.usage_events = [{ cache_creation_1h_input_tokens: 1000 }, {}].map((split, i) => ({
    id: `call-${i}`, turn_id: turn.id, model: session.model, created_at: turn.created_at,
    token_usage: { ...split, cache_creation_input_tokens: 1000, total_tokens: 1000 },
  }));
  const result = computeUsageBreakdown({ filters: { timezone: "UTC" }, listResolvedSessions: () => [session], listResolvedTurns: () => [turn],
    listSources: () => [source], listProjects: () => [] });
  assert.ok(Math.abs(result.overview.cost!.list_cost_usd - 0.00975) < 1e-12);
});

test("known models use catalog/custom pricing while native reported_cost_usd is fallback-only and external flat entries remain authoritative", () => {
  // 1. Known model ignores native reported_cost_usd so catalog pricing, custom overrides, multipliers, and cache savings remain intact.
  const knownNative = createEmptyCostBreakdown();
  addModelUsageToCostBreakdown(
    knownNative,
    "claude-sonnet-4-6",
    {
      input_tokens: 100_000,
      cache_read_input_tokens: 200_000,
      cache_creation_input_tokens: 0,
      non_reasoning_output_tokens: 50_000,
      reasoning_for_billing_tokens: 0,
      total_tokens: 350_000,
      reported_cost_usd: 99.0,
    },
    {
      use_builtin_rules: false,
      rules: [{ id: "in-2x", match: { model: "claude-sonnet-4-6" }, parts: { input: 2 } }],
    },
  );
  // claude-sonnet-4-6: input $3/M ($0.30), cache_read $0.30/M ($0.06), output $15/M ($0.75) => list $1.11, adjusted $1.41
  assert.ok(Math.abs(knownNative.list_cost_usd - 1.11) < 1e-10);
  assert.ok(Math.abs(knownNative.adjusted_cost_usd - 1.41) < 1e-10);
  assert.ok((knownNative.cache_list_savings_usd ?? 0) > 0);
  assert.equal(knownNative.rule_adjusted_tokens, 100_000);

  // 2. Unpriced model falls back to native reported_cost_usd and matches model-scoped rules against m.model.
  const unpricedNative = createEmptyCostBreakdown();
  addModelUsageToCostBreakdown(
    unpricedNative,
    "custom/unlisted-local",
    {
      input_tokens: 500,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      non_reasoning_output_tokens: 500,
      reasoning_for_billing_tokens: 0,
      total_tokens: 1_000,
      reported_cost_usd: 0.42,
    },
    {
      use_builtin_rules: false,
      rules: [{ id: "local-2x", match: { model: "custom/unlisted-local" }, multiply: 2 }],
    },
  );
  assert.ok(Math.abs(unpricedNative.list_cost_usd - 0.42) < 1e-10);
  assert.ok(Math.abs(unpricedNative.adjusted_cost_usd - 0.84) < 1e-10);
  assert.equal(unpricedNative.rule_adjusted_tokens, 1_000);
  assert.equal(unpricedNative.unpriced_tokens, 0);

  // 3. External authoritative billing entry (e.g. OpenRouter CSV digest) overrides catalog and weights 5-part mix by catalog unit prices.
  const externalAuthoritative = createEmptyCostBreakdown();
  addModelUsageToCostBreakdown(
    externalAuthoritative,
    "claude-sonnet-4-6",
    {
      input_tokens: 100_000,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      non_reasoning_output_tokens: 100_000,
      reasoning_for_billing_tokens: 0,
      total_tokens: 200_000,
      reported_cost_usd: 1.80,
      reported_cost_authoritative: true,
    },
    { use_builtin_rules: false },
  );
  assert.ok(Math.abs(externalAuthoritative.list_cost_usd - 1.80) < 1e-10);
  // Output ($15/M) is 5x input ($3/M), so output share of $1.80 should be $1.50 and input share $0.30 (not $0.90/$0.90).
  assert.ok(Math.abs(externalAuthoritative.input_list_cost_usd - 0.30) < 1e-10);
  assert.ok(Math.abs(externalAuthoritative.output_list_cost_usd - 1.50) < 1e-10);
});

test("zero-tariff -plan catalog entries are excluded before prefix fallback so qwen3-max dated variants resolve to paid qwen3-max", () => {
  const dated = resolveModelPricing("qwen3-max-2026-01-23");
  assert.notEqual(dated.match_kind, "unpriced");
  assert.equal(dated.resolved_model, "qwen3-max");
  assert.ok((dated.unit_prices?.input ?? 0) > 0);
  assert.ok((dated.unit_prices?.output ?? 0) > 0);
});

test("high-context tier scales default 1h cache write rate and miss-cost estimation prices 1h writes accurately", () => {
  const tieredPricing = parseUsagePricingInput({
    schema: "cchistory-lite-pricing/v2",
    use_builtin_rules: false,
    catalog_overrides: {
      "custom-tiered-1h": {
        input: 3,
        output: 15,
        cache_read: 0.3,
        cache_write: 3.75,
        cache_write_1h: 6,
        context_tiers: [
          { above_input_tokens: 200_000, input: 6, output: 22.5, cache_read: 0.6, cache_write: 7.5 },
        ],
      },
    },
  });
  const cost = createEmptyCostBreakdown();
  addModelUsageToCostBreakdown(
    cost,
    "custom-tiered-1h",
    {
      input_tokens: 150_000,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 100_000,
      cache_creation_1h_input_tokens: 100_000,
      non_reasoning_output_tokens: 0,
      reasoning_for_billing_tokens: 0,
      total_tokens: 250_000,
      context_input_tokens: 250_000,
    },
    tieredPricing,
  );
  // Active high-context tier has input = $6/M and omits cache_write_1h => 1h rate scales to 2 * $6/M = $12/M.
  // 150K * $6/M ($0.90) + 100K * $12/M ($1.20) = $2.10.
  assert.ok(Math.abs(cost.list_cost_usd - 2.10) < 1e-10);
  assert.ok(Math.abs(cost.cache_write_list_cost_usd - 1.20) < 1e-10);

  // Diagnostics cache-miss extra cost uses cache_write_1h ($6/M) for 1h writes instead of 5m cache_write ($3.75/M).
  const source = createSource({ slot_id: "claude_code", platform: "claude_code" });
  const session = createSession(source, { id: "sess-miss-1h", model: "custom-tiered-1h" });
  const turn = createTurn(source, session, { id: "turn-miss-1h" });
  turn.context_summary.token_usage = {
    input_tokens: 10_000,
    cache_read_input_tokens: 10_000,
    cache_creation_input_tokens: 100_000,
    cache_creation_1h_input_tokens: 100_000,
    output_tokens: 100,
    total_tokens: 120_100,
  };
  session.usage_events = [
    {
      id: "call-1",
      turn_id: turn.id,
      created_at: "2026-11-17T00:00:00.000Z",
      model: "custom-tiered-1h",
      token_usage: { input_tokens: 10_000, cache_read_input_tokens: 10_000, output_tokens: 50, total_tokens: 20_050 },
    },
    {
      id: "call-2",
      turn_id: turn.id,
      created_at: "2026-11-17T00:00:30.000Z",
      model: "custom-tiered-1h",
      token_usage: {
        input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 100_000,
        cache_creation_1h_input_tokens: 100_000,
        output_tokens: 50,
        total_tokens: 100_050,
      },
    },
  ];
  const sourceData = {
    listResolvedSessions: () => [session],
    listResolvedTurns: () => [turn],
    listSources: () => [source],
    listProjects: () => [],
  };
  const diagFilters = { timezone: "UTC", pricing: tieredPricing };
  const { evaluated } = computeUsageDiagnosticsReport({
    rows: buildUsageRows({ ...sourceData, filters: diagFilters }),
    filters: diagFilters,
    sourceData,
  });
  const missCall = evaluated.find(e => e.row.cache_creation_1h_input_tokens === 100_000);
  assert.ok(missCall, "expected evaluated 1h cache miss call");
  // Extra cost over cache_read ($0.30/M) for 100K 1h write ($6.00/M) = ($6.00 - $0.30) * 0.1 = $0.57 (not $0.345 from 5m write).
  assert.ok(Math.abs(missCall.missExtraCostUsd - 0.57) < 1e-10);
});

test("cost-only events with zero tokens pass projection audit and survive usage filtering", () => {
  const source = createSource({ slot_id: "zcode", platform: "zcode" });
  const session = createSession(source, { id: "sess-cost-only", model: "custom/billed-only" });
  const turn = createTurn(source, session, { id: "turn-cost-only" });
  turn.context_summary = {
    assistant_reply_count: 0,
    tool_call_count: 0,
    primary_model: "custom/billed-only",
    has_errors: false,
    token_usage: { reported_cost_usd: 0.07 },
  };
  session.usage_events = [
    {
      id: "ev-cost-only",
      turn_id: turn.id,
      created_at: turn.created_at,
      model: "custom/billed-only",
      token_usage: { reported_cost_usd: 0.07 },
    },
  ];
  const issues = auditProjectionConsistency({
    sources: [source],
    projects: [],
    sessions: [session],
    turns: [turn],
    contexts: [],
  });
  assert.deepEqual(issues, []);
  const breakdown = computeUsageBreakdown({
    filters: { timezone: "UTC" },
    listResolvedSessions: () => [session],
    listResolvedTurns: () => [turn],
    listSources: () => [source],
    listProjects: () => [],
  });
  assert.equal(breakdown.overview.usage_event_count, 1);
  assert.ok(Math.abs((breakdown.overview.cost?.list_cost_usd ?? 0) - 0.07) < 1e-10);

  // Known catalog model cost-only row (0 tokens, reported_cost_usd > 0) must also fall back to reported_cost_usd, not $0.
  const knownCostOnly = createEmptyCostBreakdown();
  addModelUsageToCostBreakdown(
    knownCostOnly,
    "claude-sonnet-4-6",
    {
      input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      non_reasoning_output_tokens: 0,
      reasoning_for_billing_tokens: 0,
      total_tokens: 0,
      reported_cost_usd: 0.07,
    },
    { use_builtin_rules: false },
  );
  assert.ok(Math.abs(knownCostOnly.list_cost_usd - 0.07) < 1e-10);
  assert.ok(Math.abs(knownCostOnly.adjusted_cost_usd - 0.07) < 1e-10);
});

test("single-pass precomputed pricing preserves turn presence on mixed unknown+priced calls and matches full breakdown", () => {
  const source = createSource({ slot_id: "codex", platform: "codex" });
  const session = createSession(source, { id: "sess-mixed-turn", model: "gpt-6.2-sol" });
  const turn = createTurn(source, session, { id: "turn-mixed" });
  turn.context_summary = {
    assistant_reply_count: 2,
    tool_call_count: 0,
    primary_model: "gpt-6.2-sol",
    has_errors: false,
    total_tokens: 2100,
  };
  session.usage_events = [
    {
      id: "ev-1-unknown",
      seq: 0,
      turn_id: turn.id,
      created_at: "2026-12-01T10:00:00.000Z",
      model: "unknown",
      token_usage: { input_tokens: 100, output_tokens: 0, total_tokens: 100 },
    },
    {
      id: "ev-2-priced",
      seq: 1,
      turn_id: turn.id,
      created_at: "2026-12-01T10:01:00.000Z",
      model: "gpt-6.2-sol",
      token_usage: { input_tokens: 500, cache_read_input_tokens: 1000, output_tokens: 500, total_tokens: 2000 },
    },
  ];
  const sourceData = {
    listResolvedSessions: () => [session],
    listResolvedTurns: () => [turn],
    listSources: () => [source],
    listProjects: () => [],
  };
  const filters = { timezone: "UTC" };
  const full = computeUsageBreakdown({
    ...sourceData,
    filters,
    matrix_dimensions: ["source", "model"],
  });
  const cachedDiag = computeUsageDiagnosticsReport({
    rows: buildUsageRows({ ...sourceData, filters }),
    filters,
    sourceData,
  }).report;
  const slim = computeUsageBreakdown({
    ...sourceData,
    filters,
    matrix_dimensions: [],
    include_sessions: false,
    cached_diagnostics: cachedDiag,
  });

  // Same-turn consecutive calls starting with "unknown" must still count the turn as having a primary model.
  assert.equal(full.overview.total_turns, 1);
  assert.equal(full.overview.turns_with_primary_model, 1);
  assert.deepEqual(full.overview.cost?.unpriced_models, ["unknown"]);
  assert.equal(full.overview.cost?.unpriced_tokens, 100);
  assert.equal(full.overview.cost?.priced_tokens, 2000);
  assert.equal(slim.by_session, undefined);
  assert.equal(slim.matrix, undefined);
  assert.equal(slim.diagnostics, cachedDiag);
  assert.ok(Math.abs((slim.overview.cost?.adjusted_cost_usd ?? 0) - (full.overview.cost?.adjusted_cost_usd ?? 0)) < 1e-12);
  assert.deepEqual(slim.model_resolutions, full.model_resolutions);
  assert.deepEqual(slim.applied_rules, full.applied_rules);
  const byModel = computeUsageRollup({ ...sourceData, filters, dimension: "model" });
  assert.deepEqual(byModel.rows, full.by_model.rows);
  for (const cached_diagnostics of [undefined, cachedDiag]) {
    const bySession = computeUsageRollup({ ...sourceData, filters, dimension: "session", cached_diagnostics });
    assert.deepEqual(bySession.rows, full.by_session?.rows);
  }
});

test("custom_reset week bucketing distinguishes repeated DST fall-back hours in Europe/Berlin", () => {
  const source = createSource({ slot_id: "codex", platform: "codex" });
  const session = createSession(source, { id: "sess-dst", model: "claude-sonnet-4-5" });
  const turn = createTurn(source, session, { id: "turn-dst" });
  session.usage_events = [
    {
      id: "ev-cest",
      seq: 0,
      turn_id: turn.id,
      // 02:30 CEST (UTC+2) — still before the 02:00 CET reset boundary
      created_at: "2026-10-25T00:30:00.000Z",
      model: "claude-sonnet-4-5",
      token_usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
    },
    {
      id: "ev-cet",
      seq: 1,
      turn_id: turn.id,
      // 02:30 CET (UTC+1) — same wall-clock hour, after the 02:00 CET reset boundary
      created_at: "2026-10-25T01:30:00.000Z",
      model: "claude-sonnet-4-5",
      token_usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
    },
  ];
  const rows = buildUsageRows({
    listResolvedSessions: () => [session],
    listResolvedTurns: () => [turn],
    listSources: () => [source],
    listProjects: () => [],
    filters: {
      timezone: "Europe/Berlin",
      week_mode: "custom_reset",
      week_start_day: 0,
      week_reset_hour: 2,
    },
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.hour, "2026-10-25 02:00");
  assert.equal(rows[1]!.hour, "2026-10-25 02:00");
  assert.notEqual(rows[0]!.week, rows[1]!.week, "DST fall-back repeated wall-clock hours must not collide in customWeekByHourKey");
  assert.equal(rows[0]!.week, "2026-10-18..2026-10-25");
  assert.equal(rows[1]!.week, "2026-10-25..2026-11-01");
});
