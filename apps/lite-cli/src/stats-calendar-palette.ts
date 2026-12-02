/**
 * Role: Restrained 3-color OKLCH dark/light calendar palettes for CLI (Top 1 Steel Blue,
 * Top 2 switchable Sage Green / Muted Rose / Soft Teal-Mint, and Neutral Silver for Other;
 * equal-luminance ΔL* <= 0.4 on dark & stipple), supporting transparent-bg stipple `░▒▓█`
 * (default), calm dark solid 1/8th bricks (`L* 13->52`), TrueColor detection, and flat mode.
 * Excludes CLI layout/report formatting (stats-calendar-render.ts) and usage math (canonical).
 */

import type {
  UsageCalendarBarCell,
  UsageCalendarDayCell,
  UsageCalendarPalette,
  UsageCalendarSnapshot,
  UsageCalendarTheme,
} from "@cchistory/domain";
import { allocateBrickBarCells, allocateBrickColumnSlots } from "@cchistory/live-runtime";

export type RgbTuple = readonly [number, number, number];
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

/**
 * Equal-luminance Slot 1 companions paired with Steel Blue (Slot 0) and Neutral Silver (Slot 2).
 * Dark solid L*: ~13.2 / ~26.0 / ~38.8 / ~52.2 (ΔL* <= 0.4).
 * Dark stipple L*: ~53.4 (ΔL* <= 0.4); Light stipple L*: ~39.4 (ΔL* <= 0.4).
 */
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
export const CLI_STIPPLE_GLYPHS = ["·", "░", "▒", "▓", "█"] as const;
export const PLAIN_CATEGORY_GLYPHS = ["1", "2", "+"] as const;

export function detectCliTrueColor(override?: boolean): boolean {
  if (override !== undefined) return override;
  const ct = (process.env.COLORTERM ?? "").toLowerCase();
  if (ct === "truecolor" || ct === "24bit") return true;
  const termProgram = (process.env.TERM_PROGRAM ?? "").toLowerCase();
  if (
    termProgram === "iterm.app" ||
    termProgram === "wezterm" ||
    termProgram === "ghostty" ||
    termProgram === "vscode" ||
    termProgram === "warpterminal" ||
    termProgram === "hyper" ||
    termProgram === "rio" ||
    termProgram === "alacritty" ||
    termProgram === "kitty"
  ) {
    return true;
  }
  const term = (process.env.TERM ?? "").toLowerCase();
  if (
    term.includes("direct") ||
    term.includes("kitty") ||
    term.includes("ghostty") ||
    term.includes("alacritty") ||
    term.includes("wezterm")
  ) {
    return true;
  }
  const stdoutStream = process.stdout as NodeJS.WriteStream | undefined;
  if (typeof stdoutStream?.getColorDepth === "function") {
    try {
      if (stdoutStream.getColorDepth() >= 24) return true;
    } catch {
      // Ignore non-TTY errors.
    }
  }
  return false;
}

function fgColor(rgb: RgbTuple, ansi256: number, useColor: boolean, trueColor: boolean, text: string): string {
  if (!useColor) return text;
  if (trueColor) return `\u001b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\u001b[39m`;
  return `\u001b[38;5;${ansi256}m${text}\u001b[39m`;
}

function bgColor(rgb: RgbTuple, ansi256: number, useColor: boolean, trueColor: boolean, text: string): string {
  if (!useColor) return text;
  if (trueColor) return `\u001b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\u001b[49m`;
  return `\u001b[48;5;${ansi256}m${text}\u001b[49m`;
}

function fgBgColor(
  fgRgb: RgbTuple,
  fg256: number,
  bgRgb: RgbTuple,
  bg256: number,
  useColor: boolean,
  trueColor: boolean,
  text: string,
): string {
  if (!useColor) return text;
  if (trueColor) {
    return `\u001b[38;2;${fgRgb[0]};${fgRgb[1]};${fgRgb[2]};48;2;${bgRgb[0]};${bgRgb[1]};${bgRgb[2]}m${text}\u001b[39;49m`;
  }
  return `\u001b[38;5;${fg256};48;5;${bg256}m${text}\u001b[39;49m`;
}

function solidColor(
  slot: number,
  shadeIdx: number,
  theme: UsageCalendarTheme,
  palette: UsageCalendarPalette,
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
  return { rgb: rgbRamp[l]!, ansi256: ansiRamp[l]! };
}

function stippleColor(
  slot: number,
  theme: UsageCalendarTheme,
  palette: UsageCalendarPalette,
): { rgb: RgbTuple; ansi256: number } {
  const s = Math.min(2, Math.max(0, slot));
  const comp = COMPANION_PALETTES[palette];
  const rgb =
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
  return { rgb, ansi256: ansiRamp[3]! };
}

export function cliEmptyDots(width: number, theme: UsageCalendarTheme, useColor: boolean, trueColor: boolean): string {
  const dots = "·".repeat(width);
  if (!useColor) return dots;
  return theme === "light"
    ? fgColor([165, 170, 178], 248, true, trueColor, dots)
    : fgColor([76, 82, 92], 239, true, trueColor, dots);
}

export function cliStyleCategoryTile(
  slot: number,
  char: string,
  shadeIdx: number,
  theme: UsageCalendarTheme,
  useColor: boolean,
  trueColor: boolean,
  useStippleTone = false,
  palette: UsageCalendarPalette = "sage",
): string {
  if (slot < 0) return cliEmptyDots(char.length, theme, useColor, trueColor);
  const clamped = Math.min(2, Math.max(0, slot));
  if (!useColor) return useStippleTone ? char : (PLAIN_CATEGORY_GLYPHS[clamped] ?? "+");
  const c = useStippleTone ? stippleColor(clamped, theme, palette) : solidColor(clamped, shadeIdx, theme, palette);
  return fgColor(c.rgb, c.ansi256, true, trueColor, char);
}

export function cliStyleIntensityTile(
  level: number,
  char: string,
  theme: UsageCalendarTheme,
  useColor: boolean,
  trueColor: boolean,
): string {
  if (level <= 0) return cliEmptyDots(char.length, theme, useColor, trueColor);
  const clamped = Math.min(4, Math.max(1, level));
  if (!useColor) return CLI_STIPPLE_GLYPHS[clamped]!.repeat(char.length);
  const rgb = (theme === "light" ? INTENSITY_LIGHT_RGB : INTENSITY_DARK_RGB)[clamped]!;
  const a256 = (theme === "light" ? INTENSITY_LIGHT_256 : INTENSITY_DARK_256)[clamped]!;
  return fgColor(rgb, a256, true, trueColor, char);
}

export function renderCliBarBrick(
  cell: UsageCalendarDayCell,
  calendar: UsageCalendarSnapshot,
  brickWidth: number,
  theme: UsageCalendarTheme,
  useColor: boolean,
  trueColor: boolean,
  palette: UsageCalendarPalette = "sage",
): string {
  if (cell.intensity_level === 0) return cliEmptyDots(brickWidth, theme, useColor, trueColor);
  const level = cell.intensity_level;

  if (calendar.color_by === "intensity") {
    if (!useColor) return CLI_STIPPLE_GLYPHS[level]!.repeat(brickWidth);
    const rgb = (theme === "light" ? INTENSITY_LIGHT_RGB : INTENSITY_DARK_RGB)[level]!;
    const a256 = (theme === "light" ? INTENSITY_LIGHT_256 : INTENSITY_DARK_256)[level]!;
    return bgColor(rgb, a256, true, trueColor, " ".repeat(brickWidth));
  }

  if (calendar.fill_mode === "stipple") {
    const glyph = CLI_STIPPLE_GLYPHS[level]!;
    const colSlots = allocateBrickColumnSlots(cell.top_categories, brickWidth);
    let out = "";
    for (const slot of colSlots) {
      if (slot < 0) {
        out += cliEmptyDots(1, theme, useColor, trueColor);
      } else if (!useColor) {
        out += glyph;
      } else {
        const c = stippleColor(slot, theme, palette);
        out += fgColor(c.rgb, c.ansi256, true, trueColor, glyph);
      }
    }
    return out;
  }

  const shadeIdx = calendar.fill_mode === "full" ? 2 : Math.max(0, Math.min(3, level - 1));
  const barCells: UsageCalendarBarCell[] = allocateBrickBarCells(cell.top_categories, brickWidth);
  let out = "";
  for (const seg of barCells) {
    if (seg.left_slot < 0) {
      out += cliEmptyDots(1, theme, useColor, trueColor);
    } else if (!useColor) {
      const dom = seg.left_eighths >= 4 || seg.right_slot < 0 ? seg.left_slot : seg.right_slot;
      out += PLAIN_CATEGORY_GLYPHS[Math.min(PLAIN_CATEGORY_GLYPHS.length - 1, Math.max(0, dom))] ?? "+";
    } else if (seg.left_eighths >= 8 || seg.right_slot < 0) {
      const c = solidColor(seg.left_slot, shadeIdx, theme, palette);
      out += bgColor(c.rgb, c.ansi256, true, trueColor, " ");
    } else {
      const l = solidColor(seg.left_slot, shadeIdx, theme, palette);
      const r = solidColor(seg.right_slot, shadeIdx, theme, palette);
      const glyph = EIGHTH_LEFT_GLYPHS[Math.min(7, Math.max(1, seg.left_eighths))]!;
      out += fgBgColor(l.rgb, l.ansi256, r.rgb, r.ansi256, true, trueColor, glyph);
    }
  }
  return out;
}
