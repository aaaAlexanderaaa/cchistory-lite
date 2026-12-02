import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { USAGE_DIGEST_SCHEMA } from "@cchistory/domain";
import { runLiteCli } from "./index.js";

const FIXTURE_CODEX_DIR = path.resolve(process.cwd(), "../../mock_data/.codex/sessions");

async function runCaptured(argv: string[], extra: { cwd?: string; homeDir?: string; hostname?: string; columns?: number; isTTY?: boolean } = {}) {
  let stdout = "";
  let stderr = "";
  const code = await runLiteCli(argv, {
    cwd: extra.cwd ?? process.cwd(),
    homeDir: extra.homeDir,
    hostname: extra.hostname ?? "test-host",
    columns: extra.columns ?? 120,
    isTTY: extra.isTTY ?? false,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

test("CLI stats --export-digest, --digest --no-local, --calendar, --start/--end, and external billing merge", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cchistory-cli-digest-"));
  try {
    const digestDir = path.join(tmp, "digests");
    await mkdir(digestDir, { recursive: true });
    const gzOut = path.join(digestDir, "host-a.usage.json.gz");

    // 1. Export gzipped usage digest from sanitized Codex fixture
    const exp = await runCaptured(
      [
        "stats",
        "--source-root",
        `codex=${FIXTURE_CODEX_DIR}`,
        "--source",
        "codex",
        "--host-id",
        "host-a",
        "--origin",
        "rotate-2026Q1",
        "--export-digest",
        gzOut,
      ],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(exp.code, 0, exp.stderr);
    assert.match(exp.stdout, /Exported usage digest:/u);
    assert.doesNotMatch(exp.stdout, /\(0 sessions,/u, "export with --source codex must retain Codex sessions");

    // 2. Drop an external OpenRouter daily billing digest into the same directory
    const extPath = path.join(digestDir, "openrouter.usage.json");
    await writeFile(
      extPath,
      JSON.stringify({
        schema: USAGE_DIGEST_SCHEMA,
        host_id: "openrouter-api",
        collected_at: "2026-12-01T00:00:00Z",
        entries: [
          {
            date: "2026-11-18",
            source: "openrouter",
            source_label: "OpenRouter",
            model: "custom/my-model",
            role: "subagent",
            input_tokens: 80_000,
            output_tokens: 20_000,
            reported_cost_usd: 3.75,
          },
        ],
      }),
      "utf8",
    );

    // 3. Digest-only (--no-local) calendar JSON output over explicit --start/--end
    const calJson = await runCaptured(
      [
        "stats",
        "--digest",
        digestDir,
        "--no-local",
        "--start",
        "2026-11-01",
        "--end",
        "2026-11-30",
        "--calendar",
        "--calendar-by",
        "host",
        "--calendar-metric",
        "tokens",
        "--tz",
        "UTC",
        "--json",
      ],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(calJson.code, 0, calJson.stderr);
    const parsed = JSON.parse(calJson.stdout) as {
      schema: string;
      content_trust: string;
      projection_issues: unknown[];
      overview: { total_tokens: number; cost?: { adjusted_cost_usd: number } };
      calendar: { start_date: string; end_date: string; color_by: string; highlights: { active_days: number } };
      digest_merge: { included_local: boolean; digest_file_count: number; retained_sessions: number; host_ids: string[] };
    };
    assert.equal(parsed.schema, "cchistory-lite/v2");
    assert.equal(parsed.content_trust, "untrusted_history");
    assert.deepEqual(parsed.projection_issues, []);
    assert.equal(parsed.digest_merge.included_local, false);
    assert.equal(parsed.digest_merge.digest_file_count, 2);
    assert.ok(parsed.digest_merge.retained_sessions >= 1, "exported Codex sessions must survive round-trip merge");
    assert.deepEqual(parsed.digest_merge.host_ids, ["host-a", "openrouter-api"]);
    assert.equal(parsed.calendar.start_date, "2026-11-01");
    assert.equal(parsed.calendar.end_date, "2026-11-30");
    assert.equal(parsed.calendar.color_by, "host");
    assert.equal(parsed.overview.total_tokens, 100_000);
    assert.equal(parsed.overview.cost?.adjusted_cost_usd, 3.75);

    // 4. Human 2x2 treemap calendar render (fits 30d cleanly in 120 cols)
    const calText = await runCaptured(
      [
        "stats",
        "--digest",
        digestDir,
        "--no-local",
        "--start",
        "2026-11-01",
        "--end",
        "2026-11-30",
        "--calendar",
        "--calendar-mode",
        "treemap",
        "--tz",
        "UTC",
      ],
      { cwd: tmp, homeDir: tmp, columns: 120 },
    );
    assert.equal(calText.code, 0, calText.stderr);
    assert.match(calText.stdout, /Usage Calendar Report/u);
    assert.match(calText.stdout, /Annual \/ Range Highlights/u);
    assert.match(calText.stdout, /Digest Sources & Dedup Audit/u);
    assert.match(calText.stdout, /openrouter-api/u);

    // 5. Filter by --host and --role and roll up --by host / --by role
    const byRole = await runCaptured(
      [
        "stats",
        "--digest",
        digestDir,
        "--no-local",
        "--role",
        "subagent",
        "--by",
        "role",
        "--json",
      ],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(byRole.code, 0, byRole.stderr);
    const rolePayload = JSON.parse(byRole.stdout) as { rollup: { dimension: string; rows: Array<{ key: string; total_tokens: number }> } };
    assert.equal(rolePayload.rollup.dimension, "role");
    assert.equal(rolePayload.rollup.rows.length, 1);
    assert.equal(rolePayload.rollup.rows[0]?.key, "subagent");
    assert.equal(rolePayload.rollup.rows[0]?.total_tokens, 100_000);

    // 6. Conflicting --start/--from or --no-local without --digest fail cleanly with exit 2
    const badRange = await runCaptured(
      ["stats", "--digest", digestDir, "--no-local", "--start", "2026-01-01", "--from", "2026-02-01"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(badRange.code, 2);
    assert.match(badRange.stderr, /--start and --from/u);

    const badNoLocal = await runCaptured(["stats", "--no-local"], { cwd: tmp, homeDir: tmp });
    assert.equal(badNoLocal.code, 2);
    assert.match(badNoLocal.stderr, /--no-local requires/u);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("CLI tui command forwards --calendar, --start/--end, --digest, and --no-local flags", async () => {
  let spawnedArgs: string[] = [];
  const code = await runLiteCli(
    [
      "tui",
      "--stats",
      "--calendar",
      "--start",
      "2026-01-01",
      "--end",
      "2026-12-31",
      "--digest",
      "./digests",
      "--no-local",
      "--calendar-by",
      "model",
    ],
    {
      cwd: "/tmp",
      stdout: () => {},
      stderr: () => {},
      isTTY: false,
      spawnTui: async (args) => {
        spawnedArgs = args;
        return 0;
      },
    },
  );
  assert.equal(code, 0);
  assert.ok(spawnedArgs.includes("--calendar"));
  assert.ok(spawnedArgs.includes("--no-local"));
  assert.ok(spawnedArgs.includes("--start"));
  assert.ok(spawnedArgs.includes("2026-01-01"));
  assert.ok(spawnedArgs.includes("--end"));
  assert.ok(spawnedArgs.includes("2026-12-31"));
  assert.ok(spawnedArgs.includes("--digest"));
  assert.ok(spawnedArgs.includes("/tmp/digests"));
  assert.ok(spawnedArgs.includes("--calendar-by"));
  assert.ok(spawnedArgs.includes("model"));
});
