/**
 * Role: One-way CLI export (`jsonl`, `json`, `markdown`) and export
 * destination containment checks (rejecting symlinks, Full store paths,
 * and native source roots).
 * Out of scope: Terminal entity detail rendering and live history scanning.
 */
import { lstat, open, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LiveHistorySnapshot, resolveLiteSources } from "@cchistory/live-runtime";
import { resolveDirectoryScope, value, values } from "./cli-args.js";
import { reportProjectionIssues, requireSession } from "./cli-terminal.js";
import {
  EXPORT_SCHEMA,
  UsageError,
  isMissingPathError,
  type LiteCliIo,
  type ParsedArgs,
} from "./cli-types.js";

export async function runExport(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo): Promise<void> {
  const format = value(parsed, "format") ?? "jsonl";
  if (format !== "jsonl" && format !== "json" && format !== "markdown") {
    throw new UsageError(`export format must be jsonl, json, or markdown; received ${JSON.stringify(format)}.`);
  }
  const directoryScope = resolveDirectoryScope(parsed, io);
  const sessionRefs = values(parsed, "session");
  const exportSnapshot =
    sessionRefs.length > 0 || directoryScope
      ? filterExportSnapshot(snapshot, { sessionRefs, directoryScope })
      : snapshot;
  reportProjectionIssues(exportSnapshot, io);
  const destination = value(parsed, "out") ?? "-";
  if (destination === "-") {
    if (format === "jsonl") {
      for (const row of iterateJsonlRows(exportSnapshot)) io.stdout(`${JSON.stringify(row)}\n`);
    } else {
      io.stdout(formatExport(exportSnapshot, format));
    }
    return;
  }
  const outputPath = path.resolve(io.cwd, destination);
  await assertSafeExportDestination(outputPath, snapshot, io.homeDir);
  if (format === "jsonl") {
    const handle = await open(outputPath, "w");
    try {
      for (const row of iterateJsonlRows(exportSnapshot)) {
        await handle.write(`${JSON.stringify(row)}\n`);
      }
    } finally {
      await handle.close();
    }
  } else {
    await writeFile(outputPath, formatExport(exportSnapshot, format), "utf8");
  }
  io.stdout(`Wrote one-way ${format} export to ${outputPath}\n`);
}

function filterExportSnapshot(
  snapshot: LiveHistorySnapshot,
  filters: { sessionRefs: readonly string[]; directoryScope?: string },
): LiveHistorySnapshot {
  const scopedSessionIds = filters.directoryScope
    ? new Set(snapshot.listResolvedSessions({ directoryScope: filters.directoryScope }).map((session) => session.id))
    : undefined;
  const selectedSessionIds = new Set<string>();
  if (filters.sessionRefs.length > 0) {
    for (const ref of filters.sessionRefs) {
      const session = requireSession(snapshot, ref);
      if (scopedSessionIds && !scopedSessionIds.has(session.id)) {
        throw new UsageError(`Session not found in directory scope: ${ref}.`, "reference_not_found");
      }
      selectedSessionIds.add(session.id);
    }
  } else if (scopedSessionIds) {
    for (const id of scopedSessionIds) selectedSessionIds.add(id);
  }
  return snapshot.subsetBySessions(selectedSessionIds, {
    includeDelegatedChildren: filters.sessionRefs.length === 0 && Boolean(filters.directoryScope),
  });
}

export async function assertSafeExportDestination(
  outputPath: string,
  snapshot: LiveHistorySnapshot | undefined,
  homeDir: string | undefined,
  extraSourceRoots: readonly string[] = [],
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

  const candidateSourceDirs = new Set<string>();
  const resolvedSources = snapshot ? snapshot.listSources() : await resolveLiteSources({ homeDir });
  for (const source of resolvedSources) {
    candidateSourceDirs.add(path.resolve(source.base_dir));
  }
  for (const rootDir of extraSourceRoots) {
    candidateSourceDirs.add(path.resolve(rootDir));
  }
  for (const dir of candidateSourceDirs) {
    const sourceRoot = await resolvePathForContainment(dir);
    if (isPathWithin(sourceRoot, resolvedOutputPath)) {
      throw new UsageError("Lite export must be written outside native source roots.");
    }
  }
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
          const roleLabel =
            msg.role === "delegated_instruction"
              ? "Delegated instruction"
              : msg.role === "user"
                ? "User"
                : "Assistant";
          lines.push(`#### ${msg.created_at} · ${roleLabel}`, "", msg.text, "");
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

function isPathWithin(parentPath: string, childPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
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
