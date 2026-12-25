/**
 * Role: Streaming source probe generator across sources, file discovery,
 * store-first superseding (OpenCode SQLite / Grok Bot store), and Antigravity
 * live trajectory collection.
 * Out of scope: Payload materialization and canonical session interpretation.
 */
import os from "node:os";
import path from "node:path";
import type { CapturedBlob, Host, SourceDefinition, SourceFormatProfile, SourceStatus } from "@cchistory/domain";
import { deriveHostId } from "@cchistory/domain";
import { isAntigravityConversationDatabase } from "../platforms/antigravity.js";
import { extractAntigravityLiveSeeds } from "../platforms/antigravity/live.js";
import { clearCursorWorkspaceIndexCache } from "../platforms/cursor/runtime.js";
import { isGrokBotStorePath, isGrokBotTranscriptPath, parseGrokBotAgentIdFromPath } from "../platforms/grok-bot.js";
import { getPlatformAdapter } from "../platforms/registry.js";
import type { SupplementalSourceRootsOptions } from "../platforms/types.js";
import { getDefaultSources, resolveSourceFormatProfile } from "./discovery.js";
import { buildAdapterBlobResult } from "./parser.js";
import { hasGrokBotStoreConversation } from "./probe-cursor-grok-overlap.js";
import { streamSingleFileInputs, type CollectedFile } from "./probe-file-stream.js";
import { buildPreviousSourceIndex, parseChangedSinceMs } from "./probe-incremental.js";
import { hasAntigravitySqliteConversation, mergeAdapterBlobResult } from "./probe-session-merge.js";
import { emitProbeProgress, isOpenCodeLegacySessionFile, selectTargetSourceFiles, targetRefMatchesSession } from "./probe-targets.js";
import type {
  AdapterBlobResult,
  ExtractedSessionSeed,
  ProbeOptions,
  SessionBuildInput,
  SourceProbeEvent,
  SourceProbeFileChunk,
} from "./types.js";
import { createLossAudit, inspectSourceFileInventory, nowIso, pathExists, sha1, stableId } from "./utils.js";

export function buildHost(): Host {
  const now = nowIso();
  return {
    id: deriveHostId(os.hostname()),
    hostname: os.hostname(),
    os: `${os.platform()} ${os.release()}`,
    first_seen: now,
    last_seen: now,
  };
}

/**
 * Streaming variant of runSourceProbe. Yields one event per file/per source,
 * letting consumers bound memory by processing each chunk and releasing it
 * before the next. Host is constructed internally and returned via the
 * generator's final value.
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
  const previousIndex = previousPayload?.records.some((record) => record.raw_text_retained === false)
    ? undefined
    : buildPreviousSourceIndex(previousPayload, sourceFormatProfile);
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
  const selectedFiles =
    options.source_file_paths?.[source.id] ?? options.source_file_paths?.[source.slot_id] ?? readPlan?.files;
  const supplementalOptions: SupplementalSourceRootsOptions = {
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
  const files =
    options.target_session_refs?.length && !selectedFiles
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
  const orderedFiles =
    source.platform === "opencode"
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
          lossAudits: [
            createLossAudit(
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
            ),
          ],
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
      yield {
        originPath: filePath,
        sessionInputs: [],
        orphanBlobs: [],
        lossAudits: [],
        trustedBytesByBlobId: new Map(),
        skipReason: "superseded",
      };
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
        for (const input of collected.sessionInputs) {
          if (hasAntigravitySqliteConversation(input)) {
            sqliteSessionIds.add(input.draft.id.replace(/^sess:antigravity:/u, ""));
          }
        }
      }
      if (source.platform === "opencode" && path.basename(filePath) === "opencode.db") {
        for (const input of collected.sessionInputs) {
          // A metadata-only session row (partial/interrupted migration) must not
          // suppress a complete legacy JSON copy of the same native session.
          const hasConversation = input.atoms.some(
            (atom) => atom.content_kind === "text" || atom.content_kind === "tool_call" || atom.content_kind === "tool_result",
          );
          if (!hasConversation) continue;
          const nativeSessionId = input.draft.source_session_id ?? input.draft.id.replace(/^sess:opencode:/u, "");
          if (nativeSessionId) opencodeSqliteSessionIds.add(nativeSessionId);
        }
      }
      yield collected;
    }
  }
  if (remainingFileLimit !== undefined) remainingFileLimit = Math.max(remainingFileLimit - files.length, 0);
  const allAntigravityTargetsResolvedFromSqlite =
    source.platform === "antigravity" &&
    Boolean(options.target_session_refs?.length) &&
    options.target_session_refs!.every((ref) =>
      [...sqliteSessionIds].some((id) => targetRefMatchesSession(ref, `sess:antigravity:${id}`, id)),
    );
  const excludeAntigravityIds = new Set<string>([
    ...sqliteSessionIds,
    ...(options.exclude_antigravity_cascade_ids ?? []),
  ]);
  if (
    source.platform === "antigravity" &&
    !options.safe_mode &&
    remainingFileLimit !== 0 &&
    !allAntigravityTargetsResolvedFromSqlite
  ) {
    emitProbeProgress(options, source, {
      stage: "live_probe_start",
      message: "Reading Antigravity live trajectory API",
    });
    const liveCollection = await extractAntigravityLiveSeeds(source.base_dir, {
      limit: remainingFileLimit,
      sessionRefs: options.target_session_refs,
      excludeCascadeIds: [...excludeAntigravityIds],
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

  return buildAdapterBlobResult(source, sourceFormatProfile, hostId, originPath, captureRunId, blob, seed.sessionId, records, {
    title: seed.title,
    created_at: seed.createdAt,
    updated_at: seed.updatedAt,
    model: seed.model,
    working_directory: seed.workingDirectory,
    execution_role: seed.executionRole,
    agent_name: seed.agentName,
  });
}
