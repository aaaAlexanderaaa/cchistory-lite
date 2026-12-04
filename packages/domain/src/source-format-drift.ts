/**
 * Role: Domain types for canonical upstream source format-drift diagnostics.
 * Out of scope: Threshold constants, detection heuristics, and CLI rendering.
 */
import type { SourcePlatform } from "./index.js";

export type SourceFormatDriftCode =
  | "source_blobs_without_sessions"
  | "high_unrecognized_record_ratio"
  | "usage_capable_source_zero_tokens";

export interface SourceFormatDriftWarning {
  code: SourceFormatDriftCode;
  severity: "warning";
  source_id: string;
  slot_id: string;
  platform: SourcePlatform;
  display_name: string;
  detail: string;
  metrics: Record<string, number>;
}
