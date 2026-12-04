import { runSourceProbe } from "../probe-reference.test.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getDefaultSourcesForHost, streamSourceProbe } from "../index.js";
import { extractMultiSessionSeeds } from "../core/parser.js";
import { assertFragmentKinds } from "../test-helpers.js";

test("[zcode] reads ~/.zcode CLI SQLite messages, parts, tools, and token usage", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-zcode-"));

  try {
    const zcodeRoot = path.join(tempRoot, ".zcode");
    const dbDir = path.join(zcodeRoot, "cli", "db");
    await mkdir(dbDir, { recursive: true });
    await mkdir(path.join(zcodeRoot, "cli", "debug"), { recursive: true });
    await writeFile(path.join(zcodeRoot, "cli", "debug", "model-io-sess_zcode_fixture.jsonl"), "{}\n", "utf8");

    createZcodeFixtureDb(path.join(dbDir, "db.sqlite"));

    const zcodeSource = getDefaultSourcesForHost({ homeDir: tempRoot, includeMissing: true }).find(
      (source) => source.platform === "zcode",
    );
    assert.ok(zcodeSource);
    assert.equal(zcodeSource.base_dir, zcodeRoot);

    const [payload] = (await runSourceProbe({ source_ids: [zcodeSource.id] }, [zcodeSource])).sources;
    assert.ok(payload);
    assert.equal(payload.source.sync_status, "healthy");
    assert.equal(payload.blobs.length, 1);
    assert.equal(payload.sessions.length, 2);
    assert.equal(payload.turns.length, 2);
    assert.equal(payload.contexts.length, 2);
    assertFragmentKinds(payload, ["title_signal", "workspace_signal", "model_signal", "text", "tool_call", "tool_result", "session_relation"]);

    const mainSession = payload.sessions.find((session) => session.id === "sess:zcode:sess_zcode_main");
    assert.ok(mainSession);
    assert.equal(mainSession.title, "ZCode fixture session");
    assert.equal(mainSession.working_directory, "/Users/mock/workspace/zcode-fixture");
    assert.equal(mainSession.updated_at, "2026-05-28T20:26:46.000Z");

    const mainTurn = payload.turns.find((turn) => turn.session_id === "sess:zcode:sess_zcode_main");
    assert.ok(mainTurn);
    assert.equal(mainTurn.canonical_text, "Review the ZCode adapter shape.");
    const mainContext = payload.contexts.find((context) => context.turn_id === mainTurn.turn_id);
    assert.ok(mainContext);
    assert.equal(mainContext.assistant_replies[0]?.content, "The ZCode adapter can use SQLite rows.");
    assert.equal(mainContext.tool_calls[0]?.tool_name, "Read");
    assert.equal(mainContext.assistant_replies[0]?.token_usage?.total_tokens, 14);
    assert.equal(mainContext.assistant_replies[0]?.token_usage?.input_tokens, 7);
    assert.equal(mainContext.assistant_replies[0]?.token_usage?.cache_read_input_tokens, 3);
    assert.equal(mainSession.usage_events?.[0]?.token_usage.total_tokens, 14);

    const relation = payload.fragments.find(
      (fragment) =>
        fragment.fragment_kind === "session_relation" &&
        fragment.session_ref === "sess:zcode:sess_zcode_child",
    );
    assert.ok(relation);
    assert.equal(relation.payload.parent_uuid, "sess_zcode_main");
    assert.equal(relation.payload.agent_id, "reviewer");

    const [targeted] = (
      await runSourceProbe(
        { source_ids: [zcodeSource.id], target_session_refs: ["sess_zcode_main"] },
        [zcodeSource],
      )
    ).sources;
    assert.ok(targeted);
    assert.deepEqual(targeted.sessions.map((session) => session.source_session_id), ["sess_zcode_main"]);
    assert.equal(targeted.turns.length, 1);
    assert.equal(targeted.turns[0]?.canonical_text, mainTurn.canonical_text);
    assert.equal(targeted.contexts[0]?.assistant_replies[0]?.content, mainContext.assistant_replies[0]?.content);
    const targetedRelation = targeted.fragments.find(
      (fragment) =>
        fragment.fragment_kind === "session_relation" &&
        fragment.session_ref === "sess:zcode:sess_zcode_main",
    );
    assert.ok(targetedRelation);
    assert.equal(targetedRelation.payload.child_session_id, "sess:zcode:sess_zcode_child");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[zcode] probes an oversized SQLite store instead of skipping it", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-zcode-oversized-"));

  try {
    const zcodeRoot = path.join(tempRoot, ".zcode");
    const dbDir = path.join(zcodeRoot, "cli", "db");
    await mkdir(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "db.sqlite");
    createZcodeFixtureDb(dbPath);
    const dbSize = (await stat(dbPath)).size;
    assert.ok(dbSize > 256, "fixture sqlite must exceed the test size cap");

    const zcodeSource = getDefaultSourcesForHost({ homeDir: tempRoot, includeMissing: true }).find(
      (source) => source.platform === "zcode",
    );
    assert.ok(zcodeSource);

    const probeOptions = {
      source_ids: [zcodeSource.id],
      max_file_bytes: 256,
    };
    const [payload] = (await runSourceProbe(probeOptions, [zcodeSource])).sources;
    assert.ok(payload);
    assert.equal(payload.source.sync_status, "healthy");
    assert.equal(payload.source.error_message, undefined);
    assert.equal(payload.sessions.length, 2);
    assert.equal(payload.turns.length, 2);
    assert.equal(
      payload.turns.some((turn) => turn.canonical_text === "Review the ZCode adapter shape."),
      true,
    );

    const fileEvents = [];
    for await (const event of streamSourceProbe(probeOptions, [zcodeSource])) {
      if (event.kind === "file_error" || event.kind === "file_skip" || event.kind === "file_chunk") {
        fileEvents.push(event);
      }
    }
    assert.equal(fileEvents.filter((event) => event.kind === "file_error" || event.kind === "file_skip").length, 0);
    const fileChunk = fileEvents.find((event) => event.kind === "file_chunk");
    assert.ok(fileChunk);
    assert.equal(fileChunk.kind, "file_chunk");
    for (const bytes of fileChunk.chunk.trusted_bytes_by_blob_id.values()) {
      assert.ok(
        bytes.byteLength < dbSize,
        `oversized sqlite must not be fully materialized (${bytes.byteLength} >= ${dbSize})`,
      );
    }
    const sqliteBlob = payload.blobs.find((blob) => blob.origin_path === dbPath);
    assert.ok(sqliteBlob);
    if (sqliteBlob.file_identity_stable) {
      assert.ok(sqliteBlob.file_changed_at);
    } else {
      assert.equal(sqliteBlob.file_changed_at, undefined);
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[zcode] does not invent a JSONL session for an oversized empty SQLite store", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-zcode-oversized-empty-"));

  try {
    const zcodeRoot = path.join(tempRoot, ".zcode");
    const dbDir = path.join(zcodeRoot, "cli", "db");
    await mkdir(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "db.sqlite");
    createEmptyZcodeFixtureDb(dbPath);
    assert.ok((await stat(dbPath)).size > 256);

    const zcodeSource = getDefaultSourcesForHost({ homeDir: tempRoot, includeMissing: true }).find(
      (source) => source.platform === "zcode",
    );
    assert.ok(zcodeSource);

    const [payload] = (
      await runSourceProbe({ source_ids: [zcodeSource.id], max_file_bytes: 256 }, [zcodeSource])
    ).sources;
    assert.ok(payload);
    assert.equal(payload.sessions.length, 0);
    assert.ok(!payload.sessions.some((session) => session.id === "sess:zcode:db"));
    assert.ok(!payload.loss_audits.some((audit) => audit.diagnostic_code === "records_missing"));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[zcode] keeps synthetic TodoWrite reminders out of UserTurns", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-zcode-reminder-"));

  try {
    const zcodeRoot = path.join(tempRoot, ".zcode");
    const dbDir = path.join(zcodeRoot, "cli", "db");
    await mkdir(dbDir, { recursive: true });
    createZcodeReminderFixtureDb(path.join(dbDir, "db.sqlite"));

    const zcodeSource = getDefaultSourcesForHost({ homeDir: tempRoot, includeMissing: true }).find(
      (source) => source.platform === "zcode",
    );
    assert.ok(zcodeSource);

    const [payload] = (await runSourceProbe({ source_ids: [zcodeSource.id] }, [zcodeSource])).sources;
    assert.ok(payload);
    assert.equal(payload.sessions.length, 1);
    assert.equal(payload.sessions[0]?.title, "ZCode reminder fixture");
    assert.equal(payload.turns.length, 1);
    assert.equal(payload.turns[0]?.canonical_text, "Review the ZCode adapter shape.");
    assert.equal(
      payload.turns.some((turn) =>
        `${turn.canonical_text}\n${turn.raw_text}`.includes("TodoWrite tool hasn't been used recently"),
      ),
      false,
    );
    assert.equal(
      payload.atoms.some((atom) =>
        atom.origin_kind === "user_authored" &&
        String(atom.payload.text ?? "").includes("TodoWrite tool hasn't been used recently"),
      ),
      false,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[zcode] lets empty SQLite stores fall back to raw evidence preservation", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-zcode-empty-"));

  try {
    const zcodeRoot = path.join(tempRoot, ".zcode");
    const dbDir = path.join(zcodeRoot, "cli", "db");
    await mkdir(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "db.sqlite");
    createEmptyZcodeFixtureDb(dbPath);

    const zcodeSource = getDefaultSourcesForHost({ homeDir: tempRoot, includeMissing: true }).find(
      (source) => source.platform === "zcode",
    );
    assert.ok(zcodeSource);

    const seeds = await extractMultiSessionSeeds(zcodeSource, dbPath, await readFile(dbPath), "blob-empty");
    assert.equal(seeds, undefined);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

function createZcodeFixtureDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session (
        id text primary key,
        project_id text not null,
        workspace_id text,
        parent_id text,
        slug text not null,
        directory text not null,
        path text,
        title text not null,
        version text not null,
        time_created integer not null,
        time_updated integer not null,
        time_archived integer,
        task_type text not null default 'interactive',
        trace_id text
      );
      CREATE TABLE message (
        id text primary key,
        session_id text not null,
        time_created integer not null,
        time_updated integer not null,
        data text not null
      );
      CREATE TABLE part (
        id text primary key,
        message_id text not null,
        session_id text not null,
        time_created integer not null,
        time_updated integer not null,
        data text not null
      );
      CREATE TABLE session_task_link (
        parent_session_id text,
        child_session_id text not null,
        role text not null,
        label text,
        agent_type text,
        model text,
        status text not null,
        time_created integer not null
      );
    `);

    const insertSession = db.prepare(`
      INSERT INTO session (
        id, project_id, workspace_id, parent_id, slug, directory, path, title, version,
        time_created, time_updated, time_archived, task_type, trace_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertSession.run(
      "sess_zcode_main",
      "project-zcode",
      null,
      null,
      "zcode-main",
      "/Users/mock/workspace/zcode-fixture",
      null,
      "ZCode fixture session",
      "3.0.0",
      1780000000000,
      1780000006000,
      null,
      "interactive",
      "trace-zcode-main",
    );
    insertSession.run(
      "sess_zcode_child",
      "project-zcode",
      null,
      "sess_zcode_main",
      "zcode-child",
      "/Users/mock/workspace/zcode-fixture",
      null,
      "ZCode delegated fixture",
      "3.0.0",
      1780000010000,
      1780000014000,
      null,
      "subagent",
      "trace-zcode-child",
    );

    const insertMessage = db.prepare(`
      INSERT INTO message (id, session_id, time_created, time_updated, data)
      VALUES (?, ?, ?, ?, ?)
    `);
    insertMessage.run(
      "msg_zcode_user",
      "sess_zcode_main",
      1780000001000,
      1780000001000,
      JSON.stringify({
        role: "user",
        time: { created: 1780000001000 },
        model: { providerID: "builtin:test", modelID: "zcode-test-model" },
        path: { cwd: "/Users/mock/workspace/zcode-fixture", root: "/Users/mock/workspace/zcode-fixture" },
      }),
    );
    insertMessage.run(
      "msg_zcode_assistant",
      "sess_zcode_main",
      1780000002000,
      1780000006000,
      JSON.stringify({
        role: "assistant",
        parentID: "msg_zcode_user",
        modelID: "zcode-test-model",
        providerID: "builtin:test",
        finish: "stop",
        path: { cwd: "/Users/mock/workspace/zcode-fixture", root: "/Users/mock/workspace/zcode-fixture" },
      }),
    );
    insertMessage.run(
      "msg_zcode_child_user",
      "sess_zcode_child",
      1780000011000,
      1780000011000,
      JSON.stringify({
        role: "user",
        time: { created: 1780000011000 },
        model: { providerID: "builtin:test", modelID: "zcode-test-model" },
        path: { cwd: "/Users/mock/workspace/zcode-fixture", root: "/Users/mock/workspace/zcode-fixture" },
      }),
    );
    insertMessage.run(
      "msg_zcode_child_assistant",
      "sess_zcode_child",
      1780000012000,
      1780000014000,
      JSON.stringify({
        role: "assistant",
        parentID: "msg_zcode_child_user",
        modelID: "zcode-test-model",
        providerID: "builtin:test",
        finish: "stop",
        path: { cwd: "/Users/mock/workspace/zcode-fixture", root: "/Users/mock/workspace/zcode-fixture" },
      }),
    );

    const insertPart = db.prepare(`
      INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertPart.run(
      "part_zcode_user_text",
      "msg_zcode_user",
      "sess_zcode_main",
      1780000001000,
      1780000001000,
      JSON.stringify({ type: "text", text: "Review the ZCode adapter shape." }),
    );
    insertPart.run(
      "part_zcode_assistant_text",
      "msg_zcode_assistant",
      "sess_zcode_main",
      1780000002000,
      1780000002000,
      JSON.stringify({ type: "text", text: "The ZCode adapter can use SQLite rows." }),
    );
    insertPart.run(
      "part_zcode_assistant_tool",
      "msg_zcode_assistant",
      "sess_zcode_main",
      1780000003000,
      1780000003000,
      JSON.stringify({
        type: "tool",
        callID: "call_zcode_read",
        tool: "Read",
        state: {
          status: "completed",
          input: { file_path: "/Users/mock/workspace/zcode-fixture/README.md" },
          output: "README loaded",
        },
      }),
    );
    insertPart.run(
      "part_zcode_assistant_finish",
      "msg_zcode_assistant",
      "sess_zcode_main",
      1780000006000,
      1780000006000,
      JSON.stringify({
        type: "step-finish",
        reason: "stop",
        tokens: { input: 10, output: 4, reasoning: 1, total: 18, cache: { read: 3, write: 0 } },
      }),
    );
    insertPart.run(
      "part_zcode_child_user_text",
      "msg_zcode_child_user",
      "sess_zcode_child",
      1780000011000,
      1780000011000,
      JSON.stringify({ type: "text", text: "Check this as a delegated reviewer." }),
    );
    insertPart.run(
      "part_zcode_child_assistant_text",
      "msg_zcode_child_assistant",
      "sess_zcode_child",
      1780000012000,
      1780000012000,
      JSON.stringify({ type: "text", text: "Delegated review complete." }),
    );

    db.prepare(`
      INSERT INTO session_task_link (
        parent_session_id, child_session_id, role, label, agent_type, model, status, time_created
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "sess_zcode_main",
      "sess_zcode_child",
      "reviewer",
      "Review child session",
      "reviewer",
      "zcode-test-model",
      "completed",
      1780000010000,
    );
  } finally {
    db.close();
  }
}

function createZcodeReminderFixtureDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session (
        id text primary key,
        project_id text not null,
        workspace_id text,
        parent_id text,
        slug text not null,
        directory text not null,
        path text,
        title text not null,
        version text not null,
        time_created integer not null,
        time_updated integer not null,
        time_archived integer,
        task_type text not null default 'interactive',
        trace_id text
      );
      CREATE TABLE message (
        id text primary key,
        session_id text not null,
        time_created integer not null,
        time_updated integer not null,
        data text not null
      );
      CREATE TABLE part (
        id text primary key,
        message_id text not null,
        session_id text not null,
        time_created integer not null,
        time_updated integer not null,
        data text not null
      );
    `);

    db.prepare(`
      INSERT INTO session (
        id, project_id, workspace_id, parent_id, slug, directory, path, title, version,
        time_created, time_updated, time_archived, task_type, trace_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "sess_zcode_reminder",
      "project-zcode",
      null,
      null,
      "zcode-reminder",
      "/Users/mock/workspace/zcode-fixture",
      null,
      "ZCode reminder fixture",
      "3.0.0",
      1780000100000,
      1780000104000,
      null,
      "interactive",
      "trace-zcode-reminder",
    );

    const insertMessage = db.prepare(`
      INSERT INTO message (id, session_id, time_created, time_updated, data)
      VALUES (?, ?, ?, ?, ?)
    `);
    insertMessage.run(
      "msg_zcode_user",
      "sess_zcode_reminder",
      1780000101000,
      1780000101000,
      JSON.stringify({
        role: "user",
        time: { created: 1780000101000 },
        path: { cwd: "/Users/mock/workspace/zcode-fixture" },
      }),
    );
    insertMessage.run(
      "msg_zcode_assistant",
      "sess_zcode_reminder",
      1780000102000,
      1780000102000,
      JSON.stringify({
        role: "assistant",
        parentID: "msg_zcode_user",
        finish: "stop",
      }),
    );
    insertMessage.run(
      "msg_zcode_reminder",
      "sess_zcode_reminder",
      1780000103000,
      1780000103000,
      JSON.stringify({
        role: "user",
        time: { created: 1780000103000 },
      }),
    );
    insertMessage.run(
      "msg_zcode_assistant_after_reminder",
      "sess_zcode_reminder",
      1780000104000,
      1780000104000,
      JSON.stringify({
        role: "assistant",
        parentID: "msg_zcode_reminder",
        finish: "stop",
      }),
    );

    const insertPart = db.prepare(`
      INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertPart.run(
      "part_zcode_user_text",
      "msg_zcode_user",
      "sess_zcode_reminder",
      1780000101000,
      1780000101000,
      JSON.stringify({ type: "text", text: "Review the ZCode adapter shape." }),
    );
    insertPart.run(
      "part_zcode_assistant_text",
      "msg_zcode_assistant",
      "sess_zcode_reminder",
      1780000102000,
      1780000102000,
      JSON.stringify({ type: "text", text: "The ZCode adapter can use SQLite rows." }),
    );
    insertPart.run(
      "part_zcode_reminder_text",
      "msg_zcode_reminder",
      "sess_zcode_reminder",
      1780000103000,
      1780000103000,
      JSON.stringify({
        type: "text",
        synthetic: true,
        text: "<system-reminder>\nThe TodoWrite tool hasn't been used recently. If you're working on tasks that would benefit from tracking progress, consider using the TodoWrite tool.\n</system-reminder>",
      }),
    );
    insertPart.run(
      "part_zcode_assistant_after_reminder",
      "msg_zcode_assistant_after_reminder",
      "sess_zcode_reminder",
      1780000104000,
      1780000104000,
      JSON.stringify({ type: "text", text: "Continuing after the injected reminder." }),
    );
  } finally {
    db.close();
  }
}

function createEmptyZcodeFixtureDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session (
        id text primary key,
        parent_id text,
        directory text,
        path text,
        title text,
        task_type text,
        time_created integer,
        time_updated integer,
        time_archived integer,
        trace_id text
      );
      CREATE TABLE message (
        id text primary key,
        session_id text,
        time_created integer,
        time_updated integer,
        data text
      );
      CREATE TABLE part (
        id text primary key,
        message_id text,
        session_id text,
        time_created integer,
        time_updated integer,
        data text
      );
    `);
  } finally {
    db.close();
  }
}

test("[zcode] fork copies and modern model IDs retain independent native costs and cache splits", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-zcode-cost-"));
  try {
    const dir = path.join(root, ".zcode", "cli", "db");
    await mkdir(dir, { recursive: true });
    const dbPath = path.join(dir, "db.sqlite");
    createZcodeFixtureDb(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      const insert = db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)");
      const reply = { role: "assistant", modelId: "mock-modern", cost: 0.28, tokens: { input: 5000, output: 10, reasoning: 3, cache: { read: 3000, write: 1500 } } };
      insert.run("original", "sess_zcode_main", 1780000007000, 1780000007000, JSON.stringify(reply));
      insert.run("copied", "sess_zcode_child", 1780000017000, 1780000017000, JSON.stringify({ ...reply, metadata: { forkOrigin: { messageId: "original" } } }));
      insert.run("own", "sess_zcode_child", 1780000018000, 1780000018000, JSON.stringify({ ...reply, modelId: undefined, model: { id: "mock-modern" } }));
    } finally {
      db.close();
    }
    const source = getDefaultSourcesForHost({ homeDir: root }).find(source => source.platform === "zcode")!;
    const [payload] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
    assert.ok(payload);
    const events = payload.sessions.flatMap(session => session.usage_events ?? []).filter(event => event.model === "mock-modern");
    assert.equal(events.length, 2);
    for (const { token_usage: usage } of events) {
      assert.equal(usage.total_tokens, 5010);
      assert.equal(usage.input_tokens, 500);
      assert.equal(usage.cache_read_input_tokens, 3000);
      assert.equal(usage.cache_creation_input_tokens, 1500);
      assert.equal(usage.reported_cost_usd, 0.28);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("[zcode] a partially migrated message or session preserves each recorded response and its content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-zcode-migration-"));
  try {
    const dir = path.join(root, ".zcode", "cli", "db");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "db.sqlite");
    createZcodeFixtureDb(file);
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE session_message (id TEXT, session_id TEXT, time_created INTEGER, type TEXT, data TEXT);
        CREATE TABLE session_part (id TEXT, session_id TEXT, message_id TEXT, data TEXT);`);
      const insert = db.prepare("INSERT INTO session_message VALUES (?, 'sess_zcode_main', ?, 'assistant', ?)");
      insert.run("msg_zcode_assistant", 1780000003000, JSON.stringify({ model: { id: "fresh-model" }, tokens: { input: 5, output: 3, cache: { read: 2 } } }));
      insert.run("current-only", 1780000007000, JSON.stringify({ model: { id: "fresh-model" }, tokens: { input: 4, output: 1 } }));
    } finally {
      db.close();
    }
    const source = getDefaultSourcesForHost({ homeDir: root }).find(source => source.platform === "zcode")!;
    const [payload] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
    assert.ok(payload);
    const main = payload.sessions.find(session => session.source_session_id === "sess_zcode_main");
    assert.deepEqual(main?.usage_events?.map(event => event.token_usage.total_tokens).sort((a, b) => a! - b!), [5, 8]);
    assert.ok(payload.contexts.some(context => context.assistant_replies.some(reply => reply.content === "The ZCode adapter can use SQLite rows.")));
    assert.ok(payload.turns.some(turn => turn.canonical_text === "Review the ZCode adapter shape."));
    assert.ok(payload.sessions.some(session => session.source_session_id === "sess_zcode_child"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("[zcode] v2 session_message deduplicates forkOrigin and supports modelId, and legacy parts sum multiple step-finish entries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-zcode-v2-"));
  try {
    // 1. Pure v2 session_message forkOrigin deduplication + lowercase modelId
    const v2Dir = path.join(root, "v2", ".zcode", "cli", "db");
    await mkdir(v2Dir, { recursive: true });
    const v2File = path.join(v2Dir, "db.sqlite");
    const v2Db = new DatabaseSync(v2File);
    try {
      v2Db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, type TEXT, data TEXT);
        CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT);
        INSERT INTO session VALUES ('s_parent', NULL, 'Parent', '/w', 1780000000000, 1780000005000);
        INSERT INTO session VALUES ('s_fork', 's_parent', 'Fork', '/w', 1780000010000, 1780000015000);
      `);
      const insertMsg = v2Db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)");
      const insertPart = v2Db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?)");
      insertMsg.run("u1", "s_parent", 1780000001000, "user", JSON.stringify({ role: "user" }));
      insertPart.run("p_u1", "s_parent", "u1", JSON.stringify({ type: "text", text: "V2 prompt." }));
      insertMsg.run("a1", "s_parent", 1780000002000, "assistant", JSON.stringify({
        role: "assistant",
        modelId: "z-v2-model",
        tokens: { input: 300, output: 50, cache: { read: 140 } },
        cost: 0.03,
      }));
      // Forked copy in s_fork referencing v2 message a1 must be deduplicated instead of double-counted.
      insertMsg.run("a1_copy", "s_fork", 1780000012000, "assistant", JSON.stringify({
        role: "assistant",
        modelId: "z-v2-model",
        tokens: { input: 300, output: 50, cache: { read: 140 } },
        cost: 0.03,
        metadata: { forkOrigin: { messageId: "a1" } },
      }));
    } finally {
      v2Db.close();
    }
    const v2Source = getDefaultSourcesForHost({ homeDir: path.join(root, "v2") }).find(source => source.platform === "zcode")!;
    const [v2Payload] = (await runSourceProbe({ source_ids: [v2Source.id] }, [v2Source])).sources;
    assert.ok(v2Payload);
    const v2Parent = v2Payload.sessions.find(s => s.source_session_id === "s_parent");
    const v2Fork = v2Payload.sessions.find(s => s.source_session_id === "s_fork");
    assert.equal(v2Parent?.usage_events?.length, 1);
    assert.equal(v2Parent?.usage_events?.[0]?.model, "z-v2-model");
    assert.equal(v2Parent?.usage_events?.[0]?.token_usage.input_tokens, 160);
    assert.equal(v2Parent?.usage_events?.[0]?.token_usage.total_tokens, 350);
    assert.equal(v2Fork?.usage_events?.length ?? 0, 0);

    // 2. Legacy message + part tables accumulate multiple step-finish parts when message-level tokens are absent.
    const legacyDir = path.join(root, "legacy", ".zcode", "cli", "db");
    await mkdir(legacyDir, { recursive: true });
    const legacyFile = path.join(legacyDir, "db.sqlite");
    createZcodeFixtureDb(legacyFile);
    const legacyDb = new DatabaseSync(legacyFile);
    try {
      legacyDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
        "a_multistep",
        "sess_zcode_main",
        1780000008000,
        1780000009000,
        JSON.stringify({ role: "assistant", modelId: "z-legacy-step" }),
      );
      const insertPart = legacyDb.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)");
      insertPart.run("p_sf1", "a_multistep", "sess_zcode_main", 1780000008100, 1780000008100,
        JSON.stringify({ type: "step-finish", tokens: { input: 100, output: 20, cache: { read: 40 } }, cost: 0 }));
      insertPart.run("p_sf2", "a_multistep", "sess_zcode_main", 1780000008200, 1780000008200,
        JSON.stringify({ type: "step-finish", tokens: { input: 200, output: 30, cache: { read: 100 } }, cost: 0.02 }));
      // Empty tokens: {} with message-level cost must still accumulate step-finish tokens and retain message cost.
      legacyDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
        "a_empty_tokens",
        "sess_zcode_main",
        1780000009000,
        1780000009500,
        JSON.stringify({ role: "assistant", modelId: "z-legacy-empty-tok", tokens: {}, cost: 0.05 }),
      );
      insertPart.run("p_sf3", "a_empty_tokens", "sess_zcode_main", 1780000009100, 1780000009100,
        JSON.stringify({ type: "step-finish", tokens: { input: 50, output: 10 } }));
    } finally {
      legacyDb.close();
    }
    const legacySource = getDefaultSourcesForHost({ homeDir: path.join(root, "legacy") }).find(source => source.platform === "zcode")!;
    const [legacyPayload] = (await runSourceProbe({ source_ids: [legacySource.id] }, [legacySource])).sources;
    const stepEvent = legacyPayload?.sessions
      .find(s => s.source_session_id === "sess_zcode_main")
      ?.usage_events?.find(e => e.model === "z-legacy-step");
    assert.ok(stepEvent);
    assert.equal(stepEvent.token_usage.input_tokens, 160);
    assert.equal(stepEvent.token_usage.cache_read_input_tokens, 140);
    assert.equal(stepEvent.token_usage.output_tokens, 50);
    assert.equal(stepEvent.token_usage.total_tokens, 350);
    assert.ok(Math.abs((stepEvent.token_usage.reported_cost_usd ?? 0) - 0.02) < 1e-10);
    const emptyTokEvent = legacyPayload?.sessions
      .find(s => s.source_session_id === "sess_zcode_main")
      ?.usage_events?.find(e => e.model === "z-legacy-empty-tok");
    assert.ok(emptyTokEvent);
    assert.equal(emptyTokEvent.token_usage.total_tokens, 60);
    assert.ok(Math.abs((emptyTokEvent.token_usage.reported_cost_usd ?? 0) - 0.05) < 1e-10);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
