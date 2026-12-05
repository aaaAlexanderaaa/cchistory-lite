/**
 * Role: Pure canonical analyzer detecting silent upstream format drift across
 * scanned sources (records without sessions, elevated unrecognized-fragment
 * ratio, and zero tokens on usage-capable platforms).
 * Out of scope: Adapter parsing, projection repair, and CLI/TUI formatting.
 */
import type {
  LossAuditRecord,
  SessionProjection,
  SourceFormatDriftWarning,
  SourcePlatform,
  SourceStatus,
  UserTurnProjection,
} from "@cchistory/domain";
import { resolveSessionTokenUsage, resolveTurnUsage } from "./usage.js";

export const FORMAT_DRIFT_MIN_RECORDS_FOR_RATIO = 5;
export const FORMAT_DRIFT_MIN_UNRECOGNIZED_AUDITS = 3;
export const FORMAT_DRIFT_UNRECOGNIZED_RECORD_RATIO = 0.25;
export const FORMAT_DRIFT_MIN_SESSIONS_FOR_ZERO_TOKENS = 2;
export const FORMAT_DRIFT_MIN_TURNS_FOR_ZERO_TOKENS = 3;

/**
 * Platforms whose native logs consistently emit token usage for multi-turn
 * conversations with assistant replies. Platforms that legitimately carry
 * text-only or prompt-history-only captures are excluded to avoid false alarms.
 */
export const NATIVE_TOKEN_USAGE_PLATFORMS: ReadonlySet<SourcePlatform> = new Set([
  "codex",
  "claude_code",
  "factory_droid",
  "amp",
  "gemini",
  "openclaw",
  "opencode",
  "zcode",
  "kimi",
  "deepseek_harness",
  "hermes",
  "pi",
  "oh_my_pi",
  "cline",
  "roo_code",
]);

export interface SourceFormatDriftInput {
  sources: readonly SourceStatus[];
  sessions: readonly SessionProjection[];
  turns: readonly UserTurnProjection[];
  loss_audits: readonly LossAuditRecord[];
}

export function detectSourceFormatDrift(input: SourceFormatDriftInput): SourceFormatDriftWarning[] {
  const warnings: SourceFormatDriftWarning[] = [];

  const sessionsBySource = new Map<string, SessionProjection[]>();
  for (const session of input.sessions) {
    const bucket = sessionsBySource.get(session.source_id);
    if (bucket) bucket.push(session);
    else sessionsBySource.set(session.source_id, [session]);
  }

  const turnsBySource = new Map<string, UserTurnProjection[]>();
  for (const turn of input.turns) {
    const bucket = turnsBySource.get(turn.source_id);
    if (bucket) bucket.push(turn);
    else turnsBySource.set(turn.source_id, [turn]);
  }

  const unrecognizedAuditsBySource = new Map<string, number>();
  for (const audit of input.loss_audits) {
    if (audit.severity === "info" || audit.loss_kind !== "unknown_fragment") continue;
    unrecognizedAuditsBySource.set(audit.source_id, (unrecognizedAuditsBySource.get(audit.source_id) ?? 0) + 1);
  }

  for (const source of input.sources) {
    if (source.sync_status === "error" || source.error_message) continue;

    if (
      source.total_blobs > 0 &&
      source.total_records > 0 &&
      source.total_sessions === 0 &&
      source.total_turns === 0
    ) {
      warnings.push({
        code: "source_blobs_without_sessions",
        severity: "warning",
        source_id: source.id,
        slot_id: source.slot_id,
        platform: source.platform,
        display_name: source.display_name,
        detail:
          `${source.display_name} (${source.slot_id}) read ${source.total_blobs} native file(s) and ` +
          `${source.total_records} record(s) without projecting any sessions or turns; ` +
          `the upstream log schema may have changed.`,
        metrics: {
          total_blobs: source.total_blobs,
          total_records: source.total_records,
          total_fragments: source.total_fragments,
          total_atoms: source.total_atoms,
        },
      });
    }

    const unrecognizedCount = unrecognizedAuditsBySource.get(source.id) ?? 0;
    if (
      source.total_records >= FORMAT_DRIFT_MIN_RECORDS_FOR_RATIO &&
      unrecognizedCount >= FORMAT_DRIFT_MIN_UNRECOGNIZED_AUDITS &&
      unrecognizedCount / source.total_records >= FORMAT_DRIFT_UNRECOGNIZED_RECORD_RATIO
    ) {
      const ratioPercent = Math.round((unrecognizedCount / source.total_records) * 100);
      warnings.push({
        code: "high_unrecognized_record_ratio",
        severity: "warning",
        source_id: source.id,
        slot_id: source.slot_id,
        platform: source.platform,
        display_name: source.display_name,
        detail:
          `${source.display_name} (${source.slot_id}) recorded ${unrecognizedCount} unrecognized ` +
          `record fragment(s) across ${source.total_records} record(s) (${ratioPercent}%); ` +
          `the upstream format may have introduced unhandled record shapes.`,
        metrics: {
          unrecognized_audits: unrecognizedCount,
          total_records: source.total_records,
          ratio_percent: ratioPercent,
        },
      });
    }

    if (
      NATIVE_TOKEN_USAGE_PLATFORMS.has(source.platform) &&
      source.total_sessions >= FORMAT_DRIFT_MIN_SESSIONS_FOR_ZERO_TOKENS &&
      source.total_turns >= FORMAT_DRIFT_MIN_TURNS_FOR_ZERO_TOKENS
    ) {
      const sourceSessions = sessionsBySource.get(source.id) ?? [];
      const sourceTurns = turnsBySource.get(source.id) ?? [];
      const turnsWithReplies = sourceTurns.filter((turn) => turn.context_summary.assistant_reply_count > 0);
      if (turnsWithReplies.length > 0 && !sourceHasPositiveTokenUsage(sourceSessions, sourceTurns)) {
        warnings.push({
          code: "usage_capable_source_zero_tokens",
          severity: "warning",
          source_id: source.id,
          slot_id: source.slot_id,
          platform: source.platform,
          display_name: source.display_name,
          detail:
            `${source.display_name} (${source.slot_id}) projected ${source.total_sessions} sessions ` +
            `and ${source.total_turns} turns (${turnsWithReplies.length} with assistant replies) ` +
            `with zero recorded token usage; upstream token telemetry fields may have moved.`,
          metrics: {
            total_sessions: source.total_sessions,
            total_turns: source.total_turns,
            turns_with_replies: turnsWithReplies.length,
          },
        });
      }
    }
  }

  return warnings;
}

function sourceHasPositiveTokenUsage(
  sessions: readonly SessionProjection[],
  turns: readonly UserTurnProjection[],
): boolean {
  for (const turn of turns) {
    const usage = resolveTurnUsage(turn);
    if ((usage?.total_tokens ?? 0) > 0) return true;
  }
  const turnsBySession = new Map<string, UserTurnProjection[]>();
  for (const turn of turns) {
    const bucket = turnsBySession.get(turn.session_id);
    if (bucket) bucket.push(turn);
    else turnsBySession.set(turn.session_id, [turn]);
  }
  for (const session of sessions) {
    const usage = resolveSessionTokenUsage(turnsBySession.get(session.id) ?? [], session);
    if ((usage?.total_tokens ?? 0) > 0) return true;
  }
  return false;
}
