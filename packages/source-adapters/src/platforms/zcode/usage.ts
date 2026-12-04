/** Normalizes ZCode model identifiers and the AI SDK's inclusive cache and reasoning fields across SQLite generations. */
import { asNumber, asString, isObject } from "../../core/type-guards.js";

export function zcodeModel(message: Record<string, unknown>): string | undefined {
  const model = isObject(message.model) ? message.model : undefined;
  return asString(message.modelId) ?? asString(message.modelID) ??
    asString(model?.id) ?? asString(model?.modelID);
}

export function normalizeZcodeTokenUsage(
  rawTokens: unknown,
  parsedMessage: Record<string, unknown>,
  overrideCost?: unknown,
) {
  const reportedCost = asNumber(overrideCost) ?? asNumber(parsedMessage.cost);
  const hasPositiveCost = reportedCost !== undefined && reportedCost > 0;
  if (!isObject(rawTokens)) {
    return hasPositiveCost ? { reported_cost_usd: reportedCost, model: zcodeModel(parsedMessage) } : undefined;
  }
  const cache = isObject(rawTokens.cache) ? rawTokens.cache : undefined;
  const read = asNumber(cache?.read);
  const write = asNumber(cache?.write);
  const input = asNumber(rawTokens.input);
  const output = asNumber(rawTokens.output);
  // ZCode's AI SDK prompt includes cache reads and writes. Output includes reasoning.
  const uncached = input === undefined ? undefined : Math.max(0, input - (read ?? 0) - (write ?? 0));
  const total = [uncached, read, write, output].reduce<number>((sum, count) => sum + (count ?? 0), 0);
  const usage = {
    input_tokens: uncached,
    output_tokens: output,
    reasoning_output_tokens: asNumber(rawTokens.reasoning),
    total_tokens: total || asNumber(rawTokens.total),
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
    model: zcodeModel(parsedMessage),
    ...(hasPositiveCost ? { reported_cost_usd: reportedCost } : {}),
  };
  return Object.entries(usage).some(([key, value]) => key !== "model" && typeof value === "number") ? usage : undefined;
}
