import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getDefaultSourcesForHost, listSourceFiles } from "../index.js";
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
