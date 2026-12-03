import path from "node:path";
import { existsSync } from "node:fs";
import { codexRolloutHomes } from "./codex/rollout-homes.js";
import type { PlatformAdapter } from "./types.js";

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
  filterSourceFiles: (files, baseDir) => {
    // Native archives flatten dated rollout directories and can keep a packed
    // and a plain copy. Non-rollout filenames are only unique within a directory.
    const winners = new Map<string, { path: string; priority: number }>();
    for (const file of files) {
      const relative = path.relative(baseDir, file);
      const key = (path.basename(file).startsWith("rollout-") ? path.basename(file) :
        relative.replace(/^(?:archived_sessions|sessions)[\\/]/u, "")).replace(/\.zst$/u, "");
      const priority = (relative.startsWith(`archived_sessions${path.sep}`) ? 2 : 0) + Number(file.endsWith(".zst"));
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
