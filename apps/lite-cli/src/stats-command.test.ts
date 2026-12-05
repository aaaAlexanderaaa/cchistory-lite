import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { UsageBreakdownSnapshot, UsageMatrixResult } from "@cchistory/domain";
import { scanLiteHistory, type LiveHistorySnapshot } from "@cchistory/live-runtime";
import { runLiteCli, type LiteCliIo } from "./index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const codexRoot = path.join(repoRoot, "mock_data", ".codex", "sessions");
const antigravityRoot = path.join(repoRoot, "mock_data", "fixtures", "antigravity-sqlite");

function captureCliIo(cwd: string, extra: Partial<LiteCliIo> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: LiteCliIo = {
    cwd,
    homeDir: cwd,
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    isTTY: false,
    columns: 120,
    ...extra,
  };
  return { io, stdout, stderr };
}

let multiSnapshotPromise: Promise<LiveHistorySnapshot> | undefined;
function getMultiSourceSnapshot(): Promise<LiveHistorySnapshot> {
  multiSnapshotPromise ??= scanLiteHistory({
    homeDir: path.join(repoRoot, "mock_data", "empty-home"),
    hostname: "cchistory-lite-cli-stats-test",
    sourceRefs: ["codex", "antigravity"],
    sourceRoots: [
      { sourceRef: "codex", baseDir: codexRoot },
      { sourceRef: "antigravity", baseDir: antigravityRoot },
    ],
    contextMode: "none",
    safeMode: true,
  });
  return multiSnapshotPromise;
}

test("CLI stats, search, and show source unify both Kimi homes under one source and isolate explicit roots", async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cchistory-kimi-filter-"));
  try {
    const roots = [
      path.join(tempHome, ".kimi-code"),
      path.join(tempHome, ".kimi", "daimon", "runtime", "kimi-code", "home"),
    ];
    const fixture = path.join(repoRoot, "mock_data", "fixtures", "context-boundary", "kimi", "wire.jsonl");
    for (const [i, root] of roots.entries()) {
      const agent = path.join(root, "sessions", "wd_fixture", `session_fixture_${i}`, "agents", "main");
      await mkdir(agent, { recursive: true });
      await copyFile(fixture, path.join(agent, "wire.jsonl"));
    }
    const unified = await scanLiteHistory({ homeDir: tempHome, env: {}, sourceRefs: ["kimi"], safeMode: true });
    assert.equal(unified.listSources().length, 1);

    const flags = ["--no-dir", "--source", "kimi", "--json"];
    const stats = captureCliIo(tempHome, { scan: async () => unified });
    assert.equal(await runLiteCli(["stats", "--by", "source", ...flags], stats.io), 0, stats.stderr.join(""));
    const statsJson = JSON.parse(stats.stdout.join(""));
    assert.equal(statsJson.overview.total_tokens, 310);
    assert.equal(statsJson.rollup.rows.length, 1);

    const search = captureCliIo(tempHome, { scan: async () => unified });
    assert.equal(await runLiteCli(["search", "semantic fixture", ...flags], search.io), 0, search.stderr.join(""));
    assert.equal(JSON.parse(search.stdout.join("")).total, 2);

    const showSource = captureCliIo(tempHome, { scan: async () => unified });
    assert.equal(await runLiteCli(["show", "source", "kimi", "--json"], showSource.io), 0, showSource.stderr.join(""));
    assert.equal(JSON.parse(showSource.stdout.join("")).source.platform, "kimi");

    // Explicit --source-root isolates to the requested Kimi home.
    const isolated = await scanLiteHistory({
      homeDir: tempHome,
      env: {},
      sourceRefs: ["kimi"],
      sourceRoots: [{ sourceRef: "kimi", baseDir: roots[0]! }],
      safeMode: true,
    });
    const isolatedStats = captureCliIo(tempHome, { scan: async () => isolated });
    assert.equal(await runLiteCli(["stats", ...flags], isolatedStats.io), 0, isolatedStats.stderr.join(""));
    assert.equal(JSON.parse(isolatedStats.stdout.join("")).overview.total_tokens, 155);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("CLI stats supports four-dimension matrix, pricing config, multipliers, quota, and explain-pricing", async () => {
  const snapshot = await getMultiSourceSnapshot();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-stats-cli-"));
  try {
    const pricingPath = path.join(tempDir, "pricing.json");
    await writeFile(
      pricingPath,
      JSON.stringify({
        schema: "cchistory-lite-pricing/v1",
        timezone: "UTC",
        aliases: {
          "gemini-pro-orchestrator": "gemini-4-carbon",
        },
        multipliers: {
          "gpt-5": { model: 2, cache_read: 1.5 },
        },
        quota: {
          weekly_usd: 100,
        },
      }),
      "utf8",
    );

    const matrixRun = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(
      await runLiteCli(
        [
          "stats",
          "--no-dir",
          "--by",
          "project,model,source,day",
          "--pricing",
          pricingPath,
          "--alias",
          "gemini-flash-worker-agy=gemini-4-hydrogen",
          "--multiplier",
          "gpt-5=2",
          "--cache-read-multiplier",
          "gpt-5=1.5",
          "--quota",
          "50",
          "--explain-pricing",
          "--json",
        ],
        matrixRun.io,
      ),
      0,
    );

    const payload = JSON.parse(matrixRun.stdout.join("")) as {
      kind: string;
      overview: { cost?: { list_cost_usd: number; adjusted_cost_usd: number; quota_limit_usd?: number } };
      matrix?: UsageMatrixResult;
      model_resolutions?: Array<{ raw_model: string; multipliers: { model: number; cache_read: number } }>;
    };
    assert.equal(payload.kind, "stats");
    assert.ok(payload.overview.cost);
    assert.equal(payload.overview.cost?.quota_limit_usd, 50);
    assert.ok((payload.matrix?.rows.length ?? 0) > 0);
    assert.deepEqual(payload.matrix?.dimensions, ["project", "model", "source", "day"]);
    assert.ok((payload.model_resolutions?.length ?? 0) > 0);

    const humanDefault = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(
      await runLiteCli(["stats", "--no-dir", "--pricing", pricingPath, "--explain-pricing"], humanDefault.io),
      0,
    );
    const rendered = humanDefault.stdout.join("");
    assert.match(rendered, /By project/);
    assert.match(rendered, /By model/);
    assert.match(rendered, /By source/);
    assert.match(rendered, /By day/);
    assert.match(rendered, /Pricing Resolution & Multipliers/);
    assert.match(rendered, /List \$/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("CLI stats --export-pricing emits valid template and blocks unsafe destinations", async () => {
  const snapshot = await getMultiSourceSnapshot();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-stats-export-"));
  try {
    const stdoutExport = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(await runLiteCli(["stats", "--no-dir", "--export-pricing", "-"], stdoutExport.io), 0);
    const template = JSON.parse(stdoutExport.stdout.join("")) as {
      schema: string;
      rules: unknown[];
    };
    assert.equal(template.schema, "cchistory-lite-pricing/v2");
    assert.ok(Array.isArray(template.rules));

    const fileExportPath = path.join(tempDir, "exported-pricing.json");
    const fileExport = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(await runLiteCli(["stats", "--no-dir", "--quota", "120", "--export-pricing", fileExportPath, "--json"], fileExport.io), 0);
    const written = JSON.parse(await readFile(fileExportPath, "utf8")) as {
      schema: string;
      quota?: { custom_usd?: number };
      rules?: unknown[];
    };
    assert.equal(written.schema, "cchistory-lite-pricing/v2");
    assert.ok(Array.isArray(written.rules));
    assert.equal(written.quota?.custom_usd, 120);

    const unsafeStore = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(
      await runLiteCli(["stats", "--no-dir", "--export-pricing", path.join(tempDir, ".cchistory", "pricing.json")], unsafeStore.io),
      2,
    );
    assert.match(unsafeStore.stderr.join(""), /Full store path/);

    const unsafeSource = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(
      await runLiteCli(["stats", "--no-dir", "--export-pricing", path.join(codexRoot, "pricing.json")], unsafeSource.io),
      2,
    );
    assert.match(unsafeSource.stderr.join(""), /outside native source roots/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("CLI stats defaults to machine-wide scope, honors explicit --dir, supports --by hour/session, and forwards TUI flags", async () => {
  const snapshot = await getMultiSourceSnapshot();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-stats-filter-"));
  try {
    const defaultRun = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(await runLiteCli(["stats", "--json"], defaultRun.io), 0);
    const defaultJson = JSON.parse(defaultRun.stdout.join("")) as {
      breakdown?: UsageBreakdownSnapshot;
      overview: { total_turns: number };
      efficiency?: { cache_hit_ratio: number | null; priced_call_count: number };
    };
    assert.ok(defaultJson.overview.total_turns > 0);
    assert.ok(defaultJson.efficiency);
    assert.ok((defaultJson.breakdown?.by_session?.rows.length ?? 0) > 0);
    assert.equal(defaultJson.breakdown?.hourly_profile?.length, 24);

    // Explicit --dir still narrows stats strictly to that working directory
    const scopedRun = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(await runLiteCli(["stats", "--dir", tempDir, "--json"], scopedRun.io), 0);
    const scopedJson = JSON.parse(scopedRun.stdout.join("")) as {
      overview: { total_turns: number };
    };
    assert.equal(scopedJson.overview.total_turns, 0);

    // --by session and --by hour
    const bySession = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(await runLiteCli(["stats", "--by", "session"], bySession.io), 0);
    assert.match(bySession.stdout.join(""), /By session/);

    const byHour = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(await runLiteCli(["stats", "--by", "hour", "--json"], byHour.io), 0);
    const hourPayload = JSON.parse(byHour.stdout.join("")) as { rollup?: { dimension: string; rows: Array<{ key: string }> } };
    assert.equal(hourPayload.rollup?.dimension, "hour");
    assert.ok(hourPayload.rollup?.rows.every((r) => /^\d{4}-\d{2}-\d{2} \d{2}:00$/u.test(r.key)));

    // --since today auto-selects hourly bucketing and renders visual summary
    const todayRun = captureCliIo(tempDir, { scan: async () => snapshot, now: () => Date.parse("2026-11-18T18:00:00.000Z") });
    assert.equal(await runLiteCli(["stats", "--since", "today", "--quota", "100", "--json"], todayRun.io), 0);
    const todayJson = JSON.parse(todayRun.stdout.join("")) as {
      breakdown?: UsageBreakdownSnapshot;
      quota_pace?: { period_label: string };
    };
    assert.equal(todayJson.breakdown?.time_dimension, "hour");
    assert.equal(todayJson.quota_pace?.period_label, "today");

    // Visual summary blocks render cleanly in human output (cost mix, efficiency, share bars, top sessions)
    const visualRun = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(await runLiteCli(["stats", "--quota", "100"], visualRun.io), 0);
    const visualText = visualRun.stdout.join("");
    assert.match(visualText, /- Quota:\s+\[/);
    assert.match(visualText, /- Efficiency:\s+Cache Hit/);
    assert.match(visualText, /Top sessions/);
    assert.match(visualText, /Share/);

    const modelFilter = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(
      await runLiteCli(
        ["stats", "--no-dir", "--model", "gpt", "--tz", "Asia/Shanghai", "--week-mode", "iso_week", "--json"],
        modelFilter.io,
      ),
      0,
    );
    const modelPayload = JSON.parse(modelFilter.stdout.join("")) as { breakdown?: UsageBreakdownSnapshot };
    assert.equal(modelPayload.breakdown?.timezone, "Asia/Shanghai");
    assert.equal(modelPayload.breakdown?.week_mode, "iso_week");
    assert.ok(
      (modelPayload.breakdown?.by_model.rows ?? []).every((row) => row.key.toLowerCase().includes("gpt")),
    );

    const spawnedArgs: string[][] = [];
    const tuiRun = captureCliIo(tempDir, {
      spawnTui: async (args) => {
        spawnedArgs.push(args);
        return 0;
      },
    });
    assert.equal(
      await runLiteCli(
        ["tui", "--pricing", "./my-pricing.json", "--no-builtin-rules", "--quota", "125"],
        tuiRun.io,
      ),
      0,
    );
    assert.deepEqual(spawnedArgs, [
      ["--pricing", path.resolve(tempDir, "./my-pricing.json"), "--no-builtin-rules", "--quota", "125"],
    ]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("CLI stats supports built-in rules, --no-builtin-rules, scoped --multiplier, and readable --explain-pricing", async () => {
  const snapshot = await scanLiteHistory({
    homeDir: path.join(repoRoot, "mock_data", "empty-home"),
    sourceRefs: ["antigravity"],
    sourceRoots: [{ sourceRef: "antigravity", baseDir: antigravityRoot }],
    contextMode: "none",
    safeMode: true,
  });
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-stats-rules-"));
  try {
    // Give the Antigravity fixture a known priced model via --alias so list$ and adj$ are non-zero
    const withBuiltin = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(
      await runLiteCli(
        ["stats", "--no-dir", "--alias", "gemini-fixture=gemini-4-neon", "--explain-pricing", "--json"],
        withBuiltin.io,
      ),
      0,
    );
    const builtinJson = JSON.parse(withBuiltin.stdout.join("")) as {
      builtin_rules_enabled?: boolean;
      applied_rules?: Array<{ id: string; matched_call_count: number; list_cost_usd: number; adjusted_cost_usd: number }>;
      overview: { cost?: { list_cost_usd: number; adjusted_cost_usd: number } };
    };
    assert.equal(builtinJson.builtin_rules_enabled, true);
    assert.equal(
      builtinJson.applied_rules?.find((r) => r.id === "builtin:antigravity-agent-4x"),
      undefined,
      "retired builtin:antigravity-agent-4x rule must not apply by default",
    );
    assert.ok(
      Math.abs((builtinJson.overview.cost?.adjusted_cost_usd ?? 0) - (builtinJson.overview.cost?.list_cost_usd ?? 0)) < 1e-12,
    );

    // --no-builtin-rules reports builtin_rules_enabled=false and matches list cost
    const withoutBuiltin = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(
      await runLiteCli(
        ["stats", "--no-dir", "--alias", "gemini-fixture=gemini-4-neon", "--no-builtin-rules", "--explain-pricing", "--json"],
        withoutBuiltin.io,
      ),
      0,
    );
    const noBuiltinJson = JSON.parse(withoutBuiltin.stdout.join("")) as {
      builtin_rules_enabled?: boolean;
      overview: { cost?: { list_cost_usd: number; adjusted_cost_usd: number } };
    };
    assert.equal(noBuiltinJson.builtin_rules_enabled, false);
    assert.ok(
      Math.abs((noBuiltinJson.overview.cost?.adjusted_cost_usd ?? 0) - (noBuiltinJson.overview.cost?.list_cost_usd ?? 0)) < 1e-12,
    );

    // Human output shows concise Pricing rules summary and readable --explain-pricing tables
    const humanExplain = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(
      await runLiteCli(
        [
          "stats",
          "--no-dir",
          "--alias",
          "gemini-fixture=gemini-4-neon",
          "--multiplier",
          "antigravity:subagent,custom_agent=2",
          "--explain-pricing",
        ],
        humanExplain.io,
      ),
      0,
    );
    const text = humanExplain.stdout.join("");
    assert.match(text, /- Pricing rules:.*\(×2/);
    assert.match(text, /Rules \(built-in on\):/);
    assert.match(text, /Base×/);
    assert.match(text, /Avg×/);
    assert.match(text, /Matched Rules/);
    assert.match(text, /rule:1 \(\d+%\)/);
    assert.doesNotMatch(text, /×\d+(?:\.\d+)?x/);

    // Scoped shorthand --multiplier antigravity:subagent=3 with --no-builtin-rules
    const scopedCli = captureCliIo(tempDir, { scan: async () => snapshot });
    assert.equal(
      await runLiteCli(
        [
          "stats",
          "--no-dir",
          "--no-builtin-rules",
          "--alias",
          "gemini-fixture=gemini-4-neon",
          "--multiplier",
          "antigravity:subagent=3",
          "--explain-pricing",
          "--json",
        ],
        scopedCli.io,
      ),
      0,
    );
    const scopedJson = JSON.parse(scopedCli.stdout.join("")) as {
      applied_rules?: Array<{ origin: string; matched_call_count: number; list_cost_usd: number; adjusted_cost_usd: number }>;
    };
    const cliRule = scopedJson.applied_rules?.find((r) => r.origin === "cli");
    assert.ok(cliRule && cliRule.matched_call_count >= 1);
    assert.ok(Math.abs(cliRule.adjusted_cost_usd - cliRule.list_cost_usd * 3) < 1e-12);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("CLI stats --since prunes archived JSONL files while preserving totals and --project resolution", async () => {
  const { utimes } = await import("node:fs/promises");
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-cli-stats-prune-"));
  try {
    const codexDir = path.join(tempDir, ".codex/sessions");
    await mkdir(codexDir, { recursive: true });
    const oldDate = new Date("2026-08-01T10:00:00.000Z");
    const recentDate = new Date("2026-12-04T10:00:00.000Z");

    const oldFile = path.join(codexDir, "old.jsonl");
    await writeFile(oldFile, [
      JSON.stringify({ timestamp: "2026-08-01T10:00:00.000Z", type: "session_meta", payload: { id: "old-cli", cwd: "/workspace/archived-app" } }),
      JSON.stringify({ timestamp: "2026-08-01T10:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "old question" } }),
      JSON.stringify({ timestamp: "2026-08-01T10:00:02.000Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 900, output_tokens: 100, total_tokens: 1000 }, total_token_usage: { input_tokens: 900, output_tokens: 100, total_tokens: 1000 } } } }),
      JSON.stringify({ timestamp: "2026-08-01T10:00:02.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "old answer" }] } }),
    ].join("\n") + "\n");
    await utimes(oldFile, oldDate, oldDate);

    const recentFile = path.join(codexDir, "recent.jsonl");
    await writeFile(recentFile, [
      JSON.stringify({ timestamp: "2026-12-04T10:00:00.000Z", type: "session_meta", payload: { id: "new-cli", cwd: "/workspace/active-app" } }),
      JSON.stringify({ timestamp: "2026-12-04T10:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "new question" } }),
      JSON.stringify({ timestamp: "2026-12-04T10:00:02.000Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 400, output_tokens: 50, total_tokens: 450 }, total_token_usage: { input_tokens: 400, output_tokens: 50, total_tokens: 450 } } } }),
      JSON.stringify({ timestamp: "2026-12-04T10:00:02.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "new answer" }] } }),
    ].join("\n") + "\n");
    await utimes(recentFile, recentDate, recentDate);

    const fixedNow = () => Date.parse("2026-12-05T00:00:00.000Z");
    const prunedRun = captureCliIo(tempDir, { homeDir: tempDir, now: fixedNow });
    assert.equal(
      await runLiteCli(
        ["stats", "--source-root", `codex=${codexDir}`, "--since", "7d", "--diagnostics", "--json"],
        prunedRun.io,
      ),
      0,
    );
    const prunedPayload = JSON.parse(prunedRun.stdout.join("")) as {
      overview: { total_tokens: number; total_turns: number };
      read_status: { status: string; reasons: string[] };
    };
    assert.equal(prunedPayload.overview.total_tokens, 450);
    assert.equal(prunedPayload.overview.total_turns, 1);
    assert.equal(prunedPayload.read_status.status, "unverified");
    assert.ok(prunedPayload.read_status.reasons.includes("observed_diagnostics"));
    const diagEvents = prunedRun.stderr.join("").trim().split("\n").map((line) => JSON.parse(line) as { kind: string; pruned_files?: number });
    assert.ok(diagEvents.some((event) => event.kind === "time_window_prune" && event.pruned_files === 1));

    // Passing --project disables pruning so a zero-usage archived project resolves cleanly instead of failing.
    const projectRun = captureCliIo(tempDir, { homeDir: tempDir, now: fixedNow });
    assert.equal(
      await runLiteCli(
        ["stats", "--source-root", `codex=${codexDir}`, "--since", "7d", "--project", "archived-app", "--json"],
        projectRun.io,
      ),
      0,
    );
    const projectPayload = JSON.parse(projectRun.stdout.join("")) as {
      overview: { total_tokens: number; total_turns: number };
      read_status: { status: string };
    };
    assert.equal(projectPayload.overview.total_tokens, 0);
    assert.equal(projectPayload.overview.total_turns, 0);
    assert.equal(projectPayload.read_status.status, "no_known_gaps");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
