/**
 * Role: Pure ANSI frame renderer for the Lite TUI Plan A statistics dashboard
 * (`2×2` cross-filter quadrants, `v` matrix table, and `m` multiplier calibration view).
 * Excludes stats reducer logic (stats-state.ts) and core usage math (canonical).
 */

import type {
  EffectivePricingRuleSummary,
  ModelPricingResolution,
  UsageCostBreakdown,
  UsageStatsRollupRow,
} from "@cchistory/domain";
import {
  buildDenseTimeSeries,
  formatPricingRuleEffect,
  formatPricingRuleMatch,
} from "@cchistory/live-runtime";
import {
  activeItem,
  activeSectionTitle,
  bold,
  cursor as cursorColor,
  cyan,
  danger,
  dim,
  green,
  isColorEnabled,
  magenta,
  muted,
  sectionTitle,
  selectedItem,
  warning,
  yellow,
} from "./colors.js";
import type { LiteBrowserModel } from "./model.js";
import { viewportWindow } from "./render.js";
import type { LiteBrowserState } from "./state.js";
import { renderAnomaliesView } from "./stats-anomalies-render.js";
import { renderCalendarView } from "./stats-calendar-render.js";
import { renderMatrixView } from "./stats-matrix-render.js";
import { getStatsMenuItems, renderStatsActionDrawer } from "./stats-menu.js";
import { renderTraceView } from "./stats-trace-render.js";
import {
  STATS_MULTIPLIER_COLUMNS,
  activeFilterSelection,
  hasActiveStatsFilters,
  resolveStatsViewData,
  type LiteStatsQuadrant,
  type LiteStatsResolvedViewData,
  type LiteStatsState,
} from "./stats-state.js";
import {
  formatTuiTimeLabel,
  renderTopSessionsView,
  renderTuiCacheHit,
  renderTuiDiagnosticsBar,
  renderTuiQuotaGauge,
  renderTuiSparkline,
  renderTuiStackedFractionalBar,
} from "./stats-visuals.js";
import {
  clipLine,
  compact,
  displayWidth,
  formatCompactCount,
  padLine,
} from "./text.js";

function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

function formatMultCell(value: number): string {
  const s = Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/u, "").replace(/\.$/u, "");
  return `${s}x`;
}

function formatQuotaLabel(cost: UsageCostBreakdown | undefined): string {
  if (!cost || cost.quota_limit_usd === undefined || cost.quota_percent === undefined) return "";
  return `Quota ${cost.quota_percent.toFixed(1)}%/$${cost.quota_limit_usd.toFixed(0)}`;
}

function padRight(text: string, width: number): string {
  const clipped = clipLine(text, width);
  const gap = Math.max(0, width - displayWidth(clipped));
  return `${" ".repeat(gap)}${clipped}`;
}

export function renderStatsDashboard(
  model: LiteBrowserModel,
  state: LiteBrowserState,
  width: number,
  contentHeight: number,
  now?: number,
): string[] {
  const stats = state.stats;
  const data = resolveStatsViewData(model, stats, now);
  const lines: string[] = [];

  lines.push(renderHeaderLine(stats, data, width));
  lines.push(dim("─".repeat(Math.max(10, width))));
  if (stats.view === "calendar") {
    lines.push(renderCalendarTotalsBar(data, stats, width));
    if (stats.editing || hasActiveCalendarOverlayFilter(stats)) {
      lines.push(renderCalendarFilterOrEditBar(stats, width));
    }
  } else if (stats.view !== "trace") {
    lines.push(renderTotalsBar(data, width));
    if (contentHeight >= 15) {
      const diagLine = renderTuiDiagnosticsBar(data, width);
      if (diagLine) lines.push(diagLine);
    }
    lines.push(renderFilterOrEditBar(data, stats, width));
  } else if (stats.editing) {
    lines.push(renderFilterOrEditBar(data, stats, width));
  }

  const reserveLegend = contentHeight >= 10 && stats.view !== "calendar" && !stats.menuOpen;
  const bodyBudget = Math.max(4, contentHeight - lines.length - (reserveLegend ? 1 : 0));
  if (stats.view === "calendar") {
    lines.push(...renderCalendarView(data, stats, width, bodyBudget));
  } else {
    const showDrawer = stats.menuOpen && bodyBudget >= 10;
    const drawerBudget = showDrawer ? Math.min(9, Math.max(5, Math.floor(bodyBudget * 0.42))) : 0;
    const viewBudget = Math.max(4, bodyBudget - drawerBudget);
    const viewLines =
      stats.view === "matrix"
        ? renderMatrixView(data, stats, width, viewBudget)
        : stats.view === "sessions"
          ? renderTopSessionsView(data, stats, width, viewBudget)
          : stats.view === "anomalies"
            ? renderAnomaliesView(data, stats, width, viewBudget)
            : stats.view === "trace"
              ? renderTraceView(data, stats, width, viewBudget)
              : stats.view === "multipliers"
                ? renderMultipliersView(data, stats, width, viewBudget)
                : renderQuadDashboard(data, stats, width, viewBudget);
    lines.push(...viewLines);
    if (showDrawer) {
      while (lines.length < contentHeight - drawerBudget) lines.push("");
      lines.splice(contentHeight - drawerBudget);
      lines.push(...renderStatsActionDrawer(getStatsMenuItems(stats, data), stats.menuCursor, width, drawerBudget));
    }
  }
  if (reserveLegend) {
    while (lines.length < contentHeight - 1) lines.push("");
    lines.splice(contentHeight - 1);
    lines.push(renderAbbrevLegendLine(width));
  }
  return lines.slice(0, contentHeight);
}

function shortSortTag(sortBy: LiteStatsState["sortBy"]): string {
  switch (sortBy) {
    case "adjusted_cost":
      return "adj$";
    case "list_cost":
      return "list$";
    case "tokens":
      return "tok";
    case "label":
      return "name";
    default:
      return sortBy;
  }
}

function renderAbbrevLegendLine(width: number): string {
  const barKey = isColorEnabled()
    ? `Bar ${cyan("█")}1× ${yellow("█")}adj`
    : "Bar █1× ▓adj";
  if (width >= 106) {
    return clipLine(
      `  ${barKey}${dim(" · In=Input · CR=CacheRead · CW=CacheWrite · Out=Output · Reas=Reasoning · Hit=CacheHit")}`,
      width,
    );
  }
  if (width >= 76) {
    return clipLine(
      `  ${barKey}${dim(" · In=Input · CR=CacheR · CW=CacheW · Out=Out · Reas=Reasoning · Hit=CacheHit")}`,
      width,
    );
  }
  return clipLine(`  ${barKey}${dim(" · In CR CW Out Reas Hit")}`, width);
}

function renderHeaderLine(stats: LiteStatsState, data: LiteStatsResolvedViewData, width: number): string {
  const quadTab = stats.view === "quad" ? bold(cyan("[0:Overview]")) : dim("0:Overview");
  const calTab = stats.view === "calendar" ? bold(cyan("[C:Calendar]")) : dim("C:Cal");
  const matrixTab = stats.view === "matrix" ? bold(cyan("[v:Matrix]")) : dim("v:Matrix");
  const sessionsTab = stats.view === "sessions" ? bold(cyan("[S:Sessions]")) : dim("S:Sessions");
  const anomCount = data.anomalies.length;
  const anomText = anomCount > 0 ? `a:Anom(${anomCount})` : "a:Anom";
  const anomTab =
    stats.view === "anomalies"
      ? bold(cyan(`[${anomText}]`))
      : anomCount > 0
        ? yellow(anomText)
        : dim(anomText);
  const traceTab = stats.view === "trace" ? ` ${bold(cyan("[Trace]"))}` : "";
  const multTab = stats.view === "multipliers" ? bold(cyan("[m:Calibrate]")) : dim("m:Calibrate");
  const rangeStr =
    data.calendar
      ? `${data.calendar.start_date}..${data.calendar.end_date}`
      : stats.customStartDate || stats.customEndDate
        ? `${stats.customStartDate ?? "*"}..${stats.customEndDate ?? "*"}`
        : stats.timePreset;
  if (stats.view === "calendar") {
    const leftTabs =
      width < 92
        ? `${activeSectionTitle("▸ Statistics")} ${calTab}`
        : `${activeSectionTitle("▸ Statistics")}  ${quadTab} ${calTab} ${matrixTab} ${sessionsTab} ${anomTab} ${multTab}`;
    const clampSuffix = data.calendar?.clamped_to_max_year ? dim(" (1y)") : "";
    const rightRange = `${yellow(rangeStr)}${clampSuffix}`;
    const gap = Math.max(2, width - displayWidth(leftTabs) - displayWidth(rightRange));
    return clipLine(`${leftTabs}${" ".repeat(gap)}${rightRange}`, width);
  }
  const timeBadge = yellow(`t:${rangeStr}`);
  const bucketBadge = green(`b:${stats.timeBucket}`);
  const weekBadge = dim(`w:${stats.weekMode}`);
  const sortBadge = magenta(`o:${shortSortTag(stats.sortBy)}`);
  const barBadge = stats.barMetric === "tokens" ? cyan("M:bar(tok)") : yellow("M:bar($)");
  if (width < 102) {
    const activeTab =
      stats.view === "matrix"
        ? matrixTab
        : stats.view === "sessions"
          ? sessionsTab
          : stats.view === "anomalies"
            ? anomTab
            : stats.view === "trace"
              ? bold(cyan("[Trace]"))
              : stats.view === "multipliers"
                ? multTab
                : quadTab;
    return clipLine(
      `${activeSectionTitle("▸ Statistics")} ${activeTab} ${timeBadge} ${bucketBadge} ${sortBadge} ${barBadge}`,
      width,
    );
  }
  const head = `${activeSectionTitle("▸ Statistics")}  ${quadTab} ${calTab} ${matrixTab} ${sessionsTab} ${anomTab}${traceTab} ${multTab}  ${timeBadge} ${bucketBadge} ${sortBadge} ${barBadge}`;
  const tail = width >= 134 ? ` ${weekBadge}  ${dim("(i/Esc close)")}` : width >= 116 ? ` ${dim("(i close)")}` : "";
  return clipLine(`${head}${tail}`, width);
}

function hasActiveCalendarOverlayFilter(stats: LiteStatsState): boolean {
  const f = stats.filters;
  return (
    f.sourceIds.length > 0 ||
    f.models.length > 0 ||
    f.projectIds.length > 0 ||
    f.hostIds.length > 0 ||
    f.roles.length > 0 ||
    f.timeKeys.length > 0
  );
}

function renderCalendarTotalsBar(data: LiteStatsResolvedViewData, stats: LiteStatsState, width: number): string {
  const ov = data.breakdown.overview;
  const cost = ov.cost;
  const eff = data.breakdown.efficiency ?? ov.efficiency;
  const adjVal = cost?.adjusted_cost_usd ?? 0;
  const listVal = cost?.list_cost_usd ?? 0;
  const costPart =
    Math.abs(adjVal - listVal) > 0.005
      ? `Adj ${yellow(formatUsd(adjVal))} ${dim(`(List ${formatUsd(listVal)})`)}`
      : `Adj ${yellow(formatUsd(adjVal))}`;
  const quotaPart = formatQuotaLabel(cost);
  const leftParts = [
    costPart,
    `${cyan(formatCompactCount(ov.total_tokens) || "0")} tok`,
    `Hit ${renderTuiCacheHit(eff?.cache_hit_ratio ?? null)}`,
    ...(quotaPart ? [quotaPart] : []),
  ];
  const leftStr = `  ${leftParts.join(" · ")}`;
  const cal = data.calendar;
  const modeTag =
    stats.calendarFillMode === "full" ? "flat" : stats.calendarFillMode === "stipple" ? "stipple" : "solid";
  const colorLabel =
    stats.calendarColorBy === "mix"
      ? "Mix"
      : stats.calendarColorBy.charAt(0).toUpperCase() + stats.calendarColorBy.slice(1);
  const metricLabel =
    stats.calendarMetric === "adjusted_cost"
      ? "Adj$"
      : stats.calendarMetric === "list_cost"
        ? "List$"
        : stats.calendarMetric === "tokens"
          ? "Tokens"
          : "Calls";
  const rightMeta = [
    colorLabel,
    metricLabel,
    modeTag,
    ...(stats.calendarColorBy !== "intensity" ? [stats.calendarPalette] : []),
    stats.calendarLayout,
    ...(stats.calendarTheme === "light" ? ["light"] : []),
  ].join(" · ");
  const rightStr = cal ? dim(rightMeta) : "";
  const gap = width - displayWidth(leftStr) - displayWidth(rightStr);
  if (rightStr && gap >= 2) {
    return clipLine(`${leftStr}${" ".repeat(gap)}${rightStr}`, width);
  }
  return clipLine(leftStr, width);
}

function renderCalendarFilterOrEditBar(stats: LiteStatsState, width: number): string {
  if (stats.editing) {
    const label =
      stats.editing.target === "export_path"
        ? "Export pricing JSON"
        : stats.editing.target === "quota"
          ? "Quota USD"
          : stats.editing.target;
    return clipLine(
      `  ${bold(cyan(`${label} ->`))} ${stats.editing.value}${cursorColor("_")}  ${dim("(Enter save · Esc cancel)")}`,
      width,
    );
  }
  const chips: string[] = [];
  if (stats.filters.sourceIds.length > 0) chips.push(`Source:${stats.filters.sourceIds.join(",")}`);
  if (stats.filters.models.length > 0) chips.push(`Model:${stats.filters.models.join(",")}`);
  if (stats.filters.projectIds.length > 0) chips.push(`Project:${stats.filters.projectIds.length}`);
  if (stats.filters.hostIds.length > 0) chips.push(`Host:${stats.filters.hostIds.join(",")}`);
  if (stats.filters.roles.length > 0) chips.push(`Role:${stats.filters.roles.join(",")}`);
  if (stats.filters.timeKeys.length > 0) {
    chips.push(
      `Pin:${stats.filters.timeKeys.slice(0, 2).join(",")}${stats.filters.timeKeys.length > 2 ? `+${stats.filters.timeKeys.length - 2}` : ""}`,
    );
  }
  return clipLine(`  ${cyan(`Filters: ${chips.join(" · ")}`)}  ${dim("(c clear)")}`, width);
}

function renderTotalsBar(data: LiteStatsResolvedViewData, width: number): string {
  const ov = data.breakdown.overview;
  const cost = ov.cost;
  const compactTok = width < 100;
  const tokParts = [
    `Tot ${cyan(formatCompactCount(ov.total_tokens) || "0")}`,
    `In ${formatCompactCount(ov.total_input_tokens) || "0"}`,
    `CR ${formatCompactCount(ov.total_cache_read_input_tokens ?? 0) || "0"}`,
    ...(!compactTok ? [`CW ${formatCompactCount(ov.total_cache_creation_input_tokens ?? 0) || "0"}`] : []),
    `Out ${formatCompactCount(ov.total_output_tokens) || "0"}`,
    ...(!compactTok && ov.total_reasoning_output_tokens > 0
      ? [`Reas ${formatCompactCount(ov.total_reasoning_output_tokens)}`]
      : []),
  ];
  const costParts = [
    `List ${green(formatUsd(cost?.list_cost_usd ?? 0))}`,
    `Adj ${yellow(formatUsd(cost?.adjusted_cost_usd ?? 0))}`,
    ...(!compactTok || cost?.quota_limit_usd === undefined
      ? [renderTuiQuotaGauge(cost, data.breakdown.quota_pace, width >= 110 ? 8 : 5)]
      : []),
  ];
  return clipLine(`  ${tokParts.join(" · ")}  │  ${costParts.join(" · ")}`, width);
}

function renderFilterOrEditBar(
  data: LiteStatsResolvedViewData,
  stats: LiteStatsState,
  width: number,
): string {
  if (stats.editing) {
    const label =
      stats.editing.target === "export_path"
        ? "Export pricing JSON"
        : stats.editing.target === "alias"
          ? `Alias ${stats.editing.rawModel}`
          : stats.editing.target === "quota"
            ? "Quota USD"
            : stats.editing.target === "add_rule"
              ? "Add rule"
              : stats.editing.target === "rule_value"
                ? `Rule ${stats.editing.ruleId?.replace(/^builtin:/u, "") ?? ""}`
                : `${stats.editing.rawModel} ${stats.editing.col}x`;
    const nowHint =
      stats.editing.placeholder && stats.editing.target !== "export_path"
        ? dim(` (now ${stats.editing.placeholder})`)
        : "";
    return clipLine(
      `  ${bold(cyan(`${label}${nowHint} ->`))} ${stats.editing.value}${cursorColor("_")}  ${dim("(Enter save · Esc cancel)")}`,
      width,
    );
  }

  const chips: string[] = [];
  if (stats.filters.hostIds.length > 0) chips.push(`H:${stats.filters.hostIds.join(",")}`);
  if (stats.filters.projectIds.length > 0) chips.push(`P:${stats.filters.projectIds.length}`);
  if (stats.filters.models.length > 0) chips.push(`M:${stats.filters.models.join(",")}`);
  if (stats.filters.sourceIds.length > 0) chips.push(`S:${stats.filters.sourceIds.length}`);
  if (stats.filters.roles.length > 0) chips.push(`R:${stats.filters.roles.join(",")}`);
  if (stats.filters.timeKeys.length > 0) chips.push(`T:${stats.filters.timeKeys.slice(0, 2).join(",")}${stats.filters.timeKeys.length > 2 ? `+${stats.filters.timeKeys.length - 2}` : ""}`);
  if (stats.customStartDate || stats.customEndDate) {
    chips.push(`Range:${stats.customStartDate ?? "*"}..${stats.customEndDate ?? "*"}`);
  } else if (stats.timePreset !== "all") {
    chips.push(`Win:${stats.timePreset}`);
  }

  const merge = data.breakdown.digest_merge;
  const mergeTag =
    merge && (merge.digest_file_count > 0 || !merge.included_local)
      ? dim(
          `Data:${merge.included_local ? "local" : "digests"}${merge.digest_file_count > 0 ? `+${merge.digest_file_count}d` : ""} (${merge.host_ids.length}h${merge.deduped_overlapping_sessions > 0 ? `, ${merge.deduped_overlapping_sessions} dedup` : ""})`,
        )
      : undefined;

  const unpriced = data.breakdown.overview.cost?.unpriced_models ?? [];
  const matchedRules = data.appliedRules.filter((r) => r.enabled && r.matched_call_count > 0);
  const rulesTag =
    data.breakdown.builtin_rules_enabled === false
      ? warning("Rules: builtin off")
      : matchedRules.length > 0
        ? cyan(`Rules: ${matchedRules.map((r) => r.id.replace(/^builtin:/u, "")).slice(0, 2).join(", ")}${matchedRules.length > 2 ? ` +${matchedRules.length - 2}` : ""}`)
        : undefined;
  const prefixMeta = mergeTag ? `${mergeTag}  ` : "";
  if (hasActiveStatsFilters(stats)) {
    const hint = dim(" (c clear · Tab more)");
    return clipLine(`  ${prefixMeta}${cyan(`Filters: ${chips.join(" · ")}`)}${rulesTag ? `  ${rulesTag}` : ""}${hint}`, width);
  }
  if (unpriced.length > 0) {
    return clipLine(
      `  ${prefixMeta}${warning(`Unpriced models (${unpriced.length}): ${unpriced.slice(0, 3).join(", ")}`)}${rulesTag ? `  ${rulesTag}` : ""}  ${dim("m calibrate · Tab more")}`,
      width,
    );
  }
  if (rulesTag) {
    return clipLine(`  ${prefixMeta}${rulesTag}  ${dim("←/→/1-4 pane · Space filter · Tab more actions")}`, width);
  }
  return clipLine(
    `${prefixMeta ? `  ${prefixMeta}` : "  "}${dim("←/→/1-4 pane · Space filter · C calendar · Tab more actions")}`,
    width,
  );
}

function renderQuadDashboard(
  data: LiteStatsResolvedViewData,
  stats: LiteStatsState,
  width: number,
  budget: number,
): string[] {
  const twoCol = width >= 84 && budget >= 9;
  if (!twoCol) {
    return renderStackedQuads(data, stats, width, budget);
  }

  const leftW = Math.floor((width - 3) / 2);
  const rightW = width - leftW - 3;
  const topH = Math.max(4, Math.floor((budget - 1) / 2));
  const bottomH = Math.max(4, budget - topH - 1);

  const tl = renderQuadrantBox("source", "By source", data.quadrantRows.source, stats, leftW, topH);
  const tr = renderQuadrantBox("project", "By project", data.quadrantRows.project, stats, rightW, topH);
  const timeTitle = stats.timeBucket === "hour_of_day" ? "By hour (00-23)" : `By ${stats.timeBucket}`;
  const timeSpark = buildTimeSparkBadge(data, stats);
  const bl = renderQuadrantBox("day", timeTitle, data.quadrantRows.day, stats, leftW, bottomH, timeSpark);
  const br = renderQuadrantBox("model", "By model", data.quadrantRows.model, stats, rightW, bottomH);

  const lines: string[] = [];
  for (let i = 0; i < topH; i += 1) {
    lines.push(`${padLine(tl[i] ?? "", leftW)} ${dim("│")} ${padLine(tr[i] ?? "", rightW)}`);
  }
  lines.push(dim(`${"─".repeat(leftW)}─┼─${"─".repeat(Math.max(1, rightW))}`));
  for (let i = 0; i < bottomH; i += 1) {
    lines.push(`${padLine(bl[i] ?? "", leftW)} ${dim("│")} ${padLine(br[i] ?? "", rightW)}`);
  }
  return lines;
}

function renderStackedQuads(
  data: LiteStatsResolvedViewData,
  stats: LiteStatsState,
  width: number,
  budget: number,
): string[] {
  const timeTitle = stats.timeBucket === "hour_of_day" ? "By hour (00-23)" : `By ${stats.timeBucket}`;
  const order: Array<{ q: LiteStatsQuadrant; title: string; suffix?: string }> = [
    { q: "source", title: "By source" },
    { q: "project", title: "By project" },
    { q: "day", title: timeTitle, suffix: buildTimeSparkBadge(data, stats) },
    { q: "model", title: "By model" },
  ];
  const eachH = Math.max(3, Math.floor(budget / 4));
  const lines: string[] = [];
  for (let i = 0; i < order.length; i += 1) {
    const item = order[i]!;
    const h = i === order.length - 1 ? Math.max(2, budget - lines.length) : Math.min(eachH, budget - lines.length);
    if (h <= 0) break;
    lines.push(...renderQuadrantBox(item.q, item.title, data.quadrantRows[item.q], stats, width, h, item.suffix ?? ""));
  }
  return lines;
}

function buildTimeSparkBadge(data: LiteStatsResolvedViewData, stats: LiteStatsState): string {
  const dense = buildDenseTimeSeries(data.breakdown.by_time.rows, stats.timeBucket, {
    timezone: data.breakdown.timezone,
    maxPoints: 24,
  });
  if (dense.length < 2) return "";
  const useCost = stats.barMetric === "adjusted_cost" && dense.some((pt) => pt.adjusted_cost_usd > 0);
  const values = dense.map((pt) => (useCost ? pt.adjusted_cost_usd : pt.total_tokens));
  const spark = renderTuiSparkline(values, { zeroChar: "·", activeStyle: cyan, zeroStyle: dim });
  return spark ? `  ${spark}` : "";
}

function renderQuadrantBox(
  quadrant: LiteStatsQuadrant,
  title: string,
  rows: readonly UsageStatsRollupRow[],
  stats: LiteStatsState,
  width: number,
  height: number,
  extraTitleSuffix = "",
): string[] {
  const focused = stats.activeQuadrant === quadrant && stats.view === "quad";
  const selectedKeys = new Set(activeFilterSelection(stats, quadrant));
  const badge = selectedKeys.size > 0 ? ` ${cyan(`[${selectedKeys.size} on]`)}` : "";
  const countTag = dim(` (${rows.length})`);
  const headingLine = focused
    ? `${activeSectionTitle(`▸ ${title}`)}${countTag}${badge}${extraTitleSuffix}`
    : `${sectionTitle(`  ${title}`)}${countTag}${badge}${extraTitleSuffix}`;

  const result: string[] = [clipLine(headingLine, width)];
  if (rows.length === 0) {
    result.push(clipLine(`  ${muted("(no matching usage rows)")}`, width));
    while (result.length < height) result.push("");
    return result;
  }

  // Compute strict fixed column widths once so every single row aligns to exact terminal columns.
  const prefixW = 2 + (selectedKeys.size > 0 ? 4 : 0);
  const showHit = quadrant === "day" ? width >= 48 : width >= 54;
  const hitW = showHit ? 5 : 0;
  const costW = 8;
  const tokW = 6;
  const barW = width >= 68 ? 12 : width >= 54 ? 10 : width >= 44 ? 8 : 0;
  const rightW = (barW > 0 ? barW + 1 : 0) + tokW + 1 + costW + (showHit ? 1 + hitW : 0);
  const nameW = Math.max(8, width - prefixW - rightW - 1);

  const totalCost = rows.reduce((sum, r) => sum + (r.cost?.adjusted_cost_usd ?? 0), 0);
  const useCost = stats.barMetric === "adjusted_cost" && totalCost > 0;
  const maxVal = rows.reduce(
    (best, r) => Math.max(best, useCost ? (r.cost?.adjusted_cost_usd ?? 0) : r.total_tokens),
    0,
  );

  const showColHeader = height >= 5;
  if (showColHeader) {
    const isTime = quadrant === "day";
    const nameBase = isTime ? "Time" : "Name";
    const nameLabel =
      (isTime && (stats.sortBy === "adjusted_cost" || stats.sortBy === "label")) ||
      (!isTime && stats.sortBy === "label")
        ? `${nameBase}▼`
        : nameBase;
    const barLabel = useCost ? (barW >= 9 ? "Bar(Adj$)" : "Bar($)") : "Bar(Tok)";
    const tokLabel = stats.sortBy === "tokens" ? "Tok▼" : "Tok";
    const costLabel = !isTime && stats.sortBy === "adjusted_cost" ? "Adj$▼" : "Adj$";

    const hdrName = padLine(nameLabel, nameW);
    const hdrBar = barW > 0 ? `${padLine(barLabel, barW)} ` : "";
    const hdrTok = padRight(tokLabel, tokW);
    const hdrCost = padRight(costLabel, costW);
    const hdrHit = showHit ? ` ${padRight("Hit", hitW)}` : "";
    result.push(dim(clipLine(`${" ".repeat(prefixW)}${hdrName} ${hdrBar}${hdrTok} ${hdrCost}${hdrHit}`, width)));
  }

  const bodyH = Math.max(1, height - result.length);
  const cursorIdx = Math.min(stats.cursors[quadrant], Math.max(0, rows.length - 1));
  const win = viewportWindow(rows.length, cursorIdx, bodyH);
  for (let idx = win.start; idx < win.end; idx += 1) {
    const row = rows[idx]!;
    const isCursor = focused && idx === cursorIdx;
    const isChecked = selectedKeys.has(row.key);
    const pointer = isCursor ? cursorColor("❯") : isChecked ? bold("▪") : dim("·");
    const check = selectedKeys.size > 0 ? (isChecked ? cyan("[x] ") : dim("[ ] ")) : "";

    const adjVal = row.cost?.adjusted_cost_usd ?? 0;
    const listVal = row.cost?.list_cost_usd ?? 0;
    const adjStr = formatUsd(adjVal);
    const adjustedDiffers = Math.abs(adjVal - listVal) > 1e-6;
    const tokStr = formatCompactCount(row.total_tokens) || "0";
    const metricVal = useCost ? adjVal : row.total_tokens;
    const ruleAdjMetricVal = useCost
      ? (row.cost?.rule_adjusted_cost_usd ?? 0)
      : (row.cost?.rule_adjusted_tokens ?? 0);
    const barCell =
      barW > 0 ? `${renderTuiStackedFractionalBar(metricVal, ruleAdjMetricVal, maxVal, barW, cyan, yellow)} ` : "";
    const tokCell = row.total_tokens === 0 ? dim(padRight(tokStr, tokW)) : padRight(tokStr, tokW);
    const costRaw = padRight(adjStr, costW);
    const costCell =
      adjVal === 0 && row.total_tokens === 0
        ? dim(costRaw)
        : adjustedDiffers
          ? yellow(costRaw)
          : costRaw;
    const hitCell = showHit
      ? ` ${padRight(renderTuiCacheHit(row.efficiency?.cache_hit_ratio ?? null, true), hitW)}`
      : "";

    const displayLabel =
      quadrant === "day" ? formatTuiTimeLabel(row.label, stats.timeBucket) : row.label;
    const rawLabel = padLine(compact(displayLabel, nameW), nameW);
    const styledLabel = isCursor
      ? activeItem(rawLabel)
      : isChecked
        ? selectedItem(rawLabel)
        : row.total_tokens === 0 && quadrant === "day"
          ? dim(rawLabel)
          : rawLabel;

    result.push(
      clipLine(`${pointer} ${check}${styledLabel} ${barCell}${tokCell} ${costCell}${hitCell}`, width),
    );
  }
  while (result.length < height) result.push("");
  return result.slice(0, height);
}

function renderMultipliersView(
  data: LiteStatsResolvedViewData,
  stats: LiteStatsState,
  width: number,
  budget: number,
): string[] {
  const rules = data.appliedRules;
  const rows = data.modelResolutions;
  const rulesFocused = stats.calibrateSection === "rules";
  const expanded = stats.multiplierPartsExpanded;
  const activeCol = expanded ? (STATS_MULTIPLIER_COLUMNS[stats.multiplierColIndex] ?? "model") : "model";
  const builtinOn = data.breakdown.builtin_rules_enabled !== false;
  const quotaStr = formatQuotaLabel(data.breakdown.overview.cost);

  const lines: string[] = [
    clipLine(
      `${activeSectionTitle("▸ Calibrate Multipliers & Aliases")}  ${builtinOn ? green("Builtin:ON") : warning("Builtin:OFF")}  ${dim(rulesFocused ? "pane:rules" : `pane:models${expanded ? ` (${activeCol})` : ""}`)}${quotaStr ? `  ${cyan(quotaStr)}` : ""}`,
      width,
    ),
    clipLine(
      dim(
        rulesFocused
          ? "  p models pane · Space toggle · +/- step · Tab more actions"
          : `  p rules pane · +/- step · 0/1/u set${expanded ? " · ←/→ col" : ""} · Tab more actions`,
      ),
      width,
    ),
  ];

  const remaining = Math.max(4, budget - lines.length);
  const rulesBudget = Math.min(Math.max(4, rules.length + 2), Math.max(4, Math.floor(remaining * 0.45)));
  const modelsBudget = Math.max(3, remaining - rulesBudget);
  const wide = width >= 106;

  // Pane 1: Active Rules
  const rulesTitle = rulesFocused
    ? activeSectionTitle(`▸ Rules (${rules.filter((r) => r.enabled).length}/${rules.length} on)`)
    : sectionTitle(`  Rules (${rules.filter((r) => r.enabled).length}/${rules.length} on)`);
  lines.push(clipLine(rulesTitle, width));
  const rulesHeader = wide
    ? `   ${"Rule".padEnd(28)} ${"Match".padEnd(28)} ${"Effect".padStart(9)} ${"Calls".padStart(6)} ${"Adj$".padStart(8)}`
    : `   ${"Rule".padEnd(18)} ${"Match".padEnd(18)} ${"Effect".padStart(8)} ${"Calls".padStart(5)}`;
  lines.push(dim(clipLine(rulesHeader, width)));

  const rulesBodyH = Math.max(1, rulesBudget - 2);
  if (rules.length === 0) {
    lines.push(clipLine(`  ${muted("(no rules — press a or n to add one)")}`, width));
  } else {
    const ruleCursor = Math.min(stats.cursors.rules, rules.length - 1);
    const ruleWin = viewportWindow(rules.length, ruleCursor, rulesBodyH);
    for (let idx = ruleWin.start; idx < ruleWin.end; idx += 1) {
      const rule: EffectivePricingRuleSummary = rules[idx]!;
      const isRow = rulesFocused && idx === ruleCursor;
      const prefix = isRow ? cursorColor("❯") : dim("·");
      const check = rule.enabled ? green("✓") : dim("✗");
      const shortId = rule.id.replace(/^builtin:/u, "");
      const matchText = formatPricingRuleMatch(rule.match);
      const effectText = formatPricingRuleEffect(rule);
      const lineBody = wide
        ? [
            padLine(compact(shortId, 28), 28),
            padLine(compact(matchText, 28), 28),
            padRight(compact(effectText, 9), 9),
            padRight(String(rule.matched_call_count), 6),
            padRight(formatUsd(rule.adjusted_cost_usd), 8),
          ]
        : [
            padLine(compact(shortId, 18), 18),
            padLine(compact(matchText, 18), 18),
            padRight(compact(effectText, 8), 8),
            padRight(String(rule.matched_call_count), 5),
          ];
      const styledFirst = isRow ? activeItem(lineBody[0]!) : rule.enabled ? lineBody[0]! : dim(lineBody[0]!);
      lines.push(clipLine(`${prefix}${check} ${[styledFirst, ...lineBody.slice(1)].join(" ")}`, width));
    }
  }

  // Pane 2: Models (compact Base× + Avg× + Rules by default, or 6-column parts when expanded via `x`)
  const modelsTitle = !rulesFocused
    ? activeSectionTitle(`▸ Models (${rows.length})${expanded ? " [parts expanded]" : " [x: parts]"}`)
    : sectionTitle(`  Models (${rows.length})${expanded ? " [parts expanded]" : " [x: parts]"}`);
  lines.push(clipLine(modelsTitle, width));

  const compactModelW = width >= 120 ? 20 : 18;
  const compactCatW = width >= 120 ? 15 : 14;
  const compactRulesW = Math.max(25, Math.min(34, width - (compactModelW + compactCatW + 48)));

  const modelsHeader = expanded
    ? wide
      ? `  ${"Model".padEnd(20)} ${"Catalog".padEnd(16)} ${"$/1M In/CR".padEnd(11)} ${"M×".padStart(6)} ${"In×".padStart(6)} ${"CR×".padStart(6)} ${"CW×".padStart(6)} ${"Out×".padStart(6)} ${"R×".padStart(6)} ${"List$".padStart(7)} ${"Adj$".padStart(7)}`
      : `  ${"Model".padEnd(14)} ${"M×".padStart(5)} ${"In×".padStart(5)} ${"CR×".padStart(5)} ${"CW×".padStart(5)} ${"Out×".padStart(5)} ${"R×".padStart(5)} ${"Adj$".padStart(7)}`
    : wide
      ? `  ${"Model".padEnd(compactModelW)} ${"Catalog".padEnd(compactCatW)} ${"$/1M In/CR".padEnd(10)} ${"Base×".padStart(7)} ${"Avg×".padStart(6)} ${"Rules".padEnd(compactRulesW)} ${"List$".padStart(8)} ${"Adj$".padStart(8)}`
      : `  ${"Model".padEnd(16)} ${"Catalog".padEnd(12)} ${"Base×".padStart(6)} ${"Avg×".padStart(5)} ${"List$".padStart(7)} ${"Adj$".padStart(7)}`;
  lines.push(dim(clipLine(modelsHeader, width)));

  const modelsBodyH = Math.max(1, Math.min(modelsBudget - 2, budget - lines.length));
  if (rows.length === 0) {
    lines.push(clipLine(`  ${muted("(no models in active window)")}`, width));
    return lines;
  }

  const cursorIdx = Math.min(stats.cursors.multipliers, rows.length - 1);
  const win = viewportWindow(rows.length, cursorIdx, modelsBodyH);
  for (let idx = win.start; idx < win.end; idx += 1) {
    const m: ModelPricingResolution = rows[idx]!;
    const isRow = !rulesFocused && idx === cursorIdx;
    const prefix = isRow ? cursorColor("❯") : dim("·");
    const catalogLabel =
      m.match_kind === "unpriced"
        ? danger("(unpriced)")
        : m.resolved_model ?? m.raw_model;
    const priceTag = m.unit_prices
      ? `${m.unit_prices.input}/${m.unit_prices.cache_read ?? "-"}`
      : "—";

    let rowParts: string[];
    if (expanded) {
      const cellW = wide ? 6 : 5;
      const multCells = STATS_MULTIPLIER_COLUMNS.map((col, colIdx) => {
        const txt = formatMultCell(m.multipliers[col]);
        if (isRow && colIdx === stats.multiplierColIndex) {
          return bold(cyan(`[${txt}]`.padStart(cellW)));
        }
        return padRight(txt, cellW);
      });
      rowParts = wide
        ? [
            padLine(compact(m.raw_model, 20), 20),
            padLine(compact(catalogLabel, 16), 16),
            padLine(compact(priceTag, 11), 11),
            ...multCells,
            padRight(formatUsd(m.list_cost_usd), 7),
            padRight(formatUsd(m.adjusted_cost_usd), 7),
          ]
        : [
            padLine(compact(m.raw_model, 14), 14),
            ...multCells,
            padRight(formatUsd(m.adjusted_cost_usd), 7),
          ];
    } else {
      const baseW = wide ? 7 : 6;
      const avgW = wide ? 6 : 5;
      const baseTxt = formatMultCell(m.multipliers.model);
      const styledBase = isRow ? bold(cyan(`[${baseTxt}]`.padStart(baseW))) : padRight(baseTxt, baseW);
      const avgVal = m.effective_multiplier ?? (m.list_cost_usd > 0 ? m.adjusted_cost_usd / m.list_cost_usd : null);
      const avgTxt = avgVal !== null && Number.isFinite(avgVal) ? formatMultCell(avgVal) : "—";
      const avgDiffers = avgVal !== null && Math.abs(avgVal - m.multipliers.model) > 0.005;
      const styledAvg = avgDiffers ? yellow(padRight(avgTxt, avgW)) : dim(padRight(avgTxt, avgW));
      const ruleNames = formatTuiModelMatchedRules(m);
      rowParts = wide
        ? [
            padLine(compact(m.raw_model, compactModelW), compactModelW),
            padLine(compact(catalogLabel, compactCatW), compactCatW),
            padLine(compact(priceTag, 10), 10),
            styledBase,
            styledAvg,
            padLine(compact(ruleNames, compactRulesW), compactRulesW),
            padRight(formatUsd(m.list_cost_usd), 8),
            padRight(formatUsd(m.adjusted_cost_usd), 8),
          ]
        : [
            padLine(compact(m.raw_model, 16), 16),
            padLine(compact(catalogLabel, 12), 12),
            styledBase,
            styledAvg,
            padRight(formatUsd(m.list_cost_usd), 7),
            padRight(formatUsd(m.adjusted_cost_usd), 7),
          ];
    }
    const linePrefix = isRow ? activeItem(rowParts[0]!) : rowParts[0]!;
    lines.push(clipLine(`${prefix} ${[linePrefix, ...rowParts.slice(1)].join(" ")}`, width));
  }
  return lines;
}

function formatTuiModelMatchedRules(m: ModelPricingResolution): string {
  if (m.matched_rule_details && m.matched_rule_details.length > 0) {
    return m.matched_rule_details
      .map((entry) => {
        const shortId = entry.id.replace(/^builtin:/u, "");
        const pct = entry.cost_share > 0 && entry.cost_share < 0.005 ? "<1%" : `${Math.round(entry.cost_share * 100)}%`;
        return `${shortId} ${pct}`;
      })
      .join(", ");
  }
  return (m.matched_rules ?? []).map((id) => id.replace(/^builtin:/u, "")).join(", ") || "—";
}
