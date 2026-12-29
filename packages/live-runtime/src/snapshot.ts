/**
 * Role: Immutable in-memory `LiveHistorySnapshot` class with indexed lookups,
 * bounded caches, and delegations to usage and lookup helpers.
 * Out of scope: Disk scanning, scan guards, and multi-root probe deduplication.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  AskUserQuestionTurn,
  ConversationEvidence,
  DelegatedChildProjection,
  DerivedCandidate,
  EvidenceReadOptions,
  LogicalQuery,
  LossAuditRecord,
  ProjectIdentity,
  SessionContributionProjection,
  SessionFamilyProjection,
  SessionProjection,
  SessionRelatedWorkProjection,
  SessionSearchResult,
  SessionToolCallSummary,
  SessionTraceReport,
  SourceFormatDriftWarning,
  SourceStatus,
  TurnContextProjection,
  TurnSearchResult,
  UsageBreakdownSnapshot,
  UsageCalendarColorBy,
  UsageCalendarFillMode,
  UsageCalendarMetric,
  UsageCalendarSnapshot,
  UsageDiagnosticsReport,
  UsageMatrixResult,
  UsageMatrixSort,
  UsageStatsDimension,
  UsageStatsOverview,
  UsageStatsRollup,
  UsageTimeBucket,
  UserTurnProjection,
} from "@cchistory/domain";
import {
  auditProjectionConsistency,
  buildDirectoryScopedProjectTreeProjection,
  buildProjectDisplayList,
  collectionQueryTemplate,
  detectSourceFormatDrift,
  executeCanonicalQuery,
  expandDelegatedSessionIds,
  filterProjectsByDirectoryScope,
  filterSessionsByDirectoryScope,
  filterTopLevelSessions,
  filterTurnsByDirectoryScope,
  orderSessionsByLastMessage,
  prepareConversationEvidence,
  reconcileProjectsForSessionSubset,
  resolveLatestTurnActivityAt,
  resolveSessionTokenUsage,
  resolveTurnUsage,
  searchConversationEvidence,
  searchConversationSessions,
  searchConversationTurns,
  selectSampleSessions,
  summarizeDirectoryScope,
  summarizeReadStatus,
  summarizeSessionUsage,
  type ProjectionAuditIssue,
  type SessionTraceOptions,
  type SessionUsageProjection,
  type TurnUsageProjection,
  type UsageAggregationRow,
  type UsageFilters,
} from "@cchistory/canonical";
import { BoundedCache } from "./bounded-cache.js";
import {
  buildProjectTurnBuckets,
  buildSessionTurnBuckets,
  buildSnapshotIndexes,
  expandFamilySessionIds,
  readSnapshotEvidence,
  resolveUnique,
  searchSnapshotSessions,
  searchSnapshotTurns,
  shortenUniqueDisplayRef,
  snapshotConversationInput,
  snapshotEvidenceLookup,
  type ConversationSearchOptions,
  type SnapshotIndexes,
} from "./snapshot-lookup.js";
import {
  getCachedUsageBaseRows,
  getSnapshotSessionTrace,
  getSnapshotUsageBreakdown,
  getSnapshotUsageCalendar,
  getSnapshotUsageDiagnostics,
  getSnapshotUsageMatrix,
  getSnapshotUsageOverview,
  getSnapshotUsageRollup,
  type LastUsageBaseRowsSlot,
  type SnapshotUsageContext,
} from "./snapshot-usage.js";
import type {
  LiteContextTarget,
  LiveDirectoryScopeOptions,
  LiveSearchOptions,
  LiveSnapshotData,
  LiveSnapshotInputData,
} from "./types.js";

export { normalizeLookup } from "./snapshot-lookup.js";

export class LiveHistorySnapshot {
  readonly data: LiveSnapshotData;
  readonly readIdentity = { id: randomUUID(), prepared_at: new Date().toISOString() };
  private readonly searchNowMs = Date.parse(this.readIdentity.prepared_at);
  /** Non-fatal projection diagnostics kept visible to read-only surfaces. */
  readonly projectionIssues: readonly ProjectionAuditIssue[];
  /** Non-fatal upstream source format-drift diagnostics. */
  readonly formatDriftWarnings: readonly SourceFormatDriftWarning[];
  private readonly idx: SnapshotIndexes;
  private readonly searchCandidates: readonly DerivedCandidate[];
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
  private readonly lastUsageBaseRows: LastUsageBaseRowsSlot = {};

  constructor(
    data: LiveSnapshotInputData,
    searchCandidates: readonly DerivedCandidate[] = [],
    readonly limitedScan = false,
    readonly timeWindowPrunedFiles = 0,
  ) {
    this.data = {
      ...data,
      related_work: data.related_work ?? [],
      session_contributions: data.session_contributions ?? [],
      delegated_children: data.delegated_children ?? [],
    };
    this.projectionIssues = auditProjectionConsistency(this.data);
    this.formatDriftWarnings = detectSourceFormatDrift(this.data);
    this.idx = buildSnapshotIndexes(this.data);
    this.searchCandidates = searchCandidates;
  }

  private usageContext(): SnapshotUsageContext {
    return {
      data: this.data,
      families: this.idx.families,
      sessionsById: this.idx.sessionsById,
      usageBaseRowsCache: this.usageBaseRowsCache,
      lastUsageBaseRows: this.lastUsageBaseRows,
    };
  }

  selectSampleSessions(perSource: number, directoryScope?: string) {
    return selectSampleSessions(this.data, perSource, directoryScope);
  }

  getDirectoryScopeDiagnostics(directoryScope?: string) {
    return summarizeDirectoryScope(this.data.sessions, directoryScope);
  }

  getReadStatus(directoryScope?: string, diagnostics: "complete" | "observed" = "complete") {
    return summarizeReadStatus({
      sources: this.data.sources,
      lossAudits: this.data.loss_audits,
      projectionIssueCount: this.projectionIssues.length,
      unknownDirectorySessions: this.getDirectoryScopeDiagnostics(directoryScope)?.unknown_directory_sessions,
      limitedScan: this.limitedScan,
      observedDiagnostics: diagnostics === "observed" || this.timeWindowPrunedFiles > 0,
    });
  }

  getCacheStats() {
    const state = (cache: { size: number; weight: number }) => ({ entries: cache.size, retained_units: cache.weight });
    return {
      search: state(this.searchRankCache),
      session_search: state(this.sessionSearchRankCache),
      evidence_pages: state(this.evidencePages),
    };
  }

  readEvidence(target: LiteContextTarget, options: EvidenceReadOptions = {}, directoryScope?: string) {
    const session = target.kind === "session" ? this.getSession(target.ref) : undefined;
    const turn = target.kind === "turn" ? this.getTurn(target.ref) : undefined;
    const allowedSessionIds = new Set(this.listResolvedSessions({ directoryScope }).map((s) => s.id));
    const turns = session ? this.listSessionTurns(session.id) : turn ? [turn] : [];
    return readSnapshotEvidence({
      data: this.data,
      evidencePages: this.evidencePages,
      target, options, directoryScope,
      session, turn, turns, allowedSessionIds,
      getTurnContext: (turnId) => this.getTurnContext(turnId),
    });
  }

  searchConversation(options: ConversationSearchOptions) {
    return searchConversationEvidence(this.conversationInput(options));
  }

  searchConversationSessions(options: LiveSearchOptions & { query: string }) {
    const authored = this.searchSessions({ ...options, limit: Infinity, offset: 0 }).results;
    return searchConversationSessions(this.conversationInput(options), authored, snapshotEvidenceLookup(this.idx));
  }

  searchConversationTurns(options: Pick<LiveSearchOptions, "directoryScope"> & { query: string }) {
    const authored = this.search({ ...options, limit: Infinity, offset: 0 }).results;
    return searchConversationTurns(this.conversationInput(options), authored, snapshotEvidenceLookup(this.idx));
  }

  private conversationInput(options: ConversationSearchOptions) {
    return snapshotConversationInput(this.data, options, id => this.listProjectTurns(id));
  }

  listSources(): SourceStatus[] {
    return [...this.data.sources];
  }

  listProjects(options: LiveDirectoryScopeOptions = {}): ProjectIdentity[] {
    return buildProjectDisplayList(
      filterProjectsByDirectoryScope({
        projects: this.data.projects,
        sessions: this.data.sessions,
        turns: this.data.turns,
        directoryScope: options.directoryScope,
      }),
    );
  }

  executeCollectionQuery(query: LogicalQuery, options: LiveDirectoryScopeOptions = {}) {
    const data = query.collection === "calls" ? { ...this.data, families: this.listSessionFamilies() } : this.data;
    return executeCanonicalQuery(data, query, options.directoryScope);
  }

  selectCollectionTemplate(
    kind: "latest-sessions" | "latest-turns" | "list-sessions",
    limit = 20,
    offset = 0,
    options: LiveDirectoryScopeOptions = {},
  ) {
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
    return session ? (this.idx.lastMessageAtBySessionId.get(session.id) ?? session.updated_at) : undefined;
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
    return session ? [...(this.idx.relatedWorkBySessionId.get(session.id) ?? [])] : [];
  }

  getSessionContribution(sessionRef: string): SessionContributionProjection | undefined {
    const session = this.getSession(sessionRef);
    return session ? this.idx.contributionsBySessionId.get(session.id) : undefined;
  }

  listDelegatedChildren(sessionRef: string): DelegatedChildProjection[] {
    const session = this.getSession(sessionRef);
    return session ? [...(this.idx.childrenByParentId.get(session.id) ?? [])] : [];
  }

  getSessionFamily(sessionRef: string): SessionFamilyProjection | undefined {
    const session = this.getSession(sessionRef);
    return session ? this.idx.familiesByParentId.get(session.id) : undefined;
  }

  listSessionFamilies(options: LiveDirectoryScopeOptions = {}): SessionFamilyProjection[] {
    if (!options.directoryScope) return [...this.idx.families];
    const allowed = new Set(this.listResolvedSessions(options).map((session) => session.id));
    return this.idx.families.filter((family) => allowed.has(family.parent_session_ref));
  }

  listAskUserQuestionTurns(filter: { sourceId?: string; sessionId?: string } = {}): AskUserQuestionTurn[] {
    return this.data.ask_user_question_turns.filter(
      (turn) => (!filter.sourceId || turn.source_id === filter.sourceId) && (!filter.sessionId || turn.session_id === filter.sessionId),
    );
  }

  listLossAudits(): LossAuditRecord[] {
    return [...this.data.loss_audits];
  }

  getSource(ref: string): SourceStatus | undefined {
    return (
      this.idx.sourcesById.get(ref) ??
      resolveUnique(this.data.sources, ref, (s) => s.id, (s) => [s.slot_id, s.platform, s.display_name, s.base_dir])
    );
  }

  getProject(ref: string): ProjectIdentity | undefined {
    return (
      this.idx.projectsById.get(ref) ??
      resolveUnique(this.data.projects, ref, (p) => p.project_id, (p) => [
        p.slug,
        p.display_name,
        p.primary_workspace_path,
        path.basename(p.primary_workspace_path ?? ""),
      ])
    );
  }

  getSession(ref: string): SessionProjection | undefined {
    return (
      this.idx.sessionsById.get(ref) ??
      resolveUnique(
        this.data.sessions,
        ref,
        (s) => s.id,
        (s) => [s.source_session_id, s.title, s.working_directory, path.basename(s.working_directory ?? "")],
        (s) => [s.source_session_id],
      )
    );
  }

  getSessionDisplayRef(sessionRef: string, minimumLength = 8): string | undefined {
    const session = this.getSession(sessionRef);
    if (!session) return undefined;
    if (session.source_session_id) {
      const shortened = shortenUniqueDisplayRef(session.source_session_id, session.id, minimumLength, (c) => this.getSession(c));
      if (shortened) return shortened;
    }
    return session.id;
  }

  getTurn(ref: string): UserTurnProjection | undefined {
    return this.idx.turnsById.get(ref) ?? resolveUnique(this.data.turns, ref, (turn) => turn.id, () => []);
  }

  getTurnDisplayRef(turnRef: string, minimumLength = 8): string | undefined {
    const turn = this.getTurn(turnRef);
    if (!turn) return undefined;
    return shortenUniqueDisplayRef(turn.id, turn.id, minimumLength, (c) => this.getTurn(c)) ?? turn.id;
  }

  getTurnContext(turnRef: string): TurnContextProjection | undefined {
    const turn = this.getTurn(turnRef);
    return turn ? this.idx.contextsByTurnId.get(turn.id) : undefined;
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
    return filterTurnsByDirectoryScope(this.projectTurnBuckets().get(project.project_id) ?? [], this.data.sessions, options.directoryScope);
  }

  listSessionTurns(sessionRef: string): UserTurnProjection[] {
    const session = this.getSession(sessionRef);
    return session ? [...(this.sessionTurnBuckets().get(session.id) ?? [])] : [];
  }

  listSessionUnboundMessages(sessionRef: string): ConversationEvidence[] {
    const session = this.getSession(sessionRef);
    if (!session || !this.data.conversation_evidence) return [];
    return this.data.conversation_evidence.filter(
      (message) => message.session_id === session.id && message.turn_id === null,
    );
  }

  listSessionUnboundToolCalls(sessionRef: string): SessionToolCallSummary[] {
    const session = this.getSession(sessionRef);
    if (!session || !this.data.unbound_tool_calls) return [];
    return this.data.unbound_tool_calls.filter((tool) => tool.session_id === session.id);
  }

  search(options: LiveSearchOptions = {}): { results: TurnSearchResult[]; total: number } {
    return searchSnapshotTurns({
      data: this.data,
      searchCandidates: this.searchCandidates,
      searchNowMs: this.searchNowMs,
      searchRankCache: this.searchRankCache,
      options,
    });
  }

  searchSessions(options: LiveSearchOptions = {}): { results: SessionSearchResult[]; total: number } {
    return searchSnapshotSessions({
      data: this.data,
      searchCandidates: this.searchCandidates,
      searchNowMs: this.searchNowMs,
      sessionSearchRankCache: this.sessionSearchRankCache,
      options,
    });
  }

  private sessionTurnBuckets(): Map<string, UserTurnProjection[]> {
    return (this.turnsBySessionId ??= buildSessionTurnBuckets(this.data.turns));
  }

  private projectTurnBuckets(): Map<string, UserTurnProjection[]> {
    return (this.turnsByProjectId ??= buildProjectTurnBuckets(this.data.turns));
  }

  getUsageOverview(filters: UsageFilters = {}): UsageStatsOverview {
    return getSnapshotUsageOverview(this.usageContext(), filters);
  }

  getUsageRollup(
    dimension: UsageStatsDimension,
    filters: UsageFilters = {},
    options?: { cached_diagnostics?: UsageDiagnosticsReport },
  ): UsageStatsRollup {
    return getSnapshotUsageRollup(this.usageContext(), dimension, filters, options);
  }

  getUsageMatrix(
    dimensions: readonly UsageStatsDimension[],
    filters: UsageFilters = {},
    sortBy: UsageMatrixSort = "adjusted_cost",
  ): UsageMatrixResult {
    return getSnapshotUsageMatrix(this.usageContext(), dimensions, filters, sortBy);
  }

  extractUsageBaseRows(filters: UsageFilters = {}): readonly UsageAggregationRow[] {
    return getCachedUsageBaseRows(this.usageContext(), filters);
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
    return getSnapshotUsageCalendar(this.usageContext(), options);
  }

  getUsageBreakdown(
    options: {
      filters?: UsageFilters;
      time_dimension?: UsageTimeBucket;
      matrix_dimensions?: readonly UsageStatsDimension[];
      sort_by?: UsageMatrixSort;
      cached_diagnostics?: UsageDiagnosticsReport;
      include_diagnostics?: boolean;
      include_sessions?: boolean;
    } = {},
  ): UsageBreakdownSnapshot {
    return getSnapshotUsageBreakdown(this.usageContext(), options);
  }

  getUsageDiagnostics(filters: UsageFilters = {}): UsageDiagnosticsReport {
    return getSnapshotUsageDiagnostics(this.usageContext(), filters);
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
    return getSnapshotSessionTrace(this.usageContext(), resolvedSessionId, resolvedTurnId, options);
  }

  expandSessionFamilyIds(sessionId: string): string[] {
    return expandFamilySessionIds(sessionId, this.idx.familiesByParentId, this.data.related_work);
  }

  /**
   * Build a consistent snapshot restricted to a subset of sessions (optionally
   * expanding downward to delegated children), recomputing project counts and
   * activity timestamps so the canonical projection contract stays intact.
   */
  subsetBySessions(
    selectedSessionIds: ReadonlySet<string>,
    options: { includeDelegatedChildren?: boolean } = {},
  ): LiveHistorySnapshot {
    const knownSessionIds = new Set(this.idx.sessionsById.keys());
    const keepIds = options.includeDelegatedChildren
      ? expandDelegatedSessionIds(
          selectedSessionIds,
          this.data.related_work,
          this.data.delegated_children,
          knownSessionIds,
        )
      : new Set([...selectedSessionIds].filter((id) => knownSessionIds.has(id)));
    const turns = this.data.turns.filter((turn) => keepIds.has(turn.session_id));
    const sessions = orderSessionsByLastMessage(
      this.data.sessions.filter((session) => keepIds.has(session.id)),
      turns,
    );
    const turnIds = new Set(turns.map((turn) => turn.id));
    const contexts = this.data.contexts.filter((ctx) => turnIds.has(ctx.turn_id));
    const relatedWork = this.data.related_work.filter((entry) => keepIds.has(entry.query_session_ref));
    const sessionContributions = this.data.session_contributions.filter((entry) => keepIds.has(entry.session_ref));
    const delegatedChildren = this.data.delegated_children.filter(
      (entry) =>
        keepIds.has(entry.parent_session_ref) &&
        (!entry.child_session_ref || keepIds.has(entry.child_session_ref)),
    );
    const askUserQuestionTurns = this.data.ask_user_question_turns.filter((entry) => keepIds.has(entry.session_id));
    const conversationEvidence = this.data.conversation_evidence?.filter((entry) => keepIds.has(entry.session_id));
    const unboundToolCalls = this.data.unbound_tool_calls?.filter((entry) => keepIds.has(entry.session_id));
    const projects = reconcileProjectsForSessionSubset(this.data.projects, sessions, turns);
    const searchCandidates = this.searchCandidates.filter((candidate) => keepIds.has(candidate.session_ref));
    return new LiveHistorySnapshot(
      {
        ...this.data,
        projects,
        sessions,
        turns,
        contexts,
        related_work: relatedWork,
        session_contributions: sessionContributions,
        delegated_children: delegatedChildren,
        ask_user_question_turns: askUserQuestionTurns,
        ...(conversationEvidence !== undefined ? { conversation_evidence: conversationEvidence } : {}),
        ...(unboundToolCalls !== undefined ? { unbound_tool_calls: unboundToolCalls } : {}),
      },
      searchCandidates,
      this.limitedScan,
      this.timeWindowPrunedFiles,
    );
  }
}
