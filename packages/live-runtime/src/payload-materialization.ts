/**
 * Role: In-memory snapshot assembly (`buildLiveSnapshot`), multi-root session
 * deduplication, payload compaction, target-session filtering, and JSON-shape
 * normalization.
 * Out of scope: Filesystem scanning, scan planning, and memory guards.
 */
import path from "node:path";
import type {
  Host,
  SessionProjection,
  SessionRelatedWorkProjection,
  SourceFragment,
  SourcePlatform,
  SourceSyncPayload,
  TurnContextProjection,
} from "@cchistory/domain";
import {
  buildConversationEvidence,
  buildFallbackProjectObservationCandidates,
  buildSessionFamilyInventory,
  buildSessionRelatedWorkIndex,
  buildSessionUnboundToolCalls,
  compareTurnsByRecency,
  deriveProjectLinkSnapshot,
  listDelegatedRelationsForFamilyChildren,
  mergeSessionFamilyInventories,
  orderSessionsByLastMessage,
} from "@cchistory/canonical";
import { LiveHistorySnapshot, normalizeLookup } from "./snapshot.js";
import type { LiteContextMode, LiteContextTarget, LiveSourcePayload, ScanLiteHistoryOptions } from "./types.js";

export function buildLiveSnapshot(
  probe: { host: Host; sources: readonly LiveSourcePayload[] },
  limitedScan = false,
  timeWindowPrunedFiles = 0,
): LiveHistorySnapshot {
  const dedupedPayloads = deduplicateOverlappingMultiRootPayloads(probe.sources);
  const sources = dedupedPayloads.map((payload) => payload.source);
  const turns = dedupedPayloads.flatMap((payload) => payload.turns).sort(compareTurnsByRecency);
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
    selectBlobsByIds: (ids) =>
      ids.flatMap((id) => {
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

  return new LiveHistorySnapshot(
    normalizeJsonShapeForJsonOutputMutating({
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
      ...(dedupedPayloads.some((p) => p.conversation_evidence !== undefined)
        ? { conversation_evidence: dedupedPayloads.flatMap((p) => p.conversation_evidence ?? []) }
        : {}),
      ...(dedupedPayloads.some((p) => p.unbound_tool_calls !== undefined)
        ? { unbound_tool_calls: dedupedPayloads.flatMap((p) => p.unbound_tool_calls ?? []) }
        : {}),
    }),
    candidates,
    limitedScan,
    timeWindowPrunedFiles,
  );
}

function deduplicateOverlappingMultiRootPayloads(payloads: readonly LiveSourcePayload[]): readonly LiveSourcePayload[] {
  const slotCounts = new Map<string, number>();
  for (const p of payloads) {
    slotCounts.set(p.source.slot_id, (slotCounts.get(p.source.slot_id) ?? 0) + 1);
  }
  const hasMultiRootSlot = [...slotCounts.values()].some((count) => count > 1);
  if (!hasMultiRootSlot) return payloads;

  // Choose the most complete payload copy for any duplicate session.id across multiple roots of a slot.
  const winnerBySessionId = new Map<
    string,
    { payloadIndex: number; scoreEvents: number; scoreTurns: number; updatedAt: string }
  >();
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
    const keptUnboundTools = payload.unbound_tool_calls?.filter((t) => keptSessionIds.has(t.session_id));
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
      ...(keptUnboundTools !== undefined ? { unbound_tool_calls: keptUnboundTools } : {}),
      ...(keptContributions !== undefined ? { session_contributions: keptContributions } : {}),
      ...(keptChildren !== undefined ? { delegated_children: keptChildren } : {}),
    };
  });
}

export function compactSourcePayload(
  payload: SourceSyncPayload,
  contextMode: LiteContextMode,
  contextTargets: readonly LiteContextTarget[] = [],
  retainConversationEvidence = false,
): LiveSourcePayload {
  const relatedWork = flattenRelatedWorkIndex(buildSessionRelatedWorkIndex(payload.sessions, payload.fragments));
  const family = familyInventoryFromPayload(payload, relatedWork);
  const unboundToolCalls = selectPayloadUnboundToolCalls(payload, contextMode, contextTargets);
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
    ...(retainConversationEvidence
      ? { conversation_evidence: buildConversationEvidence(payload.turns, payload.contexts, payload.atoms, payload.sessions) }
      : {}),
    ...(unboundToolCalls !== undefined ? { unbound_tool_calls: unboundToolCalls } : {}),
    ask_user_question_turns: payload.ask_user_question_turns,
    loss_audits: payload.loss_audits,
  };
}

export function selectPayloadUnboundToolCalls(
  payload: Pick<SourceSyncPayload, "sessions" | "turns" | "atoms" | "edges">,
  contextMode: LiteContextMode,
  contextTargets: readonly LiteContextTarget[] = [],
) {
  if (contextMode === "none") return undefined;
  let targetSessions = payload.sessions;
  if (contextMode === "matching") {
    const matchingIds = new Set<string>();
    for (const target of contextTargets) {
      if (target.kind !== "session") continue;
      for (const session of payload.sessions) {
        if (sessionPotentiallyMatchesRef(session, target.ref)) matchingIds.add(session.id);
      }
    }
    targetSessions = payload.sessions.filter((session) => matchingIds.has(session.id));
  }
  if (targetSessions.length === 0) return [];
  return buildSessionUnboundToolCalls({
    sessions: targetSessions,
    turns: payload.turns,
    atoms: payload.atoms,
    edges: payload.edges,
  });
}

export function familyInventoryFromPayload(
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

export function selectPayloadContexts(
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

export function resolveContextTargets(
  options: Pick<ScanLiteHistoryOptions, "contextTarget" | "contextTargets">,
): LiteContextTarget[] {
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

export function exactCanonicalSessionPlatforms(refs: readonly string[]): Set<SourcePlatform> {
  if (refs.length === 0) return new Set();
  const platforms = new Set<SourcePlatform>();
  for (const ref of refs) {
    const match = ref.match(/^sess:([^:]+):.+$/u);
    if (!match?.[1]) return new Set();
    platforms.add(match[1] as SourcePlatform);
  }
  return platforms;
}

export function filterLiveSourcePayloadBySessions(
  payload: LiveSourcePayload,
  sessionRefs: readonly string[],
  options: { includeAncestors?: boolean } = {},
): LiveSourcePayload {
  const selectedIds = new Set(
    payload.sessions
      .filter((session) => sessionRefs.some((ref) => sessionMatchesRequestedRef(session, ref)))
      .map((session) => session.id),
  );
  const familySessionIds = expandDelegatedFamilySessionIds(payload, selectedIds, options.includeAncestors ?? false);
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
    ...(payload.conversation_evidence
      ? { conversation_evidence: payload.conversation_evidence.filter((m) => sessionIds.has(m.session_id)) }
      : {}),
    ...(payload.unbound_tool_calls
      ? { unbound_tool_calls: payload.unbound_tool_calls.filter((t) => sessionIds.has(t.session_id)) }
      : {}),
    ask_user_question_turns: payload.ask_user_question_turns.filter((turn) => sessionIds.has(turn.session_id)),
    related_work: relatedWork,
    session_contributions: payload.session_contributions?.filter((entry) => familySessionIds.has(entry.session_ref)),
    delegated_children: payload.delegated_children?.filter(
      (entry) =>
        familySessionIds.has(entry.parent_session_ref) ||
        (entry.child_session_ref !== undefined && familySessionIds.has(entry.child_session_ref)),
    ),
  };
}

export function missingDelegatedChildSessionRefs(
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
    for (const ref of expandDelegatedFamilySessionIds(payload, selectedIds, false)) {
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
  includeAncestors: boolean,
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
      if (includeAncestors && child.child_session_ref && familySessionIds.has(child.child_session_ref)) {
        add(child.parent_session_ref);
      }
    }
    for (const entry of payload.related_work ?? []) {
      if (entry.relation_kind !== "delegated_session") continue;
      if (entry.parent_session_ref && familySessionIds.has(entry.parent_session_ref)) {
        add(entry.child_session_ref);
      }
      if (includeAncestors && entry.child_session_ref && familySessionIds.has(entry.child_session_ref)) {
        add(entry.parent_session_ref);
      }
    }
    grew = familySessionIds.size > before;
  }
  return familySessionIds;
}

function sessionMatchesRequestedRef(session: { id: string; source_session_id?: string }, ref: string): boolean {
  if (!ref) return false;
  if (ref === session.id || ref === session.source_session_id) return true;
  if (/^sess:[^:]+:./u.test(ref) && session.id.startsWith(ref)) return true;
  if (ref.startsWith("sess:")) return false;
  return Boolean(
    session.source_session_id?.startsWith(ref) || session.id.startsWith(ref) || session.id.endsWith(`:${ref}`),
  );
}

function materializeRelatedWork(payload: LiveSourcePayload): SessionRelatedWorkProjection[] {
  if (payload.related_work) return [...payload.related_work];
  return flattenRelatedWorkIndex(buildSessionRelatedWorkIndex(payload.sessions, payload.fragments ?? []));
}

export function flattenRelatedWorkIndex(
  index: ReadonlyMap<string, readonly SessionRelatedWorkProjection[]>,
): SessionRelatedWorkProjection[] {
  return [...index.values()].flatMap((entries) => [...entries]);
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
