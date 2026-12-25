import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  getDefaultSourcesForHost,
  inspectAntigravitySummaryIndex,
  inspectSourceFileInventory,
  listSourceFiles,
  selectAntigravityPlanFiles,
} from "../index.js";
import { runSourceProbe } from "../probe-reference.test.js";
import { createSourceDefinition, getRepoMockDataRoot } from "../test-helpers.js";
import { extractAntigravitySqliteSeeds } from "./antigravity/sqlite.js";

const fixtureRoot = path.join(getRepoMockDataRoot(), "fixtures/antigravity-sqlite");
const cases = JSON.parse(await readFile(path.join(fixtureRoot, "cases.json"), "utf8")) as {
  parent_id: string; child_id: string; assistant_only_id: string; parent_tokens: number; child_tokens: number;
  first_usage: Record<string, number>;
  unanchored_generation_hex: string;
};
const source = (root: string) => createSourceDefinition("src-antigravity-sqlite", "antigravity", root);
const database = (root: string) => path.join(root, "conversations", `${cases.parent_id}.db`);

async function scratch(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "antigravity-sqlite-"));
  try { await cp(fixtureRoot, root, { recursive: true }); await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("Antigravity SQLite retains literal repeated prompts and counts each generation once", async () => {
  const [payload] = (await runSourceProbe({ safe_mode: true }, [source(fixtureRoot)])).sources;
  assert.ok(payload);
  assert.deepEqual(payload.loss_audits, []);
  assert.equal(payload.sessions.length, 3);
  const turns = payload.turns.filter(turn => turn.session_id === `sess:antigravity:${cases.parent_id}`);
  assert.deepEqual(turns.map(turn => turn.canonical_text), ["Plan the fixture deployment.", "Continue the rollout.", "Continue the rollout.", "Inspect tool-only deployment."]);
  assert.equal(turns.reduce((total, turn) => total + (turn.context_summary.total_tokens ?? 0), 0), cases.parent_tokens);
  const usage = turns[0]!.context_summary.token_usage;
  for (const [key, expected] of Object.entries(cases.first_usage)) assert.equal((usage as unknown as Record<string, number>)[key], expected, key);
  assert.ok(payload.atoms.some(atom => atom.actor_kind === "assistant" && atom.payload.text === "Rollout finished."));
  assert.equal(payload.contexts.flatMap(context => context.tool_calls).length, 2);
  assert.equal(turns[3]?.context_summary.assistant_reply_count, 0);
  assert.equal(turns[3]?.context_summary.total_tokens, 15);
  const orphan = payload.sessions.find(session => session.id.endsWith(cases.assistant_only_id));
  assert.equal(orphan?.turn_count, 0);
});

test("Antigravity SQLite probing leaves source bytes and directory entries unchanged", async () => {
  await scratch(async root => {
    const files = (await readdir(path.join(root, "conversations"))).map(name => path.join(root, "conversations", name));
    files.push(path.join(root, "conversation_summaries.db"));
    const before = await Promise.all(files.map(file => readFile(file)));
    await runSourceProbe({ safe_mode: true }, [source(root)]);
    for (const [index, file] of files.entries()) assert.deepEqual(await readFile(file), before[index]);
    assert.equal((await readdir(path.join(root, "conversations"))).length, 3);
  });
});

test("Antigravity malformed generation evidence remains visible while step usage recovers", async () => {
  await scratch(async root => {
    const db = new DatabaseSync(database(root));
    try { db.exec("UPDATE gen_metadata SET data = x'ff' WHERE idx = 40"); } finally { db.close(); }
    const [payload] = (await runSourceProbe({ safe_mode: true }, [source(root)])).sources;
    assert.ok(payload);
    assert.ok(payload.loss_audits.some(audit => audit.diagnostic_code === "antigravity_invalid_generation"));
    assert.ok(payload.records.some(record => record.raw_json.includes('"data":"/w=="')));
    assert.equal(payload.turns.filter(turn => turn.session_id.endsWith(cases.parent_id))
      .reduce((total, turn) => total + (turn.context_summary.total_tokens ?? 0), 0), cases.parent_tokens);
  });
});

test("Antigravity malformed steps and future step formats retain opaque source evidence", async () => {
  await scratch(async root => {
    const db = new DatabaseSync(database(root));
    try { db.exec("UPDATE steps SET metadata = x'ff' WHERE idx = 1; UPDATE steps SET step_format = 99 WHERE idx = 5"); }
    finally { db.close(); }
    const [payload] = (await runSourceProbe({ safe_mode: true }, [source(root)])).sources;
    assert.ok(payload);
    assert.equal(payload.turns.filter(turn => turn.session_id.endsWith(cases.parent_id)).length, 4);
    assert.ok(payload.loss_audits.some(audit => audit.diagnostic_code === "antigravity_invalid_step"));
    assert.ok(payload.records.some(record => record.record_path_or_offset === "sqlite:steps[1]:opaque"));
  });
});

test("Antigravity missing, empty and corrupt SQLite inputs degrade with explicit diagnostics", async () => {
  await scratch(async root => {
    const db = new DatabaseSync(database(root));
    try { db.exec("DELETE FROM steps; DELETE FROM gen_metadata"); } finally { db.close(); }
    assert.deepEqual(extractAntigravitySqliteSeeds(database(root)), []);
    await writeFile(database(root), "corrupt fixture database");
    const [payload] = (await runSourceProbe({ safe_mode: true }, [source(root)])).sources;
    assert.ok(payload?.loss_audits.length);
    assert.ok(payload.sessions.some(session => session.id.endsWith(cases.child_id)));
    const [missing] = (await runSourceProbe({ safe_mode: true }, [source(path.join(root, "missing"))])).sources;
    assert.equal(missing?.source.sync_status, "error");
  });
});

test("Antigravity admits native SQLite values before reading payloads", () => {
  let admitted = 0;
  assert.throws(() => extractAntigravitySqliteSeeds(database(fixtureRoot), { admit(bytes) {
    admitted += bytes; throw new Error("fixture admission refused");
  } }), /fixture admission refused/u);
  assert.ok(admitted > 0);
});

test("Antigravity unanchored usage and future step kinds remain inspectable", async () => {
  await scratch(async root => {
    const db = new DatabaseSync(database(root));
    try {
      db.prepare("UPDATE gen_metadata SET data = ? WHERE idx = 40").run(Buffer.from(cases.unanchored_generation_hex, "hex"));
      db.exec("UPDATE steps SET step_type = 999 WHERE idx = 2");
    } finally { db.close(); }
    const [payload] = (await runSourceProbe({ safe_mode: true }, [source(root)])).sources;
    assert.ok(payload?.loss_audits.some(audit => audit.diagnostic_code === "antigravity_unanchored_generation"));
    // The explicit tool call remains interpretable even with a future step enum.
    assert.equal(payload?.contexts.flatMap(context => context.tool_calls).length, 2);
    assert.equal(payload?.turns.filter(turn => turn.session_id.endsWith(cases.parent_id))
      .reduce((total, turn) => total + (turn.context_summary.total_tokens ?? 0), 0), cases.parent_tokens);
  });
});

test("Antigravity malformed workspace metadata retains the remaining history", async () => {
  await scratch(async root => {
    const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
    try { db.exec("ALTER TABLE conversation_summaries ADD COLUMN workspace_uris TEXT; UPDATE conversation_summaries SET workspace_uris = '{bad'"); }
    finally { db.close(); }
    const [payload] = (await runSourceProbe({ safe_mode: true }, [source(root)])).sources;
    assert.equal(payload?.sessions.length, 3);
    assert.equal(payload?.turns.length, 5);
    assert.ok(payload?.loss_audits.some(audit => audit.diagnostic_code === "antigravity_invalid_summary_workspace"));
  });
});

test("Antigravity SQLite extracts subagent and top-level custom_agent execution_role and agent_name", async () => {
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
  const varintField = (num: number, val: number): Buffer =>
    Buffer.concat([encodeVarint((num << 3) | 0), encodeVarint(val)]);

  await scratch(async root => {
    // 1. Add subagent_spec (field 8.1 = "research") and nesting_depth (field 17 = 1) to child DB
    const childDbPath = path.join(root, "conversations", `${cases.child_id}.db`);
    const childDb = new DatabaseSync(childDbPath);
    try {
      const subMeta = Buffer.concat([
        lenField(5, cases.parent_id),
        lenField(8, lenField(1, "research")),
        varintField(17, 1),
      ]);
      childDb.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(subMeta);
    } finally {
      childDb.close();
    }

    // 2. Mark assistant_only DB as a top-level custom agent (no parent, static_config.agent_config field 10.18 + agent_script.name field 4.1)
    const customDbPath = path.join(root, "conversations", `${cases.assistant_only_id}.db`);
    const customDb = new DatabaseSync(customDbPath);
    try {
      const customMeta = Buffer.concat([
        lenField(4, lenField(1, "custom-reviewer")),
        lenField(10, lenField(18, Buffer.alloc(0))),
      ]);
      customDb.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(customMeta);
    } finally {
      customDb.close();
    }

    const [payload] = (await runSourceProbe({ safe_mode: true }, [source(root)])).sources;
    assert.ok(payload);
    const parentSess = payload.sessions.find(s => s.id.endsWith(cases.parent_id));
    const childSess = payload.sessions.find(s => s.id.endsWith(cases.child_id));
    const customSess = payload.sessions.find(s => s.id.endsWith(cases.assistant_only_id));
    assert.equal(parentSess?.execution_role, undefined);
    assert.equal(childSess?.execution_role, "subagent");
    assert.equal(childSess?.agent_name, "research");
    assert.equal(customSess?.execution_role, "custom_agent");
    assert.equal(customSess?.agent_name, "custom-reviewer");
  });
});

test("Antigravity transcript revisions fill missing database steps exactly once", async () => {
  await scratch(async root => {
    const logs = path.join(root, "brain", cases.parent_id, ".system_generated", "logs");
    await mkdir(logs, { recursive: true });
    const step = (index: number, output: number) => ({ step_index: index, source: "MODEL",
      created_at: "2026-01-02T00:00:00Z", input_tokens: 10, cache_read_tokens: 5, output_tokens: output });
    await writeFile(path.join(logs, "transcript_full.jsonl"), [
      step(1, 5), step(20, 1), step(20, 4), { ...step(20, 0), output_tokens: undefined },
    ].map(row => JSON.stringify(row)).join("\n"));
    const [payload] = (await runSourceProbe({ safe_mode: true }, [source(root)])).sources;
    const events = payload?.sessions.find(row => row.id.endsWith(cases.parent_id))?.usage_events ?? [];
    assert.equal(events.reduce((sum, event) => sum + (event.token_usage.total_tokens ?? 0), 0), cases.parent_tokens + 19);
    assert.ok(payload?.loss_audits.some(audit => audit.diagnostic_code === "antigravity_invalid_transcript_usage"));
  });
});

test("Antigravity responses sharing an execution remain independent and delegated copies count once", async () => {
  await scratch(async root => {
    // Two-byte execution id, a generator reference, and a one-byte vendor response id.
    function metadata(response: string, input: number) {
      return Buffer.from([0x0a, 2, 8, 15, 0x62, 2, 65, 65, 0xa2, 1, 2, 24, 1,
        0x4a, 7, 16, input, 24, 2, 90, 1, response.charCodeAt(0)]);
    }
    for (const [id, rows] of [
      [cases.parent_id, [["a", 10], ["a", 12], ["b", 20], ["c", 3]]],
      [cases.child_id, [["c", 3]]],
    ] as const) {
      const db = new DatabaseSync(path.join(root, "conversations", `${id}.db`));
      try {
        db.exec("DELETE FROM steps; DELETE FROM gen_metadata");
        db.prepare("INSERT INTO gen_metadata(idx, data) VALUES (1, ?)").run(Buffer.from([10, 4, 0x9a, 1, 1, 77]));
        const insert = db.prepare("INSERT INTO steps(idx, step_type, step_format, metadata, step_payload) VALUES (?,15,0,?,x'')");
        for (const [idx, [response, input]] of rows.entries()) insert.run(idx, metadata(response, input));
      } finally { db.close(); }
    }
    const [payload] = (await runSourceProbe({ safe_mode: true }, [source(root)])).sources;
    const events = (id: string) => payload?.sessions.find(s => s.id.endsWith(id))?.usage_events ?? [];
    assert.deepEqual(events(cases.parent_id).map(e => [e.model, e.token_usage.total_tokens]), [["M", 14], ["M", 22]]);
    assert.deepEqual(events(cases.child_id).map(e => [e.model, e.token_usage.total_tokens]), [["M", 5]]);
  });
});

test("Antigravity discovers standard, T3 and Cindy profiles with independent cascade identities", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "antigravity-profiles-"));
  const standard = path.join(home, ".gemini", "antigravity-cli");
  const t3 = path.join(home, ".t3", "userdata", "providers", "antigravity", "instance", "antigravity-acp");
  const cindy = path.join(home, ".config", "CindyGlobal", "owners", "owner", "plugin-engine-accounts",
    "_root__cindy-antigravity-acp", "agy", "account", ".gemini", "antigravity-cli");
  const logs = (store: string) => path.join(store, "brain", cases.parent_id, ".system_generated", "logs");
  try {
    for (const [store, input] of [[t3, 11], [cindy, 22], [standard, 33]] as const) {
      await mkdir(logs(store), { recursive: true });
      await writeFile(path.join(logs(store), "transcript_full.jsonl"), JSON.stringify({
        source: "MODEL", step_index: 42, input_tokens: input, output_tokens: 3, created_at: "2026-10-01T00:00:00Z",
      }));
    }
    const host = getDefaultSourcesForHost({ homeDir: home, platform: "linux" }).find(x => x.platform === "antigravity")!;
    assert.equal(host.base_dir, standard);
    const [payload] = (await runSourceProbe({ safe_mode: true }, [host])).sources;
    assert.deepEqual(payload?.sessions.map(s => s.usage_events?.[0]?.token_usage.total_tokens).sort((a, b) => (a ?? 0) - (b ?? 0)), [14, 25, 36]);
    assert.equal(new Set(payload?.sessions.map(s => s.id)).size, 3);
    await rm(standard, { recursive: true });
    const isolated = getDefaultSourcesForHost({ homeDir: home, platform: "linux" }).find(x => x.platform === "antigravity")!;
    assert.ok([t3, cindy].includes(isolated.base_dir));
    const [profiles] = (await runSourceProbe({ safe_mode: true }, [isolated])).sources;
    assert.deepEqual(profiles?.sessions.map(s => s.usage_events?.[0]?.token_usage.total_tokens).sort((a, b) => (a ?? 0) - (b ?? 0)), [14, 25]);
    assert.deepEqual(await listSourceFiles("antigravity", cindy, undefined, { explicitBaseDir: true }), [path.join(logs(cindy), "transcript_full.jsonl")]);
    // Explicit arbitrary fixture root must never pull in host ~/.gemini or hosted stores via homeDir fallback.
    const arbitrary = path.join(home, "custom-fixture");
    await mkdir(logs(arbitrary), { recursive: true });
    await writeFile(path.join(logs(arbitrary), "transcript_full.jsonl"), JSON.stringify({
      source: "MODEL", step_index: 1, input_tokens: 7, output_tokens: 2, created_at: "2026-10-01T00:00:00Z",
    }));
    assert.deepEqual(
      await listSourceFiles("antigravity", arbitrary, undefined, { explicitBaseDir: true, homeDir: home, platform: "linux" }),
      [path.join(logs(arbitrary), "transcript_full.jsonl")],
    );
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("Antigravity SQLite decodes steps.status tool results, subagent delegated_instruction, checkpoint silence, and info severity", async () => {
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
  const varintField = (num: number, val: number): Buffer =>
    Buffer.concat([encodeVarint((num << 3) | 0), encodeVarint(val)]);
  const tsField = (seconds: number): Buffer => varintField(1, seconds);

  await scratch(async root => {
    const parentDbPath = database(root);
    const parentDb = new DatabaseSync(parentDbPath);
    try {
      parentDb.exec("ALTER TABLE steps ADD COLUMN status INTEGER; ALTER TABLE steps ADD COLUMN error_details BLOB");
      // Mark first tool call as DONE (3) and second tool call as ERROR (7) with protobuf error_details.
      const toolRows = parentDb.prepare("SELECT idx, metadata FROM steps ORDER BY idx").all() as Array<{ idx: number; metadata: Uint8Array }>;
      const toolIndices = toolRows.filter(row => Buffer.from(row.metadata).includes(Buffer.from("call-"))).map(r => r.idx);
      assert.ok(toolIndices.length >= 2, "fixture should contain at least 2 tool calls");
      parentDb.prepare("UPDATE steps SET status = 3 WHERE idx = ?").run(toolIndices[0]!);
      const errBlob = lenField(2, "Permission denied in fixture tool");
      parentDb.prepare("UPDATE steps SET status = 7, error_details = ? WHERE idx = ?").run(errBlob, toolIndices[1]!);
      // Insert a step_type = 17 (CHECKPOINT) step with no cwd and no timestamp.
      const maxIdx = Math.max(...toolRows.map(r => r.idx));
      parentDb.prepare("INSERT INTO steps(idx, step_type, step_format, metadata, step_payload, status) VALUES (?, 17, 0, x'', x'', 3)").run(maxIdx + 1);
      // Clear trajectory metadata workspace on assistant_only so its trajectory_meta is empty metadata.
      parentDb.prepare("UPDATE gen_metadata SET data = ? WHERE idx = 40").run(Buffer.from(cases.unanchored_generation_hex, "hex"));
    } finally {
      parentDb.close();
    }

    // Configure child DB as a turn-less subagent with a step_type=101 agent_message delegated instruction + CLEARED (5) tool.
    const childDbPath = path.join(root, "conversations", `${cases.child_id}.db`);
    const childDb = new DatabaseSync(childDbPath);
    try {
      childDb.exec("ALTER TABLE steps ADD COLUMN status INTEGER; ALTER TABLE steps ADD COLUMN error_details BLOB");
      childDb.exec("DELETE FROM steps; DELETE FROM gen_metadata");
      const subMeta = Buffer.concat([lenField(5, cases.parent_id), lenField(8, lenField(1, "research")), varintField(17, 1)]);
      childDb.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(subMeta);
      const delegatedPayload = lenField(
        114,
        Buffer.concat([lenField(3, "agent_message"), lenField(4, lenField(4, "Audit the subagent fixture carefully."))]),
      );
      const toolMeta = Buffer.concat([
        lenField(1, tsField(1_770_000_000)),
        lenField(4, Buffer.concat([lenField(1, "sub-call-1"), lenField(2, "read_file"), lenField(3, '{"path":"a.ts"}')])),
        lenField(8, tsField(1_770_000_002)),
      ]);
      const replyPayload = lenField(20, lenField(8, "Subagent audit complete."));
      const insert = childDb.prepare("INSERT INTO steps(idx, step_type, step_format, metadata, step_payload, status) VALUES (?, ?, 0, ?, ?, ?)");
      insert.run(0, 101, lenField(1, tsField(1_769_999_995)), delegatedPayload, 3);
      insert.run(1, 50, toolMeta, Buffer.alloc(0), 5);
      insert.run(2, 15, lenField(1, tsField(1_770_000_005)), replyPayload, 3);
      insert.run(3, 17, lenField(1, tsField(1_770_000_006)), Buffer.alloc(0), 3);
    } finally {
      childDb.close();
    }

    // Strip workspace and title from assistant_only summary row to confirm empty summary metadata causes zero unhandled warnings.
    const sumDb = new DatabaseSync(path.join(root, "conversation_summaries.db"));
    try {
      sumDb.prepare("UPDATE conversation_summaries SET title = '' WHERE conversation_id = ?").run(cases.assistant_only_id);
    } finally {
      sumDb.close();
    }

    const [payload] = (await runSourceProbe({ safe_mode: true }, [source(root)])).sources;
    assert.ok(payload);
    // Parent tool calls should reflect real success & error statuses instead of pending.
    const parentTools = payload.contexts
      .filter(ctx => payload.turns.some(t => t.id === ctx.turn_id && t.session_id.endsWith(cases.parent_id)))
      .flatMap(ctx => ctx.tool_calls);
    assert.ok(parentTools.some(tool => tool.status === "success"));
    assert.ok(parentTools.some(tool => tool.status === "error" && (tool.output_preview ?? "").includes("Permission denied in fixture tool")));
    // Non-loss diagnostics stay info; no unhandled record warnings from step_type=17 or empty summaries.
    assert.equal(payload.loss_audits.some(audit => audit.diagnostic_code === "antigravity_unhandled_record"), false);
    const unanchored = payload.loss_audits.find(audit => audit.diagnostic_code === "antigravity_unanchored_generation");
    assert.equal(unanchored?.severity, "info");
    const missingTs = payload.loss_audits.find(audit => audit.diagnostic_code === "antigravity_missing_step_timestamp");
    assert.equal(missingTs?.severity, "info");

    // Child subagent has 0 UserTurns, preserves delegated_instruction + assistant reply, and pairs status=5 tool_result.
    const childSession = payload.sessions.find(s => s.id.endsWith(cases.child_id));
    assert.equal(childSession?.turn_count, 0);
    assert.ok(
      payload.atoms.some(
        atom => atom.session_ref === childSession?.id && atom.origin_kind === "delegated_instruction" && String(atom.payload.text ?? "").includes("Audit the subagent fixture carefully."),
      ),
    );
    assert.ok(
      payload.atoms.some(
        atom => atom.session_ref === childSession?.id && atom.actor_kind === "assistant" && String(atom.payload.text ?? "").includes("Subagent audit complete."),
      ),
    );
    assert.ok(
      payload.atoms.some(
        atom => atom.session_ref === childSession?.id && atom.content_kind === "tool_result" && atom.payload.is_error === false,
      ),
    );
  });
});

test("Antigravity summary pre-index prunes by dir/since/sessionRef with family closure and --limit-files prefers newest non-summary", async () => {
  await scratch(async root => {
    const sumDb = new DatabaseSync(path.join(root, "conversation_summaries.db"));
    try {
      sumDb.exec(`
        ALTER TABLE conversation_summaries ADD COLUMN workspace_uris TEXT;
        ALTER TABLE conversation_summaries ADD COLUMN last_modified_time TEXT;
        ALTER TABLE conversation_summaries ADD COLUMN parent_conversation_id TEXT;
      `);
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = ?, last_modified_time = ? WHERE conversation_id = ?")
        .run(JSON.stringify(["file:///workspace/alpha"]), "2026-12-24 10:00:00+00:00", cases.parent_id);
      // Child has no workspace_uris of its own; it must inherit alpha via parent_conversation_id closure.
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = '[]', last_modified_time = ?, parent_conversation_id = ? WHERE conversation_id = ?")
        .run("2026-12-24 10:05:00+00:00", cases.parent_id, cases.child_id);
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = ?, last_modified_time = ? WHERE conversation_id = ?")
        .run(JSON.stringify(["file:///workspace/beta"]), "2026-10-01 00:00:00+00:00", cases.assistant_only_id);
    } finally {
      sumDb.close();
    }

    const allFiles = await listSourceFiles("antigravity", root, undefined, { explicitBaseDir: true });
    const index = inspectAntigravitySummaryIndex(allFiles);
    assert.ok(index);

    // 1. --dir /workspace/alpha keeps parent + child family and excludes beta.
    const dirPlan = await selectAntigravityPlanFiles({ files: allFiles, index, directoryScope: "/workspace/alpha" });
    assert.ok(dirPlan);
    assert.ok(dirPlan.selectedFiles.some(file => file.endsWith(`${cases.parent_id}.db`)));
    assert.ok(dirPlan.selectedFiles.some(file => file.endsWith(`${cases.child_id}.db`)));
    assert.equal(dirPlan.selectedFiles.some(file => file.endsWith(`${cases.assistant_only_id}.db`)), false);

    // 2. Targeted child sessionRef pulls parent + child family and excludes beta.
    const targetPlan = await selectAntigravityPlanFiles({
      files: allFiles,
      index,
      sessionRefs: [`sess:antigravity:${cases.child_id}`],
    });
    assert.ok(targetPlan);
    assert.ok(targetPlan.selectedFiles.some(file => file.endsWith(`${cases.parent_id}.db`)));
    assert.ok(targetPlan.selectedFiles.some(file => file.endsWith(`${cases.child_id}.db`)));
    assert.equal(targetPlan.selectedFiles.some(file => file.endsWith(`${cases.assistant_only_id}.db`)), false);

    // 3. --limit-files 1 picks newest conversation .db by mtime, never conversation_summaries.db.
    const oldTime = new Date("2026-01-01T00:00:00Z");
    const newTime = new Date("2026-12-24T12:00:00Z");
    const newestTime = new Date("2026-12-25T12:00:00Z");
    await utimes(path.join(root, "conversations", `${cases.parent_id}.db`), oldTime, oldTime);
    await utimes(path.join(root, "conversations", `${cases.child_id}.db`), newTime, newTime);
    await utimes(path.join(root, "conversations", `${cases.assistant_only_id}.db`), oldTime, oldTime);
    await utimes(path.join(root, "conversation_summaries.db"), newestTime, newestTime);
    const limited = await listSourceFiles("antigravity", root, 1, { explicitBaseDir: true });
    assert.equal(limited.length, 1);
    assert.ok(limited[0]!.endsWith(`${cases.child_id}.db`), `expected newest conversation db, got ${limited[0]}`);
  });
});

test("Antigravity summary pre-index R1 regressions: legacy/mismatched-cascade retention, old-schema fallback, Mode 2 matching, broken symlink, nested error_details, and output omission", async () => {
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

  // P0-3: unmodified fixture summary DB lacks parent_conversation_id -> must fall back (return undefined).
  const rawFixtureFiles = await listSourceFiles("antigravity", fixtureRoot, undefined, { explicitBaseDir: true });
  assert.equal(inspectAntigravitySummaryIndex(rawFixtureFiles), undefined);

  // P1-1: broken symlink & regular file source roots map to missing_roots instead of throwing ENOENT/ENOTDIR.
  const linkDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-broken-root-"));
  try {
    const brokenLink = path.join(linkDir, "broken-root");
    await symlink(path.join(linkDir, "nonexistent-target"), brokenLink);
    const brokenInv = await inspectSourceFileInventory("antigravity", brokenLink, undefined, { explicitBaseDir: true });
    assert.deepEqual(brokenInv.files, []);
    assert.ok(brokenInv.missing_roots.includes(brokenLink));

    const regularFile = path.join(linkDir, "plain-file");
    await writeFile(regularFile, "not a directory", "utf8");
    const fileInv = await inspectSourceFileInventory("antigravity", regularFile, undefined, { explicitBaseDir: true });
    assert.deepEqual(fileInv.files, []);
    assert.ok(fileInv.missing_roots.includes(regularFile));
  } finally {
    await rm(linkDir, { recursive: true, force: true });
  }

  await scratch(async root => {
    // Upgrade summary DB to full schema.
    const sumDb = new DatabaseSync(path.join(root, "conversation_summaries.db"));
    try {
      sumDb.exec(`
        ALTER TABLE conversation_summaries ADD COLUMN workspace_uris TEXT;
        ALTER TABLE conversation_summaries ADD COLUMN last_modified_time TEXT;
        ALTER TABLE conversation_summaries ADD COLUMN parent_conversation_id TEXT;
      `);
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = ?, last_modified_time = ?, title = '' WHERE conversation_id = ?")
        .run(JSON.stringify(["file:///workspace/alpha"]), "2026-12-24 10:00:00+00:00", cases.parent_id);
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = '[]', last_modified_time = ?, parent_conversation_id = ? WHERE conversation_id = ?")
        .run("2026-12-24 10:05:00+00:00", cases.parent_id, cases.child_id);
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = ?, last_modified_time = ? WHERE conversation_id = ?")
        .run(JSON.stringify(["file:///workspace/beta"]), "2026-10-01 00:00:00+00:00", cases.assistant_only_id);
    } finally {
      sumDb.close();
    }

    // P0-1a: Add legacy brain history markdown file.
    const legacyId = "1bcefd41-029b-4a29-ba79-9a429a88e8f9";
    const legacyDir = path.join(root, "brain", legacyId);
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      path.join(legacyDir, "Conversation_1bcefd41_History.md"),
      [
        "# Conversation History: Legacy Fixture",
        `**Conversation ID**: ${legacyId}`,
        "",
        "## Objective",
        "Recover legacy history file.",
      ].join("\n"),
      "utf8",
    );

    // P0-1b: Add unindexed .db whose internal cascade_id differs from its filename.
    const diffDbPath = path.join(root, "conversations", "file-named-diff.db");
    await cp(path.join(root, "conversations", `${cases.parent_id}.db`), diffDbPath);
    const diffDb = new DatabaseSync(diffDbPath);
    try {
      diffDb.prepare("UPDATE trajectory_meta SET cascade_id = ?").run("internal-cascade-7777");
    } finally {
      diffDb.close();
    }

    // P1-5 & P2-3 #6: Nested protobuf error_details + status=3 output omission.
    const parentDb = new DatabaseSync(database(root));
    try {
      parentDb.exec("ALTER TABLE steps ADD COLUMN status INTEGER; ALTER TABLE steps ADD COLUMN error_details BLOB");
      const toolRows = parentDb.prepare("SELECT idx, metadata FROM steps ORDER BY idx").all() as Array<{ idx: number; metadata: Uint8Array }>;
      const toolIndices = toolRows.filter(row => Buffer.from(row.metadata).includes(Buffer.from("call-"))).map(r => r.idx);
      parentDb.prepare("UPDATE steps SET status = 3 WHERE idx = ?").run(toolIndices[0]!);
      // Single nested field 1 with 35-byte string (tag 0x0a + printable ASCII length 0x23 '#') must unwrap cleanly without '#' prefix.
      const nestedErr = lenField(1, lenField(1, "Permission denied opening /etc/foo!"));
      parentDb.prepare("UPDATE steps SET status = 7, error_details = ? WHERE idx = ?").run(nestedErr, toolIndices[1]!);
    } finally {
      parentDb.close();
    }

    const allFiles = await listSourceFiles("antigravity", root, undefined, { explicitBaseDir: true });
    const index = inspectAntigravitySummaryIndex(allFiles);
    assert.ok(index);

    // P1-2: Mode 2 uppercase short prefix, trailing-slash path, empty-title fallback, and --dir narrowing.
    const upperPlan = await selectAntigravityPlanFiles({
      files: allFiles,
      index,
      contextTargetRef: cases.parent_id.slice(0, 8).toUpperCase(),
    });
    assert.ok(upperPlan?.selectedFiles.some(file => file.endsWith(`${cases.parent_id}.db`)));

    const slashPathPlan = await selectAntigravityPlanFiles({
      files: allFiles,
      index,
      contextTargetRef: "/workspace/alpha/",
    });
    assert.ok(slashPathPlan?.selectedFiles.some(file => file.endsWith(`${cases.parent_id}.db`)));

    // Empty-title entry causes Mode 2 to fall back (undefined) when no indexed summary matches a title query.
    const titleFallback = await selectAntigravityPlanFiles({
      files: allFiles,
      index,
      contextTargetRef: "Plan the fixture deployment.",
    });
    assert.equal(titleFallback, undefined);

    // P1-4 + R2-P2-1: Mode 2 with mismatched directoryScope narrows away /workspace/alpha when target dir has no untitled entries,
    // and falls back when another dir matched by title while the target dir has an untitled summary entry.
    const wrongDirPlan = await selectAntigravityPlanFiles({
      files: allFiles,
      index,
      contextTargetRef: cases.parent_id.slice(0, 8),
      directoryScope: "/workspace/unrelated",
    });
    assert.ok(wrongDirPlan);
    assert.equal(wrongDirPlan.selectedFiles.some(file => file.endsWith(`${cases.parent_id}.db`)), false);

    const betaTitle = index.entriesBySessionId.get(`sess:antigravity:${cases.assistant_only_id}`)?.title;
    if (betaTitle) {
      const crossDirTitleFallback = await selectAntigravityPlanFiles({
        files: allFiles,
        index,
        contextTargetRef: betaTitle,
        directoryScope: "/workspace/alpha",
      });
      assert.equal(crossDirTitleFallback, undefined);
    }

    // P0-1: Probing with allowed_summary_session_ids retains BOTH legacy history AND mismatched-cascade unindexed .db.
    const dirPlan = await selectAntigravityPlanFiles({
      files: allFiles,
      index,
      directoryScope: "/workspace/alpha",
    });
    assert.ok(dirPlan);
    const [scopedPayload] = (
      await runSourceProbe(
        {
          safe_mode: true,
          source_file_paths: { "src-antigravity-sqlite": dirPlan.selectedFiles },
          allowed_summary_session_ids: dirPlan.allowedSummarySessionIds,
          exclude_antigravity_cascade_ids: index.allDiskConversationIds,
        },
        [source(root)],
      )
    ).sources;
    assert.ok(scopedPayload);
    assert.ok(scopedPayload.sessions.some(s => s.id === `sess:antigravity:${legacyId}`), "legacy markdown history must not be dropped");
    assert.ok(scopedPayload.sessions.some(s => s.id === "sess:antigravity:internal-cascade-7777"), "unindexed db with cascade_id != filename must not be dropped");

    // P1-5 & P2-3 #6 assertions on parent tool calls.
    const parentTools = scopedPayload.contexts
      .filter(ctx => scopedPayload.turns.some(t => t.id === ctx.turn_id && t.session_id.endsWith(cases.parent_id)))
      .flatMap(ctx => ctx.tool_calls);
    const okTool = parentTools.find(tool => tool.status === "success");
    assert.ok(okTool);
    assert.equal(okTool.output, undefined, "synthetic status=3 tool_result should leave output undefined instead of empty string");
    const errTool = parentTools.find(tool => tool.status === "error");
    assert.ok(errTool);
    assert.equal(errTool.output, "Permission denied opening /etc/foo!");
    assert.equal(/[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(errTool.output ?? ""), false, "nested protobuf error_details must not leak ASCII control bytes");
  });
});

test("F4b: Antigravity SQLite skips unused step_payload blobs for tool (132) and non-subagent lifecycle steps while preserving lazy fallback, subagent 101, and unknown 999", async () => {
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
  const varintField = (num: number, val: number): Buffer =>
    Buffer.concat([encodeVarint((num << 3) | 0), encodeVarint(val)]);
  const tsField = (seconds: number): Buffer => varintField(1, seconds);

  await scratch(async root => {
    const parentDbPath = database(root);
    const giantPayload = lenField(1, "Z".repeat(512 * 1024));
    const smallOpaque132 = lenField(7, "non-tool-132-opaque");
    const smallOpaque999 = lenField(9, "future-step-999");

    const db = new DatabaseSync(parentDbPath);
    try {
      db.exec("DELETE FROM steps; DELETE FROM gen_metadata");
      const insert = db.prepare("INSERT INTO steps(idx, step_type, step_format, metadata, step_payload) VALUES (?, ?, 0, ?, ?)");
      // 0: user prompt (step_type=14)
      insert.run(0, 14, lenField(1, tsField(1_770_000_000)), lenField(19, lenField(2, "Check large payloads")));
      // 1: tool call (step_type=132) with metadata field 4 AND 512 KiB unused step_payload -> must NOT fetch payload!
      const toolMeta = Buffer.concat([
        lenField(1, tsField(1_770_000_001)),
        lenField(4, Buffer.concat([lenField(1, "call-big-1"), lenField(2, "read_file"), lenField(3, '{"path":"x.ts"}')])),
      ]);
      insert.run(1, 132, toolMeta, giantPayload);
      // 2: non-subagent lifecycle step (step_type=101) with 512 KiB unused step_payload -> must NOT fetch or base64-encode!
      insert.run(2, 101, lenField(1, tsField(1_770_000_002)), giantPayload);
      // 3: non-tool step_type=132 (no metadata field 4) -> must lazily load step_payload and preserve opaque evidence!
      insert.run(3, 132, lenField(1, tsField(1_770_000_003)), smallOpaque132);
      // 4: unknown future step_type=999 -> must fetch and preserve opaque payload!
      insert.run(4, 999, lenField(1, tsField(1_770_000_004)), smallOpaque999);
    } finally {
      db.close();
    }

    let totalAdmittedBytes = 0;
    const seeds = extractAntigravitySqliteSeeds(parentDbPath, {
      admit(bytes) {
        totalAdmittedBytes += bytes;
      },
    });
    assert.equal(seeds.length, 1);
    const seed = seeds[0]!;
    // Both 512 KiB unused blobs (1 MiB combined) must never be read or admitted from SQLite.
    assert.ok(totalAdmittedBytes < 100_000, `expected <100 KB admitted bytes when skipping giant unused blobs, got ${totalAdmittedBytes}`);

    const step1 = seed.records.find((r) => r.pointer === "sqlite:steps[1]");
    assert.ok(step1?.rawJson.includes('"read_file"'), "step 132 tool call must still decode from metadata");
    assert.equal(step1?.rawJson.includes("Wlpa"), false, "step 132 must not serialize skipped payload");

    const step2 = seed.records.find((r) => r.pointer === "sqlite:steps[2]");
    assert.ok(step2);
    const parsedStep2 = JSON.parse(step2.rawJson) as { message?: { role: string; content: string }; antigravitySqlite?: { stepType: number; payload?: unknown } };
    assert.equal(parsedStep2.message?.role, "system");
    assert.equal(parsedStep2.message?.content, "");
    assert.equal(parsedStep2.antigravitySqlite?.stepType, 101);
    assert.equal(parsedStep2.antigravitySqlite?.payload, undefined);

    const step3 = seed.records.find((r) => r.pointer === "sqlite:steps[3]");
    assert.ok(step3?.rawJson.includes(Buffer.from("non-tool-132-opaque").toString("base64")), "non-tool 132 must lazily preserve opaque payload");

    const step4 = seed.records.find((r) => r.pointer === "sqlite:steps[4]");
    assert.ok(step4?.rawJson.includes(Buffer.from("future-step-999").toString("base64")), "unknown step 999 must preserve opaque payload");

    // R3-P2-1: corrupt metadata field 4 on step_type=132 must lazily recover step_payload into the opaque record,
    // and SourceReadBudgetExceededError during lazy load must propagate instead of becoming antigravity_invalid_step.
    const { SourceReadBudgetExceededError } = await import("../core/read-budget.js");
    const db2 = new DatabaseSync(parentDbPath);
    try {
      db2.exec("DELETE FROM steps; DELETE FROM gen_metadata");
      const insert = db2.prepare("INSERT INTO steps(idx, step_type, step_format, metadata, step_payload) VALUES (?, ?, 0, ?, ?)");
      // Field 4 declared as length-delimited containing invalid nested protobuf (0xff) so message(metadata, 4) throws in inner try.
      const badToolMeta = Buffer.concat([lenField(1, tsField(1_770_000_010)), lenField(4, Buffer.from([0xff]))]);
      insert.run(0, 132, badToolMeta, smallOpaque132);
    } finally {
      db2.close();
    }
    const recoveredSeeds = extractAntigravitySqliteSeeds(parentDbPath);
    const recoveredStep0 = recoveredSeeds[0]?.records.find((r) => r.pointer === "sqlite:steps[0]");
    assert.ok(recoveredStep0?.rawJson.includes(smallOpaque132.toString("base64")), "inner catch on step 132 must lazily recover opaque step_payload");

    let calls = 0;
    assert.throws(() => {
      extractAntigravitySqliteSeeds(parentDbPath, {
        admit(bytes, unit) {
          calls += 1;
          if (unit === "Antigravity step payload") {
            throw new SourceReadBudgetExceededError(unit, bytes, 0);
          }
        },
      });
    }, SourceReadBudgetExceededError);
    assert.ok(calls >= 2);
  });
});
