/**
 * Role: Storage root discovery, supplemental cross-editor root enumeration,
 * primary task-file selection, and companion evidence paths for Cline and Roo Code.
 * Out of scope: Task JSON parsing, token accounting, and canonical fragment emission.
 */
import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizePathSeparators } from "../../core/path-utils.js";
import type { DefaultSourceResolutionOptions, SupplementalSourceRootsOptions } from "../types.js";

export type ClineFamilyPlatform = "cline" | "roo_code";

export const CLINE_EXTENSION_ID = "saoudrizwan.claude-dev";
export const ROO_CODE_EXTENSION_ID = "rooveterinaryinc.roo-cline";

const VSCODE_FAMILY_APPS = ["Code", "Code - Insiders", "Cursor", "Windsurf", "VSCodium"] as const;

const TASK_PRIMARY_FILES: Readonly<Record<string, number>> = {
  "ui_messages.json": 3,
  "claude_messages.json": 2,
  "api_conversation_history.json": 1,
};

function envText(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function expandTilde(value: string, homeDir: string): string {
  if (value === "~" && homeDir) return homeDir;
  if (value.startsWith("~/") && homeDir) return path.join(homeDir, value.slice(2));
  return value;
}

function resolveEnvForHome(homeDir: string, explicitEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (explicitEnv) return explicitEnv;
  const isHostHome = Boolean(homeDir) && path.resolve(homeDir) === path.resolve(os.homedir());
  return isHostHome ? process.env : {};
}

function canonicalDirKey(dir: string): string {
  const normalized = path.normalize(dir);
  try {
    return path.normalize(realpathSync(normalized));
  } catch {
    return normalized;
  }
}

export function resolveClineFamilyStorageRoot(baseDir: string): string {
  const normalized = path.normalize(baseDir);
  if (path.basename(normalized) === "tasks") {
    return path.dirname(normalized);
  }
  if (path.basename(normalized) === ".cline") {
    return path.join(normalized, "data");
  }
  return normalized;
}

export function listClineFamilySourceRoots(baseDir: string): string[] {
  const normalized = path.normalize(baseDir);
  if (path.basename(normalized) === "tasks") {
    return [normalized];
  }
  if (path.basename(normalized) === ".cline") {
    return [path.join(normalized, "data", "tasks")];
  }
  return [path.join(normalized, "tasks")];
}

function listVscodeGlobalStorageRoots(
  extensionId: string,
  options: {
    homeDir: string;
    platform: NodeJS.Platform;
    appDataDir: string;
    env: NodeJS.ProcessEnv;
  },
): string[] {
  const { homeDir, platform, appDataDir, env } = options;
  if (!homeDir && platform !== "win32") {
    return [];
  }
  if (platform === "darwin") {
    return VSCODE_FAMILY_APPS.map((app) =>
      path.join(homeDir, "Library", "Application Support", app, "User", "globalStorage", extensionId),
    );
  }
  if (platform === "win32") {
    return VSCODE_FAMILY_APPS.map((app) =>
      path.join(appDataDir, app, "User", "globalStorage", extensionId),
    );
  }
  const xdgConfig = envText(env.XDG_CONFIG_HOME);
  const configBase = xdgConfig && path.isAbsolute(xdgConfig) ? xdgConfig : path.join(homeDir, ".config");
  return [
    ...VSCODE_FAMILY_APPS.map((app) =>
      path.join(configBase, app, "User", "globalStorage", extensionId),
    ),
    path.join(homeDir, ".vscode-server", "data", "User", "globalStorage", extensionId),
  ];
}

export function listClineFamilyDefaultBaseDirs(
  platform: ClineFamilyPlatform,
  options: DefaultSourceResolutionOptions,
): string[] {
  const homeDir = options.homeDir ?? "";
  const hostPlatform = options.platform ?? process.platform;
  const env = resolveEnvForHome(homeDir, options.env);
  const appDataDir = options.appDataDir ?? env.APPDATA ?? path.join(homeDir, "AppData", "Roaming");
  const pathExists = options.pathExists ?? existsSync;
  const candidates: string[] = [];

  if (platform === "cline") {
    const clineDataDir = envText(env.CLINE_DATA_DIR);
    const clineDir = envText(env.CLINE_DIR);
    if (clineDataDir) {
      candidates.push(expandTilde(clineDataDir, homeDir));
    } else if (clineDir) {
      candidates.push(path.join(expandTilde(clineDir, homeDir), "data"));
    }
    candidates.push(
      ...listVscodeGlobalStorageRoots(CLINE_EXTENSION_ID, {
        homeDir,
        platform: hostPlatform,
        appDataDir,
        env,
      }),
    );
    if (homeDir) {
      candidates.push(path.join(homeDir, ".cline", "data"));
    }
    return [...new Set(candidates.map((candidate) => path.normalize(candidate)))];
  }

  candidates.push(
    ...listVscodeGlobalStorageRoots(ROO_CODE_EXTENSION_ID, {
      homeDir,
      platform: hostPlatform,
      appDataDir,
      env,
    }),
  );
  if (homeDir) {
    // Roo Code CLI uses `@roo-code/vscode-shim` under `~/.vscode-mock/global-storage`.
    // Only advertise it as a default candidate when its `tasks` directory exists,
    // so unrelated VS Code test harnesses do not trigger a false Roo Code hit.
    const rooCliRoot = path.join(homeDir, ".vscode-mock", "global-storage");
    if (pathExists(path.join(rooCliRoot, "tasks"))) {
      candidates.push(rooCliRoot);
    }
  }
  return [...new Set(candidates.map((candidate) => path.normalize(candidate)))];
}

function deriveUserHomeFromStorageRoot(baseDir: string, extensionId: string): string | undefined {
  const normalized = normalizePathSeparators(resolveClineFamilyStorageRoot(baseDir)).replace(/\/+$/u, "");
  const escapedId = extensionId.replace(/\./gu, "\\.");
  const vscodePattern = new RegExp(
    `^(.*?)\\/(?:Library\\/Application Support|AppData\\/Roaming|\\.config)\\/(?:Code|Code - Insiders|Cursor|Windsurf|VSCodium)\\/User\\/globalStorage\\/${escapedId}$`,
    "u",
  );
  const vscodeMatch = vscodePattern.exec(normalized);
  if (vscodeMatch?.[1]) return vscodeMatch[1];

  const remotePattern = new RegExp(`^(.*?)\\/\\.vscode-server\\/data\\/User\\/globalStorage\\/${escapedId}$`, "u");
  const remoteMatch = remotePattern.exec(normalized);
  if (remoteMatch?.[1]) return remoteMatch[1];

  const cliMatch = /^(.*?)\/\.cline\/data$/u.exec(normalized);
  if (cliMatch?.[1]) return cliMatch[1];

  const rooCliMatch = /^(.*?)\/\.vscode-mock\/global-storage$/u.exec(normalized);
  if (rooCliMatch?.[1]) return rooCliMatch[1];

  return undefined;
}

export function listClineFamilySupplementalRoots(
  platform: ClineFamilyPlatform,
  baseDir: string,
  options?: SupplementalSourceRootsOptions,
): string[] {
  if (options?.explicitBaseDir) return [];
  const extensionId = platform === "cline" ? CLINE_EXTENSION_ID : ROO_CODE_EXTENSION_ID;
  const homeDir = options?.homeDir ?? deriveUserHomeFromStorageRoot(baseDir, extensionId);
  if (!homeDir) return [];

  const exists = options?.pathExists ?? existsSync;
  const candidates = listClineFamilyDefaultBaseDirs(platform, {
    homeDir,
    env: options?.env,
    platform: options?.platform,
    appDataDir: options?.appDataDir,
    pathExists: exists,
  });

  const seen = new Set<string>([canonicalDirKey(resolveClineFamilyStorageRoot(baseDir))]);
  const results: string[] = [];
  for (const candidate of candidates) {
    const storageRoot = resolveClineFamilyStorageRoot(candidate);
    const key = canonicalDirKey(storageRoot);
    if (seen.has(key)) continue;
    seen.add(key);
    const tasksDir = path.join(storageRoot, "tasks");
    if (exists(tasksDir)) {
      results.push(tasksDir);
    }
  }
  return results;
}

export interface ClineFamilyTaskPathInfo {
  taskId: string;
  taskDir: string;
  storageRoot: string;
  fileName: "ui_messages.json" | "claude_messages.json" | "api_conversation_history.json";
}

export function parseClineFamilyTaskFilePath(filePath: string): ClineFamilyTaskPathInfo | undefined {
  const normalized = normalizePathSeparators(filePath);
  const match = /(?:^|\/)tasks\/([^/]+)\/(ui_messages\.json|claude_messages\.json|api_conversation_history\.json)$/u.exec(
    normalized,
  );
  if (!match?.[1] || !match[2]) return undefined;
  const taskId = match[1];
  if (taskId.startsWith(".") || taskId.startsWith("_")) return undefined;
  const taskDir = path.dirname(filePath);
  const tasksDir = path.dirname(taskDir);
  const storageRoot = path.dirname(tasksDir);
  return {
    taskId,
    taskDir,
    storageRoot,
    fileName: match[2] as ClineFamilyTaskPathInfo["fileName"],
  };
}

export function extractClineFamilyTaskId(filePath: string): string | undefined {
  return parseClineFamilyTaskFilePath(filePath)?.taskId;
}

export function matchesClineFamilySourceFile(filePath: string): boolean {
  return parseClineFamilyTaskFilePath(filePath) !== undefined;
}

/**
 * Each task directory may hold `ui_messages.json`, legacy `claude_messages.json`,
 * and `api_conversation_history.json`. Emit exactly one primary file per task
 * directory so turns and API usage are never double-projected, while sibling
 * files are read as paired evidence inside the task reader.
 */
export function selectClineFamilyPrimaryFiles(files: readonly string[]): string[] {
  const bestByTaskDir = new Map<string, { filePath: string; rank: number }>();
  for (const filePath of files) {
    const info = parseClineFamilyTaskFilePath(filePath);
    if (!info) continue;
    const rank = TASK_PRIMARY_FILES[info.fileName] ?? 0;
    const key = path.normalize(info.taskDir);
    const current = bestByTaskDir.get(key);
    if (!current || rank > current.rank) {
      bestByTaskDir.set(key, { filePath, rank });
    }
  }
  return [...bestByTaskDir.values()]
    .map((entry) => entry.filePath)
    .sort((left, right) => left.localeCompare(right));
}

export function listClineFamilyCompanionEvidencePaths(
  platform: ClineFamilyPlatform,
  filePath: string,
): string[] {
  const info = parseClineFamilyTaskFilePath(filePath);
  if (!info) return [];
  const companions: string[] = [];
  if (info.fileName !== "api_conversation_history.json") {
    companions.push(path.join(info.taskDir, "api_conversation_history.json"));
  }
  companions.push(path.join(info.taskDir, "task_metadata.json"));
  if (platform === "roo_code") {
    companions.push(path.join(info.taskDir, "history_item.json"));
  } else {
    companions.push(path.join(info.storageRoot, "state", "taskHistory.json"));
  }
  return companions;
}
