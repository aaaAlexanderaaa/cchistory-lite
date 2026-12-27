import type { ParsedSessionMetadata, TokenUsageMetrics } from "@cchistory/domain";
export type { GitProjectEvidence, TokenUsageMetrics, AssistantStopReason } from "@cchistory/domain";
import type {
  ActorKind,
  AtomEdge,
  CandidateKind,
  CapturedBlob,
  ContentKind,
  ConversationAtom,
  DerivedCandidate,
  DisplayPolicy,
  DisplaySegment,
  Host,
  LossAuditRecord,
  ParserCapability,
  OriginKind,
  RawRecord,
  SessionProjection,
  SourceDefinition,
  SourceFragment,
  SourceFormatProfile,
  SourcePlatform,
  SourceStatus,
  SourceSyncPayload,
  StageKind,
  StageRun,
  ToolCallProjection,
  TurnContextProjection,
  UserMessageProjection,
  UserTurnProjection,
  AskUserQuestionTurn,
} from "@cchistory/domain";
import type { ConversationSeedOptions, ExtractedSessionSeed } from "./conversation-seeds.js";

export type {
  ActorKind,
  AtomEdge,
  CandidateKind,
  CapturedBlob,
  ContentKind,
  ConversationAtom,
  DerivedCandidate,
  DisplayPolicy,
  DisplaySegment,
  Host,
  LossAuditRecord,
  ParserCapability,
  OriginKind,
  RawRecord,
  SessionProjection,
  SourceDefinition,
  SourceFragment,
  SourceFormatProfile,
  SourcePlatform,
  SourceStatus,
  SourceSyncPayload,
  StageKind,
  StageRun,
  ToolCallProjection,
  TurnContextProjection,
  UserMessageProjection,
  UserTurnProjection,
};

export interface ProbeOptions {
  /** Parse once, then retain record locators/lengths instead of duplicate native JSON bodies. */
  retain_raw_records?: boolean;
  read_budget?: import("./read-budget.js").SourceReadBudget;
  source_ids?: string[];
  limit_files_per_source?: number;
  safe_mode?: boolean;
  max_file_bytes?: number;
  changed_since?: string;
  source_file_paths?: Record<string, readonly string[] | undefined>;
  /** Attempt-local reads and evidence versions; source_file_paths may select a subset for one group. */
  source_file_plans?: Readonly<Record<string, import("./file-read-plan.js").SourceFileReadPlan | undefined>>;
  target_session_refs?: readonly string[];
  /** Pre-expanded canonical session allowlist for multi-session summary indexes (e.g. Antigravity conversation_summaries.db). */
  allowed_summary_session_ids?: readonly string[];
  /** Antigravity disk-backed cascade IDs already accounted for (including pruned ones), excluded from live trajectory polling. */
  exclude_antigravity_cascade_ids?: readonly string[];
  /** When true, defer missing target_session_refs validation to multi-source runtime orchestration. */
  allow_missing_target_sessions?: boolean;
  previous_payloads?: Record<string, SourceSyncPayload | undefined>;
  /** Collector-only retained contributors (absolute paths matching blob.origin_path); never stat/capture or count as observed. */
  retained_contributor_origin_paths?: Record<string, readonly string[] | undefined>;
  /** Explicit host discovery context forwarded into supplemental root resolution and fork lookup. */
  discovery_context?: Pick<
    import("../platforms/types.js").SupplementalSourceRootsOptions,
    "homeDir" | "env" | "platform" | "appDataDir"
  >;
  /** Source IDs explicitly pinned via --source-root (kept isolated from supplemental roots). */
  explicit_source_ids?: ReadonlySet<string>;
  /** Optional guard run on every supplemental root; rejected roots are skipped with a loss audit. */
  validate_supplemental_root?: (rootDir: string) => Promise<void> | void;
  on_progress?: (event: SourceProbeProgressEvent) => void;
}

/**
 * Per-file slice of probe output, emitted by streamSourceProbe. Carries
 * pre-projection SessionBuildInputs so consumers can either re-merge across
 * files (runSourceProbe collector path) or project per-file (streaming merge
 * path). trusted_bytes_by_blob_id lets the storage evidence path reuse the
 * already-captured fileBuffer instead of readFileSync'ing the file again.
 */
export interface SourceProbeFileChunk {
  source_id: string;
  origin_path: string;
  session_inputs: readonly SessionBuildInput[];
  orphan_blobs: readonly CapturedBlob[];
  loss_audits: readonly LossAuditRecord[];
  trusted_bytes_by_blob_id: ReadonlyMap<string, Buffer>;
}

export type SourceProbeFileSkipReason = "unchanged" | "metadata_only" | "oversized" | "capture_failed" | "superseded";

export type SourceProbeEvent =
  | { kind: "source_start"; source_id: string; source: SourceStatus }
  | { kind: "source_missing"; source_id: string; source: SourceStatus }
  | { kind: "file_chunk"; chunk: SourceProbeFileChunk }
  | {
      kind: "file_skip";
      source_id: string;
      origin_path: string;
      reason: SourceProbeFileSkipReason;
      size_bytes?: number;
      chunk?: SourceProbeFileChunk;
    }
  | {
      kind: "file_error";
      source_id: string;
      origin_path: string;
      detail: string;
      chunk?: SourceProbeFileChunk;
    }
  | { kind: "source_done"; source_id: string; file_processing_errors: readonly string[] };

export type SourceProbeProgressStage =
  | "source_start"
  | "source_missing"
  | "live_probe_start"
  | "live_probe_done"
  | "list_files_start"
  | "list_files_done"
  | "file_start"
  | "file_capture_done"
  | "file_parse_done"
  | "file_parse_progress"
  | "file_done"
  | "file_reuse"
  | "file_append_start"
  | "file_append_done"
  | "file_skip"
  | "file_error"
  | "derive_start"
  | "derive_done"
  | "derive_progress"
  | "source_done";

export interface SourceProbeProgressEvent {
  stage: SourceProbeProgressStage;
  source_id: string;
  slot_id: string;
  platform: SourcePlatform;
  display_name: string;
  message?: string;
  file_path?: string;
  file_index?: number;
  file_count?: number;
  size_bytes?: number;
  count?: number;
  count_unit?: "files" | "records" | "sessions" | "turns";
  elapsed_ms?: number;
}

export interface HostDiscoveryCandidate {
  kind: "default" | "supplemental" | "artifact";
  label: string;
  path: string;
  exists: boolean;
  selected: boolean;
}

export interface HostDiscoveryEntry {
  key: string;
  kind: "source" | "tool";
  capability: "sync" | "discover_only";
  platform: SourcePlatform;
  family?: SourceDefinition["family"];
  slot_id?: string;
  display_name: string;
  selected_path?: string;
  selected_exists: boolean;
  discovered_paths: string[];
  candidates: HostDiscoveryCandidate[];
}

export interface SessionDraft extends ParsedSessionMetadata {
}

export interface SessionBuildInput {
  draft: SessionDraft;
  blobs: CapturedBlob[];
  records: RawRecord[];
  fragments: SourceFragment[];
  atoms: ConversationAtom[];
  edges: AtomEdge[];
  loss_audits: LossAuditRecord[];
}

export interface CollectionCoreResult {
  files: string[];
  sessionsById: Map<string, SessionBuildInput>;
  orphanBlobs: CapturedBlob[];
  sourceLossAudits: LossAuditRecord[];
  fileProcessingErrors: string[];
}

export interface ProcessingCoreResult {
  blobs: CapturedBlob[];
  records: RawRecord[];
  fragments: SourceFragment[];
  atoms: ConversationAtom[];
  edges: AtomEdge[];
  candidates: DerivedCandidate[];
  sessions: SessionProjection[];
  turns: UserTurnProjection[];
  contexts: TurnContextProjection[];
  askUserQuestionTurns: AskUserQuestionTurn[];
  lossAudits: LossAuditRecord[];
}

export interface AdapterBlobResult {
  draft: SessionDraft;
  blobs: CapturedBlob[];
  records: RawRecord[];
  fragments: SourceFragment[];
  atoms: ConversationAtom[];
  edges: AtomEdge[];
  loss_audits: LossAuditRecord[];
}

export type { ExtractedSessionSeed, ConversationSeedOptions } from "./conversation-seeds.js";

export interface FragmentBuildContext {
  source: SourceDefinition;
  hostId: string;
  filePath: string;
  profileId: string;
  sessionId: string;
  captureRunId: string;
}

export interface UserTextChunk {
  originKind: OriginKind;
  text: string;
  displayPolicy?: DisplayPolicy;
}

export interface GenericSessionMetadata {
  workspacePath?: string;
  model?: string;
  title?: string;
  parentUuid?: string;
  isSidechain?: boolean;
}

export interface UnknownProtobufField {
  field_number: number;
  wire_type: 0 | 1 | 2 | 5;
  value: number | Buffer;
}

export interface CapturedBlobInput {
  blob: CapturedBlob;
  fileBuffer: Buffer;
}

// Stage 3: streaming variant of CapturedBlobInput for oversized JSONL files.
// Bypasses fileBuffer to avoid materializing the whole file in memory.
// Downstream consumers must branch on the streaming case: parsing goes
// through streamingLineReader (-> collectJsonlRecordsStreaming), and append
// detection uses hashPrefix + readSuffix (-> processAppendedJsonlBlob's
// prefix-sha1 check) instead of fileBuffer.subarray.
export interface StreamingCapturedBlobInput {
  blob: CapturedBlob;
  streamingLineReader: () => AsyncGenerator<Buffer>;
  // Reads the first `bytes` bytes into a Buffer. Kept for tests and small
  // reads; not suitable for very large prefixes (allocates the whole buffer).
  prefixReader: (bytes: number) => Promise<Buffer>;
  // Incrementally hashes the first `bytes` bytes without materializing them
  // in memory. Also returns the last byte of the prefix (or null if the
  // prefix is empty) so the caller can run the JSONL append-boundary check
  // without an extra file read.
  hashPrefix: (bytes: number) => Promise<{ sha1: string; lastByte: number | null }>;
  // Reads bytes from `offset` to end of file. Used to extract the appended
  // tail when the prefix-sha1 check passes.
  readSuffix: (offset: number) => Promise<Buffer>;
}

export type AnyCapturedBlobInput =
  | CapturedBlobInput
  | StreamingCapturedBlobInput
  | PathBackedCapturedBlobInput;

export interface PathBackedCapturedBlobInput {
  blob: CapturedBlob;
}

export interface LossAuditOptions {
  stageKind?: StageKind;
  diagnosticCode?: string;
  severity?: LossAuditRecord["severity"];
  sessionRef?: string;
  blobRef?: string;
  recordRef?: string;
  fragmentRef?: string;
  atomRef?: string;
  candidateRef?: string;
  sourceFormatProfileId?: string;
}
