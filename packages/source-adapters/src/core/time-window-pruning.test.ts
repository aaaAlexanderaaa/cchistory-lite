import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  TIME_WINDOW_PRUNE_SKEW_MS,
  inspectFileActivityPruning,
} from "./time-window-pruning.js";

test("inspectFileActivityPruning prunes only when both mtime and tail content timestamp precede cutoff", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cchistory-tw-prune-"));
  try {
    const afterMs = Date.parse("2026-12-01T00:00:00.000Z");
    const oldDate = new Date("2026-10-01T00:00:00.000Z");
    const recentDate = new Date("2026-11-30T12:00:00.000Z");

    const oldFile = path.join(dir, "old.jsonl");
    await writeFile(oldFile, `${JSON.stringify({ timestamp: "2026-10-01T00:00:00.000Z", type: "event_msg" })}\n`);
    await utimes(oldFile, oldDate, oldDate);

    const pruned = await inspectFileActivityPruning({ platform: "codex", filePath: oldFile, activityAfterMs: afterMs });
    assert.equal(pruned.prunable, true);
    assert.equal(pruned.reason, "pruned");

    // Synthetic fixture safety: old mtime, but content timestamp inside window -> NEVER pruned
    const backdatedFile = path.join(dir, "backdated.jsonl");
    await writeFile(backdatedFile, `${JSON.stringify({ timestamp: "2026-12-02T00:00:00.000Z", type: "event_msg" })}\n`);
    await utimes(backdatedFile, oldDate, oldDate);

    const keptByTail = await inspectFileActivityPruning({ platform: "codex", filePath: backdatedFile, activityAfterMs: afterMs });
    assert.equal(keptByTail.prunable, false);
    assert.equal(keptByTail.reason, "tail_within_window");

    // Within 36h skew window -> kept by mtime without opening
    const skewFile = path.join(dir, "skew.jsonl");
    await writeFile(skewFile, `${JSON.stringify({ timestamp: "2026-10-01T00:00:00.000Z" })}\n`);
    await utimes(skewFile, recentDate, recentDate);
    assert.ok(afterMs - recentDate.getTime() < TIME_WINDOW_PRUNE_SKEW_MS);

    const keptByMtime = await inspectFileActivityPruning({ platform: "codex", filePath: skewFile, activityAfterMs: afterMs });
    assert.equal(keptByMtime.prunable, false);
    assert.equal(keptByMtime.reason, "mtime_within_window");

    // Companion newer than cutoff -> kept
    const companionFile = path.join(dir, "old.settings.json");
    await writeFile(companionFile, "{}");
    await utimes(companionFile, recentDate, recentDate);
    const keptByCompanion = await inspectFileActivityPruning({
      platform: "factory_droid",
      filePath: oldFile,
      activityAfterMs: afterMs,
      companionPaths: [companionFile],
    });
    assert.equal(keptByCompanion.prunable, false);
    assert.equal(keptByCompanion.reason, "mtime_within_window");

    // Malformed tail without timestamp -> safe fallback (uncertain_tail)
    const corruptFile = path.join(dir, "corrupt.jsonl");
    await writeFile(corruptFile, "not valid json\n{also broken\n");
    await utimes(corruptFile, oldDate, oldDate);
    const keptCorrupt = await inspectFileActivityPruning({ platform: "claude_code", filePath: corruptFile, activityAfterMs: afterMs });
    assert.equal(keptCorrupt.prunable, false);
    assert.equal(keptCorrupt.reason, "uncertain_tail");

    // Codex .jsonl.zst requires BOTH old mtime AND an old state_*.sqlite bound; without a bound it falls back safely.
    const zstFile = path.join(dir, "old.jsonl.zst");
    await writeFile(zstFile, "compressed");
    await utimes(zstFile, oldDate, oldDate);
    const keptZstUnindexed = await inspectFileActivityPruning({ platform: "codex", filePath: zstFile, activityAfterMs: afterMs });
    assert.equal(keptZstUnindexed.prunable, false);
    assert.equal(keptZstUnindexed.reason, "uncertain_tail");

    const keptZstRecentIndex = await inspectFileActivityPruning({
      platform: "codex",
      filePath: zstFile,
      activityAfterMs: afterMs,
      codexStateUpdatedAtMs: Date.parse("2026-12-02T00:00:00.000Z"),
    });
    assert.equal(keptZstRecentIndex.prunable, false);
    assert.equal(keptZstRecentIndex.reason, "tail_within_window");

    const prunedZstIndexed = await inspectFileActivityPruning({
      platform: "codex",
      filePath: zstFile,
      activityAfterMs: afterMs,
      codexStateUpdatedAtMs: oldDate.getTime(),
    });
    assert.equal(prunedZstIndexed.prunable, true);
    assert.equal(prunedZstIndexed.reason, "pruned");

    // Non-Codex compressed / unsupported format (.json) -> safe fallback
    const keptNonCodexZst = await inspectFileActivityPruning({ platform: "claude_code", filePath: zstFile, activityAfterMs: afterMs });
    assert.equal(keptNonCodexZst.prunable, false);
    assert.equal(keptNonCodexZst.reason, "unsupported_platform_or_format");

    // Kimi epoch-ms `createdAt` support
    const kimiFile = path.join(dir, "wire.jsonl");
    await writeFile(kimiFile, `${JSON.stringify({ createdAt: oldDate.getTime(), role: "assistant" })}\n`);
    await utimes(kimiFile, oldDate, oldDate);
    const prunedKimi = await inspectFileActivityPruning({ platform: "kimi", filePath: kimiFile, activityAfterMs: afterMs });
    assert.equal(prunedKimi.prunable, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
