/** Decode the native Zstandard transport while keeping capture identity and offsets physical. */
import { pipeline, Readable } from "node:stream";
import * as zlib from "node:zlib";
import type { SourcePlatform } from "@cchistory/domain";

export function isPackedCodexRollout(platform: SourcePlatform, file: string): boolean {
  return platform === "codex" && file.endsWith(".jsonl.zst");
}

export function decodePackedRollout(input: AsyncIterable<Buffer>): Readable {
  if (!zlib.createZstdDecompress) throw new Error("Reading compressed Codex rollouts requires Node.js with Zstandard support.");
  const decoded = zlib.createZstdDecompress();
  // pipeline propagates source failure to the returned iterator, and tears
  // down both ends when header inspection stops after its first line.
  pipeline(Readable.from(input), decoded, () => {});
  return decoded;
}
