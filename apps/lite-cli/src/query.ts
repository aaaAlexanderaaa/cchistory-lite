import type { LossAuditRecord } from "@cchistory/domain";
import {
  compileSqlRequest, parseSqlRequest, SQL_REQUEST_SCHEMA, SQL_RESULT_SCHEMA,
  type CompiledSqlRequest,
  AmbiguousReferenceError,
  type LiteContextTarget,
  type LiveHistorySnapshot,
  type LiveQueryRead,
  type LiveHistoryReader,
  type UsageFilters,
  EvidenceCursorError,
  EvidenceAnchorError,
  UNASSIGNED_PROJECT_KEY,
  parseDateEnd,
  parseDateOrRelativeStart,
  resolveUsageTimezone,
  validateEvidenceBudget,
} from "@cchistory/live-runtime";
import {
  CONTENT_TRUST,
  assistantReplySummary,
  projectSummary,
  relatedWorkSummary,
  searchResultSummary,
  familySummary,
  sessionSummary,
  turnSummary,
} from "./json-v2.js";

export const QUERY_REQUEST_SCHEMA = "cchistory-lite-query/v2";
export const QUERY_RESULT_SCHEMA = "cchistory-lite-query-result/v2";

export type QueryOperation =
  | SearchOperation
  | ReadOperation
  | SessionOperation
  | RepliesOperation
  | LatestOperation
  | ListOperation
  | DiagnoseOperation
  | TraceOperation;

export interface QueryRequest {
  schema: typeof QUERY_REQUEST_SCHEMA;
  operations: QueryOperation[];
}

interface QueryOperationBase {
  id: string;
  kind: "search" | "session" | "replies" | "latest" | "list" | "diagnose" | "trace";
}

interface DiagnoseOperation extends QueryOperationBase {
  kind: "diagnose";
  since?: string;
  from?: string;
  to?: string;
  tz?: string;
  project_ref?: string;
  session_ref?: string;
  model?: string;
  anomaly_limit?: number;
  tool_limit?: number;
  family_limit?: number;
}

interface TraceOperation extends QueryOperationBase {
  kind: "trace";
  session_ref?: string;
  turn_ref?: string;
  only_anomalies?: boolean;
  include_subagents?: boolean;
  include_turns?: boolean;
  limit?: number;
  offset?: number;
}

interface SearchOperation extends QueryOperationBase {
  kind: "search";
  query: string;
  project_ref?: string;
  limit?: number;
  offset?: number;
  content?: "authored" | "conversation";
  group_by?: "session" | "message";
  max_chars?: number;
}

interface ReadOperation {
  id: string;
  kind: "read";
  session_ref?: string;
  turn_ref?: string;
  max_chars?: number;
  limit?: number;
  cursor?: string;
  anchor?: string;
}

interface SessionOperation extends QueryOperationBase {
  kind: "session";
  refs: string[];
}

interface RepliesOperation extends QueryOperationBase {
  kind: "replies";
  turn_refs: string[];
}

interface LatestOperation extends QueryOperationBase {
  kind: "latest";
  target?: "sessions" | "turns";
  limit?: number;
}

interface ListOperation extends QueryOperationBase {
  kind: "list";
  collection: "sessions" | "projects" | "families";
  limit?: number;
  offset?: number;
}

export interface QueryExecutionResult {
  payload: Record<string, unknown>;
  hasOperationErrors: boolean;
}

export class QueryRequestError extends Error {
  readonly code = "invalid_query_request";
}

class QueryReferenceError extends Error {
  readonly code = "reference_not_found";
}

export function parseQueryRequest(raw: string): QueryRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new QueryRequestError(`Query request is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const root = requireRecord(parsed, "query request");
  assertOnlyKeys(root, new Set(["schema", "operations"]), "query request");
  if (root.schema !== QUERY_REQUEST_SCHEMA) {
    throw new QueryRequestError(`Query request schema must be ${QUERY_REQUEST_SCHEMA}.`);
  }
  if (!Array.isArray(root.operations) || root.operations.length === 0) {
    throw new QueryRequestError("Query request operations must be a non-empty array.");
  }
  const operations = root.operations.map((value, index) => parseOperation(value, index));
  const ids = new Set<string>();
  for (const operation of operations) {
    if (ids.has(operation.id)) throw new QueryRequestError(`Duplicate query operation id: ${operation.id}.`);
    ids.add(operation.id);
  }
  return { schema: QUERY_REQUEST_SCHEMA, operations };
}

export function queryContextTargets(request: QueryRequest): LiteContextTarget[] {
  return request.operations.flatMap((operation): LiteContextTarget[] => {
    if (operation.kind === "replies") return operation.turn_refs.map((ref) => ({ kind: "turn", ref }));
    if (operation.kind === "read") return [readTarget(operation)];
    return [];
  });
}

function readTarget(operation: ReadOperation): LiteContextTarget {
  return operation.session_ref ? { kind: "session", ref: operation.session_ref } : { kind: "turn", ref: operation.turn_ref! };
}

export async function prepareQuerySnapshot(request: QueryRequest | CompiledSqlRequest, reader: LiveHistoryReader): Promise<LiveHistorySnapshot> {
  if (request.schema === SQL_REQUEST_SCHEMA) return reader.collection();
  const conversation = request.operations.some(op => op.kind === "read" || op.kind === "search" && op.content === "conversation");
  const targets = queryContextTargets(request);
  if (targets.length > 0) {
    return reader.detail(targets, {
      conversation,
      complete: request.operations.some(op => op.kind !== "read" && op.kind !== "replies"),
      evidenceOnly: request.operations.every(op => op.kind !== "replies"),
    });
  }
  const exactTraceTargets =
    request.operations.every((op): op is TraceOperation => op.kind === "trace" && Boolean(op.session_ref && /^sess:[^:]+:.+$/u.test(op.session_ref)))
      ? request.operations.map((op): LiteContextTarget => ({ kind: "session", ref: op.session_ref! }))
      : [];
  if (exactTraceTargets.length > 0) {
    return reader.detail(exactTraceTargets, { conversation: false, complete: false, evidenceOnly: false });
  }
  return reader.collection(conversation);
}

export const DEFAULT_LOSS_AUDIT_SAMPLE_LIMIT = 20;

const LOSS_AUDIT_SEVERITY_PRIORITY: Record<LossAuditRecord["severity"], number> = {
  error: 0,
  warning: 1,
  info: 2,
};

export function sampleRepresentativeLossAudits(
  audits: readonly LossAuditRecord[],
  max = DEFAULT_LOSS_AUDIT_SAMPLE_LIMIT,
): { audits: LossAuditRecord[]; truncated: boolean; total: number } {
  const total = audits.length;
  if (total <= max) {
    return { audits: [...audits], truncated: false, total };
  }
  const groups = new Map<string, { key: string; priority: number; items: LossAuditRecord[] }>();
  for (const audit of audits) {
    const priority = LOSS_AUDIT_SEVERITY_PRIORITY[audit.severity] ?? 2;
    const key = `${audit.severity}\0${audit.source_id}\0${audit.diagnostic_code}\0${audit.loss_kind}`;
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(audit);
    } else {
      groups.set(key, { key, priority, items: [audit] });
    }
  }
  const orderedGroups = [...groups.values()].sort((left, right) => {
    if (left.priority !== right.priority) return left.priority - right.priority;
    if (right.items.length !== left.items.length) return right.items.length - left.items.length;
    return left.key.localeCompare(right.key);
  });
  const selected: LossAuditRecord[] = [];
  let round = 0;
  while (selected.length < max) {
    let addedInRound = false;
    for (const group of orderedGroups) {
      if (round < group.items.length) {
        selected.push(group.items[round]!);
        addedInRound = true;
        if (selected.length >= max) break;
      }
    }
    if (!addedInRound) break;
    round += 1;
  }
  return { audits: selected, truncated: true, total };
}

export function executeQuery(
  request: QueryRequest,
  snapshot: LiveHistorySnapshot,
  directoryScope?: string,
  includeDiagnostics = false,
): QueryExecutionResult {
  let hasOperationErrors = false;
  const operations = request.operations.map((operation) => {
    try {
      return {
        id: operation.id,
        kind: operation.kind,
        status: "ok",
        result: executeOperation(operation, snapshot, directoryScope),
      };
    } catch (error) {
      hasOperationErrors = true;
      return {
        id: operation.id,
        kind: operation.kind,
        status: "error",
        error: queryErrorPayload(error),
      };
    }
  });
  const directoryScopeDiagnostics = snapshot.getDirectoryScopeDiagnostics(directoryScope);
  const diagnostics = includeDiagnostics
    ? {
        directory_scope: directoryScopeDiagnostics,
        sources: snapshot.data.sources,
        loss_audits: snapshot.data.loss_audits,
      }
    : directoryScopeDiagnostics?.unknown_directory_sessions
      ? { directory_scope: directoryScopeDiagnostics }
      : undefined;
  return {
    payload: {
      schema: QUERY_RESULT_SCHEMA,
      kind: "query_result",
      content_trust: CONTENT_TRUST,
      read: { ...snapshot.readIdentity, scope: { directory: directoryScope ?? null, source_ids: snapshot.data.sources.map(s => s.id) } },
      read_status: snapshot.getReadStatus(directoryScope),
      operations,
      projection_issues: snapshot.projectionIssues,
      ...(diagnostics ? { diagnostics } : {}),
    },
    hasOperationErrors,
  };
}

export async function prepareQueryRequest(raw: string): Promise<QueryRequest | CompiledSqlRequest> {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return parseQueryRequest(raw); }
  return value && typeof value === "object" && "schema" in value && value.schema === SQL_REQUEST_SCHEMA
    ? await compileSqlRequest(parseSqlRequest(raw)) : parseQueryRequest(raw);
}

export function executePreparedQuery(
  request: QueryRequest | CompiledSqlRequest,
  snapshot: LiveHistorySnapshot,
  directoryScope?: string,
  includeDiagnostics = false,
): QueryExecutionResult {
  if (request.schema === QUERY_REQUEST_SCHEMA) return executeQuery(request, snapshot, directoryScope, includeDiagnostics);
  return sqlQueryResult(
    {
      identity: snapshot.readIdentity,
      readStatus: snapshot.getReadStatus(directoryScope),
      directoryScope,
      sourceIds: snapshot.data.sources.map(s => s.id),
      directoryScopeDiagnostics: snapshot.getDirectoryScopeDiagnostics(directoryScope),
      projectionIssues: snapshot.projectionIssues,
      sources: snapshot.data.sources,
      lossAudits: snapshot.data.loss_audits,
    },
    request.operations.map(op => ({ id: op.id, result: snapshot.executeCollectionQuery(op.query, { directoryScope }) })),
    includeDiagnostics,
  );
}

export function executeReadQuery(id: string, read: LiveQueryRead, includeDiagnostics = false): QueryExecutionResult {
  return sqlQueryResult(read, [{ id, result: read.result }], includeDiagnostics);
}

function sqlQueryResult(
  read: Pick<LiveQueryRead, "identity" | "readStatus" | "directoryScope" | "sourceIds" | "projectionIssues" | "sources" | "lossAudits" | "directoryScopeDiagnostics">,
  operations: { id: string; result: LiveQueryRead["result"] }[],
  includeDiagnostics = false,
): QueryExecutionResult {
  const lossSample = includeDiagnostics
    ? { audits: [...read.lossAudits], truncated: false, total: read.lossAudits.length }
    : sampleRepresentativeLossAudits(read.lossAudits);
  return {
    hasOperationErrors: false,
    payload: {
      schema: SQL_RESULT_SCHEMA, kind: "query_result", content_trust: CONTENT_TRUST,
      read: { ...read.identity, scope: { directory: read.directoryScope ?? null, source_ids: read.sourceIds } },
      read_status: read.readStatus,
      operations: operations.map(op => {
        const { ids: _ids, ...result } = op.result;
        return { id: op.id, kind: "sql", status: "ok", result };
      }),
      projection_issues: read.projectionIssues,
      diagnostics: {
        directory_scope: read.directoryScopeDiagnostics ?? null,
        sources: read.sources,
        loss_audits: lossSample.audits,
        ...(lossSample.truncated ? { loss_audits_truncated: true, loss_audits_total: lossSample.total } : {}),
      },
    },
  };
}

function executeOperation(
  operation: QueryOperation,
  snapshot: LiveHistorySnapshot,
  directoryScope?: string,
): Record<string, unknown> {
  if (operation.kind === "read") {
    const result = snapshot.readEvidence(readTarget(operation), operation, directoryScope);
    if (!result) throw new QueryReferenceError(`Conversation not found in this scope: ${operation.session_ref ?? operation.turn_ref}.`);
    return result;
  }
  if (operation.kind === "search") {
    const project = operation.project_ref ? snapshot.getProject(operation.project_ref) : undefined;
    if (operation.project_ref && !project) throw new QueryReferenceError(`Project not found: ${operation.project_ref}.`);
    if (operation.content === "conversation") return { query: operation.query, unit: operation.group_by === "message" ? "message" : "session",
      ...snapshot.searchConversation({ query: operation.query, projectId: project?.project_id,
        directoryScope, limit: operation.limit, offset: operation.offset, max_chars: operation.max_chars, group_by: operation.group_by }) };
    const limit = operation.limit ?? 50;
    const offset = operation.offset ?? 0;
    const result = snapshot.searchSessions({
      query: operation.query,
      projectId: project?.project_id,
      limit,
      offset,
      directoryScope,
    });
    return {
      query: operation.query,
      unit: "session",
      total: result.total,
      shown: result.results.length,
      offset,
      limit,
      results: result.results.map((entry) => searchResultSummary(entry as unknown as Record<string, unknown>, snapshot)),
    };
  }

  if (operation.kind === "latest") {
    const target = operation.target ?? "sessions";
    const limit = operation.limit ?? 20;
    const selected = snapshot.selectCollectionTemplate(target === "turns" ? "latest-turns" : "latest-sessions", limit, 0, { directoryScope });
    return {
      target, total: selected.total, shown: selected.shown, limit,
      ...(target === "turns"
        ? { turns: selected.ids.map(id => turnSummary(snapshot.getTurn(id)!, snapshot)) }
        : { sessions: selected.ids.map(id => sessionSummary(snapshot.getSession(id)!, snapshot)) }),
    };
  }

  if (operation.kind === "list") {
    const offset = operation.offset ?? 0;
    const limit = operation.limit ?? 20;
    if (operation.collection === "projects") {
      const projects = snapshot.listProjects({ directoryScope });
      const page = projects.slice(offset, offset + limit);
      return {
        collection: operation.collection,
        unit: "project",
        total: projects.length,
        shown: page.length,
        offset,
        limit,
        projects: page.map(projectSummary),
      };
    }
    if (operation.collection === "families") {
      const families = snapshot.listSessionFamilies({ directoryScope });
      const page = families.slice(offset, offset + limit);
      return {
        collection: operation.collection,
        unit: "family",
        total: families.length,
        shown: page.length,
        offset,
        limit,
        families: page.map((family) => familySummary(family, snapshot)),
      };
    }
    const selected = snapshot.selectCollectionTemplate("list-sessions", limit, offset, { directoryScope });
    return {
      collection: operation.collection, unit: "session", total: selected.total, shown: selected.shown, offset, limit,
      sessions: selected.ids.map(id => sessionSummary(snapshot.getSession(id)!, snapshot)),
    };
  }

  if (operation.kind === "diagnose") {
    return executeDiagnoseOperation(operation, snapshot, directoryScope);
  }

  if (operation.kind === "trace") {
    return executeTraceOperation(operation, snapshot, directoryScope);
  }

  if (operation.kind === "session") {
    const allowed = directoryScope
      ? new Set(snapshot.listResolvedSessions({ directoryScope }).map((session) => session.id))
      : undefined;
    const sessions = operation.refs.map((ref) => {
      const session = snapshot.getSession(ref);
      if (!session || (allowed && !allowed.has(session.id))) throw new QueryReferenceError(`Session not found: ${ref}.`);
      return {
        session: sessionSummary(session, snapshot),
        family: (() => {
          const family = snapshot.getSessionFamily(session.id);
          return family ? familySummary(family, snapshot) : null;
        })(),
        turns: snapshot.listSessionTurns(session.id).map((turn) => turnSummary(turn, snapshot)),
        related_work: snapshot.listSessionRelatedWork(session.id).map((entry) => relatedWorkSummary(entry as unknown as Record<string, unknown>)),
      };
    });
    return { sessions };
  }

  const allowed = directoryScope
    ? new Set(snapshot.listResolvedTurns({ directoryScope }).map((turn) => turn.id))
    : undefined;
  const turns = operation.turn_refs.map((ref) => {
    const turn = snapshot.getTurn(ref);
    if (!turn || (allowed && !allowed.has(turn.id))) throw new QueryReferenceError(`UserTurn not found: ${ref}.`);
    const session = snapshot.getSession(turn.session_id);
    const project = turn.project_id ? snapshot.getProject(turn.project_id) : undefined;
    const context = snapshot.getTurnContext(turn.id);
    return {
      turn: turnSummary(turn, snapshot),
      session: session ? sessionSummary(session, snapshot) : null,
      project: project ? projectSummary(project) : null,
      assistant_replies: context?.assistant_replies.map(assistantReplySummary) ?? [],
    };
  });
  return { turns };
}

function parseOperation(value: unknown, index: number): QueryOperation {
  const operation = requireRecord(value, `operation ${index + 1}`);
  const id = requireNonEmptyString(operation.id, `operation ${index + 1} id`);
  const kind = requireNonEmptyString(operation.kind, `operation ${id} kind`);
  if (kind === "read") {
    assertOnlyKeys(operation, new Set(["id", "kind", "session_ref", "turn_ref", "max_chars", "limit", "cursor", "anchor"]), `operation ${id}`);
    if ((operation.session_ref !== undefined) === (operation.turn_ref !== undefined)) throw new QueryRequestError("read requires exactly one of session_ref or turn_ref.");
    const parsed: ReadOperation = { id, kind };
    if (operation.session_ref !== undefined) parsed.session_ref = requireNonEmptyString(operation.session_ref, "session_ref");
    if (operation.turn_ref !== undefined) parsed.turn_ref = requireNonEmptyString(operation.turn_ref, "turn_ref");
    if (operation.max_chars !== undefined) parsed.max_chars = requireInteger(operation.max_chars, "max_chars", 256);
    if (operation.limit !== undefined) parsed.limit = requireInteger(operation.limit, "limit", 1);
    if (operation.cursor !== undefined) parsed.cursor = requireNonEmptyString(operation.cursor, "cursor");
    if (operation.anchor !== undefined) parsed.anchor = requireNonEmptyString(operation.anchor, "anchor");
    try { validateEvidenceBudget(parsed); } catch (error) { throw new QueryRequestError((error as Error).message); }
    return parsed;
  }
  if (kind === "search") {
    assertOnlyKeys(operation, new Set(["id", "kind", "query", "project_ref", "limit", "offset", "content", "max_chars", "group_by"]), `operation ${id}`);
    const parsed: SearchOperation = {
      id,
      kind,
      query: requireNonEmptyString(operation.query, `operation ${id} query`),
    };
    if (operation.project_ref !== undefined) parsed.project_ref = requireNonEmptyString(operation.project_ref, `operation ${id} project_ref`);
    if (operation.limit !== undefined) parsed.limit = requireInteger(operation.limit, `operation ${id} limit`, 1);
    if (operation.offset !== undefined) parsed.offset = requireInteger(operation.offset, `operation ${id} offset`, 0);
    if (operation.content !== undefined) {
      if (operation.content !== "authored" && operation.content !== "conversation") throw new QueryRequestError("search content must be authored or conversation.");
      parsed.content = operation.content;
    }
    if (operation.max_chars !== undefined) {
      if (parsed.content !== "conversation") throw new QueryRequestError("search max_chars requires content: conversation.");
      parsed.max_chars = requireInteger(operation.max_chars, "max_chars", 256);
    }
    if (operation.group_by !== undefined) {
      if (parsed.content !== "conversation") throw new QueryRequestError("search group_by requires content: conversation.");
      if (operation.group_by !== "session" && operation.group_by !== "message") throw new QueryRequestError("search group_by must be session or message.");
      parsed.group_by = operation.group_by;
    }
    if (parsed.content === "conversation") {
      try { validateEvidenceBudget(parsed); } catch (error) { throw new QueryRequestError((error as Error).message); }
    }
    return parsed;
  }
  if (kind === "session") {
    assertOnlyKeys(operation, new Set(["id", "kind", "refs"]), `operation ${id}`);
    return { id, kind, refs: requireStringArray(operation.refs, `operation ${id} refs`) };
  }
  if (kind === "replies") {
    assertOnlyKeys(operation, new Set(["id", "kind", "turn_refs"]), `operation ${id}`);
    return { id, kind, turn_refs: requireStringArray(operation.turn_refs, `operation ${id} turn_refs`) };
  }
  if (kind === "latest") {
    assertOnlyKeys(operation, new Set(["id", "kind", "target", "limit"]), `operation ${id}`);
    const parsed: LatestOperation = { id, kind };
    if (operation.target !== undefined) {
      const target = requireNonEmptyString(operation.target, `operation ${id} target`);
      if (target !== "sessions" && target !== "turns") {
        throw new QueryRequestError(`operation ${id} target must be sessions or turns.`);
      }
      parsed.target = target;
    }
    if (operation.limit !== undefined) parsed.limit = requireInteger(operation.limit, `operation ${id} limit`, 1);
    return parsed;
  }
  if (kind === "list") {
    assertOnlyKeys(operation, new Set(["id", "kind", "collection", "limit", "offset"]), `operation ${id}`);
    const collection = requireNonEmptyString(operation.collection, `operation ${id} collection`);
    if (collection !== "sessions" && collection !== "projects" && collection !== "families") {
      throw new QueryRequestError(`operation ${id} collection must be sessions, projects, or families.`);
    }
    const parsed: ListOperation = { id, kind, collection };
    if (operation.limit !== undefined) parsed.limit = requireInteger(operation.limit, `operation ${id} limit`, 1);
    if (operation.offset !== undefined) parsed.offset = requireInteger(operation.offset, `operation ${id} offset`, 0);
    return parsed;
  }
  if (kind === "diagnose") {
    assertOnlyKeys(
      operation,
      new Set(["id", "kind", "since", "from", "to", "tz", "project_ref", "session_ref", "model", "anomaly_limit", "tool_limit", "family_limit"]),
      `operation ${id}`,
    );
    const parsed: DiagnoseOperation = { id, kind };
    if (operation.since !== undefined) parsed.since = requireNonEmptyString(operation.since, `operation ${id} since`);
    if (operation.from !== undefined) parsed.from = requireNonEmptyString(operation.from, `operation ${id} from`);
    if (operation.to !== undefined) parsed.to = requireNonEmptyString(operation.to, `operation ${id} to`);
    if (operation.tz !== undefined) parsed.tz = requireNonEmptyString(operation.tz, `operation ${id} tz`);
    if (operation.project_ref !== undefined) parsed.project_ref = requireNonEmptyString(operation.project_ref, `operation ${id} project_ref`);
    if (operation.session_ref !== undefined) parsed.session_ref = requireNonEmptyString(operation.session_ref, `operation ${id} session_ref`);
    if (operation.model !== undefined) parsed.model = requireNonEmptyString(operation.model, `operation ${id} model`);
    if (operation.anomaly_limit !== undefined) parsed.anomaly_limit = requireInteger(operation.anomaly_limit, `operation ${id} anomaly_limit`, 1);
    if (operation.tool_limit !== undefined) parsed.tool_limit = requireInteger(operation.tool_limit, `operation ${id} tool_limit`, 1);
    if (operation.family_limit !== undefined) parsed.family_limit = requireInteger(operation.family_limit, `operation ${id} family_limit`, 1);
    return parsed;
  }
  if (kind === "trace") {
    assertOnlyKeys(
      operation,
      new Set(["id", "kind", "session_ref", "turn_ref", "only_anomalies", "include_subagents", "include_turns", "limit", "offset"]),
      `operation ${id}`,
    );
    if ((operation.session_ref !== undefined) === (operation.turn_ref !== undefined)) {
      throw new QueryRequestError("trace requires exactly one of session_ref or turn_ref.");
    }
    const parsed: TraceOperation = { id, kind };
    if (operation.session_ref !== undefined) parsed.session_ref = requireNonEmptyString(operation.session_ref, `operation ${id} session_ref`);
    if (operation.turn_ref !== undefined) parsed.turn_ref = requireNonEmptyString(operation.turn_ref, `operation ${id} turn_ref`);
    if (operation.only_anomalies !== undefined) {
      if (typeof operation.only_anomalies !== "boolean") throw new QueryRequestError(`operation ${id} only_anomalies must be a boolean.`);
      parsed.only_anomalies = operation.only_anomalies;
    }
    if (operation.include_turns !== undefined) {
      if (typeof operation.include_turns !== "boolean") throw new QueryRequestError("trace include_turns must be a boolean.");
      parsed.include_turns = operation.include_turns;
    }
    if (operation.include_subagents !== undefined) {
      if (typeof operation.include_subagents !== "boolean") throw new QueryRequestError(`operation ${id} include_subagents must be a boolean.`);
      parsed.include_subagents = operation.include_subagents;
    }
    if (operation.limit !== undefined) {
      const limit = requireInteger(operation.limit, `operation ${id} limit`, 1);
      if (limit > 500) throw new QueryRequestError(`operation ${id} limit must be <= 500.`);
      parsed.limit = limit;
    }
    if (operation.offset !== undefined) parsed.offset = requireInteger(operation.offset, `operation ${id} offset`, 0);
    return parsed;
  }
  throw new QueryRequestError(`Unsupported query operation kind: ${JSON.stringify(kind)}.`);
}

function executeDiagnoseOperation(
  operation: DiagnoseOperation,
  snapshot: LiveHistorySnapshot,
  directoryScope?: string,
): Record<string, unknown> {
  const timeZone = resolveUsageTimezone(operation.tz);
  const nowMs = Date.now();
  const timeOpts = { timezone: timeZone, week_mode: "rolling_7d" as const, now_ms: nowMs };
  let afterTs: number | undefined;
  let beforeTs: number | undefined;
  let afterDate: string | undefined;
  let beforeDate: string | undefined;
  let timePreset: UsageFilters["time_preset"] = "all";

  if (operation.since) {
    const b = parseDateOrRelativeStart(operation.since, timeOpts);
    timePreset = b.preset ?? "all";
    afterTs = b.after_ts;
    beforeTs = b.before_ts;
    afterDate = b.after_date;
    beforeDate = b.before_date;
  }
  if (operation.from) {
    const b = parseDateOrRelativeStart(operation.from, timeOpts);
    if (!operation.since && b.preset) timePreset = b.preset;
    afterTs = b.after_ts;
    afterDate = b.after_date;
    if (b.before_ts !== undefined) beforeTs = b.before_ts;
    if (b.before_date !== undefined) beforeDate = b.before_date;
  }
  if (operation.to) {
    const b = parseDateEnd(operation.to, timeOpts);
    beforeTs = b.before_ts;
    beforeDate = b.before_date;
  }

  let projectIds: string[] | undefined;
  if (operation.project_ref) {
    if (operation.project_ref.trim().toLowerCase() === UNASSIGNED_PROJECT_KEY) {
      projectIds = [UNASSIGNED_PROJECT_KEY];
    } else {
      const project = snapshot.getProject(operation.project_ref);
      if (!project) throw new QueryReferenceError(`Project not found: ${operation.project_ref}.`);
      projectIds = [project.project_id];
    }
  }

  let sessionIds: string[] | undefined;
  if (operation.session_ref) {
    const session = snapshot.getSession(operation.session_ref);
    if (!session) throw new QueryReferenceError(`Session not found: ${operation.session_ref}.`);
    sessionIds = snapshot.expandSessionFamilyIds(session.id);
  }

  const filters: UsageFilters = {
    project_ids: projectIds,
    session_ids: sessionIds,
    model_queries: operation.model ? [operation.model] : undefined,
    directory_scope: sessionIds ? undefined : directoryScope,
    timezone: timeZone,
    now_ms: nowMs,
    time_preset: timePreset,
    after_ts: afterTs,
    before_ts: beforeTs,
    after_date: afterDate,
    before_date: beforeDate,
  };
  const breakdown = snapshot.getUsageBreakdown({ filters });
  const diag = breakdown.diagnostics;
  const anomalyLimit = operation.anomaly_limit ?? 20;
  const toolLimit = operation.tool_limit ?? 20;
  const familyLimit = operation.family_limit ?? 15;
  return {
    overview: breakdown.overview,
    efficiency: breakdown.efficiency ?? null,
    cache_distribution: diag?.cache_distribution ?? null,
    role_split: diag?.role_split ?? null,
    total_anomalies: diag?.anomalies.length ?? 0,
    anomalies: (diag?.anomalies ?? []).slice(0, anomalyLimit),
    families: (diag?.families ?? []).slice(0, familyLimit),
    tool_patterns: (diag?.tool_patterns ?? []).slice(0, toolLimit),
    loops: (diag?.loops ?? []).slice(0, toolLimit),
  };
}

function executeTraceOperation(
  operation: TraceOperation,
  snapshot: LiveHistorySnapshot,
  directoryScope?: string,
): Record<string, unknown> {
  if (operation.session_ref) {
    const allowed = directoryScope
      ? new Set(snapshot.listResolvedSessions({ directoryScope }).map((s) => s.id))
      : undefined;
    const session = snapshot.getSession(operation.session_ref);
    if (!session || (allowed && !allowed.has(session.id))) {
      throw new QueryReferenceError(`Session not found: ${operation.session_ref}.`);
    }
    const trace = snapshot.getSessionTrace({
      sessionId: session.id,
      onlyAnomalies: operation.only_anomalies,
      includeSubagents: operation.include_subagents,
      includeTurns: operation.include_turns,
      limit: operation.limit ?? 50,
      offset: operation.offset ?? 0,
    });
    if (!trace) throw new QueryReferenceError(`Session not found: ${operation.session_ref}.`);
    return trace as unknown as Record<string, unknown>;
  }
  const allowedTurns = directoryScope
    ? new Set(snapshot.listResolvedTurns({ directoryScope }).map((t) => t.id))
    : undefined;
  const turn = snapshot.getTurn(operation.turn_ref!);
  if (!turn || (allowedTurns && !allowedTurns.has(turn.id))) {
    throw new QueryReferenceError(`UserTurn not found: ${operation.turn_ref}.`);
  }
  const trace = snapshot.getSessionTrace({
    sessionId: turn.session_id,
    turnId: turn.id,
    onlyAnomalies: operation.only_anomalies,
    includeSubagents: operation.include_subagents,
    includeTurns: operation.include_turns,
    limit: operation.limit ?? 50,
    offset: operation.offset ?? 0,
  });
  if (!trace) throw new QueryReferenceError(`UserTurn not found: ${operation.turn_ref}.`);
  return trace as unknown as Record<string, unknown>;
}

function queryErrorPayload(error: unknown): Record<string, unknown> {
  if (error instanceof EvidenceAnchorError) return { code: error.code, message: error.message, recovery: "repeat_search", candidates: [] };
  if (error instanceof EvidenceCursorError) return { code: error.code, message: error.message, recovery: "restart_without_cursor", candidates: [] };
  if (error instanceof AmbiguousReferenceError) {
    return {
      code: "ambiguous_reference",
      message: error.message,
      candidates: error.candidateIds.map((id) => ({ id })),
    };
  }
  if (error instanceof QueryReferenceError) return { code: error.code, message: error.message, candidates: [] };
  return { code: "query_operation_failed", message: error instanceof Error ? error.message : String(error), candidates: [] };
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new QueryRequestError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new QueryRequestError(`${label} must be a non-empty string.`);
  return value.trim();
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new QueryRequestError(`${label} must be a non-empty string array.`);
  return value.map((entry, index) => requireNonEmptyString(entry, `${label}[${index}]`));
}

function requireInteger(value: unknown, label: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new QueryRequestError(`${label} must be an integer >= ${minimum}.`);
  }
  return value as number;
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new QueryRequestError(`${label} contains unknown field ${JSON.stringify(unknown[0])}.`);
}
