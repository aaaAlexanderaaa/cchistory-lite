/**
 * Role: Cross-file session merge, Antigravity SQLite duplicate/overlap reconciliation,
 * Antigravity target-family selection, and Codex delegated-draft hydration from fragments.
 * Out of scope: Cursor/Grok overlap suppression details, incremental reuse, and blob I/O.
 */
import type { SourceFragment, SourcePlatform } from "@cchistory/domain";
import { isAntigravityConversationDatabase } from "../platforms/antigravity.js";
import { isGrokBotTranscriptPath } from "../platforms/grok-bot.js";
import {
  hasGrokBotStoreConversation,
  sessionInputHasCursorComposer,
  sessionInputHasCursorTranscript,
  suppressOverlappingCursorConversation,
  suppressOverlappingGrokBotConversation,
} from "./probe-cursor-grok-overlap.js";
import { targetRefMatchesSession } from "./probe-targets.js";
import type { AdapterBlobResult, SessionBuildInput, SessionDraft } from "./types.js";
import {
  appendAll,
  asString,
  createLossAudit,
  extractSourceSessionIdFromCanonicalSessionId,
  isObject,
  maxIso,
  minIso,
} from "./utils.js";

export function mergeAdapterBlobResult(
  sessionsById: Map<string, SessionBuildInput>,
  adapterResult: AdapterBlobResult,
): void {
  mergeSessionBuildInput(sessionsById, {
    draft: adapterResult.draft,
    blobs: [...adapterResult.blobs],
    records: [...adapterResult.records],
    fragments: [...adapterResult.fragments],
    atoms: [...adapterResult.atoms],
    edges: [...adapterResult.edges],
    loss_audits: [...adapterResult.loss_audits],
  });
}

export function mergeSessionBuildInput(
  sessionsById: Map<string, SessionBuildInput>,
  sessionInput: SessionBuildInput,
): void {
  const current = sessionsById.get(sessionInput.draft.id);
  if (current) {
    // When multiple homes under one unified slot (e.g. ~/.codex + ~/.codex-backup or
    // ~/.kimi-code + Kimi Work) hold identical copies of the same transcript file,
    // skip the duplicate blob instead of doubling turns and usage events.
    if (
      (current.draft.source_platform === "codex" ||
        current.draft.source_platform === "kimi" ||
        current.draft.source_platform === "cline" ||
        current.draft.source_platform === "roo_code") &&
      sessionInput.blobs.length > 0 &&
      sessionInput.blobs.every(
        (incomingBlob) =>
          Boolean(incomingBlob.checksum) &&
          current.blobs.some((existingBlob) => existingBlob.checksum === incomingBlob.checksum),
      )
    ) {
      return;
    }
    if (
      (current.draft.source_platform === "cline" || current.draft.source_platform === "roo_code") &&
      current.blobs.length > 0 &&
      sessionInput.blobs.length > 0
    ) {
      if (preferIncomingClineTaskCopy(sessionInput, current)) {
        const droppedPath = current.blobs[0]?.origin_path;
        const keptPath = sessionInput.blobs[0]?.origin_path;
        const droppedBlobId = current.blobs[0]?.id ?? current.draft.id;
        current.draft = { ...sessionInput.draft };
        current.blobs = [...sessionInput.blobs];
        current.records = [...sessionInput.records];
        current.fragments = [...sessionInput.fragments];
        current.atoms = [...sessionInput.atoms];
        current.edges = [...sessionInput.edges];
        current.loss_audits = [
          ...sessionInput.loss_audits,
          createLossAudit(
            current.draft.source_id,
            droppedBlobId,
            "dropped_for_projection",
            `Duplicate ${current.draft.source_platform} task copy ${droppedPath ?? "<unknown>"} was superseded by ${keptPath ?? "<unknown>"}; the native task is projected once.`,
            {
              stageKind: "extract_records",
              diagnosticCode: "cline_family_duplicate_task_copy",
              severity: "info",
              sessionRef: current.draft.id,
            },
          ),
        ];
      } else {
        const droppedPath = sessionInput.blobs[0]?.origin_path;
        const keptPath = current.blobs[0]?.origin_path;
        const droppedBlobId = sessionInput.blobs[0]?.id ?? sessionInput.draft.id;
        current.loss_audits.push(
          createLossAudit(
            current.draft.source_id,
            droppedBlobId,
            "dropped_for_projection",
            `Duplicate ${current.draft.source_platform} task copy ${droppedPath ?? "<unknown>"} was superseded by ${keptPath ?? "<unknown>"}; the native task is projected once.`,
            {
              stageKind: "extract_records",
              diagnosticCode: "cline_family_duplicate_task_copy",
              severity: "info",
              sessionRef: current.draft.id,
            },
          ),
        );
      }
      return;
    }
    let replacedAntigravityDb = false;
    if (
      current.draft.source_platform === "antigravity" &&
      hasAntigravitySqliteEvidence(current) &&
      hasAntigravitySqliteEvidence(sessionInput)
    ) {
      if (!preferIncomingAntigravitySqliteConversation(sessionInput, current)) {
        appendDuplicateAntigravityDbAudit(current, sessionInput);
        return;
      }
      stripAntigravitySqliteConversation(current, sessionInput);
      replacedAntigravityDb = true;
    }
    const currentHasTranscript = sessionInputHasCursorTranscript(current);
    const currentHasComposer = sessionInputHasCursorComposer(current);
    const incomingHasComposer = sessionInputHasCursorComposer(sessionInput);
    appendAll(current.blobs, sessionInput.blobs);
    appendAll(current.records, sessionInput.records);
    appendAll(current.fragments, sessionInput.fragments);
    appendAll(current.atoms, sessionInput.atoms);
    appendAll(current.edges, sessionInput.edges);
    appendAll(current.loss_audits, sessionInput.loss_audits);
    const preferIncomingComposerMeta =
      current.draft.source_platform === "cursor" && incomingHasComposer && currentHasTranscript && !currentHasComposer;
    const preferIncomingGrokBotMeta =
      current.draft.source_platform === "grok_bot" &&
      (hasGrokBotStoreConversation(sessionInput) ||
        (!hasGrokBotStoreConversation(current) && sessionInput.blobs.some((blob) => isGrokBotTranscriptPath(blob.origin_path))));
    const preferIncomingMeta = preferIncomingComposerMeta || preferIncomingGrokBotMeta;
    if (preferIncomingMeta) {
      current.draft.title = sessionInput.draft.title ?? current.draft.title;
      current.draft.canonical_title = sessionInput.draft.canonical_title ?? current.draft.canonical_title;
      current.draft.working_directory = sessionInput.draft.working_directory ?? current.draft.working_directory;
      current.draft.model = sessionInput.draft.model ?? current.draft.model;
    } else if (!current.draft.title && sessionInput.draft.title) {
      current.draft.title = sessionInput.draft.title;
      current.draft.canonical_title = sessionInput.draft.canonical_title;
    } else if (current.draft.title === sessionInput.draft.title) {
      current.draft.canonical_title = current.draft.canonical_title ?? sessionInput.draft.canonical_title;
    }
    if (!preferIncomingMeta) {
      current.draft.working_directory = replacedAntigravityDb
        ? (sessionInput.draft.working_directory ?? current.draft.working_directory)
        : (current.draft.working_directory ?? sessionInput.draft.working_directory);
      current.draft.model = replacedAntigravityDb
        ? (sessionInput.draft.model ?? current.draft.model)
        : (current.draft.model ?? sessionInput.draft.model);
    }
    current.draft.source_session_id = current.draft.source_session_id ?? sessionInput.draft.source_session_id;
    current.draft.resume_command = current.draft.resume_command ?? sessionInput.draft.resume_command;
    current.draft.resume_working_directory =
      current.draft.resume_working_directory ?? sessionInput.draft.resume_working_directory;
    current.draft.resume_command_confidence =
      current.draft.resume_command_confidence ?? sessionInput.draft.resume_command_confidence;
    current.draft.execution_role =
      current.draft.execution_role === "subagent" || sessionInput.draft.execution_role === "subagent"
        ? "subagent"
        : (current.draft.execution_role ?? sessionInput.draft.execution_role);
    current.draft.agent_name = current.draft.agent_name ?? sessionInput.draft.agent_name;
    current.draft.created_at = minIso(current.draft.created_at, sessionInput.draft.created_at);
    current.draft.updated_at = maxIso(current.draft.updated_at, sessionInput.draft.updated_at);
    suppressOverlappingCursorConversation(current);
    suppressOverlappingGrokBotConversation(current);
    suppressOverlappingAntigravityConversation(current);
    return;
  }

  sessionsById.set(sessionInput.draft.id, {
    draft: { ...sessionInput.draft },
    blobs: [...sessionInput.blobs],
    records: [...sessionInput.records],
    fragments: [...sessionInput.fragments],
    atoms: [...sessionInput.atoms],
    edges: [...sessionInput.edges],
    loss_audits: [...sessionInput.loss_audits],
  });
}

function preferIncomingClineTaskCopy(incoming: SessionBuildInput, current: SessionBuildInput): boolean {
  const latestTime = (input: SessionBuildInput): string =>
    input.atoms.reduce((latest, atom) => (atom.time_key > latest ? atom.time_key : latest), input.draft.updated_at ?? "");
  const nextTime = latestTime(incoming);
  const existingTime = latestTime(current);
  if (nextTime !== existingTime) return nextTime > existingTime;
  if (incoming.atoms.length !== current.atoms.length) return incoming.atoms.length > current.atoms.length;
  const nextPath = incoming.blobs[0]?.origin_path ?? "";
  const existingPath = current.blobs[0]?.origin_path ?? "";
  return nextPath.localeCompare(existingPath) < 0;
}

export function hasAntigravitySqliteConversation(session: SessionBuildInput): boolean {
  const databaseBlobs = new Set(
    session.blobs.filter((blob) => isAntigravityConversationDatabase(blob.origin_path)).map((blob) => blob.id),
  );
  const databaseRecords = new Set(
    session.records.filter((record) => databaseBlobs.has(record.blob_id)).map((record) => record.id),
  );
  return session.fragments.some(
    (fragment) =>
      databaseRecords.has(fragment.record_id) &&
      fragment.fragment_kind === "text" &&
      (fragment.payload.actor_kind === "user" || fragment.payload.actor_kind === "assistant"),
  );
}

function hasAntigravitySqliteEvidence(session: SessionBuildInput): boolean {
  const databaseBlobs = new Set(
    session.blobs.filter((blob) => isAntigravityConversationDatabase(blob.origin_path)).map((blob) => blob.id),
  );
  if (databaseBlobs.size === 0) return false;
  const databaseRecords = new Set(
    session.records.filter((record) => databaseBlobs.has(record.blob_id)).map((record) => record.id),
  );
  return session.fragments.some(
    (fragment) =>
      databaseRecords.has(fragment.record_id) &&
      (fragment.fragment_kind === "tool_call" ||
        fragment.fragment_kind === "tool_result" ||
        fragment.fragment_kind === "token_usage_signal" ||
        (fragment.fragment_kind === "text" &&
          (fragment.payload.actor_kind === "user" || fragment.payload.actor_kind === "assistant"))),
  );
}

function summarizeAntigravitySqliteCandidate(session: SessionBuildInput): {
  latestTimeKey: string;
  evidenceCount: number;
  originPath: string;
} {
  const dbBlobs = session.blobs.filter((blob) => isAntigravityConversationDatabase(blob.origin_path));
  const dbBlobIds = new Set(dbBlobs.map((blob) => blob.id));
  const dbRecordIds = new Set(session.records.filter((record) => dbBlobIds.has(record.blob_id)).map((record) => record.id));
  const dbFragmentIds = new Set(
    session.fragments.filter((fragment) => dbRecordIds.has(fragment.record_id)).map((fragment) => fragment.id),
  );
  let latestTimeKey = "";
  let evidenceCount = 0;
  for (const atom of session.atoms) {
    if (!atom.fragment_refs.some((ref) => dbFragmentIds.has(ref))) continue;
    const isEvidence =
      atom.content_kind === "text" ||
      atom.content_kind === "tool_call" ||
      atom.content_kind === "tool_result" ||
      (atom.content_kind === "meta_signal" && atom.payload.signal_kind === "token_usage_signal");
    if (!isEvidence) continue;
    evidenceCount += 1;
    if (atom.time_key > latestTimeKey) latestTimeKey = atom.time_key;
  }
  return {
    latestTimeKey,
    evidenceCount,
    originPath: dbBlobs[0]?.origin_path ?? "",
  };
}

function preferIncomingAntigravitySqliteConversation(incoming: SessionBuildInput, current: SessionBuildInput): boolean {
  const next = summarizeAntigravitySqliteCandidate(incoming);
  const existing = summarizeAntigravitySqliteCandidate(current);
  if (next.latestTimeKey !== existing.latestTimeKey) {
    return next.latestTimeKey > existing.latestTimeKey;
  }
  if (next.evidenceCount !== existing.evidenceCount) {
    return next.evidenceCount > existing.evidenceCount;
  }
  return next.originPath.localeCompare(existing.originPath) < 0;
}

function appendDuplicateAntigravityDbAudit(kept: SessionBuildInput, superseded: SessionBuildInput): void {
  const keptPath = kept.blobs.find((blob) => isAntigravityConversationDatabase(blob.origin_path))?.origin_path;
  for (const droppedBlob of superseded.blobs.filter((blob) => isAntigravityConversationDatabase(blob.origin_path))) {
    kept.loss_audits.push(
      createLossAudit(
        kept.draft.source_id,
        droppedBlob.id,
        "dropped_for_projection",
        `Duplicate Antigravity conversation database ${droppedBlob.origin_path} was superseded by ${keptPath ?? "another SQLite copy"}; the native session is projected once.`,
        {
          stageKind: "extract_records",
          diagnosticCode: "antigravity_duplicate_conversation_db",
          severity: "info",
          sessionRef: kept.draft.id,
        },
      ),
    );
  }
}

function stripAntigravitySqliteConversation(current: SessionBuildInput, incoming: SessionBuildInput): void {
  const keptPath = incoming.blobs.find((blob) => isAntigravityConversationDatabase(blob.origin_path))?.origin_path;
  const oldDbBlobs = current.blobs.filter((blob) => isAntigravityConversationDatabase(blob.origin_path));
  const oldDbBlobIds = new Set(oldDbBlobs.map((blob) => blob.id));
  const oldDbRecordIds = new Set(
    current.records.filter((record) => oldDbBlobIds.has(record.blob_id)).map((record) => record.id),
  );
  const oldDbFragmentIds = new Set(
    current.fragments.filter((fragment) => oldDbRecordIds.has(fragment.record_id)).map((fragment) => fragment.id),
  );
  const oldDbAtomIds = new Set(
    current.atoms.filter((atom) => atom.fragment_refs.some((ref) => oldDbFragmentIds.has(ref))).map((atom) => atom.id),
  );

  current.blobs = current.blobs.filter((blob) => !oldDbBlobIds.has(blob.id));
  current.records = current.records.filter((record) => !oldDbRecordIds.has(record.id));
  current.fragments = current.fragments.filter((fragment) => !oldDbFragmentIds.has(fragment.id));
  current.atoms = current.atoms.filter((atom) => !oldDbAtomIds.has(atom.id));
  current.edges = current.edges.filter((edge) => !oldDbAtomIds.has(edge.from_atom_id) && !oldDbAtomIds.has(edge.to_atom_id));
  current.loss_audits = current.loss_audits.filter(
    (audit) => audit.diagnostic_code === "antigravity_duplicate_conversation_db" || !audit.blob_ref || !oldDbBlobIds.has(audit.blob_ref),
  );
  for (const droppedBlob of oldDbBlobs) {
    current.loss_audits.push(
      createLossAudit(
        current.draft.source_id,
        droppedBlob.id,
        "dropped_for_projection",
        `Duplicate Antigravity conversation database ${droppedBlob.origin_path} was superseded by ${keptPath ?? "another SQLite copy"}; the native session is projected once.`,
        {
          stageKind: "extract_records",
          diagnosticCode: "antigravity_duplicate_conversation_db",
          severity: "info",
          sessionRef: current.draft.id,
        },
      ),
    );
  }
}

export function selectAntigravityTargetInputs(
  inputs: Map<string, SessionBuildInput>,
  refs: readonly string[],
): Map<string, SessionBuildInput> {
  const selected = new Set([...inputs.keys()].filter((id) => refs.some((ref) => targetRefMatchesSession(ref, id))));
  // Reconcile shared summary metadata before narrowing an explicitly recorded
  // session family. Retain both descendants and direct ancestors so canonical
  // project-link inheritance runs with the parent before final session subsetting.
  const parentOf = (input: SessionBuildInput): string | undefined => {
    for (const fragment of input.fragments) {
      if (fragment.fragment_kind === "session_relation" && typeof fragment.payload.parent_uuid === "string") {
        return `sess:antigravity:${fragment.payload.parent_uuid}`;
      }
    }
    return undefined;
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, input] of inputs) {
      const parentId = parentOf(input);
      if (selected.has(id)) {
        if (parentId && inputs.has(parentId) && !selected.has(parentId)) {
          selected.add(parentId);
          changed = true;
        }
        continue;
      }
      if (parentId && selected.has(parentId)) {
        selected.add(id);
        changed = true;
      }
    }
  }
  return new Map([...inputs].filter(([id]) => selected.has(id)));
}

function suppressOverlappingAntigravityConversation(session: SessionBuildInput): void {
  if (session.draft.source_platform !== "antigravity" || !hasAntigravitySqliteConversation(session)) return;
  const legacyBlobs = new Set(
    session.blobs.filter((blob) => !isAntigravityConversationDatabase(blob.origin_path)).map((blob) => blob.id),
  );
  const legacyRecords = new Set(
    session.records.filter((record) => legacyBlobs.has(record.blob_id)).map((record) => record.id),
  );
  // Offline descriptions are recovered prompts. With native conversation evidence
  // present, retain them as source context while the SQLite steps own user turns.
  for (const fragment of session.fragments) {
    if (legacyRecords.has(fragment.record_id) && fragment.fragment_kind === "text" && fragment.payload.actor_kind === "user") {
      fragment.payload = {
        ...fragment.payload,
        actor_kind: "system",
        origin_kind: "source_instruction",
        display_policy: "collapse",
      };
    }
  }
  const legacyFragments = new Set(
    session.fragments.filter((fragment) => legacyRecords.has(fragment.record_id)).map((fragment) => fragment.id),
  );
  for (const atom of session.atoms) {
    if (atom.actor_kind === "user" && atom.fragment_refs.some((ref) => legacyFragments.has(ref))) {
      atom.actor_kind = "system";
      atom.origin_kind = "source_instruction";
      atom.display_policy = "collapse";
    }
  }
}

export function hydrateDelegatedDraftFromFragments(
  platform: SourcePlatform,
  draft: SessionDraft,
  fragments: readonly SourceFragment[],
): SessionDraft {
  if (platform !== "codex") return draft;
  const sourceSessionId = draft.source_session_id ?? extractSourceSessionIdFromCanonicalSessionId(platform, draft.id);
  const childMeta = fragments.find(
    (fragment) => fragment.fragment_kind === "session_meta" && fragment.payload.id === sourceSessionId,
  );
  const source = isObject(childMeta?.payload.source) ? childMeta.payload.source : undefined;
  const subagent = isObject(source?.subagent) ? source.subagent : undefined;
  const threadSpawn = isObject(subagent?.thread_spawn) ? subagent.thread_spawn : undefined;
  const isSubagent =
    Boolean(threadSpawn) || Boolean(subagent) || asString(childMeta?.payload.thread_source) === "subagent";
  if (!isSubagent) return draft;
  const explicitParentSessionId = asString(threadSpawn?.parent_thread_id) ?? asString(childMeta?.payload.parent_thread_id);
  const agentNickname =
    asString(threadSpawn?.agent_nickname) ?? asString(childMeta?.payload.agent_nickname) ?? asString(subagent?.other);
  const agentPath = asString(threadSpawn?.agent_path) ?? asString(childMeta?.payload.agent_path);
  const agentKey = agentPath ?? agentNickname;
  const relation = explicitParentSessionId
    ? fragments.find(
        (fragment) =>
          fragment.fragment_kind === "session_relation" &&
          fragment.payload.parent_uuid === explicitParentSessionId &&
          fragment.payload.child_session_id === sourceSessionId,
      )
    : undefined;
  if (!explicitParentSessionId && !agentKey) return draft;
  return {
    ...draft,
    delegated_parent_session_id: explicitParentSessionId ?? draft.delegated_parent_session_id,
    delegated_history_start_ordinal:
      typeof childMeta?.payload.subagent_history_start_ordinal === "number"
        ? childMeta.payload.subagent_history_start_ordinal
        : draft.delegated_history_start_ordinal,
    delegated_agent_key:
      (typeof relation?.payload.agent_id === "string" ? relation.payload.agent_id : undefined) ??
      agentKey ??
      draft.delegated_agent_key,
    execution_role: "subagent",
    agent_name: draft.agent_name ?? agentKey,
    title: draft.title ?? agentNickname,
    resume_command: undefined,
    resume_working_directory: undefined,
    resume_command_confidence: undefined,
  };
}
