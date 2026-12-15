/**
 * Role: Pure, zero-I/O extraction and schema validation for `cchistory-lite-usage-digest/v1`
 * usage digests (compact native sessions and external flat entries).
 * Excludes cross-host merging (usage-digest-merge.ts) and filesystem/gzip I/O (live-runtime).
 */

import { validateWindowOrigin } from "./usage-digest-window.js";
import {
  USAGE_DIGEST_SCHEMA,
  canonicalizeGitRemote,
  type ReadStatus,
  type SessionExecutionRole,
  type SourcePlatform,
  type UsageDigestEventTuple,
  type UsageDigestFlatEntry,
  type UsageDigestGranularity,
  type UsageDigestProjectDictEntry,
  type UsageDigestSessionEntry,
  type UsageDigestSourceDictEntry,
  type UsageDigestV1,
} from "@cchistory/domain";
import { normalizeDirectoryFallbackKey } from "./project-merge.js";
import { UNASSIGNED_PROJECT_KEY, type UsageAggregationRow } from "./usage.js";
import { localWallTimeToEpochMs } from "./usage-time.js";

const ROLE_TO_CODE: Record<SessionExecutionRole, 0 | 1 | 2> = { main: 0, subagent: 1, custom_agent: 2 };
export const CODE_TO_ROLE: readonly SessionExecutionRole[] = ["main", "subagent", "custom_agent"];
const SCOPE_TO_CODE: Record<UsageDigestGranularity, 0 | 1 | 2 | 3> = { call: 0, session: 1, day: 2, turn: 3 };
export const CODE_TO_SCOPE: readonly UsageDigestGranularity[] = ["call", "session", "day", "turn"];

export const KNOWN_SOURCE_PLATFORMS = new Set<string>([
  "codex", "claude_code", "factory_droid", "amp", "cursor", "antigravity", "openclaw", "opencode",
  "chatgpt", "claude_web", "gemini", "lobechat", "codebuddy", "accio", "zcode", "kimi",
  "cursor_agent", "grok", "grok_bot", "deepseek_harness", "hermes", "pi", "oh_my_pi", "cline", "roo_code", "other",
]);

export interface BuildUsageDigestOptions {
  rows: readonly UsageAggregationRow[];
  hostId: string;
  originLabel?: string;
  collectedAt?: string;
  readStatus?: ReadStatus;
  /** Optional map of local project_id -> canonical or raw Git remote (from --with-git). */
  projectGitRemotes?: ReadonlyMap<string, string>;
  timeRange?: {
    start_ts?: number;
    end_ts?: number;
    start_date?: string;
    end_date?: string;
  };
}

export function buildUsageDigestV1(options: BuildUsageDigestOptions): UsageDigestV1 {
  const hostId = options.hostId.trim() || "unknown";
  const collectedAt = options.collectedAt ?? new Date().toISOString();

  const sources: UsageDigestSourceDictEntry[] = [];
  const sourceIdxByKey = new Map<string, number>();
  const models: string[] = [];
  const modelIdxByName = new Map<string, number>();
  const projects: UsageDigestProjectDictEntry[] = [];
  const projectIdxByKey = new Map<string, number>();
  const agents: string[] = [];
  const agentIdxByName = new Map<string, number>();

  const internSource = (platform: string, label: string): number => {
    const key = platform.trim() || "other";
    const existing = sourceIdxByKey.get(key);
    if (existing !== undefined) return existing;
    const idx = sources.length;
    sources.push({ platform: key, label: label.trim() || key });
    sourceIdxByKey.set(key, idx);
    return idx;
  };

  const internModel = (name: string): number => {
    const clean = name.trim() || "unknown";
    const existing = modelIdxByName.get(clean);
    if (existing !== undefined) return existing;
    const idx = models.length;
    models.push(clean);
    modelIdxByName.set(clean, idx);
    return idx;
  };

  const internAgent = (name: string | undefined): number => {
    const clean = name?.trim();
    if (!clean) return -1;
    const existing = agentIdxByName.get(clean);
    if (existing !== undefined) return existing;
    const idx = agents.length;
    agents.push(clean);
    agentIdxByName.set(clean, idx);
    return idx;
  };

  const internProject = (row: UsageAggregationRow): number => {
    const rawRemote =
      (row.project_id ? options.projectGitRemotes?.get(row.project_id) : undefined) ??
      row.project_repo_remote ??
      null;
    const canonicalRemote = canonicalizeGitRemote(rawRemote);
    if (canonicalRemote) {
      const key = `remote:${canonicalRemote}`;
      const existing = projectIdxByKey.get(key);
      if (existing !== undefined) return existing;
      const idx = projects.length;
      const fallbackLabel = canonicalRemote.split("/").filter(Boolean).at(-1) ?? canonicalRemote;
      const label = row.project_label && row.project_label !== "Unassigned" ? row.project_label : fallbackLabel;
      projects.push({ key, label, repo_remote: canonicalRemote });
      projectIdxByKey.set(key, idx);
      return idx;
    }
    if (!row.project_id || row.project_id === UNASSIGNED_PROJECT_KEY || row.project_label === "Unassigned") {
      return -1;
    }
    const dirKey = normalizeDirectoryFallbackKey(undefined, undefined, row.project_label);
    const key = `dir:${dirKey}`;
    const existing = projectIdxByKey.get(key);
    if (existing !== undefined) return existing;
    const idx = projects.length;
    projects.push({ key, label: row.project_label, repo_remote: null });
    projectIdxByKey.set(key, idx);
    return idx;
  };

  interface MutableDigestSession {
    sourcePlatform: string;
    sourceIdx: number;
    nativeSessionId: string;
    projectIdx: number;
    firstTs: number;
    lastTs: number;
    totalTokens: number;
    hostId: string;
    start?: number;
    events: Array<{ tuple: UsageDigestEventTuple; occurrence?: number }>;
    turnMap: Map<string, string>;
  }

  // Group by (source_id, source_platform, native_session_id) first so overlapping rotated
  // roots passed to the same scan can be deduplicated per session instead of concatenated.
  const perRootSessions = new Map<string, MutableDigestSession>();
  const flatEntries: UsageDigestFlatEntry[] = [];

  for (const row of options.rows) {
    if (!row.has_token_usage && row.total_tokens === 0 && row.reported_cost_usd === undefined) {
      continue;
    }
    const ts = Number.isFinite(row.timestamp_ms) ? Math.round(row.timestamp_ms) : 0;
    // Keep flat entries flat: neither invoice authority nor day-level precision may be
    // upgraded to a timestamped native session during re-export.
    if (row.external_entry || row.reported_cost_authoritative === true) {
      const explicitSessionId = row.native_session_id?.trim();
      const hasExplicitSessionId =
        Boolean(explicitSessionId) && !(row.session_id.startsWith("ext:") && explicitSessionId === row.session_id);
      const hourWrites = nonNeg(row.cache_creation_1h_input_tokens ?? 0);
      const entrySource =
        row.source_platform && row.source_platform !== "other"
          ? row.source_platform
          : (row.source_id?.trim() || row.source_label?.trim() || "other");
      flatEntries.push({
        ...(ts > 0 && row.usage_scope !== "day" ? { timestamp: new Date(ts).toISOString() } : { date: row.day }),
        source: entrySource,
        ...(row.source_label ? { source_label: row.source_label } : {}),
        ...(row.host_id ? { host_id: row.host_id } : {}),
        model: row.model,
        ...(row.project_label && row.project_label !== "Unassigned" ? { project: row.project_label } : {}),
        ...(row.project_repo_remote ? { repo_remote: row.project_repo_remote } : {}),
        ...(row.execution_role && row.execution_role !== "main" ? { role: row.execution_role } : {}),
        ...(row.agent_name?.trim() ? { agent_name: row.agent_name.trim() } : {}),
        ...(row.usage_scope ? { granularity: row.usage_scope } : {}),
        ...(hasExplicitSessionId ? { session_id: explicitSessionId } : {}),
        ...(row.turn_id !== null && row.turn_id !== undefined ? { turn_id: row.turn_id } : {}),
        input_tokens: row.input_tokens,
        cache_read_input_tokens: row.cache_read_input_tokens,
        cache_creation_input_tokens: row.cache_creation_input_tokens,
        ...(hourWrites > 0
          ? { cache_creation_1h_input_tokens: Math.min(row.cache_creation_input_tokens, hourWrites) }
          : {}),
        output_tokens: row.output_tokens,
        reasoning_output_tokens: row.reasoning_output_tokens,
        total_tokens: row.total_tokens,
        ...(typeof row.reported_cost_usd === "number" && Number.isFinite(row.reported_cost_usd) && row.reported_cost_usd >= 0
          ? { reported_cost_usd: row.reported_cost_usd }
          : {}),
      });
      continue;
    }
    const sourcePlatform = row.source_platform || "other";
    const sourceIdx = internSource(sourcePlatform, row.source_label);
    const nativeSessionId = row.native_session_id?.trim() || row.session_id;
    const owner = row.digest_host_id ?? hostId;
    const start = row.digest_identity?.first_event_ts;
    // A legacy import can have several distinct starts without a trustworthy window origin.
    const groupOrigin = start ?? (row.digest_host_id ? row.session_id : undefined);
    const perRootKey = JSON.stringify([row.source_id, sourcePlatform, nativeSessionId, owner, groupOrigin]);

    let sess = perRootSessions.get(perRootKey);
    if (!sess) {
      sess = {
        sourcePlatform,
        sourceIdx,
        nativeSessionId,
        hostId: owner,
        start,
        projectIdx: internProject(row),
        firstTs: ts,
        lastTs: ts,
        totalTokens: 0,
        events: [],
        turnMap: new Map(),
      };
      perRootSessions.set(perRootKey, sess);
    } else {
      if (ts > 0 && (sess.firstTs === 0 || ts < sess.firstTs)) sess.firstTs = ts;
      if (ts > sess.lastTs) sess.lastTs = ts;
      if (sess.projectIdx === -1) {
        const candidateProj = internProject(row);
        if (candidateProj !== -1) sess.projectIdx = candidateProj;
      }
    }

    let compactTurnKey = row.digest_identity?.turn_key ?? null;
    if (!row.digest_identity && row.turn_id !== null) {
      compactTurnKey = sess.turnMap.get(row.turn_id) ?? null;
      if (!compactTurnKey) {
        compactTurnKey = `t${sess.turnMap.size + 1}`;
        sess.turnMap.set(row.turn_id, compactTurnKey);
      }
    }

    const scope: UsageDigestGranularity = row.usage_scope ?? (row.is_call_event ? "call" : "session");
    const baseTuple: UsageDigestEventTuple = [
      ts, internModel(row.model), ROLE_TO_CODE[row.execution_role] ?? 0, internAgent(row.agent_name),
      SCOPE_TO_CODE[scope], compactTurnKey, row.input_tokens, row.cache_read_input_tokens,
      row.cache_creation_input_tokens, row.output_tokens, row.reasoning_output_tokens, row.total_tokens,
    ];
    const hourWrites = nonNeg(row.cache_creation_1h_input_tokens ?? 0);
    const hasReportedCost =
      typeof row.reported_cost_usd === "number" && Number.isFinite(row.reported_cost_usd) && row.reported_cost_usd >= 0;
    if (hasReportedCost || hourWrites > 0) {
      baseTuple[12] = hasReportedCost ? row.reported_cost_usd! : null;
    }
    if (hourWrites > 0) baseTuple[13] = Math.min(row.cache_creation_input_tokens, hourWrites);
    sess.events.push({ tuple: baseTuple, occurrence: row.digest_identity?.occurrence });
    sess.totalTokens += row.total_tokens;
  }

  // Deduplicate identical (source_platform, native_session_id, firstTs) across multiple source roots.
  const dedupedSessions = new Map<string, MutableDigestSession>();
  for (const sess of perRootSessions.values()) {
    const dedupKey = JSON.stringify([sess.sourcePlatform, sess.nativeSessionId, sess.start ?? sess.firstTs, sess.hostId]);
    const existing = dedupedSessions.get(dedupKey);
    if (!existing) {
      dedupedSessions.set(dedupKey, sess);
      continue;
    }
    const candidateBetter =
      sess.events.length !== existing.events.length
        ? sess.events.length > existing.events.length
        : sess.totalTokens !== existing.totalTokens
          ? sess.totalTokens > existing.totalTokens
          : sess.lastTs > existing.lastTs;
    const winner = candidateBetter ? sess : existing;
    const loser = candidateBetter ? existing : sess;
    if (winner.projectIdx === -1 && loser.projectIdx !== -1) {
      winner.projectIdx = loser.projectIdx;
    }
    dedupedSessions.set(dedupKey, winner);
  }

  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = Number.NEGATIVE_INFINITY;
  for (const sess of dedupedSessions.values()) {
    if (sess.firstTs > 0 && sess.firstTs < minTs) minTs = sess.firstTs;
    if (sess.lastTs > 0 && sess.lastTs > maxTs) maxTs = sess.lastTs;
  }

  const sessions: UsageDigestSessionEntry[] = [...dedupedSessions.values()]
    .sort((a, b) => a.firstTs - b.firstTs || a.nativeSessionId.localeCompare(b.nativeSessionId))
    .map((sess) => {
      const events = sess.events.sort((a, b) => a.tuple[0] - b.tuple[0] || (a.occurrence ?? 0) - (b.occurrence ?? 0));
      return {
        source_idx: sess.sourceIdx,
        native_session_id: sess.nativeSessionId,
        ...(sess.hostId !== hostId ? { host_id: sess.hostId } : {}),
        first_event_ts: sess.firstTs,
        last_event_ts: sess.lastTs,
        project_idx: sess.projectIdx,
        ...(sess.start !== undefined
          ? { window_origin: { first_event_ts: sess.start, occurrences: events.map(e => e.occurrence!) } }
          : {}),
        events: events.map(e => e.tuple),
      };
    });

  for (const entry of flatEntries) {
    const entryTs = entry.timestamp ? Date.parse(entry.timestamp) : entry.date ? Date.parse(`${entry.date}T00:00:00Z`) : Number.NaN;
    if (Number.isFinite(entryTs) && entryTs > 0) {
      if (entryTs < minTs) minTs = entryTs;
      if (entryTs > maxTs) maxTs = entryTs;
    }
  }

  const effectiveRange =
    options.timeRange ??
    (Number.isFinite(minTs) && Number.isFinite(maxTs)
      ? {
          start_ts: minTs,
          end_ts: maxTs,
          start_date: new Date(minTs).toISOString().slice(0, 10),
          end_date: new Date(maxTs).toISOString().slice(0, 10),
        }
      : undefined);

  return {
    schema: USAGE_DIGEST_SCHEMA,
    host_id: hostId,
    ...(options.originLabel?.trim() ? { origin_label: options.originLabel.trim() } : {}),
    collected_at: collectedAt,
    ...(effectiveRange ? { time_range: effectiveRange } : {}),
    ...(options.readStatus ? { read_status: options.readStatus } : {}),
    sources,
    models,
    projects,
    agents,
    sessions,
    ...(flatEntries.length > 0 ? { entries: flatEntries } : {}),
  };
}

export function parseUsageDigestInput(raw: unknown, fileLabel = "digest"): UsageDigestV1 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Usage digest ${fileLabel} must be a JSON object.`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== USAGE_DIGEST_SCHEMA) {
    throw new Error(
      `Unsupported usage digest schema in ${fileLabel}: expected ${JSON.stringify(USAGE_DIGEST_SCHEMA)}, received ${JSON.stringify(obj.schema)}.`,
    );
  }
  const hostId = typeof obj.host_id === "string" && obj.host_id.trim() ? obj.host_id.trim() : "";
  if (!hostId) {
    throw new Error(`Usage digest ${fileLabel} requires a non-empty string "host_id".`);
  }

  const hasSessions = Array.isArray(obj.sessions);
  const hasEntries = Array.isArray(obj.entries);
  if (!hasSessions && !hasEntries) {
    throw new Error(`Usage digest ${fileLabel} must contain a "sessions" array or an external "entries" array.`);
  }

  if (hasSessions) {
    if (!Array.isArray(obj.sources) || !Array.isArray(obj.models)) {
      throw new Error(`Usage digest ${fileLabel} with "sessions" must include "sources" and "models" arrays.`);
    }
    for (let i = 0; i < (obj.sessions as unknown[]).length; i += 1) {
      const s = (obj.sessions as unknown[])[i];
      if (!s || typeof s !== "object" || Array.isArray(s)) {
        throw new Error(`Usage digest ${fileLabel} session #${i} must be an object.`);
      }
      const sRec = s as Record<string, unknown>;
      if (typeof sRec.native_session_id !== "string" || !Array.isArray(sRec.events)) {
        throw new Error(`Usage digest ${fileLabel} session #${i} requires "native_session_id" and "events".`);
      }
      validateWindowOrigin(sRec.window_origin, sRec.events, fileLabel + " session #" + i);
    }
  }

  if (hasEntries) {
    for (let i = 0; i < (obj.entries as unknown[]).length; i += 1) {
      const e = (obj.entries as unknown[])[i];
      if (!e || typeof e !== "object" || Array.isArray(e)) {
        throw new Error(`Usage digest ${fileLabel} entry #${i} must be an object.`);
      }
      const eRec = e as Record<string, unknown>;
      if (typeof eRec.source !== "string" || !eRec.source.trim()) {
        throw new Error(`Usage digest ${fileLabel} entry #${i} requires a non-empty "source" string.`);
      }
      if (typeof eRec.model !== "string" || !eRec.model.trim()) {
        throw new Error(`Usage digest ${fileLabel} entry #${i} requires a non-empty "model" string.`);
      }
      if (typeof eRec.timestamp !== "string" && typeof eRec.date !== "string") {
        throw new Error(`Usage digest ${fileLabel} entry #${i} requires either "timestamp" or "date".`);
      }
    }
  }

  return obj as unknown as UsageDigestV1;
}

export interface BucketedTimeFields {
  timestamp_ms: number;
  local_hour: number;
  hour: string;
  hour_of_day: string;
  day: string;
  week: string;
  week_label: string;
  month: string;
}

export function normalizeProjectIdentity(
  projectId: string | undefined,
  projectLabel: string | undefined,
  canonicalRemote: string | null,
): { projectId: string | undefined; projectLabel: string } {
  if (canonicalRemote) {
    const fallbackLabel = canonicalRemote.split("/").filter(Boolean).at(-1) ?? canonicalRemote;
    const cleanLabel = projectLabel && projectLabel !== "Unassigned" ? projectLabel : fallbackLabel;
    return { projectId: `remote:${canonicalRemote}`, projectLabel: cleanLabel };
  }
  if (!projectLabel || projectLabel === "Unassigned" || projectId === UNASSIGNED_PROJECT_KEY) {
    return { projectId: undefined, projectLabel: "Unassigned" };
  }
  if (projectId?.startsWith("remote:") || projectId?.startsWith("dir:")) {
    return { projectId, projectLabel };
  }
  return { projectId: `dir:${normalizeDirectoryFallbackKey(undefined, undefined, projectLabel)}`, projectLabel };
}

export function decodeFlatEntry(
  entry: UsageDigestFlatEntry,
  idx: number,
  digest: UsageDigestV1,
  timeZone: string,
  bucketTime: (tsMs: number, fallbackDay?: string) => BucketedTimeFields,
): UsageAggregationRow | undefined {
  const timestamp = entry.timestamp?.trim();
  const dateOnly = timestamp && /^\d{4}-\d{2}-\d{2}$/u.test(timestamp) ? timestamp : undefined;
  let tsMs = timestamp && !dateOnly ? Date.parse(timestamp) : Number.NaN;
  let fallbackDay: string | undefined;
  const date = dateOnly ?? entry.date;
  if (!Number.isFinite(tsMs) && date) {
    const trimmed = date.trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(trimmed);
    if (match) {
      fallbackDay = trimmed;
      tsMs = localWallTimeToEpochMs(Number(match[1]), Number(match[2]), Number(match[3]), 12, 0, timeZone);
    }
  }
  if (!Number.isFinite(tsMs)) return undefined;

  const rawSource = entry.source.trim();
  const platform: SourcePlatform = KNOWN_SOURCE_PLATFORMS.has(rawSource) ? (rawSource as SourcePlatform) : "other";
  const sourceLabel = entry.source_label?.trim() || rawSource;
  const hostId = entry.host_id?.trim() || digest.host_id;
  const canonicalRemote = canonicalizeGitRemote(entry.repo_remote) ?? null;
  const proj = normalizeProjectIdentity(undefined, entry.project?.trim(), canonicalRemote);

  const inTok = nonNeg(entry.input_tokens ?? 0);
  const crTok = nonNeg(entry.cache_read_input_tokens ?? 0);
  const cwTok = nonNeg(entry.cache_creation_input_tokens ?? 0);
  const outTok = nonNeg(entry.output_tokens ?? 0);
  const reasTok = nonNeg(entry.reasoning_output_tokens ?? 0);
  const totTok = entry.total_tokens !== undefined ? nonNeg(entry.total_tokens) : inTok + crTok + cwTok + outTok;
  const tokenParts = deriveBillingTokenParts(inTok, crTok, cwTok, outTok, reasTok, totTok);

  const scope: UsageDigestGranularity = fallbackDay ? "day" : entry.granularity ?? "call";
  const role: SessionExecutionRole = entry.role === "subagent" || entry.role === "custom_agent" ? entry.role : "main";
  const reportedCost =
    typeof entry.reported_cost_usd === "number" && Number.isFinite(entry.reported_cost_usd) && entry.reported_cost_usd >= 0
      ? entry.reported_cost_usd
      : undefined;
  const time = bucketTime(tsMs, fallbackDay);
  const sessionId = entry.session_id?.trim()
    ? `sess:${rawSource}:${entry.session_id.trim()}`
    : `ext:${hostId}:${rawSource}:${time.day}:${idx}`;

  return {
    context_input_tokens: scope === "call" ? inTok + tokenParts.cachedTok : undefined,
    external_entry: true,
    created_at: scope === "day" ? undefined : new Date(tsMs).toISOString(),
    is_call_event: scope === "call",
    usage_scope: scope,
    reported_cost_usd: reportedCost,
    ...(reportedCost !== undefined ? { reported_cost_authoritative: true } : {}),
    native_session_id: entry.session_id?.trim() || undefined,
    project_repo_remote: canonicalRemote,
    turn_id: entry.turn_id ?? null,
    session_id: sessionId,
    session_label: entry.session_id?.trim() || `${sourceLabel} ${time.day}`,
    source_id: rawSource,
    source_platform: platform,
    source_label: sourceLabel,
    execution_role: role,
    ...(entry.agent_name?.trim() ? { agent_name: entry.agent_name.trim() } : {}),
    host_id: hostId,
    project_id: proj.projectId,
    project_label: proj.projectLabel,
    model: entry.model.trim() || "unknown",
    ...time,
    has_token_usage: totTok > 0 || reportedCost !== undefined,
    input_tokens: inTok,
    cache_read_input_tokens: crTok,
    cache_creation_input_tokens: cwTok,
    ...(entry.cache_creation_1h_input_tokens && nonNeg(entry.cache_creation_1h_input_tokens) > 0
      ? { cache_creation_1h_input_tokens: Math.min(cwTok, nonNeg(entry.cache_creation_1h_input_tokens)) }
      : {}),
    cached_input_tokens: tokenParts.cachedTok,
    output_tokens: outTok,
    reasoning_output_tokens: reasTok,
    non_reasoning_output_tokens: tokenParts.nonReasoningOut,
    reasoning_for_billing_tokens: tokenParts.reasoningForBilling,
    billable_output_tokens: tokenParts.billableOut,
    total_tokens: totTok,
  };
}

export function deriveBillingTokenParts(
  inTok: number,
  crTok: number,
  cwTok: number,
  outTok: number,
  reasTok: number,
  totTok: number,
) {
  const cachedTok = crTok + cwTok;
  const baseSum = inTok + cachedTok + outTok;
  const separateReasoning = reasTok > 0 && totTok > baseSum && totTok === baseSum + reasTok;
  const billableOut = separateReasoning ? outTok + reasTok : outTok;
  const reasoningForBilling = Math.min(billableOut, reasTok);
  const nonReasoningOut = Math.max(0, billableOut - reasoningForBilling);
  return { cachedTok, billableOut, reasoningForBilling, nonReasoningOut };
}

export function nonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
