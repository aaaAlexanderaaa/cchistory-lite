/**
 * Role: Per-blob decoding for buffered files, path-backed SQLite containers,
 * streaming/packed JSONL rollouts, and synthetic live seeds.
 * Out of scope: Source file discovery, incremental reuse, and session merging.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CapturedBlob, LossAuditRecord, SourceDefinition, SourceFormatProfile } from "@cchistory/domain";
import {
  CodexZstdUnsupportedError,
  MAX_PACKED_CODEX_DECODED_BYTES,
  decodePackedRollout,
  isPackedCodexRollout,
} from "../platforms/codex/packed-rollout.js";
import { extractCursorChatStoreSeed } from "../platforms/cursor/runtime.js";
import type { SupplementalSourceRootsOptions } from "../platforms/types.js";
import { collectJsonlRecordsStreaming } from "./jsonl-records.js";
import {
  extractGenericContentItems,
  extractGenericRole,
  extractGenericSessionMetadata,
  extractRichTextText,
} from "./parser-fragments.js";
import { collectConversationSeedsFromValue } from "./parser-seed-formats.js";
import { extractMultiSessionSeeds, iterateZcodeSeeds } from "./parser-seeds.js";
import { buildAdapterBlobResult, createAdapterBlobBuilder } from "./parser.js";
import {
  emitProbeProgress,
  isOpenClawCronRunFile,
  sourceFileHandlesSessionTargets,
  targetRefMatchesSession,
} from "./probe-targets.js";
import type { SourceReadBudget } from "./read-budget.js";
import { extractRecords } from "./record-extraction.js";
import { SESSION_METADATA_MAX_LINE_BYTES, streamBoundedJsonlLines } from "./session-grouping.js";
import type {
  AdapterBlobResult,
  CapturedBlobInput,
  ExtractedSessionSeed,
  ProbeOptions,
  StreamingCapturedBlobInput,
} from "./types.js";
import {
  appendAll,
  asArray,
  asNumber,
  asString,
  coerceIso,
  createLossAudit,
  deriveSessionId,
  epochMillisToIso,
  extractTokenUsage,
  firstDefinedNumber,
  isObject,
  normalizeStopReason,
  normalizeWorkspacePath,
  nowIso,
  pathExists,
  safeJsonParse,
  sha1,
  stableId,
  truncate,
} from "./utils.js";

export async function processPathBackedSqliteBlob(
  source: SourceDefinition,
  sourceFormatProfile: SourceFormatProfile,
  filePath: string,
  blob: CapturedBlob,
  targetSessionRefs?: readonly string[],
  budget?: SourceReadBudget,
  retainRawRecords = true,
  onSession?: (count: number) => void,
  allowedSummarySessionIds?: readonly string[],
): Promise<AdapterBlobResult[]> {
  return (
    (await tryProcessPathOpenedContainer(
      source,
      sourceFormatProfile,
      filePath,
      blob,
      Buffer.alloc(0),
      targetSessionRefs,
      budget,
      retainRawRecords,
      onSession,
      undefined,
      allowedSummarySessionIds,
    )) ?? []
  );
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
  supplementalOptions?: SupplementalSourceRootsOptions,
  allowedSummarySessionIds?: readonly string[],
): Promise<AdapterBlobResult[] | undefined> {
  const blobId = blob.id;

  if (source.platform === "cursor" && path.basename(filePath) === "store.db") {
    const chatStoreSeed = await extractCursorChatStoreSeed(
      source.platform,
      filePath,
      blob.file_modified_at ?? nowIso(),
      {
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
      },
      budget,
    );
    if (
      chatStoreSeed &&
      (!targetSessionRefs?.length ||
        targetSessionRefs.some((ref) => targetRefMatchesSession(ref, chatStoreSeed.seed.sessionId)))
    ) {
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

  const multiSessionSeeds =
    source.platform === "zcode"
      ? iterateZcodeSeeds(source, filePath, targetSessionRefs, budget, retainRawRecords)
      : await extractMultiSessionSeeds(
          source,
          filePath,
          fileBuffer,
          blobId,
          targetSessionRefs,
          budget,
          supplementalOptions,
          allowedSummarySessionIds,
        );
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
      source.platform !== "roo_code" &&
      targetSessionRefs?.length &&
      !sourceFileHandlesSessionTargets(source.platform, filePath) &&
      !targetSessionRefs.some((ref) => targetRefMatchesSession(ref, seed.sessionId))
    ) {
      continue;
    }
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
          ...(record.parsedValue
            ? { parsed_value: record.parsedValue, raw_size_bytes: record.rawSizeBytes, raw_text_retained: false }
            : {}),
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
        (seed.diagnostics ?? []).map((diagnostic) =>
          createLossAudit(source.id, blobId, "unknown_fragment", diagnostic.detail, {
            stageKind: "extract_records",
            diagnosticCode: diagnostic.code,
            severity: diagnostic.severity ?? "warning",
            sessionRef: seed.sessionId,
            blobRef: blobId,
            sourceFormatProfileId: sourceFormatProfile.id,
          }),
        ),
        retainRawRecords,
      ),
    );
    onSession?.(results.length);
  }
  return results;
}

export async function processBlob(
  source: SourceDefinition,
  sourceFormatProfile: SourceFormatProfile,
  filePath: string,
  capturedBlob: CapturedBlobInput,
  targetSessionRefs?: readonly string[],
  budget?: SourceReadBudget,
  retainRawRecords = true,
  supplementalOptions?: SupplementalSourceRootsOptions,
  allowedSummarySessionIds?: readonly string[],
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
    allowedSummarySessionIds,
  );
  if (pathOpened) {
    return pathOpened;
  }

  const blobId = blob.id;
  const profileId = sourceFormatProfile.id;
  let decodedRoot: { value: unknown } | undefined;
  if (source.platform === "amp") {
    try {
      decodedRoot = { value: JSON.parse(fileBuffer.toString("utf8")) };
    } catch {
      decodedRoot = { value: undefined };
    }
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
  const extractionLossAudits = collectRecordExtractionLossAudits(source.id, blobId, sessionId, profileId, records);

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
// files (codex/claude_code/factory_droid) and packed Codex `.jsonl.zst` rollouts.
export async function processStreamingJsonlBlob(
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
  const readChunks = (admitBudget: boolean) =>
    packed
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
    } else {
      head = await capturedBlob.prefixReader(SESSION_METADATA_MAX_LINE_BYTES);
    }
  } catch (error) {
    if (error instanceof CodexZstdUnsupportedError) {
      const sessionId = deriveSessionId(source.platform, filePath, Buffer.alloc(0));
      const builder = createAdapterBlobBuilder(
        source,
        sourceFormatProfile,
        blob.host_id,
        filePath,
        blob.capture_run_id,
        blob,
        sessionId,
        {},
        [
          createLossAudit(source.id, blobId, "unknown_fragment", error.message, {
            stageKind: "extract_records",
            diagnosticCode: "codex_zstd_unsupported",
            severity: "warning",
            sessionRef: sessionId,
            blobRef: blobId,
            sourceFormatProfileId: profileId,
          }),
        ],
        options.retain_raw_records !== false,
      );
      return [builder.finish()];
    }
    throw error;
  }
  const sessionId = deriveSessionId(source.platform, filePath, head);
  const builder = createAdapterBlobBuilder(
    source,
    sourceFormatProfile,
    blob.host_id,
    filePath,
    blob.capture_run_id,
    blob,
    sessionId,
    {},
    [],
    options.retain_raw_records !== false,
  );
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
      transformRecord: (record) => {
        const retained = builder.append(record);
        if (++parsedRecords % 256 === 0) {
          emitProbeProgress(options, source, {
            stage: "file_parse_progress",
            file_path: filePath,
            count: parsedRecords,
            count_unit: "records",
          });
        }
        return retained;
      },
      admitLineBytes:
        packed || options.retain_raw_records === false
          ? (bytes) => options.read_budget?.admit(bytes, `${filePath}:JSONL record`)
          : undefined,
      sidecars:
        source.platform === "factory_droid"
          ? [{ filePath: filePath.replace(/\.jsonl?$/u, ".settings.json"), pointer: "settings" }]
          : undefined,
    },
    {
      createRecordId: (ordinal, pointer) => stableId("record", source.id, sessionId, blobId, String(ordinal), pointer),
      pathExists,
      readTextFile: (targetPath) => readFile(targetPath, "utf8"),
      nowIso,
    },
  );

  const extractionLossAudits = collectRecordExtractionLossAudits(source.id, blobId, sessionId, profileId, records);
  const result = builder.finish();
  appendAll(result.loss_audits, extractionLossAudits);
  return [result];
}

function collectRecordExtractionLossAudits(
  sourceId: string,
  blobId: string,
  sessionId: string,
  profileId: string,
  records: ReadonlyArray<{ id: string; parseable: boolean }>,
): LossAuditRecord[] {
  const audits: LossAuditRecord[] = [];
  if (records.length === 0) {
    audits.push(
      createLossAudit(sourceId, blobId, "dropped_for_projection", "Blob was captured but produced no raw records", {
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
    if (record.parseable) continue;
    audits.push(
      createLossAudit(sourceId, record.id, "unknown_fragment", "Raw record could not be extracted into a parseable object", {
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
  return audits;
}
