/**
 * Role: Public live-runtime option contracts, snapshot data shapes, reference
 * errors, and shared compact preview masking helper.
 * Out of scope: Filesystem I/O, scan orchestration, and snapshot indexing.
 */
import type {
  AskUserQuestionTurn,
  ConversationEvidence,
  DelegatedChildProjection,
  Host,
  LossAuditRecord,
  ProjectIdentity,
  SessionContributionProjection,
  SessionProjection,
  SessionRelatedWorkProjection,
  SessionToolCallSummary,
  SourceFragment,
  SourceStatus,
  SourceSyncPayload,
  TurnContextProjection,
  UserTurnProjection,
} from "@cchistory/domain";
import { FAMILY_IO_PREVIEW_CHARS } from "@cchistory/canonical";
import { applyMaskTemplates, type SourceProbeProgressEvent, type SourceReadBudget } from "@cchistory/source-adapters";
import type { ReadDiagnosticSink } from "./diagnostics.js";
import type { ScanGuardEvent, ScanGuardProfile, ScanLockDeps, ScanWatchdogDeps } from "./scan-guard.js";

export function maskCompactPreview(
  value: string | undefined,
  kind: "tool_input" | "tool_output" | "user_message",
): string | undefined {
  if (!value?.trim()) return undefined;
  const masked = applyMaskTemplates(value, kind).canonical_text.replace(/\s+/gu, " ").trim();
  if (!masked) return undefined;
  if (kind === "user_message" || masked.length <= FAMILY_IO_PREVIEW_CHARS) return masked;
  return `${masked.slice(0, FAMILY_IO_PREVIEW_CHARS - 1)}…`;
}

export interface LiteSourceRoot {
  sourceRef: string;
  baseDir: string;
}

export interface ResolveLiteSourcesOptions {
  homeDir?: string;
  hostname?: string;
  platform?: NodeJS.Platform;
  appDataDir?: string;
  /** Environment consulted by adapters with a documented home override. */
  env?: NodeJS.ProcessEnv;
  sourceRefs?: readonly string[];
  sourceRoots?: readonly LiteSourceRoot[];
}

export interface ScanLiteHistoryOptions extends ResolveLiteSourcesOptions {
  onDiagnostic?: ReadDiagnosticSink;
  /** Keep masked user/reply text for conversation search, without retaining tool/system context. */
  retainConversationEvidence?: boolean;
  /** Attempt-local native allocation admission, installed by the runtime guard. */
  readBudget?: SourceReadBudget;
  /**
   * Optional lower activity timestamp bound (epoch ms) for windowed read paths
   * such as `stats --since/--start`. When set, archived JSONL session families
   * whose OS mtime and verified content tail both precede the cutoff minus the
   * safety slack may be skipped, with version-guarded fallback on live changes.
   */
  activityAfterMs?: number;
  limitFiles?: number;
  safeMode?: boolean;
  contextMode?: LiteContextMode;
  contextTarget?: LiteContextTarget;
  contextTargets?: readonly LiteContextTarget[];
  sessionRefs?: readonly string[];
  directoryScope?: string;
  sample?: { perSource: number };
  onProgress?: (event: SourceProbeProgressEvent) => void;
  /**
   * Pre-flight / in-flight memory guard. Absent means unguarded: library
   * callers opt in, and the Lite surfaces always do. CCHISTORY_SCAN_GUARD=0
   * (or "false") disables the guard layer for a scan that requests it.
   */
  scanGuard?: ScanGuardRequest;
  onScanGuardEvent?: (event: ScanGuardEvent) => void;
  /** Test injection for the guard; production callers leave this unset. */
  scanGuardDeps?: ScanGuardRuntimeDeps;
}

export interface ScanGuardRequest {
  /** light scans release context after projection; full scans (export, full-context show) retain it. */
  profile: ScanGuardProfile;
  /**
   * Skip only the advisory scan queue (sample / exact-id show).
   * Native read admission, preflight estimation and the watchdog still apply.
   */
  bypass?: boolean;
}

export interface ScanGuardRuntimeDeps {
  lock?: ScanLockDeps;
  watchdog?: ScanWatchdogDeps;
  walkRootBytes?: (root: string, limitFiles?: number) => Promise<number>;
  readAvailableBytes?: () => number | undefined;
  readHeapBytes?: () => number;
}

export type LiteContextMode = "full" | "none" | "matching";

export interface LiteContextTarget {
  kind: "session" | "turn";
  ref: string;
}

export class AmbiguousReferenceError extends Error {
  readonly ref: string;
  readonly candidateIds: string[];

  constructor(ref: string, candidateIds: readonly string[], prefix: boolean) {
    super(
      `${prefix ? "Ambiguous ID prefix" : "Ambiguous reference"} ${JSON.stringify(ref)} matched ${candidateIds.length} objects.`,
    );
    this.name = "AmbiguousReferenceError";
    this.ref = ref;
    this.candidateIds = [...candidateIds];
  }
}

/** An exact session scan could not resolve one of its requested targets. */
export class SessionReferenceNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionReferenceNotFoundError";
  }
}

export interface LiveDirectoryScopeOptions {
  directoryScope?: string;
}

export type LiveSourcePayload = Pick<
  SourceSyncPayload,
  | "source"
  | "blobs"
  | "candidates"
  | "sessions"
  | "turns"
  | "contexts"
  | "ask_user_question_turns"
  | "loss_audits"
> & {
  fragments?: readonly SourceFragment[];
  records?: SourceSyncPayload["records"];
  atoms?: SourceSyncPayload["atoms"];
  related_work?: readonly SessionRelatedWorkProjection[];
  session_contributions?: readonly SessionContributionProjection[];
  delegated_children?: readonly DelegatedChildProjection[];
  conversation_evidence?: ConversationEvidence[];
  unbound_tool_calls?: SessionToolCallSummary[];
};

export interface LiveSnapshotData {
  host: Host;
  sources: SourceStatus[];
  projects: ProjectIdentity[];
  sessions: SessionProjection[];
  related_work: SessionRelatedWorkProjection[];
  session_contributions: SessionContributionProjection[];
  delegated_children: DelegatedChildProjection[];
  turns: UserTurnProjection[];
  contexts: TurnContextProjection[];
  ask_user_question_turns: AskUserQuestionTurn[];
  loss_audits: LossAuditRecord[];
  conversation_evidence?: ConversationEvidence[];
  unbound_tool_calls?: SessionToolCallSummary[];
}

export type LiveSnapshotInputData = Omit<
  LiveSnapshotData,
  "related_work" | "session_contributions" | "delegated_children"
> & {
  related_work?: SessionRelatedWorkProjection[];
  session_contributions?: SessionContributionProjection[];
  delegated_children?: DelegatedChildProjection[];
};

export interface LiveSearchOptions {
  query?: string;
  projectId?: string;
  sourceIds?: readonly string[];
  limit?: number;
  offset?: number;
  directoryScope?: string;
}
