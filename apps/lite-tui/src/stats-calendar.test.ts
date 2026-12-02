import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { USAGE_DIGEST_SCHEMA } from "@cchistory/domain";
import { buildLiveSnapshot, createMergedUsageDataset, loadUsageDigests } from "@cchistory/live-runtime";
import { configureColorPolicy, isTrueColorEnabled, stripAnsi } from "./colors.js";
import { resolveLiteInputEffect } from "./input.js";
import { runLiteTui } from "./index.js";
import { LiteBrowserModel } from "./model.js";
import { renderLiteFrame } from "./render.js";
import { createLiteBrowserState, reduceLiteBrowserState } from "./state.js";

async function createDigestFixtureDir() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cchistory-tui-cal-"));
  const fileA = path.join(tmp, "macbook.usage.json");
  const fileB = path.join(tmp, "linux-dev.usage.json");

  await writeFile(
    fileA,
    JSON.stringify({
      schema: USAGE_DIGEST_SCHEMA,
      host_id: "macbook",
      collected_at: "2026-12-01T00:00:00Z",
      entries: [
        {
          date: "2026-11-16",
          source: "codex",
          source_label: "Codex (codex)",
          project: "cchistory-lite",
          model: "gpt-5",
          role: "main",
          input_tokens: 100_000,
          cache_read_input_tokens: 400_000,
          output_tokens: 20_000,
        },
        {
          date: "2026-11-18",
          source: "antigravity",
          source_label: "Antigravity (antigravity)",
          project: "cchistory-lite",
          model: "claude-opus-4-6",
          role: "subagent",
          input_tokens: 200_000,
          cache_read_input_tokens: 800_000,
          output_tokens: 40_000,
        },
      ],
    }),
    "utf8",
  );

  await writeFile(
    fileB,
    JSON.stringify({
      schema: USAGE_DIGEST_SCHEMA,
      host_id: "linux-dev",
      collected_at: "2026-12-01T00:00:00Z",
      entries: [
        {
          date: "2026-11-18",
          source: "openrouter",
          source_label: "OpenRouter",
          project: "infra",
          model: "custom/model-x",
          role: "main",
          input_tokens: 50_000,
          output_tokens: 15_000,
          reported_cost_usd: 6.5,
        },
      ],
    }),
    "utf8",
  );

  return tmp;
}

test("TUI C:Calendar defaults to stipple, cycles sage/rose/teal palettes, uses clean layout without clutter, and shares filters", async () => {
  const tmp = await createDigestFixtureDir();
  configureColorPolicy({ color: false });
  try {
    const digests = await loadUsageDigests([tmp], { cwd: tmp });
    const nowIso = "2026-12-01T12:00:00Z";
    const emptySnap = buildLiveSnapshot({
      host: { id: "macbook", hostname: "macbook", os: "darwin", first_seen: nowIso, last_seen: nowIso },
      sources: [],
    });
    const mergedUsage = createMergedUsageDataset({ digests });
    const model = new LiteBrowserModel(emptySnap, { mergedUsage, timezone: "UTC" });

    let state = reduceLiteBrowserState(model, createLiteBrowserState(model), {
      type: "open-stats",
      view: "calendar",
      startDate: "2026-01-01",
      endDate: "2026-12-31",
    });

    assert.equal(state.stats.calendarFillMode, "stipple", "stipple must be the default calendar fill mode");
    assert.equal(state.stats.calendarPalette, "sage", "sage must be the default calendar palette");

    // Clean layered layout: date appears once, no empty Filters bar, no Quad Bar legend, never wraps
    const frame120 = renderLiteFrame(model, state, { width: 120, height: 34, now: Date.parse(nowIso) });
    const lines120 = frame120.split("\n").map(stripAnsi);
    assert.ok(lines120.every((l) => l.length <= 120), "every line must stay within 120 cols (no wrap)");
    assert.match(frame120, /\[C:Calendar\]/u);
    assert.equal((frame120.match(/2026-01-01\.\.2026-12-31/gu) ?? []).length, 1, "date range must appear only once");
    assert.doesNotMatch(frame120, /Filters:/u, "empty filter bar must stay hidden in calendar view");
    assert.doesNotMatch(frame120, /Bar █1×/u, "Quad abbreviation bar must not appear on calendar view");
    assert.match(frame120, /◀ \d+w/u, "full year in 120 cols should pan horizontally with overflow badge");
    assert.match(frame120, /Active /u);
    assert.match(frame120, /Peak/u);
    assert.match(frame120, /Avg/u);
    assert.match(frame120, /▕/u, "focused day should have zero-shift focus frame");
    assert.match(frame120, /0:Overview/u, "top bar labels overview tab with unambiguous 0 hotkey");
    assert.match(frame120, /Tab more │ 0\/Esc overview/u, "bottom bar shows concise controls + 0/Esc overview");
    assert.doesNotMatch(frame120, /u mode │ p pal/u, "secondary shortcuts stay inside Tab drawer instead of crowding bottom bar");

    // Tab opens the bottom More Actions drawer below the brick wall with View Switcher pinned at top
    const tabEffect = resolveLiteInputEffect(state, { input: "", name: "tab", ctrl: false, shift: false });
    assert.equal(tabEffect.type, "action");
    state = reduceLiteBrowserState(model, state, tabEffect.action);
    assert.equal(state.stats.menuOpen, true);
    // Lowercase `q` must NOT quit while the action menu is open
    const qInMenu = resolveLiteInputEffect(state, { input: "q", ctrl: false, shift: false });
    assert.notEqual(qInMenu.type, "exit", "lowercase q must not exit while More Actions drawer is open");
    const menuFrame = renderLiteFrame(model, state, { width: 120, height: 36, now: Date.parse(nowIso) });
    assert.match(menuFrame, /▸ More Actions/u);
    assert.match(menuFrame, /❯ \[0\]\s+Overview/u, "View Switcher starts at top with [0] Overview");
    assert.match(menuFrame, /\[u\]\s+Fill Style/u);
    assert.match(menuFrame, /\[p\]\s+Palette/u);
    assert.match(menuFrame, /Mon /u, "brick wall stays visible above bottom drawer");
    // Direct hotkey inside open drawer (`u` and `p`) toggles live while keeping drawer open
    state = reduceLiteBrowserState(model, state, { type: "stats-menu-exec", hotkey: "u" });
    assert.equal(state.stats.calendarFillMode, "scaled");
    assert.equal(state.stats.menuOpen, true, "display toggle keeps drawer open for live preview");
    const menuP = resolveLiteInputEffect(state, { input: "p", ctrl: false, shift: false });
    assert.equal(menuP.type, "action");
    state = reduceLiteBrowserState(model, state, menuP.action);
    assert.equal(state.stats.calendarPalette, "rose");
    assert.equal(state.stats.menuOpen, true);
    // Reset back to defaults and close drawer with Esc
    state = reduceLiteBrowserState(model, state, { type: "stats-menu-exec", hotkey: "p" });
    state = reduceLiteBrowserState(model, state, { type: "stats-menu-exec", hotkey: "p" });
    state = reduceLiteBrowserState(model, state, { type: "stats-menu-exec", hotkey: "u" });
    state = reduceLiteBrowserState(model, state, { type: "stats-menu-exec", hotkey: "u" });
    const escMenu = resolveLiteInputEffect(state, { input: "", name: "escape", ctrl: false, shift: false });
    assert.equal(escMenu.type, "action");
    state = reduceLiteBrowserState(model, state, escMenu.action);
    assert.equal(state.stats.menuOpen, false);
    assert.equal(state.stats.calendarFillMode, "stipple");
    assert.equal(state.stats.calendarPalette, "sage");

    // Direct `0` key switches cleanly from Calendar to [0:Overview] (quad) and `C` returns to Calendar
    const zeroEffect = resolveLiteInputEffect(state, { input: "0", ctrl: false, shift: false });
    assert.equal(zeroEffect.type, "action");
    const overviewState = reduceLiteBrowserState(model, state, zeroEffect.action);
    assert.equal(overviewState.stats.view, "quad");
    assert.match(renderLiteFrame(model, overviewState, { width: 120, height: 34, now: Date.parse(nowIso) }), /\[0:Overview\]/u);

    // Cycle color-by with `g`: source -> model
    const gEffect = resolveLiteInputEffect(state, { input: "g", ctrl: false, shift: false });
    assert.equal(gEffect.type, "action");
    state = reduceLiteBrowserState(model, state, gEffect.action);
    assert.equal(state.stats.calendarColorBy, "model");

    // Move cursor with arrow keys (`←` = -7d)
    const beforeDate = state.stats.calendarCursorDate;
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-move", deltaDays: -7 });
    assert.notEqual(state.stats.calendarCursorDate, beforeDate);

    // Quick category filter `1` reveals the clean Filters bar
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-toggle-category", slotIndex: 0 });
    assert.equal(state.stats.filters.models.length, 1);
    const filteredFrame = renderLiteFrame(model, state, { width: 120, height: 34, now: Date.parse(nowIso) });
    assert.match(filteredFrame, /Filters: Model:/u, "active filter reveals clean Filters bar");

    // Cycle `u` (stipple -> scaled solid -> full flat -> stipple)
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-toggle-fill" });
    assert.equal(state.stats.calendarFillMode, "scaled");
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-toggle-fill" });
    assert.equal(state.stats.calendarFillMode, "full");
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-toggle-fill" });
    assert.equal(state.stats.calendarFillMode, "stipple");

    // Cycle `p` (sage -> rose -> teal -> sage)
    const pEffect = resolveLiteInputEffect(state, { input: "p", ctrl: false, shift: false });
    assert.equal(pEffect.type, "action");
    state = reduceLiteBrowserState(model, state, pEffect.action);
    assert.equal(state.stats.calendarPalette, "rose");
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-cycle-palette" });
    assert.equal(state.stats.calendarPalette, "teal");
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-cycle-palette" });
    assert.equal(state.stats.calendarPalette, "sage");

    // Toggle `D` (dark <-> light) and `z` (3x1 -> 2x1 -> 1x1 -> 3x1)
    assert.equal(state.stats.calendarTheme, "dark");
    const dEffect = resolveLiteInputEffect(state, { input: "D", ctrl: false, shift: true });
    assert.equal(dEffect.type, "action");
    state = reduceLiteBrowserState(model, state, dEffect.action);
    assert.equal(state.stats.calendarTheme, "light");
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-toggle-theme" });
    assert.equal(state.stats.calendarTheme, "dark");

    assert.equal(state.stats.calendarLayout, "3x1");
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-toggle-compact" });
    assert.equal(state.stats.calendarLayout, "2x1");
    assert.equal(state.stats.calendarCompact, false);
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-toggle-compact" });
    assert.equal(state.stats.calendarLayout, "1x1");
    assert.equal(state.stats.calendarCompact, true);
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-toggle-compact" });
    assert.equal(state.stats.calendarLayout, "3x1");
    assert.equal(state.stats.calendarCompact, false);

    // TrueColor detection recognizes TERM_PROGRAM=iTerm.app without COLORTERM, renders
    // transparent-bg stipple by default with sage/rose/teal companion hues, and solid SGR bg spaces on `u`.
    const prevColorTerm = process.env["COLORTERM"];
    const prevTermProgram = process.env["TERM_PROGRAM"];
    const prevForceColor = process.env["FORCE_COLOR"];
    delete process.env["COLORTERM"];
    process.env["TERM_PROGRAM"] = "iTerm.app";
    process.env["FORCE_COLOR"] = "1";
    configureColorPolicy({ color: true });
    try {
      assert.equal(isTrueColorEnabled(), true, "iTerm.app must enable TrueColor even without COLORTERM");
      const stippleSage = reduceLiteBrowserState(model, createLiteBrowserState(model), {
        type: "open-stats",
        view: "calendar",
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        calendarColorBy: "host",
      });
      const sageFrame = renderLiteFrame(model, stippleSage, { width: 120, height: 34, now: Date.parse(nowIso) });
      assert.doesNotMatch(sageFrame, /\u001b\[48;2;/u, "stipple default must keep transparent background");
      assert.match(sageFrame, /\u001b\[38;2;80;140;103m[░▒▓█■]\u001b\[39m/u, "sage palette uses muted green for Slot 1");

      const stippleRose = reduceLiteBrowserState(model, stippleSage, { type: "stats-cal-cycle-palette" });
      const roseFrame = renderLiteFrame(model, stippleRose, { width: 120, height: 34, now: Date.parse(nowIso) });
      assert.match(roseFrame, /\u001b\[38;2;177;109;113m[░▒▓█■]\u001b\[39m/u, "rose palette uses muted rose for Slot 1");

      const stippleTeal = reduceLiteBrowserState(model, stippleRose, { type: "stats-cal-cycle-palette" });
      const tealFrame = renderLiteFrame(model, stippleTeal, { width: 120, height: 34, now: Date.parse(nowIso) });
      assert.match(tealFrame, /\u001b\[38;2;60;141;130m[░▒▓█■]\u001b\[39m/u, "teal palette uses soft teal-mint for Slot 1");

      const solidState = reduceLiteBrowserState(model, stippleSage, { type: "stats-cal-toggle-fill" });
      assert.equal(solidState.stats.calendarFillMode, "scaled");
      const solidFrame = renderLiteFrame(model, solidState, { width: 120, height: 34, now: Date.parse(nowIso) });
      assert.match(solidFrame, /\u001b\[48;2;\d+;\d+;\d+m \u001b\[49m/u, "solid cells must use SGR bg spaces");
      assert.match(solidFrame, /\u001b\[38;2;\d+;\d+;\d+;48;2;\d+;\d+;\d+m[▏▎▍▌▋▊▉]\u001b\[39;49m/u);
    } finally {
      if (prevColorTerm === undefined) delete process.env["COLORTERM"];
      else process.env["COLORTERM"] = prevColorTerm;
      if (prevTermProgram === undefined) delete process.env["TERM_PROGRAM"];
      else process.env["TERM_PROGRAM"] = prevTermProgram;
      if (prevForceColor === undefined) delete process.env["FORCE_COLOR"];
      else process.env["FORCE_COLOR"] = prevForceColor;
      configureColorPolicy({ color: false });
    }

    // Shift window `[` steps back 1 exact calendar year to 2025-01-01..2025-12-31
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-shift-window", direction: -1 });
    assert.equal(state.stats.customStartDate, "2025-01-01");
    assert.equal(state.stats.customEndDate, "2025-12-31");

    // Pinning a day in Calendar (`Space`) carries over to shared filters
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-shift-window", direction: 1 });
    state = reduceLiteBrowserState(model, state, { type: "stats-cal-pin", unit: "day" });
    assert.equal(state.stats.filters.timeKeys.length, 1);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("runLiteTui supports --digest --no-local --calendar --start/--end --calendar-palette in non-TTY snapshot frame", async () => {
  const tmp = await createDigestFixtureDir();
  try {
    let stdout = "";
    let stderr = "";
    const code = await runLiteTui(
      [
        "--digest",
        tmp,
        "--no-local",
        "--calendar",
        "--start",
        "2026-11-01",
        "--end",
        "2026-11-30",
        "--calendar-by",
        "host",
        "--calendar-mode",
        "2x1",
        "--calendar-palette",
        "rose",
        "--no-color",
      ],
      {
        cwd: tmp,
        homeDir: tmp,
        columns: 120,
        rows: 34,
        isInteractiveTerminal: false,
        now: () => Date.parse("2026-12-01T12:00:00Z"),
        stdout: (chunk) => {
          stdout += chunk;
        },
        stderr: (chunk) => {
          stderr += chunk;
        },
      },
    );
    assert.equal(code, 0, stderr);
    assert.match(stdout, /\[C:Calendar\]/u);
    assert.match(stdout, /2026-11-01\.\.2026-11-30/u);
    assert.match(stdout, /Host · Adj\$ · stipple · rose · 2x1/u);
    assert.match(stdout, /macbook/u);
    assert.match(stdout, /linux-dev/u);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
