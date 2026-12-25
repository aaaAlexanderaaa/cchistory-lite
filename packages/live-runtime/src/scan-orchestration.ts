/**
 * Role: Top-level Lite scan orchestration (`scanLiteHistory`, `scanLiteQuery`),
 * diagnostic tracing wrapper, memory scan-guard lifecycle, and multi-source
 * execution with delegated-child retry.
 * Out of scope: Low-level file grouping, blob parsing, and snapshot query indexing.
 */
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import type { Host, LogicalQuery, LossAuditRecord, SourceDefinition } from "@cchistory/domain";
import { interpretSessionEvidence } from "@cchistory/canonical";
import type { ReadDiagnosticSink } from "./diagnostics.js";
import {
  buildLiveSnapshot,
  exactCanonicalSessionPlatforms,
  missingDelegatedChildSessionRefs,
  resolveContextTargets,
} from "./payload-materialization.js";
import { PreparationMetadata } from "./preparation-metadata.js";
import { scanLogicalSessionGroups, scanSourceWithCollector } from "./scan-executor.js";
import { beginScanGuard, type ActiveScanGuard } from "./scan-guard-lifecycle.js";
import {
  buildListSourceFilesOptions,
  prepareSelectiveGroups,
  prepareSourceScan,
  selectSampleSourceFiles,
  type GetSourceScanPlan,
  type PreparedSourceScan,
} from "./scan-planner.js";
import {
  isSelectiveLatestQuery,
  newQueryReadWork,
  type LiveQueryRead,
  type QueryReadWork,
  type SelectiveGroupPlan,
} from "./selective-query.js";
import { LiveHistorySnapshot } from "./snapshot.js";
import { resolveLiteSources } from "./source-resolution.js";
import { SessionReferenceNotFoundError, type LiveSourcePayload, type ScanLiteHistoryOptions } from "./types.js";

export async function scanLiteHistory(options: ScanLiteHistoryOptions = {}): Promise<LiveHistorySnapshot> {
  return withPreparedScan(options, (sources, scanGuard, getPlan, tracedOptions) =>
    scanResolvedSources(scanGuard.guardedOptions(tracedOptions), sources, scanGuard, getPlan),
  );
}

/** Query-only selective reads never escape as a reusable full snapshot. */
export async function scanLiteQuery(query: LogicalQuery, options: ScanLiteHistoryOptions = {}): Promise<LiveQueryRead> {
  const work = newQueryReadWork();
  options = { ...options, contextMode: "none" };
  return withPreparedScan(options, async (sources, scanGuard, getPlan, tracedOptions) => {
    options = tracedOptions;
    const guardedOptions = scanGuard.guardedOptions(options);
    let selection: SelectiveGroupPlan | undefined;
    for (const source of sources) {
      const plan = await getPlan(source, options);
      work.discoveredPrimaryFiles += plan.discoveredPrimaryFiles;
      work.plannedPrimaryFiles += plan.readPlan.files.length;
      work.metadataEvidenceFiles += new Set(plan.selectionEvidence.flatMap((e) => [...e.files])).size;
    }
    if (
      isSelectiveLatestQuery(query) &&
      sources.length === 1 &&
      sources[0]!.platform === "codex" &&
      !options.sample &&
      !options.sessionRefs?.length
    ) {
      const source = sources[0]!;
      const plan = await getPlan(source, options);
      try {
        selection = await prepareSelectiveGroups(
          plan,
          query,
          work,
          () => scanGuard.assertHealthy(),
          guardedOptions.readBudget,
        );
      } catch (error) {
        const { SourceFileReadPlanChangedError } = await import("@cchistory/source-adapters");
        if (!(error instanceof SourceFileReadPlanChangedError)) throw error;
        work.fallbackReason = "source_changed";
      }
    } else {
      work.fallbackReason = query.complete ? "complete_requested" : "query_or_source_shape";
    }
    const snapshot = await scanResolvedSources(guardedOptions, sources, scanGuard, getPlan, work, selection);
    const result = snapshot.executeCollectionQuery(query, { directoryScope: options.directoryScope });
    if (selection?.stopped) result.coverage = { execution: "selective", rows: "exact", diagnostics: "observed" };
    work.retainedSessions = snapshot.data.sessions.length;
    work.retainedTurns = snapshot.data.turns.length;
    return {
      identity: snapshot.readIdentity,
      readStatus: snapshot.getReadStatus(options.directoryScope, result.coverage.diagnostics),
      sourceIds: snapshot.data.sources.map((s) => s.id),
      directoryScope: options.directoryScope,
      result,
      projectionIssues: snapshot.projectionIssues,
      sources: snapshot.data.sources,
      lossAudits: snapshot.data.loss_audits,
      directoryScopeDiagnostics: snapshot.getDirectoryScopeDiagnostics(options.directoryScope),
      work,
    };
  });
}

async function withPreparedScan<T extends LiveHistorySnapshot | LiveQueryRead>(
  options: ScanLiteHistoryOptions,
  run: (
    sources: SourceDefinition[],
    guard: ActiveScanGuard,
    getPlan: GetSourceScanPlan,
    options: ScanLiteHistoryOptions,
  ) => Promise<T>,
): Promise<T> {
  const sink = options.onDiagnostic;
  const attemptId = sink ? randomUUID() : undefined;
  const startedAt = performance.now();
  if (sink) {
    const progress = options.onProgress;
    const report: ReadDiagnosticSink = (event) => {
      const memory = process.memoryUsage();
      sink({
        ...event,
        attempt_id: attemptId,
        elapsed_ms: performance.now() - startedAt,
        heap_used_bytes: memory.heapUsed,
        rss_bytes: memory.rss,
        process_peak_rss_bytes: process.resourceUsage().maxRSS * 1024,
      });
    };
    options = {
      ...options,
      onDiagnostic: report,
      onProgress: (event) => {
        report({
          kind: "progress",
          stage: event.stage,
          source_id: event.source_id,
          slot_id: event.slot_id,
          file_index: event.file_index,
          file_count: event.file_count,
          size_bytes: event.size_bytes,
          count: event.count,
          count_unit: event.count_unit,
          stage_elapsed_ms: event.elapsed_ms === undefined ? undefined : Math.max(0, event.elapsed_ms),
        });
        progress?.(event);
      },
    };
    report({
      kind: "read_start",
      directory: options.directoryScope ?? null,
      source_refs: options.sourceRefs ?? [],
      context_mode: options.contextMode ?? "full",
      conversation: options.retainConversationEvidence ?? false,
    });
  }
  let scanGuard: ActiveScanGuard | undefined;
  try {
    if (options.contextMode === "matching" && resolveContextTargets(options).length === 0) {
      throw new Error("matching context mode requires at least one context target.");
    }
    let sources = await resolveLiteSources(options);
    const exactPlatforms = exactCanonicalSessionPlatforms(options.sessionRefs ?? []);
    if (exactPlatforms.size > 0) {
      sources = sources.filter((source) => exactPlatforms.has(source.platform));
      if (sources.length === 0) {
        throw new SessionReferenceNotFoundError(
          `No selected Lite source can resolve requested session ${options.sessionRefs?.join(", ")}.`,
        );
      }
    }
    const sourceAdapters = await import("@cchistory/source-adapters");
    const metadata = new PreparationMetadata();
    const plans = new Map<string, Promise<PreparedSourceScan>>();
    const getPlan: GetSourceScanPlan = (source, scanOptions) => {
      const key = JSON.stringify([source.id, scanOptions.sessionRefs ?? [], scanOptions.activityAfterMs ?? null]);
      let pending = plans.get(key);
      if (!pending) {
        pending = prepareSourceScan(source, scanOptions, sourceAdapters, metadata).catch(async (error) => {
          if (!(error instanceof sourceAdapters.SourceFileReadPlanChangedError)) throw error;
          // Active sessions often append while initial metadata is inspected.
          // Retry once with fresh metadata before giving up logical-session grouping.
          try {
            return await prepareSourceScan(source, scanOptions, sourceAdapters, new PreparationMetadata());
          } catch (retryError) {
            if (!(retryError instanceof sourceAdapters.SourceFileReadPlanChangedError)) throw retryError;
          }
          // Live metadata is an optimization, not a prerequisite for reading history.
          const inventory = await sourceAdapters.inspectSourceFileInventory(
            source.platform,
            source.base_dir,
            scanOptions.limitFiles,
            buildListSourceFilesOptions(source, scanOptions),
          );
          const files = inventory.files;
          const selected = scanOptions.sample
            ? await selectSampleSourceFiles(source, files, scanOptions.sample.perSource, sourceAdapters)
            : files;
          return {
            discoveredPrimaryFiles: files.length,
            readPlan: await sourceAdapters.createSourceFileReadPlan(source, selected, scanOptions.safeMode ?? false),
            selectionEvidence: [],
            ...(inventory.unreadable_roots?.length ? { unreadableRoots: inventory.unreadable_roots } : {}),
            skippedSupplementalRoots: inventory.skipped_supplemental_roots,
          };
        });
        plans.set(key, pending);
      }
      return pending;
    };
    scanGuard = await beginScanGuard(options, sources, getPlan, sourceAdapters);
    const result = await run(sources, scanGuard, getPlan, options);
    if (result instanceof LiveHistorySnapshot) {
      options.onDiagnostic?.({
        kind: "read_done",
        read_id: result.readIdentity.id,
        sessions: result.data.sessions.length,
        turns: result.data.turns.length,
        read_status: result.getReadStatus(options.directoryScope),
      });
    } else if (result && typeof result === "object" && "work" in result) {
      const read = result as LiveQueryRead;
      options.onDiagnostic?.({ kind: "query_work", ...read.work });
      options.onDiagnostic?.({ kind: "read_done", read_id: read.identity.id, read_status: read.readStatus });
    }
    return result;
  } catch (error) {
    options.onDiagnostic?.({ kind: "read_error", error_class: error instanceof Error ? error.name : "unknown" });
    throw error;
  } finally {
    await scanGuard?.release();
  }
}

async function scanResolvedSources(
  options: ScanLiteHistoryOptions,
  sources: readonly SourceDefinition[],
  scanGuard: ActiveScanGuard,
  getPlan: GetSourceScanPlan,
  work?: QueryReadWork,
  selection?: SelectiveGroupPlan,
): Promise<LiveHistorySnapshot> {
  const sourceAdapters = await import("@cchistory/source-adapters");
  const contextMode = options.contextMode ?? "full";

  const scanSources = async (scanOptions: ScanLiteHistoryOptions) => {
    const nextPayloads: LiveSourcePayload[] = [];
    let nextHost: Host | undefined;
    let totalPrunedFiles = 0;
    const explicitSourceSelection = Boolean(scanOptions.sourceRefs?.length || scanOptions.sourceRoots?.length);
    let completelyUnreadableSources = 0;
    let firstUnreadableError: { source: SourceDefinition; path: string; code: string; reason: string } | undefined;
    // Reuse this attempt's inventory, then scan one source at a time so raw
    // adapter payloads can be released promptly.
    for (const source of sources) {
      const plan = await getPlan(source, scanOptions);
      if (plan.unreadableRoots?.length && plan.readPlan.files.length === 0) {
        completelyUnreadableSources += 1;
        firstUnreadableError ??= { source, ...plan.unreadableRoots[0]! };
      }
      let result: Awaited<ReturnType<typeof scanSourceWithCollector>>;
      let sourcePrunedFiles = plan.prunedFiles?.length ?? 0;
      try {
        for (const evidence of plan.selectionEvidence) await sourceAdapters.assertSourceFileReadPlanCurrent(evidence);
        if (selection) await sourceAdapters.assertSourceFileReadPlanCurrent(plan.readPlan);
        result = plan.groups
          ? await scanLogicalSessionGroups(
              source,
              scanOptions,
              contextMode,
              sourceAdapters,
              plan,
              () => scanGuard.assess(scanOptions),
              work,
              selection,
            )
          : await scanSourceWithCollector(
              source,
              scanOptions,
              contextMode,
              sourceAdapters,
              plan.readPlan.files,
              plan.readPlan,
              plan.selectSessionFiles,
              work,
              {
                allowedSummarySessionIds: plan.allowedSummarySessionIds,
                excludeAntigravityCascadeIds: plan.excludeAntigravityCascadeIds,
              },
            );
        for (const evidence of plan.selectionEvidence) await sourceAdapters.assertSourceFileReadPlanCurrent(evidence);
        if (selection) await sourceAdapters.assertSourceFileReadPlanCurrent(plan.readPlan);
        if (sourcePrunedFiles > 0) {
          totalPrunedFiles += sourcePrunedFiles;
          scanOptions.onDiagnostic?.({
            kind: "time_window_prune",
            source_id: source.id,
            slot_id: source.slot_id,
            pruned_files: sourcePrunedFiles,
            retained_files: plan.readPlan.files.length,
          });
        }
      } catch (error) {
        if (!(error instanceof sourceAdapters.SourceFileReadPlanChangedError)) throw error;
        sourcePrunedFiles = 0;
        if (selection) selection.stopped = false;
        if (work) {
          work.fallbackReason = "source_changed";
          work.skippedPrimaryFiles = 0;
        }
        // Re-read this source without version-dependent grouping/pruning. Keep
        // this attempt's inventory, including files excluded by stale metadata.
        const inventory = [...new Set([...plan.readPlan.files, ...plan.selectionEvidence.flatMap((e) => [...e.files])])];
        const files = scanOptions.sample
          ? await selectSampleSourceFiles(source, inventory, scanOptions.sample.perSource, sourceAdapters)
          : inventory;
        const readPlan = await sourceAdapters.createSourceFileReadPlan(source, files, scanOptions.safeMode ?? false);
        result = await scanSourceWithCollector(source, scanOptions, contextMode, sourceAdapters, files, readPlan, false, work);
      }
      nextHost ??= result.host;
      if (plan.skippedSupplementalRoots?.length) {
        const now = new Date().toISOString();
        const extraAudits: LossAuditRecord[] = plan.skippedSupplementalRoots.map((skipped) => {
          const digest = (prefix: string, ...parts: string[]) =>
            `${prefix}-${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16)}`;
          const blobRef = digest("blob", source.id, skipped.path, "supplemental-root-skipped");
          return {
            id: digest("loss", source.id, blobRef, "supplemental_root_skipped"),
            source_id: source.id,
            stage_run_id: digest("stage-run", source.id, "capture"),
            stage_kind: "capture",
            diagnostic_code: "supplemental_root_skipped",
            severity: "warning",
            scope_ref: blobRef,
            loss_kind: "unknown_fragment",
            detail: `Skipped supplemental root ${skipped.path}: ${skipped.reason}`,
            blob_ref: blobRef,
            created_at: now,
          };
        });
        result = {
          ...result,
          payload: {
            ...result.payload,
            loss_audits: [...result.payload.loss_audits, ...extraAudits],
          },
        };
      }
      if (plan.unreadableRoots?.length) {
        const now = new Date().toISOString();
        const extraAudits: LossAuditRecord[] = plan.unreadableRoots.map((unreadable) => {
          const digest = (prefix: string, ...parts: string[]) =>
            `${prefix}-${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16)}`;
          const blobRef = digest("blob", source.id, unreadable.path, "source-permission-denied");
          return {
            id: digest("loss", source.id, blobRef, "source_permission_denied"),
            source_id: source.id,
            stage_run_id: digest("stage-run", source.id, "capture"),
            stage_kind: "capture",
            diagnostic_code: "source_permission_denied",
            severity: "warning",
            scope_ref: blobRef,
            loss_kind: "unknown_fragment",
            detail: `Permission denied reading ${unreadable.path}: ${unreadable.reason}`,
            blob_ref: blobRef,
            created_at: now,
          };
        });
        const permissionSummary = plan.unreadableRoots
          .map((entry) => `Permission denied reading ${entry.path} (${entry.code})`)
          .join("; ");
        const combinedError = result.payload.source.error_message
          ? `${result.payload.source.error_message}; ${permissionSummary}`
          : permissionSummary;
        result = {
          ...result,
          payload: {
            ...result.payload,
            source: {
              ...result.payload.source,
              sync_status: "error",
              error_message: combinedError,
            },
            loss_audits: [...result.payload.loss_audits, ...extraAudits],
          },
        };
      }
      nextPayloads.push(result.payload);
      // Watchdog backstop: breaches recorded inside adapter progress callbacks
      // surface here at the latest, before the next source starts.
      scanGuard.assertHealthy();
    }
    if (explicitSourceSelection && sources.length > 0 && completelyUnreadableSources === sources.length && firstUnreadableError) {
      const err = new Error(
        `Permission denied reading ${firstUnreadableError.source.display_name} (${firstUnreadableError.source.slot_id}) at ${firstUnreadableError.path}: ${firstUnreadableError.reason}`,
      ) as NodeJS.ErrnoException;
      err.code = firstUnreadableError.code;
      throw err;
    }
    if (!nextHost) {
      const emptyProbe = await sourceAdapters.runSourceProbe(interpretSessionEvidence, {}, []);
      nextHost = emptyProbe.host;
    }
    return { host: nextHost, payloads: nextPayloads, totalPrunedFiles };
  };

  let { host, payloads, totalPrunedFiles } = await scanSources(options);
  const requestedSessionRefs = options.sessionRefs?.filter((ref) => ref.trim().length > 0) ?? [];
  const limitedScan = options.sample !== undefined || options.limitFiles !== undefined;
  if (requestedSessionRefs.length === 0) return buildLiveSnapshot({ host, sources: payloads }, limitedScan, totalPrunedFiles);

  const missingChildRefs = missingDelegatedChildSessionRefs(payloads, requestedSessionRefs);
  if (missingChildRefs.length > 0) {
    const expandedOptions = { ...options, sessionRefs: [...requestedSessionRefs, ...missingChildRefs] };
    await scanGuard.assess(expandedOptions);
    ({ host, payloads, totalPrunedFiles } = await scanSources(expandedOptions));
  }

  const combined = buildLiveSnapshot({ host, sources: payloads }, limitedScan, totalPrunedFiles);
  const resolvedSessionRefs = requestedSessionRefs.map((ref) => {
    const session = combined.getSession(ref);
    if (!session) throw new SessionReferenceNotFoundError(`Lite scan did not find requested session ${ref}.`);
    return session.id;
  });
  return combined.subsetBySessions(new Set(resolvedSessionRefs), { includeDelegatedChildren: true });
}
