/**
 * Role: Raw-record extraction from buffered single-session source files (AMP JSON,
 * JSONL with platform sidecars, and ordinal/factory observed-time normalization).
 * Out of scope: Fragment parsing, atomization, and multi-session container decoding.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { RawRecord } from "@cchistory/domain";
import { listGrokRecordSidecarPaths } from "../platforms/grok.js";
import { collectGrokTurnCompletedUpdateRecords, interleaveGrokTurnCompletedRecords } from "../platforms/grok/runtime.js";
import { resolveKimiSessionDir } from "../platforms/kimi.js";
import { markKimiInheritedRecords } from "../platforms/kimi/runtime.js";
import { resolveKimiWorkModels } from "../platforms/kimi/work.js";
import { encodeRecordValue } from "./decoded-record.js";
import { collectJsonlRecords } from "./jsonl-records.js";
import type { SourceReadBudget } from "./read-budget.js";
import type { FragmentBuildContext } from "./types.js";
import { asArray, asNumber, coerceIso, epochMillisToIso, isObject, nowIso, pathExists, stableId } from "./utils.js";

export type AdapterRecordInput = RawRecord & { parsed_value?: Record<string, unknown> };

function adapterRecordValue(value: Record<string, unknown>, retainRawRecords: boolean) {
  const encoded = encodeRecordValue(value, retainRawRecords);
  return {
    raw_json: encoded.rawJson,
    ...(encoded.parsedValue
      ? {
          parsed_value: encoded.parsedValue,
          raw_size_bytes: encoded.rawSizeBytes,
          raw_text_retained: false,
        }
      : {}),
  };
}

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
  const text = grokUpdatesPrimary || (context.source.platform === "amp" && decodedRoot && isObject(decodedRoot.value))
    ? ""
    : fileBuffer.toString("utf8");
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
          return [epochMillisToIso(asNumber(item.startTime)), epochMillisToIso(asNumber(item.finalTime))];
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
      ? await fs
          .stat(context.filePath)
          .then((stats) => stats.mtime.toISOString())
          .catch(() => nowIso())
      : nowIso();
  const grokSidecars = context.source.platform === "grok" ? await listGrokRecordSidecarPaths(context.filePath) : undefined;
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
        ...(await collectGrokTurnCompletedUpdateRecords({
          filePath: updatesSidecar.filePath,
          fileBuffer: grokUpdatesPrimary ? fileBuffer : undefined,
          admitLineBytes: budget ? (bytes) => budget.admit(bytes, `${updatesSidecar.filePath}:JSONL record`) : undefined,
          identity: {
            sourceId: context.source.id,
            blobId,
            sessionId: context.sessionId,
          },
          startOrdinal: collected.length,
          createRecordId: baseRecordId,
          nowIso,
        })),
      );
    }
    const ordered = applyJsonlOrdinalObservedTimes(
      collected,
      fallbackObservedAt,
      collected
        .map((record) => record.record_path_or_offset)
        .filter(
          (pointer) => pointer === "summary" || pointer.startsWith("subagent_meta") || pointer.startsWith("updates:"),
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
