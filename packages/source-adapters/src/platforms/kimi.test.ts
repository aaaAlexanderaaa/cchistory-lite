import { runSourceProbe } from "../probe-reference.test.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getDefaultSourcesForHost, listSourceFiles} from "../index.js";
import { createSourceDefinition } from "../test-helpers.js";

test("[kimi] main and delegated wires retain their own billed calls and source evidence", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-kimi-"));

  try {
    const kimiRoot = path.join(tempRoot, ".kimi-code");
    const sessionId = "session_fixture-1";
    const sessionDir = path.join(kimiRoot, "sessions", "wd_fixture", sessionId);
    const mainAgentDir = path.join(sessionDir, "agents", "main");
    const childAgentDir = path.join(sessionDir, "agents", "agent-0");
    const historyDir = path.join(kimiRoot, "user-history");
    await mkdir(mainAgentDir, { recursive: true });
    await mkdir(childAgentDir, { recursive: true });
    await mkdir(historyDir, { recursive: true });

    const wirePath = path.join(mainAgentDir, "wire.jsonl");
    const lines = [
      { type: "metadata", protocol_version: "1", created_at: 1_773_000_000_000 },
      { type: "config.update", modelAlias: "kimi-code/k3", time: 1_773_000_000_100 },
      {
        type: "turn.prompt",
        input: [{ type: "text", text: "Review the Kimi adapter boundary." }],
        origin: { kind: "user" },
        time: 1_773_000_001_000,
      },
      {
        type: "context.append_message",
        message: {
          role: "user",
          content: [{ type: "text", text: "Review the Kimi adapter boundary." }],
          toolCalls: [],
          origin: { kind: "user" },
        },
        time: 1_773_000_001_000,
      },
      {
        type: "context.append_loop_event",
        event: { type: "content.part", uuid: "think-1", part: { type: "think", think: "Inspecting the source shape." } },
        time: 1_773_000_002_000,
      },
      {
        type: "context.append_loop_event",
        event: { type: "content.part", uuid: "text-1", part: { type: "text", text: "I found the main wire stream." } },
        time: 1_773_000_003_000,
      },
      {
        type: "context.append_loop_event",
        event: { type: "tool.call", uuid: "call-1", toolCallId: "call-1", name: "Read", args: { path: "state.json" } },
        time: 1_773_000_004_000,
      },
      {
        type: "context.append_loop_event",
        event: { type: "tool.result", parentUuid: "call-1", toolCallId: "call-1", result: { output: "state loaded" } },
        time: 1_773_000_005_000,
      },
      {
        type: "usage.record",
        model: "kimi-code/k3",
        usageScope: "turn",
        usage: { inputOther: 100, inputCacheRead: 20, inputCacheCreation: 5, output: 30 },
        time: 1_773_000_006_000,
      },
      {
        type: "turn.steer",
        input: [{ type: "text", text: "Background task finished." }],
        origin: { kind: "background_task", status: "completed" },
        time: 1_773_000_007_000,
      },
      {
        type: "turn.prompt",
        input: [{ type: "text", text: "Now add regression coverage." }],
        origin: { kind: "user" },
        time: 1_773_000_008_000,
      },
      {
        type: "context.append_loop_event",
        event: { type: "content.part", uuid: "text-2", part: { type: "text", text: "Coverage added." } },
        time: 1_773_000_009_000,
      },
    ];
    await writeFile(wirePath, lines.map((line) => JSON.stringify(line)).join("\n"), "utf8");
    await writeFile(
      path.join(sessionDir, "state.json"),
      JSON.stringify({
        createdAt: "2026-03-09T06:00:00.000Z",
        updatedAt: "2026-03-09T06:10:00.000Z",
        title: "Kimi adapter fixture",
        workDir: "/workspace/kimi-fixture",
        lastPrompt: "Now add regression coverage.",
        agents: {
          main: { type: "main", parentAgentId: null, homedir: "/tmp/main" },
          "agent-0": { type: "sub", parentAgentId: "main", homedir: "/tmp/agent-0" },
        },
        custom: {},
      }),
      "utf8",
    );
    await writeFile(
      path.join(childAgentDir, "wire.jsonl"),
      JSON.stringify({
        type: "turn.prompt",
        input: [{ type: "text", text: "Delegated child instruction." }],
        origin: { kind: "system_trigger", name: "subagent" },
        time: 1_773_000_003_500,
      }),
      "utf8",
    );
    await writeFile(
      path.join(kimiRoot, "session_index.jsonl"),
      JSON.stringify({ sessionId, sessionDir, workDir: "/workspace/kimi-fixture" }),
      "utf8",
    );
    await writeFile(path.join(kimiRoot, "workspaces.json"), JSON.stringify({}), "utf8");
    await writeFile(
      path.join(historyDir, "fixture.jsonl"),
      ["Review the Kimi adapter boundary.", "Now add regression coverage."]
        .map((content) => JSON.stringify({ content }))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-kimi", "kimi", kimiRoot);
    const sourceFiles = await listSourceFiles("kimi", kimiRoot);
    assert.deepEqual(sourceFiles.sort(), [wirePath, path.join(childAgentDir, "wire.jsonl")].sort());

    const [payload] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
    assert.ok(payload);
    assert.equal(payload.source.sync_status, "healthy");
    assert.equal(payload.sessions.length, 2);
    const main = payload.sessions.find(session => session.source_session_id === sessionId);
    assert.ok(main);
    assert.equal(main.id, `sess:kimi:${sessionId}`);
    assert.equal(main.source_session_id, sessionId);
    assert.equal(main.title, "Kimi adapter fixture");
    assert.equal(main.working_directory, "/workspace/kimi-fixture");
    assert.equal(main.model, "kimi-code/k3");
    assert.equal(main.created_at, "2026-03-09T06:00:00.000Z");
    assert.equal(main.updated_at, "2026-03-09T06:10:00.000Z");
    assert.equal(payload.turns.length, 2);
    assert.equal(
      payload.turns.filter((turn) => turn.canonical_text.includes("Review the Kimi adapter boundary.")).length,
      1,
    );
    assert.ok(payload.turns.some((turn) => turn.canonical_text.includes("Now add regression coverage.")));
    assert.ok(payload.turns.some((turn) => turn.user_messages.some((message) => message.is_injected)));
    assert.ok(payload.fragments.some((fragment) => fragment.fragment_kind === "tool_call"));
    assert.ok(payload.fragments.some((fragment) => fragment.fragment_kind === "tool_result"));
    assert.ok(payload.fragments.some((fragment) => fragment.fragment_kind === "token_usage_signal"));
    assert.ok(payload.loss_audits.some((audit) => audit.diagnostic_code === "kimi_duplicate_user_context_echo"));
    assert.equal(payload.turns.some((turn) => turn.raw_text.includes("Delegated child instruction.")), false);

    const blobPaths = new Set(payload.blobs.map((blob) => blob.origin_path));
    assert.ok(blobPaths.has(wirePath));
    assert.ok(blobPaths.has(path.join(sessionDir, "state.json")));
    assert.ok(blobPaths.has(path.join(childAgentDir, "wire.jsonl")));
    assert.ok(blobPaths.has(path.join(kimiRoot, "session_index.jsonl")));
    assert.ok(blobPaths.has(path.join(kimiRoot, "workspaces.json")));
    assert.ok(blobPaths.has(path.join(historyDir, "fixture.jsonl")));

    const [targeted] = (
      await runSourceProbe(
        { source_ids: [source.id], target_session_refs: [sessionId] },
        [source],
      )
    ).sources;
    assert.ok(targeted);
    assert.deepEqual(targeted.sessions.map((session) => session.source_session_id).sort(), [sessionId, `${sessionId}/agents/agent-0`]);
    assert.deepEqual(targeted.turns.map((turn) => turn.id), payload.turns.map((turn) => turn.id));
    await assert.rejects(
      runSourceProbe(
        { source_ids: [source.id], target_session_refs: ["session_missing"] },
        [source],
      ),
      /requested session/,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[kimi] default discovery selects ~/.kimi-code when present", () => {
  const homeDir = "/Users/tester";
  const kimiRoot = path.join(homeDir, ".kimi-code");
  const sources = getDefaultSourcesForHost({
    homeDir,
    hostname: "kimi-test-host",
    platform: "darwin",
    pathExists: (targetPath) => targetPath === kimiRoot,
  });

  assert.equal(sources.length, 1);
  assert.equal(sources[0]?.platform, "kimi");
  assert.equal(sources[0]?.family, "local_coding_agent");
  assert.equal(sources[0]?.base_dir, kimiRoot);
});

test("[kimi] migrated and forked wires bill each owned response once, including out-of-turn compactions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-kimi-calls-"));
  try {
    const session = (id: string) => path.join(root, "sessions", "wd_fixture", id);
    const at = 1_773_000_000_000;
    const call = (time: number, output: number, usageScope = "turn") => ({
      type: "usage.record", model: "kimi-code/k3", time, usageScope, usage: { inputOther: 10, output },
    });
    const prompt = { type: "turn.prompt", input: [{ type: "text", text: "Check usage." }], time: at };
    async function wire(id: string, agent: string, records: object[]) {
      const dir = path.join(session(id), "agents", agent);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "wire.jsonl"), records.map(record => JSON.stringify(record)).join("\n"));
    }
    const original = [prompt, call(at + 1, 1), call(at + 2, 2, "session")];
    await wire("ses_parent", "main", original);
    await wire("ses_parent", "agent-0", [call(at + 1, 1)]);
    await wire("session_fork", "main", [...original, { type: "forked", time: at + 3 }, call(at + 4, 4)]);
    await wire("session_oldfork", "main", [...original, call(at + 4, 5)]);
    await writeFile(path.join(session("session_oldfork"), "state.json"), JSON.stringify({ forkedFrom: "ses_parent", createdAt: at + 3 }));
    const source = createSourceDefinition("src-kimi-calls", "kimi", root);
    const [payload] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
    assert.ok(payload);
    const events = payload.sessions.flatMap(session => session.usage_events ?? []);
    assert.equal(events.length, 5);
    assert.equal(events.reduce((sum, event) => sum + (event.token_usage.total_tokens ?? 0), 0), 63);
    assert.equal(payload.turns.length, 1);
    assert.equal(payload.turns[0]?.context_summary.total_tokens, 11);
    const compaction = events.find(event => event.token_usage.total_tokens === 12);
    assert.equal(compaction?.turn_id, null);
    assert.ok(compaction && compaction.usage_scope !== "session");
    assert.ok(events.every(event => event.model === "kimi-code/k3"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("[kimi] default discovery includes the CLI and moved desktop Work home and resolves its local model alias", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "cchistory-kimi-work-"));
  try {
    const desktop = path.join(home, ".config", "kimi-desktop");
    const share = path.join(home, "Moved Share");
    const runtime = path.join(share, "daimon", "runtime", "kimi-code");
    const work = path.join(runtime, "home");
    const cli = path.join(home, ".kimi-code");
    await mkdir(cli, { recursive: true });
    await mkdir(desktop, { recursive: true });
    await writeFile(path.join(desktop, "daimon-storage.json"), JSON.stringify({ shareDir: share }));
    const wire = path.join(work, "sessions", "wd_fixture", "session_work", "agents", "main", "wire.jsonl");
    await mkdir(path.dirname(wire), { recursive: true });
    await writeFile(path.join(runtime, "config.toml"), '[models."daimon-kimi-code"]\nmodel = "k2p6-agent"\n');
    const call = { type: "usage.record", model: "daimon-kimi-code", time: 1773000000000, usage: { inputOther: 7, output: 2 } };
    await writeFile(wire, JSON.stringify(call));
    const sources = getDefaultSourcesForHost({ homeDir: home, platform: "linux", env: {} }).filter(source => source.platform === "kimi");
    assert.deepEqual(sources.map(source => source.base_dir), [cli]);
    const [probe] = (await runSourceProbe({
      source_ids: [sources[0]!.id],
      discovery_context: { homeDir: home, platform: "linux", env: {} },
    }, sources)).sources;
    assert.equal(probe?.sessions[0]?.usage_events?.[0]?.model, "k2p6-agent");
    assert.equal(probe?.sessions[0]?.usage_events?.[0]?.token_usage.total_tokens, 9);
    assert.ok(probe?.records.some(record => record.raw_json.includes("daimon-kimi-code")));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("[kimi] forked wires inherit pre-fork config.update model alias and apply it to model-less usage.record", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "cchistory-kimi-fork-model-"));
  try {
    const runtime = path.join(home, ".kimi", "daimon", "runtime", "kimi-code");
    const work = path.join(runtime, "home");
    const wire = path.join(work, "sessions", "wd_fixture", "session_fork_model", "agents", "main", "wire.jsonl");
    await mkdir(path.dirname(wire), { recursive: true });
    await writeFile(path.join(runtime, "config.toml"), '[models."daimon-alias"]\nmodel = "k2p6-resolved"\n');
    const at = 1_773_000_000_000;
    await writeFile(wire, [
      { type: "config.update", modelAlias: "daimon-alias", time: at },
      { type: "turn.prompt", input: [{ type: "text", text: "Inherited turn." }], time: at + 1 },
      { type: "usage.record", time: at + 2, usage: { inputOther: 5, output: 1 } },
      { type: "forked", time: at + 3 },
      { type: "usage.record", time: at + 4, usage: { inputOther: 9, output: 3 } },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    const source = createSourceDefinition("src-kimi-fork-model", "kimi", work);
    const [probe] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
    const events = probe?.sessions[0]?.usage_events ?? [];
    assert.equal(events.length, 1);
    assert.equal(events[0]?.model, "k2p6-resolved");
    assert.equal(events[0]?.token_usage.total_tokens, 12);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
