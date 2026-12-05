/**
 * Role: Read-only metadata parsers for Cline (`state/taskHistory.json`, `task_metadata.json`)
 * and Roo Code (`history_item.json`), plus `<environment_details>` workspace/model extraction
 * and timestamp-aligned model/provider resolution.
 * Out of scope: UI/API conversation projection and token-usage math.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { asArray, asNumber, asString, isObject, safeJsonParse } from "../../core/type-guards.js";
import { normalizeWorkspacePath } from "../../core/path-utils.js";
import { SourceReadBudgetExceededError, type SourceReadBudget } from "../../core/read-budget.js";
import type { ClineFamilyPlatform } from "./roots.js";

const FALLBACK_MAX_COMPANION_BYTES = 16 * 1024 * 1024;
const MODEL_USAGE_FORWARD_SKEW_MS = 10_000;

export interface ClineModelUsagePoint {
  ts: number;
  modelId?: string;
  providerId?: string;
  mode?: string;
}

export interface ClineTaskHistoryEntry {
  id: string;
  ts?: number;
  task?: string;
  cwdOnTaskInitialization?: string;
  modelId?: string;
  apiProvider?: string;
}

export interface RooHistoryItem {
  id: string;
  ts?: number;
  task?: string;
  workspace?: string;
  mode?: string;
  parentTaskId?: string;
  rootTaskId?: string;
  childIds?: string[];
  status?: string;
}

export interface EnvironmentDetailsSignal {
  apiIndex: number;
  ts?: number;
  workingDirectory?: string;
  modelId?: string;
  modeSlug?: string;
}

export interface ResolvedModelPoint {
  modelId?: string;
  providerId?: string;
  mode?: string;
}

export interface ClineFamilyModelResolver {
  resolveAt(input: {
    ts?: number;
    conversationHistoryIndex?: number;
    apiCallOrdinal: number;
    messageModelInfo?: unknown;
    apiProtocol?: string;
  }): ResolvedModelPoint;
  defaultModel?: string;
  defaultMode?: string;
}

export interface CompanionJsonReadResult {
  value: unknown;
  overBudget?: boolean;
  malformed?: boolean;
}

export async function readBoundedCompanionJson(
  filePath: string,
  label: string,
  budget?: SourceReadBudget,
): Promise<CompanionJsonReadResult | undefined> {
  const maxBytes = budget?.maximumUnitBytes?.() ?? FALLBACK_MAX_COMPANION_BYTES;
  let size: number;
  try {
    const stats = await fs.stat(filePath);
    if (!stats.isFile()) return undefined;
    size = stats.size;
  } catch {
    return undefined;
  }
  if (size > maxBytes) {
    return { value: undefined, overBudget: true };
  }
  try {
    budget?.admit(size, `${filePath}:${label}`);
    const text = await fs.readFile(filePath, "utf8");
    const parsed = safeJsonParse(text);
    if (parsed === undefined) {
      return { value: undefined, malformed: true };
    }
    return { value: parsed };
  } catch (error) {
    if (error instanceof SourceReadBudgetExceededError) {
      return { value: undefined, overBudget: true };
    }
    return undefined;
  }
}

export function parseTaskMetadataModelUsage(raw: unknown): ClineModelUsagePoint[] {
  if (!isObject(raw)) return [];
  const points: ClineModelUsagePoint[] = [];
  for (const item of asArray(raw.model_usage)) {
    if (!isObject(item)) continue;
    const ts = asNumber(item.ts);
    const modelId = asString(item.model_id)?.trim();
    const providerId = asString(item.model_provider_id)?.trim();
    const mode = asString(item.mode)?.trim();
    if (ts === undefined || (!modelId && !providerId && !mode)) continue;
    points.push({ ts, modelId, providerId, mode });
  }
  return points.sort((left, right) => left.ts - right.ts);
}

export function parseClineTaskHistoryEntry(raw: unknown, taskId: string): ClineTaskHistoryEntry | undefined {
  for (const item of asArray(raw)) {
    if (!isObject(item)) continue;
    if (asString(item.id) !== taskId) continue;
    const cwd = asString(item.cwdOnTaskInitialization)?.trim();
    return {
      id: taskId,
      ts: asNumber(item.ts),
      task: asString(item.task)?.trim(),
      cwdOnTaskInitialization: cwd ? normalizeWorkspacePath(cwd) : undefined,
      modelId: asString(item.modelId)?.trim(),
      apiProvider: asString(item.apiProvider)?.trim(),
    };
  }
  return undefined;
}

export function parseRooHistoryItem(raw: unknown, fallbackTaskId: string): RooHistoryItem | undefined {
  if (!isObject(raw)) return undefined;
  const id = asString(raw.id)?.trim() || fallbackTaskId;
  const workspaceRaw = asString(raw.workspace)?.trim();
  const parentTaskId = asString(raw.parentTaskId)?.trim();
  const rootTaskId = asString(raw.rootTaskId)?.trim();
  const childIds = asArray(raw.childIds)
    .map((entry) => asString(entry)?.trim())
    .filter((entry): entry is string => Boolean(entry));
  return {
    id,
    ts: asNumber(raw.ts),
    task: asString(raw.task)?.trim(),
    workspace: workspaceRaw ? normalizeWorkspacePath(workspaceRaw) : undefined,
    mode: asString(raw.mode)?.trim(),
    ...(parentTaskId && parentTaskId !== id ? { parentTaskId } : {}),
    ...(rootTaskId ? { rootTaskId } : {}),
    ...(childIds.length > 0 ? { childIds } : {}),
    status: asString(raw.status)?.trim(),
  };
}

/**
 * Extract `<environment_details>` workspace directory (including Cline multi-root
 * `# Workspace Roots` resolution) and `<model>` / `<slug>` tags from an
 * `api_conversation_history.json` array.
 */
export function extractEnvironmentSignalsFromApiHistory(raw: unknown): EnvironmentDetailsSignal[] {
  const signals: EnvironmentDetailsSignal[] = [];
  const messages = asArray(raw);
  for (let apiIndex = 0; apiIndex < messages.length; apiIndex += 1) {
    const message = messages[apiIndex];
    if (!isObject(message)) continue;
    const ts = asNumber(message.ts);
    const texts = collectMessageTextBlocks(message.content);
    for (const text of texts) {
      if (!text.includes("<environment_details>")) continue;
      const blockMatch = /<environment_details>([\s\S]*?)<\/environment_details>/u.exec(text);
      const block = blockMatch?.[1];
      if (!block) continue;
      const workingDirectory = extractWorkspaceFromEnvironmentBlock(block);
      const modelId = /<model>([^<\n]+)<\/model>/u.exec(block)?.[1]?.trim();
      const modeSlug = /<slug>([^<\n]+)<\/slug>/u.exec(block)?.[1]?.trim();
      if (workingDirectory || modelId || modeSlug) {
        signals.push({
          apiIndex,
          ...(ts !== undefined ? { ts } : {}),
          ...(workingDirectory ? { workingDirectory } : {}),
          ...(modelId ? { modelId } : {}),
          ...(modeSlug ? { modeSlug } : {}),
        });
      }
    }
  }
  return signals;
}

export function extractWorkspaceFromEnvironmentBlock(block: string): string | undefined {
  // Multi-root Cline workspace map:
  // # Workspace Roots
  // - rootName: /absolute/root/path
  const rootsByName = new Map<string, string>();
  const rootsSection = /# Workspace Roots\s*\n((?:-\s+[^\n]+\n?)+)/u.exec(block)?.[1];
  if (rootsSection) {
    for (const line of rootsSection.split("\n")) {
      const entry = /^-\s+([^:\n]+):\s+(.+)$/u.exec(line.trim());
      if (!entry?.[1] || !entry[2]) continue;
      const normalized = normalizeWorkspacePath(entry[2].trim());
      if (normalized) {
        rootsByName.set(entry[1].trim(), normalized);
      }
    }
  }

  const cwdHeader = /# Current (?:Working|Workspace) Directory \(([^)\n]+)\) Files/u.exec(block)?.[1]?.trim();
  if (cwdHeader) {
    const primaryMatch = /^Primary:\s*(.+)$/u.exec(cwdHeader);
    if (primaryMatch?.[1]) {
      const resolved = rootsByName.get(primaryMatch[1].trim());
      if (resolved) return resolved;
    } else {
      const normalized = normalizeWorkspacePath(cwdHeader);
      if (normalized) return normalized;
    }
  }

  const primaryLine = /Primary workspace:\s*([^\n]+)/u.exec(block)?.[1]?.trim();
  if (primaryLine) {
    const resolved = rootsByName.get(primaryLine);
    if (resolved) return resolved;
  }

  if (rootsByName.size === 1) {
    return rootsByName.values().next().value;
  }
  return undefined;
}

export function extractApiMessageModelInfoPoints(raw: unknown): Array<{ apiIndex: number; ts?: number; modelId?: string; providerId?: string; mode?: string }> {
  const results: Array<{ apiIndex: number; ts?: number; modelId?: string; providerId?: string; mode?: string }> = [];
  const messages = asArray(raw);
  for (let apiIndex = 0; apiIndex < messages.length; apiIndex += 1) {
    const message = messages[apiIndex];
    if (!isObject(message) || !isObject(message.modelInfo)) continue;
    const modelId = asString(message.modelInfo.modelId)?.trim();
    const providerId = asString(message.modelInfo.providerId)?.trim();
    const mode = asString(message.modelInfo.mode)?.trim();
    if (!modelId && !providerId && !mode) continue;
    results.push({ apiIndex, ts: asNumber(message.ts), modelId, providerId, mode });
  }
  return results;
}

export function createClineFamilyModelResolver(input: {
  platform: ClineFamilyPlatform;
  taskMetadataModels: readonly ClineModelUsagePoint[];
  envSignals: readonly EnvironmentDetailsSignal[];
  apiModelInfoPoints: readonly Array<{ apiIndex: number; ts?: number; modelId?: string; providerId?: string; mode?: string }>[number][];
  historyFallback?: { modelId?: string; providerId?: string; mode?: string };
}): ClineFamilyModelResolver {
  const envWithModel = input.envSignals.filter((signal) => Boolean(signal.modelId || signal.modeSlug));
  const defaultModel =
    input.taskMetadataModels.at(-1)?.modelId ??
    input.apiModelInfoPoints.at(-1)?.modelId ??
    envWithModel.at(-1)?.modelId ??
    input.historyFallback?.modelId;
  const defaultMode =
    input.historyFallback?.mode ??
    input.taskMetadataModels.at(-1)?.mode ??
    envWithModel.at(-1)?.modeSlug;

  const lookupTimeline = <T extends { ts?: number }>(points: readonly T[], ts: number | undefined): T | undefined => {
    if (points.length === 0) return undefined;
    if (ts === undefined) return points.at(-1);
    let matched: T | undefined;
    for (const point of points) {
      if (point.ts === undefined) continue;
      if (point.ts <= ts) {
        matched = point;
      } else {
        break;
      }
    }
    if (matched) return matched;
    const first = points[0];
    if (first?.ts !== undefined && first.ts - ts <= MODEL_USAGE_FORWARD_SKEW_MS) {
      return first;
    }
    return undefined;
  };

  const lookupByApiIndex = <T extends { apiIndex: number }>(points: readonly T[], apiIndex: number | undefined): T | undefined => {
    if (points.length === 0 || apiIndex === undefined) return undefined;
    let matched: T | undefined;
    for (const point of points) {
      if (point.apiIndex <= apiIndex) {
        matched = point;
      } else {
        break;
      }
    }
    return matched ?? points[0];
  };

  return {
    defaultModel,
    defaultMode,
    resolveAt({ ts, conversationHistoryIndex, apiCallOrdinal, messageModelInfo, apiProtocol }) {
      const directInfo = isObject(messageModelInfo) ? messageModelInfo : undefined;
      const directModel = asString(directInfo?.modelId)?.trim();
      const directProvider = asString(directInfo?.providerId)?.trim();
      const directMode = asString(directInfo?.mode)?.trim();

      const timelineHit = lookupTimeline(input.taskMetadataModels, ts);
      const apiInfoHit = lookupByApiIndex(input.apiModelInfoPoints, conversationHistoryIndex);
      const envTimed = envWithModel.filter((signal) => signal.ts !== undefined);
      const envHit =
        (envTimed.length > 0 ? lookupTimeline(envTimed, ts) : undefined) ??
        (conversationHistoryIndex !== undefined && conversationHistoryIndex >= 0
          ? lookupByApiIndex(envWithModel, conversationHistoryIndex)
          : undefined) ??
        envWithModel[Math.min(apiCallOrdinal, Math.max(0, envWithModel.length - 1))];

      const modelId =
        directModel ??
        timelineHit?.modelId ??
        apiInfoHit?.modelId ??
        envHit?.modelId ??
        input.historyFallback?.modelId;
      const providerId =
        directProvider ??
        timelineHit?.providerId ??
        apiInfoHit?.providerId ??
        input.historyFallback?.providerId ??
        extractProviderFromProtocol(apiProtocol);
      const mode =
        directMode ??
        timelineHit?.mode ??
        apiInfoHit?.mode ??
        envHit?.modeSlug ??
        input.historyFallback?.mode;

      return {
        ...(modelId ? { modelId } : {}),
        ...(providerId ? { providerId } : {}),
        ...(mode ? { mode } : {}),
      };
    },
  };
}

function extractProviderFromProtocol(apiProtocol: string | undefined): string | undefined {
  const trimmed = apiProtocol?.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash > 0) return trimmed.slice(0, slash);
  return trimmed;
}

export function collectMessageTextBlocks(content: unknown): string[] {
  if (typeof content === "string") return content ? [content] : [];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const item of content) {
    if (!isObject(item)) continue;
    if (asString(item.type) === "text") {
      const text = asString(item.text);
      if (text) texts.push(text);
    }
  }
  return texts;
}

export async function readRooTaskParentMetadataQuick(
  filePath: string,
): Promise<{ parentTaskId?: string; workspace?: string } | undefined> {
  const taskDir = path.dirname(filePath);
  const historyPath = path.join(taskDir, "history_item.json");
  const read = await readBoundedCompanionJson(historyPath, "roo history_item");
  if (!read || !isObject(read.value)) return undefined;
  const item = parseRooHistoryItem(read.value, path.basename(taskDir));
  if (!item) return undefined;
  return {
    ...(item.parentTaskId ? { parentTaskId: item.parentTaskId } : {}),
    ...(item.workspace ? { workspace: item.workspace } : {}),
  };
}
