import { runSourceProbe } from "../probe-reference.test.js";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createSourceDefinition, getRepoMockDataRoot } from "../test-helpers.js";

test("runSourceProbe ingests CodeBuddy transcript JSONL while keeping skipRun echoes and empty siblings out of turns", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-source-adapters-"));

  try {
    const codebuddyDir = path.join(tempRoot, "codebuddy");
    await mkdir(codebuddyDir, { recursive: true });
    await writeFile(
      path.join(codebuddyDir, "transcript.jsonl"),
      [
        {
          timestamp: "2026-03-09T05:00:00.000Z",
          type: "user",
          message: "How do I continue with CodeBuddy?",
        },
        {
          timestamp: "2026-03-09T05:00:01.000Z",
          type: "assistant",
          message: "Start with the codebuddy harness.",
        },
        {
          timestamp: "2026-03-09T05:00:02.000Z",
          type: "skip_run",
          command: "echo 'skipping'",
        },
        {
          timestamp: "2026-03-09T05:00:03.000Z",
          type: "user",
          message: "",
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
      "utf8",
    );

    const [payload] = (await runSourceProbe(
      { source_ids: ["src-codebuddy"] },
      [createSourceDefinition("src-codebuddy", "codebuddy", codebuddyDir)],
    )).sources;

    assert.ok(payload);
    assert.equal(payload.sessions.length, 1);
    assert.equal(payload.turns.length, 1);
    assert.equal(payload.turns[0]?.canonical_text, "How do I continue with CodeBuddy?");
    
    const skipRunAudit = payload.loss_audits.find((audit) => audit.diagnostic_code === "codebuddy_skiprun_command_echo");
    assert.ok(skipRunAudit);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("CodeBuddy retains the final counters of each provider response including tool-only calls", async () => {
  const root = path.join(getRepoMockDataRoot(), "fixtures", "codebuddy-usage");
  const source = createSourceDefinition("src-codebuddy", "codebuddy", root);
  const [payload] = (await runSourceProbe({}, [source])).sources;
  const events = payload?.sessions[0]?.usage_events ?? [];
  assert.deepEqual(events.map(event => [event.model, event.token_usage.input_tokens, event.token_usage.total_tokens]),
    [["mock-a", 40, 110], ["mock-b", 28, 42]]);
  assert.equal(payload?.turns[0]?.context_summary.total_tokens, 152);
});

test("CodeBuddy keeps Anthropic exclusive input_tokens, 1h cache writes, and snake_case providerData cache reads", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-codebuddy-anthropic-"));
  try {
    await writeFile(
      path.join(tempRoot, "transcript.jsonl"),
      [
        { timestamp: "2026-03-09T05:00:00.000Z", type: "user", message: "Inspect anthropic usage." },
        {
          timestamp: "2026-03-09T05:00:01.000Z",
          type: "assistant",
          message: {
            id: "msg-anth",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Done." }],
            usage: {
              input_tokens: 120,
              cache_read_input_tokens: 800,
              cache_creation_input_tokens: 300,
              cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
              output_tokens: 50,
            },
          },
        },
        {
          timestamp: "2026-03-09T05:00:02.000Z",
          type: "assistant",
          providerData: {
            responseId: "resp-snake",
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 60,
              cache_read_input_tokens: 400,
              output_tokens: 25,
            },
          },
          message: { role: "assistant", content: [{ type: "text", text: "Follow-up." }] },
        },
      ].map(line => JSON.stringify(line)).join("\n"),
      "utf8",
    );
    const source = createSourceDefinition("src-codebuddy-anth", "codebuddy", tempRoot);
    const [payload] = (await runSourceProbe({}, [source])).sources;
    const events = payload?.sessions[0]?.usage_events ?? [];
    assert.equal(events.length, 2);
    assert.equal(events[0]?.token_usage.input_tokens, 120);
    assert.equal(events[0]?.token_usage.cache_read_input_tokens, 800);
    assert.equal(events[0]?.token_usage.cache_creation_input_tokens, 300);
    assert.equal(events[0]?.token_usage.cache_creation_1h_input_tokens, 200);
    assert.equal(events[0]?.token_usage.output_tokens, 50);
    assert.equal(events[0]?.token_usage.total_tokens, 1270);
    assert.equal(events[1]?.token_usage.input_tokens, 60);
    assert.equal(events[1]?.token_usage.cache_read_input_tokens, 400);
    assert.equal(events[1]?.token_usage.total_tokens, 485);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
