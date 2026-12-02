/**
 * Zero-dependency terminal color utilities for Lite TUI output.
 *
 * Mirrors the semantic palette of the Full TUI (`apps/tui/src/colors.ts`) so
 * both terminal read surfaces look like one product. Lite cannot import the
 * Full TUI package, so the palette is restated rather than shared.
 *
 * Colors are disabled when:
 *   - NO_COLOR env var is set (any value)
 *   - TERM=dumb
 *   - the caller passes `color: false` (non-TTY output, `--no-color`)
 *
 * Colors are forced when FORCE_COLOR is set to a non-zero value.
 */

import process from "node:process";

type ColorFn = (text: string) => string;

interface ColorPolicy {
  color?: boolean;
}

function shouldUseColor(policy: ColorPolicy = {}): boolean {
  if (process.env["FORCE_COLOR"] !== undefined && process.env["FORCE_COLOR"] !== "0") return true;
  if (process.env["NO_COLOR"] !== undefined) return false;
  if (process.env["TERM"] === "dumb") return false;
  if (policy.color === false) return false;
  return true;
}

let enabled = shouldUseColor();

export function configureColorPolicy(policy: ColorPolicy = {}): void {
  enabled = shouldUseColor(policy);
}

export function isColorEnabled(): boolean {
  return enabled;
}

export function isTrueColorEnabled(): boolean {
  if (!enabled) return false;
  const ct = (process.env["COLORTERM"] ?? "").toLowerCase();
  if (ct === "truecolor" || ct === "24bit") return true;
  const termProgram = (process.env["TERM_PROGRAM"] ?? "").toLowerCase();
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
  const term = (process.env["TERM"] ?? "").toLowerCase();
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
      // Ignore non-TTY stream errors.
    }
  }
  return false;
}

export function fgRgb(r: number, g: number, b: number, ansi256: number, text: string): string {
  if (!enabled) return text;
  if (isTrueColorEnabled()) return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
  return `\x1b[38;5;${ansi256}m${text}\x1b[39m`;
}

export function bgRgb(r: number, g: number, b: number, ansi256: number, text: string): string {
  if (!enabled) return text;
  if (isTrueColorEnabled()) return `\x1b[48;2;${r};${g};${b}m${text}\x1b[49m`;
  return `\x1b[48;5;${ansi256}m${text}\x1b[49m`;
}

export function fgBgRgb(
  fgR: number,
  fgG: number,
  fgB: number,
  fg256: number,
  bgR: number,
  bgG: number,
  bgB: number,
  bg256: number,
  text: string,
): string {
  if (!enabled) return text;
  if (isTrueColorEnabled()) {
    return `\x1b[38;2;${fgR};${fgG};${fgB};48;2;${bgR};${bgG};${bgB}m${text}\x1b[39;49m`;
  }
  return `\x1b[38;5;${fg256};48;5;${bg256}m${text}\x1b[39;49m`;
}

function ansi(open: number, close: number): ColorFn {
  return (text: string) => (enabled ? `\x1b[${open}m${text}\x1b[${close}m` : text);
}

// ---- Base styles ----
export const bold: ColorFn = ansi(1, 22);
export const dim: ColorFn = ansi(2, 22);
export const italic: ColorFn = ansi(3, 23);
export const underline: ColorFn = ansi(4, 24);

// ---- Foreground colors ----
export const red: ColorFn = ansi(31, 39);
export const green: ColorFn = ansi(32, 39);
export const yellow: ColorFn = ansi(33, 39);
export const blue: ColorFn = ansi(34, 39);
export const magenta: ColorFn = ansi(35, 39);
export const cyan: ColorFn = ansi(36, 39);
export const white: ColorFn = ansi(37, 39);
export const gray: ColorFn = ansi(90, 39);

// ---- Semantic aliases ----
export const heading: ColorFn = (text) => bold(cyan(text));
export const label: ColorFn = (text) => bold(white(text));
export const muted: ColorFn = gray;
export const success: ColorFn = green;
export const warning: ColorFn = yellow;
export const danger: ColorFn = red;
export const id: ColorFn = magenta;
export const platform: ColorFn = blue;
export const activeItem: ColorFn = (text) => bold(cyan(text));
export const selectedItem: ColorFn = (text) => bold(white(text));
export const sectionTitle: ColorFn = (text) => bold(blue(text));
export const activeSectionTitle: ColorFn = (text) => bold(cyan(text));
export const cursor: ColorFn = (text) => bold(green(text));
export const metaLabel: ColorFn = dim;

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}
