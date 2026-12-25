/**
 * Role: Human-readable entity detail renderers (`project`, `session`, `turn`,
 * and `source`) including subagent family metadata and loss audits.
 * Out of scope: Collection listings, one-way export, and live scanning.
 */
import os from "node:os";
import { formatRelativeTime } from "@cchistory/domain";
import type {
  ConversationEvidence,
  LossAuditRecord,
  ProjectIdentity,
  SessionFamilyProjection,
  SessionProjection,
  SessionRelatedWorkProjection,
  SessionToolCallSummary,
  SourceFormatDriftWarning,
  SourceStatus,
  TurnContextProjection,
  UserTurnProjection,
} from "@cchistory/domain";
import { maskCompactPreview, type LiveHistorySnapshot } from "@cchistory/live-runtime";
import { appendRelatedWork, type buildProjectNode } from "./cli-render-collections.js";
import {
  ANSI,
  foldHome,
  formatByteSize,
  formatDateTime,
  formatNumber,
  formatTokenSummary,
  formatToolStats,
  paint,
  renderMeta,
  singleLine,
  styleDashRow,
  styleMeta,
  wrapHumanText,
} from "./cli-terminal.js";
import type { LiteCliIo } from "./cli-types.js";

export function renderProjectDetail(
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

export function renderSessionDetail(
  snapshot: LiveHistorySnapshot,
  detail: {
    session: SessionProjection;
    family?: SessionFamilyProjection;
    related_work: SessionRelatedWorkProjection[];
    turns: Array<{ turn: UserTurnProjection; context: TurnContextProjection | undefined }>;
    messages?: readonly ConversationEvidence[];
    tool_calls?: readonly SessionToolCallSummary[];
  },
  io: LiteCliIo,
  full = false,
): string {
  const { session, turns } = detail;
  const unanchoredMessages = detail.messages ?? [];
  const unanchoredTools = detail.tool_calls ?? [];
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
            const err = tool.error_message ? ` (${singleLine(tool.error_message, 60)})` : "";
            lines.push(styleDashRow(`    - ${tool.tool_name} [${tool.status}]${dur}  ${singleLine(tool.input_summary, Math.max(24, columns - 28))}${err}`));
          }
        }
      } else {
        lines.push(paint(ANSI.bold, `  ${singleLine(turn.canonical_text, Math.max(30, columns - 2))}`));
      }
    }
  }
  if (unanchoredMessages.length > 0 || unanchoredTools.length > 0) {
    const sectionTitle =
      turns.length === 0
        ? `Session evidence (${unanchoredMessages.length} messages, ${unanchoredTools.length} tools · no canonical UserTurns${full ? " · full conversation" : " · pass --full for full text and tools"})`
        : `Session-level evidence (${unanchoredMessages.length} messages, ${unanchoredTools.length} tools · outside canonical turns)`;
    lines.push("", sectionTitle);
    for (const msg of unanchoredMessages) {
      const roleLabel = msg.role === "delegated_instruction" ? "Delegated instruction" : "Assistant";
      lines.push(styleDashRow(`- ${msg.created_at}  ${roleLabel}`));
      if (full) {
        for (const paragraph of (msg.text || "(empty)").split(/\r?\n/u)) {
          if (!paragraph.trim()) {
            lines.push("");
            continue;
          }
          lines.push(...wrapHumanText(paragraph, columns, "    ", "    "));
        }
      } else {
        lines.push(paint(ANSI.bold, `  ${singleLine(msg.text || "(empty)", Math.max(30, columns - 2))}`));
      }
    }
    if (full && unanchoredTools.length > 0) {
      lines.push(styleMeta(`  Tools (${unanchoredTools.length}):`));
      for (const tool of unanchoredTools) {
        const dur = tool.duration_ms ? ` ${tool.duration_ms}ms` : "";
        const err = tool.error_message ? ` (${singleLine(tool.error_message, 60)})` : "";
        lines.push(styleDashRow(`    - ${tool.tool_name} [${tool.status}]${dur}  ${singleLine(tool.input_summary, Math.max(24, columns - 28))}${err}`));
      }
    }
  }
  appendRelatedWork(lines, detail.related_work);
  return `${lines.join("\n")}\n`;
}

export function renderTurnDetail(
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

export function renderSourceDetail(
  snapshot: LiveHistorySnapshot,
  detail: {
    source: SourceStatus;
    sessions: SessionProjection[];
    loss_audits: LossAuditRecord[];
    format_drift?: readonly SourceFormatDriftWarning[];
  },
  io: LiteCliIo,
): string {
  const { source, sessions, loss_audits: audits } = detail;
  const formatDrift = detail.format_drift ?? [];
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
  if (formatDrift.length > 0) {
    lines.push("", `Format drift warnings (${formatDrift.length})`);
    for (const warning of formatDrift) {
      lines.push(styleDashRow(`- ${warning.severity}  ${warning.code}  ${singleLine(warning.detail, Math.max(30, (io.columns ?? 100) - 8))}`));
    }
  }
  return `${lines.join("\n")}\n`;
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
