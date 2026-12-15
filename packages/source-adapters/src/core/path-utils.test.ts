import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { shouldDescendAntigravityDirectory } from "../platforms/antigravity.js";
import { inspectSourceFileInventory, walkFiles } from "./path-utils.js";
import { appendAll } from "./type-guards.js";

test("source inventory is incomplete until every supplemental root is available", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-source-roots-"));
  try {
    const openClawHome = path.join(tempRoot, ".openclaw");
    const agentsRoot = path.join(openClawHome, "agents");
    const sessionRoot = path.join(agentsRoot, "main", "sessions");
    const cronRoot = path.join(openClawHome, "cron", "runs");
    const sessionPath = path.join(sessionRoot, "session.jsonl");
    const cronPath = path.join(cronRoot, "run.jsonl");
    await mkdir(sessionRoot, { recursive: true });
    await writeFile(sessionPath, "{}\n", "utf8");

    const incomplete = await inspectSourceFileInventory("openclaw", agentsRoot);
    assert.equal(incomplete.complete, false);
    assert.deepEqual(incomplete.files, [sessionPath]);
    assert.deepEqual(incomplete.missing_roots, [cronRoot]);

    await mkdir(cronRoot, { recursive: true });
    await writeFile(cronPath, "{}\n", "utf8");
    const complete = await inspectSourceFileInventory("openclaw", agentsRoot);
    assert.equal(complete.complete, true);
    assert.deepEqual(complete.missing_roots, []);
    assert.deepEqual(complete.files.sort(), [cronPath, sessionPath].sort());
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("walkFiles supports iterative traversal, limits, and directory pruning without call-stack expansion", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-walk-files-"));
  try {
    const keptDir = path.join(tempRoot, "a", "kept");
    const skippedDir = path.join(tempRoot, "b", "skip-me");
    await mkdir(keptDir, { recursive: true });
    await mkdir(skippedDir, { recursive: true });
    const fileA = path.join(tempRoot, "root.txt");
    const fileB = path.join(keptDir, "item.txt");
    const fileC = path.join(skippedDir, "ignored.txt");
    await writeFile(fileA, "a", "utf8");
    await writeFile(fileB, "b", "utf8");
    await writeFile(fileC, "c", "utf8");

    assert.deepEqual(await walkFiles(tempRoot, 0), []);
    assert.equal((await walkFiles(tempRoot, 1)).length, 1);
    const pruned = await walkFiles(tempRoot, undefined, {
      shouldDescend: (_dirPath, entryName) => entryName !== "skip-me",
    });
    assert.deepEqual(pruned, [fileA, fileB].sort());

    const largeTarget: number[] = [];
    const largeChunk = Array.from({ length: 200_000 }, (_, index) => index);
    appendAll(largeTarget, largeChunk);
    assert.equal(largeTarget.length, 200_000);
    assert.equal(largeTarget[199_999], 199_999);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("Antigravity inventory prunes brain steps, worktrees, and Electron caches while keeping real evidence", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-ag-prune-"));
  try {
    const appRoot = path.join(tempRoot, "Library", "Application Support", "Antigravity");
    const userRoot = path.join(appRoot, "User");
    const nativeRoot = path.join(tempRoot, ".gemini", "antigravity");
    const sessionDir = path.join(nativeRoot, "brain", "sess-1");

    const realFiles = [
      path.join(userRoot, "globalStorage", "state.vscdb"),
      path.join(userRoot, "workspaceStorage", "ws-1", "state.vscdb"),
      path.join(userRoot, "History", "h-1", "entries.json"),
      path.join(nativeRoot, "conversation_summaries.db"),
      path.join(nativeRoot, "conversations", "sess-1.db"),
      path.join(sessionDir, "task.md"),
      path.join(sessionDir, "Conversation_sess1_History.md"),
      path.join(sessionDir, ".system_generated", "logs", "transcript_full.jsonl"),
    ];
    const decoyFiles = [
      path.join(appRoot, "Partitions", "p1", "state.vscdb"),
      path.join(appRoot, "Cache", "state.vscdb"),
      path.join(userRoot, "snippets", "state.vscdb"),
      path.join(nativeRoot, "worktrees", "repo", "task.md"),
      path.join(nativeRoot, "browser_recordings", "task.md"),
      path.join(nativeRoot, "cache", "state.vscdb"),
      path.join(sessionDir, "scratch", "task.md"),
      path.join(sessionDir, "browser_sandbox", "task.md"),
      path.join(sessionDir, ".system_generated", "steps", "001", "task.md"),
      path.join(sessionDir, ".system_generated", "messages", "task.md"),
    ];

    for (const filePath of [...realFiles, ...decoyFiles]) {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "fixture", "utf8");
    }

    const inventory = await inspectSourceFileInventory("antigravity", appRoot, undefined, { homeDir: tempRoot });
    assert.deepEqual([...inventory.files].sort(), [...realFiles].sort());

    assert.equal(shouldDescendAntigravityDirectory("C:\\Users\\dev\\.gemini\\antigravity\\worktrees", "worktrees"), false);
    assert.equal(shouldDescendAntigravityDirectory("C:\\Users\\dev\\.gemini\\antigravity\\brain", "brain"), true);
    assert.equal(
      shouldDescendAntigravityDirectory("C:\\Users\\dev\\.gemini\\antigravity\\brain\\s1\\.system_generated\\steps", "steps"),
      false,
    );
    assert.equal(
      shouldDescendAntigravityDirectory("C:\\Users\\dev\\.gemini\\antigravity\\brain\\s1\\.system_generated\\logs", "logs"),
      true,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
