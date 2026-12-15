// Role: Separate measured calls and clock times from coarser usage and invoice records.
import type { UsageStatsDimension } from "@cchistory/domain";
import type { UsageAggregationRow } from "./usage.js";

export function observedCalls(row: Pick<UsageAggregationRow, "is_call_event" | "usage_scope">): 0 | 1 {
  return row.is_call_event === false || (row.usage_scope && row.usage_scope !== "call") ? 0 : 1;
}

export function hasSession(row: UsageAggregationRow): boolean {
  return !row.external_entry || Boolean(row.native_session_id);
}

export function supportsDimension(row: UsageAggregationRow, dimension: UsageStatsDimension): boolean {
  if (dimension === "session") return hasSession(row);
  if (dimension === "hour" || dimension === "hour_of_day") {
    return row.usage_scope !== "day" && Number.isFinite(row.timestamp_ms);
  }
  return true;
}
