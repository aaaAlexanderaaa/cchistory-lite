import assert from "node:assert/strict";
import test from "node:test";
import { USAGE_DIGEST_SCHEMA, type UsageDigestV1 } from "@cchistory/domain";
import {
  CALENDAR_OTHER_COLOR_SLOT,
  MAX_CALENDAR_DAYS,
  addModelUsageToCostBreakdown, createEmptyCostBreakdown,
  allocateBrickBarCells,
  allocateBrickColumnSlots,
  buildUsageCalendar,
  buildUsageDigestV1,
  computeUsageBreakdownFromRows,
  mergeUsageSourcesToRows,
  parseDateEnd,
  parseDateOrRelativeStart,
  parseUsageDigestInput,
  shiftCalendarWindow,
  type UsageAggregationRow,
} from "./index.js";

function makeRow(overrides: Partial<UsageAggregationRow> = {}): UsageAggregationRow {
  const ts = overrides.timestamp_ms ?? Date.parse("2026-06-15T10:00:00Z");
  const iso = new Date(ts).toISOString();
  const day = overrides.day ?? iso.slice(0, 10);
  const input = overrides.input_tokens ?? 100_000;
  const cr = overrides.cache_read_input_tokens ?? 400_000;
  const cw = overrides.cache_creation_input_tokens ?? 0;
  const out = overrides.output_tokens ?? 20_000;
  const reas = overrides.reasoning_output_tokens ?? 0;
  const total = overrides.total_tokens ?? input + cr + cw + out;
  return {
    context_input_tokens: input + cr + cw,
    created_at: iso,
    is_call_event: true,
    usage_scope: "call",
    native_session_id: "sess-1",
    project_repo_remote: null,
    turn_id: "turn-1",
    session_id: "sess:codex:sess-1",
    session_label: "sess-1",
    source_id: "src:codex:local",
    source_platform: "codex",
    source_label: "Codex (codex)",
    execution_role: "main",
    host_id: "macbook",
    project_id: "proj-1",
    project_label: "cchistory-lite",
    model: "gpt-5",
    timestamp_ms: ts,
    local_hour: 10,
    hour: `${day} 10:00`,
    hour_of_day: "10:00",
    day,
    week: "2026-W25",
    week_label: "2026-W25",
    month: day.slice(0, 7),
    has_token_usage: true,
    input_tokens: input,
    cache_read_input_tokens: cr,
    cache_creation_input_tokens: cw,
    cached_input_tokens: cr + cw,
    output_tokens: out,
    reasoning_output_tokens: reas,
    non_reasoning_output_tokens: Math.max(0, out - reas),
    reasoning_for_billing_tokens: reas,
    billable_output_tokens: out,
    total_tokens: total,
    ...overrides,
  };
}

test("usage-time supports year/365d/90d/180d presets and YYYY / YYYY-MM encapsulation", () => {
  const nowMs = Date.parse("2026-12-01T12:00:00Z");
  const ytd = parseDateOrRelativeStart("year", { timezone: "UTC", now_ms: nowMs });
  assert.equal(ytd.preset, "year");
  assert.equal(ytd.after_date, "2026-01-01");
  assert.equal(ytd.before_date, "2026-12-01");

  const year2026 = parseDateOrRelativeStart("2026", { timezone: "UTC", now_ms: nowMs });
  assert.equal(year2026.after_date, "2026-01-01");
  assert.equal(year2026.before_date, "2026-12-31");

  const nov = parseDateOrRelativeStart("2026-11", { timezone: "UTC", now_ms: nowMs });
  assert.equal(nov.after_date, "2026-11-01");
  assert.equal(nov.before_date, "2026-11-30");

  const end2026 = parseDateEnd("2026", { timezone: "UTC" });
  assert.equal(end2026.before_date, "2026-12-31");

  const endFebLeap = parseDateEnd("2024-02", { timezone: "UTC" });
  assert.equal(endFebLeap.before_date, "2024-02-29");
});

test("usage digest deduplicates overlapping rotated backups, preserves continuing sessions, and merges Git remotes", () => {
  const t1 = Date.parse("2026-05-20T18:00:00Z"); // 2026-05-21 02:00 in Asia/Shanghai!
  const t2 = Date.parse("2026-05-20T19:00:00Z");
  const t3 = Date.parse("2026-09-10T08:00:00Z");

  // Q2 backup has partial session S1 (1 event) without git remote
  const q2Digest = buildUsageDigestV1({
    hostId: "macbook",
    originLabel: "rotate-2026Q2",
    collectedAt: "2026-06-30T00:00:00Z",
    rows: [
      makeRow({
        native_session_id: "s-overlap",
        timestamp_ms: t1,
        total_tokens: 520_000,
        project_label: "cchistory-lite",
        project_repo_remote: null,
      }),
    ],
  });

  // Q3 backup has continued S1 (2 events) with git remote + new session S2
  const q3Digest = buildUsageDigestV1({
    hostId: "macbook",
    originLabel: "rotate-2026Q3",
    collectedAt: "2026-09-30T00:00:00Z",
    projectGitRemotes: new Map([["proj-1", "git@github.com:Alex/cchistory-lite.git"]]),
    rows: [
      makeRow({ native_session_id: "s-overlap", timestamp_ms: t1, turn_id: "t1", total_tokens: 520_000 }),
      makeRow({ native_session_id: "s-overlap", timestamp_ms: t2, turn_id: "t2", total_tokens: 520_000 }),
      makeRow({
        native_session_id: "s-only-q3",
        timestamp_ms: t3,
        turn_id: "t1",
        source_platform: "claude_code",
        source_label: "Claude Code (claude_code)",
        model: "claude-sonnet-4-5",
        total_tokens: 300_000,
      }),
    ],
  });

  // Linux host has DIFFERENT session that happens to reuse "s-overlap" id at a different first_ts + same repo remote
  const linuxDigest = buildUsageDigestV1({
    hostId: "linux-dev",
    collectedAt: "2026-10-01T00:00:00Z",
    projectGitRemotes: new Map([["proj-linux", "https://github.com/alex/cchistory-lite"]]),
    rows: [
      makeRow({
        host_id: "linux-dev",
        native_session_id: "s-overlap",
        timestamp_ms: Date.parse("2026-08-01T10:00:00Z"),
        project_id: "proj-linux",
        project_label: "cchistory",
        total_tokens: 400_000,
      }),
    ],
  });

  // External flat billing digest (OpenRouter) with reported_cost_usd
  const externalDigest: UsageDigestV1 = parseUsageDigestInput({
    schema: USAGE_DIGEST_SCHEMA,
    host_id: "openrouter-api",
    collected_at: "2026-12-01T00:00:00Z",
    entries: [
      {
        date: "2026-11-18",
        source: "openrouter",
        source_label: "OpenRouter",
        model: "custom/unlisted-model-v9",
        input_tokens: 100_000,
        output_tokens: 20_000,
        reported_cost_usd: 4.5,
      },
    ],
  });

  const merged = mergeUsageSourcesToRows({
    digests: [
      { digest: parseUsageDigestInput(q2Digest), filePath: "q2.usage.json" },
      { digest: parseUsageDigestInput(q3Digest), filePath: "q3.usage.json" },
      { digest: parseUsageDigestInput(linuxDigest), filePath: "linux.usage.json" },
      { digest: externalDigest, filePath: "openrouter.usage.json" },
    ],
    timeOptions: { timezone: "Asia/Shanghai", now_ms: Date.parse("2026-12-01T12:00:00Z") },
  });

  // S1 deduped once (Q3's 2-event copy wins over Q2's 1-event copy); Linux's different-ts session kept!
  assert.equal(merged.summary.deduped_overlapping_sessions, 1);
  assert.equal(merged.summary.retained_sessions, 3);
  assert.equal(merged.summary.external_flat_entry_count, 1);
  assert.equal(merged.rows.length, 5); // 2 (S1) + 1 (S2) + 1 (linux) + 1 (openrouter)
  assert.deepEqual(merged.summary.host_ids, ["linux-dev", "macbook", "openrouter-api"]);

  // Cross-timezone re-bucketing: 2026-05-20T18:00:00Z -> 2026-05-21 in Asia/Shanghai
  const s1Rows = merged.rows.filter((r) => r.host_id === "macbook" && r.native_session_id === "s-overlap");
  assert.equal(s1Rows.length, 2);
  assert.equal(s1Rows[0]!.day, "2026-05-21");

  // Cross-host Git remote canonicalization merges macbook + linux-dev into one project
  const breakdown = computeUsageBreakdownFromRows({
    base_rows: merged.rows,
    filters: { timezone: "Asia/Shanghai" },
    digest_merge: merged.summary,
  });
  const remoteProj = breakdown.by_project.rows.find((p) => p.key === "remote:github.com/alex/cchistory-lite");
  assert.ok(remoteProj, "expected merged remote project across hosts");
  assert.equal(remoteProj.total_tokens, 520_000 + 520_000 + 300_000 + 400_000);

  // External flat entry credits reported_cost_usd even for an unlisted model
  const openRouterSource = breakdown.by_source.rows.find((s) => s.key === "openrouter");
  assert.ok(openRouterSource);
  assert.equal(openRouterSource.cost?.list_cost_usd, 4.5);
  assert.equal(openRouterSource.cost?.adjusted_cost_usd, 4.5);
  assert.equal(breakdown.by_host?.rows.length, 3);
});

test("buildUsageDigestV1 deduplicates overlapping multi-root copies inside the same scan", () => {
  const ts = Date.parse("2026-07-01T10:00:00Z");
  const digest = buildUsageDigestV1({
    hostId: "lab",
    rows: [
      makeRow({ source_id: "src:codex:rot1", native_session_id: "dup-sess", timestamp_ms: ts, total_tokens: 100_000 }),
      makeRow({ source_id: "src:codex:rot2", native_session_id: "dup-sess", timestamp_ms: ts, total_tokens: 100_000 }),
      makeRow({ source_id: "src:codex:rot2", native_session_id: "dup-sess", timestamp_ms: ts + 60_000, total_tokens: 120_000 }),
    ],
  });
  assert.equal(digest.sessions?.length, 1);
  assert.equal(digest.sessions?.[0]?.events.length, 2);
});

test("buildUsageCalendar enforces 1-year clamp, computes 2x2 micro-treemap quadrants, top-6+other, and streaks", () => {
  const rows: UsageAggregationRow[] = [
    // Day outside trailing 366-day clamp
    makeRow({ day: "2024-01-05", timestamp_ms: Date.parse("2024-01-05T10:00:00Z"), total_tokens: 50_000 }),
    // Active streak of 3 days in Nov 2026 with mixed sources on the peak day
    makeRow({
      day: "2026-11-16",
      timestamp_ms: Date.parse("2026-11-16T10:00:00Z"),
      source_id: "codex",
      source_platform: "codex",
      source_label: "Codex (codex)",
      total_tokens: 100_000,
    }),
    makeRow({
      day: "2026-11-17",
      timestamp_ms: Date.parse("2026-11-17T10:00:00Z"),
      source_id: "antigravity",
      source_platform: "antigravity",
      source_label: "Antigravity (antigravity)",
      execution_role: "subagent",
      total_tokens: 500_000,
    }),
    makeRow({
      day: "2026-11-18",
      timestamp_ms: Date.parse("2026-11-18T10:00:00Z"),
      source_id: "antigravity",
      source_platform: "antigravity",
      source_label: "Antigravity (antigravity)",
      total_tokens: 1_000_000,
    }),
    makeRow({
      day: "2026-11-18",
      timestamp_ms: Date.parse("2026-11-18T11:00:00Z"),
      source_id: "codex",
      source_platform: "codex",
      source_label: "Codex (codex)",
      total_tokens: 500_000,
    }),
    makeRow({
      day: "2026-11-18",
      timestamp_ms: Date.parse("2026-11-18T12:00:00Z"),
      source_id: "claude_code",
      source_platform: "claude_code",
      source_label: "Claude Code (claude_code)",
      total_tokens: 500_000,
    }),
  ];

  // Unbounded range > 366 days clamps to trailing 366 days
  const clamped = buildUsageCalendar({
    rows,
    filters: { timezone: "UTC" },
    metric: "tokens",
    colorBy: "source",
    fillMode: "scaled",
  });
  assert.equal(clamped.clamped_to_max_year, true);
  assert.equal(clamped.data_min_date, "2024-01-05");
  assert.equal(clamped.data_max_date, "2026-11-18");
  assert.equal(clamped.highlights.total_days, MAX_CALENDAR_DAYS);
  assert.equal(clamped.highlights.active_days, 3);
  assert.equal(clamped.highlights.longest_streak_days, 3);
  assert.equal(clamped.highlights.current_streak_days, 3);
  assert.equal(clamped.highlights.peak_day?.date, "2026-11-18");

  // Peak day is L4 (all 4 quadrants filled): 50% antigravity (slot 0 -> TL+BL), 25% codex, 25% claude_code
  const peakCell = clamped.days.find((d) => d.date === "2026-11-18");
  assert.ok(peakCell);
  assert.equal(peakCell.intensity_level, 4);
  assert.equal(peakCell.quadrants.filter((q) => q >= 0).length, 4);
  assert.equal(peakCell.quadrants[0], 0);
  assert.equal(peakCell.quadrants[2], 0); // column-major contiguous left half!

  // Lightest day (Nov 16) is L1 (1 filled quadrant, 3 unfilled -1 slots) in scaled mode
  const lightCell = clamped.days.find((d) => d.date === "2026-11-16");
  assert.ok(lightCell);
  assert.equal(lightCell.intensity_level, 1);
  assert.equal(lightCell.quadrants.filter((q) => q >= 0).length, 1);

  // Full mode fills all 4 quadrants even on L1 days
  const fullCal = buildUsageCalendar({
    rows,
    filters: { timezone: "UTC" },
    metric: "tokens",
    colorBy: "source",
    fillMode: "full",
    startDate: "2026-11-01",
    endDate: "2026-11-30",
  });
  assert.equal(fullCal.clamped_to_max_year, false);
  const fullLight = fullCal.days.find((d) => d.date === "2026-11-16");
  assert.equal(fullLight?.quadrants.filter((q) => q >= 0).length, 4);

  // More than 2 categories collapse tail into CALENDAR_OTHER_COLOR_SLOT (2, neutral white Other)
  const manyModelRows = Array.from({ length: 8 }, (_, idx) =>
    makeRow({
      day: "2026-11-18",
      timestamp_ms: Date.parse("2026-11-18T10:00:00Z") + idx * 1000,
      model: `model-${idx + 1}`,
      total_tokens: (10 - idx) * 10_000,
    }),
  );
  const modelCal = buildUsageCalendar({
    rows: manyModelRows,
    filters: { timezone: "UTC" },
    metric: "tokens",
    colorBy: "model",
    startDate: "2026-11-01",
    endDate: "2026-11-30",
  });
  assert.equal(modelCal.categories.length, 3);
  assert.equal(modelCal.categories[2]?.is_other, true);
  assert.equal(modelCal.categories[2]?.color_slot, CALENDAR_OTHER_COLOR_SLOT);
  assert.equal(modelCal.categories[2]?.label, "other (6)");

  // Calendar year window shift
  assert.deepEqual(shiftCalendarWindow("2026-01-01", "2026-12-31", -1), {
    startDate: "2025-01-01",
    endDate: "2025-12-31",
  });
});

test("allocateBrickBarCells splits 3x1 (24-step) and 2x1 (16-step) bars with <=2 colors per cell", () => {
  // Exact 3-way 50% / 30% / 20% split across 3 cells (24 eighths -> 12 / 7 / 5)
  const cells3 = allocateBrickBarCells(
    [
      { color_slot: 0, value: 50 },
      { color_slot: 1, value: 30 },
      { color_slot: 2, value: 20 },
    ],
    3,
  );
  assert.deepEqual(cells3, [
    { left_slot: 0, left_eighths: 8, right_slot: -1 },
    { left_slot: 0, left_eighths: 4, right_slot: 1 },
    { left_slot: 1, left_eighths: 3, right_slot: 2 },
  ]);

  // 3-color collision inside cell 1 of a 2x1 (16-step) brick preserves all 3 colors in order
  const cells2 = allocateBrickBarCells(
    [
      { color_slot: 0, value: 62.5 },
      { color_slot: 1, value: 18.75 },
      { color_slot: 2, value: 18.75 },
    ],
    2,
  );
  assert.deepEqual(cells2, [
    { left_slot: 0, left_eighths: 8, right_slot: -1 },
    { left_slot: 1, left_eighths: 4, right_slot: 2 },
  ]);

  // Empty slices return empty cells
  assert.deepEqual(allocateBrickBarCells([], 3), [
    { left_slot: -1, left_eighths: 8, right_slot: -1 },
    { left_slot: -1, left_eighths: 8, right_slot: -1 },
    { left_slot: -1, left_eighths: 8, right_slot: -1 },
  ]);

  // Discrete column slots for transparent stipple `░▒▓█` bricks
  assert.deepEqual(
    allocateBrickColumnSlots(
      [
        { color_slot: 0, value: 65 },
        { color_slot: 1, value: 35 },
      ],
      3,
    ),
    [0, 0, 1],
  );
});

test("one-hour cache writes, recorded costs and turn granularity survive digest rotation", () => {
  const row = makeRow({ model: "claude-sonnet-4-6", input_tokens: 0, cache_read_input_tokens: 0,
    cache_creation_input_tokens: 3000, cache_creation_1h_input_tokens: 2000, output_tokens: 0,
    non_reasoning_output_tokens: 0, total_tokens: 3000, usage_scope: "turn", is_call_event: false });
  const unpricedRow = { ...row, model: "custom/unlisted-local", reported_cost_usd: 0.0045 };
  const digest = buildUsageDigestV1({ hostId: "test", originLabel: "test", collectedAt: row.created_at!,
    rows: [row, unpricedRow] });
  const { rows } = mergeUsageSourcesToRows({ digests: [{ digest: parseUsageDigestInput(digest), filePath: "rotation" }] });
  assert.equal(rows.length, 2);
  const cost = createEmptyCostBreakdown();
  for (const restored of rows) {
    assert.equal(restored.usage_scope, "turn");
    assert.equal(restored.context_input_tokens, undefined);
    addModelUsageToCostBreakdown(cost, restored.model, restored);
  }
  assert.ok(Math.abs(cost.list_cost_usd - (0.00375 + 0.012 + 0.0045)) < 1e-10);

  // Zero 1h cache writes keep the compact 12-element tuple, and negative cost/1h fields degrade safely on merge.
  const plainRow = makeRow({
    model: "claude-sonnet-4-6",
    cache_creation_input_tokens: 1000,
    cache_creation_1h_input_tokens: 0,
  });
  const plainDigest = buildUsageDigestV1({
    hostId: "test",
    originLabel: "test",
    collectedAt: plainRow.created_at!,
    rows: [plainRow],
  });
  assert.equal(plainDigest.sessions?.[0]?.events[0]?.length, 12);

  const negativeFieldsDigest = structuredClone(digest);
  const firstEvent = negativeFieldsDigest.sessions![0]!.events[0]!;
  (firstEvent as unknown[])[12] = -5;
  (firstEvent as unknown[])[13] = -100;
  const mergedNeg = mergeUsageSourcesToRows({ digests: [{ digest: negativeFieldsDigest, filePath: "neg-fields" }] });
  assert.equal(mergedNeg.rows[0]?.reported_cost_usd, undefined);
  assert.equal(mergedNeg.rows[0]?.cache_creation_1h_input_tokens, undefined);

  // Authoritative external flat billing entries preserve entries[] and reported_cost_authoritative across re-export.
  const externalDigest: UsageDigestV1 = {
    schema: USAGE_DIGEST_SCHEMA,
    host_id: "openrouter",
    collected_at: "2026-12-01T00:00:00Z",
    entries: [
      {
        date: "2026-11-18",
        source: "openrouter",
        model: "claude-sonnet-4-6",
        input_tokens: 100_000,
        output_tokens: 10_000,
        reported_cost_usd: 9.99,
      },
    ],
  };
  const firstLoad = mergeUsageSourcesToRows({ digests: [{ digest: externalDigest, filePath: "ext.json" }] });
  const reExported = buildUsageDigestV1({ hostId: "merged", collectedAt: "2026-12-02T00:00:00Z", rows: firstLoad.rows });
  assert.equal(reExported.entries?.length, 1);
  const secondLoad = mergeUsageSourcesToRows({ digests: [{ digest: parseUsageDigestInput(reExported), filePath: "merged.json" }] });
  const roundTripCost = createEmptyCostBreakdown();
  for (const r of secondLoad.rows) addModelUsageToCostBreakdown(roundTripCost, r.model, r, { use_builtin_rules: false });
  assert.ok(Math.abs(roundTripCost.list_cost_usd - 9.99) < 1e-10);
});

test("re-exporting external authoritative entries preserves identity, agent, 1h cache writes, and source without double counting", () => {
  const original: UsageDigestV1 = {
    schema: USAGE_DIGEST_SCHEMA,
    host_id: "billing-host",
    collected_at: "2026-12-01T00:00:00Z",
    entries: [
      {
        timestamp: "2026-11-18T10:00:00.000Z",
        source: "openrouter",
        source_label: "OpenRouter API",
        model: "claude-sonnet-4-6",
        role: "subagent",
        agent_name: "reviewer",
        granularity: "turn",
        session_id: "inv-sess-42",
        turn_id: "turn-7",
        input_tokens: 1_000,
        cache_read_input_tokens: 2_000,
        cache_creation_input_tokens: 3_000,
        cache_creation_1h_input_tokens: 1_500,
        output_tokens: 500,
        total_tokens: 6_500,
        reported_cost_usd: 1.0,
      },
      {
        timestamp: "2026-11-18T11:00:00.000Z",
        source: "openrouter",
        source_label: "OpenRouter API",
        model: "claude-sonnet-4-6",
        input_tokens: 400,
        output_tokens: 100,
        total_tokens: 500,
        reported_cost_usd: 0.25,
      },
    ],
  };

  const loaded = mergeUsageSourcesToRows({ digests: [{ digest: original, filePath: "orig.json" }] });
  const reExported = buildUsageDigestV1({
    hostId: "reexport-host",
    collectedAt: "2026-12-02T00:00:00Z",
    rows: loaded.rows,
  });

  assert.equal(reExported.entries?.length, 2);
  const identified = reExported.entries!.find((entry) => entry.session_id === "inv-sess-42");
  assert.ok(identified, "explicit session_id must survive re-export");
  assert.equal(identified.source, "openrouter");
  assert.equal(identified.source_label, "OpenRouter API");
  assert.equal(identified.turn_id, "turn-7");
  assert.equal(identified.agent_name, "reviewer");
  assert.equal(identified.cache_creation_1h_input_tokens, 1_500);

  const anonymous = reExported.entries!.find((entry) => entry.reported_cost_usd === 0.25);
  assert.ok(anonymous);
  assert.equal(anonymous.session_id, undefined, "synthetic ext: session id must not be written back");
  assert.equal(anonymous.source, "openrouter");

  // Re-reading re-exported digest alone preserves structured fields.
  const standalone = mergeUsageSourcesToRows({
    digests: [{ digest: parseUsageDigestInput(reExported), filePath: "reexport.json" }],
  });
  const restoredIdentified = standalone.rows.find((row) => row.native_session_id === "inv-sess-42");
  assert.equal(restoredIdentified?.turn_id, "turn-7");
  assert.equal(restoredIdentified?.agent_name, "reviewer");
  assert.equal(restoredIdentified?.cache_creation_1h_input_tokens, 1_500);

  // Merging original and re-exported digests together must deduplicate the $1.00 and $0.25 charges.
  const combined = mergeUsageSourcesToRows({
    digests: [
      { digest: original, filePath: "orig.json" },
      { digest: parseUsageDigestInput(reExported), filePath: "reexport.json" },
    ],
  });
  const totalCost = combined.rows.reduce((sum, row) => sum + (row.reported_cost_usd ?? 0), 0);
  assert.equal(combined.rows.length, 2);
  assert.ok(Math.abs(totalCost - 1.25) < 1e-10, `expected $1.25 after dedup, got $${totalCost}`);
});

test("window identities keep same-millisecond calls distinct and warn on conflicting copies", () => {
  const time = Date.parse("2026-06-01T08:00:00Z");
  const local = mergeUsageSourcesToRows({ digests: [], localHostId: "origin",
    localRows: [makeRow({ timestamp_ms: time, seq: 2 }), makeRow({ timestamp_ms: time, seq: 1 })] }).rows;
  const windows = (indices: number[]) => buildUsageDigestV1({ hostId: "origin", collectedAt: "2026-06-02T00:00:00Z",
    rows: indices.map(i => local[i]!) });
  const whole = windows([0, 1]), first = windows([0]), last = windows([1]);
  assert.deepEqual(whole.sessions![0]!.window_origin, { first_event_ts: time, occurrences: [0, 1] });
  for (const inputs of [[whole, last, first], [first, last, first], [last, whole]]) {
    const merged = mergeUsageSourcesToRows({ digests: inputs.map(digest => ({ digest })) });
    assert.equal(merged.rows.length, 2);
    assert.deepEqual(merged.rows.map(row => row.digest_identity?.occurrence), [0, 1]);
    assert.equal(new Set(merged.rows.map(r => r.turn_id)).size, 1);
    assert.deepEqual(merged.summary.warnings, []);
  }
  const changed = windows([1]);
  changed.sessions![0]!.events[0]![11] += 1;
  const conflict = mergeUsageSourcesToRows({ digests: [{ digest: changed }, { digest: whole }] });
  assert.equal(conflict.rows.length, 2);
  assert.match(conflict.summary.warnings.join(" "), /conflicting usage event/);
  const invalid = windows([0, 1]);
  invalid.sessions![0]!.window_origin!.occurrences = [0, 0];
  assert.throws(() => parseUsageDigestInput(invalid), /window_origin/);
  invalid.sessions![0]!.window_origin!.occurrences = [0];
  assert.throws(() => parseUsageDigestInput(invalid), /window_origin/);
  const legacy = buildUsageDigestV1({ hostId: "origin", rows: [makeRow({ timestamp_ms: time + 1000 })] });
  const mixed = mergeUsageSourcesToRows({ digests: [{ digest: legacy }, { digest: whole }] });
  assert.match(mixed.summary.warnings.join(" "), /overlap cannot be verified/);
  assert.equal(mixed.rows.length, 3);
  const early = buildUsageDigestV1({ hostId: "origin", rows: [makeRow({ timestamp_ms: time })] });
  const old = mergeUsageSourcesToRows({ digests: [{ digest: early }, { digest: legacy }] });
  const restored = buildUsageDigestV1({ rows: old.rows, hostId: "archive" });
  assert.equal(restored.sessions?.length, 2);
  assert.ok(restored.sessions!.every(s => s.host_id === "origin" && !s.window_origin));
  assert.match(mergeUsageSourcesToRows({ digests: [{ digest: restored }] }).summary.warnings.join(" "), /cannot be verified/);
});

test("aggregate rows remain day-precision without explicit price, including after re-export", () => {
  const input: UsageDigestV1 = { schema: USAGE_DIGEST_SCHEMA, collected_at: "2026-05-01T00:00:00Z", host_id: "bill",
    entries: [{ source: "api", date: "2026-04-01", model: "gpt-5", input_tokens: 100 }] };
  const { rows } = mergeUsageSourcesToRows({ digests: [{ digest: input }], timeOptions: { timezone: "Asia/Tokyo" } });
  const reExport = buildUsageDigestV1({ rows, hostId: "archive" });
  assert.equal(reExport.entries?.[0]?.date, "2026-04-01");
  assert.equal(reExport.entries?.[0]?.timestamp, undefined);
  assert.equal(reExport.entries?.[0]?.session_id, undefined);
  const merged = mergeUsageSourcesToRows({ digests: [{ digest: reExport }], timeOptions: { timezone: "America/New_York" } });
  const data = computeUsageBreakdownFromRows({ base_rows: merged.rows, filters: {}, time_dimension: "hour",
    matrix_dimensions: ["hour_of_day", "model"] });
  assert.equal(data.by_time.rows.length, 0);
  assert.equal(data.matrix?.rows.length, 0);
  assert.equal(data.overview.total_tokens, 100);
  assert.equal(data.overview.cost?.priced_call_count, 0);
  assert.equal(data.overview.usage_event_count, 1);
  assert.equal(data.overview.observed_call_count, 0);
  assert.equal(data.diagnostics?.role_split.main.session_count, 0);
  assert.equal(data.diagnostics?.role_split.main.call_count, 0);
});
