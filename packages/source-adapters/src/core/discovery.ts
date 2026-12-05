import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ParserCapability,
  SourceDefinition,
  SourceFormatProfile,
  SourcePlatform,
} from "@cchistory/domain";
import {
  deriveHostId,
  deriveSourceInstanceId,
  deriveSourceSlotId,
} from "@cchistory/domain";
import { getPlatformAdapter } from "../platforms/registry.js";
import type { DefaultSourceResolutionOptions, SupportedSourcePlatform } from "../platforms/types.js";
import type { HostDiscoveryCandidate, HostDiscoveryEntry } from "./types.js";
import { RULE_VERSION } from "./utils.js";

const DEFAULT_SOURCE_FAMILY = "local_runtime_sessions";
const EXPORT_SOURCE_FAMILY = "manual_export_bundles";

const DISCOVERY_ONLY_TOOL_SPECS = [
  {
    key: "gemini_cli",
    capability: "discover_only" as const,
    kind: "tool" as const,
    platform: "gemini" as const,
    display_name: "Gemini CLI",
    getCandidates: (options: DefaultSourceResolutionOptions): Array<Pick<HostDiscoveryCandidate, "kind" | "label" | "path">> => {
      const homeDir = options.homeDir ?? os.homedir();
      return [
        {
          kind: "artifact",
          label: "user settings",
          path: path.join(homeDir, ".gemini", "settings.json"),
        },
        {
          kind: "artifact",
          label: "tmp root",
          path: path.join(homeDir, ".gemini", "tmp"),
        },
        {
          kind: "artifact",
          label: "history root",
          path: path.join(homeDir, ".gemini", "history"),
        },
      ];
    },
  },
] as const;

const COMMON_PARSER_CAPABILITIES: readonly ParserCapability[] = [
  "token_usage",
  "text_fragments",
  "tool_calls",
  "tool_results",
  "submission_group_candidates",
  "project_observation_candidates",
  "turn_projections",
  "turn_context_projections",
  "loss_audits",
];

const SOURCE_FORMAT_PROFILES: Record<SupportedSourcePlatform, SourceFormatProfile> = {
  codex: {
    id: "codex:jsonl:v1",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "codex",
    parser_version: "codex-parser@2026-12-03.1",
    description: "Codex local JSONL sessions with session_meta, turn_context, response items, tool records, and token_count events.",
    capabilities: ["session_meta", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  claude_code: {
    id: "claude_code:jsonl:v1",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "claude_code",
    parser_version: "claude-code-parser@2026-06-29.1",
    description: "Claude Code JSONL transcripts with cwd signals, content items, tool use/results, and relation hints.",
    capabilities: ["workspace_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  factory_droid: {
    id: "factory_droid:jsonl:v1",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "factory_droid",
    parser_version: "factory-droid-parser@2026-06-03.1",
    description: "Factory Droid JSONL sessions plus sidecar settings metadata for model and workspace evidence.",
    capabilities: ["session_meta", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  amp: {
    id: "amp:thread-json:v1",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "amp",
    parser_version: "amp-parser@2026-03-11.1",
    description: "AMP whole-thread JSON exports with root env metadata and message arrays.",
    capabilities: ["workspace_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  cursor: {
    id: "cursor:vscode-state-sqlite:v1",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "cursor",
    parser_version: "cursor-parser@2026-08-19.1",
    description: "Cursor project transcripts, VS Code state.vscdb composer/bubble rows (including composer-prefixed cursorDiskKV keys), and chat-store recovery from .cursor/chats/**/store.db. Agent chat stores share the native agent id with matching transcripts so binary blob-graph nodes do not mint a second session. Default discovery keeps scanning the official User dir and chat stores even when ~/.cursor/projects is selected.",
    capabilities: ["session_meta", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  antigravity: {
    id: "antigravity:vscode-state-sqlite:v1",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "antigravity",
    parser_version: "antigravity-parser@2026-12-01.1",
    description:
      "Antigravity conversation SQLite databases with protobuf steps and per-generation token usage; legacy local language-server trajectories, VS Code state and brain artifacts remain readable.",
    capabilities: ["session_meta", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  gemini: {
    id: "gemini:session-json:v1",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "gemini",
    parser_version: "gemini-parser@2026-12-01.1",
    description: "Gemini CLI JSON/JSONL session replay under .gemini/tmp, including nested subagents and project mapping sidecars.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  openclaw: {
    id: "openclaw:jsonl:v1",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "openclaw",
    parser_version: "openclaw-parser@2026-03-11.1",
    description: "OpenClaw local session JSONL transcripts plus sessions metadata sidecars.",
    capabilities: ["session_meta", "workspace_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  opencode: {
    id: "opencode:native:v2",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "opencode",
    parser_version: "opencode-parser@2026-11-23.1",
    description: "OpenCode native history: current SQLite store (session_v2/session_message/session_part), 1.2-era SQLite store (session/message/part), and legacy storage/session|message|part JSON trees. A migrated install reads the SQLite store first and suppresses leftover JSON copies only when the store carries the same native session identity; pre-split v2 stores without seq remain readable.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  lobechat: {
    id: "lobechat:export-json:v1",
    family: EXPORT_SOURCE_FAMILY,
    platform: "lobechat",
    parser_version: "lobechat-parser@2026-03-11.1",
    description: "LobeChat exported JSON bundles with one or more conversations.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  codebuddy: {
    id: "codebuddy:jsonl:v1",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "codebuddy",
    parser_version: "codebuddy-parser@2026-04-01.1",
    description: "CodeBuddy project JSONL transcripts with providerData metadata and companion settings/local_storage evidence.",
    capabilities: ["session_meta", ...COMMON_PARSER_CAPABILITIES],
  },
  accio: {
    id: "accio:jsonl:v1",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "accio",
    parser_version: "accio-parser@2026-04-08.1",
    description: "Accio Work agent session JSONL transcripts with subagent session evidence and companion conversation metadata.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  zcode: {
    id: "zcode:sqlite:v1",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "zcode",
    parser_version: "zcode-parser@2026-12-04.1",
    description: "ZCode local CLI SQLite session store under ~/.zcode/cli/db, with message/part rows normalized into generic conversation records.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  kimi: {
    id: "kimi:wire-jsonl:v1",
    family: "local_coding_agent",
    platform: "kimi",
    parser_version: "kimi-parser@2026-12-04.1",
    description: "Kimi Code main and delegated wire JSONL under $KIMI_CODE_HOME/sessions or ~/.kimi-code/sessions, including migrated sessions and fork boundaries.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  cursor_agent: {
    id: "cursor_agent:jsonl:v1",
    family: "local_coding_agent",
    platform: "cursor_agent",
    parser_version: "cursor-agent-parser@2026-08-18.1",
    description: "Cursor Agent CLI transcripts from ~/.cursor/projects/<slug>/agent-transcripts/*.jsonl, including turn_ended lifecycle rows kept as raw evidence.",
    capabilities: ["session_meta", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  grok: {
    id: "grok:chat-history-jsonl:v1",
    family: "local_coding_agent",
    platform: "grok",
    parser_version: "grok-parser@2026-08-19.1",
    description: "Grok CLI sessions under ~/.grok/sessions/<encoded-cwd>/<session-id>/chat_history.jsonl, with summary.json metadata and updates/signals companions retained as evidence. Subagent sibling sessions are linked through parent/subagents/*/meta.json and summary session_kind.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  pi: {
    id: "pi:session-jsonl:v3",
    family: "local_coding_agent",
    platform: "pi",
    parser_version: "pi-family-parser@2026-11-24.1",
    description: "Pi session JSONL under ~/.pi/agent/sessions/<encoded-cwd> (or PI_CODING_AGENT_DIR/sessions): a session header plus tree entries (id/parentId) for messages, model changes, usage, compaction and branch summaries. Only the active branch is projected.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  oh_my_pi: {
    id: "oh_my_pi:session-jsonl:v3",
    family: "local_coding_agent",
    platform: "oh_my_pi",
    parser_version: "pi-family-parser@2026-11-24.1",
    description: "Oh My Pi session JSONL (Pi fork) under ~/.omp/agent/sessions or profiles/*/agent/sessions, including the fixed-width title slot, title_change entries, model_usage records, reset boundaries, and task children linked through parentSession/taskPromptCacheKey.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  cline: {
    id: "cline:task-json:v1",
    family: "local_coding_agent",
    platform: "cline",
    parser_version: "cline-family-parser@2026-12-05.1",
    description: "Cline VS Code/fork globalStorage (saoudrizwan.claude-dev/tasks) and CLI ($CLINE_DATA_DIR or ~/.cline/data/tasks) task directories: pairs ui_messages.json with api_conversation_history.json, task_metadata.json model timelines, and state/taskHistory.json workspace hints.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  roo_code: {
    id: "roo_code:task-json:v1",
    family: "local_coding_agent",
    platform: "roo_code",
    parser_version: "cline-family-parser@2026-12-05.1",
    description: "Roo Code VS Code/fork globalStorage (rooveterinaryinc.roo-cline/tasks) and CLI (~/.vscode-mock/global-storage/tasks) task directories: pairs ui_messages.json with history_item.json delegation/workspace metadata and api_conversation_history.json model context, normalizing post-v3.29.5 cache-inclusive tokensIn.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  hermes: {
    id: "hermes:state-sqlite:v1",
    family: "local_coding_agent",
    platform: "hermes",
    parser_version: "hermes-parser@2026-12-04.1",
    description: "Hermes Agent profile SQLite stores ($HERMES_HOME/state.db, default ~/.hermes/state.db, named profiles under profiles/*): live session rows, full message history with reasoning and OpenAI-style tool calls, per-model session usage, and model_config lineage markers (delegate, branch, compression reset).",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  deepseek_harness: {
    id: "deepseek_harness:session-jsonl:v1",
    family: "local_coding_agent",
    platform: "deepseek_harness",
    parser_version: "deepseek-harness-parser@2026-11-23.1",
    description: "DeepSeek Harness per-session durability logs under $DSH_HOME/sessions (default ~/.dsh/sessions): session.vN.jsonl or session.vN.jsonl.zstd with a session header and one JSONL record per durable event. Assistant messages carry per-call usage; fork-seed and subagent catalog evidence remain separate.",
    capabilities: ["session_meta", "title_signal", "workspace_signal", "model_signal", ...COMMON_PARSER_CAPABILITIES],
  },
  grok_bot: {
    id: "grok_bot:agent-store:v1",
    family: "local_coding_agent",
    platform: "grok_bot",
    parser_version: "grok-bot-parser@2026-10-15.1",
    description: "Grok Bot sidebar agents under ~/agent-data or ~/sand-data: agents/<id>/store.db transcript_entries are preferred after parsing conversation evidence; empty, unreadable or non-conversation-only stores allow agent-transcripts/<id>/*.jsonl fallback. Titles prefer profile name, then SAND_AGENT_PROFILE_UPDATE, then first real user text, with canonical masking.",
    capabilities: ["session_meta", "title_signal", ...COMMON_PARSER_CAPABILITIES],
  },
};

const DEFAULT_SOURCE_SPECS: ReadonlyArray<
  Omit<SourceDefinition, "id" | "base_dir" | "platform"> & { platform: SupportedSourcePlatform }
> = [
  {
    slot_id: "codex",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "codex",
    display_name: "Codex",
  },
  {
    slot_id: "claude_code",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "claude_code",
    display_name: "Claude Code",
  },
  {
    slot_id: "factory_droid",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "factory_droid",
    display_name: "Factory Droid",
  },
  {
    slot_id: "amp",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "amp",
    display_name: "AMP",
  },
  {
    slot_id: "cursor",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "cursor",
    display_name: "Cursor",
  },
  {
    slot_id: "antigravity",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "antigravity",
    display_name: "Antigravity",
  },
  {
    slot_id: "gemini",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "gemini",
    display_name: "Gemini CLI",
  },
  {
    slot_id: "openclaw",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "openclaw",
    display_name: "OpenClaw",
  },
  {
    slot_id: "opencode",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "opencode",
    display_name: "OpenCode",
  },
  {
    slot_id: "lobechat",
    family: EXPORT_SOURCE_FAMILY,
    platform: "lobechat",
    display_name: "LobeChat",
  },
  {
    slot_id: "codebuddy",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "codebuddy",
    display_name: "CodeBuddy",
  },
  {
    slot_id: "accio",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "accio",
    display_name: "Accio Work",
  },
  {
    slot_id: "zcode",
    family: DEFAULT_SOURCE_FAMILY,
    platform: "zcode",
    display_name: "ZCode",
  },
  {
    slot_id: "kimi",
    family: "local_coding_agent",
    platform: "kimi",
    display_name: "Kimi Code",
  },
  {
    slot_id: "cursor_agent",
    family: "local_coding_agent",
    platform: "cursor_agent",
    display_name: "Cursor Agent",
  },
  {
    slot_id: "grok",
    family: "local_coding_agent",
    platform: "grok",
    display_name: "Grok CLI",
  },
  {
    slot_id: "grok_bot",
    family: "local_coding_agent",
    platform: "grok_bot",
    display_name: "Grok Bot",
  },
  {
    slot_id: "deepseek_harness",
    family: "local_coding_agent",
    platform: "deepseek_harness",
    display_name: "DeepSeek Harness",
  },
  {
    slot_id: "hermes",
    family: "local_coding_agent",
    platform: "hermes",
    display_name: "Hermes Agent",
  },
  {
    slot_id: "pi",
    family: "local_coding_agent",
    platform: "pi",
    display_name: "Pi",
  },
  {
    slot_id: "oh_my_pi",
    family: "local_coding_agent",
    platform: "oh_my_pi",
    display_name: "Oh My Pi",
  },
  {
    slot_id: "cline",
    family: "local_coding_agent",
    platform: "cline",
    display_name: "Cline",
  },
  {
    slot_id: "roo_code",
    family: "local_coding_agent",
    platform: "roo_code",
    display_name: "Roo Code",
  },
];

export function getDefaultSources(): SourceDefinition[] {
  return getDefaultSourcesForHost();
}

export function discoverDefaultSourcesForHost(
  options: DefaultSourceResolutionOptions = {},
): HostDiscoveryEntry[] {
  const pathExistsFn = options.pathExists ?? existsSync;

  return DEFAULT_SOURCE_SPECS.map((source) => {
    const slotId = source.slot_id || deriveSourceSlotId(source.platform);
    const adapter = getPlatformAdapter(source.platform);
    const resolutionContext = buildDefaultResolutionContext(options);
    const defaultCandidates = (adapter?.getDefaultBaseDirCandidates(resolutionContext) ?? []).map(
      (candidate, index) => ({
        kind: "default" as const,
        label: `default ${index + 1}`,
        path: candidate,
        exists: pathExistsFn(candidate),
        selected: false,
      }),
    );
    const selectedPath =
      defaultCandidates.find((candidate) => candidate.exists)?.path ??
      defaultCandidates[0]?.path ??
      os.homedir();
    const selectedExists = defaultCandidates.some((candidate) => candidate.path === selectedPath && candidate.exists);
    const candidates: HostDiscoveryCandidate[] = defaultCandidates.map((candidate) => ({
      ...candidate,
      selected: candidate.path === selectedPath,
    }));

    for (const [index, supplementalPath] of (
      adapter?.getSupplementalSourceRoots?.(selectedPath, {
        pathExists: pathExistsFn,
        homeDir: resolutionContext.homeDir,
        env: resolutionContext.env,
        platform: resolutionContext.platform,
        appDataDir: resolutionContext.appDataDir,
      }) ?? []
    ).entries()) {
      candidates.push({
        kind: "supplemental",
        label: `supplemental ${index + 1}`,
        path: supplementalPath,
        exists: pathExistsFn(supplementalPath),
        selected: false,
      });
    }

    return {
      key: slotId,
      kind: "source",
      capability: "sync",
      platform: source.platform,
      family: source.family,
      slot_id: slotId,
      display_name: source.display_name,
      selected_path: selectedPath,
      selected_exists: selectedExists,
      discovered_paths: candidates.filter((candidate) => candidate.exists).map((candidate) => candidate.path),
      candidates,
    };
  });
}

export function discoverHostToolsForHost(
  options: DefaultSourceResolutionOptions = {},
): HostDiscoveryEntry[] {
  const pathExistsFn = options.pathExists ?? existsSync;
  const sourceEntries = discoverDefaultSourcesForHost(options);
  const toolEntries = DISCOVERY_ONLY_TOOL_SPECS.map((spec) => {
    const candidates = spec.getCandidates(options).map((candidate) => ({
      ...candidate,
      exists: pathExistsFn(candidate.path),
      selected: false,
    }));
    const selectedPath = candidates.find((candidate) => candidate.exists)?.path ?? candidates[0]?.path;
    return {
      key: spec.key,
      kind: spec.kind,
      capability: spec.capability,
      platform: spec.platform,
      display_name: spec.display_name,
      selected_path: selectedPath,
      selected_exists: candidates.some((candidate) => candidate.exists),
      discovered_paths: candidates.filter((candidate) => candidate.exists).map((candidate) => candidate.path),
      candidates,
    } satisfies HostDiscoveryEntry;
  });

  return [...sourceEntries, ...toolEntries];
}

export function getDefaultSourcesForHost(
  options: DefaultSourceResolutionOptions = {},
): SourceDefinition[] {
  const hostId = deriveHostId(options.hostname ?? os.hostname());
  const discoveries = discoverDefaultSourcesForHost(options);

  return DEFAULT_SOURCE_SPECS.flatMap((source) => {
    const slotId = source.slot_id || deriveSourceSlotId(source.platform);
    const discovery = discoveries.find((entry) => entry.slot_id === slotId);
    const baseDir = discovery?.selected_path ?? resolveDefaultSourceBaseDir(source.platform, options);
    // cursor already scans ~/.cursor/projects/**/agent-transcripts. Auto-enabling
    // cursor_agent on the same root would emit every Agent CLI session twice.
    if (source.platform === "cursor_agent" && !options.includeMissing) {
      return [];
    }
    if (!options.includeMissing && !discovery?.selected_exists) {
      return [];
    }
    return [
      {
        ...source,
        id: deriveSourceInstanceId({
          host_id: hostId,
          slot_id: slotId,
          base_dir: baseDir,
        }),
        base_dir: baseDir,
      },
    ];
  });
}

export function getSourceFormatProfiles(): SourceFormatProfile[] {
  return Object.values(SOURCE_FORMAT_PROFILES).map(cloneSourceFormatProfile);
}

export function resolveSourceFormatProfile(source: SourceDefinition): SourceFormatProfile {
  const localProfile = SOURCE_FORMAT_PROFILES[source.platform as SupportedSourcePlatform];
  if (localProfile) {
    return cloneSourceFormatProfile(localProfile);
  }

  return {
    id: `${source.platform}:fallback:v1`,
    family: source.family,
    platform: source.platform,
    parser_version: `${source.platform}-parser@${RULE_VERSION}`,
    description: `Fallback parser profile for ${source.display_name}.`,
    capabilities: ["loss_audits"],
  };
}

export function cloneSourceFormatProfile(profile: SourceFormatProfile): SourceFormatProfile {
  return { ...profile, capabilities: [...profile.capabilities] };
}

function resolveDefaultSourceBaseDir(
  platform: SupportedSourcePlatform,
  options: DefaultSourceResolutionOptions,
): string {
  const adapter = getPlatformAdapter(platform);
  const candidates = adapter?.getDefaultBaseDirCandidates(buildDefaultResolutionContext(options)) ?? [];
  const pathExistsFn = options.pathExists ?? existsSync;
  return candidates.find((candidate) => pathExistsFn(candidate)) ?? candidates[0] ?? os.homedir();
}

function buildDefaultResolutionContext(options: DefaultSourceResolutionOptions): Required<Pick<
  DefaultSourceResolutionOptions,
  "homeDir" | "platform" | "appDataDir"
>> &
  DefaultSourceResolutionOptions {
  return {
    ...options,
    homeDir: options.homeDir ?? os.homedir(),
    platform: options.platform ?? os.platform(),
    appDataDir:
      options.appDataDir ??
      process.env.APPDATA ??
      path.join(options.homeDir ?? os.homedir(), "AppData", "Roaming"),
  };
}
