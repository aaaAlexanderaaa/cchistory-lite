import type { SourcePlatform } from "@cchistory/domain";

export type AdapterSupportTier = "stable" | "experimental";

/**
 * The smallest batch that can be projected without changing canonical
 * semantics. Every adapter declares this explicitly so the live runtime never
 * guesses that file-oriented storage is independently projectable.
 */
export type AdapterProjectionBoundary = "logical_session" | "source";

export type SupportedSourcePlatform =
  | "codex"
  | "claude_code"
  | "factory_droid"
  | "amp"
  | "cursor"
  | "antigravity"
  | "gemini"
  | "openclaw"
  | "opencode"
  | "lobechat"
  | "codebuddy"
  | "accio"
  | "zcode"
  | "kimi"
  | "cursor_agent"
  | "grok"
  | "grok_bot"
  | "deepseek_harness"
  | "hermes"
  | "pi"
  | "oh_my_pi"
  | "cline"
  | "roo_code";

export interface DefaultSourceResolutionOptions {
  homeDir?: string;
  /** Environment consulted by adapters with a documented home override. */
  env?: NodeJS.ProcessEnv;
  hostname?: string;
  platform?: NodeJS.Platform;
  appDataDir?: string;
  pathExists?: (targetPath: string) => boolean;
  includeMissing?: boolean;
}

export interface SupplementalSourceRootsOptions {
  pathExists?: (targetPath: string) => boolean;
  explicitBaseDir?: boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  appDataDir?: string;
  /** Optional Zero-Store root validator; rejected supplemental roots are excluded. */
  validateSupplementalRoot?: (rootPath: string) => Promise<void> | void;
}

export interface PlatformAdapter {
  platform: SupportedSourcePlatform;
  supportTier: AdapterSupportTier;
  getDefaultBaseDirCandidates(options: DefaultSourceResolutionOptions): string[];
  getSourceRoots?(baseDir: string): string[];
  /** Prune known non-source subdirectories while enumerating source roots. */
  shouldDescendDirectory?(dirPath: string, entryName: string): boolean;
  matchesSourceFile(filePath: string): boolean;
  /** Select native copies after format matching, before read planning. */
  filterSourceFiles?(files: readonly string[], baseDir: string): string[];
  /** Describes how a targeted probe narrows work before canonical projection. */
  sessionTargeting: "file" | "container" | "hybrid";
  /**
   * Declares the adapter's minimum safe canonical projection batch. A source
   * boundary is the conservative default for formats whose files share
   * metadata, relations, or containers. A logical-session boundary may only
   * be used after parity with source-wide projection has been established.
   */
  projectionBoundary: AdapterProjectionBoundary;
  getSourceFilePriority?(filePath: string): number;
  getSupplementalSourceRoots?(baseDir: string, options?: SupplementalSourceRootsOptions): string[];
  getCompanionEvidencePaths?(baseDir: string, filePath: string): string[] | Promise<string[]>;
}

export function isSupportedSourcePlatform(platform: SourcePlatform): platform is SupportedSourcePlatform {
  return (
    platform === "codex" ||
    platform === "claude_code" ||
    platform === "factory_droid" ||
    platform === "amp" ||
    platform === "cursor" ||
    platform === "antigravity" ||
    platform === "gemini" ||
    platform === "openclaw" ||
    platform === "opencode" ||
    platform === "lobechat" ||
    platform === "codebuddy" ||
    platform === "accio" ||
    platform === "zcode" ||
    platform === "kimi" ||
    platform === "cursor_agent" ||
    platform === "grok" ||
    platform === "grok_bot" ||
    platform === "deepseek_harness" ||
    platform === "hermes" ||
    platform === "pi" ||
    platform === "oh_my_pi" ||
    platform === "cline" ||
    platform === "roo_code"
  );
}
