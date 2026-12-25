/**
 * Role: Read-only Codex `state_*.sqlite` thread timestamp index (`threads.updated_at`)
 * for conservative double-verified time-window pruning of packed `.jsonl.zst` rollouts.
 * Out of scope: Full session decoding, live mutation detection, and family grouping.
 */
import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { coerceIso } from "../../core/type-guards.js";

const STATE_DB_PATTERN = /^state_(\d+)\.sqlite$/u;
const CODEX_BUCKET_PATTERN = /^(.*)\/(?:sessions|archived_sessions)\/.+$/u;
const RELATIVE_BUCKET_PATTERN = /^(?:(.*)\/)?(?:sessions|archived_sessions)\/.+$/u;

export interface CodexStateUpdatedAtIndex {
  readonly indexedHomeCount: number;
  lookupUpdatedAtMs(filePath: string, sessionKey?: string): number | undefined;
}

interface HomeTimestampMap {
  byRolloutPath: Map<string, number>;
  byThreadId: Map<string, number>;
}

/**
 * Inspect native Codex `state_<N>.sqlite` files for every Codex home represented
 * by `.jsonl.zst` files in `files`. Always read-only and fail-open: if any
 * `state_*.sqlite` inside a Codex home is unreadable, schema-incompatible, or
 * symlinks outside that home, the entire home degrades to `undefined` so no
 * `.jsonl.zst` archive can be pruned against a stale older state database.
 */
export function inspectCodexStateUpdatedAtIndex(
  files: readonly string[],
  sourceBaseDir?: string,
): CodexStateUpdatedAtIndex {
  const candidateHomes = new Set<string>();
  const resolvedBase = sourceBaseDir ? path.resolve(sourceBaseDir) : undefined;
  const canonicalBase = resolvedBase ? canonicalPath(resolvedBase) : undefined;

  for (const filePath of files) {
    if (!filePath.toLowerCase().endsWith(".jsonl.zst")) continue;
    const home = deriveCodexHomeForFile(filePath, resolvedBase, canonicalBase);
    if (home) candidateHomes.add(home);
  }

  const mapsByHome = new Map<string, HomeTimestampMap>();
  for (const homeDir of candidateHomes) {
    const map = readCodexHomeStateIndex(homeDir);
    if (map) {
      mapsByHome.set(canonicalPath(homeDir), map);
    }
  }

  return {
    indexedHomeCount: mapsByHome.size,
    lookupUpdatedAtMs(filePath: string, sessionKey?: string): number | undefined {
      if (mapsByHome.size === 0) return undefined;
      const home = deriveCodexHomeForFile(filePath, resolvedBase, canonicalBase);
      if (!home) return undefined;
      const map = mapsByHome.get(canonicalPath(home));
      if (!map) return undefined;

      let best: number | undefined;
      const consider = (candidate: number | undefined): void => {
        if (candidate !== undefined && Number.isFinite(candidate) && (best === undefined || candidate > best)) {
          best = candidate;
        }
      };

      const stripped = filePath.toLowerCase().endsWith(".zst") ? filePath.slice(0, -4) : filePath;
      for (const candidatePath of expandPathVariants(filePath, stripped)) {
        consider(map.byRolloutPath.get(candidatePath));
      }
      if (sessionKey) {
        const nativeId = sessionKey.startsWith("sess:codex:") ? sessionKey.slice("sess:codex:".length) : sessionKey;
        if (nativeId) consider(map.byThreadId.get(nativeId));
      }
      return best;
    },
  };
}

function deriveCodexHomeForFile(
  filePath: string,
  resolvedBase?: string,
  canonicalBase?: string,
): string | undefined {
  const resolvedFile = path.resolve(filePath);
  if (resolvedBase && canonicalBase) {
    const canonicalFile = canonicalPath(resolvedFile);
    const relFromBase = path.relative(canonicalBase, canonicalFile);
    if (relFromBase && !relFromBase.startsWith("..") && !path.isAbsolute(relFromBase)) {
      const relPosix = relFromBase.replace(/\\/gu, "/");
      const relMatch = RELATIVE_BUCKET_PATTERN.exec(relPosix);
      if (relMatch) {
        return relMatch[1] ? path.resolve(resolvedBase, relMatch[1]) : resolvedBase;
      }
      const baseName = path.basename(resolvedBase);
      if (baseName === "sessions" || baseName === "archived_sessions") {
        return path.dirname(resolvedBase);
      }
      // File lives inside an explicit custom root whose ancestor happens to be
      // named `sessions`; stay inside `resolvedBase` and never walk upward.
      return resolvedBase;
    }
  }
  const normalized = resolvedFile.replace(/\\/gu, "/");
  const bucketMatch = CODEX_BUCKET_PATTERN.exec(normalized);
  if (bucketMatch?.[1]) {
    return path.resolve(bucketMatch[1]);
  }
  return resolvedBase;
}

function canonicalPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent !== resolved) {
      try {
        return path.join(realpathSync(parent), path.basename(resolved));
      } catch {
        // Fall through to resolved path when parent is also missing.
      }
    }
    return resolved;
  }
}

function isWithinDirectory(candidatePath: string, dirPath: string): boolean {
  const rel = path.relative(dirPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function expandPathVariants(filePath: string, strippedPath: string): string[] {
  const out = new Set<string>();
  for (const raw of [filePath, strippedPath]) {
    const resolved = path.resolve(raw);
    out.add(resolved);
    const canonical = canonicalPath(resolved);
    if (canonical !== resolved) out.add(canonical);
  }
  return [...out];
}

function readCodexHomeStateIndex(homeDir: string): HomeTimestampMap | undefined {
  let entries: string[];
  try {
    entries = readdirSync(homeDir);
  } catch {
    return undefined;
  }
  const dbFiles = entries
    .map((name) => {
      const match = STATE_DB_PATTERN.exec(name);
      return match ? { name, version: Number(match[1]) } : undefined;
    })
    .filter((entry): entry is { name: string; version: number } => entry !== undefined)
    .sort((left, right) => right.version - left.version);

  if (dbFiles.length === 0) return undefined;

  const canonicalHome = canonicalPath(homeDir);
  const byRolloutPath = new Map<string, number>();
  const byThreadId = new Map<string, number>();

  for (const entry of dbFiles) {
    const dbPath = path.join(homeDir, entry.name);
    let realDbPath: string;
    try {
      realDbPath = realpathSync(dbPath);
    } catch {
      return undefined;
    }
    if (!isWithinDirectory(realDbPath, canonicalHome)) {
      return undefined;
    }
    // Fail-open the whole Codex home if ANY discovered state_*.sqlite (especially
    // the newest schema version) cannot be read; never trust a stale older DB.
    if (!readSingleStateDatabase(realDbPath, byRolloutPath, byThreadId)) {
      return undefined;
    }
  }

  return { byRolloutPath, byThreadId };
}

function readSingleStateDatabase(
  dbPath: string,
  byRolloutPath: Map<string, number>,
  byThreadId: Map<string, number>,
): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("BEGIN");
    const columnsInfo = db.prepare("PRAGMA table_info(threads)").all() as Array<{ name?: unknown }>;
    const available = new Set(columnsInfo.map((row) => String(row.name ?? "")));
    const hasId = available.has("id");
    const hasPath = available.has("rollout_path");
    const hasUpdatedAt = available.has("updated_at");
    const hasUpdatedAtMs = available.has("updated_at_ms");
    if ((!hasId && !hasPath) || (!hasUpdatedAt && !hasUpdatedAtMs)) {
      return false;
    }
    const selectCols = [
      ...(hasId ? ["id"] : []),
      ...(hasPath ? ["rollout_path"] : []),
      ...(hasUpdatedAt ? ["updated_at"] : []),
      ...(hasUpdatedAtMs ? ["updated_at_ms"] : []),
    ];
    const rows = db.prepare(`SELECT ${selectCols.join(", ")} FROM threads`).all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const updatedMs = parseCodexStateTimestampMs(row.updated_at, row.updated_at_ms);
      if (updatedMs === undefined) continue;
      if (typeof row.id === "string" && row.id.length > 0) {
        const prev = byThreadId.get(row.id);
        if (prev === undefined || updatedMs > prev) byThreadId.set(row.id, updatedMs);
      }
      if (typeof row.rollout_path === "string" && row.rollout_path.length > 0) {
        const rawPath = row.rollout_path;
        const stripped = rawPath.toLowerCase().endsWith(".zst") ? rawPath.slice(0, -4) : rawPath;
        for (const variant of expandPathVariants(rawPath, stripped)) {
          const prev = byRolloutPath.get(variant);
          if (prev === undefined || updatedMs > prev) byRolloutPath.set(variant, updatedMs);
        }
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error after failed read-only open.
    }
  }
}

function parseCodexStateTimestampMs(updatedAt: unknown, updatedAtMs: unknown): number | undefined {
  let best: number | undefined;
  const consider = (ms: number | undefined): void => {
    if (ms !== undefined && Number.isFinite(ms) && ms > 0 && (best === undefined || ms > best)) {
      best = ms;
    }
  };
  consider(coerceCodexNumericOrIsoTimestamp(updatedAt, false));
  consider(coerceCodexNumericOrIsoTimestamp(updatedAtMs, true));
  return best;
}

function coerceCodexNumericOrIsoTimestamp(value: unknown, isMillisecondsColumn: boolean): number | undefined {
  if (typeof value === "bigint") {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return undefined;
    return isMillisecondsColumn || num >= 1e12 ? num : num * 1000;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return isMillisecondsColumn || value >= 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.length > 0) {
    const iso = coerceIso(value);
    if (!iso) return undefined;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }
  return undefined;
}
