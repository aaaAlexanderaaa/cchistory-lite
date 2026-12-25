#!/usr/bin/env node
/**
 * Role: Thin CLI entrypoint (`runLiteCli`), direct-execution launcher, and
 * public CLI exports (`VERSION`, `LiteCliIo`, `runLiteCli`, `formatTuiLaunchError`).
 * Out of scope: Argument parsing internals, rendering layouts, and scan logic.
 */
import { realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
  AmbiguousReferenceError,
  QueryValidationError,
  SessionReferenceNotFoundError,
  resolveLiteSources,
} from "@cchistory/live-runtime";
import { installBrokenPipeHandler, isBrokenPipeError } from "@cchistory/live-runtime/bootstrap";
import { renderLiteHelp } from "./help.js";
import { runInventoryCommand } from "./inventory-command.js";
import { runMergeProjectsCommand } from "./project-git-command.js";
import { QueryRequestError } from "./query.js";
import { runLiteShell } from "./shell.js";
import { VERSION } from "./version.js";
import { validateCommandOptions, validateCommandShape } from "./cli-arg-validation.js";
import {
  FORBIDDEN_COMMANDS,
  KNOWN_COMMANDS,
  assertNoPositionals,
  getJsonOutputMode,
  optionalInteger,
  parseArgs,
  parseSourceRoot,
  requestsStructuredOutput,
  requiresConversationEvidence,
  requiresFullContextSnapshot,
  resolveDirectoryScope,
  value,
  values,
} from "./cli-args.js";
import {
  runLatest,
  runList,
  runSample,
  runSearch,
  runShow,
  runTree,
} from "./cli-history-commands.js";
import { buildSourcesPayload, renderSources } from "./cli-render-collections.js";
import { runExport } from "./cli-export.js";
import {
  launchTui,
  resolveListSinceBounds,
  resolveStatsScanActivityAfterMs,
  runAgentCommand,
  runQueryCommand,
  runReport,
  runShowWithContext,
  runStats,
  runTraceWithTargetScan,
  scan,
} from "./cli-scan-and-io-commands.js";
import { buildErrorPayload, formatThrownMessage, output } from "./cli-terminal.js";
import { UsageError, defaultIo, type LiteCliIo } from "./cli-types.js";

export { VERSION } from "./version.js";
export type { LiteCliIo } from "./cli-types.js";
export { formatTuiLaunchError } from "./cli-scan-and-io-commands.js";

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
      io.stdout(renderLiteHelp(VERSION, topic));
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
        includeDiagnostics: parsed.booleans.has("diagnostics"),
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
    if (parsed.command === "report" && parsed.booleans.has("no-local")) {
      await runReport(parsed, undefined, io, jsonMode);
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
    const exactExportSessions =
      parsed.command === "export"
        ? values(parsed, "session").filter((ref) => /^sess:[^:]+:.+$/u.test(ref))
        : [];
    const exportSessionBypass =
      parsed.command === "export" &&
      exactExportSessions.length > 0 &&
      exactExportSessions.length === values(parsed, "session").length;
    const statsHomeOverride =
      (parsed.command === "stats" || parsed.command === "report") && value(parsed, "home")
        ? path.resolve(io.cwd, value(parsed, "home")!)
        : undefined;
    if (parsed.command === "ls") {
      resolveListSinceBounds(parsed, io);
    }
    const statsActivityAfterMs = resolveStatsScanActivityAfterMs(parsed, io);
    const snapshot = await scan(
      parsed,
      io,
      requiresFullContextSnapshot(parsed) ? "full" : "none",
      jsonMode !== "none" || parsed.booleans.has("envelope"),
      {
        ...(statsHomeOverride ? { homeDir: statsHomeOverride } : {}),
        ...(statsActivityAfterMs !== undefined ? { activityAfterMs: statsActivityAfterMs } : {}),
        ...(requiresConversationEvidence(parsed) ? { retainConversationEvidence: true } : {}),
        ...(statsSessionBypass
          ? { sessionRefs: exactStatsSessions, limitFiles: undefined, scanGuard: { profile: "light", bypass: true } }
          : {}),
        ...(exportSessionBypass
          ? {
              sessionRefs: exactExportSessions,
              limitFiles: undefined,
              scanGuard: { profile: requiresFullContextSnapshot(parsed) ? "full" : "light", bypass: true },
            }
          : {}),
      },
    );

    switch (parsed.command) {
      case "sources":
        output(
          io,
          jsonMode,
          buildSourcesPayload(snapshot),
          renderSources(snapshot.listSources(), undefined, snapshot.formatDriftWarnings),
          snapshot,
          undefined,
          parsed.booleans.has("diagnostics"),
        );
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
      case "report":
        await runReport(parsed, snapshot, io, jsonMode);
        return 0;
      case "export":
        await runExport(parsed, snapshot, io);
        return 0;
    }
    throw new UsageError(`Unhandled Lite command: ${parsed.command}.`);
  } catch (error) {
    if (isBrokenPipeError(error)) {
      return 0;
    }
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
    return error instanceof UsageError ||
      error instanceof SessionReferenceNotFoundError ||
      error instanceof QueryRequestError ||
      error instanceof QueryValidationError ||
      error instanceof AmbiguousReferenceError
      ? 2
      : 1;
  }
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
  installBrokenPipeHandler();
  runLiteCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      // The main catch already reports errors; broken pipes exit cleanly with 0,
      // while other io failures keep a nonzero exit code.
      process.exitCode = isBrokenPipeError(error) ? 0 : 1;
    },
  );
}
