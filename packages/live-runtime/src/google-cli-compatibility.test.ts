// Exercise current Google CLI stores through discovery and canonical reads;
// fixtures are synthetic and no installed tool or native history is required.
import assert from "node:assert/strict";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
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
