// Decode CodeBuddy's provider response envelope and normalize both inclusive (OpenAI/AI-SDK)
// and exclusive (Anthropic) prompt token counters without losing 1-hour cache write splits.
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
  const rawPromptDetails = isObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined;
  const rawCompletionDetails = isObject(raw.completion_tokens_details) ? raw.completion_tokens_details : undefined;
  const rawPrompt = asNumber(raw.prompt_tokens);
  const camelInput = asNumber(usage.inputTokens);
  const snakeUsageInput = asNumber(usage.input_tokens);
  const nestedInput = asNumber(nested.input_tokens);
  const input = rawPrompt ?? camelInput ?? snakeUsageInput ?? nestedInput;
  const cached =
    asNumber(rawPromptDetails?.cached_tokens) ??
    detailRead ??
    asNumber(usage.cacheReadTokens) ??
    asNumber(usage.cache_read_input_tokens) ??
    asNumber(nested.cache_read_input_tokens);
  const usageTtl = isObject(usage.cache_creation) ? usage.cache_creation : undefined;
  const nestedTtl = isObject(nested.cache_creation) ? nested.cache_creation : undefined;
  const hourWrite =
    asNumber(usage.cache_creation_1h_input_tokens) ??
    asNumber(usageTtl?.ephemeral_1h_input_tokens) ??
    asNumber(nested.cache_creation_1h_input_tokens) ??
    asNumber(nestedTtl?.ephemeral_1h_input_tokens);
  const shortWrite =
    asNumber(usageTtl?.ephemeral_5m_input_tokens) ??
    asNumber(nestedTtl?.ephemeral_5m_input_tokens);
  const declaredWrite =
    asNumber(usage.cacheCreationTokens) ??
    asNumber(usage.cache_creation_input_tokens) ??
    asNumber(nested.cache_creation_input_tokens);
  const cacheWrite = shortWrite !== undefined || hourWrite !== undefined
    ? Math.max(declaredWrite ?? 0, (shortWrite ?? 0) + (hourWrite ?? 0))
    : declaredWrite;
  // OpenAI Chat (`raw.prompt_tokens`), CodeBuddy camelCase (`usage.inputTokens`), and
  // OpenAI Responses (`input_tokens_details`) report cache tokens inside `input`; pure
  // Anthropic snake_case (`input_tokens` + `cache_read_input_tokens`) reports uncached input directly.
  const inputIsInclusive =
    rawPrompt !== undefined ||
    camelInput !== undefined ||
    (snakeUsageInput !== undefined && detailRead !== undefined);
  const uncachedInput =
    input === undefined
      ? undefined
      : inputIsInclusive
        ? Math.max(0, input - (cached ?? 0) - (cacheWrite ?? 0))
        : input;
  const output = asNumber(raw.completion_tokens) ?? asNumber(usage.outputTokens) ?? asNumber(usage.output_tokens) ?? asNumber(nested.output_tokens);
  const declaredTotal = asNumber(raw.total_tokens) ?? asNumber(usage.totalTokens) ?? asNumber(nested.total_tokens);
  const partTotal = [uncachedInput, cached, cacheWrite, output].some(v => v !== undefined)
    ? (uncachedInput ?? 0) + (cached ?? 0) + (cacheWrite ?? 0) + (output ?? 0)
    : undefined;
  const tokens: Record<string, number | undefined> = {
    input_tokens: uncachedInput,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: cacheWrite,
    ...(hourWrite !== undefined && hourWrite > 0
      ? { cache_creation_1h_input_tokens: Math.min(hourWrite, cacheWrite ?? hourWrite) }
      : {}),
    output_tokens: output,
    reasoning_output_tokens: asNumber(rawCompletionDetails?.reasoning_tokens) ?? asNumber(outputDetails?.reasoning_tokens),
    total_tokens: partTotal !== undefined ? Math.max(partTotal, declaredTotal ?? 0) : declaredTotal,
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
