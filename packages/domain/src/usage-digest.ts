/**
 * Role: Pure domain contracts for zero-store cross-host and rotated-backup usage digests
 * (`cchistory-lite-usage-digest/v1`), including compact session-event records and minimal
 * external billing entry support.
 * Excludes filesystem/gzip I/O (live-runtime) and digest extraction/dedup math (canonical).
 */

import type { SessionExecutionRole, SourcePlatform } from "./index.js";
import type { ReadStatus } from "./conversation-evidence.js";

export const USAGE_DIGEST_SCHEMA = "cchistory-lite-usage-digest/v1";

export type UsageDigestGranularity = "call" | "session" | "day";

export interface UsageDigestSourceDictEntry {
  /** Native adapter slot or external platform id (e.g. "codex", "antigravity", "openrouter"). */
  platform: SourcePlatform | (string & {});
  label: string;
}

export interface UsageDigestProjectDictEntry {
  /** Canonical project key (e.g. "remote:github.com/org/repo" or "dir:my-app" or "unassigned"). */
  key: string;
  label: string;
  repo_remote?: string | null;
}

/**
 * Compact tuple representing one usage event inside a session.
 * Index order:
 *   0: timestamp_ms (UTC epoch ms)
 *   1: model_idx (index into digest.models)
 *   2: role_code (0 = main, 1 = subagent, 2 = custom_agent)
 *   3: agent_idx (-1 if none, else index into digest.agents)
 *   4: scope_code (0 = call, 1 = session, 2 = day)
 *   5: turn_key (opaque/hashed turn id or null)
 *   6: input_tokens
 *   7: cache_read_input_tokens
 *   8: cache_creation_input_tokens
 *   9: output_tokens
 *  10: reasoning_output_tokens
 *  11: total_tokens
 *  12: reported_cost_usd (optional, for external billing sources)
 */
export type UsageDigestEventTuple =
  | [
      timestamp_ms: number,
      model_idx: number,
      role_code: 0 | 1 | 2,
      agent_idx: number,
      scope_code: 0 | 1 | 2,
      turn_key: string | null,
      input_tokens: number,
      cache_read_input_tokens: number,
      cache_creation_input_tokens: number,
      output_tokens: number,
      reasoning_output_tokens: number,
      total_tokens: number,
    ]
  | [
      timestamp_ms: number,
      model_idx: number,
      role_code: 0 | 1 | 2,
      agent_idx: number,
      scope_code: 0 | 1 | 2,
      turn_key: string | null,
      input_tokens: number,
      cache_read_input_tokens: number,
      cache_creation_input_tokens: number,
      output_tokens: number,
      reasoning_output_tokens: number,
      total_tokens: number,
      reported_cost_usd: number | null,
    ];

export interface UsageDigestSessionEntry {
  /** Index into digest.sources. */
  source_idx: number;
  /** Path-independent native session id (for cross-backup deduplication). */
  native_session_id: string;
  /** UTC epoch ms of the earliest event in this session (collision guard across hosts). */
  first_event_ts: number;
  /** UTC epoch ms of the latest event in this session. */
  last_event_ts: number;
  /** Index into digest.projects (-1 for unassigned). */
  project_idx: number;
  /** Optional host override if this digest itself was pre-merged. */
  host_id?: string;
  events: UsageDigestEventTuple[];
}

/**
 * Minimal flat entry format for external billing sources (e.g., OpenRouter, Anthropic Console,
 * OpenAI Usage API) so small converter scripts do not need to build dictionary tables.
 */
export interface UsageDigestFlatEntry {
  /** Either an ISO timestamp or a YYYY-MM-DD calendar date (interpreted as UTC noon unless timestamp is given). */
  timestamp?: string;
  date?: string;
  source: string;
  source_label?: string;
  host_id?: string;
  project?: string;
  repo_remote?: string;
  model: string;
  role?: SessionExecutionRole;
  agent_name?: string;
  granularity?: UsageDigestGranularity;
  session_id?: string;
  turn_id?: string | null;
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
  /** Authoritative USD spend reported by an external billing system when catalog pricing is unavailable or overridden. */
  reported_cost_usd?: number;
}

export interface UsageDigestV1 {
  schema: typeof USAGE_DIGEST_SCHEMA;
  host_id: string;
  origin_label?: string;
  collected_at: string;
  time_range?: {
    start_ts?: number;
    end_ts?: number;
    start_date?: string;
    end_date?: string;
  };
  read_status?: ReadStatus;
  sources?: UsageDigestSourceDictEntry[];
  models?: string[];
  projects?: UsageDigestProjectDictEntry[];
  agents?: string[];
  sessions?: UsageDigestSessionEntry[];
  entries?: UsageDigestFlatEntry[];
}

export interface UsageDigestSourceAudit {
  label: string;
  file_path?: string;
  host_id: string;
  origin_label?: string;
  collected_at?: string;
  session_count: number;
  event_count: number;
  deduped_session_count: number;
  start_date?: string;
  end_date?: string;
  warnings: string[];
}

export interface UsageDigestMergeSummary {
  included_local: boolean;
  digest_file_count: number;
  host_ids: string[];
  total_input_sessions: number;
  retained_sessions: number;
  deduped_overlapping_sessions: number;
  external_flat_entry_count: number;
  sources: UsageDigestSourceAudit[];
  warnings: string[];
}
