import os from "node:os";
import { configuredPiSessionDirs } from "./pi-family/configured-roots.js";
import { existsSync } from "node:fs";
import path from "node:path";
import type { PlatformAdapter } from "./types.js";

const PI_CONFIG_DIR = ".pi";

function envText(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function expandTilde(value: string, homeDir: string): string {
  if (value === "~" && homeDir) {
    return homeDir;
  }
  if (value.startsWith("~/") && homeDir) {
    return path.join(homeDir, value.slice(2));
  }
  return value;
}

/**
 * Pi keeps one JSONL file per session under `<agent-dir>/sessions/<encoded-cwd>/`.
 * The agent directory defaults to `~/.pi/agent` and can be relocated with
 * `PI_CODING_AGENT_DIR`; `PI_CONFIG_DIR` renames the config directory itself.
 */
export const piAdapter: PlatformAdapter = {
  platform: "pi",
  supportTier: "experimental",
  sessionTargeting: "file",
  projectionBoundary: "source",
  getDefaultBaseDirCandidates: (options) => {
    const homeDir = options.homeDir ?? "";
    const isHostHome = Boolean(homeDir) && path.resolve(homeDir) === path.resolve(os.homedir());
    const env = options.env ?? (isHostHome ? process.env : {});
    const pathExists = options.pathExists ?? existsSync;
    // Pi has no PI_CONFIG_DIR; only its own agent dir can be relocated.
    const defaultAgentDir = path.join(homeDir, PI_CONFIG_DIR, "agent");
    const ompAgentDir = path.join(homeDir, ".omp", "agent");
    const candidates: string[] = [];
    const envAgentDir = envText(env.PI_CODING_AGENT_DIR);
    const sessionDir = envText(env.PI_CODING_AGENT_SESSION_DIR);
    if (envAgentDir) {
      const normalized = expandTilde(envAgentDir, homeDir).replace(/\\/gu, "/");
      // Both Pi and Oh My Pi honour PI_CODING_AGENT_DIR. A marker-less path is
      // accepted only when this product's default root exists and OMP's does
      // not, so a dual install never indexes one directory twice.
      const markerlessSafe =
        !normalized.includes("/.omp/")
        && (normalized.includes("/.pi/")
          || (pathExists(defaultAgentDir) && !pathExists(ompAgentDir)));
      if (markerlessSafe) {
        candidates.push(path.join(expandTilde(envAgentDir, homeDir), "sessions"));
      }
    }
    if (homeDir) {
      candidates.push(path.join(defaultAgentDir, "sessions"));
    }
    const agent = envAgentDir && candidates.includes(path.join(expandTilde(envAgentDir, homeDir), "sessions"))
      ? expandTilde(envAgentDir, homeDir) : defaultAgentDir;
    const paths = configuredPiSessionDirs(agent, homeDir, sessionDir);
    candidates.push(...paths);
    return [...new Set(candidates)];
  },
  getSupplementalSourceRoots: (baseDir, options) => {
    if (options?.explicitBaseDir) return [];
    const normalizedBase = path.normalize(baseDir);
    const parent = path.dirname(normalizedBase);
    const inferredHome = parent.endsWith(path.join(PI_CONFIG_DIR, "agent"))
      ? path.dirname(path.dirname(parent))
      : undefined;
    const home = options?.homeDir ?? inferredHome;
    if (!home) return [];
    const isHostHome = path.resolve(home) === path.resolve(os.homedir());
    const env = options?.env ?? (isHostHome ? process.env : {});
    const exists = options?.pathExists ?? existsSync;
    const defaultAgentDir = path.join(home, PI_CONFIG_DIR, "agent");
    const ompAgentDir = path.join(home, ".omp", "agent");
    const envAgentDir = envText(env.PI_CODING_AGENT_DIR);
    const agentDirs = new Set<string>([defaultAgentDir]);
    if (path.basename(normalizedBase) === "sessions") agentDirs.add(parent);
    if (envAgentDir) {
      const expanded = expandTilde(envAgentDir, home);
      const normalized = expanded.replace(/\\/gu, "/");
      const markerlessSafe =
        !normalized.includes("/.omp/")
        && (normalized.includes("/.pi/")
          || (exists(defaultAgentDir) && !exists(ompAgentDir)));
      if (markerlessSafe) agentDirs.add(expanded);
    }
    const sessionOverride = envText(env.PI_CODING_AGENT_SESSION_DIR);
    const found = new Set<string>();
    for (const agent of agentDirs) {
      for (const dir of configuredPiSessionDirs(agent, home, sessionOverride)) {
        const normalizedDir = path.normalize(dir);
        if (normalizedDir !== normalizedBase && exists(normalizedDir)) found.add(normalizedDir);
      }
    }
    return [...found];
  },
  matchesSourceFile: (filePath) => filePath.endsWith(".jsonl"),
  filterSourceFiles: (files) => [...files].sort((left, right) => left.localeCompare(right)),
};
