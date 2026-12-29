/**
 * Read model for the Lite TUI.
 *
 * Wraps one ephemeral {@link LiveHistorySnapshot} in the project-first shape
 * the browser panes need. It derives nothing new: ordering, linkage, search,
 * and usage all come from the shared canonical pipeline, so Lite and Full
 * answer the same question the same way.
 */

import type {
  ConversationEvidence,
  ProjectIdentity,
  SessionProjection,
  SessionRelatedWorkProjection,
  SessionTraceReport,
  SourceStatus,
  TurnContextProjection,
  UsageBreakdownSnapshot,
  UsageCalendarSnapshot,
  UsageDiagnosticsReport,
  UsageMatrixResult,
  UsageMatrixSort,
  UsagePricingConfig,
  UsageStatsDimension,
  UsageStatsOverview,
  UsageStatsRollup,
  UserTurnProjection,
} from "@cchistory/domain";
import type { LiveHistorySnapshot, MergedUsageDataset } from "@cchistory/live-runtime";
import { BoundedCache, resolveUsageTimezone } from "@cchistory/live-runtime";
import {
  LiteUsageQueryEngine,
  type LiteSessionTraceOptions,
  type LiteUsageBreakdownOptions,
  type LiteUsageCalendarOptions,
  type LiteUsageFilterOptions,
} from "./model-usage.js";

export const UNLINKED_PROJECT_KEY = "__unlinked__";
const CONTEXT_OVERLAY_MAX_ENTRIES = 64;
const CONTEXT_OVERLAY_MAX_BYTES = 16 * 1024 * 1024;

export interface LiteTurnEntry {
  turn: UserTurnProjection;
  session?: SessionProjection;
  evidence?: ConversationEvidence;
  match_start?: number;
}

export interface LiteProjectEntry {
  key: string;
  displayName: string;
  /** Absent for the synthetic unlinked bucket. */
  project?: ProjectIdentity;
  linkageState: string;
  workspacePath?: string;
  sessionCount: number;
  turnCount: number;
  lastActivityAt?: string;
  turns: LiteTurnEntry[];
}

export interface LiteSessionEntry {
  session: SessionProjection;
  sourceName: string;
  turns: LiteTurnEntry[];
  relatedWorkCount: number;
}

export interface LiteSourceHealth {
  counts: { healthy: number; stale: number; error: number };
  sources: SourceStatus[];
}

export interface LiteCounts {
  sources: number;
  projects: number;
  sessions: number;
  turns: number;
}

export type LiteSearchPage = ReturnType<LiveHistorySnapshot["searchConversationTurns"]>;
export type LiteVisibleEntry = LiteTurnEntry | { turn: null; session: SessionProjection; evidence: ConversationEvidence; match_start: number };

export class LiteBrowserModel {
  readonly snapshot: LiveHistorySnapshot;
  readonly projects: LiteProjectEntry[];
  /** Top-level sessions plus any explicitly requested session detail. */
  readonly sessions: LiteSessionEntry[];
  readonly counts: LiteCounts;
  readonly sourceHealth: LiteSourceHealth;
  readonly pricingConfig?: UsagePricingConfig;
  readonly quotaLimitUsd?: number;
  readonly defaultTimezone: string;
  /** Shared by stats entry points, rendering and selection until the snapshot is replaced. */
  readonly statsNowMs: number;
  readonly directoryScope?: string;
  readonly mergedUsage?: MergedUsageDataset;

  private readonly sessionsById: Map<string, SessionProjection>;
  /** Bounded cache for contexts fetched on demand after the initial scan. */
  private readonly contextOverlay = new BoundedCache<string, TurnContextProjection>(
    CONTEXT_OVERLAY_MAX_ENTRIES,
    CONTEXT_OVERLAY_MAX_BYTES,
    estimateContextBytes,
  );
  /** Holds contexts from the latest targeted load that individually exceed the overlay budget. */
  private readonly transientOversizedContexts = new Map<string, TurnContextProjection>();
  private readonly searchCache = new BoundedCache<string, LiteSearchPage>(32, 20_000,
    (page, query) => page.results.reduce((total, row) => total + 1 + row.highlights.length * 2, Math.ceil(query.length / 128)));
  private readonly conversationSearchCache = new BoundedCache<string, LiteSearchPage>(32, 20_000,
    (page, query) => page.results.reduce((total, row) => total + 1 + row.highlights.length * 2, Math.ceil(query.length / 128)));
  private readonly usageEngine: LiteUsageQueryEngine;

  constructor(
    snapshot: LiveHistorySnapshot,
    options: {
      includeSessionRefs?: readonly string[];
      pricingConfig?: UsagePricingConfig;
      quotaLimitUsd?: number;
      timezone?: string;
      statsNowMs?: number;
      directoryScope?: string;
      mergedUsage?: MergedUsageDataset;
    } = {},
  ) {
    this.snapshot = snapshot;
    this.pricingConfig = options.pricingConfig;
    this.quotaLimitUsd = options.quotaLimitUsd;
    this.defaultTimezone = resolveUsageTimezone(options.timezone ?? options.pricingConfig?.timezone);
    const preparedMs = Date.parse(snapshot.readIdentity.prepared_at);
    this.statsNowMs = options.statsNowMs ?? (Number.isFinite(preparedMs) ? preparedMs : Date.now());
    this.directoryScope = options.directoryScope;
    this.mergedUsage = options.mergedUsage;
    this.usageEngine = new LiteUsageQueryEngine({
      snapshot,
      mergedUsage: options.mergedUsage,
      pricingConfig: options.pricingConfig,
      quotaLimitUsd: options.quotaLimitUsd,
      defaultTimezone: this.defaultTimezone,
      statsNowMs: this.statsNowMs,
      directoryScope: options.directoryScope,
    });
    const resolvedSessions = snapshot.listResolvedSessions();
    const scopeOpt = options.directoryScope ? { directoryScope: options.directoryScope } : undefined;
    const sessions = snapshot.listTopLevelSessions(scopeOpt);
    const includedIds = new Set(sessions.map((session) => session.id));
    for (const ref of options.includeSessionRefs ?? []) {
      const session = snapshot.getSession(ref);
      if (session && !includedIds.has(session.id)) {
        sessions.push(session);
        includedIds.add(session.id);
      }
    }
    this.sessionsById = new Map(resolvedSessions.map((session) => [session.id, session]));
    this.projects = buildProjectEntries(snapshot, this.sessionsById, options.directoryScope);
    const sourceNames = new Map(snapshot.listSources().map((source) => [source.id, source.display_name]));
    const paneSessions: LiteSessionEntry[] = [];
    for (const session of sessions) {
      const relatedWorkCount = snapshot.listSessionRelatedWork(session.id).length;
      const hasUsage = (session.usage_events?.length ?? 0) > 0;
      const requested = options.includeSessionRefs?.some((ref) => snapshot.getSession(ref)?.id === session.id);
      if (session.turn_count === 0 && relatedWorkCount === 0 && !hasUsage && !requested) continue;
      paneSessions.push({
        session,
        sourceName: sourceNames.get(session.source_id) ?? session.source_platform,
        turns: snapshot.listSessionTurns(session.id).map((turn) => ({ turn, session })),
        relatedWorkCount,
      });
    }
    this.sessions = paneSessions;
    this.counts = {
      sources: snapshot.listSources().length,
      projects: this.projects.filter((entry) => entry.project).length,
      sessions: paneSessions.length,
      turns: snapshot.listResolvedTurns(scopeOpt).length,
    };
    this.sourceHealth = buildSourceHealth(snapshot.listSources());
  }

  getSession(sessionId: string): SessionProjection | undefined {
    return this.sessionsById.get(sessionId);
  }

  /** All turns of one session, chronologically, as browser entries. */
  listSessionTurns(sessionId: string): LiteTurnEntry[] {
    return this.snapshot
      .listSessionTurns(sessionId)
      .map((turn) => ({ turn, session: this.sessionsById.get(turn.session_id) }));
  }

  getSessionRelatedWork(sessionId: string): SessionRelatedWorkProjection[] {
    return this.snapshot.listSessionRelatedWork(sessionId);
  }

  getTurnContext(turnId: string): TurnContextProjection | undefined {
    return (
      this.snapshot.getTurnContext(turnId) ??
      this.contextOverlay.get(turnId) ??
      this.transientOversizedContexts.get(turnId)
    );
  }

  /**
   * Record contexts fetched by a targeted rescan. Never replaces context that
   * the base snapshot already carries, while updating stale overlay entries
   * from earlier on-demand loads within bounded memory.
   */
  putContexts(contexts: readonly TurnContextProjection[]): void {
    if (contexts.length === 0) return;
    this.transientOversizedContexts.clear();
    for (const context of contexts) {
      if (this.snapshot.getTurnContext(context.turn_id)) continue;
      if (estimateContextBytes(context, context.turn_id) <= CONTEXT_OVERLAY_MAX_BYTES) {
        this.contextOverlay.set(context.turn_id, context);
      } else {
        this.transientOversizedContexts.set(context.turn_id, context);
      }
    }
  }

  hasContext(turnId: string): boolean {
    return this.getTurnContext(turnId) !== undefined;
  }

  get hasConversationEvidence(): boolean {
    return this.snapshot.data.conversation_evidence !== undefined;
  }

  searchAll(query: string): LiteSearchPage {
    const cached = this.searchCache.get(query);
    if (cached) return cached;
    const page = this.snapshot.search({
      query,
      limit: Number.MAX_SAFE_INTEGER,
      offset: 0,
      directoryScope: this.directoryScope,
    });
    this.searchCache.set(query, page);
    return page;
  }

  /** Search full masked user prompts and assistant replies (requires conversation_evidence). */
  searchConversationAll(query: string): LiteSearchPage {
    if (!this.hasConversationEvidence) return this.searchAll(query);
    const cached = this.conversationSearchCache.get(query);
    if (cached) return cached;
    const page = this.snapshot.searchConversationTurns({ query, directoryScope: this.directoryScope });
    this.conversationSearchCache.set(query, page);
    return page;
  }

  getUsageOverview(): UsageStatsOverview {
    return this.usageEngine.getUsageOverview();
  }

  getUsageRollup(dimension: UsageStatsDimension): UsageStatsRollup {
    return this.usageEngine.getUsageRollup(dimension);
  }

  getUsageDiagnostics(options: Omit<LiteUsageFilterOptions, "quotaUsdOverride"> = {}): UsageDiagnosticsReport {
    return this.usageEngine.getUsageDiagnostics(options);
  }

  getUsageDimensionRollup(dimension: UsageStatsDimension, options: LiteUsageFilterOptions = {}): UsageStatsRollup {
    return this.usageEngine.getUsageDimensionRollup(dimension, options);
  }

  getUsageMatrix(
    dimensions: readonly UsageStatsDimension[],
    options: LiteUsageFilterOptions = {},
    sortBy?: UsageMatrixSort,
  ): UsageMatrixResult {
    return this.usageEngine.getUsageMatrix(dimensions, options, sortBy);
  }

  getUsageBreakdown(options: LiteUsageBreakdownOptions = {}): UsageBreakdownSnapshot {
    return this.usageEngine.getUsageBreakdown(options);
  }

  getUsageCalendar(options: LiteUsageCalendarOptions = {}): UsageCalendarSnapshot {
    return this.usageEngine.getUsageCalendar(options);
  }

  getSessionTrace(options: LiteSessionTraceOptions): SessionTraceReport | undefined {
    return this.usageEngine.getSessionTrace(options);
  }
}

function buildProjectEntries(
  snapshot: LiveHistorySnapshot,
  sessionsById: Map<string, SessionProjection>,
  directoryScope?: string,
): LiteProjectEntry[] {
  const scopeOpt = directoryScope ? { directoryScope } : undefined;
  const entries: LiteProjectEntry[] = [];
  const linkedTurnIds = new Set<string>();

  for (const project of snapshot.listProjects(scopeOpt)) {
    const turns = snapshot.listProjectTurns(project.project_id, scopeOpt);
    for (const turn of turns) linkedTurnIds.add(turn.id);
    entries.push({
      key: project.project_id,
      displayName: project.display_name,
      project,
      linkageState: project.linkage_state,
      workspacePath: project.primary_workspace_path ?? project.repo_root,
      sessionCount: new Set(turns.map((turn) => turn.session_id)).size,
      turnCount: turns.length,
      lastActivityAt: project.project_last_activity_at,
      turns: turns.map((turn) => ({ turn, session: sessionsById.get(turn.session_id) })),
    });
  }

  const unlinkedTurns = snapshot.listResolvedTurns(scopeOpt).filter((turn) => !linkedTurnIds.has(turn.id));
  if (unlinkedTurns.length > 0) {
    entries.push({
      key: UNLINKED_PROJECT_KEY,
      displayName: "Unassigned",
      linkageState: "unlinked",
      sessionCount: new Set(unlinkedTurns.map((turn) => turn.session_id)).size,
      turnCount: unlinkedTurns.length,
      lastActivityAt: snapshot.getLatestTurnActivityAt(unlinkedTurns),
      turns: unlinkedTurns.map((turn) => ({ turn, session: sessionsById.get(turn.session_id) })),
    });
  }

  return entries;
}

function estimateContextBytes(context: TurnContextProjection, turnId: string): number {
  let bytes = 64 + 2 * turnId.length;
  for (const sys of context.system_messages) {
    bytes += 64 + 2 * sys.content.length;
  }
  for (const reply of context.assistant_replies) {
    bytes += 64 + 2 * (reply.content.length + reply.content_preview.length);
  }
  for (const call of context.tool_calls) {
    bytes += 64 + 2 * (call.input_summary.length + (call.output?.length ?? 0) + (call.output_preview?.length ?? 0));
  }
  return bytes;
}

function buildSourceHealth(sources: SourceStatus[]): LiteSourceHealth {
  const counts = { healthy: 0, stale: 0, error: 0 };
  for (const source of sources) {
    if (source.sync_status === "healthy") counts.healthy += 1;
    else if (source.sync_status === "stale") counts.stale += 1;
    else counts.error += 1;
  }
  return { counts, sources };
}
