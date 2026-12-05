import type { LossAuditRecord, ReadStatus, SourceStatus } from "@cchistory/domain";

/** This summarizes observed evidence; no_known_gaps is never proof of a native transaction. */
export function summarizeReadStatus(input: {
  sources: readonly SourceStatus[];
  lossAudits: readonly LossAuditRecord[];
  projectionIssueCount: number;
  unknownDirectorySessions?: number;
  limitedScan?: boolean;
  observedDiagnostics?: boolean;
}): ReadStatus {
  const sources = input.sources.filter(s => s.sync_status === "error" || s.error_message).length;
  const losses = input.lossAudits.filter(a => a.severity !== "info").length;
  const unknown = input.unknownDirectorySessions ?? 0;
  const reasons = [sources ? "source_error" : "", losses ? "read_loss" : "", unknown ? "unknown_directory" : "",
    input.projectionIssueCount ? "projection_issue" : "", input.limitedScan ? "limited_scan" : "",
    input.observedDiagnostics ? "observed_diagnostics" : ""].filter(Boolean);
  return { status: sources || losses || unknown || input.projectionIssueCount ? "partial"
    : input.limitedScan || input.observedDiagnostics ? "unverified" : "no_known_gaps",
    reasons, source_error_count: sources, loss_warning_count: losses, unknown_directory_sessions: unknown,
    projection_issue_count: input.projectionIssueCount };
}

function nonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

export function mergeReadStatuses(statuses: readonly (ReadStatus | undefined)[]): ReadStatus {
  let sourceErrors = 0;
  let lossWarnings = 0;
  let unknownDir = 0;
  let projectionIssues = 0;
  let hasPartial = false;
  let hasUnverified = false;
  const reasonSet = new Set<string>();

  for (const entry of statuses) {
    if (!entry) continue;
    sourceErrors += nonNegInt(entry.source_error_count);
    lossWarnings += nonNegInt(entry.loss_warning_count);
    unknownDir += nonNegInt(entry.unknown_directory_sessions);
    projectionIssues += nonNegInt(entry.projection_issue_count);
    if (entry.status === "partial") hasPartial = true;
    else if (entry.status === "unverified") hasUnverified = true;
    for (const reason of entry.reasons ?? []) {
      const trimmed = typeof reason === "string" ? reason.trim() : "";
      if (trimmed) reasonSet.add(trimmed);
    }
  }

  const status: ReadStatus["status"] =
    hasPartial || sourceErrors > 0 || lossWarnings > 0 || unknownDir > 0 || projectionIssues > 0
      ? "partial"
      : hasUnverified || reasonSet.has("limited_scan") || reasonSet.has("observed_diagnostics")
        ? "unverified"
        : "no_known_gaps";

  return {
    status,
    reasons: [...reasonSet],
    source_error_count: sourceErrors,
    loss_warning_count: lossWarnings,
    unknown_directory_sessions: unknownDir,
    projection_issue_count: projectionIssues,
  };
}
