/** Locate account-specific Codex rollout directories without reading credentials. */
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
  for (const parent of new Set([userHome, path.dirname(main)])) {
    for (const name of directories(parent).filter(name => /^\.?codex/iu.test(name))) {
      const dir = path.join(parent, name);
      if (add(dir)) continue;
      // A profiles container holds account homes one level below it.
      for (const child of directories(dir)) add(path.join(dir, child));
    }
  }
  return roots;
}
