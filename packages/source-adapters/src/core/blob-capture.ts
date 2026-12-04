/**
 * Role: Buffered and streaming source-blob capture, stat-stability verification,
 * and ordinary resume-eligibility checks for native history files.
 * Out of scope: Record extraction, fragment parsing, and canonical interpretation.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import type { SourceDefinition, SourcePlatform } from "@cchistory/domain";
import { isPackedCodexRollout } from "../platforms/codex/packed-rollout.js";
import { extractContentMaxTimestamp, isIncrementalJsonlPlatform } from "./jsonl-records.js";
import type { SourceReadBudget } from "./read-budget.js";
import type { CapturedBlobInput, SessionDraft, StreamingCapturedBlobInput } from "./types.js";
import { nowIso, sha1, stableId } from "./utils.js";

// Maximum backing block size for streaming reads. 4 MiB balances syscall
// overhead against heap pressure — at this size a 100 MiB file costs ~25
// read syscalls and the in-flight chunk is bounded.
const STREAMING_BACKING_BLOCK_BYTES = 4 * 1024 * 1024;

// Tail window retained during streaming capture so we can compute
// content_max_timestamp without re-reading the file. Matches the tailBytes
// default in extractContentMaxTimestamp.
const STREAMING_TAIL_RETENTION_BYTES = 64 * 1024;

export function isOrdinaryResumeEligibleSourceFile(
  platform: SourcePlatform,
  filePath: string,
  draft?: Pick<SessionDraft, "delegated_parent_session_id" | "delegated_agent_key">,
): boolean {
  if (draft?.delegated_parent_session_id || draft?.delegated_agent_key) {
    return false;
  }
  if (platform === "claude_code" && /(^|[\\/])subagents([\\/]|$)/u.test(filePath)) {
    return false;
  }
  return true;
}

export function fileIdentityFromStats(
  before: { size: number; mtimeMs: number; ctimeMs: number },
  after: { size: number; mtimeMs: number; ctimeMs: number },
  capturedByteLength?: number,
): boolean {
  return (
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs &&
    (capturedByteLength === undefined || capturedByteLength === after.size)
  );
}

export async function captureBlob(
  source: SourceDefinition,
  hostId: string,
  filePath: string,
  captureRunId: string,
  budget?: SourceReadBudget,
): Promise<CapturedBlobInput> {
  const handle = await fs.open(filePath, "r");
  const { beforeStats, afterStats, fileBuffer } = await (async () => {
    try {
      const beforeStats = await handle.stat();
      budget?.admit(beforeStats.size, filePath);
      const buffer = Buffer.alloc(beforeStats.size);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return { beforeStats, afterStats: await handle.stat(), fileBuffer: buffer.subarray(0, offset) };
    } finally {
      await handle.close();
    }
  })();
  const fileIdentityStable = fileIdentityFromStats(beforeStats, afterStats, fileBuffer.byteLength);
  const checksum = sha1(fileBuffer);
  const content_max_timestamp =
    !isPackedCodexRollout(source.platform, filePath) && isIncrementalJsonlPlatform(source.platform)
      ? extractContentMaxTimestamp(fileBuffer)
      : undefined;
  return {
    blob: {
      id: stableId("blob", source.id, filePath, checksum),
      source_id: source.id,
      host_id: hostId,
      origin_path: filePath,
      checksum,
      size_bytes: fileBuffer.byteLength,
      captured_at: nowIso(),
      capture_run_id: captureRunId,
      file_modified_at: afterStats.mtime.toISOString(),
      file_changed_at: fileIdentityStable ? afterStats.ctime.toISOString() : undefined,
      file_identity_stable: fileIdentityStable,
      content_max_timestamp,
    },
    fileBuffer,
  };
}

// Streaming variant of captureBlob for large JSONL files.
// Reads the file in STREAMING_BACKING_BLOCK_BYTES chunks, hashes incrementally,
// and retains only the last STREAMING_TAIL_RETENTION_BYTES for the watermark
// extraction. Returns a CapturedBlobInput without fileBuffer — downstream
// consumers must use streamingLineReader (for parsing) and prefixReader (for
// append detection) instead. The two helpers re-open the file on demand so
// the captured blob's memory cost stays bounded by the chunk size, not the
// file size.
export async function captureBlobStreaming(
  source: SourceDefinition,
  hostId: string,
  filePath: string,
  captureRunId: string,
  budget?: SourceReadBudget,
  incrementalAdmission = false,
): Promise<StreamingCapturedBlobInput> {
  const beforeStats = await fs.stat(filePath);
  const blockBytes = incrementalAdmission
    ? Math.max(1, Math.min(STREAMING_BACKING_BLOCK_BYTES, budget?.maximumUnitBytes?.() ?? STREAMING_BACKING_BLOCK_BYTES))
    : STREAMING_BACKING_BLOCK_BYTES;
  budget?.admit(incrementalAdmission ? Math.min(beforeStats.size, blockBytes) : beforeStats.size, filePath);
  const fileIdentityStableBefore = {
    size: beforeStats.size,
    mtimeMs: beforeStats.mtimeMs,
    ctimeMs: beforeStats.ctimeMs,
  };

  const handle = await fs.open(filePath, "r");
  let totalBytes = 0;
  let lineBytes = 0;
  let tail = Buffer.alloc(0);
  const hasher = createHash("sha1");
  try {
    const block = Buffer.alloc(blockBytes);
    while (totalBytes < beforeStats.size) {
      const { bytesRead } = await handle.read(block, 0, Math.min(block.length, beforeStats.size - totalBytes), null);
      if (bytesRead === 0) {
        break;
      }
      const slice = bytesRead === blockBytes ? block : block.subarray(0, bytesRead);
      if (incrementalAdmission && budget && !isPackedCodexRollout(source.platform, filePath)) {
        let start = 0;
        let nextLf = slice.indexOf(10);
        let nextCr = slice.indexOf(13);
        while (nextLf !== -1 || nextCr !== -1) {
          const index = nextCr === -1 ? nextLf : nextLf === -1 ? nextCr : Math.min(nextLf, nextCr);
          budget.admit(lineBytes + index - start, `${filePath}:JSONL record capture`);
          lineBytes = 0;
          start = index + 1;
          if (index === nextLf) nextLf = slice.indexOf(10, start);
          if (index === nextCr) nextCr = slice.indexOf(13, start);
        }
        lineBytes += slice.length - start;
        budget.admit(lineBytes, `${filePath}:JSONL record capture`);
      }
      hasher.update(slice);
      totalBytes += bytesRead;
      const suffix = slice.subarray(Math.max(0, slice.length - STREAMING_TAIL_RETENTION_BYTES));
      tail =
        suffix.length === STREAMING_TAIL_RETENTION_BYTES
          ? Buffer.from(suffix)
          : Buffer.concat([tail.subarray(Math.max(0, tail.length + suffix.length - STREAMING_TAIL_RETENTION_BYTES)), suffix]);
    }
  } finally {
    await handle.close();
  }

  const afterStats = await fs.stat(filePath);
  const fileIdentityStable = fileIdentityFromStats(fileIdentityStableBefore, afterStats, totalBytes);
  const checksum = hasher.digest("hex");
  const content_max_timestamp =
    !isPackedCodexRollout(source.platform, filePath) && isIncrementalJsonlPlatform(source.platform)
      ? extractContentMaxTimestamp(tail)
      : undefined;

  return {
    blob: {
      id: stableId("blob", source.id, filePath, checksum),
      source_id: source.id,
      host_id: hostId,
      origin_path: filePath,
      checksum,
      size_bytes: totalBytes,
      captured_at: nowIso(),
      capture_run_id: captureRunId,
      file_modified_at: afterStats.mtime.toISOString(),
      file_changed_at: fileIdentityStable ? afterStats.ctime.toISOString() : undefined,
      file_identity_stable: fileIdentityStable,
      content_max_timestamp,
    },
    streamingLineReader: async function* streamChunks(): AsyncGenerator<Buffer> {
      const fh = await fs.open(filePath, "r");
      try {
        let remaining = totalBytes;
        while (remaining > 0) {
          const block = Buffer.alloc(blockBytes);
          const { bytesRead } = await fh.read(block, 0, Math.min(block.length, remaining), null);
          if (bytesRead === 0) {
            break;
          }
          remaining -= bytesRead;
          yield bytesRead === blockBytes ? block : block.subarray(0, bytesRead);
        }
      } finally {
        await fh.close();
      }
    },
    prefixReader: async function readPrefix(bytes: number): Promise<Buffer> {
      if (bytes <= 0) {
        return Buffer.alloc(0);
      }
      const fh = await fs.open(filePath, "r");
      try {
        const block = Buffer.alloc(bytes);
        const { bytesRead } = await fh.read(block, 0, bytes, 0);
        return bytesRead === bytes ? block : block.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    },
    hashPrefix: async function hashPrefix(bytes: number): Promise<{ sha1: string; lastByte: number | null }> {
      if (bytes <= 0) {
        return { sha1: createHash("sha1").digest("hex"), lastByte: null };
      }
      const fh = await fs.open(filePath, "r");
      try {
        const hasher = createHash("sha1");
        let remaining = bytes;
        let lastByte: number | null = null;
        const block = Buffer.alloc(STREAMING_BACKING_BLOCK_BYTES);
        while (remaining > 0) {
          const toRead = Math.min(remaining, STREAMING_BACKING_BLOCK_BYTES);
          const { bytesRead } = await fh.read(block, 0, toRead, null);
          if (bytesRead === 0) {
            break;
          }
          hasher.update(block.subarray(0, bytesRead));
          lastByte = block[bytesRead - 1]!;
          remaining -= bytesRead;
        }
        return { sha1: hasher.digest("hex"), lastByte };
      } finally {
        await fh.close();
      }
    },
    readSuffix: async function readSuffix(offset: number): Promise<Buffer> {
      const fh = await fs.open(filePath, "r");
      try {
        const stats = await fh.stat();
        const length = Math.max(0, stats.size - offset);
        if (length === 0) {
          return Buffer.alloc(0);
        }
        const buf = Buffer.alloc(length);
        const { bytesRead } = await fh.read(buf, 0, length, offset);
        return bytesRead === length ? buf : buf.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    },
  };
}
