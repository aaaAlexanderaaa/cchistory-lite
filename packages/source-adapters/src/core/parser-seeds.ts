/**
 * Role: Multi-session and export container seed dispatch across adapters
 * (SQLite containers, VS Code state DBs, Antigravity stores, DeepSeek Harness,
 * Pi-family fork prefix separation, and generic JSON exports).
 * Out of scope: Single-record fragment parsing, atomization, and blob capture.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { SourceDefinition } from "@cchistory/domain";
import {
  antigravityTranscriptId,
  isAntigravityBrainSourceFile,
  isAntigravityConversationDatabase,
  isAntigravityHistoryIndexFile,
} from "../platforms/antigravity.js";
import { extractAntigravityBrainSeed, extractAntigravityHistorySeed } from "../platforms/antigravity/runtime.js";
import { extractAntigravitySqliteSeeds, extractAntigravitySummarySeeds } from "../platforms/antigravity/sqlite.js";
import { extractAntigravityTranscriptSeeds } from "../platforms/antigravity/transcript.js";
import { extractDeepSeekHarnessSeeds } from "../platforms/deepseek-harness/reader.js";
import { extractGrokBotStoreSeeds } from "../platforms/grok-bot/runtime.js";
import { extractHermesSqliteSeeds } from "../platforms/hermes/sqlite.js";
import { extractOpenCodeSqliteSeeds } from "../platforms/opencode/sqlite.js";
import { extractClineFamilyTaskSeed } from "../platforms/cline-family/reader.js";
import { extractPiFamilySessionSeed } from "../platforms/pi-family/reader.js";
import { getPlatformAdapter } from "../platforms/registry.js";
import type { SupplementalSourceRootsOptions } from "../platforms/types.js";
import { iterateZcodeSqliteSeeds } from "../platforms/zcode/runtime.js";
import type { ExtractedSessionSeed } from "./conversation-seeds.js";
import {
  extractGenericContentItems,
  extractGenericRole,
  extractGenericSessionMetadata,
  extractMarkdownHeading,
  extractRichTextText,
  readOptionalJsonFile,
} from "./parser-fragments.js";
import {
  collectConversationSeedsFromValue,
  extractGeminiSessionSeed,
  extractOpenCodeSessionSeed,
} from "./parser-seed-formats.js";
import { SourceReadBudgetExceededError, type SourceReadBudget } from "./read-budget.js";
import {
  asArray,
  asNumber,
  asString,
  coerceIso,
  deriveSessionId,
  epochMillisToIso,
  extractTokenUsage,
  firstDefinedNumber,
  isObject,
  normalizeStopReason,
  normalizeWorkspacePath,
  nowIso,
  pathExists,
  safeJsonParse,
  sha1,
  truncate,
} from "./utils.js";

let vscodeStateExtractorPromise: Promise<typeof import("./vscode-state.js").extractVscodeStateSeeds> | undefined;

async function loadExtractVscodeStateSeeds(): Promise<typeof import("./vscode-state.js").extractVscodeStateSeeds> {
  vscodeStateExtractorPromise ??= import("./vscode-state.js").then((module) => module.extractVscodeStateSeeds);
  return vscodeStateExtractorPromise;
}

function buildVscodeStateHelpers() {
  return {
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
  };
}

export function iterateZcodeSeeds(
  source: SourceDefinition,
  filePath: string,
  targetSessionRefs?: readonly string[],
  budget?: SourceReadBudget,
  retainRawRecords = true,
) {
  return iterateZcodeSqliteSeeds(
    source.platform,
    filePath,
    { asString, asNumber, isObject, safeJsonParse, epochMillisToIso, nowIso, normalizeWorkspacePath },
    targetSessionRefs,
    budget,
    retainRawRecords,
  );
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

export async function extractMultiSessionSeeds(
  source: SourceDefinition,
  filePath: string,
  fileBuffer: Buffer,
  blobId: string,
  targetSessionRefs?: readonly string[],
  budget?: SourceReadBudget,
  supplementalOptions?: SupplementalSourceRootsOptions,
  allowedSummarySessionIds?: readonly string[],
): Promise<ExtractedSessionSeed[] | undefined> {
  if (source.platform === "antigravity" && path.basename(filePath) === "conversation_summaries.db") {
    return extractAntigravitySummarySeeds(filePath, budget, allowedSummarySessionIds);
  }
  if (source.platform === "antigravity" && antigravityTranscriptId(filePath)) {
    return extractAntigravityTranscriptSeeds(filePath, fileBuffer);
  }
  if (source.platform === "antigravity" && isAntigravityConversationDatabase(filePath)) {
    return extractAntigravitySqliteSeeds(filePath, budget);
  }
  if ((source.platform === "cursor" || source.platform === "antigravity") && path.basename(filePath) === "state.vscdb") {
    const extractVscodeStateSeeds = await loadExtractVscodeStateSeeds();
    return (await extractVscodeStateSeeds(source, filePath, buildVscodeStateHelpers(), budget)) ?? [];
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
    return extractGrokBotStoreSeeds(
      source.platform,
      filePath,
      {
        asString,
        asNumber,
        isObject,
        safeJsonParse,
        epochMillisToIso,
        nowIso,
        truncate,
      },
      targetSessionRefs,
      budget,
    );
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
  if (source.platform === "cline" || source.platform === "roo_code") {
    const { seed, diagnostics } = await extractClineFamilyTaskSeed(source.platform, filePath, fileBuffer, {
      budget,
      maxBytes: budget?.maximumUnitBytes?.(),
    });
    if (!seed) {
      if (diagnostics.length > 0) {
        return [
          {
            sessionId: deriveSessionId(source.platform, filePath, fileBuffer),
            diagnostics,
            records: [],
          },
        ];
      }
      return [];
    }
    return [seed];
  }
  if (source.platform === "pi" || source.platform === "oh_my_pi") {
    const { seed, diagnostics } = extractPiFamilySessionSeed(source.platform, filePath, fileBuffer, {
      maxBytes: budget?.maximumUnitBytes?.(),
    });
    if (!seed) {
      if (diagnostics.length > 0) {
        return [
          {
            sessionId: deriveSessionId(source.platform, filePath, fileBuffer),
            diagnostics,
            records: [],
          },
        ];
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
  supplementalOptions?: SupplementalSourceRootsOptions,
): Promise<ExtractedSessionSeed> {
  const parentPath = seed.parent_session_path;
  if (!parentPath) {
    return seed;
  }
  let resolvedPath = path.isAbsolute(parentPath) ? parentPath : path.resolve(path.dirname(filePath), parentPath);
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
  const records = seed.records.filter((record) => !copiedPointers.has(record.pointer));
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
