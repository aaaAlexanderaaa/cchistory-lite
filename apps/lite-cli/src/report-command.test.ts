import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { REPORT_SCHEMA, USAGE_DIGEST_SCHEMA, type UsageAuditReportPayload } from "@cchistory/domain";
import { runLiteCli } from "./index.js";

const FIXTURE_CODEX_DIR = path.resolve(process.cwd(), "../../mock_data/.codex/sessions");
const FIXTURE_CLINE_DIR = path.resolve(process.cwd(), "../../mock_data/fixtures/cline");

async function runCaptured(
  argv: string[],
  extra: { cwd?: string; homeDir?: string; hostname?: string; now?: () => number; isTTY?: boolean } = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await runLiteCli(argv, {
    cwd: extra.cwd ?? process.cwd(),
    homeDir: extra.homeDir,
    hostname: extra.hostname ?? "workstation-alpha",
    now: extra.now ?? (() => Date.parse("2026-12-05T12:00:00.000Z")),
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

test("CLI report generates standalone offline HTML and report/v1 JSON from fixtures with zero external URLs", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cchistory-cli-report-"));
  try {
    const outPath = path.join(tmp, "annual.html");
    const htmlRes = await runCaptured(
      [
        "report",
        outPath,
        "--all-time",
        "--source-root",
        `codex=${FIXTURE_CODEX_DIR}`,
        "--source-root",
        `cline=${FIXTURE_CLINE_DIR}`,
        "--source",
        "codex",
        "--source",
        "cline",
        "--safe",
      ],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(htmlRes.code, 0, htmlRes.stderr);
    assert.match(htmlRes.stdout, /Wrote standalone HTML report \(zh\) to/u);

    const html = await readFile(outPath, "utf8");
    assert.ok(html.startsWith("<!doctype html>"));
    assert.ok(html.includes('<html lang="zh-CN">'), "default report language is Chinese");
    assert.ok(html.includes("年度使用与体检简报"), "Chinese editorial masthead present");
    assert.ok(html.includes("#f6f3ec"), "Direction B 1A Sand warm paper surface token present");
    assert.ok(html.includes('class="story-row"'), "2-column reading + right-margin sidenote grid present");
    assert.ok(html.includes('id="report-data"'), "embedded JSON payload present");
    assert.equal(/https?:\/\//u.test(html), false, "standalone offline HTML must contain zero external URLs");
    assert.equal(html.includes(FIXTURE_CODEX_DIR), false, "HTML must never leak local source paths");
    assert.equal(html.includes(tmp), false, "HTML must never leak local workspace/tmp paths");

    const enHtmlRes = await runCaptured(
      [
        "report",
        "-",
        "--lang",
        "en",
        "--all-time",
        "--source-root",
        `codex=${FIXTURE_CODEX_DIR}`,
        "--source",
        "codex",
        "--safe",
      ],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(enHtmlRes.code, 0, enHtmlRes.stderr);
    assert.ok(enHtmlRes.stdout.includes('<html lang="en">'), "--lang en switches document language");
    assert.ok(enHtmlRes.stdout.includes("Annual &amp; Audit Briefing"), "--lang en renders English copy");

    const jsonRes = await runCaptured(
      [
        "report",
        "--all-time",
        "--json",
        "--source-root",
        `codex=${FIXTURE_CODEX_DIR}`,
        "--source",
        "codex",
        "--safe",
      ],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(jsonRes.code, 0, jsonRes.stderr);
    const payload = JSON.parse(jsonRes.stdout) as UsageAuditReportPayload;
    assert.equal(payload.schema, REPORT_SCHEMA);
    assert.equal(payload.lang, "zh");
    assert.ok(payload.overview.total_calls >= 1);
    assert.ok(payload.breakdowns.source.length >= 1);
    assert.ok(payload.calendars.source?.days.length);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("CLI report --anonymize, --digest --no-local, and hostile XSS project label escaping", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cchistory-cli-report-xss-"));
  try {
    const digestPath = path.join(tmp, "external.usage.json");
    const hostileProject = '</script><img src=x onerror="alert(1)">&secret-proj';
    await writeFile(
      digestPath,
      JSON.stringify({
        schema: USAGE_DIGEST_SCHEMA,
        host_id: "my-private-macbook.local",
        collected_at: "2026-12-01T00:00:00Z",
        entries: [
          {
            date: "2026-11-18",
            source: "codex",
            source_label: "Codex",
            host_id: "my-private-macbook.local",
            project: hostileProject,
            model: "claude-sonnet-4-5",
            role: "main",
            input_tokens: 120_000,
            cache_read_input_tokens: 380_000,
            output_tokens: 15_000,
            reported_cost_usd: 4.25,
          },
          {
            date: "2026-11-19",
            source: "claude_code",
            source_label: "Claude Code",
            host_id: "build-box-prod",
            project: "billing-core",
            model: "gpt-5.3-codex",
            role: "subagent",
            input_tokens: 40_000,
            cache_read_input_tokens: 10_000,
            output_tokens: 5_000,
            reported_cost_usd: 1.5,
          },
        ],
      }),
      "utf8",
    );

    // 1. Default (non-anonymized) HTML written to stdout via `-` must neutralize hostile tags everywhere.
    const rawHtmlRes = await runCaptured(
      ["report", "-", "--digest", digestPath, "--no-local", "--since", "90d"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(rawHtmlRes.code, 0, rawHtmlRes.stderr);
    assert.equal(rawHtmlRes.stdout.includes("</script><img"), false, "hostile script breakout must be escaped");
    assert.equal(rawHtmlRes.stdout.includes("<img src=x"), false, "hostile HTML element must be escaped");
    assert.equal(rawHtmlRes.stdout.includes(tmp), false, "digest file path must be stripped from report");

    // 2. Anonymized report must strip project and host names from both JSON and HTML (default zh + explicit en).
    const anonJsonRes = await runCaptured(
      ["report", "--digest", digestPath, "--no-local", "--since", "90d", "--anonymize", "--json"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(anonJsonRes.code, 0, anonJsonRes.stderr);
    const anonPayload = JSON.parse(anonJsonRes.stdout) as UsageAuditReportPayload;
    assert.equal(anonPayload.lang, "zh");
    assert.equal(anonPayload.anonymized, true);
    assert.equal(anonPayload.breakdowns.project[0]?.label, "项目 A");
    assert.equal(anonPayload.breakdowns.project[1]?.label, "项目 B");
    assert.equal(anonPayload.breakdowns.host[0]?.label, "主机 1");
    assert.equal(anonPayload.breakdowns.host[1]?.label, "主机 2");
    assert.equal(anonJsonRes.stdout.includes("billing-core"), false);
    assert.equal(anonJsonRes.stdout.includes("my-private-macbook"), false);
    assert.equal(anonJsonRes.stdout.includes("build-box-prod"), false);
    assert.equal(anonJsonRes.stdout.includes("secret-proj"), false);

    const anonEnRes = await runCaptured(
      ["report", "--lang", "en", "--digest", digestPath, "--no-local", "--since", "90d", "--anonymize", "--json"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(anonEnRes.code, 0, anonEnRes.stderr);
    const anonEnPayload = JSON.parse(anonEnRes.stdout) as UsageAuditReportPayload;
    assert.equal(anonEnPayload.lang, "en");
    assert.equal(anonEnPayload.breakdowns.project[0]?.label, "Project A");
    assert.equal(anonEnPayload.breakdowns.host[0]?.label, "Host 1");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("CLI report --with-inventory embeds sanitized agents, MCP servers, and startup footprint without paths or secrets", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cchistory-cli-report-inv-"));
  try {
    const fakeHome = path.join(tmp, "home");
    const codexDir = path.join(fakeHome, ".codex");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      path.join(codexDir, "config.toml"),
      [
        "[mcp_servers.internal_metrics]",
        'command = "/usr/local/bin/secret-mcp-runner"',
        'args = ["--token", "SUPER_SECRET_TOKEN_VALUE"]',
        "",
        "[mcp_servers.internal_metrics.env]",
        'INTERNAL_API_KEY = "sk-live-secret"',
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(codexDir, "AGENTS.md"),
      "# Global Codex instructions\nKeep changes minimal and verified.\n",
      "utf8",
    );

    const htmlRes = await runCaptured(
      [
        "report",
        "-",
        "--all-time",
        "--with-inventory",
        "--home",
        fakeHome,
        "--source-root",
        `codex=${FIXTURE_CODEX_DIR}`,
        "--source",
        "codex",
        "--safe",
      ],
      { cwd: tmp, homeDir: fakeHome },
    );
    assert.equal(htmlRes.code, 0, htmlRes.stderr);
    assert.ok(htmlRes.stdout.includes('id="inventory"'), "Inventory chapter rendered");
    assert.ok(htmlRes.stdout.includes("internal_metrics"), "Sanitized MCP server id included");
    assert.ok(htmlRes.stdout.includes("启动预载指令上下文开销"), "Startup footprint included in default Chinese");
    assert.equal(htmlRes.stdout.includes(fakeHome), false, "Home path must not leak");
    assert.equal(htmlRes.stdout.includes("secret-mcp-runner"), false, "MCP command must not leak");
    assert.equal(htmlRes.stdout.includes("SUPER_SECRET_TOKEN_VALUE"), false, "MCP args must not leak");
    assert.equal(htmlRes.stdout.includes("INTERNAL_API_KEY"), false, "Env key names must not leak");
    assert.equal(htmlRes.stdout.includes("sk-live-secret"), false, "Secret values must not leak");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("CLI report enforces zero-store output containment, empty window rendering, and flag validation", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cchistory-cli-report-guard-"));
  try {
    // 1. Reject writing inside ~/.cchistory (zero-store invariant)
    const badStoreDest = path.join(tmp, ".cchistory", "annual.html");
    const storeRefusal = await runCaptured(
      ["report", badStoreDest, "--all-time", "--source-root", `codex=${FIXTURE_CODEX_DIR}`, "--source", "codex"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(storeRefusal.code, 2);
    assert.match(storeRefusal.stderr, /Full store path/u);

    // 2. Reject writing inside a native source root
    const badSourceDest = path.join(FIXTURE_CODEX_DIR, "report.html");
    const sourceRefusal = await runCaptured(
      ["report", badSourceDest, "--all-time", "--source-root", `codex=${FIXTURE_CODEX_DIR}`, "--source", "codex"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(sourceRefusal.code, 2);
    assert.match(sourceRefusal.stderr, /outside native source roots/u);

    // 3. Reject conflicting flags
    const conflictAllTime = await runCaptured(["report", "--all-time", "--since", "30d"], { cwd: tmp, homeDir: tmp });
    assert.equal(conflictAllTime.code, 2);

    const conflictCanonical = await runCaptured(["report", "--json=canonical"], { cwd: tmp, homeDir: tmp });
    assert.equal(conflictCanonical.code, 2);

    const conflictNoLocalInv = await runCaptured(
      ["report", "--digest", tmp, "--no-local", "--with-inventory"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(conflictNoLocalInv.code, 2);

    const badLang = await runCaptured(["report", "--lang", "fr"], { cwd: tmp, homeDir: tmp });
    assert.equal(badLang.code, 2);

    // 4. Empty window produces calm empty-state HTML (zh default + en)
    const emptyRes = await runCaptured(
      [
        "report",
        "-",
        "--start",
        "2020-01-01",
        "--end",
        "2020-01-31",
        "--source-root",
        `codex=${FIXTURE_CODEX_DIR}`,
        "--source",
        "codex",
      ],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(emptyRes.code, 0, emptyRes.stderr);
    assert.ok(emptyRes.stdout.includes("当前时间窗口内没有记录"));

    const emptyEnRes = await runCaptured(
      [
        "report",
        "-",
        "--lang",
        "en",
        "--start",
        "2020-01-01",
        "--end",
        "2020-01-31",
        "--source-root",
        `codex=${FIXTURE_CODEX_DIR}`,
        "--source",
        "codex",
      ],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(emptyEnRes.code, 0, emptyEnRes.stderr);
    assert.ok(emptyEnRes.stdout.includes("Nothing recorded in this time window"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("CLI --no-local preserves native source-root write protection for report and stats exports", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cchistory-cli-nolocal-guard-"));
  try {
    const fakeHome = path.join(tmp, "home");
    const defaultCodexDir = path.join(fakeHome, ".codex", "sessions");
    const customCodexDir = path.join(tmp, "custom-codex");
    await mkdir(defaultCodexDir, { recursive: true });
    await mkdir(customCodexDir, { recursive: true });

    const defaultFile = path.join(defaultCodexDir, "existing.jsonl");
    const customFile = path.join(customCodexDir, "existing.jsonl");
    await writeFile(defaultFile, '{"keep":"default"}\n', "utf8");
    await writeFile(customFile, '{"keep":"custom"}\n', "utf8");

    const digestFile = path.join(tmp, "digest.usage.json");
    await writeFile(
      digestFile,
      JSON.stringify({
        schema: USAGE_DIGEST_SCHEMA,
        host_id: "remote-box",
        collected_at: "2026-12-01T00:00:00Z",
        entries: [
          {
            timestamp: "2026-11-20T10:00:00Z",
            source: "codex",
            model: "gpt-5",
            input_tokens: 100,
            output_tokens: 50,
            total_tokens: 150,
          },
        ],
      }),
      "utf8",
    );

    const reportJsonRefusal = await runCaptured(
      ["report", "--no-local", "--digest", digestFile, "--source-root", `codex=${customCodexDir}`, "--json", "--out", customFile],
      { cwd: tmp, homeDir: fakeHome },
    );
    assert.equal(reportJsonRefusal.code, 2);
    assert.match(reportJsonRefusal.stderr, /outside native source roots/u);

    const reportHtmlRefusal = await runCaptured(
      ["report", customFile, "--no-local", "--digest", digestFile, "--source-root", `codex=${customCodexDir}`],
      { cwd: tmp, homeDir: fakeHome },
    );
    assert.equal(reportHtmlRefusal.code, 2);
    assert.match(reportHtmlRefusal.stderr, /outside native source roots/u);

    const defaultRootRefusal = await runCaptured(
      ["report", "--no-local", "--digest", digestFile, "--home", fakeHome, "--out", defaultFile],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(defaultRootRefusal.code, 2);
    assert.match(defaultRootRefusal.stderr, /outside native source roots/u);

    const statsDigestRefusal = await runCaptured(
      ["stats", "--no-local", "--digest", digestFile, "--source-root", `codex=${customCodexDir}`, "--export-digest", customFile],
      { cwd: tmp, homeDir: fakeHome },
    );
    assert.equal(statsDigestRefusal.code, 2);
    assert.match(statsDigestRefusal.stderr, /outside native source roots/u);

    const statsPricingRefusal = await runCaptured(
      ["stats", "--no-local", "--digest", digestFile, "--home", fakeHome, "--export-pricing", defaultFile],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(statsPricingRefusal.code, 2);
    assert.match(statsPricingRefusal.stderr, /outside native source roots/u);

    assert.equal(await readFile(defaultFile, "utf8"), '{"keep":"default"}\n');
    assert.equal(await readFile(customFile, "utf8"), '{"keep":"custom"}\n');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("CLI report --end/--to keeps older archived sessions and --all-time separates full period from calendar window", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cchistory-cli-report-range-"));
  try {
    const codexDir = path.join(tmp, "codex");
    await mkdir(codexDir, { recursive: true });

    const makeCodexJsonl = (id: string, ts: string) =>
      [
        JSON.stringify({ timestamp: ts, type: "session_meta", payload: { id, cwd: "/workspace/demo" } }),
        JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "user_message", message: "hello" } }),
        JSON.stringify({
          timestamp: ts,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 150, output_tokens: 37, total_tokens: 187 },
              total_token_usage: { input_tokens: 150, output_tokens: 37, total_tokens: 187 },
            },
          },
        }),
        JSON.stringify({
          timestamp: ts,
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
        }),
      ].join("\n") + "\n";

    const oldFile = path.join(codexDir, "old-2024.jsonl");
    const newFile = path.join(codexDir, "new-2026.jsonl");
    const oldDate = new Date("2024-06-15T10:00:00.000Z");
    const newDate = new Date("2026-12-01T10:00:00.000Z");
    await writeFile(oldFile, makeCodexJsonl("sess-2024", oldDate.toISOString()), "utf8");
    await writeFile(newFile, makeCodexJsonl("sess-2026", newDate.toISOString()), "utf8");
    await utimes(oldFile, oldDate, oldDate);
    await utimes(newFile, newDate, newDate);

    const endOnly = await runCaptured(
      ["report", "--end", "2025-12-31", "--tz", "UTC", "--json", "--source-root", `codex=${codexDir}`, "--source", "codex"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(endOnly.code, 0, endOnly.stderr);
    const endPayload = JSON.parse(endOnly.stdout) as UsageAuditReportPayload;
    assert.equal(endPayload.overview.total_tokens, 187);

    const toOnly = await runCaptured(
      ["report", "--to", "2025-12-31", "--tz", "UTC", "--json", "--source-root", `codex=${codexDir}`, "--source", "codex"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(toOnly.code, 0, toOnly.stderr);
    assert.equal((JSON.parse(toOnly.stdout) as UsageAuditReportPayload).overview.total_tokens, 187);

    const allTimeJson = await runCaptured(
      ["report", "--all-time", "--tz", "UTC", "--json", "--source-root", `codex=${codexDir}`, "--source", "codex"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(allTimeJson.code, 0, allTimeJson.stderr);
    const allTime = JSON.parse(allTimeJson.stdout) as UsageAuditReportPayload;
    assert.equal(allTime.overview.total_tokens, 374);
    assert.equal(allTime.period.start_date, "2024-06-15");
    assert.equal(allTime.period.end_date, "2026-12-01");
    assert.equal(allTime.period.clamped_to_max_year, true);
    assert.equal(allTime.period.calendar_start_date, "2025-12-01");
    assert.equal(allTime.period.calendar_end_date, "2026-12-01");
    assert.equal(allTime.overview.highlights.active_days, 2);
    assert.equal(allTime.monthly_trend.reduce((sum, p) => sum + p.total_tokens, 0), 374);
    assert.match(allTime.narrative.lead, /2024-06-15 至 2026-12-01/u);
    assert.match(allTime.narrative.rhythm_note, /2025-12-01 至 2026-12-01/u);

    const allTimeHtml = await runCaptured(
      ["report", "-", "--all-time", "--tz", "UTC", "--source-root", `codex=${codexDir}`, "--source", "codex"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(allTimeHtml.code, 0, allTimeHtml.stderr);
    assert.ok(allTimeHtml.stdout.includes("2024-06-15 → 2026-12-01"));
    assert.ok(allTimeHtml.stdout.includes("2025-12-01 → 2026-12-01"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("CLI report propagates digest read_status gaps and sanitizes merge warnings in default and anonymized modes", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cchistory-cli-report-gaps-"));
  try {
    const digestFile = path.join(tmp, "partial.usage.json");
    await writeFile(
      digestFile,
      JSON.stringify({
        schema: USAGE_DIGEST_SCHEMA,
        host_id: "prod-worker-09.internal",
        origin_label: "/Users/secret-owner/backups/worker-09",
        collected_at: "2026-12-01T00:00:00Z",
        read_status: {
          status: "partial",
          reasons: ["source_error"],
          source_error_count: 2,
          loss_warning_count: 0,
          unknown_directory_sessions: 0,
          projection_issue_count: 0,
        },
        entries: [
          {
            timestamp: "2026-11-25T10:00:00Z",
            source: "codex",
            model: "gpt-5",
            input_tokens: 200,
            output_tokens: 50,
            total_tokens: 250,
          },
        ],
      }),
      "utf8",
    );

    const anonJson = await runCaptured(
      ["report", "--no-local", "--digest", digestFile, "--anonymize", "--json"],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(anonJson.code, 0, anonJson.stderr);
    assert.equal(anonJson.stdout.includes("prod-worker-09.internal"), false);
    assert.equal(anonJson.stdout.includes("/Users/secret-owner"), false);
    const anonPayload = JSON.parse(anonJson.stdout) as UsageAuditReportPayload;
    assert.equal(anonPayload.read_status.status, "partial");
    assert.equal(anonPayload.read_status.source_error_count, 2);
    assert.deepEqual(anonPayload.read_status.reasons, ["source_error"]);
    assert.match(anonPayload.scope.digest_merge?.warnings[0] ?? "", /read_status=partial \(2 warnings\/errors\)/u);

    const htmlRes = await runCaptured(
      ["report", "-", "--no-local", "--digest", digestFile],
      { cwd: tmp, homeDir: tmp },
    );
    assert.equal(htmlRes.code, 0, htmlRes.stderr);
    assert.ok(htmlRes.stdout.includes('class="notice-banner"'));
    assert.ok(htmlRes.stdout.includes("2 个来源读取失败"));
    assert.equal(htmlRes.stdout.includes("/Users/secret-owner"), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
