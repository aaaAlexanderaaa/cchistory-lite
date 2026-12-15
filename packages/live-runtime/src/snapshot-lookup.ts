/**
 * Role: Reference resolution, display-ref shortening, bounded conversation
 * evidence paging, and ranked turn/session search helpers for `LiveHistorySnapshot`.
 * Out of scope: Usage aggregation, snapshot construction, and disk scanning.
 */
import {
  normalizeLocalPathIdentity,
  type DelegatedChildProjection,
  type DerivedCandidate,
  type EvidenceReadOptions,
  type ProjectIdentity,
  type SessionContributionProjection,
  type SessionFamilyProjection,
  type SessionProjection,
  type SessionRelatedWorkProjection,
  type SessionSearchResult,
  type SourceStatus,
  type TurnContextProjection,
  type TurnSearchResult,
  type UserTurnProjection,
} from "@cchistory/domain";
import {
  buildConversationEvidence,
  buildSessionLastMessageIndex,
  compareTurnsByChronology,
  filterSessionsByDirectoryScope,
  filterTurnsByDirectoryScope,
  listSessionFamilies,
  prepareConversationEvidence,
  searchSessionsInMemory,
  searchTurnsInMemory,
} from "@cchistory/canonical";
import type { BoundedCache } from "./bounded-cache.js";
import { AmbiguousReferenceError, type LiteContextTarget, type LiveSearchOptions, type LiveSnapshotData } from "./types.js";

export interface SnapshotIndexes {
  readonly sourcesById: Map<string, SourceStatus>;
  readonly projectsById: Map<string, ProjectIdentity>;
  readonly sessionsById: Map<string, SessionProjection>;
  readonly relatedWorkBySessionId: Map<string, SessionRelatedWorkProjection[]>;
  readonly turnsById: Map<string, UserTurnProjection>;
  readonly lastMessageAtBySessionId: ReadonlyMap<string, string>;
  readonly contextsByTurnId: Map<string, TurnContextProjection>;
  readonly contributionsBySessionId: Map<string, SessionContributionProjection>;
  readonly families: SessionFamilyProjection[];
  readonly familiesByParentId: Map<string, SessionFamilyProjection>;
  readonly childrenByParentId: Map<string, DelegatedChildProjection[]>;
}

export function buildSnapshotIndexes(data: LiveSnapshotData): SnapshotIndexes {
  const relatedWorkBySessionId = new Map<string, SessionRelatedWorkProjection[]>();
  for (const entry of data.related_work) {
    const related = relatedWorkBySessionId.get(entry.query_session_ref);
    if (related) related.push(entry);
    else relatedWorkBySessionId.set(entry.query_session_ref, [entry]);
  }
  const families = listSessionFamilies(data.sessions, {
    contributions: data.session_contributions,
    children: data.delegated_children,
  });
  data.delegated_children = families.flatMap((family) => family.children);
  const childrenByParentId = new Map<string, DelegatedChildProjection[]>();
  for (const child of data.delegated_children) {
    const siblings = childrenByParentId.get(child.parent_session_ref) ?? [];
    siblings.push(child);
    childrenByParentId.set(child.parent_session_ref, siblings);
  }
  return {
    sourcesById: new Map(data.sources.map((source) => [source.id, source])),
    projectsById: new Map(data.projects.map((project) => [project.project_id, project])),
    sessionsById: new Map(data.sessions.map((session) => [session.id, session])),
    relatedWorkBySessionId,
    turnsById: new Map(data.turns.map((turn) => [turn.id, turn])),
    lastMessageAtBySessionId: buildSessionLastMessageIndex(data.turns),
    contextsByTurnId: new Map(data.contexts.map((context) => [context.turn_id, context])),
    contributionsBySessionId: new Map(data.session_contributions.map((entry) => [entry.session_ref, entry])),
    families,
    familiesByParentId: new Map(families.map((family) => [family.parent_session_ref, family])),
    childrenByParentId,
  };
}

export function buildSessionTurnBuckets(turns: readonly UserTurnProjection[]): Map<string, UserTurnProjection[]> {
  const buckets = new Map<string, UserTurnProjection[]>();
  for (const turn of turns) {
    const bucket = buckets.get(turn.session_id);
    if (bucket) bucket.push(turn);
    else buckets.set(turn.session_id, [turn]);
  }
  for (const bucket of buckets.values()) bucket.sort(compareTurnsByChronology);
  return buckets;
}

export function buildProjectTurnBuckets(turns: readonly UserTurnProjection[]): Map<string, UserTurnProjection[]> {
  const buckets = new Map<string, UserTurnProjection[]>();
  for (const turn of turns) {
    if (!turn.project_id) continue;
    const bucket = buckets.get(turn.project_id);
    if (bucket) bucket.push(turn);
    else buckets.set(turn.project_id, [turn]);
  }
  return buckets;
}

export function expandFamilySessionIds(
  sessionId: string,
  familiesByParentId: ReadonlyMap<string, SessionFamilyProjection>,
  relatedWork: readonly SessionRelatedWorkProjection[],
): string[] {
  const ids = new Set<string>([sessionId]);
  const family = familiesByParentId.get(sessionId);
  if (family) {
    for (const child of family.children) if (child.child_session_ref) ids.add(child.child_session_ref);
  }
  for (const rel of relatedWork) {
    if (rel.relation_kind === "delegated_session" && rel.parent_session_ref === sessionId && rel.child_session_ref) {
      ids.add(rel.child_session_ref);
    }
  }
  return [...ids];
}

export function normalizeLookup(value: string | undefined): string {
  return (normalizeLocalPathIdentity(value) ?? value ?? "").trim().toLowerCase();
}

export function resolveUnique<T>(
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

export function shortenUniqueDisplayRef(
  candidateText: string,
  expectedId: string,
  minimumLength: number,
  lookup: (ref: string) => { id: string } | undefined,
): string | undefined {
  const minimum = Math.min(Math.max(1, minimumLength), candidateText.length);
  for (let length = minimum; length <= candidateText.length; length += 1) {
    const candidate = candidateText.slice(0, length);
    try {
      if (lookup(candidate)?.id === expectedId) return candidate;
    } catch {
      // Keep extending until the reference resolves uniquely.
    }
  }
  return undefined;
}

export function readSnapshotEvidence(input: {
  data: LiveSnapshotData;
  evidencePages: BoundedCache<string, ReturnType<typeof prepareConversationEvidence>>;
  target: LiteContextTarget;
  options: EvidenceReadOptions;
  directoryScope?: string;
  session?: SessionProjection;
  turn?: UserTurnProjection;
  allowedSessionIds: ReadonlySet<string>;
  turns: readonly UserTurnProjection[];
  getTurnContext: (turnId: string) => TurnContextProjection | undefined;
}) {
  if (!(input.session || input.turn)) return undefined;
  if (!input.allowedSessionIds.has(input.session?.id ?? input.turn!.session_id)) return undefined;
  if (
    !input.data.conversation_evidence &&
    input.turns.some((t) => t.context_summary.assistant_reply_count > 0 && !input.getTurnContext(t.id))
  ) {
    throw new Error("Conversation detail is not loaded for this read.");
  }
  const selector = JSON.stringify([input.target.kind, input.session?.id ?? input.turn!.id, input.directoryScope ?? null]);
  let pages = input.evidencePages.get(selector);
  if (!pages) {
    const ids = new Set(input.turns.map((t) => t.id));
    const messages =
      input.data.conversation_evidence?.filter((m) =>
        input.session ? m.session_id === input.session.id : m.turn_id !== null && ids.has(m.turn_id),
      ) ?? buildConversationEvidence(input.turns, input.data.contexts);
    pages = prepareConversationEvidence(messages, selector);
    input.evidencePages.set(selector, pages);
  }
  return { target: { kind: input.target.kind, id: input.session?.id ?? input.turn!.id }, ...pages.read(input.options) };
}

export type ConversationSearchOptions = LiveSearchOptions & {
  query: string;
  max_chars?: number;
  group_by?: "session" | "message";
};

export function snapshotConversationInput(
  data: LiveSnapshotData,
  options: ConversationSearchOptions,
  projectTurns: (id: string) => readonly UserTurnProjection[],
) {
  if (!data.conversation_evidence) throw new Error("Conversation search evidence is not loaded.");
  return {
    ...options,
    messages: data.conversation_evidence,
    sessions: data.sessions,
    related_work: data.related_work,
    projectTurnIds: options.projectId ? new Set(projectTurns(options.projectId).map(t => t.id)) : undefined,
  };
}

/** Evidence IDs are exact references, not user-supplied aliases or prefixes. */
export function snapshotEvidenceLookup(idx: SnapshotIndexes) {
  return { turn: (id: string) => idx.turnsById.get(id), project: (id: string) => idx.projectsById.get(id) };
}

export function searchSnapshotTurns(input: {
  data: LiveSnapshotData;
  searchCandidates: readonly DerivedCandidate[];
  searchNowMs: number;
  searchRankCache: BoundedCache<string, readonly TurnSearchResult[]>;
  options: LiveSearchOptions;
}): { results: TurnSearchResult[]; total: number } {
  const limit = Math.max(0, input.options.limit ?? 50);
  const offset = Math.max(0, input.options.offset ?? 0);
  const cacheKey = JSON.stringify([
    input.options.query ?? "",
    input.options.projectId ?? null,
    input.options.sourceIds ?? null,
    input.options.directoryScope ?? null,
  ]);
  let ranked = input.searchRankCache.get(cacheKey);
  if (!ranked) {
    ranked = searchTurnsInMemory({
      turns: filterTurnsByDirectoryScope(input.data.turns, input.data.sessions, input.options.directoryScope),
      sessions: input.data.sessions,
      projects: input.data.projects,
      candidates: input.searchCandidates,
      now_ms: input.searchNowMs,
      query: input.options.query,
      project_id: input.options.projectId,
      source_ids: input.options.sourceIds,
      limit: Infinity,
      offset: 0,
    }).results;
    input.searchRankCache.set(cacheKey, ranked);
  }
  return { results: ranked.slice(offset, offset + limit), total: ranked.length };
}

export function searchSnapshotSessions(input: {
  data: LiveSnapshotData;
  searchCandidates: readonly DerivedCandidate[];
  searchNowMs: number;
  sessionSearchRankCache: BoundedCache<string, readonly SessionSearchResult[]>;
  options: LiveSearchOptions;
}): { results: SessionSearchResult[]; total: number } {
  const limit = Math.max(0, input.options.limit ?? 50);
  const offset = Math.max(0, input.options.offset ?? 0);
  const cacheKey = JSON.stringify([
    input.options.query ?? "",
    input.options.projectId ?? null,
    input.options.sourceIds ?? null,
    input.options.directoryScope ?? null,
  ]);
  let ranked = input.sessionSearchRankCache.get(cacheKey);
  if (!ranked) {
    ranked = searchSessionsInMemory({
      turns: filterTurnsByDirectoryScope(input.data.turns, input.data.sessions, input.options.directoryScope),
      sessions: filterSessionsByDirectoryScope(input.data.sessions, input.options.directoryScope),
      projects: input.data.projects,
      candidates: input.searchCandidates,
      now_ms: input.searchNowMs,
      related_work: input.data.related_work,
      query: input.options.query,
      project_id: input.options.projectId,
      source_ids: input.options.sourceIds,
      limit: Infinity,
      offset: 0,
    }).results;
    input.sessionSearchRankCache.set(cacheKey, ranked);
  }
  return { results: ranked.slice(offset, offset + limit), total: ranked.length };
}
