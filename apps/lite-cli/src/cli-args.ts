/**
 * Role: CLI flag tables, argument parsing, option/positional getters, directory-scope
 * resolution, search mode resolution, and scan requirement predicates.
 * Out of scope: Per-command flag validation matrix and command execution.
 */
import os from "node:os";
import path from "node:path";
import type { LiteSourceRoot } from "@cchistory/live-runtime";
import type { JsonOutputMode } from "./json-v2.js";
import { UsageError, type LiteCliIo, type ParsedArgs } from "./cli-types.js";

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
  "lang",
  "dir",
  "home",
  "agent",
  "host-id",
  "request", "sql", "sql-file", "params", "idle-timeout",
]);

const BOOLEAN_FLAGS = new Set([
  "safe", "json", "help", "version", "all", "no-dir", "complete", "diagnostics",
  "explain-pricing", "no-builtin-rules", "anomalies", "only-anomalies", "include-subagents", "no-turns",
  "prompts-only", "full", "compact", "stats", "calendar", "no-local", "color", "no-color",
  "no-activity", "envelope", "with-git", "with-inventory", "anonymize", "all-time",
]);

export const FORBIDDEN_COMMANDS = new Set([
  "sync",
  "import",
  "backup",
  "restore",
  "restore-check",
  "merge",
  "gc",
  "migration",
]);

export const KNOWN_COMMANDS = new Set([
  "sources", "ls", "latest", "sample", "tree", "search", "show", "stats", "report", "trace",
  "inventory", "merge-projects", "export", "query", "shell", "tui", "agent",
]);

export function parseArgs(argv: string[]): ParsedArgs {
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
      if (argument === "-o") {
        const nextValue = argv[index + 1];
        if (nextValue === undefined || nextValue === "" || nextValue.startsWith("--")) {
          throw new UsageError("-o requires a value.");
        }
        index += 1;
        const entries = valuesMap.get("out") ?? [];
        entries.push(nextValue);
        valuesMap.set("out", entries);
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

export function invalidDirectoryScopeFlag(flag: "--dir" | "--no-dir", command: string, collection?: string): UsageError {
  const target = command === "ls" && collection === "sources" ? "ls sources" : command;
  if (target === "sources" || target === "ls sources") {
    return new UsageError(
      `${flag} is not valid for ${target}. ${target} always lists every selected adapter (no directory filter). ` +
        `Drop ${flag}; sources reads adapter roots only. Use \`cchistory-lite sources --complete\` only when history counts are needed.`,
    );
  }
  return new UsageError(`${flag} is not valid for ${command}.`);
}

export function assertNoPositionals(parsed: ParsedArgs, command: string): void {
  if (parsed.positionals.length > 0) throw new UsageError(`${command} does not accept positional arguments.`);
}

export function parseSourceRoot(rawValue: string, cwd: string): LiteSourceRoot {
  const equalsIndex = rawValue.indexOf("=");
  if (equalsIndex <= 0 || equalsIndex === rawValue.length - 1) {
    throw new UsageError(`--source-root must use <slot-or-id>=<path>; received ${JSON.stringify(rawValue)}.`);
  }
  return {
    sourceRef: rawValue.slice(0, equalsIndex),
    baseDir: path.resolve(cwd, rawValue.slice(equalsIndex + 1)),
  };
}

export function value(parsed: ParsedArgs, name: string): string | undefined {
  const entries = values(parsed, name);
  if (entries.length > 1 && name !== "source" && name !== "source-root") {
    throw new UsageError(`--${name} may only be specified once.`);
  }
  return entries.at(-1);
}

export function values(parsed: ParsedArgs, name: string): string[] {
  return parsed.values.get(name) ?? [];
}

export function getJsonOutputMode(parsed: ParsedArgs): JsonOutputMode {
  if (parsed.booleans.has("json-canonical")) return "canonical";
  if (parsed.booleans.has("json")) return "compact";
  return "none";
}

export function optionalInteger(parsed: ParsedArgs, name: string, minimum: number): number | undefined {
  const raw = value(parsed, name);
  if (raw === undefined) return undefined;
  const parsedValue = Number(raw);
  if (!Number.isSafeInteger(parsedValue) || parsedValue < minimum) {
    throw new UsageError(`--${name} must be an integer >= ${minimum}.`);
  }
  return parsedValue;
}

export function parseSampleLimit(positionals: string[]): number {
  if (positionals.length === 0) return 50;
  if (positionals.length > 1) throw new UsageError("sample accepts at most a count.");
  const raw = Number(positionals[0]);
  if (!Number.isInteger(raw) || raw < 1) {
    throw new UsageError("sample count must be an integer >= 1.");
  }
  return raw;
}

export function parseLatestPositionals(positionals: readonly string[]): { kind: "sessions" | "turns"; limit: number } {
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

export function resolveSearchContentMode(parsed: ParsedArgs): "conversation" | "prompts" {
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

export function resolveSearchGroupBy(parsed: ParsedArgs, contentMode: "conversation" | "prompts"): "session" | "message" {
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

export function commandAcceptsDirectoryScope(command: string): boolean {
  return command === "ls" || command === "latest" || command === "sample" || command === "tree" || command === "search"
    || command === "show" || command === "stats" || command === "report" || command === "inventory" || command === "query"
    || command === "shell" || command === "export" || command === "tui";
}

export function defaultsDirectoryScopeToCwd(parsed: ParsedArgs): boolean {
  if (!commandAcceptsDirectoryScope(parsed.command)) return false;
  if (parsed.command === "inventory") return parsed.values.has("agent");
  if (parsed.command === "show" || parsed.command === "stats" || parsed.command === "report" || parsed.command === "export" || parsed.command === "tui") return false;
  if (parsed.command === "ls" && (parsed.positionals[0] ?? "projects") === "sources") return false;
  if (parsed.command === "tree" && (parsed.positionals[0] ?? "projects") !== "projects") return false;
  return true;
}

export function emitDirectoryScopeNotice(
  parsed: ParsedArgs,
  io: LiteCliIo,
  directoryScope: string | undefined,
  json: boolean,
): void {
  if (json) return;
  if (!commandAcceptsDirectoryScope(parsed.command)) return;
  if (parsed.command === "show" || parsed.command === "export") return;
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

export function resolveDirectoryScope(parsed: ParsedArgs, io: LiteCliIo): string | undefined {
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

export function requestsStructuredOutput(parsed: ParsedArgs): boolean {
  return (
    parsed.command === "query" ||
    parsed.command === "agent" ||
    parsed.booleans.has("envelope") ||
    getJsonOutputMode(parsed) !== "none"
  );
}

export function requiresFullContextSnapshot(parsed: ParsedArgs): boolean {
  if (parsed.command === "export") {
    return (value(parsed, "format") ?? "jsonl") !== "markdown";
  }
  return false;
}

export function requiresConversationEvidence(parsed: ParsedArgs): boolean {
  if (parsed.command === "search") {
    return resolveSearchContentMode(parsed) === "conversation";
  }
  if (parsed.command === "export") {
    return (value(parsed, "format") ?? "jsonl") === "markdown";
  }
  return false;
}
