import { runSourceProbe } from "../probe-reference.test.js";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { SourceSyncPayload } from "@cchistory/domain";

import { 
  createSourceDefinition,
  getRepoMockDataRoot,
  seedSupportedSourceFixtures 
} from "../test-helpers.js";

test("[codex] delegated child rollouts preserve evidence without projecting replay as UserTurns", async () => {
  const baseDir = path.join(getRepoMockDataRoot(), ".codex", "sessions", "2026", "04", "12");
  const source = createSourceDefinition("src-codex-delegation-fixture", "codex", baseDir);
  const payload = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources[0];

  assert.ok(payload);
  const parent = payload.sessions.find((session) => session.source_session_id === "codex-delegation-parent");
  const child = payload.sessions.find((session) => session.source_session_id === "codex-delegation-child");
  assert.ok(parent && child);
  assert.equal(parent.turn_count, 1);
  assert.equal(child.title, "Atlas");
  assert.equal(child.turn_count, 0);
  assert.equal(child.resume_command, undefined);
  assert.equal(child.resume_working_directory, undefined);
  assert.equal(payload.turns.some((turn) => turn.session_id === child.id), false);

  const relation = payload.fragments.find((fragment) =>
    fragment.session_ref === child.id && fragment.fragment_kind === "session_relation"
  );
  assert.ok(relation);
  assert.equal(relation.payload.parent_uuid, "codex-delegation-parent");
  assert.equal(relation.payload.child_session_id, "codex-delegation-child");
  assert.equal(relation.payload.agent_id, "/root/fixture_audit");
  assert.equal(relation.payload.agent_nickname, "Atlas");

  const delegatedAtoms = payload.atoms.filter((atom) =>
    atom.session_ref === child.id && atom.origin_kind === "delegated_instruction"
  );
  assert.ok(delegatedAtoms.some((atom) => atom.payload.text === "Review the fixture release checklist."));
  assert.ok(delegatedAtoms.some((atom) => atom.payload.text === "Inspect the fixture deployment notes and report findings."));
  assert.ok(delegatedAtoms.some((atom) => atom.payload.text === "Keep this delegated instruction as evidence only."));
  assert.equal(
    payload.loss_audits.some((audit) => audit.severity === "warning" || audit.severity === "error"),
    false,
  );

  const targetedParent = (await runSourceProbe({
    source_ids: [source.id],
    target_session_refs: ["codex-delegation-parent"],
  }, [source])).sources[0];
  assert.ok(targetedParent);
  assert.ok(targetedParent.sessions.some((session) => session.id === parent.id));
  assert.ok(targetedParent.fragments.some((fragment) =>
    fragment.fragment_kind === "session_relation" &&
    fragment.payload.parent_uuid === "codex-delegation-parent"
  ));
});

test("[codex] guardian auto-review subagents stay delegated instead of becoming history-dump sessions", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-guardian-"));
  try {
    const codexDir = path.join(tempRoot, "codex-guardian");
    await mkdir(codexDir, { recursive: true });
    const fixtureRoot = path.join(getRepoMockDataRoot(), "fixtures", "source-shapes", "codex");
    await writeFile(
      path.join(codexDir, "rollout-2026-08-16T02-30-00-codex-guardian-parent.jsonl"),
      await readFile(path.join(fixtureRoot, "guardian-auto-review-parent.jsonl")),
      "utf8",
    );
    await writeFile(
      path.join(codexDir, "rollout-2026-08-16T02-51-00-codex-guardian-child.jsonl"),
      await readFile(path.join(fixtureRoot, "guardian-auto-review-child.jsonl")),
      "utf8",
    );

    const source = createSourceDefinition("src-codex-guardian-fixture", "codex", codexDir);
    const payload = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources[0];
    assert.ok(payload);

    const parent = payload.sessions.find((session) => session.source_session_id === "codex-guardian-parent");
    const child = payload.sessions.find((session) => session.source_session_id === "codex-guardian-child");
    assert.ok(parent && child);
    assert.equal(parent.turn_count, 1);
    assert.equal(payload.turns[0]?.canonical_text, "Review the fixture notes.");
    assert.equal(child.title, "guardian");
    assert.equal(child.turn_count, 0);
    assert.equal(child.resume_command, undefined);
    assert.equal(payload.turns.some((turn) => turn.session_id === child.id), false);
    assert.equal(
      payload.turns.some((turn) => turn.canonical_text.includes("Codex agent history")),
      false,
    );

    const relation = payload.fragments.find((fragment) =>
      fragment.session_ref === child.id && fragment.fragment_kind === "session_relation"
    );
    assert.ok(relation);
    assert.equal(relation.payload.parent_uuid, "codex-guardian-parent");
    assert.equal(relation.payload.child_session_id, "codex-guardian-child");
    assert.equal(relation.payload.agent_id, "guardian");
    assert.ok(payload.atoms.some((atom) =>
      atom.session_ref === child.id &&
      atom.origin_kind === "delegated_instruction" &&
      String(atom.payload.text ?? "").includes("Codex agent history added since")
    ));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] ordinary fork rollouts remain resumable top-level sessions", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-ordinary-fork-"));
  try {
    const codexDir = path.join(tempRoot, "codex-ordinary-fork");
    await mkdir(codexDir, { recursive: true });
    const sourceSessionId = "codex-ordinary-fork";
    const fixturePath = path.join(
      getRepoMockDataRoot(),
      "fixtures",
      "source-shapes",
      "codex",
      "ordinary-fork.jsonl",
    );
    await writeFile(
      path.join(codexDir, "rollout-2026-04-12T09-02-00-codex-ordinary-fork.jsonl"),
      await readFile(fixturePath),
      "utf8",
    );

    const source = createSourceDefinition("src-codex-ordinary-fork", "codex", codexDir);
    const payload = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources[0];
    const session = payload?.sessions[0];

    assert.ok(payload && session);
    assert.equal(session.turn_count, 1);
    assert.equal(
      session.resume_command,
      `cd /workspace/codex-ordinary-fork && codex resume ${sourceSessionId}`,
    );
    assert.equal(payload.turns[0]?.canonical_text, "Continue this ordinary fork.");
    assert.equal(payload.fragments.some((fragment) => fragment.fragment_kind === "session_relation"), false);
    assert.equal(payload.atoms.some((atom) => atom.origin_kind === "delegated_instruction"), false);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] incremental append restores delegated child state before parsing new records", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-delegation-append-"));
  try {
    const codexDir = path.join(tempRoot, "codex-delegation");
    await mkdir(codexDir, { recursive: true });
    const fixturePath = path.join(
      getRepoMockDataRoot(),
      ".codex",
      "sessions",
      "2026",
      "04",
      "12",
      "rollout-2026-04-12T09-01-00-codex-delegation-child.jsonl",
    );
    const sessionPath = path.join(codexDir, path.basename(fixturePath));
    await writeFile(sessionPath, await readFile(fixturePath), "utf8");

    const source = createSourceDefinition("src-codex-delegation-append", "codex", codexDir);
    const firstPayload = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources[0];
    assert.ok(firstPayload);

    await appendFile(sessionPath, `${JSON.stringify({
      timestamp: "2026-04-12T01:01:07.000Z",
      type: "event_msg",
      payload: {
        type: "user_message",
        message: "An appended delegated instruction must remain evidence.",
      },
    })}\n`, "utf8");
    const advancedMtime = new Date("2030-01-01T00:00:00.000Z");
    await utimes(sessionPath, advancedMtime, advancedMtime);

    const progressStages: string[] = [];
    const updatedPayload = (await runSourceProbe({
      source_ids: [source.id],
      changed_since: "1h",
      previous_payloads: { [source.id]: firstPayload },
      on_progress: (event) => progressStages.push(event.stage),
    }, [source])).sources[0];

    assert.ok(updatedPayload);
    assert.ok(progressStages.includes("file_append_done"));
    assert.equal(updatedPayload.sessions[0]?.title, "Atlas");
    assert.equal(updatedPayload.sessions[0]?.turn_count, 0);
    assert.equal(updatedPayload.sessions[0]?.resume_command, undefined);
    assert.equal(updatedPayload.turns.length, 0);
    assert.ok(updatedPayload.fragments.some((fragment) => fragment.fragment_kind === "session_relation"));
    assert.ok(updatedPayload.atoms.some((atom) =>
      atom.origin_kind === "delegated_instruction" &&
      atom.payload.text === "An appended delegated instruction must remain evidence."
    ));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] turn with only tool calls (no assistant text) gets model from turn_context", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-model-fallback-"));

  try {
    const codexDir = path.join(tempRoot, "codex-toolcall-only");
    await mkdir(codexDir, { recursive: true });

    await writeFile(
      path.join(codexDir, "rollout-2026-03-09T00-00-00-toolcall.jsonl"),
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-toolcall-session", cwd: "/workspace" },
        },
        {
          timestamp: "2026-03-09T01:00:00.500Z",
          type: "turn_context",
          payload: { cwd: "/workspace", model: "gpt-5.2" },
        },
        // Real user message (Codex uses response_item/message/user for user input)
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Generate AGENTS.md for this project." }],
          },
        },
        // Assistant does tool calls only — no text response
        {
          timestamp: "2026-03-09T01:00:02.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call-1",
            name: "read_file",
            arguments: '{"path":"README.md"}',
          },
        },
        {
          timestamp: "2026-03-09T01:00:03.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-1",
            output: "# My Project\nA demo project.",
          },
        },
        {
          timestamp: "2026-03-09T01:00:04.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call-2",
            name: "write_file",
            arguments: '{"path":"AGENTS.md","content":"# Agents guide"}',
          },
        },
        {
          timestamp: "2026-03-09T01:00:05.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-2",
            output: "AGENTS.md written",
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-codex-toolcall-only", "codex", codexDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];

    assert.ok(payload);
    assert.equal(payload.sessions.length, 1);
    assert.equal(payload.turns.length, 1);

    // Model should be populated from turn_context even without assistant text
    assert.equal(
      payload.turns[0]?.context_summary?.primary_model,
      "gpt-5.2",
      "primary_model should fall back to turn_context model when no assistant text reply exists",
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] preserves source session UUID and resume command provenance", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-resume-"));

  try {
    const codexDir = path.join(tempRoot, "codex-resume");
    await mkdir(codexDir, { recursive: true });
    const sourceSessionId = "7f0fbe2e-0e5e-4eaf-a184-23fe9b0db001";

    await writeFile(
      path.join(codexDir, "rollout-2026-03-09T00-00-00-resume.jsonl"),
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "session_meta",
          payload: { id: sourceSessionId, cwd: "/workspace/codex-resume", model: "gpt-5.2" },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Recover resume command." }],
          },
        },
        {
          timestamp: "2026-03-09T01:00:02.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Done." }],
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-codex-resume", "codex", codexDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];
    const session = payload?.sessions[0];

    assert.ok(session);
    assert.equal(session.id, `sess:codex:${sourceSessionId}`);
    assert.equal(session.source_session_id, sourceSessionId);
    assert.equal(session.resume_working_directory, "/workspace/codex-resume");
    assert.equal(session.resume_command, `cd /workspace/codex-resume && codex resume ${sourceSessionId}`);
    assert.equal(session.resume_command_confidence, 1);
    assert.match(payload?.turns[0]?.path_text ?? "", /\/workspace\/codex-resume/u);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] models encrypted reasoning as opaque evidence without warning", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-reasoning-opaque-"));

  try {
    const codexDir = path.join(tempRoot, "codex-reasoning-opaque");
    await mkdir(codexDir, { recursive: true });

    await writeFile(
      path.join(codexDir, "rollout-2026-03-09T00-00-00-reasoning.jsonl"),
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-reasoning-session", cwd: "/workspace/codex-reasoning", model: "gpt-5.2" },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Explain the opaque reasoning evidence." }],
          },
        },
        {
          timestamp: "2026-03-09T01:00:02.000Z",
          type: "response_item",
          payload: {
            type: "reasoning",
            encrypted_content: "encrypted-reasoning-payload",
            summary: [],
          },
        },
        {
          timestamp: "2026-03-09T01:00:03.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [
              { type: "reasoning", encrypted_content: "encrypted-message-reasoning" },
              { type: "output_text", text: "The reasoning payload is present but unreadable." },
            ],
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-codex-reasoning-opaque", "codex", codexDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];

    assert.ok(payload);
    const opaqueFragments = payload.fragments.filter((fragment) => fragment.payload.signal_kind === "reasoning_opaque");
    assert.equal(opaqueFragments.length, 2);
    assert.ok(opaqueFragments.every((fragment) => fragment.fragment_kind === "unknown"));
    assert.ok(opaqueFragments.every((fragment) => fragment.payload.opaque_reasoning === true));
    assert.ok(opaqueFragments.every((fragment) => fragment.payload.encrypted_content_present === true));
    assert.equal(
      payload.loss_audits.some((audit) =>
        audit.diagnostic_code === "codex_unhandled_record_type" ||
        audit.diagnostic_code === "codex_unsupported_content_item"
      ),
      false,
    );
    assert.equal(payload.turns.length, 1);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] event user, agent, and reasoning messages are classified without false loss audits", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-event-messages-"));

  try {
    const codexDir = path.join(tempRoot, "codex-event-messages");
    await mkdir(codexDir, { recursive: true });

    await writeFile(
      path.join(codexDir, "rollout-2026-03-09T00-00-00-event-messages.jsonl"),
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-event-message-session", cwd: "/workspace/codex-event-messages", model: "gpt-5.2" },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "event_msg",
          payload: {
            type: "user_message",
            message:
              "<environment_context>\n  <cwd>/workspace/codex-event-messages</cwd>\n</environment_context>\n\nClassify Codex event messages.",
          },
        },
        {
          timestamp: "2026-03-09T01:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "agent_message",
            phase: "commentary",
            message: "Classifying event messages.",
          },
        },
        {
          timestamp: "2026-03-09T01:00:03.000Z",
          type: "event_msg",
          payload: {
            type: "agent_reasoning",
            text: "Reasoning trace exists here.",
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-codex-event-messages", "codex", codexDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];

    assert.ok(payload);
    assert.equal(payload.turns.length, 1);
    const turn = payload.turns[0];
    assert.ok(turn);
    assert.equal(turn.user_messages.length, 2);
    assert.equal(turn.user_messages[0]?.is_injected, true);
    assert.equal(turn.user_messages[1]?.is_injected, false);
    assert.equal(turn.user_messages[1]?.raw_text, "Classify Codex event messages.");

    const context = payload.contexts[0];
    assert.ok(context);
    assert.equal(context.assistant_replies.length, 1);
    assert.equal(context.assistant_replies[0]?.content, "Classifying event messages.");
    assert.equal(payload.fragments.some((fragment) => fragment.payload.signal_kind === "agent_reasoning"), true);
    assert.equal(
      payload.loss_audits.some((audit) => audit.diagnostic_code === "codex_unhandled_record_type"),
      false,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] search, tool, mcp, and patch event messages become evidence without unhandled warnings", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-event-tools-"));

  try {
    const codexDir = path.join(tempRoot, "codex-event-tools");
    await mkdir(codexDir, { recursive: true });

    await writeFile(
      path.join(codexDir, "rollout-2026-03-09T00-00-00-event-tools.jsonl"),
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-event-tool-session", cwd: "/workspace/codex-event-tools", model: "gpt-5.2" },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "event_msg",
          payload: {
            type: "user_message",
            message: "Preserve Codex event tool evidence.",
          },
        },
        {
          timestamp: "2026-03-09T01:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "agent_message",
            message: "Inspecting event tool evidence.",
          },
        },
        {
          timestamp: "2026-03-09T01:00:03.000Z",
          type: "event_msg",
          payload: {
            type: "web_search_call",
            status: "running",
            action: { type: "search", query: "Codex event_msg parser" },
          },
        },
        {
          timestamp: "2026-03-09T01:00:04.000Z",
          type: "event_msg",
          payload: {
            type: "web_search_end",
            call_id: "web-search-1",
            query: "Codex event_msg parser",
            action: { type: "search" },
          },
        },
        {
          timestamp: "2026-03-09T01:00:05.000Z",
          type: "event_msg",
          payload: {
            type: "tool_search_call",
            call_id: "tool-search-1",
            execution: "local",
            status: "running",
            arguments: { query: "fragment parser", limit: 3 },
          },
        },
        {
          timestamp: "2026-03-09T01:00:06.000Z",
          type: "event_msg",
          payload: {
            type: "tool_search_output",
            call_id: "tool-search-1",
            execution: "local",
            status: "success",
            tools: [{ name: "tool_search" }],
          },
        },
        {
          timestamp: "2026-03-09T01:00:07.000Z",
          type: "event_msg",
          payload: {
            type: "mcp_tool_call_end",
            call_id: "mcp-1",
            invocation: { server: "docs", tool: "read_doc", arguments: { uri: "doc://codex" } },
            duration: { secs: 1, nanos: 500000000 },
            result: { Ok: { content: "ok" } },
          },
        },
        {
          timestamp: "2026-03-09T01:00:08.000Z",
          type: "event_msg",
          payload: {
            type: "patch_apply_end",
            call_id: "patch-1",
            status: "success",
            success: true,
            turn_id: "turn-1",
            changes: [{ path: "README.md", kind: "update" }],
            stdout: "applied",
            stderr: "",
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-codex-event-tools", "codex", codexDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];

    assert.ok(payload);
    assert.equal(payload.turns.length, 1);
    assert.equal(
      payload.loss_audits.some((audit) => audit.diagnostic_code === "codex_unhandled_record_type"),
      false,
    );

    const sourceEventTypes = new Set(payload.fragments.map((fragment) => fragment.payload.source_event_type));
    assert.equal(sourceEventTypes.has("web_search_call"), true);
    assert.equal(sourceEventTypes.has("web_search_end"), true);
    assert.equal(sourceEventTypes.has("tool_search_call"), true);
    assert.equal(sourceEventTypes.has("tool_search_output"), true);
    assert.equal(sourceEventTypes.has("mcp_tool_call_end"), true);
    assert.equal(sourceEventTypes.has("patch_apply_end"), true);

    const toolCallFragments = payload.fragments.filter((fragment) => fragment.fragment_kind === "tool_call");
    const toolResultFragments = payload.fragments.filter((fragment) => fragment.fragment_kind === "tool_result");
    assert.equal(toolCallFragments.length, 4);
    assert.equal(toolResultFragments.length, 4);

    const context = payload.contexts[0];
    assert.ok(context);
    assert.equal(context.tool_calls.length, 4);
    assert.deepEqual(
      context.tool_calls.map((toolCall) => toolCall.tool_name).sort(),
      ["apply_patch", "read_doc", "tool_search", "web_search"],
    );
    assert.ok(context.tool_calls.some((toolCall) => toolCall.tool_name === "tool_search" && toolCall.output?.includes("tool_count")));
    assert.ok(context.tool_calls.some((toolCall) => toolCall.tool_name === "apply_patch" && toolCall.output?.includes("success")));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] top-level response search and tool-search calls become evidence without warnings", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-response-search-"));

  try {
    const codexDir = path.join(tempRoot, "codex-response-search");
    await mkdir(codexDir, { recursive: true });

    await writeFile(
      path.join(codexDir, "rollout-2026-03-09T00-00-00-response-search.jsonl"),
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-response-search-session", cwd: "/workspace/codex-response-search", model: "gpt-5.2" },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Search from a top-level response item." }],
          },
        },
        {
          timestamp: "2026-03-09T01:00:02.000Z",
          type: "response_item",
          payload: {
            type: "web_search_call",
            status: "completed",
            action: { type: "search", query: "Codex response web_search_call" },
          },
        },
        {
          timestamp: "2026-03-09T01:00:03.000Z",
          type: "response_item",
          payload: {
            type: "tool_search_call",
            call_id: "tool-search-response-1",
            execution: "local",
            status: "running",
            arguments: { query: "Codex response tool_search_call", limit: 3 },
          },
        },
        {
          timestamp: "2026-03-09T01:00:04.000Z",
          type: "response_item",
          payload: {
            type: "tool_search_output",
            call_id: "tool-search-response-1",
            execution: "local",
            status: "success",
            tools: [{ name: "tool_search" }],
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-codex-response-search", "codex", codexDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];

    assert.ok(payload);
    assert.equal(payload.turns.length, 1);
    assert.equal(
      payload.loss_audits.some((audit) => audit.diagnostic_code === "codex_unhandled_record_type"),
      false,
    );
    const webSearchFragment = payload.fragments.find((fragment) =>
      fragment.fragment_kind === "tool_call" && fragment.payload.source_event_type === "web_search_call"
    );
    assert.ok(webSearchFragment);
    assert.equal(webSearchFragment.payload.tool_name, "web_search");
    const toolSearchCallFragment = payload.fragments.find((fragment) =>
      fragment.fragment_kind === "tool_call" && fragment.payload.source_event_type === "tool_search_call"
    );
    const toolSearchResultFragment = payload.fragments.find((fragment) =>
      fragment.fragment_kind === "tool_result" && fragment.payload.source_event_type === "tool_search_output"
    );
    assert.ok(toolSearchCallFragment);
    assert.ok(toolSearchResultFragment);
    assert.equal(toolSearchCallFragment.payload.tool_name, "tool_search");
    assert.equal(toolSearchCallFragment.payload.call_id, "tool-search-response-1");
    assert.equal(toolSearchResultFragment.payload.call_id, "tool-search-response-1");
    assert.equal(payload.contexts[0]?.tool_calls.some((toolCall) => toolCall.tool_name === "web_search"), true);
    assert.equal(payload.contexts[0]?.tool_calls.some((toolCall) => toolCall.tool_name === "tool_search"), true);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] lifecycle and replacement-history events stay hidden and do not create turns", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-lifecycle-"));

  try {
    const codexDir = path.join(tempRoot, "codex-lifecycle");
    await mkdir(codexDir, { recursive: true });

    await writeFile(
      path.join(codexDir, "rollout-2026-03-09T00-00-00-lifecycle.jsonl"),
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-lifecycle-session", cwd: "/workspace/codex-lifecycle", model: "gpt-5.2" },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Keep lifecycle events out of recall anchors." }],
          },
        },
        {
          timestamp: "2026-03-09T01:00:02.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Lifecycle events will stay as metadata." }],
          },
        },
        {
          timestamp: "2026-03-09T01:00:03.000Z",
          type: "compacted",
          payload: {
            type: "context_compacted",
            replacement_history: [
              { type: "message", role: "user", content: "This replacement-history user text is not a new turn." },
              { type: "message", role: "assistant", content: "This replacement-history assistant text is metadata." },
            ],
          },
        },
        {
          timestamp: "2026-03-09T01:00:04.000Z",
          type: "event_msg",
          payload: {
            type: "thread_goal_updated",
            turnId: "turn-goal-1",
            status: "active",
          },
        },
        {
          timestamp: "2026-03-09T01:00:05.000Z",
          type: "event_msg",
          payload: {
            type: "task_started",
            turn_id: "turn-task-1",
            source: { type: "subagent", subagent: { thread_spawn: { parent_thread_id: "parent-thread-1" } } },
          },
        },
        {
          timestamp: "2026-03-09T01:00:06.000Z",
          type: "event_msg",
          payload: {
            type: "task_complete",
            turn_id: "turn-task-1",
            status: "success",
          },
        },
        {
          timestamp: "2026-03-09T01:00:07.000Z",
          type: "event_msg",
          payload: {
            type: "turn_aborted",
            reason: "user_cancelled",
          },
        },
        {
          timestamp: "2026-03-09T01:00:08.000Z",
          type: "event_msg",
          payload: {
            type: "thread_rolled_back",
            num_turns: 1,
          },
        },
        {
          timestamp: "2026-03-09T01:00:09.000Z",
          type: "event_msg",
          payload: {
            type: "entered_review_mode",
            status: "active",
          },
        },
        {
          timestamp: "2026-03-09T01:00:10.000Z",
          type: "event_msg",
          payload: {
            type: "exited_review_mode",
            reason: "accepted",
          },
        },
        {
          timestamp: "2026-03-09T01:00:11.000Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            status: "done",
            target: { branch: "main" },
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-codex-lifecycle", "codex", codexDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];

    assert.ok(payload);
    assert.equal(payload.turns.length, 1);
    assert.equal(payload.turns[0]?.canonical_text, "Keep lifecycle events out of recall anchors.");
    assert.equal(
      payload.turns.some((turn) => turn.canonical_text.includes("replacement-history user text")),
      false,
    );
    assert.equal(
      payload.loss_audits.some((audit) => audit.diagnostic_code === "codex_unhandled_record_type"),
      false,
    );

    const lifecycleFragments = payload.fragments.filter((fragment) =>
      fragment.payload.source_event_type === "context_compacted" ||
      fragment.payload.source_event_type === "thread_goal_updated" ||
      fragment.payload.source_event_type === "task_started" ||
      fragment.payload.source_event_type === "task_complete" ||
      fragment.payload.source_event_type === "turn_aborted" ||
      fragment.payload.source_event_type === "thread_rolled_back" ||
      fragment.payload.source_event_type === "entered_review_mode" ||
      fragment.payload.source_event_type === "exited_review_mode" ||
      fragment.payload.source_event_type === "item_completed"
    );
    assert.equal(lifecycleFragments.length, 9);
    assert.ok(lifecycleFragments.every((fragment) => fragment.fragment_kind === "unknown"));
    assert.ok(lifecycleFragments.every((fragment) => fragment.payload.replacement_history === undefined));
    assert.equal(
      lifecycleFragments.some((fragment) => fragment.payload.replacement_history_item_count === 2),
      true,
    );
    assert.equal(
      payload.atoms.some((atom) => atom.payload.signal_kind === "context_compacted" && atom.display_policy === "hide"),
      true,
    );
    assert.equal(
      payload.atoms.some((atom) => atom.payload.parent_thread_id === "parent-thread-1" && atom.display_policy === "hide"),
      true,
    );
    assert.equal(
      payload.atoms.some((atom) => atom.payload.signal_kind === "entered_review_mode" && atom.display_policy === "hide"),
      true,
    );
    assert.equal(
      payload.atoms.some((atom) => atom.payload.signal_kind === "exited_review_mode" && atom.display_policy === "hide"),
      true,
    );
    assert.equal(
      payload.atoms.some((atom) => atom.payload.signal_kind === "item_completed" && atom.payload.target_branch === "main"),
      true,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] reuse backfills resume provenance from upgraded previous payloads", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-resume-reuse-"));

  try {
    const codexDir = path.join(tempRoot, "codex-resume-reuse");
    await mkdir(codexDir, { recursive: true });
    const sourceSessionId = "3d0e1719-a13b-4d1e-a340-5a11e901bdb1";
    const sessionPath = path.join(codexDir, "rollout-2026-03-09T00-00-00-resume-reuse.jsonl");

    await writeFile(
      sessionPath,
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "session_meta",
          payload: { id: sourceSessionId, cwd: "/workspace/codex-resume-reuse", model: "gpt-5.2" },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Backfill reused resume command." }],
          },
        },
        {
          timestamp: "2026-03-09T01:00:02.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Done." }],
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );
    const oldDate = new Date("2020-01-01T00:00:00.000Z");
    await utimes(sessionPath, oldDate, oldDate);

    const source = createSourceDefinition("src-codex-resume-reuse", "codex", codexDir);
    const firstPayload = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources[0];
    assert.ok(firstPayload);
    const previousPayload = JSON.parse(JSON.stringify(firstPayload)) as typeof firstPayload;
    const previousSession = previousPayload.sessions[0];
    assert.ok(previousSession);
    delete previousSession.source_session_id;
    delete previousSession.resume_command;
    delete previousSession.resume_working_directory;
    delete previousSession.resume_command_confidence;

    const progressStages: string[] = [];
    const reusedPayload = (await runSourceProbe({
      source_ids: [source.id],
      changed_since: "1h",
      previous_payloads: { [source.id]: previousPayload },
      on_progress: (event) => progressStages.push(event.stage),
    }, [source])).sources[0];
    const session = reusedPayload?.sessions[0];

    assert.ok(progressStages.includes("file_skip"), "unchanged old file should be reused");
    assert.ok(session);
    assert.equal(session.source_session_id, sourceSessionId);
    assert.equal(session.resume_working_directory, "/workspace/codex-resume-reuse");
    assert.equal(session.resume_command, `cd /workspace/codex-resume-reuse && codex resume ${sourceSessionId}`);
    assert.equal(session.resume_command_confidence, 1);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] stale previous parser diagnostics are not reused after parser version changes", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-parser-version-reuse-"));

  try {
    const codexDir = path.join(tempRoot, "codex-parser-version-reuse");
    await mkdir(codexDir, { recursive: true });
    const sessionPath = path.join(codexDir, "rollout-2026-03-09T00-00-00-event-reparse.jsonl");

    await writeFile(
      sessionPath,
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-parser-version-session", cwd: "/workspace/codex-parser-version", model: "gpt-5.2" },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "event_msg",
          payload: {
            type: "user_message",
            message: "Reparse clean Codex event messages after parser upgrade.",
          },
        },
        {
          timestamp: "2026-03-09T01:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "agent_message",
            message: "This is now a supported event message.",
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );
    const oldDate = new Date("2020-01-01T00:00:00.000Z");
    await utimes(sessionPath, oldDate, oldDate);

    const source = createSourceDefinition("src-codex-parser-version-reuse", "codex", codexDir);
    const firstPayload = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources[0];
    assert.ok(firstPayload);
    assert.equal(
      firstPayload.loss_audits.some((audit) => audit.diagnostic_code === "codex_unhandled_record_type"),
      false,
    );

    const stalePayload = JSON.parse(JSON.stringify(firstPayload)) as SourceSyncPayload;
    for (const stageRun of stalePayload.stage_runs) {
      stageRun.parser_version = "codex-parser@2026-03-11.1";
    }
    stalePayload.loss_audits.push({
      id: "loss-audit:stale-codex-unhandled-record-type",
      source_id: source.id,
      stage_run_id: "stage-run:stale-parse-source-fragments",
      stage_kind: "parse_source_fragments",
      diagnostic_code: "codex_unhandled_record_type",
      severity: "warning",
      scope_ref: firstPayload.records[1]?.id ?? firstPayload.records[0]?.id ?? "record:stale",
      session_ref: firstPayload.sessions[0]?.id,
      blob_ref: firstPayload.blobs[0]?.id,
      record_ref: firstPayload.records[1]?.id ?? firstPayload.records[0]?.id,
      source_format_profile_id: "codex:jsonl:v1",
      loss_kind: "unknown_fragment",
      detail: "Stale diagnostic from an older Codex parser.",
      created_at: "2026-03-09T01:00:03.000Z",
    });

    const progressStages: string[] = [];
    const reparsedPayload = (await runSourceProbe({
      source_ids: [source.id],
      changed_since: "1h",
      previous_payloads: { [source.id]: stalePayload },
      on_progress: (event) => progressStages.push(event.stage),
    }, [source])).sources[0];

    assert.ok(reparsedPayload);
    assert.equal(progressStages.includes("file_skip"), false, "old parser payload should not reuse unchanged file");
    assert.equal(progressStages.includes("file_parse_done"), true, "old parser payload should be parsed with current semantics");
    assert.equal(
      reparsedPayload.loss_audits.some((audit) => audit.diagnostic_code === "codex_unhandled_record_type"),
      false,
    );
    assert.equal(reparsedPayload.turns.length, 1);
    assert.equal(reparsedPayload.contexts[0]?.assistant_replies[0]?.content, "This is now a supported event message.");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] root history jsonl stays out of default capture when scanning the source root", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-source-adapters-"));

  try {
    const sources = await seedSupportedSourceFixtures(tempRoot);
    const codexSource = sources.find((source) => source.platform === "codex");
    assert.ok(codexSource);

    const result = await runSourceProbe({ source_ids: [codexSource.id] }, [codexSource]);
    const payload = result.sources[0];
    assert.ok(payload);
    assert.equal(payload.source.sync_status, "healthy");
    assert.equal(payload.blobs.some((blob) => path.basename(blob.origin_path) === "session.jsonl"), false);
    assert.equal(payload.sessions.length, 1);
    assert.equal(payload.turns.length, 1);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[codex] accounting preserves all independent calls through an append refresh", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-accounting-"));
  try {
    const fixture = path.join(getRepoMockDataRoot(), "fixtures/codex-accounting/accounting.jsonl");
    const rows = (await readFile(fixture, "utf8")).trim().split("\n");
    const file = path.join(root, "accounting.jsonl");
    await writeFile(file, rows.slice(0, 8).join("\n") + "\n");
    const source = createSourceDefinition("src-codex-accounting", "codex", root);
    const before = (await runSourceProbe({}, [source])).sources[0]!;
    assert.equal(before.turns[0]!.context_summary.total_tokens, 213);
    await appendFile(file, rows.slice(8).join("\n") + "\n");
    const nextTime = new Date("2030-01-01T00:00:00Z");
    await utimes(file, nextTime, nextTime);
    const refreshed = (await runSourceProbe({ previous_payloads: { [source.id]: before } }, [source])).sources[0]!;
    const fresh = (await runSourceProbe({}, [source])).sources[0]!;
    assert.equal(refreshed.turns[0]!.context_summary.total_tokens, 201388);
    assert.deepEqual(refreshed.sessions[0]!.usage_events, fresh.sessions[0]!.usage_events);
    assert.equal(fresh.sessions[0]!.usage_events!.length, 7);
    assert.equal(fresh.loss_audits.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[codex] default discovery includes archived history and explicit sessions roots keep their scope", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-archive-"));
  try {
    const { getDefaultSourcesForHost } = await import("../index.js");
    const home = path.join(root, ".codex");
    const active = path.join(home, "sessions");
    const archived = path.join(home, "archived_sessions");
    await mkdir(active, { recursive: true });
    await mkdir(archived);
    await writeFile(path.join(active, "a.jsonl"), await readFile(path.join(getRepoMockDataRoot(), "fixtures/codex-accounting/accounting.jsonl")));
    await writeFile(path.join(archived, "b.jsonl"), await readFile(path.join(getRepoMockDataRoot(), "fixtures/codex-accounting/no-user.jsonl")));
    await writeFile(path.join(archived, "a.jsonl"), await readFile(path.join(active, "a.jsonl")));
    const source = getDefaultSourcesForHost({ homeDir: root }).find(source => source.platform === "codex")!;
    const all = (await runSourceProbe({}, [source])).sources[0]!;
    assert.equal(all.sessions.length, 2);
    assert.equal(all.sessions.flatMap(session => session.usage_events ?? []).reduce((sum, event) => sum + (event.token_usage.total_tokens ?? 0), 0), 201410);
    const scoped = (await runSourceProbe({}, [{ ...source, base_dir: active }])).sources[0]!;
    assert.equal(scoped.sessions.length, 1);
    assert.equal(scoped.sessions[0]!.source_session_id, "codex-accounting");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[codex] counter resets, repeated totals and completed compactions preserve independent billing", async () => {
  const cases = JSON.parse(await readFile(path.join(getRepoMockDataRoot(), "fixtures/codex-counter-cases.json"), "utf8")) as Array<{ name: string; records: unknown[]; tokens: number; turn_tokens?: number }>;
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-counters-"));
  try {
    const file = path.join(root, "rollout.jsonl");
    const source = createSourceDefinition("src-codex-counter-cases", "codex", root);
    for (const scenario of cases) {
      await writeFile(file, scenario.records.map(record => JSON.stringify(record)).join("\n") + "\n");
      const payload = (await runSourceProbe({}, [source])).sources[0]!;
      const total = payload.sessions.flatMap(session => session.usage_events ?? [])
        .reduce((sum, event) => sum + (event.token_usage.total_tokens ?? 0), 0);
      assert.equal(total, scenario.tokens, scenario.name);
      assert.equal(payload.turns.reduce((sum, turn) => sum + (turn.context_summary.total_tokens ?? 0), 0), scenario.turn_tokens ?? scenario.tokens, `${scenario.name}: turn totals`);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[codex] handles out-of-order request revisions, compacted pairing, model-less turn_context, and packed zst decode budget", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-regressions-"));
  try {
    const file = path.join(root, "rollout-edge.jsonl");
    const records = [
      { timestamp: "2026-12-01T00:00:00.000Z", type: "session_meta", payload: { id: "codex-edge", cwd: "/w" } },
      { timestamp: "2026-12-01T00:00:01.000Z", type: "turn_context", payload: { turn_id: "turn-alpha" } },
      { timestamp: "2026-12-01T00:00:02.000Z", type: "event_msg", payload: { type: "user_message", message: "Check edge pairing." } },
      // Same checkpoint updated with higher token total, then compacted before exact token_usage_record arrives.
      { timestamp: "2026-12-01T00:00:03.000Z", type: "event_msg", payload: { type: "token_count", info: {
        last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, total_tokens: 15 },
        total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, total_tokens: 15 },
      } } },
      { timestamp: "2026-12-01T00:00:03.000Z", type: "event_msg", payload: { type: "token_count", info: {
        last_token_usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 10, total_tokens: 30 },
        total_token_usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 10, total_tokens: 30 },
      } } },
      { timestamp: "2026-12-01T00:00:04.000Z", type: "compacted", payload: { message: "compacted" } },
      // Exact cumulative match across compaction boundary carries model back onto the paired checkpoint.
      { timestamp: "2026-12-01T00:00:05.000Z", type: "token_usage_record", payload: {
        response_id: "req-1", model: "gpt-6.1-terra",
        usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 10, total_tokens: 30 },
        thread_token_usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 10, total_tokens: 30 },
      } },
      // Out-of-order revision for standalone req-2: newer timestamp arrives first, older revision second.
      { timestamp: "2026-12-01T00:00:09.000Z", type: "token_usage_record", payload: {
        response_id: "req-2", model: "gpt-6.2-sol",
        usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 10, total_tokens: 50 },
        thread_token_usage: { input_tokens: 70, cached_input_tokens: 0, output_tokens: 20, total_tokens: 90 },
      } },
      // An interim token_count matching the out-of-order older revision must still pair instead of double-counting.
      { timestamp: "2026-12-01T00:00:07.000Z", type: "event_msg", payload: { type: "token_count", info: {
        last_token_usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 5, total_tokens: 10 },
        total_token_usage: { input_tokens: 25, cached_input_tokens: 0, output_tokens: 15, total_tokens: 40 },
      } } },
      { timestamp: "2026-12-01T00:00:07.000Z", type: "token_usage_record", payload: {
        response_id: "req-2", model: "gpt-6.1-old",
        usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 5, total_tokens: 10 },
        thread_token_usage: { input_tokens: 25, cached_input_tokens: 0, output_tokens: 15, total_tokens: 40 },
      } },
    ];
    await writeFile(file, records.map(r => JSON.stringify(r)).join("\n") + "\n");
    const source = createSourceDefinition("src-codex-edge", "codex", root);
    const [payload] = (await runSourceProbe({}, [source])).sources;
    assert.ok(payload);
    // Model-less turn_context must still emit a turn_id metadata fragment.
    assert.ok(payload.fragments.some(f => f.payload.signal_kind === "turn_context" && f.payload.turn_id === "turn-alpha"));
    const events = payload.sessions[0]?.usage_events ?? [];
    assert.equal(events.length, 2);
    assert.deepEqual(events.map(e => [e.model, e.token_usage.total_tokens]), [
      ["gpt-6.1-terra", 30],
      ["gpt-6.2-sol", 50],
    ]);

    // Packed .jsonl.zst enforces cumulative decoded byte budget (guards against zstd bombs).
    const zstRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-zst-budget-"));
    try {
      const { zstdCompressSync } = await import("node:zlib");
      const { decodePackedRollout } = await import("./codex/packed-rollout.js");
      const { SourceReadBudgetExceededError } = await import("../index.js");
      const line = JSON.stringify({ timestamp: "2026-12-01T00:00:00.000Z", type: "event_msg", payload: { type: "user_message", message: "x".repeat(512) } });
      const raw = Buffer.from(Array.from({ length: 20 }, () => line).join("\n") + "\n");
      const compressed = zstdCompressSync(raw);
      // Direct stream decode rejects when maxDecodedBytes is exceeded.
      await assert.rejects(async () => {
        const stream = decodePackedRollout((async function* () { yield compressed; })(), { maxDecodedBytes: 2048 });
        for await (const _chunk of stream) {
          // consume
        }
      }, SourceReadBudgetExceededError);
      // Full probe skips the file safely under a stateless SourceReadBudget (matching live-runtime).
      await writeFile(path.join(zstRoot, "rollout-bomb.jsonl.zst"), compressed);
      const zstSource = createSourceDefinition("src-codex-zst", "codex", zstRoot);
      const [zstPayload] = (await runSourceProbe({
        read_budget: {
          admit(bytes: number, unit: string) {
            if (bytes > 2048) throw new SourceReadBudgetExceededError(unit, bytes, 2048);
          },
        },
      }, [zstSource])).sources;
      assert.equal(zstPayload?.sessions.length, 0);
      assert.ok((zstPayload?.loss_audits.length ?? 0) >= 1);

      // Concatenated multi-frame .jsonl.zst decodes every frame on Node 22 (no silent truncation after frame 1).
      const multiRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-multiframe-"));
      try {
        const frame1 = zstdCompressSync(Buffer.from(
          JSON.stringify({ timestamp: "2026-12-01T00:00:00.000Z", type: "session_meta", payload: { id: "codex-mf", cwd: "/w" } }) + "\n",
        ));
        const frame2 = zstdCompressSync(Buffer.from(
          JSON.stringify({ timestamp: "2026-12-01T00:00:01.000Z", type: "event_msg", payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 12, cached_input_tokens: 0, output_tokens: 8, total_tokens: 20 },
              total_token_usage: { input_tokens: 12, cached_input_tokens: 0, output_tokens: 8, total_tokens: 20 },
            },
          } }) + "\n",
        ));
        await writeFile(path.join(multiRoot, "rollout-mf.jsonl.zst"), Buffer.concat([frame1, frame2]));
        const mfSource = createSourceDefinition("src-codex-mf", "codex", multiRoot);
        const [mfPayload] = (await runSourceProbe({}, [mfSource])).sources;
        assert.equal(mfPayload?.sessions[0]?.source_session_id, "codex-mf");
        assert.equal(mfPayload?.sessions[0]?.usage_events?.[0]?.token_usage.total_tokens, 20);
      } finally {
        await rm(multiRoot, { recursive: true, force: true });
      }
    } finally {
      await rm(zstRoot, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("[codex] handles late-2026 response_item subtypes (additional_tools, configuration_update, compaction), input_image, and raw_response_completed without false loss audits", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-f3-"));
  try {
    const codexDir = path.join(root, "sessions");
    await mkdir(codexDir, { recursive: true });
    const fakeEncrypted = "E".repeat(4096);
    const fakeDataUri = `data:image/png;base64,${"A".repeat(2048)}`;
    await writeFile(
      path.join(codexDir, "rollout-2026-12-20T00-00-00-f3.jsonl"),
      [
        {
          timestamp: "2026-12-20T00:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-f3-session", cwd: "/workspace/f3", model: "gpt-5.4" },
        },
        {
          timestamp: "2026-12-20T00:00:01.000Z",
          type: "response_item",
          payload: { type: "additional_tools", id: "at_1", role: "developer", tools: [{ name: "mcp_a" }, { name: "mcp_b" }] },
        },
        {
          timestamp: "2026-12-20T00:00:02.000Z",
          type: "response_item",
          payload: { type: "configuration_update", reasoning: { effort: "disabled" }, model: "gpt-5.5" },
        },
        {
          timestamp: "2026-12-20T00:00:03.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "Check this screenshot." },
              { type: "input_image", image_url: fakeDataUri, detail: "high" },
            ],
          },
        },
        {
          timestamp: "2026-12-20T00:00:04.000Z",
          type: "response_item",
          payload: {
            type: "compaction",
            id: "cmp_1",
            encrypted_content: fakeEncrypted,
            internal_chat_message_metadata_passthrough: { turn_id: "turn-cmp-1" },
          },
        },
        {
          timestamp: "2026-12-20T00:00:05.000Z",
          type: "token_usage_record",
          payload: {
            response_id: "resp_guard_1",
            model: "gpt-5.5",
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          },
        },
        {
          timestamp: "2026-12-20T00:00:05.010Z",
          type: "event_msg",
          payload: {
            type: "raw_response_completed",
            response_id: "resp_guard_1",
            guardian: { parent_turn_id: "turn-cmp-1", model: "codex-auto-review", incomplete_error: false },
            token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          },
        },
        {
          timestamp: "2026-12-20T00:00:06.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Reviewed screenshot." }],
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
      "utf8",
    );

    const source = createSourceDefinition("src-codex-f3", "codex", codexDir);
    const [payload] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
    assert.ok(payload);
    assert.equal(payload.loss_audits.length, 0, `expected 0 loss audits, got ${JSON.stringify(payload.loss_audits)}`);
    assert.equal(payload.turns.length, 1);

    const additionalTools = payload.fragments.find((f) => f.payload.signal_kind === "additional_tools");
    assert.equal(additionalTools?.payload.tool_count, 2);

    const configUpdate = payload.fragments.find((f) => f.payload.signal_kind === "configuration_update");
    assert.equal(configUpdate?.payload.reasoning_effort, "disabled");
    assert.equal(payload.sessions[0]?.model, "gpt-5.5");

    const imgFrag = payload.fragments.find((f) => f.payload.signal_kind === "input_image");
    assert.equal(imgFrag?.payload.image_url_present, true);
    assert.equal(imgFrag?.payload.image_url_is_data_uri, true);
    assert.equal(imgFrag?.payload.image_url_bytes, fakeDataUri.length);
    assert.equal(JSON.stringify(imgFrag?.payload).includes(fakeDataUri), false);

    const compactionFrag = payload.fragments.find((f) => f.payload.source_event_type === "response_item.compaction");
    assert.equal(compactionFrag?.payload.signal_kind, "context_compacted");
    assert.equal(compactionFrag?.payload.turn_id, "turn-cmp-1");
    assert.equal(compactionFrag?.payload.encrypted_content_bytes, fakeEncrypted.length);
    assert.equal(JSON.stringify(compactionFrag?.payload).includes(fakeEncrypted), false);

    // raw_response_completed must not double-count token_usage_record usage.
    const events = payload.sessions[0]?.usage_events ?? [];
    assert.equal(events.length, 1);
    assert.equal(events[0]?.token_usage.total_tokens, 120);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("[codex] retained_contributor_origin_paths merges previous contributors without re-stating and enforces non-metadataOnly", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-retained-"));
  try {
    const codexDir = path.join(root, "sessions");
    await mkdir(codexDir, { recursive: true });
    const fileA = path.join(codexDir, "rollout-2026-12-20T00-00-00-part1.jsonl");
    const fileB = path.join(codexDir, "rollout-2026-12-20T00-01-00-part2.jsonl");
    await writeFile(
      fileA,
      [
        { timestamp: "2026-12-20T00:00:00.000Z", type: "session_meta", payload: { id: "codex-shared", cwd: "/w/shared" } },
        { timestamp: "2026-12-20T00:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "Turn from part 1" } },
        { timestamp: "2026-12-20T00:00:02.000Z", type: "event_msg", payload: { type: "agent_message", message: "Reply to part 1" } },
      ].map((l) => JSON.stringify(l)).join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      fileB,
      [
        { timestamp: "2026-12-20T00:01:00.000Z", type: "session_meta", payload: { id: "codex-shared", cwd: "/w/shared" } },
        { timestamp: "2026-12-20T00:01:01.000Z", type: "event_msg", payload: { type: "user_message", message: "Turn from part 2" } },
        { timestamp: "2026-12-20T00:01:02.000Z", type: "event_msg", payload: { type: "agent_message", message: "Reply to part 2" } },
      ].map((l) => JSON.stringify(l)).join("\n") + "\n",
      "utf8",
    );

    const source = createSourceDefinition("src-codex-retained", "codex", codexDir);
    const [initial] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
    assert.ok(initial);
    assert.equal(initial.turns.length, 2);

    // Delete fileA on disk; sync only fileB while retaining fileA from previous_payloads.
    await rm(fileA);
    const [merged] = (
      await runSourceProbe(
        {
          source_ids: [source.id],
          source_file_paths: { [source.id]: [fileB] },
          previous_payloads: { [source.id]: initial },
          retained_contributor_origin_paths: { [source.id]: [fileA] },
        },
        [source],
      )
    ).sources;
    assert.ok(merged);
    assert.equal(merged.turns.length, 2);
    assert.ok(merged.turns.some((t) => t.canonical_text.includes("Turn from part 1")));
    assert.ok(merged.turns.some((t) => t.canonical_text.includes("Turn from part 2")));

    // Missing or metadata-only retained contributor fails loudly.
    await assert.rejects(
      () =>
        runSourceProbe(
          {
            source_ids: [source.id],
            source_file_paths: { [source.id]: [fileB] },
            previous_payloads: { [source.id]: { ...initial, records: [], fragments: [], atoms: [], edges: [], sessions: [] } },
            retained_contributor_origin_paths: { [source.id]: [fileA] },
          },
          [source],
        ),
      /Required retained session contributor unavailable/u,
    );

    // Stripped raw_text_retained === false payload is rejected when caller requests retained raw records (default).
    const strippedInitial: SourceSyncPayload = {
      ...initial,
      records: initial.records.map((record) => ({ ...record, raw_json: "", raw_text_retained: false })),
    };
    await assert.rejects(
      () =>
        runSourceProbe(
          {
            source_ids: [source.id],
            source_file_paths: { [source.id]: [fileB] },
            previous_payloads: { [source.id]: strippedInitial },
            retained_contributor_origin_paths: { [source.id]: [fileA] },
          },
          [source],
        ),
      /Required retained session contributor unavailable/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("[codex] incremental reuse preserves genuinely empty JSONL blobs and records_missing audits while skipping true metadata-only placeholders", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-codex-empty-reuse-"));
  try {
    const codexDir = path.join(root, "sessions");
    await mkdir(codexDir, { recursive: true });
    const validFile = path.join(codexDir, "rollout-2026-12-20T00-00-00-valid.jsonl");
    const emptyFile = path.join(codexDir, "rollout-2026-12-20T00-01-00-empty.jsonl");
    await writeFile(
      validFile,
      [
        { timestamp: "2026-12-20T00:00:00.000Z", type: "session_meta", payload: { id: "codex-valid-mixed", cwd: "/w/mixed" } },
        { timestamp: "2026-12-20T00:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "Mixed dir turn" } },
        { timestamp: "2026-12-20T00:00:02.000Z", type: "event_msg", payload: { type: "agent_message", message: "Mixed dir reply" } },
      ].map((l) => JSON.stringify(l)).join("\n") + "\n",
      "utf8",
    );
    await writeFile(emptyFile, "", "utf8");

    const source = createSourceDefinition("src-codex-empty-reuse", "codex", codexDir);
    const [initial] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
    assert.ok(initial);
    assert.equal(initial.turns.length, 1);
    const initialEmptyBlob = initial.blobs.find((b) => path.normalize(b.origin_path) === path.normalize(emptyFile));
    assert.ok(initialEmptyBlob, "initial scan must record empty.jsonl blob");
    assert.ok(
      initial.loss_audits.some((a) => a.blob_ref === initialEmptyBlob.id && a.diagnostic_code === "records_missing"),
      "initial scan must emit records_missing loss audit for empty.jsonl",
    );

    // 1) Stat-hit incremental re-scan must keep empty.jsonl blob and records_missing audit.
    const [statReused] = (
      await runSourceProbe({ source_ids: [source.id], previous_payloads: { [source.id]: initial } }, [source])
    ).sources;
    assert.ok(statReused);
    assert.equal(statReused.turns.length, 1);
    assert.ok(
      statReused.blobs.some((b) => path.normalize(b.origin_path) === path.normalize(emptyFile)),
      "stat-hit reuse must preserve genuinely empty.jsonl blob",
    );
    assert.ok(
      statReused.loss_audits.some((a) => a.diagnostic_code === "records_missing"),
      "stat-hit reuse must preserve records_missing loss audit",
    );

    // 2) Touch mtime so stat-hit misses and checksum-hit runs; must still preserve empty.jsonl blob and audit.
    const bumped = new Date(Date.now() + 5_000);
    await utimes(emptyFile, bumped, bumped);
    const [checksumReused] = (
      await runSourceProbe({ source_ids: [source.id], previous_payloads: { [source.id]: initial } }, [source])
    ).sources;
    assert.ok(checksumReused);
    assert.equal(checksumReused.turns.length, 1);
    assert.ok(
      checksumReused.blobs.some((b) => path.normalize(b.origin_path) === path.normalize(emptyFile)),
      "checksum-hit reuse must preserve genuinely empty.jsonl blob",
    );
    assert.ok(
      checksumReused.loss_audits.some((a) => a.diagnostic_code === "records_missing"),
      "checksum-hit reuse must preserve records_missing loss audit",
    );

    // 3) True metadata-only placeholder (no records/fragments/atoms/sessions/loss_audits) still skips cleanly on stat-hit.
    const metadataOnlyPrevious: SourceSyncPayload = {
      ...initial,
      blobs: initial.blobs.filter((b) => path.normalize(b.origin_path) === path.normalize(validFile)),
      records: [],
      fragments: [],
      atoms: [],
      edges: [],
      candidates: [],
      sessions: [],
      turns: [],
      contexts: [],
      loss_audits: [],
    };
    const [metaSkipped] = (
      await runSourceProbe(
        {
          source_ids: [source.id],
          source_file_paths: { [source.id]: [validFile] },
          previous_payloads: { [source.id]: metadataOnlyPrevious },
        },
        [source],
      )
    ).sources;
    assert.ok(metaSkipped);
    assert.equal(metaSkipped.blobs.length, 0);
    assert.equal(metaSkipped.turns.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
