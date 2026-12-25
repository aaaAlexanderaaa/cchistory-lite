import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  FULL_SCAN_MEMORY_MULTIPLIER,
  LIGHT_SCAN_MEMORY_MULTIPLIER,
  LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER,
  LiveHistorySnapshot,
  SCAN_GUARD_REFUSE_AVAILABLE_FRACTION,
  SCAN_GUARD_WARN_AVAILABLE_FRACTION,
  SCAN_LOCK_WAIT_MS,
  SCAN_WATCHDOG_AVAILABLE_RESERVE_FRACTION,
  scanLiteHistory,
  ScanGuardAbortedError,
  ScanGuardRefusedError,
  type ScanLiteHistoryOptions,
} from "@cchistory/live-runtime";
import { formatTuiLaunchError, runLiteCli, VERSION, type LiteCliIo } from "./index.js";
import { buildAgentContract } from "./agent-contract.js";
import { compactPayload } from "./json-v2.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const codexRoot = path.join(repoRoot, "mock_data", ".codex", "sessions");
const grokRoot = path.join(repoRoot, "mock_data", "fixtures", "grok-cli");
const openclawRoot = path.join(repoRoot, "mock_data", ".openclaw", "agents");
const fixedNow = Date.parse("2026-08-03T12:00:00.000Z");
let codexSnapshotPromise: Promise<LiveHistorySnapshot> | undefined;

function getCodexSnapshot(): Promise<LiveHistorySnapshot> {
  codexSnapshotPromise ??= scanLiteHistory({
    homeDir: repoRoot,
    hostname: "cchistory-lite-cli-command-test-host",
    sourceRoots: [{ sourceRef: "codex", baseDir: codexRoot }],
    sourceRefs: ["codex"],
    safeMode: true,
    contextMode: "full",
  });
  return codexSnapshotPromise;
}

test("Lite CLI searches, reports stats, and writes one-way export", async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-cli-"));
  try {
    const sourceArgs = ["--source-root", `codex=${codexRoot}`, "--safe"];
    const rootArgs = [...sourceArgs, "--json"];
    const unscopedArgs = [...rootArgs, "--no-dir"];
    const search = captureIo(tempHome);
    assert.equal(await runLiteCli(["search", "mock", ...unscopedArgs], search.io), 0);
    const searchPayload = JSON.parse(search.stdout.join("")) as {
      kind: string;
      total: number;
      results: Array<{ session: { id: string }; best_turn: { id: string } | null }>;
      unit: string;
      shown: number;
    };
    assert.equal(searchPayload.kind, "search");
    assert.equal(searchPayload.unit, "session");
    assert.ok(searchPayload.total > 0);
    assert.equal(searchPayload.shown, searchPayload.results.length);
    assert.ok(searchPayload.shown <= searchPayload.total);
    assert.equal((searchPayload as { schema?: string }).schema, "cchistory-lite/v2");

    const sources = captureIo(tempHome);
    assert.equal(await runLiteCli(["sources", ...rootArgs], sources.io), 0);
    const sourcesPayload = JSON.parse(sources.stdout.join("")) as {
      kind: string;
      total: number;
      sources: Array<{ id: string }>;
    };
    assert.equal(sourcesPayload.kind, "source_inventory");
    assert.equal(sourcesPayload.total, 1);

    const sessions = captureIo(tempHome);
    assert.equal(await runLiteCli(["ls", "sessions", ...unscopedArgs], sessions.io), 0);
    const sessionsPayload = JSON.parse(sessions.stdout.join("")) as {
      kind: string;
      sessions: Array<{ id: string }>;
    };
    assert.equal(sessionsPayload.kind, "sessions");
    assert.ok(sessionsPayload.sessions.length > 0);

    const tree = captureIo(tempHome);
    assert.equal(await runLiteCli(["tree", "projects", ...unscopedArgs], tree.io), 0);
    assert.equal((JSON.parse(tree.stdout.join("")) as { kind: string }).kind, "project_tree");

    const turnDetail = captureIo(tempHome);
    assert.equal(
      await runLiteCli(["show", "turn", searchPayload.results[0]!.best_turn!.id, ...rootArgs], turnDetail.io),
      0,
    );
    assert.equal((JSON.parse(turnDetail.stdout.join("")) as { kind: string }).kind, "turn_detail");

    const projects = captureIo(tempHome);
    assert.equal(await runLiteCli(["ls", "projects", ...unscopedArgs], projects.io), 0);
    const projectsPayload = JSON.parse(projects.stdout.join("")) as {
      kind: string;
      projects: Array<{ project_id: string }>;
    };
    assert.equal(projectsPayload.kind, "projects");
    const projectRef = projectsPayload.projects[0]?.project_id;
    assert.ok(projectRef);

    const projectDetail = captureIo(tempHome);
    assert.equal(await runLiteCli(["show", "project", projectRef, ...rootArgs], projectDetail.io), 0);
    assert.equal((JSON.parse(projectDetail.stdout.join("")) as { kind: string }).kind, "project_detail");

    const sourceId = sourcesPayload.sources[0]?.id;
    assert.ok(sourceId);
    const sourceDetail = captureIo(tempHome);
    assert.equal(await runLiteCli(["show", "source", sourceId, ...rootArgs], sourceDetail.io), 0);
    assert.equal((JSON.parse(sourceDetail.stdout.join("")) as { kind: string }).kind, "source_detail");

    const unknownProject = captureIo(tempHome);
    assert.equal(await runLiteCli(["show", "project", "no-such-project", ...rootArgs], unknownProject.io), 2);
    assert.match(unknownProject.stderr.join(""), /Project not found: no-such-project/);

    const invalidShowTarget = captureIo(tempHome);
    assert.equal(await runLiteCli(["show", "blob", projectRef, ...rootArgs], invalidShowTarget.io), 2);
    assert.match(invalidShowTarget.stderr.join(""), /show target must be project, session, turn, or source/);

    const stats = captureIo(tempHome);
    assert.equal(await runLiteCli(["stats", ...unscopedArgs], stats.io), 0);
    const statsPayload = JSON.parse(stats.stdout.join("")) as { kind: string; overview: { total_turns: number } };
    assert.equal(statsPayload.kind, "stats");
    assert.ok(statsPayload.overview.total_turns > 0);

    const humanStats = captureIo(tempHome);
    assert.equal(await runLiteCli(["stats", ...sourceArgs, "--no-dir"], humanStats.io), 0);
    assert.match(humanStats.stdout.join(""), /Total: 448,063/);

    const rollup = captureIo(tempHome);
    assert.equal(await runLiteCli(["stats", "--by", "source", ...unscopedArgs], rollup.io), 0);
    const rollupPayload = JSON.parse(rollup.stdout.join("")) as { rollup: { dimension: string } };
    assert.equal(rollupPayload.rollup.dimension, "source");

    const outFile = path.join(tempHome, "lite-export.jsonl");
    const exported = captureIo(tempHome);
    assert.equal(
      await runLiteCli(["export", "--format", "jsonl", "--out", outFile, ...rootArgs], exported.io),
      0,
    );
    const firstLine = (await readFile(outFile, "utf8")).split("\n")[0];
    assert.deepEqual(JSON.parse(firstLine ?? "{}"), {
      schema: "cchistory-lite-export/v1",
      kind: "manifest",
      projection_issues: [],
    });

    const jsonExport = captureIo(tempHome);
    assert.equal(
      await runLiteCli(["export", "--format", "json", "--out", "-", ...rootArgs], jsonExport.io),
      0,
    );
    const jsonExportPayload = JSON.parse(jsonExport.stdout.join("")) as {
      schema: string;
      projection_issues: unknown[];
    };
    assert.equal(jsonExportPayload.schema, "cchistory-lite-export/v1");
    assert.deepEqual(jsonExportPayload.projection_issues, []);

    const markdownExport = captureIo(tempHome);
    assert.equal(
      await runLiteCli(["export", "--format", "markdown", "--out", "-", ...rootArgs], markdownExport.io),
      0,
    );
    assert.match(markdownExport.stdout.join(""), /One-way canonical export/);
    assert.match(markdownExport.stdout.join(""), /Projection warnings: 0/);

    const invalid = captureIo(tempHome);
    assert.equal(await runLiteCli(["stats", "--store", path.join(tempHome, ".cchistory")], invalid.io), 2);
    assert.match(invalid.stderr.join(""), /does not accept --store or --db/);

    const forbidden = captureIo(tempHome);
    assert.equal(await runLiteCli(["import", "anything"], forbidden.io), 2);
    assert.match(forbidden.stderr.join(""), /not available in CC History Lite/);

    const missingEquals = captureIo(tempHome);
    assert.equal(await runLiteCli(["sources", "--source-root", "codex"], missingEquals.io), 2);
    assert.match(missingEquals.stderr.join(""), /--source-root must use <slot-or-id>=<path>/);

    const emptySlot = captureIo(tempHome);
    assert.equal(await runLiteCli(["sources", "--source-root", "=/tmp/never-probed"], emptySlot.io), 2);
    assert.match(emptySlot.stderr.join(""), /--source-root must use <slot-or-id>=<path>/);

    const emptyPath = captureIo(tempHome);
    assert.equal(await runLiteCli(["sources", "--source-root", "codex="], emptyPath.io), 2);
    assert.match(emptyPath.stderr.join(""), /--source-root must use <slot-or-id>=<path>/);

    const rejectedFullRoot = captureIo(tempHome);
    assert.equal(
      await runLiteCli(
        ["sources", "--source-root", `codex=${path.join(tempHome, ".cchistory")}`, "--json"],
        rejectedFullRoot.io,
      ),
      1,
    );
    assert.match(rejectedFullRoot.stderr.join(""), /Full store paths are not Lite sources/);

    const rejectedExport = captureIo(tempHome);
    assert.equal(
      await runLiteCli(
        ["export", "--out", path.join(tempHome, ".cchistory", "lite.jsonl"), ...rootArgs],
        rejectedExport.io,
      ),
      2,
    );
    assert.match(rejectedExport.stderr.join(""), /cannot write into a Full store path/);

    const sourceOutput = path.join(codexRoot, "must-not-write-lite-export.jsonl");
    const rejectedSourceOutput = captureIo(tempHome);
    assert.equal(
      await runLiteCli(["export", "--out", sourceOutput, ...rootArgs], rejectedSourceOutput.io),
      2,
    );
    assert.match(rejectedSourceOutput.stderr.join(""), /outside native source roots/);
    await assert.rejects(access(sourceOutput));

    let launchedArgs: string[] | undefined;
    const launched = captureIo(tempHome, async (args) => {
      launchedArgs = args;
      return 0;
    });
    assert.equal(await runLiteCli(["tui", ...rootArgs], launched.io), 0);
    assert.deepEqual(launchedArgs, ["--source-root", `codex=${codexRoot}`, "--safe"]);

    await assert.rejects(access(path.join(tempHome, ".cchistory")));
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Lite CLI exposes projection diagnostics without corrupting the data stream", async () => {
  const base = await getCodexSnapshot();
  const target = base.data.sessions[0];
  assert.ok(target);
  const broken = new LiveHistorySnapshot({
    ...base.data,
    sessions: base.data.sessions.map((session) =>
      session.id === target.id ? { ...session, turn_count: session.turn_count + 1 } : session,
    ),
  });
  assert.equal(broken.projectionIssues.length, 1);

  const human = captureIo(repoRoot, undefined, { scan: async () => broken });
  assert.equal(await runLiteCli(["ls", "sessions"], human.io), 0);
  assert.match(human.stderr.join(""), /Projection warnings: 1/);
  assert.match(human.stderr.join(""), /session .*declares/);
  assert.doesNotMatch(human.stdout.join(""), /Projection warnings/u);

  const json = captureIo(repoRoot, undefined, { scan: async () => broken });
  assert.equal(await runLiteCli(["ls", "sessions", "--json", "--no-dir"], json.io), 0);
  const payload = JSON.parse(json.stdout.join("")) as {
    projection_issues: Array<{ code: string; entity: string; id: string }>;
  };
  assert.deepEqual(payload.projection_issues, [{
    code: "session-turn-count",
    entity: "session",
    id: target.id,
    detail: `declares ${target.turn_count + 1} turns but projects ${target.turn_count}`,
  }]);
  assert.equal(json.stderr.join(""), "");

  const exported = captureIo(repoRoot, undefined, { scan: async () => broken });
  assert.equal(await runLiteCli(["export", "--format", "json", "--out", "-"], exported.io), 0);
  const exportPayload = JSON.parse(exported.stdout.join("")) as {
    projection_issues: Array<{ code: string }>;
  };
  assert.deepEqual(exportPayload.projection_issues.map((issue) => issue.code), ["session-turn-count"]);
});

test("Lite CLI surfaces canonical format-drift warnings on stderr, show source, sources --complete, and JSON diagnostics", async () => {
  const base = await getCodexSnapshot();
  const baseSource = base.data.sources[0];
  assert.ok(baseSource);
  assert.deepEqual(base.formatDriftWarnings, []);

  const drifted = new LiveHistorySnapshot({
    ...base.data,
    sources: [
      {
        ...baseSource,
        total_blobs: 2,
        total_records: 8,
        total_fragments: 0,
        total_atoms: 0,
        total_sessions: 0,
        total_turns: 0,
      },
    ],
    projects: [],
    sessions: [],
    related_work: [],
    session_contributions: [],
    delegated_children: [],
    turns: [],
    contexts: [],
    ask_user_question_turns: [],
    loss_audits: [],
  });
  assert.equal(drifted.formatDriftWarnings.length, 1);
  assert.equal(drifted.formatDriftWarnings[0]?.code, "source_blobs_without_sessions");

  const sourcesRun = captureIo(repoRoot, undefined, { scan: async () => drifted });
  assert.equal(await runLiteCli(["sources", "--complete"], sourcesRun.io), 0);
  assert.match(sourcesRun.stderr.join(""), /Format drift warnings: 1/u);
  assert.match(sourcesRun.stdout.join(""), /warning \[source_blobs_without_sessions\]/u);

  const showRun = captureIo(repoRoot, undefined, { scan: async () => drifted });
  assert.equal(await runLiteCli(["show", "source", baseSource.slot_id], showRun.io), 0);
  assert.match(showRun.stdout.join(""), /Format drift warnings \(1\)/u);

  const jsonRun = captureIo(repoRoot, undefined, { scan: async () => drifted });
  assert.equal(await runLiteCli(["sources", "--complete", "--json"], jsonRun.io), 0);
  const payload = JSON.parse(jsonRun.stdout.join("")) as {
    diagnostics: { format_drift?: Array<{ code: string; slot_id: string }> };
  };
  assert.equal(payload.diagnostics.format_drift?.length, 1);
  assert.equal(payload.diagnostics.format_drift?.[0]?.code, "source_blobs_without_sessions");
  assert.equal(payload.diagnostics.format_drift?.[0]?.slot_id, baseSource.slot_id);
  assert.equal(jsonRun.stderr.join(""), "");
});

test("Lite CLI rejects empty inline flag values and non-positive search limits", async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-cli-flags-"));
  try {
    const rootArgs = ["--source-root", `codex=${codexRoot}`, "--safe", "--json"];

    const emptyInline = captureIo(tempHome);
    assert.equal(await runLiteCli(["search", "mock", "--project=", ...rootArgs], emptyInline.io), 2);
    assert.match(emptyInline.stderr.join(""), /--project requires a value/);

    const zeroLimit = captureIo(tempHome);
    assert.equal(await runLiteCli(["search", "mock", "--limit", "0", ...rootArgs], zeroLimit.io), 2);
    assert.match(zeroLimit.stderr.join(""), /--limit must be an integer >= 1/);

    const emptyLimitInline = captureIo(tempHome);
    assert.equal(await runLiteCli(["search", "mock", "--limit=", ...rootArgs], emptyLimitInline.io), 2);
    assert.match(emptyLimitInline.stderr.join(""), /--limit requires a value/);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Lite CLI tree and session detail preserve canonical related work", async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-cli-related-work-"));
  const sessionId = "sess:openclaw:44444444-5555-4666-8777-888888888888";
  try {
    const rootArgs = ["--source-root", `openclaw=${openclawRoot}`, "--safe", "--json"];
    const tree = captureIo(tempHome);
    assert.equal(await runLiteCli(["tree", "session", sessionId, ...rootArgs], tree.io), 0);
    const treePayload = JSON.parse(tree.stdout.join("")) as {
      session: { related_work: Array<{ relation_kind: string; direction: string }> };
    };
    assert.deepEqual(
      treePayload.session.related_work.map((entry) => [entry.relation_kind, entry.direction]),
      [["automation_run", "self"]],
    );

    const detail = captureIo(tempHome);
    assert.equal(await runLiteCli(["show", "session", sessionId, ...rootArgs], detail.io), 0);
    const detailPayload = JSON.parse(detail.stdout.join("")) as {
      related_work: Array<{ relation_kind: string; query_session_ref: string }>;
    };
    assert.equal(detailPayload.related_work[0]?.relation_kind, "automation_run");
    assert.equal("query_session_ref" in (detailPayload.related_work[0] ?? {}), false);

    const ownerId = "sess:openclaw:11111111-2222-4333-8444-555555555555";
    const ownerDetail = captureIo(tempHome);
    assert.equal(await runLiteCli(["show", "session", "sess:openclaw:11111111", ...rootArgs], ownerDetail.io), 0);
    const ownerPayload = JSON.parse(ownerDetail.stdout.join("")) as {
      session: { id: string };
      related_work: Array<{ relation_kind: string; direction: string }>;
    };
    assert.equal(ownerPayload.session.id, ownerId);
    assert.ok(ownerPayload.related_work.some((entry) =>
      entry.relation_kind === "automation_run" && entry.direction === "outbound",
    ));
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Lite CLI inventories delegated families with storage and I/O without mutating sources", async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-cli-families-"));
  const parentId = "sess:grok:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const childId = "sess:grok:bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
  try {
    const scanArgs = ["--source-root", `grok=${grokRoot}`, "--source", "grok", "--safe", "--json"];
    const listed = captureIo(tempHome);
    assert.equal(await runLiteCli(["ls", "families", ...scanArgs, "--no-dir"], listed.io), 0);
    const listPayload = JSON.parse(listed.stdout.join("")) as {
      kind: string;
      total: number;
      families: Array<{
        parent_session_ref: string;
        child_count: number;
        combined: { storage_bytes: number };
        children: Array<{ child_session_ref: string | null; stats: { storage_bytes: number } }>;
      }>;
    };
    assert.equal(listPayload.kind, "families");
    assert.ok(listPayload.total >= 1);
    const family = listPayload.families.find((entry) => entry.parent_session_ref === parentId);
    assert.ok(family);
    assert.equal(family.child_count, 1);
    assert.equal(family.children[0]?.child_session_ref, childId);
    assert.ok(family.combined.storage_bytes > 0);

    const detail = captureIo(tempHome);
    assert.equal(await runLiteCli(["show", "session", parentId, ...scanArgs], detail.io), 0);
    const detailPayload = JSON.parse(detail.stdout.join("")) as {
      session: { id: string; delegated_child_count: number; family_storage_bytes: number };
      family: {
        child_count: number;
        children: Array<{
          child_session_ref: string | null;
          title: string | null;
          input_preview: string | null;
          output_preview: string | null;
        }>;
      };
    };
    assert.equal(detailPayload.session.id, parentId);
    assert.ok(detailPayload.session.delegated_child_count >= 1);
    assert.ok(detailPayload.session.family_storage_bytes > 0);
    assert.equal(detailPayload.family.child_count, family.child_count);
    assert.equal(detailPayload.family.children[0]?.child_session_ref, childId);
    assert.ok(detailPayload.family.children[0]?.title);
    assert.ok(detailPayload.family.children.some((child) => child.input_preview || child.output_preview));
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Lite CLI compact JSON excludes raw evidence while canonical JSON retains it", async () => {
  const snapshot = await getCodexSnapshot();
  const target = snapshot.listResolvedTurns().find((turn) => snapshot.getTurnContext(turn.id)?.assistant_replies.length);
  assert.ok(target);

  const compact = captureIo(repoRoot, undefined, { scan: async () => snapshot });
  assert.equal(await runLiteCli(["show", "turn", target.id, "--json"], compact.io), 0);
  const compactPayload = JSON.parse(compact.stdout.join("")) as Record<string, unknown>;
  assert.equal(compactPayload.schema, "cchistory-lite/v2");
  assert.equal(compactPayload.content_trust, "untrusted_history");
  assertNoKeysDeep(compactPayload, new Set([
    "raw_text",
    "display_segments",
    "original_content",
    "lineage",
    "system_messages",
    "tool_calls",
  ]));
  const compactContext = compactPayload.context as { assistant_replies: Array<{ canonical_text: string }> };
  assert.ok(compactContext.assistant_replies.some((reply) => reply.canonical_text.length > 0));

  const canonical = captureIo(repoRoot, undefined, { scan: async () => snapshot });
  assert.equal(await runLiteCli(["show", "turn", target.id, "--json=canonical"], canonical.io), 0);
  const canonicalPayload = JSON.parse(canonical.stdout.join("")) as {
    schema: string;
    turn: { raw_text: string; lineage: unknown };
  };
  assert.equal(canonicalPayload.schema, "cchistory-lite-canonical/v1");
  assert.equal(typeof canonicalPayload.turn.raw_text, "string");
  assert.ok(canonicalPayload.turn.lineage);
});

test("Lite CLI compact session titles cannot reintroduce text removed by canonical masks", async () => {
  const snapshot = await getCodexSnapshot();
  const baseSession = snapshot.listResolvedSessions().find((session) => snapshot.listSessionTurns(session.id).length > 0);
  assert.ok(baseSession);
  const turn = snapshot.listSessionTurns(baseSession.id)[0];
  assert.ok(turn);
  const secret = `sk-${"A".repeat(24)}`;
  const rawTitle = `${secret} Rotate the credential.`;
  const canonicalTitle = "Rotate the credential.";
  const sessions = snapshot.data.sessions.map((session) => session.id === baseSession.id
    ? { ...session, title: rawTitle, canonical_title: canonicalTitle }
    : session);
  const maskedSnapshot = new LiveHistorySnapshot({ ...snapshot.data, sessions });
  const session = maskedSnapshot.getSession(baseSession.id);
  assert.ok(session);
  const relatedWork = {
    id: "related-masked-title",
    relation_kind: "delegated_session",
    target_kind: "session",
    direction: "outbound",
    target_session_ref: "sess:codex:related-masked-title",
    title: rawTitle,
    canonical_title: canonicalTitle,
    created_at: session.created_at,
    updated_at: session.updated_at,
    evidence_confidence: 1,
  };
  const family = {
    parent_session_ref: session.id,
    source_id: session.source_id,
    source_platform: session.source_platform,
    child_count: 1,
    parent: {
      storage_bytes: 1,
      blob_count: 1,
      turn_count: 1,
      assistant_reply_count: 0,
      tool_call_count: 0,
      tool_success_count: 0,
      tool_error_count: 0,
      tool_pending_count: 0,
    },
    combined: {
      storage_bytes: 1,
      blob_count: 1,
      turn_count: 1,
      assistant_reply_count: 0,
      tool_call_count: 0,
      tool_success_count: 0,
      tool_error_count: 0,
      tool_pending_count: 0,
    },
    children: [{
      id: "delegated-child-masked",
      identity_kind: "session" as const,
      parent_session_ref: session.id,
      child_session_ref: session.id,
      source_id: session.source_id,
      source_platform: session.source_platform,
      title: rawTitle,
      created_at: session.created_at,
      updated_at: session.updated_at,
      input_preview: `${"x".repeat(220)} ${secret} spawn the helper`,
      output_preview: `${"x".repeat(220)} ${secret} helper done`,
      origin_paths: [],
      stats: {
        storage_bytes: 0,
        blob_count: 0,
        turn_count: 0,
        assistant_reply_count: 0,
        tool_call_count: 0,
        tool_success_count: 0,
        tool_error_count: 0,
        tool_pending_count: 0,
      },
    }],
  };
  const compactPayloads = [
    compactPayload({ kind: "sessions", sessions: [session] }, maskedSnapshot),
    compactPayload({
      kind: "search",
      query: "Rotate",
      total: 1,
      results: [{ turn, session, highlights: [], relevance_score: 1 }],
    }, maskedSnapshot),
    compactPayload({ kind: "session_detail", session, family, related_work: [relatedWork], turns: [] }, maskedSnapshot),
    compactPayload({ kind: "families", families: [family] }, maskedSnapshot),
    compactPayload({ kind: "turn_detail", turn, session, context: undefined }, maskedSnapshot),
  ];

  for (const payload of compactPayloads) {
    const serialized = JSON.stringify(payload);
    assert.doesNotMatch(serialized, new RegExp(secret, "u"));
    assert.match(serialized, /Rotate the credential\./u);
  }

  const missingCanonicalTitle = compactPayload({
    kind: "sessions",
    sessions: [{ ...session, canonical_title: undefined }],
  }, maskedSnapshot) as { sessions: Array<{ title: string | null }> };
  assert.equal(missingCanonicalTitle.sessions[0]?.title, null);

  const query = captureIo(repoRoot, undefined, {
    readStdin: async () => JSON.stringify({
      schema: "cchistory-lite-query/v2",
      operations: [{ id: "session", kind: "session", refs: [session.id] }],
    }),
    scan: async () => maskedSnapshot,
  });
  assert.equal(await runLiteCli(["query", "--request", "-", "--no-dir"], query.io), 0);
  assert.doesNotMatch(query.stdout.join(""), new RegExp(secret, "u"));
  assert.match(query.stdout.join(""), /Rotate the credential\./u);

  const canonical = captureIo(repoRoot, undefined, { scan: async () => maskedSnapshot });
  assert.equal(await runLiteCli(["show", "session", session.id, "--json=canonical"], canonical.io), 0);
  const canonicalOutput = JSON.parse(canonical.stdout.join("")) as { session: { title?: string } };
  assert.equal(canonicalOutput.session.title, rawTitle);
});

test("Lite CLI compact turn and session usage consume the canonical runtime projection", async () => {
  const snapshot = await getCodexSnapshot();
  const target = snapshot.listResolvedTurns()[0];
  assert.ok(target);
  const turns = snapshot.data.turns.map((turn) => turn.id === target.id
    ? {
        ...turn,
        context_summary: {
          ...turn.context_summary,
          token_usage: {
            input_tokens: 10,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 3,
            output_tokens: 4,
            total_tokens: 41,
          },
          total_tokens: 999,
        },
      }
    : turn);
  const inconsistent = new LiveHistorySnapshot({ ...snapshot.data, turns });
  assert.ok(inconsistent.projectionIssues.some((issue) => issue.code === "turn-usage-total-mismatch"));

  const turnPayload = compactPayload({ kind: "turns", turns: [inconsistent.getTurn(target.id)] }, inconsistent) as {
    turns: Array<{ total_tokens: number }>;
  };
  assert.equal(turnPayload.turns[0]?.total_tokens, 41);

  const session = inconsistent.getSession(target.session_id);
  assert.ok(session);
  const sessionPayload = compactPayload({ kind: "sessions", sessions: [session] }, inconsistent) as {
    sessions: Array<{ total_tokens: number }>;
  };
  assert.equal(sessionPayload.sessions[0]?.total_tokens, inconsistent.getSessionUsage(session.id)?.total_tokens);
});

test("Lite CLI query executes one scan and returns operation-level errors", async () => {
  const snapshot = await getCodexSnapshot();
  const session = snapshot.listResolvedSessions()[0];
  const turn = snapshot.listResolvedTurns().find((entry) => snapshot.getTurnContext(entry.id)?.assistant_replies.length);
  assert.ok(session);
  assert.ok(turn);
  const calls: ScanLiteHistoryOptions[] = [];
  const request = JSON.stringify({
    schema: "cchistory-lite-query/v2",
    operations: [
      { id: "find", kind: "search", query: turn.canonical_text.split(/\s+/u)[0], limit: 2 },
      { id: "session", kind: "session", refs: [session.id] },
      { id: "replies", kind: "replies", turn_refs: [turn.id] },
      { id: "missing", kind: "session", refs: ["sess:codex:not-present"] },
      { id: "missing-reply", kind: "replies", turn_refs: ["turn-not-present"] },
    ],
  });
  const captured = captureIo(repoRoot, undefined, {
    readStdin: async () => request,
    scan: async (options) => {
      calls.push(options);
      return snapshot;
    },
  });
  assert.equal(await runLiteCli(["query", "--request", "-", "--no-dir"], captured.io), 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.contextMode, "matching");
  assert.deepEqual(calls[0]?.contextTargets, [
    { kind: "turn", ref: turn.id },
    { kind: "turn", ref: "turn-not-present" },
  ]);
  const payload = JSON.parse(captured.stdout.join("")) as {
    schema: string;
    operations: Array<{ id: string; status: string; result?: unknown; error?: { code: string } }>;
  };
  assert.equal(payload.schema, "cchistory-lite-query-result/v2");
  assert.deepEqual(payload.operations.map((operation) => operation.status), ["ok", "ok", "ok", "error", "error"]);
  assert.deepEqual(
    payload.operations.slice(-2).map((operation) => operation.error?.code),
    ["reference_not_found", "reference_not_found"],
  );
  assert.equal(captured.stderr.join(""), "");
});

test("Lite CLI query validates request JSON before scanning", async () => {
  let scans = 0;
  const captured = captureIo(repoRoot, undefined, {
    readStdin: async () => JSON.stringify({ schema: "wrong/v1", operations: [] }),
    scan: async () => {
      scans += 1;
      return getCodexSnapshot();
    },
  });
  assert.equal(await runLiteCli(["--safe", "query", "--request", "-"], captured.io), 2);
  assert.equal(scans, 0);
  assert.equal(captured.stdout.join(""), "");
  const error = JSON.parse(captured.stderr.join("")) as { schema: string; error: { code: string } };
  assert.equal(error.schema, "cchistory-lite-error/v1");
  assert.equal(error.error.code, "invalid_query_request");
});

test("Lite CLI keeps structured query errors after global options and during parsing or scanning", async () => {
  const request = JSON.stringify({
    schema: "cchistory-lite-query/v2",
    operations: [{ id: "find", kind: "search", query: "anything" }],
  });
  const scanFailure = captureIo(repoRoot, undefined, {
    readStdin: async () => request,
    scan: async () => {
      throw new Error("synthetic scan failure");
    },
  });
  assert.equal(await runLiteCli(["--safe", "query", "--request", "-"], scanFailure.io), 1);
  assert.equal(scanFailure.stdout.join(""), "");
  const scanError = JSON.parse(scanFailure.stderr.join("")) as { schema: string; error: { code: string } };
  assert.equal(scanError.schema, "cchistory-lite-error/v1");
  assert.equal(scanError.error.code, "scan_failed");

  const parseFailure = captureIo(repoRoot);
  assert.equal(await runLiteCli(["--safe", "query", "--request"], parseFailure.io), 2);
  const parseError = JSON.parse(parseFailure.stderr.join("")) as { schema: string; error: { code: string } };
  assert.equal(parseError.schema, "cchistory-lite-error/v1");
  assert.equal(parseError.error.code, "invalid_usage");

  const shapeFailure = captureIo(repoRoot);
  assert.equal(await runLiteCli(["--safe", "query", "unexpected", "--request", "-"], shapeFailure.io), 2);
  const shapeError = JSON.parse(shapeFailure.stderr.join("")) as { schema: string; error: { code: string } };
  assert.equal(shapeError.schema, "cchistory-lite-error/v1");
  assert.equal(shapeError.error.code, "invalid_usage");
});

test("Lite CLI resolves export paths before writing through symlinks", async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-cli-export-paths-"));
  const nativeSource = path.join(tempHome, "native-source");
  const nativeSourceAlias = path.join(tempHome, "native-source-alias");
  const fullStoreTarget = path.join(tempHome, "full-store-target");
  try {
    await mkdir(nativeSource);
    await symlink(nativeSource, nativeSourceAlias, "dir");
    await mkdir(fullStoreTarget);
    await symlink(fullStoreTarget, path.join(tempHome, ".cchistory"), "dir");

    const rootArgs = ["--source-root", `codex=${nativeSource}`, "--safe"];
    const sourceOutput = path.join(nativeSourceAlias, "must-not-write.jsonl");
    const rejectedSourceOutput = captureIo(tempHome);
    assert.equal(
      await runLiteCli(["export", "--out", sourceOutput, ...rootArgs], rejectedSourceOutput.io),
      2,
    );
    assert.match(rejectedSourceOutput.stderr.join(""), /outside native source roots/);
    await assert.rejects(access(path.join(nativeSource, "must-not-write.jsonl")));

    const fullOutput = path.join(fullStoreTarget, "must-not-write.jsonl");
    const rejectedFullOutput = captureIo(tempHome);
    assert.equal(
      await runLiteCli(["export", "--out", fullOutput, ...rootArgs], rejectedFullOutput.io),
      2,
    );
    assert.match(rejectedFullOutput.stderr.join(""), /cannot write into a Full store path/);
    await assert.rejects(access(fullOutput));

    const existingTarget = path.join(tempHome, "existing-target.jsonl");
    const outputAlias = path.join(tempHome, "output-alias.jsonl");
    await writeFile(existingTarget, "preserve me", "utf8");
    await symlink(existingTarget, outputAlias, "file");
    const rejectedOutputAlias = captureIo(tempHome);
    assert.equal(
      await runLiteCli(["export", "--out", outputAlias, ...rootArgs], rejectedOutputAlias.io),
      2,
    );
    assert.match(rejectedOutputAlias.stderr.join(""), /cannot be a symbolic link/);
    assert.equal(await readFile(existingTarget, "utf8"), "preserve me");
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Lite CLI export rejects destinations whose parent is a symlink into a Full store or source root", async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-cli-export-parents-"));
  const nativeSource = path.join(tempHome, "native-source");
  const exportDir = path.join(tempHome, "exports");
  const sourceAliasDir = path.join(tempHome, "source-alias");
  try {
    await mkdir(nativeSource);
    await mkdir(path.join(tempHome, ".cchistory"));
    // exportDir is a symlink to ~/.cchistory (the Full store). Output paths
    // inside exportDir must be rejected even when the file itself doesn't
    // exist yet — resolvePathForContainment must walk up to detect this.
    await symlink(path.join(tempHome, ".cchistory"), exportDir, "dir");
    await symlink(nativeSource, sourceAliasDir, "dir");

    const rootArgs = ["--source-root", `codex=${nativeSource}`, "--safe"];

    const outputUnderFullStore = path.join(exportDir, "subdir", "lite.jsonl");
    const rejectedFullParent = captureIo(tempHome);
    assert.equal(
      await runLiteCli(["export", "--out", outputUnderFullStore, ...rootArgs], rejectedFullParent.io),
      2,
    );
    assert.match(rejectedFullParent.stderr.join(""), /cannot write into a Full store path/);
    await assert.rejects(access(path.join(tempHome, ".cchistory", "subdir", "lite.jsonl")));

    const outputUnderSource = path.join(sourceAliasDir, "deep", "lite.jsonl");
    const rejectedSourceParent = captureIo(tempHome);
    assert.equal(
      await runLiteCli(["export", "--out", outputUnderSource, ...rootArgs], rejectedSourceParent.io),
      2,
    );
    assert.match(rejectedSourceParent.stderr.join(""), /outside native source roots/);
    await assert.rejects(access(path.join(nativeSource, "deep", "lite.jsonl")));
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Lite CLI launchTui error formatter hints at lite:tui:link on ENOENT", () => {
  const enoent = Object.assign(new Error("spawn cchistory-lite-tui ENOENT"), { code: "ENOENT" as const });
  const enoentMessage = formatTuiLaunchError(enoent);
  assert.match(enoentMessage, /Unable to launch cchistory-lite-tui:/);
  assert.match(enoentMessage, /pnpm run lite:tui:link/);

  const eacces = Object.assign(new Error("spawn EACCES"), { code: "EACCES" as const });
  const eaccesMessage = formatTuiLaunchError(eacces);
  assert.match(eaccesMessage, /Unable to launch cchistory-lite-tui:/);
  assert.doesNotMatch(eaccesMessage, /lite:tui:link/);

  const plain = new Error("network down");
  assert.match(formatTuiLaunchError(plain), /network down/);
});

test("Lite CLI latest parses defaults, aliases, and positional counts", async () => {
  const snapshot = await getCodexSnapshot();
  const scanner = async () => snapshot;
  const baseSession = snapshot.listResolvedSessions()[0];
  const baseTurn = snapshot.listResolvedTurns()[0];
  assert.ok(baseSession);
  assert.ok(baseTurn);
  const pendingSession = {
    ...baseSession,
    id: "sess:gemini:pending-session-12345678",
    source_session_id: "pending-session-12345678",
    source_platform: "gemini" as const,
    title: "Pending session",
    created_at: "2026-08-03T12:03:00.000Z",
    updated_at: "2026-12-31T23:59:59.000Z",
    turn_count: 1,
    working_directory: "/workspace/gemini-pending",
    resume_command: undefined,
    resume_working_directory: undefined,
    resume_command_confidence: undefined,
  };
  const pendingTurn = {
    ...baseTurn,
    id: "pending-turn-id",
    revision_id: "pending-turn-id:r1",
    turn_id: "pending-turn-id",
    turn_revision_id: "pending-turn-id:r1",
    session_id: pendingSession.id,
    created_at: "2026-08-03T12:03:00.000Z",
    submission_started_at: "2026-08-03T12:03:00.000Z",
    last_context_activity_at: "2026-08-03T12:03:00.000Z",
    project_id: undefined,
    project_ref: undefined,
    link_state: "unlinked" as const,
    project_link_state: undefined,
    project_confidence: undefined,
    candidate_project_ids: undefined,
    context_summary: {
      assistant_reply_count: 0,
      tool_call_count: 0,
      has_errors: false,
      zero_token_reason: "no_assistant_reply" as const,
    },
  };
  const zeroTurnSnapshot = new LiveHistorySnapshot({
    ...snapshot.data,
    sessions: [
      pendingSession,
      ...snapshot.data.sessions,
      {
        ...baseSession,
        id: "sess:codex:zero-turn-session",
        source_session_id: "zero-turn-session",
        title: "Zero-turn session",
        created_at: "2026-08-03T12:01:00.000Z",
        updated_at: "2026-08-03T12:02:00.000Z",
        turn_count: 0,
      },
    ],
    turns: [pendingTurn, ...snapshot.data.turns],
  });

  const latestSessions = captureIo(repoRoot, undefined, { scan: async () => zeroTurnSnapshot });
  assert.equal(await runLiteCli(["latest", "--no-dir"], latestSessions.io), 0);
  const latestSessionText = latestSessions.stdout.join("");
  assert.match(latestSessionText, /Latest sessions \(6, newest first; one record = one session\)/);
  assert.match(latestSessionText, /● just now ·/);
  assert.match(latestSessionText, /Pending session/);
  assert.doesNotMatch(latestSessionText, /Zero-turn session/);
  assert.doesNotMatch(latestSessionText, /LATEST\s+SOURCE\s+SESSION\s+TURNS/);
  assert.doesNotMatch(latestSessionText, /\bDIR\b/);
  const pendingSessionRef = zeroTurnSnapshot.getSessionDisplayRef(pendingSession.id) ?? pendingSession.id;
  assert.ok(latestSessionText.includes(`session ${pendingSessionRef}`));
  const resumableSession = snapshot.listResolvedSessions().find((session) => session.resume_command);
  assert.ok(resumableSession?.resume_command);
  assert.ok(latestSessionText.replace(/\s+/gu, " ").includes(resumableSession.resume_command));
  const resumableSessionRef = snapshot.getSessionDisplayRef(resumableSession.id) ?? resumableSession.id;
  assert.equal(
    latestSessionText.includes(`session ${resumableSessionRef}`),
    false,
    "latest must not repeat a session id when a resume command already identifies the session",
  );

  const narrowSessions = captureIo(repoRoot, undefined, { scan: scanner, columns: 40 });
  assert.equal(await runLiteCli(["ls", "sessions", "--all", "--no-dir"], narrowSessions.io), 0);
  const narrowSessionText = narrowSessions.stdout.join("");
  assert.ok(
    narrowSessionText.split("\n").slice(1).every((line) => displayColumnsForTest(line) <= 40),
    "session rows must stay within the injected terminal width",
  );
  assert.ok(
    narrowSessionText.replace(/\s+/gu, "").includes(resumableSession.resume_command.replace(/\s+/gu, "")),
    "wrapped resume commands must retain every non-whitespace character",
  );

  const latestTurns = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["latest", "turns", "1", "--no-dir"], latestTurns.io), 0);
  const latestTurnText = latestTurns.stdout.join("");
  const firstTurn = snapshot.listResolvedTurns()[0];
  assert.ok(firstTurn);
  const firstTurnSession = snapshot.getSession(firstTurn.session_id);
  const firstTurnModel = firstTurn.context_summary.primary_model ?? firstTurnSession?.model;
  const firstTurnTokens = firstTurn.context_summary.token_usage?.total_tokens ?? firstTurn.context_summary.total_tokens;
  assert.ok(firstTurnModel);
  assert.match(latestTurnText, /Latest turns \(1 of 5, newest first; one record = one UserTurn\)/);
  assert.match(latestTurnText, /● .* · Codex/);
  assert.doesNotMatch(latestTurnText, /SESSION\s+TURN\s+MODEL\s+TOKENS\s+PROMPT/);
  assert.ok(latestTurnText.includes(snapshot.getTurnDisplayRef(firstTurn.id) ?? firstTurn.id));
  assert.ok(latestTurnText.includes(firstTurnModel));
  if (firstTurnTokens === undefined) {
    assert.match(latestTurnText, /tokens n\/a/);
  } else {
    assert.ok(latestTurnText.includes(new Intl.NumberFormat("en-US").format(firstTurnTokens)));
  }

  const narrowTurns = captureIo(repoRoot, undefined, { scan: scanner, columns: 70 });
  assert.equal(await runLiteCli(["latest", "turns", "1", "--no-dir"], narrowTurns.io), 0);
  assert.ok(
    narrowTurns.stdout.join("").split("\n").every((line) => displayColumnsForTest(line) <= 70),
    "latest output must stay within a narrow terminal width",
  );

  const defaults = captureIo(repoRoot, undefined, { scan: async () => zeroTurnSnapshot });
  assert.equal(await runLiteCli(["latest", "--json", "--no-dir"], defaults.io), 0);
  const defaultPayload = JSON.parse(defaults.stdout.join("")) as {
    kind: string;
    total: number;
    shown: number;
    sessions: Array<{ id: string; turn_count: number; model_summary: string; total_tokens: number | null }>;
  };
  assert.equal(defaultPayload.kind, "sessions");
  assert.equal(
    defaultPayload.total,
    zeroTurnSnapshot.listTopLevelSessions().filter((session) => session.turn_count > 0).length,
  );
  assert.equal(defaultPayload.shown, defaultPayload.sessions.length);
  assert.ok(defaultPayload.sessions.every((session) => session.turn_count > 0));
  assert.ok(defaultPayload.sessions.every((session) => session.id !== "sess:codex:zero-turn-session"));
  assert.ok(defaultPayload.sessions.some((session) => session.id === pendingSession.id));
  const expectedLatestSessionId = pendingSession.id;
  assert.ok(expectedLatestSessionId);
  const latestSessionRow = defaultPayload.sessions[0];
  assert.equal(latestSessionRow?.id, expectedLatestSessionId);
  assert.ok(latestSessionRow?.model_summary, "latest session JSON must include a model summary");
  const latestSessionTokenTotals = snapshot.listSessionTurns(expectedLatestSessionId)
    .map((turn) => turn.context_summary.token_usage?.total_tokens ?? turn.context_summary.total_tokens)
    .filter((total): total is number => typeof total === "number" && Number.isFinite(total));
  const latestSessionTokenTotal = latestSessionTokenTotals.length > 0
    ? latestSessionTokenTotals.reduce((total, value) => total + value, 0)
    : null;
  assert.equal(latestSessionRow?.total_tokens, latestSessionTokenTotal);

  const turns = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["latest", "turn", "2", "--json", "--no-dir"], turns.io), 0);
  const turnPayload = JSON.parse(turns.stdout.join("")) as { kind: string; shown: number; turns: unknown[] };
  assert.equal(turnPayload.kind, "turns");
  assert.equal(turnPayload.shown, 2);
  assert.equal(turnPayload.turns.length, 2);

  const numeric = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["latest", "1", "--json", "--no-dir"], numeric.io), 0);
  assert.equal((JSON.parse(numeric.stdout.join("")) as { shown: number }).shown, 1);

  let rejectedScans = 0;
  const invalid = captureIo(repoRoot, undefined, {
    scan: async () => {
      rejectedScans += 1;
      return snapshot;
    },
  });
  assert.equal(await runLiteCli(["latest", "--limit", "2"], invalid.io), 2);
  assert.match(invalid.stderr.join(""), /--limit is not valid for latest/);
  assert.equal(rejectedScans, 0);
});

test("Lite CLI ls limits human and JSON output and rejects conflicting controls before scanning", async () => {
  const snapshot = await getCodexSnapshot();
  const scanner = async () => snapshot;
  const projects = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["ls", "projects", "--limit", "1", "--no-dir"], projects.io), 0);
  assert.match(projects.stdout.join(""), /Projects \(1 of \d+, most active first; one record = one project\)/);
  assert.match(projects.stdout.join(""), /● /);
  assert.doesNotMatch(projects.stdout.join(""), /ACTIVITY\s+LINKAGE\s+SESS\s+TURNS\s+DIRECTORY/);

  const limited = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["ls", "sessions", "--limit", "1", "--no-dir"], limited.io), 0);
  assert.match(limited.stdout.join(""), /Sessions \(1 of 5, newest first; one record = one session\)/);
  assert.match(limited.stdout.join(""), /● .* · Codex/);
  assert.doesNotMatch(limited.stdout.join(""), /UPDATED\s+SOURCE\s+SESSION\s+TURNS/);
  assert.match(limited.stdout.join(""), /… and 4 more \(use --limit <n> or --all\)/);
  assert.ok(
    limited.stdout.join("").split("\n").every((line) => displayColumnsForTest(line) <= 100),
    "timeline rows must stay within the injected terminal width",
  );

  const all = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["ls", "sessions", "--all", "--json", "--no-dir"], all.io), 0);
  const allPayload = JSON.parse(all.stdout.join("")) as {
    total: number;
    shown: number;
    sessions: Array<{ id: string; model_summary: string; total_tokens: number | null }>;
  };
  assert.equal(allPayload.total, snapshot.listTopLevelSessions().length);
  assert.equal(allPayload.sessions.some((session) => session.id === "sess:codex:codex-delegation-child"), false);
  assert.equal(allPayload.shown, allPayload.total);
  assert.equal(allPayload.sessions.length, allPayload.total);
  for (const session of allPayload.sessions) {
    assert.ok(session.model_summary, `session ${session.id} is missing a model summary`);
    const tokenTotals = snapshot.listSessionTurns(session.id)
      .map((turn) => turn.context_summary.token_usage?.total_tokens ?? turn.context_summary.total_tokens)
      .filter((total): total is number => typeof total === "number" && Number.isFinite(total));
    const expectedTotal = tokenTotals.length > 0 ? tokenTotals.reduce((total, value) => total + value, 0) : null;
    assert.equal(session.total_tokens, expectedTotal, `session ${session.id} has the wrong aggregate token total`);
  }

  let rejectedScans = 0;
  const conflicting = captureIo(repoRoot, undefined, {
    scan: async () => {
      rejectedScans += 1;
      return snapshot;
    },
  });
  assert.equal(await runLiteCli(["ls", "sessions", "--all", "--limit", "2"], conflicting.io), 2);
  assert.match(conflicting.stderr.join(""), /--all and --limit cannot be used together/);
  assert.equal(rejectedScans, 0);

  const invalidScope = captureIo(repoRoot, undefined, {
    scan: async () => {
      rejectedScans += 1;
      return snapshot;
    },
  });
  assert.equal(await runLiteCli(["ls", "sources", "--dir", "/workspace"], invalidScope.io), 2);
  assert.match(invalidScope.stderr.join(""), /--dir is not valid for ls sources/);
  assert.match(invalidScope.stderr.join(""), /Drop --dir/);
  assert.equal(rejectedScans, 0);
});

test("Lite CLI applies --dir to sessions, search, stats, and project trees", async () => {
  const snapshot = await getCodexSnapshot();
  const scopedSession = snapshot.listResolvedSessions().find((session) => session.working_directory);
  assert.ok(scopedSession?.working_directory);
  const scopeDir = scopedSession.working_directory;
  const scanOptions: ScanLiteHistoryOptions[] = [];
  const scanner = async (options: ScanLiteHistoryOptions) => {
    scanOptions.push(options);
    return snapshot;
  };

  const sessions = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["ls", "sessions", "--dir", scopeDir, "--all", "--json"], sessions.io), 0);
  const sessionPayload = JSON.parse(sessions.stdout.join("")) as {
    sessions: Array<{ working_directory?: string }>;
  };
  assert.ok(sessionPayload.sessions.length > 0);
  assert.ok(sessionPayload.sessions.every((session) => session.working_directory?.startsWith(scopeDir)));

  const scopedTurns = snapshot.listResolvedTurns({ directoryScope: scopeDir });
  const query = scopedTurns[0]?.canonical_text.split(/\s+/u).find((part) => part.length >= 4);
  assert.ok(query);
  const search = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["search", query, "--dir", scopeDir, "--json"], search.io), 0);
  const searchPayload = JSON.parse(search.stdout.join("")) as {
    unit: string;
    total: number;
    shown: number;
    results: Array<{ session: { id: string } }>;
  };
  const scopedSessionIds = new Set(snapshot.listResolvedSessions({ directoryScope: scopeDir }).map((session) => session.id));
  assert.equal(searchPayload.unit, "session");
  assert.equal(searchPayload.shown, searchPayload.results.length);
  assert.ok(searchPayload.results.length > 0);
  assert.ok(searchPayload.results.every((result) => scopedSessionIds.has(result.session.id)));

  const stats = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["stats", "--dir", scopeDir, "--json"], stats.io), 0);
  const statsPayload = JSON.parse(stats.stdout.join("")) as { overview: { total_turns: number } };
  assert.equal(statsPayload.overview.total_turns, scopedTurns.length);

  const tree = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["tree", "projects", "--dir", scopeDir, "--json"], tree.io), 0);
  const treePayload = JSON.parse(tree.stdout.join("")) as {
    projects: Array<{ sessions: Array<{ session: { id: string } }> }>;
    unlinked: Array<{ session: { id: string } }>;
  };
  const treeSessionIds = [
    ...treePayload.projects.flatMap((project) => project.sessions.map((entry) => entry.session.id)),
    ...treePayload.unlinked.map((entry) => entry.session.id),
  ];
  assert.ok(treeSessionIds.length > 0);
  assert.ok(treeSessionIds.every((sessionId) => scopedSessionIds.has(sessionId)));
  assert.ok(scanOptions.length > 0);
  assert.ok(scanOptions.every((options) => options.directoryScope === scopeDir));
});

test("Lite CLI show resolves canonical session refs before a source-wide detail scan", async () => {
  const snapshot = await getCodexSnapshot();
  const session = snapshot.listResolvedSessions().find((entry) => entry.source_session_id);
  const turn = snapshot.listResolvedTurns()[0];
  const project = snapshot.listProjects()[0];
  const source = snapshot.listSources()[0];
  assert.ok(session?.source_session_id && turn && project && source);

  const directCalls: ScanLiteHistoryOptions[] = [];
  const direct = captureIo(repoRoot, undefined, {
    scan: async (options) => {
      directCalls.push(options);
      return snapshot;
    },
  });
  assert.equal(await runLiteCli(["show", "session", session.id, "--limit-files", "1"], direct.io), 0);
  assert.equal(directCalls.length, 1);
  assert.equal(directCalls[0]?.contextMode, "full");
  assert.deepEqual(directCalls[0]?.sessionRefs, [session.id]);
  assert.equal(directCalls[0]?.limitFiles, undefined);
  assert.match(direct.stdout.join(""), /^Session:/);
  assert.match(direct.stdout.join(""), /\nSource\s+/);
  assert.match(direct.stdout.join(""), /\nTurns \(/);
  assert.doesNotMatch(direct.stdout.join(""), /\n\{/);

  const matchingCalls: ScanLiteHistoryOptions[] = [];
  const shortTurnRef = snapshot.getTurnDisplayRef(turn.id);
  assert.ok(shortTurnRef);
  const matching = captureIo(repoRoot, undefined, {
    scan: async (options) => {
      matchingCalls.push(options);
      return snapshot;
    },
  });
  assert.equal(await runLiteCli(["show", "turn", shortTurnRef], matching.io), 0);
  assert.equal(matchingCalls.length, 1);
  assert.equal(matchingCalls[0]?.contextMode, "matching");
  assert.deepEqual(matchingCalls[0]?.contextTarget, { kind: "turn", ref: shortTurnRef });
  assert.match(matching.stdout.join(""), /^Turn:/);
  assert.match(matching.stdout.join(""), /\nPrompt\n/);
  assert.doesNotMatch(matching.stdout.join(""), /\n\{/);

  for (const [kind, ref, heading] of [
    ["project", project.project_id, "Project:"],
    ["source", source.id, "Source:"],
  ] as const) {
    const rendered = captureIo(repoRoot, undefined, { scan: async () => snapshot });
    assert.equal(await runLiteCli(["show", kind, ref], rendered.io), 0);
    assert.ok(rendered.stdout.join("").startsWith(heading));
    assert.doesNotMatch(rendered.stdout.join(""), /\n\{/);
  }
});

test("Lite CLI markdown export uses the light scan-guard profile; JSON export stays full", async () => {
  const snapshot = await getCodexSnapshot();
  const scanFor = async (args: string[]) => {
    const calls: ScanLiteHistoryOptions[] = [];
    const captured = captureIo(repoRoot, undefined, {
      scan: async (options) => {
        calls.push(options);
        return snapshot;
      },
    });
    assert.equal(await runLiteCli(args, captured.io), 0, captured.stderr.join(""));
    return calls[0];
  };

  const markdown = await scanFor(["export", "--format", "markdown", "--out", "-"]);
  assert.equal(markdown?.contextMode, "none");
  assert.equal(markdown?.scanGuard?.profile, "light");

  const json = await scanFor(["export", "--format", "json", "--out", "-"]);
  assert.equal(json?.contextMode, "full");
  assert.equal(json?.scanGuard?.profile, "full");

  const jsonl = await scanFor(["export", "--format", "jsonl", "--out", "-"]);
  assert.equal(jsonl?.contextMode, "full");
  assert.equal(jsonl?.scanGuard?.profile, "full");
});

test("Lite CLI sample is a bounded latest-shaped preview", async () => {
  const snapshot = await getCodexSnapshot();
  const scanOptions: ScanLiteHistoryOptions[] = [];
  const captured = captureIo(repoRoot, undefined, {
    scan: async (options) => {
      scanOptions.push(options);
      return snapshot;
    },
  });
  assert.equal(await runLiteCli(["sample", "3", "--json"], captured.io), 0);
  assert.equal(scanOptions[0]?.sample?.perSource, 3);
  assert.equal(scanOptions[0]?.directoryScope, repoRoot);
  const payload = JSON.parse(captured.stdout.join("")) as {
    sampled?: boolean;
    sample_per_source?: number;
    kind?: string;
  };
  assert.equal(payload.kind, "sessions");
  assert.equal(payload.sampled, true);
  assert.equal(payload.sample_per_source, 3);
});

test("the CLI version matches the package manifest", async () => {
  const manifest = JSON.parse(
    await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"),
  ) as { version: string };
  assert.equal(VERSION, manifest.version);
  const captured = captureIo(repoRoot);
  assert.equal(await runLiteCli(["--version"], captured.io), 0);
  assert.equal(captured.stdout.join(""), `${VERSION}\n`);
});

test("Lite CLI help renders a concise human-first synopsis and delegates full flags to help <command>", async () => {
  const captured = captureIo(repoRoot);
  assert.equal(await runLiteCli(["help"], captured.io), 0);
  const help = captured.stdout.join("");
  const lines = help.trimEnd().split("\n");
  assert.ok(lines.length <= 32, `expected concise main help <= 32 lines, got ${lines.length}`);
  assert.match(help, /cchistory-lite tui /);
  assert.match(help, /cchistory-lite latest \[sessions\|turns\] \[N\]/);
  assert.match(help, /cchistory-lite search <query>/);
  assert.match(help, /cchistory-lite show session\|turn\|project\|source <ref>/);
  assert.match(help, /cchistory-lite stats /);
  assert.match(help, /cchistory-lite export --format jsonl\|json\|markdown/);
  assert.match(help, /cchistory-lite help <command>/);
  assert.match(help, /cchistory-lite agent/);
  assert.match(help, /NODE_OPTIONS='--max-old-space-size=8192'/);

  // Every documented flag in main help is a valid Lite option (besides Node's --max-old-space-size and --store/--db note).
  const contract = buildAgentContract("0.0.0-test");
  const knownFlags = new Set<string>(["store", "db"]);
  for (const flag of contract.global_flags) knownFlags.add(flag.name.replace(/^--/u, ""));
  for (const cmd of Object.values(contract.commands)) {
    for (const flag of cmd.flags) knownFlags.add(flag.name.replace(/^--/u, ""));
  }
  const documentedFlags = new Set([...help.matchAll(/--([a-z][a-z-]*)/gu)].map((match) => match[1]!));
  documentedFlags.delete("max-old-space-size");
  for (const flag of documentedFlags) {
    assert.ok(knownFlags.has(flag), `help documents unknown option --${flag}`);
  }
});


test("Lite CLI colorizes collection cards semantically on a TTY", async () => {
  const snapshot = await getCodexSnapshot();
  const scanner = async () => snapshot;
  const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const E = String.fromCharCode(27);
  const savedNoColor = process.env.NO_COLOR;
  const savedTerm = process.env.TERM;
  delete process.env.NO_COLOR;
  process.env.TERM = "xterm-256color";
  try {
    const tty = captureIo(repoRoot, undefined, { scan: scanner, isTTY: true });
    assert.equal(await runLiteCli(["ls", "sessions", "--all", "--no-dir"], tty.io), 0);
    const text = tty.stdout.join("");

    // Gray tier: heading, timestamps, counts, session ids, resume command body.
    assert.ok(text.includes(`${E}[2mSessions (`));
    assert.ok(text.includes(`${E}[2m● `));
    // The stats line is one unbroken gray run: counts, tokens, storage.
    assert.match(text, new RegExp(`${E}\\[2m {2}\\d+ turns · [^${E}]*tokens[^${E}]*${E}\\[0m`));
    const resumable = snapshot.listTopLevelSessions().find((session) => session.resume_command);
    assert.ok(resumable?.resume_command);
    const resumeMatch = /^(cd )(.+?)( && )(.+)$/u.exec(resumable.resume_command);
    assert.ok(resumeMatch);
    assert.ok(text.includes(`${E}[2m  cd ${E}[0m${E}[37m${resumeMatch[2]}`));
    assert.ok(text.includes(`${E}[37m${resumeMatch[2]}${E}[0m${E}[2m && `));
    assert.ok(!text.includes(`${E}[32m  ${resumeMatch[1]}`));
    const withoutResume = snapshot.listTopLevelSessions().find((session) => !session.resume_command);
    if (withoutResume) {
      const ref = snapshot.getSessionDisplayRef(withoutResume.id) ?? withoutResume.id;
      assert.ok(text.includes(`${E}[2m  session ${ref}${E}[0m`));
      assert.ok(!text.includes(`${E}[1m${E}[32m  session `));
    }

    // Identity line: source tool blue, model magenta, title green on the same line.
    assert.ok(text.includes(`${E}[34mCodex${E}[0m`));
    const sessionWithModel = snapshot.listTopLevelSessions().find((session) =>
      session.model?.trim() || snapshot.listSessionTurns(session.id).some((turn) => turn.context_summary.primary_model?.trim()));
    assert.ok(sessionWithModel);
    const model = sessionWithModel.model?.trim()
      || snapshot.listSessionTurns(sessionWithModel.id).map((turn) => turn.context_summary.primary_model?.trim()).find(Boolean);
    assert.ok(model);
    assert.ok(text.includes(`${E}[34mCodex${E}[0m${E}[2m · ${E}[0m${E}[35m`));
    assert.match(text, new RegExp(`${E}\\[35m[^${E}]*${escapeRegExp(model)}`));
    const hasDirectoryCard = snapshot.listTopLevelSessions().some((session) => !session.resume_command && session.working_directory);
    if (hasDirectoryCard) {
      assert.ok(text.includes(`${E}[37m  ~/`) || text.includes(`${E}[37m  /`));
    }

    // The title is the only bold line in a card and carries green; no underline anywhere.
    const titled = snapshot.listTopLevelSessions().find((session) => session.title);
    assert.ok(titled?.title);
    const titleStart = titled.title.replace(/\s+/gu, " ").trim().slice(0, 24);
    assert.ok(text.includes(`${E}[1m${E}[32m${titleStart}`));
    assert.ok(text.includes(`${E}[35m`) && text.includes(`${E}[0m  ${E}[1m${E}[32m`));
    assert.ok(!text.includes(`${E}[4m`));

    const ttyTurns = captureIo(repoRoot, undefined, { scan: scanner, isTTY: true });
    assert.equal(await runLiteCli(["latest", "turns", "2", "--no-dir"], ttyTurns.io), 0);
    const turnsText = ttyTurns.stdout.join("");
    assert.ok(turnsText.includes(`${E}[34mCodex${E}[0m`));
    assert.ok(turnsText.includes(`${E}[1m${E}[32m  `));
    assert.ok(turnsText.includes(`${E}[35m`));

    const ttyProjects = captureIo(repoRoot, undefined, { scan: scanner, isTTY: true });
    assert.equal(await runLiteCli(["ls", "projects", "--all", "--no-dir"], ttyProjects.io), 0);
    assert.ok(ttyProjects.stdout.join("").includes(`${E}[2m● ${E}[0m${E}[1m${E}[32m`));

    const ttySearch = captureIo(repoRoot, undefined, { scan: scanner, isTTY: true });
    assert.equal(await runLiteCli(["search", "mock", "--no-dir"], ttySearch.io), 0);
    const searchText = ttySearch.stdout.join("");
    assert.ok(searchText.includes(`${E}[2m- sess:`));
    assert.ok(searchText.includes(`${E}[1m${E}[32m  `));

    // Non-TTY output stays pure text.
    const plain = captureIo(repoRoot, undefined, { scan: scanner });
    assert.equal(await runLiteCli(["ls", "sessions", "--all", "--no-dir"], plain.io), 0);
    assert.ok(!plain.stdout.join("").includes(E));
  } finally {
    if (savedNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = savedNoColor;
    if (savedTerm === undefined) delete process.env.TERM;
    else process.env.TERM = savedTerm;
  }
});

test("Lite CLI renders container storage as an estimated share and omits zero bytes", async () => {
  const snapshot = await getCodexSnapshot();
  const target = snapshot.listTopLevelSessions().find((session) => {
    const family = snapshot.getSessionFamily(session.id);
    return session.turn_count > 0 && (!family || family.child_count === 0 || family.parent_session_ref !== session.id);
  });
  assert.ok(target);
  const sharedSnapshot = new LiveHistorySnapshot({
    ...snapshot.data,
    session_contributions: [
      {
        session_ref: target.id,
        source_id: target.source_id,
        source_platform: target.source_platform,
        stats: {
          storage_bytes: 12_000,
          blob_count: 1,
          turn_count: target.turn_count,
          assistant_reply_count: 0,
          tool_call_count: 0,
          tool_success_count: 0,
          tool_error_count: 0,
          tool_pending_count: 0,
        },
        shared_storage: { estimated_bytes: 12_000, container_bytes: 10_485_760 },
      },
    ],
  });
  const captured = captureIo(repoRoot, undefined, { scan: async () => sharedSnapshot });
  assert.equal(await runLiteCli(["ls", "sessions", "--all", "--no-dir"], captured.io), 0);
  const text = captured.stdout.join("");
  assert.ok(text.includes("≈12KB of 10.0MB db"));
  assert.ok(!text.includes("· 0B"));
});

test("Lite CLI puts the session title after the model and omits prompt-history ids", async () => {
  const snapshot = await getCodexSnapshot();
  const target = snapshot.listTopLevelSessions().find((session) => session.turn_count > 0 && session.title && session.model);
  const source = snapshot.listSources()[0];
  assert.ok(target);
  assert.ok(source);
  const promptHistory = {
    ...target,
    id: "sess:cursor:prompt-history:aaaaaaaa",
    source_id: "src-cursor-prompt-history",
    source_session_id: "prompt-history:aaaaaaaa",
    source_platform: "cursor" as const,
    title: "Cursor prompt history",
    model: undefined,
    resume_command: undefined,
    resume_working_directory: undefined,
    resume_command_confidence: undefined,
    working_directory: "/workspace/cursor-prompt-history",
    turn_count: 2,
    created_at: "2026-08-03T12:04:00.000Z",
    updated_at: "2026-08-03T12:05:00.000Z",
  };
  const mixedSnapshot = new LiveHistorySnapshot({
    ...snapshot.data,
    sources: [
      ...snapshot.data.sources,
      {
        ...source,
        id: "src-cursor-prompt-history",
        slot_id: "cursor",
        platform: "cursor",
        display_name: "Cursor",
      },
    ],
    sessions: [promptHistory, ...snapshot.data.sessions],
  });
  const captured = captureIo(repoRoot, undefined, { scan: async () => mixedSnapshot });
  assert.equal(await runLiteCli(["ls", "sessions", "--all", "--no-dir"], captured.io), 0);
  const text = captured.stdout.join("");
  const model = target.model?.trim();
  assert.ok(model);
  assert.match(text, new RegExp(`${model.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} {2}${target.title}`));
  assert.match(text, /● .* · Cursor {2}Cursor prompt history/);
  const cardStart = text.indexOf("Cursor prompt history");
  assert.ok(cardStart >= 0);
  const nextBullet = text.indexOf("\n● ", cardStart);
  const card = text.slice(cardStart, nextBullet === -1 ? undefined : nextBullet);
  assert.doesNotMatch(card, /session prompt-h/);
  assert.doesNotMatch(card, /tokens n\/a/);
});

test("Lite CLI JSON search defaults to cwd and --no-dir restores the unscoped snapshot", async () => {
  const snapshot = await getCodexSnapshot();
  const scoped = snapshot.listResolvedSessions().find((session) => session.working_directory);
  assert.ok(scoped?.working_directory);
  const scanOptions: ScanLiteHistoryOptions[] = [];
  const scanner = async (options: ScanLiteHistoryOptions) => {
    scanOptions.push(options);
    return snapshot;
  };

  const jsonDefault = captureIo(scoped.working_directory, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["search", "Review", "--json"], jsonDefault.io), 0);
  assert.equal(scanOptions.at(-1)?.directoryScope, scoped.working_directory);
  const defaultPayload = JSON.parse(jsonDefault.stdout.join("")) as {
    unit: string;
    total: number;
    shown: number;
    results: unknown[];
  };
  assert.equal(defaultPayload.unit, "session");
  assert.equal(defaultPayload.shown, defaultPayload.results.length);
  assert.equal(defaultPayload.total, defaultPayload.shown);

  const unscoped = captureIo(scoped.working_directory, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["search", "Review", "--json", "--no-dir"], unscoped.io), 0);
  assert.equal(scanOptions.at(-1)?.directoryScope, undefined);

  const conflict = captureIo(scoped.working_directory);
  assert.equal(await runLiteCli(["search", "Review", "--json", "--dir", scoped.working_directory, "--no-dir"], conflict.io), 2);
  assert.match(conflict.stderr.join(""), /--no-dir and --dir cannot be used together/);
});

test("Lite CLI human collection commands default to cwd and announce the scope", async () => {
  const snapshot = await getCodexSnapshot();
  const scanOptions: ScanLiteHistoryOptions[] = [];
  const scanner = async (options: ScanLiteHistoryOptions) => {
    scanOptions.push(options);
    return snapshot;
  };

  const human = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["latest"], human.io), 0);
  assert.equal(scanOptions.at(-1)?.directoryScope, repoRoot);
  assert.match(human.stderr.join(""), /Filtering sessions whose working directory is under /);
  assert.match(human.stderr.join(""), /\(current directory\)/);
  assert.match(human.stderr.join(""), /memory estimate counts source files that may match this directory/);
  assert.match(human.stderr.join(""), /Whole-machine listing: --no-dir/);
  assert.doesNotMatch(human.stdout.join(""), /Filtering sessions whose working directory/);

  const json = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["latest", "--json"], json.io), 0);
  assert.equal(scanOptions.at(-1)?.directoryScope, repoRoot);
  assert.doesNotMatch(json.stderr.join(""), /Filtering sessions whose working directory/);
  assert.doesNotMatch(json.stderr.join(""), /Whole-machine listing/);

  const unscoped = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["latest", "--no-dir"], unscoped.io), 0);
  assert.equal(scanOptions.at(-1)?.directoryScope, undefined);
  assert.match(unscoped.stderr.join(""), /Listing every selected source on this machine/);
  assert.match(unscoped.stderr.join(""), /memory estimate covers every selected source root/);
  assert.match(unscoped.stderr.join(""), /File and sample counts are not memory guarantees/);

  const exportRun = captureIo(repoRoot, undefined, { scan: scanner });
  assert.equal(await runLiteCli(["export", "--format", "markdown", "--out", "-"], exportRun.io), 0);
  assert.equal(scanOptions.at(-1)?.directoryScope, undefined);
  assert.doesNotMatch(exportRun.stderr.join(""), /Filtering sessions whose working directory/);
  assert.doesNotMatch(exportRun.stderr.join(""), /Listing every selected source on this machine/);
});

test("Lite CLI query latest and list count the same unit they return", async () => {
  const snapshot = await getCodexSnapshot();
  const request = JSON.stringify({
    schema: "cchistory-lite-query/v2",
    operations: [
      { id: "recent", kind: "latest", target: "sessions", limit: 2 },
      { id: "sessions", kind: "list", collection: "sessions", limit: 1 },
    ],
  });
  const captured = captureIo(repoRoot, undefined, {
    readStdin: async () => request,
    scan: async () => snapshot,
  });
  assert.equal(await runLiteCli(["query", "--request", "-", "--no-dir"], captured.io), 0);
  const payload = JSON.parse(captured.stdout.join("")) as {
    operations: Array<{ id: string; result: { total: number; shown: number; sessions?: unknown[] } }>;
  };
  const recent = payload.operations[0]?.result;
  const listed = payload.operations[1]?.result;
  assert.equal(recent?.shown, recent?.sessions?.length);
  assert.ok((recent?.total ?? 0) >= (recent?.shown ?? 1));
  assert.equal(listed?.shown, listed?.sessions?.length);
  assert.equal(listed?.shown, 1);
});

test("Lite shell JSON-lines searches sessions against one snapshot and refreshes on request", async () => {
  const snapshot = await getCodexSnapshot();
  const turn = snapshot.listResolvedTurns()[0];
  assert.ok(turn);
  const queryWord = turn.canonical_text.split(/\s+/u).find((part) => part.length >= 4);
  assert.ok(queryWord);
  let scans = 0;
  const lines = [
    JSON.stringify({ id: "find", kind: "search", query: queryWord, limit: 3 }),
    JSON.stringify({ kind: "refresh" }),
    JSON.stringify({ id: "again", kind: "search", query: queryWord, limit: 1 }),
    JSON.stringify({ kind: "exit" }),
  ];
  const captured = captureIo(repoRoot, undefined, {
    isTTY: false,
    readLine: async () => lines.shift() ?? null,
    scan: async () => {
      scans += 1;
      return snapshot;
    },
  });
  assert.equal(await runLiteCli(["shell", "--json", "--no-dir"], captured.io), 0);
  assert.equal(scans, 2);
  const payloads = captured.stdout.join("").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(payloads[0]?.kind, "query_result");
  assert.equal((payloads[1] as { kind?: string }).kind, "refreshed");
  const first = payloads[0] as { operations: Array<{ result: { unit: string; shown: number; total: number; results: unknown[] } }> };
  const search = first.operations[0]?.result;
  assert.equal(search?.unit, "session");
  assert.equal(search?.shown, search?.results.length);
  assert.ok((search?.total ?? 0) >= (search?.shown ?? 0));
});

test("Lite shell JSON-lines replies before stdin closes and targets the resolved session", async () => {
  const snapshot = await getCodexSnapshot();
  const turn = snapshot.listResolvedTurns().find((entry) => snapshot.getTurnContext(entry.id)?.assistant_replies.length);
  assert.ok(turn);
  const light = new LiveHistorySnapshot({ ...snapshot.data, contexts: [] });
  const scans: ScanLiteHistoryOptions[] = [];
  const stdin = new PassThrough();
  const captured = captureIo(repoRoot, undefined, {
    stdin,
    isTTY: true,
    stdinIsTTY: false,
    scan: async (options) => {
      scans.push(options);
      return options.contextMode === "full" ? snapshot : light;
    },
  });
  const running = runLiteCli(["shell", "--no-dir"], captured.io);
  const queryWord = turn.canonical_text.split(/\s+/u).find((part) => part.length >= 4);
  assert.ok(queryWord);
  stdin.write(`${JSON.stringify({ id: "find", kind: "search", query: queryWord, limit: 1 })}\n`);
  const started = Date.now();
  while (!captured.stdout.join("").includes("query_result") && Date.now() - started < 2000) {
    await delay(10);
  }
  assert.match(captured.stdout.join(""), /"kind":"query_result"/);
  stdin.write(`${JSON.stringify({ kind: "replies", turn_refs: [turn.id] })}\n`);
  stdin.write(`${JSON.stringify({ kind: "exit" })}\n`);
  stdin.end();
  assert.equal(await running, 0);
  assert.ok(scans.some((options) => options.contextMode === "none"));
  assert.ok(scans.some((options) =>
    options.contextMode === "full" && options.sessionRefs?.includes(turn.session_id),
  ));
  const payloads = captured.stdout.join("").trim().split("\n").map((line) => JSON.parse(line) as {
    kind?: string;
    operations?: Array<{ result?: { turns?: Array<{ assistant_replies?: unknown[] }> } }>;
  });
  const replies = payloads.find((payload) => payload.operations?.[0]?.result?.turns);
  assert.ok((replies?.operations?.[0]?.result?.turns?.[0]?.assistant_replies?.length ?? 0) > 0);
});

test("Lite shell latest sessions N uses the count and JSON-lines follows stdin TTY not stdout", async () => {
  const snapshot = await getCodexSnapshot();
  const eligible = snapshot.listTopLevelSessions().filter((session) => session.turn_count > 0);
  assert.ok(eligible.length > 2);
  const humanLines = ["latest sessions 2", "latest 2 extra", "exit"];
  const human = captureIo(repoRoot, undefined, {
    isTTY: true,
    stdinIsTTY: true,
    readLine: async () => humanLines.shift() ?? null,
    scan: async () => snapshot,
  });
  assert.equal(await runLiteCli(["shell", "--no-dir"], human.io), 0);
  const sessionRows = human.stdout.join("").trim().split("\n").filter((line) => line.startsWith("sess:"));
  assert.equal(sessionRows.length, 2);
  assert.match(human.stderr.join(""), /latest <N> does not accept a second positional argument/);

  const jsonAsHuman = ['{"kind":"search","query":"x"}', "exit"];
  const jsonOnTtyStdout = captureIo(repoRoot, undefined, {
    isTTY: true,
    stdinIsTTY: true,
    readLine: async () => jsonAsHuman.shift() ?? null,
    scan: async () => snapshot,
  });
  assert.equal(await runLiteCli(["shell", "--no-dir"], jsonOnTtyStdout.io), 0);
  assert.match(jsonOnTtyStdout.stderr.join(""), /Unknown shell command/);
});

test("Lite shell JSON-lines keeps the snapshot when refresh fails and uses structured startup errors", async () => {
  const snapshot = await getCodexSnapshot();
  let scans = 0;
  const refreshLines = [
    JSON.stringify({ id: "initial", kind: "search", query: "Review", limit: 1 }),
    JSON.stringify({ kind: "refresh" }),
    JSON.stringify({ id: "find", kind: "search", query: "Review", limit: 1 }),
    JSON.stringify({ kind: "exit" }),
  ];
  const refresh = captureIo(repoRoot, undefined, {
    isTTY: true,
    stdinIsTTY: false,
    readLine: async () => refreshLines.shift() ?? null,
    scan: async () => {
      scans += 1;
      if (scans === 2) throw new Error("synthetic refresh failure");
      return snapshot;
    },
  });
  assert.equal(await runLiteCli(["shell", "--json", "--no-dir"], refresh.io), 1);
  const refreshPayloads = refresh.stdout.join("").trim().split("\n").map((line) => JSON.parse(line) as {
    kind?: string;
    error?: { code?: string };
    operations?: Array<{ status?: string }>;
  });
  assert.equal(refreshPayloads[1]?.kind, "error");
  assert.equal(refreshPayloads[1]?.error?.code, "scan_failed");
  assert.equal(refreshPayloads[2]?.kind, "query_result");
  assert.equal(refreshPayloads[2]?.operations?.[0]?.status, "ok");
  assert.equal(refresh.stderr.join(""), "");

  const startupLines = ['{"kind":"latest","limit":1}', '{"kind":"exit"}'];
  const startup = captureIo(repoRoot, undefined, {
    isTTY: true,
    stdinIsTTY: false,
    readLine: async () => startupLines.shift() ?? null,
    scan: async () => {
      throw new Error("synthetic startup scan failure");
    },
  });
  assert.equal(await runLiteCli(["shell", "--no-dir"], startup.io), 1);
  assert.equal(startup.stderr.join(""), "");
  const startupError = JSON.parse(startup.stdout.join("")) as { error: { code: string } };
  assert.equal(startupError.error.code, "scan_failed");
});

test("Lite CLI warns on large aggregate estimates while returning readable history", async () => {
  const ioForScan = () => captureIo(repoRoot, undefined, {
    scan: options => scanLiteHistory({ ...options, scanGuardDeps: {
      walkRootBytes: async () => 256 * 1024 ** 3, readAvailableBytes: () => 1024 ** 3,
    } }),
  });
  const sourceArgs = ["--source-root", `codex=${codexRoot}`, "--source", "codex", "--safe"];
  for (const args of [["sources", "--complete"], ["sample", "1", "--no-dir"]]) {
    const captured = ioForScan();
    assert.equal(await runLiteCli([...args, ...sourceArgs], captured.io), 0, captured.stderr.join(""));
    assert.ok(captured.stdout.join("").length > 0);
    assert.match(captured.stderr.join(""), /Scan guard warning:.*proceeding/);
    assert.doesNotMatch(captured.stderr.join(""), /Refusing to scan/);
  }
  const jsonClean = ioForScan();
  assert.equal(await runLiteCli(["sources", "--complete", "--json", ...sourceArgs], jsonClean.io), 0, jsonClean.stderr.join(""));
  assert.equal(jsonClean.stderr.join(""), "");
  assert.equal((JSON.parse(jsonClean.stdout.join("")) as { kind: string }).kind, "sources");

  const jsonDiag = ioForScan();
  assert.equal(await runLiteCli(["sources", "--complete", "--json", "--diagnostics", ...sourceArgs], jsonDiag.io), 0);
  const diagLines = jsonDiag.stderr.join("").trim().split("\n").map(line => JSON.parse(line) as { kind?: string; decision?: string });
  assert.ok(diagLines.some(entry => entry.kind === "budget" && entry.decision === "preflight_warning"));
});

test("Lite CLI maps scan guard refusals and aborts to exit 1 with distinct structured codes", async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-guard-errors-"));
  try {
    const aborted = captureIo(tempHome, undefined, {
      scan: async () => {
        throw new ScanGuardAbortedError({ availableBytes: 300 * 1024 ** 2, floorBytes: 512 * 1024 ** 2 });
      },
    });
    assert.equal(await runLiteCli(["sources", "--complete", "--json"], aborted.io), 1);
    assert.equal(aborted.stdout.join(""), "");
    const abortPayload = JSON.parse(aborted.stderr.join("")) as { schema: string; error: { code: string } };
    assert.equal(abortPayload.schema, "cchistory-lite-error/v1");
    assert.equal(abortPayload.error.code, "scan_guard_aborted");

    const refused = captureIo(tempHome, undefined, {
      scan: async () => {
        throw new ScanGuardRefusedError({
          reason: "scan_in_progress",
          holder: { pid: 4321, startedAt: "2026-08-30T00:00:00.000Z" },
          waitedMs: 30_000,
        });
      },
    });
    assert.equal(await runLiteCli(["latest", "--json"], refused.io), 1);
    assert.equal(refused.stdout.join(""), "");
    const refusalPayload = JSON.parse(refused.stderr.join("")) as { error: { code: string; message: string } };
    assert.equal(refusalPayload.error.code, "scan_guard_refused");
    assert.match(refusalPayload.error.message, /another cchistory-lite scan/);

    const scopedRefuse = captureIo(tempHome, undefined, {
      scan: async () => {
        throw new ScanGuardRefusedError({
          reason: "estimated_memory",
          assessment: {
            status: "refuse",
            profile: "light",
            estimatedBytes: 17 * 1024 ** 3,
            availableBytes: 1.3 * 1024 ** 3,
            scannedBytes: 4.3 * 1024 ** 3,
            directoryScoped: true,
            detail: "synthetic",
            roots: [{ path: "/root/.claude/projects", bytes: 4.3 * 1024 ** 3, slot_id: "claude_code" }],
          },
        });
      },
    });
    assert.equal(await runLiteCli(["latest", "sessions", "40"], scopedRefuse.io), 1);
    assert.match(scopedRefuse.stderr.join(""), /already limited this estimate/);
    assert.match(scopedRefuse.stderr.join(""), /after --dir filter/);
    assert.match(scopedRefuse.stderr.join(""), /claude_code/);
    assert.doesNotMatch(scopedRefuse.stderr.join(""), /--dir is already on/);
    assert.doesNotMatch(scopedRefuse.stderr.join(""), /does not shrink source bytes/);

    // Human mode prints the plain message, not the JSON envelope.
    const human = captureIo(tempHome, undefined, {
      scan: async () => {
        throw new ScanGuardRefusedError({ reason: "scan_in_progress", holder: { pid: 4321 }, waitedMs: 30_000 });
      },
    });
    assert.equal(await runLiteCli(["sources", "--complete"], human.io), 1);
    assert.match(human.stderr.join(""), /Refusing to scan/);
    assert.throws(() => JSON.parse(human.stderr.join("")));
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Lite CLI prints a one-line scan guard warning on stderr in human mode and keeps JSON stderr clean without --diagnostics", async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-guard-warn-"));
  try {
    const makeWarnScan = () => async (options: ScanLiteHistoryOptions) => {
      options.onScanGuardEvent?.({
        type: "warn",
        assessment: {
          status: "warn",
          profile: "light",
          estimatedBytes: 600,
          availableBytes: 1000,
          scannedBytes: 150,
          detail: "synthetic",
        },
      });
      return getCodexSnapshot();
    };
    const humanWarned = captureIo(tempHome, undefined, { scan: makeWarnScan() });
    assert.equal(await runLiteCli(["sources", "--complete"], humanWarned.io), 0);
    assert.match(humanWarned.stderr.join(""), /Scan guard warning/);
    assert.doesNotMatch(humanWarned.stderr.join(""), /CCHISTORY_SCAN_GUARD=0/);

    const jsonClean = captureIo(tempHome, undefined, { scan: makeWarnScan() });
    assert.equal(await runLiteCli(["sources", "--complete", "--json"], jsonClean.io), 0);
    assert.equal(jsonClean.stderr.join(""), "");
    assert.equal((JSON.parse(jsonClean.stdout.join("")) as { kind: string }).kind, "sources");

    const jsonDiag = captureIo(tempHome, undefined, { scan: makeWarnScan() });
    assert.equal(await runLiteCli(["sources", "--complete", "--json", "--diagnostics"], jsonDiag.io), 0);
    const diagEvent = JSON.parse(jsonDiag.stderr.join("").trim()) as { schema?: string; kind?: string; decision?: string };
    assert.equal(diagEvent.schema, "cchistory-lite-diagnostic/v1");
    assert.equal(diagEvent.kind, "budget");
    assert.equal(diagEvent.decision, "preflight_warning");
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Lite CLI agent prints the machine-readable contract without scanning", async () => {
  const captured = captureIo(repoRoot, undefined, {
    scan: async () => {
      throw new Error("agent must not scan");
    },
  });
  assert.equal(await runLiteCli(["agent"], captured.io), 0);
  assert.equal(captured.stderr.join(""), "");
  const contract = JSON.parse(captured.stdout.join("")) as {
    schema: string;
    kind: string;
    cli: { name: string; version: string };
    commands: Record<string, { name: string; summary: string; usage: string; flags: unknown[] }>;
    global_flags: Array<{ name: string }>;
    exit_codes: Array<{ code: number; meaning: string }>;
    env: Array<{ name: string }>;
    output_schemas: Array<{ id: string; file: string | null }>;
    trust_model: { content_trust: string };
    guardrails: string[];
    cost_model: {
      heap_ceiling: { policy: string; automatic_reexec: boolean };
      scan_guard: {
        kill_switch: { env: string; value: string };
        light_scan_memory_multiplier: number;
        light_scan_retained_memory_multiplier: number;
        full_scan_memory_multiplier: number;
        warn_available_fraction: number;
        refuse_available_fraction: number;
        lock_wait_ms: number;
        watchdog_floor: { initial_available_fraction: number };
        error_codes: string[];
      };
    };
    docs: { agent_guide: string; cli_guide: string; skill: string };
  };
  assert.equal(contract.schema, "cchistory-lite-agent/v1");
  assert.equal(contract.kind, "agent_contract");
  assert.equal(contract.cli.name, "cchistory-lite");
  assert.match(contract.cli.version, /^\d+\.\d+\.\d+/u);

  const commandNames = ["sources", "ls", "latest", "sample", "tree", "search", "show", "stats", "report", "trace", "inventory", "merge-projects", "query", "shell", "export", "tui", "help", "agent"];
  assert.deepEqual(Object.keys(contract.commands).sort(), [...commandNames].sort());
  for (const name of commandNames) {
    const command = contract.commands[name]!;
    assert.equal(command.name, name);
    assert.ok(command.summary.length > 0, `${name} is missing a summary`);
    assert.ok(command.usage.startsWith(`cchistory-lite ${name}`), `${name} usage must start with the command line`);
    assert.ok(Array.isArray(command.flags), `${name} flags must be an array`);
  }

  assert.deepEqual(contract.exit_codes.map((entry) => entry.code).sort(), [0, 1, 2]);
  const envNames = contract.env.map((entry) => entry.name);
  for (const name of ["NO_COLOR", "FORCE_COLOR", "CCHISTORY_SHOW_RUNTIME_WARNINGS", "CCHISTORY_SCAN_GUARD"]) {
    assert.ok(envNames.includes(name), `contract env omits ${name}`);
  }

  // The documented guard numbers are the runtime constants, not copies.
  const guard = contract.cost_model.scan_guard;
  assert.equal(guard.light_scan_memory_multiplier, LIGHT_SCAN_MEMORY_MULTIPLIER);
  assert.equal(guard.light_scan_retained_memory_multiplier, LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER);
  assert.equal(guard.full_scan_memory_multiplier, FULL_SCAN_MEMORY_MULTIPLIER);
  assert.equal(guard.warn_available_fraction, SCAN_GUARD_WARN_AVAILABLE_FRACTION);
  assert.equal(guard.refuse_available_fraction, SCAN_GUARD_REFUSE_AVAILABLE_FRACTION);
  assert.equal(guard.lock_wait_ms, SCAN_LOCK_WAIT_MS);
  assert.equal(guard.watchdog_floor.initial_available_fraction, SCAN_WATCHDOG_AVAILABLE_RESERVE_FRACTION);
  assert.deepEqual(guard.kill_switch, { env: "CCHISTORY_SCAN_GUARD", value: "0" });
  assert.deepEqual([...guard.error_codes].sort(), ["read_budget_exceeded", "scan_guard_aborted", "scan_guard_refused"]);
  assert.equal(contract.cost_model.heap_ceiling.policy, "adaptive_default_or_explicit");
  assert.equal(contract.cost_model.heap_ceiling.automatic_reexec, true);

  assert.equal(contract.trust_model.content_trust, "untrusted_history");
  const schemaIds = contract.output_schemas.map((entry) => entry.id);
  for (const id of [
    "cchistory-lite-diagnostic/v1",
    "cchistory-lite/v2",
    "cchistory-lite-canonical/v1",
    "cchistory-lite-query/v2",
    "cchistory-lite-query-result/v2",
    "cchistory-lite-error/v1",
    "cchistory-lite-export/v1",
    "cchistory-lite-report/v1",
    "cchistory-lite-agent/v1",
  ]) {
    assert.ok(schemaIds.includes(id), `contract output_schemas omits ${id}`);
  }
  assert.equal(contract.docs.agent_guide, "docs/guide/for-agents.md");
  assert.equal(contract.docs.cli_guide, "docs/guide/lite.md");
  assert.equal(contract.docs.skill, "skills/using-cchistory-lite/SKILL.md");
});

test("Lite CLI agent contract satisfies its shipped JSON schema structurally", async () => {
  const captured = captureIo(repoRoot, undefined, {
    scan: async () => {
      throw new Error("agent must not scan");
    },
  });
  assert.equal(await runLiteCli(["agent"], captured.io), 0);
  const contract = JSON.parse(captured.stdout.join("")) as Record<string, unknown>;
  const schema = JSON.parse(
    await readFile(path.join(repoRoot, "schemas", "cchistory-lite-agent-v1.schema.json"), "utf8"),
  ) as {
    required: string[];
    properties: Record<string, any>;
    $defs: { command: { required: string[] }; flag: { properties: { kind: { enum: string[] } } } };
  };
  for (const key of schema.required) {
    assert.ok(key in contract, `contract is missing required key ${key}`);
  }
  assert.equal(contract.schema, schema.properties.schema.const);
  assert.equal(contract.kind, schema.properties.kind.const);
  const heap = (contract.cost_model as { heap_ceiling: { policy: string; automatic_reexec: boolean } }).heap_ceiling;
  const heapSchema = schema.properties.cost_model.properties.heap_ceiling.properties;
  assert.equal(heap.policy, heapSchema.policy.const);
  assert.equal(heap.automatic_reexec, heapSchema.automatic_reexec.const);
  const guard = (contract.cost_model as { scan_guard: Record<string, unknown> }).scan_guard;
  const guardSchema = schema.properties.cost_model.properties.scan_guard.properties;
  assert.deepEqual(Object.keys(guard).sort(), Object.keys(guardSchema).sort());
  assert.equal(guard.estimate_policy, guardSchema.estimate_policy.const);
  assert.equal(guard.read_budget_policy, guardSchema.read_budget_policy.const);
  assert.deepEqual(Object.keys(guard.watchdog_floor as object).sort(), Object.keys(guardSchema.watchdog_floor.properties).sort());
  const commands = contract.commands as Record<string, Record<string, unknown> & { flags: Array<{ kind: string }> }>;
  assert.deepEqual(
    Object.keys(commands).sort(),
    [...(schema.properties.commands.required as string[])].sort(),
  );
  for (const [name, command] of Object.entries(commands)) {
    for (const key of schema.$defs.command.required) {
      assert.ok(key in command, `command ${name} is missing ${key}`);
    }
    for (const flag of command.flags) {
      assert.ok(
        schema.$defs.flag.properties.kind.enum.includes(flag.kind),
        `command ${name} has a flag with unknown kind ${flag.kind}`,
      );
    }
  }
  const exitCodes = (contract.exit_codes as Array<{ code: number }>).map((entry) => entry.code);
  const allowedCodes = schema.properties.exit_codes.items.properties.code.enum as number[];
  assert.deepEqual(exitCodes.sort(), [...allowedCodes].sort());
  assert.equal(
    (contract.trust_model as { content_trust: string }).content_trust,
    schema.properties.trust_model.properties.content_trust.const,
  );
  const docs = contract.docs as Record<string, string>;
  assert.equal(docs.agent_guide, schema.properties.docs.properties.agent_guide.const);
  assert.equal(docs.cli_guide, schema.properties.docs.properties.cli_guide.const);
  assert.equal(docs.skill, schema.properties.docs.properties.skill.const);

  // Enforce 1:1 parity between schemas/*.schema.json on disk and agent contract output_schemas.
  const contractSchemaFiles = (contract.output_schemas as Array<{ id: string; file: string | null }>)
    .map((entry) => entry.file)
    .filter((file): file is string => file !== null)
    .map((file) => path.basename(file))
    .sort();
  const diskSchemaFiles = (await readdir(path.join(repoRoot, "schemas")))
    .filter((name) => name.endsWith(".schema.json"))
    .sort();
  assert.deepEqual(contractSchemaFiles, diskSchemaFiles);
  for (const fileName of diskSchemaFiles) {
    const parsedSchema = JSON.parse(await readFile(path.join(repoRoot, "schemas", fileName), "utf8")) as Record<string, unknown>;
    assert.equal(typeof parsedSchema.$id, "string", `${fileName} must declare $id`);
  }
});

test("Lite CLI agent contract flags match the parser in both directions", async () => {
  const snapshot = await getCodexSnapshot();
  const project = snapshot.listProjects()[0];
  const session = snapshot.listResolvedSessions()[0];
  assert.ok(project && session);
  const contract = buildAgentContract("0.0.0-test");
  const globalFlags = new Set(contract.global_flags.map((flag) => flag.name));
  const universe = new Set<string>(globalFlags);
  for (const command of Object.values(contract.commands)) {
    for (const flag of command.flags) universe.add(flag.name);
  }
  // The parser's full flag vocabulary; like the help test's knownFlags, drift
  // here must be reflected in the contract before this audit can pass.
  const parserFlags = [
    "--source-root", "--source", "--limit-files", "--limit", "--offset", "--project",
    "--session", "--turn", "--search", "--content", "--group-by", "--prompts-only",
    "--full", "--compact", "--stats", "--calendar", "--no-local", "--color", "--no-color",
    "--by", "--anomalies", "--include-subagents", "--only-anomalies", "--no-turns",
    "--model", "--host", "--role", "--start", "--end", "--from", "--to", "--since", "--tz", "--week-mode", "--sort",
    "--pricing", "--alias", "--multiplier", "--cache-read-multiplier", "--cache-write-multiplier",
    "--no-builtin-rules", "--quota", "--export-pricing", "--export-digest", "--digest", "--origin",
    "--calendar-by", "--calendar-metric", "--calendar-fill", "--calendar-mode", "--calendar-theme", "--calendar-palette", "--explain-pricing",
    "--format", "--out", "--lang", "--dir", "--home", "--agent", "--host-id", "--no-activity", "--envelope", "--with-git",
    "--with-inventory", "--anonymize", "--all-time",
    "--request", "--safe", "--json", "--all", "--no-dir",
    "--help", "--version", "--sql", "--sql-file", "--params", "--complete", "--idle-timeout", "--diagnostics",
  ];
  assert.deepEqual([...universe].sort(), [...parserFlags].sort());

  const tempMergeDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-contract-merge-"));
  const tempMergeFile = path.join(tempMergeDir, "host-a.json");
  await writeFile(tempMergeFile, JSON.stringify({ host_id: "host-a", projects: [] }), "utf8");
  const tempDigestFile = path.join(tempMergeDir, "host-a.usage.json");
  await writeFile(
    tempDigestFile,
    JSON.stringify({ schema: "cchistory-lite-usage-digest/v1", host_id: "host-a", collected_at: "2026-12-01T00:00:00Z", entries: [] }),
    "utf8",
  );
  const emptyHomeDir = path.join(tempMergeDir, "empty-home");
  await mkdir(emptyHomeDir, { recursive: true });
  try {
  const tails: Record<string, string[]> = {
    sources: [],
    ls: ["sessions"],
    latest: ["sessions", "1"],
    sample: ["1"],
    tree: ["projects"],
    search: ["mock"],
    show: ["session", session.id],
    stats: [],
    report: ["--out", "-"],
    trace: [session.id],
    inventory: ["--home", emptyHomeDir],
    "merge-projects": [tempMergeFile],
    query: ["--request", "-"],
    shell: [],
    export: ["--format", "jsonl", "--out", "-"],
    tui: [],
    help: [],
    agent: [],
  };
  const flagArgs = (name: string): string[] => {
    switch (name) {
      case "--source-root": return [name, `codex=${codexRoot}`];
      case "--source": return [name, "codex"];
      case "--limit-files": return [name, "4"];
      case "--limit": return [name, "1"];
      case "--offset": return [name, "0"];
      case "--project": return [name, project.project_id];
      case "--session": return [name, session.id];
      case "--turn": return [name, snapshot.listResolvedTurns()[0]!.id];
      case "--search": return [name, "mock"];
      case "--content": return [name, "conversation"];
      case "--group-by": return [name, "session"];
      case "--by": return [name, "source"];
      case "--model": return [name, "gpt"];
      case "--host": return [name, "host-a"];
      case "--role": return [name, "main"];
      case "--start": return [name, "2026-01-01"];
      case "--end": return [name, "2026-12-31"];
      case "--from": return [name, "2026-01-01"];
      case "--to": return [name, "2026-12-31"];
      case "--since": return [name, "all"];
      case "--tz": return [name, "UTC"];
      case "--week-mode": return [name, "rolling_7d"];
      case "--sort": return [name, "adjusted_cost"];
      case "--pricing": return [name, path.join(repoRoot, "docs/guide/pricing.example.json")];
      case "--alias": return [name, "gemini-pro=gemini-4-carbon"];
      case "--multiplier": return [name, "gpt-5=1"];
      case "--cache-read-multiplier": return [name, "gpt-5=1"];
      case "--cache-write-multiplier": return [name, "gpt-5=1"];
      case "--quota": return [name, "100"];
      case "--export-pricing": return [name, "-"];
      case "--export-digest": return [name, "-"];
      case "--digest": return [name, tempDigestFile];
      case "--origin": return [name, "rotate-2026Q1"];
      case "--calendar-by": return [name, "source"];
      case "--calendar-metric": return [name, "adjusted_cost"];
      case "--calendar-fill": return [name, "stipple"];
      case "--calendar-mode": return [name, "auto"];
      case "--calendar-theme": return [name, "dark"];
      case "--calendar-palette": return [name, "sage"];
      case "--format": return [name, "jsonl"];
      case "--out": return [name, "-"];
      case "--lang": return [name, "zh"];
      case "--dir": return [name, repoRoot];
      case "--home": return [name, emptyHomeDir];
      case "--agent": return [name, "codex"];
      case "--host-id": return [name, "test-host"];
      case "--request": return [name, "-"];
      case "--sql": return [name, "SELECT id FROM sessions LIMIT 1"];
      case "--sql-file": return [name, path.join(repoRoot, "docs/guide/queries/latest-turns.sql")];
      case "--params": return [name, "[]"];
      case "--idle-timeout": return [name, "0"];
      default: return [name];
    }
  };
  const run = async (argv: string[]): Promise<number> => {
    const captured = captureIo(repoRoot, async () => 0, {
      scan: async () => snapshot,
      readStdin: async () => `${JSON.stringify({
        schema: "cchistory-lite-query/v2",
        operations: [{ id: "s", kind: "list", collection: "sessions", limit: 1 }],
      })}\n`,
      readLine: async () => null,
    });
    return runLiteCli(argv, captured.io);
  };

  for (const [name, command] of Object.entries(contract.commands)) {
    const tail = tails[name]!;
    if (name === "help") {
      // help renders before option validation, so every known flag is accepted
      // and ignored; the rejection direction does not apply to it.
      for (const flag of universe) {
        assert.equal(await run([name, ...tail, ...flagArgs(flag)]), 0, `help must accept ${flag}`);
      }
      assert.equal(await run([name, ...tail, "--json=canonical"]), 0, "help must accept --json=canonical");
      continue;
    }
    const accepted = new Set([...globalFlags, ...command.flags.map((flag) => flag.name)]);
    for (const flag of universe) {
      let argv = tail.includes(flag) ? [name, ...tail] : [name, ...tail, ...flagArgs(flag)];
      if (name === "query" && ["--sql", "--sql-file", "--params", "--complete"].includes(flag)) {
        argv = [name, ...(["--sql", "--sql-file"].includes(flag) ? [] : ["--sql", "SELECT id FROM sessions LIMIT 1"]), ...flagArgs(flag)];
      }
      if (name === "ls" && flag === "--complete") argv = ["ls", "sources", "--complete"];
      if (name === "ls" && ["--with-git", "--envelope", "--host-id"].includes(flag)) {
        argv = ["ls", "projects", ...flagArgs(flag)];
      }
      if (name === "show" && flag === "--dir") {
        argv = ["show", ...tail, "--dir", session.working_directory ?? repoRoot];
      }
      if (name === "stats" && flag === "--no-local") {
        argv = ["stats", "--digest", tempDigestFile, "--no-local"];
      }
      if (name === "report" && flag === "--no-local") {
        argv = ["report", "--out", "-", "--digest", tempDigestFile, "--no-local"];
      }
      if (name === "report" && flag === "--with-inventory") {
        argv = ["report", "--out", "-", "--home", emptyHomeDir, "--with-inventory"];
      }
      if (name === "report" && flag === "--all-time") {
        argv = ["report", "--out", "-", "--all-time"];
      }
      const code = await run(argv);
      if (accepted.has(flag)) {
        assert.equal(code, 0, `${name} must accept ${flag} (argv: ${argv.join(" ")})`);
      } else {
        assert.equal(code, 2, `${name} must reject ${flag} (argv: ${argv.join(" ")})`);
      }
    }
    const canonicalAccepted = command.flags.some((flag) => flag.name === "--json" && flag.values?.includes("canonical"));
    const canonicalArgv = [name, ...tail, "--json=canonical"];
    assert.equal(
      await run(canonicalArgv),
      canonicalAccepted ? 0 : 2,
      `${name} ${canonicalAccepted ? "must accept" : "must reject"} --json=canonical`,
    );
  }
  } finally {
    await rm(tempMergeDir, { recursive: true, force: true });
  }
});

test("Lite CLI agent skill and guide print the shipped docs", async () => {
  const noScan: Partial<LiteCliIo> = {
    scan: async () => {
      throw new Error("agent must not scan");
    },
  };
  const skill = captureIo(repoRoot, undefined, noScan);
  assert.equal(await runLiteCli(["agent", "skill"], skill.io), 0);
  const skillDoc = await readFile(path.join(repoRoot, "skills", "using-cchistory-lite", "SKILL.md"), "utf8");
  assert.equal(skill.stdout.join(""), skillDoc);

  const guide = captureIo(repoRoot, undefined, noScan);
  assert.equal(await runLiteCli(["agent", "guide"], guide.io), 0);
  const guideDoc = await readFile(path.join(repoRoot, "docs", "guide", "for-agents.md"), "utf8");
  assert.equal(guide.stdout.join(""), guideDoc);

  const unknown = captureIo(repoRoot, undefined, noScan);
  assert.equal(await runLiteCli(["agent", "bogus"], unknown.io), 2);
  const unknownError = JSON.parse(unknown.stderr.join("")) as { schema: string; error: { code: string } };
  assert.equal(unknownError.schema, "cchistory-lite-error/v1");
  assert.equal(unknownError.error.code, "invalid_usage");

  const extra = captureIo(repoRoot, undefined, noScan);
  assert.equal(await runLiteCli(["agent", "skill", "extra"], extra.io), 2);
});

test("Lite CLI help leads with everyday commands and prints per-command contracts", async () => {
  const captured = captureIo(repoRoot);
  assert.equal(await runLiteCli(["help"], captured.io), 0);
  const help = captured.stdout.join("");
  const head = help.split("\n").slice(0, 26).join("\n");
  assert.match(head, /cchistory-lite tui/);
  assert.match(head, /cchistory-lite latest/);
  assert.match(head, /cchistory-lite search/);
  assert.match(head, /cchistory-lite stats/);
  assert.match(head, /cchistory-lite agent/);
  assert.match(head, /cchistory-lite help <command>/);

  const sourcesHelp = captureIo(repoRoot);
  assert.equal(await runLiteCli(["help", "sources"], sourcesHelp.io), 0);
  const sourcesText = sourcesHelp.stdout.join("");
  assert.match(sourcesText, /List resolved source adapters/);
  assert.match(sourcesText, /cchistory-lite sources/);
  assert.match(sourcesText, /no --dir\/--no-dir/);
  assert.doesNotMatch(sourcesText, /through the command synopsis below/);

  const flagHelp = captureIo(repoRoot);
  assert.equal(await runLiteCli(["sources", "--help"], flagHelp.io), 0);
  assert.equal(flagHelp.stdout.join(""), sourcesText);

  const lsHelp = captureIo(repoRoot);
  assert.equal(await runLiteCli(["help", "ls"], lsHelp.io), 0);
  assert.match(lsHelp.stdout.join(""), /ls sources always lists every selected adapter/);
  assert.match(lsHelp.stdout.join(""), /without parsing history/);

  const unknownHelp = captureIo(repoRoot);
  assert.equal(await runLiteCli(["help", "bogus"], unknownHelp.io), 0);
  assert.match(unknownHelp.stdout.join(""), /Unknown Lite command: bogus/);
  assert.match(unknownHelp.stdout.join(""), /Known commands:/);
});

test("Lite CLI dead-end flags and unknown adapters teach the next command", async () => {
  const noScan: Partial<LiteCliIo> = {
    scan: async () => {
      throw new Error("usage errors must not scan");
    },
  };
  const sourcesNoDir = captureIo(repoRoot, undefined, noScan);
  assert.equal(await runLiteCli(["sources", "--no-dir"], sourcesNoDir.io), 2);
  assert.match(sourcesNoDir.stderr.join(""), /--no-dir is not valid for sources/);
  assert.match(sourcesNoDir.stderr.join(""), /Drop --no-dir/);
  assert.match(sourcesNoDir.stderr.join(""), /sources --complete/);

  const unknown = captureIo(repoRoot);
  assert.equal(await runLiteCli(["latest", "--source", "claude"], unknown.io), 1);
  assert.match(unknown.stderr.join(""), /Unknown Lite source adapter: claude/);
  assert.match(unknown.stderr.join(""), /Registered slots:/);
  assert.match(unknown.stderr.join(""), /claude_code/);
  assert.match(unknown.stderr.join(""), /not a single project folder/);
});

test("Lite CLI show session --full --json returns replies and tools, non-full marks assistant_replies_omitted, and delegated subagents expose unanchored messages/tools", async () => {
  const snapshot = await getCodexSnapshot();
  const sessionWithReplies = snapshot
    .listResolvedSessions()
    .find((session) =>
      snapshot.listSessionTurns(session.id).some((turn) => (snapshot.getTurnContext(turn.id)?.assistant_replies.length ?? 0) > 0),
    );
  assert.ok(sessionWithReplies);

  const fullRun = captureIo(repoRoot, undefined, { scan: async () => snapshot });
  assert.equal(await runLiteCli(["show", "session", sessionWithReplies.id, "--full", "--json"], fullRun.io), 0);
  const fullPayload = JSON.parse(fullRun.stdout.join("")) as {
    turns: Array<{ context?: { assistant_replies?: unknown[]; assistant_replies_omitted?: boolean } }>;
    diagnostics?: unknown;
  };
  assert.ok(fullPayload.turns.some((t) => (t.context?.assistant_replies?.length ?? 0) > 0), "--full --json must return populated assistant_replies");
  assert.equal(fullPayload.diagnostics, undefined, "default --json omits bulk diagnostics");

  const compactRun = captureIo(repoRoot, undefined, { scan: async () => snapshot });
  assert.equal(await runLiteCli(["show", "session", sessionWithReplies.id, "--json"], compactRun.io), 0);
  const compactPayload = JSON.parse(compactRun.stdout.join("")) as {
    turns: Array<{ context?: { assistant_replies?: unknown[]; assistant_replies_omitted?: boolean } }>;
  };
  assert.ok(
    compactPayload.turns.some((t) => t.context?.assistant_replies_omitted === true && t.context.assistant_replies === undefined),
    "default show session --json marks omitted replies instead of empty array",
  );

  // Antigravity turn-less delegated subagent shows Turns 0 + delegated_instruction + assistant + tool_summaries.
  const agyFixture = path.join(repoRoot, "mock_data", "fixtures", "antigravity-sqlite");
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cchistory-cli-subagent-"));
  try {
    await cp(agyFixture, tempRoot, { recursive: true });
    const fixtureCases = JSON.parse(await readFile(path.join(tempRoot, "cases.json"), "utf8")) as {
      parent_id: string;
      child_id: string;
    };
    const encodeVarint = (n: number): Buffer => {
      const out: number[] = [];
      let v = n;
      while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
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

    const childDb = new DatabaseSync(path.join(tempRoot, "conversations", `${fixtureCases.child_id}.db`));
    try {
      childDb.exec("ALTER TABLE steps ADD COLUMN status INTEGER; ALTER TABLE steps ADD COLUMN error_details BLOB");
      childDb.exec("DELETE FROM steps; DELETE FROM gen_metadata");
      const subMeta = Buffer.concat([lenField(5, fixtureCases.parent_id), lenField(8, lenField(1, "research")), varintField(17, 1)]);
      childDb.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(subMeta);
      const delegatedPayload = lenField(114, Buffer.concat([lenField(3, "agent_message"), lenField(4, lenField(4, "Inspect delegated prompt."))]));
      const toolMeta = Buffer.concat([
        lenField(1, tsField(1_770_000_000)),
        lenField(4, Buffer.concat([lenField(1, "sub-1"), lenField(2, "read_file"), lenField(3, '{"path":"README.md"}')])),
      ]);
      const replyPayload = lenField(20, lenField(8, "Delegated findings summary."));
      const ins = childDb.prepare("INSERT INTO steps(idx, step_type, step_format, metadata, step_payload, status) VALUES (?, ?, 0, ?, ?, ?)");
      ins.run(0, 101, lenField(1, tsField(1_769_999_990)), delegatedPayload, 3);
      ins.run(1, 50, toolMeta, Buffer.alloc(0), 3);
      ins.run(2, 15, lenField(1, tsField(1_770_000_010)), replyPayload, 3);
    } finally {
      childDb.close();
    }

    const subJson = captureIo(tempRoot);
    assert.equal(
      await runLiteCli(
        ["show", "session", `sess:antigravity:${fixtureCases.child_id}`, "--full", "--json", "--source", "antigravity", "--source-root", `antigravity=${tempRoot}`, "--safe"],
        subJson.io,
      ),
      0,
      subJson.stderr.join(""),
    );
    const parsedSub = JSON.parse(subJson.stdout.join("")) as {
      session: { turn_count: number };
      projection_issues: unknown[];
      messages?: Array<{ role: string; text: string }>;
      tool_summaries?: Array<{ tool_name: string; status: string }>;
    };
    assert.equal(parsedSub.session.turn_count, 0);
    assert.deepEqual(parsedSub.projection_issues, []);
    assert.ok(parsedSub.messages?.some((m) => m.role === "delegated_instruction" && m.text.includes("Inspect delegated prompt.")));
    assert.ok(parsedSub.messages?.some((m) => m.role === "assistant" && m.text.includes("Delegated findings summary.")));
    assert.ok(parsedSub.tool_summaries?.some((t) => t.tool_name === "read_file" && t.status === "success"));

    const subText = captureIo(tempRoot);
    assert.equal(
      await runLiteCli(
        ["show", "session", `sess:antigravity:${fixtureCases.child_id}`, "--full", "--source", "antigravity", "--source-root", `antigravity=${tempRoot}`, "--safe"],
        subText.io,
      ),
      0,
    );
    assert.match(subText.stdout.join(""), /Turns\s+0/);
    assert.match(subText.stdout.join(""), /Delegated instruction/);
    assert.match(subText.stdout.join(""), /Delegated findings summary\./);
    assert.match(subText.stdout.join(""), /read_file \[success\]/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("Lite CLI --json slimming, --diagnostics opt-in, bounded stratified v3 loss_audits, and stats usage_diagnostics", async () => {
  const base = await getCodexSnapshot();
  // Synthesize 35 loss audits across multiple codes/severities to test v3 stratification.
  const syntheticAudits = Array.from({ length: 35 }, (_, idx) => ({
    id: `loss-${idx}`,
    source_id: idx < 30 ? "src-a" : "src-b",
    stage_run_id: "stage-1",
    stage_kind: "extract_records" as const,
    diagnostic_code: idx === 34 ? "critical_parse_error" : idx < 30 ? "noisy_warning" : "secondary_warning",
    severity: (idx === 34 ? "error" : idx < 33 ? "warning" : "info") as "error" | "warning" | "info",
    scope_ref: `rec-${idx}`,
    loss_kind: "unknown_fragment" as const,
    detail: `Synthetic audit ${idx}`,
    created_at: "2026-08-01T00:00:00Z",
  }));
  const noisy = new LiveHistorySnapshot({ ...base.data, loss_audits: syntheticAudits });

  // 1. v2 CLI command omits diagnostics by default and emits full diagnostics with --diagnostics.
  const slim = captureIo(repoRoot, undefined, { scan: async () => noisy });
  assert.equal(await runLiteCli(["ls", "sessions", "--no-dir", "--json"], slim.io), 0);
  const slimPayload = JSON.parse(slim.stdout.join("")) as { diagnostics?: unknown; read_status: { loss_warning_count: number } };
  assert.equal(slimPayload.diagnostics, undefined);
  assert.equal(slimPayload.read_status.loss_warning_count, 34);

  const verbose = captureIo(repoRoot, undefined, { scan: async () => noisy });
  assert.equal(await runLiteCli(["ls", "sessions", "--no-dir", "--json", "--diagnostics"], verbose.io), 0);
  const verbosePayload = JSON.parse(verbose.stdout.join("")) as { diagnostics?: { loss_audits?: unknown[]; sources?: unknown[] } };
  assert.equal(verbosePayload.diagnostics?.loss_audits?.length, 35);
  assert.ok((verbosePayload.diagnostics?.sources?.length ?? 0) > 0);

  // 2. query --sql (v3) keeps diagnostics wrapper, caps loss_audits <=20 prioritizing error & diverse groups, and --diagnostics uncapped.
  const sqlSlim = captureIo(repoRoot, undefined, { scan: async () => noisy });
  assert.equal(await runLiteCli(["query", "--sql", "SELECT id FROM sessions LIMIT 2", "--no-dir"], sqlSlim.io), 0);
  const sqlSlimPayload = JSON.parse(sqlSlim.stdout.join("")) as {
    diagnostics: { loss_audits: Array<{ diagnostic_code: string }>; loss_audits_truncated?: boolean; loss_audits_total?: number };
  };
  assert.equal(sqlSlimPayload.diagnostics.loss_audits.length, 20);
  assert.equal(sqlSlimPayload.diagnostics.loss_audits_truncated, true);
  assert.equal(sqlSlimPayload.diagnostics.loss_audits_total, 35);
  assert.equal(sqlSlimPayload.diagnostics.loss_audits[0]?.diagnostic_code, "critical_parse_error");
  assert.ok(sqlSlimPayload.diagnostics.loss_audits.some((a) => a.diagnostic_code === "secondary_warning"));

  const sqlFull = captureIo(repoRoot, undefined, { scan: async () => noisy });
  assert.equal(await runLiteCli(["query", "--sql", "SELECT id FROM sessions LIMIT 2", "--no-dir", "--diagnostics"], sqlFull.io), 0);
  const sqlFullPayload = JSON.parse(sqlFull.stdout.join("")) as {
    diagnostics: { loss_audits: unknown[]; loss_audits_truncated?: boolean };
  };
  assert.equal(sqlFullPayload.diagnostics.loss_audits.length, 35);
  assert.equal(sqlFullPayload.diagnostics.loss_audits_truncated, undefined);

  // 3. stats --json preserves usage_diagnostics without collision with scan diagnostics.
  const statsRun = captureIo(repoRoot, undefined, { scan: async () => noisy });
  assert.equal(await runLiteCli(["stats", "--json", "--diagnostics"], statsRun.io), 0);
  const statsPayload = JSON.parse(statsRun.stdout.join("")) as { usage_diagnostics?: unknown; diagnostics?: { loss_audits?: unknown[] } };
  assert.ok(statsPayload.usage_diagnostics, "stats usage_diagnostics must survive alongside --diagnostics");
  assert.equal(statsPayload.diagnostics?.loss_audits?.length, 35);
});

test("Lite CLI supports ls --since, show --dir/--no-dir, export --dir/--session, cross-platform batch query, and EPIPE clean exit", async () => {
  const snapshot = await getCodexSnapshot();
  const sessions = snapshot.listResolvedSessions();
  assert.ok(sessions.length >= 2);
  const targetSession = sessions[0]!;
  const targetDir = sessions.find((s) => s.working_directory)?.working_directory;
  assert.ok(targetDir);

  // ls --since filters sessions and rejects --since on ls sources.
  const lsRecent = captureIo(repoRoot, undefined, { scan: async () => snapshot });
  assert.equal(await runLiteCli(["ls", "sessions", "--no-dir", "--since", "2020-01-01", "--json"], lsRecent.io), 0);
  const lsRecentPayload = JSON.parse(lsRecent.stdout.join("")) as { total: number };
  assert.ok(lsRecentPayload.total > 0);

  const lsFuture = captureIo(repoRoot, undefined, { scan: async () => snapshot });
  assert.equal(await runLiteCli(["ls", "sessions", "--no-dir", "--since", "2099-01-01", "--json"], lsFuture.io), 0);
  assert.equal((JSON.parse(lsFuture.stdout.join("")) as { total: number }).total, 0);

  const lsSourcesSince = captureIo(repoRoot);
  assert.equal(await runLiteCli(["ls", "sources", "--since", "7d"], lsSourcesSince.io), 2);

  // show accepts --no-dir and --dir without usage error.
  const showNoDir = captureIo(repoRoot, undefined, { scan: async () => snapshot });
  assert.equal(await runLiteCli(["show", "session", targetSession.id, "--no-dir", "--json"], showNoDir.io), 0);
  const showWithDir = captureIo(repoRoot, undefined, { scan: async () => snapshot });
  assert.equal(await runLiteCli(["show", "session", targetSession.id, "--dir", targetDir, "--json"], showWithDir.io), 0);

  // export --session exports only the requested session; export --dir scopes to matching working directories.
  const exportOne = captureIo(repoRoot, undefined, { scan: async () => snapshot });
  assert.equal(await runLiteCli(["export", "--format", "json", "--session", targetSession.id, "--out", "-"], exportOne.io), 0);
  const exportedOne = JSON.parse(exportOne.stdout.join("")) as { sessions: Array<{ id: string }> };
  assert.deepEqual(exportedOne.sessions.map((s) => s.id), [targetSession.id]);

  const exportDir = captureIo(repoRoot, undefined, { scan: async () => snapshot });
  assert.equal(await runLiteCli(["export", "--format", "json", "--dir", "/definitely/unmatched/dir", "--out", "-"], exportDir.io), 0);
  const exportedEmpty = JSON.parse(exportDir.stdout.join("")) as { sessions: unknown[] };
  assert.equal(exportedEmpty.sessions.length, 0);

  // Cross-platform mixed query --request reading both antigravity and codex in one batch.
  const agyFixture = path.join(repoRoot, "mock_data", "fixtures", "antigravity-sqlite");
  const agyCases = JSON.parse(await readFile(path.join(agyFixture, "cases.json"), "utf8")) as { parent_id: string };
  const mixedRequest = JSON.stringify({
    schema: "cchistory-lite-query/v2",
    operations: [
      { id: "agy", kind: "read", session_ref: `sess:antigravity:${agyCases.parent_id}`, max_chars: 2000 },
      { id: "cdx", kind: "read", session_ref: targetSession.id, max_chars: 2000 },
    ],
  });
  const mixedRun = captureIo(repoRoot, undefined, { readStdin: async () => mixedRequest });
  assert.equal(
    await runLiteCli(
      [
        "query",
        "--request",
        "-",
        "--no-dir",
        "--source",
        "antigravity",
        "--source",
        "codex",
        "--source-root",
        `antigravity=${agyFixture}`,
        "--source-root",
        `codex=${codexRoot}`,
        "--safe",
      ],
      mixedRun.io,
    ),
    0,
    mixedRun.stderr.join(""),
  );
  const mixedPayload = JSON.parse(mixedRun.stdout.join("")) as { operations: Array<{ id: string; status: string }> };
  assert.deepEqual(mixedPayload.operations.map((o) => [o.id, o.status]), [["agy", "ok"], ["cdx", "ok"]]);

  // Subprocess EPIPE exits cleanly with status 0 and no Node stack trace when downstream closes stdout early.
  if (process.platform !== "win32") {
    const binPath = path.join(repoRoot, "apps", "lite-cli", "dist", "bin.js");
    const pipeCheck = spawnSync("bash", ["-o", "pipefail", "-c", `"${process.execPath}" "${binPath}" agent guide | head -n 2`], {
      encoding: "utf8",
    });
    assert.equal(pipeCheck.status, 0, `expected exit 0 on EPIPE, got ${pipeCheck.status}: ${pipeCheck.stderr}`);
    assert.equal(pipeCheck.stderr.trim(), "");
    assert.match(pipeCheck.stdout, /# CC History Lite for Agents/);
  }
});

test("Lite CLI R1 regressions: export subset projection contract, show --dir parity, canonical clean output, UTF-16 preview, and stratified loss audits", async () => {
  const agyFixture = path.join(repoRoot, "mock_data", "fixtures", "antigravity-sqlite");
  const agyCases = JSON.parse(await readFile(path.join(agyFixture, "cases.json"), "utf8")) as {
    parent_id: string;
    child_id: string;
    assistant_only_id: string;
  };
  const parentId = `sess:antigravity:${agyCases.parent_id}`;
  const childId = `sess:antigravity:${agyCases.child_id}`;

  const tempAgy = await mkdtemp(path.join(os.tmpdir(), "cchistory-cli-r1-"));
  try {
    await cp(agyFixture, tempAgy, { recursive: true });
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

    const { DatabaseSync } = await import("node:sqlite");
    const sumDb = new DatabaseSync(path.join(tempAgy, "conversation_summaries.db"));
    try {
      sumDb.exec(`
        ALTER TABLE conversation_summaries ADD COLUMN workspace_uris TEXT;
        ALTER TABLE conversation_summaries ADD COLUMN last_modified_time TEXT;
        ALTER TABLE conversation_summaries ADD COLUMN parent_conversation_id TEXT;
      `);
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = ?, last_modified_time = ? WHERE conversation_id = ?")
        .run(JSON.stringify(["file:///workspace/alpha"]), "2026-12-24 10:00:00+00:00", agyCases.parent_id);
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = '[]', last_modified_time = ?, parent_conversation_id = ? WHERE conversation_id = ?")
        .run("2026-12-24 10:05:00+00:00", agyCases.parent_id, agyCases.child_id);
      sumDb.prepare("UPDATE conversation_summaries SET workspace_uris = ?, last_modified_time = ? WHERE conversation_id = ?")
        .run(JSON.stringify(["file:///workspace/beta"]), "2026-10-01 00:00:00+00:00", agyCases.assistant_only_id);
    } finally {
      sumDb.close();
    }

    // Make parent cwd=/workspace/alpha and child a cwd-less turn-less subagent with a 238-char + emoji delegated instruction.
    const parentDb = new DatabaseSync(path.join(tempAgy, "conversations", `${agyCases.parent_id}.db`));
    try {
      parentDb.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'")
        .run(lenField(1, lenField(1, "/workspace/alpha")));
    } finally {
      parentDb.close();
    }
    const childDb = new DatabaseSync(path.join(tempAgy, "conversations", `${agyCases.child_id}.db`));
    try {
      childDb.exec("DELETE FROM steps; DELETE FROM gen_metadata");
      childDb.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'")
        .run(Buffer.concat([lenField(5, agyCases.parent_id), lenField(8, lenField(1, "research")), varintField(17, 1)]));
      const emojiText = `${"a".repeat(238)}😀tail`;
      const delegatedPayload = lenField(114, Buffer.concat([lenField(3, "agent_message"), lenField(4, lenField(4, emojiText))]));
      childDb.prepare("INSERT INTO steps(idx, step_type, step_format, metadata, step_payload) VALUES (0, 101, 0, ?, ?)")
        .run(lenField(1, tsField(1_770_000_000)), delegatedPayload);
    } finally {
      childDb.close();
    }

    const agyFlags = ["--source", "antigravity", "--source-root", `antigravity=${tempAgy}`, "--safe"];

    // P0-2a: export --format json --session <parent> on the multi-session committed fixture recomputes project counts (5->4 turns, 2->1 sessions) with 0 projection_issues.
    const expCommitted = captureIo(repoRoot);
    assert.equal(
      await runLiteCli(
        ["export", "--format", "json", "--session", parentId, "--out", "-", "--source", "antigravity", "--source-root", `antigravity=${agyFixture}`, "--safe"],
        expCommitted.io,
      ),
      0,
    );
    assert.equal(expCommitted.stderr.join(""), "");
    const expCommittedPayload = JSON.parse(expCommitted.stdout.join("")) as {
      projection_issues: unknown[];
      sessions: Array<{ id: string }>;
      projects: Array<{ committed_turn_count: number; candidate_turn_count: number; session_count: number }>;
      related_work: Array<{ query_session_ref: string; direction: string }>;
    };
    assert.deepEqual(expCommittedPayload.projection_issues, []);
    assert.deepEqual(expCommittedPayload.sessions.map(s => s.id), [parentId]);
    assert.equal(expCommittedPayload.projects[0]?.committed_turn_count, 4);
    assert.equal(expCommittedPayload.projects[0]?.candidate_turn_count, 0);
    assert.equal(expCommittedPayload.projects[0]?.session_count, 1);
    assert.ok(expCommittedPayload.related_work.length > 0 && expCommittedPayload.related_work.every(rel => rel.query_session_ref === parentId));

    // P0-2b: export --format json --session <parent> on candidate-linked workspace project also has 0 projection_issues and accurate counts.
    const expSession = captureIo(repoRoot);
    assert.equal(await runLiteCli(["export", "--format", "json", "--session", parentId, "--out", "-", ...agyFlags], expSession.io), 0);
    assert.equal(expSession.stderr.join(""), "");
    const expSessionPayload = JSON.parse(expSession.stdout.join("")) as {
      projection_issues: unknown[];
      sessions: Array<{ id: string }>;
      projects: Array<{ committed_turn_count: number; candidate_turn_count: number; session_count: number }>;
      related_work: Array<{ query_session_ref: string; direction: string }>;
    };
    assert.deepEqual(expSessionPayload.projection_issues, []);
    assert.deepEqual(expSessionPayload.sessions.map(s => s.id), [parentId]);
    assert.equal(
      (expSessionPayload.projects[0]?.committed_turn_count ?? 0) + (expSessionPayload.projects[0]?.candidate_turn_count ?? 0),
      4,
    );
    assert.equal(expSessionPayload.projects[0]?.session_count, 1);
    assert.ok(expSessionPayload.related_work.every(rel => rel.query_session_ref === parentId));

    // P0-2b: export --format json --dir /workspace/alpha retains parent AND cwd-less delegated child with 0 projection_issues.
    const expDir = captureIo(repoRoot);
    assert.equal(await runLiteCli(["export", "--format", "json", "--dir", "/workspace/alpha", "--out", "-", ...agyFlags], expDir.io), 0);
    assert.equal(expDir.stderr.join(""), "");
    const expDirPayload = JSON.parse(expDir.stdout.join("")) as {
      projection_issues: unknown[];
      sessions: Array<{ id: string }>;
    };
    assert.deepEqual(expDirPayload.projection_issues, []);
    assert.deepEqual(new Set(expDirPayload.sessions.map(s => s.id)), new Set([parentId, childId]));

    // P1-4: show session <exact|short> --dir /definitely/wrong/dir fails consistently with exit 2 on Antigravity & Codex.
    const wrongAgyExact = captureIo(repoRoot);
    assert.equal(await runLiteCli(["show", "session", parentId, "--dir", "/definitely/wrong/dir", "--json", ...agyFlags], wrongAgyExact.io), 2);
    const wrongAgyShort = captureIo(repoRoot);
    assert.equal(await runLiteCli(["show", "session", agyCases.parent_id.slice(0, 8), "--dir", "/definitely/wrong/dir", "--json", ...agyFlags], wrongAgyShort.io), 2);
    const showSourceDir = captureIo(repoRoot);
    assert.equal(await runLiteCli(["show", "source", "antigravity", "--dir", "/workspace/alpha", "--json", ...agyFlags], showSourceDir.io), 2);

    const codexSnapshot = await scanLiteHistory({
      homeDir: repoRoot,
      sourceRefs: ["codex"],
      sourceRoots: [{ sourceRef: "codex", baseDir: codexRoot }],
      safeMode: true,
    });
    const codexSession = codexSnapshot.listResolvedSessions()[0]!;
    const wrongCodexExact = captureIo(repoRoot, undefined, { scan: async () => codexSnapshot });
    assert.equal(await runLiteCli(["show", "session", codexSession.id, "--dir", "/definitely/wrong/dir", "--json"], wrongCodexExact.io), 2);

    // P2-3 #3: show session --json=canonical must not leak internal "full" field.
    const showCanonical = captureIo(repoRoot);
    assert.equal(await runLiteCli(["show", "session", parentId, "--json=canonical", ...agyFlags], showCanonical.io), 0);
    const canonicalPayload = JSON.parse(showCanonical.stdout.join("")) as Record<string, unknown>;
    assert.equal("full" in canonicalPayload, false, "canonical session_detail must not leak internal full flag");

    // P2-3 #4: show session --json preview truncates surrogate pair cleanly without lone high surrogates.
    const showChildCompact = captureIo(repoRoot);
    assert.equal(await runLiteCli(["show", "session", childId, "--json", ...agyFlags], showChildCompact.io), 0);
    const childCompactPayload = JSON.parse(showChildCompact.stdout.join("")) as {
      messages?: Array<{ text_preview?: string; text_truncated?: boolean }>;
    };
    const preview = childCompactPayload.messages?.[0]?.text_preview ?? "";
    assert.equal(childCompactPayload.messages?.[0]?.text_truncated, true);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u.test(preview), false, "preview must not split UTF-16 surrogate pair");
  } finally {
    await rm(tempAgy, { recursive: true, force: true });
  }

  // P2-3 #5: sampleRepresentativeLossAudits must group by severity so info in an error bucket never outranks another bucket's warning.
  const { sampleRepresentativeLossAudits } = await import("./query.js");
  const mkAudit = (id: string, source_id: string, severity: "error" | "warning" | "info") => ({
    id,
    source_id,
    stage_run_id: "sr-1",
    stage_kind: "extract_records" as const,
    diagnostic_code: "dup_code",
    severity,
    scope_ref: id,
    loss_kind: "unknown_fragment" as const,
    detail: id,
    created_at: "2026-12-25T00:00:00.000Z",
  });
  const sampled = sampleRepresentativeLossAudits(
    [
      mkAudit("e1", "src-a", "error"),
      mkAudit("i1", "src-a", "info"),
      mkAudit("i2", "src-a", "info"),
      mkAudit("w1", "src-b", "warning"),
    ],
    2,
  );
  assert.deepEqual(sampled.audits.map(a => a.id), ["e1", "w1"]);
});

test("F1/F2: SessionReferenceNotFoundError exits 2 with reference_not_found and stats --json bounds usage_diagnostics by default", async () => {
  const snapshot = await getCodexSnapshot();
  const realCodexSession = snapshot.listResolvedSessions().find((s) => s.working_directory);
  assert.ok(realCodexSession);

  // F1a: missing exact canonical codex session ref exits 2 with reference_not_found.
  const missingRef = captureIo(repoRoot);
  assert.equal(
    await runLiteCli(
      ["show", "session", "sess:codex:00000000-0000-0000-0000-000000000000", "--source-root", `codex=${codexRoot}`, "--no-dir", "--json"],
      missingRef.io,
    ),
    2,
  );
  const missingPayload = JSON.parse(missingRef.stderr.join("")) as { error: { code: string } };
  assert.equal(missingPayload.error.code, "reference_not_found");

  // F1b: real exact codex session ref under non-matching --dir exits 2 with reference_not_found (parity with Antigravity).
  const wrongDir = captureIo(repoRoot);
  assert.equal(
    await runLiteCli(
      ["show", "session", realCodexSession.id, "--source-root", `codex=${codexRoot}`, "--dir", "/definitely-not-matching-workspace", "--json"],
      wrongDir.io,
    ),
    2,
  );
  const wrongDirPayload = JSON.parse(wrongDir.stderr.join("")) as { error: { code: string } };
  assert.equal(wrongDirPayload.error.code, "reference_not_found");

  // F2: stats --json bounds usage_diagnostics arrays to <=5 by default while exposing *_total + truncated,
  // and full arrays remain available via --diagnostics, --anomalies, --by tool, or --json=canonical.
  const fakeSnapshot = Object.create(snapshot) as LiveHistorySnapshot;
  const baseBreakdown = snapshot.getUsageBreakdown();
  const baseDiag = baseBreakdown.diagnostics!;
  const synthAnomalies = Array.from({ length: 12 }, (_, idx) => ({
    id: `anom-${idx}`,
    kind: "cache_miss_cliff" as const,
    severity: "medium" as const,
    session_id: realCodexSession.id,
    title: `Synthetic anomaly ${idx}`,
    detail: `Detail ${idx}`,
    created_at: "2026-08-01T00:00:00Z",
    impact_cost_usd: 0.1,
    impact_tokens: 1000,
    evidence: {},
  }));
  const synthTools = Array.from({ length: 9 }, (_, idx) => ({
    tool_name: `tool_${idx}`,
    target_signature: `sig_${idx}`,
    sample: `sample_${idx}`,
    exec_count: 3,
    error_count: 0,
    session_count: 1,
    total_duration_ms: 10,
    total_output_bytes: 100,
    loop_clusters: 0,
    max_cluster_execs: 0,
    bloat_count: 0,
  }));
  fakeSnapshot.getUsageBreakdown = (opts) => {
    const bd = snapshot.getUsageBreakdown(opts);
    return {
      ...bd,
      diagnostics: {
        ...(bd.diagnostics ?? baseDiag),
        anomalies: synthAnomalies as unknown as typeof baseDiag.anomalies,
        tool_patterns: synthTools as unknown as typeof baseDiag.tool_patterns,
      },
    };
  };

  const slimMatrix = captureIo(repoRoot, undefined, { scan: async () => fakeSnapshot });
  assert.equal(await runLiteCli(["stats", "--no-dir", "--by", "source,model", "--json"], slimMatrix.io), 0);
  const slimPayload = JSON.parse(slimMatrix.stdout.join("")) as {
    usage_diagnostics: {
      anomalies: unknown[];
      anomalies_total: number;
      tool_patterns: unknown[];
      tool_patterns_total: number;
      truncated?: boolean;
    };
  };
  assert.equal(slimPayload.usage_diagnostics.anomalies.length, 5);
  assert.equal(slimPayload.usage_diagnostics.anomalies_total, 12);
  assert.equal(slimPayload.usage_diagnostics.tool_patterns.length, 5);
  assert.equal(slimPayload.usage_diagnostics.tool_patterns_total, 9);
  assert.equal(slimPayload.usage_diagnostics.truncated, true);

  // Plain stats --json also compacts breakdown.diagnostics so it does not duplicate unbounded arrays.
  const slimDefault = captureIo(repoRoot, undefined, { scan: async () => fakeSnapshot });
  assert.equal(await runLiteCli(["stats", "--no-dir", "--json"], slimDefault.io), 0);
  const slimDefaultPayload = JSON.parse(slimDefault.stdout.join("")) as {
    breakdown: { diagnostics: { anomalies: unknown[]; tool_patterns: unknown[]; truncated?: boolean } };
  };
  assert.equal(slimDefaultPayload.breakdown.diagnostics.anomalies.length, 5);
  assert.equal(slimDefaultPayload.breakdown.diagnostics.tool_patterns.length, 5);
  assert.equal(slimDefaultPayload.breakdown.diagnostics.truncated, true);

  // --anomalies returns full top-level anomalies while keeping usage_diagnostics compact.
  const anomRun = captureIo(repoRoot, undefined, { scan: async () => fakeSnapshot });
  assert.equal(await runLiteCli(["stats", "--no-dir", "--anomalies", "--json"], anomRun.io), 0);
  const anomPayload = JSON.parse(anomRun.stdout.join("")) as {
    anomalies: unknown[];
    usage_diagnostics: { tool_patterns: unknown[]; tool_patterns_total: number };
  };
  assert.equal(anomPayload.anomalies.length, 12);
  assert.equal(anomPayload.usage_diagnostics.tool_patterns.length, 5);
  assert.equal(anomPayload.usage_diagnostics.tool_patterns_total, 9);

  // --diagnostics returns full uncapped usage_diagnostics.
  const diagRun = captureIo(repoRoot, undefined, { scan: async () => fakeSnapshot });
  assert.equal(await runLiteCli(["stats", "--no-dir", "--by", "source,model", "--diagnostics", "--json"], diagRun.io), 0);
  const diagPayload = JSON.parse(diagRun.stdout.join("")) as {
    usage_diagnostics: { anomalies: unknown[]; tool_patterns: unknown[]; truncated?: boolean };
  };
  assert.equal(diagPayload.usage_diagnostics.anomalies.length, 12);
  assert.equal(diagPayload.usage_diagnostics.tool_patterns.length, 9);
  assert.equal(diagPayload.usage_diagnostics.truncated, undefined);
});

function captureIo(
  cwd: string,
  spawnTui?: (args: string[]) => Promise<number>,
  overrides: Partial<LiteCliIo> = {},
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      cwd,
      homeDir: cwd,
      hostname: "cchistory-lite-test-host",
      stdout: (value: string) => stdout.push(value),
      stderr: (value: string) => stderr.push(value),
      isTTY: false,
      spawnTui,
      now: () => fixedNow,
      columns: 100,
      ...overrides,
    },
  };
}

function displayColumnsForTest(value: string): number {
  let width = 0;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0x303e) ||
      (code >= 0x3040 && code <= 0x33bf) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff01 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x20000 && code <= 0x2fa1f);
    width += wide ? 2 : 1;
  }
  return width;
}

function assertNoKeysDeep(value: unknown, forbidden: ReadonlySet<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) assertNoKeysDeep(entry, forbidden);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    assert.equal(forbidden.has(key), false, `compact payload must not contain ${key}`);
    assertNoKeysDeep(child, forbidden);
  }
}
