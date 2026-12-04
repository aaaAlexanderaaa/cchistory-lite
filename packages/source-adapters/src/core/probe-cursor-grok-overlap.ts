/**
 * Role: Cursor composer/transcript/chat-store overlap suppression, composer clock
 * transfer, and Grok Bot store-vs-transcript overlap suppression.
 * Out of scope: Antigravity SQLite deduplication, generic session merging, and blob I/O.
 */
import path from "node:path";
import type { RawRecord } from "@cchistory/domain";
import { isConversationActivityAtom } from "@cchistory/domain";
import { isGrokBotStorePath } from "../platforms/grok-bot.js";
import { extractGenericContentItems, extractGenericRole } from "./parser-fragments.js";
import type { SessionBuildInput } from "./types.js";
import { splitUserText } from "./user-text.js";
import { asNumber, asString, coerceIso, epochMillisToIso, isObject, maxIso, minIso, safeJsonParse } from "./utils.js";

export function sessionInputHasCursorTranscript(sessionInput: SessionBuildInput): boolean {
  return sessionInput.blobs.some((blob) => isCursorAgentTranscriptPath(blob.origin_path));
}

export function sessionInputHasCursorComposer(sessionInput: SessionBuildInput): boolean {
  return sessionInput.blobs.some((blob) => path.basename(blob.origin_path) === "state.vscdb");
}

function isCursorAgentTranscriptPath(originPath: string): boolean {
  const normalized = originPath.replace(/\\/g, "/");
  return normalized.includes("/agent-transcripts/") && normalized.endsWith(".jsonl");
}

export function suppressOverlappingCursorConversation(session: SessionBuildInput): void {
  if (session.draft.source_platform !== "cursor") {
    return;
  }
  collapseOverlappingCursorComposerConversations(session);
  const transcriptBlobIds = new Set(
    session.blobs.filter((blob) => isCursorAgentTranscriptPath(blob.origin_path)).map((blob) => blob.id),
  );
  const composerBlobIds = new Set(
    session.blobs.filter((blob) => path.basename(blob.origin_path) === "state.vscdb").map((blob) => blob.id),
  );
  const storeBlobIds = new Set(
    session.blobs
      .filter((blob) => {
        const normalized = blob.origin_path.replace(/\\/g, "/");
        return path.basename(blob.origin_path) === "store.db" && normalized.includes("/chats/");
      })
      .map((blob) => blob.id),
  );
  if (transcriptBlobIds.size > 0 && composerBlobIds.size > 0) {
    const transcriptCount = cursorUserRecordCount(session, transcriptBlobIds);
    const composerCount = cursorUserRecordCount(session, composerBlobIds);
    const dropBlobIds = composerCount >= transcriptCount ? transcriptBlobIds : composerBlobIds;
    dropCursorConversationRecords(session, dropBlobIds, { keepMeta: dropBlobIds === composerBlobIds });
    applyCursorComposerClockToTranscript(session);
  }
  if (storeBlobIds.size > 0) {
    const nonStoreBlobIds = new Set(
      session.blobs.filter((blob) => !storeBlobIds.has(blob.id)).map((blob) => blob.id),
    );
    const storeCount = cursorAuthoredUserRecordCount(session, storeBlobIds);
    const otherCount = cursorAuthoredUserRecordCount(session, nonStoreBlobIds);
    if (otherCount > 0 && otherCount >= storeCount) {
      dropCursorConversationRecords(session, storeBlobIds, { keepMeta: true });
    } else if (storeCount > otherCount && otherCount > 0) {
      dropCursorConversationRecords(session, nonStoreBlobIds, { keepMeta: true });
    }
  }
}

export function hasGrokBotStoreConversation(session: SessionBuildInput): boolean {
  if (session.draft.source_platform !== "grok_bot") return false;
  const storeBlobIds = new Set(session.blobs.filter((blob) => isGrokBotStorePath(blob.origin_path)).map((blob) => blob.id));
  const storeRecordIds = new Set(session.records.filter((record) => storeBlobIds.has(record.blob_id)).map((record) => record.id));
  const storeFragmentIds = new Set(
    session.fragments.filter((fragment) => storeRecordIds.has(fragment.record_id)).map((fragment) => fragment.id),
  );
  return session.atoms.some(
    (atom) => isConversationActivityAtom(atom) && atom.fragment_refs.some((ref) => storeFragmentIds.has(ref)),
  );
}

export function suppressOverlappingGrokBotConversation(session: SessionBuildInput): void {
  if (session.draft.source_platform !== "grok_bot") {
    return;
  }
  const storeBlobIds = new Set(
    session.blobs
      .filter((blob) => {
        const normalized = blob.origin_path.replace(/\\/g, "/");
        return path.basename(blob.origin_path) === "store.db" && normalized.includes("/agents/");
      })
      .map((blob) => blob.id),
  );
  const transcriptBlobIds = new Set(
    session.blobs
      .filter((blob) => {
        const normalized = blob.origin_path.replace(/\\/g, "/");
        return normalized.includes("/agent-transcripts/") && normalized.endsWith(".jsonl");
      })
      .map((blob) => blob.id),
  );
  if (storeBlobIds.size === 0 || transcriptBlobIds.size === 0 || !hasGrokBotStoreConversation(session)) {
    return;
  }
  // Prefer store.db when both shapes are present for the same agent session.
  dropCursorConversationRecords(session, transcriptBlobIds, { keepMeta: false });
}

function collapseOverlappingCursorComposerConversations(session: SessionBuildInput): void {
  const composerBlobs = session.blobs.filter((blob) => path.basename(blob.origin_path) === "state.vscdb");
  if (composerBlobs.length < 2) {
    return;
  }
  const winner = composerBlobs.reduce((currentWinner, blob) => {
    const count = cursorUserRecordCount(session, new Set([blob.id]));
    const winnerCount = cursorUserRecordCount(session, new Set([currentWinner.id]));
    return count > winnerCount ? blob : currentWinner;
  });
  const dropBlobIds = new Set(composerBlobs.filter((blob) => blob.id !== winner.id).map((blob) => blob.id));
  if (dropBlobIds.size === 0) {
    return;
  }
  dropCursorConversationRecords(session, dropBlobIds, { keepMeta: true });
}

function dropCursorConversationRecords(
  session: SessionBuildInput,
  dropBlobIds: ReadonlySet<string>,
  options: { keepMeta: boolean },
): void {
  session.records = session.records.filter((record) => {
    if (!dropBlobIds.has(record.blob_id)) {
      return true;
    }
    return options.keepMeta && record.record_path_or_offset === "meta";
  });
  const keptRecordIds = new Set(session.records.map((record) => record.id));
  session.fragments = session.fragments.filter((fragment) => keptRecordIds.has(fragment.record_id));
  const keptFragmentIds = new Set(session.fragments.map((fragment) => fragment.id));
  session.atoms = session.atoms.filter((atom) => atom.fragment_refs.every((fragmentId) => keptFragmentIds.has(fragmentId)));
  const keptAtomIds = new Set(session.atoms.map((atom) => atom.id));
  session.edges = session.edges.filter((edge) => keptAtomIds.has(edge.from_atom_id) && keptAtomIds.has(edge.to_atom_id));
  recomputeSessionDraftTimesFromRecords(session);
}

function applyCursorComposerClockToTranscript(session: SessionBuildInput): void {
  const composerClock = readCursorComposerClock(session);
  if (!composerClock?.updatedAt && !composerClock?.createdAt) {
    return;
  }
  const transcriptRecords = session.records.filter((record) => {
    if (record.record_path_or_offset === "meta") {
      return false;
    }
    const blob = session.blobs.find((candidate) => candidate.id === record.blob_id);
    return Boolean(blob && isCursorAgentTranscriptPath(blob.origin_path));
  });
  if (transcriptRecords.length === 0) {
    return;
  }
  if (transcriptRecords.some((record) => rawRecordHasExplicitTimestamp(record))) {
    return;
  }
  const createdAt = composerClock.createdAt ?? composerClock.updatedAt;
  const updatedAt = composerClock.updatedAt ?? composerClock.createdAt;
  if (!createdAt || !updatedAt) {
    return;
  }
  assignObservedTimes(transcriptRecords, createdAt, updatedAt);
  const restampedByRecordId = new Map(transcriptRecords.map((record) => [record.id, record.observed_at]));
  for (const fragment of session.fragments) {
    const observedAt = restampedByRecordId.get(fragment.record_id);
    if (observedAt) {
      fragment.time_key = observedAt;
    }
  }
  for (const atom of session.atoms) {
    const fragment = session.fragments.find((candidate) => atom.fragment_refs.includes(candidate.id));
    const observedAt = fragment ? restampedByRecordId.get(fragment.record_id) : undefined;
    if (observedAt) {
      atom.time_key = observedAt;
    }
  }
  recomputeSessionDraftTimesFromRecords(session);
}

function readCursorComposerClock(session: SessionBuildInput): { createdAt?: string; updatedAt?: string } | undefined {
  for (const record of session.records) {
    if (record.record_path_or_offset !== "meta") {
      continue;
    }
    const blob = session.blobs.find((candidate) => candidate.id === record.blob_id);
    if (!blob || path.basename(blob.origin_path) !== "state.vscdb") {
      continue;
    }
    const parsed = safeJsonParse(record.raw_json);
    if (!isObject(parsed)) {
      continue;
    }
    const createdAt = coerceIso(parsed.createdAt) ?? epochMillisToIso(asNumber(parsed.createdAt));
    const updatedAt =
      coerceIso(parsed.updatedAt) ??
      coerceIso(parsed.lastUpdatedAt) ??
      epochMillisToIso(asNumber(parsed.lastUpdatedAt)) ??
      epochMillisToIso(asNumber(parsed.updatedAt));
    if (createdAt || updatedAt) {
      return { createdAt, updatedAt };
    }
  }
  return undefined;
}

function rawRecordHasExplicitTimestamp(record: RawRecord): boolean {
  const parsed = safeJsonParse(record.raw_json);
  if (!isObject(parsed)) {
    return false;
  }
  return Boolean(
    coerceIso(parsed.timestamp) ??
      coerceIso(parsed.createdAt) ??
      coerceIso(parsed.updatedAt) ??
      epochMillisToIso(asNumber(parsed.timestamp)) ??
      epochMillisToIso(asNumber(parsed.createdAt)),
  );
}

function assignObservedTimes(records: RawRecord[], createdAt: string, updatedAt: string): void {
  if (records.length === 1) {
    records[0]!.observed_at = updatedAt;
    return;
  }
  const start = Date.parse(createdAt);
  const end = Date.parse(updatedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || records.length === 0) {
    for (const record of records) {
      record.observed_at = updatedAt;
    }
    return;
  }
  const span = Math.max(end - start, records.length - 1);
  records.forEach((record, index) => {
    const ratio = index / (records.length - 1);
    record.observed_at = new Date(start + Math.round(span * ratio)).toISOString();
  });
}

function recomputeSessionDraftTimesFromRecords(session: SessionBuildInput): void {
  const observedAt = session.records.map((record) => record.observed_at).filter((value): value is string => Boolean(value));
  session.draft.created_at = observedAt.reduce<string | undefined>((current, value) => minIso(current, value), undefined);
  session.draft.updated_at = observedAt.reduce<string | undefined>((current, value) => maxIso(current, value), undefined);
}

function cursorUserRecordCount(session: SessionBuildInput, blobIds: ReadonlySet<string>): number {
  return session.records.filter((record) => {
    if (!blobIds.has(record.blob_id) || record.record_path_or_offset === "meta") {
      return false;
    }
    const parsed = safeJsonParse(record.raw_json);
    return isObject(parsed) && extractGenericRole(parsed) === "user";
  }).length;
}

function cursorAuthoredUserRecordCount(session: SessionBuildInput, blobIds: ReadonlySet<string>): number {
  return session.records.filter((record) => {
    if (!blobIds.has(record.blob_id) || record.record_path_or_offset === "meta") {
      return false;
    }
    const parsed = safeJsonParse(record.raw_json);
    if (!isObject(parsed) || extractGenericRole(parsed) !== "user") {
      return false;
    }
    const message = isObject(parsed.message) ? parsed.message : parsed;
    const text = extractGenericContentItems(message)
      .map((item) => asString(item.text) ?? asString(item.input_text) ?? asString(item.output_text) ?? "")
      .filter(Boolean)
      .join("\n");
    return splitUserText(text, { platform: "cursor" }).some((chunk) => chunk.originKind === "user_authored");
  }).length;
}
