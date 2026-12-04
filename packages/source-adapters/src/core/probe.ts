import { CodexZstdUnsupportedError, decodePackedRollout, isPackedCodexRollout, MAX_PACKED_CODEX_DECODED_BYTES } from "../platforms/codex/packed-rollout.js";
import { SourceReadBudgetExceededError, type SourceReadBudget } from "./read-budget.js";
import type { InterpretParsedSession } from "@cchistory/domain";
import os from "node:os";
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import type {
  Host,
  SourceDefinition,
  SourceSyncPayload,
  SourceStatus,
  CapturedBlob,
  RawRecord,
  SourceFragment,
  ConversationAtom,
  AtomEdge,
  LossAuditRecord,
  DerivedCandidate,
  SessionProjection,
  UserTurnProjection,
  TurnContextProjection,
  AskUserQuestionTurn,
  SourceFormatProfile,
  SourcePlatform,
} from "@cchistory/domain";
import { deriveHostId, deriveSourceInstanceId, isConversationActivityAtom, selectTailBlob } from "@cchistory/domain";
import {
  nowIso,
  stableId,
  pathExists,
  formatErrorMessage,
  createLossAudit,
  dedupeById,
  inspectSourceFileInventory,
  readGitProjectEvidence,
  deriveSessionId,
  extractSourceSessionIdFromCanonicalSessionId,
  buildSourceResumeCommand,
  minIso,
  maxIso,
  sha1,
  compareTimeThenSeq,
  collapseAntigravityUserTurnAtoms,
} from "./utils.js";
import { getDefaultSources, resolveSourceFormatProfile } from "./discovery.js";
import { reconcileAntigravitySessionUsage } from "../platforms/antigravity/session-usage.js";
import { extractAntigravityLiveSeeds } from "../platforms/antigravity/live.js";
import { antigravityTranscriptId, isAntigravityBrainSourceFile, isAntigravityHistoryIndexFile, isAntigravityConversationDatabase } from "../platforms/antigravity.js";
import { extractCursorChatStoreSeed, clearCursorWorkspaceIndexCache } from "../platforms/cursor/runtime.js";
import { getPlatformAdapter } from "../platforms/registry.js";
import { isGrokBotStorePath, isGrokBotTranscriptPath, parseGrokBotAgentIdFromPath } from "../platforms/grok-bot.js";
import {
  deriveSourceFileLogicalSessionKey,
  inspectSourceFileLogicalSessionMetadata,
  SESSION_METADATA_MAX_LINE_BYTES,
  streamBoundedJsonlLines,
} from "./session-grouping.js";
import {
  extractRecords,
  extractMultiSessionSeeds,
  iterateZcodeSeeds,
  buildAdapterBlobResult,
  createAdapterBlobBuilder,
  captureBlob,
  captureBlobStreaming,
  fileIdentityFromStats,
  parseRecord,
  isOrdinaryResumeEligibleSourceFile,
  extractGenericSessionMetadata,
  extractGenericRole,
  extractGenericContentItems,
  extractRichTextText,
  collectConversationSeedsFromValue,
  dedupeClaudeCodeTokenUsageFragments,
} from "./parser.js";
import { collectJsonlRecordsStreaming, isIncrementalJsonlPlatform } from "./jsonl-records.js";
import { atomizeFragments, hydrateDraftFromAtoms } from "./atomizer.js";
import { splitUserText } from "./user-text.js";
import {
  buildAskUserQuestionTurns,
  buildStageRuns,
} from "./projections.js";
import type {
  ProbeOptions,
  SessionDraft,
  AdapterBlobResult,
  ProcessingCoreResult,
  CapturedBlobInput,
  AnyCapturedBlobInput,
  StreamingCapturedBlobInput,
  PathBackedCapturedBlobInput,
  SessionBuildInput,
  ExtractedSessionSeed,
  SourceProbeProgressEvent,
  SourceProbeEvent,
  SourceProbeFileChunk,
  SourceProbeFileSkipReason,
} from "./types.js";
import {
  asArray,
  asNumber,
  asString,
  coerceIso,
  epochMillisToIso,
  extractTokenUsage,
  firstDefinedNumber,
  isObject,
  normalizeStopReason,
  normalizeWorkspacePath,
  safeJsonParse,
  truncate,
} from "./utils.js";

const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;

function buildHost(): Host {
  const now = nowIso();
  return {
    id: deriveHostId(os.hostname()),
    hostname: os.hostname(),
    os: `${os.platform()} ${os.release()}`,
    first_seen: now,
    last_seen: now,
  };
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
  const collectorState = new Map<string, {
    source: SourceDefinition;
    sourceFormatProfile: SourceFormatProfile;
    startedAt: string;
    monotonicStartedAt: number;
    sessionsById: Map<string, SessionBuildInput>;
    orphanBlobs: CapturedBlob[];
    lossAudits: LossAuditRecord[];
    fileProcessingErrors: string[];
    filesObserved: number;
    missingSource: SourceStatus | undefined;
  }>();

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
      absorbChunk(state, event.chunk);
      state.filesObserved += 1;
    } else if (event.kind === "file_skip") {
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

  const targetRefs = options.target_session_refs?.filter((ref) => ref.trim().length > 0) ?? [];
  for (const targetRef of targetRefs) {
    if (!payloads.some((payload) =>
      payload.sessions.some((session) => targetRefMatchesSession(targetRef, session.id, session.source_session_id)),
    )) {
      throw new Error(`Source probe did not find requested session ${targetRef}.`);
    }
  }

  return { host, sources: payloads };
}

function absorbChunk(
  state: {
    sessionsById: Map<string, SessionBuildInput>;
    orphanBlobs: CapturedBlob[];
    lossAudits: LossAuditRecord[];
  },
  chunk: SourceProbeFileChunk,
): void {
  for (const sessionInput of chunk.session_inputs) {
    mergeSessionBuildInput(state.sessionsById, sessionInput);
  }
  state.orphanBlobs.push(...chunk.orphan_blobs);
  state.lossAudits.push(...chunk.loss_audits);
}

async function finalizeSourcePayload(
  interpretSession: InterpretParsedSession,
  state: {
    source: SourceDefinition;
    sourceFormatProfile: SourceFormatProfile;
    startedAt: string;
    monotonicStartedAt: number;
    sessionsById: Map<string, SessionBuildInput>;
    orphanBlobs: CapturedBlob[];
    lossAudits: LossAuditRecord[];
    fileProcessingErrors: string[];
    filesObserved: number;
    missingSource: SourceStatus | undefined;
  },
  host: Host,
  options: ProbeOptions,
): Promise<SourceSyncPayload> {
  if (state.missingSource) {
    const stageRuns = buildStageRuns(state.source.id, state.source.platform, state.startedAt, nowIso(), {
      blobs: 0, records: 0, fragments: 0, atoms: 0, sessions: 0, turns: 0,
    }, []);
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
  const processingCore = await processCollectedSessions(
    interpretSession,
    state.source.platform === "antigravity" && options.target_session_refs?.length
      ? selectAntigravityTargetInputs(state.sessionsById, options.target_session_refs) : state.sessionsById,
    state.orphanBlobs,
    state.lossAudits,
    { safeMode: options.safe_mode ?? false, retainRawRecords: options.retain_raw_records !== false,
      onInterpretedSession: count => emitProbeProgress(options, state.source, { stage: "derive_progress", count, count_unit: "sessions" }),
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
  const stageRuns = buildStageRuns(state.source.id, state.source.platform, state.startedAt, finishedAt, {
    blobs: uniqueBlobs.length,
    records: processingCore.records.length,
    fragments: processingCore.fragments.length,
    atoms: processingCore.atoms.length,
    sessions: processingCore.sessions.length,
    turns: processingCore.turns.length,
  }, processingCore.lossAudits);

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
 * Streaming variant of runSourceProbe. Yields one event per file/per source,
 * letting consumers (CLI sync) bound memory by processing each chunk and
 * releasing it before the next. Host is constructed internally and passed
 * back via the runSourceProbe collector; for direct consumers the host is
 * also returned via the generator's final value.
 */
export async function* streamSourceProbe(
  options: ProbeOptions = {},
  sources: readonly SourceDefinition[] = getDefaultSources(),
  host?: Host,
): AsyncGenerator<SourceProbeEvent, Host, void> {
  clearCursorWorkspaceIndexCache();
  const resolvedHost = host ?? buildHost();
  const sourceList = sources.map((source) => ({ ...source }));
  const selectedSourceIds = new Set(options.source_ids ?? sourceList.map((source) => source.id));

  for (const source of sourceList) {
    if (!selectedSourceIds.has(source.id) && !selectedSourceIds.has(source.slot_id)) {
      continue;
    }
    yield* streamSingleSource(options, source, resolvedHost);
  }

  return resolvedHost;
}

async function* streamSingleSource(
  options: ProbeOptions,
  source: SourceDefinition,
  host: Host,
): AsyncGenerator<SourceProbeEvent, void, void> {
  const startedAt = nowIso();
  const monotonicStartedAt = Date.now();
  const sourceFormatProfile = resolveSourceFormatProfile(source);
  emitProbeProgress(options, source, {
    stage: "source_start",
    message: `Scanning ${source.display_name} (${source.slot_id})`,
  });
  const baseDirExists = await pathExists(source.base_dir);
  if (!baseDirExists) {
    emitProbeProgress(options, source, {
      stage: "source_missing",
      message: `Source path not found: ${source.base_dir}`,
      elapsed_ms: Date.now() - monotonicStartedAt,
    });
    const missingSource: SourceStatus = {
      id: source.id,
      slot_id: source.slot_id,
      family: source.family,
      platform: source.platform,
      display_name: source.display_name,
      base_dir: source.base_dir,
      host_id: host.id,
      last_sync: nowIso(),
      sync_status: "error",
      error_message: `Source path not found: ${source.base_dir}`,
      total_blobs: 0,
      total_records: 0,
      total_fragments: 0,
      total_atoms: 0,
      total_sessions: 0,
      total_turns: 0,
    };
    yield { kind: "source_missing", source_id: source.id, source: missingSource };
    yield { kind: "source_done", source_id: source.id, file_processing_errors: [] };
    return;
  }

  const fileProcessingErrors: string[] = [];
  for await (const collected of streamCollectedFileInputs(source, host, sourceFormatProfile, options, startedAt)) {
    const chunk: SourceProbeFileChunk = {
      source_id: source.id,
      origin_path: collected.originPath,
      session_inputs: collected.sessionInputs,
      orphan_blobs: collected.orphanBlobs,
      loss_audits: collected.lossAudits,
      trusted_bytes_by_blob_id: collected.trustedBytesByBlobId,
    };
    if (collected.errorDetail) {
      fileProcessingErrors.push(collected.errorDetail);
      yield {
        kind: "file_error",
        source_id: source.id,
        origin_path: collected.originPath,
        detail: collected.errorDetail,
        chunk,
      };
    } else if (collected.skipReason) {
      yield {
        kind: "file_skip",
        source_id: source.id,
        origin_path: collected.originPath,
        reason: collected.skipReason,
        size_bytes: collected.sizeBytes,
        chunk,
      };
    } else {
      yield { kind: "file_chunk", chunk };
    }
  }

  yield { kind: "source_done", source_id: source.id, file_processing_errors: fileProcessingErrors };
}

/**
 * Interpret supplied file-session evidence into flat probe arrays. Inputs are
 * reconciled within this call; grouping evidence across calls remains the
 * caller's responsibility. Interpretation is explicitly supplied by runtime.
 */
export async function projectFileSessionInputs(
  interpretSession: InterpretParsedSession,
  source: SourceDefinition,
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

interface CollectedFile {
  originPath: string;
  sessionInputs: SessionBuildInput[];
  orphanBlobs: CapturedBlob[];
  lossAudits: LossAuditRecord[];
  trustedBytesByBlobId: Map<string, Buffer>;
  skipReason?: SourceProbeFileSkipReason;
  sizeBytes?: number;
  errorDetail?: string;
}

async function* streamCollectedFileInputs(
  source: SourceDefinition,
  host: Host,
  sourceFormatProfile: SourceFormatProfile,
  options: ProbeOptions,
  startedAt: string,
): AsyncGenerator<CollectedFile, void, void> {
  const captureRunId = stableId("capture-run", source.id, startedAt);
  const adapter = getPlatformAdapter(source.platform);
  const previousPayload = options.previous_payloads?.[source.id];
  const previousIndex = previousPayload?.records.some(record => record.raw_text_retained === false)
    ? undefined : buildPreviousSourceIndex(previousPayload, sourceFormatProfile);
  const changedSinceMs = parseChangedSinceMs(options.changed_since);
  const capturedCompanionPaths = new Set<string>();
  let remainingFileLimit = options.limit_files_per_source;
  const sqliteSessionIds = new Set<string>();

  emitProbeProgress(options, source, {
    stage: "list_files_start",
    message: `Listing source files under ${source.base_dir}`,
  });
  const listFilesStartedAt = Date.now();
  const readPlan = options.source_file_plans?.[source.id] ?? options.source_file_plans?.[source.slot_id];
  const selectedFiles = options.source_file_paths?.[source.id] ?? options.source_file_paths?.[source.slot_id] ?? readPlan?.files;
  const supplementalOptions: import("../platforms/types.js").SupplementalSourceRootsOptions = {
    explicitBaseDir: options.explicit_source_ids?.has(source.id),
    ...options.discovery_context,
  };
  let listedFiles: string[];
  if (selectedFiles) {
    listedFiles = [...selectedFiles].slice(0, remainingFileLimit);
  } else {
    const inventory = await inspectSourceFileInventory(source.platform, source.base_dir, remainingFileLimit, {
      ...supplementalOptions,
      validateSupplementalRoot: options.validate_supplemental_root,
    });
    listedFiles = inventory.files;
    for (const skipped of inventory.skipped_supplemental_roots ?? []) {
      const detail = `Skipped supplemental root ${skipped.path}: ${skipped.reason}`;
      const blobRef = stableId("blob", source.id, skipped.path, "supplemental-root-skipped");
      yield {
        originPath: skipped.path,
        sessionInputs: [],
        orphanBlobs: [],
        lossAudits: [
          createLossAudit(source.id, blobRef, "unknown_fragment", detail, {
            stageKind: "capture",
            diagnosticCode: "supplemental_root_skipped",
            severity: "warning",
            blobRef,
            sourceFormatProfileId: sourceFormatProfile.id,
          }),
        ],
        trustedBytesByBlobId: new Map(),
      };
    }
  }
  const files = options.target_session_refs?.length && !selectedFiles
    ? await selectTargetSourceFiles(source, adapter, listedFiles, options.target_session_refs)
    : listedFiles;
  emitProbeProgress(options, source, {
    stage: "list_files_done",
    message: `Found ${files.length} source file(s)`,
    count: files.length,
    count_unit: "files",
    file_count: files.length,
    elapsed_ms: Date.now() - listFilesStartedAt,
  });

  const preferredGrokBotAgents = new Set<string>();
  const opencodeSqliteSessionIds = new Set<string>();
  const orderedFiles = source.platform === "opencode"
    ? [...files].sort((left, right) => {
        const rank = (filePath: string) => (path.basename(filePath) === "opencode.db" ? 0 : 1);
        const delta = rank(left) - rank(right);
        return delta !== 0 ? delta : left.localeCompare(right);
      })
    : files;
  for (const [fileIndex, filePath] of orderedFiles.entries()) {
    if (source.platform === "opencode" && isOpenCodeLegacySessionFile(filePath)) {
      const nativeSessionId = path.basename(filePath, path.extname(filePath));
      if (opencodeSqliteSessionIds.has(nativeSessionId)) {
        emitProbeProgress(options, source, {
          stage: "file_skip",
          message: `Skipped legacy JSON session already covered by the OpenCode SQLite store: ${filePath}`,
          file_path: filePath,
          file_index: fileIndex + 1,
          file_count: files.length,
        });
        yield {
          originPath: filePath,
          sessionInputs: [],
          orphanBlobs: [],
          lossAudits: [createLossAudit(
            source.id,
            stableId("blob", source.id, filePath, "opencode-sqlite-covered"),
            "dropped_for_projection",
            `Legacy JSON session ${nativeSessionId} is covered by the OpenCode SQLite store; the native identity is projected once.`,
            {
              stageKind: "extract_records",
              diagnosticCode: "opencode_sqlite_supersedes_legacy_json",
              severity: "info",
              sourceFormatProfileId: sourceFormatProfile.id,
            },
          )],
          trustedBytesByBlobId: new Map(),
          skipReason: "superseded",
        };
        continue;
      }
    }
    const grokBotAgentId = source.platform === "grok_bot" ? parseGrokBotAgentIdFromPath(filePath) : undefined;
    if (grokBotAgentId && isGrokBotTranscriptPath(filePath) && preferredGrokBotAgents.has(grokBotAgentId)) {
      emitProbeProgress(options, source, {
        stage: "file_skip",
        message: `Skipped duplicate Grok Bot transcript after parsing store conversation: ${filePath}`,
        file_path: filePath,
        file_index: fileIndex + 1,
        file_count: files.length,
      });
      yield { originPath: filePath, sessionInputs: [], orphanBlobs: [], lossAudits: [],
        trustedBytesByBlobId: new Map(), skipReason: "superseded" };
      continue;
    }
    for await (const collected of streamSingleFileInputs(
      source,
      host,
      sourceFormatProfile,
      options,
      captureRunId,
      adapter,
      previousIndex,
      changedSinceMs,
      capturedCompanionPaths,
      filePath,
      fileIndex,
      files.length,
    )) {
      if (grokBotAgentId && isGrokBotStorePath(filePath) && collected.sessionInputs.some(hasGrokBotStoreConversation)) {
        preferredGrokBotAgents.add(grokBotAgentId);
      }
      if (source.platform === "antigravity" && isAntigravityConversationDatabase(filePath)) {
        for (const input of collected.sessionInputs) if (hasAntigravitySqliteConversation(input)) {
          sqliteSessionIds.add(input.draft.id.replace(/^sess:antigravity:/u, ""));
        }
      }
      if (source.platform === "opencode" && path.basename(filePath) === "opencode.db") {
        for (const input of collected.sessionInputs) {
          // A metadata-only session row (partial/interrupted migration) must not
          // suppress a complete legacy JSON copy of the same native session.
          const hasConversation = input.atoms.some((atom) =>
            atom.content_kind === "text"
            || atom.content_kind === "tool_call"
            || atom.content_kind === "tool_result");
          if (!hasConversation) continue;
          const nativeSessionId = input.draft.source_session_id
            ?? input.draft.id.replace(/^sess:opencode:/u, "");
          if (nativeSessionId) opencodeSqliteSessionIds.add(nativeSessionId);
        }
      }
      yield collected;
    }
  }
  if (remainingFileLimit !== undefined) remainingFileLimit = Math.max(remainingFileLimit - files.length, 0);
  if (source.platform === "antigravity" && !options.safe_mode && remainingFileLimit !== 0) {
    emitProbeProgress(options, source, {
      stage: "live_probe_start",
      message: "Reading Antigravity live trajectory API",
    });
    const liveCollection = await extractAntigravityLiveSeeds(source.base_dir, {
      limit: remainingFileLimit,
      sessionRefs: options.target_session_refs,
      excludeCascadeIds: [...sqliteSessionIds],
    });
    if (liveCollection) {
      for (const [index, seed] of liveCollection.seeds.entries()) {
        const virtualPath = liveCollection.virtualPaths[index] ?? `antigravity-live://${seed.sessionId}`;
        const adapterResult = buildSyntheticSeedAdapterResult(
          source,
          sourceFormatProfile,
          host.id,
          captureRunId,
          virtualPath,
          seed,
        );
        const sessionsById = new Map<string, SessionBuildInput>();
        mergeAdapterBlobResult(sessionsById, adapterResult);
        yield {
          originPath: virtualPath,
          sessionInputs: [...sessionsById.values()],
          orphanBlobs: [],
          lossAudits: [],
          trustedBytesByBlobId: new Map(),
        };
      }
      if (typeof remainingFileLimit === "number") {
        remainingFileLimit = Math.max(remainingFileLimit - liveCollection.virtualPaths.length, 0);
      }
    }
    emitProbeProgress(options, source, {
      stage: "live_probe_done",
      message: `Collected ${liveCollection?.virtualPaths.length ?? 0} live item(s)`,
      count: liveCollection?.virtualPaths.length ?? 0,
      count_unit: "files",
    });
  }
}

async function* streamSingleFileInputs(
  source: SourceDefinition,
  host: Host,
  sourceFormatProfile: SourceFormatProfile,
  options: ProbeOptions,
  captureRunId: string,
  adapter: ReturnType<typeof getPlatformAdapter>,
  previousIndex: PreviousSourceIndex | undefined,
  changedSinceMs: number | undefined,
  capturedCompanionPaths: Set<string>,
  filePath: string,
  fileIndex: number,
  fileCount: number,
): AsyncGenerator<CollectedFile, void, void> {
  let capturedBlob: AnyCapturedBlobInput | undefined;
  const fileStartedAt = Date.now();
  emitProbeProgress(options, source, {
    stage: "file_start",
    message: `Processing ${filePath}`,
    file_path: filePath,
    file_index: fileIndex + 1,
    file_count: fileCount,
  });

  // Plans select an inventory. Native writers may keep appending or updating
  // SQLite WAL/SHM; only optimization evidence requires version validation.
  const readPlan = options.source_file_plans?.[source.id] ?? options.source_file_plans?.[source.slot_id];

  const fileLossAudits: LossAuditRecord[] = [];
  const fileOrphanBlobs: CapturedBlob[] = [];
  const fileTrustedBytesByBlobId = new Map<string, Buffer>();
  const fileSessionInputs: SessionBuildInput[] = [];
  let fileSkipReason: SourceProbeFileSkipReason | undefined;
  let fileSizeBytes: number | undefined;
  let fileErrorDetail: string | undefined;
  let earlyYield = false;

  try {
    const fileStats = await stat(filePath);
    const sizeBytes = fileStats.size;
    const maxFileBytes = options.max_file_bytes ?? DEFAULT_MAX_FILE_BYTES;
    const isOversized = sizeBytes > maxFileBytes;
    // Oversized files are skipped only when parsing needs the whole file in
    // memory. Incremental JSONL streams; path-backed SQLite is opened by path.
    const canProcessOversizedWithoutMaterializing =
      (isOversized || options.retain_raw_records === false &&
        (sizeBytes > 8 * 1024 * 1024 || sizeBytes > (options.read_budget?.maximumUnitBytes?.() ?? Infinity))) &&
      (isIncrementalJsonlPlatform(source.platform) || isPathBackedSqliteSourceFile(source.platform, filePath));
    // An explicit cap remains binding. Guarded whole-file readers already price
    // the actual allocation against live headroom; the fallback cap is not RAM capacity.
    const hasAllocationAdmission = options.max_file_bytes === undefined && options.read_budget?.maximumUnitBytes !== undefined;
    if (isOversized && !canProcessOversizedWithoutMaterializing && !hasAllocationAdmission) {
      const detail = `Skipped oversized source file ${filePath}: ${sizeBytes} bytes exceeds ${maxFileBytes} byte limit`;
      const blobRef = stableId("blob", source.id, filePath, "oversized");
      fileLossAudits.push(
        createLossAudit(source.id, blobRef, "unknown_fragment", detail, {
          stageKind: "capture",
          diagnosticCode: "blob_too_large",
          severity: "warning",
          blobRef,
          sourceFormatProfileId: sourceFormatProfile.id,
        }),
      );
      fileErrorDetail = detail;
      fileSkipReason = "oversized";
      fileSizeBytes = sizeBytes;
      emitProbeProgress(options, source, {
        stage: "file_error",
        message: detail,
        file_path: filePath,
        file_index: fileIndex + 1,
        file_count: fileCount,
        elapsed_ms: Date.now() - fileStartedAt,
      });
      earlyYield = true;
    } else {
      const previousEntry = previousIndex?.byOriginPath.get(path.normalize(filePath));
      const isOlderThanSince = changedSinceMs !== undefined && fileStats.mtime.getTime() < changedSinceMs;
      if (previousEntry && canReuseBlobFromStats(previousEntry, fileStats)) {
        if (!previousIndex?.metadataOnly) {
          const sessionsById = new Map<string, SessionBuildInput>();
          mergePreviousFileEntry(sessionsById, fileOrphanBlobs, fileLossAudits, previousEntry);
          fileSessionInputs.push(...sessionsById.values());
        }
        fileSkipReason = "metadata_only";
        fileSizeBytes = fileStats.size;
        emitProbeProgress(options, source, {
          stage: "file_skip",
          message: `Reused unchanged file without reading content: ${filePath}`,
          file_path: filePath,
          file_index: fileIndex + 1,
          file_count: fileCount,
          size_bytes: fileStats.size,
          elapsed_ms: Date.now() - fileStartedAt,
        });
        emitProbeProgress(options, source, {
          stage: "file_done",
          message: `Processed ${filePath}`,
          file_path: filePath,
          file_index: fileIndex + 1,
          file_count: fileCount,
          size_bytes: fileStats.size,
          elapsed_ms: Date.now() - fileStartedAt,
        });
        earlyYield = true;
      } else {
        const captureStartedAt = Date.now();
        capturedBlob = isPathBackedSqliteSourceFile(source.platform, filePath)
          ? await capturePathBackedBlob(source, host.id, filePath, captureRunId)
          : canProcessOversizedWithoutMaterializing || isPackedCodexRollout(source.platform, filePath)
            ? await captureBlobStreaming(source, host.id, filePath, captureRunId, options.read_budget, options.retain_raw_records === false)
            : await captureBlob(source, host.id, filePath, captureRunId, options.read_budget);
        emitProbeProgress(options, source, {
          stage: "file_capture_done",
          message: `Captured ${filePath}`,
          file_path: filePath,
          file_index: fileIndex + 1,
          file_count: fileCount,
          size_bytes: capturedBlob.blob.size_bytes,
          elapsed_ms: Date.now() - captureStartedAt,
        });

        if (previousEntry && canReuseCapturedBlob(previousEntry, capturedBlob.blob)) {
          if (previousIndex?.metadataOnly) {
            fileOrphanBlobs.push(capturedBlob.blob);
            // Stage 3: streaming variant has no fileBuffer — storage will
            // stream-read the bytes from captured_path if needed.
            if (capturedBlobHasFileBuffer(capturedBlob)) {
              fileTrustedBytesByBlobId.set(capturedBlob.blob.id, capturedBlob.fileBuffer);
            }
            fileSkipReason = "metadata_only";
            fileSizeBytes = capturedBlob.blob.size_bytes;
            emitProbeProgress(options, source, {
              stage: "file_skip",
              message: `Reused unchanged file: ${filePath}`,
              file_path: filePath,
              file_index: fileIndex + 1,
              file_count: fileCount,
              size_bytes: capturedBlob.blob.size_bytes,
              elapsed_ms: Date.now() - fileStartedAt,
            });
            emitProbeProgress(options, source, {
              stage: "file_done",
              message: `Processed ${filePath}`,
              file_path: filePath,
              file_index: fileIndex + 1,
              file_count: fileCount,
              size_bytes: capturedBlob.blob.size_bytes,
              elapsed_ms: Date.now() - fileStartedAt,
            });
            earlyYield = true;
          } else {
            const sessionsById = new Map<string, SessionBuildInput>();
            mergePreviousFileEntry(sessionsById, fileOrphanBlobs, fileLossAudits, previousEntry, capturedBlob.blob);
            fileSessionInputs.push(...sessionsById.values());
            if (capturedBlobHasFileBuffer(capturedBlob)) {
              fileTrustedBytesByBlobId.set(capturedBlob.blob.id, capturedBlob.fileBuffer);
            }
            fileSkipReason = "unchanged";
            fileSizeBytes = capturedBlob.blob.size_bytes;
            emitProbeProgress(options, source, {
              stage: isOlderThanSince ? "file_skip" : "file_reuse",
              message: isOlderThanSince
                ? `Reused unchanged file: ${filePath}`
                : `Reused unchanged projection for ${filePath}`,
              file_path: filePath,
              file_index: fileIndex + 1,
              file_count: fileCount,
              size_bytes: capturedBlob.blob.size_bytes,
              elapsed_ms: Date.now() - fileStartedAt,
            });
            emitProbeProgress(options, source, {
              stage: "file_done",
              message: `Processed ${filePath}`,
              file_path: filePath,
              file_index: fileIndex + 1,
              file_count: fileCount,
              size_bytes: capturedBlob.blob.size_bytes,
              elapsed_ms: Date.now() - fileStartedAt,
            });
            earlyYield = true;
          }
        }
      }
    }
  } catch (error) {
    const detail = `Failed to capture source file ${filePath}: ${formatErrorMessage(error)}`;
    const blobRef = stableId("blob", source.id, filePath, "capture-failed");
    fileLossAudits.push(
      createLossAudit(source.id, blobRef, "unknown_fragment", detail, {
        stageKind: "capture",
        diagnosticCode: "blob_capture_failed",
        severity: "error",
        blobRef,
        sourceFormatProfileId: sourceFormatProfile.id,
      }),
    );
    fileErrorDetail = detail;
    fileSkipReason = "capture_failed";
    emitProbeProgress(options, source, {
      stage: "file_error",
      message: detail,
      file_path: filePath,
      file_index: fileIndex + 1,
      file_count: fileCount,
      elapsed_ms: Date.now() - fileStartedAt,
    });
    earlyYield = true;
  }

  if (earlyYield) {
    yield {
      originPath: filePath,
      sessionInputs: fileSessionInputs,
      orphanBlobs: fileOrphanBlobs,
      lossAudits: fileLossAudits,
      trustedBytesByBlobId: fileTrustedBytesByBlobId,
      skipReason: fileSkipReason,
      sizeBytes: fileSizeBytes,
      errorDetail: fileErrorDetail,
    };
    return;
  }

  try {
    const parseStartedAt = Date.now();
    const previousEntry = previousIndex?.byOriginPath.get(path.normalize(filePath));
    const appendedResults = previousEntry && capturedBlob
      ? await processAppendedJsonlBlob(source, sourceFormatProfile, filePath, capturedBlob, previousEntry)
      : undefined;
    if (appendedResults) {
      emitProbeProgress(options, source, {
        stage: "file_append_start",
        message: `Parsing appended records for ${filePath}`,
        file_path: filePath,
        file_index: fileIndex + 1,
        file_count: fileCount,
      });
    }
    const supplementalOptions: import("../platforms/types.js").SupplementalSourceRootsOptions = {
      explicitBaseDir: options.explicit_source_ids?.has(source.id),
      ...options.discovery_context,
      validateSupplementalRoot: options.validate_supplemental_root,
    };
    const adapterResults = appendedResults ?? (capturedBlob
      ? (capturedBlobHasFileBuffer(capturedBlob)
        ? await processBlob(source, sourceFormatProfile, filePath, capturedBlob, options.target_session_refs, options.read_budget, options.retain_raw_records !== false, supplementalOptions)
        : capturedBlobIsStreaming(capturedBlob)
          ? await processStreamingJsonlBlob(source, sourceFormatProfile, filePath, capturedBlob, options)
          : await processPathBackedSqliteBlob(
              source,
              sourceFormatProfile,
              filePath,
              capturedBlob.blob,
              options.target_session_refs,
              options.read_budget,
              options.retain_raw_records !== false,
              count => emitProbeProgress(options, source, { stage: "file_parse_progress", file_path: filePath, count, count_unit: "sessions" }),
            ))
      : []);
    const sessionsById = new Map<string, SessionBuildInput>();
    const targetedResults = source.platform !== "antigravity" && options.target_session_refs?.length
      && !sourceFileHandlesSessionTargets(source.platform, filePath)
      ? adapterResults.filter((result) =>
          options.target_session_refs!.some((ref) =>
            targetRefMatchesSession(ref, result.draft.id, result.draft.source_session_id),
          ) || resultReferencesTargetSession(source, result, options.target_session_refs!),
        )
      : adapterResults;
    for (const adapterResult of targetedResults) {
      mergeAdapterBlobResult(sessionsById, adapterResult);
    }
    if (capturedBlob && capturedBlobHasFileBuffer(capturedBlob)) {
      fileTrustedBytesByBlobId.set(capturedBlob.blob.id, capturedBlob.fileBuffer);
    }
    emitProbeProgress(options, source, {
      stage: appendedResults ? "file_append_done" : "file_parse_done",
      message: appendedResults ? `Parsed appended records for ${filePath}` : `Parsed ${filePath}`,
      file_path: filePath,
      file_index: fileIndex + 1,
      file_count: fileCount,
      size_bytes: capturedBlob?.blob.size_bytes,
      elapsed_ms: Date.now() - parseStartedAt,
    });
    if (adapter?.getCompanionEvidencePaths && !options.safe_mode) {
      const companionPaths = readPlan?.companions[filePath]
        ?? await adapter.getCompanionEvidencePaths(source.base_dir, filePath);
      for (const companionPath of companionPaths) {
        const normalizedCompanionPath = path.normalize(companionPath);
        if (capturedCompanionPaths.has(normalizedCompanionPath) || !(await pathExists(normalizedCompanionPath))) {
          continue;
        }

        capturedCompanionPaths.add(normalizedCompanionPath);
        try {
          const companionCaptured = await captureBlob(source, host.id, normalizedCompanionPath, captureRunId, options.read_budget);
          fileOrphanBlobs.push(companionCaptured.blob);
          fileTrustedBytesByBlobId.set(companionCaptured.blob.id, companionCaptured.fileBuffer);
        } catch (error) {
          const blobRef = stableId("blob", source.id, normalizedCompanionPath, "capture-failed");
          fileLossAudits.push(
            createLossAudit(
              source.id,
              blobRef,
              "unknown_fragment",
              `Failed to capture companion evidence file ${normalizedCompanionPath}: ${formatErrorMessage(error)}`,
              {
                stageKind: "capture",
                diagnosticCode: "blob_capture_failed",
                severity: "warning",
                blobRef,
                sourceFormatProfileId: sourceFormatProfile.id,
              },
            ),
          );
        }
      }
    }
    emitProbeProgress(options, source, {
      stage: "file_done",
      message: `Processed ${filePath}`,
      file_path: filePath,
      file_index: fileIndex + 1,
      file_count: fileCount,
      size_bytes: capturedBlob?.blob.size_bytes,
      elapsed_ms: Date.now() - fileStartedAt,
    });
    yield {
      originPath: filePath,
      sessionInputs: [...sessionsById.values()],
      orphanBlobs: fileOrphanBlobs,
      lossAudits: fileLossAudits,
      trustedBytesByBlobId: fileTrustedBytesByBlobId,
    };
  } catch (error) {
    const orphanBlob = capturedBlob?.blob;
    if (orphanBlob) {
      fileOrphanBlobs.push(orphanBlob);
    }
    const detail = `Failed to process captured source file ${filePath}: ${formatErrorMessage(error)}`;
    if (orphanBlob) {
      fileLossAudits.push(
        createLossAudit(source.id, orphanBlob.id, "unknown_fragment", detail, {
          stageKind: "extract_records",
          diagnosticCode: "blob_processing_failed",
          severity: "error",
          blobRef: orphanBlob.id,
          sessionRef: capturedBlob && capturedBlobHasFileBuffer(capturedBlob)
            ? deriveSessionId(source.platform, filePath, capturedBlob.fileBuffer)
            : undefined,
          sourceFormatProfileId: sourceFormatProfile.id,
        }),
      );
    }
    fileErrorDetail = detail;
    emitProbeProgress(options, source, {
      stage: "file_error",
      message: detail,
      file_path: filePath,
      file_index: fileIndex + 1,
      file_count: fileCount,
      elapsed_ms: Date.now() - fileStartedAt,
    });
    yield {
      originPath: filePath,
      sessionInputs: [],
      orphanBlobs: fileOrphanBlobs,
      lossAudits: fileLossAudits,
      trustedBytesByBlobId: fileTrustedBytesByBlobId,
      errorDetail: fileErrorDetail,
    };
  }
}

export async function selectSourceSessionFiles(
  source: SourceDefinition,
  files: readonly string[],
  sessionRefs: readonly string[],
): Promise<string[]> {
  return selectTargetSourceFiles(source, getPlatformAdapter(source.platform), files, sessionRefs);
}

async function selectTargetSourceFiles(
  source: SourceDefinition,
  adapter: ReturnType<typeof getPlatformAdapter>,
  files: readonly string[],
  sessionRefs: readonly string[],
): Promise<string[]> {
  if (adapter?.sessionTargeting === "container") return [...files];
  const selected: string[] = [];
  for (const filePath of files) {
    if (
      (adapter?.sessionTargeting === "hybrid" || source.platform === "openclaw") &&
      isMultiSessionContainer(source.platform, filePath)
    ) {
      selected.push(filePath);
      continue;
    }
    const normalizedPath = filePath.replace(/\\/gu, "/").toLowerCase();
    const pathMatch = sessionRefs.some((ref) => {
      const nativeRef = stripCanonicalSessionPrefix(ref, source.platform).toLowerCase();
      return nativeRef.length > 0 && normalizedPath.includes(nativeRef);
    });
    if (pathMatch) {
      selected.push(filePath);
      continue;
    }
    const metadata =
      source.platform === "codex" ||
      source.platform === "claude_code" ||
      source.platform === "pi" ||
      source.platform === "oh_my_pi"
        ? await inspectSourceFileLogicalSessionMetadata(source.platform, filePath, { includeWorkspaceMetadata: false })
        : undefined;
    if (metadata?.sessionKeyState === "uncertain") {
      selected.push(filePath);
      continue;
    }
    const sessionKey = metadata?.sessionKey ?? await deriveSourceFileLogicalSessionKey(source.platform, filePath);
    if (
      sessionRefs.some((ref) => targetRefMatchesSession(ref, sessionKey)) ||
      metadata?.relatedSessionRefs?.some((relatedRef) =>
        sessionRefs.some((ref) => targetRefMatchesSession(ref, relatedRef))
      )
    ) {
      selected.push(filePath);
    }
  }
  return selected;
}

/** Container adapters that filter native rows themselves keep related children. */
function sourceFileHandlesSessionTargets(platform: SourcePlatform, filePath: string): boolean {
  const basename = path.basename(filePath);
  return (
    (platform === "opencode" && basename === "opencode.db") ||
    (platform === "hermes" && basename === "state.db")
  );
}

function isOpenCodeLegacySessionFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/gu, "/");
  return normalized.includes("/storage/session/") && normalized.toLowerCase().endsWith(".json");
}

function isMultiSessionContainer(platform: SourcePlatform, filePath: string): boolean {
  const basename = path.basename(filePath);
  if (
    platform === "antigravity" &&
    (antigravityTranscriptId(filePath) || isAntigravityHistoryIndexFile(filePath) || isAntigravityBrainSourceFile(filePath) ||
      isAntigravityConversationDatabase(filePath) || basename === "conversation_summaries.db")
  ) {
    return true;
  }
  return (
    (platform === "openclaw" && isOpenClawCronRunFile(filePath)) ||
    platform === "zcode" ||
    platform === "lobechat" ||
    (platform === "opencode" && basename === "opencode.db") ||
    (platform === "grok_bot" && basename === "store.db") ||
    ((platform === "cursor" || platform === "antigravity") &&
      (basename === "state.vscdb" || basename === "store.db"))
  );
}

export function isPathBackedSqliteSourceFile(platform: SourcePlatform, filePath: string): boolean {
  const basename = path.basename(filePath);
  if (platform === "antigravity" && (isAntigravityConversationDatabase(filePath) || basename === "conversation_summaries.db")) return true;
  if (platform === "zcode") {
    return basename === "db.sqlite";
  }
  if (platform === "grok_bot") {
    return basename === "store.db";
  }
  if (platform === "opencode") {
    return basename === "opencode.db";
  }
  if (platform === "hermes") {
    return basename === "state.db";
  }
  return (
    (platform === "cursor" || platform === "antigravity") &&
    (basename === "state.vscdb" || basename === "store.db")
  );
}

function capturedBlobHasFileBuffer(captured: AnyCapturedBlobInput): captured is CapturedBlobInput {
  return Buffer.isBuffer((captured as CapturedBlobInput).fileBuffer);
}

function capturedBlobIsStreaming(captured: AnyCapturedBlobInput): captured is StreamingCapturedBlobInput {
  return typeof (captured as StreamingCapturedBlobInput).streamingLineReader === "function";
}

async function capturePathBackedBlob(
  source: SourceDefinition,
  hostId: string,
  filePath: string,
  captureRunId: string,
): Promise<PathBackedCapturedBlobInput> {
  const beforeStats = await stat(filePath);
  const afterStats = await stat(filePath);
  const fileIdentityStable = fileIdentityFromStats(beforeStats, afterStats);
  const checksum = sha1(`path-backed:${afterStats.size}:${afterStats.mtimeMs}:${afterStats.ctimeMs}`);
  return {
    blob: {
      id: stableId("blob", source.id, filePath, checksum),
      source_id: source.id,
      host_id: hostId,
      origin_path: filePath,
      checksum,
      size_bytes: afterStats.size,
      captured_at: nowIso(),
      capture_run_id: captureRunId,
      file_modified_at: afterStats.mtime.toISOString(),
      file_changed_at: fileIdentityStable ? afterStats.ctime.toISOString() : undefined,
      file_identity_stable: fileIdentityStable,
    },
  };
}

function isOpenClawCronRunFile(filePath: string): boolean {
  return filePath.replace(/\\/gu, "/").includes("/cron/runs/");
}

function resultReferencesTargetSession(
  source: SourceDefinition,
  result: AdapterBlobResult,
  sessionRefs: readonly string[],
): boolean {
  if (
    source.platform !== "openclaw" &&
    source.platform !== "codex" &&
    source.platform !== "oh_my_pi" &&
    source.platform !== "pi" &&
    source.platform !== "gemini" &&
    source.platform !== "deepseek_harness"
  ) {
    return false;
  }
  return result.fragments.some((fragment) => {
    if (fragment.fragment_kind !== "session_relation") return false;
    const parentRef = fragment.payload.parent_uuid;
    if (typeof parentRef !== "string" || parentRef.length === 0) return false;
    const canonicalParentRef = `sess:${source.platform}:${parentRef}`;
    return sessionRefs.some((ref) => targetRefMatchesSession(ref, canonicalParentRef, parentRef));
  });
}

function stripCanonicalSessionPrefix(ref: string, platform: SourcePlatform): string {
  const prefix = `sess:${platform}:`;
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

function isCanonicalSessionPrefix(ref: string): boolean {
  return /^sess:[^:]+:./u.test(ref);
}

function targetRefMatchesSession(ref: string, sessionId: string, sourceSessionId?: string): boolean {
  if (!ref) return false;
  if (ref === sessionId || ref === sourceSessionId) return true;
  const sessionNative = sessionId.match(/^sess:[^:]+:(.+)$/u)?.[1];
  if (sessionNative && ref === sessionNative) return true;
  if (isCanonicalSessionPrefix(ref) && sessionId.startsWith(ref)) return true;
  if (!ref.startsWith("sess:") && (sessionNative?.startsWith(ref) || sourceSessionId?.startsWith(ref))) {
    return true;
  }
  if (!isCanonicalSessionPrefix(ref) || !sessionNative) return false;
  const refPlatform = ref.match(/^sess:([^:]+):/u)?.[1];
  const sessionPlatform = sessionId.match(/^sess:([^:]+):/u)?.[1];
  const refNative = ref.match(/^sess:[^:]+:(.+)$/u)?.[1];
  return Boolean(
    refNative &&
    refPlatform === sessionPlatform &&
    (sessionNative.startsWith(refNative) || sourceSessionId?.startsWith(refNative)),
  );
}

function mergeAdapterBlobResult(
  sessionsById: Map<string, SessionBuildInput>,
  adapterResult: AdapterBlobResult,
): void {
  mergeSessionBuildInput(sessionsById, {
    draft: adapterResult.draft,
    blobs: [...adapterResult.blobs],
    records: [...adapterResult.records],
    fragments: [...adapterResult.fragments],
    atoms: [...adapterResult.atoms],
    edges: [...adapterResult.edges],
    loss_audits: [...adapterResult.loss_audits],
  });
}

function mergeSessionBuildInput(
  sessionsById: Map<string, SessionBuildInput>,
  sessionInput: SessionBuildInput,
): void {
  const current = sessionsById.get(sessionInput.draft.id);
  if (current) {
    // When multiple homes under one unified slot (e.g. ~/.codex + ~/.codex-backup or
    // ~/.kimi-code + Kimi Work) hold identical copies of the same transcript file,
    // skip the duplicate blob instead of doubling turns and usage events.
    if (
      (current.draft.source_platform === "codex" || current.draft.source_platform === "kimi") &&
      sessionInput.blobs.length > 0 &&
      sessionInput.blobs.every((incomingBlob) =>
        Boolean(incomingBlob.checksum) && current.blobs.some((existingBlob) => existingBlob.checksum === incomingBlob.checksum),
      )
    ) {
      return;
    }
    let replacedAntigravityDb = false;
    if (
      current.draft.source_platform === "antigravity" &&
      hasAntigravitySqliteEvidence(current) &&
      hasAntigravitySqliteEvidence(sessionInput)
    ) {
      if (!preferIncomingAntigravitySqliteConversation(sessionInput, current)) {
        appendDuplicateAntigravityDbAudit(current, sessionInput);
        return;
      }
      stripAntigravitySqliteConversation(current, sessionInput);
      replacedAntigravityDb = true;
    }
    const currentHasTranscript = sessionInputHasCursorTranscript(current);
    const currentHasComposer = sessionInputHasCursorComposer(current);
    const incomingHasComposer = sessionInputHasCursorComposer(sessionInput);
    current.blobs.push(...sessionInput.blobs);
    current.records.push(...sessionInput.records);
    current.fragments.push(...sessionInput.fragments);
    current.atoms.push(...sessionInput.atoms);
    current.edges.push(...sessionInput.edges);
    current.loss_audits.push(...sessionInput.loss_audits);
    const preferIncomingComposerMeta =
      current.draft.source_platform === "cursor" &&
      incomingHasComposer &&
      currentHasTranscript &&
      !currentHasComposer;
    const preferIncomingGrokBotMeta = current.draft.source_platform === "grok_bot" &&
      (hasGrokBotStoreConversation(sessionInput) ||
        (!hasGrokBotStoreConversation(current) && sessionInput.blobs.some(blob => isGrokBotTranscriptPath(blob.origin_path))));
    const preferIncomingMeta = preferIncomingComposerMeta || preferIncomingGrokBotMeta;
    if (preferIncomingMeta) {
      current.draft.title = sessionInput.draft.title ?? current.draft.title;
      current.draft.canonical_title = sessionInput.draft.canonical_title ?? current.draft.canonical_title;
      current.draft.working_directory = sessionInput.draft.working_directory ?? current.draft.working_directory;
      current.draft.model = sessionInput.draft.model ?? current.draft.model;
    } else if (!current.draft.title && sessionInput.draft.title) {
      current.draft.title = sessionInput.draft.title;
      current.draft.canonical_title = sessionInput.draft.canonical_title;
    } else if (current.draft.title === sessionInput.draft.title) {
      current.draft.canonical_title = current.draft.canonical_title ?? sessionInput.draft.canonical_title;
    }
    if (!preferIncomingMeta) {
      current.draft.working_directory = replacedAntigravityDb
        ? (sessionInput.draft.working_directory ?? current.draft.working_directory)
        : (current.draft.working_directory ?? sessionInput.draft.working_directory);
      current.draft.model = replacedAntigravityDb
        ? (sessionInput.draft.model ?? current.draft.model)
        : (current.draft.model ?? sessionInput.draft.model);
    }
    current.draft.source_session_id = current.draft.source_session_id ?? sessionInput.draft.source_session_id;
    current.draft.resume_command = current.draft.resume_command ?? sessionInput.draft.resume_command;
    current.draft.resume_working_directory =
      current.draft.resume_working_directory ?? sessionInput.draft.resume_working_directory;
    current.draft.resume_command_confidence =
      current.draft.resume_command_confidence ?? sessionInput.draft.resume_command_confidence;
    current.draft.execution_role =
      current.draft.execution_role === "subagent" || sessionInput.draft.execution_role === "subagent"
        ? "subagent"
        : current.draft.execution_role ?? sessionInput.draft.execution_role;
    current.draft.agent_name = current.draft.agent_name ?? sessionInput.draft.agent_name;
    current.draft.created_at = minIso(current.draft.created_at, sessionInput.draft.created_at);
    current.draft.updated_at = maxIso(current.draft.updated_at, sessionInput.draft.updated_at);
    suppressOverlappingCursorConversation(current);
    suppressOverlappingGrokBotConversation(current);
    suppressOverlappingAntigravityConversation(current);
    return;
  }

  sessionsById.set(sessionInput.draft.id, {
    draft: { ...sessionInput.draft },
    blobs: [...sessionInput.blobs],
    records: [...sessionInput.records],
    fragments: [...sessionInput.fragments],
    atoms: [...sessionInput.atoms],
    edges: [...sessionInput.edges],
    loss_audits: [...sessionInput.loss_audits],
  });
}

function hasAntigravitySqliteConversation(session: SessionBuildInput): boolean {
  const databaseBlobs = new Set(session.blobs.filter(blob => isAntigravityConversationDatabase(blob.origin_path)).map(blob => blob.id));
  const databaseRecords = new Set(session.records.filter(record => databaseBlobs.has(record.blob_id)).map(record => record.id));
  return session.fragments.some(fragment => databaseRecords.has(fragment.record_id) && fragment.fragment_kind === "text" &&
    (fragment.payload.actor_kind === "user" || fragment.payload.actor_kind === "assistant"));
}

function hasAntigravitySqliteEvidence(session: SessionBuildInput): boolean {
  const databaseBlobs = new Set(session.blobs.filter(blob => isAntigravityConversationDatabase(blob.origin_path)).map(blob => blob.id));
  if (databaseBlobs.size === 0) return false;
  const databaseRecords = new Set(session.records.filter(record => databaseBlobs.has(record.blob_id)).map(record => record.id));
  return session.fragments.some(fragment =>
    databaseRecords.has(fragment.record_id) &&
    (fragment.fragment_kind === "tool_call" ||
      fragment.fragment_kind === "tool_result" ||
      fragment.fragment_kind === "token_usage_signal" ||
      (fragment.fragment_kind === "text" &&
        (fragment.payload.actor_kind === "user" || fragment.payload.actor_kind === "assistant"))),
  );
}

function summarizeAntigravitySqliteCandidate(session: SessionBuildInput): {
  latestTimeKey: string;
  evidenceCount: number;
  originPath: string;
} {
  const dbBlobs = session.blobs.filter(blob => isAntigravityConversationDatabase(blob.origin_path));
  const dbBlobIds = new Set(dbBlobs.map(blob => blob.id));
  const dbRecordIds = new Set(session.records.filter(record => dbBlobIds.has(record.blob_id)).map(record => record.id));
  const dbFragmentIds = new Set(session.fragments.filter(fragment => dbRecordIds.has(fragment.record_id)).map(fragment => fragment.id));
  let latestTimeKey = "";
  let evidenceCount = 0;
  for (const atom of session.atoms) {
    if (!atom.fragment_refs.some(ref => dbFragmentIds.has(ref))) continue;
    const isEvidence =
      atom.content_kind === "text" ||
      atom.content_kind === "tool_call" ||
      atom.content_kind === "tool_result" ||
      (atom.content_kind === "meta_signal" && atom.payload.signal_kind === "token_usage_signal");
    if (!isEvidence) continue;
    evidenceCount += 1;
    if (atom.time_key > latestTimeKey) latestTimeKey = atom.time_key;
  }
  return {
    latestTimeKey,
    evidenceCount,
    originPath: dbBlobs[0]?.origin_path ?? "",
  };
}

function preferIncomingAntigravitySqliteConversation(
  incoming: SessionBuildInput,
  current: SessionBuildInput,
): boolean {
  const next = summarizeAntigravitySqliteCandidate(incoming);
  const existing = summarizeAntigravitySqliteCandidate(current);
  if (next.latestTimeKey !== existing.latestTimeKey) {
    return next.latestTimeKey > existing.latestTimeKey;
  }
  if (next.evidenceCount !== existing.evidenceCount) {
    return next.evidenceCount > existing.evidenceCount;
  }
  return next.originPath.localeCompare(existing.originPath) < 0;
}

function appendDuplicateAntigravityDbAudit(
  kept: SessionBuildInput,
  superseded: SessionBuildInput,
): void {
  const keptPath = kept.blobs.find(blob => isAntigravityConversationDatabase(blob.origin_path))?.origin_path;
  for (const droppedBlob of superseded.blobs.filter(blob => isAntigravityConversationDatabase(blob.origin_path))) {
    kept.loss_audits.push(
      createLossAudit(
        kept.draft.source_id,
        droppedBlob.id,
        "dropped_for_projection",
        `Duplicate Antigravity conversation database ${droppedBlob.origin_path} was superseded by ${keptPath ?? "another SQLite copy"}; the native session is projected once.`,
        {
          stageKind: "extract_records",
          diagnosticCode: "antigravity_duplicate_conversation_db",
          severity: "info",
          sessionRef: kept.draft.id,
        },
      ),
    );
  }
}

function stripAntigravitySqliteConversation(
  current: SessionBuildInput,
  incoming: SessionBuildInput,
): void {
  const keptPath = incoming.blobs.find(blob => isAntigravityConversationDatabase(blob.origin_path))?.origin_path;
  const oldDbBlobs = current.blobs.filter(blob => isAntigravityConversationDatabase(blob.origin_path));
  const oldDbBlobIds = new Set(oldDbBlobs.map(blob => blob.id));
  const oldDbRecordIds = new Set(current.records.filter(record => oldDbBlobIds.has(record.blob_id)).map(record => record.id));
  const oldDbFragmentIds = new Set(current.fragments.filter(fragment => oldDbRecordIds.has(fragment.record_id)).map(fragment => fragment.id));
  const oldDbAtomIds = new Set(current.atoms.filter(atom => atom.fragment_refs.some(ref => oldDbFragmentIds.has(ref))).map(atom => atom.id));

  current.blobs = current.blobs.filter(blob => !oldDbBlobIds.has(blob.id));
  current.records = current.records.filter(record => !oldDbRecordIds.has(record.id));
  current.fragments = current.fragments.filter(fragment => !oldDbFragmentIds.has(fragment.id));
  current.atoms = current.atoms.filter(atom => !oldDbAtomIds.has(atom.id));
  current.edges = current.edges.filter(edge => !oldDbAtomIds.has(edge.from_atom_id) && !oldDbAtomIds.has(edge.to_atom_id));
  current.loss_audits = current.loss_audits.filter(
    audit =>
      audit.diagnostic_code === "antigravity_duplicate_conversation_db" ||
      (!audit.blob_ref || !oldDbBlobIds.has(audit.blob_ref)),
  );
  for (const droppedBlob of oldDbBlobs) {
    current.loss_audits.push(
      createLossAudit(
        current.draft.source_id,
        droppedBlob.id,
        "dropped_for_projection",
        `Duplicate Antigravity conversation database ${droppedBlob.origin_path} was superseded by ${keptPath ?? "another SQLite copy"}; the native session is projected once.`,
        {
          stageKind: "extract_records",
          diagnosticCode: "antigravity_duplicate_conversation_db",
          severity: "info",
          sessionRef: current.draft.id,
        },
      ),
    );
  }
}

function selectAntigravityTargetInputs(inputs: Map<string, SessionBuildInput>, refs: readonly string[]): Map<string, SessionBuildInput> {
  const selected = new Set([...inputs.keys()].filter(id => refs.some(ref => targetRefMatchesSession(ref, id))));
  // Reconcile shared summary metadata before narrowing an explicitly recorded
  // session family. File-local filtering can discard a child's title first.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, input] of inputs) {
      if (selected.has(id)) continue;
      if (input.fragments.some(fragment => fragment.fragment_kind === "session_relation" &&
        typeof fragment.payload.parent_uuid === "string" && selected.has(`sess:antigravity:${fragment.payload.parent_uuid}`))) {
        selected.add(id);
        changed = true;
      }
    }
  }
  return new Map([...inputs].filter(([id]) => selected.has(id)));
}

function suppressOverlappingAntigravityConversation(session: SessionBuildInput): void {
  if (session.draft.source_platform !== "antigravity" || !hasAntigravitySqliteConversation(session)) return;
  const legacyBlobs = new Set(session.blobs.filter(blob => !isAntigravityConversationDatabase(blob.origin_path)).map(blob => blob.id));
  const legacyRecords = new Set(session.records.filter(record => legacyBlobs.has(record.blob_id)).map(record => record.id));
  // Offline descriptions are recovered prompts. With native conversation evidence
  // present, retain them as source context while the SQLite steps own user turns.
  for (const fragment of session.fragments) {
    if (legacyRecords.has(fragment.record_id) && fragment.fragment_kind === "text" && fragment.payload.actor_kind === "user") {
      fragment.payload = { ...fragment.payload, actor_kind: "system", origin_kind: "source_instruction", display_policy: "collapse" };
    }
  }
  const legacyFragments = new Set(session.fragments.filter(fragment => legacyRecords.has(fragment.record_id)).map(fragment => fragment.id));
  for (const atom of session.atoms) {
    if (atom.actor_kind === "user" && atom.fragment_refs.some(ref => legacyFragments.has(ref))) {
      atom.actor_kind = "system";
      atom.origin_kind = "source_instruction";
      atom.display_policy = "collapse";
    }
  }
}

function sessionInputHasCursorTranscript(sessionInput: SessionBuildInput): boolean {
  return sessionInput.blobs.some((blob) => isCursorAgentTranscriptPath(blob.origin_path));
}

function sessionInputHasCursorComposer(sessionInput: SessionBuildInput): boolean {
  return sessionInput.blobs.some((blob) => path.basename(blob.origin_path) === "state.vscdb");
}

function isCursorAgentTranscriptPath(originPath: string): boolean {
  const normalized = originPath.replace(/\\/g, "/");
  return normalized.includes("/agent-transcripts/") && normalized.endsWith(".jsonl");
}

function suppressOverlappingCursorConversation(session: SessionBuildInput): void {
  if (session.draft.source_platform !== "cursor") {
    return;
  }
  collapseOverlappingCursorComposerConversations(session);
  const transcriptBlobIds = new Set(
    session.blobs.filter((blob) => isCursorAgentTranscriptPath(blob.origin_path)).map((blob) => blob.id),
  );
  const composerBlobIds = new Set(
    session.blobs.filter((blob) => path.basename(blob.origin_path) === "state.vscdb").map((blob) => blob.id),
  );
  const storeBlobIds = new Set(
    session.blobs
      .filter((blob) => {
        const normalized = blob.origin_path.replace(/\\/g, "/");
        return path.basename(blob.origin_path) === "store.db" && normalized.includes("/chats/");
      })
      .map((blob) => blob.id),
  );
  if (transcriptBlobIds.size > 0 && composerBlobIds.size > 0) {
    const transcriptCount = cursorUserRecordCount(session, transcriptBlobIds);
    const composerCount = cursorUserRecordCount(session, composerBlobIds);
    const dropBlobIds = composerCount >= transcriptCount ? transcriptBlobIds : composerBlobIds;
    dropCursorConversationRecords(session, dropBlobIds, { keepMeta: dropBlobIds === composerBlobIds });
    applyCursorComposerClockToTranscript(session);
  }
  if (storeBlobIds.size > 0) {
    const nonStoreBlobIds = new Set(
      session.blobs.filter((blob) => !storeBlobIds.has(blob.id)).map((blob) => blob.id),
    );
    const storeCount = cursorAuthoredUserRecordCount(session, storeBlobIds);
    const otherCount = cursorAuthoredUserRecordCount(session, nonStoreBlobIds);
    if (otherCount > 0 && otherCount >= storeCount) {
      dropCursorConversationRecords(session, storeBlobIds, { keepMeta: true });
    } else if (storeCount > otherCount && otherCount > 0) {
      dropCursorConversationRecords(session, nonStoreBlobIds, { keepMeta: true });
    }
  }
}


function hasGrokBotStoreConversation(session: SessionBuildInput): boolean {
  if (session.draft.source_platform !== "grok_bot") return false;
  const storeBlobIds = new Set(session.blobs.filter(blob => isGrokBotStorePath(blob.origin_path)).map(blob => blob.id));
  const storeRecordIds = new Set(session.records.filter(record => storeBlobIds.has(record.blob_id)).map(record => record.id));
  const storeFragmentIds = new Set(session.fragments.filter(fragment => storeRecordIds.has(fragment.record_id)).map(fragment => fragment.id));
  return session.atoms.some(atom => isConversationActivityAtom(atom) &&
    atom.fragment_refs.some(ref => storeFragmentIds.has(ref)));
}

function suppressOverlappingGrokBotConversation(session: SessionBuildInput): void {
  if (session.draft.source_platform !== "grok_bot") {
    return;
  }
  const storeBlobIds = new Set(
    session.blobs
      .filter((blob) => {
        const normalized = blob.origin_path.replace(/\\/g, "/");
        return path.basename(blob.origin_path) === "store.db" && normalized.includes("/agents/");
      })
      .map((blob) => blob.id),
  );
  const transcriptBlobIds = new Set(
    session.blobs
      .filter((blob) => {
        const normalized = blob.origin_path.replace(/\\/g, "/");
        return normalized.includes("/agent-transcripts/") && normalized.endsWith(".jsonl");
      })
      .map((blob) => blob.id),
  );
  if (storeBlobIds.size === 0 || transcriptBlobIds.size === 0 || !hasGrokBotStoreConversation(session)) {
    return;
  }
  // Prefer store.db when both shapes are present for the same agent session.
  dropCursorConversationRecords(session, transcriptBlobIds, { keepMeta: false });
}

function collapseOverlappingCursorComposerConversations(session: SessionBuildInput): void {
  const composerBlobs = session.blobs.filter((blob) => path.basename(blob.origin_path) === "state.vscdb");
  if (composerBlobs.length < 2) {
    return;
  }
  const winner = composerBlobs.reduce((currentWinner, blob) => {
    const count = cursorUserRecordCount(session, new Set([blob.id]));
    const winnerCount = cursorUserRecordCount(session, new Set([currentWinner.id]));
    return count > winnerCount ? blob : currentWinner;
  });
  const dropBlobIds = new Set(
    composerBlobs.filter((blob) => blob.id !== winner.id).map((blob) => blob.id),
  );
  if (dropBlobIds.size === 0) {
    return;
  }
  dropCursorConversationRecords(session, dropBlobIds, { keepMeta: true });
}

function dropCursorConversationRecords(
  session: SessionBuildInput,
  dropBlobIds: ReadonlySet<string>,
  options: { keepMeta: boolean },
): void {
  session.records = session.records.filter((record) => {
    if (!dropBlobIds.has(record.blob_id)) {
      return true;
    }
    return options.keepMeta && record.record_path_or_offset === "meta";
  });
  const keptRecordIds = new Set(session.records.map((record) => record.id));
  session.fragments = session.fragments.filter((fragment) => keptRecordIds.has(fragment.record_id));
  const keptFragmentIds = new Set(session.fragments.map((fragment) => fragment.id));
  session.atoms = session.atoms.filter((atom) => atom.fragment_refs.every((fragmentId) => keptFragmentIds.has(fragmentId)));
  const keptAtomIds = new Set(session.atoms.map((atom) => atom.id));
  session.edges = session.edges.filter((edge) => keptAtomIds.has(edge.from_atom_id) && keptAtomIds.has(edge.to_atom_id));
  recomputeSessionDraftTimesFromRecords(session);
}

function applyCursorComposerClockToTranscript(session: SessionBuildInput): void {
  const composerClock = readCursorComposerClock(session);
  if (!composerClock?.updatedAt && !composerClock?.createdAt) {
    return;
  }
  const transcriptRecords = session.records.filter((record) => {
    if (record.record_path_or_offset === "meta") {
      return false;
    }
    const blob = session.blobs.find((candidate) => candidate.id === record.blob_id);
    return Boolean(blob && isCursorAgentTranscriptPath(blob.origin_path));
  });
  if (transcriptRecords.length === 0) {
    return;
  }
  if (transcriptRecords.some((record) => rawRecordHasExplicitTimestamp(record))) {
    return;
  }
  const createdAt = composerClock.createdAt ?? composerClock.updatedAt;
  const updatedAt = composerClock.updatedAt ?? composerClock.createdAt;
  if (!createdAt || !updatedAt) {
    return;
  }
  assignObservedTimes(transcriptRecords, createdAt, updatedAt);
  const restampedByRecordId = new Map(transcriptRecords.map((record) => [record.id, record.observed_at]));
  for (const fragment of session.fragments) {
    const observedAt = restampedByRecordId.get(fragment.record_id);
    if (observedAt) {
      fragment.time_key = observedAt;
    }
  }
  for (const atom of session.atoms) {
    const fragment = session.fragments.find((candidate) => atom.fragment_refs.includes(candidate.id));
    const observedAt = fragment ? restampedByRecordId.get(fragment.record_id) : undefined;
    if (observedAt) {
      atom.time_key = observedAt;
    }
  }
  recomputeSessionDraftTimesFromRecords(session);
}

function readCursorComposerClock(session: SessionBuildInput): { createdAt?: string; updatedAt?: string } | undefined {
  for (const record of session.records) {
    if (record.record_path_or_offset !== "meta") {
      continue;
    }
    const blob = session.blobs.find((candidate) => candidate.id === record.blob_id);
    if (!blob || path.basename(blob.origin_path) !== "state.vscdb") {
      continue;
    }
    const parsed = safeJsonParse(record.raw_json);
    if (!isObject(parsed)) {
      continue;
    }
    const createdAt =
      coerceIso(parsed.createdAt) ??
      epochMillisToIso(asNumber(parsed.createdAt));
    const updatedAt =
      coerceIso(parsed.updatedAt) ??
      coerceIso(parsed.lastUpdatedAt) ??
      epochMillisToIso(asNumber(parsed.lastUpdatedAt)) ??
      epochMillisToIso(asNumber(parsed.updatedAt));
    if (createdAt || updatedAt) {
      return { createdAt, updatedAt };
    }
  }
  return undefined;
}

function rawRecordHasExplicitTimestamp(record: RawRecord): boolean {
  const parsed = safeJsonParse(record.raw_json);
  if (!isObject(parsed)) {
    return false;
  }
  return Boolean(
    coerceIso(parsed.timestamp) ??
      coerceIso(parsed.createdAt) ??
      coerceIso(parsed.updatedAt) ??
      epochMillisToIso(asNumber(parsed.timestamp)) ??
      epochMillisToIso(asNumber(parsed.createdAt)),
  );
}

function assignObservedTimes(records: RawRecord[], createdAt: string, updatedAt: string): void {
  if (records.length === 1) {
    records[0]!.observed_at = updatedAt;
    return;
  }
  const start = Date.parse(createdAt);
  const end = Date.parse(updatedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || records.length === 0) {
    for (const record of records) {
      record.observed_at = updatedAt;
    }
    return;
  }
  const span = Math.max(end - start, records.length - 1);
  records.forEach((record, index) => {
    const ratio = index / (records.length - 1);
    record.observed_at = new Date(start + Math.round(span * ratio)).toISOString();
  });
}

function recomputeSessionDraftTimesFromRecords(session: SessionBuildInput): void {
  const observedAt = session.records
    .map((record) => record.observed_at)
    .filter((value): value is string => Boolean(value));
  session.draft.created_at = observedAt.reduce<string | undefined>((current, value) => minIso(current, value), undefined);
  session.draft.updated_at = observedAt.reduce<string | undefined>((current, value) => maxIso(current, value), undefined);
}

function cursorUserRecordCount(session: SessionBuildInput, blobIds: ReadonlySet<string>): number {
  return session.records.filter((record) => {
    if (!blobIds.has(record.blob_id) || record.record_path_or_offset === "meta") {
      return false;
    }
    const parsed = safeJsonParse(record.raw_json);
    return isObject(parsed) && extractGenericRole(parsed) === "user";
  }).length;
}

function cursorAuthoredUserRecordCount(session: SessionBuildInput, blobIds: ReadonlySet<string>): number {
  return session.records.filter((record) => {
    if (!blobIds.has(record.blob_id) || record.record_path_or_offset === "meta") {
      return false;
    }
    const parsed = safeJsonParse(record.raw_json);
    if (!isObject(parsed) || extractGenericRole(parsed) !== "user") {
      return false;
    }
    const message = isObject(parsed.message) ? parsed.message : parsed;
    const text = extractGenericContentItems(message)
      .map((item) => asString(item.text) ?? asString(item.input_text) ?? asString(item.output_text) ?? "")
      .filter(Boolean)
      .join("\n");
    return splitUserText(text, { platform: "cursor" }).some((chunk) => chunk.originKind === "user_authored");
  }).length;
}

function mergePreviousFileEntry(
  sessionsById: Map<string, SessionBuildInput>,
  orphanBlobs: CapturedBlob[],
  sourceLossAudits: LossAuditRecord[],
  previousEntry: PreviousFileEntry,
  replacementTailBlob?: CapturedBlob,
): void {
  const blobReplacements = replacementTailBlob ? new Map([[replacementTailBlob.id, replacementTailBlob]]) : undefined;
  for (const sessionInput of previousEntry.sessionInputs) {
    mergeSessionBuildInput(sessionsById, blobReplacements ? replaceSessionInputBlobs(sessionInput, blobReplacements) : sessionInput);
  }
  orphanBlobs.push(...previousEntry.orphanBlobs.map((blob) => replaceBlob(blob, blobReplacements)));
  sourceLossAudits.push(...previousEntry.lossAudits);
}

function replaceSessionInputBlobs(
  sessionInput: SessionBuildInput,
  replacements: ReadonlyMap<string, CapturedBlob>,
): SessionBuildInput {
  return {
    ...sessionInput,
    blobs: sessionInput.blobs.map((blob) => replaceBlob(blob, replacements)),
  };
}

function replaceBlob(blob: CapturedBlob, replacements: ReadonlyMap<string, CapturedBlob> | undefined): CapturedBlob {
  const replacement = replacements?.get(blob.id);
  if (!replacement) {
    return blob;
  }
  return {
    ...blob,
    size_bytes: replacement.size_bytes,
    captured_at: replacement.captured_at,
    capture_run_id: replacement.capture_run_id,
    file_modified_at: replacement.file_modified_at,
    file_changed_at: replacement.file_changed_at,
    file_identity_stable: replacement.file_identity_stable,
  };
}

interface PreviousFileEntry {
  originPath: string;
  blobs: CapturedBlob[];
  tailBlob?: CapturedBlob;
  sessionInputs: SessionBuildInput[];
  orphanBlobs: CapturedBlob[];
  lossAudits: LossAuditRecord[];
}

function backfillReusableSessionResumeFields(
  platform: SourcePlatform,
  filePath: string,
  draft: SessionDraft,
): SessionDraft {
  const sourceSessionId = draft.source_session_id ??
    extractSourceSessionIdFromCanonicalSessionId(platform, draft.id);
  const resume = isOrdinaryResumeEligibleSourceFile(platform, filePath, draft)
    ? buildSourceResumeCommand({
        platform,
        sourceSessionId,
        workingDirectory: draft.working_directory,
      })
    : undefined;
  return {
    ...draft,
    source_session_id: sourceSessionId,
    resume_command: draft.resume_command ?? resume?.command,
    resume_working_directory: draft.resume_working_directory ?? resume?.working_directory,
    resume_command_confidence: draft.resume_command_confidence ?? resume?.confidence,
  };
}

function hydrateDelegatedDraftFromFragments(
  platform: SourcePlatform,
  draft: SessionDraft,
  fragments: readonly SourceFragment[],
): SessionDraft {
  if (platform !== "codex") return draft;
  const sourceSessionId = draft.source_session_id ?? extractSourceSessionIdFromCanonicalSessionId(platform, draft.id);
  const childMeta = fragments.find((fragment) =>
    fragment.fragment_kind === "session_meta" &&
    fragment.payload.id === sourceSessionId
  );
  const source = isObject(childMeta?.payload.source) ? childMeta.payload.source : undefined;
  const subagent = isObject(source?.subagent) ? source.subagent : undefined;
  const threadSpawn = isObject(subagent?.thread_spawn) ? subagent.thread_spawn : undefined;
  const isSubagent =
    Boolean(threadSpawn) ||
    Boolean(subagent) ||
    asString(childMeta?.payload.thread_source) === "subagent";
  if (!isSubagent) return draft;
  const explicitParentSessionId =
    asString(threadSpawn?.parent_thread_id) ??
    asString(childMeta?.payload.parent_thread_id);
  const agentNickname =
    asString(threadSpawn?.agent_nickname) ??
    asString(childMeta?.payload.agent_nickname) ??
    asString(subagent?.other);
  const agentPath = asString(threadSpawn?.agent_path) ?? asString(childMeta?.payload.agent_path);
  const agentKey = agentPath ?? agentNickname;
  const relation = explicitParentSessionId
    ? fragments.find((fragment) =>
        fragment.fragment_kind === "session_relation" &&
        fragment.payload.parent_uuid === explicitParentSessionId &&
        fragment.payload.child_session_id === sourceSessionId
      )
    : undefined;
  if (!explicitParentSessionId && !agentKey) return draft;
  return {
    ...draft,
    delegated_parent_session_id: explicitParentSessionId ?? draft.delegated_parent_session_id,
    delegated_history_start_ordinal:
      typeof childMeta?.payload.subagent_history_start_ordinal === "number"
        ? childMeta.payload.subagent_history_start_ordinal
        : draft.delegated_history_start_ordinal,
    delegated_agent_key:
      (typeof relation?.payload.agent_id === "string" ? relation.payload.agent_id : undefined) ??
      agentKey ??
      draft.delegated_agent_key,
    execution_role: "subagent",
    agent_name: draft.agent_name ?? agentKey,
    title: draft.title ?? agentNickname,
    resume_command: undefined,
    resume_working_directory: undefined,
    resume_command_confidence: undefined,
  };
}

interface PreviousSourceIndex {
  byOriginPath: Map<string, PreviousFileEntry>;
  metadataOnly: boolean;
}

function buildPreviousSourceIndex(
  previousPayload: SourceSyncPayload | undefined,
  sourceFormatProfile: SourceFormatProfile,
): PreviousSourceIndex | undefined {
  if (!previousPayload || !isIncrementalJsonlPlatform(previousPayload.source.platform)) {
    return undefined;
  }
  if (!previousPayloadMatchesProfile(previousPayload, sourceFormatProfile)) {
    return undefined;
  }

  const sessionsById = new Map(previousPayload.sessions.map((session) => [session.id, session]));
  const recordsByBlobId = groupBy(previousPayload.records, (record) => record.blob_id);
  const fragmentsByRecordId = groupBy(previousPayload.fragments, (fragment) => fragment.record_id);
  const atomsByFragmentId = new Map<string, ConversationAtom[]>();
  for (const atom of previousPayload.atoms) {
    for (const fragmentRef of atom.fragment_refs) {
      pushGrouped(atomsByFragmentId, fragmentRef, atom);
    }
  }
  const edgesByAtomId = new Map<string, AtomEdge[]>();
  for (const edge of previousPayload.edges) {
    pushGrouped(edgesByAtomId, edge.from_atom_id, edge);
    pushGrouped(edgesByAtomId, edge.to_atom_id, edge);
  }
  const lossAuditsByBlobRef = groupPresent(previousPayload.loss_audits, (audit) => audit.blob_ref);
  const lossAuditsByRecordRef = groupPresent(previousPayload.loss_audits, (audit) => audit.record_ref);
  const lossAuditsByFragmentRef = groupPresent(previousPayload.loss_audits, (audit) => audit.fragment_ref);
  const lossAuditsByAtomRef = groupPresent(previousPayload.loss_audits, (audit) => audit.atom_ref);
  const blobsByOriginPath = groupBy(previousPayload.blobs, (blob) => path.normalize(blob.origin_path));

  const byOriginPath = new Map<string, PreviousFileEntry>();
  for (const [originPath, blobs] of blobsByOriginPath) {
    const fileRecords = blobs.flatMap((blob) => recordsByBlobId.get(blob.id) ?? []);
    const fileRecordIds = new Set(fileRecords.map((record) => record.id));
    const fileFragments = fileRecords.flatMap((record) => fragmentsByRecordId.get(record.id) ?? []);
    const fileFragmentIds = new Set(fileFragments.map((fragment) => fragment.id));
    const fileAtoms = dedupeById(fileFragments.flatMap((fragment) => atomsByFragmentId.get(fragment.id) ?? []));
    const fileAtomIds = new Set(fileAtoms.map((atom) => atom.id));
    const fileEdges = dedupeById(fileAtoms.flatMap((atom) => edgesByAtomId.get(atom.id) ?? []))
      .filter((edge) => fileAtomIds.has(edge.from_atom_id) && fileAtomIds.has(edge.to_atom_id));
    const fileLossAudits = dedupeById([
      ...blobs.flatMap((blob) => lossAuditsByBlobRef.get(blob.id) ?? []),
      ...fileRecords.flatMap((record) => lossAuditsByRecordRef.get(record.id) ?? []),
      ...fileFragments.flatMap((fragment) => lossAuditsByFragmentRef.get(fragment.id) ?? []),
      ...fileAtoms.flatMap((atom) => lossAuditsByAtomRef.get(atom.id) ?? []),
    ]);
    const sessionRefs = new Set(fileRecords.map((record) => record.session_ref));
    const sessionInputs: SessionBuildInput[] = [];
    const sessionLossAuditIds = new Set<string>();
    for (const sessionRef of sessionRefs) {
      const session = sessionsById.get(sessionRef);
      const records = fileRecords.filter((record) => record.session_ref === sessionRef);
      const recordIds = new Set(records.map((record) => record.id));
      const fragments = fileFragments.filter((fragment) => recordIds.has(fragment.record_id));
      const fragmentIds = new Set(fragments.map((fragment) => fragment.id));
      const atoms = fileAtoms.filter((atom) => atom.fragment_refs.some((fragmentRef) => fragmentIds.has(fragmentRef)));
      const atomIds = new Set(atoms.map((atom) => atom.id));
      const edges = fileEdges.filter((edge) => atomIds.has(edge.from_atom_id) || atomIds.has(edge.to_atom_id));
      const usedBlobIds = new Set(records.map((record) => record.blob_id));
      const sessionBlobs = blobs.filter((blob) => usedBlobIds.has(blob.id));
      const sessionLossAudits = dedupeById(fileLossAudits.filter((audit) =>
        audit.session_ref === sessionRef ||
        (audit.record_ref !== undefined && recordIds.has(audit.record_ref)) ||
        (audit.fragment_ref !== undefined && fragmentIds.has(audit.fragment_ref)) ||
        (audit.atom_ref !== undefined && atomIds.has(audit.atom_ref)) ||
        (audit.blob_ref !== undefined && usedBlobIds.has(audit.blob_ref)),
      ));
      for (const audit of sessionLossAudits) {
        sessionLossAuditIds.add(audit.id);
      }
      const draft = backfillReusableSessionResumeFields(
        previousPayload.source.platform,
        originPath,
        hydrateDelegatedDraftFromFragments(previousPayload.source.platform, {
          id: sessionRef,
          source_id: previousPayload.source.id,
          source_platform: previousPayload.source.platform,
          host_id: session?.host_id ?? previousPayload.source.host_id,
          title: session?.title,
          canonical_title: session?.canonical_title,
          created_at: minAtomTime(atoms) ?? session?.created_at,
          updated_at: maxAtomTime(atoms) ?? session?.updated_at,
          model: session?.model,
          working_directory: session?.working_directory,
          source_native_project_ref: session?.source_native_project_ref,
          source_session_id: session?.source_session_id,
          resume_command: session?.resume_command,
          resume_working_directory: session?.resume_working_directory,
          resume_command_confidence: session?.resume_command_confidence,
          execution_role: session?.execution_role,
          agent_name: session?.agent_name,
        }, fragments),
      );
      sessionInputs.push({
        draft,
        blobs: sessionBlobs,
        records,
        fragments,
        atoms,
        edges,
        loss_audits: sessionLossAudits,
      });
    }
    const recordBlobIds = new Set(fileRecords.map((record) => record.blob_id));
    byOriginPath.set(originPath, {
      originPath,
      blobs,
      tailBlob: selectTailBlob(blobs),
      sessionInputs,
      orphanBlobs: blobs.filter((blob) => !recordBlobIds.has(blob.id)),
      lossAudits: dedupeById(fileLossAudits.filter((audit) => !sessionLossAuditIds.has(audit.id))),
    });
  }

  return {
    byOriginPath,
    metadataOnly:
      previousPayload.records.length === 0 &&
      previousPayload.fragments.length === 0 &&
      previousPayload.atoms.length === 0 &&
      previousPayload.edges.length === 0 &&
      previousPayload.sessions.length === 0,
  };
}

function previousPayloadMatchesProfile(payload: SourceSyncPayload, sourceFormatProfile: SourceFormatProfile): boolean {
  return payload.stage_runs.some((stageRun) =>
    stageRun.parser_version === sourceFormatProfile.parser_version &&
    stageRun.source_format_profile_ids?.includes(sourceFormatProfile.id),
  );
}

function canReuseCapturedBlob(previousEntry: PreviousFileEntry, capturedBlob: CapturedBlob): boolean {
  return previousEntry.tailBlob?.size_bytes === capturedBlob.size_bytes &&
    previousEntry.tailBlob.checksum === capturedBlob.checksum &&
    (previousEntry.tailBlob?.content_max_timestamp === undefined ||
      previousEntry.tailBlob.content_max_timestamp === capturedBlob.content_max_timestamp);
}

function canReuseBlobFromStats(previousEntry: PreviousFileEntry, stats: { size: number; mtime: Date; ctime: Date }): boolean {
  return previousEntry.tailBlob?.size_bytes === stats.size &&
    previousEntry.tailBlob.file_modified_at === stats.mtime.toISOString() &&
    previousEntry.tailBlob.file_identity_stable === true &&
    previousEntry.tailBlob.file_changed_at !== undefined &&
    previousEntry.tailBlob.file_changed_at === stats.ctime.toISOString();
}

async function processAppendedJsonlBlob(
  source: SourceDefinition,
  sourceFormatProfile: SourceFormatProfile,
  filePath: string,
  capturedBlob: AnyCapturedBlobInput,
  previousEntry: PreviousFileEntry,
): Promise<AdapterBlobResult[] | undefined> {
  if (isPackedCodexRollout(source.platform, filePath) || !isIncrementalJsonlPlatform(source.platform) || previousEntry.sessionInputs.length !== 1 || !previousEntry.tailBlob) {
    return undefined;
  }
  const previousTail = previousEntry.tailBlob;
  if (
    capturedBlob.blob.size_bytes <= previousTail.size_bytes ||
    capturedBlob.blob.file_modified_at === previousTail.file_modified_at ||
    (capturedBlob.blob.content_max_timestamp !== undefined &&
      capturedBlob.blob.content_max_timestamp === previousTail.content_max_timestamp)
  ) {
    return undefined;
  }
  // Stage 3: streaming variant uses hashPrefix (incremental, no allocation)
  // + readSuffix instead of materializing the whole file. The CapturedBlobInput
  // path keeps the existing fileBuffer.subarray behavior.
  const isStreaming = capturedBlobIsStreaming(capturedBlob);
  let prefixSha1: string;
  let prefixLastByte: number | null;
  let appendedBuffer: Buffer;
  if (isStreaming) {
    const { sha1: hashed, lastByte } = await capturedBlob.hashPrefix(previousTail.size_bytes);
    prefixSha1 = hashed;
    prefixLastByte = lastByte;
    appendedBuffer = await capturedBlob.readSuffix(previousTail.size_bytes);
  } else if (capturedBlobHasFileBuffer(capturedBlob)) {
    const previousPrefix = capturedBlob.fileBuffer.subarray(0, previousTail.size_bytes);
    prefixSha1 = sha1(previousPrefix);
    prefixLastByte = previousPrefix.length > 0 ? previousPrefix[previousPrefix.length - 1]! : null;
    appendedBuffer = capturedBlob.fileBuffer.subarray(previousTail.size_bytes);
  } else {
    return undefined;
  }
  if (prefixSha1 !== previousTail.checksum) {
    return undefined;
  }
  if (!isJsonlAppendBoundaryStreaming(prefixLastByte, appendedBuffer)) {
    return undefined;
  }

  const previousInput = previousEntry.sessionInputs[0]!;
  if (hasPreviousJsonParseFailure(previousInput)) {
    return undefined;
  }
  const sessionId = previousInput.draft.id;
  const baseOrdinal = previousInput.records.reduce((max, record) => Math.max(max, record.ordinal), -1) + 1;
  const appendedRecords = collectJsonlRecordsFromText({
    text: appendedBuffer.toString("utf8"),
    sourceId: source.id,
    sessionId,
    blobId: capturedBlob.blob.id,
    baseOrdinal,
  });
  if (appendedRecords.length === 0) {
    return undefined;
  }

  const context = {
    source,
    hostId: capturedBlob.blob.host_id,
    filePath,
    profileId: sourceFormatProfile.id,
    sessionId,
    captureRunId: capturedBlob.blob.capture_run_id,
  };
  const draft: SessionDraft = {
    ...previousInput.draft,
    updated_at: undefined,
    source_session_id:
      previousInput.draft.source_session_id ??
      extractSourceSessionIdFromCanonicalSessionId(source.platform, sessionId),
  };
  Object.assign(draft, hydrateDelegatedDraftFromFragments(source.platform, draft, previousInput.fragments));
  const appendedFragments: SourceFragment[] = [];
  const appendedLossAudits: LossAuditRecord[] = [];
  for (const record of appendedRecords) {
    const parsed = parseRecord(context, record, draft);
    appendedFragments.push(...parsed.fragments);
    appendedLossAudits.push(...parsed.lossAudits);
  }

  const fragments = [...previousInput.fragments, ...appendedFragments];
  const atomized = atomizeFragments(source.id, sessionId, sourceFormatProfile.id, fragments);
  hydrateDraftFromAtoms(draft, atomized.atoms, capturedBlob.blob.file_modified_at);
  const backfilledDraft = backfillReusableSessionResumeFields(source.platform, filePath, draft);

  return [{
    draft: backfilledDraft,
    blobs: [...previousInput.blobs, capturedBlob.blob],
    records: [...previousInput.records, ...appendedRecords],
    fragments,
    atoms: atomized.atoms,
    edges: atomized.edges,
    loss_audits: [...previousInput.loss_audits, ...appendedLossAudits],
  }];
}

function isJsonlAppendBoundary(previousPrefix: Buffer, appendedBuffer: Buffer): boolean {
  if (previousPrefix.length === 0 || appendedBuffer.length === 0) {
    return true;
  }
  const previousLast = previousPrefix[previousPrefix.length - 1];
  const appendedFirst = appendedBuffer[0];
  return previousLast === 10 || previousLast === 13 || appendedFirst === 10 || appendedFirst === 13;
}

// Stage 3: streaming variant of isJsonlAppendBoundary. Takes the last byte of
// the prefix (returned by hashPrefix) plus the appended buffer; same newline
// semantics. null prefixLastByte covers the (theoretical) empty-prefix case.
function isJsonlAppendBoundaryStreaming(prefixLastByte: number | null, appendedBuffer: Buffer): boolean {
  if (prefixLastByte === null || appendedBuffer.length === 0) {
    return true;
  }
  const appendedFirst = appendedBuffer[0];
  return prefixLastByte === 10 || prefixLastByte === 13 || appendedFirst === 10 || appendedFirst === 13;
}

function collectJsonlRecordsFromText(input: {
  text: string;
  sourceId: string;
  sessionId: string;
  blobId: string;
  baseOrdinal: number;
}): RawRecord[] {
  const records: RawRecord[] = [];
  let start = 0;
  let ordinal = input.baseOrdinal;
  for (let index = 0; index <= input.text.length; index += 1) {
    const isEnd = index === input.text.length;
    const charCode = isEnd ? -1 : input.text.charCodeAt(index);
    if (!isEnd && charCode !== 10 && charCode !== 13) {
      continue;
    }
    const line = input.text.slice(start, index).trim();
    if (line) {
      records.push({
        id: stableId("record", input.sourceId, input.sessionId, input.blobId, String(ordinal), `${ordinal}`),
        source_id: input.sourceId,
        blob_id: input.blobId,
        session_ref: input.sessionId,
        ordinal,
        record_path_or_offset: `${ordinal}`,
        observed_at: nowIso(),
        parseable: true,
        raw_json: line,
      });
      ordinal += 1;
    }
    if (charCode === 13 && index + 1 < input.text.length && input.text.charCodeAt(index + 1) === 10) {
      index += 1;
    }
    start = index + 1;
  }
  return records;
}

function hasPreviousJsonParseFailure(previousInput: SessionBuildInput): boolean {
  return previousInput.loss_audits.some((audit) => audit.diagnostic_code === "record_json_parse_failed");
}

function minAtomTime(atoms: readonly ConversationAtom[]): string | undefined {
  return atoms.reduce<string | undefined>((current, atom) => minIso(current, atom.time_key), undefined);
}

function maxAtomTime(atoms: readonly ConversationAtom[]): string | undefined {
  return atoms.reduce<string | undefined>((current, atom) => maxIso(current, atom.time_key), undefined);
}

function groupBy<T>(items: readonly T[], keyFor: (item: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    pushGrouped(grouped, keyFor(item), item);
  }
  return grouped;
}

function groupPresent<T>(items: readonly T[], keyFor: (item: T) => string | undefined): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFor(item);
    if (key !== undefined) {
      pushGrouped(grouped, key, item);
    }
  }
  return grouped;
}

function pushGrouped<T>(grouped: Map<string, T[]>, key: string, item: T): void {
  const group = grouped.get(key) ?? [];
  group.push(item);
  grouped.set(key, group);
}

function parseChangedSinceMs(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const relative = value.trim().match(/^(\d+)(m|h|d|w)$/iu);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2]!.toLowerCase();
    const multiplier =
      unit === "m" ? 60 * 1000 :
      unit === "h" ? 60 * 60 * 1000 :
      unit === "d" ? 24 * 60 * 60 * 1000 :
      7 * 24 * 60 * 60 * 1000;
    return Date.now() - amount * multiplier;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

async function processCollectedSessions(
  interpretSession: InterpretParsedSession,
  sessionsById: ReadonlyMap<string, SessionBuildInput>,
  orphanBlobs: readonly CapturedBlob[],
  sourceLossAudits: readonly LossAuditRecord[],
  options: { safeMode: boolean; retainRawRecords?: boolean; onInterpretedSession?: (count: number) => void },
): Promise<ProcessingCoreResult> {
  const blobs: CapturedBlob[] = [];
  const records: RawRecord[] = [];
  const fragments: SourceFragment[] = [];
  const atoms: ConversationAtom[] = [];
  const edges: AtomEdge[] = [];
  const candidates: DerivedCandidate[] = [];
  const sessions: SessionProjection[] = [];
  const turns: UserTurnProjection[] = [];
  const contexts: TurnContextProjection[] = [];
  const askUserQuestionTurns: AskUserQuestionTurn[] = [];
  const lossAudits: LossAuditRecord[] = [];

  const claudeInputs = [...sessionsById.values()].filter(
    (sessionInput) => sessionInput.draft.source_platform === "claude_code",
  );
  if (claudeInputs.length > 0) {
    const removedFragmentIds = dedupeClaudeCodeTokenUsageFragments(
      claudeInputs.flatMap((sessionInput) => sessionInput.fragments),
    );
    if (removedFragmentIds.size > 0) {
      for (const sessionInput of claudeInputs) {
        sessionInput.fragments = sessionInput.fragments.filter((fragment) => !removedFragmentIds.has(fragment.id));
        const removedAtomIds = new Set(
          sessionInput.atoms
            .filter((atom) => atom.fragment_refs.some((fragmentId) => removedFragmentIds.has(fragmentId)))
            .map((atom) => atom.id),
        );
        sessionInput.atoms = sessionInput.atoms.filter((atom) => !removedAtomIds.has(atom.id));
        sessionInput.edges = sessionInput.edges.filter(
          (edge) => !removedAtomIds.has(edge.from_atom_id) && !removedAtomIds.has(edge.to_atom_id),
        );
      }
    }
  }

  const piSessionAtomsByFile = new Map<string, readonly ConversationAtom[]>();
  const piSessionBlobsByFile = new Map<string, readonly CapturedBlob[]>();
  for (const input of sessionsById.values()) {
    if (input.draft.source_platform !== "pi" && input.draft.source_platform !== "oh_my_pi") continue;
    for (const blob of input.blobs) {
      piSessionAtomsByFile.set(blob.origin_path, input.atoms);
      piSessionBlobsByFile.set(blob.origin_path, input.blobs);
    }
  }
  const resolvePiRelocatedFile = (
    ref: string,
    ownerBlobs: readonly CapturedBlob[],
  ): { target: string; atoms: readonly ConversationAtom[] } | undefined => {
    const direct = piSessionAtomsByFile.get(ref);
    if (direct) return { target: ref, atoms: direct };
    // Relocate copied native trees only for descendants of the parent's uniquely named artifact dir.
    const native = ref.replaceAll("\\", "/");
    for (const blob of ownerBlobs) {
      const parent = path.basename(blob.origin_path, ".jsonl");
      const marker = `/${parent}/`;
      const offset = native.lastIndexOf(marker);
      if (offset < 0) continue;
      const parts = native.slice(offset + marker.length).split("/");
      if (parts.includes("..")) continue;
      const candidate = path.join(path.dirname(blob.origin_path), parent, ...parts);
      const relocated = piSessionAtomsByFile.get(candidate);
      if (relocated) return { target: candidate, atoms: relocated };
    }
    return undefined;
  };
  const buildPiChildAtomMap = (sessionInput: SessionBuildInput): ReadonlyMap<string, readonly ConversationAtom[]> | undefined => {
    if ((sessionInput.draft.source_platform !== "pi" && sessionInput.draft.source_platform !== "oh_my_pi") || !piSessionAtomsByFile.size) {
      return undefined;
    }
    const resolved = new Map<string, readonly ConversationAtom[]>();
    const queue: Array<{ atoms: readonly ConversationAtom[]; blobs: readonly CapturedBlob[] }> = [
      { atoms: sessionInput.atoms, blobs: sessionInput.blobs },
    ];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const atom of current.atoms) {
        const refs = atom.payload.child_session_files;
        if (!Array.isArray(refs)) continue;
        for (const ref of refs) {
          if (typeof ref !== "string" || resolved.has(ref)) continue;
          const hit = resolvePiRelocatedFile(ref, current.blobs);
          if (!hit) continue;
          resolved.set(ref, hit.atoms);
          const childBlobs = piSessionBlobsByFile.get(hit.target);
          if (childBlobs) queue.push({ atoms: hit.atoms, blobs: childBlobs });
        }
      }
    }
    return resolved.size > 0 ? resolved : undefined;
  };
  reconcileAntigravitySessionUsage([...sessionsById.values()].filter(input => input.draft.source_platform === "antigravity"));
  for (const sessionInput of sessionsById.values()) {
    if (options.retainRawRecords === false) {
      sessionInput.records = sessionInput.records.map(record => record.raw_text_retained === false ? record : {
        ...record, raw_size_bytes: Buffer.byteLength(record.raw_json, "utf8"), raw_json: "", raw_text_retained: false,
      });
    }
    sessionInput.atoms.sort(compareTimeThenSeq);
    if (sessionInput.draft.source_platform === "antigravity" && !hasAntigravitySqliteConversation(sessionInput)) {
      sessionInput.atoms = collapseAntigravityUserTurnAtoms(sessionInput.atoms);
    }

    const gitProjectEvidence = options.safeMode
      ? undefined
      : await readGitProjectEvidence(sessionInput.draft.working_directory);
    const header = sessionInput.draft.source_platform === "codex"
      ? sessionInput.fragments.find(f => f.fragment_kind === "session_meta" && f.payload.id === sessionInput.draft.source_session_id)
      : undefined;
    const fork = asString(header?.payload.forked_from_id);
    const parent = fork && fork !== sessionInput.draft.source_session_id ? sessionsById.get(`sess:codex:${fork}`) : undefined;
    const interpreted = interpretSession({
      ...sessionInput,
      gitProjectEvidence,
      codexForkParentFragments: parent?.fragments,
      piSessionAtomsByFile: buildPiChildAtomMap(sessionInput),
    });

    blobs.push(...sessionInput.blobs);
    records.push(...sessionInput.records);
    fragments.push(...sessionInput.fragments);
    atoms.push(...sessionInput.atoms);
    edges.push(...interpreted.edges);
    candidates.push(...interpreted.candidates);
    turns.push(...interpreted.turns);
    contexts.push(...interpreted.contexts);
    if (interpreted.session) {
      sessions.push(interpreted.session);
      askUserQuestionTurns.push(...buildAskUserQuestionTurns(sessionInput.draft, sessionInput.atoms, sessionInput.edges));
    }
    lossAudits.push(...sessionInput.loss_audits);
    options.onInterpretedSession?.(sessions.length);
  }

  blobs.push(...orphanBlobs);
  lossAudits.push(...sourceLossAudits);

  return {
    blobs,
    records,
    fragments,
    atoms,
    edges,
    candidates,
    sessions,
    turns,
    contexts,
    askUserQuestionTurns,
    lossAudits,
  };
}

function emitProbeProgress(
  options: ProbeOptions,
  source: SourceDefinition,
  event: Omit<SourceProbeProgressEvent, "source_id" | "slot_id" | "platform" | "display_name">,
): void {
  options.on_progress?.({
    source_id: source.id,
    slot_id: source.slot_id,
    platform: source.platform,
    display_name: source.display_name,
    ...event,
  });
}

async function processPathBackedSqliteBlob(
  source: SourceDefinition,
  sourceFormatProfile: SourceFormatProfile,
  filePath: string,
  blob: CapturedBlob,
  targetSessionRefs?: readonly string[],
  budget?: SourceReadBudget,
  retainRawRecords = true,
  onSession?: (count: number) => void,
): Promise<AdapterBlobResult[]> {
  return (await tryProcessPathOpenedContainer(
    source,
    sourceFormatProfile,
    filePath,
    blob,
    Buffer.alloc(0),
    targetSessionRefs,
    budget,
    retainRawRecords,
    onSession,
  )) ?? [];
}

async function tryProcessPathOpenedContainer(
  source: SourceDefinition,
  sourceFormatProfile: SourceFormatProfile,
  filePath: string,
  blob: CapturedBlob,
  fileBuffer: Buffer,
  targetSessionRefs?: readonly string[],
  budget?: SourceReadBudget,
  retainRawRecords = true,
  onSession?: (count: number) => void,
  supplementalOptions?: import("../platforms/types.js").SupplementalSourceRootsOptions,
): Promise<AdapterBlobResult[] | undefined> {
  const blobId = blob.id;

  if (source.platform === "cursor" && path.basename(filePath) === "store.db") {
    const chatStoreSeed = await extractCursorChatStoreSeed(source.platform, filePath, blob.file_modified_at ?? nowIso(), {
      asString,
      asNumber,
      asArray,
      isObject,
      safeJsonParse,
      coerceIso,
      epochMillisToIso,
      nowIso,
      truncate,
      sha1,
      normalizeWorkspacePath,
      extractGenericSessionMetadata,
      extractGenericRole,
      extractGenericContentItems,
      extractTokenUsage,
      normalizeStopReason,
      extractRichTextText,
      collectConversationSeedsFromValue,
      firstDefinedNumber,
    }, budget);
    if (chatStoreSeed && (!targetSessionRefs?.length || targetSessionRefs.some((ref) =>
      targetRefMatchesSession(ref, chatStoreSeed.seed.sessionId),
    ))) {
      const records = chatStoreSeed.seed.records.map((record, ordinal) => ({
        id: stableId("record", source.id, chatStoreSeed.seed.sessionId, blobId, String(ordinal), record.pointer),
        source_id: source.id,
        blob_id: blobId,
        session_ref: chatStoreSeed.seed.sessionId,
        ordinal,
        record_path_or_offset: record.pointer,
        observed_at: record.observedAt ?? nowIso(),
        parseable: true,
        raw_json: record.rawJson,
      }));
      const initialLossAudits = chatStoreSeed.diagnostics.map((diagnostic) =>
        createLossAudit(source.id, blobId, "dropped_for_projection", diagnostic.detail, {
          stageKind: "extract_records",
          diagnosticCode: diagnostic.code,
          severity: diagnostic.severity,
          sessionRef: chatStoreSeed.seed.sessionId,
          blobRef: blobId,
          sourceFormatProfileId: sourceFormatProfile.id,
        }),
      );
      return [
        buildAdapterBlobResult(
          source,
          sourceFormatProfile,
          blob.host_id,
          filePath,
          blob.capture_run_id,
          blob,
          chatStoreSeed.seed.sessionId,
          records,
          {
            title: chatStoreSeed.seed.title,
            created_at: chatStoreSeed.seed.createdAt,
            updated_at: chatStoreSeed.seed.updatedAt,
            model: chatStoreSeed.seed.model,
            working_directory: chatStoreSeed.seed.workingDirectory,
            execution_role: chatStoreSeed.seed.executionRole,
            agent_name: chatStoreSeed.seed.agentName,
          },
          initialLossAudits,
        ),
      ];
    }
    return [];
  }

  const multiSessionSeeds = source.platform === "zcode"
    ? iterateZcodeSeeds(source, filePath, targetSessionRefs, budget, retainRawRecords)
    : await extractMultiSessionSeeds(source, filePath, fileBuffer, blobId, targetSessionRefs, budget, supplementalOptions);
  if (!multiSessionSeeds) {
    return undefined;
  }
  const results: AdapterBlobResult[] = [];
  for (const seed of multiSessionSeeds) {
    if (
      source.platform !== "antigravity" &&
      source.platform !== "oh_my_pi" &&
      source.platform !== "pi" &&
      source.platform !== "gemini" &&
      targetSessionRefs?.length &&
      !sourceFileHandlesSessionTargets(source.platform, filePath) &&
      !targetSessionRefs.some(ref => targetRefMatchesSession(ref, seed.sessionId))
    ) continue;
    results.push(
      buildAdapterBlobResult(
        source,
        sourceFormatProfile,
        blob.host_id,
        filePath,
        blob.capture_run_id,
        blob,
        seed.sessionId,
        seed.records.map((record, ordinal) => ({
          id: stableId("record", source.id, seed.sessionId, blobId, String(ordinal), record.pointer),
          source_id: source.id,
          blob_id: blobId,
          session_ref: seed.sessionId,
          ordinal,
          record_path_or_offset: record.pointer,
          observed_at: record.observedAt ?? nowIso(),
          parseable: true,
          raw_json: record.rawJson,
          ...(record.parsedValue ? { parsed_value: record.parsedValue, raw_size_bytes: record.rawSizeBytes,
            raw_text_retained: false } : {}),
        })),
        {
          title: seed.title,
          created_at: seed.createdAt,
          updated_at: seed.updatedAt,
          model: seed.model,
          working_directory: seed.workingDirectory,
          execution_role: seed.executionRole,
          agent_name: seed.agentName,
        },
        (seed.diagnostics ?? []).map(diagnostic => createLossAudit(source.id, blobId, "unknown_fragment", diagnostic.detail, {
          stageKind: "extract_records", diagnosticCode: diagnostic.code, severity: diagnostic.severity ?? "warning",
          sessionRef: seed.sessionId, blobRef: blobId, sourceFormatProfileId: sourceFormatProfile.id,
        })),
        retainRawRecords,
      ),
    );
    onSession?.(results.length);
  }
  return results;
}

async function processBlob(
  source: SourceDefinition,
  sourceFormatProfile: SourceFormatProfile,
  filePath: string,
  capturedBlob: CapturedBlobInput,
  targetSessionRefs?: readonly string[],
  budget?: SourceReadBudget,
  retainRawRecords = true,
  supplementalOptions?: import("../platforms/types.js").SupplementalSourceRootsOptions,
): Promise<AdapterBlobResult[]> {
  const { blob, fileBuffer } = capturedBlob;
  const pathOpened = await tryProcessPathOpenedContainer(
    source,
    sourceFormatProfile,
    filePath,
    blob,
    fileBuffer,
    targetSessionRefs,
    budget,
    retainRawRecords,
    undefined,
    supplementalOptions,
  );
  if (pathOpened) {
    return pathOpened;
  }

  const blobId = blob.id;
  const profileId = sourceFormatProfile.id;
  let decodedRoot: { value: unknown } | undefined;
  if (source.platform === "amp") {
    try { decodedRoot = { value: JSON.parse(fileBuffer.toString("utf8")) }; }
    catch { decodedRoot = { value: undefined }; }
  }
  const sessionId = deriveSessionId(source.platform, filePath, fileBuffer, decodedRoot);
  if (
    targetSessionRefs?.length &&
    source.platform !== "codex" &&
    !targetSessionRefs.some((ref) => targetRefMatchesSession(ref, sessionId)) &&
    !(source.platform === "openclaw" && isOpenClawCronRunFile(filePath))
  ) {
    return [];
  }
  const context = {
    source,
    hostId: blob.host_id,
    filePath,
    profileId,
    sessionId,
    captureRunId: blob.capture_run_id,
  };

  const records = await extractRecords(context, blobId, fileBuffer, retainRawRecords, decodedRoot, budget);
  const extractionLossAudits: LossAuditRecord[] = [];

  if (records.length === 0) {
    extractionLossAudits.push(
      createLossAudit(source.id, blobId, "dropped_for_projection", "Blob was captured but produced no raw records", {
        stageKind: "extract_records",
        diagnosticCode: "records_missing",
        severity: "error",
        sessionRef: sessionId,
        blobRef: blobId,
        sourceFormatProfileId: profileId,
      }),
    );
  }

  for (const record of records) {
    if (record.parseable) {
      continue;
    }
    extractionLossAudits.push(
      createLossAudit(source.id, record.id, "unknown_fragment", "Raw record could not be extracted into a parseable object", {
        stageKind: "extract_records",
        diagnosticCode: "record_unparseable",
        severity: "warning",
        sessionRef: sessionId,
        blobRef: blobId,
        recordRef: record.id,
        sourceFormatProfileId: profileId,
      }),
    );
  }

  return [
    buildAdapterBlobResult(
      source,
      sourceFormatProfile,
      blob.host_id,
      filePath,
      blob.capture_run_id,
      blob,
      sessionId,
      records,
      {},
      extractionLossAudits,
    ),
  ];
}

// Stage 3: streaming counterpart of processBlob for oversized incremental-JSONL
// files (codex/claude_code/factory_droid). Uses prefixReader to derive the
// session id from the head of the file, and streamingLineReader to parse
// records without materializing the whole file in memory.
//
// Only supports the incremental-JSONL branch of processBlob. Path-backed
// SQLite (zcode db.sqlite, cursor/antigravity state.vscdb and store.db) is
// captured from file identity (metadata-only) and opened by path via
// processPathBackedSqliteBlob instead of being hashed into memory.
// AMP root-JSON, Gemini, and other non-JSONL shapes still take the oversized skip.
async function processStreamingJsonlBlob(
  source: SourceDefinition,
  sourceFormatProfile: SourceFormatProfile,
  filePath: string,
  capturedBlob: StreamingCapturedBlobInput,
  options: ProbeOptions = {},
): Promise<AdapterBlobResult[]> {
  const { blob } = capturedBlob;
  const blobId = blob.id;
  const profileId = sourceFormatProfile.id;

  const packed = isPackedCodexRollout(source.platform, filePath);
  const readChunks = (admitBudget: boolean) => packed
    ? decodePackedRollout(capturedBlob.streamingLineReader(), {
        maxDecodedBytes: MAX_PACKED_CODEX_DECODED_BYTES,
        budget: admitBudget ? options.read_budget : undefined,
        unit: `${filePath}:zstd`,
      })
    : capturedBlob.streamingLineReader();
  let head: Buffer;
  try {
    if (packed) {
      head = Buffer.alloc(0);
      for await (const line of streamBoundedJsonlLines(readChunks(false), SESSION_METADATA_MAX_LINE_BYTES)) {
        if (line.oversized || line.buffer.toString("utf8").trim()) {
          if (!line.oversized) head = line.buffer;
          break;
        }
      }
    } else head = await capturedBlob.prefixReader(SESSION_METADATA_MAX_LINE_BYTES);
  } catch (error) {
    if (error instanceof CodexZstdUnsupportedError) {
      const sessionId = deriveSessionId(source.platform, filePath, Buffer.alloc(0));
      const builder = createAdapterBlobBuilder(source, sourceFormatProfile, blob.host_id, filePath,
        blob.capture_run_id, blob, sessionId, {}, [
          createLossAudit(source.id, blobId, "unknown_fragment", error.message, {
            stageKind: "extract_records",
            diagnosticCode: "codex_zstd_unsupported",
            severity: "warning",
            sessionRef: sessionId,
            blobRef: blobId,
            sourceFormatProfileId: profileId,
          }),
        ], options.retain_raw_records !== false);
      return [builder.finish()];
    }
    throw error;
  }
  const sessionId = deriveSessionId(source.platform, filePath, head);
  const builder = createAdapterBlobBuilder(source, sourceFormatProfile, blob.host_id, filePath,
    blob.capture_run_id, blob, sessionId, {}, [], options.retain_raw_records !== false);
  let parsedRecords = 0;

  const records = await collectJsonlRecordsStreaming(
    readChunks(true),
    {
      sourceId: source.id,
      blobId,
      sessionId,
    },
    {
      observedAt: nowIso(),
      transformRecord: record => {
        const retained = builder.append(record);
        if (++parsedRecords % 256 === 0) emitProbeProgress(options, source, {
          stage: "file_parse_progress", file_path: filePath, count: parsedRecords, count_unit: "records",
        });
        return retained;
      },
      admitLineBytes: packed || options.retain_raw_records === false
        ? bytes => options.read_budget?.admit(bytes, `${filePath}:JSONL record`)
        : undefined,
      sidecars:
        source.platform === "factory_droid"
          ? [
              {
                filePath: filePath.replace(/\.jsonl?$/u, ".settings.json"),
                pointer: "settings",
              },
            ]
          : undefined,
    },
    {
      createRecordId: (ordinal, pointer) =>
        stableId("record", source.id, sessionId, blobId, String(ordinal), pointer),
      pathExists,
      readTextFile: (targetPath) => readFile(targetPath, "utf8"),
      nowIso,
    },
  );

  const extractionLossAudits: LossAuditRecord[] = [];
  if (records.length === 0) {
    extractionLossAudits.push(
      createLossAudit(source.id, blobId, "dropped_for_projection", "Blob was captured but produced no raw records", {
        stageKind: "extract_records",
        diagnosticCode: "records_missing",
        severity: "error",
        sessionRef: sessionId,
        blobRef: blobId,
        sourceFormatProfileId: profileId,
      }),
    );
  }
  for (const record of records) {
    if (record.parseable) {
      continue;
    }
    extractionLossAudits.push(
      createLossAudit(source.id, record.id, "unknown_fragment", "Raw record could not be extracted into a parseable object", {
        stageKind: "extract_records",
        diagnosticCode: "record_unparseable",
        severity: "warning",
        sessionRef: sessionId,
        blobRef: blobId,
        recordRef: record.id,
        sourceFormatProfileId: profileId,
      }),
    );
  }

  const result = builder.finish();
  result.loss_audits.push(...extractionLossAudits);
  return [result];
}

function buildSyntheticSeedAdapterResult(
  source: SourceDefinition,
  sourceFormatProfile: SourceFormatProfile,
  hostId: string,
  captureRunId: string,
  originPath: string,
  seed: ExtractedSessionSeed,
): AdapterBlobResult {
  const serializedSeed = JSON.stringify(seed.records);
  const fileBuffer = Buffer.from(serializedSeed, "utf8");
  const checksum = sha1(fileBuffer);
  const capturedAt = nowIso();
  const blob: CapturedBlob = {
    id: stableId("blob", source.id, originPath, checksum),
    source_id: source.id,
    host_id: hostId,
    origin_path: originPath,
    checksum,
    size_bytes: fileBuffer.length,
    captured_at: capturedAt,
    capture_run_id: captureRunId,
    file_modified_at: seed.updatedAt ?? seed.createdAt ?? capturedAt,
  };

  const records = seed.records.map((record, ordinal) => ({
    id: stableId("record", source.id, seed.sessionId, blob.id, String(ordinal), record.pointer),
    source_id: source.id,
    blob_id: blob.id,
    session_ref: seed.sessionId,
    ordinal,
    record_path_or_offset: record.pointer,
    observed_at: record.observedAt ?? nowIso(),
    parseable: true,
    raw_json: record.rawJson,
  }));

  return buildAdapterBlobResult(
    source,
    sourceFormatProfile,
    hostId,
    originPath,
    captureRunId,
    blob,
    seed.sessionId,
    records,
    {
      title: seed.title,
      created_at: seed.createdAt,
      updated_at: seed.updatedAt,
      model: seed.model,
      working_directory: seed.workingDirectory,
      execution_role: seed.executionRole,
      agent_name: seed.agentName,
    },
  );
}
