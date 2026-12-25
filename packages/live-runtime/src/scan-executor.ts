/**
 * Role: Source-level and logical-session-group probe execution with selective
 * early-stop checking and payload compaction.
 * Out of scope: Scan guard acquisition, multi-source retry orchestration, and snapshot indexing.
 */
import type {
  ConversationEvidence,
  Host,
  LossAuditRecord,
  SessionProjection,
  SessionToolCallSummary,
  SourceDefinition,
  SourceFragment,
  SourceSyncPayload,
  TurnContextProjection,
  UserTurnProjection,
} from "@cchistory/domain";
import {
  buildConversationEvidence,
  buildSessionRelatedWorkIndex,
  compareTurnsByRecency,
  executeCanonicalQuery,
  interpretSessionEvidence,
  mergeSessionFamilyInventories,
  orderSessionsByLastMessage,
} from "@cchistory/canonical";
import type { SourceFileReadPlan } from "@cchistory/source-adapters";
import {
  compactSourcePayload,
  familyInventoryFromPayload,
  filterLiveSourcePayloadBySessions,
  flattenRelatedWorkIndex,
  resolveContextTargets,
  selectPayloadContexts,
  selectPayloadUnboundToolCalls,
} from "./payload-materialization.js";
import { buildProbeOptions, type PreparedSourceScan } from "./scan-planner.js";
import type { QueryReadWork, SelectiveGroupPlan } from "./selective-query.js";
import type { LiteContextMode, LiveSourcePayload, ScanLiteHistoryOptions } from "./types.js";

export async function scanSourceWithCollector(
  source: SourceDefinition,
  options: ScanLiteHistoryOptions,
  contextMode: LiteContextMode,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
  sourceFiles: readonly string[],
  readPlan: SourceFileReadPlan,
  selectSessionFiles = false,
  work?: QueryReadWork,
  probeExtras?: {
    allowedSummarySessionIds?: readonly string[];
    excludeAntigravityCascadeIds?: readonly string[];
  },
): Promise<{ host: Host; payload: LiveSourcePayload }> {
  if (selectSessionFiles && options.sessionRefs?.length) {
    const platformRefs = options.sessionRefs.filter(
      (ref) => !ref.startsWith("sess:") || ref.startsWith(`sess:${source.platform}:`),
    );
    if (platformRefs.length > 0) {
      sourceFiles = await sourceAdapters.selectSourceSessionFiles(source, sourceFiles, platformRefs);
    }
  }
  const contextBuildMode =
    contextMode !== "none" ? "full" : options.retainConversationEvidence ? "evidence_only" : "summary_only";
  const probe = await sourceAdapters.runSourceProbe(
    (evidence) => {
      if (work) work.canonicalInterpretations++;
      return interpretSessionEvidence(evidence, { contextBuildMode });
    },
    {
      ...buildProbeOptions(source, options),
      ...(probeExtras?.allowedSummarySessionIds !== undefined
        ? { allowed_summary_session_ids: probeExtras.allowedSummarySessionIds }
        : {}),
      ...(probeExtras?.excludeAntigravityCascadeIds !== undefined
        ? { exclude_antigravity_cascade_ids: probeExtras.excludeAntigravityCascadeIds }
        : {}),
      source_file_paths: { [source.id]: sourceFiles },
      source_file_plans: { [source.id]: readPlan },
    },
    [source],
  );
  const payload = probe.sources[0];
  if (!payload) {
    throw new Error(`Lite source probe produced no payload for ${source.display_name}.`);
  }
  if (work) {
    work.payloadFilesProcessed += sourceFiles.length;
    work.payloadRecordsProcessed += payload.source.total_records;
  }
  const compacted = compactSourcePayload(
    payload,
    contextMode,
    resolveContextTargets(options),
    options.retainConversationEvidence,
  );
  return {
    host: probe.host,
    payload: options.sessionRefs?.length
      ? filterLiveSourcePayloadBySessions(compacted, options.sessionRefs, { includeAncestors: true })
      : compacted,
  };
}

export async function scanLogicalSessionGroups(
  source: SourceDefinition,
  options: ScanLiteHistoryOptions,
  contextMode: LiteContextMode,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
  plan: PreparedSourceScan,
  assessExpandedPlan: () => Promise<void>,
  work?: QueryReadWork,
  selection?: SelectiveGroupPlan,
): Promise<{ host: Host; payload: LiveSourcePayload }> {
  const selectedGroupFiles = selection?.groups ?? plan.groups!;
  const blobsById = new Map<string, SourceSyncPayload["blobs"][number]>();
  const candidatesById = new Map<string, SourceSyncPayload["candidates"][number]>();
  const sessionsById = new Map<string, SessionProjection>();
  const turnsById = new Map<string, UserTurnProjection>();
  const contextsByTurnId = new Map<string, TurnContextProjection>();
  const evidenceBySessionId = new Map<string, ConversationEvidence[]>();
  const unboundToolCallsBySessionId = new Map<string, SessionToolCallSummary[]>();
  const askTurnsById = new Map<string, SourceSyncPayload["ask_user_question_turns"][number]>();
  const sessionRelationFragments: SourceFragment[] = [];
  const familyInventories: Array<ReturnType<typeof familyInventoryFromPayload>> = [];
  const lossAudits: LossAuditRecord[] = [];
  const fileProcessingErrors: string[] = [];
  let totalRecords = 0;
  let totalFragments = 0;
  let totalAtoms = 0;
  let requiresSourceCollector = false;
  let forwardedSourceStart = false;
  let host: Host | undefined;

  const contextBuildMode =
    contextMode !== "none" ? "full" : options.retainConversationEvidence ? "evidence_only" : "summary_only";
  for (const [groupIndex, group] of selectedGroupFiles.entries()) {
    const probe = await sourceAdapters.runSourceProbe(
      (evidence) => {
        if (work) work.canonicalInterpretations++;
        return interpretSessionEvidence(evidence, { contextBuildMode });
      },
      {
        ...buildProbeOptions(source, options, group.targetSessionRefs),
        source_file_paths: { [source.id]: group.files },
        source_file_plans: { [source.id]: plan.readPlan },
        on_progress: (event) => {
          if (event.stage === "source_start") {
            if (forwardedSourceStart) return;
            forwardedSourceStart = true;
          }
          if (event.stage === "source_done") return;
          if (event.stage === "file_error" && event.message) {
            fileProcessingErrors.push(event.message);
          }
          options.onProgress?.(event);
        },
      },
      [source],
    );
    host ??= probe.host;
    const groupPayload = probe.sources[0];
    if (!groupPayload) {
      throw new Error(`Lite source probe produced no payload for ${source.display_name}.`);
    }
    if (work) {
      work.payloadFilesProcessed += group.files.length;
      work.payloadRecordsProcessed += groupPayload.source.total_records;
    }
    totalRecords += groupPayload.source.total_records;
    totalFragments += groupPayload.source.total_fragments;
    totalAtoms += groupPayload.source.total_atoms;
    for (const blob of groupPayload.blobs) blobsById.set(blob.id, blob);
    for (const candidate of groupPayload.candidates) {
      if (candidate.candidate_kind === "project_observation") {
        candidatesById.set(candidate.id, candidate);
      }
    }
    for (const session of groupPayload.sessions) {
      if (sessionsById.has(session.id)) requiresSourceCollector = true;
      sessionsById.set(session.id, session);
    }
    for (const turn of groupPayload.turns) turnsById.set(turn.id, turn);
    for (const context of selectPayloadContexts(groupPayload, contextMode, resolveContextTargets(options))) {
      contextsByTurnId.set(context.turn_id, context);
    }
    const groupUnboundTools = selectPayloadUnboundToolCalls(groupPayload, contextMode, resolveContextTargets(options));
    if (groupUnboundTools !== undefined) {
      for (const session of groupPayload.sessions) unboundToolCallsBySessionId.set(session.id, []);
      for (const tool of groupUnboundTools) unboundToolCallsBySessionId.get(tool.session_id)!.push(tool);
    }
    if (options.retainConversationEvidence) {
      const evidence = buildConversationEvidence(
        groupPayload.turns,
        groupPayload.contexts,
        groupPayload.atoms,
        groupPayload.sessions,
      );
      for (const session of groupPayload.sessions) evidenceBySessionId.set(session.id, []);
      for (const message of evidence) evidenceBySessionId.get(message.session_id)!.push(message);
    }
    for (const askTurn of groupPayload.ask_user_question_turns) askTurnsById.set(askTurn.id, askTurn);
    for (const fragment of groupPayload.fragments) {
      if (fragment.fragment_kind === "session_relation") sessionRelationFragments.push(fragment);
    }
    familyInventories.push(
      familyInventoryFromPayload(
        groupPayload,
        flattenRelatedWorkIndex(buildSessionRelatedWorkIndex(groupPayload.sessions, groupPayload.fragments)),
      ),
    );
    for (const audit of groupPayload.loss_audits) lossAudits.push(audit);
    if (selection && groupPayload.loss_audits.length > 0) {
      // Missing payloads cannot prove a latest-row cutoff even with stable metadata.
      selection.stopped = false;
      selection = undefined;
      if (work) work.fallbackReason = "read_loss";
    }
    if (selection && !requiresSourceCollector) {
      // Unexpected cross-session relationships invalidate the narrow independence proof.
      if (sessionRelationFragments.length || familyInventories.some((f) => f.children.length > 0)) {
        if (work) work.fallbackReason = "derived_relationship";
        selection = undefined;
      } else {
        const turns = [...turnsById.values()].sort(compareTurnsByRecency);
        const sessions = orderSessionsByLastMessage([...sessionsById.values()], turns);
        const current = executeCanonicalQuery({ sessions, turns, related_work: [] }, selection.query, options.directoryScope);
        const cutoff = current.rows.at(-1)?.last_message_at;
        const nextBound = selection.upperBounds[groupIndex + 1];
        if (
          current.shown === selection.query.limit &&
          typeof cutoff === "string" &&
          nextBound !== undefined &&
          nextBound < cutoff
        ) {
          selection.stopped = true;
          if (work) {
            work.skippedPrimaryFiles = selectedGroupFiles.slice(groupIndex + 1).reduce((n, g) => n + g.files.length, 0);
          }
          break;
        }
      }
    }
  }

  if (requiresSourceCollector) {
    plan.readPlan = await sourceAdapters.createSourceFileReadPlan(source, plan.fallbackFiles!, options.safeMode ?? false);
    plan.groups = undefined;
    await assessExpandedPlan();
    if (selection) selection.stopped = false;
    if (work) work.fallbackReason = "duplicate_identity";
    return scanSourceWithCollector(source, options, contextMode, sourceAdapters, plan.readPlan.files, plan.readPlan, false, work);
  }
  if (!host) {
    throw new Error(`Lite logical-session scan produced no host for ${source.display_name}.`);
  }

  const sessions = [...sessionsById.values()];
  const turns = [...turnsById.values()];
  const firstError = fileProcessingErrors[0];
  const family = mergeSessionFamilyInventories(familyInventories);
  return {
    host,
    payload: {
      source: {
        id: source.id,
        slot_id: source.slot_id,
        family: source.family,
        platform: source.platform,
        display_name: source.display_name,
        base_dir: source.base_dir,
        host_id: host.id,
        last_sync: new Date().toISOString(),
        sync_status:
          sessions.length > 0 || turns.length > 0 ? "healthy" : fileProcessingErrors.length > 0 ? "error" : "stale",
        error_message: firstError
          ? `${firstError}${fileProcessingErrors.length > 1 ? ` (+${fileProcessingErrors.length - 1} more)` : ""}`
          : undefined,
        total_blobs: blobsById.size,
        total_records: totalRecords,
        total_fragments: totalFragments,
        total_atoms: totalAtoms,
        total_sessions: sessions.length,
        total_turns: turns.length,
      },
      blobs: [...blobsById.values()],
      candidates: [...candidatesById.values()],
      sessions,
      related_work: flattenRelatedWorkIndex(buildSessionRelatedWorkIndex(sessions, sessionRelationFragments)),
      session_contributions: family.contributions,
      delegated_children: family.children,
      turns,
      contexts: [...contextsByTurnId.values()],
      ...(options.retainConversationEvidence ? { conversation_evidence: [...evidenceBySessionId.values()].flat() } : {}),
      ...(contextMode !== "none" ? { unbound_tool_calls: [...unboundToolCallsBySessionId.values()].flat() } : {}),
      ask_user_question_turns: [...askTurnsById.values()],
      loss_audits: lossAudits,
    },
  };
}
