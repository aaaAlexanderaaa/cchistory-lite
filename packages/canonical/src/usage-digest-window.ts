// Role: Assign and reconcile compact usage identities before filtering, including same-time calls.
import type { UsageAggregationRow } from "./usage.js";

/** Only called on owned copies of a complete, unfiltered local session. */
export function identifySessionRows(rows: UsageAggregationRow[], start: number): void {
  rows.sort((a, b) => (a.timestamp_ms || 0) - (b.timestamp_ms || 0) || (a.seq ?? 0) - (b.seq ?? 0));
  const turns = new Map<string, string>();
  let previous = -1;
  let occurrence = 0;
  for (const row of rows) {
    const timestamp = row.timestamp_ms || 0;
    if (timestamp !== previous) {
      previous = timestamp;
      occurrence = 0;
    }
    const turn = row.turn_id;
    if (turn !== null && !turns.has(turn)) turns.set(turn, "t" + (turns.size + 1));
    row.digest_identity = {
      first_event_ts: start,
      occurrence: occurrence++,
      turn_key: turn === null ? null : turns.get(turn)!,
    };
  }
}

export function validateWindowOrigin(raw: unknown, events: unknown[], label: string): void {
  if (raw === undefined) return;
  const { first_event_ts: start, occurrences } = (raw ?? {}) as Record<string, unknown>;
  const invalid = () => new Error("Invalid window_origin in " + label + ".");
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 ||
      !Array.isArray(occurrences) || occurrences.length !== events.length) throw invalid();
  const seen = new Set<string>();
  for (const [index, event] of events.entries()) {
    const ts = Array.isArray(event) ? event[0] : undefined;
    const rank = occurrences[index];
    if (!Number.isSafeInteger(ts) || ts < 0 || (ts > 0 && start > ts) ||
        !Number.isSafeInteger(rank) || rank < 0) throw invalid();
    const key = ts + ":" + rank;
    if (seen.has(key)) throw invalid();
    seen.add(key);
  }
}

function sameUsage(a: UsageAggregationRow, b: UsageAggregationRow): boolean {
  return a.digest_identity?.turn_key === b.digest_identity?.turn_key &&
    a.model === b.model && a.execution_role === b.execution_role && a.agent_name === b.agent_name &&
    (a.usage_scope ?? "session") === (b.usage_scope ?? "session") &&
    a.input_tokens === b.input_tokens && a.cache_read_input_tokens === b.cache_read_input_tokens &&
    a.cache_creation_input_tokens === b.cache_creation_input_tokens &&
    (a.cache_creation_1h_input_tokens ?? 0) === (b.cache_creation_1h_input_tokens ?? 0) &&
    a.output_tokens === b.output_tokens && a.reasoning_output_tokens === b.reasoning_output_tokens &&
    a.total_tokens === b.total_tokens && a.reported_cost_usd === b.reported_cost_usd;
}

/** Inputs ordered by copy preference; never infer identity from a token total alone. */
export function unionSessionWindows(copies: UsageAggregationRow[][], warnings: string[]): UsageAggregationRow[] {
  const selected = new Map<string, UsageAggregationRow>();
  const turns = new Map<string, string>();
  let conflicts = 0;
  const sessionId = copies[0]![0]!.session_id;
  for (const rows of copies) {
    for (const row of rows) {
      const { occurrence, turn_key } = row.digest_identity!;
      const key = (row.timestamp_ms || 0) + ":" + occurrence;
      const existing = selected.get(key);
      if (existing) {
        if (!sameUsage(existing, row)) conflicts++;
        continue;
      }
      row.session_id = sessionId;
      if (turn_key !== null && row.turn_id !== null) {
        if (!turns.has(turn_key)) turns.set(turn_key, row.turn_id);
        row.turn_id = turns.get(turn_key)!;
      }
      selected.set(key, row);
    }
  }
  if (conflicts) warnings.push(conflicts + " conflicting usage event(s) across session windows; kept the preferred copy.");
  return [...selected.values()];
}
