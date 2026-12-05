import assert from "node:assert/strict";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { listSourceFiles } from "../index.js";
import { getPlatformAdapter, listPlatformAdapters, listPlatformAdaptersBySupportTier } from "../platforms/registry.js";
import { runSourceProbe } from "../probe-reference.test.js";
import { createSourceDefinition, getRepoMockDataRoot } from "../test-helpers.js";
import { extractClineFamilyTaskSeed } from "./cline-family/reader.js";

const mockDataRoot = getRepoMockDataRoot();
const clineFixtureRoot = path.join(mockDataRoot, "fixtures/cline");
const rooFixtureRoot = path.join(mockDataRoot, "fixtures/roo-code");

test("[cline/roo_code] register as experimental Cline-family task-JSON sources with cross-editor roots", () => {
  const cline = getPlatformAdapter("cline");
  const roo = getPlatformAdapter("roo_code");
  assert.ok(cline && roo);
  assert.equal(cline.supportTier, "experimental");
  assert.equal(roo.supportTier, "experimental");
  assert.equal(cline.sessionTargeting, "file");
  assert.equal(roo.sessionTargeting, "file");
  assert.equal(cline.projectionBoundary, "source");
  assert.equal(roo.projectionBoundary, "source");
  assert.ok(listPlatformAdapters().some((entry) => entry.platform === "cline"));
  assert.ok(listPlatformAdapters().some((entry) => entry.platform === "roo_code"));
  const experimental = listPlatformAdaptersBySupportTier("experimental").map((entry) => entry.platform);
  assert.ok(experimental.includes("cline"));
  assert.ok(experimental.includes("roo_code"));

  const macClineCandidates = cline.getDefaultBaseDirCandidates({
    homeDir: "/Users/tester",
    platform: "darwin",
    env: {},
  });
  assert.ok(
    macClineCandidates.includes("/Users/tester/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev"),
  );
  assert.ok(
    macClineCandidates.includes("/Users/tester/Library/Application Support/Cursor/User/globalStorage/saoudrizwan.claude-dev"),
  );
  assert.ok(macClineCandidates.includes("/Users/tester/.cline/data"));

  const envClineCandidates = cline.getDefaultBaseDirCandidates({
    homeDir: "/Users/tester",
    platform: "linux",
    env: { CLINE_DATA_DIR: "/opt/cline-data" },
  });
  assert.equal(envClineCandidates[0], "/opt/cline-data");
  assert.ok(envClineCandidates.includes("/Users/tester/.vscode-server/data/User/globalStorage/saoudrizwan.claude-dev"));

  const rooWithoutCli = roo.getDefaultBaseDirCandidates({
    homeDir: "/Users/tester",
    platform: "darwin",
    env: {},
    pathExists: () => false,
  });
  assert.ok(
    rooWithoutCli.includes("/Users/tester/Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline"),
  );
  assert.equal(
    rooWithoutCli.includes("/Users/tester/.vscode-mock/global-storage"),
    false,
    "Roo CLI mock root is not advertised unless its tasks directory exists",
  );

  const rooWithCli = roo.getDefaultBaseDirCandidates({
    homeDir: "/Users/tester",
    platform: "darwin",
    env: {},
    pathExists: (target) => target === "/Users/tester/.vscode-mock/global-storage/tasks",
  });
  assert.ok(rooWithCli.includes("/Users/tester/.vscode-mock/global-storage"));

  assert.deepEqual(
    cline.getSourceRoots?.("/Users/tester/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev"),
    ["/Users/tester/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/tasks"],
    "only the tasks subtree is walked, never checkpoints",
  );
  assert.deepEqual(
    cline.getSourceRoots?.("/Users/tester/custom/tasks"),
    ["/Users/tester/custom/tasks"],
  );
  assert.deepEqual(
    cline.getSourceRoots?.("/Users/tester/.cline"),
    ["/Users/tester/.cline/data/tasks"],
  );

  // Supplemental roots pick up sibling editors and CLI unless explicitBaseDir is set.
  const codeRoot = "/Users/tester/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev";
  const cursorTasks = "/Users/tester/Library/Application Support/Cursor/User/globalStorage/saoudrizwan.claude-dev/tasks";
  const cliTasks = "/Users/tester/.cline/data/tasks";
  assert.deepEqual(
    cline.getSupplementalSourceRoots?.(codeRoot, {
      homeDir: "/Users/tester",
      platform: "darwin",
      env: {},
      pathExists: (target) => target === cursorTasks || target === cliTasks,
    }),
    [cursorTasks, cliTasks],
  );
  assert.deepEqual(
    cline.getSupplementalSourceRoots?.(codeRoot, {
      explicitBaseDir: true,
      homeDir: "/Users/tester",
      platform: "darwin",
      env: {},
      pathExists: () => true,
    }),
    [],
  );

  assert.equal(cline.matchesSourceFile("/x/tasks/1764000001000/ui_messages.json"), true);
  assert.equal(cline.matchesSourceFile("/x/tasks/1764000001000/claude_messages.json"), true);
  assert.equal(cline.matchesSourceFile("/x/tasks/1764000001000/api_conversation_history.json"), true);
  assert.equal(cline.matchesSourceFile("/x/tasks/1764000001000/task_metadata.json"), false);
  assert.equal(cline.matchesSourceFile("/x/tasks/1764000001000/history_item.json"), false);
  assert.equal(cline.matchesSourceFile("/x/tasks/_index.json"), false);
  assert.equal(cline.matchesSourceFile("/x/tasks/1764000001000/ui_messages.json.tmp.123"), false);
  assert.equal(cline.matchesSourceFile("/x/checkpoints/1764000001000/ui_messages.json"), false);

  assert.deepEqual(
    cline.filterSourceFiles?.(
      [
        "/x/tasks/1/api_conversation_history.json",
        "/x/tasks/1/claude_messages.json",
        "/x/tasks/1/ui_messages.json",
        "/x/tasks/2/api_conversation_history.json",
        "/x/tasks/2/claude_messages.json",
        "/x/tasks/3/api_conversation_history.json",
      ],
      "/x",
    ),
    [
      "/x/tasks/1/ui_messages.json",
      "/x/tasks/2/claude_messages.json",
      "/x/tasks/3/api_conversation_history.json",
    ],
  );
});

test("[cline] projects modern and classic tasks, followup selections, multi-root cwd, model timeline, and OpenAI-compat cache guard", async () => {
  const source = createSourceDefinition("src-cline", "cline", clineFixtureRoot);
  const [payload] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
  assert.ok(payload);
  assert.equal(payload.source.sync_status, "healthy");
  assert.equal(payload.sessions.length, 2);
  assert.equal(
    payload.loss_audits.filter((audit) => audit.severity !== "info").length,
    0,
    "clean Cline fixture should emit zero non-info loss audits",
  );

  const modern = payload.sessions.find((session) => session.id === "sess:cline:1764000001000");
  assert.ok(modern);
  assert.equal(modern.working_directory, "/Users/mock_user/workspace/cline-lab");
  assert.equal(modern.model, "gpt-5");
  assert.equal(modern.turn_count, 2);

  const modernTurns = payload.turns.filter((turn) => turn.session_id === modern.id);
  assert.deepEqual(
    modernTurns.map((turn) => turn.canonical_text),
    ["Audit the backoff loop in retry.ts.", "Yes, cap at 30s"],
  );

  // Check HAS_CHANGES stripped and duplicate ask:completion_result suppressed.
  const modernAssistantTexts = payload.fragments
    .filter(
      (fragment) =>
        fragment.session_ref === modern.id &&
        fragment.fragment_kind === "text" &&
        fragment.payload.actor_kind === "assistant" &&
        fragment.payload.display_policy === "show",
    )
    .map((fragment) => String(fragment.payload.text ?? ""));
  assert.equal(
    modernAssistantTexts.filter((text) => text.includes("Capped max backoff delay at 30s")).length,
    1,
  );
  assert.equal(
    modernAssistantTexts.some((text) => text.includes("HAS_CHANGES")),
    false,
  );

  const modernUsage = payload.fragments.filter(
    (fragment) => fragment.session_ref === modern.id && fragment.fragment_kind === "token_usage_signal",
  );
  assert.equal(modernUsage.length, 4, "seq-deduped 3 API calls + 1 subagent_usage");
  assert.deepEqual(
    modernUsage.map((fragment) => {
      const u = fragment.payload.token_usage as Record<string, unknown>;
      return [u.model, u.input_tokens, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0, u.output_tokens, u.total_tokens];
    }),
    [
      ["claude-sonnet-4-5", 1200, 0, 500, 340, 2040],
      ["claude-opus-4-1", 400, 1600, 0, 220, 2220],
      ["gpt-5", 500, 1500, 0, 180, 2180],
      ["claude-sonnet-4-5", 300, 0, 0, 80, 380],
    ],
  );

  // Classic v3.45 task: index-0 say:"text", legacy api_req_started + api_req_finished pairing, multi-root CWD.
  const classic = payload.sessions.find((session) => session.id === "sess:cline:1764000002000");
  assert.ok(classic);
  assert.equal(classic.working_directory, "/Users/mock_user/workspace/cline-multi");
  assert.equal(classic.model, "claude-sonnet-4-5");
  assert.equal(classic.turn_count, 2);
  const classicTurns = payload.turns.filter((turn) => turn.session_id === classic.id);
  assert.deepEqual(
    classicTurns.map((turn) => turn.canonical_text),
    ["Inspect workspace root resolution.", "Verify multi-root fallback too."],
  );
  const classicUsage = payload.fragments.filter(
    (fragment) => fragment.session_ref === classic.id && fragment.fragment_kind === "token_usage_signal",
  );
  assert.equal(classicUsage.length, 2);
  assert.deepEqual(
    classicUsage.map((fragment) => (fragment.payload.token_usage as Record<string, number>).total_tokens),
    [950, 790],
  );
});

test("[roo_code] projects post/pre-v3.29.5 cache normalization, per-call model switches, condense cost, and Boomerang delegation", async () => {
  const source = createSourceDefinition("src-roo", "roo_code", rooFixtureRoot);
  const [payload] = (await runSourceProbe({ source_ids: [source.id] }, [source])).sources;
  assert.ok(payload);
  assert.equal(payload.source.sync_status, "healthy");
  assert.equal(payload.sessions.length, 3);
  assert.equal(
    payload.loss_audits.filter((audit) => audit.severity !== "info").length,
    0,
  );

  const parent = payload.sessions.find((session) => session.id === "sess:roo_code:1764100001000");
  const child = payload.sessions.find((session) => session.id === "sess:roo_code:1764100002000");
  const legacy = payload.sessions.find((session) => session.id === "sess:roo_code:1750000001000");
  assert.ok(parent && child && legacy);

  assert.equal(parent.working_directory, "/Users/mock_user/workspace/roo-lab");
  assert.equal(parent.model, "claude-opus-4-1");
  assert.equal(parent.turn_count, 1);

  // Parent post-v3.29.5: tokensIn 3000 - 2000 - 400 = 600; 1500 - 1000 = 500; plus condense_context cost event.
  const parentUsage = payload.fragments.filter(
    (fragment) => fragment.session_ref === parent.id && fragment.fragment_kind === "token_usage_signal",
  );
  assert.equal(parentUsage.length, 3);
  assert.deepEqual(
    parentUsage.map((fragment) => {
      const u = fragment.payload.token_usage as Record<string, unknown>;
      return [
        fragment.payload.call_kind,
        u.model,
        u.input_tokens ?? null,
        u.cache_read_input_tokens ?? 0,
        u.cache_creation_input_tokens ?? 0,
        u.output_tokens ?? null,
        u.total_tokens ?? null,
        u.reported_cost_usd ?? null,
      ];
    }),
    [
      ["api_req_started", "claude-sonnet-4-5", 600, 2000, 400, 250, 3250, 0.012],
      ["condense_context", "claude-sonnet-4-5", null, 0, 0, null, null, 0.003],
      ["api_req_started", "claude-opus-4-1", 500, 1000, 0, 180, 1680, 0.008],
    ],
  );

  // Child delegation relation and post-v3.29.5 accounting.
  assert.equal(child.execution_role, "subagent");
  assert.equal(child.agent_name, "code");
  const childRelation = payload.fragments.find(
    (fragment) => fragment.session_ref === child.id && fragment.fragment_kind === "session_relation",
  );
  assert.ok(childRelation);
  assert.equal(childRelation.payload.parent_uuid, "1764100001000");
  assert.equal(childRelation.payload.relation_source, "roo_code_parent_task");
  const childUsage = payload.fragments.filter(
    (fragment) => fragment.session_ref === child.id && fragment.fragment_kind === "token_usage_signal",
  );
  assert.equal(childUsage.length, 1);
  assert.equal((childUsage[0]!.payload.token_usage as Record<string, number>).input_tokens, 400);
  assert.equal((childUsage[0]!.payload.token_usage as Record<string, number>).total_tokens, 2000);

  // Legacy pre-v3.29.5 Anthropic task without history_item.json: tokensIn 500 stays exclusive.
  assert.equal(legacy.working_directory, "/Users/mock_user/workspace/roo-lab");
  assert.equal(legacy.model, "claude-3-7-sonnet");
  const legacyUsage = payload.fragments.filter(
    (fragment) => fragment.session_ref === legacy.id && fragment.fragment_kind === "token_usage_signal",
  );
  assert.equal(legacyUsage.length, 1);
  assert.equal((legacyUsage[0]!.payload.token_usage as Record<string, number>).input_tokens, 500);
  assert.equal((legacyUsage[0]!.payload.token_usage as Record<string, number>).total_tokens, 1600);
});

test("[cline/roo_code] supports api_conversation_history fallback, read-only claude_messages.json, multi-root dedupe, and malformed/empty roots", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-cline-edge-"));
  try {
    // 1. Missing root
    const missingSource = createSourceDefinition("src-cline-missing", "cline", path.join(tempRoot, "does-not-exist"));
    const [missingPayload] = (await runSourceProbe({ source_ids: [missingSource.id] }, [missingSource])).sources;
    assert.equal(missingPayload?.source.sync_status, "error");

    // 2. Empty root
    const emptyRoot = path.join(tempRoot, "empty");
    await mkdir(path.join(emptyRoot, "tasks"), { recursive: true });
    const emptySource = createSourceDefinition("src-cline-empty", "cline", emptyRoot);
    const [emptyPayload] = (await runSourceProbe({ source_ids: [emptySource.id] }, [emptySource])).sources;
    assert.equal(emptyPayload?.source.sync_status, "stale");
    assert.equal(emptyPayload?.sessions.length, 0);

    // 3. Fallback api_conversation_history.json + read-only legacy claude_messages.json + malformed + empty []
    const edgeRoot = path.join(tempRoot, "edge");
    const apiOnlyDir = path.join(edgeRoot, "tasks", "1764200001000");
    const legacyUiDir = path.join(edgeRoot, "tasks", "1764200002000");
    const badJsonDir = path.join(edgeRoot, "tasks", "1764200003000");
    const emptyUiDir = path.join(edgeRoot, "tasks", "1764200004000");
    const checkpointDir = path.join(edgeRoot, "checkpoints", "1764200001000");
    await Promise.all([
      mkdir(apiOnlyDir, { recursive: true }),
      mkdir(legacyUiDir, { recursive: true }),
      mkdir(badJsonDir, { recursive: true }),
      mkdir(emptyUiDir, { recursive: true }),
      mkdir(checkpointDir, { recursive: true }),
    ]);

    await writeFile(
      path.join(apiOnlyDir, "api_conversation_history.json"),
      JSON.stringify([
        {
          role: "user",
          ts: 1764200001000,
          content: [
            { type: "text", text: "<task>Recover from API history fallback.</task>" },
            { type: "text", text: "<environment_details>\n# Current Working Directory (/Users/mock_user/workspace/fallback-lab) Files\n</environment_details>" },
          ],
        },
        {
          role: "assistant",
          ts: 1764200002000,
          content: [
            { type: "thinking", thinking: "Inspecting fallback." },
            { type: "tool_use", id: "tu-1", name: "read_file", input: { path: "README.md" } },
            { type: "text", text: "Recovered cleanly from API history." },
          ],
          metrics: { tokens: { prompt: 400, completion: 100, cached: 150 }, cost: 0.002 },
          modelInfo: { modelId: "claude-sonnet-4-5", providerId: "anthropic", mode: "act" },
        },
        {
          role: "user",
          ts: 1764200002500,
          content: [{ type: "tool_result", tool_use_id: "tu-1", content: "README body" }],
        },
      ]),
      "utf8",
    );
    const legacyFilePath = path.join(legacyUiDir, "claude_messages.json");
    await writeFile(
      legacyFilePath,
      JSON.stringify([
        { ts: 1764200010000, type: "say", say: "text", text: "Legacy claude_messages prompt." },
        { ts: 1764200011000, type: "say", say: "text", text: "Legacy reply preserved." },
      ]),
      "utf8",
    );
    await writeFile(path.join(badJsonDir, "ui_messages.json"), "{not-valid-json", "utf8");
    await writeFile(path.join(emptyUiDir, "ui_messages.json"), "[]", "utf8");
    await writeFile(path.join(checkpointDir, "ui_messages.json"), "[{\"ts\":1,\"type\":\"say\",\"say\":\"task\",\"text\":\"Must ignore\"}]", "utf8");

    const listed = await listSourceFiles("cline", edgeRoot);
    assert.equal(listed.some((file) => file.includes("checkpoints")), false, "checkpoints tree is never walked");
    assert.equal(listed.length, 4);

    const edgeSource = createSourceDefinition("src-cline-edge", "cline", edgeRoot);
    const [edgePayload] = (await runSourceProbe({ source_ids: [edgeSource.id] }, [edgeSource])).sources;
    assert.ok(edgePayload);
    // Legacy file must remain untouched on disk (strict read-only invariant).
    await access(legacyFilePath);
    const apiFallbackSession = edgePayload.sessions.find((session) => session.id === "sess:cline:1764200001000");
    assert.ok(apiFallbackSession);
    assert.equal(apiFallbackSession.working_directory, "/Users/mock_user/workspace/fallback-lab");
    assert.equal(apiFallbackSession.turn_count, 1);
    const apiFallbackUsage = edgePayload.fragments.find(
      (fragment) => fragment.session_ref === apiFallbackSession.id && fragment.fragment_kind === "token_usage_signal",
    );
    assert.equal((apiFallbackUsage?.payload.token_usage as Record<string, number>).input_tokens, 250);
    assert.equal((apiFallbackUsage?.payload.token_usage as Record<string, number>).cache_read_input_tokens, 150);

    const legacySession = edgePayload.sessions.find((session) => session.id === "sess:cline:1764200002000");
    assert.ok(legacySession);
    assert.equal(legacySession.turn_count, 1);
    assert.ok(edgePayload.loss_audits.some((audit) => audit.diagnostic_code === "cline_family_malformed_json"));

    // 4. Over-budget primary file degrades cleanly without throwing.
    const tinyBudget = await extractClineFamilyTaskSeed(
      "cline",
      path.join(clineFixtureRoot, "tasks/1764000001000/ui_messages.json"),
      await readFile(path.join(clineFixtureRoot, "tasks/1764000001000/ui_messages.json")),
      { maxBytes: 32 },
    );
    assert.ok(tinyBudget.seed);
    assert.ok(tinyBudget.diagnostics.some((entry) => entry.code === "cline_family_file_too_large"));

    // 5. Multi-root duplicate task copy (VS Code + Cursor supplemental root) projects once without doubling usage.
    const multiHome = path.join(tempRoot, "multi-home");
    const codeGlobal = path.join(multiHome, "Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev");
    const cursorGlobal = path.join(multiHome, "Library/Application Support/Cursor/User/globalStorage/saoudrizwan.claude-dev");
    await cp(clineFixtureRoot, codeGlobal, { recursive: true });
    await cp(clineFixtureRoot, cursorGlobal, { recursive: true });
    const multiSource = createSourceDefinition("src-cline-multi", "cline", codeGlobal);
    const [multiPayload] = (
      await runSourceProbe(
        {
          source_ids: [multiSource.id],
          discovery_context: { homeDir: multiHome, platform: "darwin", env: {} },
        },
        [multiSource],
      )
    ).sources;
    assert.ok(multiPayload);
    assert.equal(multiPayload.sessions.length, 2, "duplicate copies across VS Code and Cursor are not doubled");
    const multiModern = multiPayload.sessions.find((session) => session.id === "sess:cline:1764000001000")!;
    assert.equal(multiModern.turn_count, 2);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
