/**
 * Role: Human-readable collection, family, search, and project/session tree
 * payload builders and terminal renderers.
 * Out of scope: Single-entity detail screens, one-way export, and CLI scanning.
 */
import os from "node:os";
import { formatRelativeTime } from "@cchistory/domain";
import type {
  ProjectIdentity,
  ProjectWithGitMetadata,
  SessionFamilyProjection,
  SessionProjection,
  SessionRelatedWorkProjection,
  SourceFormatDriftWarning,
  SourceStatus,
  UserTurnProjection,
} from "@cchistory/domain";
import type { LiveHistorySnapshot } from "@cchistory/live-runtime";
import { formatProjectGitLine } from "./project-git-command.js";
import {
  ANSI,
  cardHeaderLine,
  cardIdentityWithTitle,
  foldHome,
  formatByteSize,
  formatNumber,
  formatSessionModel,
  formatTokenTotal,
  formatToolStats,
  formatTurnModel,
  paint,
  renderResumeCommandLines,
  singleLine,
  styleCardTitle,
  styleDashRow,
  styleDirectory,
  styleMeta,
  styleSource,
  wrapHumanText,
} from "./cli-terminal.js";
import { JSON_SCHEMA, type LiteCliIo } from "./cli-types.js";

export interface UnifiedSearchHit {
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

export interface CollectionRenderOptions {
  heading: string;
  total: number;
  now: number;
  homeDir: string;
  columns: number;
  footerHint?: string;
  rowLabel?: string;
}

export interface SessionCollectionRow extends SessionProjection {
  model_summary: string;
  total_tokens: number | null;
}

export function collectionRenderOptions(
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

export function buildSourcesPayload(snapshot: LiveHistorySnapshot): Record<string, unknown> {
  const sources = snapshot.listSources();
  return { schema: JSON_SCHEMA, kind: "sources", total: sources.length, sources };
}

export function buildProjectsTree(snapshot: LiveHistorySnapshot, directoryScope?: string): {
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

export function buildProjectNode(snapshot: LiveHistorySnapshot, project: ProjectIdentity, directoryScope?: string): {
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

export function buildSessionNode(snapshot: LiveHistorySnapshot, session: SessionProjection, projectId?: string): {
  session: SessionProjection;
  turns: UserTurnProjection[];
  related_work: ReturnType<LiveHistorySnapshot["listSessionRelatedWork"]>;
} {
  const turns = snapshot.listSessionTurns(session.id).filter((turn) => projectId ? turn.project_id === projectId : true);
  return { session, turns, related_work: snapshot.listSessionRelatedWork(session.id) };
}

export function buildSessionCollectionRows(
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

export function renderSources(
  sources: SourceStatus[],
  options?: CollectionRenderOptions,
  formatDriftWarnings: readonly SourceFormatDriftWarning[] = [],
): string {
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
    for (const warning of formatDriftWarnings) {
      if (warning.source_id === source.id) {
        lines.push(paint(ANSI.bold, `  warning [${warning.code}]: ${warning.detail}`));
      }
    }
  }
  appendCollectionFooter(lines, renderOptions, sources.length);
  return `${lines.join("\n")}\n`;
}

export function renderProjects(projects: ProjectWithGitMetadata[], options: CollectionRenderOptions): string {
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

export function renderSessions(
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

export function renderTurns(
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

export function renderFamilies(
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

export function renderSearch(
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

export function renderProjectTree(tree: ReturnType<typeof buildProjectsTree>): string {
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

export function renderSessionTree(node: ReturnType<typeof buildSessionNode>): string {
  return `${[styleMeta("Session tree"), ...renderSessionTreeLines(node, "")].join("\n")}\n`;
}

export function appendRelatedWork(lines: string[], relatedWork: readonly SessionRelatedWorkProjection[]): void {
  if (relatedWork.length === 0) return;
  lines.push("", `Related work (${relatedWork.length})`);
  for (const related of relatedWork) {
    lines.push(styleDashRow(`- ${formatRelatedWorkLabel(related)}  ${related.direction ?? "unknown"}${related.status ? `  ${related.status}` : ""}`));
  }
}

export function formatRelatedWorkLabel(
  related: ReturnType<LiveHistorySnapshot["listSessionRelatedWork"]>[number],
): string {
  const kind = related.relation_kind === "automation_run" ? "automation run" : "delegated session";
  const target = related.title ?? related.target_session_ref ?? related.target_run_ref ?? related.id;
  return `${kind}: ${target}`;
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
