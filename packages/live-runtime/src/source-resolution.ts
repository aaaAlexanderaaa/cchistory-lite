/**
 * Role: Zero-store source-root guard (`assertLiteSourceRoot`), default/override
 * source discovery (`resolveLiteSources`), and explicit-override checks.
 * Out of scope: Source scanning, file planning, and snapshot materialization.
 */
import { access, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  deriveHostId,
  deriveSourceInstanceId,
  normalizeLocalPathIdentity,
  type SourceDefinition,
  type SourcePlatform,
} from "@cchistory/domain";
import type { ResolveLiteSourcesOptions, ScanLiteHistoryOptions } from "./types.js";

export function isExplicitSourceRootOverride(
  source: SourceDefinition,
  options: Pick<ScanLiteHistoryOptions, "sourceRoots">,
): boolean {
  return Boolean(
    options.sourceRoots?.some(
      (override) =>
        path.resolve(override.baseDir) === source.base_dir &&
        (Boolean(findSource([source], override.sourceRef)) || override.sourceRef.startsWith("srcinst-")),
    ),
  );
}

export async function resolveLiteSources(options: ResolveLiteSourcesOptions = {}): Promise<SourceDefinition[]> {
  const { getDefaultSourcesForHost } = await import("@cchistory/source-adapters");
  const sourceRoots = options.sourceRoots ?? [];
  const sourceRefs = options.sourceRefs ?? [];
  const discoveryOptions = {
    homeDir: options.homeDir,
    hostname: options.hostname,
    platform: options.platform,
    appDataDir: options.appDataDir,
    env: options.env,
  };
  const discoveredRoster = getDefaultSourcesForHost(discoveryOptions);
  const completeRoster = getDefaultSourcesForHost({
    ...discoveryOptions,
    includeMissing: true,
  });
  const hostId = deriveHostId(options.hostname ?? os.hostname());
  const seenSlotPaths = new Set<string>();
  const overridesBySlotId = new Map<string, SourceDefinition[]>();

  for (const override of sourceRoots) {
    await assertLiteSourceRoot(override.baseDir, { homeDir: options.homeDir });
    const source = findSource(completeRoster, override.sourceRef);
    if (!source) {
      throw new Error(formatUnknownLiteSourceAdapter(override.sourceRef, completeRoster));
    }
    const baseDir = path.resolve(override.baseDir);
    const slotPathKey = `${source.slot_id}\0${baseDir}`;
    if (seenSlotPaths.has(slotPathKey)) {
      throw new Error(`Duplicate --source-root for ${source.platform} at ${baseDir}.`);
    }
    seenSlotPaths.add(slotPathKey);
    const list = overridesBySlotId.get(source.slot_id) ?? [];
    list.push({
      ...source,
      base_dir: baseDir,
      id: deriveSourceInstanceId({
        host_id: hostId,
        slot_id: source.slot_id,
        base_dir: baseDir,
      }),
    });
    overridesBySlotId.set(source.slot_id, list);
  }

  const resolvedRoster = [
    ...completeRoster.filter((source) => !overridesBySlotId.has(source.slot_id)),
    ...Array.from(overridesBySlotId.values()).flat(),
  ];
  let result: SourceDefinition[];
  if (sourceRefs.length === 0) {
    const discoveredSlots = new Set(discoveredRoster.map((source) => source.slot_id));
    result = resolvedRoster.filter(
      (source) => discoveredSlots.has(source.slot_id) || overridesBySlotId.has(source.slot_id),
    );
  } else {
    const selected: SourceDefinition[] = [];
    for (const ref of sourceRefs) {
      const matched = resolvedRoster.filter(
        (source) => source.id === ref || source.slot_id === ref || source.platform === (ref as SourcePlatform),
      );
      if (matched.length === 0) {
        throw new Error(formatUnknownLiteSourceAdapter(ref, completeRoster));
      }
      for (const source of matched) {
        if (!selected.some((entry) => entry.id === source.id)) {
          selected.push(source);
        }
      }
    }
    result = selected;
  }

  for (const source of result) {
    await assertLiteSourceRoot(source.base_dir, { homeDir: options.homeDir });
  }
  return result;
}

export async function assertLiteSourceRoot(inputPath: string, options: { homeDir?: string } = {}): Promise<void> {
  const requestedPath = path.resolve(inputPath);
  const resolved = await resolveExistingRealPath(requestedPath);
  const normalized = normalizeLocalPathIdentity(resolved) ?? resolved.replace(/\\/g, "/");
  // Case-insensitive on purpose: macOS/Windows filesystems resolve `.CCHISTORY`
  // and `CCHistory.sqlite` to the Full store too.
  const lowerNormalized = normalized.toLowerCase();
  const segments = lowerNormalized.split("/").filter(Boolean);
  if (segments.includes(".cchistory") || path.basename(lowerNormalized) === "cchistory.sqlite") {
    throw new Error(`Full store paths are not Lite sources: ${resolved}`);
  }

  const canonicalFullStoreRoot = path.resolve(options.homeDir ?? os.homedir(), ".cchistory");
  const resolvedFullStoreRoot = await resolveExistingRealPath(canonicalFullStoreRoot);
  if (
    (await pathExists(canonicalFullStoreRoot)) &&
    [requestedPath, resolved].some((sourceRoot) =>
      [canonicalFullStoreRoot, resolvedFullStoreRoot].some((fullStoreRoot) => pathsOverlap(sourceRoot, fullStoreRoot)),
    )
  ) {
    throw new Error(`Source roots overlapping the Full store are not allowed in Lite: ${resolved}`);
  }

  // Walk resolved and its ancestors so expanded subdirectories (such as
  // `<full-bundle>/sessions` or `<store-dir>/sessions`) cannot bypass the
  // Zero-Store guard on `cchistory.sqlite` or Full bundle roots.
  let current = resolved;
  while (true) {
    if (await pathExists(path.join(current, "cchistory.sqlite"))) {
      throw new Error(`Full store paths are not Lite sources: ${resolved}`);
    }
    if ((await pathExists(path.join(current, "manifest.json"))) && (await pathExists(path.join(current, "payloads")))) {
      throw new Error(`Full bundle paths are not Lite sources: ${resolved}`);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function formatUnknownLiteSourceAdapter(ref: string, roster: readonly SourceDefinition[]): string {
  const slots = [...new Set(roster.map((source) => source.slot_id))].sort();
  return (
    `Unknown Lite source adapter: ${ref}. Registered slots: ${slots.join(", ")}. ` +
    `--source-root overrides an adapter's default root (for example ~/.claude/projects), not a single project folder.`
  );
}

function findSource(sources: SourceDefinition[], ref: string): SourceDefinition | undefined {
  return sources.find(
    (source) => source.id === ref || source.slot_id === ref || source.platform === (ref as SourcePlatform),
  );
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolveExistingRealPath(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return targetPath;
  }
}

function isPathWithin(parentPath: string, childPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function pathsOverlap(leftPath: string, rightPath: string): boolean {
  return isPathWithin(leftPath, rightPath) || isPathWithin(rightPath, leftPath);
}
