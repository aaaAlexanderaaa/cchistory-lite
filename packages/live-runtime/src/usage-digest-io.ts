/**
 * Role: Zero-store filesystem and gzip I/O for `cchistory-lite-usage-digest/v1` files,
 * directory discovery, and in-memory multi-host dataset merging over live snapshots and digests.
 * Excludes pure dedup/calendar math (canonical) and CLI/TUI formatting (lite-cli / lite-tui).
 */

import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  USAGE_DIGEST_SCHEMA,
  type ReadStatus,
  type SessionTraceReport,
  type UsageBreakdownSnapshot,
  type UsageCalendarColorBy,
  type UsageCalendarFillMode,
  type UsageCalendarMetric,
  type UsageCalendarSnapshot,
  type UsageDiagnosticsReport,
  type UsageDigestMergeSummary,
  type UsageDigestV1,
  type UsageMatrixResult,
  type UsageMatrixSort,
  type UsageStatsDimension,
  type UsageStatsRollup,
  type UsageTimeBucket,
} from "@cchistory/domain";
import {
  buildMatrixFromRows,
  buildRollupFromRows,
  buildUsageCalendar,
  buildUsageDigestV1,
  computeUsageBreakdownFromRows,
  computeUsageDiagnosticsReport,
  computeUsageRollup,
  filterUsageRows,
  filterUsageRowsWithExcludedCount,
  mergeReadStatuses,
  mergeUsageSourcesToRows,
  parseUsageDigestInput,
  type DigestInputRecord,
  type SessionTraceOptions,
  type UsageAggregationRow,
  type UsageFilters,
} from "@cchistory/canonical";
import { attachProjectGitMetadata } from "./inventory-and-git.js";
import { resolveUsageBaseRowQuery } from "./snapshot-usage.js";
import { assertLiteSourceRoot, type LiveHistorySnapshot } from "./index.js";

/** Upper bound on decompressed bytes for a single gzipped usage digest (256 MiB). */
export const MAX_DIGEST_DECOMPRESSED_BYTES = 256 * 1024 * 1024;

export interface LoadUsageDigestsOptions {
  cwd?: string;
  homeDir?: string;
}

function expandHome(raw: string, cwd: string, homeDir?: string): string {
  const home = homeDir ?? os.homedir();
  const expanded =
    raw === "~" ? home : raw.startsWith("~/") || raw.startsWith("~\\") ? path.join(home, raw.slice(2)) : raw;
  return path.resolve(cwd, expanded);
}

function isGzipBuffer(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

export async function readUsageDigestFile(
  filePath: string,
  options: { homeDir?: string } = {},
): Promise<DigestInputRecord> {
  await assertLiteSourceRoot(filePath, { homeDir: options.homeDir });
  let rawBytes: Buffer;
  try {
    rawBytes = await readFile(filePath);
  } catch (error) {
    throw new Error(`Could not read usage digest ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  let text: string;
  if (isGzipBuffer(rawBytes) || filePath.toLowerCase().endsWith(".gz")) {
    try {
      const inflated = gunzipSync(rawBytes, { maxOutputLength: MAX_DIGEST_DECOMPRESSED_BYTES });
      text = inflated.toString("utf8");
    } catch (error) {
      throw new Error(
        `Could not decompress gzip usage digest ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    text = rawBytes.toString("utf8");
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON in usage digest ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  return {
    digest: parseUsageDigestInput(parsedJson, filePath),
    filePath,
  };
}

export async function loadUsageDigests(
  inputPaths: readonly string[],
  options: LoadUsageDigestsOptions = {},
): Promise<DigestInputRecord[]> {
  const cwd = options.cwd ?? process.cwd();
  const records: DigestInputRecord[] = [];
  const seenFiles = new Set<string>();

  for (const rawInput of inputPaths) {
    const resolved = expandHome(rawInput, cwd, options.homeDir);
    await assertLiteSourceRoot(resolved, { homeDir: options.homeDir });
    let info;
    try {
      info = await stat(resolved);
    } catch (error) {
      throw new Error(`Usage digest path not found (${rawInput}): ${error instanceof Error ? error.message : String(error)}`);
    }

    if (info.isFile()) {
      if (!seenFiles.has(resolved)) {
        seenFiles.add(resolved);
        records.push(await readUsageDigestFile(resolved, { homeDir: options.homeDir }));
      }
      continue;
    }

    if (!info.isDirectory()) {
      throw new Error(`Usage digest path must be a file or directory: ${rawInput}`);
    }

    const entries = await readdir(resolved, { withFileTypes: true });
    const candidateFiles = entries
      .filter((entry) => {
        if (!entry.isFile() || entry.name.startsWith(".")) return false;
        const lower = entry.name.toLowerCase();
        return lower.endsWith(".json") || lower.endsWith(".json.gz");
      })
      .map((entry) => path.join(resolved, entry.name))
      .sort((a, b) => a.localeCompare(b));

    let matchedInDir = 0;
    for (const candidate of candidateFiles) {
      if (seenFiles.has(candidate)) continue;
      // In a directory scan, silently skip unrelated JSON files (e.g. pricing configs),
      // while failing loudly on corrupt JSON or broken digest files.
      let rawBytes: Buffer;
      try {
        rawBytes = await readFile(candidate);
      } catch (error) {
        throw new Error(`Could not read ${candidate}: ${error instanceof Error ? error.message : String(error)}`);
      }
      let text: string;
      if (isGzipBuffer(rawBytes) || candidate.toLowerCase().endsWith(".gz")) {
        try {
          text = gunzipSync(rawBytes, { maxOutputLength: MAX_DIGEST_DECOMPRESSED_BYTES }).toString("utf8");
        } catch (error) {
          throw new Error(`Could not decompress ${candidate}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        text = rawBytes.toString("utf8");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new Error(`Invalid JSON in ${candidate}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const schemaVal = (parsed as Record<string, unknown>).schema;
      if (schemaVal !== USAGE_DIGEST_SCHEMA) continue;

      seenFiles.add(candidate);
      records.push({
        digest: parseUsageDigestInput(parsed, candidate),
        filePath: candidate,
      });
      matchedInDir += 1;
    }

    if (matchedInDir === 0) {
      throw new Error(
        `No ${USAGE_DIGEST_SCHEMA} files found in directory ${rawInput}. Expected .json or .json.gz usage digest files.`,
      );
    }
  }

  return records;
}

export async function writeUsageDigestFile(
  outputPath: string,
  digest: UsageDigestV1,
): Promise<{ bytes: number; gzipped: boolean }> {
  const gzipped = outputPath.toLowerCase().endsWith(".gz");
  const jsonText = gzipped ? JSON.stringify(digest) : `${JSON.stringify(digest, null, 2)}\n`;
  const payload = gzipped ? gzipSync(Buffer.from(jsonText, "utf8"), { level: 9 }) : Buffer.from(jsonText, "utf8");
  await writeFile(outputPath, payload);
  return { bytes: payload.byteLength, gzipped };
}

export async function collectLocalProjectGitRemotes(
  snapshot: LiveHistorySnapshot,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const projects = snapshot.listProjects();
  if (projects.length === 0) return map;
  const withGit = await attachProjectGitMetadata(projects);
  for (const project of withGit) {
    const remote = project.git?.repo_remote ?? project.repo_remote;
    if (remote) map.set(project.project_id, remote);
  }
  return map;
}

export interface CreateMergedUsageDatasetOptions {
  snapshot?: LiveHistorySnapshot;
  localHostId?: string;
  localProjectGitRemotes?: ReadonlyMap<string, string>;
  digests: readonly DigestInputRecord[];
}

/**
 * In-memory unified usage dataset combining optional local live scan rows with zero or more
 * loaded cross-host/rotated-backup usage digests. Re-buckets lazily on timezone/week-mode changes.
 */
export class MergedUsageDataset {
  readonly localSnapshot?: LiveHistorySnapshot;
  readonly localHostId?: string;
  readonly localProjectGitRemotes?: ReadonlyMap<string, string>;
  readonly digests: readonly DigestInputRecord[];
  private readonly mergedCache = new Map<string, { rows: UsageAggregationRow[]; summary: UsageDigestMergeSummary }>();

  constructor(options: CreateMergedUsageDatasetOptions) {
    this.localSnapshot = options.snapshot;
    this.localHostId = options.localHostId;
    this.localProjectGitRemotes = options.localProjectGitRemotes;
    this.digests = options.digests;
  }

  get hasExternalDigests(): boolean {
    return this.digests.length > 0;
  }

  private resolveMerged(filters: UsageFilters = {}): { rows: UsageAggregationRow[]; summary: UsageDigestMergeSummary } {
    const { cacheKey, timeOptions } = resolveUsageBaseRowQuery(filters);
    const cached = this.mergedCache.get(cacheKey);
    if (cached) return cached;

    const localRows = this.localSnapshot?.extractUsageBaseRows(timeOptions);
    const merged = mergeUsageSourcesToRows({
      localRows,
      localHostId: this.localHostId ?? this.localSnapshot?.data.host.hostname,
      localProjectGitRemotes: this.localProjectGitRemotes,
      digests: this.digests,
      timeOptions,
    });
    if (this.mergedCache.size >= 8) {
      const oldest = this.mergedCache.keys().next().value;
      if (oldest !== undefined) this.mergedCache.delete(oldest);
    }
    this.mergedCache.set(cacheKey, merged);
    return merged;
  }

  getReadStatus(directoryScope?: string, diagnostics: "complete" | "observed" = "complete"): ReadStatus {
    return mergeReadStatuses([
      this.localSnapshot?.getReadStatus(directoryScope, diagnostics),
      ...this.digests.map((item) => item.digest.read_status),
    ]);
  }

  getMergeSummary(filters: UsageFilters = {}): UsageDigestMergeSummary {
    return this.resolveMerged(filters).summary;
  }

  getBaseRows(filters: UsageFilters = {}): readonly UsageAggregationRow[] {
    return this.resolveMerged(filters).rows;
  }

  private buildSourceData() {
    if (!this.localSnapshot) return undefined;
    return {
      listResolvedTurns: () => this.localSnapshot!.data.turns,
      listResolvedSessions: () => this.localSnapshot!.data.sessions,
      listSources: () => this.localSnapshot!.data.sources,
      listProjects: () => this.localSnapshot!.data.projects,
      listSessionContributions: () => this.localSnapshot!.data.session_contributions,
      listSessionFamilies: () => this.localSnapshot!.listSessionFamilies(),
      listRelatedWork: () => this.localSnapshot!.data.related_work,
    };
  }

  getUsageDiagnostics(filters: UsageFilters = {}): UsageDiagnosticsReport {
    const { rows } = this.resolveMerged(filters);
    const sessionsById = this.localSnapshot
      ? new Map(this.localSnapshot.data.sessions.map((s) => [s.id, s]))
      : undefined;
    const filtered = filterUsageRows(rows, filters, sessionsById);
    return computeUsageDiagnosticsReport({
      rows: filtered,
      filters,
      sourceData: this.buildSourceData() ?? {
        listResolvedTurns: () => [],
        listResolvedSessions: () => [],
        listSources: () => [],
        listProjects: () => [],
      },
    }).report;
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
    const filters = options.filters ?? {};
    const { rows, summary } = this.resolveMerged(filters);
    return computeUsageBreakdownFromRows({
      base_rows: rows,
      filters,
      time_dimension: options.time_dimension,
      matrix_dimensions: options.matrix_dimensions,
      sort_by: options.sort_by,
      cached_diagnostics: options.cached_diagnostics,
      include_diagnostics: options.include_diagnostics,
      include_sessions: options.include_sessions,
      source_data: this.buildSourceData(),
      digest_merge: summary,
    });
  }

  getUsageRollup(
    dimension: UsageStatsDimension,
    filters: UsageFilters = {},
    options: { cached_diagnostics?: UsageDiagnosticsReport } = {},
  ): UsageStatsRollup {
    const { rows } = this.resolveMerged(filters);
    if (dimension === "session" && this.localSnapshot) {
      return computeUsageRollup({
        dimension,
        filters,
        cached_base_rows: rows,
        cached_diagnostics: options.cached_diagnostics,
        ...this.buildSourceData()!,
      });
    }
    const sessionsById = this.localSnapshot
      ? new Map(this.localSnapshot.data.sessions.map((s) => [s.id, s]))
      : undefined;
    const { rows: filtered, excludedCount } = filterUsageRowsWithExcludedCount(rows, filters, sessionsById);
    return buildRollupFromRows(dimension, filtered, excludedCount, filters);
  }

  getUsageMatrix(
    dimensions: readonly UsageStatsDimension[],
    filters: UsageFilters = {},
    sortBy: UsageMatrixSort = "adjusted_cost",
  ): UsageMatrixResult {
    const { rows } = this.resolveMerged(filters);
    const sessionsById = this.localSnapshot
      ? new Map(this.localSnapshot.data.sessions.map((s) => [s.id, s]))
      : undefined;
    const { rows: filtered, excludedCount } = filterUsageRowsWithExcludedCount(rows, filters, sessionsById);
    return buildMatrixFromRows(dimensions, filtered, excludedCount, filters, sortBy);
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
    const { rows } = this.resolveMerged(filters);
    const sessionsById = this.localSnapshot
      ? new Map(this.localSnapshot.data.sessions.map((s) => [s.id, s]))
      : undefined;
    // Apply non-date dimension filters first so data_min_date / data_max_date reflect the active
    // slice even when panning across calendar windows; date clamping happens inside buildUsageCalendar.
    const dimensionOnlyFilters: UsageFilters = {
      ...filters,
      after_date: undefined,
      before_date: undefined,
      after_ts: undefined,
      before_ts: undefined,
    };
    const filtered = filterUsageRows(rows, dimensionOnlyFilters, sessionsById);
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

  getSessionTrace(
    options: Omit<SessionTraceOptions, "sessionId"> & { sessionId?: string; sessionRef?: string; turnRef?: string },
  ): SessionTraceReport | undefined {
    return this.localSnapshot?.getSessionTrace(options);
  }

  buildDigest(options: {
    hostId: string;
    originLabel?: string;
    collectedAt?: string;
    filters?: UsageFilters;
  }): UsageDigestV1 {
    const filters = options.filters ?? {};
    const { rows } = this.resolveMerged(filters);
    const sessionsById = this.localSnapshot
      ? new Map(this.localSnapshot.data.sessions.map((s) => [s.id, s]))
      : undefined;
    const filtered = filterUsageRows(rows, filters, sessionsById);
    const hasAnyReadStatus =
      Boolean(this.localSnapshot) || this.digests.some((item) => item.digest.read_status !== undefined);
    return buildUsageDigestV1({
      rows: filtered,
      hostId: options.hostId,
      originLabel: options.originLabel,
      collectedAt: options.collectedAt,
      readStatus: hasAnyReadStatus ? this.getReadStatus() : undefined,
      projectGitRemotes: this.localProjectGitRemotes,
      timeRange:
        filters.after_date || filters.before_date || filters.after_ts !== undefined || filters.before_ts !== undefined
          ? {
              ...(filters.after_ts !== undefined ? { start_ts: filters.after_ts } : {}),
              ...(filters.before_ts !== undefined ? { end_ts: filters.before_ts } : {}),
              ...(filters.after_date ? { start_date: filters.after_date } : {}),
              ...(filters.before_date ? { end_date: filters.before_date } : {}),
            }
          : undefined,
    });
  }
}

export function createMergedUsageDataset(options: CreateMergedUsageDatasetOptions): MergedUsageDataset {
  return new MergedUsageDataset(options);
}
