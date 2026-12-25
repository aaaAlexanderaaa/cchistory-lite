import { promises as fs } from "node:fs";
import path from "node:path";
import type { SourcePlatform } from "@cchistory/domain";
import { normalizeLocalPathIdentity } from "@cchistory/domain";
import { getPlatformAdapter } from "../platforms/registry.js";
import { getSourceFilePriority } from "./source-identity.js";

export function normalizePathSeparators(value: string): string {
  return value.replace(/\\/g, "/");
}

export function normalizeFileUri(value: string): string {
  return normalizeLocalPathIdentity(value) ?? value.trim();
}

export function normalizeWorkspacePath(value: string): string | undefined {
  return normalizeLocalPathIdentity(value);
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES";
}

function isMissingRootError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export interface WalkFilesOptions {
  shouldDescend?: (dirPath: string, entryName: string) => boolean;
  onUnreadableDirectory?: (dirPath: string, error: unknown) => void;
}

export async function walkFiles(
  rootDir: string,
  limit?: number,
  options?: WalkFilesOptions,
): Promise<string[]> {
  if (typeof limit === "number" && limit <= 0) {
    return [];
  }
  const results: string[] = [];
  const stack: string[] = [rootDir];
  const shouldDescend = options?.shouldDescend;

  while (stack.length > 0) {
    if (typeof limit === "number" && results.length >= limit) {
      break;
    }
    const currentDir = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      if (isPermissionError(error) && options?.onUnreadableDirectory) {
        options.onUnreadableDirectory(currentDir, error);
        continue;
      }
      throw error;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (typeof limit === "number" && results.length >= limit) {
        break;
      }
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!shouldDescend || shouldDescend(fullPath, entry.name)) {
          subdirs.push(fullPath);
        }
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
    for (let index = subdirs.length - 1; index >= 0; index -= 1) {
      stack.push(subdirs[index]!);
    }
  }
  return results.sort();
}

export interface ListSourceFilesOptions {
  explicitBaseDir?: boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  appDataDir?: string;
  validateSupplementalRoot?: (rootDir: string) => Promise<void> | void;
}

export async function listSourceFiles(
  platform: SourcePlatform,
  baseDir: string,
  limit?: number,
  options?: ListSourceFilesOptions,
): Promise<string[]> {
  return (await inspectSourceFileInventory(platform, baseDir, limit, options)).files;
}

export interface SkippedSupplementalRoot {
  path: string;
  reason: string;
}

export interface UnreadableSourceRoot {
  path: string;
  code: string;
  reason: string;
}

export interface SourceFileInventory {
  files: string[];
  roots: string[];
  missing_roots: string[];
  unreadable_roots?: UnreadableSourceRoot[];
  skipped_supplemental_roots?: SkippedSupplementalRoot[];
  complete: boolean;
}

export async function inspectSourceFileInventory(
  platform: SourcePlatform,
  baseDir: string,
  limit?: number,
  options?: ListSourceFilesOptions,
): Promise<SourceFileInventory> {
  const adapter = getPlatformAdapter(platform);
  const primaryRoots = (adapter?.getSourceRoots?.(baseDir) ?? [baseDir]).map((rootDir) => path.normalize(rootDir));
  const rawSupplemental = adapter?.getSupplementalSourceRoots?.(baseDir, {
    explicitBaseDir: options?.explicitBaseDir,
    homeDir: options?.homeDir,
    env: options?.env,
    platform: options?.platform,
    appDataDir: options?.appDataDir,
  }) ?? [];
  const admittedSupplemental: string[] = [];
  const skippedSupplemental: SkippedSupplementalRoot[] = [];
  for (const candidate of rawSupplemental) {
    const normalized = path.normalize(candidate);
    if (options?.validateSupplementalRoot) {
      try {
        await options.validateSupplementalRoot(normalized);
      } catch (error) {
        skippedSupplemental.push({
          path: normalized,
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
    }
    admittedSupplemental.push(normalized);
  }
  const roots = [...new Set([...primaryRoots, ...admittedSupplemental])];
  const fileSet = new Set<string>();
  const missingRoots: string[] = [];
  const unreadableRoots: UnreadableSourceRoot[] = [];
  const recordUnreadable = (dirPath: string, error: unknown): void => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "EPERM";
    const reason = error instanceof Error ? error.message : String(error);
    unreadableRoots.push({ path: dirPath, code, reason });
  };

  const walkOptions: WalkFilesOptions = {
    ...(adapter?.shouldDescendDirectory ? { shouldDescend: adapter.shouldDescendDirectory } : {}),
    onUnreadableDirectory: recordUnreadable,
  };
  for (const rootDir of roots) {
    let rootStat;
    try {
      rootStat = await fs.stat(rootDir);
    } catch (error) {
      if (isMissingRootError(error)) {
        missingRoots.push(rootDir);
        continue;
      }
      if (isPermissionError(error)) {
        recordUnreadable(rootDir, error);
        continue;
      }
      throw error;
    }
    if (!rootStat.isDirectory()) {
      missingRoots.push(rootDir);
      continue;
    }
    for (const filePath of await walkFiles(rootDir, undefined, walkOptions)) {
      fileSet.add(filePath);
    }
  }

  const files = [...fileSet];
  const matched = adapter ? files.filter((filePath) => adapter.matchesSourceFile(filePath)) : [];
  const filtered = adapter?.filterSourceFiles?.(matched, baseDir) ?? matched;
  let selectedFiles: string[];
  if (typeof limit === "number" && filtered.length > limit) {
    selectedFiles = await selectMostRecentLimitedFiles(platform, filtered, limit);
  } else {
    filtered.sort((left, right) => {
      const priorityDelta = getSourceFilePriority(platform, left) - getSourceFilePriority(platform, right);
      return priorityDelta !== 0 ? priorityDelta : left.localeCompare(right);
    });
    selectedFiles = typeof limit === "number" ? filtered.slice(0, limit) : filtered;
  }
  return {
    files: selectedFiles,
    roots,
    missing_roots: missingRoots,
    ...(unreadableRoots.length > 0 ? { unreadable_roots: unreadableRoots } : {}),
    ...(skippedSupplemental.length > 0 ? { skipped_supplemental_roots: skippedSupplemental } : {}),
    complete: missingRoots.length === 0 && unreadableRoots.length === 0,
  };
}

async function selectMostRecentLimitedFiles(
  platform: SourcePlatform,
  files: readonly string[],
  limit: number,
): Promise<string[]> {
  if (limit <= 0) return [];
  // For Antigravity, conversation_summaries.db is an auxiliary metadata index
  // rather than a standalone conversation file; deprioritize it below session
  // files when --limit-files caps the scan so `--limit-files 1` returns a real session.
  const isAuxiliarySummary = (filePath: string) =>
    platform === "antigravity" && path.basename(filePath) === "conversation_summaries.db";
  const entries = new Array<{ filePath: string; auxiliary: number; priority: number; mtimeMs: number }>(files.length);
  const concurrency = Math.min(32, files.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < files.length) {
        const index = cursor;
        cursor += 1;
        const filePath = files[index]!;
        entries[index] = {
          filePath,
          auxiliary: isAuxiliarySummary(filePath) ? 1 : 0,
          priority: getSourceFilePriority(platform, filePath),
          mtimeMs: await readFileEffectiveMtimeMs(filePath),
        };
      }
    }),
  );
  entries.sort((left, right) => {
    if (left.auxiliary !== right.auxiliary) return left.auxiliary - right.auxiliary;
    if (left.priority !== right.priority) return left.priority - right.priority;
    if (left.mtimeMs !== right.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return left.filePath.localeCompare(right.filePath);
  });
  return entries.slice(0, limit).map((entry) => entry.filePath);
}

async function readFileEffectiveMtimeMs(filePath: string): Promise<number> {
  let maxMtime = 0;
  try {
    maxMtime = (await fs.stat(filePath)).mtimeMs;
  } catch {
    return 0;
  }
  if (/\.(?:sqlite|vscdb|db)$/iu.test(filePath)) {
    try {
      const walMtime = (await fs.stat(`${filePath}-wal`)).mtimeMs;
      if (walMtime > maxMtime) maxMtime = walMtime;
    } catch {
      // Missing WAL file is expected for checkpointed databases.
    }
  }
  return maxMtime;
}
