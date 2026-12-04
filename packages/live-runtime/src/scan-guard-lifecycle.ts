/**
 * Role: Active scan-guard lifecycle (`beginScanGuard`): advisory lock
 * serialization, preflight risk assessment, live per-read allocation admission,
 * and mid-probe memory watchdog wiring.
 * Out of scope: Scan planning, source execution, and snapshot assembly.
 */
import process from "node:process";
import type { SourceDefinition } from "@cchistory/domain";
import { SourceReadBudgetExceededError, type SourceReadBudget } from "@cchistory/source-adapters";
import {
  FULL_SCAN_MEMORY_MULTIPLIER,
  LIGHT_SCAN_MEMORY_MULTIPLIER,
  SCAN_GUARD_REFUSE_AVAILABLE_FRACTION,
  ScanGuardRefusedError,
  acquireScanLock,
  assessScanRisk,
  createScanWatchdog,
  isScanGuardEnabled,
  readRemainingHeapBytes,
  type ScanLockHandle,
} from "./scan-guard.js";
import { computePlanPeakUnit, type GetSourceScanPlan, type PreparedSourceScan } from "./scan-planner.js";
import { readAvailableMemoryBytes } from "./system-memory.js";
import type { ScanLiteHistoryOptions } from "./types.js";

export interface ActiveScanGuard {
  guardedOptions(options: ScanLiteHistoryOptions): ScanLiteHistoryOptions;
  assertHealthy(): void;
  assess(options: ScanLiteHistoryOptions): Promise<void>;
  release(): Promise<void>;
}

/**
 * Runs the guard layer around a scan: serialize full scans on this machine,
 * warn when the conservative peak estimate is high, and arm the watchdog that
 * aborts the scan if available memory collapses mid-probe.
 */
export async function beginScanGuard(
  options: ScanLiteHistoryOptions,
  sources: readonly SourceDefinition[],
  getPlan: GetSourceScanPlan,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
): Promise<ActiveScanGuard> {
  const request = options.scanGuard;
  if (!request || !isScanGuardEnabled(process.env.CCHISTORY_SCAN_GUARD)) {
    return {
      guardedOptions: (scanOptions) => scanOptions,
      assertHealthy: () => {},
      assess: async () => {},
      release: async () => {},
    };
  }
  const deps = options.scanGuardDeps ?? {};

  let lockHandle: ScanLockHandle | undefined;
  if (!request.bypass) {
    const lock = await acquireScanLock({ ...deps.lock });
    if (!lock.acquired) {
      throw new ScanGuardRefusedError({
        reason: "scan_in_progress",
        holder: lock.holder,
        waitedMs: lock.waitedMs,
      });
    }
    lockHandle = lock.handle;
  }

  const assess = async (scanOptions: ScanLiteHistoryOptions) => {
    const directoryScoped = Boolean(scanOptions.directoryScope);
    // Planning failures must propagate before the generic estimator's best-effort walk.
    const prepared = new Map<string, PreparedSourceScan>();
    const preparedByRoot = new Map<string, PreparedSourceScan>();
    if (!deps.walkRootBytes) {
      for (const source of sources) {
        const plan = await getPlan(source, scanOptions);
        prepared.set(source.id, plan);
        preparedByRoot.set(`${source.slot_id}\0${source.base_dir}`, plan);
      }
    }
    const walkRootBytes =
      deps.walkRootBytes ??
      (async (root: string, _limit: number | undefined, slotId?: string) => {
        const plan = slotId ? preparedByRoot.get(`${slotId}\0${root}`) : undefined;
        if (!plan) throw new Error(`Scan estimate has no source for ${slotId ?? root}.`);
        return plan.readPlan.bytes;
      });
    const assessment = await assessScanRisk(
      {
        roots: sources.map((source) => {
          const plan = prepared.get(source.id);
          return {
            path: source.base_dir,
            slot_id: source.slot_id,
            ...(plan ? computePlanPeakUnit(source, plan, sourceAdapters) : {}),
          };
        }),
        limitFiles: scanOptions.limitFiles,
        profile: request.profile,
        ...(scanOptions.retainConversationEvidence ? { retainConversationEvidence: true } : {}),
        ...(directoryScoped ? { directoryScoped: true } : {}),
      },
      { walkRootBytes, readAvailableBytes: deps.readAvailableBytes, readHeapBytes: deps.readHeapBytes },
    );
    if (assessment.status !== "ok") {
      options.onScanGuardEvent?.({ type: "warn", assessment });
    }
  };

  try {
    await assess(options);
  } catch (error) {
    // A refused scan must not keep siblings queued behind a lock it no longer needs.
    await lockHandle?.release();
    throw error;
  }

  const multiplier = request.profile === "full" ? FULL_SCAN_MEMORY_MULTIPLIER : LIGHT_SCAN_MEMORY_MULTIPLIER;
  const readHeadroom = () => {
    let available: number | undefined;
    try {
      available = (deps.readAvailableBytes ?? readAvailableMemoryBytes)();
    } catch {
      /* use heap */
    }
    const heap = (deps.readHeapBytes ?? readRemainingHeapBytes)();
    return {
      heap,
      available,
      bytes: (Math.max(0, Math.min(heap, available ?? heap)) * SCAN_GUARD_REFUSE_AVAILABLE_FRACTION) / multiplier,
    };
  };
  let largestAdmittedUnit = -1;
  const readBudget: SourceReadBudget = {
    maximumUnitBytes: () => Math.floor(readHeadroom().bytes),
    admit(bytes, unit) {
      // Parsed temporary payloads are released between groups. Lifetime input
      // bytes are not resident memory; price the next allocation against live headroom.
      const headroom = readHeadroom();
      const allowed = Math.floor(headroom.bytes);
      const refused = !Number.isSafeInteger(bytes) || bytes < 0 || bytes > allowed;
      if (refused || bytes > largestAdmittedUnit) {
        options.onDiagnostic?.({
          kind: "budget",
          decision: refused ? "refused" : "admitted",
          unit,
          requested_bytes: bytes,
          allowed_native_bytes: allowed,
          profile: request.profile,
          heap_available_bytes: headroom.heap,
          system_available_bytes: headroom.available ?? null,
        });
        if (!refused) largestAdmittedUnit = bytes;
      }
      if (refused) throw new SourceReadBudgetExceededError(unit, bytes, allowed);
    },
  };
  const watchdog = createScanWatchdog({
    ...deps.watchdog,
    readAvailableBytes: deps.watchdog?.readAvailableBytes ?? deps.readAvailableBytes,
  });
  return {
    guardedOptions: (scanOptions) => ({
      ...scanOptions,
      readBudget,
      onProgress: (event) => {
        watchdog.observeProgress(event);
        scanOptions.onProgress?.(event);
      },
    }),
    assertHealthy: () => watchdog.assertHealthy(),
    assess,
    release: async () => {
      await lockHandle?.release();
    },
  };
}
