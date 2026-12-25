import type {
  AssistantReplyProjection,
  ConversationEvidence,
  LossAuditRecord,
  ProjectIdentity,
  ProjectWithGitMetadata,
  SessionProjection,
  SessionRelatedWorkProjection,
  SessionFamilyProjection,
  SessionToolCallSummary,
  DelegatedChildProjection,
  SessionContributionStats,
  SourceStatus,
  TurnContextProjection,
  UserTurnProjection,
} from "@cchistory/domain";
import { maskCompactPreview, type LiveHistorySnapshot } from "@cchistory/live-runtime";

export const COMPACT_JSON_SCHEMA = "cchistory-lite/v2";
export const CANONICAL_JSON_SCHEMA = "cchistory-lite-canonical/v1";
export const ERROR_JSON_SCHEMA = "cchistory-lite-error/v1";
export const CONTENT_TRUST = "untrusted_history";

export type JsonOutputMode = "none" | "compact" | "canonical";

export function compactPayload(
  payload: Record<string, unknown>,
  snapshot: LiveHistorySnapshot,
): Record<string, unknown> {
  const kind = String(payload.kind ?? "unknown");
  const base = {
    schema: COMPACT_JSON_SCHEMA,
    kind,
    content_trust: CONTENT_TRUST,
  };

  switch (kind) {
    case "sources":
      return { ...base, ...counts(payload), sources: records(payload.sources).map(sourceSummary) };
    case "projects":
      return {
        ...base,
        ...(payload.host_id !== undefined ? { host_id: payload.host_id } : {}),
        ...counts(payload),
        projects: records(payload.projects).map(projectSummary),
      };
    case "sessions":
      return {
        ...base,
        ...counts(payload),
        sessions: records(payload.sessions).map((value) => sessionSummary(value as unknown as SessionProjection, snapshot)),
      };
    case "families":
      return {
        ...base,
        ...counts(payload),
        families: records(payload.families).map((value) => familySummary(value as unknown as SessionFamilyProjection, snapshot)),
      };
    case "turns":
      return {
        ...base,
        ...counts(payload),
        turns: records(payload.turns).map((value) => turnSummary(value as unknown as UserTurnProjection, snapshot)),
      };
    case "search":
      return {
        ...base,
        query: payload.query,
        unit: payload.unit ?? "session",
        ...(payload.content !== undefined ? { content: payload.content } : {}),
        ...(payload.searched_roles !== undefined ? { searched_roles: payload.searched_roles } : {}),
        ...(payload.group_by !== undefined ? { group_by: payload.group_by } : {}),
        total: payload.total,
        shown: payload.shown ?? records(payload.results).length,
        offset: payload.offset ?? 0,
        limit: payload.limit ?? null,
        results: records(payload.results).map((result) => searchResultSummary(result, snapshot)),
      };
    case "project_tree":
      return compactProjectTree(base, payload, snapshot);
    case "session_tree":
      return { ...base, session: sessionNodeSummary(record(payload.session), snapshot) };
    case "project_detail":
      return {
        ...base,
        project: projectSummary(record(payload.project) as unknown as ProjectIdentity),
        sessions: records(payload.sessions).map((node) => sessionNodeSummary(node, snapshot)),
        turns: records(payload.turns).map((turn) => turnSummary(turn as unknown as UserTurnProjection, snapshot)),
      };
    case "session_detail": {
      const includeFull = payload.full === true;
      const unanchoredMessages = Array.isArray(payload.messages)
        ? (payload.messages as ConversationEvidence[])
        : [];
      const unanchoredTools = Array.isArray(payload.tool_calls)
        ? (payload.tool_calls as SessionToolCallSummary[])
        : [];
      return {
        ...base,
        session: sessionSummary(record(payload.session) as unknown as SessionProjection, snapshot),
        family: payload.family ? familySummary(payload.family as SessionFamilyProjection, snapshot) : null,
        related_work: records(payload.related_work).map(relatedWorkSummary),
        turns: records(payload.turns).map((entry) => {
          const turn = record(entry.turn) as unknown as UserTurnProjection;
          return {
            ...turnSummary(turn, snapshot),
            context: contextSummary(entry.context as TurnContextProjection | undefined, includeFull),
          };
        }),
        ...(unanchoredMessages.length > 0
          ? {
              messages: unanchoredMessages.map((msg) => ({
                message_id: msg.message_id,
                turn_id: msg.turn_id,
                role: msg.role,
                created_at: msg.created_at,
                ...(includeFull
                  ? { text: msg.text }
                  : {
                      text_preview: truncatePreview(msg.text, 240),
                      total_chars: msg.text.length,
                      ...(msg.text.length > 240 ? { text_truncated: true } : {}),
                    }),
              })),
            }
          : {}),
        ...(unanchoredTools.length > 0
          ? {
              unbound_tool_call_count: unanchoredTools.length,
              ...(includeFull
                ? {
                    tool_summaries: unanchoredTools.map((tool) => ({
                      id: tool.id,
                      tool_name: tool.tool_name,
                      status: tool.status,
                      duration_ms: tool.duration_ms ?? null,
                      input_summary: tool.input_summary,
                      output_bytes: tool.output_bytes ?? null,
                      error_message: tool.error_message ?? null,
                      created_at: tool.created_at,
                    })),
                  }
                : {}),
            }
          : {}),
      };
    }
    case "turn_detail": {
      const turn = record(payload.turn) as unknown as UserTurnProjection;
      const session = optionalRecord(payload.session) as unknown as SessionProjection | undefined;
      const project = optionalRecord(payload.project) as unknown as ProjectIdentity | undefined;
      return {
        ...base,
        turn: turnSummary(turn, snapshot),
        session: session ? sessionSummary(session, snapshot) : null,
        project: project ? projectSummary(project) : null,
        context: contextSummary(payload.context as TurnContextProjection | undefined, true),
      };
    }
    case "source_detail":
      return {
        ...base,
        source: sourceSummary(record(payload.source) as unknown as SourceStatus),
        sessions: records(payload.sessions).map((session) => sessionSummary(session as unknown as SessionProjection, snapshot)),
        loss_audits: records(payload.loss_audits).map(lossAuditSummary),
      };
    case "stats":
      return {
        ...base,
        overview: payload.overview,
        rollup: payload.rollup ?? null,
        ...(payload.calendar !== undefined ? { calendar: payload.calendar } : {}),
        ...(payload.digest_merge !== undefined ? { digest_merge: payload.digest_merge } : {}),
        ...(payload.efficiency !== undefined ? { efficiency: payload.efficiency } : {}),
        ...(payload.quota_pace !== undefined ? { quota_pace: payload.quota_pace } : {}),
        ...(payload.usage_diagnostics !== undefined ? { usage_diagnostics: payload.usage_diagnostics } : {}),
        ...(payload.families !== undefined ? { families: payload.families } : {}),
        ...(payload.tool_patterns !== undefined ? { tool_patterns: payload.tool_patterns } : {}),
        ...(payload.loops !== undefined ? { loops: payload.loops } : {}),
        ...(payload.turns !== undefined ? { turns: payload.turns } : {}),
        ...(payload.anomalies !== undefined ? { anomalies: payload.anomalies } : {}),
        ...(payload.matrix !== undefined ? { matrix: payload.matrix } : {}),
        ...(payload.breakdown !== undefined ? { breakdown: payload.breakdown } : {}),
        ...(payload.model_resolutions !== undefined ? { model_resolutions: payload.model_resolutions } : {}),
        ...(payload.applied_rules !== undefined ? { applied_rules: payload.applied_rules } : {}),
        ...(payload.builtin_rules_enabled !== undefined ? { builtin_rules_enabled: payload.builtin_rules_enabled } : {}),
      };
    case "trace":
      return {
        ...base,
        trace: payload.trace,
      };
    default:
      return { ...base };
  }
}

export function sourceSummary(source: SourceStatus | Record<string, unknown>): Record<string, unknown> {
  const value = source as SourceStatus;
  return {
    id: value.id,
    slot_id: value.slot_id,
    platform: value.platform,
    display_name: value.display_name,
    base_dir: value.base_dir,
    sync_status: value.sync_status,
    error_message: value.error_message ?? null,
    last_sync: value.last_sync,
    total_sessions: value.total_sessions,
    total_turns: value.total_turns,
  };
}

export function projectSummary(project: ProjectWithGitMetadata | ProjectIdentity | Record<string, unknown>): Record<string, unknown> {
  const value = project as ProjectWithGitMetadata;
  return {
    project_id: value.project_id,
    display_name: value.display_name,
    slug: value.slug,
    linkage_state: value.linkage_state,
    confidence: value.confidence,
    link_reason: value.link_reason,
    primary_workspace_path: value.primary_workspace_path ?? null,
    repo_root: value.repo_root ?? value.git?.repo_root ?? null,
    repo_remote: value.repo_remote ?? value.git?.repo_remote ?? null,
    source_platforms: value.source_platforms ?? [],
    session_count: value.session_count,
    turn_count: value.committed_turn_count + value.candidate_turn_count,
    last_activity_at: value.project_last_activity_at ?? null,
    ...(value.git !== undefined ? { git: value.git } : {}),
  };
}

export function sessionSummary(session: SessionProjection, snapshot: LiveHistorySnapshot): Record<string, unknown> {
  const turns = snapshot.listSessionTurns(session.id);
  const models = new Set<string>();
  if (session.model?.trim()) models.add(session.model.trim());
  for (const turn of turns) {
    const model = turn.context_summary.primary_model?.trim();
    if (model) models.add(model);
  }
  const usage = snapshot.getSessionUsage(session.id);
  const contribution = snapshot.getSessionContribution(session.id);
  const family = snapshot.getSessionFamily(session.id);
  const familyForSession = family?.parent_session_ref === session.id ? family : undefined;
  return {
    id: session.id,
    source_id: session.source_id,
    source_platform: session.source_platform,
    title: session.canonical_title ?? null,
    created_at: session.created_at,
    updated_at: session.updated_at,
    activity_at: snapshot.getSessionActivityAt(session.id) ?? session.updated_at,
    turn_count: session.turn_count,
    model_summary: models.size > 0 ? [...models].join(", ") : null,
    total_tokens: usage?.total_tokens ?? null,
    storage_bytes: contribution?.stats.storage_bytes ?? 0,
    delegated_child_count: familyForSession?.child_count ?? 0,
    family_storage_bytes: familyForSession?.combined.storage_bytes ?? contribution?.stats.storage_bytes ?? 0,
    family_total_tokens: familyForSession?.combined.total_tokens ?? usage?.total_tokens ?? null,
    working_directory: session.working_directory ?? null,
    source_session_id: session.source_session_id ?? null,
    resume_command: session.resume_command ?? null,
    primary_project_id: session.primary_project_id ?? null,
  };
}

export function familySummary(family: SessionFamilyProjection, snapshot: LiveHistorySnapshot): Record<string, unknown> {
  const parent = snapshot.getSession(family.parent_session_ref);
  return {
    parent_session_ref: family.parent_session_ref,
    parent_source_session_id: parent?.source_session_id ?? null,
    parent_title: parent?.canonical_title ?? null,
    source_platform: family.source_platform,
    child_count: family.child_count,
    parent: contributionStatsSummary(family.parent),
    combined: contributionStatsSummary(family.combined),
    children: family.children.map((child) => delegatedChildSummary(child, snapshot)),
  };
}

function delegatedChildSummary(child: DelegatedChildProjection, snapshot: LiveHistorySnapshot): Record<string, unknown> {
  const childSession = child.child_session_ref ? snapshot.getSession(child.child_session_ref) : undefined;
  return {
    id: child.id,
    identity_kind: child.identity_kind,
    child_session_ref: child.child_session_ref ?? null,
    agent_key: child.agent_key ?? null,
    title: childSession?.canonical_title ?? maskCompactPreview(child.title, "user_message") ?? null,
    status: child.status ?? null,
    created_at: child.created_at,
    updated_at: child.updated_at,
    input_preview: maskCompactPreview(child.input_preview, "tool_input") ?? null,
    output_preview: maskCompactPreview(child.output_preview, "tool_output") ?? null,
    parent_tool_ref: child.parent_tool_ref ?? null,
    origin_paths: child.origin_paths,
    stats: contributionStatsSummary(child.stats),
  };
}

function contributionStatsSummary(stats: SessionContributionStats): Record<string, unknown> {
  return {
    storage_bytes: stats.storage_bytes,
    blob_count: stats.blob_count,
    turn_count: stats.turn_count,
    assistant_reply_count: stats.assistant_reply_count,
    tool_call_count: stats.tool_call_count,
    tool_success_count: stats.tool_success_count,
    tool_error_count: stats.tool_error_count,
    tool_pending_count: stats.tool_pending_count,
    input_tokens: stats.input_tokens ?? null,
    output_tokens: stats.output_tokens ?? null,
    cached_input_tokens: stats.cached_input_tokens ?? null,
    reasoning_output_tokens: stats.reasoning_output_tokens ?? null,
    total_tokens: stats.total_tokens ?? null,
  };
}

export function turnSummary(turn: UserTurnProjection, snapshot: LiveHistorySnapshot): Record<string, unknown> {
  const session = snapshot.getSession(turn.session_id);
  const usage = snapshot.getTurnUsage(turn.id);
  return {
    id: turn.id,
    session_id: turn.session_id,
    source_id: turn.source_id,
    source_platform: session?.source_platform ?? null,
    project_id: turn.project_id ?? null,
    submission_started_at: turn.submission_started_at,
    last_context_activity_at: turn.last_context_activity_at,
    authored_text: turn.canonical_text,
    link_state: turn.link_state,
    model: turn.context_summary.primary_model ?? session?.model ?? null,
    total_tokens: usage?.total_tokens ?? null,
    assistant_reply_count: turn.context_summary.assistant_reply_count,
    tool_call_count: turn.context_summary.tool_call_count,
  };
}

export function assistantReplySummary(reply: AssistantReplyProjection): Record<string, unknown> {
  return {
    id: reply.id,
    created_at: reply.created_at,
    model: reply.model,
    stop_reason: reply.stop_reason ?? null,
    canonical_text: reply.canonical_text,
    token_usage: reply.token_usage ?? null,
  };
}

function compactProjectTree(
  base: Record<string, unknown>,
  payload: Record<string, unknown>,
  snapshot: LiveHistorySnapshot,
): Record<string, unknown> {
  if (payload.project) return { ...base, project: projectNodeSummary(record(payload.project), snapshot) };
  return {
    ...base,
    projects: records(payload.projects).map((node) => projectNodeSummary(node, snapshot)),
    unlinked: records(payload.unlinked).map((node) => sessionNodeSummary(node, snapshot)),
  };
}

function projectNodeSummary(node: Record<string, unknown>, snapshot: LiveHistorySnapshot): Record<string, unknown> {
  return {
    project: projectSummary(record(node.project) as unknown as ProjectIdentity),
    sessions: records(node.sessions).map((session) => sessionNodeSummary(session, snapshot)),
    turns: records(node.turns).map((turn) => turnSummary(turn as unknown as UserTurnProjection, snapshot)),
  };
}

function sessionNodeSummary(node: Record<string, unknown>, snapshot: LiveHistorySnapshot): Record<string, unknown> {
  return {
    session: sessionSummary(record(node.session) as unknown as SessionProjection, snapshot),
    turns: records(node.turns).map((turn) => turnSummary(turn as unknown as UserTurnProjection, snapshot)),
    related_work: records(node.related_work).map(relatedWorkSummary),
  };
}

export function searchResultSummary(result: Record<string, unknown>, snapshot: LiveHistorySnapshot): Record<string, unknown> {
  const sessionRecord = optionalRecord(result.session) as unknown as SessionProjection | undefined;
  const turnRecord = optionalRecord(result.best_turn) ?? optionalRecord(result.turn);
  const session = sessionRecord ?? (turnRecord
    ? snapshot.getSession((turnRecord as unknown as UserTurnProjection).session_id)
    : undefined);
  const project = optionalRecord(result.project) as unknown as ProjectIdentity | undefined;
  const bestTurn = turnRecord as unknown as UserTurnProjection | undefined;
  if (!session) {
    return {
      session: null,
      project: project ? projectSummary(project) : null,
      best_turn: null,
      highlights: Array.isArray(result.highlights) ? result.highlights : [],
      relevance_score: result.relevance_score ?? null,
      match_field: result.match_field ?? null,
    };
  }
  const resolvedProject = project ?? (session.primary_project_id
    ? snapshot.getProject(session.primary_project_id)
    : undefined);
  const extra: Record<string, unknown> = {};
  if (result.matched_role !== undefined) extra.matched_role = result.matched_role;
  if (result.matched_session_id !== undefined) extra.matched_session_id = result.matched_session_id;
  if (result.message_id !== undefined) extra.message_id = result.message_id;
  if (result.anchor !== undefined) extra.anchor = result.anchor;
  if (result.last_anchor !== undefined) extra.last_anchor = result.last_anchor;
  if (result.snippet !== undefined) extra.snippet = result.snippet;
  if (result.created_at !== undefined) extra.created_at = result.created_at;
  return {
    session: sessionSummary(session, snapshot),
    project: resolvedProject ? projectSummary(resolvedProject) : null,
    best_turn: bestTurn ? turnSummary(bestTurn, snapshot) : null,
    highlights: Array.isArray(result.highlights) ? result.highlights : [],
    relevance_score: result.relevance_score ?? null,
    match_field: result.match_field ?? null,
    ...extra,
  };
}

function contextSummary(context: TurnContextProjection | undefined, includeReplies: boolean): Record<string, unknown> | null {
  if (!context) return null;
  if (!includeReplies) {
    return {
      assistant_reply_count: context.assistant_replies.length,
      tool_call_count: context.tool_calls.length,
      ...(context.assistant_replies.length > 0
        ? { assistant_replies_omitted: true }
        : { assistant_replies: [] }),
    };
  }
  return {
    assistant_reply_count: context.assistant_replies.length,
    tool_call_count: context.tool_calls.length,
    assistant_replies: context.assistant_replies.map(assistantReplySummary),
    tool_summaries: context.tool_calls.map((tool) => ({
      id: tool.id,
      tool_name: tool.tool_name,
      status: tool.status,
      duration_ms: tool.duration_ms ?? null,
      input_summary: maskCompactPreview(tool.input_summary, "tool_input") ?? tool.input_summary,
      output_bytes: tool.output !== undefined ? Buffer.byteLength(tool.output, "utf8") : null,
      error_message: maskCompactPreview(tool.error_message, "tool_output") ?? null,
      created_at: tool.created_at,
    })),
  };
}

export function relatedWorkSummary(value: Record<string, unknown>): Record<string, unknown> {
  const related = value as unknown as SessionRelatedWorkProjection;
  return {
    id: related.id,
    relation_kind: related.relation_kind,
    target_kind: related.target_kind,
    direction: related.direction ?? null,
    target_session_ref: related.target_session_ref ?? null,
    target_run_ref: related.target_run_ref ?? null,
    title: related.canonical_title ?? null,
    status: related.status ?? null,
    created_at: related.created_at,
    updated_at: related.updated_at,
    evidence_confidence: related.evidence_confidence,
  };
}

function lossAuditSummary(value: Record<string, unknown>): Record<string, unknown> {
  const audit = value as unknown as LossAuditRecord;
  return {
    id: audit.id,
    severity: audit.severity,
    diagnostic_code: audit.diagnostic_code,
    stage_kind: audit.stage_kind,
    scope_ref: audit.scope_ref,
    detail: audit.detail,
    created_at: audit.created_at,
  };
}

function counts(payload: Record<string, unknown>): Record<string, unknown> {
  return {
    total: payload.total,
    ...(payload.shown === undefined ? {} : { shown: payload.shown }),
    ...(payload.sampled === undefined ? {} : { sampled: payload.sampled }),
    ...(payload.sample_per_source === undefined ? {} : { sample_per_source: payload.sample_per_source }),
  };
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function truncatePreview(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let cut = maxUnits - 1;
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return `${text.slice(0, cut)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
