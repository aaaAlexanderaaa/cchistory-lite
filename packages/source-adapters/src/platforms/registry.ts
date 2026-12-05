import type { SourcePlatform } from "@cchistory/domain";
import { accioAdapter } from "./accio.js";
import { ampAdapter } from "./amp.js";
import { antigravityAdapter } from "./antigravity.js";
import { codebuddyAdapter } from "./codebuddy.js";
import { geminiAdapter } from "./gemini.js";
import { claudeCodeAdapter } from "./claude-code.js";
import { codexAdapter } from "./codex.js";
import { cursorAdapter } from "./cursor.js";
import { cursorAgentAdapter } from "./cursor-agent.js";
import { factoryDroidAdapter } from "./factory-droid.js";
import { grokAdapter } from "./grok.js";
import { grokBotAdapter } from "./grok-bot.js";
import { deepSeekHarnessAdapter } from "./deepseek-harness.js";
import { hermesAdapter } from "./hermes.js";
import { piAdapter } from "./pi.js";
import { ohMyPiAdapter } from "./oh-my-pi.js";
import { clineAdapter } from "./cline.js";
import { rooCodeAdapter } from "./roo-code.js";
import { lobechatAdapter } from "./lobechat.js";
import { kimiAdapter } from "./kimi.js";
import { openclawAdapter } from "./openclaw.js";
import { opencodeAdapter } from "./opencode.js";
import { zcodeAdapter } from "./zcode.js";
import type { AdapterSupportTier, PlatformAdapter, SupportedSourcePlatform } from "./types.js";
import { isSupportedSourcePlatform } from "./types.js";

const adapters = [
  codexAdapter,
  claudeCodeAdapter,
  factoryDroidAdapter,
  ampAdapter,
  cursorAdapter,
  cursorAgentAdapter,
  antigravityAdapter,
  geminiAdapter,
  openclawAdapter,
  opencodeAdapter,
  lobechatAdapter,
  codebuddyAdapter,
  accioAdapter,
  zcodeAdapter,
  kimiAdapter,
  grokAdapter,
  grokBotAdapter,
  deepSeekHarnessAdapter,
  hermesAdapter,
  piAdapter,
  ohMyPiAdapter,
  clineAdapter,
  rooCodeAdapter,
] as const satisfies readonly PlatformAdapter[];

const adapterRegistry = Object.fromEntries(
  adapters.map((adapter) => [adapter.platform, adapter]),
) as Record<SupportedSourcePlatform, PlatformAdapter>;

export function getPlatformAdapter(platform: SourcePlatform): PlatformAdapter | undefined {
  if (!isSupportedSourcePlatform(platform)) {
    return undefined;
  }
  return adapterRegistry[platform];
}

export function listPlatformAdapters(): readonly PlatformAdapter[] {
  return adapters;
}

export function listPlatformAdaptersBySupportTier(tier: AdapterSupportTier): readonly PlatformAdapter[] {
  return adapters.filter((adapter) => adapter.supportTier === tier);
}

export function listStablePlatformAdapters(): readonly PlatformAdapter[] {
  return listPlatformAdaptersBySupportTier("stable");
}
