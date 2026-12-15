/**
 * Role: Gemini CLI and legacy OpenCode JSON session-seed extractors and generic
 * conversation-export seed normalization helpers.
 * Out of scope: Multi-session container dispatch, SQLite readers, and fragment parsing.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { SourcePlatform } from "@cchistory/domain";
import { extractGeminiProjectKey, resolveGeminiRoot } from "../platforms/gemini.js";
import { readGeminiConversation } from "../platforms/gemini/reader.js";
import { normalizeOpenCodeUsage } from "../platforms/opencode/sqlite-records.js";
import {
  collectConversationSeedsFromValue as collectConversationSeedsFromValueRuntime,
  normalizeMessageCandidate as normalizeMessageCandidateRuntime,
} from "./conversation-seeds.js";
import type { ConversationSeedOptions, ExtractedSessionSeed } from "./conversation-seeds.js";
import {
  extractGenericContentItems,
  extractGenericRole,
  extractGenericSessionMetadata,
  extractRichTextText,
  readOptionalJsonFile,
  readOptionalTextFile,
} from "./parser-fragments.js";
import {
  appendAll,
  asArray,
  asNumber,
  asString,
  coerceIso,
  epochMillisToIso,
  extractTokenUsage,
  isObject,
  maxIso,
  minIso,
  normalizeStopReason,
  normalizeWorkspacePath,
  nowIso,
  pathExists,
  safeJsonParse,
  sha1,
  stringifyToolContent,
  truncate,
} from "./utils.js";

function buildConversationSeedRuntimeHelpers() {
  return {
    asString,
    asNumber,
    asArray,
    isObject,
    coerceIso,
    epochMillisToIso,
    nowIso,
    truncate,
    sha1,
    normalizeWorkspacePath,
    extractGenericSessionMetadata,
    extractGenericRole,
    extractGenericContentItems,
    extractTokenUsage,
    normalizeStopReason,
    extractRichTextText,
    stringifyToolContent,
  };
}

export function collectConversationSeedsFromValue(
  platform: SourcePlatform,
  value: unknown,
  originHint: string,
  options: ConversationSeedOptions = {},
): ExtractedSessionSeed[] {
  return collectConversationSeedsFromValueRuntime(
    platform,
    value,
    originHint,
    buildConversationSeedRuntimeHelpers(),
    options,
  );
}

export function normalizeMessageCandidate(
  value: unknown,
  defaultWorkingDirectory?: string,
): { observedAt?: string; record: Record<string, unknown> } | undefined {
  return normalizeMessageCandidateRuntime(value, buildConversationSeedRuntimeHelpers(), defaultWorkingDirectory);
}

export async function extractGeminiSessionSeed(
  baseDir: string,
  filePath: string,
  fileBuffer: Buffer,
): Promise<ExtractedSessionSeed | undefined> {
  const { conversation: parsed, diagnostics, opaqueRecords } = readGeminiConversation(filePath, fileBuffer);

  const rawSessionId =
    asString(parsed.sessionId) ?? asString(parsed.id) ?? path.basename(filePath, path.extname(filePath));
  const sessionId = `sess:gemini:${rawSessionId}`;
  const projectKey = extractGeminiProjectKey(filePath);
  const geminiRoot = resolveGeminiRoot(baseDir, filePath);
  const projectMetadata = geminiRoot && projectKey ? await resolveGeminiProjectMetadata(geminiRoot, projectKey) : {};
  const title = projectMetadata.title ?? projectKey;
  const workingDirectory = projectMetadata.workingDirectory;
  const createdAt = coerceIso(parsed.startTime) ?? coerceIso(parsed.createdAt) ?? coerceIso(parsed.created_at);
  const updatedAt = coerceIso(parsed.lastUpdated) ?? coerceIso(parsed.updatedAt) ?? coerceIso(parsed.updated_at) ?? createdAt;
  const model = asString(parsed.model);
  const normalizedPath = filePath.replace(/\\/gu, "/");
  const parent = normalizedPath.match(/\/tmp\/[^/]+\/chats\/([^/]+)\/[^/]+\.jsonl?$/u)?.[1];
  const subagent = parsed.kind === "subagent" || !!parent;
  if (parent) {
    parsed.parentUuid = parent;
    parsed.isSidechain = true;
  }

  const rawMessages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const normalizedMessages = rawMessages
    .map((entry) => normalizeMessageCandidate(entry, workingDirectory))
    .filter((entry): entry is { observedAt?: string; record: Record<string, unknown> } => entry !== undefined);
  const meta = extractGenericSessionMetadata(parsed);
  const firstUserMessage = normalizedMessages.find((message) => asString(message.record.role) === "user");
  const resolvedTitle =
    title ??
    meta.title ??
    (Array.isArray(firstUserMessage?.record.content)
      ? truncate(stringifyToolContent(firstUserMessage.record.content), 72)
      : undefined);
  const resolvedWorkingDirectory = meta.workspacePath ?? workingDirectory;
  const resolvedModel =
    model ?? meta.model ?? normalizedMessages.map((message) => asString(message.record.model)).find(Boolean);
  let resolvedCreatedAt = createdAt;
  let resolvedUpdatedAt = updatedAt;
  for (const message of normalizedMessages) {
    if (!message.observedAt) continue;
    resolvedCreatedAt = minIso(resolvedCreatedAt, message.observedAt);
    resolvedUpdatedAt = maxIso(resolvedUpdatedAt, message.observedAt);
  }
  resolvedUpdatedAt ??= resolvedCreatedAt;

  const records: ExtractedSessionSeed["records"] = [];
  if (
    resolvedTitle ||
    resolvedModel ||
    resolvedWorkingDirectory ||
    parent ||
    normalizedMessages.length === 0
  ) {
    records.push({
      pointer: "meta",
      observedAt: resolvedCreatedAt,
      rawJson: JSON.stringify({
        id: sessionId,
        title: resolvedTitle,
        model: resolvedModel,
        cwd: resolvedWorkingDirectory,
        parentUuid: parent,
        isSidechain: parent ? true : undefined,
      }),
    });
  }
  // Preserve Gemini's replayed order (including $patch.orderIds) and retain
  // system-only sessions (info/warning/error) directly from the replay output.
  normalizedMessages.forEach((message, index) => {
    records.push({
      pointer: `messages[${index}]`,
      observedAt: message.observedAt ?? resolvedCreatedAt,
      rawJson: JSON.stringify(message.record),
    });
  });
  appendAll(records, opaqueRecords);

  return {
    sessionId,
    title: resolvedTitle,
    createdAt: resolvedCreatedAt,
    updatedAt: resolvedUpdatedAt,
    model: resolvedModel,
    workingDirectory: resolvedWorkingDirectory,
    executionRole: subagent ? "subagent" : undefined,
    diagnostics,
    records,
  };
}

export async function resolveGeminiProjectMetadata(
  geminiRoot: string,
  projectKey: string,
): Promise<{ workingDirectory?: string; title?: string }> {
  const tmpProjectRoot = await readOptionalTextFile(path.join(geminiRoot, "tmp", projectKey, ".project_root"));
  const historyProjectRoot = await readOptionalTextFile(path.join(geminiRoot, "history", projectKey, ".project_root"));
  const projectRootPath = tmpProjectRoot ?? historyProjectRoot;
  let workingDirectory = projectRootPath ? normalizeWorkspacePath(projectRootPath) : undefined;

  const projectsFile = await readOptionalJsonFile(path.join(geminiRoot, "projects.json"));
  const projects = isObject(projectsFile?.projects) ? projectsFile.projects : undefined;
  let title: string | undefined;

  if (workingDirectory && projects) {
    title = asString(projects[workingDirectory]);
  }
  if (!workingDirectory && projects) {
    for (const [workspacePath, label] of Object.entries(projects)) {
      if (asString(label) === projectKey) {
        workingDirectory = normalizeWorkspacePath(workspacePath);
        title = projectKey;
        break;
      }
    }
  }

  return {
    workingDirectory,
    title: title ?? projectKey,
  };
}

export async function extractOpenCodeSessionSeed(
  filePath: string,
  fileBuffer: Buffer,
): Promise<ExtractedSessionSeed | undefined> {
  const parsed = safeJsonParse(fileBuffer.toString("utf8"));
  if (!isObject(parsed)) {
    return undefined;
  }

  const rawSessionId =
    asString(parsed.id) ??
    asString(parsed.sessionId) ??
    asString(parsed.session_id) ??
    path.basename(filePath, path.extname(filePath));
  const sessionId = `sess:opencode:${rawSessionId}`;
  const storageRoot = resolveOpenCodeStorageRoot(filePath);
  const messageDir = storageRoot ? path.join(storageRoot, "message", rawSessionId) : undefined;
  const records: ExtractedSessionSeed["records"] = [];
  const meta = extractGenericSessionMetadata(parsed);
  const time = isObject(parsed.time) ? parsed.time : undefined;
  const title = meta.title ?? asString(parsed.title) ?? asString(parsed.name);
  const model = meta.model ?? asString(parsed.model);
  const workingDirectory =
    meta.workspacePath ??
    (typeof parsed.directory === "string" ? normalizeWorkspacePath(parsed.directory) : undefined);
  const createdAt =
    coerceIso(parsed.createdAt) ??
    coerceIso(parsed.created_at) ??
    epochMillisToIso(asNumber(parsed.createdAt)) ??
    epochMillisToIso(asNumber(parsed.created)) ??
    epochMillisToIso(asNumber(time?.created));
  const updatedAt =
    coerceIso(parsed.updatedAt) ??
    coerceIso(parsed.updated_at) ??
    epochMillisToIso(asNumber(parsed.updatedAt)) ??
    epochMillisToIso(asNumber(parsed.updated)) ??
    epochMillisToIso(asNumber(time?.updated));
  let childAgentKey: string | undefined;

  if (messageDir && (await pathExists(messageDir))) {
    const messageFiles = (await fs.readdir(messageDir))
      .filter((name) => name.endsWith(".json"))
      .sort();
    for (const [index, name] of messageFiles.entries()) {
      const content = await fs.readFile(path.join(messageDir, name), "utf8");
      const parsedMessage = safeJsonParse(content);
      const enrichedMessage = await normalizeOpenCodeMessageEnvelope(
        parsedMessage,
        storageRoot,
        rawSessionId,
        workingDirectory,
      );
      childAgentKey = childAgentKey ?? (isObject(enrichedMessage) ? asString(enrichedMessage.agentId) : undefined);
      const normalized = normalizeMessageCandidate(enrichedMessage ?? parsedMessage, workingDirectory);
      if (!normalized) {
        continue;
      }
      records.push({
        pointer: `messages[${index}]`,
        observedAt: normalized.observedAt ?? nowIso(),
        rawJson: JSON.stringify(normalized.record),
      });
    }
  }

  if (title || model || workingDirectory || meta.parentUuid || meta.isSidechain || childAgentKey) {
    records.unshift({
      pointer: "meta",
      observedAt: createdAt ?? updatedAt ?? nowIso(),
      rawJson: JSON.stringify({
        id: sessionId,
        title,
        model,
        cwd: workingDirectory,
        parentUuid: meta.parentUuid,
        isSidechain: meta.isSidechain,
        agentId: childAgentKey,
      }),
    });
  }

  if (records.length === 0) {
    const fallback = collectConversationSeedsFromValue("opencode", parsed, rawSessionId, {
      defaultSessionId: sessionId,
      defaultTitle: title,
      defaultWorkingDirectory: workingDirectory,
    });
    return fallback[0];
  }

  return {
    sessionId,
    title,
    createdAt,
    updatedAt,
    model,
    workingDirectory,
    records,
  };
}

export function resolveOpenCodeStorageRoot(filePath: string): string | undefined {
  const normalizedPath = filePath.replace(/\\/g, "/");
  const parts = normalizedPath.split("/").filter(Boolean);
  const storageIndex = parts.lastIndexOf("storage");
  if (storageIndex === -1) {
    return undefined;
  }
  return `${normalizedPath.startsWith("/") ? "/" : ""}${parts.slice(0, storageIndex + 1).join("/")}`;
}

export async function normalizeOpenCodeMessageEnvelope(
  value: unknown,
  storageRoot: string | undefined,
  fallbackSessionId: string,
  defaultWorkingDirectory?: string,
): Promise<Record<string, unknown> | undefined> {
  if (!isObject(value)) {
    return undefined;
  }

  const info = isObject(value.info) ? value.info : undefined;
  const time = isObject(value.time) ? value.time : undefined;
  const messagePath = isObject(value.path) ? value.path : undefined;
  const messageId = asString(value.id) ?? asString(info?.id);
  const workingDirectoryCandidate = asString(messagePath?.cwd) ?? defaultWorkingDirectory;
  const workingDirectory = workingDirectoryCandidate ? normalizeWorkspacePath(workingDirectoryCandidate) : undefined;
  const partPayload = storageRoot && messageId ? await readOpenCodePartPayload(storageRoot, messageId) : undefined;
  const inlineParts = Array.isArray(value.parts)
    ? value.parts.filter((entry): entry is Record<string, unknown> => isObject(entry))
    : [];
  const timestamp =
    coerceIso(value.timestamp) ??
    coerceIso(info?.timestamp) ??
    coerceIso(value.createdAt) ??
    coerceIso(info?.createdAt) ??
    epochMillisToIso(asNumber(time?.created));

  return {
    id: messageId,
    sessionId: asString(value.sessionID) ?? asString(value.sessionId) ?? fallbackSessionId,
    parentId:
      asString(value.parentID) ?? asString(value.parentId) ?? asString(info?.parentID) ?? asString(info?.parentId),
    agentId: asString(value.agentId) ?? asString(value.agent) ?? asString(info?.agentId) ?? asString(info?.agent),
    role: asString(value.role) ?? asString(info?.role),
    model: asString(value.modelID) ?? asString(value.model) ?? asString(info?.modelID) ?? asString(info?.model),
    cwd: workingDirectory,
    timestamp,
    stopReason: asString(value.finish) ?? asString(value.stopReason) ?? asString(info?.stopReason) ?? partPayload?.stopReason,
    usage:
      normalizeOpenCodeUsage(value.tokens ?? info?.tokens, value.cost ?? info?.cost) ??
      normalizeOpenCodeUsage(value.usage, value.cost) ??
      partPayload?.usage,
    parts: [...inlineParts, ...(partPayload?.items ?? [])],
  };
}

export async function readOpenCodePartPayload(
  storageRoot: string,
  messageId: string,
): Promise<{
  items: Record<string, unknown>[];
  usage?: Record<string, unknown>;
  stopReason?: string;
}> {
  const partDir = path.join(storageRoot, "part", messageId);
  if (!(await pathExists(partDir))) {
    return { items: [] };
  }

  const items: Record<string, unknown>[] = [];
  let usage: Record<string, unknown> | undefined;
  let stopReason: string | undefined;
  const partFiles = (await fs.readdir(partDir)).filter((name) => name.endsWith(".json")).sort();

  for (const name of partFiles) {
    const parsedPart = safeJsonParse(await fs.readFile(path.join(partDir, name), "utf8"));
    if (!isObject(parsedPart)) {
      continue;
    }

    const partType = asString(parsedPart.type);
    if ((partType === "text" || partType === "reasoning") && typeof parsedPart.text === "string" && parsedPart.text.trim()) {
      items.push({ type: "text", text: parsedPart.text });
      continue;
    }

    if (partType === "tool") {
      const state = isObject(parsedPart.state) ? parsedPart.state : undefined;
      const callId = asString(parsedPart.callID) ?? asString(parsedPart.callId);
      const toolName = asString(parsedPart.tool) ?? asString(parsedPart.name);
      items.push({
        type: "tool_call",
        id: callId,
        name: toolName,
        input: state?.input,
      });
      if (state?.output !== undefined || state?.result !== undefined || state?.metadata !== undefined) {
        items.push({
          type: "tool_result",
          tool_use_id: callId,
          content: state?.output ?? state?.result ?? state?.metadata ?? state,
        });
      }
      continue;
    }

    if (partType === "step-finish") {
      usage = normalizeOpenCodeUsage(parsedPart.tokens, parsedPart.cost) ?? usage;
      stopReason = asString(parsedPart.reason) ?? stopReason;
    }
  }

  return { items, usage, stopReason };
}
