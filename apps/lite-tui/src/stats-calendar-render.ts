/**
 * Role: TUI `C:Calendar` renderer — clean layered, centered, never-wrapping Mon-Sun horizontal
 * brick wall (3x1, 2x1, or 1x1) with transparent-bg stipple `░▒▓█` (default) or muted OKLCH
 * 1/8th solid bricks, switchable sage/rose/teal 3-color palettes, zero-displacement focus frame,
 * single-line merged legend + scale, focused day strip, and concise 2-col 3-row annual summary.
 * Excludes RGB palettes (stats-calendar-palette.ts), usage math (canonical), and input.ts.
 */

import type {
  UsageCalendarCategoryLegendItem,
  UsageCalendarColorBy,
  UsageCalendarDayCell,
  UsageCalendarMetric,
  UsageCalendarPalette,
  UsageCalendarSnapshot,
  UsageCalendarTheme,
} from "@cchistory/domain";
import { activeSectionTitle, bold, cyan, dim, green, isColorEnabled, muted, yellow } from "./colors.js";
import {
  STIPPLE_GLYPHS,
  colorCategorySwatch,
  colorIntensitySwatch,
  emptyDots,
  renderTuiBarBrick,
} from "./stats-calendar-palette.js";
import {
  resolveCalendarCursorDate,
  type CalendarBrickLayout,
  type LiteStatsResolvedViewData,
  type LiteStatsState,
} from "./stats-state.js";
import { formatTuiUsd, renderTuiCacheHit } from "./stats-visuals.js";
import { getStatsMenuItems, renderStatsActionDrawer } from "./stats-menu.js";
import { clipLine, compact, displayWidth, formatCompactCount, padLine } from "./text.js";

const WEEKDAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

function formatMetric(metric: UsageCalendarMetric, value: number): string {
  if (metric === "adjusted_cost" || metric === "list_cost") return formatTuiUsd(value);
  if (metric === "calls") return `${formatCompactCount(value) || "0"}c`;
  return formatCompactCount(value) || "0";
}

function centerText(text: string, width: number): string {
  const clipped = clipLine(text, width);
  const vis = displayWidth(clipped);
  if (vis >= width) return clipped;
  const pad = Math.floor((width - vis) / 2);
  return `${" ".repeat(pad)}${clipped}`;
}

function isDatePinned(cell: UsageCalendarDayCell, stats: LiteStatsState): boolean {
  if (stats.filters.timeKeys.length === 0) return false;
  if (stats.timeBucket === "month") return stats.filters.timeKeys.includes(cell.date.slice(0, 7));
  return stats.filters.timeKeys.includes(cell.date);
}

function isCategoryFiltered(cat: UsageCalendarCategoryLegendItem, colorBy: UsageCalendarColorBy, stats: LiteStatsState): boolean {
  if (cat.is_other) return false;
  if (colorBy === "source") return stats.filters.sourceIds.includes(cat.key);
  if (colorBy === "model") return stats.filters.models.includes(cat.key);
  if (colorBy === "project") return stats.filters.projectIds.includes(cat.key);
  if (colorBy === "host") return stats.filters.hostIds.includes(cat.key);
  if (colorBy === "role") return stats.filters.roles.includes(cat.key as never);
  return false;
}

export function renderCalendarView(
  data: LiteStatsResolvedViewData,
  stats: LiteStatsState,
  width: number,
  budget: number,
): string[] {
  const calendar = data.calendar;
  if (!calendar) {
    return [clipLine(`  ${muted("(calendar data unavailable)")}`, width)];
  }

  const theme: UsageCalendarTheme = stats.calendarTheme;
  const palette: UsageCalendarPalette = stats.calendarPalette;
  const lines: string[] = [];
  const cursorDate = resolveCalendarCursorDate(calendar, stats.calendarCursorDate);
  const cellMap = new Map<string, UsageCalendarDayCell>();
  let focusedCell: UsageCalendarDayCell | undefined;
  for (const cell of calendar.days) {
    cellMap.set(`${cell.week_index}:${cell.weekday}`, cell);
    if (cell.date === cursorDate) focusedCell = cell;
  }
  const focusedWeek = focusedCell?.week_index ?? Math.max(0, calendar.week_count - 1);
  const focusedWeekday = focusedCell?.weekday ?? 0;

  const layout: CalendarBrickLayout = budget < 18 ? "1x1" : stats.calendarLayout;
  const brickWidth = layout === "3x1" ? 3 : layout === "2x1" ? 2 : 1;
  const colStep = brickWidth + 1;
  const leftAxisW = 4;

  // Centered, never-wrapping horizontal window.
  const maxVisibleWeeks = Math.max(1, Math.floor((width - leftAxisW - 2) / colStep));
  const visCount = Math.min(calendar.week_count, maxVisibleWeeks);
  const maxStart = Math.max(0, calendar.week_count - visCount);
  let visStart = Math.min(maxStart, Math.max(0, stats.calendarPanWeek));
  if (focusedWeek < visStart) visStart = focusedWeek;
  if (focusedWeek >= visStart + visCount) visStart = Math.min(maxStart, focusedWeek - visCount + 1);
  const visEnd = visStart + visCount - 1;
  const leftHidden = visStart;
  const rightHidden = Math.max(0, calendar.week_count - 1 - visEnd);

  const wallWidth = leftAxisW + visCount * colStep;
  const leftPad = Math.max(0, Math.floor((width - wallWidth) / 2));
  const padStr = " ".repeat(leftPad);

  const roomy = !stats.menuOpen && budget >= 24;
  if (roomy) lines.push("");

  // 1. Centered Month Axis with left/right overflow pan badges
  const axisChars = new Array<string>(wallWidth).fill(" ");
  let lastPlaced = leftAxisW - 1;
  for (const m of calendar.months) {
    const relWeek = m.start_week_index - visStart;
    if (relWeek < 0 || relWeek >= visCount) continue;
    const col = leftAxisW + relWeek * colStep;
    if (col <= lastPlaced || col + m.label.length > wallWidth) continue;
    for (let i = 0; i < m.label.length; i += 1) axisChars[col + i] = m.label[i]!;
    lastPlaced = col + m.label.length;
  }
  const axisStr = axisChars.join("");
  const leftPanTag = leftHidden > 0 ? yellow(`◀ ${leftHidden}w `) : "";
  const rightPanTag = rightHidden > 0 ? yellow(` ${rightHidden}w ▶`) : "";
  if (leftHidden > 0 || rightHidden > 0) {
    const innerPad = Math.max(0, leftPad - displayWidth(leftPanTag));
    lines.push(clipLine(`${" ".repeat(innerPad)}${leftPanTag}${dim(axisStr)}${rightPanTag}`, width));
  } else {
    lines.push(clipLine(`${padStr}${dim(axisStr)}`, width));
  }

  // 2. Mon-Sun Brick Wall (centered, never wraps, single-row zero-displacement focus frame ▕███▏)
  const hasPin = stats.filters.timeKeys.length > 0;
  const focusLeft = bold(cyan("▕"));
  const focusRight = bold(cyan("▏"));

  for (let weekday = 0; weekday < 7; weekday += 1) {
    const dayTag = layout === "1x1" && weekday % 2 === 1 ? "   " : WEEKDAY_NAMES[weekday]!;
    let row = dim(dayTag);
    for (let w = visStart; w <= visEnd; w += 1) {
      const cell = cellMap.get(`${w}:${weekday}`);
      const isFocused = w === focusedWeek && weekday === focusedWeekday;
      const prevFocused = w > visStart && w - 1 === focusedWeek && weekday === focusedWeekday;
      const leftGap = isFocused ? focusLeft : prevFocused ? focusRight : " ";

      let brick = " ".repeat(brickWidth);
      if (cell && cell.in_range) {
        const dimmed = hasPin && !isDatePinned(cell, stats);
        if (layout === "1x1") {
          if (calendar.color_by === "intensity") {
            brick = colorIntensitySwatch(cell.intensity_level, "▇", theme, dimmed);
          } else if (cell.intensity_level === 0) {
            brick = emptyDots(1, theme);
          } else if (calendar.fill_mode === "stipple") {
            const topSlot = cell.top_categories[0]?.color_slot ?? -1;
            const g = STIPPLE_GLYPHS[dimmed ? 1 : cell.intensity_level]!;
            brick = colorCategorySwatch(topSlot, g, 3, theme, true, dimmed, palette);
          } else {
            const topSlot = cell.top_categories[0]?.color_slot ?? -1;
            const shadeIdx = dimmed
              ? 0
              : calendar.fill_mode === "full"
                ? 2
                : Math.max(0, Math.min(3, cell.intensity_level - 1));
            brick = colorCategorySwatch(topSlot, "▇", shadeIdx, theme, false, dimmed, palette);
          }
        } else {
          brick = renderTuiBarBrick(cell, calendar, brickWidth, theme, dimmed, palette);
        }
      }
      row += `${leftGap}${brick}`;
    }
    const trailingGap = visEnd === focusedWeek && weekday === focusedWeekday ? focusRight : " ";
    lines.push(clipLine(`${padStr}${row}${trailingGap}`, width));
    if (layout !== "1x1" && weekday < 6) lines.push("");
  }

  if (roomy) lines.push("");

  // 3. Single merged centered line: Category Swatches │ Density/Shade Scale (no duplicate key hints)
  const colorOn = isColorEnabled();
  const legendPart =
    calendar.color_by !== "intensity" && calendar.categories.length > 0
      ? calendar.categories
          .map((cat) => {
            const active = isCategoryFiltered(cat, calendar.color_by, stats);
            const pct = `${Math.round(cat.share * 100)}%`;
            if (!colorOn) {
              const tag = cat.is_other ? "[+]" : active ? `[${cat.color_slot + 1}*]` : `[${cat.color_slot + 1}]`;
              return `${tag} ${cat.label} ${pct}`;
            }
            const tile = colorCategorySwatch(cat.color_slot, "■", 3, theme, true, false, palette);
            const numTag =
              !cat.is_other && cat.color_slot < 2
                ? active
                  ? bold(cyan(`[${cat.color_slot + 1}]`))
                  : dim(`${cat.color_slot + 1}`)
                : "";
            return `${numTag}${tile} ${active ? bold(cat.label) : cat.label} ${dim(pct)}`;
          })
          .join("   ")
      : "";

  const fullScale = buildScaleSnippet(calendar, theme, palette, colorOn, false);
  const shortScale = buildScaleSnippet(calendar, theme, palette, colorOn, true);

  if (legendPart && fullScale) {
    const mergedFull = `${legendPart}   ${dim("│")}   ${fullScale}`;
    const mergedShort = `${legendPart}   ${dim("│")}   ${shortScale}`;
    if (displayWidth(mergedFull) <= width) {
      lines.push(centerText(mergedFull, width));
    } else if (displayWidth(mergedShort) <= width) {
      lines.push(centerText(mergedShort, width));
    } else {
      lines.push(centerText(legendPart, width));
      lines.push(centerText(fullScale, width));
    }
  } else if (legendPart) {
    lines.push(centerText(legendPart, width));
  } else if (fullScale) {
    lines.push(centerText(fullScale, width));
  }

  if (!stats.menuOpen && budget - lines.length >= 6) lines.push("");

  // 4. Focused Day Detail Strip (1 calm line)
  lines.push(renderFocusedDayStrip(focusedCell, calendar, stats, theme, palette, width));

  // 5. Bottom area: Tab Action Drawer when open (replaces footer without covering wall), else 2-col Annual Summary
  const remaining = budget - lines.length;
  if (stats.menuOpen) {
    if (remaining >= 3) {
      const items = getStatsMenuItems(stats, data);
      lines.push(...renderStatsActionDrawer(items, stats.menuCursor, width, remaining));
    }
  } else if (remaining >= 4) {
    lines.push(dim("─".repeat(Math.max(10, width))));
    lines.push(...renderCompactAnnualFooter(data, calendar, stats, theme, palette, width, remaining - 1));
  }

  return lines.slice(0, budget);
}

function buildScaleSnippet(
  calendar: UsageCalendarSnapshot,
  theme: UsageCalendarTheme,
  palette: UsageCalendarPalette,
  colorOn: boolean,
  compactMode: boolean,
): string {
  const [p25, p50, p75] = calendar.thresholds;
  if (p75 <= 0) return "";
  const hi = `>${formatMetric(calendar.metric, p75)}`;
  if (calendar.color_by === "intensity") {
    return (
      `${colorIntensitySwatch(1, "■", theme)} ` +
      `${colorIntensitySwatch(2, "■", theme)} ` +
      `${colorIntensitySwatch(3, "■", theme)} ` +
      `${colorIntensitySwatch(4, "■", theme)} ${dim(hi)}`
    );
  }
  if (calendar.fill_mode === "full") {
    return dim("flat share");
  }
  const sampleSlot = calendar.categories[0]?.color_slot ?? 0;
  if (calendar.fill_mode === "stipple") {
    if (compactMode) {
      return (
        `${colorCategorySwatch(sampleSlot, "░", 3, theme, true, false, palette)} ` +
        `${colorCategorySwatch(sampleSlot, "▒", 3, theme, true, false, palette)} ` +
        `${colorCategorySwatch(sampleSlot, "▓", 3, theme, true, false, palette)} ` +
        `${colorCategorySwatch(sampleSlot, "█", 3, theme, true, false, palette)} ${dim(hi)}`
      );
    }
    return (
      `${colorCategorySwatch(sampleSlot, "░", 3, theme, true, false, palette)}${dim(`<=${formatMetric(calendar.metric, p25)}`)} ` +
      `${colorCategorySwatch(sampleSlot, "▒", 3, theme, true, false, palette)}${dim(`<=${formatMetric(calendar.metric, p50)}`)} ` +
      `${colorCategorySwatch(sampleSlot, "▓", 3, theme, true, false, palette)}${dim(`<=${formatMetric(calendar.metric, p75)}`)} ` +
      `${colorCategorySwatch(sampleSlot, "█", 3, theme, true, false, palette)}${dim(hi)}`
    );
  }
  if (!colorOn) {
    return dim(`L1<=${formatMetric(calendar.metric, p25)} L4${hi}`);
  }
  if (compactMode) {
    return (
      `${colorCategorySwatch(sampleSlot, "■", 0, theme, false, false, palette)}` +
      `${colorCategorySwatch(sampleSlot, "■", 1, theme, false, false, palette)}` +
      `${colorCategorySwatch(sampleSlot, "■", 2, theme, false, false, palette)}` +
      `${colorCategorySwatch(sampleSlot, "■", 3, theme, false, false, palette)} ${dim(hi)}`
    );
  }
  return (
    `${colorCategorySwatch(sampleSlot, "■", 0, theme, false, false, palette)}${dim(`<=${formatMetric(calendar.metric, p25)}`)} ` +
    `${colorCategorySwatch(sampleSlot, "■", 1, theme, false, false, palette)}${dim(`<=${formatMetric(calendar.metric, p50)}`)} ` +
    `${colorCategorySwatch(sampleSlot, "■", 2, theme, false, false, palette)}${dim(`<=${formatMetric(calendar.metric, p75)}`)} ` +
    `${colorCategorySwatch(sampleSlot, "■", 3, theme, false, false, palette)}${dim(hi)}`
  );
}

function renderFocusedDayStrip(
  cell: UsageCalendarDayCell | undefined,
  calendar: UsageCalendarSnapshot,
  stats: LiteStatsState,
  theme: UsageCalendarTheme,
  palette: UsageCalendarPalette,
  width: number,
): string {
  if (!cell) return clipLine(`  ${muted("(no day selected)")}`, width);
  const wday = WEEKDAY_NAMES[cell.weekday] ?? "";
  const pinned = isDatePinned(cell, stats) ? ` ${bold(cyan("[pinned]"))}` : "";
  if (cell.metric_value === 0 && cell.total_tokens === 0) {
    return clipLine(`  ${activeSectionTitle(`▸ ${cell.date} (${wday})`)}${pinned} · ${dim("no recorded usage")}`, width);
  }
  const costText =
    Math.abs(cell.adjusted_cost_usd - cell.list_cost_usd) > 0.005
      ? `Adj ${yellow(formatTuiUsd(cell.adjusted_cost_usd))} ${dim(`(List ${formatTuiUsd(cell.list_cost_usd)})`)}`
      : `Adj ${yellow(formatTuiUsd(cell.adjusted_cost_usd))}`;
  const parts = [
    costText,
    `${cyan(formatCompactCount(cell.total_tokens) || "0")} tok`,
    `Hit ${renderTuiCacheHit(cell.cache_hit_ratio, true)}`,
  ];
  if (cell.top_categories.length > 0) {
    const colorOn = isColorEnabled();
    const catSummary = cell.top_categories
      .slice(0, 3)
      .map((c) => {
        const badge = colorOn
          ? colorCategorySwatch(c.color_slot, "■", 3, theme, true, false, palette)
          : `[${c.color_slot < 2 ? c.color_slot + 1 : "+"}]`;
        return `${badge} ${c.label} ${Math.round(c.share * 100)}%`;
      })
      .join("  ");
    parts.push(catSummary);
  }
  return clipLine(`  ${activeSectionTitle(`▸ ${cell.date} (${wday})`)}${pinned} · ${parts.join(" · ")}`, width);
}

function renderCompactAnnualFooter(
  data: LiteStatsResolvedViewData,
  calendar: UsageCalendarSnapshot,
  stats: LiteStatsState,
  theme: UsageCalendarTheme,
  palette: UsageCalendarPalette,
  width: number,
  maxLines: number,
): string[] {
  const h = calendar.highlights;
  const ov = data.breakdown.overview;
  const eff = data.breakdown.efficiency ?? ov.efficiency;

  const peakParts: string[] = [];
  if (h.peak_day) {
    peakParts.push(`${h.peak_day.date.slice(5)} (${yellow(formatMetric(calendar.metric, h.peak_day.metric_value))})`);
  }
  if (h.peak_month) {
    peakParts.push(`Mo ${h.peak_month.month} (${yellow(formatMetric(calendar.metric, h.peak_month.metric_value))})`);
  }

  const avgTail: string[] = [];
  if (eff && eff.cache_adjusted_savings_usd > 0) {
    avgTail.push(`Saved ~${green(formatTuiUsd(eff.cache_adjusted_savings_usd))}`);
  }
  if (data.breakdown.digest_merge) {
    const m = data.breakdown.digest_merge;
    avgTail.push(
      dim(
        `${m.included_local ? "local" : "digests"}${m.digest_file_count > 0 ? `+${m.digest_file_count}d` : ""} · ${m.host_ids.length}h${m.deduped_overlapping_sessions > 0 ? ` · ${m.deduped_overlapping_sessions} dedup` : ""}`,
      ),
    );
  } else if (data.breakdown.by_role && data.breakdown.by_role.rows.length > 0) {
    const useCost = data.breakdown.by_role.rows.some((r) => (r.cost?.adjusted_cost_usd ?? 0) > 0);
    const totalR = data.breakdown.by_role.rows.reduce(
      (sum, r) => sum + (useCost ? (r.cost?.adjusted_cost_usd ?? 0) : r.total_tokens),
      0,
    );
    const mainRow = data.breakdown.by_role.rows.find((r) => r.key === "main");
    if (mainRow && totalR > 0) {
      const v = useCost ? (mainRow.cost?.adjusted_cost_usd ?? 0) : mainRow.total_tokens;
      avgTail.push(`Main ${Math.round((v / totalR) * 100)}%`);
    }
  }

  const leftCol: string[] = [
    `  ${dim("Active")} ${cyan(`${h.active_days}/${h.total_days}d`)} (${Math.round(h.active_ratio * 100)}%) · ${dim("Streak")} ${green(`${h.longest_streak_days}d`)} max (${h.current_streak_days}d cur)`,
    `  ${dim("Peak  ")} ${peakParts.length > 0 ? peakParts.join(" · ") : dim("—")}`,
    `  ${dim("Avg   ")} ${formatTuiUsd(h.avg_per_active_day_cost_usd)}/d${avgTail.length > 0 ? ` · ${avgTail.join(" · ")}` : ""}`,
  ];

  const rightCol: string[] = [];
  const colorOn = isColorEnabled();
  const topList = calendar.categories.slice(0, 3);
  if (topList.length > 0) {
    for (const cat of topList) {
      const active = isCategoryFiltered(cat, calendar.color_by, stats);
      const lbl = padLine(compact(cat.label, 14), 14);
      const val = formatMetric(calendar.metric, cat.value).padStart(8);
      const pct = `${Math.round(cat.share * 100)}%`.padStart(4);
      if (!colorOn) {
        const tag = cat.is_other ? "[+]" : active ? `[${cat.color_slot + 1}*]` : `[${cat.color_slot + 1}]`;
        rightCol.push(`  ${tag} ${lbl} ${val} ${pct}`);
      } else {
        const swatch = colorCategorySwatch(cat.color_slot, "■", 3, theme, true, false, palette);
        const num =
          !cat.is_other && cat.color_slot < 2
            ? active
              ? bold(cyan(`${cat.color_slot + 1}*`))
              : dim(`${cat.color_slot + 1} `)
            : "  ";
        rightCol.push(`  ${num}${swatch} ${active ? bold(lbl) : lbl} ${val} ${dim(pct)}`);
      }
    }
  } else {
    for (const row of data.breakdown.by_source.rows.slice(0, 3)) {
      const lbl = padLine(compact(row.label, 16), 16);
      const val = formatTuiUsd(row.cost?.adjusted_cost_usd ?? 0).padStart(8);
      rightCol.push(`  · ${lbl} ${val}`);
    }
  }

  const rows = Math.min(maxLines, Math.max(leftCol.length, rightCol.length));
  if (width >= 90 && rightCol.length > 0) {
    const rightW = Math.min(38, Math.floor((width - 3) * 0.38));
    const leftW = width - rightW - 3;
    const out: string[] = [];
    for (let i = 0; i < rows; i += 1) {
      out.push(
        clipLine(
          `${padLine(clipLine(leftCol[i] ?? "", leftW), leftW)} ${dim("│")} ${padLine(clipLine(rightCol[i] ?? "", rightW), rightW)}`,
          width,
        ),
      );
    }
    return out;
  }

  return leftCol.slice(0, maxLines).map((line) => clipLine(line, width));
}
