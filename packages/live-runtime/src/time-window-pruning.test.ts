import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { scanLiteHistory } from "./index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const mockDataRoot = path.join(repoRoot, "mock_data");

const matrixSourceRoots = [
  ["codex", ".codex/sessions"],
  ["claude_code", ".claude/projects"],
  ["factory_droid", ".factory/sessions"],
  ["amp", ".local/share/amp/threads"],
  ["cursor", ".cursor/chats"],
  ["antigravity", "fixtures/antigravity-sqlite"],
  ["gemini", ".gemini"],
  ["openclaw", ".openclaw/agents"],
  ["opencode", ".local/share/opencode/storage"],
  ["codebuddy", ".codebuddy"],
  ["lobechat", "fixtures/lobechat-pglite"],
  ["accio", "fixtures/accio-multi-agent/agents"],
  ["zcode", "fixtures/zcode"],
  ["kimi", "fixtures/kimi"],
  ["cursor_agent", "fixtures/cursor-agent"],
  ["grok", "fixtures/grok-cli"],
  ["grok_bot", "fixtures/grok-bot"],
  ["deepseek_harness", ".deepseek-harness/sessions"],
  ["hermes", "fixtures/hermes"],
  ["pi", ".pi/agent/sessions"],
  ["oh_my_pi", ".omp/agent/sessions"],
  ["cline", "fixtures/cline"],
  ["roo_code", "fixtures/roo-code"],
] as const;

test("D1 parity: contextMode none (summary_only and evidence_only) matches full across all 23 adapters", async () => {
  const sourceRoots = matrixSourceRoots.map(([sourceRef, rel]) => ({
    sourceRef,
    baseDir: path.join(mockDataRoot, rel),
  }));
  const sourceRefs = matrixSourceRoots.map(([sourceRef]) => sourceRef);

  const [full, summaryOnly, evidenceOnly] = await Promise.all([
    scanLiteHistory({
      homeDir: mockDataRoot,
      sourceRefs,
      sourceRoots,
      safeMode: true,
      contextMode: "full",
      retainConversationEvidence: true,
      scanGuard: { profile: "full", bypass: true },
    }),
    scanLiteHistory({
      homeDir: mockDataRoot,
      sourceRefs,
      sourceRoots,
      safeMode: true,
      contextMode: "none",
      retainConversationEvidence: false,
      scanGuard: { profile: "light", bypass: true },
    }),
    scanLiteHistory({
      homeDir: mockDataRoot,
      sourceRefs,
      sourceRoots,
      safeMode: true,
      contextMode: "none",
      retainConversationEvidence: true,
      scanGuard: { profile: "light", bypass: true },
    }),
  ]);

  assert.equal(summaryOnly.data.contexts.length, 0);
  assert.equal(evidenceOnly.data.contexts.length, 0);
  assert.deepEqual(summaryOnly.projectionIssues, []);
  assert.deepEqual(evidenceOnly.projectionIssues, []);

  // Normalize scan-time fallback timestamps (e.g. timestamp-less CodeBuddy fixture records)
  // and `generated_at` when comparing two separate wall-clock scans.
  const stripWallClock = <T>(value: T): T =>
    JSON.parse(
      JSON.stringify(value, (key, val) => {
        if (key === "generated_at") return "<ts>";
        if (typeof val === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(val)) {
          const parsedMs = Date.parse(val);
          if (Math.abs(Date.now() - parsedMs) < 60_000) return "<scan-now>";
        }
        return val;
      }),
    ) as T;

  const byId = <T extends { id?: string; project_id?: string; session_ref?: string; message_id?: string }>(items: readonly T[]): T[] =>
    [...items].sort((a, b) =>
      String(a.id ?? a.project_id ?? a.session_ref ?? a.message_id ?? "").localeCompare(
        String(b.id ?? b.project_id ?? b.session_ref ?? b.message_id ?? ""),
      ),
    );

  assert.deepEqual(byId(stripWallClock(summaryOnly.data.sessions)), byId(stripWallClock(full.data.sessions)));
  assert.deepEqual(byId(stripWallClock(summaryOnly.data.turns)), byId(stripWallClock(full.data.turns)));
  assert.deepEqual(byId(stripWallClock(summaryOnly.data.projects)), byId(stripWallClock(full.data.projects)));
  assert.deepEqual(byId(stripWallClock(summaryOnly.data.related_work)), byId(stripWallClock(full.data.related_work)));
  assert.deepEqual(byId(stripWallClock(summaryOnly.data.session_contributions)), byId(stripWallClock(full.data.session_contributions)));
  assert.deepEqual(byId(stripWallClock(summaryOnly.data.delegated_children)), byId(stripWallClock(full.data.delegated_children)));
  assert.deepEqual(byId(stripWallClock(summaryOnly.data.ask_user_question_turns)), byId(stripWallClock(full.data.ask_user_question_turns)));
  assert.deepEqual(stripWallClock(summaryOnly.getUsageOverview()), stripWallClock(full.getUsageOverview()));

  assert.deepEqual(byId(stripWallClock(evidenceOnly.data.turns)), byId(stripWallClock(full.data.turns)));
  assert.deepEqual(
    byId(stripWallClock(evidenceOnly.data.conversation_evidence ?? [])),
    byId(stripWallClock(full.data.conversation_evidence ?? [])),
  );
});

function codexRolloutLines(input: {
  sessionId: string;
  ts: string;
  cwd: string;
  prompt: string;
  reply: string;
  tokens: number;
  forkFrom?: string;
}): string {
  const t1 = new Date(Date.parse(input.ts) + 1000).toISOString();
  const t2 = new Date(Date.parse(input.ts) + 2000).toISOString();
  return [
    JSON.stringify({
      timestamp: input.ts,
      type: "session_meta",
      payload: {
        id: input.sessionId,
        cwd: input.cwd,
        ...(input.forkFrom ? { forked_from_id: input.forkFrom } : {}),
      },
    }),
    JSON.stringify({
      timestamp: t1,
      type: "event_msg",
      payload: { type: "user_message", message: input.prompt },
    }),
    JSON.stringify({
      timestamp: t2,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: input.tokens, output_tokens: 100, total_tokens: input.tokens + 100 },
          total_token_usage: { input_tokens: input.tokens, output_tokens: 100, total_tokens: input.tokens + 100 },
        },
      },
    }),
    JSON.stringify({
      timestamp: t2,
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: input.reply }],
      },
    }),
  ].join("\n") + "\n";
}

test("time-window archive pruning skips old JSONL archives, keeps forks and backdated content, and falls back on live mutation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-tw-live-"));
  try {
    const codexDir = path.join(root, ".codex/sessions");
    await mkdir(codexDir, { recursive: true });

    const oldDate = new Date("2026-09-01T10:00:00.000Z");
    const recentDate = new Date("2026-12-03T10:00:00.000Z");
    const afterMs = Date.parse("2026-12-01T00:00:00.000Z");

    // 1. Strictly archived session (both mtime and content tail from Sep 2026) -> pruned
    const oldFile = path.join(codexDir, "old.jsonl");
    await writeFile(oldFile, codexRolloutLines({
      sessionId: "old-sess",
      ts: oldDate.toISOString(),
      cwd: "/workspace/old-repo",
      prompt: "old prompt",
      reply: "old reply",
      tokens: 1000,
    }));
    await utimes(oldFile, oldDate, oldDate);

    // 2. Archived fork parent + recent child fork -> parent MUST be retained for fork exclusion
    const forkParentFile = path.join(codexDir, "fork-parent.jsonl");
    await writeFile(forkParentFile, codexRolloutLines({
      sessionId: "fork-parent",
      ts: oldDate.toISOString(),
      cwd: "/workspace/active-repo",
      prompt: "parent prompt",
      reply: "parent reply",
      tokens: 2000,
    }));
    await utimes(forkParentFile, oldDate, oldDate);

    const forkChildFile = path.join(codexDir, "fork-child.jsonl");
    await writeFile(forkChildFile, codexRolloutLines({
      sessionId: "fork-child",
      ts: recentDate.toISOString(),
      cwd: "/workspace/active-repo",
      prompt: "child prompt",
      reply: "child reply",
      tokens: 500,
      forkFrom: "fork-parent",
    }));
    await utimes(forkChildFile, recentDate, recentDate);

    // 3. Synthetic/backdated file (old mtime, but content timestamp inside window) -> MUST be retained
    const backdatedFile = path.join(codexDir, "backdated.jsonl");
    await writeFile(backdatedFile, codexRolloutLines({
      sessionId: "backdated-sess",
      ts: "2026-12-04T08:00:00.000Z",
      cwd: "/workspace/active-repo",
      prompt: "backdated prompt",
      reply: "backdated reply",
      tokens: 700,
    }));
    await utimes(backdatedFile, oldDate, oldDate);

    const diagnostics: Array<Record<string, unknown>> = [];
    const prunedSnapshot = await scanLiteHistory({
      homeDir: root,
      sourceRefs: ["codex"],
      sourceRoots: [{ sourceRef: "codex", baseDir: codexDir }],
      safeMode: true,
      contextMode: "none",
      activityAfterMs: afterMs,
      scanGuard: { profile: "light", bypass: true },
      onDiagnostic: (event) => diagnostics.push(event),
    });

    const fullSnapshot = await scanLiteHistory({
      homeDir: root,
      sourceRefs: ["codex"],
      sourceRoots: [{ sourceRef: "codex", baseDir: codexDir }],
      safeMode: true,
      contextMode: "none",
      scanGuard: { profile: "light", bypass: true },
    });

    // Only old.jsonl was pruned; fork-parent, fork-child, and backdated were retained.
    assert.equal(prunedSnapshot.timeWindowPrunedFiles, 1);
    assert.equal(prunedSnapshot.getReadStatus().status, "unverified");
    assert.ok(prunedSnapshot.getReadStatus().reasons.includes("observed_diagnostics"));
    assert.equal(fullSnapshot.timeWindowPrunedFiles, 0);
    assert.equal(fullSnapshot.getReadStatus().status, "no_known_gaps");

    const pruneDiag = diagnostics.find((d) => d.kind === "time_window_prune");
    assert.equal(pruneDiag?.pruned_files, 1);
    assert.equal(pruneDiag?.retained_files, 3);

    const retainedIds = new Set(prunedSnapshot.listResolvedSessions().map((s) => s.source_session_id));
    assert.equal(retainedIds.has("old-sess"), false);
    assert.equal(retainedIds.has("fork-parent"), true);
    assert.equal(retainedIds.has("fork-child"), true);
    assert.equal(retainedIds.has("backdated-sess"), true);

    // Windowed usage breakdown must match full unpruned scan identically!
    const prunedUsage = prunedSnapshot.getUsageBreakdown({ filters: { after_ts: afterMs, now_ms: Date.parse("2026-12-05T00:00:00.000Z") } });
    const fullUsage = fullSnapshot.getUsageBreakdown({ filters: { after_ts: afterMs, now_ms: Date.parse("2026-12-05T00:00:00.000Z") } });
    assert.deepEqual(
      { ...prunedUsage.overview, generated_at: "<ts>" },
      { ...fullUsage.overview, generated_at: "<ts>" },
    );
    assert.equal(prunedUsage.overview.total_tokens, 600 + 800); // fork-child (500+100) + backdated (700+100)

    // Mid-scan modification of the pruned file triggers version-guarded fallback to unpruned full read!
    let mutated = false;
    const recoveredSnapshot = await scanLiteHistory({
      homeDir: root,
      sourceRefs: ["codex"],
      sourceRoots: [{ sourceRef: "codex", baseDir: codexDir }],
      safeMode: true,
      contextMode: "none",
      activityAfterMs: afterMs,
      scanGuard: { profile: "light", bypass: true },
      onProgress: (event) => {
        if (!mutated && event.stage === "file_start") {
          mutated = true;
          appendFileSync(oldFile, `${JSON.stringify({
            timestamp: "2026-12-04T12:00:00.000Z",
            type: "event_msg",
            payload: { type: "user_message", message: "appended mid-scan" },
          })}\n`);
        }
      },
    });
    assert.equal(mutated, true);
    assert.equal(recoveredSnapshot.timeWindowPrunedFiles, 0);
    const recoveredIds = new Set(recoveredSnapshot.listResolvedSessions().map((s) => s.source_session_id));
    assert.equal(recoveredIds.has("old-sess"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("time-window archive pruning retains older Pi delegated child transcripts alongside recent parent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-tw-pi-"));
  try {
    const sessionsDir = path.join(root, ".pi/agent/sessions/bucket");
    const childDir = path.join(sessionsDir, "2026-12-01T09-00-00_pi-usage-parent/run/run-0");
    await mkdir(childDir, { recursive: true });

    const oldDate = new Date("2026-09-01T09:00:00.000Z");
    const recentDate = new Date("2026-12-01T09:00:00.000Z");
    const afterMs = Date.parse("2026-11-15T00:00:00.000Z");

    const parentFile = path.join(sessionsDir, "2026-12-01T09-00-00_pi-usage-parent.jsonl");
    await writeFile(
      parentFile,
      [
        JSON.stringify({ timestamp: "2026-12-01T09:00:00Z", type: "session", version: 1, id: "pi-usage-parent", cwd: "/workspace/pi" }),
        JSON.stringify({ timestamp: "2026-12-01T09:00:01Z", type: "message", id: "q", message: { role: "user", content: "Check attached fixture." } }),
        JSON.stringify({ timestamp: "2026-12-01T09:00:02Z", type: "message", id: "a", message: { role: "assistant", model: "gpt-5", content: "Checking.", usage: { input: 15, output: 5 } } }),
        JSON.stringify({
          timestamp: "2026-12-01T09:00:03Z",
          type: "message",
          id: "result",
          message: {
            role: "toolResult",
            toolName: "subagent",
            content: "Finished.",
            usage: { input: 18, output: 2, cost: { total: 1 } },
            details: { results: [{ sessionFile: "/original/sessions/bucket/2026-12-01T09-00-00_pi-usage-parent/run/run-0/session.jsonl" }] },
          },
        }),
      ].join("\n") + "\n",
    );
    await utimes(parentFile, recentDate, recentDate);

    // Older delegated child transcript must stay grouped with its recent parent for tool-result deduction.
    const childFile = path.join(childDir, "session.jsonl");
    await writeFile(
      childFile,
      [
        JSON.stringify({
          timestamp: "2026-09-01T09:00:00Z",
          type: "session",
          version: 1,
          id: "pi-usage-child",
          cwd: "/workspace/pi",
          parentSession: "/original/sessions/bucket/2026-12-01T09-00-00_pi-usage-parent.jsonl",
        }),
        JSON.stringify({ timestamp: "2026-09-01T09:00:01Z", type: "message", id: "x", message: { role: "assistant", model: "gpt-5-mini", content: "Ready.", usage: { input: 8, output: 2, cost: { total: 0.25 } } } }),
      ].join("\n") + "\n",
    );
    await utimes(childFile, oldDate, oldDate);

    // Unrelated old Pi transcript should still be pruned.
    const unrelatedOld = path.join(sessionsDir, "2026-09-01T08-00-00_pi-unrelated-old.jsonl");
    await writeFile(
      unrelatedOld,
      [
        JSON.stringify({ timestamp: "2026-09-01T08:00:00Z", type: "session", version: 1, id: "pi-unrelated-old", cwd: "/workspace/pi" }),
        JSON.stringify({ timestamp: "2026-09-01T08:00:01Z", type: "message", id: "u", message: { role: "assistant", model: "gpt-5", content: "Old.", usage: { input: 50, output: 10 } } }),
      ].join("\n") + "\n",
    );
    await utimes(unrelatedOld, oldDate, oldDate);

    const piRoot = path.join(root, ".pi/agent/sessions");
    const [full, pruned] = await Promise.all([
      scanLiteHistory({
        homeDir: root,
        sourceRefs: ["pi"],
        sourceRoots: [{ sourceRef: "pi", baseDir: piRoot }],
        safeMode: true,
        contextMode: "none",
        scanGuard: { profile: "light", bypass: true },
      }),
      scanLiteHistory({
        homeDir: root,
        sourceRefs: ["pi"],
        sourceRoots: [{ sourceRef: "pi", baseDir: piRoot }],
        safeMode: true,
        contextMode: "none",
        activityAfterMs: afterMs,
        scanGuard: { profile: "light", bypass: true },
      }),
    ]);

    assert.equal(pruned.timeWindowPrunedFiles, 1, "only unrelated old Pi transcript should be pruned");
    const filters = { after_ts: afterMs, now_ms: Date.parse("2026-12-05T00:00:00.000Z") };
    assert.equal(full.getUsageBreakdown({ filters }).overview.total_tokens, 30);
    assert.equal(pruned.getUsageBreakdown({ filters }).overview.total_tokens, 30);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
