import { antigravityNativeId } from "../platforms/antigravity/profiles.js";
import { antigravityTranscriptId } from "../platforms/antigravity.js";
import { decodePackedRollout, isPackedCodexRollout } from "../platforms/codex/packed-rollout.js";
import { createReadStream } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { SourcePlatform } from "@cchistory/domain";
import { readRooTaskParentMetadataQuick } from "../platforms/cline-family/metadata.js";
import { inspectPiFamilyHeaderPrefix } from "../platforms/pi-family/reader.js";
import { deriveSessionId } from "./source-identity.js";
import { coerceIso } from "./type-guards.js";

export interface SourceFileLogicalSessionMetadata {
  sessionKey: string;
  sessionKeyState: "known" | "uncertain";
  workingDirectoryState: "known" | "absent" | "uncertain";
  workingDirectory?: string;
  relatedSessionRefs?: string[];
  forkParentKey?: string;
}

interface SessionMetadataWorkerResponse {
  index: number;
  metadata: SourceFileLogicalSessionMetadata;
}

type LogicalSessionWorkspaceMetadata =
  | { state: "known"; workingDirectory: string }
  | { state: "absent" | "uncertain" };

const CWD_FIELD = Buffer.from('"cwd"');
const TIMESTAMP_FIELD = Buffer.from('"timestamp"');
const TYPE_FIELD = Buffer.from('"type"');
const ID_FIELD = Buffer.from('"id"');
const SESSION_ID_FIELD = Buffer.from('"sessionId"');
export const SESSION_METADATA_MAX_LINE_BYTES = 1024 * 1024;
const JSON_SESSION_ID_PREFIX_BYTES = 64 * 1024;
const PATH_ONLY_LOGICAL_SESSION_PLATFORMS = new Set<SourcePlatform>([
  "factory_droid",
  "cursor_agent",
  "codebuddy",
  "kimi",
  "deepseek_harness",
  "grok",
  "accio",
  "openclaw",
  "cline",
]);

interface WorkspaceScanState {
  firstWorkingDirectory?: string;
  latest?: { workingDirectory: string; timeKey: string; seqNo: number };
  sawWorkspaceChange: boolean;
  allSignalTimesValid: boolean;
  uncertain: boolean;
}

/**
 * Resolve the same logical session identity used by the canonical parser while
 * reading only the first non-empty JSONL record. This lets ephemeral consumers
 * assemble all files for one session before projection without retaining an
 * entire source payload in memory.
 */
export async function deriveSourceFileLogicalSessionKey(
  platform: SourcePlatform,
  filePath: string,
): Promise<string> {
  if (PATH_ONLY_LOGICAL_SESSION_PLATFORMS.has(platform) || platform === "roo_code") {
    return deriveSessionId(platform, filePath, Buffer.alloc(0));
  }
  if (platform === "antigravity") {
    const transcript = antigravityTranscriptId(filePath);
    if (transcript) return `sess:${platform}:${antigravityNativeId(filePath, transcript)}`;
    const basename = path.basename(filePath);
    if (basename === "task.md" || /^Conversation_.*_History\.md$/u.test(basename)) {
      return `sess:${platform}:${antigravityNativeId(filePath, path.basename(path.dirname(filePath)))}`;
    }
  }
  if (platform === "amp" || (platform === "gemini" && !filePath.endsWith(".jsonl"))) {
    return (await inspectPrefixJsonSessionKey(platform, filePath)).sessionKey;
  }
  if (platform === "opencode") {
    try {
      const fileBuffer = await readFile(filePath);
      const parsed = JSON.parse(fileBuffer.toString("utf8")) as Record<string, unknown>;
      const sourceSessionId = [parsed.id, parsed.sessionId, parsed.session_id]
        .find((value): value is string => typeof value === "string" && value.length > 0);
      if (sourceSessionId) return `sess:${platform}:${sourceSessionId}`;
      return deriveSessionId(platform, filePath, fileBuffer);
    } catch {
      return deriveSessionId(platform, filePath, Buffer.alloc(0));
    }
  }
  let rawInput: ReturnType<typeof createReadStream> | undefined;
  let input: ReturnType<typeof decodePackedRollout> | ReturnType<typeof createReadStream> | undefined;
  try {
    rawInput = createReadStream(filePath);
    input = isPackedCodexRollout(platform, filePath) ? decodePackedRollout(rawInput) : rawInput;
    for await (const line of streamBoundedJsonlLines(input, SESSION_METADATA_MAX_LINE_BYTES)) {
      if (!hasNonWhitespaceBytes(line.buffer) && !line.oversized) continue;
      return line.oversized
        ? deriveSessionId(platform, filePath, Buffer.alloc(0))
        : deriveSessionId(platform, filePath, line.buffer);
    }
    return deriveSessionId(platform, filePath, Buffer.alloc(0));
  } catch {
    // A file that cannot be read (deleted or rotated mid-scan, EACCES, EIO, or
    // unsupported .jsonl.zst on Node <22.15) degrades to the same path-based key
    // an empty file gets, so the scan continues and probe records its own diagnostic.
    return deriveSessionId(platform, filePath, Buffer.alloc(0));
  } finally {
    input?.destroy();
    rawInput?.destroy();
  }
}

async function inspectPrefixJsonSessionKey(
  platform: "amp" | "gemini",
  filePath: string,
): Promise<{ sessionKey: string; sessionKeyState: "known" | "uncertain" }> {
  try {
    const handle = await open(filePath, "r");
    try {
      const stats = await handle.stat();
      const prefixBytes = Math.min(stats.size, JSON_SESSION_ID_PREFIX_BYTES);
      const prefix = Buffer.alloc(prefixBytes);
      let readTotal = 0;
      while (readTotal < prefixBytes) {
        const { bytesRead } = await handle.read(prefix, readTotal, prefixBytes - readTotal, readTotal);
        if (bytesRead === 0) break;
        readTotal += bytesRead;
      }
      const slice = prefix.subarray(0, readTotal);
      if (stats.size <= JSON_SESSION_ID_PREFIX_BYTES) {
        return { sessionKey: deriveSessionId(platform, filePath, slice), sessionKeyState: "known" };
      }
      const prefixId = extractTopLevelJsonIdFromPrefix(platform, slice);
      if (prefixId) {
        return { sessionKey: `sess:${platform}:${prefixId}`, sessionKeyState: "known" };
      }
      if (stats.size <= SESSION_METADATA_MAX_LINE_BYTES) {
        const full = await readFile(filePath);
        return { sessionKey: deriveSessionId(platform, filePath, full), sessionKeyState: "known" };
      }
      return { sessionKey: deriveSessionId(platform, filePath, Buffer.alloc(0)), sessionKeyState: "uncertain" };
    } finally {
      await handle.close();
    }
  } catch {
    return { sessionKey: deriveSessionId(platform, filePath, Buffer.alloc(0)), sessionKeyState: "uncertain" };
  }
}

function extractTopLevelJsonIdFromPrefix(platform: "amp" | "gemini", prefix: Buffer): string | undefined {
  const fields = platform === "gemini" ? [SESSION_ID_FIELD, ID_FIELD] : [ID_FIELD];
  for (const fieldName of fields) {
    let searchOffset = 0;
    while (searchOffset < prefix.length) {
      const fieldOffset = prefix.indexOf(fieldName, searchOffset);
      if (fieldOffset === -1) break;
      const parsed = parseJsonStringField(prefix, fieldOffset, fieldName.length, prefix.length);
      if (parsed.kind === "incomplete") break;
      if (parsed.kind !== "value") {
        searchOffset = fieldOffset + fieldName.length;
        continue;
      }
      const depth = jsonNestingDepthAtOffset(prefix, 0, fieldOffset);
      if (depth === 1 && parsed.value.length > 0) return parsed.value;
      searchOffset = parsed.endOffset;
    }
  }
  return undefined;
}

/**
 * Read only the JSONL fields needed to decide whether a logical session can
 * match a canonical directory scope. An uncertain cwd is omitted so callers
 * conservatively retain the file for the full probe.
 */
export interface LogicalSessionMetadataOptions {
  includeWorkspaceMetadata?: boolean;
  /** Codex `--dir` preflight: first session_meta/turn_context cwd only. */
  workspaceScan?: "first" | "full";
}

function extractPathOnlyLogicalSessionMetadata(
  platform: SourcePlatform,
  filePath: string,
): SourceFileLogicalSessionMetadata {
  const sessionKey = deriveSessionId(platform, filePath, Buffer.alloc(0));
  if (platform === "cursor_agent") {
    const subagentMatch = filePath.replace(/\\/gu, "/").match(/(?:^|\/)([^/]+)\/subagents\/[^/]+\.jsonl$/u);
    const parentId = subagentMatch?.[1];
    if (parentId) {
      const parentKey = `sess:cursor_agent:${parentId}`;
      return {
        sessionKey,
        sessionKeyState: "known",
        workingDirectoryState: "absent",
        relatedSessionRefs: [parentId, parentKey],
        forkParentKey: parentKey,
      };
    }
  }
  return {
    sessionKey,
    sessionKeyState: "known",
    workingDirectoryState: "absent",
  };
}

function extractGeminiNestedParentRefs(filePath: string): string[] | undefined {
  const match = filePath.replace(/\\/gu, "/").match(/\/chats\/([^/]+)\/[^/]+\.jsonl?$/u);
  const parentId = match?.[1];
  return parentId ? [parentId, `sess:gemini:${parentId}`] : undefined;
}

export async function inspectSourceFileLogicalSessionMetadata(
  platform: SourcePlatform,
  filePath: string,
  options: LogicalSessionMetadataOptions = {},
): Promise<SourceFileLogicalSessionMetadata> {
  if (PATH_ONLY_LOGICAL_SESSION_PLATFORMS.has(platform)) {
    return extractPathOnlyLogicalSessionMetadata(platform, filePath);
  }
  if (platform === "pi" || platform === "oh_my_pi") {
    return inspectPiFamilyFileLogicalSessionMetadata(platform, filePath);
  }
  if (platform === "roo_code") {
    const sessionKey = deriveSessionId(platform, filePath, Buffer.alloc(0));
    const quick = await readRooTaskParentMetadataQuick(filePath);
    const relatedSessionRefs = quick?.parentTaskId
      ? [quick.parentTaskId, `sess:roo_code:${quick.parentTaskId}`]
      : undefined;
    return {
      sessionKey,
      sessionKeyState: "known",
      workingDirectoryState: quick?.workspace ? "known" : "absent",
      ...(quick?.workspace ? { workingDirectory: quick.workspace } : {}),
      ...(relatedSessionRefs ? { relatedSessionRefs } : {}),
    };
  }
  if (platform === "amp" || (platform === "gemini" && !filePath.endsWith(".jsonl"))) {
    const inspected = await inspectPrefixJsonSessionKey(platform, filePath);
    const relatedSessionRefs = platform === "gemini" ? extractGeminiNestedParentRefs(filePath) : undefined;
    return {
      ...inspected,
      workingDirectoryState: inspected.sessionKeyState === "uncertain" ? "uncertain" : "absent",
      ...(relatedSessionRefs ? { relatedSessionRefs } : {}),
    };
  }
  if (platform === "gemini") {
    const relatedSessionRefs = extractGeminiNestedParentRefs(filePath);
    const input = createReadStream(filePath);
    try {
      for await (const line of streamBoundedJsonlLines(input, SESSION_METADATA_MAX_LINE_BYTES)) {
        if (!hasNonWhitespaceBytes(line.buffer) && !line.oversized) continue;
        return line.oversized
          ? {
              sessionKey: deriveSessionId(platform, filePath, Buffer.alloc(0)),
              sessionKeyState: "uncertain",
              workingDirectoryState: "uncertain",
              ...(relatedSessionRefs ? { relatedSessionRefs } : {}),
            }
          : {
              sessionKey: deriveSessionId(platform, filePath, line.buffer),
              sessionKeyState: "known",
              workingDirectoryState: "absent",
              ...(relatedSessionRefs ? { relatedSessionRefs } : {}),
            };
      }
      return {
        sessionKey: deriveSessionId(platform, filePath, Buffer.alloc(0)),
        sessionKeyState: "known",
        workingDirectoryState: "absent",
        ...(relatedSessionRefs ? { relatedSessionRefs } : {}),
      };
    } catch {
      return {
        sessionKey: deriveSessionId(platform, filePath, Buffer.alloc(0)),
        sessionKeyState: "uncertain",
        workingDirectoryState: "uncertain",
        ...(relatedSessionRefs ? { relatedSessionRefs } : {}),
      };
    } finally {
      input.destroy();
    }
  }
  if (platform !== "codex" && platform !== "claude_code") {
    return {
      sessionKey: await deriveSourceFileLogicalSessionKey(platform, filePath),
      sessionKeyState: "known",
      workingDirectoryState: "absent",
    };
  }

  try {
    const rawInput = createReadStream(filePath);
    let input: ReturnType<typeof decodePackedRollout> | ReturnType<typeof createReadStream> | undefined;
    let firstLine = Buffer.alloc(0);
    let firstLineOversized = false;
    const workspaceState: WorkspaceScanState = {
      sawWorkspaceChange: false,
      allSignalTimesValid: true,
      uncertain: false,
    };
    try {
      input = isPackedCodexRollout(platform, filePath) ? decodePackedRollout(rawInput) : rawInput;
      for await (const line of streamBoundedJsonlLines(input, SESSION_METADATA_MAX_LINE_BYTES)) {
        if (!hasNonWhitespaceBytes(line.buffer) && !line.oversized) continue;
        if (firstLine.length === 0) {
          firstLine = Buffer.from(line.buffer);
          firstLineOversized = line.oversized;
          if (options.includeWorkspaceMetadata === false) break;
        }
        if (line.oversized) inspectOversizedWorkspaceMetadataLine(platform, line.buffer, workspaceState);
        else inspectWorkspaceMetadataLine(platform, line.buffer, workspaceState);
        if (options.workspaceScan === "first") break;
      }
    } finally {
      input?.destroy();
      rawInput.destroy();
    }
    const sessionKey = deriveSessionId(
      platform,
      filePath,
      firstLine,
    );
    const relations = platform === "codex"
      ? extractCodexRelatedSessionRefs(firstLine)
      : {};
    const sessionKeyState = firstLineOversized ? "uncertain" as const : "known" as const;
    const workspace = options.includeWorkspaceMetadata === false
      ? { state: "absent" as const }
      : finishWorkspaceMetadataScan(workspaceState);
    return workspace.state === "known"
      ? {
          sessionKey,
          sessionKeyState,
          workingDirectoryState: "known",
          workingDirectory: workspace.workingDirectory,
          ...relations,
        }
      : {
          sessionKey,
          sessionKeyState,
          workingDirectoryState: workspace.state,
          ...relations,
        };
  } catch {
    return {
      sessionKey: deriveSessionId(platform, filePath, Buffer.alloc(0)),
      sessionKeyState: "uncertain",
      workingDirectoryState: "uncertain",
    };
  }
}

async function inspectPiFamilyFileLogicalSessionMetadata(
  platform: "pi" | "oh_my_pi",
  filePath: string,
): Promise<SourceFileLogicalSessionMetadata> {
  const headLines: string[] = [];
  let oversized = false;
  const input = createReadStream(filePath);
  try {
    for await (const line of streamBoundedJsonlLines(input, SESSION_METADATA_MAX_LINE_BYTES)) {
      if (!hasNonWhitespaceBytes(line.buffer) && !line.oversized) continue;
      if (line.oversized) {
        oversized = true;
        break;
      }
      headLines.push(line.buffer.toString("utf8"));
      // Oh My Pi stores a title slot on line 1 and the session header on line 2.
      if (headLines.length >= 2) break;
    }
    const header = inspectPiFamilyHeaderPrefix(platform, filePath, headLines);
    const relatedSessionRefs = header.delegatedParentId
      ? [header.delegatedParentId, `sess:${platform}:${header.delegatedParentId}`]
      : undefined;
    return {
      sessionKey: header.sessionId,
      sessionKeyState: oversized ? "uncertain" : "known",
      workingDirectoryState: header.workingDirectory ? "known" : "absent",
      ...(header.workingDirectory ? { workingDirectory: header.workingDirectory } : {}),
      ...(relatedSessionRefs ? { relatedSessionRefs } : {}),
    };
  } catch {
    return {
      sessionKey: deriveSessionId(platform, filePath, Buffer.alloc(0)),
      sessionKeyState: "uncertain",
      workingDirectoryState: "uncertain",
    };
  } finally {
    input.destroy();
  }
}

function extractCodexRelatedSessionRefs(firstLine: Buffer): Pick<SourceFileLogicalSessionMetadata, "relatedSessionRefs" | "forkParentKey"> {
  try {
    const parsed = JSON.parse(firstLine.toString("utf8")) as Record<string, unknown>;
    const payload = isObjectRecord(parsed.payload) ? parsed.payload : undefined;
    const source = isObjectRecord(payload?.source) ? payload.source : undefined;
    const subagent = isObjectRecord(source?.subagent) ? source.subagent : undefined;
    const threadSpawn = isObjectRecord(subagent?.thread_spawn) ? subagent.thread_spawn : undefined;
    const fork = firstString(payload?.forked_from_id);
    const parentRef = firstString(threadSpawn?.parent_thread_id, subagent ? payload?.parent_thread_id : undefined);
    return {
      ...(parentRef ? { relatedSessionRefs: [parentRef, `sess:codex:${parentRef}`] } : {}),
      ...(fork ? { forkParentKey: `sess:codex:${fork}` } : {}),
    };
  } catch {
    return {};
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

export async function inspectSourceFilesLogicalSessionMetadata(
  platform: SourcePlatform,
  filePaths: readonly string[],
  options: LogicalSessionMetadataOptions = {},
): Promise<SourceFileLogicalSessionMetadata[]> {
  if (PATH_ONLY_LOGICAL_SESSION_PLATFORMS.has(platform)) {
    return filePaths.map((filePath) => extractPathOnlyLogicalSessionMetadata(platform, filePath));
  }
  if (filePaths.length < 16) {
    const results: SourceFileLogicalSessionMetadata[] = [];
    for (const filePath of filePaths) {
      results.push(await inspectSourceFileLogicalSessionMetadata(platform, filePath, options));
    }
    return results;
  }

  const workerCount = Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2)), filePaths.length);
  const results = new Array<SourceFileLogicalSessionMetadata>(filePaths.length);
  const workers: Worker[] = [];
  let nextIndex = 0;
  let completed = 0;
  let settled = false;

  return new Promise<SourceFileLogicalSessionMetadata[]>((resolve, reject) => {
    const stopWorkers = (): void => {
      for (const worker of workers) void worker.terminate();
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      stopWorkers();
      reject(error);
    };
    const dispatch = (worker: Worker): void => {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= filePaths.length) return;
      worker.postMessage({ index, platform, filePath: filePaths[index], options });
    };

    for (let index = 0; index < workerCount; index += 1) {
      const worker = new Worker(new URL("./session-grouping-worker.js", import.meta.url), {
        execArgv: [],
      });
      workers.push(worker);
      worker.on("message", (response: SessionMetadataWorkerResponse) => {
        if (settled) return;
        results[response.index] = response.metadata;
        completed += 1;
        if (completed === filePaths.length) {
          settled = true;
          stopWorkers();
          resolve(results);
          return;
        }
        dispatch(worker);
      });
      worker.on("error", fail);
      worker.on("exit", (code) => {
        if (!settled && code !== 0) fail(new Error(`Logical-session metadata worker exited with code ${code}.`));
      });
      dispatch(worker);
    }
  });
}

interface BoundedJsonlLine {
  buffer: Buffer;
  oversized: boolean;
}

export async function* streamBoundedJsonlLines(
  input: AsyncIterable<Buffer | string>,
  maxLineBytes: number,
): AsyncGenerator<BoundedJsonlLine> {
  let fragments: Buffer[] = [];
  let retainedBytes = 0;
  let oversized = false;

  const append = (segment: Buffer): void => {
    if (segment.length === 0 || retainedBytes >= maxLineBytes) return;
    const retained = segment.subarray(0, Math.min(segment.length, maxLineBytes - retainedBytes));
    fragments.push(retained);
    retainedBytes += retained.length;
    if (retained.length < segment.length) oversized = true;
  };
  const finish = (): BoundedJsonlLine => {
    const buffer = fragments.length === 0
      ? Buffer.alloc(0)
      : fragments.length === 1
        ? Buffer.from(fragments[0]!)
        : Buffer.concat(fragments, retainedBytes);
    const result = { buffer, oversized };
    fragments = [];
    retainedBytes = 0;
    oversized = false;
    return result;
  };

  for await (const rawChunk of input) {
    const chunk = typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
    let segmentStart = 0;
    while (segmentStart < chunk.length) {
      const newlineOffset = chunk.indexOf(0x0a, segmentStart);
      if (newlineOffset < 0) {
        if (retainedBytes + chunk.length - segmentStart > maxLineBytes) oversized = true;
        append(chunk.subarray(segmentStart));
        break;
      }
      const segment = chunk.subarray(segmentStart, newlineOffset);
      if (retainedBytes + segment.length > maxLineBytes) oversized = true;
      append(segment);
      yield finish();
      segmentStart = newlineOffset + 1;
    }
  }
  if (fragments.length > 0 || oversized) yield finish();
}

function hasNonWhitespaceBytes(buffer: Buffer): boolean {
  for (const byte of buffer) {
    if (!isJsonWhitespace(byte)) return true;
  }
  return false;
}

function inspectOversizedWorkspaceMetadataLine(
  _platform: "codex" | "claude_code",
  _prefix: Buffer,
  state: WorkspaceScanState,
): void {
  state.uncertain = true;
}

function inspectWorkspaceMetadataLine(
  platform: "codex" | "claude_code",
  buffer: Buffer,
  state: WorkspaceScanState,
): void {
  if (state.uncertain || buffer.indexOf(CWD_FIELD) < 0) return;
  const cwd = findJsonStringFieldsAtDepth(buffer, 0, buffer.length, CWD_FIELD, platform === "claude_code" ? 1 : 2);
  if (cwd.state === "uncertain") {
    state.uncertain = true;
    return;
  }
  if (cwd.state !== "known") return;

  let seqNo = 0;
  if (platform === "codex") {
    const type = findJsonStringFieldsAtDepth(buffer, 0, buffer.length, TYPE_FIELD, 1);
    if (type.state === "uncertain") {
      state.uncertain = true;
      return;
    }
    if (type.state !== "known" || (type.value !== "session_meta" && type.value !== "turn_context")) return;
    if (cwd.count !== 1) {
      state.uncertain = true;
      return;
    }
    seqNo = type.value === "session_meta" ? 1 : 0;
  }

  if (state.firstWorkingDirectory === undefined) {
    state.firstWorkingDirectory = cwd.value;
  } else if (state.firstWorkingDirectory !== cwd.value) {
    state.sawWorkspaceChange = true;
  }

  const timestamp = findJsonStringFieldsAtDepth(buffer, 0, buffer.length, TIMESTAMP_FIELD, 1);
  const timeKey = timestamp.state === "known" ? coerceIso(timestamp.value) : undefined;
  if (!timeKey) {
    state.allSignalTimesValid = false;
    return;
  }
  if (
    !state.latest ||
    timeKey > state.latest.timeKey ||
    (timeKey === state.latest.timeKey && seqNo >= state.latest.seqNo)
  ) {
    state.latest = { workingDirectory: cwd.value, timeKey, seqNo };
  }
}

function finishWorkspaceMetadataScan(state: WorkspaceScanState): LogicalSessionWorkspaceMetadata {
  if (state.uncertain) return { state: "uncertain" };
  if (state.firstWorkingDirectory === undefined) return { state: "absent" };
  if (!state.sawWorkspaceChange) return { state: "known", workingDirectory: state.firstWorkingDirectory };
  if (!state.allSignalTimesValid || !state.latest) return { state: "uncertain" };
  return { state: "known", workingDirectory: state.latest.workingDirectory };
}

function findJsonStringFieldsAtDepth(
  buffer: Buffer,
  lineStart: number,
  lineEnd: number,
  fieldName: Buffer,
  expectedDepth: number,
):
  | { state: "known"; value: string; count: number }
  | { state: "absent" | "uncertain" } {
  let count = 0;
  let value: string | undefined;
  let searchOffset = lineStart;
  while (searchOffset < lineEnd) {
    const fieldOffset = buffer.indexOf(fieldName, searchOffset);
    if (fieldOffset < 0 || fieldOffset >= lineEnd) break;
    const field = parseJsonStringField(buffer, fieldOffset, fieldName.length, lineEnd);
    if (field.kind === "incomplete" || field.kind === "invalid") return { state: "uncertain" };
    if (field.kind === "not_field") {
      searchOffset = fieldOffset + fieldName.length;
      continue;
    }
    const depth = jsonNestingDepthForField(
      buffer,
      lineStart,
      lineEnd,
      fieldOffset,
      field.endOffset,
    );
    if (depth === undefined) return { state: "uncertain" };
    if (depth === expectedDepth) {
      count += 1;
      value = field.value;
    }
    searchOffset = field.endOffset;
  }
  return value === undefined
    ? { state: "absent" }
    : { state: "known", value, count };
}

function jsonNestingDepthForField(
  buffer: Buffer,
  lineStart: number,
  lineEnd: number,
  fieldOffset: number,
  fieldEnd: number,
): number | undefined {
  return fieldOffset - lineStart <= lineEnd - fieldEnd
    ? jsonNestingDepthAtOffset(buffer, lineStart, fieldOffset)
    : jsonNestingDepthAfterOffset(buffer, fieldEnd, lineEnd);
}

function jsonNestingDepthAtOffset(
  buffer: Buffer,
  startOffset: number,
  endOffset: number,
): number | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let offset = startOffset; offset < endOffset; offset += 1) {
    const byte = buffer[offset]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (byte === 0x5c) escaped = true;
      else if (byte === 0x22) inString = false;
      continue;
    }
    if (byte === 0x22) inString = true;
    else if (byte === 0x7b || byte === 0x5b) depth += 1;
    else if (byte === 0x7d || byte === 0x5d) {
      depth -= 1;
      if (depth < 0) return undefined;
    }
  }
  return inString ? undefined : depth;
}

type JsonStringFieldParseResult =
  | { kind: "value"; value: string; endOffset: number }
  | { kind: "incomplete" }
  | { kind: "invalid" }
  | { kind: "not_field" };

function parseJsonStringField(
  buffer: Buffer,
  fieldOffset: number,
  fieldNameLength: number,
  endOffset: number,
): JsonStringFieldParseResult {
  let offset = fieldOffset + fieldNameLength;
  while (offset < endOffset && isJsonWhitespace(buffer[offset]!)) offset += 1;
  if (offset >= endOffset) return { kind: "incomplete" };
  if (buffer[offset] !== 0x3a) return { kind: "not_field" };

  offset += 1;
  while (offset < endOffset && isJsonWhitespace(buffer[offset]!)) offset += 1;
  if (offset >= endOffset) return { kind: "incomplete" };
  if (buffer[offset] !== 0x22) return { kind: "not_field" };

  const valueStart = offset;
  offset += 1;
  let escaped = false;
  while (offset < endOffset) {
    const byte = buffer[offset]!;
    if (escaped) {
      escaped = false;
    } else if (byte === 0x5c) {
      escaped = true;
    } else if (byte === 0x22) {
      const encodedValue = buffer.subarray(valueStart, offset + 1).toString("utf8");
      try {
        const value: unknown = JSON.parse(encodedValue);
        return typeof value === "string"
          ? { kind: "value", value, endOffset: offset + 1 }
          : { kind: "invalid" };
      } catch {
        return { kind: "invalid" };
      }
    }
    offset += 1;
  }
  return { kind: "incomplete" };
}

function isJsonWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function jsonNestingDepthAfterOffset(
  buffer: Buffer,
  startOffset: number,
  endOffset: number,
): number | undefined {
  let depth = 0;
  let inString = false;
  for (let offset = endOffset - 1; offset >= startOffset; offset -= 1) {
    const byte = buffer[offset]!;
    if (byte === 0x22 && !isEscapedQuote(buffer, offset, startOffset)) {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (byte === 0x7d || byte === 0x5d) depth += 1;
    else if (byte === 0x7b || byte === 0x5b) {
      depth -= 1;
      if (depth < 0) return undefined;
    }
  }
  return inString ? undefined : depth;
}

function isEscapedQuote(buffer: Buffer, quoteOffset: number, lowerBound: number): boolean {
  let backslashCount = 0;
  for (let offset = quoteOffset - 1; offset >= lowerBound && buffer[offset] === 0x5c; offset -= 1) {
    backslashCount += 1;
  }
  return backslashCount % 2 === 1;
}
