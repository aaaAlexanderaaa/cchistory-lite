/**
 * Role: Family-safe time-window archive pruning helpers for `scan-planner.ts`.
 * Ensures a connected session family (forks, subagents, or multi-file Kimi/Pi
 * sessions) is pruned only when every file in the family is verified older
 * than `activityAfterMs - TIME_WINDOW_PRUNE_SKEW_MS`.
 * Out of scope: Directory-scope filtering, sample ranking, and probe execution.
 */
import path from "node:path";
import type { SourceDefinition } from "@cchistory/domain";
import { SAMPLE_RANK_CONCURRENCY, mapPool } from "./async-pool.js";
import type { LogicalSessionScanGroup } from "./scan-planner.js";

export async function pruneLogicalSessionGroupsByTimeWindow(input: {
  source: SourceDefinition;
  groups: readonly LogicalSessionScanGroup[];
  activityAfterMs: number;
  safeMode: boolean;
  sourceAdapters: typeof import("@cchistory/source-adapters");
  fileSessionKeys?: ReadonlyMap<string, string>;
}): Promise<{
  retainedGroups: LogicalSessionScanGroup[];
  prunedFiles: string[];
}> {
  const { source, groups, activityAfterMs, safeMode, sourceAdapters, fileSessionKeys } = input;
  if (!sourceAdapters.TIME_WINDOW_PRUNE_JSONL_PLATFORMS.has(source.platform) || groups.length === 0) {
    return { retainedGroups: [...groups], prunedFiles: [] };
  }
  const adapter = sourceAdapters.listPlatformAdapters().find((entry) => entry.platform === source.platform);
  const allFiles = groups.flatMap((group) => group.files);
  const codexStateIndex =
    source.platform === "codex" && allFiles.some((filePath) => filePath.toLowerCase().endsWith(".jsonl.zst"))
      ? sourceAdapters.inspectCodexStateUpdatedAtIndex(allFiles, source.base_dir)
      : undefined;
  const evaluations = await mapPool(groups, SAMPLE_RANK_CONCURRENCY, async (group) => {
    for (const filePath of group.files) {
      const companions =
        !safeMode && adapter?.getCompanionEvidencePaths
          ? await adapter.getCompanionEvidencePaths(source.base_dir, filePath)
          : [];
      const codexStateUpdatedAtMs = codexStateIndex?.lookupUpdatedAtMs(filePath, fileSessionKeys?.get(filePath));
      const verdict = await sourceAdapters.inspectFileActivityPruning({
        platform: source.platform,
        filePath,
        activityAfterMs,
        companionPaths: companions,
        codexStateUpdatedAtMs,
      });
      if (!verdict.prunable) return { group, prunable: false };
    }
    return { group, prunable: group.files.length > 0 };
  });

  const retainedGroups: LogicalSessionScanGroup[] = [];
  const prunedFiles: string[] = [];
  for (const entry of evaluations) {
    if (entry.prunable) {
      for (const filePath of entry.group.files) prunedFiles.push(filePath);
    } else retainedGroups.push(entry.group);
  }
  return { retainedGroups, prunedFiles };
}

export async function pruneSourceFilesByTimeWindow(input: {
  source: SourceDefinition;
  files: readonly string[];
  activityAfterMs: number;
  safeMode: boolean;
  sourceAdapters: typeof import("@cchistory/source-adapters");
}): Promise<{
  retainedFiles: string[];
  prunedFiles: string[];
}> {
  const { source, files, activityAfterMs, safeMode, sourceAdapters } = input;
  if (!sourceAdapters.TIME_WINDOW_PRUNE_JSONL_PLATFORMS.has(source.platform) || files.length === 0) {
    return { retainedFiles: [...files], prunedFiles: [] };
  }

  // Group files into conservative families so multi-file sessions (Kimi wire+context)
  // and forked Pi/Oh-My-Pi parent/child transcripts are always kept or pruned together.
  const families = await buildConservativeFileFamilies(source, files, sourceAdapters);
  const adapter = sourceAdapters.listPlatformAdapters().find((entry) => entry.platform === source.platform);
  const evaluations = await mapPool(families, SAMPLE_RANK_CONCURRENCY, async (familyFiles) => {
    for (const filePath of familyFiles) {
      const companions =
        !safeMode && adapter?.getCompanionEvidencePaths
          ? await adapter.getCompanionEvidencePaths(source.base_dir, filePath)
          : [];
      const verdict = await sourceAdapters.inspectFileActivityPruning({
        platform: source.platform,
        filePath,
        activityAfterMs,
        companionPaths: companions,
      });
      if (!verdict.prunable) return { familyFiles, prunable: false };
    }
    return { familyFiles, prunable: familyFiles.length > 0 };
  });

  const retainedFiles: string[] = [];
  const prunedFiles: string[] = [];
  for (const entry of evaluations) {
    const bucket = entry.prunable ? prunedFiles : retainedFiles;
    for (const filePath of entry.familyFiles) bucket.push(filePath);
  }
  return { retainedFiles, prunedFiles };
}

async function buildConservativeFileFamilies(
  source: SourceDefinition,
  files: readonly string[],
  sourceAdapters: typeof import("@cchistory/source-adapters"),
): Promise<string[][]> {
  if (source.platform === "kimi") {
    const byDir = new Map<string, string[]>();
    for (const filePath of files) {
      const key = path.dirname(path.normalize(filePath));
      const list = byDir.get(key);
      if (list) list.push(filePath);
      else byDir.set(key, [filePath]);
    }
    return [...byDir.values()];
  }

  if (source.platform === "pi" || source.platform === "oh_my_pi") {
    const inspected = await mapPool(files, SAMPLE_RANK_CONCURRENCY, (filePath) =>
      sourceAdapters.inspectSourceFileLogicalSessionMetadata(source.platform, filePath, {
        includeWorkspaceMetadata: false,
      }),
    );
    const parent = new Map<string, string>();
    const rootOf = (key: string): string => {
      let cur = key;
      while (parent.has(cur)) cur = parent.get(cur)!;
      if (cur !== key) parent.set(key, cur);
      return cur;
    };
    const expectedPrefix = `sess:${source.platform}:`;
    const knownKeys = new Set<string>();
    const exactKeyLookup = new Map<string, string>();
    for (const meta of inspected) {
      if (meta.sessionKeyState !== "known") continue;
      knownKeys.add(meta.sessionKey);
      exactKeyLookup.set(meta.sessionKey, meta.sessionKey);
      const canonical = meta.sessionKey.startsWith(expectedPrefix)
        ? meta.sessionKey
        : `${expectedPrefix}${meta.sessionKey}`;
      const native = canonical.startsWith(expectedPrefix)
        ? canonical.slice(expectedPrefix.length)
        : meta.sessionKey;
      exactKeyLookup.set(canonical, meta.sessionKey);
      exactKeyLookup.set(native, meta.sessionKey);
    }
    const union = (left: string, right: string) => {
      const a = rootOf(left);
      const b = rootOf(right);
      if (a !== b) parent.set(a, b);
    };
    for (const meta of inspected) {
      if (meta.sessionKeyState !== "known") continue;
      if (meta.forkParentKey && knownKeys.has(meta.forkParentKey)) {
        union(meta.sessionKey, meta.forkParentKey);
      }
      for (const relRef of meta.relatedSessionRefs ?? []) {
        const directMatch = exactKeyLookup.get(relRef);
        if (directMatch) {
          if (directMatch !== meta.sessionKey) union(meta.sessionKey, directMatch);
          continue;
        }
        for (const candidateKey of knownKeys) {
          if (candidateKey !== meta.sessionKey && sessionRefMatchesGroup(relRef, candidateKey, source)) {
            union(meta.sessionKey, candidateKey);
          }
        }
      }
    }
    const grouped = new Map<string, string[]>();
    for (const [index, filePath] of files.entries()) {
      const meta = inspected[index]!;
      const key = meta.sessionKeyState === "known" ? rootOf(meta.sessionKey) : `__uncertain__:${index}`;
      const bucket = grouped.get(key);
      if (bucket) bucket.push(filePath);
      else grouped.set(key, [filePath]);
    }
    return [...grouped.values()];
  }

  return files.map((filePath) => [filePath]);
}

export function sessionRefMatchesGroup(ref: string, groupKey: string, source: SourceDefinition): boolean {
  const expected = `sess:${source.platform}:`;
  const canonicalGroup = groupKey.startsWith(expected) ? groupKey : `${expected}${groupKey}`;
  const nativeGroup = canonicalGroup.startsWith(expected) ? canonicalGroup.slice(expected.length) : groupKey;
  if (
    ref === groupKey ||
    ref === canonicalGroup ||
    ref === nativeGroup ||
    ref.endsWith(`:${groupKey}`) ||
    ref.endsWith(`:${nativeGroup}`) ||
    groupKey.endsWith(`:${ref}`)
  ) {
    return true;
  }
  if (ref.startsWith("sess:")) {
    if (!ref.startsWith(expected) || ref.length <= expected.length) return false;
    const nativeRef = ref.slice(expected.length);
    return canonicalGroup.startsWith(ref) || nativeGroup.startsWith(nativeRef);
  }
  return ref.length > 0 && (nativeGroup.startsWith(ref) || groupKey.startsWith(ref));
}
