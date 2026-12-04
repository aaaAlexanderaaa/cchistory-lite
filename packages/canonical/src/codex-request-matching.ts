/** Reconcile Codex's response IDs with anonymous checkpoints from the same rollout. */
import { asString, extractTokenUsageFromPayload, isObject, type ConversationAtom, type SourceFragment, type TokenUsageMetrics } from "@cchistory/domain";

const components = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens",
  "reasoning_output_tokens", "total_tokens"] as const;

const signature = (usage: TokenUsageMetrics) => components.map(field => usage[field] ?? 0).join("/");

export interface CodexObservation {
  index: number;
  boundary: number;
  atom: ConversationAtom;
  usage: TokenUsageMetrics;
  model?: string;
  cumulative?: TokenUsageMetrics;
  priorVersions?: CodexObservation[];
}

export function pairCodexRequests(requests: Map<string, CodexObservation>, counters: CodexObservation[], compactions: Map<string, number>) {
  const paired = new Map<string, CodexObservation>();
  const used = new Set<number>();
  const intervals = new Map<string, CodexObservation[]>();
  const byIndex = new Map<number, CodexObservation>();
  for (const counter of counters) {
    byIndex.set(counter.index, counter);
    if (!counter.cumulative) continue;
    const key = signature(counter.cumulative);
    const entries = intervals.get(key);
    if (entries) entries.push(counter);
    else intervals.set(key, [counter]);
  }
  // Reserve interval matches first. An adjacent record with equal-sized usage
  // must not claim a checkpoint another response can identify exactly.
  for (const exact of [true, false]) {
    for (const [id, request] of requests) {
      if (paired.has(id)) continue;
      for (const version of [request, ...(request.priorVersions ?? [])]) {
        const compatible = (counter: CodexObservation) => !used.has(counter.index) &&
          (!counter.model || !version.model || version.model === counter.model) &&
          signature(version.usage) === signature(counter.usage) &&
          (exact || (compactions.get(id) ?? Infinity) > Math.max(version.index, counter.index));
        const candidates = exact
          ? version.cumulative ? intervals.get(signature(version.cumulative)) ?? [] : []
          : [byIndex.get(version.index - 1), byIndex.get(version.index + 1)];
        const match = candidates.find(counter => counter && compatible(counter) &&
          (exact || counter.boundary === version.boundary));
        if (match) {
          used.add(match.index);
          paired.set(id, match);
          break;
        }
      }
    }
  }
  return paired;
}

export function copiedCodexForkFragments(child: readonly SourceFragment[], parent?: readonly SourceFragment[]): Set<string> {
  const copied = new Set<string>();
  if (!parent) return copied;
  const identity = (fragment: SourceFragment) => {
    const payload = fragment.payload;
    if (payload.source_event_type === "token_usage_record") return asString(payload.response_id);
    if (payload.source_event_type !== "token_count" || !isObject(payload.cumulative_token_usage)) return undefined;
    const total = extractTokenUsageFromPayload({ token_usage: payload.cumulative_token_usage });
    if (!total) return undefined;
    if (payload.checkpoint_usage_present === false) return `checkpoint-total:${signature(total)}`;
    const last = extractTokenUsageFromPayload(payload);
    return last ? `checkpoint:${signature(total)}:${signature(last)}` : `checkpoint-total:${signature(total)}`;
  };
  const parentIds = new Set(parent.map(identity).filter(Boolean));
  const turns = new Set(parent.map(fragment => asString(fragment.payload.turn_id)).filter(Boolean));
  for (const fragment of child) {
    const turn = asString(fragment.payload.turn_id);
    if (turn && turns.size && !turn.startsWith("rollout-") && !turns.has(turn)) break;
    const id = identity(fragment);
    if (id && parentIds.has(id)) copied.add(fragment.id);
  }
  return copied;
}
