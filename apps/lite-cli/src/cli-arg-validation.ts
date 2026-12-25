/**
 * Role: Per-command positional-argument and flag compatibility validation.
 * Out of scope: Flag lexing, command dispatch, and scan execution.
 */
import {
  assertNoPositionals,
  commandAcceptsDirectoryScope,
  invalidDirectoryScopeFlag,
  parseLatestPositionals,
  parseSampleLimit,
  resolveSearchContentMode,
  resolveSearchGroupBy,
} from "./cli-args.js";
import { UsageError, type ParsedArgs } from "./cli-types.js";

export function validateCommandShape(parsed: ParsedArgs): void {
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
    case "report":
      if (parsed.positionals.length > 1) {
        throw new UsageError("report accepts at most one output file path.");
      }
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

export function validateCommandOptions(parsed: ParsedArgs): void {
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
    for (const name of ["limit", "dir", "host-id", "since"]) allowedValues.add(name);
  } else if (parsed.command === "latest") {
    allowedValues.add("dir");
  } else if (parsed.command === "sample") {
    allowedValues.add("dir");
  } else if (parsed.command === "tree") {
    allowedValues.add("dir");
  } else if (parsed.command === "search") {
    for (const name of ["limit", "offset", "project", "dir", "content", "group-by"]) allowedValues.add(name);
  } else if (parsed.command === "show") {
    allowedValues.add("dir");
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
  } else if (parsed.command === "report") {
    for (const name of [
      "out",
      "lang",
      "project",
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
      "pricing",
      "alias",
      "multiplier",
      "cache-read-multiplier",
      "cache-write-multiplier",
      "quota",
      "digest",
      "home",
      "host-id",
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
    for (const name of ["format", "out", "dir", "session"]) allowedValues.add(name);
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
    parsed.command !== "report" &&
    parsed.command !== "trace" &&
    parsed.command !== "tui"
  ) {
    throw new UsageError(`--no-builtin-rules is only valid for stats, report, trace, and tui.`);
  }
  if (parsed.booleans.has("anomalies") && parsed.command !== "stats") {
    throw new UsageError(`--anomalies is only valid for stats.`);
  }
  if (parsed.booleans.has("no-turns") && parsed.command !== "trace") {
    throw new UsageError("--no-turns is only valid for trace.");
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
  if (parsed.booleans.has("no-local") && parsed.command !== "stats" && parsed.command !== "report" && parsed.command !== "tui") {
    throw new UsageError(`--no-local is only valid for stats, report, and tui.`);
  }
  if (parsed.booleans.has("with-inventory") && parsed.command !== "report") {
    throw new UsageError(`--with-inventory is only valid for report.`);
  }
  if (parsed.booleans.has("anonymize") && parsed.command !== "report") {
    throw new UsageError(`--anonymize is only valid for report.`);
  }
  if (parsed.booleans.has("all-time") && parsed.command !== "report") {
    throw new UsageError(`--all-time is only valid for report.`);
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
    parsed.command !== "report" &&
    parsed.command !== "tui"
  ) {
    throw new UsageError(`--with-git is only valid for ls projects, stats, report, and tui.`);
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
  if (parsed.values.has("since") && parsed.command === "ls" && lsTarget === "sources") {
    throw new UsageError("--since is not valid for ls sources.");
  }
  if (parsed.values.has("dir") && parsed.command === "tree" && (parsed.positionals[0] ?? "projects") !== "projects") {
    throw new UsageError("--dir is only valid for tree projects.");
  }
  if (
    (parsed.command === "export" ||
      parsed.command === "report" ||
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
