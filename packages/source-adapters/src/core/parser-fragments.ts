/**
 * Role: Shared source-fragment builders, loss-audit helpers, Claude Code token-usage
 * deduplication, generic metadata/content extractors, and lightweight file text readers.
 * Out of scope: Platform record dispatch, multi-session seed loading, and probe orchestration.
 */
import { promises as fs } from "node:fs";
import type { ActorKind, LossAuditRecord, RawRecord, SourceFragment } from "@cchistory/domain";
import {
  extractGenericContentItems as extractGenericContentItemsRuntime,
  extractGenericRole as extractGenericRoleRuntime,
  extractGenericSessionMetadata as extractGenericSessionMetadataRuntime,
  normalizeToolInput as normalizeToolInputRuntime,
} from "../platforms/generic/runtime.js";
import type {
  AssistantStopReason,
  FragmentBuildContext,
  GenericSessionMetadata,
  LossAuditOptions,
  TokenUsageMetrics,
  UserTextChunk,
} from "./types.js";
import {
  asArray,
  asBoolean,
  asNumber,
  asString,
  buildTextChunks,
  coerceIso,
  createFragment,
  createLossAudit,
  epochMillisToIso,
  extractTextFromContentItem,
  extractTokenUsage,
  inferDisplayPolicy,
  isObject,
  mapRoleToActor,
  normalizeStopReason,
  normalizeWorkspacePath,
  nowIso,
  safeJsonParse,
  stringifyToolContent,
} from "./utils.js";

export function createRecordLossAudit(
  context: FragmentBuildContext,
  record: RawRecord,
  lossKind: LossAuditRecord["loss_kind"],
  detail: string,
  options: LossAuditOptions & { scopeRef?: string } = {},
): LossAuditRecord {
  return createLossAudit(context.source.id, options.scopeRef ?? record.id, lossKind, detail, {
    stageKind: "parse_source_fragments",
    diagnosticCode: options.diagnosticCode,
    severity: options.severity,
    sessionRef: options.sessionRef ?? record.session_ref,
    blobRef: options.blobRef ?? record.blob_id,
    recordRef: options.recordRef ?? record.id,
    fragmentRef: options.fragmentRef,
    atomRef: options.atomRef,
    candidateRef: options.candidateRef,
    sourceFormatProfileId: options.sourceFormatProfileId ?? context.profileId,
  });
}

export function buildCommonParseRuntimeHelpers() {
  return {
    asString,
    asNumber,
    asBoolean,
    asArray,
    isObject,
    coerceIso,
    epochMillisToIso,
    nowIso,
    normalizeWorkspacePath,
    mapRoleToActor,
    extractTextFromContentItem,
    stringifyToolContent,
    extractTokenUsage,
    normalizeStopReason,
    createFragment,
    createTokenUsageFragment,
    appendChunkedTextFragments,
    appendUnsupportedContentItem,
    createRecordLossAudit,
    createLossAudit,
  };
}

export function extractGenericSessionMetadata(parsed: Record<string, unknown>): GenericSessionMetadata {
  return extractGenericSessionMetadataRuntime(parsed, {
    isObject,
    asString,
    asBoolean,
    normalizeWorkspacePath,
  });
}

export function extractGenericRole(message: Record<string, unknown>): string | undefined {
  return extractGenericRoleRuntime(message, {
    isObject,
    asString,
  });
}

export function extractGenericContentItems(message: Record<string, unknown>): Record<string, unknown>[] {
  return extractGenericContentItemsRuntime(message, {
    isObject,
    asString,
    asArray,
  });
}

export function normalizeToolInput(value: unknown): Record<string, unknown> {
  return normalizeToolInputRuntime(value, {
    isObject,
    safeJsonParse,
  });
}

export function buildTextFragmentPayload(
  actorKind: ActorKind,
  chunk: UserTextChunk,
  options: {
    usage?: TokenUsageMetrics;
    stopReason?: AssistantStopReason;
    messageId?: string;
    model?: string;
  } = {},
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    actor_kind: actorKind,
    origin_kind: chunk.originKind,
    text: chunk.text,
    display_policy: chunk.displayPolicy ?? inferDisplayPolicy(chunk.originKind, chunk.text),
  };
  if (options.usage) {
    payload.token_usage = options.usage;
    if (typeof options.usage.total_tokens === "number") {
      payload.token_count = options.usage.total_tokens;
    }
    if (options.usage.model) {
      payload.model = options.usage.model;
    }
  }
  if (options.stopReason) {
    payload.stop_reason = options.stopReason;
  }
  if (options.messageId) {
    payload.message_id = options.messageId;
  }
  if (options.model) {
    payload.model = options.model;
  }
  return payload;
}

// Claude Code writes multi-block assistant messages (thinking + text + N tool_use)
// as one JSONL line per block, each carrying the same Anthropic `message.id` and
// the same final aggregated usage. Without dedup, every non-text block re-emits a
// token_usage fragment and the same API call is counted many times.
// We collapse exact (message.id, request_id) calls, keeping the non-sidechain,
// largest, most complete checkpoint. Distinct request ids remain billable.
export function dedupeClaudeCodeTokenUsageFragments(fragments: SourceFragment[]): Set<string> {
  const indexOfKept = new Map<string, number>();
  const removed = new Set<number>();
  for (let i = 0; i < fragments.length; i++) {
    const frag = fragments[i];
    if (!frag || frag.fragment_kind !== "token_usage_signal") continue;
    const messageId = typeof frag.payload.message_id === "string" ? frag.payload.message_id : undefined;
    if (!messageId) continue;
    const requestId = typeof frag.payload.request_id === "string" ? frag.payload.request_id : null;
    const key = JSON.stringify([messageId, requestId]);
    const existingIdx = indexOfKept.get(key);
    if (existingIdx === undefined) {
      indexOfKept.set(key, i);
      continue;
    }
    const existing = fragments[existingIdx];
    if (existing && compareClaudeTokenUsageFragments(frag, existing) > 0) {
      removed.add(existingIdx);
      indexOfKept.set(key, i);
    } else {
      removed.add(i);
    }
  }

  // Sidechain replay records can carry a different request id. Collapse only
  // an identical usage replay with a matching non-sidechain message.
  const kept = [...indexOfKept.values()].filter((index) => !removed.has(index));
  for (const sidechainIndex of kept) {
    const sidechain = fragments[sidechainIndex];
    if (!sidechain || sidechain.payload.is_sidechain !== true) continue;
    const messageId = sidechain.payload.message_id;
    const fingerprint = tokenUsageFingerprint(sidechain.payload);
    const hasMainReplay = kept.some((mainIndex) => {
      if (mainIndex === sidechainIndex || removed.has(mainIndex)) return false;
      const main = fragments[mainIndex];
      return Boolean(
        main &&
          main.payload.is_sidechain !== true &&
          main.payload.message_id === messageId &&
          tokenUsageFingerprint(main.payload) === fingerprint,
      );
    });
    if (hasMainReplay) removed.add(sidechainIndex);
  }

  const removedIds = new Set<string>();
  if (removed.size > 0) {
    for (let i = fragments.length - 1; i >= 0; i--) {
      if (!removed.has(i)) continue;
      const fragment = fragments[i];
      if (fragment) removedIds.add(fragment.id);
      fragments.splice(i, 1);
    }
  }
  return removedIds;
}

function compareClaudeTokenUsageFragments(left: SourceFragment, right: SourceFragment): number {
  const leftMain = left.payload.is_sidechain === true ? 0 : 1;
  const rightMain = right.payload.is_sidechain === true ? 0 : 1;
  if (leftMain !== rightMain) return leftMain - rightMain;
  const totalDifference = tokenUsageTotal(left.payload) - tokenUsageTotal(right.payload);
  if (totalDifference !== 0) return totalDifference;
  const hourDifference = tokenUsageHourWrites(left.payload) - tokenUsageHourWrites(right.payload);
  if (hourDifference !== 0) return hourDifference;
  return tokenUsageCompleteness(left.payload) - tokenUsageCompleteness(right.payload);
}

function tokenUsageHourWrites(payload: Record<string, unknown>): number {
  const usage = payload.token_usage;
  if (!usage || typeof usage !== "object") return 0;
  const value = (usage as Record<string, unknown>).cache_creation_1h_input_tokens;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function tokenUsageCompleteness(payload: Record<string, unknown>): number {
  const usage = payload.token_usage;
  const usageFields =
    usage && typeof usage === "object"
      ? Object.values(usage as Record<string, unknown>).filter((value) => value !== undefined).length
      : 0;
  return usageFields + [payload.request_id, payload.model, payload.stop_reason].filter((value) => value !== undefined).length;
}

function tokenUsageFingerprint(payload: Record<string, unknown>): string {
  const usage = payload.token_usage && typeof payload.token_usage === "object" ? (payload.token_usage as Record<string, unknown>) : {};
  return JSON.stringify([
    usage.input_tokens ?? null,
    usage.cache_read_input_tokens ?? null,
    usage.cache_creation_input_tokens ?? null,
    usage.cache_creation_1h_input_tokens ?? null,
    usage.output_tokens ?? null,
    usage.total_tokens ?? null,
  ]);
}

function tokenUsageTotal(payload: Record<string, unknown>): number {
  const usage = payload.token_usage;
  if (!usage || typeof usage !== "object") return 0;
  const u = usage as Record<string, unknown>;
  const sum = (key: string): number => (typeof u[key] === "number" ? (u[key] as number) : 0);
  return sum("input_tokens") + sum("cache_read_input_tokens") + sum("cache_creation_input_tokens") + sum("output_tokens");
}

export function createTokenUsageFragment(
  context: FragmentBuildContext,
  record: RawRecord,
  seqNo: number,
  timeKey: string,
  usage: TokenUsageMetrics,
  stopReason?: AssistantStopReason,
  extraPayload: Record<string, unknown> = {},
): SourceFragment {
  const payload: Record<string, unknown> = {
    token_usage: usage,
    scope: "turn",
    ...extraPayload,
  };
  if (
    (context.source.platform === "antigravity" &&
      (/^sqlite:gen_metadata\[/u.test(record.record_path_or_offset) || /^sqlite:steps\[\d+\]:usage$/u.test(record.record_path_or_offset))) ||
    context.source.platform === "claude_code"
  ) {
    payload.independent_usage_event_id = record.id;
  }
  if (typeof usage.total_tokens === "number") {
    payload.token_count = usage.total_tokens;
  }
  if (usage.model) {
    payload.model = usage.model;
  }
  if (stopReason) {
    payload.stop_reason = stopReason;
  }
  return createFragment(context, record, seqNo, "token_usage_signal", timeKey, payload);
}

export function appendChunkedTextFragments(
  context: FragmentBuildContext,
  record: RawRecord,
  fragments: SourceFragment[],
  timeKey: string,
  actorKind: ActorKind,
  text: string,
  nextSeq: number,
  options: {
    usage?: TokenUsageMetrics;
    stopReason?: AssistantStopReason;
    usageApplied?: boolean;
    usageEventId?: string;
    messageId?: string;
    model?: string;
  } = {},
): { nextSeq: number; usageApplied: boolean } {
  let usageApplied = options.usageApplied ?? false;
  const chunks = buildTextChunks(context.source.platform, actorKind, text, { filePath: context.filePath });
  for (const chunk of chunks) {
    const firstAssistantChunk = actorKind === "assistant" && !usageApplied;
    fragments.push(
      createFragment(context, record, nextSeq++, "text", timeKey, {
        ...(firstAssistantChunk && options.usage && options.usageEventId
          ? { independent_usage_event_id: options.usageEventId, scope: "call" }
          : {}),
        ...buildTextFragmentPayload(actorKind, chunk, {
          usage: firstAssistantChunk ? options.usage : undefined,
          stopReason: firstAssistantChunk ? options.stopReason : undefined,
          messageId: firstAssistantChunk ? options.messageId : undefined,
          model: firstAssistantChunk ? options.model : undefined,
        }),
      }),
    );
    if (firstAssistantChunk) {
      usageApplied = true;
    }
  }
  return { nextSeq, usageApplied };
}

export function appendUnsupportedContentItem(
  context: FragmentBuildContext,
  record: RawRecord,
  fragments: SourceFragment[],
  lossAudits: LossAuditRecord[],
  timeKey: string,
  nextSeq: number,
  item: Record<string, unknown>,
  detail: string,
  diagnosticCode: string,
): number {
  lossAudits.push(
    createRecordLossAudit(context, record, "unknown_fragment", detail, {
      diagnosticCode,
    }),
  );
  fragments.push(createFragment(context, record, nextSeq, "unknown", timeKey, item));
  return nextSeq + 1;
}

export async function readOptionalJsonFile(targetPath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await fs.readFile(targetPath, "utf8");
    const parsed = safeJsonParse(raw);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export async function readOptionalTextFile(targetPath: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(targetPath, "utf8");
    const trimmed = raw.trim();
    return trimmed || undefined;
  } catch {
    return undefined;
  }
}

export function extractMarkdownHeading(text: string): string | undefined {
  const firstHeading = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.startsWith("#"));
  return firstHeading?.replace(/^#+\s*/u, "").trim() || undefined;
}

export function extractRichTextText(value: string): string | undefined {
  const parsed = safeJsonParse(value);
  const parts: string[] = [];
  const visit = (candidate: unknown) => {
    if (typeof candidate === "string") {
      return;
    }
    if (Array.isArray(candidate)) {
      for (const entry of candidate) {
        visit(entry);
      }
      return;
    }
    if (!isObject(candidate)) {
      return;
    }
    if (typeof candidate.text === "string") {
      parts.push(candidate.text);
    }
    for (const entry of Object.values(candidate)) {
      if (entry && typeof entry === "object") {
        visit(entry);
      }
    }
  };
  visit(parsed);
  const text = parts.join("").trim();
  return text || undefined;
}
