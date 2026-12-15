import type { SessionProjection } from "@cchistory/domain";
import type { LiteVisibleEntry } from "./model.js";
import { tameBrowseMarkup } from "./text.js";

export interface LiteTurnDisplayGroup {
  sessionId: string;
  title: string;
  /** Last real-message activity among the contiguous turns in this group. */
  activityAt?: string;
  /** Number of turns in this contiguous run, not the session-wide total. */
  visibleTurnCount: number;
  /** Original turn indexes; the view model never reorders canonical results. */
  turnIndices: number[];
}

/**
 * Build stable labels for session rows without changing canonical session
 * identity. Duplicate titles are common in project-level fallback metadata,
 * so the shortest stable native reference is prefixed when needed.
 */
export function buildSessionDisplayLabels(sessions: readonly SessionProjection[]): Map<string, string> {
  const labels = new Map<string, string>();
  const groups = new Map<string, SessionProjection[]>();
  for (const session of sessions) {
    const base = sessionBaseLabel(session);
    const key = base.toLowerCase();
    const group = groups.get(key);
    if (group) group.push(session);
    else groups.set(key, [session]);
  }

  for (const group of groups.values()) {
    if (group.length === 1) {
      const session = group[0]!;
      labels.set(session.id, sessionBaseLabel(session));
      continue;
    }
    const nativeRefs = group.map((session) => session.source_session_id?.trim() || "");
    const canonicalRefs = group.map((session) => session.id);
    for (const [index, session] of group.entries()) {
      const nativeRef = nativeRefs[index];
      const disambiguator = nativeRef
        ? shortestUniquePrefix(nativeRef, nativeRefs, index) ?? shortestUniquePrefix(session.id, canonicalRefs, index)
        : shortestUniquePrefix(session.id, canonicalRefs, index);
      const prefix = disambiguator ?? session.source_platform;
      labels.set(session.id, `${prefix} · ${sessionBaseLabel(session)}`);
    }
  }
  return labels;
}

/**
 * Group only contiguous ranges for tree connectors. Project and search
 * scopes are canonically ordered across sessions, so a session may reappear
 * later; each header describes that run's turn count and last-message time
 * instead of repeating the session-wide totals.
 */
export function buildTurnDisplayGroups(turns: readonly LiteVisibleEntry[]): LiteTurnDisplayGroup[] {
  const owner = (entry: LiteVisibleEntry) => entry.turn ? entry.turn.session_id : entry.evidence.session_id;
  const sessionById = new Map<string, SessionProjection>();
  for (const entry of turns) {
    if (entry.session) sessionById.set(entry.session.id, entry.session);
  }
  const sessionLabels = buildSessionDisplayLabels([...sessionById.values()]);
  const groups: LiteTurnDisplayGroup[] = [];
  let groupStart = 0;
  while (groupStart < turns.length) {
    const sessionId = owner(turns[groupStart]!);
    let groupEnd = groupStart;
    while (groupEnd < turns.length && owner(turns[groupEnd]!) === sessionId) groupEnd += 1;

    const first = turns[groupStart]!;
    const activityAt = turns.slice(groupStart, groupEnd).reduce<string | undefined>((latest, entry) => {
      const at = entry.turn ? entry.turn.last_context_activity_at ?? entry.turn.submission_started_at : entry.evidence.created_at;
      return latest && latest >= at ? latest : at;
    }, undefined);
    groups.push({
      sessionId,
      title: sessionLabels.get(sessionId) ?? sessionBaseLabel(first.session, sessionId),
      activityAt,
      visibleTurnCount: groupEnd - groupStart,
      turnIndices: Array.from({ length: groupEnd - groupStart }, (_, offset) => groupStart + offset),
    });
    groupStart = groupEnd;
  }
  return groups;
}

export function sessionBaseLabel(
  session: Pick<SessionProjection, "id" | "title" | "source_session_id"> | undefined,
  fallbackId = "",
): string {
  const title = session?.title ? tameBrowseMarkup(session.title) : "";
  return title || session?.source_session_id || session?.id || fallbackId;
}

function shortestUniquePrefix(value: string, peers: readonly string[], index: number): string | undefined {
  if (!value) return undefined;
  const minimumLength = Math.min(8, value.length);
  for (let length = minimumLength; length <= value.length; length += 1) {
    const prefix = value.slice(0, length);
    if (peers.every((peer, peerIndex) => peerIndex === index || !peer.startsWith(prefix))) return prefix;
  }
  return undefined;
}
