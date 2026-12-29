import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { scanLiteHistory, type LiveHistorySnapshot } from "@cchistory/live-runtime";
import { configureColorPolicy, stripAnsi } from "./colors.js";
import { resolveLiteInputEffect } from "./input.js";
import { KeyDecoder } from "./keys.js";
import { LiteBrowserModel } from "./model.js";
import { renderLiteFrame } from "./render.js";
import { resolveStatsViewData } from "./stats-query.js";
import { createLiteBrowserState, reduceLiteBrowserState, type LiteBrowserAction, type LiteBrowserState } from "./state.js";
import { displayWidth } from "./text.js";
import { renderTuiFractionalBar, renderTuiStackedFractionalBar } from "./stats-visuals.js";
import { runLiteTui } from "./index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const codexRoot = path.join(repoRoot, "mock_data", ".codex", "sessions");
const antigravityRoot = path.join(repoRoot, "mock_data", "fixtures", "antigravity-sqlite");

let multiModelPromise: Promise<LiteBrowserModel> | undefined;
function getMultiModel(): Promise<LiteBrowserModel> {
  multiModelPromise ??= scanLiteHistory({
    homeDir: path.join(repoRoot, "mock_data", "empty-home"),
    hostname: "cchistory-lite-tui-stats-test",
    sourceRefs: ["codex", "antigravity"],
    sourceRoots: [
      { sourceRef: "codex", baseDir: codexRoot },
      { sourceRef: "antigravity", baseDir: antigravityRoot },
    ],
    contextMode: "none",
    safeMode: true,
  }).then((snapshot) => new LiteBrowserModel(snapshot, { quotaLimitUsd: 100 }));
  return multiModelPromise;
}

function applyAll(model: LiteBrowserModel, initial: LiteBrowserState, ...actions: LiteBrowserAction[]): LiteBrowserState {
  let current = initial;
  for (const action of actions) {
    current = reduceLiteBrowserState(model, current, action);
  }
  return current;
}

function pressKeys(model: LiteBrowserModel, initial: LiteBrowserState, raw: string): LiteBrowserState {
  const decoder = new KeyDecoder();
  let state = initial;
  for (const key of decoder.push(raw)) {
    const effect = resolveLiteInputEffect(state, key);
    if (effect.type === "action") state = reduceLiteBrowserState(model, state, effect.action);
  }
  const trailing = decoder.flushPendingEscape();
  if (trailing) {
    const effect = resolveLiteInputEffect(state, trailing);
    if (effect.type === "action") state = reduceLiteBrowserState(model, state, effect.action);
  }
  return state;
}

test("Plan A 2x2 dashboard displays all four dimensions and cross-filters via Space", async () => {
  configureColorPolicy({ color: false });
  const model = await getMultiModel();
  let state = applyAll(model, createLiteBrowserState(model), { type: "toggle-stats" });

  const initialFrame = renderLiteFrame(model, state, { width: 120, height: 36 });
  assert.match(initialFrame, /▸ By source/);
  assert.match(initialFrame, /By project/);
  assert.match(initialFrame, /By day/);
  assert.match(initialFrame, /By model/);
  assert.match(initialFrame, /List \$/);
  assert.match(initialFrame, /Adj \$/);
  assert.match(initialFrame, /o:adj\$/);
  assert.match(initialFrame, /M:bar\(\$\)/);
  assert.match(initialFrame, /Bar\(Adj\$\)/);
  assert.match(initialFrame, /Adj\$▼/);

  // Verify exact 2x2 visual layout: top row = source | project, bottom row = day | model
  const frameLines = initialFrame.split("\n");
  const topRowHeading = frameLines.find((line) => line.includes("By source") && line.includes("By project"));
  const bottomRowHeading = frameLines.find((line) => line.includes("By day") && line.includes("By model"));
  assert.ok(topRowHeading && topRowHeading.indexOf("By source") < topRowHeading.indexOf("By project"));
  assert.ok(bottomRowHeading && bottomRowHeading.indexOf("By day") < bottomRowHeading.indexOf("By model"));
  assert.ok(frameLines.indexOf(topRowHeading) < frameLines.indexOf(bottomRowHeading));

  // Right-arrow / l advance focus in visual reading order: source -> project -> day -> model -> source
  state = pressKeys(model, state, "\x1b[C");
  assert.match(renderLiteFrame(model, state, { width: 120, height: 36 }), /▸ By project/);
  state = pressKeys(model, state, "\x1b[C");
  assert.match(renderLiteFrame(model, state, { width: 120, height: 36 }), /▸ By day/);
  state = pressKeys(model, state, "l");
  assert.match(renderLiteFrame(model, state, { width: 120, height: 36 }), /▸ By model/);
  state = pressKeys(model, state, "\x1b[C");
  assert.match(renderLiteFrame(model, state, { width: 120, height: 36 }), /▸ By source/);
  // Left-arrow reverses: source -> model -> day
  state = pressKeys(model, state, "\x1b[D");
  assert.match(renderLiteFrame(model, state, { width: 120, height: 36 }), /▸ By model/);
  state = pressKeys(model, state, "\x1b[D");
  assert.match(renderLiteFrame(model, state, { width: 120, height: 36 }), /▸ By day/);

  // Tab opens the unified bottom More Actions drawer with view switching at top, and Esc closes it
  state = pressKeys(model, state, "\t");
  assert.equal(state.stats.menuOpen, true);
  const drawerFrame = renderLiteFrame(model, state, { width: 120, height: 36 });
  assert.match(drawerFrame, /▸ More Actions/);
  assert.match(drawerFrame, /❯ \[C\]\s+Calendar/);
  state = pressKeys(model, state, "\x1b");
  assert.equal(state.stats.menuOpen, false);

  // Keys 1-4 jump directly to source, project, day, model
  state = pressKeys(model, state, "2");
  assert.equal(state.stats.activeQuadrant, "project");
  state = pressKeys(model, state, "3");
  assert.equal(state.stats.activeQuadrant, "day");
  state = pressKeys(model, state, "4");
  assert.equal(state.stats.activeQuadrant, "model");

  // Focus source with "1", toggle first source row with Space, verify active filter chip & clear with "c"
  state = pressKeys(model, state, "1 ");
  assert.equal(state.stats.filters.sourceIds.length, 1);
  const filteredFrame = renderLiteFrame(model, state, { width: 120, height: 36 });
  assert.match(filteredFrame, /Filters: S:1/);
  assert.match(filteredFrame, /\[x\]/);

  state = pressKeys(model, state, "c");
  assert.equal(state.stats.filters.sourceIds.length, 0);
  assert.doesNotMatch(renderLiteFrame(model, state, { width: 120, height: 36 }), /Filters:/);

  // M manually toggles Bar metric between Adj$ and Tok without changing sortBy; o auto-syncs on tokens / adjusted_cost
  state = pressKeys(model, state, "M");
  assert.equal(state.stats.sortBy, "adjusted_cost");
  assert.equal(state.stats.barMetric, "tokens");
  const tokBarFrame = renderLiteFrame(model, state, { width: 120, height: 36 });
  assert.match(tokBarFrame, /M:bar\(tok\)/);
  assert.match(tokBarFrame, /Bar\(Tok\)/);

  // o: adjusted_cost -> list_cost (syncs back to adjusted_cost bar) -> tokens (syncs to tokens bar)
  state = pressKeys(model, state, "o");
  assert.equal(state.stats.sortBy, "list_cost");
  assert.equal(state.stats.barMetric, "adjusted_cost");
  state = pressKeys(model, state, "o");
  assert.equal(state.stats.sortBy, "tokens");
  assert.equal(state.stats.barMetric, "tokens");
  const tokSortFrame = renderLiteFrame(model, state, { width: 120, height: 36 });
  assert.match(tokSortFrame, /o:tok/);
  assert.match(tokSortFrame, /Tok▼/);
  assert.match(tokSortFrame, /Bar\(Tok\)/);
});

test("v switches to Matrix view with g grouping, ←/→ narrow columns, full time/Hit/Mult, and Selected inspector", async () => {
  configureColorPolicy({ color: false });
  const model = await getMultiModel();
  let state = applyAll(model, createLiteBrowserState(model), { type: "toggle-stats" });

  state = pressKeys(model, state, "v");
  assert.equal(state.stats.view, "matrix");
  assert.equal(state.stats.matrixGroup, "project_model");
  const matrixFrame = renderLiteFrame(model, state, { width: 120, height: 36 });
  assert.match(matrixFrame, /▸ Matrix \[g: Project × Model\]/);
  assert.match(matrixFrame, /\bIn\s+CR\s+CW\s+Out\s+Hit\s+Mult\s+List\$\s+Adj\$/);
  assert.match(matrixFrame, /Selected:/);

  // Cycle g through Model × Day -> Project × Day -> All 4
  state = pressKeys(model, state, "g");
  assert.equal(state.stats.matrixGroup, "model_time");
  assert.match(renderLiteFrame(model, state, { width: 120, height: 36 }), /▸ Matrix \[g: Model × Day\]/);

  state = pressKeys(model, state, "g");
  assert.equal(state.stats.matrixGroup, "project_time");

  state = pressKeys(model, state, "g");
  assert.equal(state.stats.matrixGroup, "all_4");
  const all4Frame = renderLiteFrame(model, state, { width: 120, height: 36 });
  assert.match(all4Frame, /▸ Matrix \[g: All 4 · Day\]/);

  // Narrow terminal toggles between [Tokens] and [Cost] pages with right arrow
  const narrowTok = renderLiteFrame(model, state, { width: 90, height: 28 });
  assert.match(narrowTok, /←\/→ \[Tokens\]\|Cost/);
  assert.match(narrowTok, /Selected:/);
  state = pressKeys(model, state, "\x1b[C");
  const narrowCost = renderLiteFrame(model, state, { width: 90, height: 28 });
  assert.match(narrowCost, /←\/→ Tokens\|\[Cost\]/);
  assert.match(narrowCost, /\bHit\s+Mult\s+List\$\s+Adj\$/);

  state = pressKeys(model, state, "bwot");
  assert.equal(state.stats.timeBucket, "week");
  assert.equal(state.stats.weekMode, "iso_week");
  assert.equal(state.stats.sortBy, "list_cost");
  assert.equal(state.stats.timePreset, "today");

  // Clear time filter back to all, cycle b to hour and hour_of_day, and verify hour time label is NOT truncated to YYYY-MM
  state = pressKeys(model, state, "cbbb"); // day -> week -> month -> hour
  assert.equal(state.stats.timeBucket, "hour");
  const hourMatrix = renderLiteFrame(model, state, { width: 120, height: 36 });
  assert.match(hourMatrix, /\d{2}-\d{2} \d{2}:00/);

  state = pressKeys(model, state, "b"); // hour -> hour_of_day
  assert.equal(state.stats.timeBucket, "hour_of_day");

  // Esc inside matrix returns to quad view; second Esc closes stats overlay
  state = pressKeys(model, state, "\x1b");
  assert.equal(state.overlay, "stats");
  assert.equal(state.stats.view, "quad");
  const hodQuad = renderLiteFrame(model, state, { width: 120, height: 36 });
  assert.match(hodQuad, /By hour \(00-23\)/);
  state = pressKeys(model, state, "\x1b");
  assert.equal(state.overlay, "none");
});

test("m calibration view manages rules pane, collapsible parts, aliases, and quota USD live in memory", async () => {
  configureColorPolicy({ color: false });
  const model = await getMultiModel();
  let state = applyAll(model, createLiteBrowserState(model), { type: "toggle-stats" });
  const beforeAdj = model.getUsageBreakdown().overview.cost?.adjusted_cost_usd ?? 0;

  state = pressKeys(model, state, "m");
  assert.equal(state.stats.view, "multipliers");
  assert.equal(state.stats.calibrateSection, "rules");
  assert.equal(state.stats.multiplierPartsExpanded, false);
  const initialFrame = renderLiteFrame(model, state, { width: 120, height: 36 });
  assert.match(initialFrame, /▸ Calibrate Multipliers & Aliases/);
  assert.match(initialFrame, /Builtin:ON/);
  assert.doesNotMatch(initialFrame, /antigravity-agent-4x/);
  assert.match(initialFrame, /codex-gpt-6\.1-sol-cache-read/);
  assert.match(initialFrame, /codex-gpt-6-cache-read/);
  assert.match(initialFrame, /Base×/);
  assert.match(initialFrame, /Avg×/);
  assert.doesNotMatch(initialFrame, /×\d+(?:\.\d+)?x/);

  // Toggle first built-in rule off via Space, toggle all built-ins with B, add custom rule with n
  state = pressKeys(model, state, " ");
  assert.equal(state.stats.ruleOverrides.some((r) => r.id === "builtin:codex-gpt-6.1-sol-cache-read" && r.enabled === false), true);
  state = pressKeys(model, state, "B");
  assert.equal(state.stats.useBuiltinRulesOverride, false);
  assert.match(renderLiteFrame(model, state, { width: 120, height: 36 }), /Builtin:OFF/);
  state = pressKeys(model, state, "B");
  assert.equal(state.stats.useBuiltinRulesOverride, true);
  state = pressKeys(model, state, "nantigravity:subagent=2\r");
  assert.ok(state.stats.ruleOverrides.some((r) => r.id?.startsWith("tui:") && r.multiply === 2));
  assert.match(renderLiteFrame(model, state, { width: 120, height: 36 }), /tui:rule-\d+ \d+%/);

  // Switch to Models pane via Tab drawer (`Tab` + `p`) or direct `p`; compact mode edits single overall multiplier (+)
  state = pressKeys(model, state, "\tp");
  assert.equal(state.stats.menuOpen, false);
  assert.equal(state.stats.calibrateSection, "models");
  state = pressKeys(model, state, "p");
  assert.equal(state.stats.calibrateSection, "rules");
  state = pressKeys(model, state, "p");
  assert.equal(state.stats.calibrateSection, "models");
  state = pressKeys(model, state, "+");
  const modifiedModels = Object.keys(state.stats.multiplierOverrides);
  assert.equal(modifiedModels.length, 1);
  const afterBoost = model.getUsageBreakdown({
    useBuiltinRulesOverride: state.stats.useBuiltinRulesOverride,
    ruleOverrides: state.stats.ruleOverrides,
    multiplierOverrides: state.stats.multiplierOverrides,
  }).overview.cost?.adjusted_cost_usd ?? 0;
  assert.ok(afterBoost >= beforeAdj);

  // Expand 5 component columns via x, move right to input column, set 0, then inline quota "$50\r", inline alias "a"
  state = pressKeys(model, state, "x\x1b[C0");
  assert.equal(state.stats.multiplierPartsExpanded, true);
  assert.equal(state.stats.multiplierColIndex, 1);
  state = pressKeys(model, state, "$50\r");
  assert.equal(state.stats.quotaUsdOverride, 50);

  state = pressKeys(model, state, "agemini-4-carbon\r");
  assert.ok(Object.values(state.stats.customAliases).includes("gemini-4-carbon"));

  // R resets all in-memory overrides including rules and built-in toggle
  state = pressKeys(model, state, "R");
  assert.deepEqual(state.stats.multiplierOverrides, {});
  assert.deepEqual(state.stats.ruleOverrides, []);
  assert.equal(state.stats.useBuiltinRulesOverride, undefined);
  assert.deepEqual(state.stats.customAliases, {});
  assert.equal(state.stats.quotaUsdOverride, undefined);
});

test("stats dashboard clips safely on narrow terminals and emits no ANSI when color disabled", async () => {
  configureColorPolicy({ color: false });
  const model = await getMultiModel();
  const base = applyAll(model, createLiteBrowserState(model), { type: "toggle-stats" });

  for (const action of [
    undefined,
    { type: "stats-set-view" as const, view: "matrix" as const },
    { type: "stats-set-view" as const, view: "multipliers" as const },
  ]) {
    const viewState = action ? reduceLiteBrowserState(model, base, action) : base;
    const output = renderLiteFrame(model, viewState, { width: 62, height: 22 });
    assert.equal(output, stripAnsi(output));
    const lines = output.split("\n");
    assert.equal(lines.length, 22);
    for (const line of lines) {
      assert.ok(displayWidth(line) <= 62, `line overflowed 62 cols: ${line}`);
    }
  }
});

test("runLiteTui accepts --pricing and --quota options cleanly", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-tui-pricing-"));
  try {
    const pricingPath = path.join(tempDir, "pricing.json");
    await writeFile(
      pricingPath,
      JSON.stringify({
        schema: "cchistory-lite-pricing/v1",
        multipliers: { "gpt-5": { model: 2 } },
      }),
      "utf8",
    );
    const snapshot: LiveHistorySnapshot = (await getMultiModel()).snapshot;
    const input = new PassThrough();
    const output = new PassThrough();
    const stdout: string[] = [];
    const stderr: string[] = [];

    const runPromise = runLiteTui(
      ["--pricing", pricingPath, "--quota", "75"],
      {
        cwd: tempDir,
        homeDir: tempDir,
        stdout: (text) => {
          stdout.push(text);
          if (text.includes("▸ Projects")) input.push("iq");
        },
        stderr: (text) => stderr.push(text),
        isInteractiveTerminal: true,
        input,
        output,
        columns: 120,
        rows: 36,
        scan: async () => snapshot,
      },
    );

    const exitCode = await runPromise;
    assert.equal(exitCode, 0, stderr.join(""));
    const joined = stripAnsi(stdout.join(""));
    assert.match(joined, /▸ Statistics/);
    assert.match(joined, /of \$75\.00/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("fractional bars separate $200 vs $3 cleanly, split 1x vs rule-adjusted segments, and quad columns align every row", async () => {
  configureColorPolicy({ color: false });
  const bar200 = renderTuiFractionalBar(1, 10);
  const bar3 = renderTuiFractionalBar(3 / 200, 10);
  const bar0 = renderTuiFractionalBar(0, 10);
  assert.equal(displayWidth(bar200), 10);
  assert.equal(displayWidth(bar3), 10);
  assert.equal(displayWidth(bar0), 10);
  assert.equal(bar200, "██████████");
  assert.equal(bar3, "▏         ");
  assert.equal(bar0, "          ");

  // Stacked 2-segment bar splits base (1x) vs rule-adjusted portion in both cost ($50 + $400) and tokens (150M + 50M)
  const costSplit = renderTuiStackedFractionalBar(450, 400, 450, 10);
  assert.equal(displayWidth(costSplit), 10);
  assert.equal(costSplit, "█▓▓▓▓▓▓▓▓▓");
  const tokSplit = renderTuiStackedFractionalBar(200, 50, 200, 12);
  assert.equal(displayWidth(tokSplit), 12);
  assert.equal(tokSplit, "█████████▓▓▓");
  const allAdj = renderTuiStackedFractionalBar(50, 50, 100, 10);
  assert.equal(displayWidth(allAdj), 10);
  assert.equal(allAdj, "▓▓▓▓▓     ");
  const noAdj = renderTuiStackedFractionalBar(50, 0, 100, 10);
  assert.equal(noAdj, "█████     ");
  assert.equal(renderTuiStackedFractionalBar(0, 0, 100, 10), "          ");

  const prevForceColor = process.env["FORCE_COLOR"];
  try {
    process.env["FORCE_COLOR"] = "1";
    configureColorPolicy({ color: true });
    const coloredSplit = renderTuiStackedFractionalBar(450, 400, 450, 10);
    assert.equal(displayWidth(coloredSplit), 10);
    assert.match(coloredSplit, /\u001b\[36m█\u001b\[39m\u001b\[33m█████████\u001b\[39m/);
  } finally {
    if (prevForceColor === undefined) delete process.env["FORCE_COLOR"];
    else process.env["FORCE_COLOR"] = prevForceColor;
    configureColorPolicy({ color: false });
  }

  const model = await getMultiModel();
  const state = applyAll(model, createLiteBrowserState(model), { type: "toggle-stats" });
  const frame = renderLiteFrame(model, state, { width: 130, height: 34 });
  const lines = frame.split("\n");
  // Every data row in the top quadrants shares identical column width before │ and aligned Adj$ / Hit columns
  const topHeaderLine = lines.find((line) => line.includes("Name") && line.includes("Bar(Adj$)"));
  assert.ok(topHeaderLine, "Quad panels should display aligned Bar(Adj$) column headers");
  const rightDividerIdx = topHeaderLine.indexOf("│");
  assert.ok(rightDividerIdx > 0);
  const topQuadLines = lines.filter((line) => line.includes("│") && line.includes("$") && !line.includes("Tot "));
  assert.ok(topQuadLines.length >= 2);
  for (const line of topQuadLines) {
    assert.equal(displayWidth(line.slice(0, line.indexOf("│"))), displayWidth(topHeaderLine.slice(0, rightDividerIdx)));
  }
});

test("TUI a:Anomalies cycles Anomalies/Families/Tools, drills into interactive Trace waterfall, and preserves S:Sessions Enter vs T", async () => {
  configureColorPolicy({ color: false });
  const claudeRoot = path.join(repoRoot, "mock_data", ".claude", "projects");
  const snapshot = await scanLiteHistory({
    homeDir: path.join(repoRoot, "mock_data", "empty-home"),
    hostname: "cchistory-lite-tui-trace-test",
    sourceRefs: ["claude_code", "codex"],
    sourceRoots: [
      { sourceRef: "claude_code", baseDir: claudeRoot },
      { sourceRef: "codex", baseDir: codexRoot },
    ],
    contextMode: "none",
    safeMode: true,
  });
  const model = new LiteBrowserModel(snapshot);
  const press = (st: LiteBrowserState, key: Parameters<typeof resolveLiteInputEffect>[1]): LiteBrowserState => {
    const eff = resolveLiteInputEffect(st, key);
    assert.equal(eff.type, "action", `Expected action for key ${JSON.stringify(key)}, got ${eff.type}`);
    return reduceLiteBrowserState(model, st, eff.action);
  };

  // 1. Open stats (i) → verify anomaly badge → press `a` to open Anomalies view
  let state = press(createLiteBrowserState(model), { input: "i", ctrl: false, shift: false });
  const quadFrame = renderLiteFrame(model, state, { width: 128, height: 30 });
  assert.match(quadFrame, /a:Anom\(\d+\)/);

  state = press(state, { input: "a", ctrl: false, shift: false });
  assert.equal(state.stats.view, "anomalies");
  const anomFrame = renderLiteFrame(model, state, { width: 128, height: 30 });
  assert.match(anomFrame, /▸ Diagnostics/);
  assert.match(anomFrame, /Cache:/);
  assert.match(anomFrame, /Main \d+s/);
  assert.match(anomFrame, /polling_loop|cache_miss_cliff/);
  assert.match(anomFrame, /Selected:/);

  // 2. Press `g` to cycle Families and Tools tabs
  state = press(state, { input: "g", ctrl: false, shift: false });
  assert.equal(state.stats.anomaliesTab, "families");
  const famFrame = renderLiteFrame(model, state, { width: 128, height: 30 });
  assert.match(famFrame, /\[Families \d+\]/);
  assert.match(famFrame, /Family:/);

  state = press(state, { input: "g", ctrl: false, shift: false });
  assert.equal(state.stats.anomaliesTab, "tools");
  const toolsFrame = renderLiteFrame(model, state, { width: 128, height: 30 });
  assert.match(toolsFrame, /\[Tools \d+\]/);
  assert.match(toolsFrame, /Pattern:/);

  // Cycle back to Anomalies tab and drill with Enter into Trace waterfall
  state = press(state, { input: "g", ctrl: false, shift: false });
  assert.equal(state.stats.anomaliesTab, "anomalies");
  state = press(state, { input: "", name: "return", ctrl: false, shift: false });
  assert.equal(state.stats.view, "trace");
  assert.equal(state.stats.traceReturnView, "anomalies");

  const wideTrace = renderLiteFrame(model, state, { width: 132, height: 30 });
  assert.match(wideTrace, /▸ Trace/);
  assert.match(wideTrace, /call\]/);
  assert.match(wideTrace, /CtxIn/);
  assert.match(wideTrace, /Cause \/ Tools/);
  // Pinned 2-line Selected Call Inspector shows #1 call details and causal tools
  assert.match(wideTrace, /#\d+ \d{2}:\d{2}:\d{2}/);

  // Narrow trace supports ←/→ column paging cleanly without overflowing width
  const narrowCore = renderLiteFrame(model, state, { width: 88, height: 22 });
  assert.match(narrowCore, /←\/→\[Core\]\|Tok/);
  state = press(state, { input: "", name: "right", ctrl: false, shift: false });
  assert.equal(state.stats.traceColPage, 1);
  const narrowTok = renderLiteFrame(model, state, { width: 88, height: 22 });
  assert.match(narrowTok, /←\/→Core\|\[Tok\]/);
  for (const line of narrowTok.split("\n")) {
    assert.ok(displayWidth(line) <= 88, `Narrow trace line exceeded 88 cols: ${line}`);
  }

  // Toggle `f` (anomalies-only) and `u` (subagents)
  state = press(state, { input: "f", ctrl: false, shift: false });
  assert.equal(state.stats.traceOnlyAnomalies, true);
  assert.match(renderLiteFrame(model, state, { width: 120, height: 26 }), /\[f:AnomOnly\]/);
  state = press(state, { input: "u", ctrl: false, shift: false });
  assert.equal(state.stats.traceIncludeSubagents, false);
  assert.match(renderLiteFrame(model, state, { width: 120, height: 26 }), /u:NoSub/);

  // Esc returns from Trace back to Anomalies
  state = press(state, { input: "", name: "escape", ctrl: false, shift: false });
  assert.equal(state.stats.view, "anomalies");

  // O from Anomalies opens the session in browse view
  const openedFromAnom = press(state, { input: "O", ctrl: false, shift: true });
  assert.equal(openedFromAnom.overlay, "none");

  // 3. S:Sessions preserves Enter -> open session, while T -> open Trace
  let sessState = press(state, { input: "S", ctrl: false, shift: true });
  assert.equal(sessState.stats.view, "sessions");
  const tracedFromSess = press(sessState, { input: "T", ctrl: false, shift: true });
  assert.equal(tracedFromSess.stats.view, "trace");
  assert.equal(tracedFromSess.stats.traceReturnView, "sessions");
  const backToSess = press(tracedFromSess, { input: "", name: "escape", ctrl: false, shift: false });
  assert.equal(backToSess.stats.view, "sessions");
  const openedFromSess = press(sessState, { input: "", name: "return", ctrl: false, shift: false });
  assert.equal(openedFromSess.overlay, "none");

  // 4. Browse view `T` opens Trace directly and `Esc` returns straight to browse view
  const fromBrowse = press(openedFromSess, { input: "T", ctrl: false, shift: true });
  assert.equal(fromBrowse.overlay, "stats");
  assert.equal(fromBrowse.stats.view, "trace");
  assert.equal(fromBrowse.stats.traceReturnOverlay, "none");
  const backToBrowse = press(fromBrowse, { input: "", name: "escape", ctrl: false, shift: false });
  assert.equal(backToBrowse.overlay, "none");

  // 5. Date/time quadrant renders Hit column, Reas replaces bare R, and bottom Legend stays pinned at identical line index across filters & views
  const dims = { width: 128, height: 28 };
  const quadBase = press(createLiteBrowserState(model), { input: "i", ctrl: false, shift: false });
  const quadFiltered = press(quadBase, { input: " ", ctrl: false, shift: false });
  const matrixSt = press(quadBase, { input: "v", ctrl: false, shift: false });
  const sessSt = press(quadBase, { input: "S", ctrl: false, shift: true });
  const anomSt = press(quadBase, { input: "a", ctrl: false, shift: false });
  const traceSt = press(anomSt, { input: "", name: "return", ctrl: false, shift: false });

  const quadBaseFrame = renderLiteFrame(model, quadBase, dims);
  assert.match(quadBaseFrame, /Time▼\s+Bar\(Adj\$\)\s+Tok\s+Adj\$\s+Hit/, "By day quadrant should include Hit column");
  assert.match(quadBaseFrame, /\bReas \d/);
  assert.doesNotMatch(quadBaseFrame, /· R \d/);

  const legendLineIndex = (st: LiteBrowserState): number => {
    const lines = renderLiteFrame(model, st, dims).split("\n");
    return lines.findIndex((line) => line.includes("Bar ") && line.includes("In=Input") && line.includes("Reas=Reasoning"));
  };
  const expectedIdx = legendLineIndex(quadBase);
  assert.ok(expectedIdx > 0, "Expected pinned Legend line in stats dashboard");
  for (const [label, st] of [
    ["quadFiltered", quadFiltered],
    ["matrix", matrixSt],
    ["sessions", sessSt],
    ["anomalies", anomSt],
    ["trace", traceSt],
  ] as const) {
    assert.equal(legendLineIndex(st), expectedIdx, `Legend line index drifted in ${label} view`);
  }
});

test("TUI S:Sessions marks delegated child sessions with sub in wide Signals column without changing layout", async () => {
  configureColorPolicy({ color: false });
  const snapshot = await scanLiteHistory({
    homeDir: path.join(repoRoot, "mock_data", "empty-home"),
    hostname: "cchistory-lite-tui-sub-signal-test",
    sourceRefs: ["antigravity"],
    sourceRoots: [{ sourceRef: "antigravity", baseDir: antigravityRoot }],
    contextMode: "none",
    safeMode: true,
  });
  const model = new LiteBrowserModel(snapshot);
  const state = applyAll(
    model,
    createLiteBrowserState(model),
    { type: "toggle-stats" },
    { type: "stats-set-view", view: "sessions" },
  );

  const wideFrame = renderLiteFrame(model, state, { width: 120, height: 30 });
  const wideLines = wideFrame.split("\n");
  for (const line of wideLines) {
    assert.ok(displayWidth(line) <= 120, `wide S:Sessions line overflowed 120 cols: ${line}`);
  }
  const parentRow = wideLines.find((line) => line.includes("1sub"));
  const subRow = wideLines.find((line) => line.includes("Duplicate deployment title") && /\bsub\b/u.test(line));
  assert.ok(parentRow, `expected parent row with 1sub signal:\n${wideFrame}`);
  assert.ok(subRow, `expected delegated child row with "sub" in Signals column:\n${wideFrame}`);
  assert.notEqual(subRow, parentRow, "delegated child row must be distinct from parent row");
  assert.doesNotMatch(subRow, /\[sub\]/, "wide Signals mode should not prefix the title with [sub]");
  assert.match(wideFrame, /Assistant-only fixture\s+antigravity-f…/, "turn-less session should link to its project");

  const narrowFrame = renderLiteFrame(model, state, { width: 96, height: 24 });
  for (const line of narrowFrame.split("\n")) {
    assert.ok(displayWidth(line) <= 96, `narrow S:Sessions line overflowed 96 cols: ${line}`);
  }
  assert.doesNotMatch(narrowFrame, /\[sub\]/, "narrow layout should keep title width intact");
});

test("Trace blocks invisible E/$ edit mode and reuses cached breakdown and trace objects across moves", async () => {
  configureColorPolicy({ color: false });
  const claudeRoot = path.join(repoRoot, "mock_data", ".claude", "projects");
  const snapshot = await scanLiteHistory({
    homeDir: path.join(repoRoot, "mock_data", "empty-home"),
    hostname: "cchistory-lite-tui-trace-cache-test",
    sourceRefs: ["claude_code", "codex"],
    sourceRoots: [
      { sourceRef: "claude_code", baseDir: claudeRoot },
      { sourceRef: "codex", baseDir: codexRoot },
    ],
    contextMode: "none",
    safeMode: true,
  });
  const model = new LiteBrowserModel(snapshot);

  const firstBreakdown = model.getUsageBreakdown();
  const secondBreakdown = model.getUsageBreakdown();
  assert.equal(secondBreakdown, firstBreakdown, "back-to-back live breakdown calls should reuse the cached snapshot");

  let state = applyAll(
    model,
    createLiteBrowserState(model),
    { type: "toggle-stats" },
    { type: "stats-set-view", view: "anomalies" },
    { type: "open-stats-trace" },
  );
  assert.equal(state.stats.view, "trace");
  assert.ok(state.stats.traceSessionId);

  const firstTrace = model.getSessionTrace({ sessionId: state.stats.traceSessionId });
  const secondTrace = model.getSessionTrace({ sessionId: state.stats.traceSessionId });
  assert.ok(firstTrace);
  assert.equal(secondTrace, firstTrace, "repeated trace lookups for the same session/flags should hit cache");

  const anomaliesOnlyTrace = model.getSessionTrace({
    sessionId: state.stats.traceSessionId,
    onlyAnomalies: true,
  });
  assert.notEqual(anomaliesOnlyTrace, firstTrace, "changing trace flags should bypass the previous cache entry");

  // E and $ have no visible edit bar in Trace, so they must not enter editing mode.
  assert.deepEqual(resolveLiteInputEffect(state, { input: "E", ctrl: false, shift: true }), { type: "none" });
  assert.deepEqual(resolveLiteInputEffect(state, { input: "$", ctrl: false, shift: false }), { type: "none" });
  assert.equal(state.stats.editing, undefined);

  // Subsequent Trace controls continue working normally.
  const toggleEffect = resolveLiteInputEffect(state, { input: "f", ctrl: false, shift: false });
  assert.equal(toggleEffect.type, "action");
  state = reduceLiteBrowserState(model, state, toggleEffect.action);
  assert.equal(state.stats.traceOnlyAnomalies, true);
});

test("runLiteTui stays responsive after burst scrolling in Trace and recovers from broken CSI before Ctrl+C", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-tui-trace-burst-"));
  try {
    const claudeRoot = path.join(repoRoot, "mock_data", ".claude", "projects");
    const snapshot = await scanLiteHistory({
      homeDir: path.join(repoRoot, "mock_data", "empty-home"),
      hostname: "cchistory-lite-tui-trace-burst-test",
      sourceRefs: ["claude_code", "codex"],
      sourceRoots: [
        { sourceRef: "claude_code", baseDir: claudeRoot },
        { sourceRef: "codex", baseDir: codexRoot },
      ],
      contextMode: "none",
      safeMode: true,
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const stdout: string[] = [];
    const stderr: string[] = [];
    let stage = 0;

    const runPromise = runLiteTui([], {
      cwd: tempDir,
      homeDir: tempDir,
      stdout: (text) => {
        stdout.push(text);
        const plain = stripAnsi(text);
        if (stage === 0 && plain.includes("▸ Projects")) {
          stage = 1;
          input.push("ia\r");
        } else if (stage === 1 && plain.includes("▸ Trace")) {
          stage = 2;
          input.push(`${"\x1b[B".repeat(50)}${"\x1b[<65;40;12M".repeat(10)}fu`);
        } else if (stage === 2 && plain.includes("[f:AnomOnly]") && plain.includes("u:NoSub")) {
          stage = 3;
          // Trailing broken CSI prefix before Ctrl+C must not swallow exit.
          input.push("\x1b[\x03");
        }
      },
      stderr: (text) => stderr.push(text),
      isInteractiveTerminal: true,
      input,
      output,
      columns: 132,
      rows: 30,
      scan: async () => snapshot,
    });

    const exitCode = await runPromise;
    assert.equal(exitCode, 0, stderr.join(""));
    assert.equal(stage, 3, "expected Trace burst scroll, toggles, and Ctrl+C exit to complete");
    const joined = stripAnsi(stdout.join(""));
    assert.match(joined, /▸ Trace/);
    assert.match(joined, /\[f:AnomOnly\]/);
    assert.match(joined, /u:NoSub/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Matrix reuses each sort order across cursor moves and sort switches", async () => {
  const model = await getMultiModel();
  const state = applyAll(
    model, createLiteBrowserState(model), { type: "toggle-stats" }, { type: "stats-set-view", view: "matrix" },
  );
  const original = resolveStatsViewData(model, state.stats).matrixRows;
  assert.ok(original.length > 1);
  const originalKeys = original.map(row => row.keys);
  const byLabel = { ...state.stats, sortBy: "label" as const };
  const { matrixDimensions, matrixRows } = resolveStatsViewData(model, byLabel);
  const expected = model.snapshot.getUsageMatrix(matrixDimensions, { now_ms: model.statsNowMs }, "label");
  assert.deepEqual(matrixRows.map(row => row.keys), expected.rows.map(row => row.keys));
  const moved = reduceLiteBrowserState(model, { ...state, stats: byLabel }, { type: "stats-move", delta: 1 });
  assert.equal(resolveStatsViewData(model, moved.stats).matrixRows, matrixRows, "cursor moves should reuse sorted rows");
  assert.equal(resolveStatsViewData(model, state.stats).matrixRows, original);
  assert.deepEqual(original.map(row => row.keys), originalKeys);
  assert.equal(resolveStatsViewData(model, byLabel).matrixRows, matrixRows);
});

test("TUI stats pins nowMs to snapshot preparation, skips breakdown recompute on sort/views/pure actions, and uses single-axis peer rollups", async () => {
  const claudeRoot = path.join(repoRoot, "mock_data", ".claude", "projects");
  const snapshot = await scanLiteHistory({
    homeDir: path.join(repoRoot, "mock_data", "empty-home"),
    hostname: "cchistory-lite-tui-cache-boundary-test",
    sourceRefs: ["claude_code", "codex"],
    sourceRoots: [
      { sourceRef: "claude_code", baseDir: claudeRoot },
      { sourceRef: "codex", baseDir: codexRoot },
    ],
    contextMode: "none",
    safeMode: true,
  });

  let breakdownComputeCalls = 0;
  let diagnosticsComputeCalls = 0;
  let rollupComputeCalls = 0;
  let matrixComputeCalls = 0;
  const origBreakdown = snapshot.getUsageBreakdown.bind(snapshot);
  const origDiagnostics = snapshot.getUsageDiagnostics.bind(snapshot);
  const origRollup = snapshot.getUsageRollup.bind(snapshot);
  const origMatrix = snapshot.getUsageMatrix.bind(snapshot);
  snapshot.getUsageBreakdown = ((...args) => {
    breakdownComputeCalls += 1;
    return origBreakdown(...args);
  }) as typeof snapshot.getUsageBreakdown;
  snapshot.getUsageDiagnostics = ((...args) => {
    diagnosticsComputeCalls += 1;
    return origDiagnostics(...args);
  }) as typeof snapshot.getUsageDiagnostics;
  snapshot.getUsageRollup = ((...args) => {
    rollupComputeCalls += 1;
    return origRollup(...args);
  }) as typeof snapshot.getUsageRollup;
  snapshot.getUsageMatrix = ((...args) => {
    matrixComputeCalls += 1;
    return origMatrix(...args);
  }) as typeof snapshot.getUsageMatrix;

  const model = new LiteBrowserModel(snapshot);
  let state = applyAll(model, createLiteBrowserState(model), { type: "toggle-stats" });

  // First render populates shared core breakdown + diagnostics once (no matrix/session rollup).
  renderLiteFrame(model, state, { width: 132, height: 34 });
  assert.equal(breakdownComputeCalls, 1);
  assert.equal(diagnosticsComputeCalls, 1);
  assert.equal(rollupComputeCalls, 0);
  assert.equal(matrixComputeCalls, 0);

  // Advancing Date.now() by 5 minutes must NOT expire the snapshot-anchored cache.
  const realDateNow = Date.now;
  Date.now = () => realDateNow() + 5 * 60_000;
  try {
    // Pure reducer transitions (sort, quadrant focus, bar metric, view switches) do not recompute breakdown/diagnostics.
    state = applyAll(
      model,
      state,
      { type: "stats-cycle-sort" },
      { type: "stats-toggle-bar-metric" },
      { type: "stats-focus-quadrant", quadrant: "project" },
      { type: "stats-toggle-view", view: "anomalies" },
      { type: "stats-toggle-view", view: "multipliers" },
      { type: "stats-set-view", view: "quad" },
    );
    renderLiteFrame(model, state, { width: 132, height: 34, now: model.statsNowMs + 5 * 60_000 });
    assert.equal(breakdownComputeCalls, 1, "sort/view/focus switches should hit shared breakdown cache");
    assert.equal(diagnosticsComputeCalls, 1, "sort/view/focus switches should hit shared diagnostics cache");

    // Matrix and Sessions compute lazily only when opened, without re-running breakdown or diagnostics.
    state = reduceLiteBrowserState(model, state, { type: "stats-set-view", view: "matrix" });
    renderLiteFrame(model, state, { width: 132, height: 34 });
    assert.equal(matrixComputeCalls, 1);
    assert.equal(breakdownComputeCalls, 1);
    assert.equal(diagnosticsComputeCalls, 1);

    state = reduceLiteBrowserState(model, state, { type: "stats-set-view", view: "sessions" });
    renderLiteFrame(model, state, { width: 132, height: 34 });
    assert.equal(rollupComputeCalls, 1);
    assert.equal(breakdownComputeCalls, 1);
    assert.equal(diagnosticsComputeCalls, 1);

    // Selecting 1 project in quad view computes 1 filtered breakdown/diagnostics + 1 lightweight peer rollup (not a 2nd unfiltered breakdown).
    state = applyAll(
      model,
      state,
      { type: "stats-set-view", view: "quad" },
      { type: "stats-focus-quadrant", quadrant: "project" },
      { type: "stats-toggle-selection" },
    );
    renderLiteFrame(model, state, { width: 132, height: 34 });
    assert.equal(state.stats.filters.projectIds.length, 1);
    assert.equal(breakdownComputeCalls, 2, "selecting 1 project should run only 1 filtered breakdown, not a 2nd full unfiltered breakdown");
    assert.equal(diagnosticsComputeCalls, 2, "peer project rollup should not run diagnostics");
    assert.equal(rollupComputeCalls, 2, "peer project choices should use lightweight single-dimension rollup");

    // Switching time bucket (`b`) reuses cached diagnostics while recomputing breakdown for the new bucket.
    state = reduceLiteBrowserState(model, state, { type: "stats-cycle-time-bucket" });
    renderLiteFrame(model, state, { width: 132, height: 34 });
    assert.equal(diagnosticsComputeCalls, 2, "changing time bucket with no pinned timeKeys should reuse diagnostics cache");
    assert.equal(breakdownComputeCalls, 3);

    // P0 regression: Matrix view renders exact dimension column headers across all 4 matrixGroup modes.
    state = applyAll(model, state, { type: "stats-clear-filters" }, { type: "stats-set-view", view: "matrix" });
    const pmHeader = stripAnsi(renderLiteFrame(model, state, { width: 140, height: 30 }));
    assert.match(pmHeader, /Project\s+Model\s+In/);
    state = reduceLiteBrowserState(model, state, { type: "stats-cycle-matrix-group" }); // model_time
    const mtHeader = stripAnsi(renderLiteFrame(model, state, { width: 140, height: 30 }));
    assert.match(mtHeader, /Model\s+Day\s+In/);
    assert.doesNotMatch(mtHeader, /^\s*Project\s+Model\s+In/m);
    state = reduceLiteBrowserState(model, state, { type: "stats-cycle-matrix-group" }); // project_time
    const ptHeader = stripAnsi(renderLiteFrame(model, state, { width: 140, height: 30 }));
    assert.match(ptHeader, /Project\s+Day\s+In/);
    state = reduceLiteBrowserState(model, state, { type: "stats-cycle-matrix-group" }); // all_4
    const all4Header = stripAnsi(renderLiteFrame(model, state, { width: 150, height: 30 }));
    assert.match(all4Header, /Project\s+Model\s+Src\s+Day\s+In/);

    // P1 regression: moving in non-quad views must not clobber quad cursors when a quad filter is active.
    state = applyAll(
      model,
      state,
      { type: "stats-set-view", view: "quad" },
      { type: "stats-focus-quadrant", quadrant: "project" },
      { type: "stats-move", delta: 1 },
      { type: "stats-toggle-selection" },
    );
    const savedProjectCursor = state.stats.cursors.project;
    assert.ok(savedProjectCursor >= 1, "expected project cursor >= 1");
    state = applyAll(
      model,
      state,
      { type: "stats-set-view", view: "sessions" },
      { type: "stats-move", delta: 1 },
      { type: "stats-set-view", view: "quad" },
    );
    assert.equal(state.stats.cursors.project, savedProjectCursor, "non-quad movement must preserve quad project cursor");

    // P1 regression: open-stats-trace clamps out-of-range session/anomaly cursors safely.
    state = {
      ...state,
      stats: {
        ...state.stats,
        view: "sessions",
        cursors: { ...state.stats.cursors, sessions: 999 },
      },
    };
    const tracedFromOversizedCursor = reduceLiteBrowserState(model, state, { type: "open-stats-trace" });
    assert.equal(tracedFromOversizedCursor.stats.view, "trace");
    assert.ok(tracedFromOversizedCursor.stats.traceSessionId);

    // P1 regression: statsNowMs keeps sub-minute prepared_at precision (no minute flooring).
    assert.equal(model.statsNowMs, Date.parse(snapshot.readIdentity.prepared_at));
  } finally {
    Date.now = realDateNow;
  }
});
