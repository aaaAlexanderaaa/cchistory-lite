/**
 * Role: Pure state, actions, cursor/filter reducers, and in-memory multiplier/alias/quota
 * calibration for the Lite TUI's Plan A statistics dashboard (`i` overlay).
 * Excludes ANSI frame rendering (stats-render.ts) and core usage arithmetic (canonical).
 */

import type {
  EffectivePricingRuleSummary,
  FamilyUsageRow,
  ModelCostMultipliers,
  PricingRule,
  SessionExecutionRole,
  SessionTraceReport,
  TokenPartMultipliers,
  ToolPatternRow,
  UsageAnomaly,
  UsageBreakdownSnapshot,
  UsageCalendarColorBy,
  UsageCalendarFillMode,
  UsageCalendarMetric,
  UsageCalendarPalette,
  UsageCalendarSnapshot,
  UsageCalendarTheme,
  UsageMatrixSort,
  UsageStatsDimension,
  UsageStatsRollupRow,
  UsageTimeBucket,
  UsageTimePreset,
  UsageWeekMode,
} from "@cchistory/domain";
import {
  dayKeyToUtcDayNumber,
  parseMultiplierRuleSpec,
  shiftCalendarWindow,
  utcDayNumberToDayKey,
} from "@cchistory/live-runtime";
import type { LiteBrowserModel } from "./model.js";
import { resolveStatsViewData, sortStatsRollupRows } from "./stats-query.js";
export { resolveStatsViewData, sortStatsRollupRows };

export type LiteStatsView = "quad" | "calendar" | "matrix" | "sessions" | "anomalies" | "trace" | "multipliers";
export type LiteStatsAnomaliesTab = "anomalies" | "families" | "tools";
export type LiteStatsQuadrant = "source" | "project" | "day" | "model";
export type LiteStatsBarMetric = "adjusted_cost" | "tokens";
export type LiteStatsMatrixGroup = "project_model" | "model_time" | "project_time" | "all_4";
export type LiteStatsCalibrateSection = "rules" | "models";
export type LiteStatsMultiplierColumn = "model" | "input" | "cache_read" | "cache_write" | "output" | "reasoning";

export const STATS_CALENDAR_COLOR_BY: readonly UsageCalendarColorBy[] = [
  "source",
  "model",
  "project",
  "host",
  "role",
  "mix",
  "intensity",
];
export const STATS_CALENDAR_METRICS: readonly UsageCalendarMetric[] = [
  "adjusted_cost",
  "tokens",
  "list_cost",
  "calls",
];
export const STATS_QUADRANTS: readonly LiteStatsQuadrant[] = ["source", "project", "day", "model"];
export const STATS_ANOMALIES_TABS: readonly LiteStatsAnomaliesTab[] = ["anomalies", "families", "tools"];
export const STATS_MATRIX_GROUPS: readonly LiteStatsMatrixGroup[] = [
  "project_model",
  "model_time",
  "project_time",
  "all_4",
];
export const STATS_MULTIPLIER_COLUMNS: readonly LiteStatsMultiplierColumn[] = [
  "model",
  "input",
  "cache_read",
  "cache_write",
  "output",
  "reasoning",
];
export const STATS_TIME_PRESETS: readonly UsageTimePreset[] = [
  "all",
  "today",
  "24h",
  "week",
  "7d",
  "month",
  "30d",
  "90d",
  "180d",
  "year",
  "365d",
];
export const STATS_TIME_BUCKETS: readonly UsageTimeBucket[] = ["day", "week", "month", "hour", "hour_of_day"];
export const STATS_WEEK_MODES: readonly UsageWeekMode[] = ["rolling_7d", "iso_week", "custom_reset"];
export const STATS_SORT_OPTIONS: readonly UsageMatrixSort[] = [
  "adjusted_cost",
  "list_cost",
  "tokens",
  "turns",
  "label",
];

export interface LiteStatsFilters {
  projectIds: string[];
  models: string[];
  sourceIds: string[];
  hostIds: string[];
  roles: SessionExecutionRole[];
  timeKeys: string[];
}

export interface LiteStatsCursors {
  source: number;
  project: number;
  model: number;
  day: number;
  matrix: number;
  sessions: number;
  anomalies: number;
  families: number;
  tools: number;
  trace: number;
  rules: number;
  multipliers: number;
}

export interface LiteStatsTextEdit {
  target: "alias" | "quota" | "multiplier" | "rule_value" | "add_rule" | "export_path";
  rawModel?: string;
  ruleId?: string;
  col?: LiteStatsMultiplierColumn;
  value: string;
  placeholder?: string;
}

export type CalendarBrickLayout = "3x1" | "2x1" | "1x1";

export const CALENDAR_BRICK_LAYOUTS: readonly CalendarBrickLayout[] = ["3x1", "2x1", "1x1"];
export const CALENDAR_FILL_MODES: readonly UsageCalendarFillMode[] = ["stipple", "scaled", "full"];
export const CALENDAR_PALETTES: readonly UsageCalendarPalette[] = ["sage", "rose", "teal"];

export interface LiteStatsState {
  view: LiteStatsView;
  activeQuadrant: LiteStatsQuadrant;
  timePreset: UsageTimePreset;
  timeBucket: UsageTimeBucket;
  /** True once the user explicitly pressed `b`; prevents `t` preset cycling from overriding it. */
  timeBucketPinned: boolean;
  /** Explicit range boundaries (--start/--end, --since YYYY, or [ / ] calendar window shift). */
  customStartDate?: string;
  customEndDate?: string;
  calendarColorBy: UsageCalendarColorBy;
  calendarMetric: UsageCalendarMetric;
  calendarFillMode: UsageCalendarFillMode;
  calendarTheme: UsageCalendarTheme;
  calendarPalette: UsageCalendarPalette;
  calendarLayout: CalendarBrickLayout;
  calendarCompact: boolean;
  calendarCursorDate?: string;
  calendarPanWeek: number;
  /** True while the bottom `Tab` secondary-actions drawer is open. */
  menuOpen: boolean;
  menuCursor: number;
  weekMode: UsageWeekMode;
  sortBy: UsageMatrixSort;
  barMetric: LiteStatsBarMetric;
  matrixGroup: LiteStatsMatrixGroup;
  matrixColPage: 0 | 1;
  anomaliesTab: LiteStatsAnomaliesTab;
  traceSessionId?: string;
  traceReturnView: Exclude<LiteStatsView, "trace">;
  traceReturnOverlay: "stats" | "none";
  traceIncludeSubagents: boolean;
  traceOnlyAnomalies: boolean;
  traceColPage: 0 | 1;
  filters: LiteStatsFilters;
  cursors: LiteStatsCursors;
  calibrateSection: LiteStatsCalibrateSection;
  multiplierPartsExpanded: boolean;
  multiplierColIndex: number;
  useBuiltinRulesOverride?: boolean;
  ruleOverrides: PricingRule[];
  customAliases: Record<string, string>;
  multiplierOverrides: Record<string, ModelCostMultipliers>;
  quotaUsdOverride?: number;
  editing?: LiteStatsTextEdit;
}

export type LiteStatsAction =
  | { type: "stats-cycle-quadrant"; reverse?: boolean }
  | { type: "stats-focus-quadrant"; quadrant: LiteStatsQuadrant }
  | { type: "stats-set-view"; view: LiteStatsView }
  | { type: "stats-toggle-view"; view: Exclude<LiteStatsView, "quad" | "trace"> }
  | { type: "stats-cycle-anomalies-tab" }
  | { type: "stats-open-trace"; sessionId: string; returnView?: Exclude<LiteStatsView, "trace">; returnOverlay?: "stats" | "none" }
  | { type: "stats-toggle-trace-subagents" }
  | { type: "stats-toggle-trace-anomalies" }
  | { type: "stats-trace-col-page"; delta: number }
  | { type: "stats-move"; delta: number }
  | { type: "stats-jump"; edge: "first" | "last" }
  | { type: "stats-toggle-selection" }
  | { type: "stats-clear-filters" }
  | { type: "stats-cycle-time-preset" }
  | { type: "stats-cycle-time-bucket" }
  | { type: "stats-cycle-week-mode" }
  | { type: "stats-cycle-sort" }
  | { type: "stats-toggle-bar-metric" }
  | { type: "stats-cycle-matrix-group" }
  | { type: "stats-matrix-col-page"; delta: number }
  | { type: "stats-calibrate-switch-section" }
  | { type: "stats-calibrate-toggle-parts" }
  | { type: "stats-toggle-builtin-rules" }
  | { type: "stats-rule-toggle" }
  | { type: "stats-rule-step"; delta: number }
  | { type: "stats-rule-remove" }
  | { type: "stats-multiplier-col"; delta: number }
  | { type: "stats-multiplier-step"; delta: number }
  | { type: "stats-multiplier-set"; value: number }
  | { type: "stats-multiplier-toggle-zero" }
  | { type: "stats-start-edit"; target: LiteStatsTextEdit["target"] }
  | { type: "stats-edit-char"; char: string }
  | { type: "stats-edit-backspace" }
  | { type: "stats-edit-commit" }
  | { type: "stats-edit-cancel" }
  | { type: "stats-reset-overrides" }
  | { type: "stats-cal-move"; deltaDays: number }
  | { type: "stats-cal-pan"; deltaWeeks: number }
  | { type: "stats-cal-shift-window"; direction: -1 | 1 }
  | { type: "stats-cal-cycle-color-by" }
  | { type: "stats-cal-cycle-metric" }
  | { type: "stats-cal-toggle-fill" }
  | { type: "stats-cal-toggle-theme" }
  | { type: "stats-cal-cycle-palette" }
  | { type: "stats-cal-toggle-compact" }
  | { type: "stats-cal-toggle-category"; slotIndex: number }
  | { type: "stats-cal-pin"; unit: "day" | "week" | "month" }
  | { type: "stats-cal-jump"; edge: "first" | "last" }
  | { type: "stats-menu-toggle" }
  | { type: "stats-menu-close" };

export interface LiteStatsResolvedViewData {
  breakdown: UsageBreakdownSnapshot;
  calendar?: UsageCalendarSnapshot;
  quadrantRows: Record<LiteStatsQuadrant, UsageStatsRollupRow[]>;
  matrixDimensions: readonly UsageStatsDimension[];
  matrixRows: NonNullable<UsageBreakdownSnapshot["matrix"]>["rows"];
  sessionRows: UsageStatsRollupRow[];
  anomalies: readonly UsageAnomaly[];
  families: readonly FamilyUsageRow[];
  toolPatterns: readonly ToolPatternRow[];
  traceReport?: SessionTraceReport;
  appliedRules: readonly EffectivePricingRuleSummary[];
  modelResolutions: UsageBreakdownSnapshot["model_resolutions"];
}

export function createLiteStatsState(model?: LiteBrowserModel): LiteStatsState {
  return {
    view: "quad",
    activeQuadrant: "source",
    timePreset: "all",
    timeBucket: "day",
    timeBucketPinned: false,
    customStartDate: undefined,
    customEndDate: undefined,
    calendarColorBy: "source",
    calendarMetric: "adjusted_cost",
    calendarFillMode: "stipple",
    calendarTheme: "dark",
    calendarPalette: "sage",
    calendarLayout: "3x1",
    calendarCompact: false,
    calendarCursorDate: undefined,
    calendarPanWeek: 0,
    menuOpen: false,
    menuCursor: 0,
    weekMode: model?.pricingConfig?.quota?.week_mode ?? "rolling_7d",
    sortBy: "adjusted_cost",
    barMetric: "adjusted_cost",
    matrixGroup: "project_model",
    matrixColPage: 0,
    anomaliesTab: "anomalies",
    traceSessionId: undefined,
    traceReturnView: "anomalies",
    traceReturnOverlay: "stats",
    traceIncludeSubagents: true,
    traceOnlyAnomalies: false,
    traceColPage: 0,
    filters: { projectIds: [], models: [], sourceIds: [], hostIds: [], roles: [], timeKeys: [] },
    cursors: {
      source: 0,
      project: 0,
      model: 0,
      day: 0,
      matrix: 0,
      sessions: 0,
      anomalies: 0,
      families: 0,
      tools: 0,
      trace: 0,
      rules: 0,
      multipliers: 0,
    },
    calibrateSection: "rules",
    multiplierPartsExpanded: false,
    multiplierColIndex: 0,
    useBuiltinRulesOverride: undefined,
    ruleOverrides: [],
    customAliases: {},
    multiplierOverrides: {},
    quotaUsdOverride: undefined,
    editing: undefined,
  };
}

export function activeFilterSelection(stats: LiteStatsState, quadrant: LiteStatsQuadrant): readonly string[] {
  switch (quadrant) {
    case "project":
      return stats.filters.projectIds;
    case "model":
      return stats.filters.models;
    case "source":
      return stats.filters.sourceIds;
    case "day":
      return stats.filters.timeKeys;
  }
}

export function hasActiveStatsFilters(stats: LiteStatsState): boolean {
  return (
    stats.filters.projectIds.length > 0 ||
    stats.filters.models.length > 0 ||
    stats.filters.sourceIds.length > 0 ||
    stats.filters.hostIds.length > 0 ||
    stats.filters.roles.length > 0 ||
    stats.filters.timeKeys.length > 0 ||
    stats.timePreset !== "all" ||
    stats.customStartDate !== undefined ||
    stats.customEndDate !== undefined
  );
}

function toggleKey(list: readonly string[], key: string): string[] {
  return list.includes(key) ? list.filter((item) => item !== key) : [...list, key];
}

function activeListLength(data: LiteStatsResolvedViewData, stats: LiteStatsState): number {
  if (stats.view === "matrix") return data.matrixRows.length;
  if (stats.view === "sessions") return data.sessionRows.length;
  if (stats.view === "anomalies") {
    if (stats.anomaliesTab === "families") return data.families.length;
    if (stats.anomaliesTab === "tools") return data.toolPatterns.length;
    return data.anomalies.length;
  }
  if (stats.view === "trace") return data.traceReport?.calls.length ?? 0;
  if (stats.view === "multipliers") {
    return stats.calibrateSection === "rules" ? data.appliedRules.length : data.modelResolutions.length;
  }
  return data.quadrantRows[stats.activeQuadrant].length;
}

function activeCursorKey(stats: LiteStatsState): keyof LiteStatsCursors {
  if (stats.view === "matrix") return "matrix";
  if (stats.view === "sessions") return "sessions";
  if (stats.view === "anomalies") return stats.anomaliesTab;
  if (stats.view === "trace") return "trace";
  if (stats.view === "multipliers") return stats.calibrateSection === "rules" ? "rules" : "multipliers";
  return stats.activeQuadrant;
}

function clampStatsCursors(stats: LiteStatsState, data: LiteStatsResolvedViewData): LiteStatsState {
  const clamp = (value: number, len: number) => (len <= 0 ? 0 : Math.min(Math.max(0, value), len - 1));
  const isQuad = stats.view === "quad";
  return {
    ...stats,
    cursors: {
      source: isQuad ? clamp(stats.cursors.source, data.quadrantRows.source.length) : stats.cursors.source,
      project: isQuad ? clamp(stats.cursors.project, data.quadrantRows.project.length) : stats.cursors.project,
      model: isQuad ? clamp(stats.cursors.model, data.quadrantRows.model.length) : stats.cursors.model,
      day: isQuad ? clamp(stats.cursors.day, data.quadrantRows.day.length) : stats.cursors.day,
      matrix: stats.view === "matrix" ? clamp(stats.cursors.matrix, data.matrixRows.length) : stats.cursors.matrix,
      sessions: stats.view === "sessions" ? clamp(stats.cursors.sessions, data.sessionRows.length) : stats.cursors.sessions,
      anomalies: clamp(stats.cursors.anomalies, data.anomalies.length),
      families: clamp(stats.cursors.families, data.families.length),
      tools: clamp(stats.cursors.tools, data.toolPatterns.length),
      trace: stats.view === "trace" ? clamp(stats.cursors.trace, data.traceReport?.calls.length ?? 0) : stats.cursors.trace,
      rules: clamp(stats.cursors.rules, data.appliedRules.length),
      multipliers: clamp(stats.cursors.multipliers, data.modelResolutions.length),
    },
  };
}

function roundMult(value: number): number {
  return Math.max(0, Math.round(value * 100) / 100);
}

function getSelectedModelResolution(data: LiteStatsResolvedViewData, stats: LiteStatsState) {
  const idx = Math.min(stats.cursors.multipliers, Math.max(0, data.modelResolutions.length - 1));
  return data.modelResolutions[idx];
}

function getSelectedRule(data: LiteStatsResolvedViewData, stats: LiteStatsState): EffectivePricingRuleSummary | undefined {
  const idx = Math.min(stats.cursors.rules, Math.max(0, data.appliedRules.length - 1));
  return data.appliedRules[idx];
}

function upsertRuleOverride(existing: readonly PricingRule[], incoming: PricingRule): PricingRule[] {
  const id = incoming.id?.trim();
  if (!id) return [...existing, incoming];
  const idx = existing.findIndex((rule) => rule.id === id);
  if (idx === -1) return [...existing, incoming];
  const prev = existing[idx]!;
  const merged: PricingRule = {
    ...prev,
    ...incoming,
    ...(prev.parts || incoming.parts ? { parts: { ...(prev.parts ?? {}), ...(incoming.parts ?? {}) } } : {}),
  };
  return existing.map((rule, i) => (i === idx ? merged : rule));
}

function primaryRulePartField(rule: EffectivePricingRuleSummary): keyof TokenPartMultipliers | undefined {
  if (!rule.parts) return undefined;
  for (const field of ["cache_read", "cache_write", "input", "output", "reasoning"] as const) {
    if (typeof rule.parts[field] === "number") return field;
  }
  return undefined;
}

function primaryRuleFactor(rule: EffectivePricingRuleSummary): { field: "multiply" | keyof TokenPartMultipliers; value: number } {
  if (typeof rule.multiply === "number") return { field: "multiply", value: rule.multiply };
  const part = primaryRulePartField(rule);
  if (part && typeof rule.parts?.[part] === "number") return { field: part, value: rule.parts[part]! };
  return { field: "multiply", value: 1 };
}

export function reduceLiteStatsState(
  model: LiteBrowserModel,
  stats: LiteStatsState,
  action: LiteStatsAction,
): LiteStatsState {
  // Resolve current view data lazily so pure state/view/edit/filter transitions never pay for
  // recomputing the pre-action snapshot.
  let cachedCurrent: { data: LiteStatsResolvedViewData; clamped: LiteStatsState } | undefined;
  const resolveCurrent = () => {
    if (!cachedCurrent) {
      const data = resolveStatsViewData(model, stats);
      cachedCurrent = { data, clamped: clampStatsCursors(stats, data) };
    }
    return cachedCurrent;
  };

  switch (action.type) {
    case "stats-cycle-quadrant": {
      const idx = STATS_QUADRANTS.indexOf(stats.activeQuadrant);
      const nextIdx = (idx + (action.reverse ? -1 : 1) + STATS_QUADRANTS.length) % STATS_QUADRANTS.length;
      return { ...stats, activeQuadrant: STATS_QUADRANTS[nextIdx] ?? "source" };
    }
    case "stats-focus-quadrant":
      return { ...stats, view: "quad", activeQuadrant: action.quadrant };
    case "stats-set-view":
      return { ...stats, view: action.view, editing: undefined, menuOpen: false, menuCursor: 0 };
    case "stats-toggle-view":
      return {
        ...stats,
        view: stats.view === action.view ? "quad" : action.view,
        editing: undefined,
        menuOpen: false,
        menuCursor: 0,
      };
    case "stats-menu-toggle":
      return { ...stats, menuOpen: !stats.menuOpen, menuCursor: stats.menuOpen ? 0 : stats.menuCursor };
    case "stats-menu-close":
      return stats.menuOpen ? { ...stats, menuOpen: false, menuCursor: 0 } : stats;
    case "stats-cycle-anomalies-tab": {
      const idx = STATS_ANOMALIES_TABS.indexOf(stats.anomaliesTab);
      const nextTab = STATS_ANOMALIES_TABS[(idx + 1) % STATS_ANOMALIES_TABS.length] ?? "anomalies";
      return { ...stats, anomaliesTab: nextTab };
    }
    case "stats-open-trace": {
      const returnView =
        action.returnView ?? (stats.view === "trace" ? stats.traceReturnView : stats.view);
      const updated: LiteStatsState = {
        ...stats,
        view: "trace",
        traceSessionId: action.sessionId,
        traceReturnView: returnView,
        traceReturnOverlay: action.returnOverlay ?? "stats",
        traceOnlyAnomalies: false,
        traceColPage: 0,
        cursors: { ...stats.cursors, trace: 0 },
        editing: undefined,
        menuOpen: false,
        menuCursor: 0,
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-toggle-trace-subagents": {
      const updated: LiteStatsState = {
        ...stats,
        traceIncludeSubagents: !stats.traceIncludeSubagents,
        cursors: { ...stats.cursors, trace: 0 },
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-toggle-trace-anomalies": {
      const updated: LiteStatsState = {
        ...stats,
        traceOnlyAnomalies: !stats.traceOnlyAnomalies,
        cursors: { ...stats.cursors, trace: 0 },
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-trace-col-page": {
      const nextPage: 0 | 1 = ((stats.traceColPage + action.delta + 2) % 2) as 0 | 1;
      return { ...stats, traceColPage: nextPage };
    }
    case "stats-move": {
      const { data, clamped } = resolveCurrent();
      const key = activeCursorKey(clamped);
      const len = activeListLength(data, clamped);
      if (len === 0) return clamped;
      const next = Math.min(Math.max(0, clamped.cursors[key] + action.delta), len - 1);
      return { ...clamped, cursors: { ...clamped.cursors, [key]: next } };
    }
    case "stats-jump": {
      const { data, clamped } = resolveCurrent();
      const key = activeCursorKey(clamped);
      const len = activeListLength(data, clamped);
      const next = action.edge === "first" ? 0 : Math.max(0, len - 1);
      return { ...clamped, cursors: { ...clamped.cursors, [key]: next } };
    }
    case "stats-toggle-selection": {
      if (stats.view !== "quad") return stats;
      const { data, clamped } = resolveCurrent();
      const rows = data.quadrantRows[clamped.activeQuadrant];
      const row = rows[clamped.cursors[clamped.activeQuadrant]];
      if (!row) return clamped;
      const nextFilters: LiteStatsFilters = { ...clamped.filters };
      if (clamped.activeQuadrant === "project") nextFilters.projectIds = toggleKey(nextFilters.projectIds, row.key);
      else if (clamped.activeQuadrant === "model") nextFilters.models = toggleKey(nextFilters.models, row.key);
      else if (clamped.activeQuadrant === "source") nextFilters.sourceIds = toggleKey(nextFilters.sourceIds, row.key);
      else nextFilters.timeKeys = toggleKey(nextFilters.timeKeys, row.key);
      const updated: LiteStatsState = {
        ...clamped,
        filters: nextFilters,
        cursors: { ...clamped.cursors, matrix: 0, sessions: 0 },
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-clear-filters": {
      const updated: LiteStatsState = {
        ...stats,
        timePreset: "all",
        timeBucket: "day",
        timeBucketPinned: false,
        customStartDate: undefined,
        customEndDate: undefined,
        calendarCursorDate: undefined,
        calendarPanWeek: 0,
        filters: { projectIds: [], models: [], sourceIds: [], hostIds: [], roles: [], timeKeys: [] },
        cursors: { ...stats.cursors, matrix: 0, sessions: 0 },
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-cycle-time-preset": {
      const idx = STATS_TIME_PRESETS.indexOf(stats.timePreset);
      const nextPreset = STATS_TIME_PRESETS[(idx + 1) % STATS_TIME_PRESETS.length] ?? "all";
      const autoBucket: UsageTimeBucket =
        nextPreset === "today" || nextPreset === "24h" ? "hour" : "day";
      const nextBucket = stats.timeBucketPinned ? stats.timeBucket : autoBucket;
      const bucketChanged = nextBucket !== stats.timeBucket;
      const updated: LiteStatsState = {
        ...stats,
        timePreset: nextPreset,
        timeBucket: nextBucket,
        customStartDate: undefined,
        customEndDate: undefined,
        calendarCursorDate: undefined,
        calendarPanWeek: 0,
        filters: bucketChanged ? { ...stats.filters, timeKeys: [] } : stats.filters,
        cursors: { ...stats.cursors, matrix: 0, sessions: 0 },
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-cycle-time-bucket": {
      const idx = STATS_TIME_BUCKETS.indexOf(stats.timeBucket);
      const nextBucket = STATS_TIME_BUCKETS[(idx + 1) % STATS_TIME_BUCKETS.length] ?? "day";
      const updated: LiteStatsState = {
        ...stats,
        timeBucket: nextBucket,
        timeBucketPinned: true,
        filters: { ...stats.filters, timeKeys: [] },
        cursors: { ...stats.cursors, matrix: 0, sessions: 0 },
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-cycle-week-mode": {
      const idx = STATS_WEEK_MODES.indexOf(stats.weekMode);
      const nextMode = STATS_WEEK_MODES[(idx + 1) % STATS_WEEK_MODES.length] ?? "rolling_7d";
      const updated: LiteStatsState = {
        ...stats,
        weekMode: nextMode,
        cursors: { ...stats.cursors, matrix: 0, sessions: 0 },
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-cycle-sort": {
      const idx = STATS_SORT_OPTIONS.indexOf(stats.sortBy);
      const nextSort = STATS_SORT_OPTIONS[(idx + 1) % STATS_SORT_OPTIONS.length] ?? "adjusted_cost";
      const nextBarMetric: LiteStatsBarMetric =
        nextSort === "tokens"
          ? "tokens"
          : nextSort === "adjusted_cost" || nextSort === "list_cost"
            ? "adjusted_cost"
            : stats.barMetric;
      return { ...stats, sortBy: nextSort, barMetric: nextBarMetric };
    }
    case "stats-toggle-bar-metric":
      return {
        ...stats,
        barMetric: stats.barMetric === "adjusted_cost" ? "tokens" : "adjusted_cost",
      };
    case "stats-cycle-matrix-group": {
      const idx = STATS_MATRIX_GROUPS.indexOf(stats.matrixGroup);
      const nextGroup = STATS_MATRIX_GROUPS[(idx + 1) % STATS_MATRIX_GROUPS.length] ?? "project_model";
      const updated: LiteStatsState = {
        ...stats,
        matrixGroup: nextGroup,
        cursors: { ...stats.cursors, matrix: 0 },
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-matrix-col-page": {
      const nextPage: 0 | 1 = ((stats.matrixColPage + action.delta + 2) % 2) as 0 | 1;
      return { ...stats, matrixColPage: nextPage };
    }
    case "stats-calibrate-switch-section":
      return {
        ...stats,
        calibrateSection: stats.calibrateSection === "rules" ? "models" : "rules",
      };
    case "stats-calibrate-toggle-parts": {
      const nextExpanded = !stats.multiplierPartsExpanded;
      return {
        ...stats,
        multiplierPartsExpanded: nextExpanded,
        multiplierColIndex: nextExpanded ? stats.multiplierColIndex : 0,
      };
    }
    case "stats-toggle-builtin-rules": {
      const currentEnabled = stats.useBuiltinRulesOverride ?? (model.pricingConfig?.use_builtin_rules !== false);
      const nextEnabled = !currentEnabled;
      // Clear individual builtin enabled toggles when flipping the global builtin switch so all builtins follow.
      const cleanedRules = stats.ruleOverrides.map((rule) =>
        rule.id?.startsWith("builtin:") ? { ...rule, enabled: nextEnabled } : rule,
      );
      return {
        ...stats,
        useBuiltinRulesOverride: nextEnabled,
        ruleOverrides: cleanedRules,
      };
    }
    case "stats-rule-toggle": {
      const { data, clamped } = resolveCurrent();
      const rule = getSelectedRule(data, clamped);
      if (!rule) return clamped;
      return {
        ...clamped,
        ruleOverrides: upsertRuleOverride(clamped.ruleOverrides, {
          id: rule.id,
          enabled: !rule.enabled,
        }),
      };
    }
    case "stats-rule-step": {
      const { data, clamped } = resolveCurrent();
      const rule = getSelectedRule(data, clamped);
      if (!rule) return clamped;
      const primary = primaryRuleFactor(rule);
      const step = primary.value >= 2 && action.delta > 0 ? 0.25 : action.delta;
      const nextVal = roundMult(primary.value + step);
      const patch: PricingRule =
        primary.field === "multiply"
          ? { id: rule.id, multiply: nextVal }
          : { id: rule.id, parts: { [primary.field]: nextVal } };
      return {
        ...clamped,
        ruleOverrides: upsertRuleOverride(clamped.ruleOverrides, patch),
      };
    }
    case "stats-rule-remove": {
      const { data, clamped } = resolveCurrent();
      const rule = getSelectedRule(data, clamped);
      if (!rule) return clamped;
      if (rule.id.startsWith("tui:")) {
        const updated: LiteStatsState = {
          ...clamped,
          ruleOverrides: clamped.ruleOverrides.filter((item) => item.id !== rule.id),
        };
        return clampStatsCursors(updated, resolveStatsViewData(model, updated));
      }
      return {
        ...clamped,
        ruleOverrides: upsertRuleOverride(clamped.ruleOverrides, {
          id: rule.id,
          enabled: false,
        }),
      };
    }
    case "stats-multiplier-col": {
      if (!stats.multiplierPartsExpanded) return stats;
      const nextCol = (stats.multiplierColIndex + action.delta + STATS_MULTIPLIER_COLUMNS.length) % STATS_MULTIPLIER_COLUMNS.length;
      return { ...stats, multiplierColIndex: nextCol };
    }
    case "stats-multiplier-step": {
      const { data, clamped } = resolveCurrent();
      const targetModel = getSelectedModelResolution(data, clamped);
      if (!targetModel) return clamped;
      const col = clamped.multiplierPartsExpanded
        ? (STATS_MULTIPLIER_COLUMNS[clamped.multiplierColIndex] ?? "model")
        : "model";
      const currentVal = targetModel.multipliers[col];
      const step = currentVal >= 2 && action.delta > 0 ? 0.25 : action.delta;
      const nextVal = roundMult(currentVal + step);
      const rawKey = targetModel.raw_model;
      return {
        ...clamped,
        multiplierOverrides: {
          ...clamped.multiplierOverrides,
          [rawKey]: { ...(clamped.multiplierOverrides[rawKey] ?? {}), [col]: nextVal },
        },
      };
    }
    case "stats-multiplier-set": {
      const { data, clamped } = resolveCurrent();
      const targetModel = getSelectedModelResolution(data, clamped);
      if (!targetModel) return clamped;
      const col = clamped.multiplierPartsExpanded
        ? (STATS_MULTIPLIER_COLUMNS[clamped.multiplierColIndex] ?? "model")
        : "model";
      const rawKey = targetModel.raw_model;
      return {
        ...clamped,
        multiplierOverrides: {
          ...clamped.multiplierOverrides,
          [rawKey]: { ...(clamped.multiplierOverrides[rawKey] ?? {}), [col]: roundMult(action.value) },
        },
      };
    }
    case "stats-multiplier-toggle-zero": {
      const { data, clamped } = resolveCurrent();
      const targetModel = getSelectedModelResolution(data, clamped);
      if (!targetModel) return clamped;
      const col = clamped.multiplierPartsExpanded
        ? (STATS_MULTIPLIER_COLUMNS[clamped.multiplierColIndex] ?? "model")
        : "model";
      const currentVal = targetModel.multipliers[col];
      const nextVal = currentVal === 0 ? 1 : 0;
      const rawKey = targetModel.raw_model;
      return {
        ...clamped,
        multiplierOverrides: {
          ...clamped.multiplierOverrides,
          [rawKey]: { ...(clamped.multiplierOverrides[rawKey] ?? {}), [col]: nextVal },
        },
      };
    }
    case "stats-start-edit": {
      if (action.target === "export_path") {
        return {
          ...stats,
          editing: {
            target: "export_path",
            value: "./cchistory-pricing.json",
            placeholder: "./cchistory-pricing.json",
          },
        };
      }
      if (action.target === "add_rule") {
        return {
          ...stats,
          editing: {
            target: "add_rule",
            value: "",
            placeholder: "antigravity:subagent=4 or codex:gpt-6.2-*=cr:2",
          },
        };
      }
      const { data, clamped } = resolveCurrent();
      if (action.target === "quota") {
        const currentQuota = data.breakdown.quota_limit_usd;
        return {
          ...clamped,
          editing: {
            target: "quota",
            value: "",
            placeholder: currentQuota !== undefined ? String(currentQuota) : undefined,
          },
        };
      }
      if (action.target === "rule_value") {
        const rule = getSelectedRule(data, clamped);
        if (!rule) return clamped;
        const primary = primaryRuleFactor(rule);
        return {
          ...clamped,
          editing: {
            target: "rule_value",
            ruleId: rule.id,
            value: "",
            placeholder: primary.field === "multiply" ? String(primary.value) : `${primary.field}=${primary.value}`,
          },
        };
      }
      const targetModel = getSelectedModelResolution(data, clamped);
      if (!targetModel) return clamped;
      if (action.target === "alias") {
        return {
          ...clamped,
          editing: {
            target: "alias",
            rawModel: targetModel.raw_model,
            value: "",
            placeholder: targetModel.resolved_model,
          },
        };
      }
      const col = clamped.multiplierPartsExpanded
        ? (STATS_MULTIPLIER_COLUMNS[clamped.multiplierColIndex] ?? "model")
        : "model";
      return {
        ...clamped,
        editing: {
          target: "multiplier",
          rawModel: targetModel.raw_model,
          col,
          value: "",
          placeholder: String(targetModel.multipliers[col]),
        },
      };
    }
    case "stats-edit-char":
      return stats.editing
        ? { ...stats, editing: { ...stats.editing, value: `${stats.editing.value}${action.char}` } }
        : stats;
    case "stats-edit-backspace":
      return stats.editing
        ? { ...stats, editing: { ...stats.editing, value: stats.editing.value.slice(0, Math.max(0, stats.editing.value.length - 1)) } }
        : stats;
    case "stats-edit-cancel":
      return { ...stats, editing: undefined };
    case "stats-edit-commit": {
      const edit = stats.editing;
      if (!edit) return stats;
      const trimmed = edit.value.trim();
      if (!trimmed) {
        return { ...stats, editing: undefined };
      }
      if (edit.target === "quota") {
        if (trimmed === "0" || trimmed.toLowerCase() === "clear" || trimmed.toLowerCase() === "none") {
          return { ...stats, quotaUsdOverride: undefined, editing: undefined };
        }
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed) || parsed <= 0) return { ...stats, editing: undefined };
        return { ...stats, quotaUsdOverride: parsed, editing: undefined };
      }
      if (edit.target === "alias" && edit.rawModel) {
        const nextAliases = { ...stats.customAliases };
        if (trimmed.toLowerCase() === "clear" || trimmed.toLowerCase() === "none") {
          delete nextAliases[edit.rawModel];
        } else {
          nextAliases[edit.rawModel] = trimmed;
        }
        return { ...stats, customAliases: nextAliases, editing: undefined };
      }
      if (edit.target === "add_rule") {
        const parsedRule = parseTuiRuleInput(trimmed, stats.ruleOverrides.length + 1);
        if (!parsedRule) return { ...stats, editing: undefined };
        const updated: LiteStatsState = {
          ...stats,
          ruleOverrides: upsertRuleOverride(stats.ruleOverrides, parsedRule),
          editing: undefined,
        };
        return clampStatsCursors(updated, resolveStatsViewData(model, updated));
      }
      if (edit.target === "rule_value" && edit.ruleId) {
        const { data, clamped } = resolveCurrent();
        const rule = data.appliedRules.find((item) => item.id === edit.ruleId);
        if (!rule) return { ...clamped, editing: undefined };
        const patch = parseRuleValueEdit(rule, trimmed);
        if (!patch) return { ...clamped, editing: undefined };
        return {
          ...clamped,
          ruleOverrides: upsertRuleOverride(clamped.ruleOverrides, patch),
          editing: undefined,
        };
      }
      if (edit.target === "multiplier" && edit.rawModel && edit.col) {
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed) || parsed < 0) return { ...stats, editing: undefined };
        return {
          ...stats,
          multiplierOverrides: {
            ...stats.multiplierOverrides,
            [edit.rawModel]: { ...(stats.multiplierOverrides[edit.rawModel] ?? {}), [edit.col]: roundMult(parsed) },
          },
          editing: undefined,
        };
      }
      return { ...stats, editing: undefined };
    }
    case "stats-reset-overrides":
      return {
        ...stats,
        useBuiltinRulesOverride: undefined,
        ruleOverrides: [],
        customAliases: {},
        multiplierOverrides: {},
        quotaUsdOverride: undefined,
        editing: undefined,
      };
    case "stats-cal-move": {
      const { data, clamped } = resolveCurrent();
      const cal = data.calendar;
      if (!cal) return clamped;
      const current = resolveCalendarCursorDate(cal, clamped.calendarCursorDate);
      const startNum = dayKeyToUtcDayNumber(cal.start_date);
      const endNum = dayKeyToUtcDayNumber(cal.end_date);
      const nextNum = Math.min(endNum, Math.max(startNum, dayKeyToUtcDayNumber(current) + action.deltaDays));
      const nextDate = utcDayNumberToDayKey(nextNum);
      return { ...clamped, calendarCursorDate: nextDate };
    }
    case "stats-cal-pan": {
      const { data, clamped } = resolveCurrent();
      const cal = data.calendar;
      if (!cal) return clamped;
      const maxPan = Math.max(0, cal.week_count - 1);
      const nextPan = Math.min(maxPan, Math.max(0, clamped.calendarPanWeek + action.deltaWeeks));
      // Also move cursor into the newly panned week window so auto-centering never snaps it back.
      const current = resolveCalendarCursorDate(cal, clamped.calendarCursorDate);
      const startNum = dayKeyToUtcDayNumber(cal.start_date);
      const endNum = dayKeyToUtcDayNumber(cal.end_date);
      const shiftedNum = Math.min(endNum, Math.max(startNum, dayKeyToUtcDayNumber(current) + action.deltaWeeks * 7));
      return {
        ...clamped,
        calendarPanWeek: nextPan,
        calendarCursorDate: utcDayNumberToDayKey(shiftedNum),
      };
    }
    case "stats-cal-shift-window": {
      const { data, clamped } = resolveCurrent();
      const cal = data.calendar;
      if (!cal) return clamped;
      const shifted = shiftCalendarWindow(cal.start_date, cal.end_date, action.direction);
      const updated: LiteStatsState = {
        ...clamped,
        timePreset: "all",
        customStartDate: shifted.startDate,
        customEndDate: shifted.endDate,
        calendarCursorDate: undefined,
        calendarPanWeek: 0,
        filters: { ...clamped.filters, timeKeys: [] },
        cursors: { ...clamped.cursors, matrix: 0, sessions: 0 },
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-cal-cycle-color-by": {
      const idx = STATS_CALENDAR_COLOR_BY.indexOf(stats.calendarColorBy);
      const next = STATS_CALENDAR_COLOR_BY[(idx + 1) % STATS_CALENDAR_COLOR_BY.length] ?? "source";
      return { ...stats, calendarColorBy: next };
    }
    case "stats-cal-cycle-metric": {
      const idx = STATS_CALENDAR_METRICS.indexOf(stats.calendarMetric);
      const next = STATS_CALENDAR_METRICS[(idx + 1) % STATS_CALENDAR_METRICS.length] ?? "adjusted_cost";
      const nextBar: LiteStatsBarMetric =
        next === "tokens" ? "tokens" : next === "adjusted_cost" || next === "list_cost" ? "adjusted_cost" : stats.barMetric;
      return { ...stats, calendarMetric: next, barMetric: nextBar };
    }
    case "stats-cal-toggle-fill": {
      const idx = CALENDAR_FILL_MODES.indexOf(stats.calendarFillMode);
      const next = CALENDAR_FILL_MODES[(idx + 1) % CALENDAR_FILL_MODES.length] ?? "stipple";
      return { ...stats, calendarFillMode: next };
    }
    case "stats-cal-toggle-theme":
      return { ...stats, calendarTheme: stats.calendarTheme === "dark" ? "light" : "dark" };
    case "stats-cal-cycle-palette": {
      const idx = CALENDAR_PALETTES.indexOf(stats.calendarPalette);
      const next = CALENDAR_PALETTES[(idx + 1) % CALENDAR_PALETTES.length] ?? "sage";
      return { ...stats, calendarPalette: next };
    }
    case "stats-cal-toggle-compact": {
      const idx = CALENDAR_BRICK_LAYOUTS.indexOf(stats.calendarLayout);
      const next = CALENDAR_BRICK_LAYOUTS[(idx + 1) % CALENDAR_BRICK_LAYOUTS.length] ?? "3x1";
      return { ...stats, calendarLayout: next, calendarCompact: next === "1x1" };
    }
    case "stats-cal-toggle-category": {
      const { data, clamped } = resolveCurrent();
      const cal = data.calendar;
      if (!cal) return clamped;
      const cat = cal.categories.find((c) => !c.is_other && c.color_slot === action.slotIndex);
      if (!cat) return clamped;
      const nextFilters: LiteStatsFilters = { ...clamped.filters };
      if (cal.color_by === "source") nextFilters.sourceIds = toggleKey(nextFilters.sourceIds, cat.key);
      else if (cal.color_by === "model") nextFilters.models = toggleKey(nextFilters.models, cat.key);
      else if (cal.color_by === "project") nextFilters.projectIds = toggleKey(nextFilters.projectIds, cat.key);
      else if (cal.color_by === "host") nextFilters.hostIds = toggleKey(nextFilters.hostIds, cat.key);
      else if (cal.color_by === "role") {
        const role = cat.key as SessionExecutionRole;
        nextFilters.roles = nextFilters.roles.includes(role)
          ? nextFilters.roles.filter((r) => r !== role)
          : [...nextFilters.roles, role];
      } else {
        return clamped;
      }
      const updated: LiteStatsState = {
        ...clamped,
        filters: nextFilters,
        cursors: { ...clamped.cursors, matrix: 0, sessions: 0 },
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-cal-pin": {
      const { data, clamped } = resolveCurrent();
      const cal = data.calendar;
      if (!cal) return clamped;
      const date = resolveCalendarCursorDate(cal, clamped.calendarCursorDate);
      let targetBucket: UsageTimeBucket = "day";
      let targetKey = date;
      if (action.unit === "month") {
        targetBucket = "month";
        targetKey = date.slice(0, 7);
      } else if (action.unit === "week") {
        targetBucket = "day";
        // Pin all 7 days of the focused ISO week so week-mode mismatches never drop days.
        const focusedCell = cal.days.find((d) => d.date === date);
        const weekDates = focusedCell
          ? cal.days.filter((d) => d.in_range && d.week_index === focusedCell.week_index).map((d) => d.date)
          : [date];
        const allPinned = weekDates.length > 0 && weekDates.every((k) => clamped.filters.timeKeys.includes(k));
        const nextKeys = allPinned
          ? clamped.filters.timeKeys.filter((k) => !weekDates.includes(k))
          : [...new Set([...clamped.filters.timeKeys, ...weekDates])];
        const updated: LiteStatsState = {
          ...clamped,
          timeBucket: "day",
          timeBucketPinned: true,
          filters: { ...clamped.filters, timeKeys: nextKeys },
          cursors: { ...clamped.cursors, matrix: 0, sessions: 0 },
        };
        return clampStatsCursors(updated, resolveStatsViewData(model, updated));
      }
      const switchingBucket = clamped.timeBucket !== targetBucket;
      const baseKeys = switchingBucket ? [] : clamped.filters.timeKeys;
      const nextKeys = toggleKey(baseKeys, targetKey);
      const updated: LiteStatsState = {
        ...clamped,
        timeBucket: targetBucket,
        timeBucketPinned: true,
        filters: { ...clamped.filters, timeKeys: nextKeys },
        cursors: { ...clamped.cursors, matrix: 0, sessions: 0 },
      };
      return clampStatsCursors(updated, resolveStatsViewData(model, updated));
    }
    case "stats-cal-jump": {
      const { data, clamped } = resolveCurrent();
      const cal = data.calendar;
      if (!cal) return clamped;
      return {
        ...clamped,
        calendarCursorDate: action.edge === "first" ? cal.start_date : cal.end_date,
        calendarPanWeek: action.edge === "first" ? 0 : Math.max(0, cal.week_count - 1),
      };
    }
  }
}

export function resolveCalendarCursorDate(
  calendar: UsageCalendarSnapshot,
  cursorDate?: string,
): string {
  if (cursorDate && cursorDate >= calendar.start_date && cursorDate <= calendar.end_date) {
    return cursorDate;
  }
  if (calendar.highlights.peak_day) return calendar.highlights.peak_day.date;
  for (let i = calendar.days.length - 1; i >= 0; i -= 1) {
    const cell = calendar.days[i]!;
    if (cell.in_range && cell.metric_value > 0) return cell.date;
  }
  return calendar.end_date;
}

function parseTuiRuleInput(raw: string, seq: number): PricingRule | undefined {
  // Support compact part prefix after "=" such as `codex:gpt-6.2-*=cr:2` or `codex:gpt-6.2-*=cw:1.5`
  const eqIdx = raw.lastIndexOf("=");
  let field: "multiply" | "cache_read" | "cache_write" = "multiply";
  let spec = raw;
  if (eqIdx > 0) {
    const rhs = raw.slice(eqIdx + 1).trim();
    const partMatch = /^(cr|cache_read|cw|cache_write):(.+)$/iu.exec(rhs);
    if (partMatch) {
      field = partMatch[1]!.toLowerCase().startsWith("cr") || partMatch[1]!.toLowerCase() === "cache_read"
        ? "cache_read"
        : "cache_write";
      spec = `${raw.slice(0, eqIdx)}=${partMatch[2]!.trim()}`;
    }
  }
  try {
    const rule = parseMultiplierRuleSpec(spec, field, "config");
    return {
      ...rule,
      id: `tui:rule-${seq}`,
    };
  } catch {
    return undefined;
  }
}

function parseRuleValueEdit(rule: EffectivePricingRuleSummary, raw: string): PricingRule | undefined {
  const eqIdx = raw.indexOf("=");
  if (eqIdx > 0) {
    const key = raw.slice(0, eqIdx).trim().toLowerCase();
    const val = Number(raw.slice(eqIdx + 1).trim());
    if (!Number.isFinite(val) || val < 0) return undefined;
    const rounded = roundMult(val);
    if (key === "all" || key === "m" || key === "model" || key === "multiply") {
      return { id: rule.id, multiply: rounded };
    }
    const partKey: keyof TokenPartMultipliers | undefined =
      key === "in" || key === "input"
        ? "input"
        : key === "cr" || key === "cache_read"
          ? "cache_read"
          : key === "cw" || key === "cache_write"
            ? "cache_write"
            : key === "out" || key === "output"
              ? "output"
              : key === "r" || key === "reasoning"
                ? "reasoning"
                : undefined;
    if (!partKey) return undefined;
    return { id: rule.id, parts: { [partKey]: rounded } };
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return undefined;
  const primary = primaryRuleFactor(rule);
  const rounded = roundMult(num);
  return primary.field === "multiply"
    ? { id: rule.id, multiply: rounded }
    : { id: rule.id, parts: { [primary.field]: rounded } };
}
