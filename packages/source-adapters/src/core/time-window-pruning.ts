/**
 * Role: Double-verified conservative lower-bound time-window archive pruning
 * for plain-text JSONL session files and Codex `.jsonl.zst` archives. A file is
 * prunable only when BOTH its filesystem mtime (including companions) AND its
 * independent content/index upper bound (parsed tail timestamp for `.jsonl`, or
 * Codex `state_*.sqlite` `threads.updated_at` for `.jsonl.zst`) are strictly
 * older than `activityAfterMs - TIME_WINDOW_PRUNE_SKEW_MS`.
 * Out of scope: Session family grouping, scan guards, and query filtering.
 */
import { open, stat } from "node:fs/promises";
import type { SourcePlatform } from "@cchistory/domain";
import { coerceIso, epochMillisToIso } from "./type-guards.js";

/**
 * 36-hour safety slack below `activityAfterMs`: absorbs maximum cross-timezone
 * offset differences (UTC-12 to UTC+14 = 26h), DST transitions, and moderate
 * host clock skew without needing caller pricing/timezone config before scan.
 */
export const TIME_WINDOW_PRUNE_SKEW_MS = 36 * 60 * 60 * 1_000;

/** Tail window read from candidate archived JSONL files to verify content timestamps. */
export const TIME_WINDOW_TAIL_READ_BYTES = 65_536;

/** Maximum number of trailing JSONL records inspected inside the tail window. */
export const TIME_WINDOW_TAIL_MAX_LINES = 8;

/**
 * Append-only JSONL platforms eligible for double-verified time-window pruning:
 * plain-text `.jsonl` files are verified against trailing line timestamps, while
 * packed Codex `.jsonl.zst` rollouts require an independent `state_*.sqlite`
 * `threads.updated_at` bound. Whole-file `.json`, SQLite containers, and
 * non-Codex compressed archives always fall back conservatively.
 */
export const TIME_WINDOW_PRUNE_JSONL_PLATFORMS: ReadonlySet<SourcePlatform> = new Set([
  "codex",
  "claude_code",
  "factory_droid",
  "openclaw",
  "kimi",
  "pi",
  "oh_my_pi",
  "cursor_agent",
  "codebuddy",
  "gemini",
]);

export type FileActivityPruneReason =
  | "pruned"
  | "unsupported_platform_or_format"
  | "missing_mtime"
  | "mtime_within_window"
  | "uncertain_tail"
  | "tail_within_window";

export interface FileActivityPruningResult {
  prunable: boolean;
  reason: FileActivityPruneReason;
  maxMtimeMs?: number;
  tailTimestampMs?: number;
}

export async function inspectFileActivityPruning(input: {
  platform: SourcePlatform;
  filePath: string;
  activityAfterMs: number;
  companionPaths?: readonly string[];
  codexStateUpdatedAtMs?: number;
}): Promise<FileActivityPruningResult> {
  const lowerPath = input.filePath.toLowerCase();
  const isPlainJsonl = lowerPath.endsWith(".jsonl");
  const isPackedCodex = input.platform === "codex" && lowerPath.endsWith(".jsonl.zst");
  if (
    !Number.isFinite(input.activityAfterMs) ||
    !TIME_WINDOW_PRUNE_JSONL_PLATFORMS.has(input.platform) ||
    (!isPlainJsonl && !isPackedCodex)
  ) {
    return { prunable: false, reason: "unsupported_platform_or_format" };
  }

  let primaryStats: Awaited<ReturnType<typeof stat>>;
  try {
    primaryStats = await stat(input.filePath);
  } catch {
    return { prunable: false, reason: "missing_mtime" };
  }
  if (!primaryStats.isFile() || primaryStats.size <= 0) {
    return { prunable: false, reason: "missing_mtime" };
  }

  let maxMtimeMs = primaryStats.mtimeMs;
  for (const companionPath of input.companionPaths ?? []) {
    try {
      const companionStats = await stat(companionPath);
      if (companionStats.mtimeMs > maxMtimeMs) maxMtimeMs = companionStats.mtimeMs;
    } catch {
      // Missing optional companion does not invalidate primary pruning.
    }
  }

  const cutoffMs = input.activityAfterMs - TIME_WINDOW_PRUNE_SKEW_MS;
  if (maxMtimeMs >= cutoffMs) {
    return { prunable: false, reason: "mtime_within_window", maxMtimeMs };
  }

  const tailTimestampMs = isPackedCodex
    ? input.codexStateUpdatedAtMs !== undefined && Number.isFinite(input.codexStateUpdatedAtMs)
      ? input.codexStateUpdatedAtMs
      : undefined
    : await readJsonlTailMaxTimestampMs(input.filePath, primaryStats.size);
  if (tailTimestampMs === undefined) {
    return { prunable: false, reason: "uncertain_tail", maxMtimeMs };
  }
  if (tailTimestampMs >= cutoffMs) {
    return { prunable: false, reason: "tail_within_window", maxMtimeMs, tailTimestampMs };
  }
  return { prunable: true, reason: "pruned", maxMtimeMs, tailTimestampMs };
}

async function readJsonlTailMaxTimestampMs(filePath: string, sizeBytes: number): Promise<number | undefined> {
  const readLength = Math.min(sizeBytes, TIME_WINDOW_TAIL_READ_BYTES);
  const offset = Math.max(0, sizeBytes - readLength);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const buffer = Buffer.allocUnsafe(readLength);
    let totalRead = 0;
    while (totalRead < readLength) {
      const { bytesRead } = await handle.read(buffer, totalRead, readLength - totalRead, offset + totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    if (totalRead === 0) return undefined;
    return extractTailMaxTimestampMs(buffer.subarray(0, totalRead), offset > 0);
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

function extractTailMaxTimestampMs(tailBuffer: Buffer, dropFirstPartialLine: boolean): number | undefined {
  let text = tailBuffer.toString("utf8");
  if (dropFirstPartialLine) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline === -1) return undefined;
    text = text.slice(firstNewline + 1);
  }
  const lines = text.split(/\r?\n/u);
  let bestMs: number | undefined;
  let parsedLines = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index]!.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    parsedLines += 1;
    const ms = extractRecordTimestampMs(parsed);
    if (ms !== undefined && (bestMs === undefined || ms > bestMs)) {
      bestMs = ms;
    }
    if (parsedLines >= TIME_WINDOW_TAIL_MAX_LINES) break;
  }
  return bestMs;
}

function extractRecordTimestampMs(record: unknown): number | undefined {
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
  const obj = record as Record<string, unknown>;
  const candidates: unknown[] = [
    obj.timestamp,
    obj.createdAt,
    obj.created_at,
    obj.ts,
    obj.time,
    obj.updatedAt,
    obj.updated_at,
  ];
  if (obj.message && typeof obj.message === "object" && !Array.isArray(obj.message)) {
    const msg = obj.message as Record<string, unknown>;
    candidates.push(msg.timestamp, msg.createdAt, msg.created_at);
  }
  if (obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)) {
    const payload = obj.payload as Record<string, unknown>;
    candidates.push(payload.timestamp, payload.createdAt, payload.created_at);
  }

  let best: number | undefined;
  for (const raw of candidates) {
    const ms = coerceTimestampMs(raw);
    if (ms !== undefined && (best === undefined || ms > best)) best = ms;
  }
  return best;
}

function coerceTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const iso = epochMillisToIso(raw);
    if (!iso) return undefined;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (typeof raw === "string" && raw.length > 0) {
    const iso = coerceIso(raw);
    if (!iso) return undefined;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}
