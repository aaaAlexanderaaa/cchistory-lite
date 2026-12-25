/**
 * Role: Conservative Antigravity scan-plan file narrowing across exact session
 * targeting, fuzzy `show session` references, `--dir` directory scoping, and
 * WAL-aware `--since` time-window pruning with bidirectional family closure.
 * Out of scope: SQLite metadata reading (`summary-index.ts`) and probe execution.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import { normalizeLocalPathIdentity } from "@cchistory/domain";
import { cwdMatchesDirectoryScope } from "../../core/directory-preview.js";
import { targetRefMatchesSession } from "../../core/probe-targets.js";
import { TIME_WINDOW_PRUNE_SKEW_MS } from "../../core/time-window-pruning.js";
import {
  antigravityFileSessionIdentity,
  isAntigravityLegacyFile,
  isAntigravitySummaryDatabase,
  type AntigravitySummaryEntry,
  type AntigravitySummaryIndex,
} from "./summary-index.js";

export interface SelectAntigravityPlanInput {
  files: readonly string[];
  index: AntigravitySummaryIndex;
  sessionRefs?: readonly string[];
  contextTargetRef?: string;
  directoryScope?: string;
  activityAfterMs?: number;
}

export interface SelectAntigravityPlanResult {
  selectedFiles: string[];
  prunedFiles: string[];
  allowedSummarySessionIds: string[];
  prunedByTimeWindow: boolean;
}

export async function selectAntigravityPlanFiles(
  input: SelectAntigravityPlanInput,
): Promise<SelectAntigravityPlanResult | undefined> {
  const { files, index, sessionRefs, contextTargetRef, directoryScope, activityAfterMs } = input;
  const filesBySessionId = new Map<string, string[]>();
  const unindexedFileToEntryId = new Map<string, string>();
  const legacyFiles: string[] = [];
  const otherFiles: string[] = [];

  for (const filePath of files) {
    if (isAntigravitySummaryDatabase(filePath)) continue;
    if (isAntigravityLegacyFile(filePath)) {
      legacyFiles.push(filePath);
      continue;
    }
    const identity = antigravityFileSessionIdentity(filePath);
    if (identity) {
      const list = filesBySessionId.get(identity.canonicalSessionId);
      if (list) list.push(filePath);
      else filesBySessionId.set(identity.canonicalSessionId, [filePath]);
    } else {
      otherFiles.push(filePath);
    }
  }
  // Map unindexed .db files whose internal cascade_id differs from the filename.
  for (const unindexedPath of index.unindexedConversationDbs) {
    const fileId = antigravityFileSessionIdentity(unindexedPath)?.canonicalSessionId;
    if (fileId && !index.entriesBySessionId.has(fileId)) {
      otherFiles.push(unindexedPath);
    } else if (fileId) {
      unindexedFileToEntryId.set(unindexedPath, fileId);
    }
  }

  // Mode 1: Exact or prefix session reference targeting (`show session sess:...`, `trace`, `query`, `stats --session`).
  if (sessionRefs && sessionRefs.length > 0) {
    const applicableRefs = sessionRefs.filter(
      (ref) => ref.startsWith("sess:antigravity:") || !ref.startsWith("sess:"),
    );
    if (applicableRefs.length === 0) {
      return { selectedFiles: [], prunedFiles: [], allowedSummarySessionIds: [], prunedByTimeWindow: false };
    }
    const matchedIds = new Set<string>();
    const unmatchedRefs: string[] = [];
    for (const ref of applicableRefs) {
      let matched = false;
      for (const [sessionId, entry] of index.entriesBySessionId) {
        if (matchesSessionRefCaseInsensitive(ref, sessionId, entry.rawId)) {
          matchedIds.add(sessionId);
          matched = true;
        }
      }
      for (const [sessionId, sessionFiles] of filesBySessionId) {
        if (matchedIds.has(sessionId)) continue;
        const firstIdentity = antigravityFileSessionIdentity(sessionFiles[0]!);
        if (matchesSessionRefCaseInsensitive(ref, sessionId, firstIdentity?.rawId)) {
          matchedIds.add(sessionId);
          matched = true;
        }
      }
      if (!matched) unmatchedRefs.push(ref);
    }
    // If an unscoped ref did not match any known session ID (could be a title or
    // unknown format), avoid over-pruning and let full scan resolve or report it.
    if (unmatchedRefs.some((ref) => !ref.startsWith("sess:"))) {
      return undefined;
    }
    const familyIds = expandBidirectionalFamily(matchedIds, index.entriesBySessionId, index.childrenByParentId);
    const selectedFiles = collectFilesForSessionIds(
      files,
      familyIds,
      index.summaryDbPaths,
      legacyFiles,
      otherFiles,
      index.entriesBySessionId,
      unmatchedRefs.length > 0 ? index.unindexedConversationDbs : [],
    );
    return {
      selectedFiles,
      prunedFiles: [],
      allowedSummarySessionIds: [...familyIds],
      prunedByTimeWindow: false,
    };
  }

  // Mode 2: Single-session `show session <short-ref-or-alias>` targeting without `sess:` prefix.
  if (contextTargetRef) {
    const normalizedRef = contextTargetRef.trim().toLowerCase();
    if (!normalizedRef) return undefined;
    const normalizedPathRef = normalizeLocalPathIdentity(contextTargetRef)?.toLowerCase();
    const matchedIds = new Set<string>();
    let hasMissingTitleEntries = false;
    for (const [sessionId, entry] of index.entriesBySessionId) {
      if (!entry.title) hasMissingTitleEntries = true;
      if (matchesContextTargetEntry(contextTargetRef, normalizedRef, normalizedPathRef, entry)) {
        matchedIds.add(sessionId);
      }
    }
    for (const [sessionId, sessionFiles] of filesBySessionId) {
      if (matchedIds.has(sessionId)) continue;
      const firstIdentity = antigravityFileSessionIdentity(sessionFiles[0]!);
      if (matchesSessionRefCaseInsensitive(contextTargetRef, sessionId, firstIdentity?.rawId)) {
        matchedIds.add(sessionId);
      }
    }
    // If no indexed summary matched and some entries lack titles (title comes from
    // first user step inside .db), fall back to ordinary scan instead of false miss.
    if (matchedIds.size === 0 && (hasMissingTitleEntries || index.unindexedConversationDbs.length > 0)) {
      return undefined;
    }
    for (const [sessionId, entry] of index.entriesBySessionId) {
      if (entry.fromUnindexedDb && entry.workspaceState !== "known") {
        matchedIds.add(sessionId);
      }
    }
    for (const unindexedPath of index.unindexedConversationDbs) {
      const id = unindexedFileToEntryId.get(unindexedPath);
      if (!id) continue;
      if (!index.entriesBySessionId.has(id)) matchedIds.add(id);
    }
    let familyIds = expandBidirectionalFamily(matchedIds, index.entriesBySessionId, index.childrenByParentId);
    if (directoryScope && index.hasWorkspaceColumn) {
      familyIds = filterFamilyIdsByDirectoryScope(familyIds, index.entriesBySessionId, directoryScope);
      if (familyIds.size === 0) {
        const hasScopedUntitled = [...index.entriesBySessionId.values()].some(
          (entry) =>
            !entry.title &&
            (entry.workspaceState !== "known" ||
              entry.workspacePaths.some((ws) => cwdMatchesDirectoryScope(ws, directoryScope))),
        );
        if (hasScopedUntitled) return undefined;
      }
    }
    const selectedFiles = collectFilesForSessionIds(
      files,
      familyIds,
      index.summaryDbPaths,
      legacyFiles,
      otherFiles,
      index.entriesBySessionId,
      [],
    );
    return {
      selectedFiles,
      prunedFiles: [],
      allowedSummarySessionIds: [...familyIds],
      prunedByTimeWindow: false,
    };
  }

  // Mode 3: Collection narrowing via `--dir` and/or `--since`.
  const canPruneByDir = Boolean(directoryScope) && index.hasWorkspaceColumn;
  const canPruneByTime = activityAfterMs !== undefined && Number.isFinite(activityAfterMs) && index.hasModifiedColumn;
  if (!canPruneByDir && !canPruneByTime) {
    return undefined;
  }

  const allSessionIds = new Set<string>([
    ...index.entriesBySessionId.keys(),
    ...filesBySessionId.keys(),
  ]);
  const components = buildUndirectedFamilyComponents(allSessionIds, index.entriesBySessionId);
  const cutoffMs = canPruneByTime ? activityAfterMs! - TIME_WINDOW_PRUNE_SKEW_MS : undefined;

  const retainedSessionIds = new Set<string>();
  const timePrunedFiles: string[] = [];

  for (const component of components) {
    // 1) Directory filter (conservative: keep any family with unknown/invalid/missing workspace).
    if (canPruneByDir && directoryScope) {
      if (!componentMatchesDirectoryScope(component, index.entriesBySessionId, directoryScope)) {
        continue;
      }
    }

    // 2) Time-window filter (double-verified: every member summary time AND every file+WAL mtime < cutoff).
    if (cutoffMs !== undefined) {
      const componentFiles = component.flatMap((id) => filesBySessionId.get(id) ?? []);
      const prunable = await isComponentOlderThanCutoff(component, componentFiles, index.entriesBySessionId, cutoffMs);
      if (prunable) {
        for (const filePath of componentFiles) timePrunedFiles.push(filePath);
        continue;
      }
    }

    for (const sessionId of component) {
      retainedSessionIds.add(sessionId);
    }
  }

  const selectedFiles = collectFilesForSessionIds(
    files,
    retainedSessionIds,
    index.summaryDbPaths,
    legacyFiles,
    otherFiles,
    index.entriesBySessionId,
    [],
  );

  return {
    selectedFiles,
    prunedFiles: timePrunedFiles,
    allowedSummarySessionIds: [...retainedSessionIds],
    prunedByTimeWindow: timePrunedFiles.length > 0,
  };
}

function expandBidirectionalFamily(
  roots: ReadonlySet<string>,
  entriesBySessionId: ReadonlyMap<string, AntigravitySummaryEntry>,
  childrenByParentId: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const result = new Set<string>(roots);
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const parentId = entriesBySessionId.get(current)?.parentSessionId;
    if (parentId && !result.has(parentId)) {
      result.add(parentId);
      queue.push(parentId);
    }
    for (const child of childrenByParentId.get(current) ?? []) {
      if (!result.has(child)) {
        result.add(child);
        queue.push(child);
      }
    }
  }
  return result;
}

function matchesSessionRefCaseInsensitive(ref: string, sessionId: string, rawId?: string): boolean {
  if (targetRefMatchesSession(ref, sessionId, rawId)) return true;
  const lowered = ref.trim().toLowerCase();
  if (!lowered) return false;
  const loweredSession = sessionId.toLowerCase();
  if (loweredSession === lowered || loweredSession.startsWith(lowered)) return true;
  if (rawId) {
    const loweredRaw = rawId.toLowerCase();
    if (loweredRaw === lowered || loweredRaw.startsWith(lowered)) return true;
  }
  const suffix = loweredSession.split(":").at(-1) ?? "";
  return suffix.length > 0 && (suffix === lowered || suffix.startsWith(lowered));
}

function matchesContextTargetEntry(
  rawRef: string,
  normalizedRef: string,
  normalizedPathRef: string | undefined,
  entry: AntigravitySummaryEntry,
): boolean {
  if (matchesSessionRefCaseInsensitive(rawRef, entry.sessionId, entry.rawId)) return true;
  if (entry.title && entry.title.trim().toLowerCase() === normalizedRef) return true;
  for (const ws of entry.workspacePaths) {
    const lowerWs = ws.trim().toLowerCase();
    if (lowerWs === normalizedRef || (normalizedPathRef && lowerWs === normalizedPathRef)) return true;
    if (path.basename(ws).trim().toLowerCase() === normalizedRef) return true;
  }
  return false;
}

function componentMatchesDirectoryScope(
  component: readonly string[],
  entriesBySessionId: ReadonlyMap<string, AntigravitySummaryEntry>,
  directoryScope: string,
): boolean {
  for (const sessionId of component) {
    const entry = entriesBySessionId.get(sessionId);
    if (!entry || entry.workspaceState !== "known" || entry.workspacePaths.length === 0) {
      return true;
    }
    if (entry.workspacePaths.some((ws) => cwdMatchesDirectoryScope(ws, directoryScope))) {
      return true;
    }
  }
  return false;
}

function filterFamilyIdsByDirectoryScope(
  familyIds: ReadonlySet<string>,
  entriesBySessionId: ReadonlyMap<string, AntigravitySummaryEntry>,
  directoryScope: string,
): Set<string> {
  const components = buildUndirectedFamilyComponents(familyIds, entriesBySessionId);
  const retained = new Set<string>();
  for (const component of components) {
    if (componentMatchesDirectoryScope(component, entriesBySessionId, directoryScope)) {
      for (const id of component) retained.add(id);
    }
  }
  return retained;
}

function buildUndirectedFamilyComponents(
  allSessionIds: ReadonlySet<string>,
  entriesBySessionId: ReadonlyMap<string, AntigravitySummaryEntry>,
): string[][] {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let cur = id;
    while (parent.has(cur)) cur = parent.get(cur)!;
    if (cur !== id) parent.set(id, cur);
    return cur;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const id of allSessionIds) {
    const entry = entriesBySessionId.get(id);
    if (entry?.parentSessionId && allSessionIds.has(entry.parentSessionId)) {
      union(id, entry.parentSessionId);
    }
  }
  const grouped = new Map<string, string[]>();
  for (const id of allSessionIds) {
    const root = find(id);
    const list = grouped.get(root);
    if (list) list.push(id);
    else grouped.set(root, [id]);
  }
  return [...grouped.values()];
}

async function isComponentOlderThanCutoff(
  component: readonly string[],
  componentFiles: readonly string[],
  entriesBySessionId: ReadonlyMap<string, AntigravitySummaryEntry>,
  cutoffMs: number,
): Promise<boolean> {
  if (component.length === 0) return false;
  for (const sessionId of component) {
    const entry = entriesBySessionId.get(sessionId);
    if (!entry || entry.updatedAtMs === undefined || entry.updatedAtMs >= cutoffMs) {
      return false;
    }
  }
  for (const filePath of componentFiles) {
    const mtimeMs = await readEffectiveFileMtimeMs(filePath);
    if (mtimeMs === undefined || mtimeMs >= cutoffMs) {
      return false;
    }
  }
  return true;
}

async function readEffectiveFileMtimeMs(filePath: string): Promise<number | undefined> {
  let maxMtime: number | undefined;
  try {
    const stats = await stat(filePath);
    maxMtime = stats.mtimeMs;
  } catch {
    return undefined;
  }
  if (filePath.endsWith(".db")) {
    try {
      const walStats = await stat(`${filePath}-wal`);
      if (walStats.mtimeMs > maxMtime) maxMtime = walStats.mtimeMs;
    } catch {
      // No WAL file is normal for checkpointed SQLite databases.
    }
  }
  return maxMtime;
}

function collectFilesForSessionIds(
  originalFiles: readonly string[],
  sessionIds: ReadonlySet<string>,
  summaryDbPaths: readonly string[],
  legacyFiles: readonly string[],
  otherFiles: readonly string[],
  entriesBySessionId: ReadonlyMap<string, AntigravitySummaryEntry>,
  extraFiles: readonly string[],
): string[] {
  const includeSummaryDbs =
    summaryDbPaths.length > 0 &&
    ([...sessionIds].some((id) => {
      const entry = entriesBySessionId.get(id);
      return entry !== undefined && !entry.fromUnindexedDb;
    }) ||
      legacyFiles.length > 0);
  const allowedSet = new Set<string>([...legacyFiles, ...otherFiles, ...extraFiles]);
  if (includeSummaryDbs) {
    for (const dbPath of summaryDbPaths) allowedSet.add(dbPath);
  }
  for (const filePath of originalFiles) {
    const identity = antigravityFileSessionIdentity(filePath);
    if (identity && sessionIds.has(identity.canonicalSessionId)) {
      allowedSet.add(filePath);
    }
  }
  // Preserve original inventory order.
  return originalFiles.filter((filePath) => allowedSet.has(filePath));
}
