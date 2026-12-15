/**
 * Role: Pure category palette assignment and 2x2 largest-remainder micro-treemap quadrant
 * allocation for the canonical usage calendar.
 * Excludes window bounds, streaks/highlights (usage-calendar.ts), and ANSI rendering.
 */

import { observedCalls } from "./usage-precision.js";
import type {
  UsageCalendarBarCell,
  UsageCalendarCategoryLegendItem,
  UsageCalendarColorBy,
  UsageCalendarDayCell,
  UsageCalendarFillMode,
  UsageCalendarMetric,
} from "@cchistory/domain";
import { UNASSIGNED_PROJECT_KEY, formatExecutionRoleLabel, type UsageAggregationRow } from "./usage.js";
import type { createEmptyCostBreakdown } from "./usage-pricing.js";

export const CALENDAR_TOP_CATEGORY_SLOTS = 2;
export const CALENDAR_OTHER_COLOR_SLOT = 2;

export interface CategoryTotals {
  label: string;
  value: number;
  tokens: number;
  adjUsd: number;
  listUsd: number;
  calls: number;
}

export interface DayAccumulator {
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  listCostUsd: number;
  adjustedCostUsd: number;
  callCount: number;
  turnIds: Set<string>;
  mainMetric: number;
  totalMetric: number;
  byCategory: Map<string, CategoryTotals>;
}

const MIX_CATEGORIES: ReadonlyArray<{ key: string; label: string; slot: number }> = [
  { key: "input", label: "Input", slot: 0 },
  { key: "output", label: "Output", slot: 1 },
  { key: "cache", label: "Cache", slot: 2 },
];

const ROLE_SLOTS: Readonly<Record<string, { label: string; slot: number }>> = {
  main: { label: "Main", slot: 0 },
  subagent: { label: "Subagent", slot: 1 },
  custom_agent: { label: "Custom Agent", slot: 2 },
};

export function resolveRowCategory(
  row: UsageAggregationRow,
  colorBy: Exclude<UsageCalendarColorBy, "mix" | "intensity">,
): { key: string; label: string } {
  switch (colorBy) {
    case "source":
      return { key: row.source_id, label: shortSourceLabel(row.source_label, row.source_platform) };
    case "model":
      return { key: row.model, label: row.model };
    case "project":
      return { key: row.project_id ?? UNASSIGNED_PROJECT_KEY, label: row.project_label };
    case "host":
      return { key: row.host_id, label: row.host_id };
    case "role":
      return { key: row.execution_role, label: formatExecutionRoleLabel(row.execution_role) };
  }
}

function shortSourceLabel(label: string, platform: string): string {
  const match = /\(([^)]+)\)\s*$/u.exec(label);
  if (match?.[1]) return match[1];
  return label.trim() || platform;
}

export function addCategoryContribution(
  map: Map<string, CategoryTotals>,
  key: string,
  label: string,
  value: number,
  tokens: number,
  adjUsd: number,
  listUsd: number,
  calls: number,
): void {
  const existing = map.get(key);
  if (existing) {
    existing.value += value;
    existing.tokens += tokens;
    existing.adjUsd += adjUsd;
    existing.listUsd += listUsd;
    existing.calls += calls;
  } else {
    map.set(key, { label, value, tokens, adjUsd, listUsd, calls });
  }
}

export function addMixCategoryContributions(
  dayCats: Map<string, CategoryTotals>,
  globalCats: Map<string, CategoryTotals>,
  row: UsageAggregationRow,
  cost: ReturnType<typeof createEmptyCostBreakdown>,
  metric: UsageCalendarMetric,
): void {
  const parts: Array<{ key: string; label: string; tokens: number; adjUsd: number; listUsd: number }> = [
    { key: "input", label: "Input", tokens: row.input_tokens, adjUsd: cost.input_adjusted_cost_usd, listUsd: cost.input_list_cost_usd },
    {
      key: "output",
      label: "Output",
      tokens: row.non_reasoning_output_tokens + row.reasoning_for_billing_tokens,
      adjUsd: cost.output_adjusted_cost_usd + cost.reasoning_adjusted_cost_usd,
      listUsd: cost.output_list_cost_usd + cost.reasoning_list_cost_usd,
    },
    {
      key: "cache",
      label: "Cache",
      tokens: row.cache_read_input_tokens + row.cache_creation_input_tokens,
      adjUsd: cost.cache_read_adjusted_cost_usd + cost.cache_write_adjusted_cost_usd,
      listUsd: cost.cache_read_list_cost_usd + cost.cache_write_list_cost_usd,
    },
  ];
  const totalPartTok = parts.reduce((sum, p) => sum + p.tokens, 0);
  for (const part of parts) {
    const val =
      metric === "adjusted_cost"
        ? part.adjUsd
        : metric === "list_cost"
          ? part.listUsd
          : metric === "tokens"
            ? part.tokens
            : totalPartTok > 0
              ? observedCalls(row) * part.tokens / totalPartTok
              : 0;
    if (val <= 0 && part.tokens <= 0) continue;
    addCategoryContribution(dayCats, part.key, part.label, val, part.tokens, part.adjUsd, part.listUsd, 0);
    addCategoryContribution(globalCats, part.key, part.label, val, part.tokens, part.adjUsd, part.listUsd, 0);
  }
}

export function buildCategoryPalette(
  colorBy: UsageCalendarColorBy,
  globalCategories: ReadonlyMap<string, CategoryTotals>,
): {
  legend: UsageCalendarCategoryLegendItem[];
  slotByKey: Map<string, number>;
  labelBySlot: Map<number, string>;
} {
  const slotByKey = new Map<string, number>();
  const labelBySlot = new Map<number, string>();
  if (colorBy === "intensity") {
    return { legend: [], slotByKey, labelBySlot };
  }

  let totalValue = 0;
  for (const item of globalCategories.values()) totalValue += item.value;

  if (colorBy === "mix") {
    const legend: UsageCalendarCategoryLegendItem[] = [];
    for (const fixed of MIX_CATEGORIES) {
      slotByKey.set(fixed.key, fixed.slot);
      labelBySlot.set(fixed.slot, fixed.label);
      const stats = globalCategories.get(fixed.key);
      if (!stats || (stats.value <= 0 && stats.tokens <= 0)) continue;
      legend.push({
        key: fixed.key,
        label: fixed.label,
        color_slot: fixed.slot,
        is_other: false,
        value: stats.value,
        share: totalValue > 0 ? stats.value / totalValue : 0,
        total_tokens: stats.tokens,
        adjusted_cost_usd: stats.adjUsd,
        list_cost_usd: stats.listUsd,
        call_count: stats.calls,
      });
    }
    return { legend, slotByKey, labelBySlot };
  }

  if (colorBy === "role") {
    const legend: UsageCalendarCategoryLegendItem[] = [];
    for (const [roleKey, meta] of Object.entries(ROLE_SLOTS)) {
      slotByKey.set(roleKey, meta.slot);
      labelBySlot.set(meta.slot, meta.label);
      const stats = globalCategories.get(roleKey);
      if (!stats || (stats.value <= 0 && stats.tokens <= 0)) continue;
      legend.push({
        key: roleKey,
        label: meta.label,
        color_slot: meta.slot,
        is_other: false,
        value: stats.value,
        share: totalValue > 0 ? stats.value / totalValue : 0,
        total_tokens: stats.tokens,
        adjusted_cost_usd: stats.adjUsd,
        list_cost_usd: stats.listUsd,
        call_count: stats.calls,
      });
    }
    return { legend, slotByKey, labelBySlot };
  }

  const sorted = [...globalCategories.entries()].sort(
    (a, b) => b[1].value - a[1].value || b[1].tokens - a[1].tokens || a[1].label.localeCompare(b[1].label),
  );
  const legend: UsageCalendarCategoryLegendItem[] = [];
  const topEntries = sorted.slice(0, CALENDAR_TOP_CATEGORY_SLOTS);
  const tailEntries = sorted.slice(CALENDAR_TOP_CATEGORY_SLOTS);

  for (let idx = 0; idx < topEntries.length; idx += 1) {
    const [key, stats] = topEntries[idx]!;
    slotByKey.set(key, idx);
    labelBySlot.set(idx, stats.label);
    legend.push({
      key,
      label: stats.label,
      color_slot: idx,
      is_other: false,
      value: stats.value,
      share: totalValue > 0 ? stats.value / totalValue : 0,
      total_tokens: stats.tokens,
      adjusted_cost_usd: stats.adjUsd,
      list_cost_usd: stats.listUsd,
      call_count: stats.calls,
    });
  }

  if (tailEntries.length > 0) {
    let tailVal = 0;
    let tailTok = 0;
    let tailAdj = 0;
    let tailList = 0;
    let tailCalls = 0;
    for (const [key, stats] of tailEntries) {
      slotByKey.set(key, CALENDAR_OTHER_COLOR_SLOT);
      tailVal += stats.value;
      tailTok += stats.tokens;
      tailAdj += stats.adjUsd;
      tailList += stats.listUsd;
      tailCalls += stats.calls;
    }
    labelBySlot.set(CALENDAR_OTHER_COLOR_SLOT, "other");
    legend.push({
      key: "__other__",
      label: `other (${tailEntries.length})`,
      color_slot: CALENDAR_OTHER_COLOR_SLOT,
      is_other: true,
      value: tailVal,
      share: totalValue > 0 ? tailVal / totalValue : 0,
      total_tokens: tailTok,
      adjusted_cost_usd: tailAdj,
      list_cost_usd: tailList,
      call_count: tailCalls,
    });
  }

  return { legend, slotByKey, labelBySlot };
}

export function allocateDayQuadrants(params: {
  inRange: boolean;
  acc: DayAccumulator | undefined;
  colorBy: UsageCalendarColorBy;
  fillMode: UsageCalendarFillMode;
  intensityLevel: 0 | 1 | 2 | 3 | 4;
  slotByKey: ReadonlyMap<string, number>;
  labelBySlot: ReadonlyMap<number, string>;
}): {
  quadrants: [number, number, number, number];
  topCategories: UsageCalendarDayCell["top_categories"];
} {
  const { inRange, acc, colorBy, fillMode, intensityLevel, slotByKey, labelBySlot } = params;
  if (!inRange || !acc || intensityLevel === 0) {
    return { quadrants: [-1, -1, -1, -1], topCategories: [] };
  }

  if (colorBy === "intensity") {
    return {
      quadrants: [intensityLevel, intensityLevel, intensityLevel, intensityLevel],
      topCategories: [],
    };
  }

  const bySlot = new Map<number, { key: string; label: string; value: number }>();
  let dayCatTotal = 0;
  for (const [key, entry] of acc.byCategory.entries()) {
    if (entry.value <= 0) continue;
    const slot = slotByKey.get(key) ?? CALENDAR_OTHER_COLOR_SLOT;
    const slotLabel = slot === CALENDAR_OTHER_COLOR_SLOT ? "other" : labelBySlot.get(slot) ?? entry.label;
    const existing = bySlot.get(slot);
    if (existing) {
      existing.value += entry.value;
    } else {
      bySlot.set(slot, {
        key: slot === CALENDAR_OTHER_COLOR_SLOT ? "__other__" : key,
        label: slotLabel,
        value: entry.value,
      });
    }
    dayCatTotal += entry.value;
  }

  const slices = [...bySlot.entries()]
    .map(([slot, info]) => ({
      key: info.key,
      label: info.label,
      color_slot: slot,
      value: info.value,
      share: dayCatTotal > 0 ? info.value / dayCatTotal : 0,
    }))
    .sort((a, b) => b.value - a.value || a.color_slot - b.color_slot);

  if (slices.length === 0) {
    return { quadrants: [-1, -1, -1, -1], topCategories: [] };
  }

  const slotsToFill = fillMode === "full" ? 4 : intensityLevel;
  const allocated = allocateLargestRemainder(
    slices.map((s) => s.value),
    slotsToFill,
  );

  const filledColors: number[] = [];
  for (let i = 0; i < slices.length; i += 1) {
    const count = allocated[i] ?? 0;
    for (let c = 0; c < count; c += 1) {
      filledColors.push(slices[i]!.color_slot);
    }
  }

  // Place colors in column-major order [TL(0), BL(2), TR(1), BR(3)] so a 50% category forms a
  // contiguous left-half vertical rectangle instead of splitting across top/bottom rows.
  const quadrants: [number, number, number, number] = [-1, -1, -1, -1];
  const placementOrder = [0, 2, 1, 3] as const;
  for (let i = 0; i < filledColors.length && i < 4; i += 1) {
    quadrants[placementOrder[i]!] = filledColors[i]!;
  }

  return {
    quadrants,
    topCategories: slices,
  };
}

/**
 * Partition a day's ordered category slices into `columns` terminal character cells using 1/8th
 * horizontal sub-units (`columns * 8` total units). Each cell carries at most 2 color channels
 * (`left_slot` foreground + `right_slot` background), preserving exact left-to-right ordering.
 */
export function allocateBrickBarCells(
  slices: ReadonlyArray<{ color_slot: number; value: number }>,
  columns: number,
): UsageCalendarBarCell[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const emptyCell = (): UsageCalendarBarCell => ({ left_slot: -1, left_eighths: 8, right_slot: -1 });
  const positive = slices.filter((s) => s.value > 0 && s.color_slot >= 0);
  if (positive.length === 0) {
    return Array.from({ length: safeCols }, emptyCell);
  }

  const totalEighths = safeCols * 8;
  const counts = allocateLargestRemainder(
    positive.map((s) => s.value),
    totalEighths,
  );
  const runs: Array<{ slot: number; start: number; end: number }> = [];
  let cursor = 0;
  for (let i = 0; i < positive.length; i += 1) {
    const len = counts[i] ?? 0;
    if (len <= 0) continue;
    runs.push({ slot: positive[i]!.color_slot, start: cursor, end: cursor + len });
    cursor += len;
  }
  if (runs.length === 0) {
    return Array.from({ length: safeCols }, emptyCell);
  }

  const cells: UsageCalendarBarCell[] = [];
  for (let col = 0; col < safeCols; col += 1) {
    const cellStart = col * 8;
    const cellEnd = cellStart + 8;
    const overlaps: Array<{ slot: number; len: number; order: number }> = [];
    for (let rIdx = 0; rIdx < runs.length; rIdx += 1) {
      const run = runs[rIdx]!;
      const lo = Math.max(cellStart, run.start);
      const hi = Math.min(cellEnd, run.end);
      if (hi > lo) {
        overlaps.push({ slot: run.slot, len: hi - lo, order: rIdx });
      }
    }
    if (overlaps.length === 0) {
      cells.push(emptyCell());
    } else if (overlaps.length === 1) {
      cells.push({ left_slot: overlaps[0]!.slot, left_eighths: 8, right_slot: -1 });
    } else if (overlaps.length === 2) {
      cells.push({
        left_slot: overlaps[0]!.slot,
        left_eighths: overlaps[0]!.len,
        right_slot: overlaps[1]!.slot,
      });
    } else {
      // ANSI cells hold at most 2 colors (fg + bg): retain the 2 largest overlaps in original order.
      const topTwo = [...overlaps]
        .sort((a, b) => b.len - a.len || a.order - b.order)
        .slice(0, 2)
        .sort((a, b) => a.order - b.order);
      const left = topTwo[0]!;
      const right = topTwo[1]!;
      const leftEighths = Math.max(1, Math.min(7, Math.round((left.len / (left.len + right.len)) * 8)));
      cells.push({ left_slot: left.slot, left_eighths: leftEighths, right_slot: right.slot });
    }
  }
  return cells;
}

/**
 * Allocate `columns` discrete per-column category color slots for transparent stipple (`░▒▓█`)
 * bricks where each column holds one foreground hue.
 */
export function allocateBrickColumnSlots(
  slices: ReadonlyArray<{ color_slot: number; value: number }>,
  columns: number,
): number[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const positive = slices.filter((s) => s.value > 0 && s.color_slot >= 0);
  if (positive.length === 0) return new Array<number>(safeCols).fill(-1);
  const counts = allocateLargestRemainder(
    positive.map((s) => s.value),
    safeCols,
  );
  const out: number[] = [];
  for (let i = 0; i < positive.length; i += 1) {
    const n = counts[i] ?? 0;
    for (let k = 0; k < n; k += 1) out.push(positive[i]!.color_slot);
  }
  while (out.length < safeCols) out.push(positive[0]!.color_slot);
  return out.slice(0, safeCols);
}

export function allocateLargestRemainder(weights: readonly number[], totalSlots: number): number[] {
  const n = weights.length;
  if (n === 0 || totalSlots <= 0) return [];
  const totalWeight = weights.reduce((sum, w) => sum + Math.max(0, w), 0);
  if (totalWeight <= 0) {
    const fallback = new Array<number>(n).fill(0);
    fallback[0] = totalSlots;
    return fallback;
  }
  const exact = weights.map((w) => (Math.max(0, w) / totalWeight) * totalSlots);
  const floors = exact.map((v) => Math.floor(v));
  let assigned = floors.reduce((sum, v) => sum + v, 0);
  const remainders = exact
    .map((v, idx) => ({ idx, rem: v - floors[idx]!, weight: weights[idx]! }))
    .sort((a, b) => b.rem - a.rem || b.weight - a.weight || a.idx - b.idx);
  let ptr = 0;
  while (assigned < totalSlots && ptr < remainders.length) {
    floors[remainders[ptr]!.idx]! += 1;
    assigned += 1;
    ptr += 1;
  }
  return floors;
}
