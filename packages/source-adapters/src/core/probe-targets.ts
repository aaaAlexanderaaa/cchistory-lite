/**
 * Role: Session-targeting predicates, container and path-backed SQLite classifiers,
 * path-backed blob capture, canonical session-ref matching, and progress dispatch.
 * Out of scope: Blob decoding, cross-file reconciliation, and probe streaming loops.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import type { SourceDefinition, SourcePlatform } from "@cchistory/domain";
import {
  antigravityTranscriptId,
  isAntigravityBrainSourceFile,
  isAntigravityConversationDatabase,
  isAntigravityHistoryIndexFile,
} from "../platforms/antigravity.js";
import { antigravityNativeId } from "../platforms/antigravity/profiles.js";
import { getPlatformAdapter } from "../platforms/registry.js";
import { fileIdentityFromStats } from "./blob-capture.js";
import { deriveSourceFileLogicalSessionKey, inspectSourceFileLogicalSessionMetadata } from "./session-grouping.js";
import type {
  AdapterBlobResult,
  AnyCapturedBlobInput,
  CapturedBlobInput,
  PathBackedCapturedBlobInput,
  ProbeOptions,
  SourceProbeProgressEvent,
  StreamingCapturedBlobInput,
} from "./types.js";
import { nowIso, sha1, stableId } from "./utils.js";

export async function selectSourceSessionFiles(
  source: SourceDefinition,
  files: readonly string[],
  sessionRefs: readonly string[],
): Promise<string[]> {
  return selectTargetSourceFiles(source, getPlatformAdapter(source.platform), files, sessionRefs);
}

export async function selectTargetSourceFiles(
  source: SourceDefinition,
  adapter: ReturnType<typeof getPlatformAdapter>,
  files: readonly string[],
  sessionRefs: readonly string[],
): Promise<string[]> {
  if (adapter?.sessionTargeting === "container") return [...files];
  const selected: string[] = [];
  for (const filePath of files) {
    if (
      (adapter?.sessionTargeting === "hybrid" || source.platform === "openclaw") &&
      isMultiSessionContainer(source.platform, filePath)
    ) {
      selected.push(filePath);
      continue;
    }
    const normalizedPath = filePath.replace(/\\/gu, "/").toLowerCase();
    const pathMatch = sessionRefs.some((ref) => {
      const nativeRef = stripCanonicalSessionPrefix(ref, source.platform).toLowerCase();
      return nativeRef.length > 0 && normalizedPath.includes(nativeRef);
    });
    if (pathMatch) {
      selected.push(filePath);
      continue;
    }
    if (source.platform === "antigravity") {
      const rawId = isAntigravityConversationDatabase(filePath)
        ? path.basename(filePath, ".db")
        : (antigravityTranscriptId(filePath) ??
            (path.basename(filePath) === "task.md"
              ? filePath.replace(/\\/gu, "/").match(/\/brain\/([^/]+)\/task\.md$/u)?.[1]
              : undefined));
      if (rawId) {
        const canonicalId = `sess:antigravity:${antigravityNativeId(filePath, rawId)}`;
        if (sessionRefs.some((ref) => targetRefMatchesSession(ref, canonicalId, rawId))) {
          selected.push(filePath);
        }
        continue;
      }
    }
    const metadata =
      source.platform === "codex" ||
      source.platform === "claude_code" ||
      source.platform === "pi" ||
      source.platform === "oh_my_pi" ||
      source.platform === "roo_code"
        ? await inspectSourceFileLogicalSessionMetadata(source.platform, filePath, { includeWorkspaceMetadata: false })
        : undefined;
    if (metadata?.sessionKeyState === "uncertain") {
      selected.push(filePath);
      continue;
    }
    const sessionKey = metadata?.sessionKey ?? (await deriveSourceFileLogicalSessionKey(source.platform, filePath));
    if (
      sessionRefs.some((ref) => targetRefMatchesSession(ref, sessionKey)) ||
      metadata?.relatedSessionRefs?.some((relatedRef) =>
        sessionRefs.some((ref) => targetRefMatchesSession(ref, relatedRef)),
      )
    ) {
      selected.push(filePath);
    }
  }
  return selected;
}

/** Container adapters that filter native rows themselves keep related children. */
export function sourceFileHandlesSessionTargets(platform: SourcePlatform, filePath: string): boolean {
  const basename = path.basename(filePath);
  return (platform === "opencode" && basename === "opencode.db") || (platform === "hermes" && basename === "state.db");
}

export function isOpenCodeLegacySessionFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/gu, "/");
  return normalized.includes("/storage/session/") && normalized.toLowerCase().endsWith(".json");
}

export function isMultiSessionContainer(platform: SourcePlatform, filePath: string): boolean {
  const basename = path.basename(filePath);
  if (
    platform === "antigravity" &&
    (isAntigravityHistoryIndexFile(filePath) ||
      (isAntigravityBrainSourceFile(filePath) && basename !== "task.md") ||
      basename === "conversation_summaries.db")
  ) {
    return true;
  }
  return (
    (platform === "openclaw" && isOpenClawCronRunFile(filePath)) ||
    platform === "zcode" ||
    platform === "lobechat" ||
    (platform === "opencode" && basename === "opencode.db") ||
    (platform === "grok_bot" && basename === "store.db") ||
    ((platform === "cursor" || platform === "antigravity") && (basename === "state.vscdb" || basename === "store.db"))
  );
}

export function isPathBackedSqliteSourceFile(platform: SourcePlatform, filePath: string): boolean {
  const basename = path.basename(filePath);
  if (platform === "antigravity" && (isAntigravityConversationDatabase(filePath) || basename === "conversation_summaries.db")) {
    return true;
  }
  if (platform === "zcode") {
    return basename === "db.sqlite";
  }
  if (platform === "grok_bot") {
    return basename === "store.db";
  }
  if (platform === "opencode") {
    return basename === "opencode.db";
  }
  if (platform === "hermes") {
    return basename === "state.db";
  }
  return (platform === "cursor" || platform === "antigravity") && (basename === "state.vscdb" || basename === "store.db");
}

export function capturedBlobHasFileBuffer(captured: AnyCapturedBlobInput): captured is CapturedBlobInput {
  return Buffer.isBuffer((captured as CapturedBlobInput).fileBuffer);
}

export function capturedBlobIsStreaming(captured: AnyCapturedBlobInput): captured is StreamingCapturedBlobInput {
  return typeof (captured as StreamingCapturedBlobInput).streamingLineReader === "function";
}

export async function capturePathBackedBlob(
  source: SourceDefinition,
  hostId: string,
  filePath: string,
  captureRunId: string,
): Promise<PathBackedCapturedBlobInput> {
  const beforeStats = await stat(filePath);
  const afterStats = await stat(filePath);
  const fileIdentityStable = fileIdentityFromStats(beforeStats, afterStats);
  const checksum = sha1(`path-backed:${afterStats.size}:${afterStats.mtimeMs}:${afterStats.ctimeMs}`);
  return {
    blob: {
      id: stableId("blob", source.id, filePath, checksum),
      source_id: source.id,
      host_id: hostId,
      origin_path: filePath,
      checksum,
      size_bytes: afterStats.size,
      captured_at: nowIso(),
      capture_run_id: captureRunId,
      file_modified_at: afterStats.mtime.toISOString(),
      file_changed_at: fileIdentityStable ? afterStats.ctime.toISOString() : undefined,
      file_identity_stable: fileIdentityStable,
    },
  };
}

export function isOpenClawCronRunFile(filePath: string): boolean {
  return filePath.replace(/\\/gu, "/").includes("/cron/runs/");
}

export function resultReferencesTargetSession(
  source: SourceDefinition,
  result: AdapterBlobResult,
  sessionRefs: readonly string[],
): boolean {
  if (
    source.platform !== "openclaw" &&
    source.platform !== "codex" &&
    source.platform !== "oh_my_pi" &&
    source.platform !== "pi" &&
    source.platform !== "gemini" &&
    source.platform !== "deepseek_harness" &&
    source.platform !== "roo_code"
  ) {
    return false;
  }
  return result.fragments.some((fragment) => {
    if (fragment.fragment_kind !== "session_relation") return false;
    const parentRef = fragment.payload.parent_uuid;
    if (typeof parentRef !== "string" || parentRef.length === 0) return false;
    const canonicalParentRef = `sess:${source.platform}:${parentRef}`;
    return sessionRefs.some((ref) => targetRefMatchesSession(ref, canonicalParentRef, parentRef));
  });
}

function stripCanonicalSessionPrefix(ref: string, platform: SourcePlatform): string {
  const prefix = `sess:${platform}:`;
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

function isCanonicalSessionPrefix(ref: string): boolean {
  return /^sess:[^:]+:./u.test(ref);
}

export function targetRefMatchesSession(ref: string, sessionId: string, sourceSessionId?: string): boolean {
  if (!ref) return false;
  if (ref === sessionId || ref === sourceSessionId) return true;
  const sessionNative = sessionId.match(/^sess:[^:]+:(.+)$/u)?.[1];
  if (sessionNative && ref === sessionNative) return true;
  if (isCanonicalSessionPrefix(ref) && sessionId.startsWith(ref)) return true;
  if (!ref.startsWith("sess:") && (sessionNative?.startsWith(ref) || sourceSessionId?.startsWith(ref))) {
    return true;
  }
  if (!isCanonicalSessionPrefix(ref) || !sessionNative) return false;
  const refPlatform = ref.match(/^sess:([^:]+):/u)?.[1];
  const sessionPlatform = sessionId.match(/^sess:([^:]+):/u)?.[1];
  const refNative = ref.match(/^sess:[^:]+:(.+)$/u)?.[1];
  return Boolean(
    refNative &&
      refPlatform === sessionPlatform &&
      (sessionNative.startsWith(refNative) || sourceSessionId?.startsWith(refNative)),
  );
}

export function emitProbeProgress(
  options: ProbeOptions,
  source: SourceDefinition,
  event: Omit<SourceProbeProgressEvent, "source_id" | "slot_id" | "platform" | "display_name">,
): void {
  options.on_progress?.({
    source_id: source.id,
    slot_id: source.slot_id,
    platform: source.platform,
    display_name: source.display_name,
    ...event,
  });
}
