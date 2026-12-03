#!/usr/bin/env node

import { existsSync, realpathSync } from "node:fs";
import { lstat, open, readFile, realpath, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatRelativeTime, normalizeLocalPathIdentity } from "@cchistory/domain";
import type {
  LossAuditRecord,
  ProjectIdentity,
  ProjectWithGitMetadata,
  SessionProjection,
  SessionRelatedWorkProjection,
  SessionFamilyProjection,
  SessionContributionStats,
  SourceStatus,
  TurnContextProjection,
  UserTurnProjection,
} from "@cchistory/domain";
import {
  attachProjectGitMetadata,
  buildProjectsEnvelope,
  QueryValidationError, SQL_REQUEST_SCHEMA, MAX_QUERY_REQUEST_BYTES,
  AmbiguousReferenceError,
  formatScanGuardWarning,
  maskCompactPreview,
  scanLiteHistory,
  resolveLiteSources,
  scanLiteQuery,
  SourceReadBudgetExceededError,
  ScanGuardAbortedError,
  ScanGuardRefusedError,
  LiveHistoryReader,
  type LiteSourceRoot,
  type LiveHistorySnapshot,
  type ScanGuardRequest,
  type ScanLiteHistoryOptions,
} from "@cchistory/live-runtime";
import {
  CANONICAL_JSON_SCHEMA,
  COMPACT_JSON_SCHEMA,
  ERROR_JSON_SCHEMA,
  compactPayload,
  projectSummary,
  type JsonOutputMode,
} from "./json-v2.js";
import {
  QueryRequestError,
  executePreparedQuery,
  executeReadQuery,
  prepareQueryRequest,
  prepareQuerySnapshot,
} from "./query.js";
import { resourceError } from "./resource-errors.js";
import { runLiteShell } from "./shell.js";
import { buildAgentContract } from "./agent-contract.js";
import { renderLiteHelp } from "./help.js";
import { runInventoryCommand } from "./inventory-command.js";
import { formatProjectGitLine, runMergeProjectsCommand } from "./project-git-command.js";
import { resolveSourceFilterIds, runStatsCommand } from "./stats-command.js";
import { runTraceCommand } from "./trace-command.js";
import { VERSION } from "./version.js";

export { VERSION } from "./version.js";

const EXPORT_SCHEMA = "cchistory-lite-export/v1";
const JSON_SCHEMA = CANONICAL_JSON_SCHEMA;
const ANSI = {
  reset: "\u001b[0m",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  blue: "\u001b[34m",
  green: "\u001b[32m",
  magenta: "\u001b[35m",
  white: "\u001b[37m",
} as const;
const ANSI_PATTERN = /\u001b\[[0-9;]*m/gu;
const VALUE_FLAGS = new Set([
  "source-root",
  "source",
  "limit-files",
  "limit",
  "offset",
  "project",
  "session",
  "turn",
  "search",
  "content",
  "group-by",
  "by",
  "model",
  "host",
  "role",
  "start",
  "end",
  "from",
  "to",
  "since",
  "tz",
  "week-mode",
  "sort",
  "pricing",
  "alias",
  "multiplier",
  "cache-read-multiplier",
  "cache-write-multiplier",
  "quota",
  "export-pricing",
  "export-digest",
  "digest",
  "origin",
  "calendar-by",
  "calendar-metric",
  "calendar-fill",
  "calendar-mode",
  "calendar-theme",
  "calendar-palette",
  "format",
  "out",
  "dir",
  "home",
  "agent",
  "host-id",
  "request", "sql", "sql-file", "params", "idle-timeout",
]);
const BOOLEAN_FLAGS = new Set([
  "safe", "json", "help", "version", "all", "no-dir", "complete", "diagnostics",
  "explain-pricing", "no-builtin-rules", "anomalies", "only-anomalies", "include-subagents",
  "prompts-only", "full", "compact", "stats", "calendar", "no-local", "color", "no-color",
  "no-activity", "envelope", "with-git",
]);
const FORBIDDEN_COMMANDS = new Set([
  "sync",
  "import",
  "backup",
  "restore",
  "restore-check",
  "merge",
  "gc",
  "migration",
]);
const KNOWN_COMMANDS = new Set([
  "sources", "ls", "latest", "sample", "tree", "search", "show", "stats", "trace",
  "inventory", "merge-projects", "export", "query", "shell", "tui", "agent",
]);

export interface LiteCliIo {
  cwd: string;
  homeDir?: string;
  hostname?: string;
  stdout: (value: string) => void;
  stderr: (value: string) => void;
  isTTY: boolean;
  stdinIsTTY?: boolean;
  stdin?: NodeJS.ReadableStream;
  spawnTui?: (args: string[]) => Promise<number>;
  scan?: (options: ScanLiteHistoryOptions) => Promise<LiveHistorySnapshot>;
  readStdin?: () => Promise<string>;
  readLine?: () => Promise<string | null>;
  now?: () => number;
  columns?: number;
}

interface ParsedArgs {
  command: string;
  positionals: string[];
  values: Map<string, string[]>;
  booleans: Set<string>;
}

class UsageError extends Error {
  readonly code: string;
  structuredOutput = false;

  constructor(message: string, code = "invalid_usage") {
    super(message);
    this.code = code;
  }
}

export async function runLiteCli(argv: string[], io: LiteCliIo = defaultIo()): Promise<number> {
  let structuredOutput = false;
  let envelopeContext: { domain: "ai_agents" | "projects"; hostId: string } | undefined;
  try {
    const parsed = parseArgs(argv);
    if (parsed.booleans.has("envelope")) {
      const domain = parsed.command === "inventory" ? "ai_agents" : "projects";
      const hostId = (parsed.values.get("host-id") ?? []).at(-1) ?? io.hostname ?? os.hostname();
      envelopeContext = { domain, hostId };
    }
    if (parsed.booleans.has("diagnostics")) {
      const stderr = io.stderr;
      io = { ...io, stderr: text => {
        let event: unknown;
        try { event = JSON.parse(text); }
        catch { event = { schema: "cchistory-lite-diagnostic/v1", kind: "notice", message: text.trimEnd() }; }
        stderr(`${JSON.stringify(event)}\n`);
      } };
    }
    structuredOutput = requestsStructuredOutput(parsed);
    if (parsed.booleans.has("version")) {
      io.stdout(`${VERSION}\n`);
      return 0;
    }
    if (parsed.command === "help" || parsed.booleans.has("help")) {
      const topic = parsed.command === "help" ? parsed.positionals[0] : parsed.command;
      io.stdout(renderHelp(topic));
      return 0;
    }
    if (FORBIDDEN_COMMANDS.has(parsed.command)) {
      throw new UsageError(
        `${parsed.command} is not available in CC History Lite; Lite only reads live source data and exports one-way output. ` +
          `For ${parsed.command}, install and run the Full \`cchistory\` binary instead.`,
      );
    }
    if (!KNOWN_COMMANDS.has(parsed.command)) {
      throw new UsageError(`Unknown Lite command: ${parsed.command}. Run cchistory-lite help.`);
    }
    validateCommandOptions(parsed);
    if (parsed.command === "tui") {
      assertNoPositionals(parsed, "tui");
      return await launchTui(parsed, io);
    }
    if (parsed.command === "shell") {
      assertNoPositionals(parsed, "shell");
      const jsonLines = parsed.booleans.has("json") || io.stdinIsTTY === false;
      if (jsonLines) structuredOutput = true;
      return await runLiteShell({
        io,
        jsonLines,
        idleTimeoutSeconds: optionalInteger(parsed, "idle-timeout", 0),
        directoryScope: resolveDirectoryScope(parsed, io),
        onDiagnostic: parsed.booleans.has("diagnostics")
          ? event => io.stderr(JSON.stringify({ schema: "cchistory-lite-diagnostic/v1", ...event }) + "\n") : undefined,
        scan: (overrides) => scan(parsed, io, overrides?.contextMode ?? "none", jsonLines, overrides),
      });
    }
    if (parsed.command === "agent") {
      return await runAgentCommand(parsed, io);
    }

    validateCommandShape(parsed);
    if (parsed.command === "query") return await runQueryCommand(parsed, io);
    const jsonMode = getJsonOutputMode(parsed);
    if (parsed.command === "merge-projects") {
      await runMergeProjectsCommand(parsed, io, jsonMode, { UsageError });
      return 0;
    }
    if (parsed.command === "inventory") {
      await runInventoryCommand(parsed, io, jsonMode, {
        UsageError,
        resolveDirectoryScope: () => resolveDirectoryScope(parsed, io),
        scanHistory: (overrides) =>
          scan(parsed, io, "none", jsonMode !== "none" || parsed.booleans.has("envelope"), overrides),
      });
      return 0;
    }
    if (parsed.command === "show" && (parsed.positionals[0] === "session" || parsed.positionals[0] === "turn")) {
      await runShowWithContext(parsed, io, jsonMode);
      return 0;
    }
    if (parsed.command === "trace") {
      await runTraceWithTargetScan(parsed, io, jsonMode);
      return 0;
    }
    if ((parsed.command === "sources" || (parsed.command === "ls" && parsed.positionals[0] === "sources")) && !parsed.booleans.has("complete")) {
      const sources = await resolveLiteSources({ homeDir: io.homeDir, hostname: io.hostname,
        sourceRoots: values(parsed, "source-root").map(entry => parseSourceRoot(entry, io.cwd)), sourceRefs: values(parsed, "source") });
      const limit = parsed.command === "ls" && !parsed.booleans.has("all") ? optionalInteger(parsed, "limit", 1) ?? 20 : Infinity;
      const inventory = await Promise.all(sources.slice(0, limit).map(async source => ({ ...source,
        availability: await lstat(source.base_dir).then(() => "present", error => error.code === "ENOENT" ? "missing" : "unreadable"),
        history_read: false, total_sessions: null, total_turns: null })));
      if (jsonMode !== "none") io.stdout(`${JSON.stringify({ schema: "cchistory-lite-source-inventory/v1", kind: "source_inventory",
        total: sources.length, shown: inventory.length, sources: inventory }, null, 2)}\n`);
      else io.stdout(`Sources · ${sources.length} adapters · history not read\n${inventory.map(source => `${source.display_name} [${source.slot_id}] ${source.availability}\n  ${source.base_dir}`).join("\n")}\n`);
      return 0;
    }
    if (parsed.command === "stats" && parsed.booleans.has("no-local")) {
      await runStats(parsed, undefined, io, jsonMode);
      return 0;
    }
    const exactStatsSessions =
      parsed.command === "stats"
        ? values(parsed, "session").filter((ref) => /^sess:[^:]+:.+$/u.test(ref))
        : [];
    const statsSessionBypass =
      parsed.command === "stats" &&
      exactStatsSessions.length > 0 &&
      exactStatsSessions.length === values(parsed, "session").length;
    const statsHomeOverride =
      parsed.command === "stats" && value(parsed, "home")
        ? path.resolve(io.cwd, value(parsed, "home")!)
        : undefined;
    const snapshot = await scan(
      parsed,
      io,
      requiresFullContextSnapshot(parsed) ? "full" : "none",
      jsonMode !== "none",
      {
        ...(statsHomeOverride ? { homeDir: statsHomeOverride } : {}),
        ...(requiresConversationEvidence(parsed) ? { retainConversationEvidence: true } : {}),
        ...(statsSessionBypass
          ? { sessionRefs: exactStatsSessions, limitFiles: undefined, scanGuard: { profile: "light", bypass: true } }
          : {}),
      },
    );

    switch (parsed.command) {
      case "sources":
        output(io, jsonMode, buildSourcesPayload(snapshot), renderSources(snapshot.listSources()), snapshot);
        return 0;
      case "ls":
        await runList(parsed, snapshot, io, jsonMode);
        return 0;
      case "latest":
        runLatest(parsed, snapshot, io, jsonMode);
        return 0;
      case "sample":
        runSample(parsed, snapshot, io, jsonMode);
        return 0;
      case "tree":
        runTree(parsed, snapshot, io, jsonMode);
        return 0;
      case "search":
        runSearch(parsed, snapshot, io, jsonMode);
        return 0;
      case "show":
        runShow(parsed, snapshot, io, jsonMode);
        return 0;
      case "stats":
        await runStats(parsed, snapshot, io, jsonMode);
        return 0;
      case "export":
        await runExport(parsed, snapshot, io);
        return 0;
    }
    throw new UsageError(`Unhandled Lite command: ${parsed.command}.`);
  } catch (error) {
    const message = formatThrownMessage(error);
    if (envelopeContext) {
      const generatedAt = new Date((io.now ?? Date.now)()).toISOString();
      io.stderr(
        `${JSON.stringify(
          {
            schema_version: 1,
            domain: envelopeContext.domain,
            owner: "cchistory-lite",
            host_id: envelopeContext.hostId,
            generated_at: generatedAt,
            stale_after_seconds: 86_400,
            status: "error",
            error: message,
            summary: {},
            delta: null,
            items: [],
          },
          null,
          2,
        )}\n`,
      );
    } else if (structuredOutput || (error instanceof UsageError && error.structuredOutput)) {
      io.stderr(`${JSON.stringify(buildErrorPayload(error, message), null, 2)}\n`);
    }
    else io.stderr(`${message}\n`);
    return error instanceof UsageError || error instanceof QueryRequestError || error instanceof QueryValidationError || error instanceof AmbiguousReferenceError ? 2 : 1;
  }
}

// From apps/lite-cli/dist/index.js, ../../.. is the package root in both the
// workspace layout and the shipped artifact layout (docs/ and skills/ are
// copied into the artifact root).
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

async function runAgentCommand(parsed: ParsedArgs, io: LiteCliIo): Promise<number> {
  const contract = buildAgentContract(VERSION);
  const [subcommand, ...rest] = parsed.positionals;
  if (subcommand === undefined) {
    io.stdout(`${JSON.stringify(contract, null, 2)}\n`);
    return 0;
  }
  const docPath = subcommand === "skill"
    ? contract.docs.skill
    : subcommand === "guide"
      ? contract.docs.agent_guide
      : undefined;
  if (docPath === undefined || rest.length > 0) {
    throw new UsageError(
      `agent subcommand must be skill or guide; received ${JSON.stringify(parsed.positionals.join(" "))}. Run cchistory-lite agent for the contract.`,
    );
  }
  try {
    io.stdout(await readFile(path.join(PACKAGE_ROOT, docPath), "utf8"));
    return 0;
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new Error(`Agent doc ${docPath} is missing from this installation (expected ${path.join(PACKAGE_ROOT, docPath)}).`);
    }
    throw error;
  }
}

async function runQueryCommand(parsed: ParsedArgs, io: LiteCliIo): Promise<number> {
  const requestPath = value(parsed, "request"), sqlFile = value(parsed, "sql-file"), sql = value(parsed, "sql");
  if ([requestPath, sqlFile, sql].filter(v => v !== undefined).length !== 1) {
    throw new UsageError("query requires exactly one of --request <path|->, --sql <text>, or --sql-file <path|->.");
  }
  if (requestPath && (parsed.values.has("params") || parsed.booleans.has("complete"))) throw new UsageError("--params and --complete apply only to SQL input.");
  const inputPath = requestPath ?? sqlFile;
  const raw = inputPath === undefined ? sql! : inputPath === "-"
    ? await (io.readStdin ?? (() => readProcessStdin(requestPath ? Infinity : MAX_QUERY_REQUEST_BYTES)))()
    : requestPath ? await readFile(path.resolve(io.cwd, inputPath), "utf8") : await readBoundedQueryFile(path.resolve(io.cwd, inputPath));
  if (!requestPath && Buffer.byteLength(raw) > MAX_QUERY_REQUEST_BYTES) throw new QueryValidationError("Query input exceeds 1 MiB.", "budget");
  let params: unknown = [];
  if (parsed.values.has("params")) {
    try { params = JSON.parse(value(parsed, "params")!); }
    catch { throw new QueryValidationError("--params must be a JSON array.", "parameter"); }
  }
  const request = await prepareQueryRequest(requestPath ? raw : JSON.stringify({
    schema: SQL_REQUEST_SCHEMA, operations: [{ id: "query", kind: "sql", sql: raw, params, complete: parsed.booleans.has("complete") }],
  }));
  if (request.schema === SQL_REQUEST_SCHEMA && request.operations.length === 1 && !io.scan) {
    const operation = request.operations[0]!;
    const read = await scanLiteQuery(operation.query, buildScanOptions(parsed, io, "none", true));
    const result = executeReadQuery(operation.id, read);
    io.stdout(`${JSON.stringify(result.payload, null, 2)}\n`);
    return 0;
  }
  const reader = new LiveHistoryReader(overrides => scan(parsed, io, overrides?.contextMode ?? "none", true, overrides));
  try {
    const snapshot = await prepareQuerySnapshot(request, reader);
    const result = executePreparedQuery(request, snapshot, resolveDirectoryScope(parsed, io));
    io.stdout(`${JSON.stringify(result.payload, null, 2)}\n`);
    return result.hasOperationErrors ? 1 : 0;
  } finally { reader.close(); }
}

async function readBoundedQueryFile(file: string): Promise<string> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(MAX_QUERY_REQUEST_BYTES + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const read = await handle.read(buffer, bytes, buffer.length - bytes, null);
      if (read.bytesRead === 0) break;
      bytes += read.bytesRead;
    }
    if (bytes > MAX_QUERY_REQUEST_BYTES) throw new QueryValidationError("Query input exceeds 1 MiB.", "budget");
    return buffer.subarray(0, bytes).toString("utf8");
  } finally { await handle.close(); }
}

async function scan(
  parsed: ParsedArgs,
  io: LiteCliIo,
  contextMode: ScanLiteHistoryOptions["contextMode"],
  json: boolean,
  overrides: Partial<ScanLiteHistoryOptions> = {},
): Promise<LiveHistorySnapshot> {
  const scanHistory = io.scan ?? scanLiteHistory;
  return scanHistory(buildScanOptions(parsed, io, contextMode, json, overrides));
}

function buildScanOptions(
  parsed: ParsedArgs,
  io: LiteCliIo,
  contextMode: ScanLiteHistoryOptions["contextMode"],
  json: boolean,
  overrides: Partial<ScanLiteHistoryOptions> = {},
): ScanLiteHistoryOptions {
  const options: ScanLiteHistoryOptions = {
    homeDir: io.homeDir,
    hostname: io.hostname,
    sourceRoots: values(parsed, "source-root").map((entry) => parseSourceRoot(entry, io.cwd)),
    sourceRefs: values(parsed, "source"),
    safeMode: parsed.booleans.has("safe"),
    limitFiles: optionalInteger(parsed, "limit-files", 1),
    contextMode,
    directoryScope: resolveDirectoryScope(parsed, io),
    sample: parsed.command === "sample" ? { perSource: parseSampleLimit(parsed.positionals) } : undefined,
    scanGuard: scanGuardRequestFor(parsed, contextMode),
    onScanGuardEvent: (event) => {
      if (event.type === "warn") {
        if (parsed.booleans.has("diagnostics")) io.stderr(JSON.stringify({ schema: "cchistory-lite-diagnostic/v1",
          kind: "budget", decision: "preflight_warning", assessment: event.assessment }) + "\n");
        else io.stderr(`${formatScanGuardWarning(event.assessment)}\n`);
      }
    },
    onDiagnostic: parsed.booleans.has("diagnostics")
      ? event => io.stderr(JSON.stringify({ schema: "cchistory-lite-diagnostic/v1", ...event }) + "\n") : undefined,
    onProgress: io.isTTY && !json && !parsed.booleans.has("diagnostics") ? (event) => {
      if (event.stage === "source_start") {
        io.stderr(`Scanning ${event.display_name} (${event.slot_id})…\n`);
      } else if (event.stage === "source_missing") {
        io.stderr(`Source missing: ${event.display_name} (${event.slot_id})\n`);
      } else if (event.stage === "file_error") {
        io.stderr(`Read error in ${event.display_name}: ${event.message ?? event.file_path ?? "unknown file"}\n`);
      }
    } : undefined,
    ...overrides,
  };
  emitDirectoryScopeNotice(parsed, io, options.directoryScope, json);
  return options;
}

function scanGuardRequestFor(
  parsed: ParsedArgs,
  contextMode: ScanLiteHistoryOptions["contextMode"],
): ScanGuardRequest {
  // Sample and exact-id reads may skip the scan queue. Resource admission still applies;
  // one file or session can contain an arbitrarily large native payload.
  if (parsed.command === "sample") return { profile: "light", bypass: true };
  // Profile follows retention: JSON/JSONL export and other full-context scans
  // keep every turn's context until exit. Markdown export uses contextMode
  // "none" and drops context after projection, so it shares the light estimate
  // with collection/search/stats (the probe still builds context transiently).
  if (contextMode === "full") return { profile: "full" };
  return { profile: "light" };
}

async function runTraceWithTargetScan(parsed: ParsedArgs, io: LiteCliIo, jsonMode: JsonOutputMode): Promise<void> {
  const ref = parsed.positionals[0]!;
  const isExactSession = /^sess:[^:]+:.+$/u.test(ref);
  const snapshot = await scan(
    parsed,
    io,
    "none",
    jsonMode !== "none",
    isExactSession
      ? {
          sessionRefs: [ref],
          limitFiles: undefined,
          scanGuard: { profile: "light", bypass: true },
        }
      : {},
  );
  await runTraceCommand({
    ref,
    parsed,
    snapshot,
    io,
    jsonMode,
    deps: {
      UsageError,
      renderMeta: styleMeta,
      renderDashRow: styleDashRow,
      emitOutput: output,
      jsonSchema: JSON_SCHEMA,
    },
  });
}

async function runShowWithContext(parsed: ParsedArgs, io: LiteCliIo, jsonMode: JsonOutputMode): Promise<void> {
  const [kind, ref] = parsed.positionals as ["session" | "turn", string];
  let snapshot: LiveHistorySnapshot;
  if (kind === "session" && /^sess:[^:]+:.+$/u.test(ref)) {
    snapshot = await scan(parsed, io, "full", jsonMode !== "none", {
      sessionRefs: [ref],
      limitFiles: undefined,
      // Skip the queue, retaining resource admission for the selected read.
      scanGuard: { profile: "full", bypass: true },
    });
  } else {
    snapshot = await scan(parsed, io, "matching", jsonMode !== "none", { contextTarget: { kind, ref } });
  }
  runShow(parsed, snapshot, io, jsonMode);
}

async function runList(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): Promise<void> {
  const target = parsed.positionals[0] ?? "projects";
  const directoryScope = resolveDirectoryScope(parsed, io);
  if (parsed.booleans.has("all") && value(parsed, "limit") !== undefined) {
    throw new UsageError("--all and --limit cannot be used together.");
  }
  const useEnvelope = target === "projects" && parsed.booleans.has("envelope");
  const limit = parsed.booleans.has("all")
    ? Infinity
    : optionalInteger(parsed, "limit", 1) ?? (useEnvelope ? Infinity : 20);
  if (target === "projects") {
    const allProjects = snapshot.listProjects({ directoryScope });
    const selectedProjects = allProjects.slice(0, limit);
    const withGit = parsed.booleans.has("with-git");
    const hostIdOpt = value(parsed, "host-id");
    const hostId = hostIdOpt ?? io.hostname ?? os.hostname();
    const projects: ProjectWithGitMetadata[] = withGit
      ? await attachProjectGitMetadata(selectedProjects)
      : selectedProjects;

    if (useEnvelope) {
      const items = projects.map((project) => projectSummary(project)) as Array<Record<string, unknown> & { git?: ProjectWithGitMetadata["git"] }>;
      const envelope = buildProjectsEnvelope(items, {
        hostId,
        generatedAt: snapshot.readIdentity.prepared_at,
        readStatus: snapshot.getReadStatus(directoryScope),
        totalProjectCount: allProjects.length,
        gitInspected: withGit,
      });
      io.stdout(`${JSON.stringify(envelope, null, 2)}\n`);
      return;
    }

    const renderedProjects = renderProjects(
      projects,
      collectionRenderOptions(io, "Projects", allProjects.length, "use --limit <n> or --all", "project"),
    );
    const emptyScopeHint =
      projects.length === 0 && directoryScope && !parsed.values.has("dir")
        ? `Hint: scoped to current directory (${directoryScope}); pass --no-dir to list all projects on this machine.\n`
        : "";
    output(
      io,
      jsonMode,
      {
        schema: JSON_SCHEMA,
        kind: "projects",
        ...(withGit || hostIdOpt !== undefined ? { host_id: hostId } : {}),
        total: allProjects.length,
        shown: projects.length,
        projects,
      },
      `${renderedProjects}${emptyScopeHint}`,
      snapshot,
      resolveDirectoryScope(parsed, io),
    );
    return;
  }
  if (target === "sessions") {
    const selected = snapshot.selectCollectionTemplate("list-sessions", limit, 0, { directoryScope });
    const sessions = selected.ids.map(id => snapshot.getSession(id)!);
    output(
      io,
      jsonMode,
      {
        schema: JSON_SCHEMA,
        kind: "sessions",
        total: selected.total!,
        shown: sessions.length,
        sessions: buildSessionCollectionRows(snapshot, sessions),
      },
      renderSessions(snapshot, sessions, collectionRenderOptions(io, "Sessions", selected.total!, "use --limit <n> or --all", "session")),
      snapshot, resolveDirectoryScope(parsed, io),
    );
    return;
  }
  if (target === "families") {
    const allFamilies = snapshot.listSessionFamilies({ directoryScope });
    const families = allFamilies.slice(0, limit);
    output(
      io,
      jsonMode,
      { schema: JSON_SCHEMA, kind: "families", total: allFamilies.length, shown: families.length, families },
      renderFamilies(snapshot, families, collectionRenderOptions(io, "Families", allFamilies.length, "use --limit <n> or --all", "family")),
      snapshot, resolveDirectoryScope(parsed, io),
    );
    return;
  }
  if (target === "sources") {
    if (directoryScope) throw invalidDirectoryScopeFlag("--dir", "ls", "sources");
    const allSources = snapshot.listSources();
    const sources = allSources.slice(0, limit);
    output(
      io,
      jsonMode,
      { schema: JSON_SCHEMA, kind: "sources", total: allSources.length, shown: sources.length, sources },
      renderSources(sources, collectionRenderOptions(io, "Sources", allSources.length, "use --limit <n> or --all", "source")),
      snapshot, resolveDirectoryScope(parsed, io),
    );
    return;
  }
  throw new UsageError(`ls target must be projects, sessions, families, or sources; received ${JSON.stringify(target)}.`);
}

function runSample(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
  const limit = parseSampleLimit(parsed.positionals);
  const directoryScope = resolveDirectoryScope(parsed, io);
  const selected = snapshot.selectSampleSessions(limit, directoryScope);
  const sessions = selected.ids.map(id => snapshot.getSession(id)!);
  output(
    io,
    jsonMode,
    {
      schema: JSON_SCHEMA,
      kind: "sessions",
      sampled: true,
      sample_per_source: limit,
      total: selected.total!,
      shown: sessions.length,
      sessions: buildSessionCollectionRows(snapshot, sessions),
    },
    renderSessions(
      snapshot,
      sessions,
      collectionRenderOptions(
        io,
        "Sample sessions (bounded preview, not a full scan)",
        selected.total!,
        "sampled input; totals are not whole-history totals",
        "session",
      ),
    ),
    snapshot, resolveDirectoryScope(parsed, io),
  );
}

function parseSampleLimit(positionals: string[]): number {
  if (positionals.length === 0) return 50;
  if (positionals.length > 1) throw new UsageError("sample accepts at most a count.");
  const raw = Number(positionals[0]);
  if (!Number.isInteger(raw) || raw < 1) {
    throw new UsageError("sample count must be an integer >= 1.");
  }
  return raw;
}

function runLatest(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
  const { kind, limit } = parseLatestPositionals(parsed.positionals);
  const directoryScope = resolveDirectoryScope(parsed, io);
  if (kind === "sessions") {
    const selected = snapshot.selectCollectionTemplate("latest-sessions", limit, 0, { directoryScope });
    const sessions = selected.ids.map(id => snapshot.getSession(id)!);
    output(
      io,
      jsonMode,
      {
        schema: JSON_SCHEMA,
        kind: "sessions",
        total: selected.total!,
        shown: sessions.length,
        sessions: buildSessionCollectionRows(snapshot, sessions),
      },
      renderSessions(
        snapshot,
        sessions,
        collectionRenderOptions(io, "Latest sessions", selected.total!, "request a larger N", "session"),
      ),
      snapshot, resolveDirectoryScope(parsed, io),
    );
    return;
  }
  const selected = snapshot.selectCollectionTemplate("latest-turns", limit, 0, { directoryScope });
  const turns = selected.ids.map(id => snapshot.getTurn(id)!);
  output(
    io,
    jsonMode,
    { schema: JSON_SCHEMA, kind: "turns", total: selected.total!, shown: turns.length, turns },
    renderTurns(snapshot, turns, collectionRenderOptions(io, "Latest turns", selected.total!, "request a larger N", "UserTurn")),
    snapshot, resolveDirectoryScope(parsed, io),
  );
}

function runTree(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
  const target = parsed.positionals[0] ?? "projects";
  const directoryScope = resolveDirectoryScope(parsed, io);
  if (target === "projects") {
    const tree = buildProjectsTree(snapshot, directoryScope);
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "project_tree", ...tree }, renderProjectTree(tree), snapshot);
    return;
  }
  const ref = parsed.positionals[1];
  if (directoryScope) throw new UsageError(`--dir is only valid for tree projects, not tree ${target}.`);
  if (!ref) {
    throw new UsageError(`tree ${target} requires a reference.`);
  }
  if (target === "project") {
    const project = requireProject(snapshot, ref);
    const node = buildProjectNode(snapshot, project);
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "project_tree", project: node }, renderProjectTree({ projects: [node], unlinked: [] }), snapshot);
    return;
  }
  if (target === "session") {
    const session = requireSession(snapshot, ref);
    const node = buildSessionNode(snapshot, session);
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "session_tree", session: node }, renderSessionTree(node), snapshot);
    return;
  }
  throw new UsageError(`tree target must be projects, project, or session; received ${JSON.stringify(target)}.`);
}

function resolveSearchContentMode(parsed: ParsedArgs): "conversation" | "prompts" {
  const raw = value(parsed, "content")?.trim().toLowerCase();
  const promptsOnly = parsed.booleans.has("prompts-only");
  if (raw !== undefined && raw !== "conversation" && raw !== "prompts") {
    throw new UsageError(`--content must be conversation or prompts; received ${JSON.stringify(raw)}.`);
  }
  if (promptsOnly && raw === "conversation") {
    throw new UsageError("--prompts-only and --content conversation cannot be used together.");
  }
  if (promptsOnly || raw === "prompts") return "prompts";
  return "conversation";
}

function resolveSearchGroupBy(parsed: ParsedArgs, contentMode: "conversation" | "prompts"): "session" | "message" {
  const raw = value(parsed, "group-by")?.trim().toLowerCase();
  if (raw === undefined) return "session";
  if (raw !== "session" && raw !== "message") {
    throw new UsageError(`--group-by must be session or message; received ${JSON.stringify(raw)}.`);
  }
  if (raw === "message" && contentMode === "prompts") {
    throw new UsageError("--group-by message requires --content conversation (remove --prompts-only).");
  }
  return raw;
}

interface UnifiedSearchHit {
  session: SessionProjection;
  project?: ProjectIdentity;
  best_turn?: UserTurnProjection;
  highlights: Array<{ start: number; end: number }>;
  relevance_score: number;
  match_field: string;
  matched_role?: "user" | "assistant";
  matched_session_id?: string;
  message_id?: string;
  snippet?: string;
  created_at?: string;
}

function runSearch(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
  const query = parsed.positionals.join(" ").trim();
  if (!query) {
    throw new UsageError("search requires a query.");
  }
  const contentMode = resolveSearchContentMode(parsed);
  const groupBy = resolveSearchGroupBy(parsed, contentMode);
  const projectRef = value(parsed, "project");
  const projectId = projectRef ? requireProject(snapshot, projectRef).project_id : undefined;
  const sourceIds = values(parsed, "source").flatMap(ref => resolveSourceFilterIds(snapshot, ref, requireSource));
  const limit = optionalInteger(parsed, "limit", 1) ?? 50;
  const offset = optionalInteger(parsed, "offset", 0) ?? 0;
  const directoryScope = resolveDirectoryScope(parsed, io);

  if (contentMode === "conversation" && snapshot.data.conversation_evidence !== undefined) {
    if (groupBy === "message") {
      const pageLimit = Math.min(100, limit);
      const conv = snapshot.searchConversation({
        query,
        projectId,
        sourceIds: sourceIds.length > 0 ? sourceIds : undefined,
        directoryScope,
        limit: pageLimit,
        offset,
        max_chars: 64_000,
        group_by: "message",
      });
      const hits: UnifiedSearchHit[] = conv.results
        .map((hit): UnifiedSearchHit | undefined => {
          const session = snapshot.getSession(hit.session_id);
          if (!session) return undefined;
          const project = session.primary_project_id ? snapshot.getProject(session.primary_project_id) : undefined;
          const bestTurn = hit.turn_id ? snapshot.getTurn(hit.turn_id) : undefined;
          return {
            session,
            project,
            best_turn: bestTurn,
            highlights: [],
            relevance_score: 0,
            match_field: hit.role === "assistant" ? "assistant_reply" : "text",
            matched_role: hit.role,
            matched_session_id: hit.matched_session_id,
            message_id: hit.message_id,
            snippet: hit.text,
            created_at: hit.created_at,
          };
        })
        .filter((entry): entry is UnifiedSearchHit => entry !== undefined);
      output(
        io,
        jsonMode,
        {
          schema: JSON_SCHEMA,
          kind: "search",
          query,
          unit: "message",
          content: "conversation",
          searched_roles: ["user", "assistant"],
          group_by: "message",
          total: conv.total,
          shown: hits.length,
          offset,
          limit: pageLimit,
          results: hits,
        },
        renderSearch(query, conv.total, hits, offset, io, snapshot, "conversation", "message"),
        snapshot,
        directoryScope,
      );
      return;
    }

    // Session-grouped full conversation search: union of conversation evidence hits + title/path hits
    const conv = snapshot.searchConversation({
      query,
      projectId,
      sourceIds: sourceIds.length > 0 ? sourceIds : undefined,
      directoryScope,
      limit: 100,
      offset: 0,
      max_chars: 64_000,
      group_by: "session",
    });
    const promptResult = snapshot.searchSessions({
      query,
      projectId,
      sourceIds: sourceIds.length > 0 ? sourceIds : undefined,
      limit: Number.MAX_SAFE_INTEGER,
      offset: 0,
      directoryScope,
    });
    const merged: UnifiedSearchHit[] = [];
    const seenSessionIds = new Set<string>();
    const promptBySessionId = new Map(promptResult.results.map((r) => [r.session.id, r]));

    for (const hit of conv.results) {
      const session = snapshot.getSession(hit.session_id);
      if (!session || seenSessionIds.has(session.id)) continue;
      seenSessionIds.add(session.id);
      const promptHit = promptBySessionId.get(session.id);
      const project = promptHit?.project ?? (session.primary_project_id ? snapshot.getProject(session.primary_project_id) : undefined);
      const bestTurn = (hit.turn_id ? snapshot.getTurn(hit.turn_id) : undefined) ?? promptHit?.best_turn;
      merged.push({
        session,
        project,
        best_turn: bestTurn,
        highlights: promptHit?.highlights ?? [],
        relevance_score: promptHit?.relevance_score ?? 0,
        match_field: hit.role === "assistant" ? "assistant_reply" : (promptHit?.match_field ?? "text"),
        matched_role: hit.role,
        matched_session_id: hit.matched_session_id,
        message_id: hit.message_id,
        snippet: hit.text,
        created_at: hit.created_at,
      });
    }
    for (const promptHit of promptResult.results) {
      if (seenSessionIds.has(promptHit.session.id)) continue;
      seenSessionIds.add(promptHit.session.id);
      merged.push({
        session: promptHit.session,
        project: promptHit.project,
        best_turn: promptHit.best_turn,
        highlights: promptHit.highlights,
        relevance_score: promptHit.relevance_score,
        match_field: promptHit.match_field,
        matched_role: promptHit.match_field === "text" ? "user" : undefined,
      });
    }
    const page = merged.slice(offset, offset + limit);
    const total = Math.max(conv.total, merged.length);
    output(
      io,
      jsonMode,
      {
        schema: JSON_SCHEMA,
        kind: "search",
        query,
        unit: "session",
        content: "conversation",
        searched_roles: ["user", "assistant"],
        group_by: "session",
        total,
        shown: page.length,
        offset,
        limit,
        results: page,
      },
      renderSearch(query, total, page, offset, io, snapshot, "conversation", "session"),
      snapshot,
      directoryScope,
    );
    return;
  }

  const result = snapshot.searchSessions({
    query,
    projectId,
    sourceIds,
    limit,
    offset,
    directoryScope,
  });
  output(
    io,
    jsonMode,
    {
      schema: JSON_SCHEMA,
      kind: "search",
      query,
      unit: "session",
      content: "prompts",
      searched_roles: ["user"],
      group_by: "session",
      total: result.total,
      shown: result.results.length,
      offset,
      limit,
      results: result.results,
    },
    renderSearch(query, result.total, result.results, offset, io, snapshot, "prompts", "session"),
    snapshot,
    directoryScope,
  );
}

function runShow(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
  const [kind, ref] = parsed.positionals;
  if (!kind || !ref) {
    throw new UsageError("show requires project|session|turn|source and a reference.");
  }
  if (kind === "project") {
    const project = requireProject(snapshot, ref);
    const detail = buildProjectNode(snapshot, project);
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "project_detail", ...detail }, renderProjectDetail(snapshot, detail, io), snapshot);
    return;
  }
  if (kind === "session") {
    const session = requireSession(snapshot, ref);
    const turns = snapshot.listSessionTurns(session.id);
    const detail = {
      session,
      family: snapshot.getSessionFamily(session.id),
      related_work: snapshot.listSessionRelatedWork(session.id),
      turns: turns.map((turn) => ({ turn, context: snapshot.getTurnContext(turn.id) })),
    };
    output(
      io,
      jsonMode,
      { schema: JSON_SCHEMA, kind: "session_detail", ...detail },
      renderSessionDetail(snapshot, detail, io, parsed.booleans.has("full")),
      snapshot,
    );
    return;
  }
  if (kind === "turn") {
    const turn = requireTurn(snapshot, ref);
    const detail = {
      turn,
      session: snapshot.getSession(turn.session_id),
      project: turn.project_id ? snapshot.getProject(turn.project_id) : undefined,
      context: snapshot.getTurnContext(turn.id),
    };
    output(
      io,
      jsonMode,
      { schema: JSON_SCHEMA, kind: "turn_detail", ...detail },
      renderTurnDetail(snapshot, detail, io, parsed.booleans.has("compact")),
      snapshot,
    );
    return;
  }
  if (kind === "source") {
    const source = requireSource(snapshot, ref);
    const detail = {
      source,
      sessions: snapshot.listResolvedSessions().filter((session) => session.source_id === source.id),
      loss_audits: snapshot.listLossAudits().filter((audit) => audit.source_id === source.id),
    };
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "source_detail", ...detail }, renderSourceDetail(snapshot, detail, io), snapshot);
    return;
  }
  throw new UsageError(`show target must be project, session, turn, or source; received ${JSON.stringify(kind)}.`);
}

async function runStats(parsed: ParsedArgs, snapshot: LiveHistorySnapshot | undefined, io: LiteCliIo, jsonMode: JsonOutputMode): Promise<void> {
  await runStatsCommand({
    parsed,
    snapshot,
    io,
    jsonMode,
    directoryScope: resolveDirectoryScope(parsed, io),
    deps: {
      UsageError,
      requireSource,
      requireProject,
      requireSession,
      assertSafeExportDestination,
      renderMeta: styleMeta,
      renderDashRow: styleDashRow,
      emitOutput: output,
      jsonSchema: JSON_SCHEMA,
    },
  });
}

function requiresFullContextSnapshot(parsed: ParsedArgs): boolean {
  if (parsed.command === "export") {
    return (value(parsed, "format") ?? "jsonl") !== "markdown";
  }
  return false;
}

function requiresConversationEvidence(parsed: ParsedArgs): boolean {
  if (parsed.command === "search") {
    return resolveSearchContentMode(parsed) === "conversation";
  }
  if (parsed.command === "export") {
    return (value(parsed, "format") ?? "jsonl") === "markdown";
  }
  return false;
}

async function runExport(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo): Promise<void> {
  reportProjectionIssues(snapshot, io);
  const format = value(parsed, "format") ?? "jsonl";
  if (format !== "jsonl" && format !== "json" && format !== "markdown") {
    throw new UsageError(`export format must be jsonl, json, or markdown; received ${JSON.stringify(format)}.`);
  }
  const destination = value(parsed, "out") ?? "-";
  if (destination === "-") {
    if (format === "jsonl") {
      for (const row of iterateJsonlRows(snapshot)) io.stdout(`${JSON.stringify(row)}\n`);
    } else {
      io.stdout(formatExport(snapshot, format));
    }
    return;
  }
  const outputPath = path.resolve(io.cwd, destination);
  await assertSafeExportDestination(outputPath, snapshot, io.homeDir);
  if (format === "jsonl") {
    const handle = await open(outputPath, "w");
    try {
      for (const row of iterateJsonlRows(snapshot)) {
        await handle.write(`${JSON.stringify(row)}\n`);
      }
    } finally {
      await handle.close();
    }
  } else {
    await writeFile(outputPath, formatExport(snapshot, format), "utf8");
  }
  io.stdout(`Wrote one-way ${format} export to ${outputPath}\n`);
}

function buildSourcesPayload(snapshot: LiveHistorySnapshot): Record<string, unknown> {
  const sources = snapshot.listSources();
  return { schema: JSON_SCHEMA, kind: "sources", total: sources.length, sources };
}

function buildProjectsTree(snapshot: LiveHistorySnapshot, directoryScope?: string): {
  projects: ReturnType<typeof buildProjectNode>[];
  unlinked: ReturnType<typeof buildSessionNode>[];
} {
  const projection = snapshot.getProjectsTreeProjection({ directoryScope });
  const projects = projection.projects.map(({ project, sessions, turns }) => ({
    project,
    sessions: sessions.map((session) => buildSessionNode(snapshot, session, project.project_id)),
    turns,
  }));
  const unlinked = projection.unlinkedSessions.map((session) => buildSessionNode(snapshot, session));
  return { projects, unlinked };
}

function buildProjectNode(snapshot: LiveHistorySnapshot, project: ProjectIdentity, directoryScope?: string): {
  project: ProjectIdentity;
  sessions: ReturnType<typeof buildSessionNode>[];
  turns: UserTurnProjection[];
} {
  const tree = snapshot.getProjectsTreeProjection({ directoryScope });
  const node = tree.projects.find((entry) => entry.project.project_id === project.project_id);
  const turns = node?.turns ?? snapshot.listProjectTurns(project.project_id, { directoryScope });
  const sessions = (node?.sessions ?? []).map((session) => buildSessionNode(snapshot, session, project.project_id));
  return { project, sessions, turns };
}

function buildSessionNode(snapshot: LiveHistorySnapshot, session: SessionProjection, projectId?: string): {
  session: SessionProjection;
  turns: UserTurnProjection[];
  related_work: ReturnType<LiveHistorySnapshot["listSessionRelatedWork"]>;
} {
  const turns = snapshot.listSessionTurns(session.id).filter((turn) => projectId ? turn.project_id === projectId : true);
  return { session, turns, related_work: snapshot.listSessionRelatedWork(session.id) };
}

function formatExport(snapshot: LiveHistorySnapshot, format: "json" | "markdown"): string {
  const data = snapshot.data;
  if (format === "json") {
    return `${JSON.stringify({ schema: EXPORT_SCHEMA, kind: "export", ...data, projection_issues: snapshot.projectionIssues }, null, 2)}\n`;
  }

  const lines = [
    "# CC History Lite Export",
    "",
    `Schema: \`${EXPORT_SCHEMA}\``,
    "",
    "> One-way canonical export. This is not a CC History Full backup and cannot be imported by Lite.",
    "",
    `- Sources: ${data.sources.length}`,
    `- Projects: ${data.projects.length}`,
    `- Sessions: ${data.sessions.length}`,
    `- UserTurns: ${data.turns.length}`,
    `- Related work: ${data.related_work.length}`,
    `- Projection warnings: ${snapshot.projectionIssues.length}`,
    "",
  ];

  const evidenceBySession = new Map<string, NonNullable<typeof data.conversation_evidence>>();
  for (const msg of data.conversation_evidence ?? []) {
    const list = evidenceBySession.get(msg.session_id);
    if (list) list.push(msg);
    else evidenceBySession.set(msg.session_id, [msg]);
  }
  const contextsByTurn = new Map(data.contexts.map((ctx) => [ctx.turn_id, ctx]));
  const sourcesById = new Map(data.sources.map((src) => [src.id, src]));
  const sessions = snapshot.listResolvedSessions();

  if (sessions.length > 0) {
    lines.push("## Conversations", "");
    for (const session of sessions) {
      const turns = snapshot.listSessionTurns(session.id);
      const sessionEvidence = evidenceBySession.get(session.id) ?? [];
      if (turns.length === 0 && sessionEvidence.length === 0) continue;
      const source = sourcesById.get(session.source_id);
      const title = session.title ?? session.canonical_title ?? session.source_session_id ?? session.id;
      lines.push(`### ${title}`, "");
      lines.push(`- Session: \`${session.id}\``);
      lines.push(`- Source: ${source ? `${source.display_name} (${source.slot_id})` : session.source_platform}`);
      if (session.working_directory) lines.push(`- Directory: \`${session.working_directory}\``);
      if (session.model) lines.push(`- Model: \`${session.model}\``);
      if (session.resume_command) lines.push(`- Resume: \`${session.resume_command}\``);
      lines.push("");

      if (turns.length > 0) {
        const evidenceByTurn = new Map<string, typeof sessionEvidence>();
        const unanchored: typeof sessionEvidence = [];
        for (const msg of sessionEvidence) {
          if (msg.role !== "assistant") continue;
          if (msg.turn_id) {
            const list = evidenceByTurn.get(msg.turn_id);
            if (list) list.push(msg);
            else evidenceByTurn.set(msg.turn_id, [msg]);
          } else {
            unanchored.push(msg);
          }
        }
        for (const turn of turns) {
          lines.push(`#### ${turn.submission_started_at} · ${turn.id}`, "", "**User**", "", turn.canonical_text, "");
          const ctx = contextsByTurn.get(turn.id);
          const replies = ctx?.assistant_replies ?? [];
          if (replies.length > 0) {
            for (const reply of replies) {
              lines.push(`**Assistant** (\`${reply.model}\`)`, "", reply.canonical_text || reply.content || reply.content_preview, "");
            }
          } else {
            for (const msg of evidenceByTurn.get(turn.id) ?? []) {
              lines.push("**Assistant**", "", msg.text, "");
            }
          }
          if (ctx?.tool_calls.length) {
            lines.push("**Tool calls**", "");
            for (const tool of ctx.tool_calls) {
              const summary = tool.input_summary ? ` — ${tool.input_summary}` : "";
              lines.push(`- \`${tool.tool_name}\` [${tool.status}]${summary}`);
            }
            lines.push("");
          }
        }
        for (const msg of unanchored) {
          lines.push(`#### ${msg.created_at} · Assistant (session-level)`, "", msg.text, "");
        }
      } else {
        for (const msg of sessionEvidence) {
          lines.push(`#### ${msg.created_at} · ${msg.role === "user" ? "User" : "Assistant"}`, "", msg.text, "");
        }
      }
    }
  } else if (data.turns.length > 0) {
    lines.push("## UserTurns", "");
    for (const turn of data.turns) {
      lines.push(`### ${turn.submission_started_at} · ${turn.id}`, "", turn.canonical_text, "");
    }
  }
  return `${lines.join("\n")}\n`;
}

function* iterateJsonlRows(snapshot: LiveHistorySnapshot): Iterable<unknown> {
  const data = snapshot.data;
  yield { schema: EXPORT_SCHEMA, kind: "manifest", projection_issues: snapshot.projectionIssues };
  yield { schema: EXPORT_SCHEMA, kind: "host", value: data.host };
  for (const value of data.sources) yield { schema: EXPORT_SCHEMA, kind: "source", value };
  for (const value of data.projects) yield { schema: EXPORT_SCHEMA, kind: "project", value };
  for (const value of data.sessions) yield { schema: EXPORT_SCHEMA, kind: "session", value };
  for (const value of data.related_work) yield { schema: EXPORT_SCHEMA, kind: "related_work", value };
  for (const value of data.session_contributions) yield { schema: EXPORT_SCHEMA, kind: "session_contribution", value };
  for (const value of data.delegated_children) yield { schema: EXPORT_SCHEMA, kind: "delegated_child", value };
  for (const value of data.turns) yield { schema: EXPORT_SCHEMA, kind: "turn", value };
  for (const value of data.contexts) yield { schema: EXPORT_SCHEMA, kind: "context", value };
  for (const value of data.ask_user_question_turns) {
    yield { schema: EXPORT_SCHEMA, kind: "ask_user_question", value };
  }
  for (const value of data.loss_audits) yield { schema: EXPORT_SCHEMA, kind: "loss_audit", value };
}

interface CollectionRenderOptions {
  heading: string;
  total: number;
  now: number;
  homeDir: string;
  columns: number;
  footerHint?: string;
  rowLabel?: string;
}

function collectionRenderOptions(
  io: LiteCliIo,
  heading: string,
  total: number,
  footerHint?: string,
  rowLabel?: string,
): CollectionRenderOptions {
  return {
    heading,
    total,
    now: (io.now ?? Date.now)(),
    homeDir: io.homeDir ?? os.homedir(),
    columns: Math.max(40, io.columns ?? 100),
    footerHint,
    rowLabel,
  };
}

function renderSources(sources: SourceStatus[], options?: CollectionRenderOptions): string {
  const renderOptions = options ?? {
    heading: "Sources",
    total: sources.length,
    now: Date.now(),
    homeDir: os.homedir(),
    columns: 100,
  };
  const lines = [renderCollectionHeading(renderOptions, sources.length)];
  for (const source of sources) {
    lines.push(
      `${styleMeta("- ")}${source.display_name} [${source.slot_id}] ${source.sync_status} · ${source.total_sessions} sessions · ${source.total_turns} turns`,
      styleMeta(`  ${singleLine(foldHome(source.base_dir, renderOptions.homeDir), Math.max(20, renderOptions.columns - 2))}`),
    );
    if (source.error_message) lines.push(paint(ANSI.bold, `  error: ${source.error_message}`));
  }
  appendCollectionFooter(lines, renderOptions, sources.length);
  return `${lines.join("\n")}\n`;
}

function renderProjects(projects: ProjectWithGitMetadata[], options: CollectionRenderOptions): string {
  const lines = [renderCollectionHeading(options, projects.length, "most active first")];
  for (const project of projects) {
    const directory = foldHome(project.primary_workspace_path ?? project.repo_root ?? "-", options.homeDir);
    const activity = project.project_last_activity_at;
    const directoryLine = `  ${singleLine(directory, Math.max(20, options.columns - 2))}`;
    lines.push(
      `${styleMeta("● ")}${styleCardTitle(singleLine(project.display_name, Math.max(20, options.columns - 2)))}`,
      ...wrapHumanText(
        `${formatRelativeTime(activity, options.now)} · ${project.session_count} sessions · ${project.committed_turn_count + project.candidate_turn_count} turns · ${project.linkage_state}`,
        options.columns,
        "  ",
        "    ",
      ).map(styleMeta),
      directory === "-" ? styleMeta(directoryLine) : styleDirectory(directoryLine),
    );
    const gitLine = formatProjectGitLine(project.git);
    if (gitLine) {
      lines.push(...wrapHumanText(gitLine, options.columns, "  ", "    ").map(styleMeta));
    }
  }
  appendCollectionFooter(lines, options, projects.length);
  return `${lines.join("\n")}\n`;
}

function renderSessions(
  snapshot: LiveHistorySnapshot,
  sessions: SessionProjection[],
  options: CollectionRenderOptions,
): string {
  const lines = [renderCollectionHeading(options, sessions.length, "newest first")];
  for (const session of sessions) {
    const directory = foldHome(session.working_directory ?? "-", options.homeDir);
    const sessionRef = snapshot.getSessionDisplayRef(session.id) ?? session.id;
    const turns = snapshot.listSessionTurns(session.id);
    const model = formatSessionModel(session, turns);
    const tokens = formatTokenTotal(snapshot.getSessionUsage(session.id)?.total_tokens);
    const activityAt = snapshot.getSessionActivityAt(session.id) ?? session.updated_at;
    const sourceName = snapshot.getSource(session.source_id)?.display_name ?? session.source_platform;
    const title = session.title ?? "Untitled session";
    const promptHistory = isCursorPromptHistorySession(session);
    lines.push(
      ...cardIdentityWithTitle(formatRelativeTime(activityAt, options.now), sourceName, model, title, options.columns),
      ...wrapHumanText(
        formatSessionStatsLine(session, snapshot, tokens, promptHistory),
        options.columns,
        "  ",
        "    ",
      ).map(styleMeta),
    );
    if (session.resume_command) {
      lines.push(...renderResumeCommandLines(session.resume_command, options.columns));
    } else {
      if (!promptHistory) {
        lines.push(...wrapHumanText(`session ${sessionRef}`, options.columns, "  ", "    ").map(styleMeta));
      }
      if (directory !== "-") {
        lines.push(styleDirectory(`  ${singleLine(directory, Math.max(20, options.columns - 2))}`));
      }
    }
  }
  appendCollectionFooter(lines, options, sessions.length);
  return `${lines.join("\n")}\n`;
}

interface SessionCollectionRow extends SessionProjection {
  model_summary: string;
  total_tokens: number | null;
}

function buildSessionCollectionRows(
  snapshot: LiveHistorySnapshot,
  sessions: readonly SessionProjection[],
): SessionCollectionRow[] {
  return sessions.map((session) => {
    const turns = snapshot.listSessionTurns(session.id);
    return {
      ...session,
      model_summary: formatSessionModel(session, turns),
      total_tokens: snapshot.getSessionUsage(session.id)?.total_tokens ?? null,
    };
  });
}

function renderTurns(
  snapshot: LiveHistorySnapshot,
  turns: UserTurnProjection[],
  options: CollectionRenderOptions,
): string {
  const lines = [renderCollectionHeading(options, turns.length, "newest first")];
  for (const turn of turns) {
    const session = snapshot.getSession(turn.session_id);
    const turnRef = snapshot.getTurnDisplayRef(turn.id) ?? turn.id;
    const model = formatTurnModel(turn, session);
    const tokens = formatTokenTotal(snapshot.getTurnUsage(turn.id)?.total_tokens);
    const sourceName = session
      ? snapshot.getSource(session.source_id)?.display_name ?? session.source_platform
      : "unknown";
    const sessionLabel = session?.title ?? "Untitled session";
    lines.push(
      cardHeaderLine(formatRelativeTime(turn.submission_started_at, options.now), sourceName, model, options.columns),
      styleCardTitle(`  ${singleLine(turn.canonical_text, Math.max(20, options.columns - 2))}`),
      ...wrapHumanText(
        `${tokens === "n/a" ? "tokens n/a" : `${tokens} tokens`} · ${singleLine(sessionLabel, 30)} · turn ${turnRef}`,
        options.columns,
        "  ",
        "    ",
      ).map(styleMeta),
    );
  }
  appendCollectionFooter(lines, options, turns.length);
  return `${lines.join("\n")}\n`;
}

function renderCollectionHeading(options: CollectionRenderOptions, shown: number, order?: string, suffix?: string): string {
  const count = shown === options.total ? `${options.total}` : `${shown} of ${options.total}`;
  const qualifiers = [order, options.rowLabel ? `one record = one ${options.rowLabel}` : undefined]
    .filter((value): value is string => Boolean(value));
  return styleMeta(`${options.heading} (${count}${qualifiers.length > 0 ? `, ${qualifiers.join("; ")}` : ""})${suffix ?? ""}`);
}

function appendCollectionFooter(lines: string[], options: CollectionRenderOptions, shown: number): void {
  const remaining = options.total - shown;
  if (remaining > 0) lines.push(styleMeta(`… and ${remaining} more${options.footerHint ? ` (${options.footerHint})` : ""}`));
}


function foldHome(value: string, homeDir: string): string {
  const normalizedValue = normalizeLocalPathIdentity(value);
  const normalizedHome = normalizeLocalPathIdentity(homeDir);
  if (!normalizedValue || !normalizedHome) return value;
  const comparisonValue = process.platform === "darwin" || process.platform === "win32"
    ? normalizedValue.toLowerCase()
    : normalizedValue;
  const comparisonHome = process.platform === "darwin" || process.platform === "win32"
    ? normalizedHome.toLowerCase()
    : normalizedHome;
  if (comparisonValue === comparisonHome) return "~";
  if (comparisonValue.startsWith(`${comparisonHome}/`)) return `~${normalizedValue.slice(normalizedHome.length)}`;
  return value;
}

function renderProjectDetail(
  snapshot: LiveHistorySnapshot,
  detail: ReturnType<typeof buildProjectNode>,
  io: LiteCliIo,
): string {
  const { project, sessions, turns } = detail;
  const now = (io.now ?? Date.now)();
  const homeDir = io.homeDir ?? os.homedir();
  const lines = [
    styleMeta(`Project: ${project.display_name}`),
    ...renderMeta([
      ["ID", project.project_id],
      ["Linkage", `${project.linkage_state} (${Math.round(project.confidence * 100)}%, ${project.link_reason})`],
      ["Directory", foldHome(project.primary_workspace_path ?? project.repo_root ?? "-", homeDir)],
      ["Repository", project.repo_remote ?? project.repo_root ?? "-"],
      ["Platforms", project.source_platforms.join(", ") || "-"],
      ["Activity", project.project_last_activity_at ? formatDateTime(project.project_last_activity_at, now) : "-"],
      ["Sessions", String(sessions.length)],
      ["Turns", String(turns.length)],
    ]),
  ];
  if (sessions.length > 0) {
    lines.push("", `Sessions (${sessions.length})`);
    for (const node of sessions) {
      const sessionRef = snapshot.getSessionDisplayRef(node.session.id) ?? node.session.id;
      lines.push(
        styleDashRow(`- ${formatRelativeTime(snapshot.getSessionActivityAt(node.session.id) ?? node.session.updated_at, now)}  ${sessionRef}  ${node.session.title ?? "Untitled session"} (${node.turns.length} turns)`),
      );
    }
  }
  const related = sessions.flatMap((node) => node.related_work);
  appendRelatedWork(lines, related);
  return `${lines.join("\n")}\n`;
}

function renderSessionDetail(
  snapshot: LiveHistorySnapshot,
  detail: {
    session: SessionProjection;
    family?: SessionFamilyProjection;
    related_work: SessionRelatedWorkProjection[];
    turns: Array<{ turn: UserTurnProjection; context: TurnContextProjection | undefined }>;
  },
  io: LiteCliIo,
  full = false,
): string {
  const { session, turns } = detail;
  const now = (io.now ?? Date.now)();
  const columns = Math.max(40, io.columns ?? 100);
  const source = snapshot.getSource(session.source_id);
  const project = session.primary_project_id ? snapshot.getProject(session.primary_project_id) : undefined;
  const sessionRef = snapshot.getSessionDisplayRef(session.id) ?? session.id;
  const metaRows: Array<[string, string]> = [
    ["Reference", sessionRef],
    ["ID", session.id],
    ["Source", source ? `${source.display_name} (${source.slot_id})` : session.source_platform],
    ["Directory", foldHome(session.working_directory ?? "-", io.homeDir ?? os.homedir())],
    ["Project", project?.display_name ?? session.primary_project_id ?? "-"],
    ["Created", formatDateTime(session.created_at, now)],
    ["Updated", formatDateTime(session.updated_at, now)],
    ["Model", session.model ?? "-"],
    ["Turns", String(turns.length)],
    ...(session.resume_command ? [["Resume", session.resume_command] as [string, string]] : []),
    ...sessionFamilyMeta(detail.family),
  ];
  const lines = [
    styleMeta(`Session: ${session.title ?? sessionRef}`),
    ...renderMeta(metaRows),
  ];
  appendFamily(lines, snapshot, detail.family);
  if (turns.length > 0) {
    lines.push("", `Turns (${turns.length}, oldest first${full ? " · full conversation" : " · pass --full for replies"})`);
    for (const { turn, context } of turns) {
      const turnRef = snapshot.getTurnDisplayRef(turn.id) ?? turn.id;
      const tokens = formatTokenSummary(turn.context_summary, snapshot.getTurnUsage(turn.id));
      const contextLabel = context
        ? `${context.assistant_replies.length} replies, ${context.tool_calls.length} tools`
        : "context unavailable";
      lines.push(
        styleDashRow(`- ${turn.submission_started_at}  ${turnRef}  ${tokens}  ${contextLabel}`),
      );
      if (full) {
        lines.push("  Prompt:");
        for (const paragraph of turn.canonical_text.split(/\r?\n/u)) {
          if (!paragraph.trim()) {
            lines.push("");
            continue;
          }
          lines.push(...wrapHumanText(paragraph, columns, "    ", "    "));
        }
        for (const reply of context?.assistant_replies ?? []) {
          lines.push(styleMeta(`  Assistant (${reply.model}${reply.stop_reason ? ` · ${reply.stop_reason}` : ""}):`));
          const body = reply.canonical_text || reply.content || reply.content_preview || "(empty)";
          for (const paragraph of body.split(/\r?\n/u)) {
            if (!paragraph.trim()) {
              lines.push("");
              continue;
            }
            lines.push(...wrapHumanText(paragraph, columns, "    ", "    "));
          }
        }
        if (context?.tool_calls.length) {
          lines.push(styleMeta(`  Tools (${context.tool_calls.length}):`));
          for (const tool of context.tool_calls) {
            const dur = tool.duration_ms ? ` ${tool.duration_ms}ms` : "";
            lines.push(styleDashRow(`    - ${tool.tool_name} [${tool.status}]${dur}  ${singleLine(tool.input_summary, Math.max(24, columns - 28))}`));
          }
        }
      } else {
        lines.push(paint(ANSI.bold, `  ${singleLine(turn.canonical_text, Math.max(30, columns - 2))}`));
      }
    }
  }
  appendRelatedWork(lines, detail.related_work);
  return `${lines.join("\n")}\n`;
}

function renderTurnDetail(
  snapshot: LiveHistorySnapshot,
  detail: {
    turn: UserTurnProjection;
    session: SessionProjection | undefined;
    project: ProjectIdentity | undefined;
    context: TurnContextProjection | undefined;
  },
  io: LiteCliIo,
  compact = false,
): string {
  const { turn, session, project, context } = detail;
  const now = (io.now ?? Date.now)();
  const columns = Math.max(40, io.columns ?? 100);
  const source = snapshot.getSource(turn.source_id);
  const turnRef = snapshot.getTurnDisplayRef(turn.id) ?? turn.id;
  const sessionRef = session ? snapshot.getSessionDisplayRef(session.id) ?? session.id : turn.session_id;
  const lines = [
    styleMeta(`Turn: ${turnRef}`),
    ...renderMeta([
      ["ID", turn.id],
      ["Session", session ? `${session.title ?? "Untitled session"} (${sessionRef})` : sessionRef],
      ["Project", project?.display_name ?? turn.project_id ?? "-"],
      ["Source", source ? `${source.display_name} (${source.slot_id})` : turn.source_id],
      ["Submitted", formatDateTime(turn.submission_started_at, now)],
      ["Model", turn.context_summary.primary_model ?? session?.model ?? "-"],
      ["Tokens", formatTokenSummary(turn.context_summary, snapshot.getTurnUsage(turn.id))],
      ["Context", context ? `${context.assistant_replies.length} replies, ${context.tool_calls.length} tool calls` : "unavailable"],
      ...(session?.resume_command ? [["Resume", session.resume_command] as [string, string]] : []),
    ]),
    "",
    "Prompt",
    ...turn.canonical_text.split(/\r?\n/u).map((line) => {
      const indented = `  ${line}`;
      return line && !/^\s/u.test(line) ? paint(ANSI.bold, indented) : indented;
    }),
  ];
  if (context?.assistant_replies.length) {
    lines.push("", `Assistant replies (${context.assistant_replies.length})`);
    for (const reply of context.assistant_replies) {
      lines.push(
        styleDashRow(`- ${reply.created_at}  ${reply.model}${reply.stop_reason ? `  ${reply.stop_reason}` : ""}`),
      );
      if (compact) {
        lines.push(paint(ANSI.bold, `  ${singleLine(reply.content_preview || reply.content, Math.max(30, columns - 2))}`));
      } else {
        const body = reply.canonical_text || reply.content || reply.content_preview || "(empty)";
        for (const paragraph of body.split(/\r?\n/u)) {
          if (!paragraph.trim()) {
            lines.push("");
            continue;
          }
          lines.push(...wrapHumanText(paragraph, columns, "  ", "  "));
        }
      }
    }
  }
  if (context?.tool_calls.length) {
    lines.push("", `Tool calls (${context.tool_calls.length})`);
    for (const tool of context.tool_calls) {
      const dur = tool.duration_ms ? ` ${tool.duration_ms}ms` : "";
      const err = tool.error_message ? ` (${singleLine(tool.error_message, 60)})` : "";
      lines.push(styleDashRow(`- ${tool.tool_name} [${tool.status}]${dur}  ${singleLine(tool.input_summary, Math.max(24, columns - 24))}${err}`));
    }
  }
  return `${lines.join("\n")}\n`;
}

function renderSourceDetail(
  snapshot: LiveHistorySnapshot,
  detail: { source: SourceStatus; sessions: SessionProjection[]; loss_audits: LossAuditRecord[] },
  io: LiteCliIo,
): string {
  const { source, sessions, loss_audits: audits } = detail;
  const now = (io.now ?? Date.now)();
  const lines = [
    styleMeta(`Source: ${source.display_name}`),
    ...renderMeta([
      ["ID", source.id],
      ["Slot", source.slot_id],
      ["Platform", source.platform],
      ["Root", foldHome(source.base_dir, io.homeDir ?? os.homedir())],
      ["Status", source.error_message ? `${source.sync_status}: ${source.error_message}` : source.sync_status],
      ["Last scan", source.last_sync ? formatDateTime(source.last_sync, now) : "-"],
      ["Sessions", String(source.total_sessions)],
      ["Turns", String(source.total_turns)],
      ["Loss audits", String(audits.length)],
    ]),
  ];
  if (sessions.length > 0) {
    lines.push("", `Sessions (${sessions.length}, newest first)`);
    for (const session of sessions) {
      const ref = snapshot.getSessionDisplayRef(session.id) ?? session.id;
      lines.push(styleDashRow(`- ${formatRelativeTime(snapshot.getSessionActivityAt(session.id) ?? session.updated_at, now)}  ${ref}  ${session.title ?? "Untitled session"} (${session.turn_count} turns)`));
    }
  }
  if (audits.length > 0) {
    lines.push("", `Loss audits (${audits.length})`);
    for (const audit of audits) {
      lines.push(styleDashRow(`- ${audit.severity}  ${audit.diagnostic_code}  ${singleLine(audit.detail, Math.max(30, (io.columns ?? 100) - 8))}`));
    }
  }
  return `${lines.join("\n")}\n`;
}

function renderMeta(entries: ReadonlyArray<readonly [string, string]>): string[] {
  const width = entries.reduce((maximum, [label]) => Math.max(maximum, label.length), 0);
  return entries.map(([label, value]) => `${label.padEnd(width)}  ${value}`);
}

function formatDateTime(value: string, now: number): string {
  return `${value} (${formatRelativeTime(value, now)})`;
}

function formatTokenSummary(
  summary: UserTurnProjection["context_summary"],
  usage: ReturnType<LiveHistorySnapshot["getTurnUsage"]>,
): string {
  if (!usage || usage.total_tokens === undefined) {
    return summary.zero_token_reason ? `0 (${summary.zero_token_reason.replace(/_/gu, " ")})` : "unknown";
  }
  const total = usage.total_tokens;
  const parts = [`${formatNumber(total)} total`];
  if (usage.input_tokens !== undefined) parts.push(`${formatNumber(usage.input_tokens)} in`);
  if (usage.cached_input_tokens !== undefined) parts.push(`${formatNumber(usage.cached_input_tokens)} cached`);
  if (usage.output_tokens !== undefined) parts.push(`${formatNumber(usage.output_tokens)} out`);
  return parts.join(", ");
}

function formatTurnModel(turn: UserTurnProjection, session: SessionProjection | undefined): string {
  return turn.context_summary.primary_model?.trim() || session?.model?.trim() || "-";
}

function formatSessionModel(session: SessionProjection, turns: readonly UserTurnProjection[]): string {
  const models = new Set<string>();
  const add = (model: string | undefined): void => {
    const normalized = model?.trim();
    if (normalized && normalized.toLowerCase() !== "unknown") models.add(normalized);
  };
  add(session.model);
  for (const turn of turns) add(turn.context_summary.primary_model);
  if (models.size === 0) return "-";
  if (models.size === 1) return models.values().next().value ?? "-";
  return `mixed (${[...models].join(", ")})`;
}

function formatTokenTotal(total: number | undefined): string {
  return total === undefined ? "n/a" : formatNumber(total);
}

function sessionFamilyMeta(family: SessionFamilyProjection | undefined): Array<[string, string]> {
  if (!family || family.child_count === 0) return [];
  return [
    ["Storage", `${formatByteSize(family.parent.storage_bytes)} parent · ${formatByteSize(family.combined.storage_bytes)} with ${family.child_count} subagent${family.child_count === 1 ? "" : "s"}`],
    ["Family tokens", family.combined.total_tokens === undefined ? "-" : formatNumber(family.combined.total_tokens)],
    ["Family tools", formatToolStats(family.combined)],
  ];
}

function appendFamily(
  lines: string[],
  snapshot: LiveHistorySnapshot,
  family: SessionFamilyProjection | undefined,
): void {
  if (!family || family.child_count === 0) return;
  lines.push("", `Subagents (${family.child_count}; ${formatByteSize(family.combined.storage_bytes - family.parent.storage_bytes)} child storage)`);
  for (const child of family.children) {
    const childRef = child.child_session_ref
      ? snapshot.getSessionDisplayRef(child.child_session_ref) ?? child.child_session_ref
      : child.agent_key ?? child.id;
    const label = child.title ?? child.agent_key ?? childRef;
    lines.push(
      styleDashRow(`- ${formatByteSize(child.stats.storage_bytes)}  ${child.stats.turn_count} turns  ${formatToolStats(child.stats)}  ${child.agent_key ?? child.identity_kind}  ${child.status ?? "unknown"}`),
      paint(ANSI.bold, `  ${singleLine(label, 100)}`),
    );
    const inputPreview = maskCompactPreview(child.input_preview, "tool_input");
    const outputPreview = maskCompactPreview(child.output_preview, "tool_output");
    if (inputPreview) lines.push(paint(ANSI.bold, `  in: ${singleLine(inputPreview, 100)}`));
    if (outputPreview) lines.push(paint(ANSI.bold, `  out: ${singleLine(outputPreview, 100)}`));
    lines.push(paint(ANSI.bold, `  child ${childRef}`));
  }
}

function renderFamilies(
  snapshot: LiveHistorySnapshot,
  families: SessionFamilyProjection[],
  options: CollectionRenderOptions,
): string {
  const lines = [renderCollectionHeading(options, families.length, "heaviest combined storage first")];
  for (const family of families) {
    const parent = snapshot.getSession(family.parent_session_ref);
    const sessionRef = snapshot.getSessionDisplayRef(family.parent_session_ref) ?? family.parent_session_ref;
    const sourceName = parent
      ? snapshot.getSource(parent.source_id)?.display_name ?? parent.source_platform
      : family.source_platform;
    lines.push(
      `${styleMeta(`● ${formatByteSize(family.combined.storage_bytes)} combined · ${formatByteSize(family.parent.storage_bytes)} parent · ${family.child_count} subagents · `)}${styleSource(sourceName)}`,
      ...wrapHumanText(parent?.title ?? sessionRef, options.columns, "  ", "    ").map(styleCardTitle),
      ...wrapHumanText(
        `${formatToolStats(family.combined)} · ${family.combined.total_tokens === undefined ? "tokens n/a" : `${formatNumber(family.combined.total_tokens)} tokens`}`,
        options.columns,
        "  ",
        "    ",
      ).map(styleMeta),
      ...wrapHumanText(`session ${sessionRef}`, options.columns, "  ", "    ").map(styleMeta),
    );
    for (const child of family.children.slice(0, 8)) {
      const childRef = child.child_session_ref
        ? snapshot.getSessionDisplayRef(child.child_session_ref) ?? child.child_session_ref
        : child.agent_key ?? "sidecar";
      lines.push(
        ...wrapHumanText(
          `${formatByteSize(child.stats.storage_bytes)}  ${child.agent_key ?? child.identity_kind}  ${child.status ?? "unknown"}  ${childRef}`,
          options.columns,
          "  ",
          "    ",
        ).map(styleMeta),
      );
    }
    if (family.children.length > 8) {
      lines.push(styleMeta(`  … ${family.children.length - 8} more subagents`));
    }
  }
  appendCollectionFooter(lines, options, families.length);
  return `${lines.join("\n")}\n`;
}

function formatSessionStatsLine(
  session: SessionProjection,
  snapshot: LiveHistorySnapshot,
  tokens: string,
  omitUnavailableTokens: boolean,
): string {
  const parts = [`${session.turn_count} turns`];
  if (tokens === "n/a") {
    if (!omitUnavailableTokens) parts.push("tokens n/a");
  } else {
    parts.push(`${tokens} tokens`);
  }
  const storage = formatSessionStorageHint(snapshot, session.id);
  if (storage) parts.push(storage.replace(/^ · /u, ""));
  return parts.join(" · ");
}

function isCursorPromptHistorySession(session: SessionProjection): boolean {
  return session.source_platform === "cursor"
    && Boolean(session.source_session_id?.startsWith("prompt-history:"));
}

function formatSessionStorageHint(snapshot: LiveHistorySnapshot, sessionId: string): string {
  const family = snapshot.getSessionFamily(sessionId);
  const contribution = snapshot.getSessionContribution(sessionId);
  const familyHint = family
    && family.child_count > 0
    && family.parent_session_ref === sessionId
    ? ` · ${family.child_count} subagent${family.child_count === 1 ? "" : "s"}`
    : "";
  const shared = contribution?.shared_storage;
  const bytes = familyHint
    ? family?.combined.storage_bytes ?? 0
    : contribution?.stats.storage_bytes ?? 0;
  let storage = "";
  if (shared && shared.container_bytes > 0) {
    const exclusive = familyHint
      ? 0
      : Math.max(0, (contribution?.stats.storage_bytes ?? 0) - shared.estimated_bytes);
    const approx = `≈${formatByteSize(familyHint ? bytes : shared.estimated_bytes)} of ${formatByteSize(shared.container_bytes)} db`;
    storage = exclusive > 0 ? ` · ${formatByteSize(exclusive)} · ${approx}` : ` · ${approx}`;
  } else if (bytes > 0) {
    storage = ` · ${formatByteSize(bytes)}`;
  }
  return `${familyHint}${storage}`;
}

function formatToolStats(stats: SessionContributionStats): string {
  if (stats.tool_call_count === 0) return "0 tools";
  return `${stats.tool_call_count} tools (${stats.tool_success_count} ok / ${stats.tool_error_count} err / ${stats.tool_pending_count} pending)`;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)}${units[unit]}`;
}

function appendRelatedWork(lines: string[], relatedWork: readonly SessionRelatedWorkProjection[]): void {
  if (relatedWork.length === 0) return;
  lines.push("", `Related work (${relatedWork.length})`);
  for (const related of relatedWork) {
    lines.push(styleDashRow(`- ${formatRelatedWorkLabel(related)}  ${related.direction ?? "unknown"}${related.status ? `  ${related.status}` : ""}`));
  }
}

function renderSearch(
  query: string,
  total: number,
  results: ReadonlyArray<UnifiedSearchHit | ReturnType<LiveHistorySnapshot["searchSessions"]>["results"][number]>,
  offset: number,
  io: LiteCliIo,
  snapshot: LiveHistorySnapshot,
  contentMode: "conversation" | "prompts" = "prompts",
  groupBy: "session" | "message" = "session",
): string {
  const shown = results.length;
  const now = io.now?.() ?? Date.now();
  const columns = Math.max(40, io.columns ?? 100);
  const modeNote =
    contentMode === "conversation"
      ? `titles, prompts & assistant replies${groupBy === "message" ? " · by message" : ""}`
      : "titles & prompts only";
  const heading = renderCollectionHeading(
    {
      heading: `Search ${JSON.stringify(query)}`,
      total,
      rowLabel: groupBy === "message" ? "message" : "session",
      footerHint: "use --limit <n> or --offset <n>",
      now,
      columns,
      homeDir: io.homeDir ?? os.homedir(),
    },
    shown,
    modeNote,
    offset > 0 ? `; offset ${offset}` : undefined,
  );
  const lines = [heading];
  for (const raw of results) {
    const result = raw as UnifiedSearchHit;
    const session = result.session;
    const title = session.title ?? session.canonical_title ?? session.source_session_id ?? session.id;
    const sourceName = snapshot.getSource(session.source_id)?.display_name ?? session.source_platform;
    const timestamp = result.created_at ?? snapshot.getSessionActivityAt(session.id) ?? session.updated_at;
    const roleTag =
      result.matched_role === "assistant"
        ? "[assistant]"
        : result.matched_role === "user"
          ? "[user]"
          : result.match_field === "title"
            ? "[title]"
            : "";
    lines.push(
      styleMeta(`- ${session.id} · ${formatRelativeTime(timestamp, now)} · ${sourceName}${roleTag ? ` · ${roleTag}` : ""}`),
      styleCardTitle(`  ${singleLine(title, Math.max(40, columns - 2))}`),
    );
    const snippetSource =
      result.snippet ??
      (result.match_field === "title" ? title : result.best_turn?.canonical_text ?? title);
    if (result.snippet || (result.best_turn && result.match_field !== "title")) {
      lines.push(`  ${singleLine(snippetSource, Math.max(40, Math.min(200, columns - 2)))}`);
    } else if (result.match_field === "title") {
      lines.push(styleMeta("  title match"));
    }
    if (session.resume_command) {
      lines.push(...renderResumeCommandLines(session.resume_command, columns));
    }
  }
  appendCollectionFooter(
    lines,
    {
      heading: "Search",
      total: total - offset,
      footerHint: "use --limit <n> or --offset <n>",
      now,
      columns,
      homeDir: io.homeDir ?? os.homedir(),
    },
    shown,
  );
  return `${lines.join("\n")}\n`;
}

function renderProjectTree(tree: ReturnType<typeof buildProjectsTree>): string {
  const lines = [styleMeta("Project tree")];
  for (const node of tree.projects) {
    lines.push(`├─ ${node.project.display_name} [${node.project.linkage_state}]`);
    for (const sessionNode of node.sessions) {
      lines.push(...renderSessionTreeLines(sessionNode, "│  "));
    }
  }
  if (tree.unlinked.length > 0) {
    lines.push("└─ Unlinked / candidate-only sessions");
    for (const sessionNode of tree.unlinked) {
      lines.push(...renderSessionTreeLines(sessionNode, "   "));
    }
  }
  return `${lines.join("\n")}\n`;
}

function renderSessionTree(node: ReturnType<typeof buildSessionNode>): string {
  return `${[styleMeta("Session tree"), ...renderSessionTreeLines(node, "")].join("\n")}\n`;
}

function renderSessionTreeLines(node: ReturnType<typeof buildSessionNode>, prefix: string): string[] {
  const lines = [`${prefix}├─ ${node.session.title ?? node.session.source_session_id ?? node.session.id}`];
  for (const turn of node.turns) {
    lines.push(`${prefix}│  └─ ${turn.submission_started_at} ${singleLine(turn.canonical_text, 100)}`);
  }
  if (node.related_work.length > 0) {
    lines.push(`${prefix}│  └─ Related Work (${node.related_work.length})`);
    for (const related of node.related_work) {
      lines.push(
        `${prefix}│     └─ ${formatRelatedWorkLabel(related)} · ${related.direction ?? "unknown"}`,
      );
    }
  }
  return lines;
}

function formatRelatedWorkLabel(
  related: ReturnType<LiveHistorySnapshot["listSessionRelatedWork"]>[number],
): string {
  const kind = related.relation_kind === "automation_run" ? "automation run" : "delegated session";
  const target = related.title ?? related.target_session_ref ?? related.target_run_ref ?? related.id;
  return `${kind}: ${target}`;
}

function output(
  io: LiteCliIo,
  jsonMode: JsonOutputMode,
  payload: Record<string, unknown>,
  text: string,
  snapshot: LiveHistorySnapshot | undefined,
  directoryScope?: string,
): void {
  if (!snapshot) {
    if (jsonMode === "none") {
      io.stdout(shouldColorize(io) ? text : stripAnsi(text));
      return;
    }
    const noLocalPayload =
      jsonMode === "compact"
        ? {
            ...payload,
            schema: COMPACT_JSON_SCHEMA,
            content_trust: "untrusted_history",
            projection_issues: [],
          }
        : {
            ...payload,
            projection_issues: [],
          };
    io.stdout(`${JSON.stringify(noLocalPayload, null, 2)}\n`);
    return;
  }
  const scope = snapshot.getDirectoryScopeDiagnostics(directoryScope);
  if (jsonMode === "none") {
    reportProjectionIssues(snapshot, io);
    if (scope?.unknown_directory_sessions) io.stderr(`Directory attribution is unknown for ${scope.unknown_directory_sessions} observed sessions; they are excluded from this scoped result. Scope was retained.\n`);
    for (const source of snapshot.data.sources) if (source.error_message) io.stderr(`Source ${source.slot_id}: ${source.error_message}\n`);
    io.stdout(shouldColorize(io) ? text : stripAnsi(text));
    return;
  }
  const selectedPayload = jsonMode === "compact" ? compactPayload(payload, snapshot) : payload;
  io.stdout(`${JSON.stringify({ ...selectedPayload, read: { ...snapshot.readIdentity,
    scope: { directory: directoryScope ?? null, source_ids: snapshot.data.sources.map(s => s.id) } },
    read_status: snapshot.getReadStatus(directoryScope), projection_issues: snapshot.projectionIssues,
    diagnostics: { directory_scope: scope, sources: snapshot.data.sources, loss_audits: snapshot.data.loss_audits } }, null, 2)}\n`);
}

function reportProjectionIssues(snapshot: LiveHistorySnapshot, io: LiteCliIo): void {
  const issues = snapshot.projectionIssues;
  if (issues.length === 0) return;
  io.stderr(`Projection warnings: ${issues.length}\n`);
  for (const issue of issues.slice(0, 5)) {
    io.stderr(`  ! ${issue.entity} ${issue.id}: ${issue.detail}\n`);
  }
  if (issues.length > 5) io.stderr(`  ... ${issues.length - 5} more projection warnings\n`);
}

function shouldColorize(io: LiteCliIo): boolean {
  return io.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
}

function paint(style: string, value: string): string {
  return `${style}${value}${ANSI.reset}`;
}

/**
 * Collection-card field styles. The title is the only bold line and carries
 * green, sitting on the identity line after the model. The identity line holds
 * the source tool in blue and the model in magenta; working directories —
 * including the `cd` target inside a resume command — are white. Counts,
 * timestamps, session ids, and the rest of a resume command stay gray.
 */
const styleCardTitle = (value: string): string => paint(`${ANSI.bold}${ANSI.green}`, value);
const styleSource = (value: string): string => paint(ANSI.blue, value);
const styleModel = (value: string): string => paint(ANSI.magenta, value);
const styleDirectory = (value: string): string => paint(ANSI.white, value);
const styleMeta = (value: string): string => paint(ANSI.dim, value);

/** Detail/tree list rows keep their longtime look: gray "- " prefix, plain body. */
function styleDashRow(line: string): string {
  const dash = line.indexOf("-");
  return dash === -1 ? line : `${styleMeta(line.slice(0, dash + 2))}${line.slice(dash + 2)}`;
}

interface StyledChunk {
  text: string;
  style?: (value: string) => string;
}

/**
 * `● time · source · model  Title` — title sits on the identity line after the
 * model. The model segment is omitted when unknown. Source then model shrink
 * only when the identity prefix itself exceeds the terminal width; the title
 * wraps onto continuation lines instead of being ellipsized.
 */
function cardIdentityWithTitle(
  time: string,
  sourceName: string,
  model: string,
  title: string,
  columns: number,
): string[] {
  const prefix = `● ${time} · `;
  let source = sourceName;
  let modelText = model === "-" ? "" : model;
  const identityWidth = (): number =>
    displayWidth(prefix) + displayWidth(source) + (modelText ? 3 + displayWidth(modelText) : 0);
  if (identityWidth() > columns && modelText) {
    modelText = singleLine(modelText, Math.max(8, columns - displayWidth(prefix) - displayWidth(source) - 3));
  }
  if (identityWidth() > columns) {
    const modelWidth = modelText ? 3 + displayWidth(modelText) : 0;
    source = singleLine(source, Math.max(8, columns - displayWidth(prefix) - modelWidth));
  }
  const chunks: StyledChunk[] = [
    { text: prefix, style: styleMeta },
    { text: source, style: styleSource },
  ];
  if (modelText) {
    chunks.push({ text: " · ", style: styleMeta }, { text: modelText, style: styleModel });
  }
  chunks.push({ text: "  " }, { text: title.replace(/\s+/gu, " ").trim(), style: styleCardTitle });
  return wrapStyledChunks(chunks, columns, "", "    ");
}

/**
 * `● time · source · model` — used by turn cards, which keep the prompt on
 * its own line. The model segment is omitted when unknown.
 */
function cardHeaderLine(time: string, sourceName: string, model: string, columns: number): string {
  const prefix = `● ${time} · `;
  let source = sourceName;
  let modelText = model === "-" ? "" : model;
  const totalWidth = (): number =>
    displayWidth(prefix) + displayWidth(source) + (modelText ? 3 + displayWidth(modelText) : 0);
  if (totalWidth() > columns && modelText) {
    modelText = singleLine(modelText, Math.max(8, columns - displayWidth(prefix) - displayWidth(source) - 3));
  }
  if (totalWidth() > columns) {
    const modelWidth = modelText ? 3 + displayWidth(modelText) : 0;
    source = singleLine(source, Math.max(8, columns - displayWidth(prefix) - modelWidth));
  }
  const modelSegment = modelText ? `${styleMeta(" · ")}${styleModel(modelText)}` : "";
  return `${styleMeta(prefix)}${styleSource(source)}${modelSegment}`;
}

function renderResumeCommandLines(command: string, columns: number): string[] {
  const match = /^(cd )(.+?)( && )(.+)$/u.exec(command);
  if (!match) {
    return wrapHumanText(command, columns, "  ", "    ").map(styleMeta);
  }
  return wrapStyledChunks(
    [
      { text: `  ${match[1]!}`, style: styleMeta },
      { text: match[2]!, style: styleDirectory },
      { text: `${match[3]!}${match[4]!}`, style: styleMeta },
    ],
    columns,
    "",
    "    ",
  );
}

function stripAnsi(value: string): string {
  return value.replace(ANSI_PATTERN, "");
}

function requireSource(snapshot: LiveHistorySnapshot, ref: string): SourceStatus {
  const value = snapshot.getSource(ref);
  if (!value) throw new UsageError(`Lite source not found: ${ref}.`, "reference_not_found");
  return value;
}

function requireProject(snapshot: LiveHistorySnapshot, ref: string): ProjectIdentity {
  const value = snapshot.getProject(ref);
  if (!value) throw new UsageError(`Project not found: ${ref}.`, "reference_not_found");
  return value;
}

function requireSession(snapshot: LiveHistorySnapshot, ref: string): SessionProjection {
  const value = snapshot.getSession(ref);
  if (!value) throw new UsageError(`Session not found: ${ref}.`, "reference_not_found");
  return value;
}

function requireTurn(snapshot: LiveHistorySnapshot, ref: string): UserTurnProjection {
  const value = snapshot.getTurn(ref);
  if (!value) throw new UsageError(`UserTurn not found: ${ref}.`, "reference_not_found");
  return value;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const valuesMap = new Map<string, string[]>();
  const booleans = new Set<string>();
  try {
    for (let index = 0; index < argv.length; index += 1) {
      const argument = argv[index]!;
      if (argument === "--") {
        positionals.push(...argv.slice(index + 1));
        break;
      }
      if (argument === "-h") {
        booleans.add("help");
        continue;
      }
      if (!argument.startsWith("--")) {
        positionals.push(argument);
        continue;
      }
      const equalsIndex = argument.indexOf("=");
      const name = argument.slice(2, equalsIndex === -1 ? undefined : equalsIndex);
      if (name === "store" || name === "db") {
        throw new UsageError("CC History Lite does not accept --store or --db and never reads the Full store.");
      }
      if (name === "json") {
        if (equalsIndex === -1) booleans.add("json");
        else if (argument.slice(equalsIndex + 1) === "canonical") booleans.add("json-canonical");
        else throw new UsageError("--json accepts only the optional value canonical.");
        continue;
      }
      if (BOOLEAN_FLAGS.has(name)) {
        if (equalsIndex !== -1) throw new UsageError(`--${name} does not take a value.`);
        booleans.add(name);
        continue;
      }
      if (!VALUE_FLAGS.has(name)) {
        throw new UsageError(`Unknown Lite option: --${name}.`);
      }
      const nextValue = equalsIndex === -1 ? argv[index + 1] : argument.slice(equalsIndex + 1);
      if (nextValue === undefined || nextValue === "" || (equalsIndex === -1 && nextValue.startsWith("--"))) {
        throw new UsageError(`--${name} requires a value.`);
      }
      if (equalsIndex === -1) index += 1;
      const entries = valuesMap.get(name) ?? [];
      entries.push(nextValue);
      valuesMap.set(name, entries);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      error.structuredOutput =
        positionals[0] === "query" ||
        positionals[0] === "agent" ||
        booleans.has("json") ||
        booleans.has("json-canonical") ||
        booleans.has("envelope");
    }
    throw error;
  }

  const command = positionals.shift() ?? "help";
  return { command, positionals, values: valuesMap, booleans };
}

function validateCommandShape(parsed: ParsedArgs): void {
  switch (parsed.command) {
    case "sources":
      assertNoPositionals(parsed, "sources");
      break;
    case "ls":
      if (parsed.positionals.length > 1) throw new UsageError("ls accepts at most one target.");
      break;
    case "latest":
      if (parsed.positionals.length > 2) throw new UsageError("latest accepts at most a kind and count.");
      parseLatestPositionals(parsed.positionals);
      break;
    case "sample":
      parseSampleLimit(parsed.positionals);
      break;
    case "tree": {
      const target = parsed.positionals[0] ?? "projects";
      const expected = target === "projects" ? 1 : 2;
      if (parsed.positionals.length > expected) throw new UsageError(`tree ${target} received too many arguments.`);
      break;
    }
    case "search":
      break;
    case "show":
      if (parsed.positionals.length !== 2) throw new UsageError("show requires exactly a kind and reference.");
      break;
    case "trace":
      if (parsed.positionals.length !== 1) throw new UsageError("trace requires exactly one session or turn reference.");
      break;
    case "stats":
    case "inventory":
    case "export":
    case "query":
      assertNoPositionals(parsed, parsed.command);
      break;
    case "merge-projects":
      if (parsed.positionals.length === 0) {
        throw new UsageError("merge-projects requires at least one project snapshot JSON file.");
      }
      break;
    default:
      break;
  }
}

function validateCommandOptions(parsed: ParsedArgs): void {
  if (parsed.booleans.has("diagnostics") && (parsed.command === "tui" || parsed.command === "agent" || parsed.command === "merge-projects")) {
    throw new UsageError(`--diagnostics is only available on CLI history reads and shell.`);
  }
  const allowedValues = new Set(["source-root", "source", "limit-files"]);
  if (parsed.command === "agent") {
    // agent is pure introspection: it never scans, so scan flags are rejected.
    allowedValues.clear();
  } else if (parsed.command === "merge-projects") {
    allowedValues.clear();
    allowedValues.add("host-id");
  } else if (parsed.command === "inventory") {
    for (const name of ["home", "dir", "agent", "since", "host-id"]) allowedValues.add(name);
  } else if (parsed.command === "ls") {
    for (const name of ["limit", "dir", "host-id"]) allowedValues.add(name);
  } else if (parsed.command === "latest") {
    allowedValues.add("dir");
  } else if (parsed.command === "sample") {
    allowedValues.add("dir");
  } else if (parsed.command === "tree") {
    allowedValues.add("dir");
  } else if (parsed.command === "search") {
    for (const name of ["limit", "offset", "project", "dir", "content", "group-by"]) allowedValues.add(name);
  } else if (parsed.command === "stats") {
    for (const name of [
      "project",
      "session",
      "by",
      "dir",
      "model",
      "host",
      "role",
      "start",
      "end",
      "from",
      "to",
      "since",
      "tz",
      "week-mode",
      "sort",
      "pricing",
      "alias",
      "multiplier",
      "cache-read-multiplier",
      "cache-write-multiplier",
      "quota",
      "export-pricing",
      "export-digest",
      "digest",
      "origin",
      "home",
      "host-id",
      "calendar-by",
      "calendar-metric",
      "calendar-fill",
      "calendar-mode",
      "calendar-theme",
      "calendar-palette",
    ]) allowedValues.add(name);
  } else if (parsed.command === "trace") {
    for (const name of [
      "limit",
      "offset",
      "tz",
      "pricing",
      "alias",
      "multiplier",
      "cache-read-multiplier",
      "cache-write-multiplier",
    ]) allowedValues.add(name);
  } else if (parsed.command === "tui") {
    for (const name of [
      "pricing",
      "quota",
      "dir",
      "project",
      "session",
      "turn",
      "search",
      "since",
      "start",
      "end",
      "from",
      "to",
      "digest",
      "home",
      "host-id",
      "calendar-by",
      "calendar-metric",
      "calendar-fill",
      "calendar-mode",
      "calendar-theme",
      "calendar-palette",
    ]) allowedValues.add(name);
  } else if (parsed.command === "export") {
    for (const name of ["format", "out"]) allowedValues.add(name);
  } else if (parsed.command === "query" || parsed.command === "shell") {
    for (const name of ["request", "dir"]) allowedValues.add(name);
    if (parsed.command === "shell") { allowedValues.delete("request"); allowedValues.add("idle-timeout"); }
    else for (const name of ["sql", "sql-file", "params"]) allowedValues.add(name);
  }
  for (const name of parsed.values.keys()) {
    if (!allowedValues.has(name)) {
      if (name === "dir") throw invalidDirectoryScopeFlag("--dir", parsed.command, parsed.positionals[0]);
      throw new UsageError(`--${name} is not valid for ${parsed.command}.`);
    }
  }
  if (parsed.booleans.has("explain-pricing") && parsed.command !== "stats") {
    throw new UsageError(`--explain-pricing is only valid for stats.`);
  }
  if (
    parsed.booleans.has("no-builtin-rules") &&
    parsed.command !== "stats" &&
    parsed.command !== "trace" &&
    parsed.command !== "tui"
  ) {
    throw new UsageError(`--no-builtin-rules is only valid for stats, trace, and tui.`);
  }
  if (parsed.booleans.has("anomalies") && parsed.command !== "stats") {
    throw new UsageError(`--anomalies is only valid for stats.`);
  }
  if (parsed.booleans.has("only-anomalies") && parsed.command !== "trace") {
    throw new UsageError(`--only-anomalies is only valid for trace.`);
  }
  if (parsed.booleans.has("include-subagents") && parsed.command !== "trace") {
    throw new UsageError(`--include-subagents is only valid for trace.`);
  }
  if (parsed.booleans.has("prompts-only") && parsed.command !== "search") {
    throw new UsageError(`--prompts-only is only valid for search.`);
  }
  if (parsed.booleans.has("full") && parsed.command !== "show") {
    throw new UsageError(`--full is only valid for show.`);
  }
  if (parsed.booleans.has("compact") && parsed.command !== "show") {
    throw new UsageError(`--compact is only valid for show.`);
  }
  if (parsed.booleans.has("stats") && parsed.command !== "tui") {
    throw new UsageError(`--stats is only valid for tui.`);
  }
  if (parsed.booleans.has("calendar") && parsed.command !== "stats" && parsed.command !== "tui") {
    throw new UsageError(`--calendar is only valid for stats and tui.`);
  }
  if (parsed.booleans.has("no-local") && parsed.command !== "stats" && parsed.command !== "tui") {
    throw new UsageError(`--no-local is only valid for stats and tui.`);
  }
  if ((parsed.booleans.has("color") || parsed.booleans.has("no-color")) && parsed.command !== "tui") {
    throw new UsageError(`--color and --no-color are only valid for tui (use NO_COLOR=1 for plain CLI output).`);
  }
  if (parsed.booleans.has("color") && parsed.booleans.has("no-color")) {
    throw new UsageError(`--color and --no-color cannot be used together.`);
  }
  if (parsed.command === "search") {
    const contentMode = resolveSearchContentMode(parsed);
    resolveSearchGroupBy(parsed, contentMode);
  }
  if (parsed.booleans.has("no-activity") && parsed.command !== "inventory") {
    throw new UsageError(`--no-activity is only valid for inventory.`);
  }
  const lsTarget = parsed.command === "ls" ? (parsed.positionals[0] ?? "projects") : undefined;
  if (
    parsed.booleans.has("with-git") &&
    !(parsed.command === "ls" && lsTarget === "projects") &&
    parsed.command !== "stats" &&
    parsed.command !== "tui"
  ) {
    throw new UsageError(`--with-git is only valid for ls projects, stats, and tui.`);
  }
  if (
    parsed.booleans.has("envelope") &&
    parsed.command !== "inventory" &&
    parsed.command !== "merge-projects" &&
    !(parsed.command === "ls" && lsTarget === "projects")
  ) {
    throw new UsageError(`--envelope is only valid for inventory, ls projects, and merge-projects.`);
  }
  if (parsed.values.has("host-id") && parsed.command === "ls" && lsTarget !== "projects") {
    throw new UsageError(`--host-id is only valid for ls projects, inventory, merge-projects, stats, and tui.`);
  }
  if (parsed.booleans.has("safe") && parsed.command === "merge-projects") {
    throw new UsageError(`--safe is not valid for merge-projects.`);
  }
  if (parsed.booleans.has("complete") && parsed.command !== "query" && parsed.command !== "sources" && !(parsed.command === "ls" && parsed.positionals[0] === "sources")) throw new UsageError("--complete is only valid for query SQL input or sources.");
  if (parsed.booleans.has("all") && parsed.command !== "ls") {
    throw new UsageError(`--all is not valid for ${parsed.command}.`);
  }
  if (parsed.booleans.has("all") && parsed.values.has("limit")) {
    throw new UsageError("--all and --limit cannot be used together.");
  }
  if (parsed.values.has("dir") && parsed.command === "ls" && (parsed.positionals[0] ?? "projects") === "sources") {
    throw invalidDirectoryScopeFlag("--dir", "ls", "sources");
  }
  if (parsed.values.has("dir") && parsed.command === "tree" && (parsed.positionals[0] ?? "projects") !== "projects") {
    throw new UsageError("--dir is only valid for tree projects.");
  }
  if (
    (parsed.command === "export" ||
      parsed.command === "query" ||
      parsed.command === "agent" ||
      parsed.command === "inventory" ||
      parsed.command === "merge-projects") &&
    parsed.booleans.has("json-canonical")
  ) {
    throw new UsageError(`--json=canonical is not valid for ${parsed.command}.`);
  }
  if (parsed.booleans.has("no-dir") && parsed.values.has("dir")) {
    throw new UsageError("--no-dir and --dir cannot be used together.");
  }
  if (parsed.booleans.has("no-dir") && !commandAcceptsDirectoryScope(parsed.command)) {
    throw invalidDirectoryScopeFlag("--no-dir", parsed.command);
  }
}

function invalidDirectoryScopeFlag(flag: "--dir" | "--no-dir", command: string, collection?: string): UsageError {
  const target = command === "ls" && collection === "sources" ? "ls sources" : command;
  if (target === "sources" || target === "ls sources") {
    return new UsageError(
      `${flag} is not valid for ${target}. ${target} always lists every selected adapter (no directory filter). ` +
        `Drop ${flag}; sources reads adapter roots only. Use \`cchistory-lite sources --complete\` only when history counts are needed.`,
    );
  }
  return new UsageError(`${flag} is not valid for ${command}.`);
}

function assertNoPositionals(parsed: ParsedArgs, command: string): void {
  if (parsed.positionals.length > 0) throw new UsageError(`${command} does not accept positional arguments.`);
}

function parseSourceRoot(value: string, cwd: string): LiteSourceRoot {
  const equalsIndex = value.indexOf("=");
  if (equalsIndex <= 0 || equalsIndex === value.length - 1) {
    throw new UsageError(`--source-root must use <slot-or-id>=<path>; received ${JSON.stringify(value)}.`);
  }
  return {
    sourceRef: value.slice(0, equalsIndex),
    baseDir: path.resolve(cwd, value.slice(equalsIndex + 1)),
  };
}

function value(parsed: ParsedArgs, name: string): string | undefined {
  const entries = values(parsed, name);
  if (entries.length > 1 && name !== "source" && name !== "source-root") {
    throw new UsageError(`--${name} may only be specified once.`);
  }
  return entries.at(-1);
}

function values(parsed: ParsedArgs, name: string): string[] {
  return parsed.values.get(name) ?? [];
}

function getJsonOutputMode(parsed: ParsedArgs): JsonOutputMode {
  if (parsed.booleans.has("json-canonical")) return "canonical";
  if (parsed.booleans.has("json")) return "compact";
  return "none";
}

function optionalInteger(parsed: ParsedArgs, name: string, minimum: number): number | undefined {
  const raw = value(parsed, name);
  if (raw === undefined) return undefined;
  const parsedValue = Number(raw);
  if (!Number.isSafeInteger(parsedValue) || parsedValue < minimum) {
    throw new UsageError(`--${name} must be an integer >= ${minimum}.`);
  }
  return parsedValue;
}

function parseLatestPositionals(positionals: readonly string[]): { kind: "sessions" | "turns"; limit: number } {
  const first = positionals[0];
  const second = positionals[1];
  let kind: "sessions" | "turns" = "sessions";
  let rawLimit: string | undefined;
  if (first && /^\d+$/u.test(first)) {
    if (second) throw new UsageError("latest <N> does not accept a second positional argument.");
    rawLimit = first;
  } else if (first) {
    if (first === "session" || first === "sessions") kind = "sessions";
    else if (first === "turn" || first === "turns") kind = "turns";
    else throw new UsageError(`latest kind must be sessions or turns; received ${JSON.stringify(first)}.`);
    rawLimit = second;
  }
  const limit = rawLimit === undefined ? 20 : Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new UsageError("latest count must be an integer >= 1.");
  return { kind, limit };
}

function commandAcceptsDirectoryScope(command: string): boolean {
  return command === "ls" || command === "latest" || command === "sample" || command === "tree" || command === "search"
    || command === "stats" || command === "inventory" || command === "query" || command === "shell" || command === "tui";
}

function defaultsDirectoryScopeToCwd(parsed: ParsedArgs): boolean {
  if (!commandAcceptsDirectoryScope(parsed.command)) return false;
  if (parsed.command === "inventory") return parsed.values.has("agent");
  if (parsed.command === "stats" || parsed.command === "tui") return false;
  if (parsed.command === "ls" && (parsed.positionals[0] ?? "projects") === "sources") return false;
  if (parsed.command === "tree" && (parsed.positionals[0] ?? "projects") !== "projects") return false;
  return true;
}

function emitDirectoryScopeNotice(
  parsed: ParsedArgs,
  io: LiteCliIo,
  directoryScope: string | undefined,
  json: boolean,
): void {
  if (json) return;
  if (!commandAcceptsDirectoryScope(parsed.command)) return;
  if (parsed.command === "ls" && (parsed.positionals[0] ?? "projects") === "sources") return;
  if (parsed.command === "tree" && (parsed.positionals[0] ?? "projects") !== "projects") return;
  if (directoryScope) {
    const scopedToCwd = path.resolve(directoryScope) === path.resolve(io.cwd);
    const where = scopedToCwd ? `${directoryScope} (current directory)` : directoryScope;
    const verb = parsed.command === "inventory" ? "Correlating activity for sessions" : "Filtering sessions";
    io.stderr(
      `${verb} whose working directory is under ${where}. The memory estimate counts source files that may match this directory. Whole-machine listing: --no-dir\n`,
    );
    return;
  }
  const lead =
    parsed.command === "inventory"
      ? "Correlating activity across every selected source on this machine (no working-directory filter)."
      : "Listing every selected source on this machine (no working-directory filter).";
  io.stderr(
    `${lead} The memory estimate covers every selected source root. File and sample counts are not memory guarantees.\n`,
  );
}

function resolveDirectoryScope(parsed: ParsedArgs, io: LiteCliIo): string | undefined {
  if (parsed.booleans.has("no-dir")) return undefined;
  const raw = value(parsed, "dir");
  if (!raw) {
    return defaultsDirectoryScopeToCwd(parsed) ? path.resolve(io.cwd) : undefined;
  }
  const homeDir = io.homeDir ?? os.homedir();
  let expanded = raw;
  if (raw === "~") expanded = homeDir;
  else if (raw.startsWith("~/") || raw.startsWith("~\\")) expanded = path.join(homeDir, raw.slice(2));
  return path.resolve(io.cwd, expanded);
}

async function launchTui(parsed: ParsedArgs, io: LiteCliIo): Promise<number> {
  const quota = value(parsed, "quota");
  if (quota !== undefined) {
    const num = Number(quota);
    if (!Number.isFinite(num) || num <= 0) {
      throw new UsageError(`--quota must be a positive USD number; received ${JSON.stringify(quota)}.`);
    }
  }
  const dirScope = resolveDirectoryScope(parsed, io);
  const args = [
    ...values(parsed, "source-root").flatMap((entry) => ["--source-root", entry]),
    ...values(parsed, "source").flatMap((entry) => ["--source", entry]),
    ...(dirScope ? ["--dir", dirScope] : []),
    ...(value(parsed, "limit-files") ? ["--limit-files", value(parsed, "limit-files")!] : []),
    ...(parsed.booleans.has("safe") ? ["--safe"] : []),
    ...(parsed.booleans.has("color") ? ["--color"] : []),
    ...(parsed.booleans.has("no-color") ? ["--no-color"] : []),
    ...(parsed.booleans.has("stats") ? ["--stats"] : []),
    ...(parsed.booleans.has("calendar") ? ["--calendar"] : []),
    ...(parsed.booleans.has("no-local") ? ["--no-local"] : []),
    ...(parsed.booleans.has("with-git") ? ["--with-git"] : []),
    ...(value(parsed, "since") ? ["--since", value(parsed, "since")!] : []),
    ...(value(parsed, "start") ? ["--start", value(parsed, "start")!] : []),
    ...(value(parsed, "end") ? ["--end", value(parsed, "end")!] : []),
    ...(value(parsed, "from") ? ["--from", value(parsed, "from")!] : []),
    ...(value(parsed, "to") ? ["--to", value(parsed, "to")!] : []),
    ...values(parsed, "digest").flatMap((entry) => ["--digest", path.resolve(io.cwd, entry)]),
    ...(value(parsed, "home") ? ["--home", path.resolve(io.cwd, value(parsed, "home")!)] : []),
    ...(value(parsed, "host-id") ? ["--host-id", value(parsed, "host-id")!] : []),
    ...(value(parsed, "calendar-by") ? ["--calendar-by", value(parsed, "calendar-by")!] : []),
    ...(value(parsed, "calendar-metric") ? ["--calendar-metric", value(parsed, "calendar-metric")!] : []),
    ...(value(parsed, "calendar-fill") ? ["--calendar-fill", value(parsed, "calendar-fill")!] : []),
    ...(value(parsed, "calendar-mode") ? ["--calendar-mode", value(parsed, "calendar-mode")!] : []),
    ...(value(parsed, "calendar-theme") ? ["--calendar-theme", value(parsed, "calendar-theme")!] : []),
    ...(value(parsed, "calendar-palette") ? ["--calendar-palette", value(parsed, "calendar-palette")!] : []),
    ...(value(parsed, "project") ? ["--project", value(parsed, "project")!] : []),
    ...(value(parsed, "session") ? ["--session", value(parsed, "session")!] : []),
    ...(value(parsed, "turn") ? ["--turn", value(parsed, "turn")!] : []),
    ...(value(parsed, "search") ? ["--search", value(parsed, "search")!] : []),
    ...values(parsed, "pricing").flatMap((entry) => ["--pricing", path.resolve(io.cwd, entry)]),
    ...(parsed.booleans.has("no-builtin-rules") ? ["--no-builtin-rules"] : []),
    ...(quota !== undefined ? ["--quota", quota] : []),
  ];
  if (io.spawnTui) return io.spawnTui(args);
  const bundledTuiBin = path.join(PACKAGE_ROOT, "apps", "lite-tui", "dist", "bin.js");
  const useBundled = existsSync(bundledTuiBin);
  const cmd = useBundled ? process.execPath : "cchistory-lite-tui";
  const spawnArgs = useBundled ? [bundledTuiBin, ...args] : args;
  return new Promise<number>((resolve, reject) => {
    const child = spawn(cmd, spawnArgs, { cwd: io.cwd, stdio: "inherit" });
    child.once("error", (error) => reject(new Error(formatTuiLaunchError(error))));
    child.once("exit", (code, signal) => {
      if (signal) reject(new Error(`cchistory-lite-tui exited on signal ${signal}.`));
      else resolve(code ?? 1);
    });
  });
}

export function formatTuiLaunchError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const hint = code === "ENOENT"
    ? " Install it globally with `pnpm run lite:tui:link` (or run via `pnpm lite:tui`)."
    : "";
  return `Unable to launch cchistory-lite-tui: ${message}.${hint}`;
}

function renderHelp(command?: string): string {
  return renderLiteHelp(VERSION, command);
}

function defaultIo(): LiteCliIo {
  return {
    cwd: process.cwd(),
    homeDir: os.homedir(),
    stdout: (value) => process.stdout.write(value),
    stderr: (value) => process.stderr.write(value),
    readStdin: readProcessStdin,
    isTTY: Boolean(process.stdout.isTTY),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdin: process.stdin,
    now: Date.now,
    columns: process.stdout.columns ?? 100,
  };
}

function requestsStructuredOutput(parsed: ParsedArgs): boolean {
  return (
    parsed.command === "query" ||
    parsed.command === "agent" ||
    parsed.booleans.has("envelope") ||
    getJsonOutputMode(parsed) !== "none"
  );
}

function formatThrownMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildErrorPayload(error: unknown, message = error instanceof Error ? error.message : String(error)): Record<string, unknown> {
  if (error instanceof AmbiguousReferenceError) {
    return {
      schema: ERROR_JSON_SCHEMA,
      kind: "error",
      error: {
        code: "ambiguous_reference",
        message,
        candidates: error.candidateIds.map((id) => ({ id })),
      },
    };
  }
  const code = error instanceof UsageError
    ? error.code
    : error instanceof QueryRequestError || error instanceof QueryValidationError
      ? error.code
      : error instanceof ScanGuardRefusedError
        ? "scan_guard_refused"
        : error instanceof ScanGuardAbortedError
          ? "scan_guard_aborted"
          : "scan_failed";
  return {
    schema: ERROR_JSON_SCHEMA,
    kind: "error",
    error: { code, message, candidates: [], ...resourceError(error), ...(error instanceof QueryValidationError ? { reason: error.reason, operation_id: error.operationId } : {}) },
  };
}

async function readProcessStdin(maxBytes = Infinity): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxBytes) throw new QueryValidationError("Query input exceeds 1 MiB.", "budget");
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function singleLine(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (displayWidth(normalized) <= maxLength) return normalized;
  if (maxLength <= 1) return "…";
  let width = 0;
  let result = "";
  for (const character of normalized) {
    const characterWidth = isWide(character.codePointAt(0) ?? 0) ? 2 : 1;
    if (width + characterWidth + 1 > maxLength) break;
    result += character;
    width += characterWidth;
  }
  return `${result}…`;
}

function displayWidth(value: string): number {
  let width = 0;
  for (const character of value) {
    width += isWide(character.codePointAt(0) ?? 0) ? 2 : 1;
  }
  return width;
}

function wrapHumanText(
  value: string,
  columns: number,
  firstIndent: string,
  continuationIndent: string,
): string[] {
  let remaining = value.replace(/\s+/gu, " ").trim();
  if (!remaining) return [];
  const lines: string[] = [];
  let indent = firstIndent;
  while (remaining) {
    const available = Math.max(1, columns - displayWidth(indent));
    if (displayWidth(remaining) <= available) {
      lines.push(`${indent}${remaining}`);
      break;
    }

    let width = 0;
    let cut = 0;
    let lastSpace = -1;
    for (const [index, character] of Array.from(remaining).entries()) {
      const characterWidth = isWide(character.codePointAt(0) ?? 0) ? 2 : 1;
      if (width + characterWidth > available) break;
      width += characterWidth;
      cut = index + 1;
      if (character === " ") lastSpace = cut - 1;
    }
    const characters = Array.from(remaining);
    const splitAt = lastSpace > 0 ? lastSpace : Math.max(1, cut);
    lines.push(`${indent}${characters.slice(0, splitAt).join("")}`);
    remaining = characters.slice(splitAt).join("").trimStart();
    indent = continuationIndent;
  }
  return lines;
}

function wrapStyledChunks(
  chunks: readonly StyledChunk[],
  columns: number,
  firstIndent: string,
  continuationIndent: string,
): string[] {
  type Cell = { character: string; style?: (value: string) => string };
  const cells: Cell[] = [];
  for (const chunk of chunks) {
    if (!chunk.text) continue;
    for (const character of chunk.text) {
      cells.push({ character, style: chunk.style });
    }
  }
  if (cells.length === 0) return [];

  const lines: string[] = [];
  let indent = firstIndent;
  let offset = 0;
  while (offset < cells.length) {
    const available = Math.max(1, columns - displayWidth(indent));
    let width = 0;
    let cut = offset;
    let lastSpace = -1;
    while (cut < cells.length) {
      const characterWidth = isWide(cells[cut]!.character.codePointAt(0) ?? 0) ? 2 : 1;
      if (width + characterWidth > available) break;
      width += characterWidth;
      if (cells[cut]!.character === " ") lastSpace = cut;
      cut += 1;
    }
    if (cut === offset) cut = offset + 1;
    else if (cut < cells.length && lastSpace >= offset) cut = lastSpace;
    lines.push(`${indent}${paintCells(cells.slice(offset, cut))}`);
    offset = cut;
    while (offset < cells.length && cells[offset]!.character === " ") offset += 1;
    indent = continuationIndent;
  }
  return lines;
}

function paintCells(cells: ReadonlyArray<{ character: string; style?: (value: string) => string }>): string {
  let result = "";
  let buffer = "";
  let currentStyle: ((value: string) => string) | undefined;
  const flush = (): void => {
    if (!buffer) return;
    result += currentStyle ? currentStyle(buffer) : buffer;
    buffer = "";
  };
  for (const cell of cells) {
    if (cell.style !== currentStyle) {
      flush();
      currentStyle = cell.style;
    }
    buffer += cell.character;
  }
  flush();
  return result;
}

function isWide(code: number): boolean {
  return (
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
    (code >= 0x20000 && code <= 0x2fa1f)
  );
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}

function isPathWithin(parentPath: string, childPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function assertSafeExportDestination(
  outputPath: string,
  snapshot: LiveHistorySnapshot | undefined,
  homeDir: string | undefined,
): Promise<void> {
  assertNotFullStorePath(outputPath);

  try {
    const outputInfo = await lstat(outputPath);
    if (outputInfo.isSymbolicLink()) {
      throw new UsageError("Lite export destination cannot be a symbolic link.");
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }

  const resolvedOutputPath = await resolvePathForContainment(outputPath);
  assertNotFullStorePath(resolvedOutputPath);

  const fullStoreRoot = await resolvePathForContainment(
    path.resolve(homeDir ?? os.homedir(), ".cchistory"),
  );
  if (isPathWithin(fullStoreRoot, resolvedOutputPath)) {
    throw new UsageError("Lite export cannot write into a Full store path.");
  }

  for (const source of snapshot?.listSources() ?? []) {
    const sourceRoot = await resolvePathForContainment(path.resolve(source.base_dir));
    if (isPathWithin(sourceRoot, resolvedOutputPath)) {
      throw new UsageError("Lite export must be written outside native source roots.");
    }
  }
}

function assertNotFullStorePath(targetPath: string): void {
  const normalized = targetPath.replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  if (path.basename(normalized) === "cchistory.sqlite" || segments.includes(".cchistory")) {
    throw new UsageError("Lite export cannot write into a Full store path.");
  }
}

async function resolvePathForContainment(targetPath: string): Promise<string> {
  let current = path.resolve(targetPath);
  const missingSegments: string[] = [];
  while (true) {
    try {
      const resolved = await realpath(current);
      return path.resolve(resolved, ...missingSegments);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(targetPath);
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isMissingPathError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR"),
  );
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  let resolved: string;
  try {
    resolved = realpathSync(entry);
  } catch {
    return false;
  }
  return import.meta.url === pathToFileURL(resolved).href;
}

if (isDirectEntry()) {
  runLiteCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      // The main catch already reports errors; the only throws that escape are
      // io failures (broken pipe, closed stderr). Keep the nonzero exit code
      // instead of crashing with an unhandled rejection.
      process.exitCode = 1;
    },
  );
}
