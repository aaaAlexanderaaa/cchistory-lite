/**
 * Role: Single-file capture, stat/checksum reuse, incremental JSONL append
 * handling, blob decoding dispatch, companion-evidence capture, and error recovery.
 * Out of scope: Source file enumeration, live APIs, and cross-session interpretation.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import type { CapturedBlob, Host, LossAuditRecord, SourceDefinition, SourceFormatProfile } from "@cchistory/domain";
import { isPackedCodexRollout } from "../platforms/codex/packed-rollout.js";
import type { getPlatformAdapter } from "../platforms/registry.js";
import type { SupplementalSourceRootsOptions } from "../platforms/types.js";
import { captureBlob, captureBlobStreaming } from "./blob-capture.js";
import { isIncrementalJsonlPlatform } from "./jsonl-records.js";
import { processBlob, processPathBackedSqliteBlob, processStreamingJsonlBlob } from "./probe-blobs.js";
import {
  canReuseBlobFromStats,
  canReuseCapturedBlob,
  mergePreviousFileEntry,
  processAppendedJsonlBlob,
  type PreviousSourceIndex,
} from "./probe-incremental.js";
import { mergeAdapterBlobResult } from "./probe-session-merge.js";
import {
  capturePathBackedBlob,
  capturedBlobHasFileBuffer,
  capturedBlobIsStreaming,
  emitProbeProgress,
  isPathBackedSqliteSourceFile,
  resultReferencesTargetSession,
  sourceFileHandlesSessionTargets,
  targetRefMatchesSession,
} from "./probe-targets.js";
import type { AnyCapturedBlobInput, ProbeOptions, SessionBuildInput, SourceProbeFileSkipReason } from "./types.js";
import { appendAll, createLossAudit, deriveSessionId, formatErrorMessage, pathExists, stableId } from "./utils.js";

const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;

export interface CollectedFile {
  originPath: string;
  sessionInputs: SessionBuildInput[];
  orphanBlobs: CapturedBlob[];
  lossAudits: LossAuditRecord[];
  trustedBytesByBlobId: Map<string, Buffer>;
  skipReason?: SourceProbeFileSkipReason;
  sizeBytes?: number;
  errorDetail?: string;
}

export async function* streamSingleFileInputs(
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
      (isOversized ||
        (options.retain_raw_records === false &&
          (sizeBytes > 8 * 1024 * 1024 || sizeBytes > (options.read_budget?.maximumUnitBytes?.() ?? Infinity)))) &&
      (isIncrementalJsonlPlatform(source.platform) || isPathBackedSqliteSourceFile(source.platform, filePath));
    // An explicit cap remains binding. Guarded whole-file readers already price
    // the actual allocation against live headroom; the fallback cap is not RAM capacity.
    const hasAllocationAdmission =
      options.max_file_bytes === undefined && options.read_budget?.maximumUnitBytes !== undefined;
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
          appendAll(fileSessionInputs, sessionsById.values());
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
            ? await captureBlobStreaming(
                source,
                host.id,
                filePath,
                captureRunId,
                options.read_budget,
                options.retain_raw_records === false,
              )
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
            appendAll(fileSessionInputs, sessionsById.values());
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
    const appendedResults =
      previousEntry && capturedBlob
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
    const supplementalOptions: SupplementalSourceRootsOptions = {
      explicitBaseDir: options.explicit_source_ids?.has(source.id),
      ...options.discovery_context,
      validateSupplementalRoot: options.validate_supplemental_root,
    };
    const adapterResults =
      appendedResults ??
      (capturedBlob
        ? capturedBlobHasFileBuffer(capturedBlob)
          ? await processBlob(
              source,
              sourceFormatProfile,
              filePath,
              capturedBlob,
              options.target_session_refs,
              options.read_budget,
              options.retain_raw_records !== false,
              supplementalOptions,
              options.allowed_summary_session_ids,
            )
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
                (count) =>
                  emitProbeProgress(options, source, {
                    stage: "file_parse_progress",
                    file_path: filePath,
                    count,
                    count_unit: "sessions",
                  }),
                options.allowed_summary_session_ids,
              )
        : []);
    const sessionsById = new Map<string, SessionBuildInput>();
    const targetedResults =
      source.platform !== "antigravity" &&
      options.target_session_refs?.length &&
      !sourceFileHandlesSessionTargets(source.platform, filePath)
        ? adapterResults.filter(
            (result) =>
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
      const companionPaths = readPlan?.companions[filePath] ?? (await adapter.getCompanionEvidencePaths(source.base_dir, filePath));
      for (const companionPath of companionPaths) {
        const normalizedCompanionPath = path.normalize(companionPath);
        if (capturedCompanionPaths.has(normalizedCompanionPath) || !(await pathExists(normalizedCompanionPath))) {
          continue;
        }

        capturedCompanionPaths.add(normalizedCompanionPath);
        try {
          const companionCaptured = await captureBlob(
            source,
            host.id,
            normalizedCompanionPath,
            captureRunId,
            options.read_budget,
          );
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
          sessionRef:
            capturedBlob && capturedBlobHasFileBuffer(capturedBlob)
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
