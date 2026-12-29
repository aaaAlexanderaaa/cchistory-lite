import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { USAGE_DIGEST_SCHEMA } from "@cchistory/domain";
import {
  createMergedUsageDataset,
  loadUsageDigests,
  readUsageDigestFile,
  resolveLiteSources,
  scanLiteHistory,
  writeUsageDigestFile,
} from "./index.js";

const FIXTURE_CODEX_DIR = path.resolve(process.cwd(), "../../mock_data/.codex/sessions");

test("digest matrix keeps distinct source and model tuples containing NUL", () => {
  const dataset = createMergedUsageDataset({
    digests: [{
      digest: {
        schema: USAGE_DIGEST_SCHEMA,
        host_id: "fixture",
        collected_at: "2026-12-28T23:00:00Z",
        entries: [
          { source: "a\0b", model: "c", date: "2026-12-28", total_tokens: 10, reported_cost_usd: 1 },
          { source: "a", model: "b\0c", date: "2026-12-28", total_tokens: 20, reported_cost_usd: 2 },
        ],
      },
    }],
  });
  const matrix = dataset.getUsageMatrix(["source", "model"], { timezone: "UTC" });
  assert.deepEqual(matrix.rows.map(row => [row.keys, row.total_tokens, row.cost.list_cost_usd]), [
    [["a", "b\0c"], 20, 2],
    [["a\0b", "c"], 10, 1],
  ]);
});

test("resolveLiteSources allows repeatable same-slot --source-root for distinct rotated directories and deduplicates overlapping sessions", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cchistory-multiroot-"));
  try {
    const rot1 = path.join(tmp, "rot1");
    const rot2 = path.join(tmp, "rot2");
    await cp(FIXTURE_CODEX_DIR, rot1, { recursive: true });
    await cp(FIXTURE_CODEX_DIR, rot2, { recursive: true });

    const sources = await resolveLiteSources({
      sourceRoots: [
        { sourceRef: "codex", baseDir: rot1 },
        { sourceRef: "codex", baseDir: rot2 },
      ],
      sourceRefs: ["codex"],
    });
    assert.equal(sources.length, 2);

    // Exact duplicate (slot, path) is still rejected.
    await assert.rejects(
      () =>
        resolveLiteSources({
          sourceRoots: [
            { sourceRef: "codex", baseDir: rot1 },
            { sourceRef: "codex", baseDir: rot1 },
          ],
          sourceRefs: ["codex"],
        }),
      /Duplicate --source-root/u,
    );

    // Scanning both identical rotated copies deduplicates sessions with zero projection issues.
    const singleSnap = await scanLiteHistory({
      sourceRoots: [{ sourceRef: "codex", baseDir: rot1 }],
      sourceRefs: ["codex"],
      contextMode: "none",
    });
    const dualSnap = await scanLiteHistory({
      sourceRoots: [
        { sourceRef: "codex", baseDir: rot1 },
        { sourceRef: "codex", baseDir: rot2 },
      ],
      sourceRefs: ["codex"],
      contextMode: "none",
    });

    assert.equal(dualSnap.getReadStatus().projection_issue_count, 0);
    assert.equal(dualSnap.listResolvedSessions().length, singleSnap.listResolvedSessions().length);
    assert.equal(dualSnap.getUsageOverview().total_tokens, singleSnap.getUsageOverview().total_tokens);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("writeUsageDigestFile + loadUsageDigests round-trips gzip and directory loading and enforces zero-store guards", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cchistory-digest-io-"));
  try {
    const digestDir = path.join(tmp, "digests");
    await mkdir(digestDir, { recursive: true });

    const snap = await scanLiteHistory({
      sourceRoots: [{ sourceRef: "codex", baseDir: FIXTURE_CODEX_DIR }],
      sourceRefs: ["codex"],
      contextMode: "none",
    });

    const localDataset = createMergedUsageDataset({
      snapshot: snap,
      localHostId: "host-a",
      digests: [],
    });
    const digest = localDataset.buildDigest({
      hostId: "host-a",
      originLabel: "rotate-2026Q1",
    });

    const gzPath = path.join(digestDir, "host-a.usage.json.gz");
    const writeResult = await writeUsageDigestFile(gzPath, digest);
    assert.equal(writeResult.gzipped, true);
    assert.ok(writeResult.bytes > 0);

    // Add a flat external billing digest and an unrelated JSON file in the same directory.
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
            model: "anthropic/claude-opus-4-6",
            input_tokens: 50_000,
            output_tokens: 10_000,
            reported_cost_usd: 2.25,
          },
        ],
      }),
      "utf8",
    );
    await writeFile(path.join(digestDir, "pricing.json"), JSON.stringify({ schema: "cchistory-lite-pricing/v2" }), "utf8");

    const singleRead = await readUsageDigestFile(gzPath);
    assert.equal(singleRead.digest.host_id, "host-a");

    const loaded = await loadUsageDigests([digestDir], { cwd: tmp });
    assert.equal(loaded.length, 2);

    // Merging local live snapshot + its own exported digest deduplicates 100% of overlapping local sessions!
    const merged = createMergedUsageDataset({
      snapshot: snap,
      localHostId: "host-a",
      digests: loaded,
    });
    const summary = merged.getMergeSummary({ timezone: "UTC" });
    assert.equal(summary.included_local, true);
    assert.equal(summary.digest_file_count, 2);
    assert.ok(summary.deduped_overlapping_sessions > 0);

    const breakdown = merged.getUsageBreakdown({ filters: { timezone: "UTC" } });
    assert.equal(
      breakdown.overview.total_tokens,
      snap.getUsageOverview({ timezone: "UTC" }).total_tokens + 60_000,
    );

    const cal = merged.getUsageCalendar({
      filters: { timezone: "UTC" },
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      metric: "tokens",
      colorBy: "host",
    });
    assert.equal(cal.start_date, "2026-11-01");
    assert.equal(cal.end_date, "2026-11-30");
    assert.ok(cal.days.some((d) => d.date === "2026-11-18" && d.total_tokens === 60_000));

    // Zero-store guard rejects any path under .cchistory
    const forbiddenDir = path.join(tmp, ".cchistory");
    await mkdir(forbiddenDir, { recursive: true });
    const forbiddenFile = path.join(forbiddenDir, "bad.usage.json");
    await writeFile(forbiddenFile, "{}", "utf8");
    await assert.rejects(() => loadUsageDigests([forbiddenFile], { cwd: tmp }), /Full store paths/u);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("MergedUsageDataset propagates and merges read_status across local and external digests", async () => {
  const partialDigest = {
    schema: "cchistory-lite-usage-digest/v1" as const,
    host_id: "host-a",
    collected_at: "2026-12-01T00:00:00Z",
    read_status: {
      status: "partial" as const,
      reasons: ["source_error"],
      source_error_count: 2,
      loss_warning_count: 1,
      unknown_directory_sessions: 0,
      projection_issue_count: 0,
    },
    entries: [
      {
        timestamp: "2026-11-18T10:00:00Z",
        source: "codex",
        model: "gpt-5",
        input_tokens: 100,
        output_tokens: 20,
        total_tokens: 120,
      },
    ],
  };
  const unverifiedDigest = {
    schema: "cchistory-lite-usage-digest/v1" as const,
    host_id: "host-b",
    collected_at: "2026-12-01T00:00:00Z",
    read_status: {
      status: "unverified" as const,
      reasons: ["observed_diagnostics"],
      source_error_count: 0,
      loss_warning_count: 0,
      unknown_directory_sessions: 0,
      projection_issue_count: 0,
    },
    entries: [],
  };

  const digestsOnly = createMergedUsageDataset({
    digests: [
      { digest: partialDigest, filePath: "a.json" },
      { digest: unverifiedDigest, filePath: "b.json" },
    ],
  });
  assert.deepEqual(digestsOnly.getReadStatus(), {
    status: "partial",
    reasons: ["source_error", "observed_diagnostics"],
    source_error_count: 2,
    loss_warning_count: 1,
    unknown_directory_sessions: 0,
    projection_issue_count: 0,
  });

  const reExported = digestsOnly.buildDigest({
    hostId: "merged-host",
    collectedAt: "2026-12-02T00:00:00Z",
  });
  assert.equal(reExported.read_status?.status, "partial");
  assert.equal(reExported.read_status?.source_error_count, 2);
  assert.equal(reExported.read_status?.loss_warning_count, 1);
  assert.deepEqual(reExported.read_status?.reasons, ["source_error", "observed_diagnostics"]);
});
