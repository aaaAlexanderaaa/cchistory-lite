import { runSourceProbe } from "../probe-reference.test.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { 
  getRepoMockDataRoot, 
  createSourceDefinition, 
  seedSupportedSourceFixtures,
  seedClaudeInterruptedFixture
} from "../test-helpers.js";

test("runSourceProbe keeps Claude interruption markers as source metadata instead of turns", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-source-adapters-"));

  try {
    const source = await seedClaudeInterruptedFixture(tempRoot);
    const [payload] = (await runSourceProbe({ limit_files_per_source: 1 }, [source])).sources;

    assert.ok(payload);
    assert.equal(payload.source.platform, "claude_code");
    assert.equal(payload.turns.length, 1);
    assert.equal(payload.contexts.length, 1);
    assert.equal(payload.turns[0]?.canonical_text, "Ship the fix.");
    assert.ok(
      payload.atoms.some(
        (atom) =>
          atom.origin_kind === "source_meta" &&
          atom.content_kind === "text" &&
          atom.payload.text === "[Request interrupted by user]",
      ),
    );
    assert.ok(
      payload.loss_audits.some((audit) =>
        audit.detail.includes("Claude interruption marker preserved as source meta"),
      ),
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[claude] thinking content is hidden reasoning evidence instead of assistant reply text", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-claude-thinking-"));

  try {
    const claudeDir = path.join(tempRoot, "claude-thinking");
    await mkdir(claudeDir, { recursive: true });

    await writeFile(
      path.join(claudeDir, "conversation.jsonl"),
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "user",
          sessionId: "claude-thinking-session",
          cwd: "/workspace/claude-thinking",
          message: {
            role: "user",
            content: [{ type: "text", text: "Preserve Claude reasoning as hidden evidence." }],
          },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "assistant",
          sessionId: "claude-thinking-session",
          cwd: "/workspace/claude-thinking",
          message: {
            role: "assistant",
            model: "claude-opus-4-6",
            content: [
              { type: "thinking", thinking: "Private reasoning should not become visible assistant text.", signature: "sig-1" },
              { type: "thinking", thinking: "", signature: "sig-empty" },
              { type: "redacted_thinking", data: "opaque-redacted-reasoning" },
              { type: "text", text: "Only this answer should be visible." },
            ],
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-claude-thinking", "claude_code", claudeDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];

    assert.ok(payload);
    assert.equal(payload.turns.length, 1);
    const context = payload.contexts[0];
    assert.ok(context);
    assert.equal(context.assistant_replies.length, 1);
    assert.equal(context.assistant_replies[0]?.content, "Only this answer should be visible.");
    assert.equal(context.assistant_replies[0]?.content.includes("Private reasoning"), false);

    const reasoningFragments = payload.fragments.filter(
      (fragment) =>
        fragment.payload.signal_kind === "assistant_reasoning" ||
        fragment.payload.signal_kind === "reasoning_opaque",
    );
    assert.equal(reasoningFragments.length, 3);
    assert.ok(reasoningFragments.every((fragment) => fragment.fragment_kind === "unknown"));
    assert.equal(reasoningFragments.some((fragment) => fragment.payload.signature_present === true), true);
    assert.equal(reasoningFragments.some((fragment) => fragment.payload.text_bytes === 0), true);
    assert.equal(reasoningFragments.some((fragment) => fragment.payload.opaque_reasoning === true), true);
    assert.equal(
      payload.loss_audits.some((audit) => audit.diagnostic_code === "claude_unsupported_content_item"),
      false,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[claude] server_tool_use content becomes tool-call evidence without warning", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-claude-server-tool-"));

  try {
    const claudeDir = path.join(tempRoot, "claude-server-tool");
    await mkdir(claudeDir, { recursive: true });

    await writeFile(
      path.join(claudeDir, "conversation.jsonl"),
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "user",
          sessionId: "claude-server-tool-session",
          cwd: "/workspace/claude-server-tool",
          message: {
            role: "user",
            content: [{ type: "text", text: "Fetch the public project page." }],
          },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "assistant",
          sessionId: "claude-server-tool-session",
          cwd: "/workspace/claude-server-tool",
          message: {
            role: "assistant",
            model: "glm-5",
            content: [
              { type: "text", text: "I will fetch it." },
              {
                type: "server_tool_use",
                id: "server-tool-1",
                name: "webReader",
                input: { url: "https://example.com/project" },
              },
              {
                type: "tool_result",
                tool_use_id: "server-tool-1",
                content: "Fetched project page.",
              },
            ],
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-claude-server-tool", "claude_code", claudeDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];

    assert.ok(payload);
    assert.equal(payload.turns.length, 1);
    assert.equal(
      payload.loss_audits.some((audit) => audit.diagnostic_code === "claude_unsupported_content_item"),
      false,
    );
    const serverToolFragment = payload.fragments.find((fragment) =>
      fragment.fragment_kind === "tool_call" && fragment.payload.source_event_type === "server_tool_use"
    );
    assert.ok(serverToolFragment);
    assert.equal(serverToolFragment.payload.call_id, "server-tool-1");
    assert.equal(serverToolFragment.payload.tool_name, "webReader");

    const context = payload.contexts[0];
    assert.ok(context);
    const serverToolCall = context.tool_calls.find((toolCall) => toolCall.tool_name === "webReader");
    assert.ok(serverToolCall);
    assert.equal(serverToolCall.input.url, "https://example.com/project");
    assert.match(serverToolCall.output ?? "", /Fetched project page/u);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[claude] sidechain subagent fixtures stay as delegated evidence instead of canonical turns", async () => {
  const mockDataRoot = getRepoMockDataRoot();
  const baseDir = path.join(
    mockDataRoot,
    ".claude",
    "projects",
    "-Users-mock-user-workspace-chat-ui-kit",
    "cc1df109-4282-4321-8248-8bbcd471da78",
    "subagents",
  );
  const source = createSourceDefinition("src-claude-subagent-mock-data", "claude_code", baseDir);

  const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
  const payload = result.sources[0];
  assert.ok(payload);
  assert.equal(payload.source.sync_status, "healthy");
  assert.equal(payload.sessions.length, 1);
  assert.equal(payload.turns.length, 0);
  assert.equal(payload.contexts.length, 0);
  assert.equal(payload.sessions[0]?.turn_count, 0);
  assert.equal(payload.sessions[0]?.resume_command, undefined);
  assert.ok(payload.fragments.some((fragment) => fragment.fragment_kind === "session_relation"));
  assert.ok(
    payload.atoms.some(
      (atom) =>
        atom.origin_kind === "delegated_instruction" &&
        String(atom.payload.text ?? "").includes("Search the codebase for all timeout"),
    ),
  );
  assert.equal(payload.candidates.some((candidate) => candidate.candidate_kind === "turn"), false);
});

test("[claude] preserves source session UUID and resume command provenance", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-claude-resume-"));

  try {
    const claudeDir = path.join(tempRoot, ".claude", "projects", "-workspace-claude-resume");
    await mkdir(claudeDir, { recursive: true });
    const sourceSessionId = "9d77cfc2-1e2e-4fcb-a0f5-0013bd8cf101";

    const sessionPath = path.join(claudeDir, `${sourceSessionId}.jsonl`);
    const fixturePath = path.join(
      getRepoMockDataRoot(),
      "fixtures",
      "source-shapes",
      "claude",
      "ordinary-parent-uuid.jsonl",
    );
    await writeFile(
      sessionPath,
      await readFile(fixturePath),
      "utf8",
    );
    const oldDate = new Date("2020-01-01T00:00:00.000Z");
    await utimes(sessionPath, oldDate, oldDate);

    const source = createSourceDefinition("src-claude-resume", "claude_code", claudeDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];
    const session = payload?.sessions[0];

    assert.ok(session);
    assert.equal(session.id, `sess:claude_code:${sourceSessionId}`);
    assert.equal(session.source_session_id, sourceSessionId);
    assert.equal(session.resume_working_directory, "/workspace/claude-resume");
    assert.equal(session.resume_command, `cd /workspace/claude-resume && claude --resume ${sourceSessionId}`);
    assert.equal(session.resume_command_confidence, 1);
    assert.match(payload?.turns[0]?.path_text ?? "", /\/workspace\/claude-resume/u);

    const progressStages: string[] = [];
    const reusedPayload = (await runSourceProbe({
      source_ids: [source.id],
      changed_since: "1h",
      previous_payloads: { [source.id]: payload },
      on_progress: (event) => progressStages.push(event.stage),
    }, [source])).sources[0];
    const reusedSession = reusedPayload?.sessions[0];

    assert.ok(progressStages.includes("file_skip"), "unchanged old file should be reused");
    assert.ok(reusedSession);
    assert.equal(reusedSession.resume_working_directory, "/workspace/claude-resume");
    assert.equal(reusedSession.resume_command, `cd /workspace/claude-resume && claude --resume ${sourceSessionId}`);
    assert.equal(reusedSession.resume_command_confidence, 1);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[claude] local command envelopes do not anchor slash-command control noise", async () => {
  const mockDataRoot = getRepoMockDataRoot();
  const baseDir = path.join(
    mockDataRoot,
    ".claude",
    "projects",
    "-Users-mock-user-workspace-chat-ui-kit",
  );
  const source = createSourceDefinition("src-claude-local-command-mock-data", "claude_code", baseDir);

  const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
  const payload = result.sources[0];
  assert.ok(payload);

  const sessionTurns = payload.turns
    .filter((turn) => turn.session_id === "sess:claude_code:b98095d7-b7ee-4d23-9d4c-beb9725d1dc5")
    .sort((left, right) => left.submission_started_at.localeCompare(right.submission_started_at));
  const firstTurn = sessionTurns[0];
  assert.ok(firstTurn);
  assert.match(firstTurn.canonical_text, /Audit local-command wrapper handling/u);
  assert.doesNotMatch(firstTurn.canonical_text, /\/clear|<command-/u);
  assert.ok(
    firstTurn.user_messages.some(
      (message) => message.is_injected && message.raw_text.includes("<command-name>/clear</command-name>"),
    ),
  );
  assert.ok(
    firstTurn.user_messages.some(
      (message) => !message.is_injected && message.raw_text === "Audit local-command wrapper handling.",
    ),
  );
});


test("[claude] synthetic user-shaped messages do not produce user turns", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-claude-synthetic-"));

  try {
    const claudeDir = path.join(tempRoot, "claude-synthetic");
    await mkdir(claudeDir, { recursive: true });

    await writeFile(
      path.join(claudeDir, "conversation.jsonl"),
      [
        // Real user message
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "user",
          sessionId: "synth-test-session",
          cwd: "/workspace",
          message: { role: "user", content: [{ type: "text", text: "Fix the parser bug." }] },
        },
        // Assistant reply
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "assistant",
          sessionId: "synth-test-session",
          cwd: "/workspace",
          message: { role: "assistant", content: [{ type: "text", text: "On it." }] },
        },
        // Synthetic: task-notification (sub-agent callback)
        {
          timestamp: "2026-03-09T01:00:02.000Z",
          type: "user",
          sessionId: "synth-test-session",
          cwd: "/workspace",
          message: {
            role: "user",
            content: [{ type: "text", text: "<task-notification>\n<task-id>abc123</task-id>\n<status>completed</status>\n</task-notification>" }],
          },
        },
        // Assistant reply to synthetic
        {
          timestamp: "2026-03-09T01:00:03.000Z",
          type: "assistant",
          sessionId: "synth-test-session",
          cwd: "/workspace",
          message: { role: "assistant", content: [{ type: "text", text: "Sub-agent done." }] },
        },
        // Synthetic: continuation summary after compact
        {
          timestamp: "2026-03-09T01:00:04.000Z",
          type: "user",
          sessionId: "synth-test-session",
          cwd: "/workspace",
          message: {
            role: "user",
            content: [{
              type: "text",
              text: "This session is being continued from a previous conversation that ran out of context. Summary: we were fixing a bug.",
            }],
          },
        },
        // Assistant reply to continuation
        {
          timestamp: "2026-03-09T01:00:05.000Z",
          type: "assistant",
          sessionId: "synth-test-session",
          cwd: "/workspace",
          message: { role: "assistant", content: [{ type: "text", text: "Continuing from summary." }] },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-claude-synthetic", "claude_code", claudeDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];

    assert.ok(payload);
    assert.equal(payload.sessions.length, 1);
    // Only the real user message should produce a turn
    assert.equal(payload.turns.length, 1);
    assert.equal(payload.turns[0]?.canonical_text, "Fix the parser bug.");

    // Synthetic atoms should exist but marked as injected_user_shaped
    assert.ok(
      payload.atoms.some(
        (atom) =>
          atom.origin_kind === "injected_user_shaped" &&
          String(atom.payload.text ?? "").includes("<task-notification>"),
      ),
      "task-notification should be injected_user_shaped",
    );
    assert.ok(
      payload.atoms.some(
        (atom) =>
          atom.origin_kind === "injected_user_shaped" &&
          String(atom.payload.text ?? "").startsWith("This session is being continued"),
      ),
      "continuation summary should be injected_user_shaped",
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[claude] deriveSessionId groups subagent files under parent session", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-claude-session-id-"));

  try {
    const claudeDir = path.join(tempRoot, "claude-session-grouping");
    await mkdir(claudeDir, { recursive: true });

    // Simulate a subagent file that has sessionId in the content
    // but a filename that is NOT the session UUID
    await writeFile(
      path.join(claudeDir, "agent-a4bcc77.jsonl"),
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "user",
          sessionId: "parent-session-uuid",
          cwd: "/workspace",
          message: { role: "user", content: [{ type: "text", text: "Sub-agent task." }] },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "assistant",
          sessionId: "parent-session-uuid",
          cwd: "/workspace",
          message: { role: "assistant", content: [{ type: "text", text: "Working on it." }] },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const source = createSourceDefinition("src-claude-session-grouping", "claude_code", claudeDir);
    const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
    const payload = result.sources[0];

    assert.ok(payload);
    assert.equal(payload.sessions.length, 1);
    // Session ID should use sessionId from content, not filename
    assert.equal(payload.sessions[0]?.id, "sess:claude_code:parent-session-uuid");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[claude] root history jsonl stays out of default capture when scanning the source root", async () => {
  const mockDataRoot = getRepoMockDataRoot();
  const baseDir = path.join(mockDataRoot, ".claude");
  const source = createSourceDefinition("src-claude-root-mock-data", "claude_code", baseDir);

  const result = await runSourceProbe({ source_ids: [source.id] }, [source]);
  const payload = result.sources[0];
  assert.ok(payload);
  assert.equal(payload.source.sync_status, "healthy");
  assert.equal(payload.blobs.some((blob) => path.basename(blob.origin_path) === "history.jsonl"), false);
  assert.ok(payload.sessions.length >= 2);
  assert.ok(payload.turns.every((turn) => !turn.canonical_text.startsWith("/")));
});

test("[claude] duplicate (message.id, requestId) prefers nonzero 1h cache write tokens over 0", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-claude-1h-dedup-"));
  try {
    const file = path.join(tempRoot, "sess-1h.jsonl");
    await writeFile(file, [
      {
        timestamp: "2026-03-09T01:00:00.000Z",
        type: "user",
        sessionId: "sess-1h",
        cwd: "/workspace",
        message: { role: "user", content: [{ type: "text", text: "Check 1h dedup." }] },
      },
      {
        timestamp: "2026-03-09T01:00:01.000Z",
        type: "assistant",
        sessionId: "sess-1h",
        requestId: "req-1h",
        cwd: "/workspace",
        message: {
          id: "msg-1h",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "Part 1" }],
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 0 },
          },
        },
      },
      {
        timestamp: "2026-03-09T01:00:02.000Z",
        type: "assistant",
        sessionId: "sess-1h",
        requestId: "req-1h",
        cwd: "/workspace",
        message: {
          id: "msg-1h",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "Part 2" }],
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 400 },
          },
        },
      },
    ].map(line => JSON.stringify(line)).join("\n") + "\n");
    const source = createSourceDefinition("src-claude-1h", "claude_code", tempRoot);
    const [payload] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
    const events = payload?.sessions[0]?.usage_events ?? [];
    assert.equal(events.length, 1);
    assert.equal(events[0]?.token_usage.cache_creation_1h_input_tokens, 400);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("[claude] retained_contributor_origin_paths skips observed and duplicate paths without duplicating replies or dropping tokens", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-claude-retained-dedup-"));
  try {
    const fileA = path.join(tempRoot, "part1.jsonl");
    const fileB = path.join(tempRoot, "part2.jsonl");
    await writeFile(
      fileA,
      [
        {
          timestamp: "2026-03-09T01:00:00.000Z",
          type: "user",
          sessionId: "sess-claude-shared",
          cwd: "/workspace",
          message: { role: "user", content: [{ type: "text", text: "Prompt from part 1" }] },
        },
        {
          timestamp: "2026-03-09T01:00:01.000Z",
          type: "assistant",
          sessionId: "sess-claude-shared",
          requestId: "req-part-1",
          cwd: "/workspace",
          message: {
            id: "msg-part-1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Reply from part 1" }],
            usage: { input_tokens: 120, output_tokens: 30 },
          },
        },
      ].map((line) => JSON.stringify(line)).join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      fileB,
      [
        {
          timestamp: "2026-03-09T01:05:00.000Z",
          type: "user",
          sessionId: "sess-claude-shared",
          cwd: "/workspace",
          message: { role: "user", content: [{ type: "text", text: "Prompt from part 2" }] },
        },
        {
          timestamp: "2026-03-09T01:05:01.000Z",
          type: "assistant",
          sessionId: "sess-claude-shared",
          requestId: "req-part-2",
          cwd: "/workspace",
          message: {
            id: "msg-part-2",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Reply from part 2" }],
            usage: { input_tokens: 200, output_tokens: 50 },
          },
        },
      ].map((line) => JSON.stringify(line)).join("\n") + "\n",
      "utf8",
    );

    const source = createSourceDefinition("src-claude-retained-dedup", "claude_code", tempRoot);
    const [initial] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
    assert.ok(initial);
    assert.equal(initial.turns.length, 2);
    assert.equal(initial.contexts[0]?.assistant_replies.length, 1);
    assert.equal(initial.turns[0]?.context_summary.token_usage?.input_tokens, 120);

    // 1) Overlapping live source_file_paths + duplicated retained_contributor_origin_paths
    const [overlapped] = (
      await runSourceProbe(
        {
          source_ids: [source.id],
          source_file_paths: { [source.id]: [fileA, fileB] },
          previous_payloads: { [source.id]: initial },
          retained_contributor_origin_paths: { [source.id]: [fileA, path.join(tempRoot, ".", "part1.jsonl")] },
        },
        [source],
      )
    ).sources;
    assert.ok(overlapped);
    assert.equal(overlapped.turns.length, 2);
    const overlappedPart1Turn = overlapped.turns.find((t) => t.canonical_text.includes("part 1"));
    const overlappedPart1Ctx = overlapped.contexts.find((c) => c.turn_id === overlappedPart1Turn?.id);
    assert.equal(overlappedPart1Ctx?.assistant_replies.length, 1);
    assert.equal(overlappedPart1Turn?.context_summary.token_usage?.input_tokens, 120);
    assert.equal(overlappedPart1Turn?.context_summary.token_usage?.output_tokens, 30);

    // 2) Deleted fileA retained via duplicate non-normalized retained_contributor_origin_paths
    await rm(fileA);
    const [dedupedRetained] = (
      await runSourceProbe(
        {
          source_ids: [source.id],
          source_file_paths: { [source.id]: [fileB] },
          previous_payloads: { [source.id]: initial },
          retained_contributor_origin_paths: { [source.id]: [fileA, path.join(tempRoot, ".", "part1.jsonl")] },
        },
        [source],
      )
    ).sources;
    assert.ok(dedupedRetained);
    assert.equal(dedupedRetained.turns.length, 2);
    const retainedPart1Turn = dedupedRetained.turns.find((t) => t.canonical_text.includes("part 1"));
    const retainedPart1Ctx = dedupedRetained.contexts.find((c) => c.turn_id === retainedPart1Turn?.id);
    assert.equal(retainedPart1Ctx?.assistant_replies.length, 1);
    assert.equal(retainedPart1Turn?.context_summary.token_usage?.input_tokens, 120);
    assert.equal(retainedPart1Turn?.context_summary.token_usage?.output_tokens, 30);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
