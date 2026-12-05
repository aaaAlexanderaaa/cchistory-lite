/**
 * Role: Full-range period resolution, monthly trend aggregation, and full-window
 * activity highlights for `cchistory-lite-report/v1` (preventing 366-day calendar
 * clamping from distorting multi-year report totals, trends, and narratives).
 * Out of scope: Privacy sanitization (report-sanitize.ts) and narrative copy (report-narrative.ts).
 */
import type {
  ReportLocale,
  ReportMonthlyPoint,
  UsageAuditReportPayload,
  UsageBreakdownSnapshot,
  UsageCalendarHighlights,
  UsageCalendarSnapshot,
  UsageStatsRollup,
} from "@cchistory/domain";
import { roundUsd } from "./report-sanitize.js";
import { dayKeyToUtcDayNumber, isValidDayKey } from "./usage-calendar.js";

const MONTH_LABELS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const MONTH_LABELS_ZH = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"] as const;

const EMPTY_HIGHLIGHTS: UsageCalendarHighlights = {
  total_days: 0,
  active_days: 0,
  active_ratio: 0,
  longest_streak_days: 0,
  current_streak_days: 0,
  avg_per_active_day_tokens: 0,
  avg_per_active_day_cost_usd: 0,
  avg_per_calendar_day_tokens: 0,
  avg_per_calendar_day_cost_usd: 0,
};

export function resolveReportPeriodAndTrend(input: {
  breakdown: UsageBreakdownSnapshot;
  primaryCalendar: UsageCalendarSnapshot | undefined;
  lang: ReportLocale;
}): {
  period: UsageAuditReportPayload["period"];
  monthlyTrend: ReportMonthlyPoint[];
  highlights: UsageCalendarHighlights;
} {
  const { breakdown, primaryCalendar, lang } = input;
  const clampedToMaxYear = Boolean(primaryCalendar?.clamped_to_max_year);
  const byTimeDayBounds = extractByTimeDayBounds(breakdown.by_time);
  const fullStartCandidate = isValidDayKey(breakdown.effective_after_date)
    ? breakdown.effective_after_date
    : (byTimeDayBounds.minDate ?? primaryCalendar?.data_min_date ?? primaryCalendar?.start_date ?? "");
  const fullEndCandidate = isValidDayKey(breakdown.effective_before_date)
    ? breakdown.effective_before_date
    : (byTimeDayBounds.maxDate ?? primaryCalendar?.end_date ?? primaryCalendar?.data_max_date ?? "");
  const validOrderedFull =
    isValidDayKey(fullStartCandidate) && isValidDayKey(fullEndCandidate) && fullStartCandidate <= fullEndCandidate;
  const periodStartDate = clampedToMaxYear
    ? (validOrderedFull ? fullStartCandidate : (primaryCalendar?.start_date ?? fullStartCandidate))
    : (primaryCalendar?.start_date ?? breakdown.effective_after_date ?? "");
  const periodEndDate = clampedToMaxYear
    ? (validOrderedFull ? fullEndCandidate : (primaryCalendar?.end_date ?? fullEndCandidate))
    : (primaryCalendar?.end_date ?? breakdown.effective_before_date ?? "");
  const calendarHighlights = primaryCalendar?.highlights ?? EMPTY_HIGHLIGHTS;
  const periodTotalDays =
    clampedToMaxYear && isValidDayKey(periodStartDate) && isValidDayKey(periodEndDate)
      ? Math.max(1, dayKeyToUtcDayNumber(periodEndDate) - dayKeyToUtcDayNumber(periodStartDate) + 1)
      : calendarHighlights.total_days;

  const monthlyTrend = buildMonthlyTrend(primaryCalendar, breakdown.by_time, lang);
  const totalCalls = breakdown.overview.usage_event_count ?? breakdown.overview.total_turns;
  const highlights =
    clampedToMaxYear && breakdown.by_time.rows.length > 0
      ? buildFullRangeHighlights(breakdown.by_time, monthlyTrend, periodEndDate, periodTotalDays)
      : clampedToMaxYear && totalCalls === 0
        ? { ...calendarHighlights, total_days: periodTotalDays }
        : calendarHighlights;

  const period: UsageAuditReportPayload["period"] = {
    start_date: periodStartDate,
    end_date: periodEndDate,
    total_days: periodTotalDays,
    clamped_to_max_year: clampedToMaxYear,
    ...(clampedToMaxYear && primaryCalendar?.start_date ? { calendar_start_date: primaryCalendar.start_date } : {}),
    ...(clampedToMaxYear && primaryCalendar?.end_date ? { calendar_end_date: primaryCalendar.end_date } : {}),
  };

  return { period, monthlyTrend, highlights };
}

function buildMonthlyTrend(
  calendar: UsageCalendarSnapshot | undefined,
  byTime: UsageStatsRollup,
  lang: ReportLocale,
): ReportMonthlyPoint[] {
  const monthNames = lang === "zh" ? MONTH_LABELS_ZH : MONTH_LABELS_EN;
  const labelForMonth = (month: string, fallback: string, includeYear = false): string => {
    const idx = Number(month.slice(5, 7)) - 1;
    const base = monthNames[idx] ?? fallback;
    if (!includeYear) return base;
    const shortYear = month.slice(2, 4);
    return lang === "zh" ? `${shortYear}/${idx + 1}月` : `${base} '${shortYear}`;
  };
  if (calendar && !calendar.clamped_to_max_year && calendar.months.length > 0) {
    const byMonthDays = new Map<string, { hitSum: number; hitCount: number }>();
    for (const day of calendar.days) {
      if (!day.in_range || day.call_count === 0 || day.cache_hit_ratio === null) continue;
      const month = day.date.slice(0, 7);
      const bucket = byMonthDays.get(month) ?? { hitSum: 0, hitCount: 0 };
      bucket.hitSum += day.cache_hit_ratio;
      bucket.hitCount += 1;
      byMonthDays.set(month, bucket);
    }
    return calendar.months.map((m) => {
      const hitBucket = byMonthDays.get(m.month);
      return {
        month: m.month,
        label: labelForMonth(m.month, m.label),
        adjusted_cost_usd: roundUsd(m.adjusted_cost_usd),
        list_cost_usd: roundUsd(m.list_cost_usd),
        total_tokens: m.total_tokens,
        call_count: m.call_count,
        active_days: m.active_days,
        cache_hit_ratio: hitBucket && hitBucket.hitCount > 0 ? hitBucket.hitSum / hitBucket.hitCount : null,
      };
    });
  }
  const byMonth = new Map<
    string,
    {
      month: string;
      adjusted_cost_usd: number;
      list_cost_usd: number;
      total_tokens: number;
      call_count: number;
      activeDays: Set<string>;
      cacheRead: number;
      totalInput: number;
    }
  >();
  for (const row of byTime.rows) {
    const month = row.key.slice(0, 7);
    if (!/^\d{4}-\d{2}$/u.test(month)) continue;
    const existing = byMonth.get(month) ?? {
      month,
      adjusted_cost_usd: 0,
      list_cost_usd: 0,
      total_tokens: 0,
      call_count: 0,
      activeDays: new Set<string>(),
      cacheRead: 0,
      totalInput: 0,
    };
    const calls = row.usage_event_count ?? row.turn_count;
    const adjCost = row.cost?.adjusted_cost_usd ?? 0;
    const listCost = row.cost?.list_cost_usd ?? 0;
    const cacheRead = row.total_cache_read_input_tokens ?? 0;
    const cacheWrite = row.total_cache_creation_input_tokens ?? 0;
    existing.adjusted_cost_usd += adjCost;
    existing.list_cost_usd += listCost;
    existing.total_tokens += row.total_tokens;
    existing.call_count += calls;
    existing.cacheRead += cacheRead;
    existing.totalInput += row.total_input_tokens + cacheRead + cacheWrite;
    const dayKey = row.key.slice(0, 10);
    if (isValidDayKey(dayKey) && (calls > 0 || row.total_tokens > 0 || adjCost > 0)) {
      existing.activeDays.add(dayKey);
    }
    byMonth.set(month, existing);
  }
  const sorted = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
  const multiYear = new Set(sorted.map((entry) => entry.month.slice(0, 4))).size > 1;
  return sorted.map((entry) => ({
    month: entry.month,
    label: labelForMonth(entry.month, entry.month, multiYear),
    adjusted_cost_usd: roundUsd(entry.adjusted_cost_usd),
    list_cost_usd: roundUsd(entry.list_cost_usd),
    total_tokens: entry.total_tokens,
    call_count: entry.call_count,
    active_days: entry.activeDays.size,
    cache_hit_ratio: entry.totalInput > 0 ? entry.cacheRead / entry.totalInput : null,
  }));
}

function extractByTimeDayBounds(byTime: UsageStatsRollup): { minDate?: string; maxDate?: string } {
  let minDate: string | undefined;
  let maxDate: string | undefined;
  for (const row of byTime.rows) {
    const day = row.key.slice(0, 10);
    if (!isValidDayKey(day)) continue;
    if (!minDate || day < minDate) minDate = day;
    if (!maxDate || day > maxDate) maxDate = day;
  }
  return { minDate, maxDate };
}

function buildFullRangeHighlights(
  byTime: UsageStatsRollup,
  monthlyTrend: readonly ReportMonthlyPoint[],
  endDate: string,
  totalDays: number,
): UsageCalendarHighlights {
  const byDay = new Map<string, { tokens: number; adjCost: number; listCost: number; calls: number }>();
  for (const row of byTime.rows) {
    const day = row.key.slice(0, 10);
    if (!isValidDayKey(day)) continue;
    const calls = row.usage_event_count ?? row.turn_count;
    const adjCost = row.cost?.adjusted_cost_usd ?? 0;
    const listCost = row.cost?.list_cost_usd ?? 0;
    const acc = byDay.get(day) ?? { tokens: 0, adjCost: 0, listCost: 0, calls: 0 };
    acc.tokens += row.total_tokens;
    acc.adjCost += adjCost;
    acc.listCost += listCost;
    acc.calls += calls;
    byDay.set(day, acc);
  }
  const activeEntries = [...byDay.entries()]
    .filter(([, acc]) => acc.adjCost > 0 || acc.tokens > 0 || acc.calls > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  const useTokensMetric = activeEntries.every(([, acc]) => acc.adjCost === 0);
  const metricOf = (adjCost: number, tokens: number) => (useTokensMetric ? tokens : adjCost);

  let totalTokens = 0;
  let totalAdjCost = 0;
  let longestStreak = 0;
  let longestStart: string | undefined;
  let longestEnd: string | undefined;
  let runLen = 0;
  let runStart: string | undefined;
  let prevDayNum: number | undefined;
  let peakDay: UsageCalendarHighlights["peak_day"];

  for (const [date, acc] of activeEntries) {
    totalTokens += acc.tokens;
    totalAdjCost += acc.adjCost;
    const dayNum = dayKeyToUtcDayNumber(date);
    if (prevDayNum !== undefined && dayNum === prevDayNum + 1) {
      runLen += 1;
    } else {
      runLen = 1;
      runStart = date;
    }
    prevDayNum = dayNum;
    if (runLen > longestStreak) {
      longestStreak = runLen;
      longestStart = runStart;
      longestEnd = date;
    }
    const metricVal = metricOf(acc.adjCost, acc.tokens);
    if (!peakDay || metricVal > peakDay.metric_value || (metricVal === peakDay.metric_value && acc.tokens > peakDay.total_tokens)) {
      peakDay = {
        date,
        metric_value: metricVal,
        total_tokens: acc.tokens,
        adjusted_cost_usd: acc.adjCost,
        list_cost_usd: acc.listCost,
        call_count: acc.calls,
      };
    }
  }

  let currentStreak = 0;
  if (isValidDayKey(endDate) && activeEntries.length > 0) {
    const activeDayNums = new Set(activeEntries.map(([date]) => dayKeyToUtcDayNumber(date)));
    let cursor = dayKeyToUtcDayNumber(endDate);
    if (!activeDayNums.has(cursor)) cursor -= 1;
    while (activeDayNums.has(cursor)) {
      currentStreak += 1;
      cursor -= 1;
    }
  }

  let peakMonth: UsageCalendarHighlights["peak_month"];
  for (const m of monthlyTrend) {
    const metricVal = metricOf(m.adjusted_cost_usd, m.total_tokens);
    if (metricVal > 0 && (!peakMonth || metricVal > peakMonth.metric_value)) {
      peakMonth = {
        month: m.month,
        metric_value: metricVal,
        total_tokens: m.total_tokens,
        adjusted_cost_usd: m.adjusted_cost_usd,
        list_cost_usd: m.list_cost_usd,
      };
    }
  }

  const activeDays = activeEntries.length;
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
