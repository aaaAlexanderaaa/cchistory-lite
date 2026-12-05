/**
 * Role: CLI `report [output.html]` subcommand orchestrating default 365-day annual
 * window resolution, multi-host digest merge, optional local agent/MCP inventory
 * scan, canonical prompt-free report synthesis, zero-store destination containment,
 * and standalone HTML or JSON (`cchistory-lite-report/v1`) emission.
 * Out of scope: HTML/CSS templates (report-html.ts) and canonical aggregation (canonical/report.ts).
 */
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ProjectIdentity,
  ReadStatus,
  ReportLocale,
  SessionExecutionRole,
  SourceStatus,
  UsageCalendarColorBy,
  UsageCalendarSnapshot,
} from "@cchistory/domain";
import {
  UNASSIGNED_PROJECT_KEY,
  buildUsageAuditReport,
  collectLocalProjectGitRemotes,
  createMergedUsageDataset,
  loadUsageDigests,
  normalizeRoleToken,
  parseDateEnd,
  parseDateOrRelativeStart,
  resolveDefaultTimeBucket,
  resolveEffectiveQuotaLimitUsd,
  resolveUsageTimezone,
  scanAgentInventory,
  type LiveHistorySnapshot,
  type MergedUsageDataset,
  type UsageFilters,
} from "@cchistory/live-runtime";
import type { JsonOutputMode } from "../json-v2.js";
import { loadCliPricingConfig, resolveSourceFilterIds, type ParsedStatsArgs } from "../stats-command.js";
import { renderUsageAuditReportHtml } from "./report-html.js";

const REPORT_CALENDAR_DIMS: readonly UsageCalendarColorBy[] = ["source", "model", "project", "host", "role"];

export interface ReportCliIo {
  cwd: string;
  homeDir?: string;
  hostname?: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  isTTY: boolean;
  now?: () => number;
}

export interface ReportCommandDeps {
  UsageError: new (message: string, code?: string) => Error;
  requireSource: (snapshot: LiveHistorySnapshot, ref: string) => SourceStatus;
  requireProject: (snapshot: LiveHistorySnapshot, ref: string) => ProjectIdentity;
  assertSafeExportDestination: (
    outputPath: string,
    snapshot: LiveHistorySnapshot | undefined,
    homeDir: string | undefined,
    extraSourceRoots?: readonly string[],
  ) => Promise<void>;
}

export function resolveReportDefaultSince(input: {
  allTime: boolean;
  sinceRaw?: string;
  startRaw?: string;
  fromRaw?: string;
  endRaw?: string;
  toRaw?: string;
}): string | undefined {
  const hasExplicitRange = Boolean(
    input.allTime || input.sinceRaw || input.startRaw || input.fromRaw || input.endRaw || input.toRaw,
  );
  return hasExplicitRange ? input.sinceRaw : "year";
}

export interface ParsedReportArgs extends ParsedStatsArgs {
  positionals: string[];
}

export async function runReportCommand(options: {
  parsed: ParsedReportArgs;
  snapshot?: LiveHistorySnapshot;
  io: ReportCliIo;
  jsonMode: JsonOutputMode;
  directoryScope?: string;
  deps: ReportCommandDeps;
}): Promise<void> {
  const { parsed, snapshot, io, jsonMode, directoryScope, deps } = options;
  const { UsageError, requireProject, requireSource, assertSafeExportDestination } = deps;

  const positionalOut = parsed.positionals[0];
  const flagOut = singleValue(parsed, "out", UsageError);
  if (positionalOut && flagOut) {
    throw new UsageError("Specify either a positional output path or --out, not both.");
  }
  const explicitOut = positionalOut ?? flagOut;
  const lang = parseReportLocale(singleValue(parsed, "lang", UsageError), UsageError);

  const digestPaths = parsed.values.get("digest") ?? [];
  const noLocal = parsed.booleans.has("no-local");
  const withInventory = parsed.booleans.has("with-inventory");
  const anonymize = parsed.booleans.has("anonymize");
  const allTime = parsed.booleans.has("all-time");
  const withGit = parsed.booleans.has("with-git");

  if (noLocal && digestPaths.length === 0) {
    throw new UsageError("--no-local requires at least one --digest <file-or-dir>.");
  }
  if (noLocal && withInventory) {
    throw new UsageError("--with-inventory cannot be combined with --no-local because inventory inspects local agent configurations.");
  }

  const sinceRaw = singleValue(parsed, "since", UsageError);
  const startRaw = singleValue(parsed, "start", UsageError);
  const fromRaw = singleValue(parsed, "from", UsageError);
  const endRaw = singleValue(parsed, "end", UsageError);
  const toRaw = singleValue(parsed, "to", UsageError);
  if (allTime && (sinceRaw || startRaw || fromRaw || endRaw || toRaw)) {
    throw new UsageError("--all-time cannot be combined with --since, --start/--from, or --end/--to.");
  }
  if (startRaw && fromRaw && startRaw.trim() !== fromRaw.trim()) {
    throw new UsageError("--start and --from cannot be specified with different values.");
  }
  if (endRaw && toRaw && endRaw.trim() !== toRaw.trim()) {
    throw new UsageError("--end and --to cannot be specified with different values.");
  }

  const loadedDigests =
    digestPaths.length > 0
      ? await loadUsageDigests(digestPaths, { cwd: io.cwd, homeDir: io.homeDir }).catch((error) => {
          throw new UsageError(error instanceof Error ? error.message : String(error));
        })
      : [];

  const homeRaw = singleValue(parsed, "home", UsageError);
  const effectiveHomeDir = homeRaw ? expandHomePath(homeRaw, io.cwd, io.homeDir) : io.homeDir;
  const hostIdOpt = singleValue(parsed, "host-id", UsageError);
  const localHostId = hostIdOpt ?? io.hostname ?? snapshot?.data.host.hostname ?? os.hostname();
  const localGitRemotes = withGit && snapshot ? await collectLocalProjectGitRemotes(snapshot) : undefined;

  const useMergedDataset = loadedDigests.length > 0 || !snapshot;
  const dataset: MergedUsageDataset | undefined = useMergedDataset
    ? createMergedUsageDataset({
        snapshot: noLocal ? undefined : snapshot,
        localHostId,
        localProjectGitRemotes: localGitRemotes,
        digests: loadedDigests,
      })
    : undefined;

  const projectIds = (parsed.values.get("project") ?? []).map((ref) => {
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

  const sourceIds = (parsed.values.get("source") ?? []).flatMap((ref) => {
    if (snapshot && !useMergedDataset) return resolveSourceFilterIds(snapshot, ref, requireSource);
    if (snapshot) {
      const matched = snapshot.listSources().find((s) => s.id === ref || s.slot_id === ref || s.platform === ref);
      return matched ? matched.platform : ref.trim();
    }
    return ref.trim();
  });

  const hostIds = (parsed.values.get("host") ?? []).flatMap((raw) =>
    raw.split(",").map((s) => s.trim()).filter(Boolean),
  );
  const roles = parseRoleFilters(parsed.values.get("role") ?? [], UsageError);
  const modelQueries = parsed.values.get("model") ?? [];

  const { config: pricingConfig, explicitQuotaUsd } = await loadCliPricingConfig({
    parsed,
    cwd: io.cwd,
    homeDir: effectiveHomeDir,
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

  const effectiveSince = resolveReportDefaultSince({
    allTime,
    sinceRaw,
    startRaw,
    fromRaw,
    endRaw,
    toRaw,
  });

  if (effectiveSince) {
    try {
      const bounds = parseDateOrRelativeStart(effectiveSince, timeOpts);
      timePreset = bounds.preset ?? "all";
      afterTs = bounds.after_ts;
      beforeTs = bounds.before_ts;
      afterDate = bounds.after_date;
      beforeDate = bounds.before_date;
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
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

  const timeDimension = resolveDefaultTimeBucket({
    preset: timePreset,
    after_ts: afterTs,
    before_ts: beforeTs,
    now_ms: nowMs,
  });

  const filters: UsageFilters = {
    project_ids: projectIds.length > 0 ? projectIds : undefined,
    source_ids: sourceIds.length > 0 ? sourceIds : undefined,
    host_ids: hostIds.length > 0 ? hostIds : undefined,
    roles,
    model_queries: modelQueries.length > 0 ? modelQueries : undefined,
    directory_scope: noLocal ? undefined : directoryScope,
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

  const breakdown = dataset
    ? dataset.getUsageBreakdown({ filters, time_dimension: timeDimension })
    : snapshot!.getUsageBreakdown({ filters, time_dimension: timeDimension });

  const calendars: Partial<Record<UsageCalendarColorBy, UsageCalendarSnapshot>> = {};
  for (const colorBy of REPORT_CALENDAR_DIMS) {
    calendars[colorBy] = dataset
      ? dataset.getUsageCalendar({ filters, metric: "adjusted_cost", colorBy, startDate: afterDate, endDate: beforeDate, nowMs })
      : snapshot!.getUsageCalendar({ filters, metric: "adjusted_cost", colorBy, startDate: afterDate, endDate: beforeDate, nowMs });
  }

  const inventory = withInventory
    ? await scanAgentInventory({
        homeDir: effectiveHomeDir,
        projectDir: directoryScope,
        resolveStartup: true,
        window: "30d",
        nowMs,
        skipActivity: !snapshot,
        sessions: snapshot
          ? directoryScope
            ? snapshot.listResolvedSessions({ directoryScope })
            : snapshot.data.sessions
          : undefined,
      })
    : undefined;

  const readStatus: ReadStatus = dataset
    ? dataset.getReadStatus(noLocal ? undefined : directoryScope)
    : snapshot!.getReadStatus(directoryScope);

  const report = buildUsageAuditReport({
    breakdown,
    calendars,
    read_status: readStatus,
    lang,
    anonymize,
    directory_label: noLocal ? undefined : directoryScope,
    inventory,
    generated_at: new Date(nowMs).toISOString(),
  });

  if (jsonMode !== "none") {
    const jsonText = `${JSON.stringify(report, null, 2)}\n`;
    if (!explicitOut || explicitOut === "-") {
      io.stdout(jsonText);
      return;
    }
    const resolvedDest = expandHomePath(explicitOut, io.cwd, effectiveHomeDir);
    await assertSafeExportDestination(resolvedDest, snapshot, effectiveHomeDir);
    await writeFile(resolvedDest, jsonText, "utf8");
    io.stderr(`Wrote JSON report (${report.schema}) to ${resolvedDest}\n`);
    return;
  }

  const html = renderUsageAuditReportHtml(report);
  const dateStamp = new Date(nowMs).toISOString().slice(0, 10);
  const destination = explicitOut ?? `cchistory-report-${dateStamp}.html`;
  if (destination === "-") {
    io.stdout(html);
    return;
  }

  const resolvedDest = expandHomePath(destination, io.cwd, effectiveHomeDir);
  await assertSafeExportDestination(resolvedDest, snapshot, effectiveHomeDir);
  await writeFile(resolvedDest, html, "utf8");
  const kb = (Buffer.byteLength(html, "utf8") / 1024).toFixed(1);
  const privacyTag = anonymize ? "anonymized, prompt-free" : "prompt-free, path-free";
  io.stdout(`Wrote standalone HTML report (${lang}) to ${resolvedDest} (${kb} KB · ${privacyTag})\n`);
}

function parseReportLocale(raw: string | undefined, UsageError: ReportCommandDeps["UsageError"]): ReportLocale {
  if (raw === undefined) return "zh";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "zh" || normalized === "zh-cn" || normalized === "zh-hans") return "zh";
  if (normalized === "en" || normalized === "en-us") return "en";
  throw new UsageError(`--lang must be zh or en; received ${JSON.stringify(raw)}.`);
}

function singleValue(
  parsed: ParsedStatsArgs,
  name: string,
  UsageError: ReportCommandDeps["UsageError"],
): string | undefined {
  const entries = parsed.values.get(name) ?? [];
  if (entries.length > 1) throw new UsageError(`--${name} may only be specified once.`);
  return entries.at(-1);
}

function parseRoleFilters(
  rawValues: readonly string[],
  UsageError: ReportCommandDeps["UsageError"],
): SessionExecutionRole[] | undefined {
  if (rawValues.length === 0) return undefined;
  const result: SessionExecutionRole[] = [];
  for (const raw of rawValues) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const role = normalizeRoleToken(trimmed);
      if (!role) {
        throw new UsageError(`--role must be main, subagent, or custom_agent; received ${JSON.stringify(trimmed)}.`);
      }
      if (!result.includes(role)) result.push(role);
    }
  }
  return result.length > 0 ? result : undefined;
}

function expandHomePath(raw: string, cwd: string, homeDir?: string): string {
  const home = homeDir ?? os.homedir();
  const expanded =
    raw === "~" ? home : raw.startsWith("~/") || raw.startsWith("~\\") ? path.join(home, raw.slice(2)) : raw;
  return path.resolve(cwd, expanded);
}
