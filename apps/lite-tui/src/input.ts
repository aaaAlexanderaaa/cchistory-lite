/**
 * Key press → intent mapping for the Lite TUI.
 *
 * Deliberately the same keymap as the Full TUI (`apps/tui/src/input.ts`) so
 * muscle memory transfers between the two terminal surfaces. `r` (refresh) is
 * the only Lite-specific binding, because only Lite can rescan from disk.
 */

import type { LiteKey } from "./keys.js";
import type { LiteBrowserAction, LiteBrowserState } from "./state.js";

export type LiteInputEffect =
  | { type: "action"; action: LiteBrowserAction }
  | { type: "refresh" }
  | { type: "load-context" }
  | { type: "export-pricing"; destination: string }
  | { type: "copy-resume" }
  | { type: "copy-content" }
  | { type: "exit-print-resume" }
  | { type: "toggle-search-scope" }
  | { type: "exit" }
  | { type: "none" };

export function resolveLiteInputEffect(state: LiteBrowserState, key: LiteKey): LiteInputEffect {
  if (key.ctrl && (key.input === "c" || key.input === "d")) return { type: "exit" };

  if (state.overlay === "stats") {
    return resolveStatsInputEffect(state, key);
  }

  if (key.name === "escape") {
    if (state.overlay !== "none") return action({ type: "close-overlay" });
    return action({ type: "retreat" });
  }

  if (state.mode === "search" && state.overlay === "none" && key.ctrl && key.input === "f") {
    return { type: "toggle-search-scope" };
  }

  const editingSearch = state.mode === "search" && state.focusPane === "projects" && state.overlay === "none";
  if (editingSearch) {
    if (key.name === "backspace" || key.name === "delete") return action({ type: "backspace-search" });
    if (key.name === "return") return action({ type: "commit-search" });
    if (isPrintable(key)) return action({ type: "append-search-char", value: key.input });
    // Navigation keys fall through so the search list stays keyboard-drivable.
  }

  if (!editingSearch) {
    switch (key.input) {
      case "q":
        return { type: "exit" };
      case "?":
        return action({ type: "toggle-help" });
      case "/":
        return action({ type: "enter-search-mode" });
      case "s":
        return action({ type: "toggle-sources" });
      case "i":
        return action({ type: "toggle-stats" });
      case "r":
        return { type: "refresh" };
      case "y":
        return state.overlay === "none" ? { type: "copy-resume" } : { type: "none" };
      case "Y":
        return state.overlay === "none" ? { type: "copy-content" } : { type: "none" };
      case "R":
        return state.overlay === "none" ? { type: "exit-print-resume" } : { type: "none" };
      case "T":
        return state.overlay === "none" ? action({ type: "open-stats-trace" }) : { type: "none" };
      case "p":
        return action({ type: "set-browse-scope", scope: "projects" });
      case "S":
        return action({ type: "set-browse-scope", scope: "sessions" });
      case "t":
        return action({ type: "focus-turns" });
      case "d":
        return action({ type: "focus-detail" });
      case "g":
        return action({ type: key.shift ? "jump-last" : "jump-first" });
      case "G":
        return action({ type: "jump-last" });
      default:
        break;
    }
  }

  if (key.name === "tab") {
    return action({ type: key.shift ? "focus-previous" : "focus-next" });
  }
  if (key.name === "right" && !editingSearch) return action({ type: "focus-next" });
  if (key.name === "left" && !editingSearch) return action({ type: "focus-previous" });
  if (key.name === "pageup") return action({ type: "page-up" });
  if (key.name === "pagedown") return action({ type: "page-down" });
  if (key.name === "home") return action({ type: "jump-first" });
  if (key.name === "end") return action({ type: "jump-last" });
  if (key.name === "down" || key.input === "j") return action({ type: "move-down" });
  if (key.name === "up" || key.input === "k") return action({ type: "move-up" });
  if (key.name === "return") {
    // Entering the conversation view needs the session's full context, which a
    // context-light snapshot does not carry yet.
    if (state.focusPane === "detail" && state.overlay === "none") return { type: "load-context" };
    return action({ type: "drill" });
  }

  return { type: "none" };
}

function resolveStatsInputEffect(state: LiteBrowserState, key: LiteKey): LiteInputEffect {
  const stats = state.stats;
  if (stats.editing) {
    if (key.name === "escape") return action({ type: "stats-edit-cancel" });
    if (key.name === "return") {
      if (stats.editing.target === "export_path") {
        const destination = stats.editing.value.trim() || stats.editing.placeholder || "./cchistory-pricing.json";
        return { type: "export-pricing", destination };
      }
      return action({ type: "stats-edit-commit" });
    }
    if (key.name === "backspace" || key.name === "delete") return action({ type: "stats-edit-backspace" });
    if (isPrintable(key)) return action({ type: "stats-edit-char", char: key.input });
    return { type: "none" };
  }

  if (stats.menuOpen) {
    if (key.name === "tab" || key.name === "escape") return action({ type: "stats-menu-close" });
    if (key.name === "up" || key.input === "k") return action({ type: "stats-menu-move", delta: -1 });
    if (key.name === "down" || key.input === "j") return action({ type: "stats-menu-move", delta: 1 });
    if (key.name === "pageup") return action({ type: "stats-menu-move", delta: -5 });
    if (key.name === "pagedown") return action({ type: "stats-menu-move", delta: 5 });
    if (key.name === "home") return action({ type: "stats-menu-move", delta: -999 });
    if (key.name === "end") return action({ type: "stats-menu-move", delta: 999 });
    if (key.name === "return" || key.input === " ") return action({ type: "stats-menu-exec" });
    if (isPrintable(key)) return action({ type: "stats-menu-exec", hotkey: key.input });
    return { type: "none" };
  }

  if (key.name === "escape") {
    if (stats.view === "trace") return action({ type: "exit-stats-trace" });
    if (stats.view !== "quad") return action({ type: "stats-set-view", view: "quad" });
    return action({ type: "close-overlay" });
  }
  if (key.name === "tab") {
    return action({ type: "stats-menu-toggle" });
  }
  if (stats.view === "calendar") {
    if (key.name === "left" || key.input === "h") return action({ type: "stats-cal-move", deltaDays: -7 });
    if (key.name === "right" || key.input === "l") return action({ type: "stats-cal-move", deltaDays: 7 });
    if (key.name === "up" || key.input === "k") return action({ type: "stats-cal-move", deltaDays: -1 });
    if (key.name === "down" || key.input === "j") return action({ type: "stats-cal-move", deltaDays: 1 });
    if (key.input === "H" || key.name === "pageup") return action({ type: "stats-cal-pan", deltaWeeks: -8 });
    if (key.input === "L" || key.name === "pagedown") return action({ type: "stats-cal-pan", deltaWeeks: 8 });
    if (key.input === "[") return action({ type: "stats-cal-shift-window", direction: -1 });
    if (key.input === "]") return action({ type: "stats-cal-shift-window", direction: 1 });
    if (key.input === "g") return action({ type: "stats-cal-cycle-color-by" });
    if (key.input === "M") return action({ type: "stats-cal-cycle-metric" });
    if (key.input === "u") return action({ type: "stats-cal-toggle-fill" });
    if (key.input === "p") return action({ type: "stats-cal-cycle-palette" });
    if (key.input === "D") return action({ type: "stats-cal-toggle-theme" });
    if (key.input === "z") return action({ type: "stats-cal-toggle-compact" });
    if (key.input === " " || key.name === "return") return action({ type: "stats-cal-pin", unit: "day" });
    if (key.input === "W") return action({ type: "stats-cal-pin", unit: "week" });
    if (key.input === "N") return action({ type: "stats-cal-pin", unit: "month" });
    if (key.name === "home") return action({ type: "stats-cal-jump", edge: "first" });
    if (key.name === "end" || key.input === "G") return action({ type: "stats-cal-jump", edge: "last" });
    if (key.input >= "1" && key.input <= "6") {
      return action({ type: "stats-cal-toggle-category", slotIndex: Number(key.input) - 1 });
    }
  } else {
    if (key.name === "up" || key.input === "k") return action({ type: "stats-move", delta: -1 });
    if (key.name === "down" || key.input === "j") return action({ type: "stats-move", delta: 1 });
    if (key.name === "pageup") return action({ type: "stats-move", delta: -10 });
    if (key.name === "pagedown") return action({ type: "stats-move", delta: 10 });
    if (key.name === "home" || (key.input === "g" && stats.view !== "matrix" && stats.view !== "anomalies")) {
      return action({ type: "stats-jump", edge: "first" });
    }
    if (key.name === "end" || key.input === "G") return action({ type: "stats-jump", edge: "last" });
  }

  if (stats.view === "matrix") {
    if (key.input === "g") return action({ type: "stats-cycle-matrix-group" });
    if (key.name === "left" || key.input === "h") return action({ type: "stats-matrix-col-page", delta: -1 });
    if (key.name === "right" || key.input === "l") return action({ type: "stats-matrix-col-page", delta: 1 });
  }

  if (stats.view === "anomalies") {
    if (key.input === "g") return action({ type: "stats-cycle-anomalies-tab" });
    if (key.name === "return" || key.input === "T") return action({ type: "open-stats-trace" });
    if (key.input === "O") return action({ type: "open-stats-session" });
  }

  if (stats.view === "trace") {
    if (key.input === "f") return action({ type: "stats-toggle-trace-anomalies" });
    if (key.input === "u") return action({ type: "stats-toggle-trace-subagents" });
    if (key.input === "O") return action({ type: "open-stats-session" });
    if (key.name === "left" || key.input === "h") return action({ type: "stats-trace-col-page", delta: -1 });
    if (key.name === "right" || key.input === "l") return action({ type: "stats-trace-col-page", delta: 1 });
  }

  if (stats.view === "multipliers") {
    if (key.input === "p") return action({ type: "stats-calibrate-switch-section" });
    if (key.input === "x") return action({ type: "stats-calibrate-toggle-parts" });
    if (key.input === "B") return action({ type: "stats-toggle-builtin-rules" });
    if (key.input === "n") return action({ type: "stats-start-edit", target: "add_rule" });
    if (key.input === "R") return action({ type: "stats-reset-overrides" });

    if (stats.calibrateSection === "rules") {
      if (key.input === " " || key.name === "return") return action({ type: "stats-rule-toggle" });
      if (key.name === "backspace" || key.name === "delete" || key.input === "d") {
        return action({ type: "stats-rule-remove" });
      }
      switch (key.input) {
        case "+":
        case "=":
        case "]":
          return action({ type: "stats-rule-step", delta: 0.1 });
        case "-":
        case "_":
        case "[":
          return action({ type: "stats-rule-step", delta: -0.1 });
        case "e":
          return action({ type: "stats-start-edit", target: "rule_value" });
        case "a":
          return action({ type: "stats-start-edit", target: "add_rule" });
        default:
          break;
      }
    } else {
      if (key.name === "left" || key.input === "h") return action({ type: "stats-multiplier-col", delta: -1 });
      if (key.name === "right" || key.input === "l") return action({ type: "stats-multiplier-col", delta: 1 });
      switch (key.input) {
        case "+":
        case "=":
        case "]":
          return action({ type: "stats-multiplier-step", delta: 0.1 });
        case "-":
        case "_":
        case "[":
          return action({ type: "stats-multiplier-step", delta: -0.1 });
        case "0":
          return action({ type: "stats-multiplier-set", value: 0 });
        case "1":
          return action({ type: "stats-multiplier-set", value: 1 });
        case "u":
          return action({ type: "stats-multiplier-toggle-zero" });
        case "a":
          return action({ type: "stats-start-edit", target: "alias" });
        case "e":
          return action({ type: "stats-start-edit", target: "multiplier" });
        default:
          break;
      }
    }
  } else if (stats.view !== "calendar" && stats.view !== "matrix" && stats.view !== "anomalies" && stats.view !== "trace") {
    if (key.name === "left" || key.input === "h") return action({ type: "stats-cycle-quadrant", reverse: true });
    if (key.name === "right" || key.input === "l") return action({ type: "cycle-stats-dimension" });
    if ((key.input === " " || key.name === "return") && stats.view === "quad") {
      return action({ type: "stats-toggle-selection" });
    }
    if (key.name === "return" && stats.view === "sessions") {
      return action({ type: "open-stats-session" });
    }
    if (key.input === "T" && stats.view === "sessions") {
      return action({ type: "open-stats-trace" });
    }
    switch (key.input) {
      case "1":
        return action({ type: "stats-focus-quadrant", quadrant: "source" });
      case "2":
        return action({ type: "stats-focus-quadrant", quadrant: "project" });
      case "3":
        return action({ type: "stats-focus-quadrant", quadrant: "day" });
      case "4":
        return action({ type: "stats-focus-quadrant", quadrant: "model" });
      default:
        break;
    }
  }

  switch (key.input) {
    case "q":
      return { type: "exit" };
    case "i":
      return action({ type: "toggle-stats" });
    case "s":
      return action({ type: "toggle-sources" });
    case "?":
      return action({ type: "toggle-help" });
    case "r":
      return { type: "refresh" };
    case "0":
      return action({ type: "stats-set-view", view: "quad" });
    case "C":
      return action({ type: "stats-toggle-view", view: "calendar" });
    case "v":
      return action({ type: "stats-toggle-view", view: "matrix" });
    case "S":
      return action({ type: "stats-toggle-view", view: "sessions" });
    case "a":
      return action({ type: "stats-toggle-view", view: "anomalies" });
    case "m":
      return action({ type: "stats-toggle-view", view: "multipliers" });
    case "E":
      return stats.view === "trace" ? { type: "none" } : action({ type: "stats-start-edit", target: "export_path" });
    case "t":
      return action({ type: "stats-cycle-time-preset" });
    case "b":
      return action({ type: "stats-cycle-time-bucket" });
    case "w":
      return action({ type: "stats-cycle-week-mode" });
    case "o":
      return action({ type: "stats-cycle-sort" });
    case "M":
      return action({ type: "stats-toggle-bar-metric" });
    case "c":
      return action({ type: "stats-clear-filters" });
    case "$":
      return stats.view === "trace" ? { type: "none" } : action({ type: "stats-start-edit", target: "quota" });
    default:
      return { type: "none" };
  }
}

function action(value: LiteBrowserAction): LiteInputEffect {
  return { type: "action", action: value };
}

function isPrintable(key: LiteKey): boolean {
  if (key.input.length === 0 || key.ctrl || key.name !== undefined) return false;
  // Multi-byte input from a CJK IME arrives as one composed string. A control
  // byte (a stray ESC, etc.) is never text to type into the query.
  return !CONTROL_CHARACTER.test(key.input);
}

const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/u;
