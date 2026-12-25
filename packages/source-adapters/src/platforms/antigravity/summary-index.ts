/**
 * Role: Read-only Antigravity `conversation_summaries.db` metadata reader,
 * unindexed SQLite header prober, and disk conversation identity helpers.
 * Out of scope: Scan plan selection (`plan-selection.ts`), full step decoding, and canonical projection.
 */
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeLocalPathIdentity } from "@cchistory/domain";
import {
  antigravityTranscriptId,
  isAntigravityBrainSourceFile,
  isAntigravityConversationDatabase,
  isAntigravityHistoryIndexFile,
} from "../antigravity.js";
import { antigravityNativeId } from "./profiles.js";
import { message, protobuf, string, timestamp } from "./protobuf.js";

export {
  selectAntigravityPlanFiles,
  type SelectAntigravityPlanInput,
  type SelectAntigravityPlanResult,
} from "./plan-selection.js";

export interface AntigravitySummaryEntry {
  sessionId: string;
  rawId: string;
  title?: string;
  workspacePaths: string[];
  workspaceState: "known" | "absent" | "invalid";
  updatedAtMs?: number;
  parentSessionId?: string;
  summaryDbPath?: string;
  fromUnindexedDb?: boolean;
}

export interface AntigravitySummaryIndex {
  summaryDbPaths: readonly string[];
  entriesBySessionId: ReadonlyMap<string, AntigravitySummaryEntry>;
  childrenByParentId: ReadonlyMap<string, readonly string[]>;
  unindexedConversationDbs: readonly string[];
  hasWorkspaceColumn: boolean;
  hasModifiedColumn: boolean;
  allDiskConversationIds: readonly string[];
}

export interface AntigravityFileSessionIdentity {
  canonicalSessionId: string;
  rawId: string;
  nativeId: string;
  kind: "conversation_db" | "transcript" | "task";
}

export function isAntigravitySummaryDatabase(filePath: string): boolean {
  return path.basename(filePath) === "conversation_summaries.db";
}

export function isAntigravityLegacyFile(filePath: string): boolean {
  const baseName = path.basename(filePath);
  if (baseName === "state.vscdb" || baseName === "store.db") return true;
  if (isAntigravityHistoryIndexFile(filePath)) return true;
  return isAntigravityBrainSourceFile(filePath) && baseName !== "task.md";
}

export function antigravityFileSessionIdentity(filePath: string): AntigravityFileSessionIdentity | undefined {
  if (isAntigravityConversationDatabase(filePath)) {
    const rawId = path.basename(filePath, ".db");
    if (!rawId) return undefined;
    const nativeId = antigravityNativeId(filePath, rawId);
    return {
      canonicalSessionId: `sess:antigravity:${nativeId}`,
      rawId,
      nativeId,
      kind: "conversation_db",
    };
  }
  const transcriptId = antigravityTranscriptId(filePath);
  if (transcriptId) {
    const nativeId = antigravityNativeId(filePath, transcriptId);
    return {
      canonicalSessionId: `sess:antigravity:${nativeId}`,
      rawId: transcriptId,
      nativeId,
      kind: "transcript",
    };
  }
  if (path.basename(filePath) === "task.md") {
    const normalized = filePath.replace(/\\/gu, "/");
    const match = normalized.match(/\/brain\/([^/]+)\/task\.md$/u);
    const rawId = match?.[1];
    if (!rawId) return undefined;
    const nativeId = antigravityNativeId(filePath, rawId);
    return {
      canonicalSessionId: `sess:antigravity:${nativeId}`,
      rawId,
      nativeId,
      kind: "task",
    };
  }
  return undefined;
}

export function collectAntigravityDiskConversationIds(files: readonly string[]): string[] {
  const ids = new Set<string>();
  for (const filePath of files) {
    const identity = antigravityFileSessionIdentity(filePath);
    if (identity?.kind === "conversation_db") {
      ids.add(identity.nativeId);
    }
  }
  return [...ids];
}

export function inspectAntigravitySummaryIndex(files: readonly string[]): AntigravitySummaryIndex | undefined {
  const summaryDbPaths = files.filter(isAntigravitySummaryDatabase);
  if (summaryDbPaths.length === 0) return undefined;

  const entriesBySessionId = new Map<string, AntigravitySummaryEntry>();
  let hasWorkspaceColumn = true;
  let hasModifiedColumn = true;
  for (const summaryDbPath of summaryDbPaths) {
    const schema = readSummaryDatabaseInto(summaryDbPath, entriesBySessionId);
    if (!schema || !schema.hasParentColumn) {
      // Without parent_conversation_id we cannot build a sound parent/child
      // family closure from the summary index; fall back to ordinary file discovery.
      return undefined;
    }
    if (!schema.hasWorkspaceColumn) hasWorkspaceColumn = false;
    if (!schema.hasModifiedColumn) hasModifiedColumn = false;
  }

  const unindexedConversationDbs: string[] = [];
  const allDiskConversationIds = new Set<string>();

  for (const filePath of files) {
    if (isAntigravityLegacyFile(filePath)) continue;
    const identity = antigravityFileSessionIdentity(filePath);
    if (!identity || identity.kind !== "conversation_db") continue;
    allDiskConversationIds.add(identity.nativeId);
    if (!entriesBySessionId.has(identity.canonicalSessionId)) {
      unindexedConversationDbs.push(filePath);
      const probed = probeUnindexedConversationHeader(filePath, identity);
      if (probed) {
        entriesBySessionId.set(probed.sessionId, probed);
      }
    }
  }

  // Propagate parent workspaces to children that lack an explicit workspace URI.
  for (const entry of entriesBySessionId.values()) {
    if (entry.workspaceState !== "absent" || !entry.parentSessionId) continue;
    const visited = new Set<string>([entry.sessionId]);
    let currentParentId: string | undefined = entry.parentSessionId;
    while (currentParentId && !visited.has(currentParentId)) {
      visited.add(currentParentId);
      const parent = entriesBySessionId.get(currentParentId);
      if (!parent) break;
      if (parent.workspaceState === "known" && parent.workspacePaths.length > 0) {
        entry.workspacePaths = [...parent.workspacePaths];
        entry.workspaceState = "known";
        break;
      }
      if (parent.workspaceState === "invalid") {
        entry.workspaceState = "invalid";
        break;
      }
      currentParentId = parent.parentSessionId;
    }
  }

  const childrenMap = new Map<string, string[]>();
  for (const entry of entriesBySessionId.values()) {
    if (!entry.parentSessionId) continue;
    const list = childrenMap.get(entry.parentSessionId);
    if (list) list.push(entry.sessionId);
    else childrenMap.set(entry.parentSessionId, [entry.sessionId]);
  }

  return {
    summaryDbPaths,
    entriesBySessionId,
    childrenByParentId: childrenMap,
    unindexedConversationDbs,
    hasWorkspaceColumn,
    hasModifiedColumn,
    allDiskConversationIds: [...allDiskConversationIds],
  };
}

interface SummarySchemaCapabilities {
  hasParentColumn: boolean;
  hasWorkspaceColumn: boolean;
  hasModifiedColumn: boolean;
}

function readSummaryDatabaseInto(
  summaryDbPath: string,
  entriesBySessionId: Map<string, AntigravitySummaryEntry>,
): SummarySchemaCapabilities | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(summaryDbPath, { readOnly: true });
    db.exec("BEGIN");
    const columnsInfo = db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: unknown }>;
    const available = new Set(columnsInfo.map((row) => String(row.name ?? "")));
    if (!available.has("conversation_id")) {
      return undefined;
    }
    const capabilities: SummarySchemaCapabilities = {
      hasParentColumn: available.has("parent_conversation_id"),
      hasWorkspaceColumn: available.has("workspace_uris"),
      hasModifiedColumn: available.has("last_modified_time"),
    };
    if (!capabilities.hasParentColumn) {
      return capabilities;
    }
    const desired = [
      "conversation_id",
      "title",
      "workspace_uris",
      "last_modified_time",
      "parent_conversation_id",
    ].filter((col) => available.has(col));
    const rows = db.prepare(`SELECT ${desired.join(", ")} FROM conversation_summaries`).all() as Array<
      Record<string, unknown>
    >;
    for (const row of rows) {
      const rawId = typeof row.conversation_id === "string" && row.conversation_id ? row.conversation_id : undefined;
      if (!rawId) continue;
      const nativeId = antigravityNativeId(summaryDbPath, rawId);
      const sessionId = `sess:antigravity:${nativeId}`;
      const title = typeof row.title === "string" && row.title ? row.title : undefined;
      const updatedAtMs = parseAntigravityTimestampMs(row.last_modified_time);
      const rawParent =
        typeof row.parent_conversation_id === "string" && row.parent_conversation_id
          ? row.parent_conversation_id
          : undefined;
      const parentSessionId = rawParent
        ? `sess:antigravity:${antigravityNativeId(summaryDbPath, rawParent)}`
        : undefined;
      const ws = parseSummaryWorkspaceUris(row.workspace_uris);

      const existing = entriesBySessionId.get(sessionId);
      if (!existing) {
        entriesBySessionId.set(sessionId, {
          sessionId,
          rawId,
          title,
          workspacePaths: ws.paths,
          workspaceState: ws.state,
          updatedAtMs,
          parentSessionId,
          summaryDbPath,
        });
      } else {
        if (!existing.title && title) existing.title = title;
        if (!existing.parentSessionId && parentSessionId) existing.parentSessionId = parentSessionId;
        if (updatedAtMs !== undefined && (existing.updatedAtMs === undefined || updatedAtMs > existing.updatedAtMs)) {
          existing.updatedAtMs = updatedAtMs;
        }
        if (ws.state === "invalid") {
          existing.workspaceState = "invalid";
        } else if (ws.state === "known") {
          for (const candidate of ws.paths) {
            if (!existing.workspacePaths.includes(candidate)) existing.workspacePaths.push(candidate);
          }
          if (existing.workspaceState === "absent") existing.workspaceState = "known";
        }
      }
    }
    return capabilities;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on failed open.
    }
  }
}

function probeUnindexedConversationHeader(
  filePath: string,
  identity: AntigravityFileSessionIdentity,
): AntigravitySummaryEntry | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    db.exec("BEGIN");
    let rawId = identity.rawId;
    let sessionId = identity.canonicalSessionId;
    const hasHeader = !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trajectory_meta'")
      .get();
    if (hasHeader) {
      const header = db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 1").get() as { cascade_id?: unknown } | undefined;
      if (typeof header?.cascade_id === "string" && header.cascade_id) {
        rawId = header.cascade_id;
        sessionId = `sess:antigravity:${antigravityNativeId(filePath, rawId)}`;
      }
    }
    const hasMeta = !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trajectory_metadata_blob'")
      .get();
    let cwd: string | undefined;
    let parentSessionId: string | undefined;
    let updatedAtMs: number | undefined;
    if (hasMeta) {
      const row = db
        .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
        .get() as { data?: unknown } | undefined;
      if (row?.data instanceof Uint8Array && row.data.byteLength > 0) {
        const meta = protobuf(row.data);
        cwd = normalizeLocalPathIdentity(string(message(meta, 1), 1) ?? string(meta, 7));
        const nativeParent = string(meta, 5);
        if (nativeParent) {
          parentSessionId = `sess:antigravity:${antigravityNativeId(filePath, nativeParent)}`;
        }
        const createdIso = timestamp(meta, 2);
        if (createdIso) updatedAtMs = parseAntigravityTimestampMs(createdIso);
      }
    }
    const hasSteps = !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
      .get();
    if (hasSteps) {
      const lastStep = db
        .prepare("SELECT metadata FROM steps ORDER BY idx DESC LIMIT 1")
        .get() as { metadata?: unknown } | undefined;
      if (lastStep?.metadata instanceof Uint8Array && lastStep.metadata.byteLength > 0) {
        const stepMeta = protobuf(lastStep.metadata);
        const stepTs = timestamp(stepMeta, 8) ?? timestamp(stepMeta, 1);
        const parsed = parseAntigravityTimestampMs(stepTs);
        if (parsed !== undefined && (updatedAtMs === undefined || parsed > updatedAtMs)) {
          updatedAtMs = parsed;
        }
      }
    }
    return {
      sessionId,
      rawId,
      workspacePaths: cwd ? [cwd] : [],
      workspaceState: cwd ? "known" : "absent",
      updatedAtMs,
      parentSessionId,
      fromUnindexedDb: true,
    };
  } catch {
    // Corrupt or unreadable unindexed DB: return undefined so it stays conservatively retained.
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

function parseSummaryWorkspaceUris(raw: unknown): { paths: string[]; state: "known" | "absent" | "invalid" } {
  if (raw === null || raw === undefined || raw === "") {
    return { paths: [], state: "absent" };
  }
  if (typeof raw !== "string") {
    return { paths: [], state: "invalid" };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[]") {
    return { paths: [], state: "absent" };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return { paths: [], state: "invalid" };
    const paths: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const normalized = normalizeLocalPathIdentity(item);
      if (normalized && !paths.includes(normalized)) paths.push(normalized);
    }
    return paths.length > 0 ? { paths, state: "known" } : { paths: [], state: "absent" };
  } catch {
    return { paths: [], state: "invalid" };
  }
}

export function parseAntigravityTimestampMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  let ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) && trimmed.includes(" ")) {
    ms = Date.parse(trimmed.replace(" ", "T"));
  }
  return Number.isFinite(ms) ? ms : undefined;
}
