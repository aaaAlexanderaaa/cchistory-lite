import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  LossAuditRecord,
  SessionProjection,
  SourcePlatform,
  SourceStatus,
  UserTurnProjection,
} from "@cchistory/domain";
import { detectSourceFormatDrift } from "./source-format-drift.js";

function makeSource(overrides: Partial<SourceStatus> = {}): SourceStatus {
  return {
    id: "src:codex",
    slot_id: "codex",
    family: "local_coding_agent",
    platform: "codex",
    display_name: "Codex",
    base_dir: "/tmp/codex",
    host_id: "host:test",
    last_sync: "2026-12-01T00:00:00.000Z",
    sync_status: "healthy",
    total_blobs: 2,
    total_records: 10,
    total_fragments: 8,
    total_atoms: 6,
    total_sessions: 2,
    total_turns: 3,
    ...overrides,
  };
}

function makeSession(id: string, sourceId = "src:codex", platform: SourcePlatform = "codex"): SessionProjection {
  return {
    id,
    source_id: sourceId,
    source_platform: platform,
    host_id: "host:test",
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:05:00.000Z",
    turn_count: 1,
    sync_axis: "current",
  };
}

function makeTurn(
  id: string,
  sessionId: string,
  overrides: { sourceId?: string; replyCount?: number; totalTokens?: number } = {},
): UserTurnProjection {
  return {
    id,
    revision_id: `${id}:rev`,
    turn_id: id,
    turn_revision_id: `${id}:rev`,
    user_messages: [],
    raw_text: "hello",
    canonical_text: "hello",
    display_segments: [{ type: "text", content: "hello" }],
    created_at: "2026-12-01T00:00:00.000Z",
    submission_started_at: "2026-12-01T00:00:00.000Z",
    last_context_activity_at: "2026-12-01T00:01:00.000Z",
    session_id: sessionId,
    source_id: overrides.sourceId ?? "src:codex",
    link_state: "unlinked",
    project_link_state: "unlinked",
    sync_axis: "current",
    value_axis: "active",
    retention_axis: "keep_raw_and_derived",
    context_ref: `${id}:ctx`,
    context_summary: {
      assistant_reply_count: overrides.replyCount ?? 1,
      tool_call_count: 0,
      has_errors: false,
      ...(overrides.totalTokens !== undefined
        ? { total_tokens: overrides.totalTokens, token_usage: { total_tokens: overrides.totalTokens } }
        : {}),
    },
    lineage: { atom_refs: [], candidate_refs: [], fragment_refs: [], record_refs: [], blob_refs: [] },
  };
}

function makeAudit(
  id: string,
  overrides: Partial<LossAuditRecord> = {},
): LossAuditRecord {
  return {
    id,
    source_id: "src:codex",
    stage_run_id: "run:1",
    stage_kind: "parse_source_fragments",
    diagnostic_code: "unhandled_record",
    severity: "warning",
    scope_ref: "rec:1",
    loss_kind: "unknown_fragment",
    detail: "Unhandled record type",
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

test("detectSourceFormatDrift reports source_blobs_without_sessions on silent schema breaks only", () => {
  const drifted = detectSourceFormatDrift({
    sources: [
      makeSource({ total_blobs: 3, total_records: 12, total_sessions: 0, total_turns: 0 }),
      makeSource({ id: "src:empty", slot_id: "amp", platform: "amp", total_blobs: 1, total_records: 0, total_sessions: 0, total_turns: 0 }),
      makeSource({ id: "src:err", slot_id: "gemini", platform: "gemini", sync_status: "error", error_message: "EACCES", total_blobs: 2, total_records: 5, total_sessions: 0, total_turns: 0 }),
    ],
    sessions: [],
    turns: [],
    loss_audits: [],
  });

  assert.equal(drifted.length, 1);
  assert.equal(drifted[0]?.code, "source_blobs_without_sessions");
  assert.equal(drifted[0]?.source_id, "src:codex");
  assert.equal(drifted[0]?.metrics.total_records, 12);
});

test("detectSourceFormatDrift reports high_unrecognized_record_ratio above threshold and ignores info audits", () => {
  const warnings = detectSourceFormatDrift({
    sources: [makeSource({ total_records: 10, total_sessions: 1, total_turns: 1 })],
    sessions: [makeSession("sess:1")],
    turns: [makeTurn("turn:1", "sess:1", { totalTokens: 100 })],
    loss_audits: [
      makeAudit("a1"),
      makeAudit("a2"),
      makeAudit("a3"),
      makeAudit("a4", { severity: "info" }),
    ],
  });

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.code, "high_unrecognized_record_ratio");
  assert.equal(warnings[0]?.metrics.unrecognized_audits, 3);
  assert.equal(warnings[0]?.metrics.ratio_percent, 30);

  const belowRatio = detectSourceFormatDrift({
    sources: [makeSource({ total_records: 20, total_sessions: 1, total_turns: 1 })],
    sessions: [makeSession("sess:1")],
    turns: [makeTurn("turn:1", "sess:1", { totalTokens: 100 })],
    loss_audits: [makeAudit("a1"), makeAudit("a2"), makeAudit("a3")],
  });
  assert.deepEqual(belowRatio, []);
});

test("detectSourceFormatDrift reports usage_capable_source_zero_tokens only for usage-capable platforms", () => {
  const codexZero = detectSourceFormatDrift({
    sources: [makeSource({ platform: "codex", total_sessions: 2, total_turns: 3 })],
    sessions: [makeSession("sess:1"), makeSession("sess:2")],
    turns: [
      makeTurn("turn:1", "sess:1", { replyCount: 1 }),
      makeTurn("turn:2", "sess:1", { replyCount: 1 }),
      makeTurn("turn:3", "sess:2", { replyCount: 1 }),
    ],
    loss_audits: [],
  });
  assert.equal(codexZero.length, 1);
  assert.equal(codexZero[0]?.code, "usage_capable_source_zero_tokens");

  const grokBotZero = detectSourceFormatDrift({
    sources: [makeSource({ id: "src:grok_bot", slot_id: "grok_bot", platform: "grok_bot", total_sessions: 2, total_turns: 3 })],
    sessions: [makeSession("sess:1", "src:grok_bot", "grok_bot"), makeSession("sess:2", "src:grok_bot", "grok_bot")],
    turns: [
      makeTurn("turn:1", "sess:1", { sourceId: "src:grok_bot", replyCount: 1 }),
      makeTurn("turn:2", "sess:1", { sourceId: "src:grok_bot", replyCount: 1 }),
      makeTurn("turn:3", "sess:2", { sourceId: "src:grok_bot", replyCount: 1 }),
    ],
    loss_audits: [],
  });
  assert.deepEqual(grokBotZero, []);

  const codexHealthy = detectSourceFormatDrift({
    sources: [makeSource({ platform: "codex", total_sessions: 2, total_turns: 3 })],
    sessions: [makeSession("sess:1"), makeSession("sess:2")],
    turns: [
      makeTurn("turn:1", "sess:1", { replyCount: 1, totalTokens: 42 }),
      makeTurn("turn:2", "sess:1", { replyCount: 1 }),
      makeTurn("turn:3", "sess:2", { replyCount: 1 }),
    ],
    loss_audits: [],
  });
  assert.deepEqual(codexHealthy, []);
});
