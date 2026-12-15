/**
 * Role: Platform record-to-fragment dispatch, adapter blob assembly, and
 * compatibility re-exports for blob capture, record extraction, and seed loading.
 * Out of scope: Multi-file probe orchestration and canonical snapshot projection.
 */
import type {
  AtomEdge,
  ConversationAtom,
  LossAuditRecord,
  RawRecord,
  SourceDefinition,
  SourceFormatProfile,
  SourceFragment,
} from "@cchistory/domain";
import { applyMaskTemplates } from "../masks.js";
import { parseAccioRecord as parseAccioRuntimeRecord } from "../platforms/accio/runtime.js";
import { parseAmpRecord as parseAmpRuntimeRecord } from "../platforms/amp/runtime.js";
import { parseClaudeRecord as parseClaudeRuntimeRecord } from "../platforms/claude-code/runtime.js";
import { normalizeCodeBuddyMessage, retainFinalCodeBuddyUsage } from "../platforms/codebuddy/message.js";
import { parseCodexRecord as parseCodexRuntimeRecord } from "../platforms/codex/runtime.js";
import { resolveCursorTranscriptWorkspacePath } from "../platforms/cursor/runtime.js";
import { parseDeepSeekHarnessRecord as parseDeepSeekHarnessRuntimeRecord } from "../platforms/deepseek-harness/runtime.js";
import {
  parseFactoryRecord as parseFactoryRuntimeRecord,
  reconcileFactorySessionUsage,
} from "../platforms/factory-droid/runtime.js";
import { parseGeminiRecord } from "../platforms/gemini/runtime.js";
import { parseGenericConversationRecord as parseGenericConversationRuntimeRecord } from "../platforms/generic/runtime.js";
import { parseGrokBotAgentIdFromPath } from "../platforms/grok-bot.js";
import { loadGrokBotProfileTitleForSourceFile } from "../platforms/grok-bot/runtime.js";
import {
  extractGrokBotProfileUpdateName,
  isGrokBotHiddenPromptText,
  resolveGrokBotSessionTitle,
} from "../platforms/grok-bot/title.js";
import { applyGrokWorkspaceFromPath } from "../platforms/grok.js";
import { parseGrokRecord as parseGrokRuntimeRecord } from "../platforms/grok/runtime.js";
import { parseHermesRecord as parseHermesRuntimeRecord } from "../platforms/hermes/runtime.js";
import { parseKimiRecord as parseKimiRuntimeRecord } from "../platforms/kimi/runtime.js";
import { parseOpenClawCronRunRecord as parseOpenClawCronRunRuntimeRecord } from "../platforms/openclaw/runtime.js";
import { parseClineFamilyRecord as parseClineFamilyRuntimeRecord } from "../platforms/cline-family/runtime.js";
import { parsePiFamilyRecord as parsePiFamilyRuntimeRecord } from "../platforms/pi-family/runtime.js";
import { atomizeFragments, deriveSourceNativeProjectRef, hydrateDraftFromAtoms } from "./atomizer.js";
import { isOrdinaryResumeEligibleSourceFile } from "./blob-capture.js";
import {
  buildCommonParseRuntimeHelpers,
  createRecordLossAudit,
  dedupeClaudeCodeTokenUsageFragments,
} from "./parser-fragments.js";
import type { AdapterRecordInput } from "./record-extraction.js";
import type { AdapterBlobResult, CapturedBlob, FragmentBuildContext, SessionDraft } from "./types.js";
import {
  appendAll,
  asBoolean,
  asString,
  buildSourceResumeCommand,
  createFragment,
  extractCumulativeTokenUsage,
  extractSourceSessionIdFromCanonicalSessionId,
  isClaudeInterruptionMarker,
  isObject,
  normalizeFileUri,
  normalizeWorkspacePath,
  safeJsonParse,
  truncate,
} from "./utils.js";

export { captureBlob, captureBlobStreaming, fileIdentityFromStats, isOrdinaryResumeEligibleSourceFile } from "./blob-capture.js";
export {
  appendChunkedTextFragments,
  appendUnsupportedContentItem,
  buildTextFragmentPayload,
  createTokenUsageFragment,
  dedupeClaudeCodeTokenUsageFragments,
  extractGenericContentItems,
  extractGenericRole,
  extractGenericSessionMetadata,
  extractMarkdownHeading,
  extractRichTextText,
  normalizeToolInput,
  readOptionalJsonFile,
  readOptionalTextFile,
} from "./parser-fragments.js";
export {
  collectConversationSeedsFromValue,
  extractGeminiSessionSeed,
  extractOpenCodeSessionSeed,
  normalizeMessageCandidate,
  normalizeOpenCodeMessageEnvelope,
  readOpenCodePartPayload,
  resolveGeminiProjectMetadata,
  resolveOpenCodeStorageRoot,
} from "./parser-seed-formats.js";
export { extractConversationExportSeeds, extractMultiSessionSeeds, iterateZcodeSeeds } from "./parser-seeds.js";
export { extractRecords, type AdapterRecordInput } from "./record-extraction.js";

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
  if (context.source.platform === "cline" || context.source.platform === "roo_code") {
    return parseClineFamilyRuntimeRecord(context, record, parsed, draft, buildCommonParseRuntimeHelpers());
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
      ...buildCommonParseRuntimeHelpers(),
      safeJsonParse,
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
  const builder = createAdapterBlobBuilder(
    source,
    sourceFormatProfile,
    hostId,
    filePath,
    captureRunId,
    blob,
    sessionId,
    draftPatch,
    initialLossAudits,
    retainRawRecords,
  );
  for (const record of records) builder.append(record);
  return builder.finish();
}

export function createAdapterBlobBuilder(
  source: SourceDefinition,
  sourceFormatProfile: SourceFormatProfile,
  hostId: string,
  filePath: string,
  captureRunId: string,
  blob: CapturedBlob,
  sessionId: string,
  draftPatch: Partial<SessionDraft> = {},
  initialLossAudits: readonly LossAuditRecord[] = [],
  retainRawRecords = true,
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
    source_session_id:
      draftPatch.source_session_id ?? extractSourceSessionIdFromCanonicalSessionId(source.platform, sessionId),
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
    appendAll(fragments, parsed.fragments);
    appendAll(lossAudits, parsed.lossAudits);
    let rawRecord: RawRecord = record;
    if (record.parsed_value) {
      const { parsed_value: _decoded, ...metadata } = record;
      rawRecord = metadata;
    }
    const retained = retainRawRecords
      ? rawRecord
      : {
          ...rawRecord,
          raw_size_bytes: record.raw_size_bytes ?? Buffer.byteLength(record.raw_json, "utf8"),
          raw_json: "",
          raw_text_retained: false,
        };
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
    appendAll(atoms, atomized.atoms);
    appendAll(edges, atomized.edges);
    hydrateDraftFromAtoms(draft, atoms, blob.file_modified_at);
    if (source.platform === "grok_bot") {
      polishGrokBotSessionDraft(draft, atoms, filePath);
    }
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

function polishGrokBotSessionDraft(draft: SessionDraft, atoms: ConversationAtom[], filePath: string): void {
  const agentId =
    parseGrokBotAgentIdFromPath(filePath) ?? draft.source_session_id ?? draft.id.replace(/^sess:grok_bot:/u, "");
  const profileTitle = loadGrokBotProfileTitleForSourceFile(
    filePath,
    {
      asString,
      isObject,
      safeJsonParse,
      truncate: (value) => value,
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
    truncate: (value) => value,
  });
  draft.title = truncate(title, 72);
  // Use the shared masking implementation before the display cut can split a
  // sensitive value. An empty result must not fall back to the raw title.
  draft.canonical_title = truncate(applyMaskTemplates(title, "user_message").canonical_text, 72);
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
