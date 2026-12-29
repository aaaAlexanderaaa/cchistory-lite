import assert from "node:assert/strict";
import test from "node:test";
import { BoundedCache } from "./bounded-cache.js";
import { createMergedUsageDataset, LiveHistorySnapshot, scanLiteHistory } from "./index.js";
import { fileURLToPath } from "node:url";

test("LRU limits both entries and retained units, including replacement and oversize rejection", () => {
  const cache = new BoundedCache<string, number>(2, 5, value => value);
  cache.set("a", 2); cache.set("b", 2);
  assert.equal(cache.get("a"), 2);
  cache.set("c", 3);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.weight, 5);
  cache.set("a", 4);
  assert.equal(cache.get("c"), undefined);
  cache.set("a", 6);
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.weight, 0);
  cache.set("d", 2); cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(cache.weight, 0);
});

test("snapshot search eviction preserves answers and evidence pages retain a bounded owner", async () => {
  const root = fileURLToPath(new URL("../../../mock_data/fixtures/agent-evidence", import.meta.url));
  const snapshot = await scanLiteHistory({ homeDir: root, sourceRefs: ["codex"],
    sourceRoots: [{ sourceRef: "codex", baseDir: root }], safeMode: true, contextMode: "none", retainConversationEvidence: true });
  const before = snapshot.search({ query: "fixture" });
  for (let index = 0; index < 100; index++) { snapshot.search({ query: `fixture ${index}` }); snapshot.searchSessions({ query: `fixture ${index}` }); }
  const stats = snapshot.getCacheStats();
  for (const state of [stats.search, stats.session_search]) {
    assert.ok(state.entries <= 32);
    assert.ok(state.retained_units <= 20_000);
  }
  assert.deepEqual(snapshot.search({ query: "fixture" }), before);
  const first = snapshot.readEvidence({ kind: "session", ref: "sess:codex:evidence-parent" }, { limit: 1 })!;
  const second = snapshot.readEvidence({ kind: "session", ref: "sess:codex:evidence-parent" }, { cursor: first.next_cursor! })!;
  assert.equal(first.revision, second.revision);
  assert.equal(snapshot.getCacheStats().evidence_pages.entries, 1);
  assert.deepEqual(snapshot.projectionIssues, []);
});

const eventTime = "2026-12-29T08:00:30.000Z";

function makeUsageSnapshot(count: number) {
  const usage_events = Array.from({ length: count }, (_, idx) => ({
    id: `ev:${idx}`,
    seq: idx,
    turn_id: null,
    created_at: eventTime,
    model: "claude-sonnet-4-5",
    usage_scope: "call" as const,
    token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  }));
  return new LiveHistorySnapshot({
    host: { id: "h1", hostname: "h1", os: "darwin", first_seen: eventTime, last_seen: eventTime },
    sources: [
      {
        id: "src:codex",
        slot_id: "codex",
        family: "local_coding_agent",
        platform: "codex",
        display_name: "Codex",
        host_id: "h1",
        base_dir: "/tmp/codex",
        last_sync: eventTime,
        sync_status: "healthy",
        total_blobs: 0,
        total_records: 0,
        total_fragments: 0,
        total_atoms: 0,
        total_sessions: 1,
        total_turns: 0,
      },
    ],
    projects: [],
    sessions: [
      {
        id: "sess:big",
        source_id: "src:codex",
        source_platform: "codex",
        host_id: "h1",
        title: "Big Session",
        created_at: eventTime,
        updated_at: eventTime,
        turn_count: 0,
        model: "claude-sonnet-4-5",
        sync_axis: "current",
        usage_events,
      },
    ],
    turns: [],
    contexts: [],
    ask_user_question_turns: [],
    loss_audits: [],
  });
}

test("extractUsageBaseRows retains the active row array even when usage events exceed the 50,000-row LRU budget", () => {
  const count = 50_005;
  const snapshot = makeUsageSnapshot(count);
  const filters = { timezone: "UTC", week_mode: "rolling_7d" as const, now_ms: Date.parse(eventTime) };
  const first = snapshot.extractUsageBaseRows(filters);
  const second = snapshot.extractUsageBaseRows(filters);
  assert.equal(first.length, count);
  assert.equal(second, first, "oversize base-row array should stay cached in the single active slot");
});

test("rolling week caches advance at the exact seven-day cutoff within a minute", (t) => {
  const snapshot = makeUsageSnapshot(1);
  const merged = createMergedUsageDataset({ snapshot, digests: [] });
  const filters = { timezone: "UTC", week_mode: "rolling_7d" as const };
  let now = Date.parse(eventTime) + 7 * 86_400_000 - 1;
  t.mock.method(Date, "now", () => now);
  const current = "2026-12-29..2027-01-05";
  const previous = "2026-12-22..2026-12-29";
  const currentTokens = () =>
    snapshot.getUsageOverview({ ...filters, time_dimension: "week", time_keys: [current] }).total_tokens;
  assert.equal(snapshot.getUsageRollup("week", filters).rows[0]?.key, current);
  assert.equal(snapshot.getUsageMatrix(["week"], filters).rows[0]?.keys[0], current);
  assert.equal(currentTokens(), 15);
  assert.equal(merged.getUsageRollup("week", filters).rows[0]?.key, current);
  const pinned = { ...filters, now_ms: now };
  const fixed = snapshot.extractUsageBaseRows(pinned);
  const iso = { timezone: "UTC", week_mode: "iso_week" as const };
  const calendarWeeks = snapshot.extractUsageBaseRows(iso);

  now += 1;
  assert.equal(snapshot.getUsageRollup("week", filters).rows[0]?.key, previous);
  assert.equal(snapshot.getUsageMatrix(["week"], filters).rows[0]?.keys[0], previous);
  assert.equal(currentTokens(), 0);
  assert.equal(merged.getUsageRollup("week", filters).rows[0]?.key, previous);
  assert.equal(snapshot.extractUsageBaseRows(pinned), fixed);
  assert.equal(snapshot.extractUsageBaseRows(iso), calendarWeeks);
});
