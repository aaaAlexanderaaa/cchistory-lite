/**
 * Role: Locate exact RFC 8878 byte spans of Zstandard and skippable frames so
 * concatenated multi-frame streams decode completely on Node 22 (whose built-in
 * `node:zlib` Zstd decoder stops after the first frame).
 */

export const ZSTD_FRAME_MAGIC = 0xfd2fb528;
export const ZSTD_SKIPPABLE_MAGIC_MIN = 0x184d2a50;
export const ZSTD_SKIPPABLE_MAGIC_MAX = 0x184d2a5f;

export type ZstdFrameScanResult =
  | { kind: "frame"; start: number; end: number }
  | { kind: "skippable"; start: number; end: number }
  | { kind: "truncated" | "invalid"; reason: string };

export function scanNextZstdFrame(buffer: Buffer, offset: number): ZstdFrameScanResult {
  if (offset + 4 > buffer.length) {
    return { kind: "truncated", reason: "incomplete Zstandard frame magic" };
  }
  const magic = buffer.readUInt32LE(offset);
  if (magic >= ZSTD_SKIPPABLE_MAGIC_MIN && magic <= ZSTD_SKIPPABLE_MAGIC_MAX) {
    if (offset + 8 > buffer.length) {
      return { kind: "truncated", reason: "incomplete skippable frame header" };
    }
    const frameSize = buffer.readUInt32LE(offset + 4);
    const end = offset + 8 + frameSize;
    if (end > buffer.length) {
      return { kind: "truncated", reason: "incomplete skippable frame body" };
    }
    return { kind: "skippable", start: offset, end };
  }
  if (magic !== ZSTD_FRAME_MAGIC) {
    return { kind: "invalid", reason: `unexpected Zstandard frame magic 0x${magic.toString(16)}` };
  }
  if (offset + 5 > buffer.length) {
    return { kind: "truncated", reason: "incomplete Zstandard frame header descriptor" };
  }
  let pos = offset + 4;
  const fhd = buffer[pos++]!;
  const fcsFlag = (fhd >>> 6) & 3;
  const singleSegment = (fhd & 0x20) !== 0;
  if ((fhd & 0x08) !== 0) {
    return { kind: "invalid", reason: "reserved bit set in Zstandard frame header" };
  }
  const hasChecksum = (fhd & 0x04) !== 0;
  const dictFlag = fhd & 3;
  if (!singleSegment) {
    pos += 1;
  }
  pos += dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4;
  pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  if (pos > buffer.length) {
    return { kind: "truncated", reason: "incomplete Zstandard frame header" };
  }
  while (true) {
    if (pos + 3 > buffer.length) {
      return { kind: "truncated", reason: "incomplete Zstandard block header" };
    }
    const blockHeader = buffer[pos]! | (buffer[pos + 1]! << 8) | (buffer[pos + 2]! << 16);
    pos += 3;
    const lastBlock = (blockHeader & 1) === 1;
    const blockType = (blockHeader >>> 1) & 3;
    const blockSize = blockHeader >>> 3;
    if (blockType === 3) {
      return { kind: "invalid", reason: "reserved Zstandard block type" };
    }
    pos += blockType === 1 ? 1 : blockSize;
    if (pos > buffer.length) {
      return { kind: "truncated", reason: "incomplete Zstandard block payload" };
    }
    if (lastBlock) {
      break;
    }
  }
  if (hasChecksum) {
    pos += 4;
    if (pos > buffer.length) {
      return { kind: "truncated", reason: "incomplete Zstandard content checksum" };
    }
  }
  return { kind: "frame", start: offset, end: pos };
}
