export {
  discoverDefaultSourcesForHost,
  discoverHostToolsForHost,
  getDefaultSources,
  getDefaultSourcesForHost,
  getSourceFormatProfiles,
  runSourceProbe,
  streamSourceProbe,
  projectFileSessionInputs,
  deriveSourceFileLogicalSessionKey,
  inspectSourceFileLogicalSessionMetadata,
  inspectSourceFilesLogicalSessionMetadata,
  getBuiltinMaskTemplates,
  inspectSourceFileInventory,
  listSourceFiles,
} from "./core/legacy.js";
export { buildStageRuns } from "./core/projections.js";
export {
  createSourceFileReadPlan,
  assertSourceFileReadPlanCurrent,
  SourceFileReadPlanChangedError,
} from "./core/file-read-plan.js";
export type { SourceFileReadPlan } from "./core/file-read-plan.js";
export { isPathBackedSqliteSourceFile, selectSourceSessionFiles } from "./core/probe.js";
export { selectTailBlob } from "@cchistory/domain";
export { applyMaskTemplates } from "./masks.js";
export { listPlatformAdapters, listPlatformAdaptersBySupportTier, listStablePlatformAdapters } from "./platforms/registry.js";
export {
  inspectGrokChatHistoryCatalog,
  parseGrokSessionLayout,
  previewSourceFileWorkingDirectory,
  resolveGrokSiblingSessionChatHistory,
} from "./platforms/grok.js";
export {
  sanitizeClaudeProjectFolder,
  sourceFileMayMatchDirectoryScope,
} from "./core/directory-preview.js";
export {
  antigravityFileSessionIdentity,
  collectAntigravityDiskConversationIds,
  inspectAntigravitySummaryIndex,
  isAntigravitySummaryDatabase,
  selectAntigravityPlanFiles,
  type AntigravityFileSessionIdentity,
  type AntigravitySummaryEntry,
  type AntigravitySummaryIndex,
  type SelectAntigravityPlanInput,
  type SelectAntigravityPlanResult,
} from "./platforms/antigravity/summary-index.js";
export type { HostDiscoveryCandidate, HostDiscoveryEntry } from "./core/legacy.js";
export type { ListSourceFilesOptions, SourceFileInventory } from "./core/legacy.js";
export type { SourceFileLogicalSessionMetadata } from "./core/legacy.js";
export type { SourceProbeProgressEvent, SourceProbeProgressStage, SourceProbeEvent, SourceProbeFileChunk, SourceProbeFileSkipReason } from "./core/types.js";
export type {
  AdapterProjectionBoundary,
  AdapterSupportTier,
  PlatformAdapter,
  SupplementalSourceRootsOptions,
  SupportedSourcePlatform,
} from "./platforms/types.js";

export {
  TIME_WINDOW_PRUNE_JSONL_PLATFORMS,
  TIME_WINDOW_PRUNE_SKEW_MS,
  TIME_WINDOW_TAIL_MAX_LINES,
  TIME_WINDOW_TAIL_READ_BYTES,
  inspectFileActivityPruning,
  type FileActivityPruneReason,
  type FileActivityPruningResult,
} from "./core/time-window-pruning.js";
export { inspectCodexActivityEvidence, type CodexActivityEvidence } from "./platforms/codex/activity-evidence.js";
export { inspectCodexStateUpdatedAtIndex, type CodexStateUpdatedAtIndex } from "./platforms/codex/state-index.js";

export { SourceReadBudgetExceededError } from "./core/read-budget.js";
export type { SourceReadBudget } from "./core/read-budget.js";
export { inspectLocalProjectGitMetadata, type InspectLocalProjectGitOptions } from "./core/git-project.js";
export { readAgentConfigInventory, type ReadAgentConfigInventoryOptions } from "./inventory/agent-config-reader.js";
export {
  NATIVE_STARTUP_CLIENT_IDS,
  resolveAgentStartupContexts,
  validateAgentStartupRefs,
  type AgentStartupRefValidation,
  type NativeStartupClientId,
  type ResolveAgentStartupContextsOptions,
} from "./inventory/startup/index.js";
export { extractSecretKeyNames, redactMcpCommand, redactMcpUrl } from "./inventory/redaction.js";
export { parseToml, TomlParseError, type TomlTable, type TomlValue } from "./inventory/toml.js";
