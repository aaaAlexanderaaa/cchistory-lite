/**
 * Role: Pure canonical calendar snapshot builder over any (start, end) range up to
 * 1 year (366 days / 53 ISO Mon-Sun weeks), computing daily buckets, quantile thresholds,
 * monthly summaries, streaks, peaks, and window shifts.
 * Excludes category palette & 2x2 quadrant allocation (usage-calendar-treemap.ts) and ANSI rendering.
 */

import { observedCalls } from "./usage-precision.js";
import {
  nowIso,
  type UsageCalendarColorBy,
  type UsageCalendarDayCell,
  type UsageCalendarFillMode,
  type UsageCalendarHighlights,
  type UsageCalendarMetric,
  type UsageCalendarMonthSpan,
  type UsageCalendarSnapshot,
} from "@cchistory/domain";
import type { UsageAggregationRow, UsageFilters } from "./usage.js";
import {
  addResolvedModelUsageToCostBreakdown,
  createEmptyCostBreakdown,
  resolveModelPricing,
  type ResolvedModelPricing,
} from "./usage-pricing.js";
import { resolveEffectivePricingRules } from "./usage-pricing-rules.js";
import { extractLocalTimeParts, resolveUsageTimezone } from "./usage-time.js";
import {
  addCategoryContribution,
  addMixCategoryContributions,
  allocateDayQuadrants,
  buildCategoryPalette,
  resolveRowCategory,
  type CategoryTotals,
  type DayAccumulator,
} from "./usage-calendar-treemap.js";

export {
  CALENDAR_OTHER_COLOR_SLOT,
  CALENDAR_TOP_CATEGORY_SLOTS,
  allocateBrickBarCells,
  allocateBrickColumnSlots,
} from "./usage-calendar-treemap.js";

export const MAX_CALENDAR_DAYS = 366;

const MONTH_SHORT_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

export interface BuildUsageCalendarOptions {
  rows: readonly UsageAggregationRow[];
  filters: UsageFilters;
  metric?: UsageCalendarMetric;
  colorBy?: UsageCalendarColorBy;
  fillMode?: UsageCalendarFillMode;
  /** Optional explicit wall start date (YYYY-MM-DD); falls back to filters.after_date or data span. */
  startDate?: string;
  /** Optional explicit wall end date (YYYY-MM-DD); falls back to filters.before_date or data span. */
  endDate?: string;
  nowMs?: number;
}

export function buildUsageCalendar(options: BuildUsageCalendarOptions): UsageCalendarSnapshot {
  const timeZone = resolveUsageTimezone(options.filters.timezone ?? options.filters.pricing?.timezone);
  const nowMs = options.nowMs ?? options.filters.now_ms ?? Date.now();
  const todayDay = extractLocalTimeParts(nowMs, timeZone).dayKey;

  const metric: UsageCalendarMetric = options.metric ?? "adjusted_cost";
  const colorBy: UsageCalendarColorBy = options.colorBy ?? "source";
  const fillMode: UsageCalendarFillMode = options.fillMode ?? "stipple";

  let dataMinDate: string | undefined;
  let dataMaxDate: string | undefined;
  for (const row of options.rows) {
    if (!isValidDayKey(row.day)) continue;
    if (!dataMinDate || row.day < dataMinDate) dataMinDate = row.day;
    if (!dataMaxDate || row.day > dataMaxDate) dataMaxDate = row.day;
  }

  const { startDate, endDate, clampedToMaxYear } = resolveCalendarRange({
    requestedStart: options.startDate ?? options.filters.after_date,
    requestedEnd: options.endDate ?? options.filters.before_date,
    dataMinDate,
    dataMaxDate,
    todayDay,
  });

  const rules = resolveEffectivePricingRules(options.filters.pricing);
  const pricingCache = new Map<string, ResolvedModelPricing>();
  const dayMap = new Map<string, DayAccumulator>();
  const globalCategories = new Map<string, CategoryTotals>();

  for (const row of options.rows) {
    if (!isValidDayKey(row.day)) continue;
    if (row.day < startDate || row.day > endDate) continue;

    const cacheKey = `${row.model}\0${row.source_platform}\0${row.execution_role}\0${row.agent_name ?? ""}`;
    let resolved = pricingCache.get(cacheKey);
    if (!resolved) {
      resolved = resolveModelPricing(row.model, options.filters.pricing, row, rules);
      pricingCache.set(cacheKey, resolved);
    }
    const cost = createEmptyCostBreakdown();
    addResolvedModelUsageToCostBreakdown(cost, resolved, row);

    const rowMetric = extractMetricValue(metric, {
      adjustedCost: cost.adjusted_cost_usd,
      listCost: cost.list_cost_usd,
      tokens: row.total_tokens,
      calls: observedCalls(row),
    });

    let acc = dayMap.get(row.day);
    if (!acc) {
      acc = {
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        listCostUsd: 0,
        adjustedCostUsd: 0,
        callCount: 0,
        turnIds: new Set(),
        mainMetric: 0,
        totalMetric: 0,
        byCategory: new Map(),
      };
      dayMap.set(row.day, acc);
    }

    acc.totalTokens += row.total_tokens;
    acc.inputTokens += row.input_tokens;
    acc.cacheReadTokens += row.cache_read_input_tokens;
    acc.cacheWriteTokens += row.cache_creation_input_tokens;
    acc.listCostUsd += cost.list_cost_usd;
    acc.adjustedCostUsd += cost.adjusted_cost_usd;
    acc.callCount += observedCalls(row);
    if (row.turn_id !== null) acc.turnIds.add(row.turn_id);
    acc.totalMetric += rowMetric;
    if (row.execution_role === "main") acc.mainMetric += rowMetric;

    if (colorBy === "mix") {
      addMixCategoryContributions(acc.byCategory, globalCategories, row, cost, metric);
    } else if (colorBy !== "intensity") {
      const cat = resolveRowCategory(row, colorBy);
      addCategoryContribution(acc.byCategory, cat.key, cat.label, rowMetric, row.total_tokens, cost.adjusted_cost_usd, cost.list_cost_usd, observedCalls(row));
      addCategoryContribution(globalCategories, cat.key, cat.label, rowMetric, row.total_tokens, cost.adjusted_cost_usd, cost.list_cost_usd, observedCalls(row));
    }
  }

  const { legend, slotByKey, labelBySlot } = buildCategoryPalette(colorBy, globalCategories);

  const startDayNum = dayKeyToUtcDayNumber(startDate);
  const endDayNum = dayKeyToUtcDayNumber(endDate);
  const gridStartNum = startDayNum - utcDayNumberToIsoWeekday(startDayNum);
  const gridEndNum = endDayNum + (6 - utcDayNumberToIsoWeekday(endDayNum));
  const weekCount = Math.max(1, Math.ceil((gridEndNum - gridStartNum + 1) / 7));

  const positiveValues: number[] = [];
  for (let dayNum = startDayNum; dayNum <= endDayNum; dayNum += 1) {
    const val = dayMap.get(utcDayNumberToDayKey(dayNum))?.totalMetric ?? 0;
    if (val > 0) positiveValues.push(val);
  }
  const thresholds = computeQuantileThresholds(positiveValues);

  const days: UsageCalendarDayCell[] = [];
  const monthMap = new Map<string, UsageCalendarMonthSpan>();

  for (let weekIndex = 0; weekIndex < weekCount; weekIndex += 1) {
    for (let weekday = 0; weekday < 7; weekday += 1) {
      const dayNum = gridStartNum + weekIndex * 7 + weekday;
      const dateKey = utcDayNumberToDayKey(dayNum);
      const inRange = dayNum >= startDayNum && dayNum <= endDayNum;
      const acc = inRange ? dayMap.get(dateKey) : undefined;

      if (inRange) {
        const monthKey = dateKey.slice(0, 7);
        const monthNum = Number(dateKey.slice(5, 7));
        let monthSpan = monthMap.get(monthKey);
        if (!monthSpan) {
          monthSpan = {
            month: monthKey,
            label: MONTH_SHORT_NAMES[monthNum - 1] ?? monthKey.slice(5),
            start_week_index: weekIndex,
            total_tokens: 0,
            adjusted_cost_usd: 0,
            list_cost_usd: 0,
            call_count: 0,
            active_days: 0,
          };
          monthMap.set(monthKey, monthSpan);
        }
        if (acc && (acc.totalTokens > 0 || acc.callCount > 0 || acc.adjustedCostUsd > 0 || acc.listCostUsd > 0)) {
          monthSpan.total_tokens += acc.totalTokens;
          monthSpan.adjusted_cost_usd += acc.adjustedCostUsd;
          monthSpan.list_cost_usd += acc.listCostUsd;
          monthSpan.call_count += acc.callCount;
          monthSpan.active_days += 1;
        }
      }

      const metricValue = acc?.totalMetric ?? 0;
      const intensityLevel = inRange ? resolveIntensityLevel(metricValue, thresholds) : 0;
      const totalInput = acc ? acc.inputTokens + acc.cacheReadTokens + acc.cacheWriteTokens : 0;
      const cacheHitRatio = totalInput > 0 && acc ? acc.cacheReadTokens / totalInput : null;
      const mainShare = acc && acc.totalMetric > 0 ? acc.mainMetric / acc.totalMetric : null;

      const { quadrants, topCategories } = allocateDayQuadrants({
        inRange,
        acc,
        colorBy,
        fillMode,
        intensityLevel,
        slotByKey,
        labelBySlot,
      });

      days.push({
        date: dateKey,
        in_range: inRange,
        weekday,
        week_index: weekIndex,
        total_tokens: acc?.totalTokens ?? 0,
        list_cost_usd: acc?.listCostUsd ?? 0,
        adjusted_cost_usd: acc?.adjustedCostUsd ?? 0,
        call_count: acc?.callCount ?? 0,
        turn_count: acc?.turnIds.size ?? 0,
        cache_hit_ratio: cacheHitRatio,
        main_share: mainShare,
        metric_value: metricValue,
        intensity_level: intensityLevel,
        quadrants,
        top_categories: topCategories,
      });
    }
  }

  const months = [...monthMap.values()].sort((a, b) => a.month.localeCompare(b.month));
  const highlights = computeCalendarHighlights(days, months, metric, endDate);

  return {
    generated_at: nowIso(),
    timezone: timeZone,
    start_date: startDate,
    end_date: endDate,
    ...(dataMinDate ? { data_min_date: dataMinDate } : {}),
    ...(dataMaxDate ? { data_max_date: dataMaxDate } : {}),
    clamped_to_max_year: clampedToMaxYear,
    metric,
    color_by: colorBy,
    fill_mode: fillMode,
    thresholds,
    week_count: weekCount,
    categories: legend,
    months,
    days,
    highlights,
  };
}

/** Shift a [startDate, endDate] calendar window backward or forward by its span (or 1 exact year). */
export function shiftCalendarWindow(
  startDate: string,
  endDate: string,
  direction: -1 | 1,
): { startDate: string; endDate: string } {
  const startNum = dayKeyToUtcDayNumber(startDate);
  const endNum = dayKeyToUtcDayNumber(endDate);
  const spanDays = Math.max(1, endNum - startNum + 1);
  if (startDate.endsWith("-01-01") && endDate.endsWith("-12-31") && startDate.slice(0, 4) === endDate.slice(0, 4)) {
    const nextYear = Number(startDate.slice(0, 4)) + direction;
    if (nextYear >= 1970 && nextYear <= 9999) {
      return { startDate: `${nextYear}-01-01`, endDate: `${nextYear}-12-31` };
    }
  }
  const shift = spanDays * direction;
  return {
    startDate: utcDayNumberToDayKey(startNum + shift),
    endDate: utcDayNumberToDayKey(endNum + shift),
  };
}

function resolveCalendarRange(params: {
  requestedStart?: string;
  requestedEnd?: string;
  dataMinDate?: string;
  dataMaxDate?: string;
  todayDay: string;
}): { startDate: string; endDate: string; clampedToMaxYear: boolean } {
  const reqStart = isValidDayKey(params.requestedStart) ? params.requestedStart : undefined;
  const reqEnd = isValidDayKey(params.requestedEnd) ? params.requestedEnd : undefined;

  let startDate: string;
  let endDate: string;

  if (reqStart && reqEnd) {
    startDate = reqStart <= reqEnd ? reqStart : reqEnd;
    endDate = reqStart <= reqEnd ? reqEnd : reqStart;
  } else if (reqStart) {
    startDate = reqStart;
    const candidateEnd = params.dataMaxDate && params.dataMaxDate > params.todayDay ? params.dataMaxDate : params.todayDay;
    endDate = candidateEnd >= startDate ? candidateEnd : startDate;
  } else if (reqEnd) {
    endDate = reqEnd;
    const candidateStart = params.dataMinDate ?? utcDayNumberToDayKey(dayKeyToUtcDayNumber(endDate) - 364);
    startDate = candidateStart <= endDate ? candidateStart : endDate;
  } else if (params.dataMinDate && params.dataMaxDate) {
    startDate = params.dataMinDate;
    endDate = params.dataMaxDate;
  } else {
    endDate = params.todayDay;
    startDate = utcDayNumberToDayKey(dayKeyToUtcDayNumber(endDate) - 364);
  }

  const startNum = dayKeyToUtcDayNumber(startDate);
  const endNum = dayKeyToUtcDayNumber(endDate);
  if (endNum - startNum + 1 > MAX_CALENDAR_DAYS) {
    return {
      startDate: utcDayNumberToDayKey(endNum - (MAX_CALENDAR_DAYS - 1)),
      endDate,
      clampedToMaxYear: true,
    };
  }
  return { startDate, endDate, clampedToMaxYear: false };
}

function extractMetricValue(
  metric: UsageCalendarMetric,
  values: { adjustedCost: number; listCost: number; tokens: number; calls: number },
): number {
  switch (metric) {
    case "adjusted_cost":
      return values.adjustedCost;
    case "list_cost":
      return values.listCost;
    case "tokens":
      return values.tokens;
    case "calls":
      return values.calls;
  }
}

function computeQuantileThresholds(positiveValues: readonly number[]): [number, number, number] {
  if (positiveValues.length === 0) return [0, 0, 0];
  const sorted = [...positiveValues].sort((a, b) => a - b);
  const quantile = (q: number): number => {
    const idx = (sorted.length - 1) * q;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo]!;
    return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
  };
  return [quantile(0.25), quantile(0.5), quantile(0.75)];
}

function resolveIntensityLevel(value: number, thresholds: readonly [number, number, number]): 0 | 1 | 2 | 3 | 4 {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const [p25, p50, p75] = thresholds;
  if (p75 <= 0 || Math.abs(p75 - p25) < 1e-12) return 4;
  if (value > p75) return 4;
  if (value > p50) return 3;
  if (value > p25) return 2;
  return 1;
}

function computeCalendarHighlights(
  days: readonly UsageCalendarDayCell[],
  months: readonly UsageCalendarMonthSpan[],
  metric: UsageCalendarMetric,
  endDate: string,
): UsageCalendarHighlights {
  const inRangeDays = days.filter((d) => d.in_range).sort((a, b) => a.date.localeCompare(b.date));
  const totalDays = inRangeDays.length;
  let activeDays = 0;
  let totalTokens = 0;
  let totalAdjCost = 0;
  let longestStreak = 0;
  let longestStart: string | undefined;
  let longestEnd: string | undefined;
  let runLen = 0;
  let runStart: string | undefined;
  let peakDay: UsageCalendarHighlights["peak_day"];

  for (const cell of inRangeDays) {
    totalTokens += cell.total_tokens;
    totalAdjCost += cell.adjusted_cost_usd;
    if (cell.total_tokens > 0 || cell.call_count > 0 || cell.adjusted_cost_usd > 0 || cell.list_cost_usd > 0) {
      activeDays += 1;
      if (runLen === 0) runStart = cell.date;
      runLen += 1;
      if (runLen > longestStreak) {
        longestStreak = runLen;
        longestStart = runStart;
        longestEnd = cell.date;
      }
      if (!peakDay || cell.metric_value > peakDay.metric_value ||
          (cell.metric_value === peakDay.metric_value && cell.total_tokens > peakDay.total_tokens)) {
        peakDay = {
          date: cell.date,
          metric_value: cell.metric_value,
          total_tokens: cell.total_tokens,
          adjusted_cost_usd: cell.adjusted_cost_usd,
          list_cost_usd: cell.list_cost_usd,
          call_count: cell.call_count,
        };
      }
    } else {
      runLen = 0;
      runStart = undefined;
    }
  }

  let currentStreak = 0;
  for (let i = inRangeDays.length - 1; i >= 0; i -= 1) {
    const cell = inRangeDays[i]!;
    if (cell.total_tokens > 0 || cell.call_count > 0 || cell.adjusted_cost_usd > 0 || cell.list_cost_usd > 0) {
      currentStreak += 1;
    } else if (i === inRangeDays.length - 1 && cell.date === endDate) {
      continue;
    } else {
      break;
    }
  }

  let peakMonth: UsageCalendarHighlights["peak_month"];
  for (const m of months) {
    const mVal = extractMetricValue(metric, {
      adjustedCost: m.adjusted_cost_usd,
      listCost: m.list_cost_usd,
      tokens: m.total_tokens,
      calls: m.call_count,
    });
    if (mVal > 0 && (!peakMonth || mVal > peakMonth.metric_value)) {
      peakMonth = {
        month: m.month,
        metric_value: mVal,
        total_tokens: m.total_tokens,
        adjusted_cost_usd: m.adjusted_cost_usd,
        list_cost_usd: m.list_cost_usd,
      };
    }
  }

  return {
    total_days: totalDays,
    active_days: activeDays,
    active_ratio: totalDays > 0 ? activeDays / totalDays : 0,
    longest_streak_days: longestStreak,
    ...(longestStart ? { longest_streak_start: longestStart } : {}),
    ...(longestEnd ? { longest_streak_end: longestEnd } : {}),
    current_streak_days: currentStreak,
    ...(peakDay ? { peak_day: peakDay } : {}),
    ...(peakMonth ? { peak_month: peakMonth } : {}),
    avg_per_active_day_tokens: activeDays > 0 ? totalTokens / activeDays : 0,
    avg_per_active_day_cost_usd: activeDays > 0 ? totalAdjCost / activeDays : 0,
    avg_per_calendar_day_tokens: totalDays > 0 ? totalTokens / totalDays : 0,
    avg_per_calendar_day_cost_usd: totalDays > 0 ? totalAdjCost / totalDays : 0,
  };
}

export function isValidDayKey(value: string | undefined): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value);
}

export function dayKeyToUtcDayNumber(dayKey: string): number {
  const [y, m, d] = dayKey.split("-").map(Number) as [number, number, number];
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

export function utcDayNumberToDayKey(dayNum: number): string {
  const dt = new Date(dayNum * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function utcDayNumberToIsoWeekday(dayNum: number): number {
  const utcDay = new Date(dayNum * 86_400_000).getUTCDay();
  return (utcDay + 6) % 7;
}
