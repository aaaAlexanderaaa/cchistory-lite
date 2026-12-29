#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import type {
  UsageCalendarColorBy,
  UsageCalendarFillMode,
  UsageCalendarMetric,
  UsageCalendarPalette,
  UsageCalendarTheme,
  UsagePricingConfig,
  UsageTimePreset,
} from "@cchistory/domain";
import {
  buildLiveSnapshot,
  buildPricingConfigTemplate,
  collectLocalProjectGitRemotes,
  createMergedUsageDataset,
  formatScanGuardWarning,
  loadUsageDigests,
  mergeUsagePricingConfigs,
  parseDateEnd,
  parseDateOrRelativeStart,
  parseUsagePricingInput,
  resolveUsageTimezone,
  scanLiteHistory,
  type LiteSourceRoot,
  type LiveHistorySnapshot,
  type MergedUsageDataset,
  type ScanLiteHistoryOptions,
} from "@cchistory/live-runtime";
import { copyTextToClipboard, type ClipboardCopyResult } from "./clipboard.js";
import { configureColorPolicy } from "./colors.js";
import { KeyDecoder, type LiteKey } from "./keys.js";
import { resolveLiteInputEffect } from "./input.js";
import { LiteBrowserModel } from "./model.js";
import { BANNER_TITLE, DEFAULT_HEIGHT, DEFAULT_WIDTH, renderLiteFrame, type LiteScrollReconciliation } from "./render.js";
import {
  createLiteBrowserState,
  getSelectedSession,
  getSelectedTurn,
  reduceLiteBrowserState,
  type LiteBrowserAction,
  type LiteBrowserState,
} from "./state.js";
import { VERSION } from "./version.js";

export { VERSION } from "./version.js";

/** How long a lone `ESC` waits before it stops looking like a cursor sequence. */
export const ESCAPE_FLUSH_MS = 40;

const ENTER_ALTERNATE_SCREEN = "\x1b[?1049h";
const LEAVE_ALTERNATE_SCREEN = "\x1b[?1049l";
const ENTER_ALTERNATE_SCROLL = "\x1b[?1007h";
const LEAVE_ALTERNATE_SCROLL = "\x1b[?1007l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const CURSOR_HOME = "\x1b[H";
const ERASE_LINE_RIGHT = "\x1b[K";
const ERASE_BELOW = "\x1b[J";
const ERASE_SCREEN = "\x1b[2J";

export interface LiteTuiIo {
  cwd: string;
  homeDir?: string;
  hostname?: string;
  stdout: (value: string) => void;
  stderr: (value: string) => void;
  isInteractiveTerminal: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** Terminal size overrides; used by tests and by non-TTY snapshot rendering. */
  columns?: number;
  rows?: number;
  /** Stats sample this clock once per snapshot. Browser timestamps follow each repaint. */
  now?: () => number;
  scan?: (options: ScanLiteHistoryOptions) => Promise<LiveHistorySnapshot>;
  copyToClipboard?: (text: string) => Promise<ClipboardCopyResult>;
}

interface ParsedArgs {
  sourceRoots: LiteSourceRoot[];
  sourceRefs: string[];
  homeDirOverride?: string;
  hostId?: string;
  withGit: boolean;
  digestPaths: string[];
  noLocal: boolean;
  directoryScope?: string;
  safeMode: boolean;
  limitFiles?: number;
  pricingFiles: string[];
  noBuiltinRules: boolean;
  quotaUsd?: number;
  openStats: boolean;
  openCalendar: boolean;
  statsSince?: UsageTimePreset;
  statsStartRaw?: string;
  statsEndRaw?: string;
  statsFromRaw?: string;
  statsToRaw?: string;
  statsSinceRaw?: string;
  calendarColorBy?: UsageCalendarColorBy;
  calendarMetric?: UsageCalendarMetric;
  calendarFillMode?: UsageCalendarFillMode;
  calendarTheme?: UsageCalendarTheme;
  calendarPalette?: UsageCalendarPalette;
  calendarLayout?: "3x1" | "2x1" | "1x1";
  projectRef?: string;
  sessionRef?: string;
  turnRef?: string;
  searchQuery?: string;
  color?: boolean;
  help: boolean;
  version: boolean;
}

class TuiUsageError extends Error {}

async function loadTuiPricingConfig(
  pricingFiles: readonly string[],
  cwd: string,
  homeDir: string | undefined,
  noBuiltinRules = false,
): Promise<UsagePricingConfig | undefined> {
  const paths: string[] = [];
  const envFile = process.env.CCHISTORY_PRICING_CONFIG?.trim();
  if (envFile) paths.push(envFile);
  for (const entry of pricingFiles) paths.push(entry);
  if (paths.length === 0) {
    return noBuiltinRules ? { schema: "cchistory-lite-pricing/v2", use_builtin_rules: false } : undefined;
  }

  const home = homeDir ?? os.homedir();
  const layers: UsagePricingConfig[] = [];
  for (const rawPath of paths) {
    const expanded = rawPath === "~" ? home : rawPath.startsWith("~/") || rawPath.startsWith("~\\") ? path.join(home, rawPath.slice(2)) : rawPath;
    const resolved = path.resolve(cwd, expanded);
    let content: string;
    try {
      content = await readFile(resolved, "utf8");
    } catch (error) {
      throw new TuiUsageError(`Cannot read pricing file ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      layers.push(parseUsagePricingInput(JSON.parse(content)));
    } catch (error) {
      throw new TuiUsageError(`Invalid pricing JSON in ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (noBuiltinRules) {
    layers.push({ schema: "cchistory-lite-pricing/v2", use_builtin_rules: false });
  }
  return mergeUsagePricingConfigs(...layers);
}

export async function runLiteTui(argv: string[], io: LiteTuiIo = defaultIo()): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv, io.cwd, io.homeDir);
  } catch (error) {
    io.stderr(`${errorMessage(error)}\n`);
    return error instanceof TuiUsageError ? 2 : 1;
  }

  if (parsed.help) {
    io.stdout(renderHelp());
    return 0;
  }
  if (parsed.version) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }

  // Piped output never gets escape codes; an interactive terminal does unless
  // NO_COLOR or --no-color says otherwise.
  configureColorPolicy({ color: parsed.color ?? io.isInteractiveTerminal });

  try {
    const pricingConfig = await loadTuiPricingConfig(
      parsed.pricingFiles,
      io.cwd,
      io.homeDir,
      parsed.noBuiltinRules,
    );
    const scan = io.scan ?? scanLiteHistory;
    const effectiveHomeDir = parsed.homeDirOverride ?? io.homeDir;
    const effectiveHostId = parsed.hostId ?? io.hostname ?? os.hostname();
    const scanOptions: ScanLiteHistoryOptions = {
      homeDir: effectiveHomeDir,
      hostname: io.hostname,
      sourceRoots: parsed.sourceRoots,
      sourceRefs: parsed.sourceRefs,
      directoryScope: parsed.directoryScope,
      safeMode: parsed.safeMode,
      limitFiles: parsed.limitFiles,
      contextMode: "none",
      scanGuard: { profile: "light" },
      // Startup warnings land on stderr before the alternate screen is entered;
      // the refresh path overrides this to report on the status line instead.
      onScanGuardEvent: (event) => {
        if (event.type === "warn") io.stderr(`${formatScanGuardWarning(event.assessment)}\n`);
      },
      onProgress: io.isInteractiveTerminal
        ? (event) => io.stderr(formatProgress(event))
        : undefined,
    };

    const loadDataset = async (snap: LiveHistorySnapshot | undefined): Promise<MergedUsageDataset | undefined> => {
      if (parsed.digestPaths.length === 0 && !parsed.noLocal) return undefined;
      const digests = await loadUsageDigests(parsed.digestPaths, {
        cwd: io.cwd,
        homeDir: effectiveHomeDir,
      }).catch((error) => {
        throw new TuiUsageError(error instanceof Error ? error.message : String(error));
      });
      const localGitRemotes = parsed.withGit && snap ? await collectLocalProjectGitRemotes(snap) : undefined;
      return createMergedUsageDataset({
        snapshot: parsed.noLocal ? undefined : snap,
        localHostId: effectiveHostId,
        localProjectGitRemotes: localGitRemotes,
        digests,
      });
    };

    const makeEmptySnapshot = (): LiveHistorySnapshot => {
      const nowIso = new Date(io.now?.() ?? Date.now()).toISOString();
      return buildLiveSnapshot({
        host: {
          id: effectiveHostId,
          hostname: effectiveHostId,
          os: process.platform,
          first_seen: nowIso,
          last_seen: nowIso,
        },
        sources: [],
      });
    };

    const snapshot = parsed.noLocal ? makeEmptySnapshot() : await scan(scanOptions);
    const mergedUsage = await loadDataset(parsed.noLocal ? undefined : snapshot);
    const includeSessionRefs = parsed.sessionRef ? [parsed.sessionRef] : undefined;
    const model = new LiteBrowserModel(snapshot, {
      includeSessionRefs,
      statsNowMs: io.now?.(),
      pricingConfig,
      quotaLimitUsd: parsed.quotaUsd,
      directoryScope: parsed.directoryScope,
      mergedUsage,
    });
    const state = applyEntryPoints(model, createLiteBrowserState(model), parsed);

    if (!io.isInteractiveTerminal) {
      io.stdout(`${renderLiteFrame(model, state, resolveDimensions(io))}\n`);
      return 0;
    }

    return await runInteractive({
      io,
      scan,
      scanOptions,
      model,
      state,
      includeSessionRefs,
      pricingConfig,
      quotaLimitUsd: parsed.quotaUsd,
      directoryScope: parsed.directoryScope,
      noLocal: parsed.noLocal,
      loadDataset,
      makeEmptySnapshot,
    });
  } catch (error) {
    io.stderr(`${errorMessage(error)}\n`);
    return error instanceof TuiUsageError ? 2 : 1;
  }
}

// ── Interactive session ──

interface InteractiveOptions {
  io: LiteTuiIo;
  scan: (options: ScanLiteHistoryOptions) => Promise<LiveHistorySnapshot>;
  scanOptions: ScanLiteHistoryOptions;
  model: LiteBrowserModel;
  state: LiteBrowserState;
  includeSessionRefs?: readonly string[];
  pricingConfig?: UsagePricingConfig;
  quotaLimitUsd?: number;
  directoryScope?: string;
  noLocal?: boolean;
  loadDataset?: (snap: LiveHistorySnapshot | undefined) => Promise<MergedUsageDataset | undefined>;
  makeEmptySnapshot?: () => LiveHistorySnapshot;
}

async function runInteractive(options: InteractiveOptions): Promise<number> {
  const { io, scan, scanOptions } = options;
  let model = options.model;
  let state = options.state;

  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const rawInput = input as NodeJS.ReadableStream & {
    isRaw?: boolean;
    readableFlowing?: boolean;
    setRawMode?(mode: boolean): void;
  };
  const wasFlowing = rawInput.readableFlowing === true;
  const resizable = output as NodeJS.WritableStream & {
    on?(event: "resize", listener: () => void): unknown;
    off?(event: "resize", listener: () => void): unknown;
  };

  let previousFrame = "";
  let interrupted = false;
  let finished = false;
  let exitPrintLine: string | undefined;
  let resolveExit: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  const paint = (force = false) => {
    if (finished) return;
    const dimensions = resolveDimensions(io);
    const scroll: LiteScrollReconciliation = {};
    const frame = renderLiteFrame(model, state, dimensions, scroll);
    // Reconcile scroll offsets the reducer could only express as a bottom
    // sentinel: write the renderer's real clamped maximum back into state so a
    // jump-to-last does not leave the pane pinned at the bottom forever.
    if (scroll.conversationScrollOffset !== undefined) {
      state = { ...state, conversationScrollOffset: scroll.conversationScrollOffset };
    }
    if (scroll.detailScrollOffset !== undefined) {
      state = { ...state, detailScrollOffset: scroll.detailScrollOffset };
    }
    if (scroll.overlayScrollOffset !== undefined) {
      state = { ...state, overlayScrollOffset: scroll.overlayScrollOffset };
    }
    if (!force && frame === previousFrame) return;
    previousFrame = frame;
    const painted = frame
      .split("\n")
      .map((line) => `${line}${ERASE_LINE_RIGHT}`)
      .join("\r\n");
    io.stdout(`${CURSOR_HOME}${painted}${ERASE_BELOW}`);
  };

  let deferNavigationPaint = false;
  let pendingPaint = false;

  const flushDeferredPaint = () => {
    if (!pendingPaint || finished) return;
    pendingPaint = false;
    paint();
  };

  const dispatch = (action: LiteBrowserAction) => {
    state = reduceLiteBrowserState(model, state, action);
    if (deferNavigationPaint && isRepeatableNavigationAction(action)) {
      pendingPaint = true;
      return;
    }
    pendingPaint = false;
    paint();
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    resolveExit?.();
  };

  // ── Async work: refresh and on-demand context ──

  let busy = false;

  const refresh = async () => {
    if (busy) return;
    busy = true;
    dispatch({ type: "set-status", status: { kind: "busy", text: "Refreshing from native source data…" } });
    const refreshWarnings: string[] = [];
    try {
      const replacement = options.noLocal
        ? (options.makeEmptySnapshot?.() ?? model.snapshot)
        : await scan({
            ...scanOptions,
            onProgress: undefined,
            onScanGuardEvent: (event) => {
              if (event.type === "warn") refreshWarnings.push(formatScanGuardWarning(event.assessment));
            },
          });
      const mergedUsage = options.loadDataset
        ? await options.loadDataset(options.noLocal ? undefined : replacement)
        : undefined;
      // Assign only after the rescan resolves: a failed refresh must leave the
      // previous complete snapshot in place. A scan-guard refusal rejects the
      // same way, so it keeps the previous snapshot too.
      model = new LiteBrowserModel(replacement, {
        includeSessionRefs: options.includeSessionRefs,
        statsNowMs: io.now?.(),
        pricingConfig: options.pricingConfig,
        quotaLimitUsd: options.quotaLimitUsd,
        directoryScope: options.directoryScope,
        mergedUsage,
      });
      state = createLiteBrowserState(model);
      dispatch({
        type: "set-status",
        status: { kind: "info", text: refreshWarnings[0] ?? "Snapshot refreshed." },
      });
    } catch (error) {
      dispatch({
        type: "set-status",
        status: { kind: "error", text: `Refresh failed; previous snapshot retained: ${errorMessage(error)}` },
      });
    } finally {
      busy = false;
    }
  };

  const loadContext = async () => {
    const entry = getSelectedTurn(model, state);
    if (!entry || options.noLocal) return;
    if (entry.turn === null || model.hasContext(entry.turn.id)) {
      dispatch({ type: "drill" });
      return;
    }
    if (busy) return;
    busy = true;
    const turnId = entry.turn.id;
    dispatch({ type: "set-status", status: { kind: "busy", text: "Loading full session context…" } });
    try {
      const session = model.getSession(entry.turn.session_id);
      const source = model.snapshot.getSource(entry.turn.source_id);
      if (!session || !source) {
        dispatch({ type: "set-status", status: { kind: "error", text: "Context unavailable for this turn." } });
        return;
      }
      // Only forward explicit --source-root overrides for this slot when the initial
      // scan used them; synthesizing sourceRoots from source.base_dir would mark the
      // primary root as explicit and hide sessions discovered via supplemental roots.
      const matchingExplicitRoots = scanOptions.sourceRoots?.filter(
        (override) =>
          override.sourceRef === source.slot_id ||
          override.sourceRef === source.platform ||
          override.sourceRef === source.id,
      );
      const detailed = await scan({
        ...scanOptions,
        // A targeted rescan is already narrowed by source and session; keeping
        // --limit-files here would truncate the very files it needs.
        limitFiles: undefined,
        sourceRoots: matchingExplicitRoots?.length ? matchingExplicitRoots : undefined,
        sourceRefs: [source.slot_id],
        contextMode: "full",
        sessionRefs: [session.source_session_id ?? session.id],
        // Bounded single-session probe: bypass the scan lock and the pre-flight
        // estimate like an exact-id show.
        scanGuard: { profile: "full", bypass: true },
        onProgress: undefined,
      });
      model.putContexts(detailed.data.contexts);
      // The scan above can take seconds, during which the user may have tabbed
      // away or retreated. Only drill into the conversation if they are still on
      // this turn's detail pane, so a finished load never navigates them
      // somewhere they did not ask to go. The context is cached either way.
      const current = getSelectedTurn(model, state);
      if (state.focusPane === "detail" && current?.turn?.id === turnId) {
        state = reduceLiteBrowserState(model, state, { type: "drill" });
      }
      dispatch({ type: "clear-status" });
    } catch (error) {
      dispatch({ type: "set-status", status: { kind: "error", text: `Context load failed: ${errorMessage(error)}` } });
    } finally {
      busy = false;
    }
  };

  // ── Terminal setup ──

  const setRawMode = (enabled: boolean) => {
    if (typeof rawInput.setRawMode === "function") rawInput.setRawMode(enabled);
  };

  const restoreTerminal = () => {
    setRawMode(false);
    io.stdout(`${LEAVE_ALTERNATE_SCROLL}${SHOW_CURSOR}${LEAVE_ALTERNATE_SCREEN}`);
  };

  const decoder = new KeyDecoder();
  let escapeTimer: NodeJS.Timeout | undefined;

  const exportPricing = async (destination: string) => {
    dispatch({ type: "stats-edit-cancel" });
    const home = io.homeDir ?? os.homedir();
    const expanded =
      destination === "~"
        ? home
        : destination.startsWith("~/") || destination.startsWith("~\\")
          ? path.join(home, destination.slice(2))
          : destination;
    const resolved = path.resolve(io.cwd, expanded);
    try {
      await assertSafeTuiExportDestination(resolved, model.snapshot, home);
      const effectiveQuota = state.stats.quotaUsdOverride ?? options.quotaLimitUsd;
      const merged = mergeUsagePricingConfigs(options.pricingConfig, {
        schema: "cchistory-lite-pricing/v2",
        timezone: model.defaultTimezone,
        ...(state.stats.useBuiltinRulesOverride !== undefined
          ? { use_builtin_rules: state.stats.useBuiltinRulesOverride }
          : {}),
        ...(state.stats.ruleOverrides.length > 0 ? { rules: [...state.stats.ruleOverrides] } : {}),
        aliases: { ...state.stats.customAliases },
        multipliers: { ...state.stats.multiplierOverrides },
        quota: {
          week_mode: state.stats.weekMode,
          ...(effectiveQuota !== undefined ? { custom_usd: effectiveQuota } : {}),
        },
      });
      const breakdown = model.getUsageBreakdown({
        timePreset: state.stats.timePreset,
        timeBucket: state.stats.timeBucket,
        weekMode: state.stats.weekMode,
        matrixDimensions: [],
        includeSessions: false,
        useBuiltinRulesOverride: state.stats.useBuiltinRulesOverride,
        ruleOverrides: state.stats.ruleOverrides,
        customAliases: state.stats.customAliases,
        multiplierOverrides: state.stats.multiplierOverrides,
        quotaUsdOverride: state.stats.quotaUsdOverride,
      });
      const template = buildPricingConfigTemplate(breakdown.model_resolutions, merged, model.defaultTimezone);
      await writeFile(resolved, `${JSON.stringify(template, null, 2)}\n`, "utf8");
      dispatch({
        type: "set-status",
        status: { kind: "info", text: `Exported pricing config to ${resolved} (reuse via --pricing)` },
      });
    } catch (error) {
      dispatch({
        type: "set-status",
        status: { kind: "error", text: `Pricing export failed: ${errorMessage(error)}` },
      });
    }
  };

  const resolveSelectedSessionForAction = () => {
    const turn = getSelectedTurn(model, state);
    if (turn?.session) return turn.session;
    if (turn?.turn) return model.getSession(turn.turn.session_id);
    return state.mode === "browse" ? getSelectedSession(model, state)?.session : undefined;
  };

  const performCopy = async (text: string, label: string) => {
    const result = io.copyToClipboard
      ? await io.copyToClipboard(text)
      : await copyTextToClipboard(text, {
          writeOsc52: io.isInteractiveTerminal ? (seq) => io.stdout(seq) : undefined,
        });
    if (result.ok) {
      dispatch({ type: "set-status", status: { kind: "info", text: `Copied ${label} (${result.via}).` } });
    } else {
      dispatch({ type: "set-status", status: { kind: "error", text: `Clipboard unavailable; press R to print resume on exit.` } });
    }
  };

  const copyResume = async () => {
    const session = resolveSelectedSessionForAction();
    if (!session) {
      dispatch({ type: "set-status", status: { kind: "error", text: "No session selected to copy." } });
      return;
    }
    const text = session.resume_command ?? session.id;
    const label = session.resume_command ? "resume command" : "session ID";
    await performCopy(text, label);
  };

  const copyContent = async () => {
    const entry = getSelectedTurn(model, state);
    if (!entry) {
      dispatch({ type: "set-status", status: { kind: "error", text: "No turn selected to copy." } });
      return;
    }
    if (entry.turn === null) {
      await performCopy(entry.evidence.text, "assistant reply");
      return;
    }
    const parts = [`User:\n${entry.turn.canonical_text.trim()}`];
    const ctx = model.getTurnContext(entry.turn.id);
    if (ctx && ctx.assistant_replies.length > 0) {
      for (const reply of ctx.assistant_replies) {
        parts.push(`Assistant (${reply.model}):\n${(reply.canonical_text || reply.content || reply.content_preview).trim()}`);
      }
      await performCopy(parts.join("\n\n"), "turn Q&A");
    } else {
      await performCopy(parts.join("\n\n"), "prompt (press Enter on Detail first to include replies)");
    }
  };

  const toggleSearchScope = async () => {
    if (options.noLocal) {
      dispatch({ type: "set-status", status: { kind: "info", text: "Usage digests contain no conversation text (--no-local)." } });
      return;
    }
    if (state.searchScope === "conversation") {
      dispatch({ type: "set-search-scope", scope: "prompts" });
      dispatch({ type: "set-status", status: { kind: "info", text: "Search scope: titles & prompts." } });
      return;
    }
    if (model.hasConversationEvidence) {
      dispatch({ type: "set-search-scope", scope: "conversation" });
      dispatch({ type: "set-status", status: { kind: "info", text: "Search scope: prompts + assistant replies." } });
      return;
    }
    if (busy) return;
    busy = true;
    dispatch({
      type: "set-status",
      status: { kind: "busy", text: "Loading assistant replies for full-conversation search…" },
    });
    try {
      const replacement = await scan({
        ...scanOptions,
        contextMode: "none",
        retainConversationEvidence: true,
        onProgress: undefined,
      });
      // Scope toggles upgrade the local projection, not the imported digest set.
      const previous = model.mergedUsage;
      const mergedUsage = previous && createMergedUsageDataset({
        snapshot: replacement, digests: previous.digests, localHostId: previous.localHostId,
        localProjectGitRemotes: previous.localProjectGitRemotes,
      });
      model = new LiteBrowserModel(replacement, {
        includeSessionRefs: options.includeSessionRefs,
        statsNowMs: io.now?.(),
        pricingConfig: options.pricingConfig,
        quotaLimitUsd: options.quotaLimitUsd,
        directoryScope: options.directoryScope,
        mergedUsage,
      });
      state = reduceLiteBrowserState(model, state, { type: "set-search-scope", scope: "conversation" });
      dispatch({
        type: "set-status",
        status: { kind: "info", text: "Search scope: prompts + assistant replies." },
      });
    } catch (error) {
      dispatch({
        type: "set-status",
        status: { kind: "error", text: `Reply search load failed: ${errorMessage(error)}` },
      });
    } finally {
      busy = false;
    }
  };

  const handleKey = (key: LiteKey) => {
    const effect = resolveLiteInputEffect(state, key);
    if (effect.type === "none") return;
    if (effect.type === "action") {
      dispatch(effect.action);
      return;
    }
    flushDeferredPaint();
    if (effect.type === "exit") {
      finish();
      return;
    }
    if (effect.type === "exit-print-resume") {
      const session = resolveSelectedSessionForAction();
      if (!session) {
        dispatch({ type: "set-status", status: { kind: "error", text: "No session selected to resume." } });
        return;
      }
      exitPrintLine = session.resume_command ?? session.id;
      finish();
      return;
    }
    if (effect.type === "refresh") {
      void refresh();
      return;
    }
    if (effect.type === "load-context") {
      void loadContext();
      return;
    }
    if (effect.type === "export-pricing") {
      void exportPricing(effect.destination);
      return;
    }
    if (effect.type === "copy-resume") {
      void copyResume();
      return;
    }
    if (effect.type === "copy-content") {
      void copyContent();
      return;
    }
    if (effect.type === "toggle-search-scope") {
      void toggleSearchScope();
    }
  };

  const onData = (chunk: Buffer | string) => {
    if (escapeTimer) {
      clearTimeout(escapeTimer);
      escapeTimer = undefined;
    }
    const keys = decoder.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    deferNavigationPaint = keys.length > 1;
    try {
      for (const key of keys) {
        const prevState = state;
        try {
          handleKey(key);
        } catch (error) {
          state = reduceLiteBrowserState(model, prevState, {
            type: "set-status",
            status: { kind: "error", text: `Action failed: ${errorMessage(error)}` },
          });
          pendingPaint = false;
          try {
            paint(true);
          } catch {
            // Keep session alive even if a single repaint throws.
          }
        }
        if (finished) return;
      }
    } finally {
      deferNavigationPaint = false;
      try {
        flushDeferredPaint();
      } catch (error) {
        state = reduceLiteBrowserState(model, state, {
          type: "set-status",
          status: { kind: "error", text: `Render failed: ${errorMessage(error)}` },
        });
      }
    }
    if (decoder.pending.startsWith("\x1b")) {
      escapeTimer = setTimeout(() => {
        const pending = decoder.flushPendingEscape();
        if (pending) handleKey(pending);
      }, ESCAPE_FLUSH_MS);
      escapeTimer.unref?.();
    }
  };

  const onResize = () => {
    io.stdout(ERASE_SCREEN);
    paint(true);
  };

  const onSignal = (signal: NodeJS.Signals) => {
    if (signal === "SIGINT") interrupted = true;
    finish();
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  const onSighup = () => onSignal("SIGHUP");
  // Last-resort restore: an unexpected exit must not leave the user staring at
  // the alternate screen with echo disabled.
  const onProcessExit = () => restoreTerminal();

  io.stdout(`${ENTER_ALTERNATE_SCREEN}${ENTER_ALTERNATE_SCROLL}${HIDE_CURSOR}${ERASE_SCREEN}`);
  setRawMode(true);
  input.on("data", onData);
  input.once("end", finish);
  input.once("close", finish);
  resizable.on?.("resize", onResize);
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  process.on("SIGHUP", onSighup);
  process.once("exit", onProcessExit);

  try {
    paint(true);
    await exited;
  } finally {
    if (escapeTimer) clearTimeout(escapeTimer);
    input.off?.("data", onData);
    input.off?.("end", finish);
    input.off?.("close", finish);
    // Removing the data listener alone leaves a real terminal reading and pins Node's event loop.
    if (!wasFlowing && input.listenerCount("data") === 0) input.pause();
    resizable.off?.("resize", onResize);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
    process.off("exit", onProcessExit);
    restoreTerminal();
  }

  if (interrupted) io.stdout("Interrupted; releasing snapshot.\n");
  if (exitPrintLine) {
    io.stdout(`${exitPrintLine}\n`);
  } else {
    io.stdout("CC History Lite snapshot released.\n");
  }
  return 0;
}

// ── Entry points and helpers ──

function applyEntryPoints(
  model: LiteBrowserModel,
  initial: LiteBrowserState,
  parsed: ParsedArgs,
): LiteBrowserState {
  let state = initial;
  if (parsed.projectRef) state = reduceLiteBrowserState(model, state, { type: "open-project-ref", ref: parsed.projectRef });
  if (parsed.sessionRef) state = reduceLiteBrowserState(model, state, { type: "open-session-ref", ref: parsed.sessionRef });
  if (parsed.turnRef) state = reduceLiteBrowserState(model, state, { type: "open-turn-ref", ref: parsed.turnRef });
  if (parsed.searchQuery) state = reduceLiteBrowserState(model, state, { type: "open-search", query: parsed.searchQuery });

  const tz = resolveUsageTimezone(model.defaultTimezone);
  const weekMode = model.pricingConfig?.quota?.week_mode ?? "rolling_7d";
  const timeOpts = { timezone: tz, week_mode: weekMode, now_ms: model.statsNowMs };
  let startDate: string | undefined;
  let endDate: string | undefined;
  let timePreset = parsed.statsSince;

  if (parsed.statsSinceRaw && !timePreset) {
    const b = parseDateOrRelativeStart(parsed.statsSinceRaw, timeOpts);
    if (b.preset) timePreset = b.preset;
    else {
      startDate = b.after_date;
      endDate = b.before_date;
    }
  }
  const effectiveStartRaw = parsed.statsStartRaw ?? parsed.statsFromRaw;
  if (effectiveStartRaw) {
    const b = parseDateOrRelativeStart(effectiveStartRaw, timeOpts);
    startDate = b.after_date;
    if (b.before_date !== undefined) endDate = b.before_date;
  }
  const effectiveEndRaw = parsed.statsEndRaw ?? parsed.statsToRaw;
  if (effectiveEndRaw) {
    const b = parseDateEnd(effectiveEndRaw, timeOpts);
    endDate = b.before_date;
  }

  if (
    parsed.openStats ||
    parsed.openCalendar ||
    parsed.noLocal ||
    timePreset ||
    startDate ||
    endDate ||
    parsed.calendarColorBy ||
    parsed.calendarMetric ||
    parsed.calendarFillMode ||
    parsed.calendarTheme ||
    parsed.calendarPalette ||
    parsed.calendarLayout
  ) {
    state = reduceLiteBrowserState(model, state, {
      type: "open-stats",
      timePreset,
      ...(parsed.openCalendar ||
      parsed.calendarColorBy ||
      parsed.calendarMetric ||
      parsed.calendarFillMode ||
      parsed.calendarTheme ||
      parsed.calendarPalette ||
      parsed.calendarLayout
        ? { view: "calendar" as const }
        : {}),
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
      ...(parsed.calendarColorBy ? { calendarColorBy: parsed.calendarColorBy } : {}),
      ...(parsed.calendarMetric ? { calendarMetric: parsed.calendarMetric } : {}),
      ...(parsed.calendarFillMode ? { calendarFillMode: parsed.calendarFillMode } : {}),
      ...(parsed.calendarTheme ? { calendarTheme: parsed.calendarTheme } : {}),
      ...(parsed.calendarPalette ? { calendarPalette: parsed.calendarPalette } : {}),
      ...(parsed.calendarLayout ? { calendarLayout: parsed.calendarLayout } : {}),
    });
  }
  return state;
}

function resolveDimensions(io: LiteTuiIo): { width: number; height: number; now: number } {
  const output = (io.output ?? process.stdout) as NodeJS.WritableStream & {
    columns?: number;
    rows?: number;
  };
  const width = io.columns ?? output.columns ?? numericEnv("COLUMNS") ?? DEFAULT_WIDTH;
  const height = io.rows ?? output.rows ?? numericEnv("LINES") ?? DEFAULT_HEIGHT;
  return { width, height, now: io.now?.() ?? Date.now() };
}

function numericEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function formatProgress(event: {
  stage: string;
  display_name?: string;
  slot_id?: string;
  message?: string;
  file_path?: string;
}): string {
  if (event.stage === "source_start") return `Scanning ${event.display_name} (${event.slot_id})…\n`;
  if (event.stage === "source_missing") return `Source missing: ${event.display_name} (${event.slot_id})\n`;
  if (event.stage === "file_error") {
    return `Read error in ${event.display_name}: ${event.message ?? event.file_path ?? "unknown file"}\n`;
  }
  return "";
}

// ── Argument parsing ──

const REF_FLAGS = new Set(["project", "session", "turn", "search"]);
const STATS_PRESET_SET = new Set<UsageTimePreset>([
  "all",
  "today",
  "24h",
  "7d",
  "30d",
  "90d",
  "180d",
  "365d",
  "week",
  "month",
  "year",
]);
const CALENDAR_COLOR_SET = new Set<UsageCalendarColorBy>([
  "source",
  "model",
  "project",
  "host",
  "role",
  "mix",
  "intensity",
]);
const CALENDAR_METRIC_SET = new Set<UsageCalendarMetric>(["adjusted_cost", "tokens", "list_cost", "calls"]);
const CALENDAR_FILL_SET = new Set<UsageCalendarFillMode>(["stipple", "scaled", "full"]);
const CALENDAR_THEME_SET = new Set<UsageCalendarTheme>(["dark", "light"]);
const CALENDAR_PALETTE_SET = new Set<UsageCalendarPalette>(["sage", "rose", "teal"]);

function parseArgs(argv: string[], cwd: string, homeDir?: string): ParsedArgs {
  const parsed: ParsedArgs = {
    sourceRoots: [],
    sourceRefs: [],
    withGit: false,
    digestPaths: [],
    noLocal: false,
    pricingFiles: [],
    noBuiltinRules: false,
    safeMode: false,
    openStats: false,
    openCalendar: false,
    help: false,
    version: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--safe") {
      parsed.safeMode = true;
      continue;
    }
    if (argument === "--stats") {
      parsed.openStats = true;
      continue;
    }
    if (argument === "--calendar") {
      parsed.openStats = true;
      parsed.openCalendar = true;
      continue;
    }
    if (argument === "--no-local") {
      parsed.noLocal = true;
      parsed.openStats = true;
      continue;
    }
    if (argument === "--with-git") {
      parsed.withGit = true;
      continue;
    }
    if (argument === "--no-dir") {
      parsed.directoryScope = undefined;
      continue;
    }
    if (argument === "--dir" || argument.startsWith("--dir=")) {
      const raw = readOptionValue(argv, index, argument, "dir");
      if (argument === "--dir") index += 1;
      const home = homeDir ?? os.homedir();
      const expanded = raw === "~" ? home : raw.startsWith("~/") || raw.startsWith("~\\") ? path.join(home, raw.slice(2)) : raw;
      parsed.directoryScope = path.resolve(cwd, expanded);
      continue;
    }
    if (argument === "--home" || argument.startsWith("--home=")) {
      const raw = readOptionValue(argv, index, argument, "home");
      if (argument === "--home") index += 1;
      const home = homeDir ?? os.homedir();
      const expanded = raw === "~" ? home : raw.startsWith("~/") || raw.startsWith("~\\") ? path.join(home, raw.slice(2)) : raw;
      parsed.homeDirOverride = path.resolve(cwd, expanded);
      continue;
    }
    if (argument === "--host-id" || argument.startsWith("--host-id=")) {
      const raw = readOptionValue(argv, index, argument, "host-id").trim();
      if (argument === "--host-id") index += 1;
      parsed.hostId = raw;
      continue;
    }
    if (argument === "--digest" || argument.startsWith("--digest=")) {
      const raw = readOptionValue(argv, index, argument, "digest");
      if (argument === "--digest") index += 1;
      parsed.digestPaths.push(raw);
      continue;
    }
    if (argument === "--start" || argument.startsWith("--start=")) {
      const raw = readOptionValue(argv, index, argument, "start");
      if (argument === "--start") index += 1;
      parsed.statsStartRaw = raw;
      parsed.openStats = true;
      continue;
    }
    if (argument === "--end" || argument.startsWith("--end=")) {
      const raw = readOptionValue(argv, index, argument, "end");
      if (argument === "--end") index += 1;
      parsed.statsEndRaw = raw;
      parsed.openStats = true;
      continue;
    }
    if (argument === "--from" || argument.startsWith("--from=")) {
      const raw = readOptionValue(argv, index, argument, "from");
      if (argument === "--from") index += 1;
      parsed.statsFromRaw = raw;
      parsed.openStats = true;
      continue;
    }
    if (argument === "--to" || argument.startsWith("--to=")) {
      const raw = readOptionValue(argv, index, argument, "to");
      if (argument === "--to") index += 1;
      parsed.statsToRaw = raw;
      parsed.openStats = true;
      continue;
    }
    if (argument === "--calendar-by" || argument.startsWith("--calendar-by=")) {
      const raw = readOptionValue(argv, index, argument, "calendar-by").trim().toLowerCase();
      if (argument === "--calendar-by") index += 1;
      if (!CALENDAR_COLOR_SET.has(raw as UsageCalendarColorBy)) {
        throw new TuiUsageError(`--calendar-by must be source|model|project|host|role|mix|intensity; received ${JSON.stringify(raw)}.`);
      }
      parsed.calendarColorBy = raw as UsageCalendarColorBy;
      parsed.openStats = true;
      parsed.openCalendar = true;
      continue;
    }
    if (argument === "--calendar-metric" || argument.startsWith("--calendar-metric=")) {
      const raw = readOptionValue(argv, index, argument, "calendar-metric").trim().toLowerCase();
      if (argument === "--calendar-metric") index += 1;
      if (!CALENDAR_METRIC_SET.has(raw as UsageCalendarMetric)) {
        throw new TuiUsageError(`--calendar-metric must be adjusted_cost|tokens|list_cost|calls; received ${JSON.stringify(raw)}.`);
      }
      parsed.calendarMetric = raw as UsageCalendarMetric;
      parsed.openStats = true;
      parsed.openCalendar = true;
      continue;
    }
    if (argument === "--calendar-fill" || argument.startsWith("--calendar-fill=")) {
      const raw = readOptionValue(argv, index, argument, "calendar-fill").trim().toLowerCase();
      if (argument === "--calendar-fill") index += 1;
      if (!CALENDAR_FILL_SET.has(raw as UsageCalendarFillMode)) {
        throw new TuiUsageError(`--calendar-fill must be scaled|stipple|full; received ${JSON.stringify(raw)}.`);
      }
      parsed.calendarFillMode = raw as UsageCalendarFillMode;
      parsed.openStats = true;
      parsed.openCalendar = true;
      continue;
    }
    if (argument === "--calendar-theme" || argument.startsWith("--calendar-theme=")) {
      const raw = readOptionValue(argv, index, argument, "calendar-theme").trim().toLowerCase();
      if (argument === "--calendar-theme") index += 1;
      if (!CALENDAR_THEME_SET.has(raw as UsageCalendarTheme)) {
        throw new TuiUsageError(`--calendar-theme must be dark|light; received ${JSON.stringify(raw)}.`);
      }
      parsed.calendarTheme = raw as UsageCalendarTheme;
      parsed.openStats = true;
      parsed.openCalendar = true;
      continue;
    }
    if (argument === "--calendar-palette" || argument.startsWith("--calendar-palette=")) {
      const raw = readOptionValue(argv, index, argument, "calendar-palette").trim().toLowerCase();
      if (argument === "--calendar-palette") index += 1;
      if (!CALENDAR_PALETTE_SET.has(raw as UsageCalendarPalette)) {
        throw new TuiUsageError(`--calendar-palette must be sage|rose|teal; received ${JSON.stringify(raw)}.`);
      }
      parsed.calendarPalette = raw as UsageCalendarPalette;
      parsed.openStats = true;
      parsed.openCalendar = true;
      continue;
    }
    if (argument === "--calendar-mode" || argument.startsWith("--calendar-mode=")) {
      const raw = readOptionValue(argv, index, argument, "calendar-mode").trim().toLowerCase();
      if (argument === "--calendar-mode") index += 1;
      if (raw === "3x1" || raw === "treemap" || raw === "auto") {
        parsed.calendarLayout = "3x1";
      } else if (raw === "2x1") {
        parsed.calendarLayout = "2x1";
      } else if (raw === "1x1" || raw === "compact") {
        parsed.calendarLayout = "1x1";
      } else {
        throw new TuiUsageError(`--calendar-mode must be 3x1|2x1|1x1|auto|treemap|compact; received ${JSON.stringify(raw)}.`);
      }
      parsed.openStats = true;
      parsed.openCalendar = true;
      continue;
    }
    if (argument === "--since" || argument.startsWith("--since=")) {
      const raw = readOptionValue(argv, index, argument, "since").trim().toLowerCase();
      if (argument === "--since") index += 1;
      if (STATS_PRESET_SET.has(raw as UsageTimePreset)) {
        parsed.statsSince = raw as UsageTimePreset;
      } else {
        try {
          parseDateOrRelativeStart(raw, { timezone: "UTC" });
          parsed.statsSinceRaw = raw;
        } catch {
          throw new TuiUsageError(
            `--since must be one of all, today, 24h, 7d, 30d, 90d, 180d, 365d, week, month, year, YYYY, YYYY-MM, or YYYY-MM-DD; received ${JSON.stringify(raw)}.`,
          );
        }
      }
      parsed.openStats = true;
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      parsed.help = true;
      continue;
    }
    if (argument === "--version" || argument === "-V") {
      parsed.version = true;
      continue;
    }
    if (argument === "--no-color") {
      parsed.color = false;
      continue;
    }
    if (argument === "--color") {
      parsed.color = true;
      continue;
    }
    if (argument === "--store" || argument.startsWith("--store=") || argument === "--db" || argument.startsWith("--db=")) {
      throw new TuiUsageError("CC History Lite TUI does not accept --store or --db and never reads the Full store.");
    }
    if (argument === "--source-root" || argument.startsWith("--source-root=")) {
      const raw = readOptionValue(argv, index, argument, "source-root");
      if (argument === "--source-root") index += 1;
      parsed.sourceRoots.push(parseSourceRoot(raw, cwd));
      continue;
    }
    if (argument === "--source" || argument.startsWith("--source=")) {
      const raw = readOptionValue(argv, index, argument, "source");
      if (argument === "--source") index += 1;
      parsed.sourceRefs.push(raw);
      continue;
    }
    if (argument === "--limit-files" || argument.startsWith("--limit-files=")) {
      const raw = readOptionValue(argv, index, argument, "limit-files");
      if (argument === "--limit-files") index += 1;
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < 1) throw new TuiUsageError("--limit-files must be an integer >= 1.");
      parsed.limitFiles = value;
      continue;
    }
    if (argument === "--no-builtin-rules") {
      parsed.noBuiltinRules = true;
      continue;
    }
    if (argument === "--pricing" || argument.startsWith("--pricing=")) {
      const raw = readOptionValue(argv, index, argument, "pricing");
      if (argument === "--pricing") index += 1;
      parsed.pricingFiles.push(raw);
      continue;
    }
    if (argument === "--quota" || argument.startsWith("--quota=")) {
      const raw = readOptionValue(argv, index, argument, "quota");
      if (argument === "--quota") index += 1;
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) throw new TuiUsageError("--quota must be a positive USD number.");
      parsed.quotaUsd = value;
      continue;
    }
    const refFlag = matchRefFlag(argument);
    if (refFlag) {
      const raw = readOptionValue(argv, index, argument, refFlag);
      if (argument === `--${refFlag}`) index += 1;
      if (refFlag === "project") parsed.projectRef = raw;
      else if (refFlag === "session") parsed.sessionRef = raw;
      else if (refFlag === "turn") parsed.turnRef = raw;
      else parsed.searchQuery = raw;
      continue;
    }
    throw new TuiUsageError(`Unknown Lite TUI argument: ${argument}. Run cchistory-lite-tui --help.`);
  }

  if (parsed.noLocal && parsed.digestPaths.length === 0) {
    throw new TuiUsageError("--no-local requires at least one --digest <file-or-dir>.");
  }
  if (parsed.statsStartRaw && parsed.statsFromRaw && parsed.statsStartRaw.trim() !== parsed.statsFromRaw.trim()) {
    throw new TuiUsageError("--start and --from cannot be specified with different values.");
  }
  if (parsed.statsEndRaw && parsed.statsToRaw && parsed.statsEndRaw.trim() !== parsed.statsToRaw.trim()) {
    throw new TuiUsageError("--end and --to cannot be specified with different values.");
  }
  const entryPoints = [parsed.projectRef, parsed.sessionRef, parsed.turnRef].filter(Boolean);
  if (entryPoints.length > 1) {
    throw new TuiUsageError("Use at most one of --project / --session / --turn; they select the same initial focus.");
  }
  return parsed;
}

function matchRefFlag(argument: string): string | undefined {
  for (const name of REF_FLAGS) {
    if (argument === `--${name}` || argument.startsWith(`--${name}=`)) return name;
  }
  return undefined;
}

function readOptionValue(argv: string[], index: number, argument: string, name: string): string {
  const inlineIndex = argument.indexOf("=");
  const value = inlineIndex === -1 ? argv[index + 1] : argument.slice(inlineIndex + 1);
  if (!value || (inlineIndex === -1 && value.startsWith("--"))) {
    throw new TuiUsageError(`--${name} requires a value.`);
  }
  return value;
}

function parseSourceRoot(value: string, cwd: string): LiteSourceRoot {
  const equalsIndex = value.indexOf("=");
  if (equalsIndex <= 0 || equalsIndex === value.length - 1) {
    throw new TuiUsageError(`--source-root must use <slot-or-id>=<path>; received ${JSON.stringify(value)}.`);
  }
  return {
    sourceRef: value.slice(0, equalsIndex),
    baseDir: path.resolve(cwd, value.slice(equalsIndex + 1)),
  };
}

export function renderHelp(): string {
  return `${BANNER_TITLE}

A full-screen, keyboard-driven browser over one ephemeral snapshot of the AI
coding history already on this machine. It never reads or creates a CC History
Full store, and it writes no files.

Usage:
  cchistory-lite-tui [options]

Source options:
  --source-root <slot-or-id>=<path>  Override one registered adapter root; repeatable
  --source <slot-or-id>              Scan only the named adapters; repeatable
  --dir <path>                       Scope initial scan and browser to one working directory
  --no-dir                           Disable directory scoping (default: whole machine)
  --limit-files <n>                  Limit source files scanned per adapter
  --safe                             Enable adapter safe mode
  --pricing <file>                   Local JSON pricing/rule/quota file; repeatable
  --no-builtin-rules                 Disable bundled platform/model quota rules
  --quota <usd>                      Initial period quota limit in USD for stats

Entry points (at most one of --project/--session/--turn):
  --stats                            Open directly on the Statistics dashboard
  --calendar                         Open Statistics directly on the centered Calendar micro-treemap
  --start <date> / --end <date>      Range start/end (YYYY-MM-DD, YYYY-MM, YYYY, ISO; aliases --from/--to)
  --since <window>                   Open Statistics on all|today|24h|7d|30d|90d|180d|365d|week|month|year|YYYY
  --digest <file|dir>                Merge cross-host/rotated usage digest(s) in memory; repeatable
  --no-local                         Skip local disk scan and inspect --digest files only
  --home <dir>                       Override home directory when scanning a rotated full-home backup
  --host-id <name>                   Explicit host identifier for local rows when merging digests
  --with-git                         Opt-in offline Git remote project canonicalization
  --calendar-by <dim>                Calendar color dimension: source|model|project|host|role|mix|intensity
  --calendar-metric <m>              Calendar metric: adjusted_cost|tokens|list_cost|calls
  --calendar-fill <mode>             Calendar mode: stipple (░▒▓█ default)|scaled (solid)|full
  --calendar-mode <layout>           Calendar brick layout: 3x1|2x1|1x1|auto
  --calendar-theme <theme>           Calendar OKLCH luminance theme: dark|light
  --calendar-palette <name>          Calendar 3-color companion palette: sage|rose|teal
  --project <ref>                    Open focused on a project's turns
  --session <ref>                    Open at the first turn of a session
  --turn <ref>                       Open at a turn's detail
  --search <query>                   Open in search mode with this query

Output options:
  --color / --no-color               Force or suppress ANSI styling
  -h, --help                         Show this help
  -V, --version                      Show version

Keys:
  ↑/↓ or j/k   move          Tab / Shift+Tab   next / previous pane
  PgUp/PgDn    page          Enter             drill in
  g / G        first / last  Esc               back or close overlay
  p / S        browse by project / by session
  t / d        focus turns / detail pane
  /            search        i  stats    s  sources    ? help
  Stats (i):   Tab/1-4 quadrant · Space filter · S top sessions (Enter open) · v matrix · m calibrate · E export · t/b window · $ quota
  r            refresh the snapshot from disk
  q            quit and release the snapshot

Refs accept a full id, a slug or display name, a workspace path, or a unique
id prefix. Piping the TUI renders one non-interactive snapshot frame and exits.

Memory adjusts to available system capacity; protection stays enabled.
Optional heap ceiling: NODE_OPTIONS='--max-old-space-size=8192' cchistory-lite-tui
Other agents may keep running. Unreadable inputs appear in source diagnostics.
`;
}

function defaultIo(): LiteTuiIo {
  return {
    cwd: process.cwd(),
    stdout: (value) => process.stdout.write(value),
    stderr: (value) => process.stderr.write(value),
    isInteractiveTerminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    input: process.stdin,
    output: process.stdout,
  };
}

function isRepeatableNavigationAction(action: LiteBrowserAction): boolean {
  return (
    action.type === "move-up" ||
    action.type === "move-down" ||
    action.type === "page-up" ||
    action.type === "page-down" ||
    action.type === "stats-move" ||
    action.type === "stats-cal-move" ||
    action.type === "stats-cal-pan"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function assertSafeTuiExportDestination(
  outputPath: string,
  snapshot: LiveHistorySnapshot,
  homeDir: string,
): Promise<void> {
  assertNotFullStorePath(outputPath);
  try {
    const info = await lstat(outputPath);
    if (info.isSymbolicLink()) {
      throw new TuiUsageError("Pricing export destination cannot be a symbolic link.");
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }

  const resolvedOutput = await resolvePathForContainment(outputPath);
  assertNotFullStorePath(resolvedOutput);

  const fullStoreRoot = await resolvePathForContainment(path.resolve(homeDir, ".cchistory"));
  if (isPathWithin(fullStoreRoot, resolvedOutput)) {
    throw new TuiUsageError("Pricing export cannot write into a Full store path.");
  }
  for (const source of snapshot.listSources()) {
    const sourceRoot = await resolvePathForContainment(path.resolve(source.base_dir));
    if (isPathWithin(sourceRoot, resolvedOutput)) {
      throw new TuiUsageError("Pricing export must be written outside native source roots.");
    }
  }
}

function assertNotFullStorePath(targetPath: string): void {
  const normalized = targetPath.replace(/\\/gu, "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  if (path.basename(normalized) === "cchistory.sqlite" || segments.includes(".cchistory")) {
    throw new TuiUsageError("Pricing export cannot write into a Full store path.");
  }
}

async function resolvePathForContainment(targetPath: string): Promise<string> {
  let current = path.resolve(targetPath);
  const missing: string[] = [];
  while (true) {
    try {
      const resolved = await realpath(current);
      return path.resolve(resolved, ...missing);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(targetPath);
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isPathWithin(parentPath: string, childPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isMissingPathError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR"),
  );
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  let resolved: string;
  try {
    resolved = realpathSync(entry);
  } catch {
    return false;
  }
  return import.meta.url === pathToFileURL(resolved).href;
}

if (isDirectEntry()) {
  runLiteTui(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      // The main catch already reports errors; the only throws that escape are
      // io failures (broken pipe, closed stderr). Keep the nonzero exit code
      // instead of crashing with an unhandled rejection.
      process.exitCode = 1;
    },
  );
}
