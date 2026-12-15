// Role: End-to-end arithmetic and provenance checks across native scans, digest slices and reports.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { runLiteCli } from "./index.js";

async function sandbox(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "lite-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = async (...args: string[]) => {
    let out = "", err = "";
    const code = await runLiteCli([...args, "--tz", "UTC"], {
      cwd: root, homeDir: root, hostname: "local", isTTY: false,
      stdout: s => { out += s; }, stderr: s => { err += s; },
    });
    assert.equal(code, 0, err);
    return JSON.parse(out);
  };
  const save = async (id: string, value: unknown) => {
    const file = path.join(root, id + ".json");
    await writeFile(file, JSON.stringify(value));
    return file;
  };
  return { root, run, save };
}

test("real Codex windows conserve calls, turns, cost and host attribution on merge and re-export", async t => {
  const { root, run, save } = await sandbox(t);
  const native = async (id: string, counts: number[]) => {
    const dir = path.join(root, id, "sessions");
    await mkdir(dir, { recursive: true });
    const lines: string[] = [];
    function add(day: number, second: number, type: string, payload: unknown) {
      lines.push(JSON.stringify({ timestamp: new Date(Date.UTC(2026, 0, day, 7, 0, second)).toISOString(), type, payload }));
    }
    add(1, 0, "session_meta", { id, cwd: root, model: "gpt-5" });
    let cumulative = 0;
    for (const [i, n] of counts.entries()) {
      cumulative += n;
      const usage = (total: number) => ({ input_tokens: total - 20, output_tokens: 20, total_tokens: total });
      add(i + 1, 1, "event_msg", { type: "user_message", message: "private example " + i });
      add(i + 1, 2, "event_msg", { type: "agent_message", message: "example answer " + i });
      add(i + 1, 3, "event_msg", { type: "token_count", model: "gpt-5",
        info: { last_token_usage: usage(n), total_token_usage: usage(cumulative) } });
    }
    await writeFile(path.join(dir, "rollout-" + id + ".jsonl"), lines.join("\n") + "\n");
    return ["--source", "codex", "--source-root", "codex=" + path.dirname(dir), "--host-id", id];
  };
  const source = await native("primary", [100, 200, 300]);
  const other = await native("secondary", [400]);
  async function slice(name: string, from: number, to: number, input = source) {
    const data = await run("stats", ...input, "--start", "2026-01-0" + from, "--end", "2026-01-0" + to, "--export-digest", "-");
    assert.doesNotMatch(JSON.stringify(data), /private example|example answer|rollout-/u);
    return save(name, data);
  }
  const full = await slice("full", 1, 3), front = await slice("front", 1, 2), back = await slice("back", 2, 3);
  const first = await slice("first", 1, 1), last = await slice("last", 3, 3);
  const digests = (...files: string[]) => files.flatMap(file => ["--digest", file]);
  const stats = (...files: string[]) => run("stats", "--no-local", ...digests(...files), "--by", "host", "--json");
  const expected = (await stats(full)).overview;
  assert.equal(expected.total_tokens, 600);
  assert.equal(expected.total_turns, 3);
  for (const pair of [[front, back], [back, front], [first, back], [front, last], [back, full], [front, full, back]]) {
    const { overview } = await stats(...pair);
    assert.equal(overview.total_tokens, expected.total_tokens);
    assert.equal(overview.total_turns, 3);
    assert.equal(overview.usage_event_count, 3);
    assert.equal(overview.cost.adjusted_cost_usd, expected.cost.adjusted_cost_usd);
  }
  const local = await run("stats", ...source, ...digests(back), "--json");
  assert.equal(local.overview.total_tokens, 600);
  assert.equal(local.overview.total_turns, 3);
  const bySession = await run("stats", "--no-local", ...digests(front, back), "--by", "session", "--json");
  assert.equal(bySession.rollup.rows[0].key, "sess:codex:primary");
  const solo = await slice("solo", 1, 3, other);
  const archive = await save("merged", await run("stats", "--no-local", ...digests(front, back, solo),
    "--host-id", "archive", "--export-digest", "-"));
  const roundtrip = await stats(archive, back);
  assert.equal(roundtrip.overview.total_tokens, 1000);
  assert.equal(roundtrip.overview.total_turns, 4);
  assert.deepEqual(Object.fromEntries(roundtrip.rollup.rows.map((row: {key: string; total_tokens: number}) =>
    [row.key, row.total_tokens])), { primary: 600, secondary: 400 });
});

test("day-only ledger rows stay active but do not invent a call, session or busiest hour", async t => {
  const { run, save } = await sandbox(t);
  const row = { source: "billing", date: "2026-01-01", model: "gpt-5", input_tokens: 120000,
    output_tokens: 5800, reported_cost_usd: 8, granularity: "day" };
  const write = (entries: unknown[]) => save("invoice", { schema: "cchistory-lite-usage-digest/v1",
    host_id: "ledger", collected_at: "2026-02-01T00:00:00Z", entries });
  const file = await write([row]);
  const args = ["--no-local", "--digest", file, "--start", "2026-01-01", "--end", "2026-01-31"];
  for (const lang of ["zh", "en"]) {
    const result = await run("report", ...args, "--json", "--lang", lang);
    assert.equal(result.overview.adjusted_cost_usd, 8);
    assert.equal(result.overview.total_tokens, 125800);
    assert.equal(result.overview.total_calls, 0);
    assert.equal(result.overview.aggregate_entry_count, 1);
    assert.equal(result.overview.priced_call_count, 0);
    assert.equal(result.overview.total_sessions, 0);
    assert.equal(result.overview.highlights.active_days, 1);
    assert.equal(result.monthly_trend[0].call_count, 0);
    assert.equal(result.breakdowns.source[0].calls, 0);
    assert.doesNotMatch(JSON.stringify(result.narrative), /12:00|未匹配|无模型调用记录|No recorded|no usage events/);
    assert.equal(result.hourly_profile.some((r: { total_tokens: number }) => r.total_tokens), false);
  }
  await write([row, { source: "billing", timestamp: "2026-01-02T08:14:00Z", model: "gpt-5",
    session_id: "real", total_tokens: 200, input_tokens: 200 }]);
  const mixed = await run("report", ...args, "--json");
  assert.equal(mixed.overview.total_calls, 1);
  assert.equal(mixed.overview.aggregate_entry_count, 1);
  assert.equal(mixed.overview.priced_call_count, 1);
  assert.equal(mixed.overview.total_sessions, 1);
  assert.equal(mixed.hourly_profile[8].total_tokens, 200);
  assert.equal(mixed.hourly_profile[12].total_tokens, 0);
  assert.doesNotMatch(mixed.narrative.rhythm_note, /12:00/);
});

test("unpriced activity and weighted monthly cache hit do not depend on the report length", async t => {
  const { run, save } = await sandbox(t);
  const file = await save("usage", { schema: "cchistory-lite-usage-digest/v1", host_id: "host",
    collected_at: "2026-02-01T00:00:00Z", entries: [
      { source: "codex", model: "test-unpriced-missing", timestamp: "2026-01-02T08:00:00Z", input_tokens: 1000 },
      { source: "codex", model: "gpt-5", timestamp: "2026-01-03T10:00:00Z", cache_read_input_tokens: 100000 },
    ] });
  for (const start of ["2026-01-01", "2025-01-01"]) {
    const report = await run("report", "--no-local", "--digest", file, "--start", start, "--end", "2026-01-31", "--json");
    const month = report.monthly_trend.find((m: {month:string}) => m.month === "2026-01");
    assert.equal(report.overview.highlights.active_days, 2);
    assert.equal(report.overview.highlights.longest_streak_days, 2);
    assert.equal(month.active_days, 2);
    assert.equal(month.total_tokens, 101000);
    assert.equal(month.cache_hit_ratio, 100000 / 101000);
  }
});
