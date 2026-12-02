/**
 * Role: Pure terminal renderer for CLI `stats --calendar` — centered Mon-Sun horizontal
 * brick wall (3x1, 2x1, or 1x1) with transparent-bg stipple `░▒▓█` (default) or muted
 * OKLCH equal-luminance 1/8th solid bricks, switchable sage/rose/teal 3-color palettes,
 * merged legend/scale, concise highlights, and multi-host digest merge audit.
 * Excludes RGB palettes (stats-calendar-palette.ts) and CLI parsing (stats-command.ts).
 */

import type {
  UsageBreakdownSnapshot,
  UsageCalendarCategoryLegendItem,
  UsageCalendarColorBy,
  UsageCalendarDayCell,
  UsageCalendarMetric,
  UsageCalendarPalette,
  UsageCalendarSnapshot,
  UsageCalendarTheme,
  UsageDigestMergeSummary,
} from "@cchistory/domain";
import {
  CLI_STIPPLE_GLYPHS,
  PLAIN_CATEGORY_GLYPHS,
  cliEmptyDots,
  cliStyleCategoryTile,
  cliStyleIntensityTile,
  detectCliTrueColor,
  renderCliBarBrick,
} from "./stats-calendar-palette.js";
import {
  createStatsPalette,
  displayWidth,
  formatCacheHitText,
  formatEffectiveMultiplier,
  formatVisualUsd,
  renderFractionalBar,
  styleCacheHit,
  type StatsVisualPalette,
} from "./stats-visuals.js";

export type CliCalendarRenderMode = "auto" | "3x1" | "2x1" | "1x1" | "treemap" | "compact";

type ResolvedBrickLayout = "3x1" | "2x1" | "1x1";

const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const METRIC_LABELS: Record<UsageCalendarMetric, string> = {
  adjusted_cost: "Adj$",
  list_cost: "List$",
  tokens: "Tokens",
  calls: "Calls",
};
const COLOR_BY_LABELS: Record<UsageCalendarColorBy, string> = {
  source: "Source",
  model: "Model",
  project: "Project",
  host: "Host",
  role: "Role",
  mix: "Cost Mix",
  intensity: "Intensity",
};

export interface RenderCliCalendarOptions {
  calendar: UsageCalendarSnapshot;
  breakdown: UsageBreakdownSnapshot;
  mergeSummary?: UsageDigestMergeSummary;
  mode: CliCalendarRenderMode;
  theme?: UsageCalendarTheme;
  palette?: UsageCalendarPalette;
  columns: number;
  useColor: boolean;
  trueColor?: boolean;
  renderMeta: (line: string) => string;
}

function formatCompactCount(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return new Intl.NumberFormat("en-US").format(Math.round(value));
}

function formatMetricValue(metric: UsageCalendarMetric, value: number): string {
  if (metric === "adjusted_cost" || metric === "list_cost") return formatVisualUsd(value);
  if (metric === "calls") return `${formatCompactCount(value)}c`;
  return formatCompactCount(value);
}

function centerLine(text: string, columns: number): string {
  const vis = displayWidth(text);
  if (vis >= columns) return text;
  const pad = Math.floor((columns - vis) / 2);
  return `${" ".repeat(pad)}${text}`;
}

function buildMonthAxis(calendar: UsageCalendarSnapshot, colStep: number, leftPrefixWidth: number): string {
  const totalWidth = leftPrefixWidth + calendar.week_count * colStep;
  const chars = new Array<string>(totalWidth).fill(" ");
  let lastPlacedEnd = leftPrefixWidth - 1;
  for (const m of calendar.months) {
    const startCol = leftPrefixWidth + m.start_week_index * colStep;
    if (startCol <= lastPlacedEnd) continue;
    const lbl = m.label;
    if (startCol + lbl.length > totalWidth) continue;
    for (let i = 0; i < lbl.length; i += 1) chars[startCol + i] = lbl[i]!;
    lastPlacedEnd = startCol + lbl.length;
  }
  return chars.join("").trimEnd();
}

function buildCellLookup(calendar: UsageCalendarSnapshot): Map<string, UsageCalendarDayCell> {
  const map = new Map<string, UsageCalendarDayCell>();
  for (const cell of calendar.days) map.set(`${cell.week_index}:${cell.weekday}`, cell);
  return map;
}

function resolveLayout(mode: CliCalendarRenderMode, weekCount: number, columns: number): ResolvedBrickLayout {
  if (mode === "3x1" || mode === "treemap") return "3x1";
  if (mode === "2x1") return "2x1";
  if (mode === "1x1" || mode === "compact") return "1x1";
  if (4 + weekCount * 4 <= columns) return "3x1";
  if (4 + weekCount * 3 <= columns) return "2x1";
  return "1x1";
}

export function renderCalendarStats(options: RenderCliCalendarOptions): string {
  const { calendar, breakdown, mergeSummary, columns, useColor } = options;
  const theme: UsageCalendarTheme = options.theme ?? "dark";
  const calPalette: UsageCalendarPalette = options.palette ?? "sage";
  const trueColor = detectCliTrueColor(options.trueColor);
  const palette = createStatsPalette(useColor);
  const lines: string[] = [];

  const ov = breakdown.overview;
  const cost = ov.cost;
  const eff = breakdown.efficiency ?? ov.efficiency;
  const layout = resolveLayout(options.mode, calendar.week_count, columns);
  const modeLabel = calendar.fill_mode === "full" ? "flat" : calendar.fill_mode === "stipple" ? "stipple" : "solid";

  // 1. Clean 2-line header (date appears once; mode tags live quietly alongside totals)
  const clampTag = calendar.clamped_to_max_year
    ? ` (max 1y; full ${calendar.data_min_date}..${calendar.data_max_date})`
    : "";
  lines.push(
    palette.bold(
      `Usage Calendar Report · ${calendar.start_date} .. ${calendar.end_date} · tz ${calendar.timezone}${clampTag}`,
    ),
  );

  const hitStr = eff ? styleCacheHit(formatCacheHitText(eff.cache_hit_ratio), eff.cache_hit_ratio, palette) : "—";
  const adjVal = cost?.adjusted_cost_usd ?? 0;
  const listVal = cost?.list_cost_usd ?? 0;
  const costSummary =
    Math.abs(adjVal - listVal) > 0.005
      ? `Adj ${palette.yellow(formatVisualUsd(adjVal))} (List ${palette.green(formatVisualUsd(listVal))})`
      : `Adj ${palette.yellow(formatVisualUsd(adjVal))}`;
  const modeMeta = palette.dim(
    `${COLOR_BY_LABELS[calendar.color_by]} · ${METRIC_LABELS[calendar.metric]} · ${modeLabel} · ${calPalette} · ${layout} · ${theme}`,
  );
  lines.push(`  ${costSummary} · ${palette.cyan(formatCompactCount(ov.total_tokens))} tok · Hit ${hitStr}   ${modeMeta}`);

  if (mergeSummary) {
    const parts = [
      mergeSummary.included_local ? "local" : "digests-only",
      ...(mergeSummary.digest_file_count > 0 ? [`+${mergeSummary.digest_file_count} digest(s)`] : []),
      `${mergeSummary.host_ids.length} host(s)`,
      ...(mergeSummary.deduped_overlapping_sessions > 0
        ? [`${mergeSummary.deduped_overlapping_sessions} deduped`]
        : []),
    ];
    lines.push(options.renderMeta(`  Sources: ${parts.join(" · ")}`));
  }

  lines.push("");

  // 2. Centered Mon-Sun Brick Wall
  const brickWidth = layout === "3x1" ? 3 : layout === "2x1" ? 2 : 1;
  const colStep = brickWidth + 1;
  const gridW = 4 + calendar.week_count * colStep;
  const leftPad = Math.max(0, Math.floor((columns - gridW) / 2));
  const padStr = " ".repeat(leftPad);

  const cellMap = buildCellLookup(calendar);
  lines.push(`${padStr}${palette.dim(buildMonthAxis(calendar, colStep, 4))}`);

  for (let weekday = 0; weekday < 7; weekday += 1) {
    const label = layout === "1x1" && weekday % 2 === 1 ? "   " : WEEKDAY_LABELS[weekday]!;
    let rowStr = `${palette.dim(`${label} `)}`;
    for (let week = 0; week < calendar.week_count; week += 1) {
      const cell = cellMap.get(`${week}:${weekday}`);
      if (!cell || !cell.in_range) {
        rowStr += " ".repeat(colStep);
        continue;
      }
      if (layout === "1x1") {
        if (calendar.color_by === "intensity") {
          rowStr += `${cliStyleIntensityTile(cell.intensity_level, "▇", theme, useColor, trueColor)} `;
        } else if (cell.intensity_level === 0) {
          rowStr += `${cliEmptyDots(1, theme, useColor, trueColor)} `;
        } else if (calendar.fill_mode === "stipple") {
          const topSlot = cell.top_categories[0]?.color_slot ?? -1;
          rowStr += `${cliStyleCategoryTile(topSlot, CLI_STIPPLE_GLYPHS[cell.intensity_level]!, 3, theme, useColor, trueColor, true, calPalette)} `;
        } else {
          const topSlot = cell.top_categories[0]?.color_slot ?? -1;
          const shadeIdx = calendar.fill_mode === "full" ? 2 : Math.max(0, Math.min(3, cell.intensity_level - 1));
          rowStr += `${cliStyleCategoryTile(topSlot, "▇", shadeIdx, theme, useColor, trueColor, false, calPalette)} `;
        }
      } else {
        rowStr += `${renderCliBarBrick(cell, calendar, brickWidth, theme, useColor, trueColor, calPalette)} `;
      }
    }
    lines.push(`${padStr}${rowStr.trimEnd()}`);
    if (layout !== "1x1" && weekday < 6) lines.push("");
  }

  if (options.mode === "auto" && layout === "1x1" && 4 + calendar.week_count * 3 > columns) {
    lines.push(
      centerLine(
        palette.dim(`Compact 1x1 (${columns} cols) · pass --calendar-mode 3x1|2x1 or use tui --calendar to pan`),
        columns,
      ),
    );
  }

  // 3. Merged centered Legend + Density/Shade Scale
  lines.push("");
  const legendPart =
    calendar.color_by !== "intensity" && calendar.categories.length > 0
      ? calendar.categories
          .map((cat) => formatCategorySwatch(cat, theme, useColor, trueColor, calPalette, palette))
          .join("   ")
      : "";
  const scalePart = formatScaleLegend(calendar, theme, calPalette, useColor, trueColor, palette);
  if (legendPart && scalePart) {
    const merged = `${legendPart}   ${palette.dim("│")}   ${scalePart}`;
    if (displayWidth(merged) <= columns) {
      lines.push(centerLine(merged, columns));
    } else {
      lines.push(centerLine(legendPart, columns));
      lines.push(centerLine(scalePart, columns));
    }
  } else if (legendPart) {
    lines.push(centerLine(legendPart, columns));
  } else if (scalePart) {
    lines.push(centerLine(scalePart, columns));
  }

  // 4. Concise Annual / Range Highlights
  lines.push("");
  const h = calendar.highlights;
  lines.push(palette.bold("Annual / Range Highlights"));
  lines.push(
    `  Active: ${h.active_days}/${h.total_days}d (${Math.round(h.active_ratio * 100)}%)  ·  ` +
      `Streak: ${h.longest_streak_days}d max (${h.current_streak_days}d cur)`,
  );
  if (h.peak_day) {
    lines.push(
      `  Peak: ${h.peak_day.date} (${formatVisualUsd(h.peak_day.adjusted_cost_usd)})` +
        (h.peak_month ? `  ·  Month: ${h.peak_month.month} (${formatVisualUsd(h.peak_month.adjusted_cost_usd)})` : "") +
        `  ·  Avg: ${formatVisualUsd(h.avg_per_active_day_cost_usd)}/act day`,
    );
  }

  const effParts: string[] = [`Cache Hit ${hitStr}`];
  if (eff && eff.cache_adjusted_savings_usd > 0) {
    effParts.push(`Saved ~${palette.green(formatVisualUsd(eff.cache_adjusted_savings_usd))}`);
  }
  const ruleDelta = adjVal - listVal;
  if (Math.abs(ruleDelta) > 0.005) {
    effParts.push(`Rules ${ruleDelta >= 0 ? "+" : ""}${formatVisualUsd(ruleDelta)} (${formatEffectiveMultiplier(eff?.effective_multiplier)})`);
  }
  if (breakdown.by_role && breakdown.by_role.rows.length > 0) {
    const useCost = breakdown.by_role.rows.some((r) => (r.cost?.adjusted_cost_usd ?? 0) > 0);
    const totalRoleMetric = breakdown.by_role.rows.reduce(
      (sum, r) => sum + (useCost ? (r.cost?.adjusted_cost_usd ?? 0) : r.total_tokens),
      0,
    );
    const roleStr = breakdown.by_role.rows
      .map((r) => {
        const val = useCost ? (r.cost?.adjusted_cost_usd ?? 0) : r.total_tokens;
        return `${r.label} ${totalRoleMetric > 0 ? Math.round((val / totalRoleMetric) * 100) : 0}%`;
      })
      .join(" / ");
    effParts.push(roleStr);
  }
  lines.push(`  ${effParts.join("  ·  ")}`);

  if (calendar.categories.length > 0) {
    lines.push("");
    lines.push(palette.bold(`Top by ${COLOR_BY_LABELS[calendar.color_by]}`));
    const maxVal = calendar.categories.reduce((best, c) => Math.max(best, c.value), 0);
    for (const cat of calendar.categories) {
      const swatch = useColor
        ? cliStyleCategoryTile(cat.color_slot, "■", 3, theme, true, trueColor, true, calPalette)
        : `[${PLAIN_CATEGORY_GLYPHS[cat.color_slot] ?? "+"}]`;
      const bar = renderFractionalBar(maxVal > 0 ? cat.value / maxVal : 0, 14, palette.cyan);
      const pct = `${Math.round(cat.share * 100)}%`.padStart(4);
      const label = cat.label.slice(0, 24).padEnd(24);
      const tok = formatCompactCount(cat.total_tokens).padStart(8);
      const adj = formatVisualUsd(cat.adjusted_cost_usd).padStart(10);
      lines.push(`  ${swatch} ${label} ${bar} ${pct}  ${tok} tok  ${adj}`);
    }
  }

  if (breakdown.by_host && breakdown.by_host.rows.length > 1 && calendar.color_by !== "host") {
    lines.push("");
    lines.push(palette.bold(`By Host (${breakdown.by_host.rows.length})`));
    const hostParts = breakdown.by_host.rows.map(
      (r) => `${r.label}: ${formatCompactCount(r.total_tokens)} tok (${formatVisualUsd(r.cost?.adjusted_cost_usd ?? 0)})`,
    );
    lines.push(`  ${hostParts.join(" · ")}`);
  }

  if (mergeSummary && mergeSummary.sources.length > 0) {
    lines.push("");
    lines.push(palette.bold("Digest Sources & Dedup Audit"));
    for (const src of mergeSummary.sources) {
      const range = src.start_date && src.end_date ? `${src.start_date}..${src.end_date}` : "no dated events";
      const dedup = src.deduped_session_count > 0 ? `, ${src.deduped_session_count} deduped` : "";
      lines.push(`  - ${src.label}: ${src.session_count} sessions, ${src.event_count} events (${range}${dedup})`);
      for (const w of src.warnings) lines.push(`    ${palette.yellow(`[warning] ${w}`)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function formatScaleLegend(
  calendar: UsageCalendarSnapshot,
  theme: UsageCalendarTheme,
  calPalette: UsageCalendarPalette,
  useColor: boolean,
  trueColor: boolean,
  palette: StatsVisualPalette,
): string {
  const [p25, p50, p75] = calendar.thresholds;
  if (p75 <= 0) return "";
  const hi = `>${formatMetricValue(calendar.metric, p75)}`;
  if (calendar.color_by === "intensity") {
    return (
      `${cliStyleIntensityTile(1, "■", theme, useColor, trueColor)} ` +
      `${cliStyleIntensityTile(2, "■", theme, useColor, trueColor)} ` +
      `${cliStyleIntensityTile(3, "■", theme, useColor, trueColor)} ` +
      `${cliStyleIntensityTile(4, "■", theme, useColor, trueColor)} ${palette.dim(hi)}`
    );
  }
  if (calendar.fill_mode === "full") {
    return palette.dim("flat share");
  }
  const sampleSlot = calendar.categories[0]?.color_slot ?? 0;
  if (calendar.fill_mode === "stipple") {
    return (
      `${cliStyleCategoryTile(sampleSlot, "░", 3, theme, useColor, trueColor, true, calPalette)} ` +
      `${cliStyleCategoryTile(sampleSlot, "▒", 3, theme, useColor, trueColor, true, calPalette)} ` +
      `${cliStyleCategoryTile(sampleSlot, "▓", 3, theme, useColor, trueColor, true, calPalette)} ` +
      `${cliStyleCategoryTile(sampleSlot, "█", 3, theme, useColor, trueColor, true, calPalette)} ` +
      palette.dim(`P25 ${formatMetricValue(calendar.metric, p25)} · P50 ${formatMetricValue(calendar.metric, p50)} · ${hi}`)
    );
  }
  return useColor
    ? `${cliStyleCategoryTile(sampleSlot, "■", 0, theme, true, trueColor, false, calPalette)}` +
        `${cliStyleCategoryTile(sampleSlot, "■", 1, theme, true, trueColor, false, calPalette)}` +
        `${cliStyleCategoryTile(sampleSlot, "■", 2, theme, true, trueColor, false, calPalette)}` +
        `${cliStyleCategoryTile(sampleSlot, "■", 3, theme, true, trueColor, false, calPalette)} ` +
        palette.dim(`P25 ${formatMetricValue(calendar.metric, p25)} · P50 ${formatMetricValue(calendar.metric, p50)} · ${hi}`)
    : palette.dim(`L1 <=${formatMetricValue(calendar.metric, p25)} · L2 <=${formatMetricValue(calendar.metric, p50)} · L4 ${hi}`);
}

function formatCategorySwatch(
  cat: UsageCalendarCategoryLegendItem,
  theme: UsageCalendarTheme,
  useColor: boolean,
  trueColor: boolean,
  calPalette: UsageCalendarPalette,
  palette: StatsVisualPalette,
): string {
  const tile = useColor
    ? cliStyleCategoryTile(cat.color_slot, "■", 3, theme, true, trueColor, true, calPalette)
    : `[${PLAIN_CATEGORY_GLYPHS[cat.color_slot] ?? "+"}]`;
  const pct = `${Math.round(cat.share * 100)}%`;
  return `${tile} ${cat.label} ${palette.dim(pct)}`;
}
