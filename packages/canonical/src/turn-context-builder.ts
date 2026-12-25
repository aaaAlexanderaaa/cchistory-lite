/**
 * Role: Turn context builders (`full`, `evidence_only`, `summary_only`) and
 * shared reply token-usage signal attribution for `session-interpreter.ts`.
 * Out of scope: Submission grouping, project linking, and session-level usage rollups.
 */
import type {
  AtomEdge,
  ConversationAtom,
  ParsedSessionMetadata,
  SourceFragment,
  TokenUsageMetrics,
  ToolCallProjection,
  TurnContextProjection,
} from "@cchistory/domain";
import {
  applyMaskTemplates,
  asString,
  extractStopReasonFromPayload,
  extractTokenCountFromPayload,
  extractTokenUsageFromPayload,
  isObject,
  mergeTokenUsageMetrics,
  stableId,
  truncate,
} from "@cchistory/domain";
import { detectToolResultStatus, resolveToolCallDurationMs } from "./tool-call-summary.js";

export type ContextBuildMode = "full" | "evidence_only" | "summary_only";

export interface TurnContextEdgeIndex {
  spawnedFromAtomIdByToolAtomId: Map<string, string>;
  toolResultAtomIdByToolAtomId: Map<string, string>;
}

export interface TurnContextBuildIndex {
  formatContextBodies?: boolean;
  atomById: ReadonlyMap<string, ConversationAtom>;
  contextAtomIds: ReadonlySet<string>;
  edgeIndex: TurnContextEdgeIndex;
}

export interface TurnContextSummaryResult {
  assistantReplyCount: number;
  toolCallCount: number;
  replyTokenUsage: TokenUsageMetrics | undefined;
  primaryModel: string | undefined;
  hasErrors: boolean;
  contextProjection?: TurnContextProjection;
}

interface ReplyTokenTarget {
  model: string;
  token_usage?: TokenUsageMetrics;
  token_count?: number;
  stop_reason?: string;
}

export function buildTurnContextEdgeIndex(edges: readonly AtomEdge[]): TurnContextEdgeIndex {
  const spawnedFromAtomIdByToolAtomId = new Map<string, string>();
  const toolResultAtomIdByToolAtomId = new Map<string, string>();
  for (const edge of edges) {
    if (edge.edge_kind === "spawned_from" && !spawnedFromAtomIdByToolAtomId.has(edge.from_atom_id)) {
      spawnedFromAtomIdByToolAtomId.set(edge.from_atom_id, edge.to_atom_id);
      continue;
    }
    if (edge.edge_kind === "tool_result_for" && !toolResultAtomIdByToolAtomId.has(edge.to_atom_id)) {
      toolResultAtomIdByToolAtomId.set(edge.to_atom_id, edge.from_atom_id);
    }
  }
  return { spawnedFromAtomIdByToolAtomId, toolResultAtomIdByToolAtomId };
}

/**
 * Lightweight single-pass turn context builder for `contextMode: "none"`.
 * - `summary_only`: omits `TurnContextProjection`, assistant masking, and SHA-1
 *   node IDs while computing identical `context_summary` fields.
 * - `evidence_only`: retains masked assistant replies needed by
 *   `buildConversationEvidence` while skipping system messages, tool-call
 *   projections, edge lookups, and raw event ref sets.
 */
export function buildLightweightTurnContext(
  turnId: string,
  draft: ParsedSessionMetadata,
  contextAtoms: readonly ConversationAtom[],
  mode: "summary_only" | "evidence_only",
): TurnContextSummaryResult {
  const summaryReplies: ReplyTokenTarget[] = [];
  const evidenceReplies: TurnContextProjection["assistant_replies"] = [];
  const signalsByReply = new Map<number, ConversationAtom[]>();
  const replyIndexByMessageId = new Map<string, number>();
  const pendingSignals: ConversationAtom[] = [];
  let currentReplyIndex = -1;
  let activeModel = draft.model;
  let toolCallCount = 0;

  for (const atom of contextAtoms) {
    if (atom.payload.usage_unassigned === true) continue;
    if (atom.content_kind === "meta_signal" && atom.payload.signal_kind === "model_signal") {
      const signalModel = asString(atom.payload.model);
      if (signalModel) activeModel = signalModel;
      continue;
    }
    if (atom.content_kind === "tool_call" && atom.display_policy !== "hide") {
      toolCallCount += 1;
      continue;
    }
    if (atom.actor_kind === "assistant" && atom.content_kind === "text" && atom.display_policy !== "hide") {
      const tokenUsage = extractTokenUsageFromPayload(atom.payload);
      const replyModel =
        asString(atom.payload.model) ??
        tokenUsage?.model ??
        activeModel ??
        draft.model ??
        "unknown";
      const stopReason = extractStopReasonFromPayload(atom.payload);
      const tokenCount = extractTokenCountFromPayload(atom.payload) ?? tokenUsage?.total_tokens;
      if (mode === "evidence_only") {
        const content = asString(atom.payload.text) ?? "";
        const masked = applyMaskTemplates(content, "assistant_reply");
        const reply = {
          id: stableId("assistant-reply", draft.source_id, draft.id, atom.id),
          content: "",
          canonical_text: masked.canonical_text,
          display_segments: [],
          content_preview: "",
          token_usage: tokenUsage,
          token_count: tokenCount,
          model: replyModel,
          created_at: atom.time_key,
          tool_call_ids: [],
          stop_reason: stopReason,
        };
        evidenceReplies.push(reply);
        summaryReplies.push(reply);
      } else {
        summaryReplies.push({
          model: replyModel,
          token_usage: tokenUsage,
          token_count: tokenCount,
          stop_reason: stopReason,
        });
      }
      currentReplyIndex = summaryReplies.length - 1;
      if (replyModel !== "unknown") activeModel = replyModel;
      const replyMessageId = asString(atom.payload.message_id);
      if (replyMessageId) replyIndexByMessageId.set(replyMessageId, currentReplyIndex);
      if (pendingSignals.length > 0) {
        const signals = signalsByReply.get(currentReplyIndex) ?? [];
        for (const pending of pendingSignals) signals.push(pending);
        signalsByReply.set(currentReplyIndex, signals);
        pendingSignals.length = 0;
      }
      continue;
    }
    if (atom.content_kind === "meta_signal" && atom.payload.signal_kind === "token_usage_signal") {
      routeTokenUsageSignal(atom, replyIndexByMessageId, currentReplyIndex, signalsByReply, pendingSignals);
    }
  }

  flushTrailingSignals(pendingSignals, summaryReplies.length, signalsByReply);
  applyTokenUsageSignalsToReplies(summaryReplies, signalsByReply);

  return {
    assistantReplyCount: summaryReplies.length,
    toolCallCount,
    replyTokenUsage: summarizeReplyTokenUsage(summaryReplies),
    primaryModel: summaryReplies.find((reply) => reply.model)?.model,
    hasErrors: summaryReplies.some((reply) => reply.stop_reason === "error"),
    ...(mode === "evidence_only"
      ? {
          contextProjection: {
            turn_id: turnId,
            system_messages: [],
            assistant_replies: evidenceReplies,
            tool_calls: [],
            raw_event_refs: [],
          },
        }
      : {}),
  };
}

export function buildTurnContext(
  turnId: string,
  draft: ParsedSessionMetadata,
  groupAtoms: readonly ConversationAtom[],
  contextAtoms: readonly ConversationAtom[],
  fragmentById: Map<string, SourceFragment>,
  edges: readonly AtomEdge[],
  buildIndex?: TurnContextBuildIndex,
): TurnContextProjection {
  const assistantReplies: TurnContextProjection["assistant_replies"] = [];
  const systemMessages: TurnContextProjection["system_messages"] = [];
  const toolCalls: ToolCallProjection[] = [];
  const rawEventRefs = new Set<string>();
  const replyIdByAtomId = new Map<string, string>();
  const toolCallIdsByReplyId = new Map<string, string[]>();
  let toolSequence = 0;
  let activeModel = draft.model;
  const contextIndex: TurnContextBuildIndex =
    buildIndex ??
    {
      atomById: new Map(contextAtoms.map((atom) => [atom.id, atom])),
      contextAtomIds: new Set(contextAtoms.map((atom) => atom.id)),
      edgeIndex: buildTurnContextEdgeIndex(edges),
    };

  for (const atom of groupAtoms) {
    for (const fragmentId of atom.fragment_refs) {
      const recordId = fragmentById.get(fragmentId)?.record_id;
      if (recordId) rawEventRefs.add(recordId);
    }
  }
  const signalsByReply = new Map<number, ConversationAtom[]>();
  const replyIndexByMessageId = new Map<string, number>();
  const pendingSignals: ConversationAtom[] = [];
  let currentReplyIndex = -1;
  for (const atom of contextAtoms) {
    for (const fragmentId of atom.fragment_refs) {
      const recordId = fragmentById.get(fragmentId)?.record_id;
      if (recordId) rawEventRefs.add(recordId);
    }
  }

  for (const atom of contextAtoms) {
    if (atom.payload.usage_unassigned === true) continue;
    if (atom.content_kind === "meta_signal" && atom.payload.signal_kind === "model_signal") {
      const signalModel = asString(atom.payload.model);
      if (signalModel) activeModel = signalModel;
      continue;
    }
    if (atom.actor_kind === "system" && atom.content_kind === "text" && atom.display_policy !== "hide") {
      const content = asString(atom.payload.text) ?? "";
      const masked = contextIndex.formatContextBodies === false ? undefined : applyMaskTemplates(content, "system_message");
      systemMessages.push({
        id: stableId("system-message", draft.source_id, draft.id, atom.id),
        content,
        display_segments: masked?.display_segments ?? [],
        position: "interleaved",
        sequence: systemMessages.length,
        created_at: atom.time_key,
      });
      continue;
    }
    if (atom.actor_kind === "assistant" && atom.content_kind === "text" && atom.display_policy !== "hide") {
      const replyId = stableId("assistant-reply", draft.source_id, draft.id, atom.id);
      replyIdByAtomId.set(atom.id, replyId);
      const content = asString(atom.payload.text) ?? "";
      const masked = applyMaskTemplates(content, "assistant_reply");
      const tokenUsage = extractTokenUsageFromPayload(atom.payload);
      const replyModel =
        asString(atom.payload.model) ??
        tokenUsage?.model ??
        activeModel ??
        draft.model ??
        "unknown";
      assistantReplies.push({
        id: replyId,
        content,
        canonical_text: masked.canonical_text,
        display_segments: masked.display_segments,
        content_preview: truncate(masked.canonical_text || content, 140),
        token_usage: tokenUsage,
        token_count: extractTokenCountFromPayload(atom.payload) ?? tokenUsage?.total_tokens,
        model: replyModel,
        created_at: atom.time_key,
        tool_call_ids: [],
        stop_reason: extractStopReasonFromPayload(atom.payload),
      });
      currentReplyIndex = assistantReplies.length - 1;
      if (replyModel !== "unknown") activeModel = replyModel;
      const replyMessageId = asString(atom.payload.message_id);
      if (replyMessageId) replyIndexByMessageId.set(replyMessageId, currentReplyIndex);
      if (pendingSignals.length > 0) {
        const signals = signalsByReply.get(currentReplyIndex) ?? [];
        for (const pending of pendingSignals) signals.push(pending);
        signalsByReply.set(currentReplyIndex, signals);
        pendingSignals.length = 0;
      }
      continue;
    }
    if (atom.content_kind === "meta_signal" && atom.payload.signal_kind === "token_usage_signal") {
      routeTokenUsageSignal(atom, replyIndexByMessageId, currentReplyIndex, signalsByReply, pendingSignals);
    }
  }

  flushTrailingSignals(pendingSignals, assistantReplies.length, signalsByReply);
  applyTokenUsageSignalsToReplies(assistantReplies, signalsByReply);

  const lastAssistantReplyId = () => assistantReplies.at(-1)?.id ?? stableId("assistant-reply", draft.id, "synthetic");
  for (const atom of contextAtoms) {
    if (atom.content_kind !== "tool_call" || atom.display_policy === "hide") continue;
    const spawnedFromAtomId = contextIndex.edgeIndex.spawnedFromAtomIdByToolAtomId.get(atom.id);
    const replyId = spawnedFromAtomId ? replyIdByAtomId.get(spawnedFromAtomId) ?? lastAssistantReplyId() : lastAssistantReplyId();
    const inputJson = contextIndex.formatContextBodies === false ? "" : JSON.stringify(atom.payload.input ?? {});
    const maskedInput = contextIndex.formatContextBodies === false ? undefined : applyMaskTemplates(inputJson, "tool_input");
    const resultAtomId = contextIndex.edgeIndex.toolResultAtomIdByToolAtomId.get(atom.id);
    const resultAtom =
      resultAtomId && contextIndex.contextAtomIds.has(resultAtomId)
        ? contextIndex.atomById.get(resultAtomId)
        : undefined;
    const statusInfo = detectToolResultStatus(resultAtom);
    const durationMs = resolveToolCallDurationMs(atom, resultAtom);
    const toolCall: ToolCallProjection = {
      id: stableId("tool-call", draft.source_id, draft.id, atom.id),
      tool_name: asString(atom.payload.tool_name) ?? "tool_call",
      input: isObject(atom.payload.input) ? atom.payload.input : {},
      input_summary: truncate(maskedInput?.canonical_text || inputJson, 140),
      input_display_segments: maskedInput?.display_segments ?? [],
      status: statusInfo.status,
      ...(statusInfo.errorMessage ? { error_message: statusInfo.errorMessage } : {}),
      ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      reply_id: replyId,
      sequence: toolSequence++,
      created_at: atom.time_key,
    };

    if (resultAtom && typeof resultAtom.payload.output === "string") {
      const output = resultAtom.payload.output;
      const maskedOutput = contextIndex.formatContextBodies === false ? undefined : applyMaskTemplates(output, "tool_output");
      toolCall.output = output;
      toolCall.output_preview = maskedOutput ? truncate(maskedOutput.canonical_text || output, 140) : undefined;
      toolCall.output_display_segments = maskedOutput?.display_segments;
    }
    toolCalls.push(toolCall);
    let replyToolCallIds = toolCallIdsByReplyId.get(replyId);
    if (!replyToolCallIds) {
      replyToolCallIds = [];
      toolCallIdsByReplyId.set(replyId, replyToolCallIds);
    }
    replyToolCallIds.push(toolCall.id);
  }

  for (const reply of assistantReplies) {
    reply.tool_call_ids = toolCallIdsByReplyId.get(reply.id) ?? [];
  }

  return {
    turn_id: turnId,
    system_messages: systemMessages,
    assistant_replies: assistantReplies,
    tool_calls: toolCalls,
    raw_event_refs: Array.from(rawEventRefs),
  };
}

export function summarizeAssistantReplyUsage(
  replies: TurnContextProjection["assistant_replies"],
): TokenUsageMetrics | undefined {
  return summarizeReplyTokenUsage(replies);
}

export function summarizeAssistantReplyPrimaryModel(
  replies: TurnContextProjection["assistant_replies"],
): string | undefined {
  return replies.find((reply) => reply.model)?.model;
}

function summarizeReplyTokenUsage(replies: readonly ReplyTokenTarget[]): TokenUsageMetrics | undefined {
  let total: TokenUsageMetrics | undefined;
  for (const reply of replies) {
    if (reply.token_usage) total = mergeTokenUsageMetrics(total, reply.token_usage);
  }
  return total;
}

function routeTokenUsageSignal(
  atom: ConversationAtom,
  replyIndexByMessageId: ReadonlyMap<string, number>,
  currentReplyIndex: number,
  signalsByReply: Map<number, ConversationAtom[]>,
  pendingSignals: ConversationAtom[],
): void {
  const signalMessageId = asString(atom.payload.message_id);
  const matchedReplyIndex =
    signalMessageId !== undefined ? replyIndexByMessageId.get(signalMessageId) : undefined;
  if (signalMessageId !== undefined && matchedReplyIndex === undefined) {
    pendingSignals.push(atom);
    return;
  }
  const targetReplyIndex = matchedReplyIndex ?? currentReplyIndex;
  if (targetReplyIndex >= 0) {
    let signals = signalsByReply.get(targetReplyIndex);
    if (!signals) {
      signals = [];
      signalsByReply.set(targetReplyIndex, signals);
    }
    signals.push(atom);
  } else {
    pendingSignals.push(atom);
  }
}

function flushTrailingSignals(
  pendingSignals: ConversationAtom[],
  replyCount: number,
  signalsByReply: Map<number, ConversationAtom[]>,
): void {
  if (pendingSignals.length === 0 || replyCount === 0) return;
  const lastReplyIndex = replyCount - 1;
  const signals = signalsByReply.get(lastReplyIndex) ?? [];
  for (const pending of pendingSignals) signals.push(pending);
  signalsByReply.set(lastReplyIndex, signals);
  pendingSignals.length = 0;
}

function applyTokenUsageSignalsToReplies(
  replies: readonly ReplyTokenTarget[],
  signalsByReply: ReadonlyMap<number, readonly ConversationAtom[]>,
): void {
  if (replies.length === 0 || signalsByReply.size === 0) return;
  for (const [replyIndex, signals] of signalsByReply.entries()) {
    const reply = replies[replyIndex];
    if (!reply || signals.length === 0) continue;

    const hasDeltas = signals.some((s) => isObject(s.payload.delta_token_usage));
    const isCodexCumulativeWithinTurn = signals.every(
      (s) => s.payload.source_event_type === "token_count",
    );
    let resolvedUsage: TokenUsageMetrics | undefined;

    if (hasDeltas) {
      for (const signal of signals) {
        const delta = extractTokenUsageFromPayload(
          isObject(signal.payload.delta_token_usage) ? { token_usage: signal.payload.delta_token_usage } : {},
        );
        resolvedUsage = mergeTokenUsageMetrics(resolvedUsage, delta);
      }
    } else if (isCodexCumulativeWithinTurn) {
      resolvedUsage = extractTokenUsageFromPayload(signals.at(-1)!.payload);
    } else {
      for (const signal of signals) {
        resolvedUsage = mergeTokenUsageMetrics(resolvedUsage, extractTokenUsageFromPayload(signal.payload));
      }
    }

    if (resolvedUsage) {
      reply.token_usage = resolvedUsage;
      reply.token_count = resolvedUsage.total_tokens ?? reply.token_count;
      if (resolvedUsage.model && reply.model === "unknown") {
        reply.model = resolvedUsage.model;
      }
      if (!reply.stop_reason) {
        reply.stop_reason = extractStopReasonFromPayload(signals.at(-1)!.payload);
      }
    }
  }
}
