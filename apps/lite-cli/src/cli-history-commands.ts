/**
 * Role: Snapshot-backed history read command handlers (`ls`, `sample`, `latest`,
 * `tree`, `search`, and `show`).
 * Out of scope: Disk scanning orchestration, SQL queries, stats, trace, and export.
 */
import os from "node:os";
import type { ProjectWithGitMetadata } from "@cchistory/domain";
import {
  attachProjectGitMetadata,
  buildProjectsEnvelope,
  type LiveHistorySnapshot,
} from "@cchistory/live-runtime";
import { projectSummary, type JsonOutputMode } from "./json-v2.js";
import { resolveSourceFilterIds } from "./stats-command.js";
import { resolveListSinceBounds } from "./cli-scan-and-io-commands.js";
import {
  invalidDirectoryScopeFlag,
  optionalInteger,
  parseLatestPositionals,
  parseSampleLimit,
  resolveDirectoryScope,
  resolveSearchContentMode,
  resolveSearchGroupBy,
  value,
  values,
} from "./cli-args.js";
import {
  buildProjectNode,
  buildProjectsTree,
  buildSessionCollectionRows,
  buildSessionNode,
  collectionRenderOptions,
  renderFamilies,
  renderProjectTree,
  renderProjects,
  renderSearch,
  renderSessionTree,
  renderSessions,
  renderSources,
  renderTurns,
  type UnifiedSearchHit,
} from "./cli-render-collections.js";
import {
  renderProjectDetail,
  renderSessionDetail,
  renderSourceDetail,
  renderTurnDetail,
} from "./cli-render-details.js";
import {
  output,
  requireProject,
  requireSession,
  requireSource,
  requireTurn,
} from "./cli-terminal.js";
import { JSON_SCHEMA, UsageError, type LiteCliIo, type ParsedArgs } from "./cli-types.js";

function timestampMsMatchesSinceBounds(
  ms: number | undefined,
  bounds: { after_ts?: number; before_ts?: number } | undefined,
): boolean {
  if (!bounds || (bounds.after_ts === undefined && bounds.before_ts === undefined)) return true;
  if (ms === undefined || !Number.isFinite(ms)) return false;
  if (bounds.after_ts !== undefined && ms < bounds.after_ts) return false;
  if (bounds.before_ts !== undefined && ms > bounds.before_ts) return false;
  return true;
}

function timestampMatchesSinceBounds(
  iso: string | undefined,
  bounds: { after_ts?: number; before_ts?: number } | undefined,
): boolean {
  if (!bounds || (bounds.after_ts === undefined && bounds.before_ts === undefined)) return true;
  if (!iso) return false;
  return timestampMsMatchesSinceBounds(Date.parse(iso), bounds);
}

export async function runList(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): Promise<void> {
  const target = parsed.positionals[0] ?? "projects";
  const directoryScope = resolveDirectoryScope(parsed, io);
  const sinceBounds = resolveListSinceBounds(parsed, io);
  const hasSinceFilter = Boolean(sinceBounds && (sinceBounds.after_ts !== undefined || sinceBounds.before_ts !== undefined));
  if (parsed.booleans.has("all") && value(parsed, "limit") !== undefined) {
    throw new UsageError("--all and --limit cannot be used together.");
  }
  const useEnvelope = target === "projects" && parsed.booleans.has("envelope");
  const includeDiagnostics = parsed.booleans.has("diagnostics");
  const limit = parsed.booleans.has("all")
    ? Infinity
    : optionalInteger(parsed, "limit", 1) ?? (useEnvelope ? Infinity : 20);
  if (target === "projects") {
    const listedProjects = snapshot.listProjects({ directoryScope });
    const allProjects = hasSinceFilter
      ? listedProjects.filter((project) => timestampMatchesSinceBounds(project.project_last_activity_at, sinceBounds))
      : listedProjects;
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
      includeDiagnostics,
    );
    return;
  }
  if (target === "sessions") {
    let sessions;
    let total: number;
    if (hasSinceFilter) {
      const allIds = snapshot.selectCollectionTemplate("list-sessions", Number.MAX_SAFE_INTEGER, 0, { directoryScope }).ids;
      const filteredSessions = allIds
        .map((id) => snapshot.getSession(id)!)
        .filter((session) => timestampMatchesSinceBounds(snapshot.getSessionActivityAt(session.id) ?? session.updated_at, sinceBounds));
      total = filteredSessions.length;
      sessions = filteredSessions.slice(0, limit);
    } else {
      const selected = snapshot.selectCollectionTemplate("list-sessions", limit, 0, { directoryScope });
      sessions = selected.ids.map(id => snapshot.getSession(id)!);
      total = selected.total!;
    }
    output(
      io,
      jsonMode,
      {
        schema: JSON_SCHEMA,
        kind: "sessions",
        total,
        shown: sessions.length,
        sessions: buildSessionCollectionRows(snapshot, sessions),
      },
      renderSessions(snapshot, sessions, collectionRenderOptions(io, "Sessions", total, "use --limit <n> or --all", "session")),
      snapshot,
      resolveDirectoryScope(parsed, io),
      includeDiagnostics,
    );
    return;
  }
  if (target === "families") {
    const listedFamilies = snapshot.listSessionFamilies({ directoryScope });
    const allFamilies = hasSinceFilter
      ? listedFamilies.filter((family) => {
          let latestMs = Number.NEGATIVE_INFINITY;
          const parentIso = snapshot.getSessionActivityAt(family.parent_session_ref);
          if (parentIso) {
            const ms = Date.parse(parentIso);
            if (Number.isFinite(ms)) latestMs = ms;
          }
          for (const child of family.children) {
            const ms = Date.parse(child.updated_at);
            if (Number.isFinite(ms) && ms > latestMs) latestMs = ms;
          }
          return timestampMsMatchesSinceBounds(Number.isFinite(latestMs) ? latestMs : undefined, sinceBounds);
        })
      : listedFamilies;
    const families = allFamilies.slice(0, limit);
    output(
      io,
      jsonMode,
      { schema: JSON_SCHEMA, kind: "families", total: allFamilies.length, shown: families.length, families },
      renderFamilies(snapshot, families, collectionRenderOptions(io, "Families", allFamilies.length, "use --limit <n> or --all", "family")),
      snapshot,
      resolveDirectoryScope(parsed, io),
      includeDiagnostics,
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
      renderSources(sources, collectionRenderOptions(io, "Sources", allSources.length, "use --limit <n> or --all", "source"), snapshot.formatDriftWarnings),
      snapshot,
      resolveDirectoryScope(parsed, io),
      includeDiagnostics,
    );
    return;
  }
  throw new UsageError(`ls target must be projects, sessions, families, or sources; received ${JSON.stringify(target)}.`);
}

export function runSample(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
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
    snapshot,
    resolveDirectoryScope(parsed, io),
    parsed.booleans.has("diagnostics"),
  );
}

export function runLatest(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
  const { kind, limit } = parseLatestPositionals(parsed.positionals);
  const directoryScope = resolveDirectoryScope(parsed, io);
  const includeDiagnostics = parsed.booleans.has("diagnostics");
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
      snapshot,
      resolveDirectoryScope(parsed, io),
      includeDiagnostics,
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
    snapshot,
    resolveDirectoryScope(parsed, io),
    includeDiagnostics,
  );
}

export function runTree(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
  const target = parsed.positionals[0] ?? "projects";
  const directoryScope = resolveDirectoryScope(parsed, io);
  const includeDiagnostics = parsed.booleans.has("diagnostics");
  if (target === "projects") {
    const tree = buildProjectsTree(snapshot, directoryScope);
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "project_tree", ...tree }, renderProjectTree(tree), snapshot, undefined, includeDiagnostics);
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
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "project_tree", project: node }, renderProjectTree({ projects: [node], unlinked: [] }), snapshot, undefined, includeDiagnostics);
    return;
  }
  if (target === "session") {
    const session = requireSession(snapshot, ref);
    const node = buildSessionNode(snapshot, session);
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "session_tree", session: node }, renderSessionTree(node), snapshot, undefined, includeDiagnostics);
    return;
  }
  throw new UsageError(`tree target must be projects, project, or session; received ${JSON.stringify(target)}.`);
}

export function runSearch(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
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
  const includeDiagnostics = parsed.booleans.has("diagnostics");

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
            anchor: hit.anchor,
            last_anchor: hit.last_anchor,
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
        includeDiagnostics,
      );
      return;
    }

    const { results: page, total } = snapshot.searchConversationSessions({
      query, projectId, sourceIds: sourceIds.length > 0 ? sourceIds : undefined,
      directoryScope, offset, limit,
    });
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
      includeDiagnostics,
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
    includeDiagnostics,
  );
}

export function runShow(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
  const [kind, ref] = parsed.positionals;
  if (!kind || !ref) {
    throw new UsageError("show requires project|session|turn|source and a reference.");
  }
  const directoryScope = resolveDirectoryScope(parsed, io);
  const includeDiagnostics = parsed.booleans.has("diagnostics");
  if (kind === "project") {
    const project = requireProject(snapshot, ref);
    if (directoryScope && !snapshot.listProjects({ directoryScope }).some((entry) => entry.project_id === project.project_id)) {
      throw new UsageError(`Project not found in directory scope: ${ref}.`, "reference_not_found");
    }
    const detail = buildProjectNode(snapshot, project);
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "project_detail", ...detail }, renderProjectDetail(snapshot, detail, io), snapshot, directoryScope, includeDiagnostics);
    return;
  }
  if (kind === "session") {
    const session = requireSession(snapshot, ref);
    if (directoryScope && !snapshot.listResolvedSessions({ directoryScope }).some((entry) => entry.id === session.id)) {
      throw new UsageError(`Session not found in directory scope: ${ref}.`, "reference_not_found");
    }
    const turns = snapshot.listSessionTurns(session.id);
    const full = parsed.booleans.has("full");
    const messages = snapshot.listSessionUnboundMessages(session.id);
    const toolCalls = snapshot.listSessionUnboundToolCalls(session.id);
    const detail = {
      session,
      family: snapshot.getSessionFamily(session.id),
      related_work: snapshot.listSessionRelatedWork(session.id),
      turns: turns.map((turn) => ({ turn, context: snapshot.getTurnContext(turn.id) })),
      ...(messages.length > 0 ? { messages } : {}),
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };
    output(
      io,
      jsonMode,
      { schema: JSON_SCHEMA, kind: "session_detail", full, ...detail },
      renderSessionDetail(snapshot, detail, io, full),
      snapshot,
      directoryScope,
      includeDiagnostics,
    );
    return;
  }
  if (kind === "turn") {
    const turn = requireTurn(snapshot, ref);
    if (directoryScope && !snapshot.listResolvedTurns({ directoryScope }).some((entry) => entry.id === turn.id)) {
      throw new UsageError(`UserTurn not found in directory scope: ${ref}.`, "reference_not_found");
    }
    const detail = {
      turn,
      session: snapshot.getSession(turn.session_id),
      project: turn.project_id ? snapshot.getProject(turn.project_id) : undefined,
      context: snapshot.getTurnContext(turn.id),
    };
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "turn_detail", ...detail },
      renderTurnDetail(snapshot, detail, io, parsed.booleans.has("compact")), snapshot, directoryScope, includeDiagnostics);
    return;
  }
  if (kind === "source") {
    if (directoryScope) throw new UsageError("--dir is not valid for show source.");
    const source = requireSource(snapshot, ref);
    const formatDrift = snapshot.formatDriftWarnings.filter((warning) => warning.source_id === source.id);
    const detail = {
      source,
      sessions: snapshot.listResolvedSessions().filter((session) => session.source_id === source.id),
      loss_audits: snapshot.listLossAudits().filter((audit) => audit.source_id === source.id),
      ...(formatDrift.length > 0 ? { format_drift: formatDrift } : {}),
    };
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "source_detail", ...detail }, renderSourceDetail(snapshot, detail, io), snapshot, undefined, includeDiagnostics);
    return;
  }
  throw new UsageError(`show target must be project, session, turn, or source; received ${JSON.stringify(kind)}.`);
}
