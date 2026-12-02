/**
 * Role: Pure domain contracts for the calendar micro-treemap heatmap projection
 * (centered Mon-Sun brick grid capped at 1 year, category allocation, and annual highlights).
 * Excludes aggregation math (canonical) and ANSI/TUI layout (lite-cli / lite-tui).
 */

export type UsageCalendarColorBy =
  | "source"
  | "model"
  | "project"
  | "host"
  | "role"
  | "mix"
  | "intensity";

export type UsageCalendarMetric = "adjusted_cost" | "tokens" | "list_cost" | "calls";

/**
 * - "stipple" (default): transparent-bg Unicode stipple density `░▒▓█` at one calm luminance (A)
 * - "scaled": calm low-glare 1/8th solid bricks shaded by 4-level OKLCH volume (D)
 * - "full": uniform calm equal-luminance 1/8th bricks (pure category share)
 */
export type UsageCalendarFillMode = "stipple" | "scaled" | "full";

export type UsageCalendarTheme = "dark" | "light";

/**
 * Restrained 3-color calendar palette pair (Top 1 Steel Blue + Slot 1 companion + Neutral Silver Other):
 * - "sage" (default): Steel Blue + Sage Green + Neutral Silver
 * - "rose": Steel Blue + Muted Rose + Neutral Silver
 * - "teal": Steel Blue + Soft Teal-Mint + Neutral Silver
 */
export type UsageCalendarPalette = "sage" | "rose" | "teal";

export interface UsageCalendarBarCell {
  /** Primary left color slot (0..1 top categories, 2 neutral white other, -1 empty). */
  left_slot: number;
  /** Eighths of the character cell filled by left_slot (1..8). When 8, right_slot is -1. */
  left_eighths: number;
  /** Secondary right color slot for the remaining (8 - left_eighths) eighths, or -1 when solid. */
  right_slot: number;
}

export interface UsageCalendarCategoryLegendItem {
  key: string;
  label: string;
  /** Stable color slot index: 0..1 for Top 2 categories, 2 for neutral white "other". */
  color_slot: number;
  is_other: boolean;
  value: number;
  share: number;
  total_tokens: number;
  adjusted_cost_usd: number;
  list_cost_usd: number;
  call_count: number;
}

export interface UsageCalendarDayCategorySlice {
  key: string;
  label: string;
  color_slot: number;
  value: number;
  share: number;
}

export interface UsageCalendarDayCell {
  /** Local YYYY-MM-DD in the selected timezone. */
  date: string;
  /** True when inside [start_date, end_date]; false for Mon-Sun leading/trailing padding cells. */
  in_range: boolean;
  /** 0 = Mon .. 6 = Sun. */
  weekday: number;
  /** 0 .. week_count - 1. */
  week_index: number;
  total_tokens: number;
  list_cost_usd: number;
  adjusted_cost_usd: number;
  call_count: number;
  turn_count: number;
  cache_hit_ratio: number | null;
  main_share: number | null;
  metric_value: number;
  /** 0 for zero/out-of-range; 1..4 quantile bucket across non-zero days. */
  intensity_level: 0 | 1 | 2 | 3 | 4;
  /**
   * 2x2 micro-treemap quadrant color slots in [TL, TR, BL, BR] order.
   * -1 denotes an unfilled background sub-tile; 0..6 indexes into categories (or 1..4 intensity levels).
   */
  quadrants: [number, number, number, number];
  /** Top category contributors on this day, descending by metric value. */
  top_categories: UsageCalendarDayCategorySlice[];
}

export interface UsageCalendarMonthSpan {
  /** YYYY-MM. */
  month: string;
  /** Short month display name (e.g. "Jan"). */
  label: string;
  /** First week column in the grid where this month appears (or begins). */
  start_week_index: number;
  total_tokens: number;
  adjusted_cost_usd: number;
  list_cost_usd: number;
  call_count: number;
  active_days: number;
}

export interface UsageCalendarPeakDay {
  date: string;
  metric_value: number;
  total_tokens: number;
  adjusted_cost_usd: number;
  list_cost_usd: number;
  call_count: number;
}

export interface UsageCalendarPeakMonth {
  month: string;
  metric_value: number;
  total_tokens: number;
  adjusted_cost_usd: number;
  list_cost_usd: number;
}

export interface UsageCalendarHighlights {
  total_days: number;
  active_days: number;
  active_ratio: number;
  longest_streak_days: number;
  longest_streak_start?: string;
  longest_streak_end?: string;
  current_streak_days: number;
  peak_day?: UsageCalendarPeakDay;
  peak_month?: UsageCalendarPeakMonth;
  avg_per_active_day_tokens: number;
  avg_per_active_day_cost_usd: number;
  avg_per_calendar_day_tokens: number;
  avg_per_calendar_day_cost_usd: number;
}

export interface UsageCalendarSnapshot {
  generated_at: string;
  timezone: string;
  /** Inclusive YYYY-MM-DD start of the rendered wall (clamped to <= 366 days). */
  start_date: string;
  /** Inclusive YYYY-MM-DD end of the rendered wall. */
  end_date: string;
  /** Earliest day present across the underlying filtered rows (before window clamp). */
  data_min_date?: string;
  /** Latest day present across the underlying filtered rows (before window clamp). */
  data_max_date?: string;
  /** True when the requested or unfiltered span exceeded 366 days and was clamped to 1 year. */
  clamped_to_max_year: boolean;
  metric: UsageCalendarMetric;
  color_by: UsageCalendarColorBy;
  fill_mode: UsageCalendarFillMode;
  /** Non-zero quantile thresholds [p25, p50, p75] separating levels 1/2/3/4. */
  thresholds: [number, number, number];
  week_count: number;
  categories: UsageCalendarCategoryLegendItem[];
  months: UsageCalendarMonthSpan[];
  /** Dense Mon-Sun grid ordered by week_index * 7 + weekday (length = week_count * 7). */
  days: UsageCalendarDayCell[];
  highlights: UsageCalendarHighlights;
}
