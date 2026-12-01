// Exercise current Google CLI stores through discovery and canonical reads;
// fixtures are synthetic and no installed tool or native history is required.
import assert from "node:assert/strict";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { extractUnfilteredUsageRows } from "@cchistory/canonical";
import { compileSql, scanLiteHistory } from "./index.js";

const fixtures = fileURLToPath(new URL("../../../mock_data/fixtures/", import.meta.url));
const agyId = "12345678-1111-4111-8111-123456789abc";
const geminiId = "dddddddd-1111-4111-8111-111111111111";

async function createAgyStore(root: string) {
  await mkdir(path.join(root, "conversations"), { recursive: true });
  for (const [file, sql] of [[`conversations/${agyId}.db`, "conversation.sql"],
    ["conversation_summaries.db", "summaries.sql"]]) {
    const db = new DatabaseSync(path.join(root, file!));
    try { db.exec(await readFile(path.join(fixtures, "agy-cli", sql!), "utf8")); }
    finally { db.close(); }
  }
}

test("agy-only discovery reads 1.5.20 SQLite conversations without a running app or account", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-cli-runtime-"));
  try {
    const root = path.join(home, ".gemini/antigravity-cli");
    await createAgyStore(root);
    const file = path.join(root, "conversations", `${agyId}.db`);
    const before = await readFile(file);
    const options = { homeDir: home, sourceRefs: ["antigravity"], safeMode: true, retainConversationEvidence: true };
    const snapshot = await scanLiteHistory(options);
    assert.deepEqual(snapshot.projectionIssues, []);
    assert.deepEqual(snapshot.data.loss_audits, []);
    assert.equal(snapshot.listResolvedSessions().length, 1);
    assert.equal(snapshot.listResolvedSessions()[0]?.id, `sess:antigravity:${agyId}`);
    assert.equal(snapshot.listResolvedTurns()[0]?.canonical_text, "Inspect the agy fixture.");
    assert.equal(snapshot.getUsageOverview().total_tokens, 170);
    assert.equal(snapshot.getUsageOverview().total_turns, 1);
    assert.equal(snapshot.searchConversation({ query: "agy fixture is readable", group_by: "message" }).results.length, 1);
    const targeted = await scanLiteHistory({ ...options, sessionRefs: [`sess:antigravity:${agyId}`] });
    assert.deepEqual(targeted.projectionIssues, []);
    assert.equal(targeted.getUsageOverview().total_tokens, 170);
    assert.deepEqual(await readFile(file), before);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("app, agy and renamed IDE stores coexist without changing existing app projections", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-app-runtime-"));
  try {
    const app = path.join(home, ".gemini/antigravity");
    await cp(path.join(fixtures, "antigravity-sqlite"), app, { recursive: true });
    const options = { homeDir: home, sourceRefs: ["antigravity"], safeMode: true, retainConversationEvidence: true };
    const before = await scanLiteHistory(options);
    await createAgyStore(path.join(home, ".gemini/antigravity-cli"));
    const ide = path.join(home, ".gemini/antigravity-ide/conversations");
    await mkdir(ide, { recursive: true });
    const orphan = "cccccccc-dddd-4eee-8fff-11111111ee33.db";
    // Relocate one fixture to the new IDE directory; app and CLI both remain.
    await copyFile(path.join(app, "conversations", orphan), path.join(ide, orphan));
    await rm(path.join(app, "conversations", orphan));
    const after = await scanLiteHistory(options);
    assert.deepEqual(after.projectionIssues, []);
    assert.deepEqual(after.data.loss_audits, []);
    assert.equal(after.listResolvedSessions().length, before.listResolvedSessions().length + 1);
    assert.equal(after.getUsageOverview().total_tokens, before.getUsageOverview().total_tokens + 170);
    const sql = await compileSql("SELECT id, title, turn_count, total_tokens FROM sessions ORDER BY id LIMIT 100");
    assert.deepEqual(after.executeCollectionQuery(sql).rows.filter(row => row.id !== `sess:antigravity:${agyId}`),
      before.executeCollectionQuery(sql).rows);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("Gemini replay preserves canonical search, child ownership, empty sessions and exact targeting", async () => {
  const root = path.join(fixtures, "gemini-jsonl/.gemini");
  const options = { homeDir: root, sourceRefs: ["gemini"], sourceRoots: [{ sourceRef: "gemini", baseDir: root }],
    safeMode: true, retainConversationEvidence: true };
  const snapshot = await scanLiteHistory(options);
  assert.deepEqual(snapshot.projectionIssues, []);
  assert.deepEqual(snapshot.data.loss_audits, []);
  assert.equal(snapshot.listResolvedSessions().length, 4);
  assert.equal(snapshot.listTopLevelSessions().length, 3);
  assert.equal(snapshot.getUsageOverview().total_tokens, 159);
  assert.equal(snapshot.listSessionTurns(`sess:gemini:${geminiId}`).length, 2);
  const child = snapshot.searchConversation({ query: "Child checked", group_by: "message" }).results[0];
  assert.equal(child?.session_id, `sess:gemini:${geminiId}`);
  assert.equal(child?.matched_session_id, "sess:gemini:eeeeeeee-2222-4222-8222-222222222222");
  for (const text of ["Rewound", "Superseded", "Stale legacy", "Saved checkpoint", "Unpatched"]) {
    assert.equal(snapshot.searchConversation({ query: text, group_by: "message" }).results.length, 0, text);
  }
  assert.ok(snapshot.data.conversation_evidence?.some(message => message.session_id.includes("ffffffff") && message.turn_id === null));
  const targeted = await scanLiteHistory({ ...options, sessionRefs: [`sess:gemini:${geminiId}`] });
  assert.deepEqual(targeted.projectionIssues, []);
  assert.equal(targeted.listResolvedSessions().length, 2);
  assert.equal(targeted.getUsageOverview().total_tokens, 152);
});

test("duplicate Antigravity conversation DBs across sibling stores project once and prefer the newer copy", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-dup-runtime-"));
  try {
    const appRoot = path.join(home, ".gemini/antigravity");
    const cliRoot = path.join(home, ".gemini/antigravity-cli");
    await createAgyStore(appRoot);
    await createAgyStore(cliRoot);

    const options = { homeDir: home, sourceRefs: ["antigravity"], safeMode: true, retainConversationEvidence: true };
    const identical = await scanLiteHistory(options);
    assert.deepEqual(identical.projectionIssues, []);
    assert.equal(identical.listResolvedSessions().length, 1);
    assert.equal(identical.listResolvedTurns().length, 1);
    assert.equal(identical.getUsageOverview().total_tokens, 170);
    assert.equal(identical.listResolvedSessions()[0]?.usage_events?.length, 1);
    assert.ok(identical.data.loss_audits.some(audit => audit.diagnostic_code === "antigravity_duplicate_conversation_db"));

    // Advance the app copy with one later user turn; the newer copy should win regardless of path sort order.
    const appDb = new DatabaseSync(path.join(appRoot, "conversations", `${agyId}.db`));
    try {
      appDb.exec(
        "INSERT INTO steps VALUES (3,14,0,X'0a0608c3cab5d806420608c3cab5d806',X'9a01131211466f6c6c6f772d75702070726f6d70742e');",
      );
    } finally {
      appDb.close();
    }
    const progressed = await scanLiteHistory(options);
    assert.deepEqual(progressed.projectionIssues, []);
    assert.equal(progressed.listResolvedSessions().length, 1);
    assert.equal(progressed.listResolvedTurns().length, 2);
    assert.equal(progressed.getUsageOverview().total_tokens, 170);
    assert.ok(progressed.listResolvedTurns().some(turn => turn.canonical_text === "Follow-up prompt."));
    assert.ok(progressed.data.loss_audits.some(audit => audit.diagnostic_code === "antigravity_duplicate_conversation_db"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("explicit --source-root on a native Antigravity store isolates that store from siblings", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-isolated-runtime-"));
  try {
    await cp(path.join(fixtures, "antigravity-sqlite"), path.join(home, ".gemini/antigravity"), { recursive: true });
    const cliRoot = path.join(home, ".gemini/antigravity-cli");
    await createAgyStore(cliRoot);

    const isolated = await scanLiteHistory({
      homeDir: home,
      sourceRefs: ["antigravity"],
      sourceRoots: [{ sourceRef: "antigravity", baseDir: cliRoot }],
      safeMode: true,
    });
    assert.deepEqual(isolated.projectionIssues, []);
    assert.deepEqual(isolated.listResolvedSessions().map(session => session.id), [`sess:antigravity:${agyId}`]);
    assert.equal(isolated.getUsageOverview().total_tokens, 170);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Gemini tool prompt tokens and clamped cache inputs stay consistent in canonical usage rows", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "gemini-usage-runtime-"));
  try {
    const root = path.join(scratch, ".gemini");
    const chats = path.join(root, "tmp/billing/chats");
    await mkdir(chats, { recursive: true });
    await writeFile(path.join(root, "tmp/billing/.project_root"), "/workspace/gemini-billing");
    await writeFile(path.join(chats, "session-2026-11-30T10-00-bill0001.jsonl"), [
      JSON.stringify({ sessionId: "bill0001-1111-4111-8111-111111111111", startTime: "2026-11-30T10:00:00.000Z" }),
      JSON.stringify({ id: "u1", type: "user", content: "Check tool token billing", timestamp: "2026-11-30T10:00:01.000Z" }),
      JSON.stringify({
        id: "a1", type: "gemini", content: "Done", timestamp: "2026-11-30T10:00:02.000Z",
        model: "gemini-2.5-pro",
        tokens: { input: 100, cached: 40, output: 10, thoughts: 5, tool: 5, total: 120 },
      }),
    ].join("\n") + "\n");

    const snapshot = await scanLiteHistory({
      homeDir: scratch,
      sourceRefs: ["gemini"],
      sourceRoots: [{ sourceRef: "gemini", baseDir: root }],
      safeMode: true,
    });
    assert.deepEqual(snapshot.projectionIssues, []);
    assert.deepEqual(snapshot.data.loss_audits, []);
    const rows = extractUnfilteredUsageRows({
      listResolvedTurns: () => snapshot.listResolvedTurns(),
      listResolvedSessions: () => snapshot.listResolvedSessions(),
      listSources: () => snapshot.data.sources,
      listProjects: () => snapshot.data.projects,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.input_tokens, 65);
    assert.equal(rows[0]?.cache_read_input_tokens, 40);
    assert.equal(rows[0]?.output_tokens, 15);
    assert.equal(rows[0]?.reasoning_output_tokens, 5);
    assert.equal(rows[0]?.billable_output_tokens, 15);
    assert.equal(rows[0]?.total_tokens, 120);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
