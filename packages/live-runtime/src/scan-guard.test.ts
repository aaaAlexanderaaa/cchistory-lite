import assert from "node:assert/strict";
import { appendFileSync, cpSync, utimesSync, writeFileSync } from "node:fs";
import { access, cp, mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  acquireScanLock,
  assessScanRisk,
  createScanWatchdog,
  defaultScanLockPath,
  formatScanGuardBytes,
  formatScanGuardWarning,
  isScanGuardEnabled,
  LIGHT_SCAN_CONVERSATION_RETAINED_MEMORY_MULTIPLIER,
  LIGHT_SCAN_MEMORY_MULTIPLIER,
  LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER,
  LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER,
  readAvailableMemoryBytes,
  scanLiteHistory,
  ScanGuardAbortedError,
  ScanGuardRefusedError,
  type ScanGuardEvent,
  type ScanGuardRequest,
  type ScanGuardRuntimeDeps,
} from "./index.js";


const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const mockDataRoot = path.join(repoRoot, "mock_data");
const codexRoot = path.join(mockDataRoot, ".codex", "sessions");
const emptyHome = path.join(mockDataRoot, "empty-home");
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

function guardedFixtureScan(scanGuard: ScanGuardRequest, scanGuardDeps?: ScanGuardRuntimeDeps) {
  return scanLiteHistory({
    homeDir: emptyHome,
    hostname: "cchistory-lite-guard-test-host",
    sourceRefs: ["codex"],
    sourceRoots: [{ sourceRef: "codex", baseDir: codexRoot }],
    safeMode: true,
    contextMode: "none",
    scanGuard,
    scanGuardDeps,
  });
}

// ── Pre-flight estimate ──

test("scan guard thresholds: ok at exactly 50%, warn above it without treating estimates as proof", async () => {
  const available = 1020;
  const assess = (bytes: number, profile: "light" | "full" = "light") =>
    assessScanRisk(
      { roots: ["/root"], profile },
      { walkRootBytes: async () => bytes, readAvailableBytes: () => available },
    );
  // light ×3: 510 is exactly 50% of 1020 → ok; 513 exceeds 50% → warn.
  assert.equal((await assess(170)).status, "ok");
  assert.equal((await assess(171)).status, "warn");
  assert.equal((await assess(255)).status, "warn");
  assert.equal((await assess(256)).status, "warn");
  const refusal = await assess(256);
  assert.equal(refusal.estimatedBytes, 256 * LIGHT_SCAN_MEMORY_MULTIPLIER);
  assert.equal(refusal.steadyEstimatedBytes, Math.ceil(256 * LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER));
  assert.equal(refusal.scannedBytes, 256);
  assert.equal(refusal.availableBytes, available);
  assert.deepEqual(refusal.roots, [{ path: "/root", bytes: 256 }]);
});

test("scan guard assessment records per-root bytes and slot labels", async () => {
  const assessment = await assessScanRisk(
    {
      roots: [
        { path: "/a", slot_id: "claude_code" },
        { path: "/b", slot_id: "codex" },
      ],
      profile: "light",
    },
    {
      walkRootBytes: async (root) => (root === "/a" ? 100 : 50),
      readAvailableBytes: () => 1024,
    },
  );
  assert.equal(assessment.scannedBytes, 150);
  assert.deepEqual(assessment.roots, [
    { path: "/a", bytes: 100, slot_id: "claude_code" },
    { path: "/b", bytes: 50, slot_id: "codex" },
  ]);
});

test("scan guard multiplier: single-unit light scans estimate 3× and full scans 8×", async () => {
  const deps = { walkRootBytes: async () => 100, readAvailableBytes: () => 1024 };
  const light = await assessScanRisk({ roots: ["/root"], profile: "light" }, deps);
  assert.equal(light.estimatedBytes, 300);
  assert.equal(light.steadyEstimatedBytes, 15);
  assert.equal(light.peakUnitBytes, 100);
  assert.equal(light.status, "ok");
  const full = await assessScanRisk({ roots: ["/root"], profile: "full" }, deps);
  assert.equal(full.estimatedBytes, 800);
  assert.equal(full.status, "warn");
});

test("scan guard light estimate splits sequential peak unit, SQLite container multiplier, and steady retained bytes with source attribution", async () => {
  const multiRoot = await assessScanRisk(
    {
      roots: [
        { path: "/codex", slot_id: "codex", peakUnitBytes: 20 * MIB, peakUnitScope: "group" },
        { path: "/zcode", slot_id: "zcode", peakUnitMultiplier: LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER, peakUnitScope: "source" },
      ],
      profile: "light",
    },
    {
      walkRootBytes: async (root) => (root === "/codex" ? 200 * MIB : 100 * MIB),
      readAvailableBytes: () => 2 * GIB,
      readHeapBytes: () => 4 * GIB,
    },
  );
  // Sequential sources: largest transient cost is /zcode (100 MiB × 1.5 = 150 MiB > 20 MiB × 3 = 60 MiB),
  // remaining 200 MiB are compacted at ×0.15.
  assert.equal(multiRoot.scannedBytes, 300 * MIB);
  assert.equal(multiRoot.peakUnitBytes, 100 * MIB);
  assert.equal(multiRoot.peakUnitMultiplier, LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER);
  assert.equal(multiRoot.retainedMultiplier, LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER);
  assert.deepEqual(multiRoot.peakUnitSource, { path: "/zcode", slot_id: "zcode", scope: "source" });
  assert.equal(
    multiRoot.estimatedBytes,
    Math.ceil(100 * MIB * LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER + 200 * MIB * LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER),
  );
  assert.equal(multiRoot.steadyEstimatedBytes, Math.ceil(300 * MIB * LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER));
  assert.equal(multiRoot.status, "ok");
  assert.equal(multiRoot.roots?.[0]?.peakUnitBytes, 20 * MIB);
  assert.equal(multiRoot.roots?.[1]?.peakUnitBytes, undefined);
  assert.equal(multiRoot.roots?.[1]?.peakUnitMultiplier, LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER);
  assert.match(
    formatScanGuardWarning(multiRoot),
    /steady ~45\.0 MiB; light scan of 300 MiB source bytes: 100 MiB whole-source ×1\.5 from zcode \+ 200 MiB retained ×0\.15/,
  );

  const groupedWarn = await assessScanRisk(
    { roots: [{ path: "/codex", slot_id: "codex", peakUnitBytes: 25 * MIB, peakUnitScope: "group" }], profile: "light" },
    {
      walkRootBytes: async () => 1000 * MIB,
      readAvailableBytes: () => 400 * MIB,
      readHeapBytes: () => 4 * GIB,
    },
  );
  // 25 MiB × 3 + 975 MiB × 0.15 = 221.25 MiB > 50% of 400 MiB.
  assert.equal(groupedWarn.peakUnitBytes, 25 * MIB);
  assert.equal(groupedWarn.estimatedBytes, Math.ceil(25 * MIB * 3 + 975 * MIB * 0.15));
  assert.equal(groupedWarn.steadyEstimatedBytes, Math.ceil(1000 * MIB * 0.15));
  assert.equal(groupedWarn.status, "warn");
  const warning = formatScanGuardWarning(groupedWarn);
  assert.match(warning, /steady ~150 MiB; light scan of 1000 MiB source bytes: 25\.0 MiB peak unit ×3 from codex \+ 975 MiB retained ×0\.15/);

  // Conversation-evidence scans retain full masked user/assistant text, so retained scales at ×0.5.
  const convWarn = await assessScanRisk(
    {
      roots: [{ path: "/codex", slot_id: "codex", peakUnitBytes: 25 * MIB, peakUnitScope: "group" }],
      profile: "light",
      retainConversationEvidence: true,
    },
    {
      walkRootBytes: async () => 1000 * MIB,
      readAvailableBytes: () => 1024 * MIB,
      readHeapBytes: () => 4 * GIB,
    },
  );
  assert.equal(convWarn.retainedMultiplier, LIGHT_SCAN_CONVERSATION_RETAINED_MEMORY_MULTIPLIER);
  assert.equal(convWarn.estimatedBytes, Math.ceil(25 * MIB * 3 + 975 * MIB * 0.5));
  assert.equal(convWarn.steadyEstimatedBytes, Math.ceil(1000 * MIB * 0.5));
  assert.match(formatScanGuardWarning(convWarn), /steady ~500 MiB; .*25\.0 MiB peak unit ×3 from codex \+ 975 MiB retained ×0\.5/);

  // Full scans retain every turn context until exit, so the full ×8 multiplier still applies.
  const fullGrouped = await assessScanRisk(
    { roots: [{ path: "/codex", slot_id: "codex", peakUnitBytes: 25 * MIB }], profile: "full" },
    {
      walkRootBytes: async () => 1000 * MIB,
      readAvailableBytes: () => 1024 * MIB,
      readHeapBytes: () => 4 * GIB,
    },
  );
  assert.equal(fullGrouped.estimatedBytes, 1000 * MIB * 8);
  assert.match(formatScanGuardWarning(fullGrouped), /full scan of 1000 MiB source bytes, ×8/);
});

test("scan estimates distinguish adapter slots sharing the same root", async () => {
  const assessment = await assessScanRisk({
    roots: [{ path: "/shared", slot_id: "cursor" }, { path: "/shared", slot_id: "cursor_agent" }],
    profile: "light",
  }, {
    walkRootBytes: async (_root, _limit, slotId) => slotId === "cursor" ? 100 : 10,
    readAvailableBytes: () => 1024,
  });
  assert.deepEqual(assessment.roots?.map((root) => root.bytes), [100, 10]);
  assert.equal(assessment.scannedBytes, 110);
});

test("scan guard records a failed walk and uses remaining heap when availability is unknown", async () => {
  const walkFailure = await assessScanRisk(
    { roots: ["/root"], profile: "light" },
    {
      walkRootBytes: async () => {
        throw new Error("EACCES");
      },
      readAvailableBytes: () => 1024,
    },
  );
  assert.equal(walkFailure.status, "ok");
  assert.match(walkFailure.detail, /could not walk/);

  const unknown = await assessScanRisk(
    { roots: ["/root"], profile: "full" },
    { walkRootBytes: async () => 10 * GIB, readAvailableBytes: () => undefined, readHeapBytes: () => GIB },
  );
  assert.equal(unknown.status, "warn");
  assert.equal(unknown.availableBytes, GIB);
  assert.equal(unknown.estimatedBytes, 80 * GIB);
});

test("scan guard walk sums regular files, honors the limitFiles cap, and never follows symlinks", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-walk-"));
  try {
    await writeFile(path.join(root, "a.jsonl"), Buffer.alloc(512));
    await mkdir(path.join(root, "nested"));
    await writeFile(path.join(root, "nested", "b.jsonl"), Buffer.alloc(512));
    await writeFile(path.join(root, "nested", "c.jsonl"), Buffer.alloc(512));
    await writeFile(path.join(root, "nested", "d.jsonl"), Buffer.alloc(512));
    // A symlinked cycle and a symlinked file must be skipped, not followed.
    await symlink(root, path.join(root, "loop"));
    await symlink(path.join(root, "a.jsonl"), path.join(root, "alias.jsonl"));

    const scannedBytes = async (limitFiles?: number) =>
      (
        await assessScanRisk(
          { roots: [root], limitFiles, profile: "light" },
          { readAvailableBytes: () => 1024 * GIB },
        )
      ).scannedBytes;
    assert.equal(await scannedBytes(), 4 * 512);
    assert.equal(await scannedBytes(2), 2 * 512);
    assert.equal(await scannedBytes(1), 512);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scan guard walk treats a missing root as zero bytes", async () => {
  const assessment = await assessScanRisk(
    { roots: [path.join(os.tmpdir(), "cchistory-lite-no-such-root-xyz")], profile: "light" },
    { readAvailableBytes: () => 1024 * GIB },
  );
  assert.equal(assessment.status, "ok");
  assert.equal(assessment.scannedBytes, 0);
});

// ── Available-memory reading ──

test("available memory prefers Linux MemAvailable, falls back to freemem, and obeys the cgroup cap", () => {
  const meminfo = "MemTotal: 33554432 kB\nMemFree: 1024 kB\nMemAvailable: 16777216 kB\nBuffers: 1 kB\n";
  assert.equal(
    readAvailableMemoryBytes({ totalmem: () => 64 * GIB, availableMemory: () => { throw new Error("unavailable process signal"); },
      platform: "linux",
      readMeminfo: () => meminfo,
      freemem: () => 111,
      constrainedMemory: () => 0,
    }),
    16777216 * 1024,
  );
  // MemAvailable predates older kernels: fall back to freemem.
  assert.equal(
    readAvailableMemoryBytes({ totalmem: () => 64 * GIB, availableMemory: () => { throw new Error("unavailable process signal"); },
      platform: "linux",
      readMeminfo: () => "MemTotal: 33554432 kB\nMemFree: 2048 kB\n",
      freemem: () => 4096,
      constrainedMemory: () => 0,
    }),
    4096,
  );
  // An unreadable meminfo falls back to freemem rather than unknown.
  assert.equal(
    readAvailableMemoryBytes({ totalmem: () => 64 * GIB, availableMemory: () => { throw new Error("unavailable process signal"); },
      platform: "linux",
      readMeminfo: () => {
        throw new Error("EPERM");
      },
      freemem: () => 8192,
      constrainedMemory: () => 0,
    }),
    8192,
  );
  // Other platforms fall back to freemem.
  assert.equal(
    readAvailableMemoryBytes({ totalmem: () => 64 * GIB, availableMemory: () => { throw new Error("unavailable process signal"); }, platform: "win32", freemem: () => 16384, constrainedMemory: () => 0 }),
    16384,
  );
  // An enforced cgroup limit caps the host-wide signal.
  assert.equal(
    readAvailableMemoryBytes({ totalmem: () => 64 * GIB, availableMemory: () => { throw new Error("unavailable process signal"); },
      platform: "linux",
      readMeminfo: () => meminfo,
      freemem: () => 0,
      constrainedMemory: () => 1024,
    }),
    1024,
  );
  // Every signal failing means unknown, never an error.
  assert.equal(
    readAvailableMemoryBytes({ totalmem: () => 64 * GIB, availableMemory: () => { throw new Error("unavailable process signal"); },
      platform: "linux",
      readMeminfo: () => {
        throw new Error("EPERM");
      },
      freemem: () => {
        throw new Error("no sysinfo");
      },
      constrainedMemory: () => {
        throw new Error("no cgroup");
      },
    }),
    undefined,
  );
});

// ── Advisory scan lock ──

test("scan lock holds only pid and startedAt, and release removes it", async () => {
  const lockDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-lock-"));
  try {
    const lockPath = path.join(lockDir, "scan.lock");
    const acquired = await acquireScanLock({ lockPath });
    if (!acquired.acquired) assert.fail("expected the first acquire to succeed");
    const parsed = JSON.parse(await readFile(lockPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), ["pid", "startedAt"]);
    assert.equal(parsed.pid, process.pid);
    assert.ok(!Number.isNaN(Date.parse(String(parsed.startedAt))));
    await acquired.handle.release();
    await assert.rejects(access(lockPath));
    // Releasing twice is safe.
    await acquired.handle.release();
  } finally {
    await rm(lockDir, { recursive: true, force: true });
  }
});

test("scan lock serializes contenders: the second waits, then acquires after release", async () => {
  const lockDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-lock-"));
  try {
    const lockPath = path.join(lockDir, "scan.lock");
    const first = await acquireScanLock({ lockPath });
    if (!first.acquired) assert.fail("expected the first acquire to succeed");

    let fakeNow = 0;
    let sleeps = 0;
    const second = await acquireScanLock({
      lockPath,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
        sleeps += 1;
        if (sleeps === 2) await first.handle.release();
      },
      maxWaitMs: 10_000,
      pollIntervalMs: 100,
    });
    if (!second.acquired) assert.fail("expected the second acquire to succeed after the release");
    assert.ok(sleeps >= 2);
    const holder = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number };
    assert.equal(holder.pid, process.pid);
    await second.handle.release();
  } finally {
    await rm(lockDir, { recursive: true, force: true });
  }
});

test("scan lock refuses after the bounded wait while a live holder persists", async () => {
  const lockDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-lock-"));
  try {
    const lockPath = path.join(lockDir, "scan.lock");
    const first = await acquireScanLock({ lockPath });
    if (!first.acquired) assert.fail("expected the first acquire to succeed");

    let fakeNow = 0;
    const second = await acquireScanLock({
      lockPath,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
      },
      maxWaitMs: 1_000,
      pollIntervalMs: 300,
    });
    assert.equal(second.acquired, false);
    if (second.acquired) assert.fail("unreachable");
    assert.ok(second.waitedMs >= 1_000);
    assert.equal(second.holder?.pid, process.pid);
    await first.handle.release();
  } finally {
    await rm(lockDir, { recursive: true, force: true });
  }
});

test("scan lock reclaims stale holders: dead pid, expired age, and corrupt contents", async () => {
  const lockDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-lock-"));
  try {
    const lockPath = path.join(lockDir, "scan.lock");

    await writeFile(lockPath, JSON.stringify({ pid: 987654, startedAt: new Date().toISOString() }));
    const deadPid = await acquireScanLock({ lockPath, isProcessAlive: () => false });
    if (!deadPid.acquired) assert.fail("expected a dead-pid lock to be reclaimed");
    assert.equal((JSON.parse(await readFile(lockPath, "utf8")) as { pid: number }).pid, process.pid);
    await deadPid.handle.release();

    const expired = new Date(Date.now() - 31 * 60_000).toISOString();
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, startedAt: expired }));
    const wedged = await acquireScanLock({ lockPath });
    if (!wedged.acquired) assert.fail("expected an expired lock to be reclaimed");
    await wedged.handle.release();

    await writeFile(lockPath, "this is not json");
    const corrupt = await acquireScanLock({ lockPath });
    if (!corrupt.acquired) assert.fail("expected a corrupt lock to be reclaimed");
    await corrupt.handle.release();
  } finally {
    await rm(lockDir, { recursive: true, force: true });
  }
});

test("scan lock degrades to proceeding without it when the lock dir is unusable", async () => {
  const lockDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-lock-"));
  try {
    const blocker = path.join(lockDir, "blocker");
    await writeFile(blocker, "a regular file, not a directory");
    const acquired = await acquireScanLock({ lockPath: path.join(blocker, "scan.lock") });
    if (!acquired.acquired) assert.fail("an unusable lock dir must degrade, not block");
    assert.match(acquired.degradedDetail ?? "", /proceeding without it/);
    await acquired.handle.release();
  } finally {
    await rm(lockDir, { recursive: true, force: true });
  }
});

test("the default scan lock lives in the runtime/temp dir and never under a Full store path", () => {
  assert.equal(
    defaultScanLockPath({ XDG_RUNTIME_DIR: "/run/user/1000" }, () => "/tmp"),
    path.join("/run/user/1000", "cchistory-lite-scan.lock"),
  );
  const fallback = defaultScanLockPath({}, () => "/tmp");
  assert.ok(fallback.startsWith(path.join("/tmp", "cchistory-lite-scan")));
  assert.ok(fallback.endsWith(".lock"));
  for (const candidate of [fallback, defaultScanLockPath({ XDG_RUNTIME_DIR: "/run/user/1000" }, () => "/tmp")]) {
    assert.ok(!candidate.toLowerCase().includes(".cchistory"));
  }
});

// ── Scan watchdog ──

test("watchdog reserve follows starting availability even on a large constrained host", () => {
  assert.equal(createScanWatchdog({ totalBytes: 64 * GIB, initialAvailableBytes: 128 * MIB }).floorBytes, 32 * MIB);
  assert.equal(createScanWatchdog({ totalBytes: 64 * GIB, readAvailableBytes: () => undefined }).floorBytes, 0);
  assert.throws(() => createScanWatchdog({ readAvailableBytes: () => 0 }).assertHealthy(), ScanGuardAbortedError);
  const roomy = createScanWatchdog({ initialAvailableBytes: 32 * GIB, readAvailableBytes: () => 4 * GIB });
  assert.equal(roomy.floorBytes, 512 * MIB);
  assert.doesNotThrow(() => roomy.assertHealthy());
});

test("scan watchdog checks on the file cadence and aborts below the floor", () => {
  const floor = 512 * MIB;
  const readings = [10 * floor, 10 * floor, floor - 1];
  let readIndex = 0;
  const watchdog = createScanWatchdog({
    readAvailableBytes: () => readings[Math.min(readIndex++, readings.length - 1)]!,
    floorBytes: floor,
    now: () => 0, // time never advances: only the file cadence can trigger a check
    checkEveryFiles: 2,
    checkIntervalMs: 1_000,
  });
  watchdog.observeProgress({ stage: "file_start" });
  assert.equal(readIndex, 0);
  watchdog.observeProgress({ stage: "file_start" });
  assert.equal(readIndex, 1);
  watchdog.observeProgress({ stage: "file_done" }); // not a counted stage
  watchdog.observeProgress({ stage: "file_start" });
  watchdog.observeProgress({ stage: "file_start" });
  assert.equal(readIndex, 2);
  watchdog.observeProgress({ stage: "file_start" });
  assert.throws(() => watchdog.observeProgress({ stage: "file_start" }), ScanGuardAbortedError);
  // A recorded breach re-throws at checkpoints even with no further events.
  assert.throws(() => watchdog.assertHealthy(), ScanGuardAbortedError);
});

test("scan watchdog checks on the time cadence for slow scans with few files", () => {
  const floor = 512 * MIB;
  let now = 0;
  let reads = 0;
  const watchdog = createScanWatchdog({
    readAvailableBytes: () => {
      reads += 1;
      return 10 * floor;
    },
    floorBytes: floor,
    now: () => now,
    checkEveryFiles: 1_000,
    checkIntervalMs: 500,
  });
  watchdog.observeProgress({ stage: "source_start" });
  assert.equal(reads, 0);
  now = 600;
  watchdog.observeProgress({ stage: "derive_start" });
  assert.equal(reads, 1);
});

test("scan watchdog never aborts on a failed or unknown memory read", () => {
  const failing = createScanWatchdog({
    readAvailableBytes: () => {
      throw new Error("no meminfo");
    },
    floorBytes: 1,
    now: () => 0,
    checkEveryFiles: 1,
  });
  failing.observeProgress({ stage: "file_start" });
  failing.assertHealthy();

  const unknown = createScanWatchdog({
    readAvailableBytes: () => undefined,
    floorBytes: 1,
    now: () => 0,
    checkEveryFiles: 1,
  });
  unknown.observeProgress({ stage: "file_start" });
  unknown.assertHealthy();
});

// ── Kill-switch and messages ──

test("CCHISTORY_SCAN_GUARD kill-switch parsing", () => {
  assert.equal(isScanGuardEnabled(undefined), true);
  assert.equal(isScanGuardEnabled("1"), true);
  assert.equal(isScanGuardEnabled("yes"), true);
  assert.equal(isScanGuardEnabled("0"), false);
  assert.equal(isScanGuardEnabled("false"), false);
  assert.equal(isScanGuardEnabled(" FALSE "), false);
});

test("refusal and warning text distinguish resource limits without recommending guard bypass", async () => {
  const assessment = await assessScanRisk(
    { roots: ["/root"], profile: "light" },
    { walkRootBytes: async () => 193, readAvailableBytes: () => 1024 },
  );
  const estimateRefusal = new ScanGuardRefusedError({ reason: "estimated_memory", assessment });
  assert.match(estimateRefusal.message, /Refusing to scan/);
  assert.match(estimateRefusal.message, /579 B/);
  assert.match(estimateRefusal.message, /1\.0 KiB/);
  assert.match(estimateRefusal.message, /Selected source roots:/);
  assert.match(estimateRefusal.message, /\/root/);
  assert.match(estimateRefusal.message, /193 B/);
  assert.match(estimateRefusal.message, /this scan has no --dir filter/);
  assert.match(estimateRefusal.message, /No complete result/);
  assert.match(estimateRefusal.message, /keep the requested scope/);
  assert.match(estimateRefusal.message, /sources --json/);
  assert.match(estimateRefusal.message, /shell/);
  assert.doesNotMatch(estimateRefusal.message, /CCHISTORY_SCAN_GUARD=0/);
  assert.doesNotMatch(estimateRefusal.message, /does not shrink source bytes/);
  assert.doesNotMatch(estimateRefusal.message, /Narrow the scan with --source, --dir/);

  const scopedAssessment = await assessScanRisk(
    { roots: ["/root"], profile: "light", directoryScoped: true },
    { walkRootBytes: async () => 193, readAvailableBytes: () => 1024 },
  );
  assert.equal(scopedAssessment.directoryScoped, true);
  const scopedRefusal = new ScanGuardRefusedError({ reason: "estimated_memory", assessment: scopedAssessment });
  assert.match(scopedRefusal.message, /Selected source roots after --dir filter:/);
  assert.match(scopedRefusal.message, /already limited this estimate/);
  assert.doesNotMatch(scopedRefusal.message, /no --dir filter/);

  const lockRefusal = new ScanGuardRefusedError({
    reason: "scan_in_progress",
    holder: { pid: 4321, startedAt: "2026-08-30T00:00:00.000Z" },
    waitedMs: 30_000,
  });
  assert.match(lockRefusal.message, /pid 4321/);
  assert.match(lockRefusal.message, /waited 30s/);
  assert.match(lockRefusal.message, /shell/);
  assert.match(lockRefusal.message, /Wait for that scan to finish/);
  assert.doesNotMatch(lockRefusal.message, /CCHISTORY_SCAN_GUARD=0/);

  const abort = new ScanGuardAbortedError({ availableBytes: 300 * MIB, floorBytes: 512 * MIB });
  assert.match(abort.message, /Scan aborted/);
  assert.match(abort.message, /300 MiB/);
  assert.match(abort.message, /512 MiB/);
  assert.doesNotMatch(abort.message, /CCHISTORY_SCAN_GUARD=0/);

  assert.equal(formatScanGuardBytes(512), "512 B");
  assert.equal(formatScanGuardBytes(1536), "1.5 KiB");
  assert.equal(formatScanGuardBytes(200 * GIB), "200 GiB");
});

// ── Guarded scan integration ──

test("unscoped --limit-files estimates the adapter-selected ZCode database and its WAL before reading", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-plan-zcode-"));
  try {
    const sourceRoot = path.join(root, ".zcode");
    const db = path.join(sourceRoot, "cli/db/db.sqlite");
    await mkdir(path.dirname(db), { recursive: true });
    await writeFile(path.join(sourceRoot, "a-config.json"), "{}\n");
    await writeFile(db, "");
    await truncate(db, 128 * MIB);
    await writeFile(`${db}-wal`, "");
    await truncate(`${db}-wal`, 8 * MIB);
    for (const safeMode of [true, false]) {
      const expectedBytes = (await stat(db)).size + (await stat(`${db}-wal`)).size + (await stat(`${db}-shm`).catch(() => ({ size: 0 }))).size;
      const parsedFiles: string[] = [];
      const events: ScanGuardEvent[] = [];
      const snapshot = await scanLiteHistory({
        homeDir: root,
        sourceRefs: ["zcode"],
        sourceRoots: [{ sourceRef: "zcode", baseDir: sourceRoot }],
        limitFiles: 1,
        safeMode,
        scanGuard: { profile: "light" },
        scanGuardDeps: { lock: { lockPath: path.join(root, "scan.lock") }, readAvailableBytes: () => 384 * MIB },
        onScanGuardEvent: event => events.push(event),
        onProgress: (event) => {
          if (event.stage === "file_start" && event.file_path) parsedFiles.push(event.file_path);
        },
      });
      assert.equal(events[0]?.assessment.scannedBytes, expectedBytes);
      assert.equal(events[0]?.assessment.peakUnitMultiplier, LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER);
      assert.equal(events[0]?.assessment.peakUnitSource?.slot_id, "zcode");
      assert.deepEqual(parsedFiles, [db]);
      assert.ok(snapshot.data.loss_audits.length > 0);
      assert.deepEqual(snapshot.projectionIssues, []);
      await assert.rejects(access(path.join(root, "scan.lock")));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the guard includes Cursor supplemental storage outside the selected projects root", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-plan-cursor-"));
  try {
    const projects = path.join(root, ".cursor/projects");
    const db = path.join(root, ".config/Cursor/User/workspaceStorage/fixture/state.vscdb");
    await mkdir(projects, { recursive: true });
    await mkdir(path.dirname(db), { recursive: true });
    await writeFile(db, "");
    await truncate(db, 128 * MIB);
    const events: ScanGuardEvent[] = [];
    const snapshot = await scanLiteHistory({
      homeDir: root,
      sourceRefs: ["cursor"],
      sourceRoots: [{ sourceRef: "cursor", baseDir: projects }],
      limitFiles: 1,
      onScanGuardEvent: event => events.push(event),
      safeMode: true,
      scanGuard: { profile: "light" },
      scanGuardDeps: { lock: { lockPath: path.join(root, "scan.lock") }, readAvailableBytes: () => 360 * MIB },
    });
    assert.equal(events[0]?.assessment.scannedBytes, 128 * MIB);
    assert.equal(events[0]?.assessment.peakUnitMultiplier, LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER);
    assert.ok(snapshot.data.loss_audits.length > 0);
    assert.deepEqual(snapshot.projectionIssues, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("whole-file session identity lookups are budgeted before locating the requested session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-plan-identity-"));
  try {
    const file = path.join(root, "unrelated.json");
    await cp(path.join(mockDataRoot, ".local/share/amp/threads/T-019d19fb-1a2b-7345-8cde-0f1a2b3c4d5e.json"), file);
    await truncate(file, 256 * GIB);
    await assert.rejects(scanLiteHistory({
      homeDir: emptyHome,
      sourceRefs: ["amp"],
      sourceRoots: [{ sourceRef: "amp", baseDir: root }],
      sessionRefs: ["sess:amp:requested"],
      safeMode: true,
      scanGuard: { profile: "light" },
      scanGuardDeps: { lock: { lockPath: path.join(root, "scan.lock") }, readAvailableBytes: () => GIB },
    }), /did not find requested session/);
    await assert.rejects(access(path.join(root, "scan.lock")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("estimation and execution keep one inventory; the next scan discovers new files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-plan-inventory-"));
  try {
    const sessions = path.join(root, "sessions");
    await mkdir(sessions);
    const first = path.join(sessions, "first.jsonl");
    const second = path.join(sessions, "second.jsonl");
    await cp(path.join(mockDataRoot, "fixtures/source-shapes/codex/ordinary-fork.jsonl"), first);
    const bytes = (await stat(first)).size;
    const events: ScanGuardEvent[] = [];
    const parsedFiles: string[] = [];
    const options = {
      homeDir: root,
      sourceRefs: ["codex"],
      sourceRoots: [{ sourceRef: "codex", baseDir: sessions }],
      safeMode: true,
      contextMode: "none" as const,
    };
    const initial = await scanLiteHistory({
      ...options,
      scanGuard: { profile: "light" },
      scanGuardDeps: {
        lock: { lockPath: path.join(root, "scan.lock") },
        readAvailableBytes: () => bytes * 5,
        watchdog: { readAvailableBytes: () => GIB },
      },
      onScanGuardEvent: (event) => {
        events.push(event);
        cpSync(path.join(codexRoot, "2026/04/12/rollout-2026-04-12T09-00-00-codex-delegation-parent.jsonl"), second);
      },
      onProgress: (event) => {
        if (event.stage === "file_start" && event.file_path) parsedFiles.push(event.file_path);
      },
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, "warn");
    if (events[0]?.type === "warn") assert.equal(events[0].assessment.scannedBytes, bytes);
    assert.deepEqual(parsedFiles, [first]);
    assert.equal(initial.listResolvedSessions().length, 1);
    assert.deepEqual(initial.projectionIssues, []);
    const refreshed = await scanLiteHistory(options);
    assert.equal(refreshed.listResolvedSessions().length, 2);
    assert.deepEqual(refreshed.projectionIssues, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ongoing appends remain readable and release the scan lock", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-plan-change-"));
  try {
    const file = path.join(root, "rollout.jsonl");
    await cp(path.join(mockDataRoot, "fixtures/source-shapes/codex/ordinary-fork.jsonl"), file);
    let parseStarts = 0;
    const snapshot = await scanLiteHistory({
      homeDir: emptyHome,
      sourceRefs: ["codex"],
      sourceRoots: [{ sourceRef: "codex", baseDir: root }],
      safeMode: true,
      scanGuard: { profile: "light" },
      scanGuardDeps: { lock: { lockPath: path.join(root, "scan.lock") }, readAvailableBytes: () => GIB },
      onProgress: (event) => {
        if (event.stage === "file_start") {
          appendFileSync(file, "\n");
          const modified = new Date("2030-01-01T00:00:00.000Z");
          utimesSync(file, modified, modified);
        }
        if (event.stage === "file_capture_done") parseStarts += 1;
      },
    });
    assert.ok(parseStarts > 0);
    assert.equal(snapshot.listResolvedSessions().length, 1);
    assert.deepEqual(snapshot.projectionIssues, []);
    await assert.rejects(access(path.join(root, "scan.lock")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("directory pruning is invalidated when excluded metadata changes after estimation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-plan-scope-"));
  try {
    const inside = path.join(root, "inside.jsonl");
    const outside = path.join(root, "outside.jsonl");
    await cp(path.join(codexRoot, "2026/04/12/rollout-2026-04-12T09-00-00-codex-delegation-parent.jsonl"), inside);
    await cp(path.join(mockDataRoot, "fixtures/source-shapes/codex/ordinary-fork.jsonl"), outside);
    const outsideText = await readFile(outside, "utf8");
    const bytes = (await stat(inside)).size;
    let parsedFiles = 0;
    let changed = false;
    const snapshot = await scanLiteHistory({
      homeDir: emptyHome,
      sourceRefs: ["codex"],
      sourceRoots: [{ sourceRef: "codex", baseDir: root }],
      directoryScope: "/workspace/codex-delegated",
      safeMode: true,
      scanGuard: { profile: "light" },
      scanGuardDeps: {
        lock: { lockPath: path.join(root, "scan.lock") },
        readAvailableBytes: () => bytes * 5,
        watchdog: { readAvailableBytes: () => GIB },
      },
      onScanGuardEvent: () => {
        changed = true;
        writeFileSync(outside, outsideText.replaceAll("/workspace/codex-ordinary-fork", "/workspace/codex-delegated"));
        const modified = new Date("2030-01-01T00:00:00.000Z");
        utimesSync(outside, modified, modified);
      },
      onProgress: (event) => { if (event.stage === "file_start") parsedFiles += 1; },
    });
    assert.ok(changed, "the scoped estimate must reach the warning callback");
    assert.equal(parsedFiles, 2);
    assert.equal(snapshot.listResolvedSessions({ directoryScope: "/workspace/codex-delegated" }).length, 2);
    assert.deepEqual(snapshot.projectionIssues, []);
    await assert.rejects(access(path.join(root, "scan.lock")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a guarded scan over the tiny fixture corpus assesses ok and succeeds without events", async () => {
  // The existing suite relies on this: mock_data fixtures are tiny, so the
  // guard never fires there.
  const assessment = await assessScanRisk({ roots: [codexRoot], profile: "light" });
  assert.equal(assessment.status, "ok");

  const events: ScanGuardEvent[] = [];
  const snapshot = await scanLiteHistory({
    homeDir: emptyHome,
    hostname: "cchistory-lite-guard-test-host",
    sourceRefs: ["codex"],
    sourceRoots: [{ sourceRef: "codex", baseDir: codexRoot }],
    safeMode: true,
    contextMode: "none",
    scanGuard: { profile: "light" },
    onScanGuardEvent: (event) => events.push(event),
  });
  assert.ok(snapshot.listSources().length > 0);
  assert.deepEqual(events, []);
});

test("a guarded scan refuses behind a held lock; bypassed probes skip the lock", async () => {
  const lockDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-scan-lock-"));
  try {
    const lockPath = path.join(lockDir, "scan.lock");
    const held = await acquireScanLock({ lockPath });
    if (!held.acquired) assert.fail("expected to hold the lock");
    try {
      let fakeNow = 0;
      const lock = {
        lockPath,
        now: () => fakeNow,
        sleep: async (ms: number) => {
          fakeNow += ms;
        },
        maxWaitMs: 1_000,
        pollIntervalMs: 250,
      };
      await assert.rejects(
        guardedFixtureScan({ profile: "light" }, { lock }),
        (error: unknown) => {
          assert.ok(error instanceof ScanGuardRefusedError);
          assert.equal(error.reason, "scan_in_progress");
          assert.equal(error.holder?.pid, process.pid);
          return true;
        },
      );
      // sample / exact-id show bypass: bounded probes never queue behind a scan.
      const snapshot = await guardedFixtureScan({ profile: "light", bypass: true }, { lock });
      assert.ok(snapshot.listSources().length > 0);
    } finally {
      await held.handle.release();
    }
  } finally {
    await rm(lockDir, { recursive: true, force: true });
  }
});

test("an excessive aggregate estimate warns, preserves readable history, and releases the lock", async () => {
  const lockDir = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-scan-lock-"));
  try {
    const lockPath = path.join(lockDir, "scan.lock");
    const snapshot = await guardedFixtureScan({ profile: "light" }, {
      lock: { lockPath }, walkRootBytes: async () => GIB, readAvailableBytes: () => 96 * MIB,
    });
    assert.ok(snapshot.listResolvedSessions().length > 0);
    assert.deepEqual(snapshot.projectionIssues, []);
    await assert.rejects(access(lockPath));
  } finally { await rm(lockDir, { recursive: true, force: true }); }
});

test("a warn assessment emits exactly one event and the scan proceeds", async () => {
  const events: ScanGuardEvent[] = [];
  const snapshot = await scanLiteHistory({
    homeDir: emptyHome,
    hostname: "cchistory-lite-guard-test-host",
    sourceRefs: ["codex"],
    sourceRoots: [{ sourceRef: "codex", baseDir: codexRoot }],
    safeMode: true,
    contextMode: "none",
    scanGuard: { profile: "light" },
    onScanGuardEvent: (event) => events.push(event),
    scanGuardDeps: {
      walkRootBytes: async () => 100 * MIB,
      // Scaled MiB: 300 estimated > 250 (50% of 500) but < 375 (75%) → warn, then proceed.
      readAvailableBytes: () => 500 * MIB,
    },
  });
  assert.ok(snapshot.listSources().length > 0);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "warn");
  if (events[0]?.type === "warn") assert.equal(events[0].assessment.status, "warn");
});

test("the watchdog aborts a guarded scan when available memory collapses mid-probe", async () => {
  let reads = 0;
  const readAvailableBytes = () => {
    reads += 1;
    // The first read serves the pre-flight estimate; later reads serve the watchdog.
    return reads === 1 ? 16 * GIB : 64 * MIB;
  };
  await assert.rejects(
    guardedFixtureScan(
      { profile: "light" },
      { readAvailableBytes, watchdog: { checkEveryFiles: 1, floorBytes: 512 * MIB } },
    ),
    (error: unknown) => {
      assert.ok(error instanceof ScanGuardAbortedError);
      assert.match(error.message, /reserve set at scan start/);
      assert.doesNotMatch(error.message, /CCHISTORY_SCAN_GUARD=0/);
      return true;
    },
  );
  assert.ok(reads > 1);
});

test("a --dir estimate prices matching source files and ignores junk plus out-of-scope Codex sessions", async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-dir-estimate-"));
  const hugeRoot = path.join(tempHome, "codex-sessions");
  try {
    await cp(codexRoot, hugeRoot, { recursive: true });
    const junk = path.join(hugeRoot, "huge.bin");
    await writeFile(junk, "");
    await truncate(junk, 256 * GIB);
    const outsideSession = path.join(hugeRoot, "huge-outside.jsonl");
    await writeFile(
      outsideSession,
      `${JSON.stringify({
        timestamp: "2026-08-01T00:00:00.000Z",
        type: "session_meta",
        payload: { id: "huge-outside", cwd: "/workspace/other" },
      })}\n`,
    );
    await truncate(outsideSession, 256 * GIB);
    const tightMemory = { readAvailableBytes: () => 512 * MIB };

    const unscoped = await scanLiteHistory({
        homeDir: emptyHome,
        hostname: "cchistory-lite-dir-estimate-host",
        sourceRefs: ["codex"],
        sourceRoots: [{ sourceRef: "codex", baseDir: hugeRoot }],
        safeMode: true,
        contextMode: "none",
        scanGuard: { profile: "light" },
        scanGuardDeps: tightMemory,
      });
    assert.ok(unscoped.listResolvedSessions().length > 0);
    assert.ok(unscoped.data.loss_audits.some(a => a.detail.includes("Read budget exceeded")));
    assert.deepEqual(unscoped.projectionIssues, []);

    const scoped = await scanLiteHistory({
      homeDir: emptyHome,
      hostname: "cchistory-lite-dir-estimate-host",
      sourceRefs: ["codex"],
      sourceRoots: [{ sourceRef: "codex", baseDir: hugeRoot }],
      directoryScope: "/workspace/codex-delegated",
      safeMode: true,
      contextMode: "none",
      scanGuard: { profile: "light" },
      scanGuardDeps: tightMemory,
    });
    assert.ok(scoped.listResolvedSessions({ directoryScope: "/workspace/codex-delegated" }).length > 0);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("a --dir estimate keeps a logical-session group whose known cwds conflict", async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-dir-conflict-"));
  const hugeRoot = path.join(tempHome, "codex-sessions");
  try {
    await mkdir(hugeRoot, { recursive: true });
    const writeSession = async (fileName: string, cwd: string, day: string): Promise<string> => {
      const filePath = path.join(hugeRoot, fileName);
      await writeFile(
        filePath,
        `${JSON.stringify({
          timestamp: `2026-08-0${day}T00:00:00.000Z`,
          type: "session_meta",
          payload: { id: "cwd-conflict", cwd },
        })}\n`,
      );
      return filePath;
    };
    await writeSession("split-a.jsonl", "/workspace/alpha", "1");
    const splitB = await writeSession("split-b.jsonl", "/workspace/beta", "2");
    await truncate(splitB, 256 * GIB);
    const snapshot = await scanLiteHistory({
        homeDir: emptyHome,
        hostname: "cchistory-lite-dir-conflict-host",
        sourceRefs: ["codex"],
        sourceRoots: [{ sourceRef: "codex", baseDir: hugeRoot }],
        directoryScope: "/workspace/gamma",
        safeMode: true,
        contextMode: "none",
        scanGuard: { profile: "light" },
        scanGuardDeps: { readAvailableBytes: () => 512 * MIB },
      });
    assert.ok(snapshot.data.loss_audits.some(a => a.detail.includes("Read budget exceeded")));
    assert.deepEqual(snapshot.projectionIssues, []);
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("CCHISTORY_SCAN_GUARD=0 disables the lock, the estimate, and the watchdog", async () => {
  process.env.CCHISTORY_SCAN_GUARD = "0";
  try {
    const snapshot = await guardedFixtureScan(
      { profile: "light" },
      {
        walkRootBytes: async () => {
          throw new Error("the walk must not run with the guard disabled");
        },
        readAvailableBytes: () => {
          throw new Error("memory must not be read with the guard disabled");
        },
      },
    );
    assert.ok(snapshot.listSources().length > 0);
  } finally {
    delete process.env.CCHISTORY_SCAN_GUARD;
  }
});

test("process available memory wins over host totals and preserves actual exhaustion", () => {
  for (const available of [0, 128 * MIB]) {
    assert.equal(readAvailableMemoryBytes({ totalmem: () => 64 * GIB, availableMemory: () => available, platform: "linux",
      constrainedMemory: () => GIB, readMeminfo: () => "MemAvailable: 16777216 kB\n", freemem: () => 16 * GIB }), available);
  }
});

test("logical-session Codex light scans estimate peak from the largest session group plus retained bytes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-group-estimate-"));
  try {
    const sessions = path.join(root, "sessions");
    await mkdir(sessions);
    const small = path.join(sessions, "small.jsonl");
    const large = path.join(sessions, "large.jsonl");
    await cp(path.join(mockDataRoot, "fixtures/source-shapes/codex/ordinary-fork.jsonl"), small);
    await cp(path.join(codexRoot, "2026/04/12/rollout-2026-04-12T09-00-00-codex-delegation-parent.jsonl"), large);
    const smallBytes = (await stat(small)).size;
    const largeBytes = (await stat(large)).size;
    const totalBytes = smallBytes + largeBytes;
    const expectedPeakUnit = Math.max(smallBytes, largeBytes);
    const expectedEstimate = Math.ceil(
      expectedPeakUnit * LIGHT_SCAN_MEMORY_MULTIPLIER
      + (totalBytes - expectedPeakUnit) * LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER,
    );
    assert.ok(expectedEstimate < totalBytes * LIGHT_SCAN_MEMORY_MULTIPLIER);

    const events: ScanGuardEvent[] = [];
    const snapshot = await scanLiteHistory({
      homeDir: emptyHome,
      hostname: "cchistory-lite-group-estimate-host",
      sourceRefs: ["codex"],
      sourceRoots: [{ sourceRef: "codex", baseDir: sessions }],
      safeMode: true,
      contextMode: "none",
      scanGuard: { profile: "light" },
      scanGuardDeps: {
        lock: { lockPath: path.join(root, "scan.lock") },
        // Choose headroom so the split estimate warns (50% < estimate) while verifying exact breakdown.
        readAvailableBytes: () => expectedEstimate,
        readHeapBytes: () => GIB,
        watchdog: { readAvailableBytes: () => GIB },
      },
      onScanGuardEvent: (event) => events.push(event),
    });
    assert.equal(snapshot.listResolvedSessions().length, 2);
    assert.deepEqual(snapshot.projectionIssues, []);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.assessment.scannedBytes, totalBytes);
    assert.equal(events[0]?.assessment.peakUnitBytes, expectedPeakUnit);
    assert.equal(events[0]?.assessment.estimatedBytes, expectedEstimate);
    assert.equal(events[0]?.assessment.steadyEstimatedBytes, Math.ceil(totalBytes * LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER));
    assert.equal(events[0]?.assessment.peakUnitSource?.slot_id, "codex");
    assert.equal(events[0]?.assessment.peakUnitSource?.scope, "group");
    assert.match(formatScanGuardWarning(events[0]!.assessment), /steady ~.*peak unit ×3 from codex \+ .* retained ×0\.15/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("single uncertain Codex file is isolated without collapsing logical-session grouping for healthy files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-uncertain-isolation-"));
  try {
    const sessions = path.join(root, "sessions");
    await mkdir(sessions);
    const healthyA = path.join(sessions, "healthy-a.jsonl");
    const healthyB = path.join(sessions, "healthy-b.jsonl");
    const uncertainFile = path.join(sessions, "oversized-head.jsonl");
    await cp(path.join(mockDataRoot, "fixtures/source-shapes/codex/ordinary-fork.jsonl"), healthyA);
    await cp(path.join(codexRoot, "2026/04/12/rollout-2026-04-12T09-00-00-codex-delegation-parent.jsonl"), healthyB);
    // First line > 1 MiB triggers sessionKeyState: "uncertain" on this file only.
    const bigLine = JSON.stringify({
      timestamp: "2026-04-12T09:30:00.000Z",
      type: "session_meta",
      payload: { id: "oversized-head-session", cwd: "/workspace/oversized", padding: "x".repeat(1024 * 1024 + 64) },
    });
    const turnLine = JSON.stringify({
      timestamp: "2026-04-12T09:30:01.000Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Oversized head user prompt." }] },
    });
    await writeFile(uncertainFile, `${bigLine}\n${turnLine}\n`);
    const totalBytes = (await stat(healthyA)).size + (await stat(healthyB)).size + (await stat(uncertainFile)).size;
    const expectedPeakUnit = (await stat(uncertainFile)).size;
    const expectedEstimate = Math.ceil(
      expectedPeakUnit * LIGHT_SCAN_MEMORY_MULTIPLIER
      + (totalBytes - expectedPeakUnit) * LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER,
    );
    const events: ScanGuardEvent[] = [];
    const snapshot = await scanLiteHistory({
      homeDir: emptyHome,
      hostname: "cchistory-lite-uncertain-isolation-host",
      sourceRefs: ["codex"],
      sourceRoots: [{ sourceRef: "codex", baseDir: sessions }],
      safeMode: true,
      contextMode: "none",
      scanGuard: { profile: "light" },
      scanGuardDeps: {
        lock: { lockPath: path.join(root, "scan.lock") },
        // 50% of 1.5× estimate < estimate (triggers warn), while 75% / 3 admits the 1 MiB line.
        readAvailableBytes: () => Math.ceil(expectedEstimate * 1.5),
        readHeapBytes: () => GIB,
        watchdog: { readAvailableBytes: () => GIB },
      },
      onScanGuardEvent: (event) => events.push(event),
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]?.assessment.scannedBytes, totalBytes);
    assert.equal(events[0]?.assessment.peakUnitBytes, expectedPeakUnit);
    assert.ok(events[0]!.assessment.peakUnitBytes! < totalBytes, "healthy files must remain grouped separately from the uncertain file");
    assert.equal(events[0]?.assessment.estimatedBytes, expectedEstimate);
    assert.equal(snapshot.listResolvedSessions().length, 3);
    assert.deepEqual(snapshot.projectionIssues, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("promoted file-based logical_session adapters (factory_droid) bound light-scan peak unit per session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cchistory-lite-factory-group-"));
  try {
    const sessions = path.join(root, "sessions");
    await mkdir(sessions);
    const first = path.join(sessions, "session-a.jsonl");
    const second = path.join(sessions, "session-b.jsonl");
    const sample = path.join(
      mockDataRoot,
      ".factory/sessions/-Users-mock-user-workspace-history-lab/11111111-2222-4333-8444-555555555555.jsonl",
    );
    await cp(sample, first);
    const body = await readFile(sample, "utf8");
    await writeFile(second, `${body}\n${body}`);
    const firstBytes = (await stat(first)).size;
    const secondBytes = (await stat(second)).size;
    const totalBytes = firstBytes + secondBytes;
    const expectedPeakUnit = Math.max(firstBytes, secondBytes);
    const expectedEstimate = Math.ceil(
      expectedPeakUnit * LIGHT_SCAN_MEMORY_MULTIPLIER
      + (totalBytes - expectedPeakUnit) * LIGHT_SCAN_RETAINED_MEMORY_MULTIPLIER,
    );
    const events: ScanGuardEvent[] = [];
    const snapshot = await scanLiteHistory({
      homeDir: emptyHome,
      hostname: "cchistory-lite-factory-group-host",
      sourceRefs: ["factory_droid"],
      sourceRoots: [{ sourceRef: "factory_droid", baseDir: sessions }],
      safeMode: true,
      contextMode: "none",
      scanGuard: { profile: "light" },
      scanGuardDeps: {
        lock: { lockPath: path.join(root, "scan.lock") },
        readAvailableBytes: () => expectedEstimate,
        readHeapBytes: () => GIB,
        watchdog: { readAvailableBytes: () => GIB },
      },
      onScanGuardEvent: (event) => events.push(event),
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]?.assessment.scannedBytes, totalBytes);
    assert.equal(events[0]?.assessment.peakUnitBytes, expectedPeakUnit);
    assert.equal(events[0]?.assessment.estimatedBytes, expectedEstimate);
    assert.equal(events[0]?.assessment.peakUnitSource?.slot_id, "factory_droid");
    assert.equal(events[0]?.assessment.peakUnitSource?.scope, "group");
    assert.match(formatScanGuardWarning(events[0]!.assessment), /peak unit ×3 from factory_droid \+ .* retained ×0\.15/);
    assert.equal(snapshot.listResolvedSessions().length, 2);
    assert.deepEqual(snapshot.projectionIssues, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sample/exact queue bypass retains local read admission without refusing the aggregate estimate", async () => {
  const snapshot = await guardedFixtureScan({ profile: "light", bypass: true }, {
    walkRootBytes: async () => MIB, readAvailableBytes: () => MIB, readHeapBytes: () => GIB,
  });
  assert.ok(snapshot.listResolvedSessions().length > 0);
  assert.deepEqual(snapshot.projectionIssues, []);
});
