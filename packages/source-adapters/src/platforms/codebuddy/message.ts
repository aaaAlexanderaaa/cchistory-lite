// Decode CodeBuddy's provider response envelope and its cached share of prompt tokens.
import type { SourceFragment } from "@cchistory/domain";
import { asNumber, asString, isObject } from "../../core/type-guards.js";

export function normalizeCodeBuddyMessage(row: Record<string, unknown>): Record<string, unknown> {
  const provider = isObject(row.providerData) ? row.providerData : {};
  const message = isObject(row.message) ? row.message : {};
  const raw = isObject(provider.rawUsage) ? provider.rawUsage : {};
  const usage = isObject(provider.usage) ? provider.usage : {};
  const nested = isObject(message.usage) ? message.usage : {};
  const details = usage.inputTokensDetails ?? usage.input_tokens_details;
  const detailRead = Array.isArray(details)
    ? details.reduce<number>((sum, part) => sum + (isObject(part) ? asNumber(part.cached_tokens) ?? 0 : 0), 0)
    : isObject(details) ? asNumber(details.cached_tokens) : undefined;
  const outputDetails = Array.isArray(usage.outputTokensDetails) ? usage.outputTokensDetails.find(isObject) : undefined;
  const cached = asNumber(raw.prompt_tokens_details?.cached_tokens) ?? detailRead
    ?? asNumber(nested.cache_read_input_tokens);
  const input = asNumber(raw.prompt_tokens) ?? asNumber(usage.inputTokens) ?? asNumber(usage.input_tokens) ?? asNumber(nested.input_tokens);
  const cacheWrite = asNumber(usage.cacheCreationTokens) ?? asNumber(usage.cache_creation_input_tokens) ?? asNumber(nested.cache_creation_input_tokens);
  const tokens = {
    input_tokens: input === undefined ? undefined : Math.max(0, input - (cached ?? 0) - (cacheWrite ?? 0)),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: asNumber(raw.completion_tokens) ?? asNumber(usage.outputTokens) ?? asNumber(usage.output_tokens) ?? asNumber(nested.output_tokens),
    reasoning_output_tokens: asNumber(raw.completion_tokens_details?.reasoning_tokens) ?? asNumber(outputDetails?.reasoning_tokens),
    total_tokens: asNumber(raw.total_tokens) ?? asNumber(usage.totalTokens) ?? asNumber(nested.total_tokens),
  };
  const tool = row.type === "function_call";
  const result = row.type === "function_call_result";
  const content = tool ? [{ type: "tool_call", id: row.callId, name: row.name, arguments: row.arguments }]
    : result ? [{ type: "tool_result", tool_use_id: row.callId, content: row.output }] : row.content ?? message.content;
  return {
    ...row,
    ...(isObject(row.message) ? { message: undefined } : {}),
    role: tool || result ? "assistant" : row.role ?? message.role,
    content,
    model: asString(provider.model) ?? asString(provider.requestModelId) ?? row.model ?? message.model,
    usage: Object.values(tokens).some(n => n !== undefined) ? tokens : row.usage ?? message.usage,
    response_id: provider.messageId,
  };
}

// Later blocks can revise the counters on a response. Preserve every text and tool block.
export function retainFinalCodeBuddyUsage(fragments: SourceFragment[]): void {
  const seen = new Set<string>();
  for (let i = fragments.length - 1; i >= 0; i--) {
    const fragment = fragments[i]!;
    const id = asString(fragment.payload.independent_usage_event_id);
    if (!id) continue;
    if (!seen.has(id)) {
      seen.add(id);
      continue;
    }
    delete fragment.payload.independent_usage_event_id;
    delete fragment.payload.token_usage;
    delete fragment.payload.token_count;
  }
}
