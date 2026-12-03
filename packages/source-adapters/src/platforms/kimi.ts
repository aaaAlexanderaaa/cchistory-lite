import fs from "node:fs/promises";
import path from "node:path";
import { kimiWorkHomes } from "./kimi/work.js";
import type { PlatformAdapter } from "./types.js";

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
  const kimiRoot = resolveKimiRoot(baseDir);
  const sessionDir = resolveKimiSessionDir(filePath);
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
  getDefaultBaseDirCandidates: (options) => [
    (options.env ?? process.env).KIMI_CODE_HOME?.trim() || path.join(options.homeDir ?? "", ".kimi-code"),
    ...kimiWorkHomes(options),
  ],
  getSourceRoots: (baseDir) => listKimiSourceRoots(baseDir),
  matchesSourceFile: (filePath) => resolveKimiSessionDir(filePath) !== undefined,
  getCompanionEvidencePaths: (baseDir, filePath) => listKimiCompanionEvidencePaths(baseDir, filePath),
};
