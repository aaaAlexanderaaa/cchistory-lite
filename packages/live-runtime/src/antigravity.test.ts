import assert from "node:assert/strict";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  SessionReferenceNotFoundError,
  UNASSIGNED_PROJECT_KEY,
  compileSql,
  scanLiteHistory,
  type ScanLiteHistoryOptions,
} from "./index.js";
import { LiveHistoryReader } from "./history-reader.js";

const fixtureRoot = fileURLToPath(new URL("../../../mock_data/fixtures/antigravity-sqlite/", import.meta.url));
const cases = JSON.parse(await readFile(path.join(fixtureRoot, "cases.json"), "utf8")) as {
  parent_id: string; child_id: string; assistant_only_id: string; parent_tokens: number; child_tokens: number;
  mixed_model_generation: { index: number; data_hex: string; model: string; total_tokens: number };
};
const parent = `sess:antigravity:${cases.parent_id}`;
const child = `sess:antigravity:${cases.child_id}`;

function options(root: string): ScanLiteHistoryOptions {
  return { homeDir: root, sourceRefs: ["antigravity"], sourceRoots: [{ sourceRef: "antigravity", baseDir: root }],
    safeMode: true, retainConversationEvidence: true, contextMode: "none",
    scanGuardDeps: { readAvailableBytes: () => 1024 ** 3, readHeapBytes: () => 1024 ** 3,
      lock: { lockPath: path.join(os.tmpdir(), "cchistory-antigravity-fixture.lock") } } };
}

test("Antigravity SQLite history, usage, delegated search and orphan messages preserve projection identity", async () => {
  const snapshot = await scanLiteHistory(options(fixtureRoot));
  assert.deepEqual(snapshot.projectionIssues, []);
  assert.deepEqual(snapshot.data.loss_audits, []);
  assert.equal(snapshot.listResolvedSessions().length, 3);
  assert.equal(snapshot.listTopLevelSessions().length, 2);
  assert.equal(snapshot.listSessionTurns(parent).length, 4);
  assert.equal(snapshot.listSessionTurns(child).length, 1);
  assert.ok(snapshot.listSessionRelatedWork(parent).some(work => work.child_session_ref === child));
  const match = snapshot.searchConversation({ query: "Child inspected", group_by: "message" }).results[0];
  assert.equal(match?.session_id, parent);
  assert.equal(match?.matched_session_id, child);
  assert.ok(snapshot.data.conversation_evidence?.some(message => message.session_id.endsWith(cases.assistant_only_id) && message.turn_id === null));
  const result = snapshot.executeCollectionQuery(await compileSql("SELECT id, total_tokens FROM sessions LIMIT 10"));
  assert.equal(result.rows.find(row => row.id === parent)?.total_tokens, cases.parent_tokens);
  assert.equal(result.rows.find(row => row.id === child)?.total_tokens, cases.child_tokens);
  assert.equal(result.rows.find(row => row.id === `sess:antigravity:${cases.assistant_only_id}`)?.total_tokens, 6);
  assert.equal(snapshot.getUsageOverview().total_tokens, cases.parent_tokens + cases.child_tokens + 6);
  assert.equal(snapshot.getUsageOverview({ include_known_zero_token: true }).total_turns, 5);
  const full = await scanLiteHistory({ ...options(fixtureRoot), contextMode: "full" });
  assert.deepEqual(full.projectionIssues, []);
  assert.deepEqual(full.executeCollectionQuery(await compileSql("SELECT id, total_tokens FROM sessions LIMIT 10")).rows, result.rows);
});

test("Antigravity collection refresh observes WAL changes with unchanged main-file mtime", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "antigravity-runtime-wal-"));
  let writer: DatabaseSync | undefined;
  const reader = new LiveHistoryReader(overrides => scanLiteHistory({ ...options(root), ...overrides }));
  try {
    await cp(fixtureRoot, root, { recursive: true });
    const file = path.join(root, "conversations", `${cases.parent_id}.db`);
    writer = new DatabaseSync(file);
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
    const mtime = (await stat(file)).mtimeMs;
    const sql = await compileSql("SELECT id, total_tokens FROM sessions LIMIT 10");
    const initial = await reader.collection(true);
    assert.equal(initial.executeCollectionQuery(sql).rows.find(row => row.id === parent)?.total_tokens, cases.parent_tokens);
    // Remove the later generation and its mirrored step usage in the same WAL.
    writer.exec("DELETE FROM gen_metadata WHERE idx = 90; DELETE FROM steps WHERE idx = 5");
    assert.equal((await stat(file)).mtimeMs, mtime);
    const refreshed = await reader.refresh();
    assert.deepEqual(refreshed.projectionIssues, []);
    assert.deepEqual(refreshed.data.loss_audits, []);
    assert.equal(refreshed.executeCollectionQuery(sql).rows.find(row => row.id === parent)?.total_tokens, 1165);
  } finally { reader.close(); writer?.close(); await rm(root, { recursive: true, force: true }); }
});

test("Antigravity model rollups attribute each call and count mixed-model turns once", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "antigravity-runtime-models-"));
  try {
    await cp(fixtureRoot, root, { recursive: true });
    const db = new DatabaseSync(path.join(root, "conversations", `${cases.parent_id}.db`));
    try {
      const generation = cases.mixed_model_generation;
      const data = Buffer.from(generation.data_hex, "hex");
      db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)").run(generation.index, data, data.length);
    } finally { db.close(); }
    const snapshot = await scanLiteHistory(options(root));
    assert.deepEqual(snapshot.projectionIssues, []);
    assert.deepEqual(snapshot.data.loss_audits, []);
    const baselineTokens = cases.parent_tokens + cases.child_tokens + 6;
    const rollup = snapshot.getUsageRollup("model");
    assert.equal(rollup.rows.find(row => row.key === "gemini-fixture")?.total_tokens, baselineTokens);
    assert.equal(rollup.rows.find(row => row.key === cases.mixed_model_generation.model)?.total_tokens, cases.mixed_model_generation.total_tokens);
    const overview = snapshot.getUsageOverview();
    assert.equal(overview.total_tokens, baselineTokens + cases.mixed_model_generation.total_tokens);
    assert.equal(overview.total_turns, 4);
    assert.equal(snapshot.getUsageRollup("source").rows[0]?.turn_count, overview.total_turns);
    assert.equal(snapshot.getUsageRollup("day").rows[0]?.turn_count, overview.total_turns);
    assert.equal(rollup.rows.find(row => row.key === cases.mixed_model_generation.model)?.turn_count, 1);
    const project = snapshot.listSessionTurns(parent)[0]!.project_id!;
    assert.equal(snapshot.getUsageRollup("model", { project_id: project }).rows
      .find(row => row.key === cases.mixed_model_generation.model)?.total_tokens, cases.mixed_model_generation.total_tokens);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Antigravity turn-less assistant and delegated sessions link to their project when workspace metadata exists", async () => {
  const snapshot = await scanLiteHistory(options(fixtureRoot));
  assert.deepEqual(snapshot.projectionIssues, []);
  const parentSession = snapshot.getSession(parent);
  const childSession = snapshot.getSession(child);
  const assistantOnlySession = snapshot.getSession(`sess:antigravity:${cases.assistant_only_id}`);
  assert.ok(parentSession?.primary_project_id);
  assert.equal(childSession?.primary_project_id, parentSession.primary_project_id);
  assert.equal(assistantOnlySession?.turn_count, 0);
  if (assistantOnlySession?.working_directory) {
    assert.ok(assistantOnlySession.primary_project_id, "turn-less session with cwd should resolve primary_project_id");
    assert.equal(
      snapshot.getUsageRollup("project").rows.find((row) => row.key === UNASSIGNED_PROJECT_KEY),
      undefined,
    );
  }
});

test("cross-platform mixed sessionRefs scan resolves both platforms and throws SessionReferenceNotFoundError on miss", async () => {
  const codexRoot = fileURLToPath(new URL("../../../mock_data/.codex/sessions", import.meta.url));
  const codexBase = await scanLiteHistory({
    homeDir: codexRoot,
    sourceRefs: ["codex"],
    sourceRoots: [{ sourceRef: "codex", baseDir: codexRoot }],
    contextMode: "none",
    safeMode: true,
  });
  const codexSession = codexBase.listTopLevelSessions()[0];
  assert.ok(codexSession);

  const mixed = await scanLiteHistory({
    homeDir: fixtureRoot,
    sourceRefs: ["antigravity", "codex"],
    sourceRoots: [
      { sourceRef: "antigravity", baseDir: fixtureRoot },
      { sourceRef: "codex", baseDir: codexRoot },
    ],
    sessionRefs: [parent, codexSession.id],
    contextMode: "full",
    retainConversationEvidence: true,
    safeMode: true,
  });
  assert.deepEqual(mixed.projectionIssues, []);
  assert.ok(mixed.getSession(parent));
  assert.ok(mixed.getSession(codexSession.id));

  await assert.rejects(
    () =>
      scanLiteHistory({
        homeDir: fixtureRoot,
        sourceRefs: ["antigravity", "codex"],
        sourceRoots: [
          { sourceRef: "antigravity", baseDir: fixtureRoot },
          { sourceRef: "codex", baseDir: codexRoot },
        ],
        sessionRefs: [parent, "sess:codex:nonexistent-session-id"],
        contextMode: "none",
        safeMode: true,
      }),
    SessionReferenceNotFoundError,
  );
});

test("EPERM/EACCES on one source degrades to partial during default discovery and fails loudly when explicitly selected", async () => {
  if (process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0)) {
    return;
  }
  const home = await mkdtemp(path.join(os.tmpdir(), "cchistory-eperm-home-"));
  const codexDir = path.join(home, ".codex", "sessions");
  const agyDir = path.join(home, ".gemini", "antigravity");
  try {
    await mkdir(codexDir, { recursive: true });
    await cp(fixtureRoot, agyDir, { recursive: true });
    await chmod(codexDir, 0o000);

    // Default multi-source discovery degrades unreadable codex to error while Antigravity succeeds.
    const multi = await scanLiteHistory({
      homeDir: home,
      contextMode: "none",
      safeMode: true,
      scanGuardDeps: { readAvailableBytes: () => 1024 ** 3, readHeapBytes: () => 1024 ** 3 },
    });
    assert.ok(multi.getSession(parent), "readable Antigravity source must still project");
    const codexStatus = multi.data.sources.find(s => s.slot_id === "codex");
    assert.equal(codexStatus?.sync_status, "error");
    assert.match(codexStatus?.error_message ?? "", /Permission denied/u);
    assert.ok(multi.data.loss_audits.some(audit => audit.diagnostic_code === "source_permission_denied"));
    const readStatus = multi.getReadStatus();
    assert.equal(readStatus.status, "partial");
    assert.ok(readStatus.source_error_count >= 1);

    // Explicitly selecting only the unreadable source fails loudly with permission error.
    await assert.rejects(
      () =>
        scanLiteHistory({
          homeDir: home,
          sourceRefs: ["codex"],
          sourceRoots: [{ sourceRef: "codex", baseDir: codexDir }],
          contextMode: "none",
          safeMode: true,
        }),
      /Permission denied/u,
    );
  } finally {
    await chmod(codexDir, 0o755).catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

test("Antigravity R1 regressions: old-schema targeted parent keeps child, and targeted cwd-less child preserves inherited primary_project_id", async () => {
  // P0-3: unmodified fixture summary DB lacks parent_conversation_id; targeted parent scan must still include delegated child.
  const targetedParent = await scanLiteHistory({
    ...options(fixtureRoot),
    sessionRefs: [parent],
    contextMode: "full",
  });
  assert.deepEqual(targetedParent.projectionIssues, []);
  assert.equal(targetedParent.listDelegatedChildren(parent).length, 1);
  assert.ok(targetedParent.listSessionRelatedWork(parent).some(entry => entry.child_session_ref === child));
  assert.ok(targetedParent.getSession(child));

  // P1-3: child session without own cwd inherits primary_project_id identically on targeted child scan vs full scan.
  const root = await mkdtemp(path.join(os.tmpdir(), "antigravity-child-project-"));
  try {
    await cp(fixtureRoot, root, { recursive: true });
    const encodeVarint = (n: number): Buffer => {
      const out: number[] = [];
      let v = n;
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80);
        v >>>= 7;
      }
      out.push(v);
      return Buffer.from(out);
    };
    const lenField = (num: number, payload: Buffer | string): Buffer => {
      const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
      return Buffer.concat([encodeVarint((num << 3) | 2), encodeVarint(body.length), body]);
    };
    const sumDb = new DatabaseSync(path.join(root, "conversation_summaries.db"));
    try {
      sumDb.exec(`
        ALTER TABLE conversation_summaries ADD COLUMN workspace_uris TEXT;
        ALTER TABLE conversation_summaries ADD COLUMN last_modified_time TEXT;
        ALTER TABLE conversation_summaries ADD COLUMN parent_conversation_id TEXT;
      `);
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = ?, last_modified_time = ? WHERE conversation_id = ?")
        .run(JSON.stringify(["file:///workspace/alpha"]), "2026-12-24 10:00:00+00:00", cases.parent_id);
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = '[]', last_modified_time = ?, parent_conversation_id = ? WHERE conversation_id = ?")
        .run("2026-12-24 10:05:00+00:00", cases.parent_id, cases.child_id);
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = ?, last_modified_time = ? WHERE conversation_id = ?")
        .run(JSON.stringify(["file:///workspace/beta"]), "2026-10-01 00:00:00+00:00", cases.assistant_only_id);
    } finally {
      sumDb.close();
    }
    // Strip cwd from child's trajectory_metadata_blob, leaving only parent_id link.
    const childDb = new DatabaseSync(path.join(root, "conversations", `${cases.child_id}.db`));
    try {
      childDb.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(lenField(5, cases.parent_id));
    } finally {
      childDb.close();
    }

    const full = await scanLiteHistory({ ...options(root), contextMode: "full" });
    const fullChild = full.getSession(child);
    assert.ok(fullChild?.primary_project_id, "full scan should inherit primary_project_id for cwd-less child");
    assert.equal(fullChild.working_directory, undefined);

    const targetedChild = await scanLiteHistory({ ...options(root), sessionRefs: [child], contextMode: "full" });
    assert.deepEqual(targetedChild.projectionIssues, []);
    assert.deepEqual(targetedChild.listResolvedSessions().map(s => s.id), [child]);
    assert.equal(targetedChild.getSession(child)?.working_directory, undefined);
    assert.equal(targetedChild.getSession(child)?.primary_project_id, fullChild.primary_project_id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
