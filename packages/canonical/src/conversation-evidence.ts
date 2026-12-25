import { createHash } from "node:crypto";
import { boundary, excerpt, locateAnchor, matchOffset, validateAnchor } from "./evidence-anchor.js";
import { applyMaskTemplates, stableId, type ConversationAtom, type ConversationEvidence, type ConversationEvidenceRole, type EvidenceReadOptions, type SessionProjection,
  type SessionSearchResult, type TurnSearchResult, type ProjectIdentity, type SessionRelatedWorkProjection, type TurnContextProjection, type UserTurnProjection } from "@cchistory/domain";
import { compareTurnsByChronology } from "./read-order.js";
import { filterSessionsByDirectoryScope } from "./directory-scope.js";
import { filterTopLevelSessions } from "./session-collections.js";
import { buildSearchPlan, computeSearchRecencyScore, matchesSearchPlan } from "./search.js";

export const DEFAULT_EVIDENCE_CHARS = 8_000;
export const MAX_EVIDENCE_CHARS = 64_000;

export class EvidenceCursorError extends Error {
  readonly code = "invalid_evidence_cursor";
  constructor(message: string) { super(message); }
}

export function buildConversationEvidence(turns: readonly UserTurnProjection[], contexts: readonly TurnContextProjection[],
  atoms: readonly ConversationAtom[] = [], sessions: readonly SessionProjection[] = []): ConversationEvidence[] {
  const byTurn = new Map(contexts.map(context => [context.turn_id, context]));
  const messages: ConversationEvidence[] = [...turns].sort(compareTurnsByChronology).flatMap(turn => [
    { message_id: turn.id, session_id: turn.session_id, turn_id: turn.id, role: "user" as const,
      created_at: turn.submission_started_at, text: turn.canonical_text },
    ...(byTurn.get(turn.id)?.assistant_replies ?? []).map(reply => ({
      message_id: reply.id, session_id: turn.session_id, turn_id: turn.id, role: "assistant" as const,
      created_at: reply.created_at, text: reply.canonical_text,
    })),
  ]);
  const projected = new Set(messages.map(message => message.message_id));
  const sessionIds = new Set(sessions.map(session => session.id));
  for (const atom of atoms) {
    if (atom.content_kind !== "text" || atom.display_policy === "hide" || !sessionIds.has(atom.session_ref)) continue;
    if (atom.actor_kind === "assistant") {
      const messageId = stableId("assistant-reply", atom.source_id, atom.session_ref, atom.id);
      if (projected.has(messageId) || typeof atom.payload.text !== "string") continue;
      projected.add(messageId);
      messages.push({ message_id: messageId, session_id: atom.session_ref, turn_id: null, role: "assistant",
        created_at: atom.time_key, text: applyMaskTemplates(atom.payload.text, "assistant_reply").canonical_text });
    } else if (atom.origin_kind === "delegated_instruction") {
      const messageId = stableId("delegated-instruction", atom.source_id, atom.session_ref, atom.id);
      if (projected.has(messageId) || typeof atom.payload.text !== "string") continue;
      const maskedText = applyMaskTemplates(atom.payload.text, "user_message").canonical_text.trim();
      if (!maskedText) continue;
      projected.add(messageId);
      messages.push({ message_id: messageId, session_id: atom.session_ref, turn_id: null, role: "delegated_instruction",
        created_at: atom.time_key, text: maskedText });
    }
  }
  // Stable order preserves canonical turn/reply order for equal source timestamps.
  return messages.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** Offsets/budgets use UTF-16 code units, without cutting a surrogate pair. */
export function validateEvidenceBudget(options: EvidenceReadOptions): void {
  const chars = options.max_chars ?? DEFAULT_EVIDENCE_CHARS, limit = options.limit ?? 20;
  if (!Number.isSafeInteger(chars) || chars < 256 || chars > MAX_EVIDENCE_CHARS) throw new Error(`max_chars must be an integer from 256 to ${MAX_EVIDENCE_CHARS}.`);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Evidence limit must be an integer from 1 to 100.");
  if (options.anchor !== undefined) {
    if (options.cursor !== undefined) throw new Error("read accepts either anchor or cursor, not both.");
    validateAnchor(options.anchor);
  }
  if (options.cursor !== undefined && (typeof options.cursor !== "string" || !options.cursor || options.cursor.length > 2048)) throw new EvidenceCursorError("Invalid evidence cursor; restart this read without a cursor.");
  if (options.cursor) {
    try {
      if (!/^[A-Za-z0-9_-]+$/u.test(options.cursor)) throw new Error();
      const cursor = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8"));
      if (cursor?.v !== 1 || !/^[a-f0-9]{64}$/u.test(cursor.revision) || !Number.isSafeInteger(cursor.index)
        || cursor.index < 0 || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0) throw new Error();
    } catch { throw new EvidenceCursorError("Invalid evidence cursor; restart this read without a cursor."); }
  }
}

/** Cursor identity binds the complete ordered evidence and resolved target, never a title or row position alone. */
export function readConversationEvidence(messages: readonly ConversationEvidence[], selector: string, options: EvidenceReadOptions = {}) {
  return readEvidencePage(messages, evidenceRevision(messages, selector), options);
}

/** Own immutable evidence for repeated pages; callers cannot invalidate a cached revision by mutation. */
export function prepareConversationEvidence(messages: readonly ConversationEvidence[], selector: string) {
  const owned = Object.freeze(messages.map(message => Object.freeze({ ...message })));
  const revision = evidenceRevision(owned, selector);
  return { messageCount: owned.length, read: (options: EvidenceReadOptions = {}) => readEvidencePage(owned, revision, options) };
}

function evidenceRevision(messages: readonly ConversationEvidence[], selector: string): string {
  const hash = createHash("sha256").update("cchistory-evidence/2").update(JSON.stringify([selector, messages.length]));
  for (const message of messages) {
    hash.update(JSON.stringify([message.message_id, message.session_id, message.turn_id, message.role,
      message.created_at, message.text.length]));
    // UTF-16 preserves even unpaired surrogates and avoids allocating a serialized copy of a huge body.
    for (let offset = 0; offset < message.text.length; offset += 16_384) {
      hash.update(Buffer.from(message.text.slice(offset, offset + 16_384), "utf16le"));
    }
  }
  return hash.digest("hex");
}

function readEvidencePage(messages: readonly ConversationEvidence[], revision: string, options: EvidenceReadOptions) {
  validateEvidenceBudget(options);
  const maxChars = options.max_chars ?? DEFAULT_EVIDENCE_CHARS, limit = options.limit ?? 20;
  let { index, offset } = options.anchor ? locateAnchor(messages, options.anchor) : { index: 0, offset: 0 };
  if (options.cursor) {
    try {
      const cursor = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8"));
      if (cursor.v !== 1 || cursor.revision !== revision) throw new Error();
      index = cursor.index; offset = cursor.offset;
      if (!Number.isSafeInteger(index) || index < 0 || index >= messages.length || !Number.isSafeInteger(offset)
        || offset < 0 || offset > messages[index]!.text.length || boundary(messages[index]!.text, offset) !== offset) throw new Error();
    } catch { throw new EvidenceCursorError("Evidence or target changed, or cursor is invalid; restart this read without a cursor."); }
  }
  const chunks: Array<ConversationEvidence & { start: number; end: number; total_chars: number; truncated: boolean }> = [];
  let remaining = maxChars;
  while (index < messages.length && chunks.length < limit && remaining > 0) {
    const message = messages[index]!;
    const end = boundary(message.text, Math.min(message.text.length, offset + remaining));
    if (end === offset && offset < message.text.length) break;
    chunks.push({ ...message, text: message.text.slice(offset, end), start: offset, end,
      total_chars: message.text.length, truncated: offset > 0 || end < message.text.length });
    remaining -= end - offset;
    if (end === message.text.length) { index++; offset = 0; } else offset = end;
  }
  return {
    revision, messages: chunks, shown: chunks.length, total_messages: messages.length,
    returned_chars: maxChars - remaining, max_chars: maxChars,
    has_more: index < messages.length,
    next_cursor: index < messages.length ? Buffer.from(JSON.stringify({ v: 1, revision, index, offset })).toString("base64url") : null,
  };
}

/** Full masked user/reply text; delegated matches keep their own evidence IDs under a top-level parent. */
export interface ConversationSearchInput {
  messages: readonly ConversationEvidence[];
  sessions: readonly SessionProjection[];
  related_work: readonly SessionRelatedWorkProjection[];
  query: string;
  directoryScope?: string;
  projectId?: string;
  sourceIds?: readonly string[];
  projectTurnIds?: ReadonlySet<string>;
  limit?: number;
  offset?: number;
  max_chars?: number;
  group_by?: "session" | "message";
}

/** One rank pass over the complete scope. Keep references, not a second copy of message bodies. */
function rankMessages(input: ConversationSearchInput) {
  const plan = buildSearchPlan(input.query);
  const top = new Set(filterTopLevelSessions(input.sessions, input.related_work).map(s => s.id));
  const scoped = new Set(filterSessionsByDirectoryScope(input.sessions, input.directoryScope).map(s => s.id));
  const allowedSources = input.sourceIds?.length ? new Set(input.sourceIds) : undefined;
  const sessions = new Map(input.sessions.map(s => [s.id, s]));
  const parents = new Map<string, string>();
  for (const relation of input.related_work) {
    if (relation.relation_kind === "delegated_session" && relation.direction === "inbound" && relation.child_session_ref
      && relation.parent_session_ref && relation.child_session_ref !== relation.parent_session_ref && sessions.has(relation.parent_session_ref)) {
      if (!parents.has(relation.child_session_ref)) parents.set(relation.child_session_ref, relation.parent_session_ref);
    }
  }
  const root = (id: string): string => {
    const seen = new Set<string>();
    while (!top.has(id) && parents.has(id) && !seen.has(id)) { seen.add(id); id = parents.get(id)!; }
    return id;
  };
  const now = input.sessions.reduce((latest, session) => Math.max(latest, Date.parse(session.updated_at) || 0), 0);
  const matches = new Map<string, { message: ConversationEvidence; score: number; parentSessionId: string }>();
  for (const message of input.messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const parent = root(message.session_id);
    if (!scoped.has(message.session_id) || !scoped.has(parent) || !top.has(parent)) continue;
    if (allowedSources) {
      const sourceId = sessions.get(message.session_id)?.source_id ?? sessions.get(parent)?.source_id;
      if (!sourceId || !allowedSources.has(sourceId)) continue;
    }
    if (input.projectId && (message.turn_id === null ? sessions.get(message.session_id)?.primary_project_id !== input.projectId
      : !input.projectTurnIds?.has(message.turn_id))) continue;
    if (!matchesSearchPlan(message.text, plan)) continue;
    const score = computeSearchRecencyScore({ submission_started_at: message.created_at }, now);
    const key = input.group_by === "message" ? message.message_id : parent;
    const previous = matches.get(key);
    if (!previous || score > previous.score || score === previous.score && message.message_id < previous.message.message_id) {
      matches.set(key, { message, score, parentSessionId: parent });
    }
  }
  const ranked = [...matches].sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]));
  return { ranked, plan, sessions };
}

export function searchConversationEvidence(input: ConversationSearchInput) {
  validateEvidenceBudget(input);
  const { ranked, plan } = rankMessages(input);
  const offset = input.offset ?? 0, limit = input.limit ?? 20, maxChars = input.max_chars ?? DEFAULT_EVIDENCE_CHARS;
  const results: Array<{ session_id: string; matched_session_id: string; turn_id: string | null; message_id: string; role: ConversationEvidenceRole;
    created_at: string; text: string; anchor: string; last_anchor?: string; start: number; end: number; total_chars: number; truncated: boolean }> = [];
  let remaining = maxChars;
  for (const [, { message, parentSessionId: sessionId }] of ranked.slice(offset, offset + limit)) {
    if (remaining < 2) break;
    const hit = excerpt(message, plan.terms[0]?.value ?? "", remaining);
    const { start, end } = hit;
    results.push({ session_id: sessionId, matched_session_id: message.session_id, turn_id: message.turn_id, message_id: message.message_id,
      role: message.role, created_at: message.created_at, ...hit,
      total_chars: message.text.length, truncated: start > 0 || end < message.text.length });
    remaining -= end - start;
  }
  return { content: "conversation", searched_roles: ["user", "assistant"], text_coverage: "full", tool_output_searched: false,
    ...(input.group_by === "message" ? { group_by: "message" as const } : {}),
    total: ranked.length, shown: results.length, offset, limit, results, returned_chars: maxChars - remaining, max_chars: maxChars,
    next_offset: offset + results.length < ranked.length ? offset + results.length : null };
}

type EvidenceLookup = {
  turn(id: string): UserTurnProjection | undefined;
  project(id: string): ProjectIdentity | undefined;
};

/** Session results rank evidence first, then append authored-only title/path matches.
 * Page the union before producing snippets. Shell's bounded evidence pages stay independent. */
export function searchConversationSessions(input: ConversationSearchInput, authored: readonly SessionSearchResult[], lookup: EvidenceLookup) {
  const { ranked, plan, sessions } = rankMessages({ ...input, group_by: "session" });
  const matched = new Set(ranked.map(([id]) => id));
  const byId = new Map(authored.map(row => [row.session.id, row]));
  const other = authored.filter(row => !matched.has(row.session.id));
  const offset = input.offset ?? 0;
  const end = offset + (input.limit ?? 50);
  const hits = ranked.slice(offset, end).map(([, { message, parentSessionId }]) => {
    const session = sessions.get(parentSessionId)!;
    const prompt = byId.get(session.id);
    const hit = excerpt(message, plan.terms[0]?.value ?? "", 400);
    const turn = message.turn_id === null ? undefined : lookup.turn(message.turn_id);
    const projectId = turn?.project_id ?? sessions.get(message.session_id)?.primary_project_id ?? session.primary_project_id;
    return {
      session, project: projectId ? lookup.project(projectId) : prompt?.project, best_turn: turn,
      highlights: prompt?.best_turn?.id === turn?.id && message.role === "user" ? prompt?.highlights ?? [] : [],
      relevance_score: prompt?.relevance_score ?? 0,
      match_field: message.role === "assistant" ? "assistant_reply" : "text",
      matched_role: message.role, matched_session_id: message.session_id, message_id: message.message_id,
      snippet: hit.text, anchor: hit.anchor, last_anchor: hit.last_anchor, created_at: message.created_at,
    };
  });
  const tail = other.slice(Math.max(0, offset - ranked.length), Math.max(0, end - ranked.length))
    .map(row => ({ ...row, matched_role: row.match_field === "text" ? "user" as const : undefined }));
  return { results: [...hits, ...tail], total: ranked.length + other.length };
}

export type ConversationTurnResult = (TurnSearchResult & { evidence?: ConversationEvidence; match_start?: number }) |
  (Omit<TurnSearchResult, "turn" | "session"> & { turn: null; session: SessionProjection; evidence: ConversationEvidence; match_start: number });

/** One result per actual turn, or per standalone assistant message. Never borrow a parent turn. */
export function searchConversationTurns(input: ConversationSearchInput, authored: readonly TurnSearchResult[], lookup: EvidenceLookup) {
  const { ranked, plan, sessions } = rankMessages({ ...input, group_by: "message" });
  const results: ConversationTurnResult[] = [];
  const seen = new Set<string>();
  for (const [, { message }] of ranked) {
    const session = sessions.get(message.session_id)!;
    const turn = message.turn_id === null ? null : lookup.turn(message.turn_id);
    if (turn === undefined || (turn && seen.has(turn.id))) continue;
    if (turn) seen.add(turn.id);
    const projectId = turn?.project_id ?? session.primary_project_id;
    results.push({ turn, session, project: projectId ? lookup.project(projectId) : undefined,
      evidence: message, match_start: matchOffset(message, plan.terms[0]?.value ?? ""), highlights: [], relevance_score: 0, match_field: "text" });
  }
  for (const result of authored) if (!seen.has(result.turn.id)) results.push(result);
  return { results, total: results.length };
}
