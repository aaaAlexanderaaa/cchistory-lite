/**
 * Role: Context-aware Stats `Tab` action menu catalog and scrollable bottom drawer
 * renderer across all Lite TUI stats views (Calendar, Quad, Matrix, Sessions, Anomalies,
 * Trace, and Calibrate). Keeps secondary controls discoverable with live values and
 * plain explanations without covering the brick wall or charts above.
 * Excludes stats state reducers (stats-state.ts) and main view renderers.
 */

import { activeSectionTitle, bold, cursor as cursorColor, cyan, dim, yellow } from "./colors.js";
import type { LiteBrowserAction } from "./state.js";
import type { LiteStatsResolvedViewData, LiteStatsState } from "./stats-state.js";
import { clipLine, compact, displayWidth, padLine } from "./text.js";

export interface StatsMenuItem {
  id: string;
  hotkey: string;
  matchKey?: string;
  label: string;
  currentValue?: string;
  description: string;
  action: LiteBrowserAction;
  /** Keep drawer open so visual changes (fill, palette, size, sort, filters) preview live above. */
  keepOpen: boolean;
}

function entry(
  id: string,
  hotkey: string,
  label: string,
  description: string,
  action: LiteBrowserAction,
  opts: { keepOpen?: boolean; value?: string; noMatch?: boolean } = {},
): StatsMenuItem {
  return {
    id,
    hotkey,
    ...(opts.noMatch ? {} : { matchKey: hotkey }),
    label,
    ...(opts.value !== undefined ? { currentValue: opts.value } : {}),
    description,
    action,
    keepOpen: opts.keepOpen ?? false,
  };
}

function formatMetricLabel(metric: LiteStatsState["calendarMetric"]): string {
  if (metric === "adjusted_cost") return "Adj$";
  if (metric === "list_cost") return "List$";
  return metric === "tokens" ? "Tokens" : "Calls";
}

function formatFillLabel(mode: LiteStatsState["calendarFillMode"]): string {
  return mode === "full" ? "flat" : mode === "stipple" ? "stipple" : "solid";
}

function formatSortLabel(sortBy: LiteStatsState["sortBy"]): string {
  if (sortBy === "adjusted_cost") return "adj$";
  if (sortBy === "list_cost") return "list$";
  if (sortBy === "tokens") return "tok";
  return sortBy === "label" ? "name" : sortBy;
}

function formatRangeLabel(stats: LiteStatsState): string {
  if (stats.customStartDate || stats.customEndDate) return "custom";
  return stats.timePreset;
}

function buildViewSwitchItems(stats: LiteStatsState, data: LiteStatsResolvedViewData): StatsMenuItem[] {
  const items: StatsMenuItem[] = [];
  if (stats.view !== "quad") {
    items.push(entry("view-quad", "0", "Overview", "Switch to 2x2 stats overview (Source, Project, Time, Model)", { type: "stats-set-view", view: "quad" }));
  }
  if (stats.view !== "calendar") {
    items.push(entry("view-calendar", "C", "Calendar", "Switch to GitHub-style Mon-Sun calendar heatmap and annual summary", { type: "stats-set-view", view: "calendar" }));
  }
  if (stats.view !== "matrix") {
    items.push(entry("view-matrix", "v", "Matrix", "Switch to sortable multi-dimension table with Hit% and multipliers", { type: "stats-set-view", view: "matrix" }));
  }
  if (stats.view !== "sessions") {
    items.push(entry("view-sessions", "S", "Sessions", "Switch to ranked top sessions (Enter to open, T for call trace)", { type: "stats-set-view", view: "sessions" }));
  }
  if (stats.view !== "anomalies") {
    const count = data.anomalies.length;
    items.push(entry("view-anomalies", "a", "Anomalies", "Inspect cache-miss cliffs, polling loops, and context bloat", { type: "stats-set-view", view: "anomalies" }, { value: `${count}` }));
  }
  if (stats.view !== "multipliers") {
    items.push(entry("view-calibrate", "m", "Calibrate", "Edit pricing rules, multipliers, model aliases, and period quota", { type: "stats-set-view", view: "multipliers" }));
  }
  return items;
}

function buildPricingToolItems(data: LiteStatsResolvedViewData): StatsMenuItem[] {
  const limit = data.breakdown.overview.cost?.quota_limit_usd;
  return [
    entry("tool-quota", "$", "Quota USD", "Set a period USD budget limit for quota % and pace projection", { type: "stats-start-edit", target: "quota" }, { value: limit !== undefined ? `$${limit.toFixed(0)}` : "off" }),
    entry("tool-export", "E", "Export Rules", "Write active pricing overrides and aliases to a JSON config file", { type: "stats-start-edit", target: "export_path" }),
  ];
}

export function getStatsMenuItems(stats: LiteStatsState, data: LiteStatsResolvedViewData): StatsMenuItem[] {
  const clearFilters = entry("clear-filters", "c", "Clear Filters", "Reset active category, host, role, and pinned date filters", { type: "stats-clear-filters" });
  const views = buildViewSwitchItems(stats, data);

  if (stats.view === "calendar") {
    return [
      ...views,
      entry("cal-metric", "M", "Metric", "Switch cell value between Adj$, Tokens, List$, and Calls", { type: "stats-cal-cycle-metric" }, { keepOpen: true, value: formatMetricLabel(stats.calendarMetric) }),
      entry("cal-fill", "u", "Fill Style", "Cycle stipple (░▒▓█), dark solid bricks, or flat share", { type: "stats-cal-toggle-fill" }, { keepOpen: true, value: formatFillLabel(stats.calendarFillMode) }),
      entry("cal-size", "z", "Brick Size", "Cycle wide 3x1, square 2x1, or compact 7-row 1x1 grid", { type: "stats-cal-toggle-compact" }, { keepOpen: true, value: stats.calendarLayout }),
      entry("cal-palette", "p", "Palette", "Switch companion hue: sage green, muted rose, or soft teal", { type: "stats-cal-cycle-palette" }, { keepOpen: true, value: stats.calendarPalette }),
      entry("cal-theme", "D", "Theme", "Switch luminance direction for dark or light terminal background", { type: "stats-cal-toggle-theme" }, { keepOpen: true, value: stats.calendarTheme }),
      entry("cal-range", "t", "Range Preset", "Cycle quick range preset (all, 7d, 30d, 90d, 180d, year)", { type: "stats-cycle-time-preset" }, { keepOpen: true, value: formatRangeLabel(stats) }),
      entry("cal-pan-left", "H", "Pan Left", "Scroll wide calendar wall 8 weeks earlier", { type: "stats-cal-pan", deltaWeeks: -8 }, { keepOpen: true }),
      entry("cal-pan-right", "L", "Pan Right", "Scroll wide calendar wall 8 weeks later", { type: "stats-cal-pan", deltaWeeks: 8 }, { keepOpen: true }),
      entry("cal-pin-week", "W", "Pin Week", "Filter shared stats to the currently focused calendar week", { type: "stats-cal-pin", unit: "week" }, { keepOpen: true }),
      entry("cal-pin-month", "N", "Pin Month", "Filter shared stats to the currently focused calendar month", { type: "stats-cal-pin", unit: "month" }, { keepOpen: true }),
      clearFilters,
      ...buildPricingToolItems(data),
    ];
  }

  if (stats.view === "trace") {
    return [
      entry("trace-back", "Esc", "Back", "Return to the previous statistics view", { type: "exit-stats-trace" }, { noMatch: true }),
      entry("trace-open", "O", "Open Session", "Jump to this session in the main conversation browser", { type: "open-stats-session" }),
      entry("trace-anom", "f", "Anomalies Only", "Hide normal calls and show only anomalous or cache-miss rows", { type: "stats-toggle-trace-anomalies" }, { keepOpen: true, value: stats.traceOnlyAnomalies ? "on" : "off" }),
      entry("trace-sub", "u", "Subagents", "Include or hide delegated subagent calls in the waterfall", { type: "stats-toggle-trace-subagents" }, { keepOpen: true, value: stats.traceIncludeSubagents ? "on" : "off" }),
    ];
  }

  if (stats.view === "multipliers") {
    return [
      ...views,
      entry("cal-pane", "p", "Switch Pane", "Toggle focus between the top Rules pane and bottom Models pane", { type: "stats-calibrate-switch-section" }, { value: stats.calibrateSection }),
      entry("cal-parts", "x", "Token Parts", "Show or hide per-part In/CR/CW/Out/Reas multiplier columns", { type: "stats-calibrate-toggle-parts" }, { keepOpen: true, value: stats.multiplierPartsExpanded ? "expanded" : "compact" }),
      entry("cal-builtin", "B", "Built-in Rules", "Enable or disable bundled Codex cache-read quota rules", { type: "stats-toggle-builtin-rules" }, { keepOpen: true, value: stats.useBuiltinRulesOverride === false ? "OFF" : "ON" }),
      entry("cal-add", "n", "Add Rule", "Add a custom scoped multiplier rule (e.g. source:role=factor)", { type: "stats-start-edit", target: "add_rule" }),
      entry("cal-edit", "e", "Edit Value", "Type an exact multiplier number for the highlighted row", { type: "stats-start-edit", target: stats.calibrateSection === "rules" ? "rule_value" : "multiplier" }),
      stats.calibrateSection === "models"
        ? entry("cal-alias", "a", "Model Alias", "Map the highlighted model to a priced catalog model", { type: "stats-start-edit", target: "alias" })
        : entry("cal-del", "d", "Remove Rule", "Disable built-in rule or delete highlighted custom rule", { type: "stats-rule-remove" }, { keepOpen: true }),
      entry("cal-reset", "R", "Reset All", "Clear all in-memory pricing, alias, and quota overrides", { type: "stats-reset-overrides" }, { keepOpen: true }),
      ...buildPricingToolItems(data),
    ];
  }

  const common: StatsMenuItem[] = [...views];
  if (stats.view === "quad" || stats.view === "sessions") {
    common.push(entry("bar-metric", "M", "Bar Metric", "Toggle bar width scale between adjusted USD and total tokens", { type: "stats-toggle-bar-metric" }, { keepOpen: true, value: stats.barMetric === "tokens" ? "Tokens" : "Adj$" }));
  }
  if (stats.view === "matrix") {
    common.push(entry("matrix-group", "g", "Grouping", "Cycle matrix columns: project×model, model×time, project×time, all 4", { type: "stats-cycle-matrix-group" }, { keepOpen: true, value: stats.matrixGroup }));
  }
  if (stats.view === "anomalies") {
    common.push(
      entry("anom-tab", "g", "Findings Tab", "Cycle Anomalies, Subagent Families, and Tool Patterns", { type: "stats-cycle-anomalies-tab" }, { keepOpen: true, value: stats.anomaliesTab }),
      entry("anom-open", "O", "Open Session", "Open the highlighted session in the conversation browser", { type: "open-stats-session" }),
    );
  }
  if (stats.view === "sessions") {
    common.push(entry("sess-trace", "T", "Call Trace", "Inspect per-call token waterfall and cache drops for selected session", { type: "open-stats-trace" }));
  }
  if (stats.view !== "anomalies") {
    common.push(entry("sort-order", "o", "Sort Order", "Cycle row sort metric (adj$, list$, tokens, turns, name)", { type: "stats-cycle-sort" }, { keepOpen: true, value: formatSortLabel(stats.sortBy) }));
  }
  common.push(entry("time-window", "t", "Time Window", "Cycle preset window (all, today, 24h, 7d, 30d, 90d, 180d, year)", { type: "stats-cycle-time-preset" }, { keepOpen: true, value: formatRangeLabel(stats) }));
  if (stats.view === "quad" || stats.view === "matrix") {
    common.push(
      entry("time-bucket", "b", "Time Bucket", "Change time grouping: day, week, month, hour, or hour_of_day", { type: "stats-cycle-time-bucket" }, { keepOpen: true, value: stats.timeBucket }),
      entry("week-mode", "w", "Week Mode", "Switch weekly boundary: rolling 7d, ISO week, or custom reset", { type: "stats-cycle-week-mode" }, { keepOpen: true, value: stats.weekMode }),
    );
  }
  common.push(clearFilters, ...buildPricingToolItems(data));
  return common;
}

export function renderStatsActionDrawer(
  items: readonly StatsMenuItem[],
  cursorIndex: number,
  width: number,
  maxLines: number,
): string[] {
  if (maxLines <= 0) return [];
  const safeIdx = items.length > 0 ? Math.max(0, Math.min(items.length - 1, cursorIndex)) : 0;
  const out: string[] = [dim("─".repeat(Math.max(10, width)))];
  if (maxLines === 1) return out;

  const headerLeft = `  ${activeSectionTitle(`▸ More Actions (${safeIdx + 1}/${items.length})`)}`;
  const headerRight = dim("↑/↓ select · Enter run · [key] trigger · Tab/Esc close");
  const gap = width - displayWidth(headerLeft) - displayWidth(headerRight);
  out.push(gap >= 2 ? clipLine(`${headerLeft}${" ".repeat(gap)}${headerRight}`, width) : clipLine(headerLeft, width));

  const visibleSlots = Math.max(0, maxLines - 2);
  if (visibleSlots === 0 || items.length === 0) return out.slice(0, maxLines);

  let start = 0;
  if (items.length > visibleSlots) {
    start = Math.max(0, Math.min(items.length - visibleSlots, safeIdx - Math.floor(visibleSlots / 2)));
  }
  const end = Math.min(items.length, start + visibleSlots);
  const moreAbove = start;
  const moreBelow = items.length - end;

  for (let i = start; i < end; i += 1) {
    const item = items[i]!;
    const selected = i === safeIdx;
    const prefix = selected ? cursorColor("❯") : " ";
    const keyTag = padLine(`[${item.hotkey}]`, 5);
    const labelStr = padLine(item.label, 14);
    const valRaw = item.currentValue ?? "";
    const valCell = padLine(compact(valRaw, 10), 10);
    const styledKey = selected ? bold(cyan(keyTag)) : cyan(keyTag);
    const styledLabel = selected ? bold(labelStr) : labelStr;
    const styledVal = valRaw ? yellow(valCell) : dim(valCell);

    let scrollTag = "";
    if (i === start && moreAbove > 0) scrollTag = dim(` ↑${moreAbove}`);
    else if (i === end - 1 && moreBelow > 0) scrollTag = dim(` ↓${moreBelow}`);

    const leftPart = `  ${prefix} ${styledKey} ${styledLabel} ${styledVal} `;
    const descBudget = Math.max(0, width - displayWidth(leftPart) - displayWidth(scrollTag));
    const desc = descBudget > 4 ? dim(clipLine(item.description, descBudget)) : "";
    const rowPad = Math.max(0, width - displayWidth(leftPart) - displayWidth(desc) - displayWidth(scrollTag));
    out.push(clipLine(`${leftPart}${desc}${" ".repeat(rowPad)}${scrollTag}`, width));
  }

  return out.slice(0, maxLines);
}
