/**
 * Role: Pure, zero-I/O cross-host and rotated-backup usage digest merging, overlapping-session
 * deduplication, Git remote attribution reconciliation, and flat external-entry decoding.
 * Excludes digest serialization/validation (usage-digest.ts) and filesystem I/O (live-runtime).
 */

import {
  canonicalizeGitRemote,
  type SourcePlatform,
  type UsageDigestMergeSummary,
  type UsageDigestSourceAudit,
  type UsageDigestV1,
} from "@cchistory/domain";
import { identifySessionRows, unionSessionWindows } from "./usage-digest-window.js";
import type { UsageAggregationRow, UsageFilters } from "./usage.js";
import { extractLocalTimeParts, resolveUsageTimezone, resolveWeekBucket } from "./usage-time.js";
import {
  CODE_TO_ROLE,
  CODE_TO_SCOPE,
  KNOWN_SOURCE_PLATFORMS,
  decodeFlatEntry,
  deriveBillingTokenParts,
  nonNeg,
  normalizeProjectIdentity,
  type BucketedTimeFields,
} from "./usage-digest.js";

export interface DigestInputRecord {
  digest: UsageDigestV1;
  filePath?: string;
}

export interface MergeUsageSourcesOptions {
  localRows?: readonly UsageAggregationRow[];
  localHostId?: string;
  localProjectGitRemotes?: ReadonlyMap<string, string>;
  digests: readonly DigestInputRecord[];
  timeOptions?: Pick<UsageFilters, "timezone" | "week_mode" | "week_start_day" | "week_reset_hour" | "now_ms" | "pricing">;
}

interface CandidateSessionBundle {
  dedupKey: string;
  startTs: number;
  sourceAuditIndex: number;
  isLocal: boolean;
  collectedAt: string;
  eventCount: number;
  totalTokens: number;
  lastEventTs: number;
  repoRemote: string | null;
  rows: UsageAggregationRow[];
}

export function mergeUsageSourcesToRows(options: MergeUsageSourcesOptions): {
  rows: UsageAggregationRow[];
  summary: UsageDigestMergeSummary;
} {
  const timeZone = resolveUsageTimezone(options.timeOptions?.timezone ?? options.timeOptions?.pricing?.timezone);
  const weekMode = options.timeOptions?.week_mode ?? options.timeOptions?.pricing?.quota?.week_mode ?? "rolling_7d";
  const weekStartDay = options.timeOptions?.week_start_day ?? options.timeOptions?.pricing?.quota?.week_start_day;
  const weekResetHour = options.timeOptions?.week_reset_hour ?? options.timeOptions?.pricing?.quota?.week_reset_hour;
  const nowMs = options.timeOptions?.now_ms ?? Date.now();

  const localPartsByMinute = new Map<number, ReturnType<typeof extractLocalTimeParts>>();
  const rollingWeekByOffset = new Map<number, { key: string; label: string }>();
  const isoWeekByDayKey = new Map<string, { key: string; label: string }>();
  const customWeekByHourKey = new Map<string, { key: string; label: string }>();
  const rollingWindowMs = 7 * 86_400_000;

  const bucketTime = (tsMs: number, fallbackDay?: string): BucketedTimeFields => {
    if (!Number.isFinite(tsMs) || tsMs <= 0) {
      const day = fallbackDay && /^\d{4}-\d{2}-\d{2}$/u.test(fallbackDay) ? fallbackDay : "1970-01-01";
      return {
        timestamp_ms: Number.NaN,
        local_hour: 0,
        hour: `${day} 00:00`,
        hour_of_day: "00:00",
        day,
        week: day,
        week_label: day,
        month: day.slice(0, 7),
      };
    }
    const minuteBucket = Math.floor(tsMs / 60_000);
    let local = localPartsByMinute.get(minuteBucket);
    if (!local) {
      local = extractLocalTimeParts(tsMs, timeZone);
      localPartsByMinute.set(minuteBucket, local);
    }
    let week: { key: string; label: string };
    if (weekMode === "rolling_7d") {
      const offsetBuckets = Math.floor((nowMs - tsMs) / rollingWindowMs);
      const cached = rollingWeekByOffset.get(offsetBuckets);
      if (cached) {
        week = cached;
      } else {
        week = resolveWeekBucket(tsMs, { timeZone, weekMode, weekStartDay, weekResetHour, nowMs });
        rollingWeekByOffset.set(offsetBuckets, week);
      }
    } else if (weekMode === "iso_week") {
      const cached = isoWeekByDayKey.get(local.dayKey);
      if (cached) {
        week = cached;
      } else {
        week = resolveWeekBucket(tsMs, { timeZone, weekMode, weekStartDay, weekResetHour, nowMs });
        isoWeekByDayKey.set(local.dayKey, week);
      }
    } else {
      // Include UTC offset so DST fall-back repeated wall-clock hours do not share a custom_reset bucket.
      const utcOffsetMin = Math.round(
        (Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute) - minuteBucket * 60_000) / 60_000,
      );
      const customKey = `${local.hourKey}|${utcOffsetMin}`;
      const cached = customWeekByHourKey.get(customKey);
      if (cached) {
        week = cached;
      } else {
        week = resolveWeekBucket(tsMs, { timeZone, weekMode, weekStartDay, weekResetHour, nowMs });
        customWeekByHourKey.set(customKey, week);
      }
    }
    return {
      timestamp_ms: tsMs,
      local_hour: local.hour,
      hour: local.hourKey,
      hour_of_day: `${String(local.hour).padStart(2, "0")}:00`,
      day: local.dayKey,
      week: week.key,
      week_label: week.label,
      month: local.monthKey,
    };
  };

  const audits: UsageDigestSourceAudit[] = [];
  const groups = new Map<string, CandidateSessionBundle[]>();
  const starts = new Map<string, { first: string; multiple: boolean; legacy: boolean; warned: boolean }>();
  const flatRows: UsageAggregationRow[] = [];
  const flatDedupSeen = new Set<string>();
  const globalWarnings: string[] = [];
  let totalInputSessions = 0;
  let dedupedOverlapping = 0;
  let externalFlatEntryCount = 0;

  const registerSessionBundle = (candidate: CandidateSessionBundle) => {
    totalInputSessions += 1;
    const group = groups.get(candidate.dedupKey) ?? [];
    group.push(candidate);
    groups.set(candidate.dedupKey, group);

    const sample = candidate.rows[0]!;
    if (sample.external_entry) return;
    const name = JSON.stringify([sample.source_id, sample.native_session_id]);
    const prior = starts.get(name) ?? { first: candidate.dedupKey, multiple: false, legacy: false, warned: false };
    prior.multiple ||= prior.first !== candidate.dedupKey;
    prior.legacy ||= !sample.digest_identity;
    if (prior.legacy && prior.multiple && !prior.warned) {
      globalWarnings.push("Legacy session windows have different starts; overlap cannot be verified. Re-export from the original sources.");
      prior.warned = true;
    }
    starts.set(name, prior);
  };

  // 1. Register local live rows (normalized to cross-host source/project keys when merging digests).
  const includedLocal = options.localRows !== undefined;
  if (options.localRows) {
    const localHost = options.localHostId?.trim() || options.localRows[0]?.host_id || "local";
    const auditIndex = audits.length;
    const audit: UsageDigestSourceAudit = {
      label: `local (${localHost})`,
      host_id: localHost,
      session_count: 0,
      event_count: 0,
      deduped_session_count: 0,
      warnings: [],
    };
    audits.push(audit);

    const bySession = new Map<string, UsageAggregationRow[]>();
    for (const row of options.localRows) {
      const nativeId = row.native_session_id?.trim() || row.session_id;
      const key = `${row.source_platform}\0${nativeId}`;
      const list = bySession.get(key) ?? [];
      list.push(row);
      bySession.set(key, list);
    }

    for (const members of bySession.values()) {
      let firstTs = Number.POSITIVE_INFINITY;
      let lastTs = 0;
      let totalTokens = 0;
      let repoRemote: string | null = null;
      const normalizedMembers: UsageAggregationRow[] = [];

      for (const row of members) {
        const ts = Number.isFinite(row.timestamp_ms) ? Math.round(row.timestamp_ms) : 0;
        if (ts > 0 && ts < firstTs) firstTs = ts;
        if (ts > lastTs) lastTs = ts;
        totalTokens += row.total_tokens;

        const rawRemote =
          (row.project_id ? options.localProjectGitRemotes?.get(row.project_id) : undefined) ??
          row.project_repo_remote ??
          null;
        const canonicalRemote = canonicalizeGitRemote(rawRemote) ?? null;
        if (canonicalRemote && !repoRemote) repoRemote = canonicalRemote;

        const normalizedProject = normalizeProjectIdentity(row.project_id, row.project_label, canonicalRemote);
        normalizedMembers.push({
          ...row,
          host_id: localHost,
          source_id: row.source_platform,
          project_id: normalizedProject.projectId,
          project_label: normalizedProject.projectLabel,
          project_repo_remote: canonicalRemote,
          ...bucketTime(ts, row.day),
        });
      }

      const safeFirstTs = Number.isFinite(firstTs) ? firstTs : 0;
      identifySessionRows(normalizedMembers, safeFirstTs);
      const sample = normalizedMembers[0]!;
      const nativeId = sample.native_session_id?.trim() || sample.session_id;
      audit.session_count += 1;
      audit.event_count += normalizedMembers.length;
      updateAuditDateRange(audit, normalizedMembers);

      registerSessionBundle({
        dedupKey: `${sample.source_platform}\0${nativeId}\0${safeFirstTs}`,
        sourceAuditIndex: auditIndex,
        startTs: safeFirstTs,
        isLocal: true,
        collectedAt: new Date(nowMs).toISOString(),
        eventCount: normalizedMembers.length,
        totalTokens,
        lastEventTs: lastTs,
        repoRemote,
        rows: normalizedMembers,
      });
    }
  }

  // 2. Register every loaded digest file.
  for (const input of options.digests) {
    const digest = input.digest;
    const auditIndex = audits.length;
    const warnings: string[] = [];
    if (digest.read_status && digest.read_status.status !== "no_known_gaps") {
      const warnCount = digest.read_status.source_error_count + digest.read_status.loss_warning_count;
      warnings.push(`Source scan reported read_status=${digest.read_status.status} (${warnCount} warnings/errors).`);
    }
    const label = digest.origin_label ? `${digest.host_id} (${digest.origin_label})` : digest.host_id;
    const audit: UsageDigestSourceAudit = {
      label,
      ...(input.filePath ? { file_path: input.filePath } : {}),
      host_id: digest.host_id,
      ...(digest.origin_label ? { origin_label: digest.origin_label } : {}),
      collected_at: digest.collected_at,
      session_count: 0,
      event_count: 0,
      deduped_session_count: 0,
      ...(digest.time_range?.start_date ? { start_date: digest.time_range.start_date } : {}),
      ...(digest.time_range?.end_date ? { end_date: digest.time_range.end_date } : {}),
      warnings,
    };
    audits.push(audit);

    const sourcesDict = digest.sources ?? [];
    const modelsDict = digest.models ?? [];
    const projectsDict = digest.projects ?? [];
    const agentsDict = digest.agents ?? [];

    for (const sess of digest.sessions ?? []) {
      const sourceEntry = sourcesDict[sess.source_idx] ?? { platform: "other", label: "Other (other)" };
      const rawPlatform = sourceEntry.platform.trim() || "other";
      const platform: SourcePlatform = KNOWN_SOURCE_PLATFORMS.has(rawPlatform)
        ? (rawPlatform as SourcePlatform)
        : "other";
      const sourceId = rawPlatform;
      const sourceLabel = sourceEntry.label || rawPlatform;
      const hostId = sess.host_id?.trim() || digest.host_id;
      const projEntry = sess.project_idx >= 0 ? projectsDict[sess.project_idx] : undefined;
      const canonicalRemote = canonicalizeGitRemote(projEntry?.repo_remote) ?? null;
      const normalizedProject = projEntry
        ? normalizeProjectIdentity(projEntry.key, projEntry.label, canonicalRemote)
        : { projectId: undefined, projectLabel: "Unassigned" };

      const sessionRows: UsageAggregationRow[] = [];
      let totalTokens = 0;
      let firstTs = Number.isFinite(sess.first_event_ts) ? Math.round(sess.first_event_ts) : 0;
      let lastTs = Number.isFinite(sess.last_event_ts) ? Math.round(sess.last_event_ts) : 0;

      const start = sess.window_origin?.first_event_ts ?? firstTs;
      for (const [index, tuple] of sess.events.entries()) {
        const ts = Number.isFinite(tuple[0]) ? Math.round(tuple[0]) : 0;
        if (ts > 0 && (firstTs === 0 || ts < firstTs)) firstTs = ts;
        if (ts > lastTs) lastTs = ts;

        const model = modelsDict[tuple[1]] ?? "unknown";
        const role = CODE_TO_ROLE[tuple[2]] ?? "main";
        const agentName = tuple[3] >= 0 ? agentsDict[tuple[3]] : undefined;
        const scope = CODE_TO_SCOPE[tuple[4]] ?? "call";
        const turnKey = tuple[5];
        const inTok = nonNeg(tuple[6]);
        const crTok = nonNeg(tuple[7]);
        const cwTok = nonNeg(tuple[8]);
        const outTok = nonNeg(tuple[9]);
        const reasTok = nonNeg(tuple[10]);
        const totTok = nonNeg(tuple[11]);
        const reportedCost =
          tuple.length >= 13 && typeof tuple[12] === "number" && Number.isFinite(tuple[12]) && tuple[12] >= 0
            ? tuple[12]
            : undefined;
        const hourWrites = tuple.length >= 14 ? Math.min(cwTok, nonNeg(tuple[13])) : 0;

        const tokenParts = deriveBillingTokenParts(inTok, crTok, cwTok, outTok, reasTok, totTok);
        totalTokens += totTok;
        const sessionId = `sess:${sourceId}:${sess.native_session_id}`;
        sessionRows.push({
          digest_host_id: hostId,
          ...(sess.window_origin ? { digest_identity: {
            first_event_ts: start,
            occurrence: sess.window_origin.occurrences[index]!,
            turn_key: turnKey,
          } } : {}),
          context_input_tokens: scope === "call" ? inTok + tokenParts.cachedTok : undefined,
          created_at: ts > 0 ? new Date(ts).toISOString() : undefined,
          is_call_event: scope === "call",
          usage_scope: scope,
          reported_cost_usd: reportedCost,
          native_session_id: sess.native_session_id,
          project_repo_remote: canonicalRemote,
          turn_id: turnKey ? `${sessionId}:${turnKey}` : null,
          session_id: sessionId,
          session_label: sess.native_session_id,
          source_id: sourceId,
          source_platform: platform,
          source_label: sourceLabel,
          execution_role: role,
          ...(agentName ? { agent_name: agentName } : {}),
          host_id: hostId,
          project_id: normalizedProject.projectId,
          project_label: normalizedProject.projectLabel,
          model,
          ...bucketTime(ts),
          has_token_usage: totTok > 0 || reportedCost !== undefined,
          input_tokens: inTok,
          cache_read_input_tokens: crTok,
          cache_creation_input_tokens: cwTok,
          ...(hourWrites > 0 ? { cache_creation_1h_input_tokens: hourWrites } : {}),
          cached_input_tokens: tokenParts.cachedTok,
          output_tokens: outTok,
          reasoning_output_tokens: reasTok,
          non_reasoning_output_tokens: tokenParts.nonReasoningOut,
          reasoning_for_billing_tokens: tokenParts.reasoningForBilling,
          billable_output_tokens: tokenParts.billableOut,
          total_tokens: totTok,
        });
      }

      if (sessionRows.length === 0) continue;
      audit.session_count += 1;
      audit.event_count += sessionRows.length;
      updateAuditDateRange(audit, sessionRows);

      registerSessionBundle({
        dedupKey: `${sourceId}\0${sess.native_session_id}\0${sess.window_origin?.first_event_ts ?? firstTs}`,
        sourceAuditIndex: auditIndex,
        isLocal: false,
        collectedAt: digest.collected_at,
        startTs: sess.window_origin?.first_event_ts ?? firstTs,
        eventCount: sessionRows.length,
        totalTokens,
        lastEventTs: lastTs,
        repoRemote: canonicalRemote,
        rows: sessionRows,
      });
    }

    // 3. Support minimal external flat entries (e.g., OpenRouter / Anthropic / OpenAI billing exports).
    for (let idx = 0; idx < (digest.entries ?? []).length; idx += 1) {
      const entry = digest.entries![idx]!;
      const row = decodeFlatEntry(entry, idx, digest, timeZone, bucketTime);
      if (!row) {
        warnings.push(`Skipped flat entry #${idx}: invalid timestamp/date.`);
        continue;
      }
      externalFlatEntryCount += 1;
      audit.event_count += 1;
      updateAuditDateRange(audit, [row]);

      if (entry.session_id?.trim()) {
        audit.session_count += 1;
        registerSessionBundle({
          dedupKey: `${row.source_id}\0${entry.session_id.trim()}\0${Math.round(row.timestamp_ms)}`,
          sourceAuditIndex: auditIndex,
          isLocal: false,
          collectedAt: digest.collected_at,
          startTs: row.timestamp_ms,
          eventCount: 1,
          totalTokens: row.total_tokens,
          lastEventTs: Math.round(row.timestamp_ms),
          repoRemote: row.project_repo_remote ?? null,
          rows: [row],
        });
      } else {
        const flatKey = `${row.host_id}\0${row.source_id}\0${row.model}\0${row.day}\0${row.timestamp_ms}\0${row.total_tokens}\0${row.reported_cost_usd ?? ""}\0${idx}`;
        if (flatDedupSeen.has(flatKey)) {
          audit.deduped_session_count += 1;
          dedupedOverlapping += 1;
          continue;
        }
        flatDedupSeen.add(flatKey);
        flatRows.push(row);
      }
    }

    for (const w of warnings) globalWarnings.push(`${label}: ${w}`);
  }

  const mergedRows: UsageAggregationRow[] = [];
  const hostSet = new Set<string>();
  for (const copies of groups.values()) {
    copies.sort((a, b) => compareSessionCandidates(b, a));
    const winner = copies[0]!;
    for (const loser of copies.slice(1)) {
      audits[loser.sourceAuditIndex]!.deduped_session_count++;
      dedupedOverlapping++;
    }
    const identified = copies.filter(c => c.rows[0]?.digest_identity);
    if (identified.length > 0 && identified.length < copies.length) {
      globalWarnings.push("Legacy and identified copies share a session start; only the preferred copy can be verified.");
    }
    const rows = identified.length > 1 && winner.rows[0]?.digest_identity
      ? unionSessionWindows(identified.map(c => c.rows), globalWarnings)
      : winner.rows;
    const sample = winner.rows[0]!;
    const hasCollision = !sample.external_entry && !copies.some(c => c.isLocal) &&
      starts.get(JSON.stringify([sample.source_id, sample.native_session_id]))?.multiple;
    const attributed = copies.find(c => c.repoRemote);
    const remote = attributed?.repoRemote;
    for (const row of rows) {
      // Preserve the canonical session ref unless distinct origins reused one native ID.
      if (hasCollision) {
        const start = winner.startTs;
        row.session_id += ":" + start;
        if (row.turn_id !== null) row.turn_id += ":" + start;
      }
      if (remote && !row.project_repo_remote) {
        row.project_id = "remote:" + remote;
        row.project_label = attributed?.rows[0]?.project_label || remote.split("/").at(-1) || remote;
        row.project_repo_remote = remote;
      }
      mergedRows.push(row);
      hostSet.add(row.host_id);
    }
  }
  for (const r of flatRows) {
    mergedRows.push(r);
    hostSet.add(r.host_id);
  }
  mergedRows.sort((a, b) => (a.timestamp_ms || 0) - (b.timestamp_ms || 0) ||
    (a.digest_identity?.occurrence ?? 0) - (b.digest_identity?.occurrence ?? 0));

  return {
    rows: mergedRows,
    summary: {
      included_local: includedLocal,
      digest_file_count: options.digests.length,
      host_ids: [...hostSet].sort((a, b) => a.localeCompare(b)),
      total_input_sessions: totalInputSessions,
      retained_sessions: groups.size,
      deduped_overlapping_sessions: dedupedOverlapping,
      external_flat_entry_count: externalFlatEntryCount,
      sources: audits,
      warnings: globalWarnings,
    },
  };
}

function compareSessionCandidates(left: CandidateSessionBundle, right: CandidateSessionBundle): number {
  if (left.eventCount !== right.eventCount) return left.eventCount - right.eventCount;
  if (left.totalTokens !== right.totalTokens) return left.totalTokens - right.totalTokens;
  if (left.lastEventTs !== right.lastEventTs) return left.lastEventTs - right.lastEventTs;
  if (left.isLocal !== right.isLocal) return left.isLocal ? 1 : -1;
  return left.collectedAt.localeCompare(right.collectedAt) || left.rows[0]!.host_id.localeCompare(right.rows[0]!.host_id);
}

function updateAuditDateRange(audit: UsageDigestSourceAudit, rows: readonly UsageAggregationRow[]): void {
  for (const row of rows) {
    if (!row.day || !/^\d{4}-\d{2}-\d{2}$/u.test(row.day)) continue;
    if (!audit.start_date || row.day < audit.start_date) audit.start_date = row.day;
    if (!audit.end_date || row.day > audit.end_date) audit.end_date = row.day;
  }
}
