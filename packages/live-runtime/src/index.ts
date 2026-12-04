import { createHash, randomUUID } from "node:crypto";
import { access, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import {
  type ConversationEvidence,
  type EvidenceReadOptions,
  type LogicalQuery,
  deriveHostId,
  deriveSourceInstanceId,
  normalizeLocalPathIdentity,
  type AskUserQuestionTurn,
  type DerivedCandidate,
  type Host,
  type LossAuditRecord,
  type ProjectIdentity,
  type SessionProjection,
  type SessionRelatedWorkProjection,
  type SessionContributionProjection,
  type DelegatedChildProjection,
  type SessionFamilyProjection,
  type SessionTraceReport,
  type SourceFragment,
  type SourceDefinition,
  type SourcePlatform,
  type SourceStatus,
  type SourceSyncPayload,
  type TurnContextProjection,
  type SessionSearchResult,
  type TurnSearchResult,
  type UsageBreakdownSnapshot,
  type UsageCalendarColorBy,
  type UsageCalendarFillMode,
  type UsageCalendarMetric,
  type UsageCalendarSnapshot,
  type UsageDiagnosticsReport,
  type UsageMatrixResult,
  type UsageMatrixSort,
  type UsageStatsDimension,
  type UsageStatsOverview,
  type UsageStatsRollup,
  type UsageTimeBucket,
  type UserTurnProjection,
} from "@cchistory/domain";
import {
  buildConversationEvidence,
  prepareConversationEvidence,
  searchConversationEvidence,
  summarizeReadStatus,
  executeCanonicalQuery,
  collectionQueryTemplate,
  hasSessionFamilyLinkTool,
  auditProjectionConsistency,
  interpretSessionEvidence,
  buildSessionLastMessageIndex,
  buildDirectoryScopedProjectTreeProjection,
  buildFallbackProjectObservationCandidates,
  buildProjectDisplayList,
  buildSessionRelatedWorkIndex,
  buildSessionTraceReport,
  allocateBrickBarCells,
  allocateBrickColumnSlots,
  buildUsageCalendar,
  compareTurnsByChronology,
  compareTurnsByRecency,
  computeUsageBreakdown,
  computeUsageDiagnosticsReport,
  computeUsageMatrix,
  computeUsageOverview,
  computeUsageRollup,
  deriveProjectLinkSnapshot,
  extractUnfilteredUsageRows,
  filterUsageRows,
  filterProjectsByDirectoryScope,
  selectSampleSessions,
  summarizeDirectoryScope,
  filterSessionsByDirectoryScope,
  filterTopLevelSessions,
  filterTurnsByDirectoryScope,
  buildSessionFamilyInventory,
  FAMILY_IO_PREVIEW_CHARS,
  listDelegatedRelationsForFamilyChildren,
  listSessionFamilies,
  mergeSessionFamilyInventories,
  installRuntimeWarningFilter,
  orderSessionsByLastMessage,
  pathMatchesDirectoryScope,
  resolveLatestTurnActivityAt,
  resolveUsageTimezone,
  searchSessionsInMemory,
  searchTurnsInMemory,
  resolveSessionTokenUsage,
  resolveTurnUsage,
  summarizeSessionUsage,
  type ProjectionAuditIssue,
  type SessionTraceOptions,
  type SessionUsageProjection,
  type TurnUsageProjection,
  type UsageAggregationRow,
  type UsageFilters,
} from "@cchistory/canonical";
import { SourceReadBudgetExceededError, type SourceReadBudget, applyMaskTemplates, type SourceProbeProgressEvent, type SourceFileReadPlan } from "@cchistory/source-adapters";
import { SAMPLE_RANK_CONCURRENCY, mapPool } from "./async-pool.js";
import { isSelectiveLatestQuery, newQueryReadWork, type LiveQueryRead, type QueryReadWork, type SelectiveGroupPlan } from "./selective-query.js";
import { PreparationMetadata } from "./preparation-metadata.js";
import { BoundedCache } from "./bounded-cache.js";
import type { ReadDiagnosticSink } from "./diagnostics.js";
import {
  readRemainingHeapBytes,
  LIGHT_SCAN_MEMORY_MULTIPLIER,
  LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER,
  FULL_SCAN_MEMORY_MULTIPLIER,
  SCAN_GUARD_REFUSE_AVAILABLE_FRACTION,
  acquireScanLock,
  assessScanRisk,
  createScanWatchdog,
  isScanGuardEnabled,
  ScanGuardRefusedError,
  type ScanGuardEvent,
  type ScanGuardProfile,
  type ScanLockDeps,
  type ScanLockHandle,
  type ScanPeakUnitScope,
  type ScanWatchdogDeps,
} from "./scan-guard.js";


export {
  acquireScanLock,
  assessScanRisk,
  createScanWatchdog,
  defaultScanLockPath,
  formatScanGuardBytes,
  formatScanGuardWarning,
  FULL_SCAN_MEMORY_MULTIPLIER,
  isScanGuardEnabled,
  LIGHT_SCAN_CONVERSATION_RETAINED_MEMORY_MULTIPLIER,
  LIGHT_SCAN_MEMORY_MULTIPLIER,
  LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER,
  LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER,
  SCAN_GUARD_REFUSE_AVAILABLE_FRACTION,
  SCAN_GUARD_WARN_AVAILABLE_FRACTION,
  SCAN_WATCHDOG_MAX_RESERVE_BYTES,
  SCAN_LOCK_WAIT_MS,
  SCAN_WATCHDOG_AVAILABLE_RESERVE_FRACTION,
  ScanGuardAbortedError,
  ScanGuardRefusedError,
} from "./scan-guard.js";
export type {
  AssessScanRiskDeps,
  AssessScanRiskInput,
  ScanGuardEvent,
  ScanGuardProfile,
  ScanLockAcquisition,
  ScanLockDeps,
  ScanPeakUnitScope,
  ScanPeakUnitSource,
  ScanLockHandle,
  ScanLockHolder,
  ScanRiskAssessment,
  ScanRiskRoot,
  ScanWatchdog,
  ScanWatchdogDeps,
} from "./scan-guard.js";
import { readAvailableMemoryBytes } from "./system-memory.js";
export { SourceReadBudgetExceededError } from "@cchistory/source-adapters";
export { readAvailableMemory, readAvailableMemoryBytes } from "./system-memory.js";
export type { AvailableMemoryReading, SystemMemoryDeps } from "./system-memory.js";

installRuntimeWarningFilter();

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
    super(`${prefix ? "Ambiguous ID prefix" : "Ambiguous reference"} ${JSON.stringify(ref)} matched ${candidateIds.length} objects.`);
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

type LiveSourcePayload = Pick<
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
}

type LiveSnapshotInputData = Omit<LiveSnapshotData, "related_work" | "session_contributions" | "delegated_children"> & {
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

export class LiveHistorySnapshot {
  selectSampleSessions(perSource: number, directoryScope?: string) {
    return selectSampleSessions(this.data, perSource, directoryScope);
  }
  getDirectoryScopeDiagnostics(directoryScope?: string) {
    return summarizeDirectoryScope(this.data.sessions, directoryScope);
  }
  readonly data: LiveSnapshotData;
  readonly readIdentity = { id: randomUUID(), prepared_at: new Date().toISOString() };
  private readonly searchNowMs = Date.parse(this.readIdentity.prepared_at);
  /** Non-fatal projection diagnostics kept visible to read-only surfaces. */
  readonly projectionIssues: readonly ProjectionAuditIssue[];
  private readonly sourcesById: Map<string, SourceStatus>;
  private readonly projectsById: Map<string, ProjectIdentity>;
  private readonly sessionsById: Map<string, SessionProjection>;
  private readonly relatedWorkBySessionId: Map<string, SessionRelatedWorkProjection[]>;
  private readonly turnsById: Map<string, UserTurnProjection>;
  private readonly contextsByTurnId: Map<string, TurnContextProjection>;
  private readonly lastMessageAtBySessionId: ReadonlyMap<string, string>;
  private readonly searchCandidates: readonly DerivedCandidate[];
  private readonly contributionsBySessionId: Map<string, SessionContributionProjection>;
  private readonly childrenByParentId: Map<string, DelegatedChildProjection[]>;
  private readonly familiesByParentId: Map<string, SessionFamilyProjection>;
  private readonly families: SessionFamilyProjection[];
  // Snapshot data is immutable, so derived indexes and ranked searches are
  // memoized for the lifetime of the instance (a refresh builds a new one).
  private turnsBySessionId?: Map<string, UserTurnProjection[]>;
  private turnsByProjectId?: Map<string, UserTurnProjection[]>;
  private readonly searchRankCache = new BoundedCache<string, readonly TurnSearchResult[]>(32, 20_000,
    (rows, key) => rows.reduce((total, row) => total + 1 + row.highlights.length * 2, Math.ceil(key.length / 128)));
  private readonly sessionSearchRankCache = new BoundedCache<string, readonly SessionSearchResult[]>(32, 20_000,
    (rows, key) => rows.reduce((total, row) => total + 1 + row.highlights.length * 2, Math.ceil(key.length / 128)));
  private readonly evidencePages = new BoundedCache<string, ReturnType<typeof prepareConversationEvidence>>(32, 100_000,
    (entry, key) => entry.messageCount + Math.ceil(key.length / 128));
  private readonly usageBaseRowsCache = new BoundedCache<string, readonly UsageAggregationRow[]>(8, 50_000,
    (rows, key) => rows.length + Math.ceil(key.length / 128));

  constructor(data: LiveSnapshotInputData, searchCandidates: readonly DerivedCandidate[] = [], readonly limitedScan = false) {
    this.data = {
      ...data,
      related_work: data.related_work ?? [],
      session_contributions: data.session_contributions ?? [],
      delegated_children: data.delegated_children ?? [],
    };
    this.projectionIssues = auditProjectionConsistency(this.data);
    this.sourcesById = new Map(data.sources.map((source) => [source.id, source]));
    this.projectsById = new Map(data.projects.map((project) => [project.project_id, project]));
    this.sessionsById = new Map(this.data.sessions.map((session) => [session.id, session]));
    this.relatedWorkBySessionId = new Map();
    for (const entry of this.data.related_work) {
      const related = this.relatedWorkBySessionId.get(entry.query_session_ref);
      if (related) related.push(entry);
      else this.relatedWorkBySessionId.set(entry.query_session_ref, [entry]);
    }
    this.turnsById = new Map(data.turns.map((turn) => [turn.id, turn]));
    this.lastMessageAtBySessionId = buildSessionLastMessageIndex(data.turns);
    this.contextsByTurnId = new Map(data.contexts.map((context) => [context.turn_id, context]));
    this.searchCandidates = searchCandidates;
    this.contributionsBySessionId = new Map(
      this.data.session_contributions.map((entry) => [entry.session_ref, entry]),
    );
    this.families = listSessionFamilies(this.data.sessions, {
      contributions: this.data.session_contributions,
      children: this.data.delegated_children,
    });
    this.familiesByParentId = new Map(this.families.map((family) => [family.parent_session_ref, family]));
    this.data.delegated_children = this.families.flatMap((family) => family.children);
    this.childrenByParentId = new Map();
    for (const child of this.data.delegated_children) {
      const siblings = this.childrenByParentId.get(child.parent_session_ref) ?? [];
      siblings.push(child);
      this.childrenByParentId.set(child.parent_session_ref, siblings);
    }
  }

  getReadStatus(directoryScope?: string, diagnostics: "complete" | "observed" = "complete") {
    return summarizeReadStatus({ sources: this.data.sources, lossAudits: this.data.loss_audits,
      projectionIssueCount: this.projectionIssues.length,
      unknownDirectorySessions: this.getDirectoryScopeDiagnostics(directoryScope)?.unknown_directory_sessions,
      limitedScan: this.limitedScan, observedDiagnostics: diagnostics === "observed" });
  }

  getCacheStats() {
    const state = (cache: { size: number; weight: number }) => ({ entries: cache.size, retained_units: cache.weight });
    return { search: state(this.searchRankCache), session_search: state(this.sessionSearchRankCache),
      evidence_pages: state(this.evidencePages) };
  }

  readEvidence(target: LiteContextTarget, options: EvidenceReadOptions = {}, directoryScope?: string) {
    const session = target.kind === "session" ? this.getSession(target.ref) : undefined;
    const turn = target.kind === "turn" ? this.getTurn(target.ref) : undefined;
    if (!(session || turn)) return undefined;
    const allowed = new Set(this.listResolvedSessions({ directoryScope }).map(s => s.id));
    if (!allowed.has(session?.id ?? turn!.session_id)) return undefined;
    const turns = session ? this.listSessionTurns(session.id) : [turn!];
    if (!this.data.conversation_evidence && turns.some(t => t.context_summary.assistant_reply_count > 0 && !this.getTurnContext(t.id))) {
      throw new Error("Conversation detail is not loaded for this read.");
    }
    const selector = JSON.stringify([target.kind, session?.id ?? turn!.id, directoryScope ?? null]);
    let pages = this.evidencePages.get(selector);
    if (!pages) {
      const ids = new Set(turns.map(t => t.id));
      const messages = this.data.conversation_evidence?.filter(m => session ? m.session_id === session.id : m.turn_id !== null && ids.has(m.turn_id))
        ?? buildConversationEvidence(turns, this.data.contexts);
      pages = prepareConversationEvidence(messages, selector);
      this.evidencePages.set(selector, pages);
    }
    return { target: { kind: target.kind, id: session?.id ?? turn!.id },
      ...pages.read(options) };
  }

  searchConversation(options: { query: string; limit?: number; offset?: number; max_chars?: number; projectId?: string; sourceIds?: readonly string[]; directoryScope?: string; group_by?: "session" | "message" }) {
    if (!this.data.conversation_evidence) throw new Error("Conversation search evidence is not loaded.");
    return searchConversationEvidence({ ...options, messages: this.data.conversation_evidence,
      sessions: this.data.sessions, related_work: this.data.related_work,
      projectTurnIds: options.projectId ? new Set(this.listProjectTurns(options.projectId).map(t => t.id)) : undefined });
  }

  listSources(): SourceStatus[] {
    return [...this.data.sources];
  }

  listProjects(options: LiveDirectoryScopeOptions = {}): ProjectIdentity[] {
    return buildProjectDisplayList(filterProjectsByDirectoryScope({
      projects: this.data.projects,
      sessions: this.data.sessions,
      turns: this.data.turns,
      directoryScope: options.directoryScope,
    }));
  }

  executeCollectionQuery(query: LogicalQuery, options: LiveDirectoryScopeOptions = {}) {
    const data =
      query.collection === "calls"
        ? { ...this.data, families: this.listSessionFamilies() }
        : this.data;
    return executeCanonicalQuery(data, query, options.directoryScope);
  }

  selectCollectionTemplate(kind: "latest-sessions" | "latest-turns" | "list-sessions", limit = 20, offset = 0, options: LiveDirectoryScopeOptions = {}) {
    return this.executeCollectionQuery(collectionQueryTemplate(kind, limit, offset), options);
  }

  listResolvedSessions(options: LiveDirectoryScopeOptions = {}): SessionProjection[] {
    return filterSessionsByDirectoryScope(this.data.sessions, options.directoryScope);
  }

  listTopLevelSessions(options: LiveDirectoryScopeOptions = {}): SessionProjection[] {
    return filterSessionsByDirectoryScope(
      filterTopLevelSessions(this.data.sessions, this.data.related_work),
      options.directoryScope,
    );
  }

  listResolvedTurns(options: LiveDirectoryScopeOptions = {}): UserTurnProjection[] {
    return filterTurnsByDirectoryScope(this.data.turns, this.data.sessions, options.directoryScope);
  }

  getSessionActivityAt(sessionRef: string): string | undefined {
    const session = this.getSession(sessionRef);
    return session ? this.lastMessageAtBySessionId.get(session.id) ?? session.updated_at : undefined;
  }

  getLatestTurnActivityAt(turns: readonly UserTurnProjection[]): string | undefined {
    return resolveLatestTurnActivityAt(turns);
  }

  getProjectsTreeProjection(options: LiveDirectoryScopeOptions = {}) {
    return buildDirectoryScopedProjectTreeProjection({
      projects: this.listProjects(),
      sessions: this.data.sessions,
      turns: this.data.turns,
      relatedWork: this.data.related_work,
      directoryScope: options.directoryScope,
    });
  }

  listSessionRelatedWork(sessionRef: string): SessionRelatedWorkProjection[] {
    const session = this.getSession(sessionRef);
    return session ? [...(this.relatedWorkBySessionId.get(session.id) ?? [])] : [];
  }

  getSessionContribution(sessionRef: string): SessionContributionProjection | undefined {
    const session = this.getSession(sessionRef);
    if (!session) return undefined;
    return this.contributionsBySessionId.get(session.id);
  }

  listDelegatedChildren(sessionRef: string): DelegatedChildProjection[] {
    const session = this.getSession(sessionRef);
    if (!session) return [];
    return [...(this.childrenByParentId.get(session.id) ?? [])];
  }

  getSessionFamily(sessionRef: string): SessionFamilyProjection | undefined {
    const session = this.getSession(sessionRef);
    if (!session) return undefined;
    return this.familiesByParentId.get(session.id);
  }

  listSessionFamilies(options: LiveDirectoryScopeOptions = {}): SessionFamilyProjection[] {
    if (!options.directoryScope) return [...this.families];
    const allowed = new Set(this.listResolvedSessions(options).map((session) => session.id));
    return this.families.filter((family) => allowed.has(family.parent_session_ref));
  }

  listAskUserQuestionTurns(filter: { sourceId?: string; sessionId?: string } = {}): AskUserQuestionTurn[] {
    return this.data.ask_user_question_turns.filter((turn) => {
      if (filter.sourceId && turn.source_id !== filter.sourceId) return false;
      if (filter.sessionId && turn.session_id !== filter.sessionId) return false;
      return true;
    });
  }

  listLossAudits(): LossAuditRecord[] {
    return [...this.data.loss_audits];
  }

  getSource(ref: string): SourceStatus | undefined {
    const exact = this.sourcesById.get(ref);
    if (exact) return exact;
    return resolveUnique(
      this.data.sources,
      ref,
      (source) => source.id,
      (source) => [source.slot_id, source.platform, source.display_name, source.base_dir],
    );
  }

  getProject(ref: string): ProjectIdentity | undefined {
    const exact = this.projectsById.get(ref);
    if (exact) return exact;
    return resolveUnique(
      this.data.projects,
      ref,
      (project) => project.project_id,
      (project) => [
        project.slug,
        project.display_name,
        project.primary_workspace_path,
        path.basename(project.primary_workspace_path ?? ""),
      ],
    );
  }

  getSession(ref: string): SessionProjection | undefined {
    const exact = this.sessionsById.get(ref);
    if (exact) return exact;
    return resolveUnique(
      this.data.sessions,
      ref,
      (session) => session.id,
      (session) => [
        session.source_session_id,
        session.title,
        session.working_directory,
        path.basename(session.working_directory ?? ""),
      ],
      (session) => [session.source_session_id],
    );
  }

  getSessionDisplayRef(sessionRef: string, minimumLength = 8): string | undefined {
    const session = this.getSession(sessionRef);
    if (!session) return undefined;
    const nativeRef = session.source_session_id;
    if (nativeRef) {
      const minimum = Math.min(Math.max(1, minimumLength), nativeRef.length);
      for (let length = minimum; length <= nativeRef.length; length += 1) {
        const candidate = nativeRef.slice(0, length);
        try {
          if (this.getSession(candidate)?.id === session.id) return candidate;
        } catch {
          // Keep extending until the reference resolves uniquely.
        }
      }
    }
    return session.id;
  }

  getTurn(ref: string): UserTurnProjection | undefined {
    const exact = this.turnsById.get(ref);
    if (exact) return exact;
    return resolveUnique(this.data.turns, ref, (turn) => turn.id, () => []);
  }

  getTurnDisplayRef(turnRef: string, minimumLength = 8): string | undefined {
    const turn = this.getTurn(turnRef);
    if (!turn) return undefined;
    const minimum = Math.min(Math.max(1, minimumLength), turn.id.length);
    for (let length = minimum; length <= turn.id.length; length += 1) {
      const candidate = turn.id.slice(0, length);
      try {
        if (this.getTurn(candidate)?.id === turn.id) return candidate;
      } catch {
        // Keep extending until the reference resolves uniquely.
      }
    }
    return turn.id;
  }

  getTurnContext(turnRef: string): TurnContextProjection | undefined {
    const turn = this.getTurn(turnRef);
    return turn ? this.contextsByTurnId.get(turn.id) : undefined;
  }

  getTurnUsage(turnRef: string): TurnUsageProjection | undefined {
    const turn = this.getTurn(turnRef);
    return turn ? resolveTurnUsage(turn) : undefined;
  }

  getSessionUsage(sessionRef: string): SessionUsageProjection | undefined {
    const session = this.getSession(sessionRef);
    return session ? summarizeSessionUsage(this.sessionTurnBuckets().get(session.id) ?? [], session) : undefined;
  }

  getSessionTokenUsage(sessionRef: string): TurnUsageProjection | undefined {
    const session = this.getSession(sessionRef);
    return session ? resolveSessionTokenUsage(this.sessionTurnBuckets().get(session.id) ?? [], session) : undefined;
  }

  listProjectTurns(projectRef: string, options: LiveDirectoryScopeOptions = {}): UserTurnProjection[] {
    const project = this.getProject(projectRef);
    if (!project) return [];
    return filterTurnsByDirectoryScope(
      this.projectTurnBuckets().get(project.project_id) ?? [],
      this.data.sessions,
      options.directoryScope,
    );
  }

  listSessionTurns(sessionRef: string): UserTurnProjection[] {
    const session = this.getSession(sessionRef);
    if (!session) return [];
    return [...(this.sessionTurnBuckets().get(session.id) ?? [])];
  }

  search(options: LiveSearchOptions = {}): { results: TurnSearchResult[]; total: number } {
    const limit = Math.max(0, options.limit ?? 50);
    const offset = Math.max(0, options.offset ?? 0);
    const cacheKey = JSON.stringify([
      options.query ?? "",
      options.projectId ?? null,
      options.sourceIds ?? null,
      options.directoryScope ?? null,
    ]);
    let ranked = this.searchRankCache.get(cacheKey);
    if (!ranked) {
      ranked = searchTurnsInMemory({
        turns: filterTurnsByDirectoryScope(this.data.turns, this.data.sessions, options.directoryScope),
        sessions: this.data.sessions,
        projects: this.data.projects,
        candidates: this.searchCandidates,
        now_ms: this.searchNowMs,
        query: options.query,
        project_id: options.projectId,
        source_ids: options.sourceIds,
        limit: Infinity,
        offset: 0,
      }).results;
      this.searchRankCache.set(cacheKey, ranked);
    }
    return { results: ranked.slice(offset, offset + limit), total: ranked.length };
  }

  searchSessions(options: LiveSearchOptions = {}): { results: SessionSearchResult[]; total: number } {
    const limit = Math.max(0, options.limit ?? 50);
    const offset = Math.max(0, options.offset ?? 0);
    const cacheKey = JSON.stringify([
      options.query ?? "",
      options.projectId ?? null,
      options.sourceIds ?? null,
      options.directoryScope ?? null,
    ]);
    let ranked = this.sessionSearchRankCache.get(cacheKey);
    if (!ranked) {
      ranked = searchSessionsInMemory({
        turns: filterTurnsByDirectoryScope(this.data.turns, this.data.sessions, options.directoryScope),
        sessions: filterSessionsByDirectoryScope(this.data.sessions, options.directoryScope),
        projects: this.data.projects,
        candidates: this.searchCandidates,
        now_ms: this.searchNowMs,
        related_work: this.data.related_work,
        query: options.query,
        project_id: options.projectId,
        source_ids: options.sourceIds,
        limit: Infinity,
        offset: 0,
      }).results;
      this.sessionSearchRankCache.set(cacheKey, ranked);
    }
    return { results: ranked.slice(offset, offset + limit), total: ranked.length };
  }

  private sessionTurnBuckets(): Map<string, UserTurnProjection[]> {
    if (!this.turnsBySessionId) {
      const buckets = new Map<string, UserTurnProjection[]>();
      for (const turn of this.data.turns) {
        const bucket = buckets.get(turn.session_id);
        if (bucket) bucket.push(turn);
        else buckets.set(turn.session_id, [turn]);
      }
      for (const bucket of buckets.values()) bucket.sort(compareTurnsByChronology);
      this.turnsBySessionId = buckets;
    }
    return this.turnsBySessionId;
  }

  private projectTurnBuckets(): Map<string, UserTurnProjection[]> {
    if (!this.turnsByProjectId) {
      const buckets = new Map<string, UserTurnProjection[]>();
      for (const turn of this.data.turns) {
        if (!turn.project_id) continue;
        const bucket = buckets.get(turn.project_id);
        if (bucket) bucket.push(turn);
        else buckets.set(turn.project_id, [turn]);
      }
      this.turnsByProjectId = buckets;
    }
    return this.turnsByProjectId;
  }

  getUsageOverview(filters: UsageFilters = {}): UsageStatsOverview {
    return computeUsageOverview({
      filters,
      listResolvedTurns: () => this.data.turns,
      listResolvedSessions: () => this.data.sessions,
      listSources: () => this.data.sources,
      listProjects: () => this.data.projects,
    });
  }

  getUsageRollup(dimension: UsageStatsDimension, filters: UsageFilters = {}): UsageStatsRollup {
    return computeUsageRollup({
      dimension,
      filters,
      listResolvedTurns: () => this.data.turns,
      listResolvedSessions: () => this.data.sessions,
      listSources: () => this.data.sources,
      listProjects: () => this.data.projects,
      listSessionContributions: () => this.data.session_contributions,
      listSessionFamilies: () => this.families,
      listRelatedWork: () => this.data.related_work,
    });
  }

  private getCachedUsageBaseRows(filters: UsageFilters = {}): readonly UsageAggregationRow[] {
    const timeZone = resolveUsageTimezone(filters.timezone ?? filters.pricing?.timezone);
    const weekMode = filters.week_mode ?? filters.pricing?.quota?.week_mode ?? "rolling_7d";
    const weekStartDay = filters.week_start_day ?? filters.pricing?.quota?.week_start_day;
    const weekResetHour = filters.week_reset_hour ?? filters.pricing?.quota?.week_reset_hour;
    const nowMs = filters.now_ms ?? Date.now();
    const rollingBucket =
      weekMode === "rolling_7d"
        ? String(filters.now_ms ?? Math.floor(nowMs / 60_000))
        : "";
    const cacheKey = `${timeZone}|${weekMode}|${weekStartDay ?? ""}|${weekResetHour ?? ""}|${rollingBucket}`;
    const cached = this.usageBaseRowsCache.get(cacheKey);
    if (cached) return cached;
    const extracted = extractUnfilteredUsageRows(
      {
        listResolvedTurns: () => this.data.turns,
        listResolvedSessions: () => this.data.sessions,
        listSources: () => this.data.sources,
        listProjects: () => this.data.projects,
      },
      {
        timezone: timeZone,
        week_mode: weekMode,
        week_start_day: weekStartDay,
        week_reset_hour: weekResetHour,
        now_ms: nowMs,
        pricing: filters.pricing,
      },
    );
    this.usageBaseRowsCache.set(cacheKey, extracted);
    return extracted;
  }

  getUsageMatrix(
    dimensions: readonly UsageStatsDimension[],
    filters: UsageFilters = {},
    sortBy: UsageMatrixSort = "adjusted_cost",
  ): UsageMatrixResult {
    return computeUsageMatrix({
      dimensions,
      filters,
      sortBy,
      listResolvedTurns: () => this.data.turns,
      listResolvedSessions: () => this.data.sessions,
      listSources: () => this.data.sources,
      listProjects: () => this.data.projects,
    });
  }

  extractUsageBaseRows(filters: UsageFilters = {}): readonly UsageAggregationRow[] {
    return this.getCachedUsageBaseRows(filters);
  }

  getUsageCalendar(
    options: {
      filters?: UsageFilters;
      metric?: UsageCalendarMetric;
      colorBy?: UsageCalendarColorBy;
      fillMode?: UsageCalendarFillMode;
      startDate?: string;
      endDate?: string;
      nowMs?: number;
    } = {},
  ): UsageCalendarSnapshot {
    const filters = options.filters ?? {};
    const baseRows = this.getCachedUsageBaseRows(filters);
    const dimensionOnlyFilters: UsageFilters = {
      ...filters,
      after_date: undefined,
      before_date: undefined,
      after_ts: undefined,
      before_ts: undefined,
    };
    const filtered = filterUsageRows(baseRows, dimensionOnlyFilters, this.sessionsById);
    return buildUsageCalendar({
      rows: filtered,
      filters,
      metric: options.metric,
      colorBy: options.colorBy,
      fillMode: options.fillMode,
      startDate: options.startDate,
      endDate: options.endDate,
      nowMs: options.nowMs,
    });
  }

  getUsageBreakdown(
    options: {
      filters?: UsageFilters;
      time_dimension?: UsageTimeBucket;
      matrix_dimensions?: readonly UsageStatsDimension[];
      sort_by?: UsageMatrixSort;
    } = {},
  ): UsageBreakdownSnapshot {
    const filters = options.filters ?? {};
    return computeUsageBreakdown({
      filters,
      time_dimension: options.time_dimension,
      matrix_dimensions: options.matrix_dimensions,
      sort_by: options.sort_by,
      cached_base_rows: this.getCachedUsageBaseRows(filters),
      listResolvedTurns: () => this.data.turns,
      listResolvedSessions: () => this.data.sessions,
      listSources: () => this.data.sources,
      listProjects: () => this.data.projects,
      listSessionContributions: () => this.data.session_contributions,
      listSessionFamilies: () => this.families,
      listRelatedWork: () => this.data.related_work,
    });
  }

  getUsageDiagnostics(filters: UsageFilters = {}): UsageDiagnosticsReport {
    const baseRows = this.getCachedUsageBaseRows(filters);
    const filteredRows = filterUsageRows(baseRows, filters, this.sessionsById);
    return computeUsageDiagnosticsReport({
      rows: filteredRows,
      filters,
      sourceData: {
        listResolvedTurns: () => this.data.turns,
        listResolvedSessions: () => this.data.sessions,
        listSources: () => this.data.sources,
        listProjects: () => this.data.projects,
        listSessionContributions: () => this.data.session_contributions,
        listSessionFamilies: () => this.families,
        listRelatedWork: () => this.data.related_work,
      },
    }).report;
  }

  getSessionTrace(
    options: Omit<SessionTraceOptions, "sessionId"> & { sessionId?: string; sessionRef?: string; turnRef?: string },
  ): SessionTraceReport | undefined {
    let resolvedSessionId = options.sessionId;
    let resolvedTurnId = options.turnId;
    if (!resolvedTurnId && options.turnRef) {
      const turn = this.getTurn(options.turnRef);
      if (!turn) return undefined;
      resolvedTurnId = turn.id;
      resolvedSessionId ??= turn.session_id;
    }
    if (!resolvedSessionId && options.sessionRef) {
      const session = this.getSession(options.sessionRef);
      if (!session) return undefined;
      resolvedSessionId = session.id;
    }
    if (!resolvedSessionId) return undefined;
    return buildSessionTraceReport(
      {
        listResolvedTurns: () => this.data.turns,
        listResolvedSessions: () => this.data.sessions,
        listSources: () => this.data.sources,
        listProjects: () => this.data.projects,
        listSessionContributions: () => this.data.session_contributions,
        listSessionFamilies: () => this.families,
        listRelatedWork: () => this.data.related_work,
      },
      {
        sessionId: resolvedSessionId,
        turnId: resolvedTurnId,
        includeSubagents: options.includeSubagents,
        onlyAnomalies: options.onlyAnomalies,
        limit: options.limit,
        offset: options.offset,
        filters: options.filters,
      },
    );
  }

  expandSessionFamilyIds(sessionId: string): string[] {
    const ids = new Set<string>([sessionId]);
    const family = this.familiesByParentId.get(sessionId);
    if (family) {
      for (const child of family.children) {
        if (child.child_session_ref) ids.add(child.child_session_ref);
      }
    }
    for (const rel of this.data.related_work) {
      if (rel.relation_kind === "delegated_session" && rel.parent_session_ref === sessionId && rel.child_session_ref) {
        ids.add(rel.child_session_ref);
      }
    }
    return [...ids];
  }
}

export async function scanLiteHistory(options: ScanLiteHistoryOptions = {}): Promise<LiveHistorySnapshot> {
  return withPreparedScan(options, (sources, scanGuard, getPlan, tracedOptions) =>
    scanResolvedSources(scanGuard.guardedOptions(tracedOptions), sources, scanGuard, getPlan));
}

/** Query-only selective reads never escape as a reusable full snapshot. */
export async function scanLiteQuery(query: LogicalQuery, options: ScanLiteHistoryOptions = {}): Promise<LiveQueryRead> {
  const work = newQueryReadWork();
  options = { ...options, contextMode: "none" };
  return withPreparedScan(options, async (sources, scanGuard, getPlan, tracedOptions) => {
    options = tracedOptions;
    const guardedOptions = scanGuard.guardedOptions(options);
    let selection: SelectiveGroupPlan | undefined;
    for (const source of sources) {
      const plan = await getPlan(source, options);
      work.discoveredPrimaryFiles += plan.discoveredPrimaryFiles;
      work.plannedPrimaryFiles += plan.readPlan.files.length;
      work.metadataEvidenceFiles += new Set(plan.selectionEvidence.flatMap(e => [...e.files])).size;
    }
    if (isSelectiveLatestQuery(query) && sources.length === 1 && sources[0]!.platform === "codex" && !options.sample && !options.sessionRefs?.length) {
      const source = sources[0]!, plan = await getPlan(source, options);
      try {
        selection = await prepareSelectiveGroups(plan, query, work, scanGuard, guardedOptions.readBudget);
      } catch (error) {
        const { SourceFileReadPlanChangedError } = await import("@cchistory/source-adapters");
        if (!(error instanceof SourceFileReadPlanChangedError)) throw error;
        work.fallbackReason = "source_changed";
      }
    } else work.fallbackReason = query.complete ? "complete_requested" : "query_or_source_shape";
    const snapshot = await scanResolvedSources(guardedOptions, sources, scanGuard, getPlan, work, selection);
    const result = snapshot.executeCollectionQuery(query, { directoryScope: options.directoryScope });
    if (selection?.stopped) result.coverage = { execution: "selective", rows: "exact", diagnostics: "observed" };
    work.retainedSessions = snapshot.data.sessions.length; work.retainedTurns = snapshot.data.turns.length;
    return { identity: snapshot.readIdentity, readStatus: snapshot.getReadStatus(options.directoryScope, result.coverage.diagnostics), sourceIds: snapshot.data.sources.map(s => s.id), directoryScope: options.directoryScope,
      result, projectionIssues: snapshot.projectionIssues, sources: snapshot.data.sources, lossAudits: snapshot.data.loss_audits, directoryScopeDiagnostics: snapshot.getDirectoryScopeDiagnostics(options.directoryScope), work };
  });
}

async function withPreparedScan<T extends LiveHistorySnapshot | LiveQueryRead>(options: ScanLiteHistoryOptions,
  run: (sources: SourceDefinition[], guard: ActiveScanGuard, getPlan: GetSourceScanPlan, options: ScanLiteHistoryOptions) => Promise<T>,
): Promise<T> {
  const sink = options.onDiagnostic;
  const attemptId = sink ? randomUUID() : undefined;
  const startedAt = performance.now();
  if (sink) {
    const progress = options.onProgress;
    const report: ReadDiagnosticSink = event => {
      const memory = process.memoryUsage();
      sink({ ...event, attempt_id: attemptId, elapsed_ms: performance.now() - startedAt,
        heap_used_bytes: memory.heapUsed, rss_bytes: memory.rss,
        process_peak_rss_bytes: process.resourceUsage().maxRSS * 1024 });
    };
    options = { ...options, onDiagnostic: report, onProgress: event => {
      report({ kind: "progress", stage: event.stage, source_id: event.source_id, slot_id: event.slot_id,
        file_index: event.file_index, file_count: event.file_count, size_bytes: event.size_bytes,
        count: event.count, count_unit: event.count_unit,
        stage_elapsed_ms: event.elapsed_ms === undefined ? undefined : Math.max(0, event.elapsed_ms) });
      progress?.(event);
    } };
    report({ kind: "read_start", directory: options.directoryScope ?? null, source_refs: options.sourceRefs ?? [],
      context_mode: options.contextMode ?? "full", conversation: options.retainConversationEvidence ?? false });
  }
  let scanGuard: ActiveScanGuard | undefined;
  try {
    if (options.contextMode === "matching" && resolveContextTargets(options).length === 0) {
      throw new Error("matching context mode requires at least one context target.");
    }
    let sources = await resolveLiteSources(options);
    const exactPlatforms = exactCanonicalSessionPlatforms(options.sessionRefs ?? []);
    if (exactPlatforms.size > 0) {
      sources = sources.filter((source) => exactPlatforms.has(source.platform));
      if (sources.length === 0) {
        throw new SessionReferenceNotFoundError(`No selected Lite source can resolve requested session ${options.sessionRefs?.join(", ")}.`);
      }
    }
    const sourceAdapters = await import("@cchistory/source-adapters");
    const metadata = new PreparationMetadata();
    const plans = new Map<string, Promise<PreparedSourceScan>>();
    const getPlan: GetSourceScanPlan = (source, scanOptions) => {
      const key = JSON.stringify([source.id, scanOptions.sessionRefs ?? []]);
      let pending = plans.get(key);
      if (!pending) {
        pending = prepareSourceScan(source, scanOptions, sourceAdapters, metadata).catch(async (error) => {
          if (!(error instanceof sourceAdapters.SourceFileReadPlanChangedError)) throw error;
          // Active sessions often append while initial metadata is inspected.
          // Retry once with fresh metadata before giving up logical-session grouping.
          try {
            return await prepareSourceScan(source, scanOptions, sourceAdapters, new PreparationMetadata());
          } catch (retryError) {
            if (!(retryError instanceof sourceAdapters.SourceFileReadPlanChangedError)) throw retryError;
          }
          // Live metadata is an optimization, not a prerequisite for reading history.
          const inventory = await sourceAdapters.inspectSourceFileInventory(
            source.platform,
            source.base_dir,
            scanOptions.limitFiles,
            buildListSourceFilesOptions(source, scanOptions),
          );
          const files = inventory.files;
          const selected = scanOptions.sample
            ? await selectSampleSourceFiles(source, files, scanOptions.sample.perSource, sourceAdapters) : files;
          return { discoveredPrimaryFiles: files.length,
            readPlan: await sourceAdapters.createSourceFileReadPlan(source, selected, scanOptions.safeMode ?? false),
            selectionEvidence: [],
            skippedSupplementalRoots: inventory.skipped_supplemental_roots };
        });
        plans.set(key, pending);
      }
      return pending;
    };
    scanGuard = await beginScanGuard(options, sources, getPlan, sourceAdapters);
    const result = await run(sources, scanGuard, getPlan, options);
    if (result instanceof LiveHistorySnapshot) {
      options.onDiagnostic?.({ kind: "read_done", read_id: result.readIdentity.id,
        sessions: result.data.sessions.length, turns: result.data.turns.length,
        read_status: result.getReadStatus(options.directoryScope) });
    } else if (result && typeof result === "object" && "work" in result) {
      const read = result as LiveQueryRead;
      options.onDiagnostic?.({ kind: "query_work", ...read.work });
      options.onDiagnostic?.({ kind: "read_done", read_id: read.identity.id, read_status: read.readStatus });
    }
    return result;
  } catch (error) {
    options.onDiagnostic?.({ kind: "read_error", error_class: error instanceof Error ? error.name : "unknown" });
    throw error;
  } finally {
    await scanGuard?.release();
  }
}

interface ActiveScanGuard {
  guardedOptions(options: ScanLiteHistoryOptions): ScanLiteHistoryOptions;
  assertHealthy(): void;
  assess(options: ScanLiteHistoryOptions): Promise<void>;
  release(): Promise<void>;
}

/**
 * Runs the guard layer around a scan: serialize full scans on this machine,
 * warn when the conservative peak estimate is high, and arm the
 * watchdog that aborts the scan if available memory collapses mid-probe. The
 * kill-switch env is read here — the live-runtime entry — so the guard module
 * and its tests stay explicit about behavior.
 */
async function beginScanGuard(
  options: ScanLiteHistoryOptions,
  sources: readonly SourceDefinition[],
  getPlan: GetSourceScanPlan,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
): Promise<ActiveScanGuard> {
  const request = options.scanGuard;
  if (!request || !isScanGuardEnabled(process.env.CCHISTORY_SCAN_GUARD)) {
    return {
      guardedOptions: (scanOptions) => scanOptions,
      assertHealthy: () => {},
      assess: async () => {},
      release: async () => {},
    };
  }
  const deps = options.scanGuardDeps ?? {};

  let lockHandle: ScanLockHandle | undefined;
  if (!request.bypass) {
    const lock = await acquireScanLock({ ...deps.lock });
    if (!lock.acquired) {
      throw new ScanGuardRefusedError({
        reason: "scan_in_progress",
        holder: lock.holder,
        waitedMs: lock.waitedMs,
      });
    }
    lockHandle = lock.handle;
  }

  const assess = async (scanOptions: ScanLiteHistoryOptions) => {
    const directoryScoped = Boolean(scanOptions.directoryScope);
    // Planning failures must propagate before the generic estimator's best-effort walk.
    const prepared = new Map<string, PreparedSourceScan>();
    const preparedByRoot = new Map<string, PreparedSourceScan>();
    if (!deps.walkRootBytes) {
      for (const source of sources) {
        const plan = await getPlan(source, scanOptions);
        prepared.set(source.id, plan);
        preparedByRoot.set(`${source.slot_id}\0${source.base_dir}`, plan);
      }
    }
    const walkRootBytes = deps.walkRootBytes ?? (async (root: string, _limit: number | undefined, slotId?: string) => {
      const plan = slotId ? preparedByRoot.get(`${slotId}\0${root}`) : undefined;
      if (!plan) throw new Error(`Scan estimate has no source for ${slotId ?? root}.`);
      return plan.readPlan.bytes;
    });
    const assessment = await assessScanRisk(
      {
        roots: sources.map((source) => {
          const plan = prepared.get(source.id);
          return {
            path: source.base_dir,
            slot_id: source.slot_id,
            ...(plan ? computePlanPeakUnit(source, plan, sourceAdapters) : {}),
          };
        }),
        limitFiles: scanOptions.limitFiles,
        profile: request.profile,
        ...(scanOptions.retainConversationEvidence ? { retainConversationEvidence: true } : {}),
        ...(directoryScoped ? { directoryScoped: true } : {}),
      },
      { walkRootBytes, readAvailableBytes: deps.readAvailableBytes, readHeapBytes: deps.readHeapBytes },
    );
    if (assessment.status !== "ok") {
      options.onScanGuardEvent?.({ type: "warn", assessment });
    }
  };

  try {
    await assess(options);
  } catch (error) {
    // A refused scan must not keep siblings queued behind a lock it no longer needs.
    await lockHandle?.release();
    throw error;
  }

  const multiplier = request.profile === "full" ? FULL_SCAN_MEMORY_MULTIPLIER : LIGHT_SCAN_MEMORY_MULTIPLIER;
  const readHeadroom = () => {
    let available: number | undefined;
    try { available = (deps.readAvailableBytes ?? readAvailableMemoryBytes)(); } catch { /* use heap */ }
    const heap = (deps.readHeapBytes ?? readRemainingHeapBytes)();
    return { heap, available, bytes: Math.max(0, Math.min(heap, available ?? heap)) * SCAN_GUARD_REFUSE_AVAILABLE_FRACTION / multiplier };
  };
  let largestAdmittedUnit = -1;
  const readBudget: SourceReadBudget = {
    maximumUnitBytes: () => Math.floor(readHeadroom().bytes),
    admit(bytes, unit) {
      // Parsed temporary payloads are released between groups. Lifetime input
      // bytes are not resident memory; price the next allocation against live headroom.
      const headroom = readHeadroom();
      const allowed = Math.floor(headroom.bytes);
      const refused = !Number.isSafeInteger(bytes) || bytes < 0 || bytes > allowed;
      if (refused || bytes > largestAdmittedUnit) {
        options.onDiagnostic?.({ kind: "budget", decision: refused ? "refused" : "admitted", unit,
          requested_bytes: bytes, allowed_native_bytes: allowed, profile: request.profile,
          heap_available_bytes: headroom.heap, system_available_bytes: headroom.available ?? null });
        if (!refused) largestAdmittedUnit = bytes;
      }
      if (refused) throw new SourceReadBudgetExceededError(unit, bytes, allowed);
    },
  };
  const watchdog = createScanWatchdog({
    ...deps.watchdog,
    readAvailableBytes: deps.watchdog?.readAvailableBytes ?? deps.readAvailableBytes,
  });
  return {
    guardedOptions: (scanOptions) => ({
      ...scanOptions,
      readBudget,
      onProgress: (event) => {
        watchdog.observeProgress(event);
        scanOptions.onProgress?.(event);
      },
    }),
    assertHealthy: () => watchdog.assertHealthy(),
    assess,
    release: async () => {
      await lockHandle?.release();
    },
  };
}

async function scanResolvedSources(
  options: ScanLiteHistoryOptions,
  sources: readonly SourceDefinition[],
  scanGuard: ActiveScanGuard,
  getPlan: GetSourceScanPlan,
  work?: QueryReadWork,
  selection?: SelectiveGroupPlan,
): Promise<LiveHistorySnapshot> {
  const sourceAdapters = await import("@cchistory/source-adapters");
  const contextMode = options.contextMode ?? "full";

  const scanSources = async (scanOptions: ScanLiteHistoryOptions) => {
    const nextPayloads: LiveSourcePayload[] = [];
    let nextHost: Host | undefined;
    // Reuse this attempt's inventory, then scan one source at a time so raw
    // adapter payloads can be released promptly. Each
    // adapter explicitly declares its minimum safe projection boundary; the
    // runtime never infers independence from a file-oriented source shape.
    for (const source of sources) {
      const plan = await getPlan(source, scanOptions);
      let result: Awaited<ReturnType<typeof scanSourceWithCollector>>;
      try {
        for (const evidence of plan.selectionEvidence) await sourceAdapters.assertSourceFileReadPlanCurrent(evidence);
        if (selection) await sourceAdapters.assertSourceFileReadPlanCurrent(plan.readPlan);
        result = plan.groups
          ? await scanLogicalSessionGroups(source, scanOptions, contextMode, sourceAdapters, plan, () => scanGuard.assess(scanOptions), work, selection)
          : await scanSourceWithCollector(source, scanOptions, contextMode, sourceAdapters, plan.readPlan.files, plan.readPlan, plan.selectSessionFiles, work);
        for (const evidence of plan.selectionEvidence) await sourceAdapters.assertSourceFileReadPlanCurrent(evidence);
        if (selection) await sourceAdapters.assertSourceFileReadPlanCurrent(plan.readPlan);
      } catch (error) {
        if (!(error instanceof sourceAdapters.SourceFileReadPlanChangedError)) throw error;
        if (selection) selection.stopped = false;
        if (work) { work.fallbackReason = "source_changed"; work.skippedPrimaryFiles = 0; }
        // Re-read this source without version-dependent grouping/pruning. Keep
        // this attempt's inventory, including files excluded by stale metadata.
        const inventory = [...new Set([...plan.readPlan.files, ...plan.selectionEvidence.flatMap(e => [...e.files])])];
        const files = scanOptions.sample
          ? await selectSampleSourceFiles(source, inventory, scanOptions.sample.perSource, sourceAdapters) : inventory;
        const readPlan = await sourceAdapters.createSourceFileReadPlan(source, files, scanOptions.safeMode ?? false);
        result = await scanSourceWithCollector(source, scanOptions, contextMode, sourceAdapters, files, readPlan, false, work);
      }
      nextHost ??= result.host;
      if (plan.skippedSupplementalRoots?.length) {
        const now = new Date().toISOString();
        const extraAudits: LossAuditRecord[] = plan.skippedSupplementalRoots.map((skipped) => {
          const digest = (prefix: string, ...parts: string[]) =>
            `${prefix}-${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16)}`;
          const blobRef = digest("blob", source.id, skipped.path, "supplemental-root-skipped");
          return {
            id: digest("loss", source.id, blobRef, "supplemental_root_skipped"),
            source_id: source.id,
            stage_run_id: digest("stage-run", source.id, "capture"),
            stage_kind: "capture",
            diagnostic_code: "supplemental_root_skipped",
            severity: "warning",
            scope_ref: blobRef,
            loss_kind: "unknown_fragment",
            detail: `Skipped supplemental root ${skipped.path}: ${skipped.reason}`,
            blob_ref: blobRef,
            created_at: now,
          };
        });
        result = {
          ...result,
          payload: {
            ...result.payload,
            loss_audits: [...result.payload.loss_audits, ...extraAudits],
          },
        };
      }
      nextPayloads.push(result.payload);
      // Watchdog backstop: breaches recorded inside adapter progress callbacks
      // (where a throw can be swallowed as a per-file error) surface here at
      // the latest, before the next source starts.
      scanGuard.assertHealthy();
    }
    if (!nextHost) {
      const emptyProbe = await sourceAdapters.runSourceProbe(interpretSessionEvidence, {}, []);
      nextHost = emptyProbe.host;
    }
    return { host: nextHost, payloads: nextPayloads };
  };

  let { host, payloads } = await scanSources(options);
  const requestedSessionRefs = options.sessionRefs?.filter((ref) => ref.trim().length > 0) ?? [];
  const limitedScan = options.sample !== undefined || options.limitFiles !== undefined;
  if (requestedSessionRefs.length === 0) return buildLiveSnapshot({ host, sources: payloads }, limitedScan);

  const missingChildRefs = missingDelegatedChildSessionRefs(payloads, requestedSessionRefs);
  if (missingChildRefs.length > 0) {
    const expandedOptions = { ...options, sessionRefs: [...requestedSessionRefs, ...missingChildRefs] };
    await scanGuard.assess(expandedOptions);
    ({ host, payloads } = await scanSources(expandedOptions));
  }

  const combined = buildLiveSnapshot({ host, sources: payloads }, limitedScan);
  const resolvedSessionRefs = requestedSessionRefs.map((ref) => {
    const session = combined.getSession(ref);
    if (!session) throw new SessionReferenceNotFoundError(`Lite scan did not find requested session ${ref}.`);
    return session.id;
  });
  return buildLiveSnapshot({
    host,
    sources: payloads.map((payload) => filterLiveSourcePayloadBySessions(payload, resolvedSessionRefs)),
  }, limitedScan);
}

export function buildLiveSnapshot(probe: { host: Host; sources: readonly LiveSourcePayload[] }, limitedScan = false): LiveHistorySnapshot {
  const dedupedPayloads = deduplicateOverlappingMultiRootPayloads(probe.sources);
  const sources = dedupedPayloads.map((payload) => payload.source);
  const turns = dedupedPayloads
    .flatMap((payload) => payload.turns)
    .sort(compareTurnsByRecency);
  const sessions = orderSessionsByLastMessage(
    dedupedPayloads.flatMap((payload) => payload.sessions),
    turns,
  );
  const candidates = dedupedPayloads.flatMap((payload) => payload.candidates);
  const blobs = dedupedPayloads.flatMap((payload) => payload.blobs);
  const blobsById = new Map(blobs.map((blob) => [blob.id, blob]));
  const fallbackCandidates = buildFallbackProjectObservationCandidates({
    sessions,
    turns,
    candidates,
    sources,
    selectBlobsByIds: (ids) => ids.flatMap((id) => {
      const blob = blobsById.get(id);
      return blob ? [blob] : [];
    }),
  });
  const relatedWork = dedupedPayloads.flatMap((payload) => materializeRelatedWork(payload));
  const family = mergeSessionFamilyInventories(dedupedPayloads.map((payload) => familyInventoryForLivePayload(payload)));
  const familyRelatedWork = [
    ...relatedWork,
    ...listDelegatedRelationsForFamilyChildren(sessions, family.children, relatedWork),
  ];
  const linked = deriveProjectLinkSnapshot({
    sessions,
    turns,
    candidates: [...candidates, ...fallbackCandidates],
    related_work: familyRelatedWork,
  });

  return new LiveHistorySnapshot(normalizeJsonShapeForJsonOutputMutating({
    host: probe.host,
    sources,
    projects: linked.projects,
    sessions: linked.sessions,
    related_work: familyRelatedWork,
    session_contributions: family.contributions,
    delegated_children: family.children,
    turns: linked.turns,
    contexts: dedupedPayloads.flatMap((payload) => payload.contexts),
    ask_user_question_turns: dedupedPayloads.flatMap((payload) => payload.ask_user_question_turns),
    loss_audits: dedupedPayloads.flatMap((payload) => payload.loss_audits),
    ...(dedupedPayloads.some(p => p.conversation_evidence !== undefined)
      ? { conversation_evidence: dedupedPayloads.flatMap(p => p.conversation_evidence ?? []) } : {}),
  }), candidates, limitedScan);
}

function deduplicateOverlappingMultiRootPayloads(
  payloads: readonly LiveSourcePayload[],
): readonly LiveSourcePayload[] {
  const slotCounts = new Map<string, number>();
  for (const p of payloads) {
    slotCounts.set(p.source.slot_id, (slotCounts.get(p.source.slot_id) ?? 0) + 1);
  }
  const hasMultiRootSlot = [...slotCounts.values()].some((count) => count > 1);
  if (!hasMultiRootSlot) return payloads;

  // Choose the most complete payload copy for any duplicate session.id across multiple roots of a slot.
  const winnerBySessionId = new Map<string, { payloadIndex: number; scoreEvents: number; scoreTurns: number; updatedAt: string }>();
  for (let pIdx = 0; pIdx < payloads.length; pIdx += 1) {
    const payload = payloads[pIdx]!;
    for (const session of payload.sessions) {
      const scoreEvents = session.usage_events?.length ?? 0;
      const scoreTurns = session.turn_count;
      const updatedAt = session.updated_at ?? "";
      const prev = winnerBySessionId.get(session.id);
      if (
        !prev ||
        scoreEvents > prev.scoreEvents ||
        (scoreEvents === prev.scoreEvents && scoreTurns > prev.scoreTurns) ||
        (scoreEvents === prev.scoreEvents && scoreTurns === prev.scoreTurns && updatedAt > prev.updatedAt)
      ) {
        winnerBySessionId.set(session.id, { payloadIndex: pIdx, scoreEvents, scoreTurns, updatedAt });
      }
    }
  }

  return payloads.map((payload, pIdx) => {
    const keptSessions = payload.sessions.filter((s) => winnerBySessionId.get(s.id)?.payloadIndex === pIdx);
    if (keptSessions.length === payload.sessions.length) return payload;
    const keptSessionIds = new Set(keptSessions.map((s) => s.id));
    const keptTurns = payload.turns.filter((t) => keptSessionIds.has(t.session_id));
    const keptTurnIds = new Set(keptTurns.map((t) => t.id));
    const droppedTurns = payload.turns.filter((t) => !keptSessionIds.has(t.session_id));
    const keptContexts = payload.contexts.filter((c) => keptTurnIds.has(c.turn_id));
    const keptAsk = payload.ask_user_question_turns.filter((a) => keptSessionIds.has(a.session_id));
    const keptCandidates = payload.candidates.filter((c) => keptSessionIds.has(c.session_ref));
    const droppedSessionIds = new Set(payload.sessions.filter((s) => !keptSessionIds.has(s.id)).map((s) => s.id));
    const keptRelatedWork = payload.related_work?.filter(
      (entry) =>
        !droppedSessionIds.has(entry.source_session_ref) &&
        !droppedSessionIds.has(entry.query_session_ref) &&
        (!entry.evidence_session_ref || !droppedSessionIds.has(entry.evidence_session_ref)),
    );
    const keptBlobRefs = new Set<string>(keptTurns.flatMap((t) => t.lineage.blob_refs));
    const droppedBlobRefs = new Set<string>(droppedTurns.flatMap((t) => t.lineage.blob_refs));
    const keptBlobs = payload.blobs.filter((b) => keptBlobRefs.has(b.id) || !droppedBlobRefs.has(b.id));
    const keptEvidence = payload.conversation_evidence?.filter((e) => keptSessionIds.has(e.session_id));
    const keptContributions = payload.session_contributions?.filter((c) => keptSessionIds.has(c.session_ref));
    const keptChildren = payload.delegated_children?.filter((c) => keptSessionIds.has(c.parent_session_ref));
    return {
      ...payload,
      source: {
        ...payload.source,
        total_blobs: keptBlobs.length,
        total_sessions: keptSessions.length,
        total_turns: keptTurns.length,
      },
      blobs: keptBlobs,
      candidates: keptCandidates,
      sessions: keptSessions,
      ...(keptRelatedWork !== undefined ? { related_work: keptRelatedWork } : {}),
      turns: keptTurns,
      contexts: keptContexts,
      ask_user_question_turns: keptAsk,
      ...(keptEvidence !== undefined ? { conversation_evidence: keptEvidence } : {}),
      ...(keptContributions !== undefined ? { session_contributions: keptContributions } : {}),
      ...(keptChildren !== undefined ? { delegated_children: keptChildren } : {}),
    };
  });
}

interface LogicalSessionScanGroup {
  files: readonly string[];
  targetSessionRefs?: readonly string[];
}

interface PreparedSourceScan {
  discoveredPrimaryFiles: number;
  readPlan: SourceFileReadPlan;
  selectionEvidence: readonly SourceFileReadPlan[];
  selectSessionFiles?: boolean;
  groups?: readonly LogicalSessionScanGroup[];
  fallbackFiles?: readonly string[];
  skippedSupplementalRoots?: ReadonlyArray<{ path: string; reason: string }>;
}

function buildListSourceFilesOptions(
  source: SourceDefinition,
  options: Pick<ScanLiteHistoryOptions, "sourceRoots" | "homeDir" | "env" | "platform" | "appDataDir">,
) {
  const effectiveHomeDir = options.homeDir ?? os.homedir();
  return {
    explicitBaseDir: isExplicitSourceRootOverride(source, options),
    homeDir: effectiveHomeDir,
    env: options.env,
    platform: options.platform,
    appDataDir: options.appDataDir,
    validateSupplementalRoot: (rootDir: string) => assertLiteSourceRoot(rootDir, { homeDir: effectiveHomeDir }),
  };
}

function computePlanPeakUnit(
  source: SourceDefinition,
  plan: PreparedSourceScan,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
): { peakUnitBytes: number; peakUnitMultiplier: number; peakUnitScope: ScanPeakUnitScope } {
  if (!plan.groups || plan.groups.length === 0) {
    const hasPathBackedSqlite = plan.readPlan.files.some((file) =>
      sourceAdapters.isPathBackedSqliteSourceFile(source.platform, file),
    );
    return {
      peakUnitBytes: plan.readPlan.bytes,
      peakUnitMultiplier: hasPathBackedSqlite
        ? LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER
        : LIGHT_SCAN_MEMORY_MULTIPLIER,
      peakUnitScope: "source",
    };
  }
  let maxGroupBytes = 0;
  for (const group of plan.groups) {
    const evidence = new Set<string>();
    for (const rawFile of group.files) {
      const file = path.normalize(rawFile);
      evidence.add(file);
      for (const companion of plan.readPlan.companions[file] ?? []) {
        evidence.add(companion);
      }
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${file}${suffix}`;
        if (sidecar in plan.readPlan.versions) evidence.add(sidecar);
      }
    }
    let groupBytes = 0;
    for (const entry of evidence) {
      groupBytes += plan.readPlan.versions[entry]?.size ?? 0;
    }
    if (groupBytes > maxGroupBytes) maxGroupBytes = groupBytes;
  }
  return {
    peakUnitBytes: Math.min(maxGroupBytes, plan.readPlan.bytes),
    peakUnitMultiplier: LIGHT_SCAN_MEMORY_MULTIPLIER,
    peakUnitScope: "group",
  };
}

type GetSourceScanPlan = (source: SourceDefinition, options: ScanLiteHistoryOptions) => Promise<PreparedSourceScan>;

async function prepareSourceScan(
  source: SourceDefinition,
  options: ScanLiteHistoryOptions,
  adapters: typeof import("@cchistory/source-adapters"),
  metadata: PreparationMetadata,
): Promise<PreparedSourceScan> {
  const adapter = adapters.listPlatformAdapters().find((entry) => entry.platform === source.platform);
  let files: readonly string[];
  let discoveredPrimaryFiles: number;
  let groups: readonly LogicalSessionScanGroup[] | undefined;
  const selectionEvidence = new Set<SourceFileReadPlan>();
  let skippedSupplementalRoots: ReadonlyArray<{ path: string; reason: string }> | undefined;
  if (adapter?.projectionBoundary === "logical_session") {
    ({ files, groups, discoveredPrimaryFiles, skippedSupplementalRoots } = await prepareLogicalSessionGroups(source, options, adapters,
      async (filePaths, includeWorkspaceMetadata) => {
        const inspected = await metadata.inspect(source, filePaths, {
          includeWorkspaceMetadata,
          workspaceScan: source.platform === "codex" && options.directoryScope ? "first" : "full",
        });
        for (const evidence of inspected.evidence) selectionEvidence.add(evidence);
        return inspected.metadata;
      }));
  } else {
    const inventory = await adapters.inspectSourceFileInventory(
      source.platform,
      source.base_dir,
      options.limitFiles,
      buildListSourceFilesOptions(source, options),
    );
    files = inventory.files;
    skippedSupplementalRoots = inventory.skipped_supplemental_roots;
    discoveredPrimaryFiles = files.length;
    if (options.directoryScope) {
      files = files.filter((file) => sourceFileMayBeInDirectoryScope(adapters, source, file, options.directoryScope!));
    }
    if (options.sample) files = await selectSampleSourceFiles(source, files, options.sample.perSource, adapters);
  }
  const selectedFiles = groups ? groups.flatMap((group) => group.files) : files;
  const readPlan = await adapters.createSourceFileReadPlan(source, selectedFiles, options.safeMode ?? false);
  // Some source-level identity lookups read whole JSON files. Budget all their
  // candidates before doing that work; retain the probe's existing targeting rule.
  const selectSessionFiles = adapter?.projectionBoundary !== "logical_session"
    && !options.directoryScope && !options.sample && Boolean(options.sessionRefs?.length);
  return {
    discoveredPrimaryFiles,
    readPlan,
    selectionEvidence: [...selectionEvidence],
    selectSessionFiles,
    groups,
    fallbackFiles: groups ? files : undefined,
    skippedSupplementalRoots,
  };
}

async function prepareSelectiveGroups(plan: PreparedSourceScan, query: LogicalQuery, work: QueryReadWork, guard: ActiveScanGuard, budget?: SourceReadBudget): Promise<SelectiveGroupPlan | undefined> {
  if (!plan.groups?.length) { work.fallbackReason = "uncertain_grouping"; return undefined; }
  const adapters = await import("@cchistory/source-adapters");
  for (const evidence of plan.selectionEvidence) await adapters.assertSourceFileReadPlanCurrent(evidence);
  await adapters.assertSourceFileReadPlanCurrent(plan.readPlan);
  const byFile = new Map<string, import("@cchistory/source-adapters").CodexActivityEvidence>();
  for (const file of plan.readPlan.files) {
    try { budget?.admit(plan.readPlan.versions[file]?.size ?? 0, file); }
    catch (error) {
      if (!(error instanceof SourceReadBudgetExceededError)) throw error;
      work.fallbackReason = "read_budget";
      return undefined;
    }
    const evidence = await adapters.inspectCodexActivityEvidence(plan.readPlan, file);
    work.inventoryFiles++; work.inventoryBytesRead += evidence.bytesRead; work.inventoryRecordsDecoded += evidence.recordsDecoded;
    byFile.set(file, evidence); guard.assertHealthy();
    if (!evidence.supported || hasSessionFamilyLinkTool(evidence.toolNames)) {
      work.fallbackReason = evidence.reason ?? "family_link_tool"; return undefined;
    }
  }
  const groups = plan.groups.map(group => ({ group, evidence: group.files.map(file => byFile.get(file)!) }));
  if (groups.some(g => new Set(g.evidence.map(e => e.sessionId)).size !== 1)
    || new Set(groups.map(g => g.evidence[0]?.sessionId)).size !== groups.length) {
    work.fallbackReason = "group_identity_mismatch"; return undefined;
  }
  const ranked = groups.map(g => ({ group: g.group, bound: g.evidence.reduce((max, e) => e.upperBound! > max ? e.upperBound! : max, "") }))
    .sort((a, b) => b.bound.localeCompare(a.bound));
  await adapters.assertSourceFileReadPlanCurrent(plan.readPlan);
  return { groups: ranked.map(x => x.group), upperBounds: ranked.map(x => x.bound), query, stopped: false };
}

async function scanSourceWithCollector(
  source: SourceDefinition,
  options: ScanLiteHistoryOptions,
  contextMode: LiteContextMode,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
  sourceFiles: readonly string[],
  readPlan: SourceFileReadPlan,
  selectSessionFiles = false,
  work?: QueryReadWork,
): Promise<{ host: Host; payload: LiveSourcePayload }> {
  if (selectSessionFiles && !options.readBudget) {
    sourceFiles = await sourceAdapters.selectSourceSessionFiles(source, sourceFiles, options.sessionRefs!);
  }
  const probe = await sourceAdapters.runSourceProbe(evidence => {
    if (work) work.canonicalInterpretations++;
    return interpretSessionEvidence(evidence, { formatContextBodies: contextMode !== "none" });
  },
    {
      ...buildProbeOptions(source, options),
      source_file_paths: { [source.id]: sourceFiles },
      source_file_plans: { [source.id]: readPlan },
    },
    [source],
  );
  const payload = probe.sources[0];
  if (!payload) {
    throw new Error(`Lite source probe produced no payload for ${source.display_name}.`);
  }
  if (work) { work.payloadFilesProcessed += sourceFiles.length; work.payloadRecordsProcessed += payload.source.total_records; }
  const compacted = compactSourcePayload(payload, contextMode, resolveContextTargets(options), options.retainConversationEvidence);
  return {
    host: probe.host,
    payload: options.sessionRefs?.length
      ? filterLiveSourcePayloadBySessions(compacted, options.sessionRefs)
      : compacted,
  };
}

async function prepareLogicalSessionGroups(
  source: SourceDefinition,
  options: ScanLiteHistoryOptions,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
  inspectGroupFiles: (
    filePaths: readonly string[],
    includeWorkspaceMetadata: boolean,
  ) => Promise<import("@cchistory/source-adapters").SourceFileLogicalSessionMetadata[]>,
): Promise<{
  files: readonly string[];
  groups?: readonly LogicalSessionScanGroup[];
  discoveredPrimaryFiles: number;
  skippedSupplementalRoots?: ReadonlyArray<{ path: string; reason: string }>;
}> {
  const inventory = await sourceAdapters.inspectSourceFileInventory(
    source.platform,
    source.base_dir,
    options.limitFiles,
    buildListSourceFilesOptions(source, options),
  );
  const listedFiles = inventory.files;
  const skippedSupplementalRoots = inventory.skipped_supplemental_roots;
  let files = options.directoryScope
    ? listedFiles.filter((filePath) => sourceFileMayBeInDirectoryScope(
      sourceAdapters,
      source,
      filePath,
      options.directoryScope!,
    ))
    : listedFiles;
  if (options.sample) {
    if (options.directoryScope && files.length > 0) {
      const inspected = await inspectGroupFiles(files, true);
      files = files.filter((_filePath, index) => {
        const metadata = inspected[index]!;
        if (metadata.workingDirectoryState !== "known" || !metadata.workingDirectory) return true;
        return pathMatchesDirectoryScope(metadata.workingDirectory, options.directoryScope!);
      });
    }
    files = await selectSampleSourceFiles(source, files, options.sample.perSource, sourceAdapters);
  }
  if (files.length === 0) {
    return { files: [], discoveredPrimaryFiles: listedFiles.length, skippedSupplementalRoots };
  }

  const filesByGroup = new Map<string, {
    files: string[];
    workingDirectoryState: "known" | "absent" | "uncertain";
    workingDirectory?: string;
    relatedSessionRefs: Set<string>;
    uncertain: boolean;
  }>();
  const requestedSessionRefs = options.sessionRefs?.filter((ref) => ref.trim().length > 0) ?? [];
  const inspectedFiles = await inspectGroupFiles(
    files,
    Boolean(options.directoryScope || requestedSessionRefs.length > 0),
  );
  // Isolate files whose session key could not be read cheaply (oversized line 1
  // or transient read error) into singleton groups instead of discarding grouping
  // for the entire source. If a parsed session id later collides with a known
  // group, scanLogicalSessionGroups automatically falls back to the source collector.
  for (const [fileIndex, filePath] of files.entries()) {
    const metadata = inspectedFiles[fileIndex]!;
    if (metadata.sessionKeyState === "uncertain") {
      filesByGroup.set(`__uncertain__:${fileIndex}`, {
        files: [filePath],
        workingDirectoryState: "uncertain",
        relatedSessionRefs: new Set(),
        uncertain: true,
      });
      continue;
    }
    const key = metadata.sessionKey;
    const group = filesByGroup.get(key);
    if (group) {
      group.files.push(filePath);
      for (const ref of metadata.relatedSessionRefs ?? []) group.relatedSessionRefs.add(ref);
      if (metadata.forkParentKey) group.relatedSessionRefs.add(metadata.forkParentKey);
      if (
        group.workingDirectoryState === "uncertain" ||
        metadata.workingDirectoryState === "uncertain" ||
        (
          group.workingDirectoryState === "known" &&
          metadata.workingDirectoryState === "known" &&
          group.workingDirectory !== metadata.workingDirectory
        )
      ) {
        group.workingDirectoryState = "uncertain";
        group.workingDirectory = undefined;
      } else if (group.workingDirectoryState === "absent" && metadata.workingDirectoryState === "known") {
        group.workingDirectoryState = metadata.workingDirectoryState;
        group.workingDirectory = metadata.workingDirectory;
      }
    } else {
      filesByGroup.set(key, {
        files: [filePath],
        workingDirectoryState: metadata.workingDirectoryState,
        workingDirectory: metadata.workingDirectory,
        relatedSessionRefs: new Set([...(metadata.relatedSessionRefs ?? []), ...(metadata.forkParentKey ? [metadata.forkParentKey] : [])]),
        uncertain: false,
      });
    }
  }

  const directMatchingGroupEntries = [...filesByGroup.entries()]
    .filter(([groupKey, group]) => !group.uncertain && requestedSessionRefs.some((ref) => sessionRefMatchesGroup(ref, groupKey, source)));
  const relatedMatchingGroupEntries = [...filesByGroup.entries()]
    .filter(([, group]) => !group.uncertain && requestedSessionRefs.some((ref) =>
      [...group.relatedSessionRefs].some((relatedRef) => sessionRefMatchesGroup(ref, relatedRef, source))
    ));
  const companionRefs = new Set(
    directMatchingGroupEntries.flatMap(([, group]) => [...group.relatedSessionRefs]),
  );
  const matchingGroupEntries = [...filesByGroup.entries()].filter(([groupKey, group]) =>
    group.uncertain ||
    directMatchingGroupEntries.some(([directKey]) => directKey === groupKey) ||
    relatedMatchingGroupEntries.some(([relatedKey]) => relatedKey === groupKey) ||
    [...companionRefs].some((ref) => sessionRefMatchesGroup(ref, groupKey, source)) ||
    [...group.relatedSessionRefs].some((relatedRef) =>
      directMatchingGroupEntries.some(([directKey]) => sessionRefMatchesGroup(relatedRef, directKey, source))
    )
  );
  const hasKnownMatch = directMatchingGroupEntries.length > 0 || relatedMatchingGroupEntries.length > 0;
  const targetGroups = requestedSessionRefs.length === 0 || !hasKnownMatch
    ? [...filesByGroup.entries()]
    : matchingGroupEntries;
  // Read forks alongside their already-selected parent so copied native usage
  // checkpoints can be compared before projecting either session.
  const selected = targetGroups.filter(([, group]) =>
    !options.directoryScope || group.workingDirectoryState !== "known" || !group.workingDirectory ||
    pathMatchesDirectoryScope(group.workingDirectory, options.directoryScope));
  const selectedKeys = new Set(selected.filter(([, group]) => !group.uncertain).map(([key]) => key));
  const roots = new Map<string, string>();
  const rootOf = (key: string) => {
    let root = key;
    while (roots.has(root)) root = roots.get(root)!;
    if (root !== key) roots.set(key, root);
    return root;
  };
  for (const meta of inspectedFiles) {
    if (meta.sessionKeyState === "known" && meta.forkParentKey && selectedKeys.has(meta.sessionKey) && selectedKeys.has(meta.forkParentKey)) {
      const child = rootOf(meta.sessionKey);
      const parent = rootOf(meta.forkParentKey);
      if (child !== parent) roots.set(child, parent);
    }
  }
  const filesByFamily = new Map<string, string[]>();
  for (const [key, group] of selected) {
    const root = rootOf(key);
    const family = filesByFamily.get(root);
    if (family) family.push(...group.files);
    else filesByFamily.set(root, [...group.files]);
  }
  const selectedGroupFiles = Array.from(filesByFamily.values(), files => ({
    files, targetSessionRefs: requestedSessionRefs.length > 0 ? [] : undefined,
  }));

  if (selectedGroupFiles.length === 0) {
    return { files: [], discoveredPrimaryFiles: listedFiles.length, skippedSupplementalRoots };
  }

  return { files, groups: selectedGroupFiles, discoveredPrimaryFiles: listedFiles.length, skippedSupplementalRoots };
}

async function scanLogicalSessionGroups(
  source: SourceDefinition,
  options: ScanLiteHistoryOptions,
  contextMode: LiteContextMode,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
  plan: PreparedSourceScan,
  assessExpandedPlan: () => Promise<void>,
  work?: QueryReadWork,
  selection?: SelectiveGroupPlan,
): Promise<{ host: Host; payload: LiveSourcePayload }> {
  const selectedGroupFiles = selection?.groups ?? plan.groups!;
  const blobsById = new Map<string, SourceSyncPayload["blobs"][number]>();
  const candidatesById = new Map<string, SourceSyncPayload["candidates"][number]>();
  const sessionsById = new Map<string, SessionProjection>();
  const turnsById = new Map<string, UserTurnProjection>();
  const contextsByTurnId = new Map<string, TurnContextProjection>();
  const evidenceBySessionId = new Map<string, ConversationEvidence[]>();
  const askTurnsById = new Map<string, SourceSyncPayload["ask_user_question_turns"][number]>();
  const sessionRelationFragments: SourceFragment[] = [];
  const familyInventories: Array<ReturnType<typeof familyInventoryFromPayload>> = [];
  const lossAudits: LossAuditRecord[] = [];
  const fileProcessingErrors: string[] = [];
  let totalRecords = 0;
  let totalFragments = 0;
  let totalAtoms = 0;
  let requiresSourceCollector = false;
  let forwardedSourceStart = false;
  let host: Host | undefined;

  for (const [groupIndex, group] of selectedGroupFiles.entries()) {
    const probe = await sourceAdapters.runSourceProbe(evidence => {
      if (work) work.canonicalInterpretations++;
      return interpretSessionEvidence(evidence, { formatContextBodies: contextMode !== "none" });
    },
      {
        ...buildProbeOptions(source, options, group.targetSessionRefs),
        source_file_paths: { [source.id]: group.files },
        source_file_plans: { [source.id]: plan.readPlan },
        on_progress: (event) => {
          if (event.stage === "source_start") {
            if (forwardedSourceStart) return;
            forwardedSourceStart = true;
          }
          if (event.stage === "source_done") return;
          if (event.stage === "file_error" && event.message) {
            fileProcessingErrors.push(event.message);
          }
          options.onProgress?.(event);
        },
      },
      [source],
    );
    host ??= probe.host;
    const groupPayload = probe.sources[0];
    if (!groupPayload) {
      throw new Error(`Lite source probe produced no payload for ${source.display_name}.`);
    }
    if (work) { work.payloadFilesProcessed += group.files.length; work.payloadRecordsProcessed += groupPayload.source.total_records; }
    totalRecords += groupPayload.source.total_records;
    totalFragments += groupPayload.source.total_fragments;
    totalAtoms += groupPayload.source.total_atoms;
    for (const blob of groupPayload.blobs) blobsById.set(blob.id, blob);
    for (const candidate of groupPayload.candidates) {
      if (candidate.candidate_kind === "project_observation") {
        candidatesById.set(candidate.id, candidate);
      }
    }
    for (const session of groupPayload.sessions) {
      if (sessionsById.has(session.id)) requiresSourceCollector = true;
      sessionsById.set(session.id, session);
    }
    for (const turn of groupPayload.turns) turnsById.set(turn.id, turn);
    for (const context of selectPayloadContexts(groupPayload, contextMode, resolveContextTargets(options))) {
      contextsByTurnId.set(context.turn_id, context);
    }
    if (options.retainConversationEvidence) {
      const evidence = buildConversationEvidence(groupPayload.turns, groupPayload.contexts, groupPayload.atoms, groupPayload.sessions);
      for (const session of groupPayload.sessions) evidenceBySessionId.set(session.id, []);
      for (const message of evidence) evidenceBySessionId.get(message.session_id)!.push(message);
    }
    for (const askTurn of groupPayload.ask_user_question_turns) askTurnsById.set(askTurn.id, askTurn);
    sessionRelationFragments.push(
      ...groupPayload.fragments.filter((fragment) => fragment.fragment_kind === "session_relation"),
    );
    familyInventories.push(familyInventoryFromPayload(
      groupPayload,
      flattenRelatedWorkIndex(buildSessionRelatedWorkIndex(groupPayload.sessions, groupPayload.fragments)),
    ));
    lossAudits.push(...groupPayload.loss_audits);
    if (selection && groupPayload.loss_audits.length > 0) {
      // Missing payloads cannot prove a latest-row cutoff even with stable metadata.
      selection.stopped = false;
      selection = undefined;
      if (work) work.fallbackReason = "read_loss";
    }
    if (selection && !requiresSourceCollector) {
      // Unexpected cross-session relationships invalidate the narrow independence proof.
      if (sessionRelationFragments.length || familyInventories.some(f => f.children.length > 0)) {
        if (work) work.fallbackReason = "derived_relationship";
        selection = undefined;
      } else {
        const turns = [...turnsById.values()].sort(compareTurnsByRecency);
        const sessions = orderSessionsByLastMessage([...sessionsById.values()], turns);
        const current = executeCanonicalQuery({ sessions, turns, related_work: [] }, selection.query, options.directoryScope);
        const cutoff = current.rows.at(-1)?.last_message_at;
        const nextBound = selection.upperBounds[groupIndex + 1];
        if (current.shown === selection.query.limit && typeof cutoff === "string" && nextBound !== undefined && nextBound < cutoff) {
          selection.stopped = true;
          if (work) work.skippedPrimaryFiles = selectedGroupFiles.slice(groupIndex + 1).reduce((n, g) => n + g.files.length, 0);
          break;
        }
      }
    }
  }

  if (requiresSourceCollector) {
    plan.readPlan = await sourceAdapters.createSourceFileReadPlan(source, plan.fallbackFiles!, options.safeMode ?? false);
    plan.groups = undefined;
    await assessExpandedPlan();
    if (selection) selection.stopped = false;
    if (work) work.fallbackReason = "duplicate_identity";
    return scanSourceWithCollector(source, options, contextMode, sourceAdapters, plan.readPlan.files, plan.readPlan, false, work);
  }
  if (!host) {
    throw new Error(`Lite logical-session scan produced no host for ${source.display_name}.`);
  }

  const sessions = [...sessionsById.values()];
  const turns = [...turnsById.values()];
  const firstError = fileProcessingErrors[0];
  const family = mergeSessionFamilyInventories(familyInventories);
  return {
    host,
    payload: {
      source: {
        id: source.id,
        slot_id: source.slot_id,
        family: source.family,
        platform: source.platform,
        display_name: source.display_name,
        base_dir: source.base_dir,
        host_id: host.id,
        last_sync: new Date().toISOString(),
        sync_status:
          sessions.length > 0 || turns.length > 0
            ? "healthy"
            : fileProcessingErrors.length > 0
              ? "error"
              : "stale",
        error_message: firstError
          ? `${firstError}${fileProcessingErrors.length > 1 ? ` (+${fileProcessingErrors.length - 1} more)` : ""}`
          : undefined,
        total_blobs: blobsById.size,
        total_records: totalRecords,
        total_fragments: totalFragments,
        total_atoms: totalAtoms,
        total_sessions: sessions.length,
        total_turns: turns.length,
      },
      blobs: [...blobsById.values()],
      candidates: [...candidatesById.values()],
      sessions,
      related_work: flattenRelatedWorkIndex(buildSessionRelatedWorkIndex(sessions, sessionRelationFragments)),
      session_contributions: family.contributions,
      delegated_children: family.children,
      turns,
      contexts: [...contextsByTurnId.values()],
      ...(options.retainConversationEvidence ? { conversation_evidence: [...evidenceBySessionId.values()].flat() } : {}),
      ask_user_question_turns: [...askTurnsById.values()],
      loss_audits: lossAudits,
    },
  };
}

async function selectSampleSourceFiles(
  source: SourceDefinition,
  files: readonly string[],
  perSource: number,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
): Promise<string[]> {
  if (!Number.isInteger(perSource) || perSource < 1) return [];
  const ranked = await mapPool(files, SAMPLE_RANK_CONCURRENCY, async (filePath) => {
    if (source.platform === "grok") {
      const catalog = await sourceAdapters.inspectGrokChatHistoryCatalog(filePath);
      return {
        filePath,
        rank: catalog.lastActiveAt ?? await fileModifiedAt(filePath),
        parentPath: grokSampleParentPath(filePath, files, catalog, sourceAdapters),
      };
    }
    return {
      filePath,
      rank: await fileModifiedAt(filePath),
      parentPath: await cheapSampleParentPath(source.platform, filePath, files, sourceAdapters),
    };
  });
  ranked.sort((left, right) => right.rank.localeCompare(left.rank) || left.filePath.localeCompare(right.filePath));
  const selected: string[] = [];
  const seen = new Set<string>();
  for (const entry of ranked) {
    const target = entry.parentPath ?? entry.filePath;
    if (seen.has(target)) continue;
    seen.add(target);
    selected.push(target);
    if (selected.length >= perSource) break;
  }
  return selected;
}

async function fileModifiedAt(filePath: string): Promise<string> {
  try {
    return (await stat(filePath)).mtime.toISOString();
  } catch {
    return "1970-01-01T00:00:00.000Z";
  }
}

function grokSampleParentPath(
  filePath: string,
  files: readonly string[],
  catalog: { isDelegatedChild: boolean; parentSessionId?: string },
  sourceAdapters: typeof import("@cchistory/source-adapters"),
): string | undefined {
  if (!catalog.isDelegatedChild || !catalog.parentSessionId) return undefined;
  const parentPath = sourceAdapters.resolveGrokSiblingSessionChatHistory(filePath, catalog.parentSessionId);
  return parentPath && files.includes(parentPath) ? parentPath : undefined;
}

async function cheapSampleParentPath(
  platform: SourcePlatform,
  filePath: string,
  files: readonly string[],
  sourceAdapters: typeof import("@cchistory/source-adapters"),
): Promise<string | undefined> {
  const normalized = filePath.replace(/\\/gu, "/");
  const subagentMatch = normalized.match(/^(.*)\/([^/]+)\/subagents\/[^/]+\.jsonl$/u);
  if (platform === "claude_code" && subagentMatch) {
    const parentPath = `${subagentMatch[1]}/${subagentMatch[2]}.jsonl`;
    return files.includes(parentPath) ? parentPath : undefined;
  }
  if (platform === "codex") {
    const metadata = await sourceAdapters.inspectSourceFileLogicalSessionMetadata(platform, filePath, {
      includeWorkspaceMetadata: false,
    });
    const parentRef = metadata.relatedSessionRefs?.[0];
    if (!parentRef) return undefined;
    const native = parentRef.replace(/^sess:codex:/u, "").toLowerCase();
    return files.find((candidate) => candidate.replace(/\\/gu, "/").toLowerCase().includes(native));
  }
  return undefined;
}

function sourceFileMayBeInDirectoryScope(
  sourceAdapters: typeof import("@cchistory/source-adapters"),
  source: SourceDefinition,
  filePath: string,
  directoryScope: string,
): boolean {
  const layout = sourceAdapters.sourceFileMayMatchDirectoryScope({
    platform: source.platform,
    baseDir: source.base_dir,
    filePath,
    directoryScope,
  });
  if (layout === "no") return false;
  if (layout === "yes") return true;
  const preview = sourceAdapters.previewSourceFileWorkingDirectory(source.platform, filePath);
  if (preview.state !== "known" || !preview.workingDirectory) return true;
  return pathMatchesDirectoryScope(preview.workingDirectory, directoryScope);
}

function buildProbeOptions(
  source: SourceDefinition,
  options: ScanLiteHistoryOptions,
  targetSessionRefs: readonly string[] | undefined = options.sessionRefs,
) {
  const effectiveHomeDir = options.homeDir ?? os.homedir();
  return {
    source_ids: [source.id],
    retain_raw_records: false,
    read_budget: options.readBudget,
    target_session_refs: targetSessionRefs,
    limit_files_per_source: options.limitFiles,
    safe_mode: options.safeMode,
    discovery_context: {
      homeDir: effectiveHomeDir,
      env: options.env,
      platform: options.platform,
      appDataDir: options.appDataDir,
    },
    ...(isExplicitSourceRootOverride(source, options) ? { explicit_source_ids: new Set([source.id]) } : {}),
    validate_supplemental_root: (rootDir: string) => assertLiteSourceRoot(rootDir, { homeDir: effectiveHomeDir }),
    on_progress: options.onProgress,
  };
}

function compactSourcePayload(
  payload: SourceSyncPayload,
  contextMode: LiteContextMode,
  contextTargets: readonly LiteContextTarget[] = [],
  retainConversationEvidence = false,
): LiveSourcePayload {
  const relatedWork = flattenRelatedWorkIndex(buildSessionRelatedWorkIndex(payload.sessions, payload.fragments));
  const family = familyInventoryFromPayload(payload, relatedWork);
  return {
    source: payload.source,
    blobs: payload.blobs,
    candidates: payload.candidates.filter((candidate) => candidate.candidate_kind === "project_observation"),
    sessions: payload.sessions,
    related_work: relatedWork,
    session_contributions: family.contributions,
    delegated_children: family.children,
    turns: payload.turns,
    contexts: selectPayloadContexts(payload, contextMode, contextTargets),
    ...(retainConversationEvidence ? { conversation_evidence: buildConversationEvidence(payload.turns, payload.contexts, payload.atoms, payload.sessions) } : {}),
    ask_user_question_turns: payload.ask_user_question_turns,
    loss_audits: payload.loss_audits,
  };
}

function familyInventoryFromPayload(
  payload: {
    sessions: SourceSyncPayload["sessions"];
    turns: SourceSyncPayload["turns"];
    contexts: SourceSyncPayload["contexts"];
    blobs: SourceSyncPayload["blobs"];
    records?: SourceSyncPayload["records"];
    atoms?: SourceSyncPayload["atoms"];
    fragments?: readonly SourceFragment[];
  },
  relatedWork: readonly SessionRelatedWorkProjection[],
) {
  return buildSessionFamilyInventory({
    sessions: payload.sessions,
    turns: payload.turns,
    contexts: payload.contexts,
    related_work: relatedWork,
    fragments: payload.fragments,
    blobs: payload.blobs,
    records: payload.records,
    atoms: payload.atoms,
  });
}

function familyInventoryForLivePayload(payload: LiveSourcePayload) {
  if (payload.session_contributions !== undefined && payload.delegated_children !== undefined) {
    return {
      contributions: [...payload.session_contributions],
      children: [...payload.delegated_children],
    };
  }
  return familyInventoryFromPayload(
    {
      sessions: payload.sessions,
      turns: payload.turns,
      contexts: payload.contexts,
      blobs: payload.blobs,
      records: payload.records ?? [],
      atoms: payload.atoms ?? [],
      fragments: payload.fragments ?? [],
    },
    materializeRelatedWork(payload),
  );
}

function selectPayloadContexts(
  payload: Pick<SourceSyncPayload, "sessions" | "turns" | "contexts">,
  contextMode: LiteContextMode,
  contextTargets: readonly LiteContextTarget[] = [],
): TurnContextProjection[] {
  if (contextMode === "full") return [...payload.contexts];
  if (contextMode === "none") return [];
  if (contextTargets.length === 0) throw new Error("matching context mode requires at least one context target.");

  const turnIds = new Set<string>();
  for (const contextTarget of contextTargets) {
    if (contextTarget.kind === "turn") {
      for (const turn of payload.turns) {
        if (turn.id === contextTarget.ref || turn.id.startsWith(contextTarget.ref)) turnIds.add(turn.id);
      }
      continue;
    }
    const sessionIds = new Set(
      payload.sessions
        .filter((session) => sessionPotentiallyMatchesRef(session, contextTarget.ref))
        .map((session) => session.id),
    );
    for (const turn of payload.turns) if (sessionIds.has(turn.session_id)) turnIds.add(turn.id);
  }
  return payload.contexts.filter((context) => turnIds.has(context.turn_id));
}

function resolveContextTargets(options: Pick<ScanLiteHistoryOptions, "contextTarget" | "contextTargets">): LiteContextTarget[] {
  const targets = [...(options.contextTargets ?? []), ...(options.contextTarget ? [options.contextTarget] : [])];
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = `${target.kind}:${target.ref}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function sessionPotentiallyMatchesRef(session: SessionProjection, ref: string): boolean {
  const normalizedRef = normalizeLookup(ref);
  if (!normalizedRef) return false;
  const exactAliases = [
    session.source_session_id,
    session.title,
    session.working_directory,
    path.basename(session.working_directory ?? ""),
  ];
  return (
    session.id === ref ||
    session.id.startsWith(ref) ||
    exactAliases.some((alias) => normalizeLookup(alias) === normalizedRef) ||
    normalizeLookup(session.source_session_id).startsWith(normalizedRef)
  );
}

function exactCanonicalSessionPlatforms(refs: readonly string[]): Set<SourcePlatform> {
  if (refs.length === 0) return new Set();
  const platforms = new Set<SourcePlatform>();
  for (const ref of refs) {
    const match = ref.match(/^sess:([^:]+):.+$/u);
    if (!match?.[1]) return new Set();
    platforms.add(match[1] as SourcePlatform);
  }
  return platforms;
}

function filterLiveSourcePayloadBySessions(
  payload: LiveSourcePayload,
  sessionRefs: readonly string[],
): LiveSourcePayload {
  const selectedIds = new Set(
    payload.sessions
      .filter((session) => sessionRefs.some((ref) => sessionMatchesRequestedRef(session, ref)))
      .map((session) => session.id),
  );
  const familySessionIds = expandDelegatedFamilySessionIds(payload, selectedIds);
  const sessions = payload.sessions.filter((session) => familySessionIds.has(session.id));
  const sessionIds = new Set(sessions.map((session) => session.id));
  const turns = payload.turns.filter((turn) => sessionIds.has(turn.session_id));
  const turnIds = new Set(turns.map((turn) => turn.id));
  const relatedWork = payload.related_work?.filter((entry) => sessionIds.has(entry.query_session_ref));
  return {
    ...payload,
    sessions,
    turns,
    candidates: payload.candidates.filter((candidate) => sessionIds.has(candidate.session_ref)),
    contexts: payload.contexts.filter((context) => turnIds.has(context.turn_id)),
    ...(payload.conversation_evidence ? { conversation_evidence: payload.conversation_evidence.filter(m => sessionIds.has(m.session_id)) } : {}),
    ask_user_question_turns: payload.ask_user_question_turns.filter((turn) => sessionIds.has(turn.session_id)),
    related_work: relatedWork,
    session_contributions: payload.session_contributions?.filter((entry) => familySessionIds.has(entry.session_ref)),
    delegated_children: payload.delegated_children?.filter((entry) =>
      familySessionIds.has(entry.parent_session_ref) ||
      (entry.child_session_ref !== undefined && familySessionIds.has(entry.child_session_ref)),
    ),
  };
}

function missingDelegatedChildSessionRefs(
  payloads: readonly LiveSourcePayload[],
  sessionRefs: readonly string[],
): string[] {
  const missing = new Set<string>();
  for (const payload of payloads) {
    const selectedIds = new Set(
      payload.sessions
        .filter((session) => sessionRefs.some((ref) => sessionMatchesRequestedRef(session, ref)))
        .map((session) => session.id),
    );
    for (const ref of expandDelegatedFamilySessionIds(payload, selectedIds)) {
      if (payload.sessions.some((session) => session.id === ref || session.source_session_id === ref)) {
        continue;
      }
      missing.add(ref);
    }
  }
  return [...missing];
}

function expandDelegatedFamilySessionIds(
  payload: LiveSourcePayload,
  selectedIds: ReadonlySet<string>,
): Set<string> {
  const familySessionIds = new Set(selectedIds);
  const add = (ref: string | undefined) => {
    if (!ref) return;
    familySessionIds.add(ref);
    for (const session of payload.sessions) {
      if (session.id === ref || session.source_session_id === ref) familySessionIds.add(session.id);
    }
  };
  const family = familyInventoryForLivePayload(payload);
  let grew = true;
  while (grew) {
    const before = familySessionIds.size;
    for (const child of family.children) {
      if (familySessionIds.has(child.parent_session_ref)) add(child.child_session_ref);
    }
    for (const entry of payload.related_work ?? []) {
      if (entry.relation_kind !== "delegated_session") continue;
      if (entry.parent_session_ref && familySessionIds.has(entry.parent_session_ref)) {
        add(entry.child_session_ref);
      }
    }
    grew = familySessionIds.size > before;
  }
  return familySessionIds;
}

function sessionMatchesRequestedRef(
  session: { id: string; source_session_id?: string },
  ref: string,
): boolean {
  if (!ref) return false;
  if (ref === session.id || ref === session.source_session_id) return true;
  if (/^sess:[^:]+:./u.test(ref) && session.id.startsWith(ref)) return true;
  if (ref.startsWith("sess:")) return false;
  return Boolean(
    session.source_session_id?.startsWith(ref) ||
    session.id.startsWith(ref) ||
    session.id.endsWith(`:${ref}`),
  );
}

function sessionRefMatchesGroup(ref: string, groupKey: string, source: SourceDefinition): boolean {
  const expected = `sess:${source.platform}:`;
  const canonicalGroup = groupKey.startsWith(expected) ? groupKey : `${expected}${groupKey}`;
  const nativeGroup = canonicalGroup.startsWith(expected) ? canonicalGroup.slice(expected.length) : groupKey;
  if (
    ref === groupKey ||
    ref === canonicalGroup ||
    ref === nativeGroup ||
    ref.endsWith(`:${groupKey}`) ||
    ref.endsWith(`:${nativeGroup}`) ||
    groupKey.endsWith(`:${ref}`)
  ) {
    return true;
  }
  if (ref.startsWith("sess:")) {
    if (!ref.startsWith(expected) || ref.length <= expected.length) return false;
    const nativeRef = ref.slice(expected.length);
    return canonicalGroup.startsWith(ref) || nativeGroup.startsWith(nativeRef);
  }
  return ref.length > 0 && (nativeGroup.startsWith(ref) || groupKey.startsWith(ref));
}

function materializeRelatedWork(payload: LiveSourcePayload): SessionRelatedWorkProjection[] {
  if (payload.related_work) return [...payload.related_work];
  return flattenRelatedWorkIndex(buildSessionRelatedWorkIndex(payload.sessions, payload.fragments ?? []));
}

function flattenRelatedWorkIndex(
  index: ReadonlyMap<string, readonly SessionRelatedWorkProjection[]>,
): SessionRelatedWorkProjection[] {
  return [...index.values()].flatMap((entries) => [...entries]);
}

function isExplicitSourceRootOverride(
  source: SourceDefinition,
  options: Pick<ScanLiteHistoryOptions, "sourceRoots">,
): boolean {
  return Boolean(
    options.sourceRoots?.some(
      (override) =>
        path.resolve(override.baseDir) === source.base_dir &&
        (Boolean(findSource([source], override.sourceRef)) || override.sourceRef.startsWith("srcinst-")),
    ),
  );
}

export async function resolveLiteSources(options: ResolveLiteSourcesOptions = {}): Promise<SourceDefinition[]> {
  const { getDefaultSourcesForHost } = await import("@cchistory/source-adapters");
  const sourceRoots = options.sourceRoots ?? [];
  const sourceRefs = options.sourceRefs ?? [];
  const discoveryOptions = {
    homeDir: options.homeDir,
    hostname: options.hostname,
    platform: options.platform,
    appDataDir: options.appDataDir,
    env: options.env,
  };
  const discoveredRoster = getDefaultSourcesForHost(discoveryOptions);
  const completeRoster = getDefaultSourcesForHost({
    ...discoveryOptions,
    includeMissing: true,
  });
  const hostId = deriveHostId(options.hostname ?? os.hostname());
  const seenSlotPaths = new Set<string>();
  const overridesBySlotId = new Map<string, SourceDefinition[]>();

  for (const override of sourceRoots) {
    await assertLiteSourceRoot(override.baseDir, { homeDir: options.homeDir });
    const source = findSource(completeRoster, override.sourceRef);
    if (!source) {
      throw new Error(formatUnknownLiteSourceAdapter(override.sourceRef, completeRoster));
    }
    const baseDir = path.resolve(override.baseDir);
    const slotPathKey = `${source.slot_id}\0${baseDir}`;
    if (seenSlotPaths.has(slotPathKey)) {
      throw new Error(`Duplicate --source-root for ${source.platform} at ${baseDir}.`);
    }
    seenSlotPaths.add(slotPathKey);
    const list = overridesBySlotId.get(source.slot_id) ?? [];
    list.push({
      ...source,
      base_dir: baseDir,
      id: deriveSourceInstanceId({
        host_id: hostId,
        slot_id: source.slot_id,
        base_dir: baseDir,
      }),
    });
    overridesBySlotId.set(source.slot_id, list);
  }

  const resolvedRoster = [
    ...completeRoster.filter(source => !overridesBySlotId.has(source.slot_id)),
    ...Array.from(overridesBySlotId.values()).flat(),
  ];
  let result: SourceDefinition[];
  if (sourceRefs.length === 0) {
    const discoveredSlots = new Set(discoveredRoster.map((source) => source.slot_id));
    result = resolvedRoster.filter(
      (source) => discoveredSlots.has(source.slot_id) || overridesBySlotId.has(source.slot_id),
    );
  } else {
    const selected: SourceDefinition[] = [];
    for (const ref of sourceRefs) {
      const matched = resolvedRoster.filter(
        (source) =>
          source.id === ref ||
          source.slot_id === ref ||
          source.platform === (ref as SourcePlatform),
      );
      if (matched.length === 0) {
        throw new Error(formatUnknownLiteSourceAdapter(ref, completeRoster));
      }
      for (const source of matched) {
        if (!selected.some((entry) => entry.id === source.id)) {
          selected.push(source);
        }
      }
    }
    result = selected;
  }

  for (const source of result) {
    await assertLiteSourceRoot(source.base_dir, { homeDir: options.homeDir });
  }
  return result;
}

export async function assertLiteSourceRoot(
  inputPath: string,
  options: { homeDir?: string } = {},
): Promise<void> {
  const requestedPath = path.resolve(inputPath);
  const resolved = await resolveExistingRealPath(requestedPath);
  const normalized = normalizeLocalPathIdentity(resolved) ?? resolved.replace(/\\/g, "/");
  // Case-insensitive on purpose: macOS/Windows filesystems resolve `.CCHISTORY`
  // and `CCHistory.sqlite` to the Full store too.
  const lowerNormalized = normalized.toLowerCase();
  const segments = lowerNormalized.split("/").filter(Boolean);
  if (segments.includes(".cchistory") || path.basename(lowerNormalized) === "cchistory.sqlite") {
    throw new Error(`Full store paths are not Lite sources: ${resolved}`);
  }

  const canonicalFullStoreRoot = path.resolve(options.homeDir ?? os.homedir(), ".cchistory");
  const resolvedFullStoreRoot = await resolveExistingRealPath(canonicalFullStoreRoot);
  if (
    await pathExists(canonicalFullStoreRoot) &&
    [requestedPath, resolved].some((sourceRoot) =>
      [canonicalFullStoreRoot, resolvedFullStoreRoot].some((fullStoreRoot) =>
        pathsOverlap(sourceRoot, fullStoreRoot),
      ),
    )
  ) {
    throw new Error(`Source roots overlapping the Full store are not allowed in Lite: ${resolved}`);
  }

  // Walk resolved and its ancestors so expanded subdirectories (such as
  // `<full-bundle>/sessions` or `<store-dir>/sessions`) cannot bypass the
  // Zero-Store guard on `cchistory.sqlite` or Full bundle roots.
  let current = resolved;
  while (true) {
    if (await pathExists(path.join(current, "cchistory.sqlite"))) {
      throw new Error(`Full store paths are not Lite sources: ${resolved}`);
    }
    if (
      await pathExists(path.join(current, "manifest.json")) &&
      await pathExists(path.join(current, "payloads"))
    ) {
      throw new Error(`Full bundle paths are not Lite sources: ${resolved}`);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function formatUnknownLiteSourceAdapter(ref: string, roster: readonly SourceDefinition[]): string {
  const slots = [...new Set(roster.map((source) => source.slot_id))].sort();
  return `Unknown Lite source adapter: ${ref}. Registered slots: ${slots.join(", ")}. ` +
    `--source-root overrides an adapter's default root (for example ~/.claude/projects), not a single project folder.`;
}

function findSource(sources: SourceDefinition[], ref: string): SourceDefinition | undefined {
  return sources.find(
    (source) =>
      source.id === ref ||
      source.slot_id === ref ||
      source.platform === (ref as SourcePlatform),
  );
}

function resolveUnique<T>(
  values: readonly T[],
  ref: string,
  getId: (value: T) => string,
  getAliases: (value: T) => readonly (string | undefined)[],
  getPrefixAliases: (value: T) => readonly (string | undefined)[] = () => [],
): T | undefined {
  const normalizedRef = normalizeLookup(ref);
  // A blank ref would otherwise match every alias-less object (and every id
  // prefix), returning an arbitrary object or a confusing "Ambiguous" error.
  if (normalizedRef === "") return undefined;
  const exact = values.filter((value) => {
    if (getId(value) === ref) return true;
    return getAliases(value).some((alias) => normalizeLookup(alias) === normalizedRef);
  });
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new AmbiguousReferenceError(ref, exact.map(getId), false);
  }

  const prefix = values.filter(
    (value) =>
      getId(value).startsWith(ref) ||
      getPrefixAliases(value).some((alias) => normalizeLookup(alias).startsWith(normalizedRef)),
  );
  if (prefix.length === 1) return prefix[0];
  if (prefix.length > 1) {
    throw new AmbiguousReferenceError(ref, prefix.map(getId), true);
  }
  return undefined;
}

function normalizeLookup(value: string | undefined): string {
  return (normalizeLocalPathIdentity(value) ?? value ?? "").trim().toLowerCase();
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolveExistingRealPath(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return targetPath;
  }
}

function isPathWithin(parentPath: string, childPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function pathsOverlap(leftPath: string, rightPath: string): boolean {
  return isPathWithin(leftPath, rightPath) || isPathWithin(rightPath, leftPath);
}

// Mutates the input so it matches what JSON.stringify would produce: arrays
// have undefined slots replaced with null and object keys with undefined
// values are deleted. This keeps Lite's in-memory snapshot byte-identical to
// what Full persists and reads back from SQLite payload_json.
function normalizeJsonShapeForJsonOutputMutating<T>(value: T): T {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (value[index] === undefined) {
        value[index] = null;
      } else {
        normalizeJsonShapeForJsonOutputMutating(value[index]);
      }
    }
    return value;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (child === undefined) {
        delete (value as Record<string, unknown>)[key];
      } else {
        normalizeJsonShapeForJsonOutputMutating(child);
      }
    }
  }
  return value;
}

export { compileSql, compileSqlRequest, parseSqlRequest, QueryValidationError, SQL_REQUEST_SCHEMA, SQL_RESULT_SCHEMA, MAX_SQL_BYTES, MAX_QUERY_REQUEST_BYTES } from "./sql-query.js";
export type { SqlRequest, SqlOperation, CompiledSqlRequest } from "./sql-query.js";

export type { LiveQueryRead, QueryReadWork } from "./selective-query.js";
export { BoundedCache } from "./bounded-cache.js";
export type { ReadDiagnostic, ReadDiagnosticSink } from "./diagnostics.js";
export { LiveHistoryReader } from "./history-reader.js";
export {
  NATIVE_STARTUP_CLIENT_IDS,
  attachProjectGitMetadata,
  scanAgentInventory,
  validateAgentStartupRefs,
  type AttachProjectGitMetadataOptions,
  type ScanAgentInventoryOptions,
} from "./inventory-and-git.js";
export {
  MAX_DIGEST_DECOMPRESSED_BYTES,
  MergedUsageDataset,
  collectLocalProjectGitRemotes,
  createMergedUsageDataset,
  loadUsageDigests,
  readUsageDigestFile,
  writeUsageDigestFile,
  type CreateMergedUsageDatasetOptions,
  type LoadUsageDigestsOptions,
} from "./usage-digest-io.js";
export {
  CALENDAR_OTHER_COLOR_SLOT,
  CALENDAR_TOP_CATEGORY_SLOTS,
  MAX_CALENDAR_DAYS,
  allocateBrickBarCells,
  allocateBrickColumnSlots,
  buildUsageCalendar,
  buildUsageDigestV1,
  computeUsageBreakdownFromRows,
  dayKeyToUtcDayNumber,
  formatExecutionRoleLabel,
  isValidDayKey,
  mergeUsageSourcesToRows,
  parseUsageDigestInput,
  shiftCalendarWindow,
  utcDayNumberToDayKey,
  utcDayNumberToIsoWeekday,
  DEFAULT_INVENTORY_WINDOW,
  buildAgentInventoryEnvelope,
  buildMergedProjectsEnvelope,
  buildProjectsEnvelope,
  correlateAgentInventory,
  matchesMcpServer,
  mergeHostProjectSnapshots,
  normalizeDirectoryFallbackKey,
  EvidenceCursorError,
  validateEvidenceBudget,
  DEFAULT_EVIDENCE_CHARS,
  MAX_EVIDENCE_CHARS,
  UNASSIGNED_PROJECT_KEY,
  BUILTIN_MODEL_PRICING_CATALOG,
  BUILTIN_PRICING_RULES,
  DEFAULT_MODEL_ALIASES,
  MODEL_PRICING_CATALOG_SNAPSHOT_DATE,
  buildAppliedPricingRuleSummaries,
  buildPricingConfigTemplate,
  formatPricingRuleEffect,
  formatPricingRuleMatch,
  getBuiltinRuleById,
  isBuiltinRuleModified,
  mergeUsagePricingConfigs,
  normalizeRoleToken,
  normalizeSourcePlatformToken,
  parseMultiplierRuleSpec,
  parseRuleScopeToken,
  parseUsagePricingInput,
  resolveEffectivePricingRules,
  resolveEffectiveQuotaLimitUsd,
  resolveModelPricing,
  normalizeMultipliers,
  parseDateEnd,
  parseDateOrRelativeStart,
  resolveDefaultTimeBucket,
  resolveQuotaPeriodWindow,
  resolveTimeWindowBounds,
  resolveUsageTimezone,
  resolveWeekBucket,
  buildDenseTimeSeries,
  buildSessionTraceReport,
  computeUsageDiagnosticsReport,
  computeUsageEfficiency,
  computeQuotaPace,
  densifyHourOfDayRollupRows,
  densifyShortHourlyRollupRows,
  AGGREGATE_CACHE_HIT_GOOD_RATIO,
  AGGREGATE_CACHE_HIT_WARN_RATIO,
  CACHE_MISS_LOW_HIT_RATIO,
  CALL_CACHE_HIT_DEGRADED_RATIO,
  CALL_CACHE_HIT_HEALTHY_RATIO,
  CONTEXT_BLOAT_MIN_OUTPUT_BYTES,
  DEEPSEEK_DISK_CACHE_IDLE_GAP_MS,
  DEFAULT_IDLE_TTL_GAP_MS,
  TOOL_OUTPUT_NOTABLE_BYTES,
  resolveProviderIdleTtlGapMs,
} from "@cchistory/canonical";
export type {
  BuildUsageCalendarOptions,
  BuildUsageDigestOptions,
  DenseTimePoint,
  DigestInputRecord,
  MergeUsageSourcesOptions,
  NormalizedPricingRule,
  PricingEvaluationContext,
  SessionTraceOptions,
  UsageAggregationRow,
  UsageFilters,
  ResolvedModelPricing,
  UsageTimeOptions,
} from "@cchistory/canonical";
