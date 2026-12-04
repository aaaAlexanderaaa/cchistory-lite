/**
 * Role: Locate explicit CODEX_HOME and dot-prefixed ~/.codex* account rollout directories
 * without reading credentials or scanning unrelated project directories.
 */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DefaultSourceResolutionOptions } from "../types.js";

function directories(parent: string): string[] {
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .map(entry => entry.name).sort();
  } catch { return []; }
}

/** Infer the user home directory from a dot-prefixed Codex root (e.g. ~/.codex or ~/.codex-profiles/work). */
export function deriveCodexUserHome(baseDir: string): string | undefined {
  const resolved = path.resolve(baseDir);
  const withoutSessions = path.basename(resolved) === "sessions" || path.basename(resolved) === "archived_sessions"
    ? path.dirname(resolved)
    : resolved;
  const parent = path.dirname(withoutSessions);
  if (/^\.codex/iu.test(path.basename(withoutSessions))) return parent;
  if (/^\.codex/iu.test(path.basename(parent))) return path.dirname(parent);
  return undefined;
}

export function codexRolloutHomes(options: DefaultSourceResolutionOptions): string[] {
  const userHome = options.homeDir ?? os.homedir();
  const env = options.env ?? (path.resolve(userHome) === path.resolve(os.homedir()) ? process.env : {});
  const configured = env.CODEX_HOME?.trim();
  const main = configured && path.isAbsolute(configured) ? configured : path.join(userHome, ".codex");
  const exists = options.pathExists ?? existsSync;
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string, primary = false) => {
    const sessions = path.join(dir, "sessions");
    const archive = path.join(dir, "archived_sessions");
    const archived = exists(archive);
    if (!archived && !exists(sessions) && !primary) return false;
    const root = archived ? dir : sessions;
    let key = root;
    try { key = realpathSync(root); } catch { /* Missing primary remains a discovery candidate. */ }
    if (!seen.has(key)) { seen.add(key); roots.push(root); }
    return true;
  };
  add(main, true);
  // Only scan hidden dot-prefixed `.codex*` account/profile homes directly under userHome.
  // Unrelated project directories like `~/codex-demo/` and siblings of `CODEX_HOME` are excluded.
  for (const name of directories(userHome).filter(entry => /^\.codex/iu.test(entry))) {
    const dir = path.join(userHome, name);
    if (add(dir)) continue;
    // A profiles container (e.g. `~/.codex-profiles/work`) holds account homes one level below it.
    for (const child of directories(dir)) add(path.join(dir, child));
  }
  return roots;
}
