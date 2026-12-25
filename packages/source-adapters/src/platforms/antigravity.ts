// Discover Antigravity app and agy native stores; decoding remains in antigravity/.
import { hostedAntigravityStore, hostedAntigravityHome, listHostedAntigravityStores } from "./antigravity/profiles.js";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PlatformAdapter } from "./types.js";

const ANTIGRAVITY_CONVERSATION_HISTORY_FILE = /^Conversation_.*_History\.md$/u;
const ANTIGRAVITY_HOME_SUFFIXES = [
  "/Library/Application Support/Antigravity/User",
  "/Library/Application Support/Antigravity",
  "/Library/Application Support/antigravity/User",
  "/Library/Application Support/antigravity",
  "/AppData/Roaming/Antigravity/User",
  "/AppData/Roaming/Antigravity",
  "/AppData/Roaming/antigravity/User",
  "/AppData/Roaming/antigravity",
  "/.config/Antigravity/User",
  "/.config/Antigravity",
  "/.config/antigravity/User",
  "/.config/antigravity",
  "/.gemini/antigravity/brain",
  "/.gemini/antigravity",
  "/.gemini/antigravity-cli/brain",
  "/.gemini/antigravity-cli/conversations",
  "/.gemini/antigravity-cli",
  "/.gemini/antigravity-ide/brain",
  "/.gemini/antigravity-ide/conversations",
  "/.gemini/antigravity-ide",
  "/.gemini/antigravity-insiders",
  "/.gemini/antigravity-insiders/brain",
  "/.gemini/antigravity-insiders/conversations",
  "/.gemini/antigravity/conversations",
] as const;
const ANTIGRAVITY_STORES = ["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-insiders"] as const;

export interface AntigravityRoots {
  homeDir?: string;
  brainDir?: string;
  conversationDir?: string;
}

export function isAntigravityConversationDatabase(filePath: string): boolean {
  const baseName = path.basename(filePath);
  return (
    path.basename(path.dirname(filePath)) === "conversations" &&
    baseName.endsWith(".db") &&
    baseName !== "conversation_summaries.db"
  );
}

export function antigravityTranscriptId(filePath: string): string | undefined {
  return filePath.replace(/\\/gu, "/").match(/\/brain\/([^/]+)\/\.system_generated\/logs\/transcript_full\.jsonl$/u)?.[1];
}

export function isAntigravityBrainSourceFile(filePath: string): boolean {
  const baseName = path.basename(filePath);
  return baseName === "task.md" || ANTIGRAVITY_CONVERSATION_HISTORY_FILE.test(baseName);
}

export function isAntigravityHistoryIndexFile(filePath: string): boolean {
  return path.basename(filePath) === "entries.json" && filePath.includes(`${path.sep}History${path.sep}`);
}

const ANTIGRAVITY_ELECTRON_APP_ROOT_SUFFIXES = [
  "/Library/Application Support/Antigravity",
  "/Library/Application Support/antigravity",
  "/AppData/Roaming/Antigravity",
  "/AppData/Roaming/antigravity",
  "/.config/Antigravity",
  "/.config/antigravity",
] as const;
const ANTIGRAVITY_ELECTRON_USER_ROOT_SUFFIXES = ANTIGRAVITY_ELECTRON_APP_ROOT_SUFFIXES.map(
  (suffix) => `${suffix}/User`,
);
const ANTIGRAVITY_BRAIN_SESSION_DIR = /\/brain\/[^/]+$/u;
const ANTIGRAVITY_BRAIN_SYSTEM_GENERATED_DIR = /\/brain\/[^/]+\/\.system_generated$/u;
const ANTIGRAVITY_BRAIN_LOGS_DIR = /\/brain\/[^/]+\/\.system_generated\/logs$/u;

export function shouldDescendAntigravityDirectory(dirPath: string, entryName: string): boolean {
  const normalized = normalizeAntigravityBaseDir(dirPath);
  const parent = path.posix.dirname(normalized);

  // Inside brain/<session>/.system_generated/, only logs/transcript_full.jsonl is consumed.
  if (ANTIGRAVITY_BRAIN_SYSTEM_GENERATED_DIR.test(parent)) {
    return entryName === "logs";
  }
  if (ANTIGRAVITY_BRAIN_LOGS_DIR.test(parent)) {
    return false;
  }
  // Inside brain/<session>/, task.md and Conversation_*_History.md sit directly at the session
  // root; the only subdirectory carrying matched evidence is .system_generated/.
  if (ANTIGRAVITY_BRAIN_SESSION_DIR.test(parent)) {
    return entryName === ".system_generated";
  }
  // Inside a native or hosted Antigravity store root (e.g. ~/.gemini/antigravity), only brain/
  // and conversations/ hold matched files; skip worktrees, browser_recordings, caches, etc.
  if (isExactNativeAntigravityStoreRoot(parent)) {
    return entryName === "brain" || entryName === "conversations";
  }
  if (parent.endsWith("/conversations") && isExactNativeAntigravityStoreRoot(path.posix.dirname(parent))) {
    return false;
  }
  // Inside an Electron app root, skip Partitions/Cache/Code Cache/etc. and only walk User/.
  if (ANTIGRAVITY_ELECTRON_APP_ROOT_SUFFIXES.some((suffix) => parent.endsWith(suffix))) {
    return entryName === "User";
  }
  if (ANTIGRAVITY_ELECTRON_USER_ROOT_SUFFIXES.some((suffix) => parent.endsWith(suffix))) {
    return entryName === "globalStorage" || entryName === "workspaceStorage" || entryName === "History";
  }
  return true;
}

export const antigravityAdapter: PlatformAdapter = {
  platform: "antigravity",
  supportTier: "stable",
  sessionTargeting: "hybrid",
  projectionBoundary: "source",
  shouldDescendDirectory: shouldDescendAntigravityDirectory,
  getDefaultBaseDirCandidates: (options) => {
    const homeDir = options.homeDir ?? "";
    const hostPlatform = options.platform ?? process.platform;
    const isHostHome = Boolean(homeDir) && path.resolve(homeDir) === path.resolve(os.homedir());
    const env = options.env ?? (isHostHome ? process.env : {});
    const appDataDir = options.appDataDir ?? env.APPDATA ?? path.join(homeDir, "AppData", "Roaming");
    const nativeStores = ANTIGRAVITY_STORES.map(name => path.join(homeDir, ".gemini", name));
    const hostedStores = listHostedAntigravityStores(homeDir, options);

    if (hostPlatform === "darwin") {
      return [
        path.join(homeDir, "Library", "Application Support", "Antigravity", "User"),
        path.join(homeDir, "Library", "Application Support", "Antigravity"),
        ...nativeStores,
        path.join(homeDir, ".gemini", "antigravity", "brain"),
        ...hostedStores,
      ];
    }
    if (hostPlatform === "win32") {
      return [
        path.join(appDataDir, "Antigravity", "User"),
        path.join(appDataDir, "Antigravity"),
        ...nativeStores,
        path.join(homeDir, ".gemini", "antigravity", "brain"),
        ...hostedStores,
      ];
    }
    return [
      path.join(homeDir, ".config", "Antigravity", "User"),
      path.join(homeDir, ".config", "Antigravity"),
      path.join(homeDir, ".config", "antigravity", "User"),
      path.join(homeDir, ".config", "antigravity"),
      ...nativeStores,
      path.join(homeDir, ".gemini", "antigravity", "brain"),
      ...hostedStores,
    ];
  },
  matchesSourceFile: (filePath) =>
    path.basename(filePath) === "conversation_summaries.db" ||
    isAntigravityConversationDatabase(filePath) ||
    path.basename(filePath) === "state.vscdb" ||
    isAntigravityHistoryIndexFile(filePath) ||
    !!antigravityTranscriptId(filePath) ||
    isAntigravityBrainSourceFile(filePath),
  getSourceFilePriority: (filePath) => {
    if (path.basename(filePath) === "conversation_summaries.db") return -2;
    if (isAntigravityConversationDatabase(filePath)) return -1;
    if (filePath.includes(`${path.sep}globalStorage${path.sep}`)) {
      return 0;
    }
    if (filePath.includes(`${path.sep}workspaceStorage${path.sep}`)) {
      return 1;
    }
    if (isAntigravityHistoryIndexFile(filePath)) {
      return 2;
    }
    if (isAntigravityBrainSourceFile(filePath) && filePath.includes(`${path.sep}brain${path.sep}`)) {
      return 3;
    }
    return 4;
  },
  getSupplementalSourceRoots: (baseDir, options) => {
    // When the caller explicitly pins one native store root (for example
    // --source-root antigravity=~/.gemini/antigravity-cli), keep scanning
    // scoped to that store instead of pulling in sibling stores.
    if (options?.explicitBaseDir && (isNativeAntigravityStorePath(baseDir) || hostedAntigravityStore(baseDir))) {
      return [];
    }
    // Never fall back to options.homeDir for an explicit --source-root outside
    // official IDE/native layouts, or a fixture root would pull in host ~/.gemini.
    const homeDir = options?.explicitBaseDir
      ? resolveAntigravityRoots(baseDir).homeDir
      : (resolveAntigravityRoots(baseDir).homeDir ?? options?.homeDir);
    if (!homeDir) {
      return [];
    }
    // A machine may use any subset of the app and CLI stores. Absent sibling
    // products are not missing history roots; an explicit root still gets checked.
    const pathExistsFn = options?.pathExists ?? existsSync;
    const normalizedBase = path.normalize(baseDir);
    return [...ANTIGRAVITY_STORES.map(name => path.join(homeDir, ".gemini", name)),
      ...listHostedAntigravityStores(homeDir, options)]
      .filter((candidate) => path.normalize(candidate) !== normalizedBase && pathExistsFn(candidate));
  },
};

export function resolveAntigravityRoots(baseDir: string): AntigravityRoots {
  const homeDir = deriveOfficialAntigravityHome(baseDir);
  if (!homeDir) {
    return {};
  }
  return {
    homeDir,
    brainDir: path.join(nativeStoreRoot(baseDir, homeDir), "brain"),
    conversationDir: path.join(nativeStoreRoot(baseDir, homeDir), "conversations"),
  };
}

function normalizeAntigravityBaseDir(baseDir: string): string {
  return baseDir.replace(/\\/gu, "/").replace(/\/+$/u, "");
}

function isExactNativeAntigravityStoreRoot(normalizedDir: string): boolean {
  return (
    ANTIGRAVITY_STORES.some((name) => normalizedDir.endsWith(`/.gemini/${name}`)) ||
    hostedAntigravityStore(normalizedDir) === normalizedDir
  );
}

function isNativeAntigravityStorePath(baseDir: string): boolean {
  const normalized = normalizeAntigravityBaseDir(baseDir);
  return ANTIGRAVITY_STORES.some(
    (name) => normalized.endsWith(`/.gemini/${name}`) || normalized.includes(`/.gemini/${name}/`),
  );
}

function nativeStoreRoot(baseDir: string, homeDir: string): string {
  const hosted = hostedAntigravityStore(baseDir);
  if (hosted) return hosted;
  const normalized = normalizeAntigravityBaseDir(baseDir);
  const store = ANTIGRAVITY_STORES.find(name =>
    normalized.endsWith(`/.gemini/${name}`) || normalized.includes(`/.gemini/${name}/`));
  return path.join(homeDir, ".gemini", store ?? "antigravity");
}

export function deriveOfficialAntigravityHome(baseDir: string): string | undefined {
  if (hostedAntigravityStore(baseDir)) return hostedAntigravityHome(baseDir);
  const normalizedBaseDir = normalizeAntigravityBaseDir(baseDir);

  for (const suffix of ANTIGRAVITY_HOME_SUFFIXES) {
    if (!normalizedBaseDir.endsWith(suffix)) {
      continue;
    }
    const homeDir = normalizedBaseDir.slice(0, -suffix.length);
    return homeDir || undefined;
  }

  return undefined;
}
