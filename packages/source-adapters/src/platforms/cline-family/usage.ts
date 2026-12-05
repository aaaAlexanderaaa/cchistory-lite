/**
 * Role: Token and cache-accounting normalization for Cline and Roo Code API request
 * records, legacy `api_req_started` + `api_req_finished` merging, and extra spend
 * records (`deleted_api_reqs`, `subagent_usage`, Roo `condense_context`).
 * Out of scope: Disk I/O, message text classification, and fragment construction.
 */
import { asNumber, asString, isObject, safeJsonParse } from "../../core/type-guards.js";
import type { TokenUsageLike } from "../runtime-types.js";
import type { ClineFamilyPlatform } from "./roots.js";

/**
 * Roo Code v3.29.5 (commit 416fa5727e, released 2025-11-01) unified Anthropic and
 * OpenAI `api_req_started.tokensIn` to represent total input tokens inclusive of
 * `cacheReads + cacheWrites`. Earlier Roo Code tasks kept Anthropic `tokensIn`
 * exclusive while OpenAI `tokensIn` included cached tokens.
 */
export const ROO_CODE_GROSS_INPUT_FROM_MS = Date.UTC(2025, 10, 1);

export interface NormalizedClineApiMetrics {
  usage: TokenUsageLike;
  apiProtocol?: string;
  cancelReason?: string;
  streamingFailedMessage?: string;
  rawRequest?: string;
}

function nonNegNumber(value: unknown): number | undefined {
  const num = asNumber(value);
  if (num === undefined || !Number.isFinite(num) || num < 0) return undefined;
  return num;
}

function isOpenAiProtocol(apiProtocol: string | undefined): boolean {
  if (!apiProtocol) return false;
  const lower = apiProtocol.trim().toLowerCase();
  const tail = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  return tail === "openai" || tail === "openai-native" || tail === "openai-compatible";
}

export function parseClineApiReqPayload(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  const parsed = safeJsonParse(text);
  return isObject(parsed) ? parsed : undefined;
}

export function payloadHasUsageNumbers(payload: Record<string, unknown> | undefined): boolean {
  if (!payload) return false;
  const fields = [payload.tokensIn, payload.tokensOut, payload.cacheWrites, payload.cacheReads, payload.cost];
  return fields.some((value) => {
    const num = nonNegNumber(value);
    return num !== undefined && num > 0;
  });
}

/**
 * Normalize one `api_req_started` / `deleted_api_reqs` / `subagent_usage` JSON
 * payload into canonical exclusive token buckets:
 *   `total_tokens = input_tokens + cache_read_input_tokens + cache_creation_input_tokens + output_tokens`.
 */
export function normalizeClineFamilyApiUsage(input: {
  platform: ClineFamilyPlatform;
  payload: Record<string, unknown>;
  ts?: number;
  model?: string;
  providerId?: string;
}): NormalizedClineApiMetrics | undefined {
  const { platform, payload, ts, model, providerId } = input;
  const rawIn = nonNegNumber(payload.tokensIn);
  const out = nonNegNumber(payload.tokensOut);
  const cacheReads = nonNegNumber(payload.cacheReads);
  const cacheWrites = nonNegNumber(payload.cacheWrites);
  const cost = nonNegNumber(payload.cost);
  const apiProtocol = asString(payload.apiProtocol)?.trim();
  const cancelReason = asString(payload.cancelReason)?.trim();
  const streamingFailedMessage = asString(payload.streamingFailedMessage)?.trim();
  const rawRequest = asString(payload.request);

  const hasPositiveTokens = (rawIn ?? 0) > 0 || (out ?? 0) > 0 || (cacheReads ?? 0) > 0 || (cacheWrites ?? 0) > 0;
  const hasPositiveCost = cost !== undefined && cost > 0;
  if (!hasPositiveTokens && !hasPositiveCost) {
    return undefined;
  }

  const cr = cacheReads ?? 0;
  const cw = cacheWrites ?? 0;
  const o = out ?? 0;
  let uncachedInput = rawIn ?? 0;

  if (platform === "roo_code") {
    const grossIncludesCache =
      (ts !== undefined && ts >= ROO_CODE_GROSS_INPUT_FROM_MS) || isOpenAiProtocol(apiProtocol);
    if (grossIncludesCache && rawIn !== undefined) {
      uncachedInput = Math.max(0, rawIn - cr - cw);
    }
  } else {
    // Classic Cline `ui_messages.json` stores exclusive `tokensIn`, except the
    // OpenAI-compatible handler (`providerId === "openai"`) passes raw
    // `prompt_tokens` without subtracting `cached_tokens` (cline/cline#11037).
    const isClineOpenAiCompatDoubleCount =
      providerId?.trim().toLowerCase() === "openai" && cr > 0 && rawIn !== undefined && rawIn >= cr;
    if (isClineOpenAiCompatDoubleCount) {
      uncachedInput = Math.max(0, rawIn - cr);
    }
  }

  const totalTokens = hasPositiveTokens ? uncachedInput + cr + cw + o : undefined;
  const usage: TokenUsageLike = {
    ...(hasPositiveTokens ? { input_tokens: uncachedInput, output_tokens: o } : {}),
    ...(cacheReads !== undefined && cacheReads > 0 ? { cache_read_input_tokens: cacheReads } : {}),
    ...(cacheWrites !== undefined && cacheWrites > 0 ? { cache_creation_input_tokens: cacheWrites } : {}),
    ...(totalTokens !== undefined ? { total_tokens: totalTokens } : {}),
    ...(hasPositiveCost ? { reported_cost_usd: cost } : {}),
    ...(model ? { model } : {}),
  };

  return {
    usage,
    ...(apiProtocol ? { apiProtocol } : {}),
    ...(cancelReason ? { cancelReason } : {}),
    ...(streamingFailedMessage ? { streamingFailedMessage } : {}),
    ...(rawRequest ? { rawRequest } : {}),
  };
}

/**
 * Normalize v3.58+ `api_conversation_history.json` `ClineStorageMessage.metrics`
 * when falling back to API history without `ui_messages.json`.
 * Upstream `metrics.tokens.prompt` includes `cached`.
 */
export function normalizeClineApiHistoryMetrics(
  metrics: unknown,
  model?: string,
): TokenUsageLike | undefined {
  if (!isObject(metrics)) return undefined;
  const tokens = isObject(metrics.tokens) ? metrics.tokens : undefined;
  const prompt = nonNegNumber(tokens?.prompt);
  const completion = nonNegNumber(tokens?.completion);
  const cached = nonNegNumber(tokens?.cached);
  const cost = nonNegNumber(metrics.cost);

  const hasPositiveTokens = (prompt ?? 0) > 0 || (completion ?? 0) > 0 || (cached ?? 0) > 0;
  const hasPositiveCost = cost !== undefined && cost > 0;
  if (!hasPositiveTokens && !hasPositiveCost) return undefined;

  const cr = cached ?? 0;
  const o = completion ?? 0;
  const uncachedInput = prompt !== undefined ? Math.max(0, prompt - cr) : 0;
  return {
    ...(hasPositiveTokens ? { input_tokens: uncachedInput, output_tokens: o } : {}),
    ...(cr > 0 ? { cache_read_input_tokens: cr } : {}),
    ...(hasPositiveTokens ? { total_tokens: uncachedInput + cr + o } : {}),
    ...(hasPositiveCost ? { reported_cost_usd: cost } : {}),
    ...(model ? { model } : {}),
  };
}
