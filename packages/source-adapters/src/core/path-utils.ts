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

export interface WalkFilesOptions {
  shouldDescend?: (dirPath: string, entryName: string) => boolean;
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
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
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

export interface SourceFileInventory {
  files: string[];
  roots: string[];
  missing_roots: string[];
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

  const walkOptions: WalkFilesOptions | undefined = adapter?.shouldDescendDirectory
    ? { shouldDescend: adapter.shouldDescendDirectory }
    : undefined;
  for (const rootDir of roots) {
    if (!(await pathExists(rootDir))) {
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
  filtered.sort((left, right) => {
    const priorityDelta = getSourceFilePriority(platform, left) - getSourceFilePriority(platform, right);
    return priorityDelta !== 0 ? priorityDelta : left.localeCompare(right);
  });
  return {
    files: typeof limit === "number" ? filtered.slice(0, limit) : filtered,
    roots,
    missing_roots: missingRoots,
    ...(skippedSupplemental.length > 0 ? { skipped_supplemental_roots: skippedSupplemental } : {}),
    complete: missingRoots.length === 0,
  };
}
