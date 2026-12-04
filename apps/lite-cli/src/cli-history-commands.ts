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

export async function runList(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): Promise<void> {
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
      renderSources(sources, collectionRenderOptions(io, "Sources", allSources.length, "use --limit <n> or --all", "source"), snapshot.formatDriftWarnings),
      snapshot, resolveDirectoryScope(parsed, io),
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
    snapshot, resolveDirectoryScope(parsed, io),
  );
}

export function runLatest(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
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

export function runTree(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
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

export function runShow(parsed: ParsedArgs, snapshot: LiveHistorySnapshot, io: LiteCliIo, jsonMode: JsonOutputMode): void {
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
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "session_detail", ...detail },
      renderSessionDetail(snapshot, detail, io, parsed.booleans.has("full")), snapshot);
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
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "turn_detail", ...detail },
      renderTurnDetail(snapshot, detail, io, parsed.booleans.has("compact")), snapshot);
    return;
  }
  if (kind === "source") {
    const source = requireSource(snapshot, ref);
    const formatDrift = snapshot.formatDriftWarnings.filter((warning) => warning.source_id === source.id);
    const detail = {
      source,
      sessions: snapshot.listResolvedSessions().filter((session) => session.source_id === source.id),
      loss_audits: snapshot.listLossAudits().filter((audit) => audit.source_id === source.id),
      ...(formatDrift.length > 0 ? { format_drift: formatDrift } : {}),
    };
    output(io, jsonMode, { schema: JSON_SCHEMA, kind: "source_detail", ...detail }, renderSourceDetail(snapshot, detail, io), snapshot);
    return;
  }
  throw new UsageError(`show target must be project, session, turn, or source; received ${JSON.stringify(kind)}.`);
}
