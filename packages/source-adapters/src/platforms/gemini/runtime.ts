// Emit Gemini message fragments and one usage event per recorded model message.
// Conversation replay is upstream; canonical owns turn assignment and totals.
import type { RawRecord } from "@cchistory/domain";
import { parseGenericConversationRecord } from "../generic/runtime.js";
import type { FragmentBuildContextLike, GenericParseRuntimeHelpers, SessionDraftLike } from "../runtime-types.js";

export function parseGeminiRecord(
  context: FragmentBuildContextLike,
  record: RawRecord,
  parsed: Record<string, unknown>,
  draft: SessionDraftLike,
  helpers: GenericParseRuntimeHelpers,
) {
  const usage = parsed.role === "assistant" ? helpers.extractTokenUsage(parsed.usage) : undefined;
  const result = parseGenericConversationRecord(context, record,
    usage ? { ...parsed, usage: undefined } : parsed, draft, helpers);
  if (usage) {
    const model = helpers.asString(parsed.model) ?? usage.model;
    const messageId = helpers.asString(parsed.id);
    if (messageId) {
      for (const fragment of result.fragments) {
        if (fragment.fragment_kind === "text" && fragment.payload.actor_kind === "assistant") {
          fragment.payload.message_id = messageId;
        }
      }
    }
    result.fragments.push(helpers.createTokenUsageFragment(context, record, result.fragments.length,
      helpers.coerceIso(parsed.timestamp) ?? record.observed_at, { ...usage, model }, undefined, {
        scope: "call", independent_usage_event_id: record.id,
        source_event_type: "gemini", call_kind: "model_call", message_id: messageId,
      }));
  }
  return result;
}
