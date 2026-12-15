/**
 * Role: Previous-payload indexing, unchanged-file stat/checksum reuse, and
 * incremental appended-JSONL parsing for probe runs with prior state.
 * Out of scope: Full blob decoding, container readers, and session interpretation.
 */
import path from "node:path";
import type {
  AtomEdge,
  CapturedBlob,
  ConversationAtom,
  LossAuditRecord,
  RawRecord,
  SourceDefinition,
  SourceFormatProfile,
  SourceFragment,
  SourcePlatform,
  SourceSyncPayload,
} from "@cchistory/domain";
import { selectTailBlob } from "@cchistory/domain";
import { isPackedCodexRollout } from "../platforms/codex/packed-rollout.js";
import { atomizeFragments, hydrateDraftFromAtoms } from "./atomizer.js";
import { isOrdinaryResumeEligibleSourceFile } from "./blob-capture.js";
import { isIncrementalJsonlPlatform } from "./jsonl-records.js";
import { parseRecord } from "./parser.js";
import { hydrateDelegatedDraftFromFragments, mergeSessionBuildInput } from "./probe-session-merge.js";
import { capturedBlobHasFileBuffer, capturedBlobIsStreaming } from "./probe-targets.js";
import type { AdapterBlobResult, AnyCapturedBlobInput, SessionBuildInput, SessionDraft } from "./types.js";
import {
  appendAll,
  buildSourceResumeCommand,
  dedupeById,
  extractSourceSessionIdFromCanonicalSessionId,
  maxIso,
  minIso,
  nowIso,
  sha1,
  stableId,
} from "./utils.js";

export interface PreviousFileEntry {
  originPath: string;
  blobs: CapturedBlob[];
  tailBlob?: CapturedBlob;
  sessionInputs: SessionBuildInput[];
  orphanBlobs: CapturedBlob[];
  lossAudits: LossAuditRecord[];
}

export interface PreviousSourceIndex {
  byOriginPath: Map<string, PreviousFileEntry>;
  metadataOnly: boolean;
}

export function mergePreviousFileEntry(
  sessionsById: Map<string, SessionBuildInput>,
  orphanBlobs: CapturedBlob[],
  sourceLossAudits: LossAuditRecord[],
  previousEntry: PreviousFileEntry,
  replacementTailBlob?: CapturedBlob,
): void {
  const blobReplacements = replacementTailBlob ? new Map([[replacementTailBlob.id, replacementTailBlob]]) : undefined;
  for (const sessionInput of previousEntry.sessionInputs) {
    mergeSessionBuildInput(
      sessionsById,
      blobReplacements ? replaceSessionInputBlobs(sessionInput, blobReplacements) : sessionInput,
    );
  }
  for (const blob of previousEntry.orphanBlobs) {
    orphanBlobs.push(replaceBlob(blob, blobReplacements));
  }
  appendAll(sourceLossAudits, previousEntry.lossAudits);
}

function replaceSessionInputBlobs(
  sessionInput: SessionBuildInput,
  replacements: ReadonlyMap<string, CapturedBlob>,
): SessionBuildInput {
  return {
    ...sessionInput,
    blobs: sessionInput.blobs.map((blob) => replaceBlob(blob, replacements)),
  };
}

function replaceBlob(blob: CapturedBlob, replacements: ReadonlyMap<string, CapturedBlob> | undefined): CapturedBlob {
  const replacement = replacements?.get(blob.id);
  if (!replacement) {
    return blob;
  }
  return {
    ...blob,
    size_bytes: replacement.size_bytes,
    captured_at: replacement.captured_at,
    capture_run_id: replacement.capture_run_id,
    file_modified_at: replacement.file_modified_at,
    file_changed_at: replacement.file_changed_at,
    file_identity_stable: replacement.file_identity_stable,
  };
}

function backfillReusableSessionResumeFields(
  platform: SourcePlatform,
  filePath: string,
  draft: SessionDraft,
): SessionDraft {
  const sourceSessionId = draft.source_session_id ?? extractSourceSessionIdFromCanonicalSessionId(platform, draft.id);
  const resume = isOrdinaryResumeEligibleSourceFile(platform, filePath, draft)
    ? buildSourceResumeCommand({
        platform,
        sourceSessionId,
        workingDirectory: draft.working_directory,
      })
    : undefined;
  return {
    ...draft,
    source_session_id: sourceSessionId,
    resume_command: draft.resume_command ?? resume?.command,
    resume_working_directory: draft.resume_working_directory ?? resume?.working_directory,
    resume_command_confidence: draft.resume_command_confidence ?? resume?.confidence,
  };
}

export function buildPreviousSourceIndex(
  previousPayload: SourceSyncPayload | undefined,
  sourceFormatProfile: SourceFormatProfile,
): PreviousSourceIndex | undefined {
  if (!previousPayload || !isIncrementalJsonlPlatform(previousPayload.source.platform)) {
    return undefined;
  }
  if (!previousPayloadMatchesProfile(previousPayload, sourceFormatProfile)) {
    return undefined;
  }

  const sessionsById = new Map(previousPayload.sessions.map((session) => [session.id, session]));
  const recordsByBlobId = groupBy(previousPayload.records, (record) => record.blob_id);
  const fragmentsByRecordId = groupBy(previousPayload.fragments, (fragment) => fragment.record_id);
  const atomsByFragmentId = new Map<string, ConversationAtom[]>();
  for (const atom of previousPayload.atoms) {
    for (const fragmentRef of atom.fragment_refs) {
      pushGrouped(atomsByFragmentId, fragmentRef, atom);
    }
  }
  const edgesByAtomId = new Map<string, AtomEdge[]>();
  for (const edge of previousPayload.edges) {
    pushGrouped(edgesByAtomId, edge.from_atom_id, edge);
    pushGrouped(edgesByAtomId, edge.to_atom_id, edge);
  }
  const lossAuditsByBlobRef = groupPresent(previousPayload.loss_audits, (audit) => audit.blob_ref);
  const lossAuditsByRecordRef = groupPresent(previousPayload.loss_audits, (audit) => audit.record_ref);
  const lossAuditsByFragmentRef = groupPresent(previousPayload.loss_audits, (audit) => audit.fragment_ref);
  const lossAuditsByAtomRef = groupPresent(previousPayload.loss_audits, (audit) => audit.atom_ref);
  const blobsByOriginPath = groupBy(previousPayload.blobs, (blob) => path.normalize(blob.origin_path));

  const byOriginPath = new Map<string, PreviousFileEntry>();
  for (const [originPath, blobs] of blobsByOriginPath) {
    const fileRecords = blobs.flatMap((blob) => recordsByBlobId.get(blob.id) ?? []);
    const fileFragments = fileRecords.flatMap((record) => fragmentsByRecordId.get(record.id) ?? []);
    const fileAtoms = dedupeById(fileFragments.flatMap((fragment) => atomsByFragmentId.get(fragment.id) ?? []));
    const fileAtomIds = new Set(fileAtoms.map((atom) => atom.id));
    const fileEdges = dedupeById(fileAtoms.flatMap((atom) => edgesByAtomId.get(atom.id) ?? [])).filter(
      (edge) => fileAtomIds.has(edge.from_atom_id) && fileAtomIds.has(edge.to_atom_id),
    );
    const fileLossAudits = dedupeById([
      ...blobs.flatMap((blob) => lossAuditsByBlobRef.get(blob.id) ?? []),
      ...fileRecords.flatMap((record) => lossAuditsByRecordRef.get(record.id) ?? []),
      ...fileFragments.flatMap((fragment) => lossAuditsByFragmentRef.get(fragment.id) ?? []),
      ...fileAtoms.flatMap((atom) => lossAuditsByAtomRef.get(atom.id) ?? []),
    ]);
    const sessionRefs = new Set(fileRecords.map((record) => record.session_ref));
    const sessionInputs: SessionBuildInput[] = [];
    const sessionLossAuditIds = new Set<string>();
    for (const sessionRef of sessionRefs) {
      const session = sessionsById.get(sessionRef);
      const records = fileRecords.filter((record) => record.session_ref === sessionRef);
      const recordIds = new Set(records.map((record) => record.id));
      const fragments = fileFragments.filter((fragment) => recordIds.has(fragment.record_id));
      const fragmentIds = new Set(fragments.map((fragment) => fragment.id));
      const atoms = fileAtoms.filter((atom) => atom.fragment_refs.some((fragmentRef) => fragmentIds.has(fragmentRef)));
      const atomIds = new Set(atoms.map((atom) => atom.id));
      const edges = fileEdges.filter((edge) => atomIds.has(edge.from_atom_id) || atomIds.has(edge.to_atom_id));
      const usedBlobIds = new Set(records.map((record) => record.blob_id));
      const sessionBlobs = blobs.filter((blob) => usedBlobIds.has(blob.id));
      const sessionLossAudits = dedupeById(
        fileLossAudits.filter(
          (audit) =>
            audit.session_ref === sessionRef ||
            (audit.record_ref !== undefined && recordIds.has(audit.record_ref)) ||
            (audit.fragment_ref !== undefined && fragmentIds.has(audit.fragment_ref)) ||
            (audit.atom_ref !== undefined && atomIds.has(audit.atom_ref)) ||
            (audit.blob_ref !== undefined && usedBlobIds.has(audit.blob_ref)),
        ),
      );
      for (const audit of sessionLossAudits) {
        sessionLossAuditIds.add(audit.id);
      }
      const draft = backfillReusableSessionResumeFields(
        previousPayload.source.platform,
        originPath,
        hydrateDelegatedDraftFromFragments(
          previousPayload.source.platform,
          {
            id: sessionRef,
            source_id: previousPayload.source.id,
            source_platform: previousPayload.source.platform,
            host_id: session?.host_id ?? previousPayload.source.host_id,
            title: session?.title,
            canonical_title: session?.canonical_title,
            created_at: minAtomTime(atoms) ?? session?.created_at,
            updated_at: maxAtomTime(atoms) ?? session?.updated_at,
            model: session?.model,
            working_directory: session?.working_directory,
            source_native_project_ref: session?.source_native_project_ref,
            source_session_id: session?.source_session_id,
            resume_command: session?.resume_command,
            resume_working_directory: session?.resume_working_directory,
            resume_command_confidence: session?.resume_command_confidence,
            execution_role: session?.execution_role,
            agent_name: session?.agent_name,
          },
          fragments,
        ),
      );
      sessionInputs.push({
        draft,
        blobs: sessionBlobs,
        records,
        fragments,
        atoms,
        edges,
        loss_audits: sessionLossAudits,
      });
    }
    const recordBlobIds = new Set(fileRecords.map((record) => record.blob_id));
    byOriginPath.set(originPath, {
      originPath,
      blobs,
      tailBlob: selectTailBlob(blobs),
      sessionInputs,
      orphanBlobs: blobs.filter((blob) => !recordBlobIds.has(blob.id)),
      lossAudits: dedupeById(fileLossAudits.filter((audit) => !sessionLossAuditIds.has(audit.id))),
    });
  }

  return {
    byOriginPath,
    metadataOnly:
      previousPayload.records.length === 0 &&
      previousPayload.fragments.length === 0 &&
      previousPayload.atoms.length === 0 &&
      previousPayload.edges.length === 0 &&
      previousPayload.sessions.length === 0,
  };
}

function previousPayloadMatchesProfile(payload: SourceSyncPayload, sourceFormatProfile: SourceFormatProfile): boolean {
  return payload.stage_runs.some(
    (stageRun) =>
      stageRun.parser_version === sourceFormatProfile.parser_version &&
      stageRun.source_format_profile_ids?.includes(sourceFormatProfile.id),
  );
}

export function canReuseCapturedBlob(previousEntry: PreviousFileEntry, capturedBlob: CapturedBlob): boolean {
  return (
    previousEntry.tailBlob?.size_bytes === capturedBlob.size_bytes &&
    previousEntry.tailBlob.checksum === capturedBlob.checksum &&
    (previousEntry.tailBlob?.content_max_timestamp === undefined ||
      previousEntry.tailBlob.content_max_timestamp === capturedBlob.content_max_timestamp)
  );
}

export function canReuseBlobFromStats(
  previousEntry: PreviousFileEntry,
  stats: { size: number; mtime: Date; ctime: Date },
): boolean {
  return (
    previousEntry.tailBlob?.size_bytes === stats.size &&
    previousEntry.tailBlob.file_modified_at === stats.mtime.toISOString() &&
    previousEntry.tailBlob.file_identity_stable === true &&
    previousEntry.tailBlob.file_changed_at !== undefined &&
    previousEntry.tailBlob.file_changed_at === stats.ctime.toISOString()
  );
}

export async function processAppendedJsonlBlob(
  source: SourceDefinition,
  sourceFormatProfile: SourceFormatProfile,
  filePath: string,
  capturedBlob: AnyCapturedBlobInput,
  previousEntry: PreviousFileEntry,
): Promise<AdapterBlobResult[] | undefined> {
  if (
    isPackedCodexRollout(source.platform, filePath) ||
    !isIncrementalJsonlPlatform(source.platform) ||
    previousEntry.sessionInputs.length !== 1 ||
    !previousEntry.tailBlob
  ) {
    return undefined;
  }
  const previousTail = previousEntry.tailBlob;
  if (
    capturedBlob.blob.size_bytes <= previousTail.size_bytes ||
    capturedBlob.blob.file_modified_at === previousTail.file_modified_at ||
    (capturedBlob.blob.content_max_timestamp !== undefined &&
      capturedBlob.blob.content_max_timestamp === previousTail.content_max_timestamp)
  ) {
    return undefined;
  }
  // Stage 3: streaming variant uses hashPrefix (incremental, no allocation)
  // + readSuffix instead of materializing the whole file. The CapturedBlobInput
  // path keeps the existing fileBuffer.subarray behavior.
  const isStreaming = capturedBlobIsStreaming(capturedBlob);
  let prefixSha1: string;
  let prefixLastByte: number | null;
  let appendedBuffer: Buffer;
  if (isStreaming) {
    const { sha1: hashed, lastByte } = await capturedBlob.hashPrefix(previousTail.size_bytes);
    prefixSha1 = hashed;
    prefixLastByte = lastByte;
    appendedBuffer = await capturedBlob.readSuffix(previousTail.size_bytes);
  } else if (capturedBlobHasFileBuffer(capturedBlob)) {
    const previousPrefix = capturedBlob.fileBuffer.subarray(0, previousTail.size_bytes);
    prefixSha1 = sha1(previousPrefix);
    prefixLastByte = previousPrefix.length > 0 ? previousPrefix[previousPrefix.length - 1]! : null;
    appendedBuffer = capturedBlob.fileBuffer.subarray(previousTail.size_bytes);
  } else {
    return undefined;
  }
  if (prefixSha1 !== previousTail.checksum) {
    return undefined;
  }
  if (!isJsonlAppendBoundaryStreaming(prefixLastByte, appendedBuffer)) {
    return undefined;
  }

  const previousInput = previousEntry.sessionInputs[0]!;
  if (hasPreviousJsonParseFailure(previousInput)) {
    return undefined;
  }
  const sessionId = previousInput.draft.id;
  const baseOrdinal = previousInput.records.reduce((max, record) => Math.max(max, record.ordinal), -1) + 1;
  const appendedRecords = collectJsonlRecordsFromText({
    text: appendedBuffer.toString("utf8"),
    sourceId: source.id,
    sessionId,
    blobId: capturedBlob.blob.id,
    baseOrdinal,
  });
  if (appendedRecords.length === 0) {
    return undefined;
  }

  const context = {
    source,
    hostId: capturedBlob.blob.host_id,
    filePath,
    profileId: sourceFormatProfile.id,
    sessionId,
    captureRunId: capturedBlob.blob.capture_run_id,
  };
  const draft: SessionDraft = {
    ...previousInput.draft,
    updated_at: undefined,
    source_session_id:
      previousInput.draft.source_session_id ?? extractSourceSessionIdFromCanonicalSessionId(source.platform, sessionId),
  };
  Object.assign(draft, hydrateDelegatedDraftFromFragments(source.platform, draft, previousInput.fragments));
  const appendedFragments: SourceFragment[] = [];
  const appendedLossAudits: LossAuditRecord[] = [];
  for (const record of appendedRecords) {
    const parsed = parseRecord(context, record, draft);
    appendAll(appendedFragments, parsed.fragments);
    appendAll(appendedLossAudits, parsed.lossAudits);
  }

  const fragments = [...previousInput.fragments, ...appendedFragments];
  const atomized = atomizeFragments(source.id, sessionId, sourceFormatProfile.id, fragments);
  hydrateDraftFromAtoms(draft, atomized.atoms, capturedBlob.blob.file_modified_at);
  const backfilledDraft = backfillReusableSessionResumeFields(source.platform, filePath, draft);

  return [
    {
      draft: backfilledDraft,
      blobs: [...previousInput.blobs, capturedBlob.blob],
      records: [...previousInput.records, ...appendedRecords],
      fragments,
      atoms: atomized.atoms,
      edges: atomized.edges,
      loss_audits: [...previousInput.loss_audits, ...appendedLossAudits],
    },
  ];
}

// Stage 3: streaming variant of newline append boundary check. Takes the last byte of
// the prefix (returned by hashPrefix) plus the appended buffer; same newline
// semantics. null prefixLastByte covers the (theoretical) empty-prefix case.
function isJsonlAppendBoundaryStreaming(prefixLastByte: number | null, appendedBuffer: Buffer): boolean {
  if (prefixLastByte === null || appendedBuffer.length === 0) {
    return true;
  }
  const appendedFirst = appendedBuffer[0];
  return prefixLastByte === 10 || prefixLastByte === 13 || appendedFirst === 10 || appendedFirst === 13;
}

function collectJsonlRecordsFromText(input: {
  text: string;
  sourceId: string;
  sessionId: string;
  blobId: string;
  baseOrdinal: number;
}): RawRecord[] {
  const records: RawRecord[] = [];
  let start = 0;
  let ordinal = input.baseOrdinal;
  for (let index = 0; index <= input.text.length; index += 1) {
    const isEnd = index === input.text.length;
    const charCode = isEnd ? -1 : input.text.charCodeAt(index);
    if (!isEnd && charCode !== 10 && charCode !== 13) {
      continue;
    }
    const line = input.text.slice(start, index).trim();
    if (line) {
      records.push({
        id: stableId("record", input.sourceId, input.sessionId, input.blobId, String(ordinal), `${ordinal}`),
        source_id: input.sourceId,
        blob_id: input.blobId,
        session_ref: input.sessionId,
        ordinal,
        record_path_or_offset: `${ordinal}`,
        observed_at: nowIso(),
        parseable: true,
        raw_json: line,
      });
      ordinal += 1;
    }
    if (charCode === 13 && index + 1 < input.text.length && input.text.charCodeAt(index + 1) === 10) {
      index += 1;
    }
    start = index + 1;
  }
  return records;
}

function hasPreviousJsonParseFailure(previousInput: SessionBuildInput): boolean {
  return previousInput.loss_audits.some((audit) => audit.diagnostic_code === "record_json_parse_failed");
}

function minAtomTime(atoms: readonly ConversationAtom[]): string | undefined {
  return atoms.reduce<string | undefined>((current, atom) => minIso(current, atom.time_key), undefined);
}

function maxAtomTime(atoms: readonly ConversationAtom[]): string | undefined {
  return atoms.reduce<string | undefined>((current, atom) => maxIso(current, atom.time_key), undefined);
}

function groupBy<T>(items: readonly T[], keyFor: (item: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    pushGrouped(grouped, keyFor(item), item);
  }
  return grouped;
}

function groupPresent<T>(items: readonly T[], keyFor: (item: T) => string | undefined): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFor(item);
    if (key !== undefined) {
      pushGrouped(grouped, key, item);
    }
  }
  return grouped;
}

function pushGrouped<T>(grouped: Map<string, T[]>, key: string, item: T): void {
  const group = grouped.get(key) ?? [];
  group.push(item);
  grouped.set(key, group);
}

export function parseChangedSinceMs(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const relative = value.trim().match(/^(\d+)(m|h|d|w)$/iu);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2]!.toLowerCase();
    const multiplier =
      unit === "m"
        ? 60 * 1000
        : unit === "h"
          ? 60 * 60 * 1000
          : unit === "d"
            ? 24 * 60 * 60 * 1000
            : 7 * 24 * 60 * 60 * 1000;
    return Date.now() - amount * multiplier;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}
