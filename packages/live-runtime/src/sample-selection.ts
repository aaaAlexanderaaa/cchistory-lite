/**
 * Role: Bounded sample-file ranking (`selectSampleSourceFiles`) and cheap
 * directory-scope path pre-filtering for scan planning.
 * Out of scope: Full logical-session grouping, scan execution, and snapshot indexing.
 */
import { stat } from "node:fs/promises";
import type { SourceDefinition, SourcePlatform } from "@cchistory/domain";
import { pathMatchesDirectoryScope } from "@cchistory/canonical";
import { SAMPLE_RANK_CONCURRENCY, mapPool } from "./async-pool.js";

export async function selectSampleSourceFiles(
  source: SourceDefinition,
  files: readonly string[],
  perSource: number,
  sourceAdapters: typeof import("@cchistory/source-adapters"),
): Promise<string[]> {
  if (!Number.isInteger(perSource) || perSource < 1) return [];
  const ranked = await mapPool(files, SAMPLE_RANK_CONCURRENCY, async (filePath) => {
    if (source.platform === "grok") {
      const catalog = await sourceAdapters.inspectGrokChatHistoryCatalog(filePath);
      return {
        filePath,
        rank: catalog.lastActiveAt ?? (await fileModifiedAt(filePath)),
        parentPath: grokSampleParentPath(filePath, files, catalog, sourceAdapters),
      };
    }
    return {
      filePath,
      rank: await fileModifiedAt(filePath),
      parentPath: await cheapSampleParentPath(source.platform, filePath, files, sourceAdapters),
    };
  });
  ranked.sort((left, right) => right.rank.localeCompare(left.rank) || left.filePath.localeCompare(right.filePath));
  const selected: string[] = [];
  const seen = new Set<string>();
  for (const entry of ranked) {
    const target = entry.parentPath ?? entry.filePath;
    if (seen.has(target)) continue;
    seen.add(target);
    selected.push(target);
    if (selected.length >= perSource) break;
  }
  return selected;
}

async function fileModifiedAt(filePath: string): Promise<string> {
  let maxMtime = 0;
  try {
    maxMtime = (await stat(filePath)).mtimeMs;
  } catch {
    return "1970-01-01T00:00:00.000Z";
  }
  if (/\.(?:sqlite|vscdb|db)$/iu.test(filePath)) {
    try {
      const walMtime = (await stat(`${filePath}-wal`)).mtimeMs;
      if (walMtime > maxMtime) maxMtime = walMtime;
    } catch {
      // Missing WAL file is normal for checkpointed SQLite files.
    }
  }
  return new Date(maxMtime).toISOString();
}

function grokSampleParentPath(
  filePath: string,
  files: readonly string[],
  catalog: { isDelegatedChild: boolean; parentSessionId?: string },
  sourceAdapters: typeof import("@cchistory/source-adapters"),
): string | undefined {
  if (!catalog.isDelegatedChild || !catalog.parentSessionId) return undefined;
  const parentPath = sourceAdapters.resolveGrokSiblingSessionChatHistory(filePath, catalog.parentSessionId);
  return parentPath && files.includes(parentPath) ? parentPath : undefined;
}

async function cheapSampleParentPath(
  platform: SourcePlatform,
  filePath: string,
  files: readonly string[],
  sourceAdapters: typeof import("@cchistory/source-adapters"),
): Promise<string | undefined> {
  const normalized = filePath.replace(/\\/gu, "/");
  const subagentMatch = normalized.match(/^(.*)\/([^/]+)\/subagents\/[^/]+\.jsonl$/u);
  if (platform === "claude_code" && subagentMatch) {
    const parentPath = `${subagentMatch[1]}/${subagentMatch[2]}.jsonl`;
    return files.includes(parentPath) ? parentPath : undefined;
  }
  if (platform === "codex") {
    const metadata = await sourceAdapters.inspectSourceFileLogicalSessionMetadata(platform, filePath, {
      includeWorkspaceMetadata: false,
    });
    const parentRef = metadata.relatedSessionRefs?.[0];
    if (!parentRef) return undefined;
    const native = parentRef.replace(/^sess:codex:/u, "").toLowerCase();
    return files.find((candidate) => candidate.replace(/\\/gu, "/").toLowerCase().includes(native));
  }
  return undefined;
}

export function sourceFileMayBeInDirectoryScope(
  sourceAdapters: typeof import("@cchistory/source-adapters"),
  source: SourceDefinition,
  filePath: string,
  directoryScope: string,
): boolean {
  const layout = sourceAdapters.sourceFileMayMatchDirectoryScope({
    platform: source.platform,
    baseDir: source.base_dir,
    filePath,
    directoryScope,
  });
  if (layout === "no") return false;
  if (layout === "yes") return true;
  const preview = sourceAdapters.previewSourceFileWorkingDirectory(source.platform, filePath);
  if (preview.state !== "known" || !preview.workingDirectory) return true;
  return pathMatchesDirectoryScope(preview.workingDirectory, directoryScope);
}
