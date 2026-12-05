/**
 * Role: Project `ui_messages.json` (and legacy `claude_messages.json`) arrays into
 * normalized Cline-family seed records (seq dedup, legacy `api_req_finished` pairing,
 * real user prompts, assistant replies, reasoning, compaction, and API usage).
 * Out of scope: Companion disk I/O, tool-event serialization (`ui-tools.ts`), and API-history fallback.
 */
import type { ExtractedSessionSeed } from "../../core/conversation-seeds.js";
import { asNumber, asString, coerceIso, epochMillisToIso, isObject } from "../../core/type-guards.js";
import type { ClineFamilyModelResolver } from "./metadata.js";
import type { ClineFamilySeedDiagnostic } from "./reader.js";
import type { ClineFamilyPlatform } from "./roots.js";
import {
  KNOWN_SILENT_ASK_TYPES,
  KNOWN_SILENT_SAY_TYPES,
  tryEmitUiToolOrResultRecord,
  type UiToolTrackingState,
} from "./ui-tools.js";
import { normalizeClineFamilyApiUsage, parseClineApiReqPayload, payloadHasUsageNumbers } from "./usage.js";

export function messageTimestampMs(raw: unknown): number | undefined {
  const num = asNumber(raw);
  if (num !== undefined && Number.isFinite(num) && num > 0) return num;
  const iso = asString(raw);
  if (iso) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function timestampToIso(tsMs: number | undefined, raw?: unknown): string | undefined {
  if (tsMs !== undefined) return epochMillisToIso(tsMs);
  return coerceIso(raw);
}

/**
 * Newer Cline UI writes carry monotonically increasing `seq` numbers for the
 * same `ts` as a message updates in place. Retain the highest `seq` per slot.
 */
function dedupeUiMessagesBySeq(rawItems: readonly unknown[]): Record<string, unknown>[] {
  const objects = rawItems.filter((item): item is Record<string, unknown> => isObject(item));
  const bestIndexByKey = new Map<string, { index: number; seq: number }>();
  const droppedIndices = new Set<number>();

  for (let index = 0; index < objects.length; index += 1) {
    const item = objects[index]!;
    const seq = asNumber(item.seq);
    const ts = messageTimestampMs(item.ts);
    if (seq === undefined || ts === undefined) continue;
    const key = `${ts}:${asString(item.type) ?? ""}:${asString(item.say) ?? ""}:${asString(item.ask) ?? ""}`;
    const existing = bestIndexByKey.get(key);
    if (!existing) {
      bestIndexByKey.set(key, { index, seq });
    } else if (seq >= existing.seq) {
      droppedIndices.add(existing.index);
      bestIndexByKey.set(key, { index, seq });
    } else {
      droppedIndices.add(index);
    }
  }

  return objects.filter((_, index) => !droppedIndices.has(index));
}

function pairLegacyApiReqFinished(messages: readonly Record<string, unknown>[]): {
  mergedPayloads: Map<number, Record<string, unknown>>;
  consumedFinishedIndices: Set<number>;
} {
  const mergedPayloads = new Map<number, Record<string, unknown>>();
  const consumedFinishedIndices = new Set<number>();

  for (let index = 0; index < messages.length; index += 1) {
    const msg = messages[index]!;
    if (asString(msg.type) !== "say" || asString(msg.say) !== "api_req_started") continue;
    const payload = parseClineApiReqPayload(asString(msg.text));
    if (payloadHasUsageNumbers(payload)) {
      if (payload) mergedPayloads.set(index, payload);
      continue;
    }
    for (let lookahead = index + 1; lookahead < messages.length; lookahead += 1) {
      const candidate = messages[lookahead]!;
      const candidateSay = asString(candidate.say);
      if (asString(candidate.type) === "say" && candidateSay === "api_req_started") break;
      if (asString(candidate.type) === "say" && candidateSay === "api_req_finished") {
        const finishedPayload = parseClineApiReqPayload(asString(candidate.text));
        if (finishedPayload) {
          mergedPayloads.set(index, { ...(payload ?? {}), ...finishedPayload });
          consumedFinishedIndices.add(lookahead);
        }
        break;
      }
    }
    if (!mergedPayloads.has(index) && payload) {
      mergedPayloads.set(index, payload);
    }
  }

  return { mergedPayloads, consumedFinishedIndices };
}

export function buildRecordsFromUiMessages(
  platform: ClineFamilyPlatform,
  rawItems: readonly unknown[],
  modelResolver: ClineFamilyModelResolver,
  records: ExtractedSessionSeed["records"],
  diagnostics: ClineFamilySeedDiagnostic[],
  onUserPrompt: (text: string) => void,
  trackIso: (iso: string | undefined, isRealConversation: boolean) => void,
): void {
  const messages = dedupeUiMessagesBySeq(rawItems);
  const { mergedPayloads, consumedFinishedIndices } = pairLegacyApiReqFinished(messages);
  const hasExplicitTaskSay = messages.some((msg) => asString(msg.type) === "say" && asString(msg.say) === "task");

  let apiCallOrdinal = 0;
  let lastCompletionText: string | undefined;
  let lastEmittedModel: string | undefined;
  const toolState: UiToolTrackingState = {};

  for (let index = 0; index < messages.length; index += 1) {
    if (consumedFinishedIndices.has(index)) continue;
    const msg = messages[index]!;
    const msgType = asString(msg.type);
    const say = asString(msg.say);
    const ask = asString(msg.ask);
    const text = asString(msg.text);
    const reasoning = asString(msg.reasoning);
    const tsMs = messageTimestampMs(msg.ts);
    const iso = timestampToIso(tsMs, msg.ts);
    const pointer = `ui:${index}`;

    if (msgType === "say" && say === "api_req_started") {
      const payload = mergedPayloads.get(index) ?? parseClineApiReqPayload(text);
      const apiProtocol = asString(payload?.apiProtocol)?.trim() ?? asString(msg.apiProtocol)?.trim();
      const resolved = modelResolver.resolveAt({
        ts: tsMs,
        conversationHistoryIndex: asNumber(msg.conversationHistoryIndex),
        apiCallOrdinal,
        messageModelInfo: msg.modelInfo,
        apiProtocol,
      });
      apiCallOrdinal += 1;

      if (resolved.modelId && resolved.modelId !== lastEmittedModel) {
        lastEmittedModel = resolved.modelId;
        records.push({
          pointer: `${pointer}:model`,
          observedAt: iso,
          rawJson: JSON.stringify({
            kind: "model_signal",
            model: resolved.modelId,
            ...(resolved.providerId ? { provider: resolved.providerId } : {}),
            ...(resolved.mode ? { mode: resolved.mode } : {}),
          }),
        });
      }

      if (payload) {
        const normalized = normalizeClineFamilyApiUsage({
          platform,
          payload,
          ts: tsMs,
          model: resolved.modelId,
          providerId: resolved.providerId,
        });
        if (normalized) {
          trackIso(iso, false);
          records.push({
            pointer,
            observedAt: iso,
            rawJson: JSON.stringify({
              kind: "usage",
              call_kind: "api_req_started",
              usage: normalized.usage,
              ...(resolved.modelId ? { model: resolved.modelId } : {}),
              ...(resolved.providerId ? { provider: resolved.providerId } : {}),
              ...(normalized.apiProtocol ? { api_protocol: normalized.apiProtocol } : {}),
              ...(normalized.cancelReason ? { cancel_reason: normalized.cancelReason } : {}),
            }),
          });
        } else if (asString(payload.cancelReason) || asString(payload.streamingFailedMessage)) {
          diagnostics.push({
            code: "cline_family_cancelled_api_request",
            detail: `API request at ${pointer} ended without recorded token usage (${asString(payload.cancelReason) ?? "streaming_failed"}).`,
            severity: "info",
          });
        }
      }
      continue;
    }

    if (msgType === "say" && (say === "deleted_api_reqs" || say === "subagent_usage")) {
      const payload = parseClineApiReqPayload(text);
      if (payload) {
        const resolved = modelResolver.resolveAt({
          ts: tsMs,
          conversationHistoryIndex: asNumber(msg.conversationHistoryIndex),
          apiCallOrdinal: Math.max(0, apiCallOrdinal - 1),
          messageModelInfo: msg.modelInfo,
        });
        const normalized = normalizeClineFamilyApiUsage({
          platform,
          payload,
          ts: tsMs,
          model: resolved.modelId,
          providerId: resolved.providerId,
        });
        if (normalized) {
          trackIso(iso, false);
          records.push({
            pointer,
            observedAt: iso,
            rawJson: JSON.stringify({
              kind: "usage",
              call_kind: say,
              usage: normalized.usage,
              ...(resolved.modelId ? { model: resolved.modelId } : {}),
              ...(resolved.providerId ? { provider: resolved.providerId } : {}),
            }),
          });
        }
      }
      continue;
    }

    if (msgType === "say" && (say === "condense_context" || say === "sliding_window_truncation" || say === "compaction")) {
      const contextCondense = isObject(msg.contextCondense) ? msg.contextCondense : undefined;
      const summary = asString(contextCondense?.summary) ?? text;
      const cost = asNumber(contextCondense?.cost);
      trackIso(iso, false);
      records.push({
        pointer,
        observedAt: iso,
        rawJson: JSON.stringify({
          kind: "compaction",
          event_type: say,
          ...(summary?.trim() ? { summary } : {}),
          ...(cost !== undefined && cost > 0 ? { cost } : {}),
          ...(lastEmittedModel ? { model: lastEmittedModel } : {}),
        }),
      });
      continue;
    }

    // Real user prompts:
    // - Explicit `say: "task"` (v3.58+ / Roo)
    // - Classic Cline v3.45 initial task prompt at index 0 (`say: "text"` when no `say: "task"` exists)
    // - `say: "user_feedback"` follow-up user messages
    const isInitialClassicTaskPrompt =
      index === 0 && !hasExplicitTaskSay && msgType === "say" && say === "text";
    if (msgType === "say" && (say === "task" || say === "user_feedback" || isInitialClassicTaskPrompt)) {
      if (text?.trim()) {
        onUserPrompt(text);
        trackIso(iso, true);
        records.push({
          pointer,
          observedAt: iso,
          rawJson: JSON.stringify({
            kind: "user_text",
            text,
            source_event_type: isInitialClassicTaskPrompt ? "classic_initial_task" : say,
          }),
        });
      }
      lastCompletionText = undefined;
      toolState.lastToolSignature = undefined;
      continue;
    }

    if (msgType === "say" && say === "user_feedback_diff") {
      if (text?.trim()) {
        trackIso(iso, false);
        records.push({
          pointer,
          observedAt: iso,
          rawJson: JSON.stringify({
            kind: "system_context",
            text,
            source_event_type: "user_feedback_diff",
          }),
        });
      }
      continue;
    }

    // Interactive asks that carry an assistant prompt AND an optional in-place user `selected` answer.
    if (msgType === "ask" && (ask === "followup" || ask === "plan_mode_respond")) {
      const parsedAsk = parseClineApiReqPayload(text);
      const assistantPrompt =
        asString(parsedAsk?.question) ??
        asString(parsedAsk?.response) ??
        (!parsedAsk ? text : undefined);
      const selectedAnswer = asString(parsedAsk?.selected)?.trim();
      if (assistantPrompt?.trim()) {
        trackIso(iso, true);
        records.push({
          pointer: `${pointer}:prompt`,
          observedAt: iso,
          rawJson: JSON.stringify({
            kind: "assistant_text",
            text: assistantPrompt,
            ...(reasoning?.trim() ? { reasoning } : {}),
            source_event_type: ask,
          }),
        });
      }
      if (selectedAnswer) {
        const answerIso = tsMs !== undefined ? epochMillisToIso(tsMs + 1) : iso;
        onUserPrompt(selectedAnswer);
        trackIso(answerIso, true);
        records.push({
          pointer: `${pointer}:selected`,
          observedAt: answerIso,
          rawJson: JSON.stringify({
            kind: "user_text",
            text: selectedAnswer,
            source_event_type: `${ask}_selected`,
          }),
        });
      }
      continue;
    }

    if (msgType === "ask" && ask === "act_mode_respond") {
      const parsedAsk = parseClineApiReqPayload(text);
      const assistantPrompt = asString(parsedAsk?.response) ?? (!parsedAsk ? text : undefined);
      if (assistantPrompt?.trim()) {
        trackIso(iso, true);
        records.push({
          pointer,
          observedAt: iso,
          rawJson: JSON.stringify({
            kind: "assistant_text",
            text: assistantPrompt,
            ...(reasoning?.trim() ? { reasoning } : {}),
            source_event_type: "act_mode_respond",
          }),
        });
      }
      continue;
    }

    if (msgType === "say" && say === "reasoning") {
      const thought = text?.trim() || reasoning?.trim();
      if (thought) {
        trackIso(iso, false);
        records.push({
          pointer,
          observedAt: iso,
          rawJson: JSON.stringify({ kind: "reasoning", text: thought }),
        });
      }
      continue;
    }

    if (
      (msgType === "say" && (say === "text" || say === "completion_result" || say === "plan_completion_result")) ||
      (msgType === "ask" && ask === "completion_result")
    ) {
      const cleaned = cleanCompletionText(text);
      if (msgType === "ask" && ask === "completion_result" && (!cleaned || cleaned === lastCompletionText)) {
        continue;
      }
      if (cleaned || reasoning?.trim()) {
        trackIso(iso, true);
        records.push({
          pointer,
          observedAt: iso,
          rawJson: JSON.stringify({
            kind: "assistant_text",
            ...(cleaned ? { text: cleaned } : {}),
            ...(reasoning?.trim() ? { reasoning } : {}),
            source_event_type: say ?? ask,
          }),
        });
        if (say === "completion_result" || ask === "completion_result") {
          lastCompletionText = cleaned;
        }
      }
      continue;
    }

    if (
      tryEmitUiToolOrResultRecord({
        index,
        pointer,
        iso,
        msgType,
        say,
        ask,
        text,
        state: toolState,
        records,
        trackIso,
      })
    ) {
      continue;
    }

    if (
      (msgType === "say" && say && KNOWN_SILENT_SAY_TYPES.has(say)) ||
      (msgType === "ask" && ask && KNOWN_SILENT_ASK_TYPES.has(ask))
    ) {
      continue;
    }

    records.push({
      pointer,
      observedAt: iso,
      rawJson: JSON.stringify({
        kind: "unknown_ui_event",
        type: msgType ?? "unknown",
        ...(say ? { say } : {}),
        ...(ask ? { ask } : {}),
      }),
    });
  }
}

function cleanCompletionText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const cleaned = text.replace(/\s*HAS_CHANGES$/u, "").trim();
  return cleaned || undefined;
}
