/**
 * Role: CLI `stats` option parsing, pricing/multiplier config loading, multi-host
 * usage digest export/merge, and calendar/table command execution for CC History Lite.
 * Excludes human table formatting (stats-render.ts), calendar ANSI drawing
 * (stats-calendar-render.ts), and core usage math (canonical via live-runtime).
 */

import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ProjectIdentity,
  SessionExecutionRole,
  SessionProjection,
  SessionTraceTurnRow,
  SourceStatus,
  UsageBreakdownSnapshot,
  UsageCalendarColorBy,
  UsageCalendarFillMode,
  UsageCalendarMetric,
  UsageCalendarPalette,
  UsageCalendarSnapshot,
  UsageCalendarTheme,
  UsageDiagnosticsReport,
  UsageMatrixResult,
  UsageMatrixSort,
  UsagePricingConfig,
  UsageStatsDimension,
  UsageStatsRollup,
  UsageTimeBucket,
  UsageWeekMode,
} from "@cchistory/domain";
import {
  UNASSIGNED_PROJECT_KEY,
  buildPricingConfigTemplate,
  collectLocalProjectGitRemotes,
  createMergedUsageDataset,
  getBuiltinRuleById,
  loadUsageDigests,
  mergeUsagePricingConfigs,
  normalizeRoleToken,
  parseDateEnd,
  parseDateOrRelativeStart,
  parseMultiplierRuleSpec,
  parseUsagePricingInput,
  resolveDefaultTimeBucket,
  resolveEffectiveQuotaLimitUsd,
  resolveUsageTimezone,
  writeUsageDigestFile,
  type LiveHistorySnapshot,
  type MergedUsageDataset,
  type UsageFilters,
} from "@cchistory/live-runtime";
import type { JsonOutputMode } from "./json-v2.js";
import { renderCalendarStats, type CliCalendarRenderMode } from "./stats-calendar-render.js";
import { renderEnhancedStats } from "./stats-render.js";

export interface StatsCliIo {
  cwd: string;
  homeDir?: string;
  hostname?: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  isTTY: boolean;
  now?: () => number;
  columns?: number;
}

export interface ParsedStatsArgs {
  values: Map<string, string[]>;
  booleans: Set<string>;
}

/** A slot filter includes each of its native roots, while an instance reference selects one. */
export function resolveSourceFilterIds(
  snapshot: LiveHistorySnapshot, ref: string, requireSource: (snapshot: LiveHistorySnapshot, ref: string) => SourceStatus,
): string[] {
  const roots = snapshot.listSources().filter(source => source.slot_id === ref || source.platform === ref);
  return roots.length ? roots.map(source => source.id) : [requireSource(snapshot, ref).id];
}

export interface StatsCommandDeps {
  UsageError: new (message: string, code?: string) => Error;
  requireSource: (snapshot: LiveHistorySnapshot, ref: string) => SourceStatus;
  requireProject: (snapshot: LiveHistorySnapshot, ref: string) => ProjectIdentity;
  requireSession?: (snapshot: LiveHistorySnapshot, ref: string) => SessionProjection;
  assertSafeExportDestination: (
    outputPath: string,
    snapshot: LiveHistorySnapshot | undefined,
    homeDir: string | undefined,
    extraSourceRoots?: readonly string[],
  ) => Promise<void>;
  renderMeta: (line: string) => string;
  renderDashRow: (line: string) => string;
  emitOutput: (
    io: StatsCliIo,
    jsonMode: JsonOutputMode,
    payload: Record<string, unknown>,
    text: string,
    snapshot: LiveHistorySnapshot | undefined,
    directoryScope?: string,
    includeDiagnostics?: boolean,
  ) => void;
  jsonSchema: string;
}

export type DiagnosticStatsByView = "family" | "tool" | "turn";

const VALID_DIMENSIONS = new Set<UsageStatsDimension>([
  "source",
  "project",
  "model",
  "host",
  "role",
  "session",
  "hour",
  "hour_of_day",
  "day",
  "week",
  "month",
]);
const DIAGNOSTIC_BY_VIEWS = new Set<DiagnosticStatsByView>(["family", "tool", "turn"]);
const VALID_WEEK_MODES = new Set<UsageWeekMode>(["rolling_7d", "iso_week", "custom_reset"]);
const VALID_SORTS = new Set<UsageMatrixSort>(["adjusted_cost", "list_cost", "tokens", "turns", "label"]);
const VALID_CALENDAR_COLOR_BY = new Set<UsageCalendarColorBy>([
  "source",
  "model",
  "project",
  "host",
  "role",
  "mix",
  "intensity",
]);
const VALID_CALENDAR_METRICS = new Set<UsageCalendarMetric>(["adjusted_cost", "tokens", "list_cost", "calls"]);
const VALID_CALENDAR_FILLS = new Set<UsageCalendarFillMode>(["stipple", "scaled", "full"]);
const VALID_CALENDAR_MODES = new Set<CliCalendarRenderMode>(["auto", "3x1", "2x1", "1x1", "treemap", "compact"]);
const VALID_CALENDAR_THEMES = new Set<UsageCalendarTheme>(["dark", "light"]);
const VALID_CALENDAR_PALETTES = new Set<UsageCalendarPalette>(["sage", "rose", "teal"]);

function expandHomePath(raw: string, cwd: string, homeDir?: string): string {
  const home = homeDir ?? os.homedir();
  const expanded = raw === "~" ? home : raw.startsWith("~/") || raw.startsWith("~\\") ? path.join(home, raw.slice(2)) : raw;
  return path.resolve(cwd, expanded);
}

function parseSingleValue(
  parsed: ParsedStatsArgs,
  name: string,
  UsageError: StatsCommandDeps["UsageError"],
): string | undefined {
  const entries = parsed.values.get(name) ?? [];
  if (entries.length > 1) throw new UsageError(`--${name} may only be specified once.`);
  return entries.at(-1);
}

export function parseStatsByOption(
  rawValues: readonly string[],
  UsageError: StatsCommandDeps["UsageError"],
): { dimensions: UsageStatsDimension[]; diagnosticView?: DiagnosticStatsByView } {
  const result: UsageStatsDimension[] = [];
  const seen = new Set<UsageStatsDimension>();
  const diagnosticViews: DiagnosticStatsByView[] = [];
  for (const raw of rawValues) {
    for (const part of raw.split(",")) {
      const normalized = part.trim().toLowerCase();
      if (!normalized) continue;
      if (DIAGNOSTIC_BY_VIEWS.has(normalized as DiagnosticStatsByView)) {
        const view = normalized as DiagnosticStatsByView;
        if (!diagnosticViews.includes(view)) diagnosticViews.push(view);
        continue;
      }
      if (!VALID_DIMENSIONS.has(normalized as UsageStatsDimension)) {
        throw new UsageError(
          `--by dimensions must be source, project, model, host, role, session, family, tool, turn, hour, hour_of_day, day, week, or month; received ${JSON.stringify(part.trim())}.`,
        );
      }
      const dim = normalized as UsageStatsDimension;
      if (!seen.has(dim)) {
        seen.add(dim);
        result.push(dim);
      }
    }
  }
  if (rawValues.length > 0 && result.length === 0 && diagnosticViews.length === 0) {
    throw new UsageError("--by requires at least one dimension.");
  }
  if (diagnosticViews.length > 1 || (diagnosticViews.length === 1 && result.length > 0)) {
    throw new UsageError("--by family, tool, and turn are standalone diagnostic views and cannot be combined with matrix dimensions.");
  }
  return { dimensions: result, diagnosticView: diagnosticViews[0] };
}

export function parseStatsDimensions(
  rawValues: readonly string[],
  UsageError: StatsCommandDeps["UsageError"],
): UsageStatsDimension[] {
  return parseStatsByOption(rawValues, UsageError).dimensions;
}

function parseAliasArg(raw: string, UsageError: StatsCommandDeps["UsageError"]): { rawModel: string; targetModel: string } {
  const eqIndex = raw.indexOf("=");
  const rawModel = eqIndex > 0 ? raw.slice(0, eqIndex).trim() : "";
  const targetModel = eqIndex > 0 ? raw.slice(eqIndex + 1).trim() : "";
  if (!rawModel || !targetModel) {
    throw new UsageError(`--alias must use <raw-model>=<catalog-model>; received ${JSON.stringify(raw)}.`);
  }
  return { rawModel, targetModel };
}

async function readPricingFile(
  filePath: string,
  UsageError: StatsCommandDeps["UsageError"],
): Promise<UsagePricingConfig> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    throw new UsageError(`Cannot read pricing config file ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return parseUsagePricingInput(JSON.parse(content));
  } catch (error) {
    throw new UsageError(`Invalid pricing config JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function loadCliPricingConfig(options: {
  parsed: ParsedStatsArgs;
  cwd: string;
  homeDir?: string;
  envPricingPath?: string;
  UsageError: StatsCommandDeps["UsageError"];
}): Promise<{ config: UsagePricingConfig; explicitQuotaUsd?: number; loadedFiles: string[] }> {
  const { parsed, cwd, homeDir, envPricingPath, UsageError } = options;
  const layers: UsagePricingConfig[] = [];
  const loadedFiles: string[] = [];

  if (envPricingPath?.trim()) {
    const resolvedEnvPath = expandHomePath(envPricingPath.trim(), cwd, homeDir);
    layers.push(await readPricingFile(resolvedEnvPath, UsageError));
    loadedFiles.push(resolvedEnvPath);
  }
  for (const fileArg of parsed.values.get("pricing") ?? []) {
    const resolved = expandHomePath(fileArg, cwd, homeDir);
    layers.push(await readPricingFile(resolved, UsageError));
    loadedFiles.push(resolved);
  }

  const inline: UsagePricingConfig = {
    schema: "cchistory-lite-pricing/v2",
    ...(parsed.booleans.has("no-builtin-rules") ? { use_builtin_rules: false } : {}),
    aliases: {},
    multipliers: {},
    rules: [],
  };

  const tzFlag = parseSingleValue(parsed, "tz", UsageError);
  if (tzFlag) {
    try {
      inline.timezone = resolveUsageTimezone(tzFlag);
    } catch {
      throw new UsageError(`Invalid timezone for --tz: ${JSON.stringify(tzFlag)}.`);
    }
  }

  const weekModeRaw = parseSingleValue(parsed, "week-mode", UsageError);
  if (weekModeRaw) {
    if (!VALID_WEEK_MODES.has(weekModeRaw as UsageWeekMode)) {
      throw new UsageError(`--week-mode must be rolling_7d, iso_week, or custom_reset; received ${JSON.stringify(weekModeRaw)}.`);
    }
    inline.quota = { ...(inline.quota ?? {}), week_mode: weekModeRaw as UsageWeekMode };
  }

  let explicitQuotaUsd: number | undefined;
  const quotaRaw = parseSingleValue(parsed, "quota", UsageError);
  if (quotaRaw !== undefined) {
    const quotaUsd = Number(quotaRaw);
    if (!Number.isFinite(quotaUsd) || quotaUsd <= 0) {
      throw new UsageError(`--quota must be a positive USD number; received ${JSON.stringify(quotaRaw)}.`);
    }
    explicitQuotaUsd = quotaUsd;
    inline.quota = { ...(inline.quota ?? {}), custom_usd: quotaUsd };
  }

  for (const rawAlias of parsed.values.get("alias") ?? []) {
    const { rawModel, targetModel } = parseAliasArg(rawAlias, UsageError);
    inline.aliases![rawModel] = targetModel;
  }

  const applyMultiplier = (raw: string, flagName: string, field: "model" | "cache_read" | "cache_write") => {
    const eqIndex = raw.lastIndexOf("=");
    if (eqIndex > 0) {
      const candidateId = raw.slice(0, eqIndex).trim();
      const builtinTarget = getBuiltinRuleById(candidateId);
      if (builtinTarget) {
        const value = Number(raw.slice(eqIndex + 1).trim());
        if (!Number.isFinite(value) || value < 0) {
          throw new UsageError(`${flagName} expects <rule-id>=<number> (>= 0); received ${JSON.stringify(raw)}.`);
        }
        inline.rules!.push({
          id: builtinTarget.id,
          ...(field === "model" ? { multiply: value } : { parts: { [field]: value } }),
        });
        return;
      }
    }

    const ruleField = field === "model" ? "multiply" : field;
    let parsedRule;
    try {
      parsedRule = parseMultiplierRuleSpec(raw, ruleField, "cli");
    } catch (error) {
      throw new UsageError(`${flagName}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const value = field === "model" ? parsedRule.multiply! : parsedRule.parts![field]!;
    const match = parsedRule.match;
    if (!match) {
      inline.default_multipliers = { ...(inline.default_multipliers ?? {}), [field]: value };
      return;
    }
    const singlePlainModel =
      match.source === undefined &&
      match.role === undefined &&
      match.agent === undefined &&
      typeof match.model === "string" &&
      !match.model.includes("*");
    if (singlePlainModel) {
      const modelKey = match.model as string;
      inline.multipliers![modelKey] = { ...(inline.multipliers![modelKey] ?? {}), [field]: value };
      return;
    }
    inline.rules!.push(parsedRule);
  };
  for (const raw of parsed.values.get("multiplier") ?? []) applyMultiplier(raw, "--multiplier", "model");
  for (const raw of parsed.values.get("cache-read-multiplier") ?? []) applyMultiplier(raw, "--cache-read-multiplier", "cache_read");
  for (const raw of parsed.values.get("cache-write-multiplier") ?? []) applyMultiplier(raw, "--cache-write-multiplier", "cache_write");

  layers.push(inline);
  return {
    config: mergeUsagePricingConfigs(...layers),
    explicitQuotaUsd,
    loadedFiles,
  };
}

function parseRoleFilters(
  rawValues: readonly string[],
  UsageError: StatsCommandDeps["UsageError"],
): SessionExecutionRole[] | undefined {
  if (rawValues.length === 0) return undefined;
  const result: SessionExecutionRole[] = [];
  for (const raw of rawValues) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const role = normalizeRoleToken(trimmed);
      if (!role) {
        throw new UsageError(
          `--role must be main, subagent, or custom_agent; received ${JSON.stringify(trimmed)}.`,
        );
      }
      if (!result.includes(role)) result.push(role);
    }
  }
  return result.length > 0 ? result : undefined;
}

export async function runStatsCommand(options: {
  parsed: ParsedStatsArgs;
  snapshot?: LiveHistorySnapshot;
  io: StatsCliIo;
  jsonMode: JsonOutputMode;
  directoryScope?: string;
  deps: StatsCommandDeps;
}): Promise<void> {
  const { parsed, snapshot, io, jsonMode, directoryScope, deps } = options;
  const { UsageError, requireProject, requireSource, requireSession, assertSafeExportDestination, emitOutput, jsonSchema } = deps;

  const sortRaw = parseSingleValue(parsed, "sort", UsageError);
  const sortBy: UsageMatrixSort = sortRaw
    ? VALID_SORTS.has(sortRaw as UsageMatrixSort)
      ? (sortRaw as UsageMatrixSort)
      : (() => {
          throw new UsageError(`--sort must be adjusted_cost, list_cost, tokens, turns, or label; received ${JSON.stringify(sortRaw)}.`);
        })()
    : "adjusted_cost";

  const { dimensions, diagnosticView } = parseStatsByOption(parsed.values.get("by") ?? [], UsageError);
  const anomaliesOnly = parsed.booleans.has("anomalies");

  const digestPaths = parsed.values.get("digest") ?? [];
  const noLocal = parsed.booleans.has("no-local");
  if (noLocal && digestPaths.length === 0) {
    throw new UsageError("--no-local requires at least one --digest <file-or-dir>.");
  }

  const homeRaw = parseSingleValue(parsed, "home", UsageError);
  const effectiveHomeDir = homeRaw ? expandHomePath(homeRaw, io.cwd, io.homeDir) : io.homeDir;
  const exportDigestTarget = parseSingleValue(parsed, "export-digest", UsageError);
  const hostIdOpt = parseSingleValue(parsed, "host-id", UsageError);
  const originLabel = parseSingleValue(parsed, "origin", UsageError);
  const withGit = parsed.booleans.has("with-git");

  const calendarByRaw = parseSingleValue(parsed, "calendar-by", UsageError)?.toLowerCase();
  const calendarMetricRaw = parseSingleValue(parsed, "calendar-metric", UsageError)?.toLowerCase();
  const calendarFillRaw = parseSingleValue(parsed, "calendar-fill", UsageError)?.toLowerCase();
  const calendarModeRaw = parseSingleValue(parsed, "calendar-mode", UsageError)?.toLowerCase();
  const calendarThemeRaw = parseSingleValue(parsed, "calendar-theme", UsageError)?.toLowerCase();
  const calendarPaletteRaw = parseSingleValue(parsed, "calendar-palette", UsageError)?.toLowerCase();
  const calendarRequested =
    parsed.booleans.has("calendar") ||
    calendarByRaw !== undefined ||
    calendarMetricRaw !== undefined ||
    calendarFillRaw !== undefined ||
    calendarModeRaw !== undefined ||
    calendarThemeRaw !== undefined ||
    calendarPaletteRaw !== undefined;

  const calendarColorBy: UsageCalendarColorBy = calendarByRaw
    ? VALID_CALENDAR_COLOR_BY.has(calendarByRaw as UsageCalendarColorBy)
      ? (calendarByRaw as UsageCalendarColorBy)
      : (() => {
          throw new UsageError(
            `--calendar-by must be source, model, project, host, role, mix, or intensity; received ${JSON.stringify(calendarByRaw)}.`,
          );
        })()
    : "source";

  const calendarMetric: UsageCalendarMetric = calendarMetricRaw
    ? VALID_CALENDAR_METRICS.has(calendarMetricRaw as UsageCalendarMetric)
      ? (calendarMetricRaw as UsageCalendarMetric)
      : (() => {
          throw new UsageError(
            `--calendar-metric must be adjusted_cost, tokens, list_cost, or calls; received ${JSON.stringify(calendarMetricRaw)}.`,
          );
        })()
    : "adjusted_cost";

  const calendarFill: UsageCalendarFillMode = calendarFillRaw
    ? VALID_CALENDAR_FILLS.has(calendarFillRaw as UsageCalendarFillMode)
      ? (calendarFillRaw as UsageCalendarFillMode)
      : (() => {
          throw new UsageError(`--calendar-fill must be stipple, scaled, or full; received ${JSON.stringify(calendarFillRaw)}.`);
        })()
    : "stipple";

  const calendarMode: CliCalendarRenderMode = calendarModeRaw
    ? VALID_CALENDAR_MODES.has(calendarModeRaw as CliCalendarRenderMode)
      ? (calendarModeRaw as CliCalendarRenderMode)
      : (() => {
          throw new UsageError(`--calendar-mode must be auto, 3x1, 2x1, 1x1, treemap, or compact; received ${JSON.stringify(calendarModeRaw)}.`);
        })()
    : "auto";

  const calendarTheme: UsageCalendarTheme = calendarThemeRaw
    ? VALID_CALENDAR_THEMES.has(calendarThemeRaw as UsageCalendarTheme)
      ? (calendarThemeRaw as UsageCalendarTheme)
      : (() => {
          throw new UsageError(`--calendar-theme must be dark or light; received ${JSON.stringify(calendarThemeRaw)}.`);
        })()
    : "dark";

  const calendarPalette: UsageCalendarPalette = calendarPaletteRaw
    ? VALID_CALENDAR_PALETTES.has(calendarPaletteRaw as UsageCalendarPalette)
      ? (calendarPaletteRaw as UsageCalendarPalette)
      : (() => {
          throw new UsageError(`--calendar-palette must be sage, rose, or teal; received ${JSON.stringify(calendarPaletteRaw)}.`);
        })()
    : "sage";

  const loadedDigests =
    digestPaths.length > 0
      ? await loadUsageDigests(digestPaths, { cwd: io.cwd, homeDir: io.homeDir }).catch((error) => {
          throw new UsageError(error instanceof Error ? error.message : String(error));
        })
      : [];

  const localGitRemotes =
    withGit && snapshot ? await collectLocalProjectGitRemotes(snapshot) : undefined;
  const localHostId = hostIdOpt ?? io.hostname ?? snapshot?.data.host.hostname ?? os.hostname();

  const useMergedDataset = loadedDigests.length > 0 || exportDigestTarget !== undefined || !snapshot;
  const dataset: MergedUsageDataset | undefined = useMergedDataset
    ? createMergedUsageDataset({
        snapshot: noLocal ? undefined : snapshot,
        localHostId,
        localProjectGitRemotes: localGitRemotes,
        digests: loadedDigests,
      })
    : undefined;

  const projectRefs = parsed.values.get("project") ?? [];
  const projectIds = projectRefs.map((ref) => {
    if (ref.trim().toLowerCase() === UNASSIGNED_PROJECT_KEY) return UNASSIGNED_PROJECT_KEY;
    if (snapshot && !useMergedDataset) return requireProject(snapshot, ref).project_id;
    if (snapshot) {
      const matched = snapshot
        .listProjects()
        .find((p) => p.project_id === ref || p.slug === ref || p.display_name.toLowerCase() === ref.trim().toLowerCase());
      if (matched) {
        const remote = localGitRemotes?.get(matched.project_id) ?? matched.repo_remote;
        return remote ? `remote:${remote}` : matched.display_name;
      }
    }
    return ref.trim();
  });

  const rawSourceRefs = parsed.values.get("source") ?? [];
  const sourceIds = rawSourceRefs.flatMap((ref) => {
    if (snapshot && !useMergedDataset) return resolveSourceFilterIds(snapshot, ref, requireSource);
    if (snapshot) {
      const matched = snapshot
        .listSources()
        .find((s) => s.id === ref || s.slot_id === ref || s.platform === ref);
      return matched ? matched.platform : ref.trim();
    }
    return ref.trim();
  });

  const hostIds = (parsed.values.get("host") ?? []).flatMap((raw) =>
    raw.split(",").map((s) => s.trim()).filter(Boolean),
  );
  const roles = parseRoleFilters(parsed.values.get("role") ?? [], UsageError);

  const sessionRefs = parsed.values.get("session") ?? [];
  if (sessionRefs.length > 0 && !snapshot) {
    throw new UsageError("--session cannot be used with --no-local.");
  }
  const resolvedRootSessions = snapshot
    ? sessionRefs.map((ref) => {
        const session = requireSession ? requireSession(snapshot, ref) : snapshot.getSession(ref);
        if (!session) throw new UsageError(`Session not found: ${ref}.`, "reference_not_found");
        return session;
      })
    : [];
  const sessionIds =
    snapshot && resolvedRootSessions.length > 0
      ? [...new Set(resolvedRootSessions.flatMap((s) => snapshot.expandSessionFamilyIds(s.id)))]
      : undefined;
  const modelQueries = parsed.values.get("model") ?? [];

  const { config: pricingConfig, explicitQuotaUsd } = await loadCliPricingConfig({
    parsed,
    cwd: io.cwd,
    homeDir: io.homeDir,
    envPricingPath: process.env.CCHISTORY_PRICING_CONFIG,
    UsageError,
  });

  const timeZone = resolveUsageTimezone(pricingConfig.timezone);
  const weekMode = pricingConfig.quota?.week_mode ?? "rolling_7d";
  const nowMs = io.now?.() ?? Date.now();
  const timeOpts = { timezone: timeZone, week_mode: weekMode, now_ms: nowMs };

  let timePreset: UsageFilters["time_preset"] = "all";
  let afterTs: number | undefined;
  let beforeTs: number | undefined;
  let afterDate: string | undefined;
  let beforeDate: string | undefined;

  const sinceRaw = parseSingleValue(parsed, "since", UsageError);
  if (sinceRaw) {
    try {
      const bounds = parseDateOrRelativeStart(sinceRaw, timeOpts);
      timePreset = bounds.preset ?? "all";
      afterTs = bounds.after_ts;
      beforeTs = bounds.before_ts;
      afterDate = bounds.after_date;
      beforeDate = bounds.before_date;
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
  }

  const startRaw = parseSingleValue(parsed, "start", UsageError);
  const fromRaw = parseSingleValue(parsed, "from", UsageError);
  if (startRaw && fromRaw && startRaw.trim() !== fromRaw.trim()) {
    throw new UsageError("--start and --from cannot be specified with different values.");
  }
  const effectiveStartRaw = startRaw ?? fromRaw;
  if (effectiveStartRaw) {
    try {
      const bounds = parseDateOrRelativeStart(effectiveStartRaw, timeOpts);
      if (!sinceRaw && bounds.preset) timePreset = bounds.preset;
      afterTs = bounds.after_ts;
      afterDate = bounds.after_date;
      if (bounds.before_ts !== undefined) beforeTs = bounds.before_ts;
      if (bounds.before_date !== undefined) beforeDate = bounds.before_date;
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
  }

  const endRaw = parseSingleValue(parsed, "end", UsageError);
  const toRaw = parseSingleValue(parsed, "to", UsageError);
  if (endRaw && toRaw && endRaw.trim() !== toRaw.trim()) {
    throw new UsageError("--end and --to cannot be specified with different values.");
  }
  const effectiveEndRaw = endRaw ?? toRaw;
  if (effectiveEndRaw) {
    try {
      const bounds = parseDateEnd(effectiveEndRaw, timeOpts);
      beforeTs = bounds.before_ts;
      beforeDate = bounds.before_date;
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
  }

  const timeDimFromBy = dimensions.find(
    (d): d is UsageTimeBucket => d === "hour" || d === "hour_of_day" || d === "day" || d === "week" || d === "month",
  );
  const timeDimension: UsageTimeBucket =
    timeDimFromBy ??
    resolveDefaultTimeBucket({
      preset: timePreset,
      after_ts: afterTs,
      before_ts: beforeTs,
      now_ms: nowMs,
    });

  const filters: UsageFilters = {
    project_ids: projectIds.length > 0 ? projectIds : undefined,
    session_ids: sessionIds,
    source_ids: sourceIds.length > 0 ? sourceIds : undefined,
    host_ids: hostIds.length > 0 ? hostIds : undefined,
    roles,
    model_queries: modelQueries.length > 0 ? modelQueries : undefined,
    directory_scope: sessionIds || noLocal ? undefined : directoryScope,
    timezone: timeZone,
    week_mode: weekMode,
    now_ms: nowMs,
    time_dimension: timeDimension,
    time_preset: timePreset,
    after_ts: afterTs,
    before_ts: beforeTs,
    after_date: afterDate,
    before_date: beforeDate,
    pricing: pricingConfig,
    quota_limit_usd: resolveEffectiveQuotaLimitUsd(pricingConfig, timePreset, explicitQuotaUsd),
  };

  // Export usage digest if requested (`--export-digest <file|->`).
  let digestExportNotice: string | undefined;
  if (exportDigestTarget !== undefined && dataset) {
    const digest = dataset.buildDigest({
      hostId: localHostId,
      originLabel,
      collectedAt: new Date(nowMs).toISOString(),
      filters,
    });
    if (exportDigestTarget === "-") {
      io.stdout(`${JSON.stringify(digest, null, 2)}\n`);
      return;
    }
    const resolvedDest = expandHomePath(exportDigestTarget, io.cwd, effectiveHomeDir);
    await assertSafeExportDestination(resolvedDest, snapshot, effectiveHomeDir);
    const written = await writeUsageDigestFile(resolvedDest, digest);
    digestExportNotice = `${resolvedDest} (${digest.sessions?.length ?? 0} sessions, ${written.bytes} bytes${written.gzipped ? ", gzip" : ""})`;
    if (jsonMode !== "none") {
      io.stderr(`Wrote usage digest to ${digestExportNotice}\n`);
    }
  }

  let calendar: UsageCalendarSnapshot | undefined;
  let effectiveBreakdownFilters = filters;
  if (calendarRequested) {
    calendar = dataset
      ? dataset.getUsageCalendar({
          filters,
          metric: calendarMetric,
          colorBy: calendarColorBy,
          fillMode: calendarFill,
          startDate: afterDate,
          endDate: beforeDate,
          nowMs,
        })
      : snapshot!.getUsageCalendar({
          filters,
          metric: calendarMetric,
          colorBy: calendarColorBy,
          fillMode: calendarFill,
          startDate: afterDate,
          endDate: beforeDate,
          nowMs,
        });
    // Align summary breakdown to the exact calendar wall window (e.g. when clamped to 1 year).
    if (calendar.clamped_to_max_year) {
      effectiveBreakdownFilters = {
        ...filters,
        after_date: calendar.start_date,
        before_date: calendar.end_date,
        after_ts: undefined,
        before_ts: undefined,
      };
    }
  }

  const matrixDims: UsageStatsDimension[] = dimensions.length >= 2 ? dimensions : ["project", "model", "source", timeDimension];
  const breakdown: UsageBreakdownSnapshot = dataset
    ? dataset.getUsageBreakdown({
        filters: effectiveBreakdownFilters,
        time_dimension: timeDimension,
        matrix_dimensions: matrixDims,
        sort_by: sortBy,
      })
    : snapshot!.getUsageBreakdown({
        filters: effectiveBreakdownFilters,
        time_dimension: timeDimension,
        matrix_dimensions: matrixDims,
        sort_by: sortBy,
      });

  const exportTarget = parseSingleValue(parsed, "export-pricing", UsageError);
  if (exportTarget !== undefined) {
    const template = buildPricingConfigTemplate(breakdown.model_resolutions, pricingConfig, timeZone);
    const jsonText = `${JSON.stringify(template, null, 2)}\n`;
    if (exportTarget === "-") {
      io.stdout(jsonText);
      return;
    }
    const resolvedDest = expandHomePath(exportTarget, io.cwd, effectiveHomeDir);
    await assertSafeExportDestination(resolvedDest, snapshot, effectiveHomeDir);
    await writeFile(resolvedDest, jsonText, "utf8");
    if (jsonMode !== "none") {
      io.stderr(`Wrote pricing template to ${resolvedDest}\n`);
    }
  }

  const singleDim = dimensions.length === 1 ? dimensions[0] : undefined;
  const rollup: UsageStatsRollup | undefined = singleDim
    ? selectRollup(dataset ?? snapshot!, breakdown, singleDim, effectiveBreakdownFilters)
    : undefined;
  const matrix: UsageMatrixResult | undefined = dimensions.length >= 2 ? breakdown.matrix : undefined;
  const explainPricing = parsed.booleans.has("explain-pricing");
  const turnRows: Array<SessionTraceTurnRow & { session_id: string }> | undefined =
    diagnosticView === "turn" && snapshot
      ? collectTurnDiagnosticRows(snapshot, resolvedRootSessions, breakdown, effectiveBreakdownFilters)
      : undefined;

  const includeDiagnostics = parsed.booleans.has("diagnostics");
  const includeFullUsageDiagnostics = includeDiagnostics || jsonMode === "canonical";
  const usageDiagnosticsPayload = breakdown.diagnostics
    ? includeFullUsageDiagnostics
      ? breakdown.diagnostics
      : summarizeUsageDiagnostics(breakdown.diagnostics)
    : undefined;
  const breakdownPayload =
    dimensions.length === 0 && !diagnosticView && !anomaliesOnly
      ? !includeFullUsageDiagnostics && breakdown.diagnostics
        ? { ...breakdown, diagnostics: usageDiagnosticsPayload }
        : breakdown
      : undefined;

  const payload: Record<string, unknown> = {
    schema: jsonSchema,
    kind: "stats",
    overview: breakdown.overview,
    rollup,
    ...(calendar ? { calendar } : {}),
    ...(breakdown.digest_merge ? { digest_merge: breakdown.digest_merge } : {}),
    ...(breakdown.efficiency ? { efficiency: breakdown.efficiency } : {}),
    ...(breakdown.quota_pace ? { quota_pace: breakdown.quota_pace } : {}),
    ...(usageDiagnosticsPayload ? { usage_diagnostics: usageDiagnosticsPayload } : {}),
    ...(diagnosticView === "family" && breakdown.diagnostics ? { families: breakdown.diagnostics.families } : {}),
    ...(diagnosticView === "tool" && breakdown.diagnostics
      ? { tool_patterns: breakdown.diagnostics.tool_patterns, loops: breakdown.diagnostics.loops }
      : {}),
    ...(turnRows ? { turns: turnRows } : {}),
    ...(anomaliesOnly && breakdown.diagnostics ? { anomalies: breakdown.diagnostics.anomalies } : {}),
    ...(matrix ? { matrix } : {}),
    ...(breakdownPayload ? { breakdown: breakdownPayload } : {}),
    ...(explainPricing
      ? {
          model_resolutions: breakdown.model_resolutions,
          applied_rules: breakdown.applied_rules ?? [],
          builtin_rules_enabled: breakdown.builtin_rules_enabled ?? true,
        }
      : {}),
  };

  const useColor =
    parsed.booleans.has("color") ||
    (!parsed.booleans.has("no-color") &&
      io.isTTY &&
      process.env.NO_COLOR === undefined &&
      process.env.TERM !== "dumb");
  const exportNotice = exportTarget && exportTarget !== "-" ? expandHomePath(exportTarget, io.cwd, effectiveHomeDir) : undefined;
  const rendered = calendar
    ? renderCalendarStats({
        calendar,
        breakdown,
        mergeSummary: breakdown.digest_merge,
        mode: calendarMode,
        theme: calendarTheme,
        palette: calendarPalette,
        columns: io.columns ?? 120,
        useColor,
        renderMeta: deps.renderMeta,
      })
    : renderEnhancedStats({
        breakdown,
        rollup,
        matrix,
        diagnosticView,
        anomaliesOnly,
        turnRows,
        directoryScope: sessionIds || noLocal ? undefined : directoryScope,
        cwd: io.cwd,
        modelQueries,
        projectRefs,
        sessionRefs,
        sourceIds,
        explainPricing,
        exportNotice,
        digestExportNotice,
        useColor,
        renderMeta: deps.renderMeta,
        renderDashRow: deps.renderDashRow,
        columns: io.columns ?? 120,
      });

  emitOutput(
    io,
    jsonMode,
    payload,
    rendered,
    snapshot,
    sessionIds || noLocal ? undefined : directoryScope,
    includeDiagnostics,
  );
}

const DEFAULT_USAGE_DIAGNOSTICS_PREVIEW_LIMIT = 5;

function summarizeUsageDiagnostics(diag: UsageDiagnosticsReport): Record<string, unknown> {
  const familiesTruncated = diag.families.length > DEFAULT_USAGE_DIAGNOSTICS_PREVIEW_LIMIT;
  const toolPatternsTruncated = diag.tool_patterns.length > DEFAULT_USAGE_DIAGNOSTICS_PREVIEW_LIMIT;
  const loopsTruncated = diag.loops.length > DEFAULT_USAGE_DIAGNOSTICS_PREVIEW_LIMIT;
  const anomaliesTruncated = diag.anomalies.length > DEFAULT_USAGE_DIAGNOSTICS_PREVIEW_LIMIT;
  const truncated = familiesTruncated || toolPatternsTruncated || loopsTruncated || anomaliesTruncated;
  return {
    generated_at: diag.generated_at,
    cache_distribution: diag.cache_distribution,
    role_split: diag.role_split,
    families_total: diag.families.length,
    tool_patterns_total: diag.tool_patterns.length,
    loops_total: diag.loops.length,
    anomalies_total: diag.anomalies.length,
    families: diag.families.slice(0, DEFAULT_USAGE_DIAGNOSTICS_PREVIEW_LIMIT),
    tool_patterns: diag.tool_patterns.slice(0, DEFAULT_USAGE_DIAGNOSTICS_PREVIEW_LIMIT),
    loops: diag.loops.slice(0, DEFAULT_USAGE_DIAGNOSTICS_PREVIEW_LIMIT),
    anomalies: diag.anomalies.slice(0, DEFAULT_USAGE_DIAGNOSTICS_PREVIEW_LIMIT),
    ...(truncated ? { truncated: true } : {}),
  };
}

function collectTurnDiagnosticRows(
  snapshot: LiveHistorySnapshot,
  rootSessions: readonly SessionProjection[],
  breakdown: UsageBreakdownSnapshot,
  filters: UsageFilters,
): Array<SessionTraceTurnRow & { session_id: string }> {
  const targetSessionIds =
    rootSessions.length > 0
      ? rootSessions.map((s) => s.id)
      : (breakdown.by_session?.rows ?? []).slice(0, 20).map((r) => r.key);
  const rows: Array<SessionTraceTurnRow & { session_id: string }> = [];
  for (const sessionId of targetSessionIds) {
    const trace = snapshot.getSessionTrace({
      sessionId,
      includeSubagents: rootSessions.length > 0,
      filters,
      limit: 1,
    });
    if (!trace) continue;
    for (const t of trace.turns) {
      rows.push({ ...t, session_id: sessionId });
    }
  }
  if (rootSessions.length === 0) {
    rows.sort((a, b) => b.adjusted_cost_usd - a.adjusted_cost_usd || b.total_tokens - a.total_tokens);
  }
  return rows;
}

function selectRollup(
  source: Pick<LiveHistorySnapshot, "getUsageRollup">,
  breakdown: UsageBreakdownSnapshot,
  dimension: UsageStatsDimension,
  filters: UsageFilters,
): UsageStatsRollup {
  switch (dimension) {
    case "project":
      return breakdown.by_project;
    case "model":
      return breakdown.by_model;
    case "source":
      return breakdown.by_source;
    case "session":
      return breakdown.by_session ?? source.getUsageRollup("session", filters);
    case "host":
      return breakdown.by_host ?? source.getUsageRollup("host", filters);
    case "role":
      return breakdown.by_role ?? source.getUsageRollup("role", filters);
    case "hour":
    case "hour_of_day":
    case "day":
    case "week":
    case "month":
      return breakdown.by_time;
  }
}
