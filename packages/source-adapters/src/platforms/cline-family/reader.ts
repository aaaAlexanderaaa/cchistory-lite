/**
 * Role: Read-only Cline and Roo Code task directory entrypoint assembling one
 * ExtractedSessionSeed from `ui_messages.json` (or legacy `claude_messages.json` /
 * fallback `api_conversation_history.json`) plus sibling metadata and workspace files.
 * Out of scope: UI/API record conversion internals (`ui-records.ts`, `api-fallback.ts`) and root discovery.
 */
import path from "node:path";
import type { ExtractedSessionSeed } from "../../core/conversation-seeds.js";
import type { SourceReadBudget } from "../../core/read-budget.js";
import { safeJsonParse, truncate } from "../../core/type-guards.js";
import { buildRecordsFromApiHistoryFallback } from "./api-fallback.js";
import {
  createClineFamilyModelResolver,
  extractApiMessageModelInfoPoints,
  extractEnvironmentSignalsFromApiHistory,
  parseClineTaskHistoryEntry,
  parseRooHistoryItem,
  parseTaskMetadataModelUsage,
  readBoundedCompanionJson,
  type ClineTaskHistoryEntry,
  type RooHistoryItem,
} from "./metadata.js";
import { parseClineFamilyTaskFilePath, type ClineFamilyPlatform } from "./roots.js";
import { buildRecordsFromUiMessages, timestampToIso } from "./ui-records.js";

export interface ClineFamilySeedDiagnostic {
  code: string;
  detail: string;
  severity?: "info" | "warning" | "error";
}

export interface ClineFamilyReadResult {
  seed: ExtractedSessionSeed | undefined;
  diagnostics: ClineFamilySeedDiagnostic[];
}

export interface ClineFamilyReadOptions {
  budget?: SourceReadBudget;
  maxBytes?: number;
}

export async function extractClineFamilyTaskSeed(
  platform: ClineFamilyPlatform,
  filePath: string,
  fileBuffer: Buffer,
  options: ClineFamilyReadOptions = {},
): Promise<ClineFamilyReadResult> {
  const diagnostics: ClineFamilySeedDiagnostic[] = [];
  const taskInfo = parseClineFamilyTaskFilePath(filePath);
  const taskId = taskInfo?.taskId ?? path.basename(path.dirname(filePath));
  const sessionId = `sess:${platform}:${taskId}`;

  const maxBytes = options.maxBytes ?? options.budget?.maximumUnitBytes?.();
  if (maxBytes !== undefined && fileBuffer.length > maxBytes) {
    diagnostics.push({
      code: "cline_family_file_too_large",
      detail: `Task file is ${fileBuffer.length} bytes, above the ${maxBytes}-byte read budget.`,
      severity: "warning",
    });
    return {
      seed: {
        sessionId,
        diagnostics,
        records: [{
          pointer: "session header",
          rawJson: JSON.stringify({ kind: "session", id: taskId, platform }),
        }],
      },
      diagnostics,
    };
  }

  const parsedPrimary = safeJsonParse(fileBuffer.toString("utf8"));
  if (parsedPrimary === undefined) {
    diagnostics.push({
      code: "cline_family_malformed_json",
      detail: `Primary task file ${path.basename(filePath)} could not be parsed as JSON.`,
      severity: "warning",
    });
    return { seed: undefined, diagnostics };
  }
  if (!Array.isArray(parsedPrimary)) {
    diagnostics.push({
      code: "cline_family_invalid_root",
      detail: `Primary task file ${path.basename(filePath)} is not a JSON array.`,
      severity: "warning",
    });
    return { seed: undefined, diagnostics };
  }

  const taskDir = taskInfo?.taskDir ?? path.dirname(filePath);
  const storageRoot = taskInfo?.storageRoot ?? path.dirname(path.dirname(taskDir));
  const isApiHistoryFallback = taskInfo?.fileName === "api_conversation_history.json";

  // Read companion files in parallel under the shared read budget.
  const [apiHistoryRead, taskMetadataRead, rooHistoryRead, clineHistoryRead] = await Promise.all([
    isApiHistoryFallback
      ? Promise.resolve({ value: parsedPrimary })
      : readBoundedCompanionJson(path.join(taskDir, "api_conversation_history.json"), "api history", options.budget),
    readBoundedCompanionJson(path.join(taskDir, "task_metadata.json"), "task metadata", options.budget),
    platform === "roo_code"
      ? readBoundedCompanionJson(path.join(taskDir, "history_item.json"), "roo history item", options.budget)
      : Promise.resolve(undefined),
    platform === "cline"
      ? readBoundedCompanionJson(path.join(storageRoot, "state", "taskHistory.json"), "cline task history", options.budget)
      : Promise.resolve(undefined),
  ]);

  if (apiHistoryRead && "overBudget" in apiHistoryRead && apiHistoryRead.overBudget) {
    diagnostics.push({
      code: "cline_family_api_history_over_budget",
      detail: "Sibling api_conversation_history.json exceeded the read budget and was skipped.",
      severity: "info",
    });
  }
  if (taskMetadataRead?.malformed) {
    diagnostics.push({
      code: "cline_family_task_metadata_malformed",
      detail: "Sibling task_metadata.json could not be parsed as JSON.",
      severity: "info",
    });
  }
  if (rooHistoryRead?.malformed) {
    diagnostics.push({
      code: "roo_code_history_item_malformed",
      detail: "Sibling history_item.json could not be parsed as JSON.",
      severity: "info",
    });
  }

  const taskMetadataModels = parseTaskMetadataModelUsage(taskMetadataRead?.value);
  const rooHistory: RooHistoryItem | undefined =
    platform === "roo_code" ? parseRooHistoryItem(rooHistoryRead?.value, taskId) : undefined;
  const clineHistory: ClineTaskHistoryEntry | undefined =
    platform === "cline" ? parseClineTaskHistoryEntry(clineHistoryRead?.value, taskId) : undefined;
  const envSignals = extractEnvironmentSignalsFromApiHistory(apiHistoryRead?.value);
  const apiModelInfoPoints = extractApiMessageModelInfoPoints(apiHistoryRead?.value);

  const envWorkspace = envSignals.find((signal) => Boolean(signal.workingDirectory))?.workingDirectory;
  const workingDirectory =
    platform === "roo_code"
      ? (rooHistory?.workspace ?? envWorkspace)
      : (clineHistory?.cwdOnTaskInitialization ?? envWorkspace);

  const modelResolver = createClineFamilyModelResolver({
    platform,
    taskMetadataModels,
    envSignals,
    apiModelInfoPoints,
    historyFallback:
      platform === "roo_code"
        ? { mode: rooHistory?.mode }
        : { modelId: clineHistory?.modelId, providerId: clineHistory?.apiProvider },
  });

  const records: ExtractedSessionSeed["records"] = [];
  let firstRealUserText: string | undefined;
  let earliestIso: string | undefined;
  let latestRealIso: string | undefined;

  const trackIso = (iso: string | undefined, isRealConversation: boolean): void => {
    if (!iso) return;
    if (!earliestIso || iso < earliestIso) earliestIso = iso;
    if (isRealConversation && (!latestRealIso || iso > latestRealIso)) latestRealIso = iso;
  };
  const onUserPrompt = (text: string): void => {
    if (!firstRealUserText && text.trim()) firstRealUserText = text.trim();
  };

  if (isApiHistoryFallback) {
    buildRecordsFromApiHistoryFallback(platform, parsedPrimary, modelResolver, records, onUserPrompt, trackIso);
  } else {
    buildRecordsFromUiMessages(platform, parsedPrimary, modelResolver, records, diagnostics, onUserPrompt, trackIso);
  }

  const fallbackIso = timestampToIso(rooHistory?.ts ?? clineHistory?.ts);
  const createdAt = earliestIso ?? fallbackIso;
  const updatedAt = latestRealIso ?? earliestIso ?? fallbackIso;
  const rawTitle = (platform === "roo_code" ? rooHistory?.task : clineHistory?.task) || firstRealUserText;
  const title = rawTitle ? truncate(rawTitle.replace(/\s+/gu, " ").trim(), 120) : undefined;
  const isDelegatedChild = platform === "roo_code" && Boolean(rooHistory?.parentTaskId);
  const executionRole = isDelegatedChild ? "subagent" : undefined;
  const agentName = isDelegatedChild ? rooHistory?.mode : undefined;

  records.unshift({
    pointer: "session header",
    observedAt: createdAt,
    rawJson: JSON.stringify({
      kind: "session",
      id: taskId,
      platform,
      ...(title ? { title } : {}),
      ...(workingDirectory ? { cwd: workingDirectory } : {}),
      ...(modelResolver.defaultModel ? { model: modelResolver.defaultModel } : {}),
      ...(modelResolver.defaultMode ? { mode: modelResolver.defaultMode } : {}),
      ...(rooHistory?.parentTaskId ? { parent_task_id: rooHistory.parentTaskId } : {}),
      ...(rooHistory?.rootTaskId ? { root_task_id: rooHistory.rootTaskId } : {}),
      ...(rooHistory?.status ? { status: rooHistory.status } : {}),
    }),
  });

  return {
    seed: {
      sessionId,
      ...(title ? { title } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(modelResolver.defaultModel ? { model: modelResolver.defaultModel } : {}),
      ...(workingDirectory ? { workingDirectory } : {}),
      ...(executionRole ? { executionRole } : {}),
      ...(agentName ? { agentName } : {}),
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
      records,
    },
    diagnostics,
  };
}
