import { existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { kimiWorkHomes } from "./kimi/work.js";
import type { PlatformAdapter } from "./types.js";

function canonicalKimiRootKey(dir: string): string {
  const normalized = path.normalize(resolveKimiRoot(dir));
  try {
    return path.normalize(realpathSync(normalized));
  } catch {
    return normalized;
  }
}

function absoluteEnvDir(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed && path.isAbsolute(trimmed) ? trimmed : undefined;
}

function deriveKimiUserHome(baseDir: string): string | undefined {
  const normalized = resolveKimiRoot(baseDir).replace(/\\/gu, "/").replace(/\/+$/u, "");
  const match = normalized.match(
    /^(.*?)\/(?:\.kimi-code|\.kimi\/daimon\/runtime\/kimi-code\/home|(?:\.config|Library\/Application Support|AppData\/Roaming)\/kimi-desktop\/daimon-share\/daimon\/runtime\/kimi-code\/home)$/u,
  );
  return match?.[1] || undefined;
}

export function resolveKimiRoot(baseDir: string): string {
  return path.basename(baseDir) === "sessions" ? path.dirname(baseDir) : baseDir;
}

export function resolveKimiSessionDir(filePath: string): string | undefined {
  const normalized = filePath.replace(/\\/gu, "/");
  const match = normalized.match(/^(.*\/sessions\/[^/]+\/(?:session_|ses_)[^/]+)\/agents\/[^/]+\/wire\.jsonl$/u);
  return match?.[1] ? path.normalize(match[1]) : undefined;
}

/** Each wire owns one agent, including wires without a main agent alongside them. */
export function kimiAgentSessionId(filePath: string): string | undefined {
  const directory = resolveKimiSessionDir(filePath);
  if (!directory) return undefined;
  const agent = path.basename(path.dirname(filePath));
  const session = path.basename(directory);
  return agent === "main" ? session : `${session}/agents/${agent}`;
}

export function listKimiSourceRoots(baseDir: string): string[] {
  return [path.join(resolveKimiRoot(baseDir), "sessions")];
}

export async function listKimiCompanionEvidencePaths(baseDir: string, filePath: string): Promise<string[]> {
  const sessionDir = resolveKimiSessionDir(filePath);
  // Derive the file's own Kimi home when scanning supplemental Daimon/Kimi Work roots.
  const kimiRoot = sessionDir ? path.resolve(sessionDir, "../../..") : resolveKimiRoot(baseDir);
  const companions = new Set<string>([
    path.join(kimiRoot, "session_index.jsonl"),
    path.join(kimiRoot, "workspaces.json"),
  ]);

  if (sessionDir) {
    companions.add(path.join(sessionDir, "state.json"));
  }

  try {
    const historyDir = path.join(kimiRoot, "user-history");
    for (const entry of await fs.readdir(historyDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        companions.add(path.join(historyDir, entry.name));
      }
    }
  } catch {}

  return [...companions];
}

export const kimiAdapter: PlatformAdapter = {
  platform: "kimi",
  supportTier: "experimental",
  sessionTargeting: "file",
  projectionBoundary: "source",
  getDefaultBaseDirCandidates: (options) => {
    const homeDir = options.homeDir ?? "";
    const isHostHome = Boolean(homeDir) && path.resolve(homeDir) === path.resolve(os.homedir());
    const env = options.env ?? (isHostHome ? process.env : {});
    return [
      absoluteEnvDir(env.KIMI_CODE_HOME) || path.join(homeDir, ".kimi-code"),
      ...kimiWorkHomes(options),
    ];
  },
  getSourceRoots: (baseDir) => listKimiSourceRoots(baseDir),
  getSupplementalSourceRoots: (baseDir, options) => {
    if (options?.explicitBaseDir) return [];
    const homeDir = options?.homeDir ?? deriveKimiUserHome(baseDir);
    if (!homeDir) return [];
    const exists = options?.pathExists ?? existsSync;
    const isHostHome = path.resolve(homeDir) === path.resolve(os.homedir());
    const env = options?.env ?? (isHostHome ? process.env : {});
    const seen = new Set<string>([canonicalKimiRootKey(baseDir)]);
    const candidates = [
      absoluteEnvDir(env.KIMI_CODE_HOME) || path.join(homeDir, ".kimi-code"),
      ...kimiWorkHomes({
        homeDir,
        env,
        platform: options?.platform,
        appDataDir: options?.appDataDir,
        pathExists: exists,
      }),
    ];
    const results: string[] = [];
    for (const candidate of candidates) {
      const normalized = path.normalize(resolveKimiRoot(candidate));
      const key = canonicalKimiRootKey(normalized);
      if (seen.has(key)) continue;
      seen.add(key);
      const sessionsDir = path.join(normalized, "sessions");
      if (exists(sessionsDir)) results.push(sessionsDir);
    }
    return results;
  },
  matchesSourceFile: (filePath) => resolveKimiSessionDir(filePath) !== undefined,
  getCompanionEvidencePaths: (baseDir, filePath) => listKimiCompanionEvidencePaths(baseDir, filePath),
};
