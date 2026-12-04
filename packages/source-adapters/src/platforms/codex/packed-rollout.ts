/**
 * Role: Stream-decode Codex's native Zstandard rollout transport (including
 * concatenated multi-frame and skippable streams on Node 22) block-by-block in
 * O(N) time and bounded memory, enforcing cumulative decoded-byte caps and live
 * `SourceReadBudget` admission while keeping capture identity and offsets physical.
 */
import { Readable } from "node:stream";
import * as zlib from "node:zlib";
import type { SourcePlatform } from "@cchistory/domain";
import { SourceReadBudgetExceededError, type SourceReadBudget } from "../../core/read-budget.js";
import {
  ZSTD_FRAME_MAGIC,
  ZSTD_SKIPPABLE_MAGIC_MAX,
  ZSTD_SKIPPABLE_MAGIC_MIN,
} from "../../core/zstd-frames.js";

export const MAX_PACKED_CODEX_DECODED_BYTES = 256 * 1024 * 1024;

export class CodexZstdUnsupportedError extends Error {
  constructor() {
    super("Reading compressed Codex rollouts (.jsonl.zst) requires Node.js 22.15+ with native Zstandard support.");
    this.name = "CodexZstdUnsupportedError";
  }
}

export function isPackedCodexRollout(platform: SourcePlatform, file: string): boolean {
  return platform === "codex" && file.endsWith(".jsonl.zst");
}

class AsyncChunkReader {
  private readonly iter: AsyncIterator<Buffer>;
  private readonly queue: Buffer[] = [];
  private headOffset = 0;
  private buffered = 0;
  private ended = false;

  constructor(input: AsyncIterable<Buffer>) {
    this.iter = input[Symbol.asyncIterator]();
  }

  private async pull(): Promise<boolean> {
    if (this.ended) return false;
    while (true) {
      const next = await this.iter.next();
      if (next.done) {
        this.ended = true;
        return false;
      }
      const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      if (buf.byteLength === 0) continue;
      this.queue.push(buf);
      this.buffered += buf.byteLength;
      return true;
    }
  }

  async ensure(bytes: number): Promise<boolean> {
    while (this.buffered < bytes) {
      if (!(await this.pull())) return false;
    }
    return true;
  }

  get available(): number {
    return this.buffered;
  }

  /** Read exactly `bytes` into one contiguous Buffer (used only for small 1..18-byte headers). */
  async readHeader(bytes: number): Promise<Buffer | undefined> {
    if (!(await this.ensure(bytes))) return undefined;
    if (bytes === 0) return Buffer.alloc(0);
    const first = this.queue[0]!;
    if (first.byteLength - this.headOffset >= bytes) {
      const slice = first.subarray(this.headOffset, this.headOffset + bytes);
      this.advance(bytes);
      return slice;
    }
    const out = Buffer.allocUnsafe(bytes);
    let written = 0;
    while (written < bytes) {
      const head = this.queue[0]!;
      const avail = head.byteLength - this.headOffset;
      const take = Math.min(avail, bytes - written);
      head.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.advance(take);
    }
    return out;
  }

  /** Stream `bytes` as zero-copy slices without reallocating or copying O(N^2) buffers. */
  async *streamExact(bytes: number): AsyncGenerator<Buffer> {
    let remaining = bytes;
    while (remaining > 0) {
      if (this.buffered === 0 && !(await this.pull())) {
        throw new Error("Truncated Zstandard frame body.");
      }
      const head = this.queue[0]!;
      const avail = head.byteLength - this.headOffset;
      const take = Math.min(avail, remaining);
      const slice = head.subarray(this.headOffset, this.headOffset + take);
      this.advance(take);
      remaining -= take;
      yield slice;
    }
  }

  async skip(bytes: number): Promise<void> {
    for await (const _slice of this.streamExact(bytes)) {
      // discard skippable frame body
    }
  }

  async close(): Promise<void> {
    this.queue.length = 0;
    this.buffered = 0;
    this.ended = true;
    if (typeof this.iter.return === "function") {
      try {
        await this.iter.return();
      } catch {
        // Ignore teardown errors on already-closed underlying streams.
      }
    }
  }

  private advance(count: number): void {
    this.buffered -= count;
    this.headOffset += count;
    const head = this.queue[0]!;
    if (this.headOffset >= head.byteLength) {
      this.queue.shift();
      this.headOffset = 0;
    }
  }
}

function writeAndDrain(
  decompressor: ReturnType<typeof zlib.createZstdDecompress>,
  chunk: Buffer,
  outQueue: Buffer[],
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onData = (data: Buffer | string) => {
      outQueue.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    };
    const cleanup = () => {
      decompressor.off("error", onError);
      decompressor.off("data", onData);
    };
    decompressor.on("error", onError);
    decompressor.on("data", onData);
    decompressor.write(chunk, (err) => {
      cleanup();
      if (err) reject(err);
      else resolve();
    });
  });
}

function endAndDrain(
  decompressor: ReturnType<typeof zlib.createZstdDecompress>,
  outQueue: Buffer[],
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onData = (data: Buffer | string) => {
      outQueue.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    };
    const onEnd = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      decompressor.off("error", onError);
      decompressor.off("data", onData);
      decompressor.off("end", onEnd);
    };
    decompressor.on("error", onError);
    decompressor.on("data", onData);
    decompressor.once("end", onEnd);
    decompressor.end();
  });
}

export function decodePackedRollout(
  input: AsyncIterable<Buffer>,
  options: { maxDecodedBytes?: number; budget?: SourceReadBudget; unit?: string } = {},
): Readable {
  if (typeof zlib.createZstdDecompress !== "function") {
    throw new CodexZstdUnsupportedError();
  }
  const budgetedMax = options.budget?.maximumUnitBytes?.();
  const baseMax = options.maxDecodedBytes ?? MAX_PACKED_CODEX_DECODED_BYTES;
  const maxDecodedBytes =
    typeof budgetedMax === "number" && Number.isFinite(budgetedMax) && budgetedMax > 0
      ? Math.min(baseMax, budgetedMax)
      : baseMax;
  const unit = options.unit ?? "codex:.jsonl.zst";

  async function* decodeFrames(): AsyncGenerator<Buffer> {
    const reader = new AsyncChunkReader(input);
    let decodedBytes = 0;

    const admitAndYield = function* (outQueue: Buffer[]): Generator<Buffer> {
      while (outQueue.length > 0) {
        const buf = outQueue.shift()!;
        decodedBytes += buf.byteLength;
        if (decodedBytes > maxDecodedBytes) {
          throw new SourceReadBudgetExceededError(unit, decodedBytes, maxDecodedBytes);
        }
        // Pass cumulative decoded bytes because live-runtime's SourceReadBudget.admit is stateless.
        options.budget?.admit(decodedBytes, unit);
        yield buf;
      }
    };

    try {
      while (true) {
        const magicBuf = await reader.readHeader(4);
        if (!magicBuf) {
          if (reader.available > 0) {
            throw new Error(`Truncated Zstandard frame magic in ${unit}.`);
          }
          return;
        }
        const magic = magicBuf.readUInt32LE(0);
        if (magic >= ZSTD_SKIPPABLE_MAGIC_MIN && magic <= ZSTD_SKIPPABLE_MAGIC_MAX) {
          const sizeBuf = await reader.readHeader(4);
          if (!sizeBuf) throw new Error(`Truncated skippable Zstandard frame header in ${unit}.`);
          await reader.skip(sizeBuf.readUInt32LE(0));
          continue;
        }
        if (magic !== ZSTD_FRAME_MAGIC) {
          throw new Error(`Invalid Zstandard frame magic 0x${magic.toString(16)} in ${unit}.`);
        }

        const fhdBuf = await reader.readHeader(1);
        if (!fhdBuf) throw new Error(`Truncated Zstandard frame header descriptor in ${unit}.`);
        const fhd = fhdBuf[0]!;
        if ((fhd & 0x08) !== 0) {
          throw new Error(`Reserved bit set in Zstandard frame header in ${unit}.`);
        }
        const fcsFlag = (fhd >>> 6) & 3;
        const singleSegment = (fhd & 0x20) !== 0;
        const hasChecksum = (fhd & 0x04) !== 0;
        const dictFlag = fhd & 3;
        const extraLen =
          (!singleSegment ? 1 : 0) +
          (dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4) +
          (fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8);
        const extraBuf = await reader.readHeader(extraLen);
        if (!extraBuf) throw new Error(`Truncated Zstandard frame header in ${unit}.`);

        const decompressor = zlib.createZstdDecompress();
        const outQueue: Buffer[] = [];
        try {
          await writeAndDrain(decompressor, Buffer.concat([magicBuf, fhdBuf, extraBuf]), outQueue);
          yield* admitAndYield(outQueue);

          while (true) {
            const bhBuf = await reader.readHeader(3);
            if (!bhBuf) throw new Error(`Truncated Zstandard block header in ${unit}.`);
            const blockHeader = bhBuf[0]! | (bhBuf[1]! << 8) | (bhBuf[2]! << 16);
            const lastBlock = (blockHeader & 1) === 1;
            const blockType = (blockHeader >>> 1) & 3;
            const blockSize = blockHeader >>> 3;
            if (blockType === 3) {
              throw new Error(`Reserved Zstandard block type in ${unit}.`);
            }
            await writeAndDrain(decompressor, bhBuf, outQueue);
            const payloadLen = blockType === 1 ? 1 : blockSize;
            for await (const slice of reader.streamExact(payloadLen)) {
              await writeAndDrain(decompressor, slice, outQueue);
              yield* admitAndYield(outQueue);
            }
            if (lastBlock) break;
          }

          if (hasChecksum) {
            const checksumBuf = await reader.readHeader(4);
            if (!checksumBuf) throw new Error(`Truncated Zstandard content checksum in ${unit}.`);
            await writeAndDrain(decompressor, checksumBuf, outQueue);
          }

          await endAndDrain(decompressor, outQueue);
          yield* admitAndYield(outQueue);
        } finally {
          decompressor.destroy();
        }
      }
    } finally {
      await reader.close();
    }
  }

  return Readable.from(decodeFrames());
}
