/**
 * Role: Restrained 3-color OKLCH dark/light calendar palettes for TUI (Top 1 Steel Blue,
 * Top 2 switchable Sage Green / Muted Rose / Soft Teal-Mint, and Neutral Silver for Other;
 * equal-luminance ΔL* <= 0.4 on dark & stipple), supporting transparent-bg stipple `░▒▓█`
 * (default), calm dark solid 1/8th bricks (`L* 13->52`), and flat mode.
 * Excludes calendar layout/footer rendering (stats-calendar-render.ts) and state (stats-state.ts).
 */

import type {
  UsageCalendarBarCell,
  UsageCalendarDayCell,
  UsageCalendarPalette,
  UsageCalendarSnapshot,
  UsageCalendarTheme,
} from "@cchistory/domain";
import { allocateBrickBarCells, allocateBrickColumnSlots } from "@cchistory/live-runtime";
import { bgRgb, fgBgRgb, fgRgb, isColorEnabled } from "./colors.js";

type RgbTuple = readonly [number, number, number];
type SolidRamp = readonly [RgbTuple, RgbTuple, RgbTuple, RgbTuple];
type AnsiRamp = readonly [number, number, number, number];

const BLUE_DARK_SOLID: SolidRamp = [[18, 35, 50], [33, 65, 90], [48, 95, 133], [72, 129, 176]];
const BLUE_LIGHT_SOLID: SolidRamp = [[196, 218, 237], [146, 181, 211], [91, 139, 179], [42, 91, 131]];
const BLUE_DARK_STIPPLE: RgbTuple = [82, 133, 174];
const BLUE_LIGHT_STIPPLE: RgbTuple = [50, 96, 134];
const BLUE_ANSI_DARK: AnsiRamp = [23, 24, 67, 68];
const BLUE_ANSI_LIGHT: AnsiRamp = [153, 110, 67, 24];

const SILVER_DARK_SOLID: SolidRamp = [[34, 34, 34], [61, 61, 61], [92, 92, 92], [124, 124, 124]];
const SILVER_LIGHT_SOLID: SolidRamp = [[215, 215, 215], [176, 176, 176], [134, 134, 134], [89, 89, 89]];
const SILVER_DARK_STIPPLE: RgbTuple = [127, 127, 127];
const SILVER_LIGHT_STIPPLE: RgbTuple = [93, 93, 93];
const SILVER_ANSI_DARK: AnsiRamp = [236, 240, 244, 249];
const SILVER_ANSI_LIGHT: AnsiRamp = [252, 249, 244, 240];

interface CompanionPaletteSpec {
  darkSolid: SolidRamp;
  lightSolid: SolidRamp;
  darkStipple: RgbTuple;
  lightStipple: RgbTuple;
  ansiDark: AnsiRamp;
  ansiLight: AnsiRamp;
}

const COMPANION_PALETTES: Record<UsageCalendarPalette, CompanionPaletteSpec> = {
  sage: {
    darkSolid: [[16, 38, 25], [30, 69, 47], [46, 102, 69], [70, 138, 98]],
    lightSolid: [[194, 221, 203], [144, 186, 159], [91, 146, 112], [40, 99, 66]],
    darkStipple: [80, 140, 103],
    lightStipple: [48, 104, 71],
    ansiDark: [22, 29, 65, 71],
    ansiLight: [151, 108, 65, 29],
  },
  rose: {
    darkSolid: [[52, 27, 28], [92, 49, 53], [135, 73, 78], [178, 104, 109]],
    lightSolid: [[242, 206, 208], [216, 163, 166], [181, 116, 120], [132, 70, 74]],
    darkStipple: [177, 109, 113],
    lightStipple: [136, 75, 80],
    ansiDark: [52, 95, 131, 132],
    ansiLight: [181, 174, 131, 95],
  },
  teal: {
    darkSolid: [[8, 39, 35], [15, 70, 63], [20, 103, 94], [44, 139, 127]],
    lightSolid: [[188, 222, 216], [134, 187, 178], [75, 147, 137], [7, 99, 91]],
    darkStipple: [60, 141, 130],
    lightStipple: [23, 104, 96],
    ansiDark: [23, 30, 66, 72],
    ansiLight: [152, 109, 66, 30],
  },
};

const INTENSITY_DARK_RGB: ReadonlyArray<RgbTuple> = [[84, 90, 100], [16, 38, 25], [30, 69, 47], [46, 102, 69], [70, 138, 98]];
const INTENSITY_LIGHT_RGB: ReadonlyArray<RgbTuple> = [[140, 146, 156], [194, 221, 203], [144, 186, 159], [91, 146, 112], [40, 99, 66]];
const INTENSITY_DARK_256: readonly number[] = [240, 22, 29, 65, 71];
const INTENSITY_LIGHT_256: readonly number[] = [245, 151, 108, 65, 29];

const EIGHTH_LEFT_GLYPHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"] as const;
export const STIPPLE_GLYPHS = ["·", "░", "▒", "▓", "█"] as const;
const PLAIN_CATEGORY_GLYPHS = ["1", "2", "+"] as const;

function dimRgb(c: RgbTuple, theme: UsageCalendarTheme): RgbTuple {
  return theme === "light"
    ? [Math.round(235 - (235 - c[0]) * 0.35), Math.round(235 - (235 - c[1]) * 0.35), Math.round(235 - (235 - c[2]) * 0.35)]
    : [Math.round(c[0] * 0.42), Math.round(c[1] * 0.42), Math.round(c[2] * 0.42)];
}

function solidColor(
  slot: number,
  shadeIdx: number,
  theme: UsageCalendarTheme,
  palette: UsageCalendarPalette,
  dimmed: boolean,
): { rgb: RgbTuple; ansi256: number } {
  const s = Math.min(2, Math.max(0, slot));
  const l = Math.min(3, Math.max(0, shadeIdx));
  const comp = COMPANION_PALETTES[palette];
  const rgbRamp =
    s === 0
      ? theme === "light" ? BLUE_LIGHT_SOLID : BLUE_DARK_SOLID
      : s === 1
        ? theme === "light" ? comp.lightSolid : comp.darkSolid
        : theme === "light" ? SILVER_LIGHT_SOLID : SILVER_DARK_SOLID;
  const ansiRamp =
    s === 0
      ? theme === "light" ? BLUE_ANSI_LIGHT : BLUE_ANSI_DARK
      : s === 1
        ? theme === "light" ? comp.ansiLight : comp.ansiDark
        : theme === "light" ? SILVER_ANSI_LIGHT : SILVER_ANSI_DARK;
  const base = rgbRamp[l]!;
  return { rgb: dimmed ? dimRgb(base, theme) : base, ansi256: dimmed ? 239 : ansiRamp[l]! };
}

function stippleColor(
  slot: number,
  theme: UsageCalendarTheme,
  palette: UsageCalendarPalette,
  dimmed: boolean,
): { rgb: RgbTuple; ansi256: number } {
  const s = Math.min(2, Math.max(0, slot));
  const comp = COMPANION_PALETTES[palette];
  const base =
    s === 0
      ? theme === "light" ? BLUE_LIGHT_STIPPLE : BLUE_DARK_STIPPLE
      : s === 1
        ? theme === "light" ? comp.lightStipple : comp.darkStipple
        : theme === "light" ? SILVER_LIGHT_STIPPLE : SILVER_DARK_STIPPLE;
  const ansiRamp =
    s === 0
      ? theme === "light" ? BLUE_ANSI_LIGHT : BLUE_ANSI_DARK
      : s === 1
        ? theme === "light" ? comp.ansiLight : comp.ansiDark
        : theme === "light" ? SILVER_ANSI_LIGHT : SILVER_ANSI_DARK;
  return { rgb: dimmed ? dimRgb(base, theme) : base, ansi256: dimmed ? 239 : ansiRamp[3]! };
}

function fgBg(fg: { rgb: RgbTuple; ansi256: number }, bg: { rgb: RgbTuple; ansi256: number }, text: string): string {
  return fgBgRgb(fg.rgb[0], fg.rgb[1], fg.rgb[2], fg.ansi256, bg.rgb[0], bg.rgb[1], bg.rgb[2], bg.ansi256, text);
}

export function emptyDots(width: number, theme: UsageCalendarTheme): string {
  const dots = "·".repeat(width);
  if (!isColorEnabled()) return dots;
  return theme === "light" ? fgRgb(165, 170, 178, 248, dots) : fgRgb(76, 82, 92, 239, dots);
}

export function colorCategorySwatch(
  slot: number,
  text: string,
  shadeIdx: number,
  theme: UsageCalendarTheme,
  useStippleTone = false,
  dimmed = false,
  palette: UsageCalendarPalette = "sage",
): string {
  if (slot < 0) return emptyDots(text.length, theme);
  const clamped = Math.min(2, Math.max(0, slot));
  if (!isColorEnabled()) return useStippleTone ? text : (PLAIN_CATEGORY_GLYPHS[clamped] ?? "+");
  const c = useStippleTone
    ? stippleColor(clamped, theme, palette, dimmed)
    : solidColor(clamped, shadeIdx, theme, palette, dimmed);
  return fgRgb(c.rgb[0], c.rgb[1], c.rgb[2], c.ansi256, text);
}

export function colorIntensitySwatch(level: number, text: string, theme: UsageCalendarTheme, dimmed = false): string {
  if (level <= 0) return emptyDots(text.length, theme);
  const clamped = Math.min(4, Math.max(1, level));
  if (!isColorEnabled()) return STIPPLE_GLYPHS[clamped]!.repeat(text.length);
  const base = (theme === "light" ? INTENSITY_LIGHT_RGB : INTENSITY_DARK_RGB)[clamped]!;
  const c = dimmed ? dimRgb(base, theme) : base;
  const a256 = dimmed ? 239 : (theme === "light" ? INTENSITY_LIGHT_256 : INTENSITY_DARK_256)[clamped]!;
  return fgRgb(c[0], c[1], c[2], a256, text);
}

export function renderTuiBarBrick(
  cell: UsageCalendarDayCell,
  calendar: UsageCalendarSnapshot,
  brickWidth: number,
  theme: UsageCalendarTheme,
  dimmed: boolean,
  palette: UsageCalendarPalette = "sage",
): string {
  if (cell.intensity_level === 0) return emptyDots(brickWidth, theme);
  const colorOn = isColorEnabled();
  const level = cell.intensity_level;

  if (calendar.color_by === "intensity") {
    if (!colorOn) return STIPPLE_GLYPHS[level]!.repeat(brickWidth);
    const base = (theme === "light" ? INTENSITY_LIGHT_RGB : INTENSITY_DARK_RGB)[level]!;
    const c = dimmed ? dimRgb(base, theme) : base;
    const a256 = dimmed ? 239 : (theme === "light" ? INTENSITY_LIGHT_256 : INTENSITY_DARK_256)[level]!;
    return bgRgb(c[0], c[1], c[2], a256, " ".repeat(brickWidth));
  }

  if (calendar.fill_mode === "stipple") {
    const glyph = STIPPLE_GLYPHS[dimmed ? 1 : level]!;
    const colSlots = allocateBrickColumnSlots(cell.top_categories, brickWidth);
    let out = "";
    for (const slot of colSlots) {
      if (slot < 0) {
        out += emptyDots(1, theme);
      } else if (!colorOn) {
        out += glyph;
      } else {
        const c = stippleColor(slot, theme, palette, dimmed);
        out += fgRgb(c.rgb[0], c.rgb[1], c.rgb[2], c.ansi256, glyph);
      }
    }
    return out;
  }

  const shadeIdx = dimmed ? 0 : calendar.fill_mode === "full" ? 2 : Math.max(0, Math.min(3, level - 1));
  const barCells: UsageCalendarBarCell[] = allocateBrickBarCells(cell.top_categories, brickWidth);
  let out = "";
  for (const seg of barCells) {
    if (seg.left_slot < 0) {
      out += emptyDots(1, theme);
    } else if (!colorOn) {
      const dom = seg.left_eighths >= 4 || seg.right_slot < 0 ? seg.left_slot : seg.right_slot;
      out += PLAIN_CATEGORY_GLYPHS[Math.min(PLAIN_CATEGORY_GLYPHS.length - 1, Math.max(0, dom))] ?? "+";
    } else if (seg.left_eighths >= 8 || seg.right_slot < 0) {
      const c = solidColor(seg.left_slot, shadeIdx, theme, palette, dimmed);
      out += bgRgb(c.rgb[0], c.rgb[1], c.rgb[2], c.ansi256, " ");
    } else {
      const l = solidColor(seg.left_slot, shadeIdx, theme, palette, dimmed);
      const r = solidColor(seg.right_slot, shadeIdx, theme, palette, dimmed);
      const glyph = EIGHTH_LEFT_GLYPHS[Math.min(7, Math.max(1, seg.left_eighths))]!;
      out += fgBg(l, r, glyph);
    }
  }
  return out;
}
