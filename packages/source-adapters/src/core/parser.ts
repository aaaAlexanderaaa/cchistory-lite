import { isPackedCodexRollout } from "../platforms/codex/packed-rollout.js";
import { SourceReadBudgetExceededError, type SourceReadBudget } from "./read-budget.js";
import { getPlatformAdapter } from "../platforms/registry.js";
import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { applyMaskTemplates } from "../masks.js";
import { encodeRecordValue } from "./decoded-record.js";
import path from "node:path";
import type {
  ActorKind,
  AtomEdge,
  ConversationAtom,
  LossAuditRecord,
  RawRecord,
  SourceDefinition,
  SourceFragment,
  SourceFormatProfile,
  SourcePlatform,
} from "@cchistory/domain";
import { parseAccioRecord as parseAccioRuntimeRecord } from "../platforms/accio/runtime.js";
import { parseAmpRecord as parseAmpRuntimeRecord } from "../platforms/amp/runtime.js";
import { isAntigravityBrainSourceFile, isAntigravityHistoryIndexFile, isAntigravityConversationDatabase } from "../platforms/antigravity.js";
import { extractAntigravityTranscriptSeeds } from "../platforms/antigravity/transcript.js";
import { antigravityTranscriptId } from "../platforms/antigravity.js";
import { extractAntigravitySqliteSeeds, extractAntigravitySummarySeeds } from "../platforms/antigravity/sqlite.js";
import {
  extractAntigravityBrainSeed,
  extractAntigravityHistorySeed,
} from "../platforms/antigravity/runtime.js";
import { parseClaudeRecord as parseClaudeRuntimeRecord } from "../platforms/claude-code/runtime.js";
import { parseCodexRecord as parseCodexRuntimeRecord } from "../platforms/codex/runtime.js";
import { resolveCursorTranscriptWorkspacePath } from "../platforms/cursor/runtime.js";
import { applyGrokWorkspaceFromPath, listGrokRecordSidecarPaths } from "../platforms/grok.js";
import {
  collectGrokTurnCompletedUpdateRecords,
  interleaveGrokTurnCompletedRecords,
  parseGrokRecord as parseGrokRuntimeRecord,
} from "../platforms/grok/runtime.js";
import { parseFactoryRecord as parseFactoryRuntimeRecord, reconcileFactorySessionUsage } from "../platforms/factory-droid/runtime.js";
import {
  extractGenericContentItems as extractGenericContentItemsRuntime,
  extractGenericRole as extractGenericRoleRuntime,
  extractGenericSessionMetadata as extractGenericSessionMetadataRuntime,
  normalizeToolInput as normalizeToolInputRuntime,
  parseGenericConversationRecord as parseGenericConversationRuntimeRecord,
} from "../platforms/generic/runtime.js";
import { normalizeCodeBuddyMessage, retainFinalCodeBuddyUsage } from "../platforms/codebuddy/message.js";
import { parseOpenClawCronRunRecord as parseOpenClawCronRunRuntimeRecord } from "../platforms/openclaw/runtime.js";
import { extractGeminiProjectKey, resolveGeminiRoot } from "../platforms/gemini.js";
import { readGeminiConversation } from "../platforms/gemini/reader.js";
import { parseGeminiRecord } from "../platforms/gemini/runtime.js";
import { resolveKimiSessionDir } from "../platforms/kimi.js";
import { resolveKimiWorkModels } from "../platforms/kimi/work.js";
import { markKimiInheritedRecords, parseKimiRecord as parseKimiRuntimeRecord } from "../platforms/kimi/runtime.js";
import { iterateZcodeSqliteSeeds } from "../platforms/zcode/runtime.js";
import { normalizeOpenCodeUsage } from "../platforms/opencode/sqlite-records.js";
import { extractOpenCodeSqliteSeeds } from "../platforms/opencode/sqlite.js";
import { extractHermesSqliteSeeds } from "../platforms/hermes/sqlite.js";
import { parseHermesRecord as parseHermesRuntimeRecord } from "../platforms/hermes/runtime.js";
import { extractPiFamilySessionSeed } from "../platforms/pi-family/reader.js";
import { parsePiFamilyRecord as parsePiFamilyRuntimeRecord } from "../platforms/pi-family/runtime.js";
import { extractDeepSeekHarnessSeeds } from "../platforms/deepseek-harness/reader.js";
import { parseDeepSeekHarnessRecord as parseDeepSeekHarnessRuntimeRecord } from "../platforms/deepseek-harness/runtime.js";
import {
  extractGrokBotStoreSeeds,
  loadGrokBotProfileTitleForSourceFile,
} from "../platforms/grok-bot/runtime.js";
import {
  extractGrokBotProfileUpdateName,
  isGrokBotHiddenPromptText,
  resolveGrokBotSessionTitle,
} from "../platforms/grok-bot/title.js";
import { parseGrokBotAgentIdFromPath } from "../platforms/grok-bot.js";
import { collectJsonlRecords, extractContentMaxTimestamp, isIncrementalJsonlPlatform } from "./jsonl-records.js";
import {
  collectConversationSeedsFromValue as collectConversationSeedsFromValueRuntime,
  normalizeMessageCandidate as normalizeMessageCandidateRuntime,
} from "./conversation-seeds.js";
import type { ConversationSeedOptions, ExtractedSessionSeed } from "./conversation-seeds.js";
import {
  asArray,
  asBoolean,
  asNumber,
  asString,
  coerceIso,
  createFragment,
  createLossAudit,
  deriveSessionId,
  extractSourceSessionIdFromCanonicalSessionId,
  buildSourceResumeCommand,
  epochMillisToIso,
  isObject,
  mapRoleToActor,
  nowIso,
  pathExists,
  safeJsonParse,
  stableId,
  truncate,
  normalizeWorkspacePath,
  sha1,
  extractTextFromContentItem,
  stringifyToolContent,
  extractTokenUsage,
  normalizeStopReason,
  extractCumulativeTokenUsage,
  isClaudeInterruptionMarker,
  normalizeFileUri,
  buildTextChunks,
  inferDisplayPolicy,
  firstDefinedNumber,
  minIso,
  maxIso,
} from "./utils.js";
import type {
  AdapterBlobResult,
  AssistantStopReason,
  CapturedBlob,
  CapturedBlobInput,
  StreamingCapturedBlobInput,
  FragmentBuildContext,
  GenericSessionMetadata,
  LossAuditOptions,
  SessionDraft,
  TokenUsageMetrics,
  UserTextChunk,
} from "./types.js";
import { atomizeFragments, hydrateDraftFromAtoms, deriveSourceNativeProjectRef } from "./atomizer.js";

let vscodeStateExtractorPromise: Promise<typeof import("./vscode-state.js").extractVscodeStateSeeds> | undefined;

/**
 * Derive the conversation metadata file path from an Accio session file path.
 *
 * Session file:  .../agents/DID-xxx/sessions/DID-xxx_CID-yyy.messages.jsonl
 * Conversation:  .../conversations/dm/CID-yyy.jsonc
 */
function deriveAccioConversationMetaPath(sessionFilePath: string): string {
  const basename = path.basename(sessionFilePath, ".messages.jsonl");
  const cidIdx = basename.indexOf("_CID-");
  if (cidIdx < 0) return "";
  const cid = basename.slice(cidIdx + 1);
  // Walk up: sessions/ → <agentId>/ → agents/ → <accountRoot>/
  const accountRoot = path.resolve(path.dirname(sessionFilePath), "..", "..", "..");
  return path.join(accountRoot, "conversations", "dm", `${cid}.jsonc`);
}

export async function extractRecords(
  context: FragmentBuildContext,
  blobId: string,
  fileBuffer: Buffer,
  retainRawRecords = true,
  decodedRoot?: { value: unknown },
  budget?: SourceReadBudget,
): Promise<AdapterRecordInput[]> {
  const grokUpdatesPrimary = context.source.platform === "grok" && path.basename(context.filePath) === "updates.jsonl";
  const text = grokUpdatesPrimary || context.source.platform === "amp" && decodedRoot && isObject(decodedRoot.value) ? "" : fileBuffer.toString("utf8");
  const records: RawRecord[] = [];
  const baseRecordId = (ordinal: number, pointer: string) =>
    stableId("record", context.source.id, context.sessionId, blobId, String(ordinal), pointer);

  if (context.source.platform === "amp") {
    let parsedValue: unknown;
    try {
      parsedValue = decodedRoot ? decodedRoot.value : JSON.parse(text);
    } catch {
      records.push({
        id: baseRecordId(0, "root"),
        source_id: context.source.id,
        blob_id: blobId,
        session_ref: context.sessionId,
        ordinal: 0,
        record_path_or_offset: "root",
        observed_at: nowIso(),
        parseable: false,
        raw_json: text,
      });
      return records;
    }
    if (!isObject(parsedValue)) {
      records.push({
        id: baseRecordId(0, "root"),
        source_id: context.source.id,
        blob_id: blobId,
        session_ref: context.sessionId,
        ordinal: 0,
        record_path_or_offset: "root",
        observed_at: nowIso(),
        parseable: false,
        raw_json: text,
      });
      return records;
    }
    const parsed = parsedValue;
    const rootObserved = coerceIso(parsed.created_at) ?? epochMillisToIso(asNumber(parsed.created)) ?? nowIso();
    records.push({
      id: baseRecordId(0, "root"),
      source_id: context.source.id,
      blob_id: blobId,
      session_ref: context.sessionId,
      ordinal: 0,
      record_path_or_offset: "root",
      observed_at: rootObserved,
      parseable: true,
      ...adapterRecordValue(parsed, retainRawRecords),
    });

    const messages = asArray(parsed.messages);
    for (const [index, message] of messages.entries()) {
      if (!isObject(message)) {
        continue;
      }
      const messageTimes = [
        epochMillisToIso(asNumber(message.meta?.sentAt)),
        coerceIso(message.timestamp),
        ...asArray(message.content).flatMap((item) => {
          if (!isObject(item)) return [];
          return [
            epochMillisToIso(asNumber(item.startTime)),
            epochMillisToIso(asNumber(item.finalTime)),
          ];
        }),
      ].filter((value): value is string => value !== undefined);
      const observedAt = messageTimes.sort().at(-1) ?? rootObserved;
      records.push({
        id: baseRecordId(index + 1, `messages[${index}]`),
        source_id: context.source.id,
        blob_id: blobId,
        session_ref: context.sessionId,
        ordinal: index + 1,
        record_path_or_offset: `messages[${index}]`,
        observed_at: observedAt,
        parseable: true,
        ...adapterRecordValue(message, retainRawRecords),
      });
    }
    return records;
  }

  const fallbackObservedAt =
    context.source.platform === "factory_droid" ||
    context.source.platform === "grok" ||
    context.source.platform === "grok_bot" ||
    context.source.platform === "cursor" ||
    context.source.platform === "cursor_agent"
    ? await fs.stat(context.filePath).then((stats) => stats.mtime.toISOString()).catch(() => nowIso())
    : nowIso();
  const grokSidecars = context.source.platform === "grok"
    ? await listGrokRecordSidecarPaths(context.filePath)
    : undefined;
  const collected = await collectJsonlRecords(
    text,
    {
      sourceId: context.source.id,
      blobId,
      sessionId: context.sessionId,
    },
    {
      observedAt: fallbackObservedAt,
      sidecars:
        context.source.platform === "factory_droid"
          ? [
              {
                filePath: context.filePath.replace(/\.jsonl?$/u, ".settings.json"),
                pointer: "settings",
              },
            ]
          : context.source.platform === "kimi"
            ? [
                {
                  filePath: path.join(resolveKimiSessionDir(context.filePath) ?? path.dirname(context.filePath), "state.json"),
                  pointer: "state",
                },
              ]
          : context.source.platform === "grok"
            ? grokSidecars?.filter((sidecar) => sidecar.pointer !== "updates")
          : context.source.platform === "accio"
            ? [
                {
                  filePath: context.filePath.replace(/\.messages\.jsonl$/u, ".meta.jsonc"),
                  pointer: "meta",
                },
                {
                  filePath: deriveAccioConversationMetaPath(context.filePath),
                  pointer: "conversation_meta",
                },
              ]
            : undefined,
    },
    {
      createRecordId: baseRecordId,
      pathExists,
      readTextFile: (targetPath) => fs.readFile(targetPath, "utf8"),
      nowIso,
    },
  );
  if (context.source.platform === "kimi") {
    return resolveKimiWorkModels(markKimiInheritedRecords(collected), resolveKimiSessionDir(context.filePath));
  }
  if (context.source.platform === "factory_droid") {
    return normalizeFactoryRecordObservedTimes(collected, fallbackObservedAt);
  }
  if (context.source.platform === "grok") {
    const updatesSidecar = grokSidecars?.find((sidecar) => sidecar.pointer === "updates");
    if (updatesSidecar) {
      collected.push(
        ...await collectGrokTurnCompletedUpdateRecords({
          filePath: updatesSidecar.filePath,
          fileBuffer: grokUpdatesPrimary ? fileBuffer : undefined,
          admitLineBytes: budget ? bytes => budget.admit(bytes, `${updatesSidecar.filePath}:JSONL record`) : undefined,
          identity: {
            sourceId: context.source.id,
            blobId,
            sessionId: context.sessionId,
          },
          startOrdinal: collected.length,
          createRecordId: baseRecordId,
          nowIso,
        }),
      );
    }
    const ordered = applyJsonlOrdinalObservedTimes(
      collected,
      fallbackObservedAt,
      collected
        .map((record) => record.record_path_or_offset)
        .filter((pointer) =>
          pointer === "summary" ||
          pointer.startsWith("subagent_meta") ||
          pointer.startsWith("updates:")
        ),
    );
    return interleaveGrokTurnCompletedRecords(ordered);
  }
  if (
    context.source.platform === "cursor" ||
    context.source.platform === "cursor_agent" ||
    context.source.platform === "grok_bot"
  ) {
    return applyJsonlOrdinalObservedTimes(collected, fallbackObservedAt);
  }
  return collected;
}

function applyJsonlOrdinalObservedTimes(
  records: RawRecord[],
  fallbackObservedAt: string,
  skipPointers: readonly string[] = [],
): RawRecord[] {
  const baseMs = Date.parse(fallbackObservedAt);
  return records.map((record, index) => {
    if (skipPointers.includes(record.record_path_or_offset)) {
      return record;
    }
    try {
      const parsed = JSON.parse(record.raw_json) as unknown;
      if (isObject(parsed)) {
        const explicit =
          coerceIso(parsed.timestamp) ??
          coerceIso(parsed.createdAt) ??
          coerceIso(parsed.updatedAt) ??
          epochMillisToIso(asNumber(parsed.timestamp)) ??
          epochMillisToIso(asNumber(parsed.createdAt));
        if (explicit) {
          return { ...record, observed_at: explicit };
        }
      }
    } catch {
      /* keep ordinal fallback */
    }
    if (!Number.isFinite(baseMs)) {
      return record;
    }
    return { ...record, observed_at: new Date(baseMs + index).toISOString() };
  });
}

function normalizeFactoryRecordObservedTimes(records: RawRecord[], fallbackObservedAt: string): RawRecord[] {
  const explicitTimes = records.map((record) => {
    try {
      const parsed = JSON.parse(record.raw_json) as unknown;
      return isObject(parsed) ? coerceIso(parsed.timestamp) : undefined;
    } catch {
      return undefined;
    }
  });
  const firstExplicit = explicitTimes.find((value): value is string => value !== undefined) ?? fallbackObservedAt;
  let previousExplicit: string | undefined;
  return records.map((record, index) => {
    const explicit = explicitTimes[index];
    if (explicit) previousExplicit = explicit;
    const nextExplicit = explicitTimes.slice(index + 1).find((value): value is string => value !== undefined);
    return {
      ...record,
      observed_at: explicit ?? previousExplicit ?? nextExplicit ?? firstExplicit,
    };
  });
}

export function parseRecord(
  context: FragmentBuildContext,
  record: RawRecord,
  draft: SessionDraft,
  parsedValue?: Record<string, unknown>,
): {
  fragments: SourceFragment[];
  lossAudits: LossAuditRecord[];
} {
  let parsed: unknown;
  try {
    parsed = parsedValue ?? JSON.parse(record.raw_json);
  } catch {
    return {
      fragments: [
        createFragment(context, record, 0, "unknown", record.observed_at, {
          reason: "invalid_json",
          raw_preview: record.raw_json.slice(0, 200),
        }),
      ],
      lossAudits: [
        createRecordLossAudit(context, record, "unknown_fragment", "Record could not be parsed as JSON", {
          diagnosticCode: "record_json_parse_failed",
          severity: "warning",
        }),
      ],
    };
  }

  if (!isObject(parsed)) {
    return {
      fragments: [
        createFragment(context, record, 0, "unknown", record.observed_at, {
          reason: "non_object_record",
        }),
      ],
      lossAudits: [
        createRecordLossAudit(context, record, "unknown_fragment", "Record parsed but is not an object", {
          diagnosticCode: "record_not_object",
          severity: "warning",
        }),
      ],
    };
  }

  if (context.source.platform === "codex") {
    return parseCodexRuntimeRecord(context, record, parsed, draft, {
      ...buildCommonParseRuntimeHelpers(),
      safeJsonParse,
      extractCumulativeTokenUsage,
    });
  }
  if (context.source.platform === "claude_code") {
    return parseClaudeRuntimeRecord(context, record, parsed, draft, {
      ...buildCommonParseRuntimeHelpers(),
      isClaudeInterruptionMarker,
    });
  }
  if (context.source.platform === "factory_droid") {
    return parseFactoryRuntimeRecord(context, record, parsed, draft, buildCommonParseRuntimeHelpers());
  }
  if (context.source.platform === "kimi") {
    return parseKimiRuntimeRecord(context, record, parsed, draft, buildCommonParseRuntimeHelpers());
  }
  if (context.source.platform === "deepseek_harness") {
    return parseDeepSeekHarnessRuntimeRecord(context, record, parsed, draft, buildCommonParseRuntimeHelpers());
  }
  if (context.source.platform === "hermes") {
    return parseHermesRuntimeRecord(context, record, parsed, draft, buildCommonParseRuntimeHelpers());
  }
  if (context.source.platform === "pi" || context.source.platform === "oh_my_pi") {
    return parsePiFamilyRuntimeRecord(context, record, parsed, draft, buildCommonParseRuntimeHelpers());
  }
  if (context.source.platform === "grok") {
    applyGrokWorkspaceFromPath(context.filePath, draft, normalizeWorkspacePath);
    return parseGrokRuntimeRecord(context, record, parsed, draft, buildCommonParseRuntimeHelpers());
  }
  if (context.source.platform === "codebuddy") {
    const providerData = isObject(parsed.providerData) ? parsed.providerData : undefined;
    if (asBoolean(providerData?.skipRun) || asString(parsed.type) === "skip_run") {
      return {
        fragments: [],
        lossAudits: [
          createRecordLossAudit(
            context,
            record,
            "dropped_for_projection",
            "CodeBuddy skipRun command echo kept as raw evidence only",
            {
              diagnosticCode: "codebuddy_skiprun_command_echo",
              severity: "info",
            },
          ),
        ],
      };
    }

    const normalizedParsed = normalizeCodeBuddyMessage(parsed);
    return parseGenericConversationRuntimeRecord(context, record, normalizedParsed, draft, {
      ...buildCommonParseRuntimeHelpers(),
      safeJsonParse,
    });
  }
  if (context.source.platform === "openclaw") {
    const normalizedFilePath = context.filePath.replace(/\\/g, "/");
    if (normalizedFilePath.includes("/cron/runs/")) {
      return parseOpenClawCronRunRuntimeRecord(context, record, parsed, draft, {
        ...buildCommonParseRuntimeHelpers(),
        safeJsonParse,
      });
    }
    return parseGenericConversationRuntimeRecord(context, record, parsed, draft, {
      ...buildCommonParseRuntimeHelpers(),
      safeJsonParse,
    });
  }
  if (context.source.platform === "accio") {
    return parseAccioRuntimeRecord(context, record, parsed, draft, {
      ...buildCommonParseRuntimeHelpers(),
      safeJsonParse,
    });
  }
  if (context.source.platform === "gemini") {
    return parseGeminiRecord(context, record, parsed, draft, {
      ...buildCommonParseRuntimeHelpers(), safeJsonParse,
    });
  }
  if (
    context.source.platform === "cursor" ||
    context.source.platform === "cursor_agent" ||
    context.source.platform === "antigravity" ||
    context.source.platform === "opencode" ||
    context.source.platform === "lobechat" ||
    context.source.platform === "zcode" ||
    context.source.platform === "grok_bot"
  ) {
    if ((context.source.platform === "cursor" || context.source.platform === "cursor_agent") && asString(parsed.type) === "turn_ended") {
      return { fragments: [], lossAudits: [] };
    }
    const cursorParsed =
      context.source.platform === "cursor" || context.source.platform === "cursor_agent"
        ? applyCursorTranscriptWorkspace(context.filePath, parsed, draft)
        : parsed;
    return parseGenericConversationRuntimeRecord(context, record, cursorParsed, draft, {
      ...buildCommonParseRuntimeHelpers(),
      safeJsonParse,
    });
  }
  return parseAmpRuntimeRecord(context, record, parsed, draft, {
    ...buildCommonParseRuntimeHelpers(),
    normalizeFileUri,
  });
}

export async function extractMultiSessionSeeds(
  source: SourceDefinition,
  filePath: string,
  fileBuffer: Buffer,
  blobId: string,
  targetSessionRefs?: readonly string[],
  budget?: SourceReadBudget,
  supplementalOptions?: import("../platforms/types.js").SupplementalSourceRootsOptions,
): Promise<ExtractedSessionSeed[] | undefined> {
  if (source.platform === "antigravity" && path.basename(filePath) === "conversation_summaries.db") {
    return extractAntigravitySummarySeeds(filePath, budget);
  }
  if (source.platform === "antigravity" && antigravityTranscriptId(filePath)) {
    return extractAntigravityTranscriptSeeds(filePath, fileBuffer);
  }
  if (source.platform === "antigravity" && isAntigravityConversationDatabase(filePath)) {
    return extractAntigravitySqliteSeeds(filePath, budget);
  }
  if (source.platform === "cursor" && path.basename(filePath) === "state.vscdb") {
    const extractVscodeStateSeeds = await loadExtractVscodeStateSeeds();
    return (await extractVscodeStateSeeds(source, filePath, {
      safeJsonParse,
      isObject,
      asArray,
      asString,
      asNumber,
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
      collectConversationSeedsFromValue,
      firstDefinedNumber,
    }, budget)) ?? [];
  }
  if (source.platform === "antigravity" && path.basename(filePath) === "state.vscdb") {
    const extractVscodeStateSeeds = await loadExtractVscodeStateSeeds();
    return (await extractVscodeStateSeeds(source, filePath, {
      safeJsonParse,
      isObject,
      asArray,
      asString,
      asNumber,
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
      collectConversationSeedsFromValue,
      firstDefinedNumber,
    }, budget)) ?? [];
  }
  if (source.platform === "antigravity" && isAntigravityHistoryIndexFile(filePath)) {
    const historySeed = await extractAntigravityHistorySeed(filePath, fileBuffer, {
      readOptionalJsonFile,
      extractMarkdownHeading,
      pathExists,
      coerceIso,
      asString,
      nowIso,
      normalizeWorkspacePath,
    });
    return historySeed ? [historySeed] : [];
  }
  if (source.platform === "antigravity" && isAntigravityBrainSourceFile(filePath)) {
    const brainSeed = await extractAntigravityBrainSeed(filePath, fileBuffer, {
      readOptionalJsonFile,
      extractMarkdownHeading,
      pathExists,
      coerceIso,
      asString,
      nowIso,
      normalizeWorkspacePath,
    });
    return brainSeed ? [brainSeed] : [];
  }
  if (source.platform === "lobechat") {
    return extractConversationExportSeeds(source, filePath, fileBuffer, blobId);
  }
  if (source.platform === "zcode" && path.basename(filePath) === "db.sqlite") {
    const seeds = [...iterateZcodeSeeds(source, filePath, targetSessionRefs, budget)];
    return seeds.length ? seeds : undefined;
  }
  if (source.platform === "grok_bot" && path.basename(filePath) === "store.db") {
    return extractGrokBotStoreSeeds(source.platform, filePath, {
      asString,
      asNumber,
      isObject,
      safeJsonParse,
      epochMillisToIso,
      nowIso,
      truncate,
    }, targetSessionRefs, budget);
  }
  if (source.platform === "deepseek_harness") {
    return extractDeepSeekHarnessSeeds(filePath, fileBuffer, budget);
  }
  if (source.platform === "opencode" && path.basename(filePath) === "opencode.db") {
    return extractOpenCodeSqliteSeeds(filePath, { targetSessionRefs, budget });
  }
  if (source.platform === "hermes" && path.basename(filePath) === "state.db") {
    return extractHermesSqliteSeeds(filePath, { targetSessionRefs, budget });
  }
  if (source.platform === "pi" || source.platform === "oh_my_pi") {
    const { seed, diagnostics } = extractPiFamilySessionSeed(source.platform, filePath, fileBuffer, {
      maxBytes: budget?.maximumUnitBytes?.(),
    });
    if (!seed) {
      if (diagnostics.length > 0) {
        return [{
          sessionId: deriveSessionId(source.platform, filePath, fileBuffer),
          diagnostics,
          records: [],
        }];
      }
      return [];
    }
    return [await dropInheritedPiForkPrefix(seed, filePath, fileBuffer, source, budget, supplementalOptions)];
  }
  if (source.platform === "opencode" || source.platform === "gemini") {
    const exportSeeds = await extractConversationExportSeeds(source, filePath, fileBuffer, blobId);
    if (exportSeeds && exportSeeds.length > 0) {
      return exportSeeds;
    }
  }
  return undefined;
}

export function iterateZcodeSeeds(source: SourceDefinition, filePath: string,
  targetSessionRefs?: readonly string[], budget?: SourceReadBudget, retainRawRecords = true) {
  return iterateZcodeSqliteSeeds(source.platform, filePath,
    { asString, asNumber, isObject, safeJsonParse, epochMillisToIso, nowIso, normalizeWorkspacePath }, targetSessionRefs, budget, retainRawRecords);
}

type AdapterRecordInput = RawRecord & { parsed_value?: Record<string, unknown> };

function adapterRecordValue(value: Record<string, unknown>, retainRawRecords: boolean) {
  const encoded = encodeRecordValue(value, retainRawRecords);
  return { raw_json: encoded.rawJson, ...(encoded.parsedValue ? {
    parsed_value: encoded.parsedValue, raw_size_bytes: encoded.rawSizeBytes, raw_text_retained: false,
  } : {}) };
}

function polishGrokBotSessionDraft(
  draft: SessionDraft,
  atoms: ConversationAtom[],
  filePath: string,
): void {
  const agentId =
    parseGrokBotAgentIdFromPath(filePath) ??
    draft.source_session_id ??
    draft.id.replace(/^sess:grok_bot:/u, "");
  const profileTitle = loadGrokBotProfileTitleForSourceFile(
    filePath,
    {
      asString,
      isObject,
      safeJsonParse,
      truncate: value => value,
    },
    agentId,
  );

  let profileUpdateName: string | undefined;
  let firstUserText: string | undefined;
  for (const atom of atoms) {
    if (atom.content_kind !== "text") {
      continue;
    }
    const text = asString(atom.payload.text);
    if (!text) {
      continue;
    }
    if (!profileUpdateName) {
      profileUpdateName = extractGrokBotProfileUpdateName(text);
    }
    if (
      !firstUserText &&
      atom.actor_kind === "user" &&
      atom.origin_kind === "user_authored" &&
      !isGrokBotHiddenPromptText(text)
    ) {
      firstUserText = text;
    }
  }

  const title = resolveGrokBotSessionTitle({
    agentId,
    profileName: profileTitle,
    profileUpdateName,
    firstUserText: firstUserText ?? draft.title,
    truncate: value => value,
  });
  draft.title = truncate(title, 72);
  // Use the shared masking implementation before the display cut can split a
  // sensitive value. An empty result must not fall back to the raw title.
  draft.canonical_title = truncate(applyMaskTemplates(title, "user_message").canonical_text, 72);
}

export function buildAdapterBlobResult(
  source: SourceDefinition,
  sourceFormatProfile: SourceFormatProfile,
  hostId: string,
  filePath: string,
  captureRunId: string,
  blob: CapturedBlob,
  sessionId: string,
  records: Iterable<AdapterRecordInput>,
  draftPatch: Partial<SessionDraft> = {},
  initialLossAudits: readonly LossAuditRecord[] = [],
  retainRawRecords = true,
): AdapterBlobResult {
  const builder = createAdapterBlobBuilder(source, sourceFormatProfile, hostId, filePath,
    captureRunId, blob, sessionId, draftPatch, initialLossAudits, retainRawRecords);
  for (const record of records) builder.append(record);
  return builder.finish();
}

export function createAdapterBlobBuilder(
  source: SourceDefinition, sourceFormatProfile: SourceFormatProfile, hostId: string, filePath: string,
  captureRunId: string, blob: CapturedBlob, sessionId: string, draftPatch: Partial<SessionDraft> = {},
  initialLossAudits: readonly LossAuditRecord[] = [], retainRawRecords = true,
) {
  const context: FragmentBuildContext = {
    source,
    hostId,
    filePath,
    profileId: sourceFormatProfile.id,
    sessionId,
    captureRunId,
  };

  const fragments: SourceFragment[] = [];
  const atoms: ConversationAtom[] = [];
  const edges: AtomEdge[] = [];
  const lossAudits: LossAuditRecord[] = [...initialLossAudits];
  const records: RawRecord[] = [];
  const draft: SessionDraft = {
    id: sessionId,
    source_session_id: draftPatch.source_session_id ??
      extractSourceSessionIdFromCanonicalSessionId(source.platform, sessionId),
    source_id: source.id,
    source_platform: source.platform,
    host_id: hostId,
    title: draftPatch.title,
    canonical_title: draftPatch.canonical_title,
    created_at: draftPatch.created_at,
    updated_at: draftPatch.updated_at,
    model: draftPatch.model,
    working_directory: draftPatch.working_directory,
    source_native_project_ref: deriveSourceNativeProjectRef(source, filePath),
    resume_command: draftPatch.resume_command,
    resume_working_directory: draftPatch.resume_working_directory,
    resume_command_confidence: draftPatch.resume_command_confidence,
    delegated_parent_session_id: draftPatch.delegated_parent_session_id,
    delegated_history_start_ordinal: draftPatch.delegated_history_start_ordinal,
    delegated_agent_key: draftPatch.delegated_agent_key,
    execution_role: draftPatch.execution_role,
    agent_name: draftPatch.agent_name,
  };

  const append = (record: AdapterRecordInput): RawRecord => {
    const parsed = parseRecord(context, record, draft, record.parsed_value);
    fragments.push(...parsed.fragments);
    lossAudits.push(...parsed.lossAudits);
    let rawRecord: RawRecord = record;
    if (record.parsed_value) {
      const { parsed_value: _decoded, ...metadata } = record;
      rawRecord = metadata;
    }
    const retained = retainRawRecords ? rawRecord : { ...rawRecord, raw_size_bytes: record.raw_size_bytes ?? Buffer.byteLength(record.raw_json, "utf8"),
      raw_json: "", raw_text_retained: false };
    records.push(retained);
    return retained;
  };

  const finish = (): AdapterBlobResult => {
    if (source.platform === "factory_droid") reconcileFactorySessionUsage(fragments);
    if (source.platform === "codebuddy") retainFinalCodeBuddyUsage(fragments);
    if (source.platform === "claude_code") {
      dedupeClaudeCodeTokenUsageFragments(fragments);
    }

    const atomized = atomizeFragments(source.id, sessionId, sourceFormatProfile.id, fragments);
    atoms.push(...atomized.atoms);
    edges.push(...atomized.edges);
    hydrateDraftFromAtoms(draft, atoms, blob.file_modified_at);
    if (source.platform === "grok_bot") {
      polishGrokBotSessionDraft(draft, atoms, filePath);
    }
    // Note: the resume command is built from the *post-hydration* working_directory.
    // R40 deliberately reuses the latest cwd as the resume cwd signal, so the
    // synthesized `cd <cwd> && resume <uuid>` may diverge from the original
    // session's first cwd if a mid-session `cd` is reflected in workspace_signal
    // atoms. Validate that native `codex resume` / `claude --resume` reattach
    // correctly using the latest cwd on each supported upstream version before
    // assuming the projected command is interchangeable with the session's first
    // cwd.
    const resume = isOrdinaryResumeEligibleSourceFile(source.platform, filePath, draft)
      ? buildSourceResumeCommand({
          platform: draft.source_platform,
          sourceSessionId: draft.source_session_id,
          workingDirectory: draft.working_directory,
        })
      : undefined;
    if (resume) {
      draft.resume_command = draft.resume_command ?? resume.command;
      draft.resume_working_directory = draft.resume_working_directory ?? resume.working_directory;
      draft.resume_command_confidence = draft.resume_command_confidence ?? resume.confidence;
    }

    return {
      draft,
      blobs: [blob],
      records,
      fragments,
      atoms,
      edges,
      loss_audits: lossAudits,
    };
  };
  return { append, finish };
}

export function isOrdinaryResumeEligibleSourceFile(
  platform: SourcePlatform,
  filePath: string,
  draft?: Pick<SessionDraft, "delegated_parent_session_id" | "delegated_agent_key">,
): boolean {
  if (draft?.delegated_parent_session_id || draft?.delegated_agent_key) {
    return false;
  }
  if (platform === "claude_code" && /(^|[\\/])subagents([\\/]|$)/u.test(filePath)) {
    return false;
  }
  return true;
}

export function fileIdentityFromStats(
  before: { size: number; mtimeMs: number; ctimeMs: number },
  after: { size: number; mtimeMs: number; ctimeMs: number },
  capturedByteLength?: number,
): boolean {
  return (
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs &&
    (capturedByteLength === undefined || capturedByteLength === after.size)
  );
}

export async function captureBlob(
  source: SourceDefinition,
  hostId: string,
  filePath: string,
  captureRunId: string,
  budget?: SourceReadBudget,
): Promise<CapturedBlobInput> {
  const handle = await fs.open(filePath, "r");
  const { beforeStats, afterStats, fileBuffer } = await (async () => {
    try {
      const beforeStats = await handle.stat();
      budget?.admit(beforeStats.size, filePath);
      const buffer = Buffer.alloc(beforeStats.size);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return { beforeStats, afterStats: await handle.stat(), fileBuffer: buffer.subarray(0, offset) };
    } finally { await handle.close(); }
  })();
  const fileIdentityStable = fileIdentityFromStats(beforeStats, afterStats, fileBuffer.byteLength);
  const checksum = sha1(fileBuffer);
  const content_max_timestamp = !isPackedCodexRollout(source.platform, filePath) && isIncrementalJsonlPlatform(source.platform)
    ? extractContentMaxTimestamp(fileBuffer)
    : undefined;
  return {
    blob: {
      id: stableId("blob", source.id, filePath, checksum),
      source_id: source.id,
      host_id: hostId,
      origin_path: filePath,
      checksum,
      size_bytes: fileBuffer.byteLength,
      captured_at: nowIso(),
      capture_run_id: captureRunId,
      file_modified_at: afterStats.mtime.toISOString(),
      file_changed_at: fileIdentityStable ? afterStats.ctime.toISOString() : undefined,
      file_identity_stable: fileIdentityStable,
      content_max_timestamp,
    },
    fileBuffer,
  };
}

// Maximum backing block size for streaming reads. 4 MiB balances syscall
// overhead against heap pressure — at this size a 100 MiB file costs ~25
// read syscalls and the in-flight chunk is bounded.
const STREAMING_BACKING_BLOCK_BYTES = 4 * 1024 * 1024;

// Tail window retained during streaming capture so we can compute
// content_max_timestamp without re-reading the file. Matches the tailBytes
// default in extractContentMaxTimestamp.
const STREAMING_TAIL_RETENTION_BYTES = 64 * 1024;

// Streaming variant of captureBlob for large JSONL files.
// Reads the file in STREAMING_BACKING_BLOCK_BYTES chunks, hashes incrementally,
// and retains only the last STREAMING_TAIL_RETENTION_BYTES for the watermark
// extraction. Returns a CapturedBlobInput without fileBuffer — downstream
// consumers must use streamingLineReader (for parsing) and prefixReader (for
// append detection) instead. The two helpers re-open the file on demand so
// the captured blob's memory cost stays bounded by the chunk size, not the
// file size.
export async function captureBlobStreaming(
  source: SourceDefinition,
  hostId: string,
  filePath: string,
  captureRunId: string,
  budget?: SourceReadBudget,
  incrementalAdmission = false,
): Promise<StreamingCapturedBlobInput> {
  const beforeStats = await fs.stat(filePath);
  const blockBytes = incrementalAdmission
    ? Math.max(1, Math.min(STREAMING_BACKING_BLOCK_BYTES, budget?.maximumUnitBytes?.() ?? STREAMING_BACKING_BLOCK_BYTES))
    : STREAMING_BACKING_BLOCK_BYTES;
  budget?.admit(incrementalAdmission ? Math.min(beforeStats.size, blockBytes) : beforeStats.size, filePath);
  const fileIdentityStableBefore = {
    size: beforeStats.size,
    mtimeMs: beforeStats.mtimeMs,
    ctimeMs: beforeStats.ctimeMs,
  };

  const handle = await fs.open(filePath, "r");
  let totalBytes = 0;
  let lineBytes = 0;
  let tail = Buffer.alloc(0);
  const hasher = createHash("sha1");
  try {
    const block = Buffer.alloc(blockBytes);
    while (totalBytes < beforeStats.size) {
      const { bytesRead } = await handle.read(block, 0, Math.min(block.length, beforeStats.size - totalBytes), null);
      if (bytesRead === 0) {
        break;
      }
      const slice = bytesRead === blockBytes ? block : block.subarray(0, bytesRead);
      if (incrementalAdmission && budget && !isPackedCodexRollout(source.platform, filePath)) {
        let start = 0;
        let nextLf = slice.indexOf(10), nextCr = slice.indexOf(13);
        while (nextLf !== -1 || nextCr !== -1) {
          const index = nextCr === -1 ? nextLf : nextLf === -1 ? nextCr : Math.min(nextLf, nextCr);
          budget.admit(lineBytes + index - start, `${filePath}:JSONL record capture`);
          lineBytes = 0;
          start = index + 1;
          if (index === nextLf) nextLf = slice.indexOf(10, start);
          if (index === nextCr) nextCr = slice.indexOf(13, start);
        }
        lineBytes += slice.length - start;
        budget.admit(lineBytes, `${filePath}:JSONL record capture`);
      }
      hasher.update(slice);
      totalBytes += bytesRead;
      const suffix = slice.subarray(Math.max(0, slice.length - STREAMING_TAIL_RETENTION_BYTES));
      tail = suffix.length === STREAMING_TAIL_RETENTION_BYTES ? Buffer.from(suffix)
        : Buffer.concat([tail.subarray(Math.max(0, tail.length + suffix.length - STREAMING_TAIL_RETENTION_BYTES)), suffix]);
    }
  } finally {
    await handle.close();
  }

  const afterStats = await fs.stat(filePath);
  const fileIdentityStable = fileIdentityFromStats(fileIdentityStableBefore, afterStats, totalBytes);
  const checksum = hasher.digest("hex");
  const content_max_timestamp = !isPackedCodexRollout(source.platform, filePath) && isIncrementalJsonlPlatform(source.platform)
    ? extractContentMaxTimestamp(tail)
    : undefined;

  return {
    blob: {
      id: stableId("blob", source.id, filePath, checksum),
      source_id: source.id,
      host_id: hostId,
      origin_path: filePath,
      checksum,
      size_bytes: totalBytes,
      captured_at: nowIso(),
      capture_run_id: captureRunId,
      file_modified_at: afterStats.mtime.toISOString(),
      file_changed_at: fileIdentityStable ? afterStats.ctime.toISOString() : undefined,
      file_identity_stable: fileIdentityStable,
      content_max_timestamp,
    },
    streamingLineReader: async function* streamChunks(): AsyncGenerator<Buffer> {
      const fh = await fs.open(filePath, "r");
      try {
        let remaining = totalBytes;
        while (remaining > 0) {
          const block = Buffer.alloc(blockBytes);
          const { bytesRead } = await fh.read(block, 0, Math.min(block.length, remaining), null);
          if (bytesRead === 0) {
            break;
          }
          remaining -= bytesRead;
          yield bytesRead === blockBytes ? block : block.subarray(0, bytesRead);
        }
      } finally {
        await fh.close();
      }
    },
    prefixReader: async function readPrefix(bytes: number): Promise<Buffer> {
      if (bytes <= 0) {
        return Buffer.alloc(0);
      }
      const fh = await fs.open(filePath, "r");
      try {
        const block = Buffer.alloc(bytes);
        const { bytesRead } = await fh.read(block, 0, bytes, 0);
        return bytesRead === bytes ? block : block.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    },
    hashPrefix: async function hashPrefix(bytes: number): Promise<{ sha1: string; lastByte: number | null }> {
      if (bytes <= 0) {
        return { sha1: createHash("sha1").digest("hex"), lastByte: null };
      }
      const fh = await fs.open(filePath, "r");
      try {
        const hasher = createHash("sha1");
        let remaining = bytes;
        let lastByte: number | null = null;
        const block = Buffer.alloc(STREAMING_BACKING_BLOCK_BYTES);
        while (remaining > 0) {
          const toRead = Math.min(remaining, STREAMING_BACKING_BLOCK_BYTES);
          const { bytesRead } = await fh.read(block, 0, toRead, null);
          if (bytesRead === 0) {
            break;
          }
          hasher.update(block.subarray(0, bytesRead));
          lastByte = block[bytesRead - 1]!;
          remaining -= bytesRead;
        }
        return { sha1: hasher.digest("hex"), lastByte };
      } finally {
        await fh.close();
      }
    },
    readSuffix: async function readSuffix(offset: number): Promise<Buffer> {
      const fh = await fs.open(filePath, "r");
      try {
        const stats = await fh.stat();
        const length = Math.max(0, stats.size - offset);
        if (length === 0) {
          return Buffer.alloc(0);
        }
        const buf = Buffer.alloc(length);
        const { bytesRead } = await fh.read(buf, 0, length, offset);
        return bytesRead === length ? buf : buf.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    },
  };
}


function createRecordLossAudit(
  context: FragmentBuildContext,
  record: RawRecord,
  lossKind: LossAuditRecord["loss_kind"],
  detail: string,
  options: LossAuditOptions & { scopeRef?: string } = {},
): LossAuditRecord {
  return createLossAudit(context.source.id, options.scopeRef ?? record.id, lossKind, detail, {
    stageKind: "parse_source_fragments",
    diagnosticCode: options.diagnosticCode,
    severity: options.severity,
    sessionRef: options.sessionRef ?? record.session_ref,
    blobRef: options.blobRef ?? record.blob_id,
    recordRef: options.recordRef ?? record.id,
    fragmentRef: options.fragmentRef,
    atomRef: options.atomRef,
    candidateRef: options.candidateRef,
    sourceFormatProfileId: options.sourceFormatProfileId ?? context.profileId,
  });
}

function buildCommonParseRuntimeHelpers() {
  return {
    asString,
    asNumber,
    asBoolean,
    asArray,
    isObject,
    coerceIso,
    epochMillisToIso,
    nowIso,
    normalizeWorkspacePath,
    mapRoleToActor,
    extractTextFromContentItem,
    stringifyToolContent,
    extractTokenUsage,
    normalizeStopReason,
    createFragment,
    createTokenUsageFragment,
    appendChunkedTextFragments,
    appendUnsupportedContentItem,
    createRecordLossAudit,
    createLossAudit,
  };
}

export function extractGenericSessionMetadata(parsed: Record<string, unknown>): GenericSessionMetadata {
  return extractGenericSessionMetadataRuntime(parsed, {
    isObject,
    asString,
    asBoolean,
    normalizeWorkspacePath,
  });
}

export function extractGenericRole(message: Record<string, unknown>): string | undefined {
  return extractGenericRoleRuntime(message, {
    isObject,
    asString,
  });
}

export function extractGenericContentItems(message: Record<string, unknown>): Record<string, unknown>[] {
  return extractGenericContentItemsRuntime(message, {
    isObject,
    asString,
    asArray,
  });
}

export function normalizeToolInput(value: unknown): Record<string, unknown> {
  return normalizeToolInputRuntime(value, {
    isObject,
    safeJsonParse,
  });
}

export function buildTextFragmentPayload(
  actorKind: ActorKind,
  chunk: UserTextChunk,
  options: {
    usage?: TokenUsageMetrics;
    stopReason?: AssistantStopReason;
    messageId?: string;
    model?: string;
  } = {},
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    actor_kind: actorKind,
    origin_kind: chunk.originKind,
    text: chunk.text,
    display_policy: chunk.displayPolicy ?? inferDisplayPolicy(chunk.originKind, chunk.text),
  };
  if (options.usage) {
    payload.token_usage = options.usage;
    if (typeof options.usage.total_tokens === "number") {
      payload.token_count = options.usage.total_tokens;
    }
    if (options.usage.model) {
      payload.model = options.usage.model;
    }
  }
  if (options.stopReason) {
    payload.stop_reason = options.stopReason;
  }
  if (options.messageId) {
    payload.message_id = options.messageId;
  }
  if (options.model) {
    payload.model = options.model;
  }
  return payload;
}

// Claude Code writes multi-block assistant messages (thinking + text + N tool_use)
// as one JSONL line per block, each carrying the same Anthropic `message.id` and
// the same final aggregated usage. Without dedup, every non-text block re-emits a
// token_usage fragment and the same API call is counted many times.
// We collapse exact (message.id, request_id) calls, keeping the non-sidechain,
// largest, most complete checkpoint. Distinct request ids remain billable.
export function dedupeClaudeCodeTokenUsageFragments(fragments: SourceFragment[]): Set<string> {
  const indexOfKept = new Map<string, number>();
  const removed = new Set<number>();
  for (let i = 0; i < fragments.length; i++) {
    const frag = fragments[i];
    if (!frag || frag.fragment_kind !== "token_usage_signal") continue;
    const messageId = typeof frag.payload.message_id === "string" ? frag.payload.message_id : undefined;
    if (!messageId) continue;
    const requestId = typeof frag.payload.request_id === "string" ? frag.payload.request_id : null;
    const key = JSON.stringify([messageId, requestId]);
    const existingIdx = indexOfKept.get(key);
    if (existingIdx === undefined) {
      indexOfKept.set(key, i);
      continue;
    }
    const existing = fragments[existingIdx];
    if (existing && compareClaudeTokenUsageFragments(frag, existing) > 0) {
      removed.add(existingIdx);
      indexOfKept.set(key, i);
    } else {
      removed.add(i);
    }
  }

  // Sidechain replay records can carry a different request id. Collapse only
  // an identical usage replay with a matching non-sidechain message.
  const kept = [...indexOfKept.values()].filter((index) => !removed.has(index));
  for (const sidechainIndex of kept) {
    const sidechain = fragments[sidechainIndex];
    if (!sidechain || sidechain.payload.is_sidechain !== true) continue;
    const messageId = sidechain.payload.message_id;
    const fingerprint = tokenUsageFingerprint(sidechain.payload);
    const hasMainReplay = kept.some((mainIndex) => {
      if (mainIndex === sidechainIndex || removed.has(mainIndex)) return false;
      const main = fragments[mainIndex];
      return Boolean(
        main &&
        main.payload.is_sidechain !== true &&
        main.payload.message_id === messageId &&
        tokenUsageFingerprint(main.payload) === fingerprint
      );
    });
    if (hasMainReplay) removed.add(sidechainIndex);
  }

  const removedIds = new Set<string>();
  if (removed.size > 0) {
    for (let i = fragments.length - 1; i >= 0; i--) {
      if (!removed.has(i)) continue;
      const fragment = fragments[i];
      if (fragment) removedIds.add(fragment.id);
      fragments.splice(i, 1);
    }
  }
  return removedIds;
}

function compareClaudeTokenUsageFragments(left: SourceFragment, right: SourceFragment): number {
  const leftMain = left.payload.is_sidechain === true ? 0 : 1;
  const rightMain = right.payload.is_sidechain === true ? 0 : 1;
  if (leftMain !== rightMain) return leftMain - rightMain;
  const totalDifference = tokenUsageTotal(left.payload) - tokenUsageTotal(right.payload);
  if (totalDifference !== 0) return totalDifference;
  const hourDifference = tokenUsageHourWrites(left.payload) - tokenUsageHourWrites(right.payload);
  if (hourDifference !== 0) return hourDifference;
  return tokenUsageCompleteness(left.payload) - tokenUsageCompleteness(right.payload);
}

function tokenUsageHourWrites(payload: Record<string, unknown>): number {
  const usage = payload.token_usage;
  if (!usage || typeof usage !== "object") return 0;
  const value = (usage as Record<string, unknown>).cache_creation_1h_input_tokens;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function tokenUsageCompleteness(payload: Record<string, unknown>): number {
  const usage = payload.token_usage;
  const usageFields = usage && typeof usage === "object"
    ? Object.values(usage as Record<string, unknown>).filter((value) => value !== undefined).length
    : 0;
  return usageFields + [payload.request_id, payload.model, payload.stop_reason]
    .filter((value) => value !== undefined).length;
}

function tokenUsageFingerprint(payload: Record<string, unknown>): string {
  const usage = payload.token_usage && typeof payload.token_usage === "object"
    ? payload.token_usage as Record<string, unknown>
    : {};
  return JSON.stringify([
    usage.input_tokens ?? null,
    usage.cache_read_input_tokens ?? null,
    usage.cache_creation_input_tokens ?? null,
    usage.cache_creation_1h_input_tokens ?? null,
    usage.output_tokens ?? null,
    usage.total_tokens ?? null,
  ]);
}

function tokenUsageTotal(payload: Record<string, unknown>): number {
  const usage = payload.token_usage;
  if (!usage || typeof usage !== "object") return 0;
  const u = usage as Record<string, unknown>;
  const sum = (key: string): number => (typeof u[key] === "number" ? (u[key] as number) : 0);
  return sum("input_tokens") + sum("cache_read_input_tokens")
    + sum("cache_creation_input_tokens") + sum("output_tokens");
}

export function createTokenUsageFragment(
  context: FragmentBuildContext,
  record: RawRecord,
  seqNo: number,
  timeKey: string,
  usage: TokenUsageMetrics,
  stopReason?: AssistantStopReason,
  extraPayload: Record<string, unknown> = {},
): SourceFragment {
  const payload: Record<string, unknown> = {
    token_usage: usage,
    scope: "turn",
    ...extraPayload,
  };
  if (
    (context.source.platform === "antigravity" &&
      (/^sqlite:gen_metadata\[/u.test(record.record_path_or_offset) || /^sqlite:steps\[\d+\]:usage$/u.test(record.record_path_or_offset))) ||
    context.source.platform === "claude_code"
  ) {
    payload.independent_usage_event_id = record.id;
  }
  if (typeof usage.total_tokens === "number") {
    payload.token_count = usage.total_tokens;
  }
  if (usage.model) {
    payload.model = usage.model;
  }
  if (stopReason) {
    payload.stop_reason = stopReason;
  }
  return createFragment(context, record, seqNo, "token_usage_signal", timeKey, payload);
}

export function appendChunkedTextFragments(
  context: FragmentBuildContext,
  record: RawRecord,
  fragments: SourceFragment[],
  timeKey: string,
  actorKind: ActorKind,
  text: string,
  nextSeq: number,
  options: {
    usage?: TokenUsageMetrics;
    stopReason?: AssistantStopReason;
    usageApplied?: boolean;
    usageEventId?: string;
    messageId?: string;
    model?: string;
  } = {},
): { nextSeq: number; usageApplied: boolean } {
  let usageApplied = options.usageApplied ?? false;
  const chunks = buildTextChunks(context.source.platform, actorKind, text, { filePath: context.filePath });
  for (const chunk of chunks) {
    const firstAssistantChunk = actorKind === "assistant" && !usageApplied;
    fragments.push(
      createFragment(context, record, nextSeq++, "text", timeKey, {
        ...(firstAssistantChunk && options.usage && options.usageEventId
          ? { independent_usage_event_id: options.usageEventId, scope: "call" } : {}),
        ...buildTextFragmentPayload(actorKind, chunk, {
          usage: firstAssistantChunk ? options.usage : undefined,
          stopReason: firstAssistantChunk ? options.stopReason : undefined,
          messageId: firstAssistantChunk ? options.messageId : undefined,
          model: firstAssistantChunk ? options.model : undefined,
        }),
      }),
    );
    if (firstAssistantChunk) {
      usageApplied = true;
    }
  }
  return { nextSeq, usageApplied };
}

export function appendUnsupportedContentItem(
  context: FragmentBuildContext,
  record: RawRecord,
  fragments: SourceFragment[],
  lossAudits: LossAuditRecord[],
  timeKey: string,
  nextSeq: number,
  item: Record<string, unknown>,
  detail: string,
  diagnosticCode: string,
): number {
  lossAudits.push(
    createRecordLossAudit(context, record, "unknown_fragment", detail, {
      diagnosticCode,
    }),
  );
  fragments.push(createFragment(context, record, nextSeq, "unknown", timeKey, item));
  return nextSeq + 1;
}

export async function extractConversationExportSeeds(
  source: SourceDefinition,
  filePath: string,
  fileBuffer: Buffer,
  _blobId: string,
): Promise<ExtractedSessionSeed[] | undefined> {
  if (source.platform === "opencode") {
    const opencodeSeed = await extractOpenCodeSessionSeed(filePath, fileBuffer);
    if (opencodeSeed) {
      return [opencodeSeed];
    }
  }
  if (source.platform === "gemini") {
    const geminiSeed = await extractGeminiSessionSeed(source.base_dir, filePath, fileBuffer);
    return geminiSeed ? [geminiSeed] : [];
  }

  const parsed = safeJsonParse(fileBuffer.toString("utf8"));
  const seeds = collectConversationSeedsFromValue(
    source.platform,
    parsed,
    path.basename(filePath, path.extname(filePath)),
  );
  return seeds.length > 0 ? seeds : undefined;
}

export async function readOptionalJsonFile(targetPath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await fs.readFile(targetPath, "utf8");
    const parsed = safeJsonParse(raw);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function extractMarkdownHeading(text: string): string | undefined {
  const firstHeading = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.startsWith("#"));
  return firstHeading?.replace(/^#+\s*/u, "").trim() || undefined;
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
    {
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
    },
    options,
  );
}

export function normalizeMessageCandidate(
  value: unknown,
  defaultWorkingDirectory?: string,
): { observedAt?: string; record: Record<string, unknown> } | undefined {
  return normalizeMessageCandidateRuntime(
    value,
    {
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
    },
    defaultWorkingDirectory,
  );
}

export async function extractGeminiSessionSeed(
  baseDir: string,
  filePath: string,
  fileBuffer: Buffer,
): Promise<ExtractedSessionSeed | undefined> {
  const { conversation: parsed, diagnostics, opaqueRecords } = readGeminiConversation(filePath, fileBuffer);

  const rawSessionId =
    asString(parsed.sessionId) ??
    asString(parsed.id) ??
    path.basename(filePath, path.extname(filePath));
  const sessionId = `sess:gemini:${rawSessionId}`;
  const projectKey = extractGeminiProjectKey(filePath);
  const geminiRoot = resolveGeminiRoot(baseDir, filePath);
  const projectMetadata = geminiRoot && projectKey ? await resolveGeminiProjectMetadata(geminiRoot, projectKey) : {};
  const title = projectMetadata.title ?? projectKey;
  const workingDirectory = projectMetadata.workingDirectory;
  const createdAt =
    coerceIso(parsed.startTime) ??
    coerceIso(parsed.createdAt) ??
    coerceIso(parsed.created_at);
  const updatedAt =
    coerceIso(parsed.lastUpdated) ??
    coerceIso(parsed.updatedAt) ??
    coerceIso(parsed.updated_at) ??
    createdAt;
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
    model ??
    meta.model ??
    normalizedMessages.map((message) => asString(message.record.model)).find(Boolean);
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
  records.push(...opaqueRecords);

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

export async function readOptionalTextFile(targetPath: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(targetPath, "utf8");
    const trimmed = raw.trim();
    return trimmed || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pi/OMP forks copy the parent session's entries (including their ids,
 * timestamps, and usage) into a new file. Those inherited entries are not new
 * work: match the complete native entry (short entry ids can collide) in the parent
 * file so the fork does not duplicate conversation or billing. Only `.jsonl`
 * parent paths inside the source's own roots are read, under the shared read
 * budget.
 */
async function dropInheritedPiForkPrefix(
  seed: ExtractedSessionSeed,
  filePath: string,
  fileBuffer: Buffer,
  source: SourceDefinition,
  budget?: SourceReadBudget,
  supplementalOptions?: import("../platforms/types.js").SupplementalSourceRootsOptions,
): Promise<ExtractedSessionSeed> {
  const parentPath = seed.parent_session_path;
  if (!parentPath) {
    return seed;
  }
  let resolvedPath = path.isAbsolute(parentPath)
    ? parentPath
    : path.resolve(path.dirname(filePath), parentPath);
  if (!resolvedPath.toLowerCase().endsWith(".jsonl")) {
    return seed;
  }
  // A relocated rollout retains an absolute path from the original machine.
  // A sibling with the same basename is only admitted after matching the
  // complete native entry below, inside the selected roots.
  if (!(await pathExists(resolvedPath))) resolvedPath = path.join(path.dirname(filePath), path.basename(parentPath));
  const adapter = getPlatformAdapter(source.platform);
  const rawSupplementalRoots = adapter?.getSupplementalSourceRoots?.(source.base_dir, supplementalOptions) ?? [];
  const allowedSupplementalRoots: string[] = [];
  for (const rootDir of rawSupplementalRoots) {
    if (supplementalOptions?.validateSupplementalRoot) {
      try {
        await supplementalOptions.validateSupplementalRoot(rootDir);
      } catch {
        continue;
      }
    }
    allowedSupplementalRoots.push(rootDir);
  }
  const candidateRoots = [
    source.base_dir,
    ...(adapter?.getSourceRoots?.(source.base_dir) ?? []),
    ...allowedSupplementalRoots,
  ];
  let realParentPath: string;
  let realFilePath: string;
  try {
    [realParentPath, realFilePath] = await Promise.all([fs.realpath(resolvedPath), fs.realpath(filePath)]);
  } catch {
    return seed;
  }
  if (realParentPath === realFilePath) {
    return seed;
  }
  const realRoots = (
    await Promise.all(
      [...new Set(candidateRoots)].map(async (rootDir) => {
        try {
          return await fs.realpath(rootDir);
        } catch {
          return undefined;
        }
      }),
    )
  ).filter((rootDir): rootDir is string => rootDir !== undefined);
  const insideAllowedRoot = realRoots.some((rootDir) => {
    const relative = path.relative(rootDir, realParentPath);
    return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
  });
  if (!insideAllowedRoot) {
    return {
      ...seed,
      diagnostics: [
        ...(seed.diagnostics ?? []),
        {
          code: "pi_family_fork_parent_outside_root",
          detail: "Fork parentSession path lies outside the selected source roots and was not read.",
          severity: "info",
        },
      ],
    };
  }
  // Match probe.ts: 64 MiB is only the unguarded fallback cap when no live read budget is installed.
  const FALLBACK_MAX_FORK_PARENT_BYTES = 64 * 1024 * 1024;
  const maxParentBytes = budget?.maximumUnitBytes?.() ?? FALLBACK_MAX_FORK_PARENT_BYTES;
  let parentText: string;
  try {
    const stats = await fs.stat(realParentPath);
    if (!stats.isFile() || stats.size > maxParentBytes) {
      return {
        ...seed,
        diagnostics: [
          ...(seed.diagnostics ?? []),
          {
            code: "pi_family_fork_parent_over_budget",
            detail: `Fork parent session exceeds the ${maxParentBytes}-byte read ceiling; inherited entries could not be separated.`,
            severity: "info",
          },
        ],
      };
    }
    budget?.admit(stats.size, `${realParentPath}:pi fork parent`);
    parentText = await fs.readFile(realParentPath, "utf8");
  } catch (error) {
    if (error instanceof SourceReadBudgetExceededError) {
      return {
        ...seed,
        diagnostics: [
          ...(seed.diagnostics ?? []),
          {
            code: "pi_family_fork_parent_over_budget",
            detail: error.message,
            severity: "info",
          },
        ],
      };
    }
    return seed;
  }
  const signatures = new Set<string>();
  const signature = (value: Record<string, unknown>) => sha1(Buffer.from(JSON.stringify(value)));
  for (const line of parentText.split("\n")) {
    const entry = safeJsonParse(line);
    if (isObject(entry) && entry.id && entry.timestamp) signatures.add(signature(entry));
  }
  const copiedPointers = new Set<string>();
  for (const [index, line] of fileBuffer.toString("utf8").split("\n").entries()) {
    const entry = safeJsonParse(line);
    if (!isObject(entry) || !entry.id || !entry.timestamp || !signatures.has(signature(entry))) continue;
    copiedPointers.add(`entry:${index + 1}`);
    copiedPointers.add(`inactive-usage:${index + 1}`);
  }
  const records = seed.records.filter(record => !copiedPointers.has(record.pointer));
  if (records.length === seed.records.length) {
    return seed;
  }
  let updatedAt = seed.createdAt;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const candidate = records[index];
    if (candidate && candidate.pointer !== "session header" && candidate.observedAt) {
      updatedAt = candidate.observedAt;
      break;
    }
  }
  return {
    ...seed,
    ...(updatedAt ? { updatedAt } : {}),
    records,
    diagnostics: [
      ...(seed.diagnostics ?? []),
      {
        code: "pi_family_inherited_fork_prefix",
        detail: `${seed.records.length - records.length} inherited fork entries were omitted so parent history and usage are not projected twice.`,
        severity: "info",
      },
    ],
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
  const workingDirectory = workingDirectoryCandidate
    ? normalizeWorkspacePath(workingDirectoryCandidate)
    : undefined;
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
      asString(value.parentID) ??
      asString(value.parentId) ??
      asString(info?.parentID) ??
      asString(info?.parentId),
    agentId:
      asString(value.agentId) ??
      asString(value.agent) ??
      asString(info?.agentId) ??
      asString(info?.agent),
    role: asString(value.role) ?? asString(info?.role),
    model: asString(value.modelID) ?? asString(value.model) ?? asString(info?.modelID) ?? asString(info?.model),
    cwd: workingDirectory,
    timestamp,
    stopReason:
      asString(value.finish) ??
      asString(value.stopReason) ??
      asString(info?.stopReason) ??
      partPayload?.stopReason,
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

export function extractRichTextText(value: string): string | undefined {
  const parsed = safeJsonParse(value);
  const parts: string[] = [];
  const visit = (candidate: unknown) => {
    if (typeof candidate === "string") {
      return;
    }
    if (Array.isArray(candidate)) {
      for (const entry of candidate) {
        visit(entry);
      }
      return;
    }
    if (!isObject(candidate)) {
      return;
    }
    if (typeof candidate.text === "string") {
      parts.push(candidate.text);
    }
    for (const entry of Object.values(candidate)) {
      if (entry && typeof entry === "object") {
        visit(entry);
      }
    }
  };
  visit(parsed);
  const text = parts.join("").trim();
  return text || undefined;
}

function applyCursorTranscriptWorkspace(
  filePath: string,
  parsed: Record<string, unknown>,
  draft: SessionDraft,
): Record<string, unknown> {
  if (
    draft.working_directory ||
    parsed.cwd ||
    parsed.workingDirectory ||
    parsed.working_directory ||
    parsed.workspacePath
  ) {
    return parsed;
  }
  const workspacePath = resolveCursorTranscriptWorkspacePath(filePath, {
    safeJsonParse,
    isObject,
    asString,
    normalizeWorkspacePath,
  });
  if (!workspacePath) {
    return parsed;
  }
  draft.working_directory = workspacePath;
  return { ...parsed, cwd: workspacePath };
}

async function loadExtractVscodeStateSeeds(): Promise<typeof import("./vscode-state.js").extractVscodeStateSeeds> {
  vscodeStateExtractorPromise ??= import("./vscode-state.js").then((module) => module.extractVscodeStateSeeds);
  return vscodeStateExtractorPromise;
}
