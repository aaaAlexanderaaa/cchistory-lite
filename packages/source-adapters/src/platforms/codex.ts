import path from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { codexRolloutHomes, deriveCodexUserHome } from "./codex/rollout-homes.js";
import type { PlatformAdapter } from "./types.js";

function codexHomeKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const home = path.basename(resolved) === "sessions" || path.basename(resolved) === "archived_sessions"
    ? path.dirname(resolved)
    : resolved;
  try { return realpathSync(home); } catch { return home; }
}

function codexFileScope(filePath: string, baseDir: string): { homeKey: string; archived: boolean; relativeToBucket: string } {
  const normalized = filePath.replace(/\\/gu, "/");
  const bucketMatch = normalized.match(/^(.*)\/(archived_sessions|sessions)\/(.+)$/u);
  if (bucketMatch) {
    return {
      homeKey: bucketMatch[1]!,
      archived: bucketMatch[2] === "archived_sessions",
      relativeToBucket: bucketMatch[3]!,
    };
  }
  const relative = path.relative(baseDir, filePath).replace(/\\/gu, "/");
  return {
    homeKey: path.resolve(baseDir).replace(/\\/gu, "/"),
    archived: relative.startsWith("archived_sessions/"),
    relativeToBucket: relative.replace(/^(?:archived_sessions|sessions)\//u, ""),
  };
}

export const codexAdapter: PlatformAdapter = {
  platform: "codex",
  supportTier: "stable",
  sessionTargeting: "file",
  projectionBoundary: "logical_session",
  getDefaultBaseDirCandidates: codexRolloutHomes,
  getSourceRoots: (baseDir) => {
    const roots = ["sessions", "archived_sessions"].map(name => path.join(baseDir, name)).filter(existsSync);
    return roots.length ? roots : [baseDir];
  },
  getSupplementalSourceRoots: (baseDir, options) => {
    if (options?.explicitBaseDir) return [];
    const homeDir = options?.homeDir ?? deriveCodexUserHome(baseDir);
    if (!homeDir) return [];
    const exists = options?.pathExists ?? existsSync;
    const primaryKey = codexHomeKey(baseDir);
    const homes = codexRolloutHomes({
      homeDir,
      env: options?.env,
      platform: options?.platform,
      appDataDir: options?.appDataDir,
      pathExists: exists,
    });
    const supplemental: string[] = [];
    for (const candidate of homes) {
      if (codexHomeKey(candidate) === primaryKey) continue;
      if (!exists(candidate)) continue;
      const expanded = ["sessions", "archived_sessions"].map(name => path.join(candidate, name)).filter(exists);
      supplemental.push(...(expanded.length ? expanded : [candidate]));
    }
    return [...new Set(supplemental)];
  },
  filterSourceFiles: (files, baseDir) => {
    // Native archives flatten dated rollout directories and can keep a packed
    // and a plain copy. Scope deduplication per Codex home so independent accounts
    // do not collide while active/archived copies within one home still reconcile.
    const winners = new Map<string, { path: string; priority: number }>();
    for (const file of files) {
      const { homeKey, archived, relativeToBucket } = codexFileScope(file, baseDir);
      const base = path.basename(file);
      const localKey = (base.startsWith("rollout-") ? base : relativeToBucket).replace(/\.zst$/u, "");
      const key = `${homeKey}\0${localKey}`;
      const priority = (archived ? 2 : 0) + Number(file.endsWith(".zst"));
      if (!winners.has(key) || priority < winners.get(key)!.priority) winners.set(key, { path: file, priority });
    }
    const selected = new Set(Array.from(winners.values(), item => item.path));
    return files.filter(file => selected.has(file));
  },
  matchesSourceFile: (filePath) => {
    const base = path.basename(filePath).replace(/\.zst$/u, "");
    if (base === "history.jsonl" || base === "session.jsonl") return false;
    return filePath.endsWith(".jsonl.zst") || filePath.endsWith(".jsonl") || filePath.endsWith(".json");
  },
};
