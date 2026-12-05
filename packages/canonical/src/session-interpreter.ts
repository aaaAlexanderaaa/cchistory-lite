/**
 * Role: Canonical session evidence interpretation — project observation candidates,
 * submission grouping, turn projection, and session-level usage/tool summaries.
 * Out of scope: Per-turn full/lightweight context construction (turn-context-builder.ts)
 * and adapter file parsing.
 */
import path from "node:path";
import { resolvePiToolResultUsage } from "./pi-tool-usage.js";
import { resolveCodexUsageAtoms } from "./codex-usage.js";
import { buildSessionUsageEvents } from "./tool-call-summary.js";
import {
  buildLightweightTurnContext,
  buildTurnContext,
  buildTurnContextEdgeIndex,
  summarizeAssistantReplyPrimaryModel,
  summarizeAssistantReplyUsage,
  type ContextBuildMode,
} from "./turn-context-builder.js";
import type {
  AtomEdge, CapturedBlob, ConversationAtom, DerivedCandidate, RawRecord, SourceFragment,
  SessionProjection, UserTurnProjection, TurnContextProjection,
  DisplaySegment, UserMessageProjection, ParsedSessionMetadata, GitProjectEvidence,
  TokenUsageMetrics, ParsedSessionEvidence, SessionInterpretation,
} from "@cchistory/domain";
import {
  joinDisplaySegments, applyMaskTemplates, LITERAL_PROMPT_MASK_TEMPLATE_IDS,
  stableId, asString, nowIso, isObject, mergeTokenUsageMetrics, sha1,
  normalizeGitRemote, normalizeLocalPathIdentity as normalizeWorkspacePath,
  findLastConversationActivityAtom, isUserTurnAtom, extractTokenUsageFromPayload,
  EVIDENCE_RULE_VERSION as RULE_VERSION,
} from "@cchistory/domain";

export {
  buildTurnContext,
  summarizeAssistantReplyPrimaryModel,
  summarizeAssistantReplyUsage,
  type ContextBuildMode,
} from "./turn-context-builder.js";

const normalizePathSeparators = (value: string): string => value.replace(/\\/g, "/");

/**
 * Interpret reconciled evidence once.
 * Callers that discard contexts may pass `contextBuildMode: "summary_only"`
 * (skips TurnContextProjection allocation and assistant masking) or
 * `"evidence_only"` (retains masked assistant replies for conversation evidence
 * without system messages or tool-call projections).
 */
export function interpretSessionEvidence(
  evidence: ParsedSessionEvidence,
  options: { formatContextBodies?: boolean; contextBuildMode?: ContextBuildMode } = {},
): SessionInterpretation {
  const { draft, fragments, records, blobs } = evidence;
  const atoms = draft.source_platform === "pi" || draft.source_platform === "oh_my_pi"
    ? resolvePiToolResultUsage(evidence)
    : resolveCodexUsageAtoms(draft, evidence.atoms, fragments, evidence.codexForkParentFragments);
  const projectCandidates = buildProjectObservationCandidates(draft, atoms, evidence.gitProjectEvidence);
  const submission = buildSubmissionGroups(draft, atoms, evidence.edges);
  const result = buildTurnsAndContext(
    draft,
    fragments,
    records,
    blobs,
    atoms,
    submission.groups,
    submission.edges,
    options.formatContextBodies,
    options.contextBuildMode,
  );
  const suppressed = draft.source_platform === "codebuddy" && result.turns.length === 0 && atoms.length === 0;
  return {
    session: suppressed ? undefined : result.session,
    candidates: suppressed ? [] : [...projectCandidates, ...submission.groups, ...result.turnCandidates, ...result.contextCandidates],
    turns: suppressed ? [] : result.turns,
    contexts: suppressed ? [] : result.contexts,
    // Preserve the legacy payload's edge multiplicity during this ownership move.
    // The old builder appended submission edges in place, then flattened that array twice.
    edges: [...submission.edges, ...submission.edges],
  };
}

export function buildProjectObservationCandidates(
  draft: ParsedSessionMetadata,
  atoms: readonly ConversationAtom[],
  gitProjectEvidence?: GitProjectEvidence,
): DerivedCandidate[] {
  const workspaceSignals = new Map<string, ConversationAtom>();
  for (const atom of atoms) {
    if (atom.content_kind !== "meta_signal") continue;
    if (atom.payload.signal_kind !== "workspace_signal") continue;
    const workspacePath = asString(atom.payload.path);
    if (!workspacePath) continue;
    const workspacePathNormalized = normalizeWorkspacePath(workspacePath) ?? workspacePath;
    workspaceSignals.set(workspacePathNormalized, atom);
  }

  const workspaceCandidates: DerivedCandidate[] = [...workspaceSignals.values()].map((atom) => {
    const sourceBackedRepoRoot = normalizeWorkspacePath(asString(atom.payload.repo_root) ?? "");
    const sourceBackedRepoRemote = normalizeGitRemote(asString(atom.payload.repo_remote));
    const observedRepoRoot = sourceBackedRepoRoot ?? gitProjectEvidence?.repoRoot;
    const observedRepoRemote = sourceBackedRepoRemote;
    const observedRepoFingerprint = sourceBackedRepoRemote
      ? sha1(Buffer.from(`repo-remote:${sourceBackedRepoRemote}`))
      : undefined;
    const debugSummary = sourceBackedRepoRemote
      ? "workspace signal with source-backed repository evidence"
      : sourceBackedRepoRoot
        ? "workspace signal with source-backed repository root"
        : observedRepoRoot
          ? "workspace signal with git-backed repository root"
          : "workspace signal without git repository evidence";

    return {
      id: stableId(
        "candidate",
        "project_observation",
        draft.source_id,
        draft.id,
        normalizeWorkspacePath(asString(atom.payload.path) ?? "") ?? String(atom.payload.path),
      ),
      source_id: draft.source_id,
      session_ref: draft.id,
      candidate_kind: "project_observation" as const,
      input_atom_refs: [atom.id],
      started_at: atom.time_key,
      ended_at: atom.time_key,
      rule_version: RULE_VERSION,
      evidence: {
        workspace_path: atom.payload.path,
        workspace_path_normalized: normalizeWorkspacePath(asString(atom.payload.path) ?? ""),
        repo_root: observedRepoRoot,
        repo_remote: observedRepoRemote,
        repo_fingerprint: observedRepoFingerprint,
        source_native_project_ref: draft.source_native_project_ref,
        confidence: 0.5,
        reason: "workspace_signal_detected",
        debug_summary: debugSummary,
      },
    };
  });

  if (workspaceCandidates.length > 0) return workspaceCandidates;
  if (!draft.source_native_project_ref) return [];

  const seedAtom = atoms[0];
  const observedAt = seedAtom?.time_key ?? draft.updated_at ?? draft.created_at ?? nowIso();
  return [
    {
      id: stableId("candidate", "project_observation", draft.source_id, draft.id, draft.source_native_project_ref),
      source_id: draft.source_id,
      session_ref: draft.id,
      candidate_kind: "project_observation" as const,
      input_atom_refs: seedAtom ? [seedAtom.id] : [],
      started_at: observedAt,
      ended_at: observedAt,
      rule_version: RULE_VERSION,
      evidence: {
        source_native_project_ref: draft.source_native_project_ref,
        confidence: 0.35,
        reason: "source_native_project_detected",
        debug_summary: "source-native project reference without explicit workspace signal",
      },
    },
  ];
}

export function buildSubmissionGroups(draft: ParsedSessionMetadata, atoms: readonly ConversationAtom[], inputEdges: readonly AtomEdge[]): {
  groups: DerivedCandidate[];
  edges: AtomEdge[];
} {
  const edges = [...inputEdges];
  const groups: DerivedCandidate[] = [];
  let currentGroupAtomIds: string[] = [];
  let currentStartedAt: string | undefined;
  let currentEndedAt: string | undefined;
  let lastUserAtomId: string | undefined;
  let assistantSeenAfterGroupStart = false;
  let groupIndex = 0;

  const commitGroup = () => {
    if (currentGroupAtomIds.length === 0 || !currentStartedAt || !currentEndedAt) return;
    groups.push({
      id: stableId("candidate", "submission_group", draft.source_id, draft.id, String(groupIndex)),
      source_id: draft.source_id,
      session_ref: draft.id,
      candidate_kind: "submission_group",
      input_atom_refs: [...currentGroupAtomIds],
      started_at: currentStartedAt,
      ended_at: currentEndedAt,
      rule_version: RULE_VERSION,
      evidence: {
        group_index: groupIndex,
        assistant_seen_after_group_start: assistantSeenAfterGroupStart,
        boundary_reason:
          assistantSeenAfterGroupStart
            ? "assistant reply observed after the current user submission"
            : "consecutive user-authored or injected fragments continued the same submission",
        debug_atom_refs: [...currentGroupAtomIds],
      },
    });
    groupIndex += 1;
    currentGroupAtomIds = [];
    currentStartedAt = undefined;
    currentEndedAt = undefined;
    lastUserAtomId = undefined;
    assistantSeenAfterGroupStart = false;
  };

  for (const atom of atoms) {
    if (atom.actor_kind === "assistant" && atom.content_kind === "text" && atom.display_policy !== "hide") {
      assistantSeenAfterGroupStart = currentGroupAtomIds.length > 0 || assistantSeenAfterGroupStart;
    }
    if (!isUserTurnAtom(atom)) continue;

    const antigravityStartsFreshGroup =
      draft.source_platform === "antigravity" && atom.origin_kind === "user_authored" && currentGroupAtomIds.length > 0;
    const continuesCurrentGroup =
      currentGroupAtomIds.length > 0 &&
      !antigravityStartsFreshGroup &&
      (!assistantSeenAfterGroupStart || atom.origin_kind === "injected_user_shaped");

    if (!continuesCurrentGroup) commitGroup();
    if (!currentStartedAt) currentStartedAt = atom.time_key;
    currentEndedAt = atom.time_key;
    currentGroupAtomIds.push(atom.id);

    if (lastUserAtomId) {
      edges.push({
        id: stableId("edge", draft.source_id, draft.id, atom.id, lastUserAtomId, "same_submission"),
        source_id: draft.source_id,
        session_ref: draft.id,
        from_atom_id: atom.id,
        to_atom_id: lastUserAtomId,
        edge_kind: "same_submission",
      });
      if (continuesCurrentGroup) {
        edges.push({
          id: stableId("edge", draft.source_id, draft.id, atom.id, lastUserAtomId, "continuation_of"),
          source_id: draft.source_id,
          session_ref: draft.id,
          from_atom_id: atom.id,
          to_atom_id: lastUserAtomId,
          edge_kind: "continuation_of",
        });
      }
    }
    lastUserAtomId = atom.id;
  }

  commitGroup();
  return { groups, edges };
}

export function buildTurnsAndContext(
  draft: ParsedSessionMetadata,
  fragments: readonly SourceFragment[],
  records: readonly RawRecord[],
  blobs: readonly CapturedBlob[],
  atoms: readonly ConversationAtom[],
  submissionGroups: readonly DerivedCandidate[],
  edges: readonly AtomEdge[],
  formatContextBodies = true,
  contextBuildMode: ContextBuildMode = "full",
): {
  session: SessionProjection;
  turnCandidates: DerivedCandidate[];
  contextCandidates: DerivedCandidate[];
  turns: UserTurnProjection[];
  contexts: TurnContextProjection[];
} {
  const turnCandidates: DerivedCandidate[] = [];
  const contextCandidates: DerivedCandidate[] = [];
  const turns: UserTurnProjection[] = [];
  const contexts: TurnContextProjection[] = [];
  const fragmentById = new Map(fragments.map((fragment) => [fragment.id, fragment]));
  const recordById = new Map(records.map((record) => [record.id, record]));
  const blobById = new Map(blobs.map((blob) => [blob.id, blob]));
  const atomById = new Map<string, ConversationAtom>();
  const atomIndexById = new Map<string, number>();
  for (const [index, atom] of atoms.entries()) {
    atomById.set(atom.id, atom);
    atomIndexById.set(atom.id, index);
  }
  const edgeIndex = contextBuildMode === "full" ? buildTurnContextEdgeIndex(edges) : undefined;

  for (const [index, group] of submissionGroups.entries()) {
    const firstAtomId = group.input_atom_refs[0];
    if (!firstAtomId) continue;
    const atomIndex = atomIndexById.get(firstAtomId) ?? -1;

    const nextGroup = submissionGroups[index + 1];
    const nextStartAtomId = nextGroup?.input_atom_refs[0];
    const nextIndex = nextStartAtomId ? atomIndexById.get(nextStartAtomId) : undefined;
    const currentGroupAtomSet = new Set(group.input_atom_refs);
    const turnId = stableId("turn", draft.source_id, draft.id, String(index));
    const contextAtoms: ConversationAtom[] = [];
    const contextAtomIds = contextBuildMode === "full" ? new Set<string>() : undefined;
    const contextEndIndex = nextIndex === undefined || nextIndex < 0 ? atoms.length : nextIndex;
    if (atomIndex >= 0) {
      for (let atomIndexValue = atomIndex + 1; atomIndexValue < contextEndIndex; atomIndexValue += 1) {
        const atom = atoms[atomIndexValue];
        if (!atom || currentGroupAtomSet.has(atom.id) || atom.payload.usage_unassigned === true) continue;
        contextAtoms.push(atom);
        contextAtomIds?.add(atom.id);
      }
    }

    const groupAtoms: ConversationAtom[] = [];
    for (const atomId of group.input_atom_refs) {
      const atom = atomById.get(atomId);
      if (atom) groupAtoms.push(atom);
    }
    const turnCandidateId = stableId("candidate", "turn", draft.source_id, draft.id, String(index));
    const contextCandidateId = stableId("candidate", "context", draft.source_id, draft.id, String(index));
    const userMessages = groupAtoms
      .filter((atom) => atom.content_kind === "text" && (atom.origin_kind === "user_authored" || atom.origin_kind === "injected_user_shaped"))
      .map((atom, userIndex): UserMessageProjection => {
        const rawText = asString(atom.payload.text) ?? "";
        const isInjected = atom.origin_kind === "injected_user_shaped";
        const masked = applyMaskTemplates(rawText, "user_message", {
          injected: isInjected,
          exclude_template_ids:
            draft.source_platform === "antigravity" && !isInjected ? LITERAL_PROMPT_MASK_TEMPLATE_IDS : undefined,
        });
        return {
          id: stableId("user-message", draft.source_id, draft.id, atom.id),
          raw_text: rawText,
          sequence: userIndex,
          is_injected: isInjected,
          created_at: atom.time_key,
          atom_refs: [atom.id],
          canonical_text: masked.canonical_text,
          display_segments: masked.display_segments,
        };
      });

    const hasAuthoredUserInput = userMessages.some((message) => !message.is_injected);
    if (!hasAuthoredUserInput) continue;

    const rawText = userMessages.map((message) => message.raw_text).join("\n\n");
    const displaySegments = joinDisplaySegments(
      userMessages.map((message) => message.display_segments ?? [{ type: message.is_injected ? "injected" : "text", content: message.raw_text }]),
    );
    const canonicalText = userMessages
      .map((message) => message.canonical_text ?? "")
      .filter((value) => value.length > 0)
      .join("\n\n");

    let assistantReplyCount: number;
    let toolCallCount: number;
    let replyTokenUsage: TokenUsageMetrics | undefined;
    let primaryModel: string | undefined;
    let hasErrors: boolean;
    let contextProjection: TurnContextProjection | undefined;

    if (contextBuildMode === "full") {
      contextProjection = buildTurnContext(turnId, draft, groupAtoms, contextAtoms, fragmentById, edges, {
        atomById,
        contextAtomIds: contextAtomIds!,
        edgeIndex: edgeIndex!,
        formatContextBodies,
      });
      assistantReplyCount = contextProjection.assistant_replies.length;
      toolCallCount = contextProjection.tool_calls.length;
      replyTokenUsage = summarizeAssistantReplyUsage(contextProjection.assistant_replies);
      primaryModel = summarizeAssistantReplyPrimaryModel(contextProjection.assistant_replies);
      hasErrors = contextProjection.assistant_replies.some((reply) => reply.stop_reason === "error");
    } else {
      const light = buildLightweightTurnContext(turnId, draft, contextAtoms, contextBuildMode);
      assistantReplyCount = light.assistantReplyCount;
      toolCallCount = light.toolCallCount;
      replyTokenUsage = light.replyTokenUsage;
      primaryModel = light.primaryModel;
      hasErrors = light.hasErrors;
      contextProjection = light.contextProjection;
    }

    const lastActivityAtom =
      findLastConversationActivityAtom(contextAtoms) ?? findLastConversationActivityAtom(groupAtoms);
    const lastActivityAt = lastActivityAtom?.time_key ?? group.ended_at;

    turnCandidates.push({
      id: turnCandidateId,
      source_id: draft.source_id,
      session_ref: draft.id,
      candidate_kind: "turn",
      input_atom_refs: groupAtoms.map((atom) => atom.id),
      started_at: group.started_at,
      ended_at: lastActivityAt,
      rule_version: RULE_VERSION,
      evidence: { submission_group_id: group.id },
    });

    contextCandidates.push({
      id: contextCandidateId,
      source_id: draft.source_id,
      session_ref: draft.id,
      candidate_kind: "context_span",
      input_atom_refs: contextAtoms.map((atom) => atom.id),
      started_at: group.started_at,
      ended_at: lastActivityAt,
      rule_version: RULE_VERSION,
      evidence: { turn_candidate_id: turnCandidateId },
    });

    const allFragmentIds = new Set<string>();
    const allRecordIds = new Set<string>();
    const allBlobIds = new Set<string>();
    for (const atom of [...groupAtoms, ...contextAtoms]) {
      for (const fragmentId of atom.fragment_refs) {
        allFragmentIds.add(fragmentId);
        const recordId = fragmentById.get(fragmentId)?.record_id;
        if (recordId) {
          allRecordIds.add(recordId);
          const blobId = recordById.get(recordId)?.blob_id;
          if (blobId && blobById.get(blobId)) allBlobIds.add(blobId);
        }
      }
    }

    const independentCalls = independentUsageAtoms([...groupAtoms, ...contextAtoms]);
    const hasCoveredCodexCounter = draft.source_platform === "codex" && contextAtoms.some(atom => atom.payload.codex_usage_owner_id);
    const contextTokenUsage = independentCalls.length
      ? independentCalls.reduce<TokenUsageMetrics | undefined>((sum, atom) => mergeTokenUsageMetrics(sum, extractTokenUsageFromPayload(atom.payload)), undefined)
      : hasCoveredCodexCounter ? undefined : replyTokenUsage;
    const hasNoAssistantReply = assistantReplyCount === 0;

    turns.push({
      id: turnId,
      revision_id: `${turnId}:r1`,
      turn_id: turnId,
      turn_revision_id: `${turnId}:r1`,
      user_messages: userMessages,
      raw_text: rawText,
      canonical_text: canonicalText || extractCanonicalFallback(displaySegments),
      display_segments: displaySegments,
      created_at: group.started_at,
      submission_started_at: group.started_at,
      last_context_activity_at: lastActivityAt,
      session_id: draft.id,
      source_id: draft.source_id,
      link_state: "unlinked",
      sync_axis: "current",
      value_axis: "active",
      retention_axis: "keep_raw_and_derived",
      context_ref: contextCandidateId,
      context_summary: {
        assistant_reply_count: assistantReplyCount,
        tool_call_count: toolCallCount,
        token_usage: contextTokenUsage,
        total_tokens: contextTokenUsage?.total_tokens,
        primary_model: primaryModel ?? draft.model,
        has_errors: hasErrors,
        zero_token_reason: hasNoAssistantReply ? "no_assistant_reply" : undefined,
      },
      lineage: {
        atom_refs: [...groupAtoms.map((atom) => atom.id), ...contextAtoms.map((atom) => atom.id)],
        candidate_refs: [turnCandidateId, contextCandidateId],
        fragment_refs: Array.from(allFragmentIds),
        record_refs: Array.from(allRecordIds),
        blob_refs: Array.from(allBlobIds),
      },
      path_text: buildTurnPathText(draft, contextProjection, groupAtoms, contextAtoms),
    });

    if (contextProjection) contexts.push(contextProjection);
  }

  const session: SessionProjection = {
    id: draft.id,
    source_id: draft.source_id,
    host_id: draft.host_id,
    source_platform: draft.source_platform,
    title: draft.title,
    canonical_title: draft.canonical_title ?? canonicalizeSessionTitle(draft.title),
    created_at: draft.created_at ?? atoms[0]?.time_key ?? nowIso(),
    updated_at: draft.updated_at ?? atoms.at(-1)?.time_key ?? nowIso(),
    model: draft.model,
    working_directory: draft.working_directory,
    source_native_project_ref: draft.source_native_project_ref,
    source_session_id: draft.source_session_id,
    resume_command: draft.resume_command,
    resume_working_directory: draft.resume_working_directory,
    resume_command_confidence: draft.resume_command_confidence,
    ...(draft.execution_role
      ? { execution_role: draft.execution_role }
      : draft.delegated_parent_session_id
        ? { execution_role: "subagent" as const }
        : {}),
    ...(draft.agent_name ?? draft.delegated_agent_key
      ? { agent_name: draft.agent_name ?? draft.delegated_agent_key }
      : {}),
    turn_count: turns.length,
    sync_axis: "current",
  };
  const usageEvents = buildSessionUsageEvents({ draft, atoms, fragments, records, blobs, turns, edges });
  if (usageEvents.length) session.usage_events = usageEvents;
  const toolUsageSummary = summarizeSessionToolUsage(atoms);
  if (toolUsageSummary.length) session.tool_usage_summary = toolUsageSummary;

  return { session, turnCandidates, contextCandidates, turns, contexts };
}

function summarizeSessionToolUsage(
  atoms: readonly ConversationAtom[],
): Array<{ tool_name: string; target_server?: string; call_count: number; last_used_at: string }> {
  const byTool = new Map<string, { tool_name: string; target_server?: string; call_count: number; last_used_at: string }>();
  for (const atom of atoms) {
    if (atom.content_kind !== "tool_call") continue;
    const rawName = asString(atom.payload.tool_name)?.trim();
    if (!rawName) continue;
    const lowerName = rawName.toLowerCase();
    let targetServer: string | undefined;
    if ((lowerName === "call_mcp_tool" || lowerName === "use_mcp_tool") && isObject(atom.payload.input)) {
      targetServer =
        asString(atom.payload.input.ServerName)?.trim() ??
        asString(atom.payload.input.server_name)?.trim() ??
        asString(atom.payload.input.server)?.trim();
    }
    const key = targetServer ? `${rawName}\0${targetServer}` : rawName;
    const existing = byTool.get(key);
    if (!existing) {
      byTool.set(key, {
        tool_name: rawName,
        ...(targetServer ? { target_server: targetServer } : {}),
        call_count: 1,
        last_used_at: atom.time_key,
      });
      continue;
    }
    existing.call_count += 1;
    if (atom.time_key > existing.last_used_at) existing.last_used_at = atom.time_key;
  }
  return [...byTool.values()].sort(
    (a, b) => b.call_count - a.call_count || a.tool_name.localeCompare(b.tool_name),
  );
}

function independentUsageAtoms(atoms: readonly ConversationAtom[]): ConversationAtom[] {
  const seen = new Set<string>();
  const result: ConversationAtom[] = [];
  for (const atom of atoms) {
    const id = asString(atom.payload.independent_usage_event_id);
    if (!id || atom.payload.usage_unassigned === true || seen.has(id) || !extractTokenUsageFromPayload(atom.payload)) continue;
    seen.add(id);
    result.push(atom);
  }
  return result;
}

function canonicalizeSessionTitle(title: string | undefined): string | undefined {
  if (!title) return undefined;
  return applyMaskTemplates(title, "user_message").canonical_text || undefined;
}

function buildTurnPathText(
  draft: ParsedSessionMetadata,
  contextProjection: TurnContextProjection | undefined,
  groupAtoms: readonly ConversationAtom[],
  contextAtoms: readonly ConversationAtom[],
): string | undefined {
  const parts = new Set<string>();
  addPathText(parts, draft.working_directory);
  addPathText(parts, draft.source_native_project_ref);
  addPathText(parts, draft.resume_working_directory);
  addPathText(parts, draft.source_native_project_ref ? path.basename(draft.source_native_project_ref) : undefined);

  for (const atom of [...groupAtoms, ...contextAtoms]) {
    const payload = atom.payload;
    addPathText(parts, asString(payload.path));
    addPathText(parts, asString(payload.workspace_path));
    addPathText(parts, asString(payload.repo_root));
    addPathText(parts, asString(payload.source_native_project_ref));
  }

  for (const reply of contextProjection?.assistant_replies ?? []) {
    for (const segment of reply.display_segments ?? []) {
      if (segment.type === "reference") addPathText(parts, segment.content);
    }
  }

  return [...parts].join(" ").trim() || undefined;
}

function addPathText(target: Set<string>, value: string | undefined): void {
  if (!value) return;
  const normalized = normalizePathSeparators(value).trim();
  if (!normalized) return;
  target.add(normalized);
  const basename = normalized.split("/").filter(Boolean).at(-1);
  if (basename) target.add(basename);
}

export function extractCanonicalFallback(segments: readonly DisplaySegment[]): string {
  return segments
    .map((segment) => {
      if (segment.type === "masked") return `[${segment.mask_label ?? "Masked"}]`;
      if (segment.type === "injected") return "";
      return segment.content;
    })
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
