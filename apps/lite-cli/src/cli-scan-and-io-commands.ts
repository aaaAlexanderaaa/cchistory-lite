/**
 * Role: Scan option construction, targeted context/trace reads, SQL query
 * execution, agent introspection, stats delegation, and TUI launcher.
 * Out of scope: Collection rendering, detail formatting, and flag lexing.
 */
import { existsSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import process from "node:process";
import {
  LiveHistoryReader,
  MAX_QUERY_REQUEST_BYTES,
  QueryValidationError,
  SQL_REQUEST_SCHEMA,
  formatScanGuardWarning,
  parseDateOrRelativeStart,
  resolveUsageTimezone,
  scanLiteHistory,
  scanLiteQuery,
  type LiveHistorySnapshot,
  type ScanGuardRequest,
  type ScanLiteHistoryOptions,
} from "@cchistory/live-runtime";
import { buildAgentContract } from "./agent-contract.js";
import type { JsonOutputMode } from "./json-v2.js";
import {
  executePreparedQuery,
  executeReadQuery,
  prepareQueryRequest,
  prepareQuerySnapshot,
} from "./query.js";
import { resolveReportDefaultSince, runReportCommand } from "./report/report-command.js";
import { runStatsCommand } from "./stats-command.js";
import { runTraceCommand } from "./trace-command.js";
import { VERSION } from "./version.js";
import {
  emitDirectoryScopeNotice,
  optionalInteger,
  parseSampleLimit,
  parseSourceRoot,
  resolveDirectoryScope,
  value,
  values,
} from "./cli-args.js";
import { runShow } from "./cli-history-commands.js";
import { assertSafeExportDestination } from "./cli-export.js";
import {
  output,
  requireProject,
  requireSession,
  requireSource,
  styleDashRow,
  styleMeta,
} from "./cli-terminal.js";
import {
  JSON_SCHEMA,
  PACKAGE_ROOT,
  UsageError,
  isMissingPathError,
  readProcessStdin,
  type LiteCliIo,
  type ParsedArgs,
} from "./cli-types.js";

export async function runAgentCommand(parsed: ParsedArgs, io: LiteCliIo): Promise<number> {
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

export async function runQueryCommand(parsed: ParsedArgs, io: LiteCliIo): Promise<number> {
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
  const includeDiagnostics = parsed.booleans.has("diagnostics");
  if (request.schema === SQL_REQUEST_SCHEMA && request.operations.length === 1 && !io.scan) {
    const operation = request.operations[0]!;
    const read = await scanLiteQuery(operation.query, buildScanOptions(parsed, io, "none", true));
    const result = executeReadQuery(operation.id, read, includeDiagnostics);
    io.stdout(`${JSON.stringify(result.payload, null, 2)}\n`);
    return 0;
  }
  const reader = new LiveHistoryReader(overrides => scan(parsed, io, overrides?.contextMode ?? "none", true, overrides));
  try {
    const snapshot = await prepareQuerySnapshot(request, reader);
    const result = executePreparedQuery(request, snapshot, resolveDirectoryScope(parsed, io), includeDiagnostics);
    io.stdout(`${JSON.stringify(result.payload, null, 2)}\n`);
    return result.hasOperationErrors ? 1 : 0;
  } finally { reader.close(); }
}

export async function scan(
  parsed: ParsedArgs,
  io: LiteCliIo,
  contextMode: ScanLiteHistoryOptions["contextMode"],
  json: boolean,
  overrides: Partial<ScanLiteHistoryOptions> = {},
): Promise<LiveHistorySnapshot> {
  const scanHistory = io.scan ?? scanLiteHistory;
  return scanHistory(buildScanOptions(parsed, io, contextMode, json, overrides));
}

export function buildScanOptions(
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
        else if (!json) io.stderr(`${formatScanGuardWarning(event.assessment)}\n`);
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

export async function runTraceWithTargetScan(parsed: ParsedArgs, io: LiteCliIo, jsonMode: JsonOutputMode): Promise<void> {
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

export async function runShowWithContext(parsed: ParsedArgs, io: LiteCliIo, jsonMode: JsonOutputMode): Promise<void> {
  const [kind, ref] = parsed.positionals as ["session" | "turn", string];
  let snapshot: LiveHistorySnapshot;
  if (kind === "session" && /^sess:[^:]+:.+$/u.test(ref)) {
    snapshot = await scan(parsed, io, "full", jsonMode !== "none", {
      sessionRefs: [ref],
      limitFiles: undefined,
      retainConversationEvidence: true,
      // Skip the queue, retaining resource admission for the selected read.
      scanGuard: { profile: "full", bypass: true },
    });
  } else {
    snapshot = await scan(parsed, io, "matching", jsonMode !== "none", {
      contextTarget: { kind, ref },
      ...(kind === "session" ? { retainConversationEvidence: true } : {}),
    });
  }
  runShow(parsed, snapshot, io, jsonMode);
}

export function resolveListSinceBounds(
  parsed: ParsedArgs,
  io: LiteCliIo,
): { after_ts?: number; before_ts?: number } | undefined {
  if (parsed.command !== "ls") return undefined;
  const sinceRaw = value(parsed, "since");
  if (!sinceRaw) return undefined;
  try {
    const trimmed = sinceRaw.trim();
    const isClosedCalendarRange = /^\d{4}(?:-\d{2})?$/u.test(trimmed);
    const timeZone = resolveUsageTimezone();
    const nowMs = (io.now ?? Date.now)();
    const bounds = parseDateOrRelativeStart(trimmed, {
      timezone: timeZone,
      week_mode: "rolling_7d",
      now_ms: nowMs,
    });
    return {
      after_ts: bounds.after_ts,
      before_ts: isClosedCalendarRange ? bounds.before_ts : undefined,
    };
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

export function resolveStatsScanActivityAfterMs(parsed: ParsedArgs, io: LiteCliIo): number | undefined {
  if (parsed.command === "ls") {
    return resolveListSinceBounds(parsed, io)?.after_ts;
  }
  if (parsed.command !== "stats" && parsed.command !== "report") return undefined;
  const allTime = parsed.booleans.has("all-time");
  if (parsed.command === "report" && allTime) return undefined;
  if (values(parsed, "project").length > 0 || values(parsed, "session").length > 0) return undefined;
  const sinceRaw = parsed.values.get("since")?.at(-1);
  const startRaw = parsed.values.get("start")?.at(-1);
  const fromRaw = parsed.values.get("from")?.at(-1);
  const endRaw = parsed.values.get("end")?.at(-1);
  const toRaw = parsed.values.get("to")?.at(-1);
  if (startRaw && fromRaw && startRaw.trim() !== fromRaw.trim()) return undefined;
  if (endRaw && toRaw && endRaw.trim() !== toRaw.trim()) return undefined;
  const effectiveSince =
    parsed.command === "report"
      ? resolveReportDefaultSince({ allTime, sinceRaw, startRaw, fromRaw, endRaw, toRaw })
      : sinceRaw;
  const effectiveRaw = startRaw ?? fromRaw ?? effectiveSince;
  if (!effectiveRaw) return undefined;
  const explicitWeekMode = parsed.values.get("week-mode")?.at(-1);
  if (
    !explicitWeekMode &&
    values(parsed, "pricing").length > 0 &&
    /week/iu.test(effectiveRaw)
  ) {
    return undefined;
  }
  try {
    const timeZone = resolveUsageTimezone(parsed.values.get("tz")?.at(-1));
    const nowMs = (io.now ?? Date.now)();
    const weekMode =
      explicitWeekMode === "iso_week" || explicitWeekMode === "custom_reset" || explicitWeekMode === "rolling_7d"
        ? explicitWeekMode
        : "rolling_7d";
    const bounds = parseDateOrRelativeStart(effectiveRaw, {
      timezone: timeZone,
      week_mode: weekMode,
      now_ms: nowMs,
    });
    if (bounds.after_ts === undefined) return undefined;
    // Keep at least 31 days when --with-inventory correlates 30d MCP tool activity.
    if (parsed.command === "report" && parsed.booleans.has("with-inventory")) {
      return Math.min(bounds.after_ts, nowMs - 31 * 86_400_000);
    }
    return bounds.after_ts;
  } catch {
    return undefined;
  }
}

function createExportDestinationGuard(parsed: ParsedArgs, io: LiteCliIo) {
  return async (
    outputPath: string,
    snapshot: LiveHistorySnapshot | undefined,
    homeDir: string | undefined,
    extraSourceRoots: readonly string[] = [],
  ): Promise<void> => {
    const cliSourceRoots = values(parsed, "source-root").map((entry) => parseSourceRoot(entry, io.cwd).baseDir);
    await assertSafeExportDestination(outputPath, snapshot, homeDir, [...cliSourceRoots, ...extraSourceRoots]);
  };
}

export async function runReport(
  parsed: ParsedArgs,
  snapshot: LiveHistorySnapshot | undefined,
  io: LiteCliIo,
  jsonMode: JsonOutputMode,
): Promise<void> {
  await runReportCommand({
    parsed,
    snapshot,
    io,
    jsonMode,
    directoryScope: resolveDirectoryScope(parsed, io),
    deps: {
      UsageError,
      requireSource,
      requireProject,
      assertSafeExportDestination: createExportDestinationGuard(parsed, io),
    },
  });
}

export async function runStats(parsed: ParsedArgs, snapshot: LiveHistorySnapshot | undefined, io: LiteCliIo, jsonMode: JsonOutputMode): Promise<void> {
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
      assertSafeExportDestination: createExportDestinationGuard(parsed, io),
      renderMeta: styleMeta,
      renderDashRow: styleDashRow,
      emitOutput: output,
      jsonSchema: JSON_SCHEMA,
    },
  });
}

export async function launchTui(parsed: ParsedArgs, io: LiteCliIo): Promise<number> {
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
