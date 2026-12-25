/**
 * Role: Source scan planning, logical-session file grouping, selective Codex
 * activity-bound ranking, sample file selection, directory-scope pre-filtering,
 * and peak-unit memory estimation.
 * Out of scope: Executing source probes, scan guards, and snapshot indexing.
 */
import os from "node:os";
import path from "node:path";
import type { LogicalQuery, SourceDefinition } from "@cchistory/domain";
import { hasSessionFamilyLinkTool, pathMatchesDirectoryScope } from "@cchistory/canonical";
import {
  SourceReadBudgetExceededError,
  type SourceFileReadPlan,
  type SourceReadBudget,
} from "@cchistory/source-adapters";
import type { PreparationMetadata } from "./preparation-metadata.js";
import { selectSampleSourceFiles, sourceFileMayBeInDirectoryScope } from "./sample-selection.js";
import {
  LIGHT_SCAN_MEMORY_MULTIPLIER,
  LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER,
  type ScanPeakUnitScope,
} from "./scan-guard.js";
import type { QueryReadWork, SelectiveGroupPlan } from "./selective-query.js";
import { assertLiteSourceRoot, isExplicitSourceRootOverride } from "./source-resolution.js";
import {
  pruneLogicalSessionGroupsByTimeWindow,
  pruneSourceFilesByTimeWindow,
  sessionRefMatchesGroup,
} from "./time-window-plan.js";
import type { ScanLiteHistoryOptions } from "./types.js";

export { selectSampleSourceFiles } from "./sample-selection.js";

export interface LogicalSessionScanGroup {
  files: readonly string[];
  targetSessionRefs?: readonly string[];
}

export interface PreparedSourceScan {
  discoveredPrimaryFiles: number;
  readPlan: SourceFileReadPlan;
  selectionEvidence: readonly SourceFileReadPlan[];
  selectSessionFiles?: boolean;
  groups?: readonly LogicalSessionScanGroup[];
  fallbackFiles?: readonly string[];
  prunedFiles?: readonly string[];
  allowedSummarySessionIds?: readonly string[];
  excludeAntigravityCascadeIds?: readonly string[];
  unreadableRoots?: ReadonlyArray<{ path: string; code: string; reason: string }>;
  skippedSupplementalRoots?: ReadonlyArray<{ path: string; reason: string }>;
}

export type GetSourceScanPlan = (source: SourceDefinition, options: ScanLiteHistoryOptions) => Promise<PreparedSourceScan>;

export function buildListSourceFilesOptions(
  source: SourceDefinition,
  options: Pick<ScanLiteHistoryOptions, "sourceRoots" | "homeDir" | "env" | "platform" | "appDataDir">,
) {
  const effectiveHomeDir = options.homeDir ?? os.homedir();
  return {
    explicitBaseDir: isExplicitSourceRootOverride(source, options),
    homeDir: effectiveHomeDir,
    env: options.env,
    platform: options.platform,
    appDataDir: options.appDataDir,
    validateSupplementalRoot: (rootDir: string) => assertLiteSourceRoot(rootDir, { homeDir: effectiveHomeDir }),
  };
}

export function buildProbeOptions(
  source: SourceDefinition,
  options: ScanLiteHistoryOptions,
  targetSessionRefs: readonly string[] | undefined = options.sessionRefs,
) {
  const effectiveHomeDir = options.homeDir ?? os.homedir();
  const scopedTargetRefs = targetSessionRefs?.filter(
    (ref) => !ref.startsWith("sess:") || ref.startsWith(`sess:${source.platform}:`),
  );
  return {
    source_ids: [source.id],
    retain_raw_records: false,
    read_budget: options.readBudget,
    target_session_refs: scopedTargetRefs,
    allow_missing_target_sessions: true,
    limit_files_per_source: options.limitFiles,
    safe_mode: options.safeMode,
    discovery_context: {
      homeDir: effectiveHomeDir,
      env: options.env,
      platform: options.platform,
      appDataDir: options.appDataDir,
    },
    ...(isExplicitSourceRootOverride(source, options) ? { explicit_source_ids: new Set([source.id]) } : {}),
    validate_supplemental_root: (rootDir: string) => assertLiteSourceRoot(rootDir, { homeDir: effectiveHomeDir }),
    on_progress: options.onProgress,
  };
}

export function computePlanPeakUnit(
  source: SourceDefinition,
  plan: PreparedSourceScan,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
): { peakUnitBytes: number; peakUnitMultiplier: number; peakUnitScope: ScanPeakUnitScope } {
  if (!plan.groups || plan.groups.length === 0) {
    const hasPathBackedSqlite = plan.readPlan.files.some((file) =>
      sourceAdapters.isPathBackedSqliteSourceFile(source.platform, file),
    );
    return {
      peakUnitBytes: plan.readPlan.bytes,
      peakUnitMultiplier: hasPathBackedSqlite
        ? LIGHT_SCAN_SQLITE_CONTAINER_MEMORY_MULTIPLIER
        : LIGHT_SCAN_MEMORY_MULTIPLIER,
      peakUnitScope: "source",
    };
  }
  let maxGroupBytes = 0;
  for (const group of plan.groups) {
    const evidence = new Set<string>();
    for (const rawFile of group.files) {
      const file = path.normalize(rawFile);
      evidence.add(file);
      for (const companion of plan.readPlan.companions[file] ?? []) {
        evidence.add(companion);
      }
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${file}${suffix}`;
        if (sidecar in plan.readPlan.versions) evidence.add(sidecar);
      }
    }
    let groupBytes = 0;
    for (const entry of evidence) {
      groupBytes += plan.readPlan.versions[entry]?.size ?? 0;
    }
    if (groupBytes > maxGroupBytes) maxGroupBytes = groupBytes;
  }
  return {
    peakUnitBytes: Math.min(maxGroupBytes, plan.readPlan.bytes),
    peakUnitMultiplier: LIGHT_SCAN_MEMORY_MULTIPLIER,
    peakUnitScope: "group",
  };
}

export async function prepareSourceScan(
  source: SourceDefinition,
  options: ScanLiteHistoryOptions,
  adapters: typeof import("@cchistory/source-adapters"),
  metadata: PreparationMetadata,
): Promise<PreparedSourceScan> {
  const adapter = adapters.listPlatformAdapters().find((entry) => entry.platform === source.platform);
  let files: readonly string[];
  let discoveredPrimaryFiles: number;
  let groups: readonly LogicalSessionScanGroup[] | undefined;
  const selectionEvidence = new Set<SourceFileReadPlan>();
  let unreadableRoots: ReadonlyArray<{ path: string; code: string; reason: string }> | undefined;
  let skippedSupplementalRoots: ReadonlyArray<{ path: string; reason: string }> | undefined;
  let prunedFiles: readonly string[] | undefined;
  let allowedSummarySessionIds: readonly string[] | undefined;
  let excludeAntigravityCascadeIds: readonly string[] | undefined;
  const allowTimeWindowPrune =
    options.activityAfterMs !== undefined &&
    Number.isFinite(options.activityAfterMs) &&
    !options.sample &&
    !options.sessionRefs?.length;
  if (adapter?.projectionBoundary === "logical_session") {
    let fileSessionKeys: ReadonlyMap<string, string> | undefined;
    ({ files, groups, fileSessionKeys, discoveredPrimaryFiles, unreadableRoots, skippedSupplementalRoots } = await prepareLogicalSessionGroups(
      source,
      options,
      adapters,
      async (filePaths, includeWorkspaceMetadata) => {
        const inspected = await metadata.inspect(source, filePaths, {
          includeWorkspaceMetadata,
          workspaceScan: source.platform === "codex" && options.directoryScope ? "first" : "full",
        });
        for (const evidence of inspected.evidence) selectionEvidence.add(evidence);
        return inspected.metadata;
      },
    ));
    if (allowTimeWindowPrune && groups && groups.length > 0) {
      const pruned = await pruneLogicalSessionGroupsByTimeWindow({
        source,
        groups,
        activityAfterMs: options.activityAfterMs!,
        safeMode: options.safeMode ?? false,
        sourceAdapters: adapters,
        fileSessionKeys,
      });
      if (pruned.prunedFiles.length > 0) {
        selectionEvidence.add(
          await adapters.createSourceFileReadPlan(source, pruned.prunedFiles, options.safeMode ?? false),
        );
        prunedFiles = pruned.prunedFiles;
        groups = pruned.retainedGroups.length > 0 ? pruned.retainedGroups : undefined;
        files = pruned.retainedGroups.flatMap((group) => group.files);
      }
    }
  } else {
    const inventory = await adapters.inspectSourceFileInventory(
      source.platform,
      source.base_dir,
      options.limitFiles,
      buildListSourceFilesOptions(source, options),
    );
    files = inventory.files;
    unreadableRoots = inventory.unreadable_roots;
    skippedSupplementalRoots = inventory.skipped_supplemental_roots;
    discoveredPrimaryFiles = files.length;
    if (source.platform === "antigravity") {
      const requestedSessionRefs = options.sessionRefs?.filter((ref) => ref.trim().length > 0);
      const contextTargetRef =
        !requestedSessionRefs?.length && options.contextTarget?.kind === "session"
          ? options.contextTarget.ref
          : undefined;
      const needsSummaryNarrowing = Boolean(
        (options.sample && options.directoryScope) ||
          requestedSessionRefs?.length ||
          contextTargetRef ||
          options.directoryScope ||
          allowTimeWindowPrune,
      );
      if (!needsSummaryNarrowing) {
        excludeAntigravityCascadeIds = adapters.collectAntigravityDiskConversationIds(files);
        if (options.sample) {
          const nonSummaryFiles = files.filter((filePath) => !adapters.isAntigravitySummaryDatabase(filePath));
          const sampleCandidates = nonSummaryFiles.length > 0 ? nonSummaryFiles : files;
          files = await selectSampleSourceFiles(source, sampleCandidates, options.sample.perSource, adapters);
        }
      } else {
        const summaryIndex = adapters.inspectAntigravitySummaryIndex(files);
        if (summaryIndex) {
          excludeAntigravityCascadeIds = summaryIndex.allDiskConversationIds;
          if (options.sample) {
            if (options.directoryScope) {
              const scoped = await adapters.selectAntigravityPlanFiles({
                files,
                index: summaryIndex,
                directoryScope: options.directoryScope,
              });
              if (scoped) {
                files = scoped.selectedFiles;
                allowedSummarySessionIds = scoped.allowedSummarySessionIds;
              }
            }
            const nonSummaryFiles = files.filter((filePath) => !adapters.isAntigravitySummaryDatabase(filePath));
            const sampleCandidates = nonSummaryFiles.length > 0 ? nonSummaryFiles : files;
            files = await selectSampleSourceFiles(source, sampleCandidates, options.sample.perSource, adapters);
          } else {
            const antigravityPlan = await adapters.selectAntigravityPlanFiles({
              files,
              index: summaryIndex,
              sessionRefs: requestedSessionRefs?.length ? requestedSessionRefs : undefined,
              contextTargetRef,
              directoryScope: options.directoryScope,
              activityAfterMs: allowTimeWindowPrune ? options.activityAfterMs : undefined,
            });
            if (antigravityPlan) {
              files = antigravityPlan.selectedFiles;
              allowedSummarySessionIds = antigravityPlan.allowedSummarySessionIds;
              if (antigravityPlan.prunedByTimeWindow && antigravityPlan.prunedFiles.length > 0) {
                selectionEvidence.add(
                  await adapters.createSourceFileReadPlan(source, antigravityPlan.prunedFiles, options.safeMode ?? false),
                );
                prunedFiles = antigravityPlan.prunedFiles;
              }
            }
          }
        } else {
          excludeAntigravityCascadeIds = adapters.collectAntigravityDiskConversationIds(files);
          if (options.sample) {
            const nonSummaryFiles = files.filter((filePath) => !adapters.isAntigravitySummaryDatabase(filePath));
            const sampleCandidates = nonSummaryFiles.length > 0 ? nonSummaryFiles : files;
            files = await selectSampleSourceFiles(source, sampleCandidates, options.sample.perSource, adapters);
          }
        }
      }
    } else {
      if (options.directoryScope) {
        files = files.filter((file) => sourceFileMayBeInDirectoryScope(adapters, source, file, options.directoryScope!));
      }
      if (options.sample) files = await selectSampleSourceFiles(source, files, options.sample.perSource, adapters);
      if (allowTimeWindowPrune && files.length > 0) {
        const pruned = await pruneSourceFilesByTimeWindow({
          source,
          files,
          activityAfterMs: options.activityAfterMs!,
          safeMode: options.safeMode ?? false,
          sourceAdapters: adapters,
        });
        if (pruned.prunedFiles.length > 0) {
          selectionEvidence.add(
            await adapters.createSourceFileReadPlan(source, pruned.prunedFiles, options.safeMode ?? false),
          );
          prunedFiles = pruned.prunedFiles;
          files = pruned.retainedFiles;
        }
      }
    }
  }
  const selectedFiles = groups ? groups.flatMap((group) => group.files) : files;
  const readPlan = await adapters.createSourceFileReadPlan(source, selectedFiles, options.safeMode ?? false);
  // Some source-level identity lookups read whole JSON files. Budget all their
  // candidates before doing that work; retain the probe's existing targeting rule.
  // Antigravity is narrowed above via conversation_summaries.db when present, and
  // falls back to whole-source scanning when no summary index exists so parent/child
  // relationships in small fixtures stay intact.
  const selectSessionFiles =
    adapter?.projectionBoundary !== "logical_session" &&
    source.platform !== "antigravity" &&
    !options.directoryScope &&
    !options.sample &&
    Boolean(options.sessionRefs?.length);
  return {
    discoveredPrimaryFiles,
    readPlan,
    selectionEvidence: [...selectionEvidence],
    selectSessionFiles,
    groups,
    fallbackFiles: groups ? files : undefined,
    ...(prunedFiles ? { prunedFiles } : {}),
    ...(allowedSummarySessionIds !== undefined ? { allowedSummarySessionIds } : {}),
    ...(excludeAntigravityCascadeIds !== undefined ? { excludeAntigravityCascadeIds } : {}),
    ...(unreadableRoots?.length ? { unreadableRoots } : {}),
    skippedSupplementalRoots,
  };
}

export async function prepareSelectiveGroups(
  plan: PreparedSourceScan,
  query: LogicalQuery,
  work: QueryReadWork,
  assertHealthy: () => void,
  budget?: SourceReadBudget,
): Promise<SelectiveGroupPlan | undefined> {
  if (!plan.groups?.length) {
    work.fallbackReason = "uncertain_grouping";
    return undefined;
  }
  const adapters = await import("@cchistory/source-adapters");
  for (const evidence of plan.selectionEvidence) await adapters.assertSourceFileReadPlanCurrent(evidence);
  await adapters.assertSourceFileReadPlanCurrent(plan.readPlan);
  const byFile = new Map<string, import("@cchistory/source-adapters").CodexActivityEvidence>();
  for (const file of plan.readPlan.files) {
    try {
      budget?.admit(plan.readPlan.versions[file]?.size ?? 0, file);
    } catch (error) {
      if (!(error instanceof SourceReadBudgetExceededError)) throw error;
      work.fallbackReason = "read_budget";
      return undefined;
    }
    const evidence = await adapters.inspectCodexActivityEvidence(plan.readPlan, file);
    work.inventoryFiles++;
    work.inventoryBytesRead += evidence.bytesRead;
    work.inventoryRecordsDecoded += evidence.recordsDecoded;
    byFile.set(file, evidence);
    assertHealthy();
    if (!evidence.supported || hasSessionFamilyLinkTool(evidence.toolNames)) {
      work.fallbackReason = evidence.reason ?? "family_link_tool";
      return undefined;
    }
  }
  const groups = plan.groups.map((group) => ({ group, evidence: group.files.map((file) => byFile.get(file)!) }));
  if (
    groups.some((g) => new Set(g.evidence.map((e) => e.sessionId)).size !== 1) ||
    new Set(groups.map((g) => g.evidence[0]?.sessionId)).size !== groups.length
  ) {
    work.fallbackReason = "group_identity_mismatch";
    return undefined;
  }
  const ranked = groups
    .map((g) => ({ group: g.group, bound: g.evidence.reduce((max, e) => (e.upperBound! > max ? e.upperBound! : max), "") }))
    .sort((a, b) => b.bound.localeCompare(a.bound));
  await adapters.assertSourceFileReadPlanCurrent(plan.readPlan);
  return { groups: ranked.map((x) => x.group), upperBounds: ranked.map((x) => x.bound), query, stopped: false };
}

async function prepareLogicalSessionGroups(
  source: SourceDefinition,
  options: ScanLiteHistoryOptions,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
  inspectGroupFiles: (
    filePaths: readonly string[],
    includeWorkspaceMetadata: boolean,
  ) => Promise<import("@cchistory/source-adapters").SourceFileLogicalSessionMetadata[]>,
): Promise<{
  files: readonly string[];
  groups?: readonly LogicalSessionScanGroup[];
  fileSessionKeys?: ReadonlyMap<string, string>;
  discoveredPrimaryFiles: number;
  unreadableRoots?: ReadonlyArray<{ path: string; code: string; reason: string }>;
  skippedSupplementalRoots?: ReadonlyArray<{ path: string; reason: string }>;
}> {
  const inventory = await sourceAdapters.inspectSourceFileInventory(
    source.platform,
    source.base_dir,
    options.limitFiles,
    buildListSourceFilesOptions(source, options),
  );
  const listedFiles = inventory.files;
  const unreadableRoots = inventory.unreadable_roots;
  const skippedSupplementalRoots = inventory.skipped_supplemental_roots;
  let files = options.directoryScope
    ? listedFiles.filter((filePath) =>
        sourceFileMayBeInDirectoryScope(sourceAdapters, source, filePath, options.directoryScope!),
      )
    : listedFiles;
  if (options.sample) {
    if (options.directoryScope && files.length > 0) {
      const inspected = await inspectGroupFiles(files, true);
      files = files.filter((_filePath, index) => {
        const metadata = inspected[index]!;
        if (metadata.workingDirectoryState !== "known" || !metadata.workingDirectory) return true;
        return pathMatchesDirectoryScope(metadata.workingDirectory, options.directoryScope!);
      });
    }
    files = await selectSampleSourceFiles(source, files, options.sample.perSource, sourceAdapters);
  }
  if (files.length === 0) {
    return { files: [], discoveredPrimaryFiles: listedFiles.length, unreadableRoots, skippedSupplementalRoots };
  }

  const filesByGroup = new Map<
    string,
    {
      files: string[];
      workingDirectoryState: "known" | "absent" | "uncertain";
      workingDirectory?: string;
      relatedSessionRefs: Set<string>;
      uncertain: boolean;
    }
  >();
  const requestedSessionRefs = options.sessionRefs?.filter((ref) => ref.trim().length > 0) ?? [];
  const inspectedFiles = await inspectGroupFiles(files, Boolean(options.directoryScope || requestedSessionRefs.length > 0));
  const fileSessionKeys = new Map<string, string>();
  // Isolate files whose session key could not be read cheaply (oversized line 1
  // or transient read error) into singleton groups instead of discarding grouping
  // for the entire source. If a parsed session id later collides with a known
  // group, scanLogicalSessionGroups automatically falls back to the source collector.
  for (const [fileIndex, filePath] of files.entries()) {
    const metadata = inspectedFiles[fileIndex]!;
    if (metadata.sessionKeyState === "uncertain") {
      filesByGroup.set(`__uncertain__:${fileIndex}`, {
        files: [filePath],
        workingDirectoryState: "uncertain",
        relatedSessionRefs: new Set(),
        uncertain: true,
      });
      continue;
    }
    const key = metadata.sessionKey;
    fileSessionKeys.set(filePath, key);
    const group = filesByGroup.get(key);
    if (group) {
      group.files.push(filePath);
      for (const ref of metadata.relatedSessionRefs ?? []) group.relatedSessionRefs.add(ref);
      if (metadata.forkParentKey) group.relatedSessionRefs.add(metadata.forkParentKey);
      if (
        group.workingDirectoryState === "uncertain" ||
        metadata.workingDirectoryState === "uncertain" ||
        (group.workingDirectoryState === "known" &&
          metadata.workingDirectoryState === "known" &&
          group.workingDirectory !== metadata.workingDirectory)
      ) {
        group.workingDirectoryState = "uncertain";
        group.workingDirectory = undefined;
      } else if (group.workingDirectoryState === "absent" && metadata.workingDirectoryState === "known") {
        group.workingDirectoryState = metadata.workingDirectoryState;
        group.workingDirectory = metadata.workingDirectory;
      }
    } else {
      filesByGroup.set(key, {
        files: [filePath],
        workingDirectoryState: metadata.workingDirectoryState,
        workingDirectory: metadata.workingDirectory,
        relatedSessionRefs: new Set([
          ...(metadata.relatedSessionRefs ?? []),
          ...(metadata.forkParentKey ? [metadata.forkParentKey] : []),
        ]),
        uncertain: false,
      });
    }
  }

  const directMatchingGroupEntries = [...filesByGroup.entries()].filter(
    ([groupKey, group]) => !group.uncertain && requestedSessionRefs.some((ref) => sessionRefMatchesGroup(ref, groupKey, source)),
  );
  const relatedMatchingGroupEntries = [...filesByGroup.entries()].filter(
    ([, group]) =>
      !group.uncertain &&
      requestedSessionRefs.some((ref) =>
        [...group.relatedSessionRefs].some((relatedRef) => sessionRefMatchesGroup(ref, relatedRef, source)),
      ),
  );
  const companionRefs = new Set(directMatchingGroupEntries.flatMap(([, group]) => [...group.relatedSessionRefs]));
  const matchingGroupEntries = [...filesByGroup.entries()].filter(
    ([groupKey, group]) =>
      group.uncertain ||
      directMatchingGroupEntries.some(([directKey]) => directKey === groupKey) ||
      relatedMatchingGroupEntries.some(([relatedKey]) => relatedKey === groupKey) ||
      [...companionRefs].some((ref) => sessionRefMatchesGroup(ref, groupKey, source)) ||
      [...group.relatedSessionRefs].some((relatedRef) =>
        directMatchingGroupEntries.some(([directKey]) => sessionRefMatchesGroup(relatedRef, directKey, source)),
      ),
  );
  const hasKnownMatch = directMatchingGroupEntries.length > 0 || relatedMatchingGroupEntries.length > 0;
  const targetGroups =
    requestedSessionRefs.length === 0 || !hasKnownMatch ? [...filesByGroup.entries()] : matchingGroupEntries;
  // Read forks alongside their already-selected parent so copied native usage
  // checkpoints can be compared before projecting either session.
  const selected = targetGroups.filter(
    ([, group]) =>
      !options.directoryScope ||
      group.workingDirectoryState !== "known" ||
      !group.workingDirectory ||
      pathMatchesDirectoryScope(group.workingDirectory, options.directoryScope),
  );
  const selectedKeys = new Set(selected.filter(([, group]) => !group.uncertain).map(([key]) => key));
  const roots = new Map<string, string>();
  const rootOf = (key: string) => {
    let root = key;
    while (roots.has(root)) root = roots.get(root)!;
    if (root !== key) roots.set(key, root);
    return root;
  };
  for (const meta of inspectedFiles) {
    if (meta.sessionKeyState !== "known" || !selectedKeys.has(meta.sessionKey)) continue;
    if (meta.forkParentKey && selectedKeys.has(meta.forkParentKey)) {
      const child = rootOf(meta.sessionKey);
      const parent = rootOf(meta.forkParentKey);
      if (child !== parent) roots.set(child, parent);
    }
    if (options.activityAfterMs !== undefined && meta.relatedSessionRefs?.length) {
      for (const relRef of meta.relatedSessionRefs) {
        for (const candidateKey of selectedKeys) {
          if (candidateKey !== meta.sessionKey && sessionRefMatchesGroup(relRef, candidateKey, source)) {
            const a = rootOf(meta.sessionKey);
            const b = rootOf(candidateKey);
            if (a !== b) roots.set(a, b);
          }
        }
      }
    }
  }
  const filesByFamily = new Map<string, string[]>();
  for (const [key, group] of selected) {
    const root = rootOf(key);
    const family = filesByFamily.get(root);
    if (family) {
      for (const filePath of group.files) family.push(filePath);
    } else filesByFamily.set(root, [...group.files]);
  }
  const selectedGroupFiles = Array.from(filesByFamily.values(), (groupFiles) => ({
    files: groupFiles,
    targetSessionRefs: requestedSessionRefs.length > 0 ? [] : undefined,
  }));

  if (selectedGroupFiles.length === 0) {
    return { files: [], discoveredPrimaryFiles: listedFiles.length, unreadableRoots, skippedSupplementalRoots };
  }

  return { files, groups: selectedGroupFiles, fileSessionKeys, discoveredPrimaryFiles: listedFiles.length, unreadableRoots, skippedSupplementalRoots };
}
