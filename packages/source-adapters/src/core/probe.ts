/**
 * Role: Top-level source probe entrypoints (`runSourceProbe`, `projectFileSessionInputs`),
 * payload finalization, and compatibility re-exports for probe streaming and targeting.
 * Out of scope: Per-file capture, platform overlap suppression, and canonical semantics.
 */
import path from "node:path";
import type {
  CapturedBlob,
  Host,
  InterpretParsedSession,
  LossAuditRecord,
  SourceDefinition,
  SourceFormatProfile,
  SourceStatus,
  SourceSyncPayload,
} from "@cchistory/domain";
import { getDefaultSources, resolveSourceFormatProfile } from "./discovery.js";
import { buildPreviousSourceIndex, mergePreviousFileEntry } from "./probe-incremental.js";
import { mergeSessionBuildInput, selectAntigravityTargetInputs } from "./probe-session-merge.js";
import { processCollectedSessions } from "./probe-sessions.js";
import { buildHost, streamSourceProbe } from "./probe-source-stream.js";
import { emitProbeProgress, targetRefMatchesSession } from "./probe-targets.js";
import { buildStageRuns } from "./projections.js";
import type { ProbeOptions, ProcessingCoreResult, SessionBuildInput, SourceProbeFileChunk } from "./types.js";
import { appendAll, dedupeById, nowIso } from "./utils.js";

export { streamSourceProbe } from "./probe-source-stream.js";
export { isPathBackedSqliteSourceFile, selectSourceSessionFiles } from "./probe-targets.js";

interface SourceCollectorState {
  source: SourceDefinition;
  sourceFormatProfile: SourceFormatProfile;
  startedAt: string;
  monotonicStartedAt: number;
  sessionsById: Map<string, SessionBuildInput>;
  orphanBlobs: CapturedBlob[];
  lossAudits: LossAuditRecord[];
  observedOriginPaths: Set<string>;
  fileProcessingErrors: string[];
  filesObserved: number;
  missingSource: SourceStatus | undefined;
}

/** Collect native evidence and apply the runtime-selected interpreter; no semantic default. */
export async function runSourceProbe(
  interpretSession: InterpretParsedSession,
  options: ProbeOptions = {},
  sources: readonly SourceDefinition[] = getDefaultSources(),
): Promise<{
  host: Host;
  sources: SourceSyncPayload[];
}> {
  const host = buildHost();
  const sourceList = sources.map((source) => ({ ...source }));
  const selectedSourceIds = new Set(options.source_ids ?? sourceList.map((source) => source.id));

  const payloads: SourceSyncPayload[] = [];
  const collectorState = new Map<string, SourceCollectorState>();

  for (const source of sourceList) {
    if (!selectedSourceIds.has(source.id) && !selectedSourceIds.has(source.slot_id)) {
      continue;
    }
    collectorState.set(source.id, {
      source,
      sourceFormatProfile: resolveSourceFormatProfile(source),
      startedAt: nowIso(),
      monotonicStartedAt: Date.now(),
      sessionsById: new Map(),
      orphanBlobs: [],
      lossAudits: [],
      observedOriginPaths: new Set(),
      fileProcessingErrors: [],
      filesObserved: 0,
      missingSource: undefined,
    });
  }

  for await (const event of streamSourceProbe(options, sourceList, host)) {
    const sourceId = event.kind === "file_chunk" ? event.chunk.source_id : event.source_id;
    const state = collectorState.get(sourceId);
    if (!state) {
      continue;
    }
    if (event.kind === "source_missing") {
      state.missingSource = event.source;
    } else if (event.kind === "file_chunk") {
      state.observedOriginPaths.add(path.normalize(event.chunk.origin_path));
      absorbChunk(state, event.chunk);
      state.filesObserved += 1;
    } else if (event.kind === "file_skip") {
      state.observedOriginPaths.add(path.normalize(event.origin_path));
      if (event.chunk) {
        absorbChunk(state, event.chunk);
      }
      state.filesObserved += 1;
    } else if (event.kind === "file_error") {
      state.fileProcessingErrors.push(event.detail);
      if (event.chunk) {
        absorbChunk(state, event.chunk);
      }
      state.filesObserved += 1;
    } else if (event.kind === "source_done") {
      payloads.push(await finalizeSourcePayload(interpretSession, state, host, options));
    }
  }

  const targetRefs = options.allow_missing_target_sessions
    ? []
    : (options.target_session_refs?.filter((ref) => ref.trim().length > 0) ?? []);
  for (const targetRef of targetRefs) {
    if (
      !payloads.some((payload) =>
        payload.sessions.some((session) => targetRefMatchesSession(targetRef, session.id, session.source_session_id)),
      )
    ) {
      throw new Error(`Source probe did not find requested session ${targetRef}.`);
    }
  }

  return { host, sources: payloads };
}

function absorbChunk(
  state: Pick<SourceCollectorState, "sessionsById" | "orphanBlobs" | "lossAudits" | "observedOriginPaths">,
  chunk: SourceProbeFileChunk,
): void {
  for (const sessionInput of chunk.session_inputs) {
    for (const blob of sessionInput.blobs) {
      state.observedOriginPaths.add(path.normalize(blob.origin_path));
    }
    mergeSessionBuildInput(state.sessionsById, sessionInput);
  }
  for (const blob of chunk.orphan_blobs) {
    state.observedOriginPaths.add(path.normalize(blob.origin_path));
  }
  appendAll(state.orphanBlobs, chunk.orphan_blobs);
  appendAll(state.lossAudits, chunk.loss_audits);
}

async function finalizeSourcePayload(
  interpretSession: InterpretParsedSession,
  state: SourceCollectorState,
  host: Host,
  options: ProbeOptions,
): Promise<SourceSyncPayload> {
  if (state.missingSource) {
    const stageRuns = buildStageRuns(
      state.source.id,
      state.source.platform,
      state.startedAt,
      nowIso(),
      { blobs: 0, records: 0, fragments: 0, atoms: 0, sessions: 0, turns: 0 },
      [],
    );
    return {
      source: { ...state.missingSource, host_id: host.id },
      stage_runs: stageRuns,
      loss_audits: [],
      blobs: [],
      records: [],
      fragments: [],
      atoms: [],
      edges: [],
      candidates: [],
      sessions: [],
      turns: [],
      contexts: [],
      ask_user_question_turns: [],
    };
  }

  emitProbeProgress(options, state.source, {
    stage: "derive_start",
    message: `Deriving projections from ${state.sessionsById.size} session candidate(s)`,
  });
  const deriveStartedAt = Date.now();
  const retainedOrigins = options.retained_contributor_origin_paths?.[state.source.id] ?? [];
  if (retainedOrigins.length > 0) {
    const previousPayload = options.previous_payloads?.[state.source.id];
    const previous =
      options.retain_raw_records !== false &&
      previousPayload?.records.some((record) => record.raw_text_retained === false)
        ? undefined
        : buildPreviousSourceIndex(previousPayload, state.sourceFormatProfile);
    const seenRetainedOrigins = new Set<string>();
    for (const origin of retainedOrigins) {
      const normalizedOrigin = path.normalize(origin);
      if (seenRetainedOrigins.has(normalizedOrigin) || state.observedOriginPaths.has(normalizedOrigin)) {
        continue;
      }
      seenRetainedOrigins.add(normalizedOrigin);
      const entry = previous?.byOriginPath.get(normalizedOrigin);
      if (!entry || entry.metadataOnly) {
        throw new Error(
          `Required retained session contributor unavailable for ${origin}; restore its input or complete replay before syncing this session.`,
        );
      }
      mergePreviousFileEntry(state.sessionsById, state.orphanBlobs, state.lossAudits, entry);
    }
  }
  const processingCore = await processCollectedSessions(
    interpretSession,
    state.source.platform === "antigravity" && options.target_session_refs?.length
      ? selectAntigravityTargetInputs(state.sessionsById, options.target_session_refs)
      : state.sessionsById,
    state.orphanBlobs,
    state.lossAudits,
    {
      safeMode: options.safe_mode ?? false,
      retainRawRecords: options.retain_raw_records !== false,
      onInterpretedSession: (count) =>
        emitProbeProgress(options, state.source, { stage: "derive_progress", count, count_unit: "sessions" }),
    },
  );
  emitProbeProgress(options, state.source, {
    stage: "derive_done",
    message: `Derived ${processingCore.sessions.length} session(s), ${processingCore.turns.length} turn(s)`,
    count: processingCore.turns.length,
    count_unit: "turns",
    elapsed_ms: Date.now() - deriveStartedAt,
  });
  const uniqueBlobs = dedupeById(processingCore.blobs);

  const finishedAt = nowIso();
  const stageRuns = buildStageRuns(
    state.source.id,
    state.source.platform,
    state.startedAt,
    finishedAt,
    {
      blobs: uniqueBlobs.length,
      records: processingCore.records.length,
      fragments: processingCore.fragments.length,
      atoms: processingCore.atoms.length,
      sessions: processingCore.sessions.length,
      turns: processingCore.turns.length,
    },
    processingCore.lossAudits,
  );

  const payload: SourceSyncPayload = {
    source: {
      id: state.source.id,
      slot_id: state.source.slot_id,
      family: state.source.family,
      platform: state.source.platform,
      display_name: state.source.display_name,
      base_dir: state.source.base_dir,
      host_id: host.id,
      last_sync: finishedAt,
      sync_status:
        state.filesObserved === 0
          ? "stale"
          : processingCore.sessions.length > 0 || processingCore.turns.length > 0
            ? "healthy"
            : state.fileProcessingErrors.length > 0
              ? "error"
              : "stale",
      error_message:
        state.fileProcessingErrors.length > 0
          ? `${state.fileProcessingErrors[0]}${state.fileProcessingErrors.length > 1 ? ` (+${state.fileProcessingErrors.length - 1} more)` : ""}`
          : undefined,
      total_blobs: uniqueBlobs.length,
      total_records: processingCore.records.length,
      total_fragments: processingCore.fragments.length,
      total_atoms: processingCore.atoms.length,
      total_sessions: processingCore.sessions.length,
      total_turns: processingCore.turns.length,
    },
    stage_runs: stageRuns,
    loss_audits: processingCore.lossAudits,
    blobs: uniqueBlobs,
    records: processingCore.records,
    fragments: processingCore.fragments,
    atoms: processingCore.atoms,
    edges: processingCore.edges,
    candidates: processingCore.candidates,
    sessions: processingCore.sessions,
    turns: processingCore.turns,
    contexts: processingCore.contexts,
    ask_user_question_turns: processingCore.askUserQuestionTurns,
  };
  emitProbeProgress(options, state.source, {
    stage: "source_done",
    message: `Finished ${state.source.display_name}`,
    count: processingCore.turns.length,
    count_unit: "turns",
    elapsed_ms: Date.now() - state.monotonicStartedAt,
  });
  return payload;
}

/**
 * Interpret supplied file-session evidence into flat probe arrays. Inputs are
 * reconciled within this call; grouping evidence across calls remains the
 * caller's responsibility. Interpretation is explicitly supplied by runtime.
 */
export async function projectFileSessionInputs(
  interpretSession: InterpretParsedSession,
  _source: SourceDefinition,
  sessionInputs: readonly SessionBuildInput[],
  orphanBlobs: readonly CapturedBlob[],
  lossAudits: readonly LossAuditRecord[],
  options: { safeMode: boolean },
): Promise<ProcessingCoreResult> {
  const sessionsById = new Map<string, SessionBuildInput>();
  for (const sessionInput of sessionInputs) {
    mergeSessionBuildInput(sessionsById, sessionInput);
  }
  return processCollectedSessions(interpretSession, sessionsById, [...orphanBlobs], [...lossAudits], options);
}
